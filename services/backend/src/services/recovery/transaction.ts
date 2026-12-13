// Keep signed payloads in memory only. Journal their deterministic hash before broadcasting,
// so a lost response can be reconciled without persisting a proof or signing a second tx.
import { HttpError } from '../../http';
import { hash, RpcError, stark, type Account, type Call, type RpcProvider } from 'starknet';
import type { RecoveryJournal } from './jobs';
import type { RecoverResult } from './recover';
import type { FundingController } from '../sponsor/funding';
import { requireSignedFeeBounds } from './fees';

export class ConfirmedTransactionReverted extends HttpError {
  constructor(readonly transactionHash: string) { super(400, 'RECOVERY_REVERTED'); }
}

export class ConfirmedInvalidProof extends HttpError {
  constructor(readonly transactionHash: string) { super(400, 'RECOVERY_INVALID_PROOF'); }
}

// Starknet JSON-RPC INVALID_PROOF. Fee estimation and receipt lookup cannot supply this verdict.
const INVALID_PROOF_RPC: number = 69;

/** Acceptance and execution are separate: an accepted transaction may have reverted. */
export async function waitForAcceptedTransaction(provider: Pick<RpcProvider, 'waitForTransaction'>, transactionHash: string): Promise<void> {
  const receipt = await provider.waitForTransaction(transactionHash);
  const accepted = 'finality_status' in receipt && ['ACCEPTED_ON_L2', 'ACCEPTED_ON_L1'].includes(receipt.finality_status);
  if (accepted && 'execution_status' in receipt && receipt.execution_status === 'REVERTED') throw new ConfirmedTransactionReverted(transactionHash);
  if (!accepted || !('execution_status' in receipt) || receipt.execution_status !== 'SUCCEEDED') throw new HttpError(503, 'TRANSACTION_NOT_ACCEPTED');
}

/**
 * The relayer's next nonce while earlier sends are still in the pool. starknet.js reads an
 * account's nonce from the latest block, so two sends inside one block would carry the same
 * nonce and the gateway refuses the second. Under the relayer lock, the next nonce is the larger
 * of the chain's pre_confirmed nonce and the last one handed out plus one. A remembered nonce
 * older than RELAYER_NONCE_MEMORY_MS is dropped: by then the chain has caught up, or the
 * transaction left the pool, and a fresh read is the right answer either way.
 *
 * Every local path that signs with the relayer reserves its nonce here (sponsored calls, wallet
 * management, guardian recovery, journaled deploys and recoveries), under the same lock, so a
 * send that follows another in the same block never repeats its nonce. A reservation is taken
 * before anything is debited or journaled, and settled by the outcome of the broadcast
 * (settleRelayerNonce), never by an earlier failure.
 */
const relayerNonces = new WeakMap<object, { next: bigint; at: number }>();
export const RELAYER_NONCE_MEMORY_MS = 120_000;
export async function nextRelayerNonce(relayer: Partial<Pick<Account, 'getNonce'>>, now = Date.now()): Promise<bigint | undefined> {
  if (typeof relayer.getNonce !== 'function') return undefined;
  const chain = BigInt(await relayer.getNonce('pre_confirmed').catch(() => relayer.getNonce!()));
  const remembered = relayerNonces.get(relayer);
  const ahead = remembered !== undefined && now - remembered.at < RELAYER_NONCE_MEMORY_MS && remembered.next > chain;
  const next = ahead ? remembered.next : chain;
  // `at` is when the memory first got ahead of the chain, not the last reservation: a gap that
  // nothing fills (a reservation whose send never reached the pool) expires under steady traffic
  // too, instead of every later send waiting behind it for as long as the sends keep coming.
  relayerNonces.set(relayer, { next: next + 1n, at: ahead ? remembered.at : now });
  return next;
}

/**
 * What became of a reserved nonce:
 * - 'rejected': the gateway answered and refused the transaction, or nothing was sent at all
 *   (a debit or a check failed first). Nothing entered the pool. The reservation is handed back,
 *   and only this one: sends are serialized under the lock, so it is the last one given out, and
 *   the reservations of earlier sends still in the pool stay.
 * - 'stale': the gateway refused the nonce itself. What is remembered is wrong; it is dropped
 *   and the next reservation reads the chain again.
 * - 'unknown': no answer came, or the pool already had the transaction. It may be in the pool,
 *   so the reservation stands.
 */
export type RelayerNonceOutcome = 'rejected' | 'stale' | 'unknown';
export function settleRelayerNonce(relayer: object, nonce: bigint | undefined, outcome: RelayerNonceOutcome): void {
  if (nonce === undefined) return;
  if (outcome === 'stale') { relayerNonces.delete(relayer); return; }
  const remembered = relayerNonces.get(relayer);
  if (outcome === 'rejected' && remembered && remembered.next === nonce + 1n) relayerNonces.set(relayer, { next: nonce, at: remembered.at });
}

/**
 * How a failed broadcast settles its nonce. Only the gateway's definite admission refusals
 * (JSON-RPC spec, starknet_addInvokeTransaction) hand the nonce back: validation failed (55),
 * not enough resources or balance to validate (53, 54), the sender is not an account (58), an
 * unsupported version (61), a replacement or fee below the pool's minimum (64, 65). A bad nonce
 * (52) means the memory is wrong. Everything else, DUPLICATE_TX (59) and UNEXPECTED_ERROR (63)
 * included, as well as any failure that is not the gateway's answer, may come after admission and
 * keeps the reservation: the same rule as "a thrown local RPC answer can conceal acceptance".
 */
const DEFINITE_REFUSALS = ['VALIDATION_FAILURE', 'INSUFFICIENT_RESOURCES_FOR_VALIDATE', 'INSUFFICIENT_ACCOUNT_BALANCE', 'NON_ACCOUNT', 'UNSUPPORTED_TX_VERSION', 'REPLACEMENT_TRANSACTION_UNDERPRICED', 'FEE_BELOW_MINIMUM'] as const;
export function relayerSendOutcome(error: unknown): RelayerNonceOutcome {
  if (!(error instanceof RpcError)) return 'unknown';
  if (error.isType('INVALID_TRANSACTION_NONCE')) return 'stale';
  return DEFINITE_REFUSALS.some((type) => error.isType(type)) ? 'rejected' : 'unknown';
}

/** Run the steps between a reservation and its broadcast (debits, journal, checks); if one fails, nothing was sent and the nonce goes back. */
export async function beforeRelayerSend<T>(relayer: object, nonce: bigint | undefined, steps: () => Promise<T>): Promise<T> {
  try { return await steps(); } catch (error) { settleRelayerNonce(relayer, nonce, 'rejected'); throw error; }
}

/** Broadcast with a reserved nonce and settle the reservation by what the gateway answered. Call under the relayer lock. */
export async function sendWithRelayerNonce<T>(relayer: object, nonce: bigint | undefined, send: () => Promise<T>): Promise<T> {
  try { return await send(); } catch (error) { settleRelayerNonce(relayer, nonce, relayerSendOutcome(error)); throw error; }
}

/** Tests only: drop what is remembered for a relayer. */
export function forgetRelayerNonce(relayer: object): void { relayerNonces.delete(relayer); }

const relayerLocks = new WeakMap<Account, Promise<void>>();
export async function withRelayerLock<T>(relayer: Account, work: () => Promise<T>): Promise<T> {
  const previous = relayerLocks.get(relayer) ?? Promise.resolve();
  let release!: () => void;
  const tail = new Promise<void>((resolve) => { release = resolve; });
  relayerLocks.set(relayer, tail);
  await previous;
  try { return await work(); } finally { release(); if (relayerLocks.get(relayer) === tail) relayerLocks.delete(relayer); }
}

type Signed = Awaited<ReturnType<Account['getSignedTransaction']>>;
export function signedTransactionHash(tx: Signed, chainId: string): string {
  return hash.calculateInvokeTransactionHash({
    senderAddress: tx.sender_address, version: tx.version,
    compiledCalldata: tx.calldata, chainId: chainId as Parameters<typeof hash.calculateInvokeTransactionHash>[0]['chainId'], nonce: tx.nonce,
    accountDeploymentData: tx.account_deployment_data,
    nonceDataAvailabilityMode: stark.intDAM(tx.nonce_data_availability_mode),
    feeDataAvailabilityMode: stark.intDAM(tx.fee_data_availability_mode),
    resourceBounds: Object.fromEntries(Object.entries(tx.resource_bounds).map(([key, bound]) => [key, { max_amount: BigInt(bound.max_amount), max_price_per_unit: BigInt(bound.max_price_per_unit) }])) as Parameters<typeof hash.calculateInvokeTransactionHash>[0]['resourceBounds'], tip: tx.tip, paymasterData: tx.paymaster_data,
    proofFacts: 'proof_facts' in tx ? tx.proof_facts as string[] : undefined,
  });
}

/** Conservative maximum signed resource charge, including a nonzero L2 tip. */
export function signedMaxFee(tx: Pick<Signed, 'resource_bounds' | 'tip'>): bigint {
  const bounds = Object.values(tx.resource_bounds);
  const resourceFee = bounds.reduce((sum, bound) => sum + BigInt(bound.max_amount) * BigInt(bound.max_price_per_unit), 0n);
  return resourceFee + BigInt(tx.tip) * BigInt(tx.resource_bounds.l2_gas.max_amount);
}

type InvokeDetails = NonNullable<Parameters<Account['execute']>[1]>;

/**
 * Resource bounds for a relayer transaction, estimated WITH validation. starknet.js estimates
 * with skipValidate by default, and the relayer's secp256k1 `__validate__` is most of the gas:
 * bounds from a skip-validate estimate make the node refuse the transaction ("Out of gas").
 * Callers that already pass bounds keep them.
 */
export async function validatedRelayerDetails<D extends InvokeDetails>(
  relayer: Pick<Account, 'estimateInvokeFee'>, call: Call, details: D,
): Promise<D & { resourceBounds: NonNullable<InvokeDetails['resourceBounds']>; tip: bigint }> {
  if (details.resourceBounds) return { ...details, resourceBounds: details.resourceBounds, tip: BigInt(details.tip ?? 0) };
  const estimate = await relayer.estimateInvokeFee(call, { ...details, skipValidate: false, tip: 0n });
  requireSignedFeeBounds(estimate);
  return { ...details, resourceBounds: estimate.resourceBounds, tip: 0n };
}

export async function journaledTransaction(
  ctx: {
    relayer: Account; provider: RpcProvider; funding?: FundingController;
    proofBroadcast?: Pick<RpcProvider, 'invokeSignedTx'>;
    assertPaidAvailable?: () => void | Promise<void>;
  },
  call: Call,
  details: Parameters<Account['getSignedTransaction']>[1],
  journal: RecoveryJournal,
  kind: 'recover' | 'prepare',
  result: Omit<RecoverResult, 'transaction_hash'>,
): Promise<string> {
  return withRelayerLock(ctx.relayer, async () => {
    await ctx.assertPaidAvailable?.();
    const validated = await validatedRelayerDetails(ctx.relayer, call, details ?? {});
    // Every read that can fail runs before the reservation or inside beforeRelayerSend, so a
    // failure that sends nothing never leaves a reserved nonce behind.
    const chainId = await ctx.provider.getChainId();
    // Reserved before the debit and the journal entry, so a failed read leaves nothing paid.
    const nonce = await nextRelayerNonce(ctx.relayer);
    const signed = await beforeRelayerSend(ctx.relayer, nonce, () => ctx.relayer.getSignedTransaction(call, { ...validated, ...(nonce === undefined ? {} : { nonce }) }));
    const transaction_hash = signedTransactionHash(signed, chainId);
    await beforeRelayerSend(ctx.relayer, nonce, async () => {
      await ctx.assertPaidAvailable?.();
      if (ctx.funding && ctx.funding.durable !== false) await ctx.funding.debit({ kind: kind === 'recover' ? 'recovery' : 'deployment', account: result.address, maxFee: signedMaxFee(signed), id: transaction_hash });
      await journal.beforeSend({ kind, ...result, transaction_hash, sender_address: signed.sender_address, nonce: signed.nonce });
      await ctx.assertPaidAvailable?.();
    });
    const proofBroadcast = kind === 'recover' && details?.proof ? ctx.proofBroadcast : undefined;
    const response = await (proofBroadcast ?? ctx.provider).invokeSignedTx(signed).catch((error: unknown) => {
      settleRelayerNonce(ctx.relayer, nonce, relayerSendOutcome(error));
      if (proofBroadcast && error instanceof RpcError && error.code === INVALID_PROOF_RPC
        && error.request.method === 'starknet_addInvokeTransaction') {
        // The only endpoint rejected this proof during admission. This hash never entered the pool.
        throw new ConfirmedInvalidProof(transaction_hash);
      }
      throw error;
    });
    if (!('transaction_hash' in response) || BigInt(response.transaction_hash) !== BigInt(transaction_hash)) throw new Error('TRANSACTION_HASH_MISMATCH');
    return transaction_hash;
  });
}
