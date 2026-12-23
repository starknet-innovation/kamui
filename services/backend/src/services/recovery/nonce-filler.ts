// Frees an account whose journaled transaction was dropped while no other relayer transaction
// uses its nonce. The relayer signs one do-nothing transaction (a "filler") with that exact nonce.
// Only one transaction can ever use a nonce, so afterwards the old one either landed or never can,
// and the ordinary drop check (job-runner.ts) settles the job. Nothing here finishes a job or
// releases its debit.
//
// One broadcast per (chain, relayer, nonce), recorded with its debit before it is sent: no retry
// after a refusal, a timeout or a crash, and no fee raise.
import { type Account, type Call, RpcError, type RpcProvider } from 'starknet';
import { errorCode, log } from '../../log';
import { metrics } from '../../metrics';
import type { FundingController } from '../sponsor/funding';
import { maxFee } from './fees';
import type { TransactionIntent } from './jobs';
import {
  beforeRelayerSend,
  nextRelayerNonce,
  type PoolProbe,
  RelayerSendAbsent,
  relayerSendOutcome,
  relayerSendsAt,
  settleFailedBroadcast,
  signedMaxFee,
  signedTransactionHash,
  validatedRelayerDetails,
  withRelayerLock,
} from './transaction';

/**
 * No calls at all. The relayer account of the KMS signer (OpenZeppelin EthAccountUpgradeable) runs
 * `for call in calls` in `__execute__`, so an empty list validates the signature, uses the nonce,
 * pays the fee and touches no contract. An account class that refuses an empty list fails the
 * validating estimate, and then nothing is recorded or sent.
 */
export const FILLER_CALLS: Call[] = [];
/**
 * The most a filler may cost, from its signed resource bounds: 3 STRK in fri. Validating the
 * relayer's secp256k1 signature is most of the gas, about 19 million L2 gas in all, and starknet.js
 * signs 2.25 times the estimate: 0.7 to 1.5 STRK at the mainnet prices of December 2026.
 */
export const FILLER_MAX_FEE = 3n * 10n ** 18n;

/** Reads that go to one endpoint, with no per-request fallback. */
export type FillerCheckProvider = Pick<RpcProvider, 'getNonceForAddress' | 'getTransactionStatus'>;
export type FillerContext = {
  relayer: Account;
  provider: Pick<RpcProvider, 'invokeSignedTx' | 'getTransactionStatus'>;
  /** The drop check's provider, bound to one endpoint. */
  check: FillerCheckProvider;
  chainId: string;
  funding?: FundingController;
  assertPaidAvailable?: () => void | Promise<void>;
  poolProbe?: PoolProbe;
};
/** Handles one journaled transaction whose nonce stayed unused for the whole window. Never throws. */
export type FillNonce = (intent: TransactionIntent) => Promise<void>;

/** RELAYER_NONCE_FILLER: `true` turns fillers on; unset, empty or `false` leaves them off. */
export function nonceFillerEnabled(vars: Record<string, string | undefined>): boolean {
  const value = vars.RELAYER_NONCE_FILLER;
  if (value === undefined || value === '' || value === 'false') return false;
  if (value === 'true') return true;
  throw new Error('RELAYER_NONCE_FILLER must be true or false');
}

/** The filler for these settings, or undefined when it is switched off. */
export function nonceFillerFrom(
  vars: Record<string, string | undefined>,
  ctx: () => FillerContext,
): FillNonce | undefined {
  if (!nonceFillerEnabled(vars)) return undefined;
  log('info', 'relayer_nonce_filler_on');
  return nonceFiller(ctx());
}

/** Whether the endpoint definitely does not know the transaction, in a block or in the pool. */
export async function transactionUnknown(
  provider: Pick<RpcProvider, 'getTransactionStatus'>,
  hash: string,
): Promise<boolean> {
  try {
    await provider.getTransactionStatus(hash);
    return false;
  } catch (error) {
    if (error instanceof RpcError && error.isType('TXN_HASH_NOT_FOUND')) return true;
    throw error;
  }
}

class Skip extends Error {}

/** A fixed code for the log: never an RPC message, which can echo the request. */
const reasonOf = (error: unknown): string => (error instanceof RpcError ? `RPC_${error.code}` : errorCode(error));

/**
 * The last look before sending. The nonce reads come first, so on one node a transaction that
 * lands in between shows up in the status read. `pre_confirmed` is read explicitly because
 * nextRelayerNonce falls back to the latest block when that read fails.
 */
async function assertStillUnused(
  check: FillerCheckProvider,
  relayer: Account,
  nonce: bigint,
  dropped: string,
): Promise<void> {
  for (const block of ['pre_confirmed', 'latest'] as const) {
    if (BigInt(await check.getNonceForAddress(relayer.address, block)) !== nonce) throw new Skip('NONCE_CHANGED');
  }
  if (!(await transactionUnknown(check, dropped))) throw new Skip('TRANSACTION_VISIBLE');
  // Any other send of this process with the same nonce, however old, must be unknown too.
  for (const hash of relayerSendsAt(relayer, nonce)) {
    if (hash === undefined || !(await transactionUnknown(check, hash))) throw new Skip('OTHER_SEND_AT_NONCE');
  }
}

export function nonceFiller(ctx: FillerContext): FillNonce {
  // The last line logged per dropped transaction: a repeat of the same state is not logged again.
  const logged = new Map<string, string>();
  const report = (
    level: 'warn' | 'error',
    event: string,
    dropped: string,
    fields: Record<string, string | undefined>,
  ) => {
    const line = JSON.stringify([event, fields]);
    if (logged.get(dropped) === line) return;
    if (logged.size >= 1000) logged.clear();
    logged.set(dropped, line);
    log(level, event, { ...fields, dropped_tx: dropped });
  };

  /** An earlier attempt exists: say what became of it, and send nothing. Call under the relayer lock. */
  async function reportEarlier(dropped: string, nonce: string, filler: string): Promise<void> {
    const lost = await transactionUnknown(ctx.check, filler);
    // Not found covers a refusal, a drop, and a crash between the record and the broadcast.
    if (lost) report('error', 'relayer_filler_lost', dropped, { nonce, filler_tx: filler });
    else report('warn', 'relayer_filler_waiting', dropped, { nonce, filler_tx: filler });
  }

  async function broadcast(
    signed: Awaited<ReturnType<Account['getSignedTransaction']>>,
    nonce: bigint,
    dropped: string,
    filler: string,
  ): Promise<void> {
    const fields = { nonce: `0x${nonce.toString(16)}`, filler_tx: filler };
    try {
      const answer = await ctx.provider.invokeSignedTx(signed);
      if (BigInt(answer.transaction_hash) !== BigInt(filler)) throw new Error('TRANSACTION_HASH_MISMATCH');
    } catch (thrown) {
      const error = await settleFailedBroadcast(ctx.relayer, nonce, ctx.provider, filler, thrown, ctx.poolProbe);
      const refused = error instanceof RelayerSendAbsent || relayerSendOutcome(error) !== 'unknown';
      report('error', refused ? 'relayer_filler_refused' : 'relayer_filler_uncertain', dropped, {
        ...fields,
        reason: reasonOf(thrown),
      });
      return;
    }
    metrics.relayerTransactions.inc({ kind: 'filler' });
    report('warn', 'relayer_filler_sent', dropped, fields);
  }

  /** Call under the relayer lock. Returns once the broadcast is answered; acceptance is never awaited. */
  async function send(
    intent: TransactionIntent,
    nonce: bigint,
    funding: Required<Pick<FundingController, 'debitNonceFiller'>>,
  ): Promise<void> {
    const relayer = ctx.relayer.address;
    const dropped = intent.transaction_hash;
    await ctx.assertPaidAvailable?.();
    const details = await validatedRelayerDetails(ctx.relayer, FILLER_CALLS, {});
    if (maxFee({ overall_fee: 0n, resourceBounds: details.resourceBounds }) > FILLER_MAX_FEE)
      throw new Skip('FEE_ABOVE_CEILING');
    const reserved = await nextRelayerNonce(ctx.relayer);
    // Everything up to the broadcast hands the reservation back when it fails.
    const { signed, filler } = await beforeRelayerSend(ctx.relayer, reserved, async () => {
      // Another send already holds this nonce, or an earlier one is still remembered.
      if (reserved !== nonce) throw new Skip('NONCE_RESERVED');
      const signed = await ctx.relayer.getSignedTransaction(FILLER_CALLS, { ...details, nonce });
      const filler = signedTransactionHash(signed, ctx.chainId);
      await ctx.assertPaidAvailable?.();
      await assertStillUnused(ctx.check, ctx.relayer, nonce, dropped);
      await funding.debitNonceFiller(
        // The operation that paid for the dropped transaction, charged to the relayer, so the
        // filler itself does not count against the user's account.
        { kind: intent.kind === 'recover' ? 'recovery' : 'deployment', account: relayer, maxFee: signedMaxFee(signed) },
        { chainId: ctx.chainId, relayer, nonce, transactionHash: filler, droppedHash: dropped },
      );
      await ctx.assertPaidAvailable?.();
      return { signed, filler };
    });
    await broadcast(signed, nonce, dropped, filler);
  }

  return async (intent) => {
    const dropped = intent.transaction_hash;
    try {
      if (!intent.sender_address || intent.nonce === undefined) throw new Skip('INTENT_WITHOUT_NONCE');
      if (BigInt(intent.sender_address) !== BigInt(ctx.relayer.address)) throw new Skip('SENDER_NOT_RELAYER');
      const { funding } = ctx;
      if (!funding?.durable || !funding.nonceFiller || !funding.debitNonceFiller)
        throw new Skip('DURABLE_FUNDING_REQUIRED');
      const nonce = BigInt(intent.nonce);
      const key = { chainId: ctx.chainId, relayer: ctx.relayer.address, nonce };
      const { nonceFiller: recorded, debitNonceFiller } = funding;
      // Looked up under the lock too: an attempt recorded by another job is not lost while its
      // broadcast is still in flight.
      await withRelayerLock(ctx.relayer, async () => {
        const earlier = await recorded.call(funding, key);
        if (earlier) return reportEarlier(dropped, `0x${nonce.toString(16)}`, earlier.transactionHash);
        await send(intent, nonce, { debitNonceFiller: debitNonceFiller.bind(funding) });
      });
    } catch (error) {
      const reason = error instanceof Skip ? error.message : reasonOf(error);
      report('warn', 'relayer_filler_skipped', dropped, { nonce: intent.nonce, reason });
    }
  };
}
