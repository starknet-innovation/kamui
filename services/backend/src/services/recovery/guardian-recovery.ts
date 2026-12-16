// POST /recovery/guardian: the three guardian recovery calls that anyone may send and that the
// account therefore cannot sponsor itself: initiation with the guardians' approvals, finalization
// after the delay, and clearing an expired one. The relayer sends them as its own transactions,
// funded as `recovery`; the account verifies every approval, so this service only checks shapes,
// the account's class and a fee bound, and pays one attempt at a time per account, action and
// recovery nonce (another attempt only once the chain shows the earlier one failed).
import { RpcError, hash, type Account, type RpcProvider } from 'starknet';
import { clearExpiredGuardianRecoveryCall, finalizeGuardianRecoveryCall, initiateGuardianRecoveryCall, type GuardianApproval } from './guardian-calls';
import { HttpError } from '../../http';
import { errorCode, log } from '../../log';
import { metrics } from '../../metrics';
import { requireSignedFeeBounds } from './fees';
import { relayerRefusal, type SponsorResult } from './sponsor';
import { beforeRelayerSend, nextRelayerNonce, RelayerSendAbsent, relayerSendOutcome, settleFailedBroadcast, signedMaxFee, signedTransactionHash, withRelayerLock, type PoolProbe } from './transaction';
import type { GuardianRelayAttempt } from '../sponsor/funding';
import type { WalletSponsorContext } from './wallet-sponsor';
import { shortStringFelt } from '../../short-string';

export type GuardianRecoveryRequest = {
  account: string;
  action: 'initiate' | 'finalize' | 'clear';
  newKind?: string;
  newPubkey?: string[];
  expiresAt?: number;
  approvals?: GuardianApproval[];
};

const HEX = /^0x[0-9a-fA-F]{1,64}$/;
const CONTRACT_BOUND = 1n << 251n;
export const MAX_GUARDIANS = 8;
export const MAX_GUARDIAN_PUBKEY_FELTS = 8;
export const MAX_APPROVAL_FELTS = 128;
/** The contract's MAX_APPROVAL_VALIDITY. */
export const MAX_APPROVAL_VALIDITY = 86_400;
const bad = (): never => { throw new HttpError(400, 'GUARDIAN_BAD_REQUEST'); };
const felt = (v: unknown): v is string => typeof v === 'string' && HEX.test(v) && BigInt(v) !== 0n;

/** Pure shape checks before any RPC or debit; the account is the authority on everything else. */
export function parseGuardianRecovery(body: GuardianRecoveryRequest, now: number) {
  if (typeof body.account !== 'string' || !HEX.test(body.account)) throw new HttpError(400, 'BAD_ACCOUNT');
  const account = body.account;
  if (BigInt(account) === 0n || BigInt(account) >= CONTRACT_BOUND) throw new HttpError(400, 'BAD_ACCOUNT');
  if (body.action !== 'initiate' && body.action !== 'finalize' && body.action !== 'clear') bad();
  if (body.action === 'clear') return { account, action: body.action, call: clearExpiredGuardianRecoveryCall(account), expiresAt: undefined as number | undefined };
  if (!felt(body.newKind) || !Array.isArray(body.newPubkey) || body.newPubkey.length === 0 || body.newPubkey.length > MAX_GUARDIAN_PUBKEY_FELTS) bad();
  const newPubkey = body.newPubkey!;
  if (!newPubkey.every((f) => typeof f === 'string' && HEX.test(f)) || newPubkey.every((f) => BigInt(f) === 0n)) bad();
  if (body.action === 'finalize') return { account, action: body.action, call: finalizeGuardianRecoveryCall(account, body.newKind!, newPubkey), expiresAt: undefined as number | undefined };
  const expiresAt = body.expiresAt;
  if (!Number.isSafeInteger(expiresAt) || expiresAt! <= now || expiresAt! > now + MAX_APPROVAL_VALIDITY) bad();
  if (!Array.isArray(body.approvals) || body.approvals.length === 0 || body.approvals.length > MAX_GUARDIANS) bad();
  const approvals = body.approvals!;
  const seen = new Set<number>();
  for (const a of approvals) {
    if (!Number.isInteger(a?.guardianId) || a.guardianId < 0 || a.guardianId >= MAX_GUARDIANS || seen.has(a.guardianId)) bad();
    seen.add(a.guardianId);
    if (!Array.isArray(a.signature) || a.signature.length === 0 || a.signature.length > MAX_APPROVAL_FELTS || !a.signature.every((f) => typeof f === 'string' && HEX.test(f))) bad();
  }
  return { account, action: body.action, call: initiateGuardianRecoveryCall(account, body.newKind!, newPubkey, expiresAt!, approvals), expiresAt: expiresAt as number | undefined };
}

export type GuardianRecoveryContext = Omit<WalletSponsorContext, 'provider' | 'relayer'> & {
  provider: Pick<RpcProvider, 'getClassHashAt' | 'getChainId' | 'callContract' | 'getTransactionReceipt' | 'getBlock' | 'invokeSignedTx'> & Partial<Pick<RpcProvider, 'getTransactionStatus'>>;
  /** How the chain is asked about a broadcast whose answer settled nothing (tests shorten it). */
  poolProbe?: PoolProbe;
  relayer: Pick<Account, 'estimateInvokeFee' | 'getSignedTransaction'> & Partial<Pick<Account, 'getNonce'>>;
};

/**
 * Whether an earlier paid attempt of the same step can no longer succeed, from the chain alone:
 * its receipt is accepted and reverted, or (an initiation) its approvals expired before any
 * block that could still include it. Anything else, including a receipt not yet accepted, a
 * success, a missing receipt before expiry or an RPC error, leaves the step paid.
 */
async function attemptFailed(provider: GuardianRecoveryContext['provider'], last: GuardianRelayAttempt): Promise<boolean> {
  let receipt;
  try { receipt = await provider.getTransactionReceipt(last.transactionHash); }
  catch (error) {
    if (!(error instanceof RpcError && error.isType('TXN_HASH_NOT_FOUND'))) throw new HttpError(503, 'GUARDIAN_STATE_UNREADABLE');
    receipt = null;
  }
  if (receipt) {
    const accepted = 'finality_status' in receipt && ['ACCEPTED_ON_L2', 'ACCEPTED_ON_L1'].includes(receipt.finality_status);
    return accepted && 'execution_status' in receipt && receipt.execution_status === 'REVERTED';
  }
  // Never seen: possibly lost before the broadcast, possibly still on its way. The account
  // refuses an initiation whose approvals expired (`expires_at > now` on the block timestamp),
  // and block timestamps do not go back, so once the latest block is past the expiry no later
  // inclusion can succeed. Finalization and clearing carry no expiry: those wait for the operator.
  if (last.expiresAt === null) return false;
  let block;
  try { block = await provider.getBlock('latest'); } catch { throw new HttpError(503, 'GUARDIAN_STATE_UNREADABLE'); }
  return typeof block?.timestamp === 'number' && block.timestamp >= last.expiresAt;
}

/**
 * What an RPC error from the relayer's estimate or send answers on this route, or the error
 * itself when it is the node's failure and the wrapper answers RPC_ERROR. A contract refusal is
 * GUARDIAN_REFUSED for a contract or transaction execution error. The contract's reason is
 * kept private. Relayer failures, including validation of the sender, use the same codes as
 * the other sponsor routes.
 */
/** A definite refusal at admission, or a broadcast the chain does not know: nothing entered the pool. */
function sentNothing(error: unknown): boolean {
  return error instanceof RelayerSendAbsent || relayerSendOutcome(error) !== 'unknown';
}

function guardianRefusal(error: unknown): unknown {
  const refusal = error instanceof RpcError ? relayerRefusal(error, 'recovery') : null;
  if (!refusal) return error;
  return refusal.decision === 'reverted' ? new HttpError(400, 'GUARDIAN_REFUSED') : refusal.error;
}

type GuardianFunding = NonNullable<GuardianRecoveryContext['funding']>;

/** The account is deployed on this chain with the class this service sponsors. */
async function assertGuardianAccount(ctx: GuardianRecoveryContext, account: string): Promise<void> {
  if (BigInt(await ctx.provider.getChainId()) !== BigInt(ctx.chainId)) throw new HttpError(503, 'WALLET_CHAIN_MISMATCH');
  let classHash: string;
  try { classHash = await ctx.provider.getClassHashAt(account); }
  catch (error) { if (error instanceof RpcError && error.isType('CONTRACT_NOT_FOUND')) throw new HttpError(400, 'ACCOUNT_NOT_DEPLOYED'); throw error; }
  if (BigInt(classHash) !== BigInt(ctx.classHash)) throw new HttpError(400, 'WRONG_CLASS');
}

/**
 * The step's base id, the number of this attempt and its debit id, or GUARDIAN_RELAY_PENDING
 * while an earlier paid attempt of the same step may still succeed.
 */
async function nextGuardianAttempt(ctx: GuardianRecoveryContext, funding: GuardianFunding, parsed: ReturnType<typeof parseGuardianRecovery>): Promise<{ base: string; attempt: number; debitId: string }> {
  // One paid attempt at a time per account, action and recovery nonce. The nonce moves with
  // every initiation, cancellation, finalization and clearing, so a step that happened is
  // refused by the account. A step whose paid transaction failed on chain without moving the
  // nonce (an initiation included after its approvals expired) gets another attempt, debited
  // again: no refund, but no step is locked for good by one failed transaction.
  const [nonce] = await ctx.provider.callContract({ contractAddress: parsed.account, entrypoint: 'get_recovery_nonce', calldata: [] });
  if (!nonce || !HEX.test(nonce)) throw new HttpError(503, 'GUARDIAN_STATE_UNREADABLE');
  const base = hash.computePoseidonHashOnElements([shortStringFelt('kamui.guardian.v1'), ctx.chainId, parsed.account, shortStringFelt(parsed.action), nonce]);
  const last = await funding.lastGuardianRelayAttempt!(base);
  if (last && !(await attemptFailed(ctx.provider, last))) throw new HttpError(409, 'GUARDIAN_RELAY_PENDING');
  const attempt = last ? last.attempt + 1 : 0;
  // Attempt 0 keeps the id debits had before attempts were numbered, so a step paid before
  // this change is still refused by the ledger rather than paid twice.
  const debitId = attempt === 0 ? base : hash.computePoseidonHashOnElements([base, '0x' + attempt.toString(16)]);
  return { base, attempt, debitId };
}

/** When nothing entered the pool (sentNothing), forgets the attempt and its debit; a failure is logged only. */
async function forgetRefusedAttempt(funding: GuardianFunding, error: unknown, attempt: GuardianRelayAttempt, debitId: string): Promise<void> {
  if (!sentNothing(error)) return;
  try { await funding.forgetGuardianRelayAttempt?.(attempt, debitId); }
  catch (forgetError) { log('error', 'guardian_attempt_forget_failed', { code: errorCode(forgetError) }); }
}

async function fundGuardianRecovery(body: GuardianRecoveryRequest, ctx: GuardianRecoveryContext): Promise<SponsorResult> {
  const now = ctx.now ?? (() => Math.floor(Date.now() / 1000));
  const parsed = parseGuardianRecovery(body, now());
  const funding = ctx.funding;
  if (!funding || funding.durable === false || !funding.lastGuardianRelayAttempt || !funding.debitGuardianRelayAttempt) throw new HttpError(503, 'DURABLE_FUNDING_REQUIRED');
  await ctx.assertPaidAvailable?.();
  return withRelayerLock(ctx.relayer as Account, async () => {
    await ctx.assertPaidAvailable?.();
    await assertGuardianAccount(ctx, parsed.account);
    const { base, attempt, debitId } = await nextGuardianAttempt(ctx, funding, parsed);
    let estimate;
    try { estimate = await ctx.relayer.estimateInvokeFee(parsed.call, { skipValidate: false, tip: 0n }); }
    catch (error) { throw guardianRefusal(error); }
    requireSignedFeeBounds(estimate);
    // Sign in memory and record the transaction's hash with the debit, before broadcasting:
    // whatever happens to the answer, the next attempt is judged by this hash's receipt.
    // The nonce comes from the shared allocator, so a recovery that follows a sponsored send in
    // the same block does not repeat its nonce; reserved before the debit, handed back if nothing is sent.
    const relayerNonce = await nextRelayerNonce(ctx.relayer);
    const signed = await beforeRelayerSend(ctx.relayer, relayerNonce, () => ctx.relayer.getSignedTransaction(parsed.call, { resourceBounds: estimate.resourceBounds, tip: 0n, ...(relayerNonce === undefined ? {} : { nonce: relayerNonce }) }));
    const transaction_hash = signedTransactionHash(signed, ctx.chainId);
    await beforeRelayerSend(ctx.relayer, relayerNonce, async () => {
      await ctx.assertPaidAvailable?.();
      await funding.debitGuardianRelayAttempt!(
        { kind: 'recovery', account: parsed.account, maxFee: signedMaxFee(signed), id: debitId, external: false },
        { base, attempt, transactionHash: transaction_hash, expiresAt: parsed.action === 'initiate' ? parsed.expiresAt! : null },
      );
      await ctx.assertPaidAvailable?.();
    });
    // No refund after this boundary: an error can conceal a paid submission, and the next request
    // of this step is judged by this hash's receipt or expiry (attemptFailed). The one exception is
    // the gateway's definite refusal at admission (relayerSendOutcome): nothing entered the pool,
    // so the attempt and its debit are forgotten and the step can be tried again at once.
    let response;
    try { response = await ctx.provider.invokeSignedTx(signed); }
    catch (thrown) {
      // A gateway UNEXPECTED_ERROR whose hash the chain does not know sent nothing (issue #143).
      const error = await settleFailedBroadcast(ctx.relayer, relayerNonce, ctx.provider, transaction_hash, thrown, ctx.poolProbe);
      await forgetRefusedAttempt(funding, error, { base, attempt, transactionHash: transaction_hash, expiresAt: null }, debitId);
      throw guardianRefusal(error);
    }
    if (!('transaction_hash' in response) || BigInt(response.transaction_hash) !== BigInt(transaction_hash)) throw new Error('TRANSACTION_HASH_MISMATCH');
    return { transaction_hash };
  });
}

/** Fixed-label telemetry only; no approval, key or account is logged. */
export async function sponsorGuardianRecovery(body: GuardianRecoveryRequest, ctx: GuardianRecoveryContext): Promise<SponsorResult> {
  try {
    const result = await fundGuardianRecovery(body, ctx);
    metrics.relayerTransactions.inc({ kind: 'recovery' });
    return result;
  } catch (error) {
    log('warn', 'guardian recovery refused', { code: error instanceof HttpError ? error.message : 'ERROR' });
    throw error;
  }
}
