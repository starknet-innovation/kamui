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
import { RpcError } from 'starknet';
import { HttpError } from '../../http';
import { log } from '../../log';
import { metrics } from '../../metrics';
import { decodeOutsideExecution, type SponsoredPaymaster } from '../sponsor/paymaster';
import { isSponsoredCall, type SponsoredPresets } from '../sponsor/presets';
import { type RecoverContext } from './recover';
import { withRelayerLock } from './transaction';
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

function revertReason(e: RpcError): string {
  const text = JSON.stringify(e.baseError ?? e.message);
  const known = /(Kamui: [a-z =<>_]+|Spending: [a-z -]+|Owners: [a-z ]+|Session: [a-z ]+|Account: [a-z ]+)/.exec(text);
  return known ? known[1]! : 'the account refused the call';
}

type Bound = { max_amount: bigint | string | number; max_price_per_unit: bigint | string | number };
/** The most a transaction with these bounds can cost: what the relayer signs for. */
export function maxFee(estimate: { overall_fee: bigint | string | number; resourceBounds?: Record<string, Bound | undefined> }): bigint {
  const bounds = Object.values(estimate.resourceBounds ?? {}).filter((b): b is Bound => b !== undefined);
  const worst = bounds.reduce((sum, b) => sum + BigInt(b.max_amount) * BigInt(b.max_price_per_unit), 0n);
  const estimated = BigInt(estimate.overall_fee);
  return worst > estimated ? worst : estimated;
}

/** Require every signed V3 resource bound before durable local paid work.
 * Malformed RPC output is a fixed refusal, never a partial bound that the signer
 * could complete later outside our fee accounting.
 */
export function requireSignedFeeBounds(estimate: { overall_fee: bigint | string | number; resourceBounds?: Record<string, Bound | undefined> }): void {
  const bounds = estimate.resourceBounds;
  const expected = ['l1_gas', 'l2_gas', 'l1_data_gas'];
  const unsigned = (value: unknown, bits: number): boolean => {
    if (typeof value !== 'string' && typeof value !== 'bigint' && typeof value !== 'number') return false;
    if (typeof value === 'number' && !Number.isSafeInteger(value)) return false;
    if (typeof value === 'string' && !/^(0x[0-9a-fA-F]+|[0-9]+)$/.test(value)) return false;
    try { const n = BigInt(value); return n >= 0n && n < (1n << BigInt(bits)); } catch { return false; }
  };
  if (!bounds || Array.isArray(bounds) || expected.some(key => !(key in bounds)) || Object.keys(bounds).some(key => !expected.includes(key))
    || !Object.values(bounds).every(bound => bound && unsigned(bound.max_amount, 64) && unsigned(bound.max_price_per_unit, 128))
    || !unsigned(estimate.overall_fee, 256)) throw new HttpError(503, 'SIGNED_FEE_BOUNDS_REQUIRED');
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
      if (e instanceof RpcError) {
        decide('reverted');
        throw new HttpError(400, `REVERTED: ${revertReason(e)}`);
      }
      throw e;
    }
    if (ctx.funding.durable && !ctx.paymaster) requireSignedFeeBounds(estimate);
    const fee = maxFee(estimate);
    if (rule && fee > rule.limit.maxFeePerTx) {
      decide('refused_fee');
      throw new HttpError(402, 'FEE_ABOVE_CEILING');
    }
    let transaction_hash: string;
    try {
      // Both local and external sends are debited before the call that may submit.
      // Even a thrown local RPC answer can conceal acceptance: never release that attempt.
      const send = async () => {
        await ctx.assertPaidAvailable?.();
        try {
          await ctx.funding.debit({ kind: 'sponsor', account: req.account, appKey, credential, maxFee: fee, external: Boolean(ctx.paymaster) });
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
        if (ctx.paymaster && execution) return ctx.paymaster.execute(req.account, execution);
        return ctx.relayer.execute(call, { resourceBounds: estimate.resourceBounds, tip: 0n });
      };
      ({ transaction_hash } = ctx.paymaster ? await send() : await withRelayerLock(ctx.relayer, send));
    } catch (e) {
      if (e instanceof RpcError) {
        decide('reverted');
        throw new HttpError(400, `REVERTED: ${revertReason(e)}`);
      }
      throw e;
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
