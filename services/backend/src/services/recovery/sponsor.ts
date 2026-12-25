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
// then the request and its outside execution are parsed, the app is authorized and its preset
// checked, the account class is read, the account is asked whether the outside nonce is still
// unused, the fee is estimated, and the debit + transaction send run together. Preflight
// refusals are never debited. After the debit, a send that certainly put nothing in the pool (the
// gateway refused the transaction, or the chain shows it never arrived) is released, so the same
// signed request can be paid for on a retry; an uncertain send stays debited, and the same nonce
// answers SPONSOR_NONCE_IN_FLIGHT.
//
// One paid attempt per signed outside execution: the debit id is derived from the chain, the
// account and the SNIP-9 nonce, so the same request sent twice inside its window is paid for
// and broadcast once (the second answer is 409 SPONSOR_NONCE_IN_FLIGHT), as /wallet/sponsor
// does with its own tag.
import { RpcError, constants, hash } from 'starknet';
import { HttpError } from '../../http';
import { errorCode, log } from '../../log';
import { metrics } from '../../metrics';
import type { NftCollection } from '@kamui/shared/nft-collections';
import { shortStringFelt } from '../../short-string';
import { decodeOutsideExecution, parseOutsideExecution, type SponsoredPaymaster } from '../sponsor/paymaster';
import { isSponsoredCall, type SponsoredPresets } from '../sponsor/presets';
import { maxFee, requireSignedFeeBounds, type FeeMargins } from './fees';
import type { SessionCeilings } from './management/sessions';
import { readServedClass } from './account-class';
import { type RecoverContext } from './recover';
import { beforeRelayerSend, estimateRelayerFee, nextRelayerNonce, RelayerBusy, RelayerSendAbsent, relayerSendOutcome, sendRelayerCall, withRelayerLock, type PoolProbe } from './transaction';
import type { FundingController, FundingDebit } from '../sponsor/funding';

export type SponsorRequest = { account: string; calldata: string[] };
export type SponsorResult = { transaction_hash: string };
export type SponsorContext = Pick<RecoverContext, 'provider' | 'relayer' | 'classHash' | 'knownClassHashes'> & Partial<Pick<RecoverContext, 'audiences'>> & {
  /** The tokens `/wallet/sponsor` pays to move to a new account (recovery/sweep.ts). */
  sweepTokens?: readonly string[];
  /** The collections whose NFTs `/wallet/sponsor` pays to send (recovery/nft-transfer.ts). Unset or empty: none. */
  nftCollections?: readonly NftCollection[];
  /** The classes the relayer pays to upgrade accounts to (recovery/upgrade.ts). Unset or empty: only cancellations. */
  upgradeTargets?: readonly string[];
  funding: FundingController;
  /** The chain the relayer sends on: part of every debit id, and of a preset check's typed data. */
  chainId: string;
  paymaster?: SponsoredPaymaster;
  assertPaidAvailable?: () => void | Promise<void>;
  /** The reviewed presets, for apps that name a preset. Required when any does. */
  presets?: SponsoredPresets;
  /** How the chain is asked about a broadcast whose answer settled nothing (tests shorten it). */
  poolProbe?: PoolProbe;
  /** `/wallet/sponsor` is served from this same context (wallet-sponsor.ts): its session grant ceilings and fee margins. */
  sessionCeilings?: SessionCeilings;
  feeMargins?: FeeMargins;
};

/**
 * An app rule that names a preset pays only for calls the preset marks as sponsored on this chain
 * (presets/README.md). The outside execution is decoded here the way `/wallet/sponsor` decodes
 * it, so what is checked is exactly what the relayer would send.
 */
export function assertSponsoredCalls(rule: { preset?: string }, calldata: string[], ctx: Pick<SponsorContext, 'presets' | 'chainId'>): void {
  if (!rule.preset) return;
  if (!ctx.presets) throw new HttpError(503, 'PRESETS_UNAVAILABLE');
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
 * The paid attempt's id for one signed outside execution: the chain, the account and the SNIP-9
 * nonce under this route's own tag, so the ledger (funding.ts, `attempt:` rows) refuses a second
 * debit for the same nonce whatever else changed in the request, and so an id can never collide
 * with a `/wallet/sponsor` reservation (`kamui.wallet.v1`) for the same nonce.
 */
export function sponsorDebitId(chainId: string, account: string, nonce: string): string {
  return hash.computePoseidonHashOnElements([shortStringFelt('kamui.sponsor.v1'), chainId, account, nonce]);
}

/** The SNIP-9 nonce of the outside execution the request carries; a malformed payload is 400. */
export function sponsorNonce(calldata: string[]): string {
  // A caller bound to the local relayer is valid here; the external paymaster refuses one when
  // it decodes the same payload (paymaster.ts).
  return parseOutsideExecution(calldata, { anyCaller: false }).nonce;
}

/**
 * The contract's own reason out of an RPC error, when the account or a called contract gave one.
 * The prefixes are the ones the contracts use (contracts/src: Kamui, Owners, Guardians, Session,
 * Spending, Account, Ops, Upgrade) and the characters their reasons are written with; nothing else of the
 * node's text is passed on, since it repeats the request.
 */
export function revertReason(e: RpcError): string {
  const text = JSON.stringify(e.baseError ?? e.message);
  const known = /((?:Kamui|Owners|Guardians|Session|Spending|Account|Ops|Upgrade): [a-z][a-z0-9 =<>_-]*)/.exec(text);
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

/** relayerRefusal for whatever an estimate or a send threw; an estimate out of attempts and a broadcast the chain does not know are already RELAYER_BUSY. */
function sponsorRefusal(e: unknown): RelayerRefusal | null {
  if (e instanceof RelayerBusy) return { error: e, decision: 'relayer_busy' };
  return e instanceof RpcError ? relayerRefusal(e, 'sponsor') : null;
}

async function authorizeSponsorship(req: SponsorRequest, appKey: string | null, ctx: SponsorContext, credential?: string | null, onAccepted?: () => void) {
  try {
    await ctx.funding.authorizeApp(appKey, credential);
  } catch (e) {
    if (e instanceof HttpError && e.message === 'UNKNOWN_APP_KEY') metrics.sponsor.inc({ budget: 'unknown', decision: 'unknown_app' });
    throw e;
  }
  const execution = ctx.paymaster?.prepare(req.calldata);
  const rule = ctx.funding.sponsorRule ? await ctx.funding.sponsorRule(appKey) : undefined;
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
  onAccepted?.();
  // Without a preset the budget pays for any call to any contract. Nobody vouched for an app that
  // registered itself, so on mainnet it needs one.
  if (rule?.selfRegistered && !rule.preset && ctx.chainId === constants.StarknetChainId.SN_MAIN) {
    decide('refused_not_sponsored');
    throw new HttpError(403, 'CALL_NOT_SPONSORED');
  }
  if (rule) {
    try {
      assertSponsoredCalls(rule, req.calldata, ctx);
    } catch (e) {
      decide(e instanceof HttpError && e.message === 'CALL_NOT_SPONSORED' ? 'refused_not_sponsored' : 'failed');
      throw e;
    }
  }
  return { account: req.account, execution, rule, budgetName, decide };
}

type Approval = Awaited<ReturnType<typeof authorizeSponsorship>>;

async function checkAccountClass(account: string, ctx: SponsorContext): Promise<void> {
  await readServedClass(ctx.provider, account, ctx);
}

/**
 * The account still accepts the outside nonce. A consumed nonce means an earlier send of this
 * outside execution went through (or the session spent it another way): nothing is estimated,
 * debited or sent for it. A node failure is rethrown and answered as RPC_ERROR.
 */
async function assertNonceUnused(account: string, nonce: string, ctx: SponsorContext, decide: Approval['decide']): Promise<void> {
  const answer = await ctx.provider.callContract({ contractAddress: account, entrypoint: 'is_valid_outside_execution_nonce', calldata: [nonce] });
  if (answer.length !== 1 || !HEX.test(answer[0]!) || BigInt(answer[0]!) !== 1n) {
    decide('refused_nonce_used');
    throw new HttpError(409, 'SPONSOR_NONCE_USED');
  }
}

async function estimateSponsorship(req: SponsorRequest, ctx: SponsorContext, { rule, decide }: Approval) {
  const call = { contractAddress: req.account, entrypoint: 'execute_from_outside_v2', calldata: req.calldata };
  let estimate: Awaited<ReturnType<typeof ctx.relayer.estimateInvokeFee>>;
  try {
    estimate = await estimateRelayerFee(ctx.relayer, call);
  } catch (e) {
    // Nothing was debited: a node failure is rethrown and answered as RPC_ERROR.
    const refusal = sponsorRefusal(e);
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
  return { call, fee, resourceBounds: estimate.resourceBounds };
}

type Quote = Awaited<ReturnType<typeof estimateSponsorship>>;

/** The metric's word for each refusal of a debit. */
const DEBIT_DECISIONS: Record<string, string | undefined> = {
  FUNDING_CAP: 'refused_budget',
  ACCOUNT_FUNDING_CAP: 'refused_account_budget',
  FUNDING_FEE_CEILING: 'refused_fee',
  FUNDING_DISABLED: 'disabled',
  APP_GRANT_ENDED: 'refused_grant',
  APP_GRANT_SPENT: 'refused_grant',
  RELAYER_BUSY: 'refused_app_changed',
};

async function debitSponsor(funding: FundingController, request: FundingDebit, decide: Approval['decide']): Promise<void> {
  try {
    await funding.debit(request);
  } catch (e) {
    if (e instanceof HttpError) {
      // The ledger already holds this nonce's attempt: the first request is in flight, or was
      // paid for and its send refused or lost. Nothing is debited or sent for this one.
      if (e.message === 'FUNDING_ALREADY_DEBITED') {
        decide('refused_nonce_in_flight');
        throw new HttpError(409, 'SPONSOR_NONCE_IN_FLIGHT');
      }
      const decision = DEBIT_DECISIONS[e.message];
      if (decision) decide(decision);
    }
    throw e;
  }
}

/** For local sends the caller holds the relayer lock from the first check through broadcast. */
async function debitAndSend(ctx: SponsorContext, { account, execution, decide }: Approval, { call, resourceBounds }: Quote, debit: FundingDebit) {
  await ctx.assertPaidAvailable?.();
  // Reserve before debit so a failed nonce read is free. A failed debit or final check
  // hands back only this reservation, leaving earlier pending sends alone.
  const nonce = ctx.paymaster ? undefined : await nextRelayerNonce(ctx.relayer);
  await beforeRelayerSend(ctx.relayer, nonce, async () => {
    await debitSponsor(ctx.funding, debit, decide);
    // A failed check here keeps the debit on purpose: it is the restore fence, which keeps
    // budgets conservative until the operator has reconciled the ledger (restore-fence.ts).
    await ctx.assertPaidAvailable?.();
  });
  if (ctx.paymaster && execution) return ctx.paymaster.execute(account, execution);
  // The chain id names the transaction hash that an unsettled broadcast is asked about; without
  // one, sendRelayerCall logs relayer_send_without_chain_id and falls back to execute().
  return sendRelayerCall(ctx.relayer, ctx.provider, ctx.chainId, nonce, call, { resourceBounds, tip: 0n, ...(nonce === undefined ? {} : { nonce }) }, ctx.poolProbe);
}

/**
 * Whether a failed local send certainly put nothing in the pool: the chain does not know the
 * transaction (RelayerSendAbsent), or the gateway answered with a definite refusal or a refused
 * relayer nonce (relayerSendOutcome). A duplicate, a timeout or any other node error may hide an
 * accepted transaction, so it is not. The external paymaster's failures are all uncertain.
 */
function sentNothing(e: unknown, ctx: SponsorContext): boolean {
  if (ctx.paymaster) return false;
  return e instanceof RelayerSendAbsent || relayerSendOutcome(e) !== 'unknown';
}

async function handleSubmissionFailure(e: unknown, ctx: SponsorContext, attempt: string, decide: Approval['decide']): Promise<never> {
  // An attempt that certainly sent nothing is released, so its nonce stays payable: otherwise
  // the ledger would answer SPONSOR_NONCE_IN_FLIGHT to every retry of a nonce the chain still
  // offers, and the session could not get past it. A node failure that may hide an accepted
  // transaction stays debited and is rethrown as RPC_ERROR.
  if (sentNothing(e, ctx)) {
    // A failed release leaves the debit, the safe side; the client still hears the refusal.
    try { await ctx.funding.release?.({ kind: 'sponsor', id: attempt }); }
    catch (releaseError) { log('error', 'funding_release_failed', { kind: 'sponsor', code: errorCode(releaseError) }); }
  }
  const refusal = sponsorRefusal(e);
  if (!refusal) throw e;
  decide(refusal.decision);
  throw refusal.error;
}

async function submitSponsorship(
  ctx: SponsorContext,
  approval: Approval,
  quote: Quote,
  attempt: string,
  appKey: string | null,
  credential?: string | null,
): Promise<SponsorResult> {
  const send = () => debitAndSend(ctx, approval, quote, {
    kind: 'sponsor', account: approval.account, appKey, credential,
    maxFee: quote.fee, external: Boolean(ctx.paymaster), id: attempt, preset: approval.rule?.preset ?? null,
  });
  try {
    return ctx.paymaster ? await send() : await withRelayerLock(ctx.relayer, send);
  } catch (e) {
    return handleSubmissionFailure(e, ctx, attempt, approval.decide);
  }
}

/** `onAccepted` runs once the credential holds and its app has a budget, whatever becomes of the call. */
export async function sponsorOutsideExecution(body: SponsorRequest, appKey: string | null, ctx: SponsorContext, credential?: string | null, onAccepted?: () => void): Promise<SponsorResult> {
  const req = parseSponsorRequest(body);
  const nonce = sponsorNonce(req.calldata);
  await ctx.assertPaidAvailable?.();
  const approval = await authorizeSponsorship(req, appKey, ctx, credential, onAccepted);
  await checkAccountClass(req.account, ctx);

  const { decide, budgetName } = approval;
  try {
    await assertNonceUnused(req.account, nonce, ctx, decide);
    const quote = await estimateSponsorship(req, ctx, approval);
    const { transaction_hash } = await submitSponsorship(ctx, approval, quote, sponsorDebitId(ctx.chainId, req.account, nonce), appKey, credential);
    decide('sponsored');
    if (!ctx.paymaster) metrics.relayerTransactions.inc({ kind: 'sponsor' });
    log('info', 'sponsored', { account: req.account, tx: transaction_hash, budget: budgetName });
    return { transaction_hash };
  } catch (e) {
    if (!(e instanceof HttpError)) decide('failed');
    throw e;
  }
}
