// Kamui: POST /sponsor. The relayer pays for an `execute_from_outside_v2` call on a Kamui
// account: an owner approving a session or changing owners, or a session making a call.
//
// The default development relayer can be replaced by a separately running AVNU service,
// with per-app budgets: see
// ../sponsor/budgets.ts for what a budget and an app key are.
//
// What makes it safe to expose: the relayer only ever sends this one entry point, to contracts
// of the Kamui account class. The account checks the owner or session signature itself. The
// fee is estimated first, so a call the account would refuse fails here at no cost, and a call
// above the budget's ceiling is not sent. With AVNU this is preflight only; AVNU's own
// relayer bounds are external to this process (PAYMASTER.md).
//
// Order of work (audit finding #4): the cheap attempt limits run in the api's route wrapper
// before this is called; then the request is parsed, the class is read, a slot is reserved in
// the budget, the fee is estimated, and the transaction is sent. The slot is committed only
// before either transport is called. Preflight refusals release slots; uncertain sends stay spent.
import { RpcError } from 'starknet';
import { HttpError } from '../../http';
import { log } from '../../log';
import { metrics } from '../../metrics';
import { decodeOutsideExecution, type SponsoredPaymaster } from '../sponsor/paymaster';
import { budgetFor, type Budget, type Budgets, type SponsorLedger } from '../sponsor/budgets';
import { isSponsoredCall, type SponsoredPresets } from '../sponsor/presets';
import { type RecoverContext } from './recover';
import { withRelayerLock } from './transaction';
import type { FundingController } from '../sponsor/funding';

export type SponsorRequest = { account: string; calldata: string[] };
export type SponsorResult = { transaction_hash: string };
export type SponsorContext = Pick<RecoverContext, 'provider' | 'relayer' | 'classHash'> & {
  budgets: Budgets; ledger: SponsorLedger; paymaster?: SponsoredPaymaster; funding?: FundingController; assertPaidAvailable?: () => void | Promise<void>;
  /** The reviewed presets and the chain, for budgets that name a preset. Required when any does. */
  presets?: SponsoredPresets; chainId?: string;
};

/**
 * A budget that names a preset pays only for calls the preset marks as sponsored on this chain
 * (presets/README.md). The outside execution is decoded here the way `/wallet/sponsor` decodes
 * it, so what is checked is exactly what the relayer would send.
 */
export function assertSponsoredCalls(budget: Budget, calldata: string[], ctx: Pick<SponsorContext, 'presets' | 'chainId'>): void {
  if (!budget.preset) return;
  if (!ctx.presets || !ctx.chainId) throw new HttpError(503, 'PRESETS_UNAVAILABLE');
  // Only the calls are read here. A caller bound to the local relayer is valid on that path; the
  // external paymaster refuses one when it decodes the same payload (paymaster.ts).
  const message = decodeOutsideExecution(calldata, ctx.chainId, { anyCaller: false }).typedData.message as { Calls: { To: string; Selector: string }[] };
  for (const call of message.Calls) {
    if (!isSponsoredCall(ctx.presets, budget.preset, ctx.chainId, call.To, call.Selector)) throw new HttpError(403, 'CALL_NOT_SPONSORED');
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
  const bounds=estimate.resourceBounds;
  const expected=['l1_gas','l2_gas','l1_data_gas'];
  const unsigned=(value:unknown,bits:number):boolean=>{
    if (typeof value !== 'string' && typeof value !== 'bigint' && typeof value !== 'number') return false;
    if (typeof value === 'number' && !Number.isSafeInteger(value)) return false;
    if (typeof value === 'string' && !/^(0x[0-9a-fA-F]+|[0-9]+)$/.test(value)) return false;
    try {const n=BigInt(value);return n>=0n && n<(1n<<BigInt(bits));} catch {return false;}
  };
  if (!bounds || Array.isArray(bounds) || expected.some(key => !(key in bounds)) || Object.keys(bounds).some(key=>!expected.includes(key))
    || !Object.values(bounds).every(bound=>bound && unsigned(bound.max_amount,64) && unsigned(bound.max_price_per_unit,128))
    || !unsigned(estimate.overall_fee,256)) throw new HttpError(503,'SIGNED_FEE_BOUNDS_REQUIRED');
}

export async function sponsorOutsideExecution(body: SponsorRequest, appKey: string | null, ctx: SponsorContext, credential?: string | null): Promise<SponsorResult> {
  const req = parseSponsorRequest(body);
  await ctx.assertPaidAvailable?.();
  ctx.funding?.authorizeApp(appKey, credential);
  const execution = ctx.paymaster?.prepare(req.calldata);
  const budget = budgetFor(ctx.budgets, appKey);
  if (!budget) {
    metrics.sponsor.inc({ budget: 'unknown', decision: 'unknown_app' });
    throw new HttpError(403, 'UNKNOWN_APP_KEY');
  }
  const decide = (decision: string) => metrics.sponsor.inc({ budget: budget.name, decision });
  if (budget.txPerPeriod === 0) {
    decide('disabled');
    throw new HttpError(403, 'SPONSOR_DISABLED');
  }
  try {
    assertSponsoredCalls(budget, req.calldata, ctx);
  } catch (e) {
    decide(e instanceof HttpError && e.message === 'CALL_NOT_SPONSORED' ? 'refused_not_sponsored' : 'failed');
    throw e;
  }

  let classHash: string;
  try {
    classHash = await ctx.provider.getClassHashAt(req.account);
  } catch (e) {
    if (e instanceof RpcError && e.isType('CONTRACT_NOT_FOUND')) throw new HttpError(400, 'ACCOUNT_NOT_DEPLOYED');
    throw e;
  }
  if (BigInt(classHash) !== BigInt(ctx.classHash)) throw new HttpError(400, 'WRONG_CLASS');

  const periodMs = budget.periodSeconds * 1000;
  const account = BigInt(req.account).toString(16);
  const accountSlot = await ctx.ledger.reserve(`${budget.name}:account:${account}`, budget.perAccountPerPeriod, periodMs);
  if (!accountSlot) {
    decide('refused_account_budget');
    throw new HttpError(429, 'ACCOUNT_BUDGET_SPENT');
  }
  const slot = await ctx.ledger.reserve(`${budget.name}:total`, budget.txPerPeriod, periodMs);
  if (!slot) {
    await accountSlot.release();
    decide('refused_budget');
    throw new HttpError(429, 'SPONSOR_CAP');
  }

  let submitted = false;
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
    if (ctx.funding && !ctx.paymaster) requireSignedFeeBounds(estimate);
    if (maxFee(estimate) > budget.maxFeePerTx) {
      decide('refused_fee');
      throw new HttpError(402, 'FEE_ABOVE_CEILING');
    }
    let transaction_hash: string;
    try {
      // Both local and external sends are debited before the call that may submit.
      // Even a thrown local RPC answer can conceal acceptance: never release that attempt.
      const send = async () => {
        await ctx.assertPaidAvailable?.();
        if (ctx.funding) await ctx.funding.debit({ kind: 'sponsor', account: req.account, appKey, credential, maxFee: maxFee(estimate), external: Boolean(ctx.paymaster) });
        submitted = true;
        await Promise.all([slot.commit(), accountSlot.commit()]);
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
    submitted = true;
    decide('sponsored');
    if (!ctx.paymaster) metrics.relayerTransactions.inc({ kind: 'sponsor' });
    log('info', 'sponsored', { account: req.account, tx: transaction_hash, budget: budget.name });
    return { transaction_hash };
  } catch (e) {
    if (!(e instanceof HttpError)) decide('failed');
    throw e;
  } finally {
    if (!submitted) await Promise.all([slot.release(), accountSlot.release()]);
  }
}
