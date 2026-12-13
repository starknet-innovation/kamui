// Kamui: POST /sponsor. The relayer pays for an `execute_from_outside_v2` call on a Kamui
// account: an owner approving a session or changing owners, or a session making a call.
//
// The default development relayer can be replaced by a separately running AVNU service,
// with unified FundingPolicy + FundingController accounting (../sponsor/funding.ts).
//
// What makes it safe to expose: the relayer only ever sends this one entry point, to contracts
// of the Kamui account class. The account checks the owner or session signature itself. The
// fee is estimated first, so a call the account would refuse fails here at no cost, and a call
// above the fee ceiling is not sent. With AVNU this is preflight only; AVNU's own relayer
// bounds are external to this process (PAYMASTER.md).
//
// Order of work: the cheap attempt limits run in the api's route wrapper before this is called;
// then the request is parsed, the app is authorized and its preset checked, the account class
// is read, the fee is estimated, and the debit + transaction send run together. Preflight
// refusals are never debited; uncertain sends stay debited.
import { randomUUID } from 'node:crypto';
import { RpcError } from 'starknet';
import { HttpError } from '../../http';
import { errorCode, log } from '../../log';
import { metrics } from '../../metrics';
import { decodeOutsideExecution, type SponsoredPaymaster } from '../sponsor/paymaster';
import { isSponsoredCall, type SponsoredPresets } from '../sponsor/presets';
import { maxFee, requireSignedFeeBounds } from './fees';
import { type RecoverContext } from './recover';
import { beforeRelayerSend, nextRelayerNonce, sendWithRelayerNonce, withRelayerLock } from './transaction';
import type { FundingController } from '../sponsor/funding';

export type SponsorRequest = { account: string; calldata: string[] };
export type SponsorResult = { transaction_hash: string };
export type SponsorContext = Pick<RecoverContext, 'provider' | 'relayer' | 'classHash'> & {
  funding: FundingController;
  paymaster?: SponsoredPaymaster;
  assertPaidAvailable?: () => void | Promise<void>;
  /** The reviewed presets and the chain, for apps that name a preset. Required when any does. */
  presets?: SponsoredPresets;
  chainId?: string;
};

/**
 * An app rule that names a preset pays only for calls the preset marks as sponsored on this chain
 * (presets/README.md). The outside execution is decoded here the way `/wallet/sponsor` decodes
 * it, so what is checked is exactly what the relayer would send.
 */
export function assertSponsoredCalls(rule: { preset?: string }, calldata: string[], ctx: Pick<SponsorContext, 'presets' | 'chainId'>): void {
  if (!rule.preset) return;
  if (!ctx.presets || !ctx.chainId) throw new HttpError(503, 'PRESETS_UNAVAILABLE');
  // Only the calls are read here. A caller bound to the local relayer is valid on that path; the
  // external paymaster refuses one when it decodes the same payload (paymaster.ts).
  const message = decodeOutsideExecution(calldata, ctx.chainId, { anyCaller: false }).typedData.message as { Calls: { To: string; Selector: string }[] };
  for (const call of message.Calls) {
    if (!isSponsoredCall(ctx.presets, rule.preset, ctx.chainId, call.To, call.Selector)) throw new HttpError(403, 'CALL_NOT_SPONSORED');
  }
}

const HEX = /^0x[0-9a-fA-F]{1,64}$/;
/** Generous for a multicall, small enough to bound what one request can cost. */
export const MAX_SPONSORED_CALLDATA = 600;

export function parseSponsorRequest(body: SponsorRequest): SponsorRequest {
  if (typeof body.account !== 'string' || !HEX.test(body.account)) throw new HttpError(400, 'BAD_ACCOUNT');
  if (!Array.isArray(body.calldata) || body.calldata.length === 0 || body.calldata.length > MAX_SPONSORED_CALLDATA) {
    throw new HttpError(400, 'BAD_CALLDATA');
  }
  if (!body.calldata.every((felt) => typeof felt === 'string' && HEX.test(felt))) throw new HttpError(400, 'BAD_CALLDATA');
  return { account: body.account, calldata: body.calldata };
}

/**
 * The contract's own reason out of an RPC error, when the account or a called contract gave one.
 * The prefixes are the ones the contracts use (contracts/src: Kamui, Owners, Guardians, Session,
 * Spending, Account, Ops) and the characters their reasons are written with; nothing else of the
 * node's text is passed on, since it repeats the request.
 */
export function revertReason(e: RpcError): string {
  const text = JSON.stringify(e.baseError ?? e.message);
  const known = /((?:Kamui|Owners|Guardians|Session|Spending|Account|Ops): [a-z][a-z0-9 =<>_-]*)/.exec(text);
  return known ? known[1]!.trimEnd() : 'the account refused the call';
}

export type RelayerRefusal = { error: HttpError; decision: 'reverted' | 'relayer_busy' | 'relayer_unfunded' | 'relayer_validation_failed' };

/**
 * What an RPC error from the relayer's fee estimate or send means to the caller, or null when
 * it is the node's failure and the route answers `RPC_ERROR` (or its own uncertain-submission
 * code after a send). A contract refusal keeps the contract's reason as `REVERTED: <reason>`,
 * which the SDK's `isSessionRefusal` reads. A refused relayer nonce is `RELAYER_BUSY`: the
 * relayer's nonce was out of step (sendWithRelayerNonce drops the allocator's memory, so it is
 * re-read on the next send) and the gateway answered before the pool, so the attempt sent
 * nothing and can be retried at once. A
 * relayer that cannot pay is `RELAYER_UNFUNDED`: an outage on the operator's side, logged as one.
 */
export function relayerRefusal(e: RpcError, kind: 'sponsor' | 'wallet' | 'recovery'): RelayerRefusal | null {
  if (e.isType('INVALID_TRANSACTION_NONCE')) return { error: new HttpError(503, 'RELAYER_BUSY', 1), decision: 'relayer_busy' };
  if (e.isType('INSUFFICIENT_ACCOUNT_BALANCE') || e.isType('INSUFFICIENT_RESOURCES_FOR_VALIDATE')) {
    log('error', 'relayer_unfunded', { kind, rpc_code: e.code });
    return { error: new HttpError(503, 'RELAYER_UNFUNDED'), decision: 'relayer_unfunded' };
  }
  // The relayer is the transaction sender. Its __validate__ runs before the sponsored call.
  if (e.isType('VALIDATION_FAILURE')) {
    log('error', 'relayer_validation_failed', { kind, rpc_code: e.code });
    return { error: new HttpError(503, 'RELAYER_VALIDATION_FAILED'), decision: 'relayer_validation_failed' };
  }
  if (e.isType('CONTRACT_ERROR') || e.isType('TRANSACTION_EXECUTION_ERROR')) {
    return { error: new HttpError(400, `REVERTED: ${revertReason(e)}`), decision: 'reverted' };
  }
  return null;
}

export async function sponsorOutsideExecution(body: SponsorRequest, appKey: string | null, ctx: SponsorContext, credential?: string | null): Promise<SponsorResult> {
  const req = parseSponsorRequest(body);
  await ctx.assertPaidAvailable?.();
  try {
    ctx.funding.authorizeApp(appKey, credential);
  } catch (e) {
    if (e instanceof HttpError && e.message === 'UNKNOWN_APP_KEY') metrics.sponsor.inc({ budget: 'unknown', decision: 'unknown_app' });
    throw e;
  }
  const execution = ctx.paymaster?.prepare(req.calldata);
  const rule = ctx.funding.sponsorRule ? ctx.funding.sponsorRule(appKey) : undefined;
  if (rule === null) {
    metrics.sponsor.inc({ budget: 'unknown', decision: 'unknown_app' });
    throw new HttpError(403, 'UNKNOWN_APP_KEY');
  }
  const budgetName = rule?.name ?? 'sponsor';
  const decide = (decision: string) => metrics.sponsor.inc({ budget: budgetName, decision });
  if (rule && rule.limit.txPerPeriod === 0) {
    decide('disabled');
    throw new HttpError(403, 'SPONSOR_DISABLED');
  }
  if (rule) {
    try {
      assertSponsoredCalls(rule, req.calldata, ctx);
    } catch (e) {
      decide(e instanceof HttpError && e.message === 'CALL_NOT_SPONSORED' ? 'refused_not_sponsored' : 'failed');
      throw e;
    }
  }

  let classHash: string;
  try {
    classHash = await ctx.provider.getClassHashAt(req.account);
  } catch (e) {
    if (e instanceof RpcError && e.isType('CONTRACT_NOT_FOUND')) throw new HttpError(400, 'ACCOUNT_NOT_DEPLOYED');
    throw e;
  }
  if (BigInt(classHash) !== BigInt(ctx.classHash)) throw new HttpError(400, 'WRONG_CLASS');

  try {
    const call = { contractAddress: req.account, entrypoint: 'execute_from_outside_v2', calldata: req.calldata };
    let estimate: Awaited<ReturnType<typeof ctx.relayer.estimateInvokeFee>>;
    try {
      estimate = await ctx.relayer.estimateInvokeFee(call, { skipValidate: false, tip: 0n });
    } catch (e) {
      // Nothing was debited: a node failure is rethrown and answered as RPC_ERROR.
      const refusal = e instanceof RpcError ? relayerRefusal(e, 'sponsor') : null;
      if (!refusal) throw e;
      decide(refusal.decision);
      throw refusal.error;
    }
    if (ctx.funding.durable && !ctx.paymaster) requireSignedFeeBounds(estimate);
    const fee = maxFee(estimate);
    if (rule && fee > rule.limit.maxFeePerTx) {
      decide('refused_fee');
      throw new HttpError(402, 'FEE_ABOVE_CEILING');
    }
    let transaction_hash: string;
    // The attempt's own debit id, so the one refusal that proves nothing was sent can release it.
    const attempt = '0x' + randomUUID().replaceAll('-', '');
    try {
      // Both local and external sends are debited before the call that may submit.
      // Even a thrown local RPC answer can conceal acceptance: never release that attempt,
      // except for a relayer nonce the gateway refused at admission (see relayerRefusal).
      const send = async () => {
        await ctx.assertPaidAvailable?.();
        // Under the lock: consecutive nonces let a player's moves overlap instead of waiting a
        // block each. Reserved before the debit, so a nonce read that fails leaves nothing paid,
        // and settled by the broadcast's outcome, so a refused debit or a refused send hands back
        // its own reservation and never the ones of earlier sends still in the pool.
        const nonce = ctx.paymaster ? undefined : await nextRelayerNonce(ctx.relayer);
        await beforeRelayerSend(ctx.relayer, nonce, async () => {
          try {
            await ctx.funding.debit({ kind: 'sponsor', account: req.account, appKey, credential, maxFee: fee, external: Boolean(ctx.paymaster), id: attempt });
          } catch (e) {
            if (e instanceof HttpError) {
              if (e.message === 'FUNDING_CAP') decide('refused_budget');
              else if (e.message === 'ACCOUNT_FUNDING_CAP') decide('refused_account_budget');
              else if (e.message === 'FUNDING_FEE_CEILING') decide('refused_fee');
              else if (e.message === 'FUNDING_DISABLED') decide('disabled');
            }
            throw e;
          }
          await ctx.assertPaidAvailable?.();
        });
        if (ctx.paymaster && execution) return ctx.paymaster.execute(req.account, execution);
        return sendWithRelayerNonce(ctx.relayer, nonce, () => ctx.relayer.execute(call, { resourceBounds: estimate.resourceBounds, tip: 0n, ...(nonce === undefined ? {} : { nonce }) }));
      };
      ({ transaction_hash } = ctx.paymaster ? await send() : await withRelayerLock(ctx.relayer, send));
    } catch (e) {
      // A node failure after the debit is rethrown as RPC_ERROR and stays debited: the
      // transaction may be in the pool.
      const refusal = e instanceof RpcError ? relayerRefusal(e, 'sponsor') : null;
      if (!refusal) throw e;
      if (refusal.decision === 'relayer_busy' && !ctx.paymaster) {
        // A failed release leaves the debit, the safe side; the client still hears RELAYER_BUSY.
        try { await ctx.funding.release?.({ kind: 'sponsor', id: attempt }); }
        catch (releaseError) { log('error', 'funding_release_failed', { kind: 'sponsor', code: errorCode(releaseError) }); }
      }
      decide(refusal.decision);
      throw refusal.error;
    }
    decide('sponsored');
    if (!ctx.paymaster) metrics.relayerTransactions.inc({ kind: 'sponsor' });
    log('info', 'sponsored', { account: req.account, tx: transaction_hash, budget: budgetName });
    return { transaction_hash };
  } catch (e) {
    if (!(e instanceof HttpError)) decide('failed');
    throw e;
  }
}
