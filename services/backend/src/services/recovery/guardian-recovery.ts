// POST /recovery/guardian: the three guardian recovery calls that anyone may send and that the
// account therefore cannot sponsor itself: initiation with the guardians' approvals, finalization
// after the delay, and clearing an expired one. The relayer sends them as its own transactions,
// funded as `recovery`; the account verifies every approval, so this service only checks shapes,
// the account's class and a fee bound, and pays once per account, action and recovery nonce.
import { RpcError, hash, type Account } from 'starknet';
import { clearExpiredGuardianRecoveryCall, finalizeGuardianRecoveryCall, initiateGuardianRecoveryCall, type GuardianApproval } from '../../../../../sdk/src/guardians';
import { HttpError } from '../../http';
import { log } from '../../log';
import { metrics } from '../../metrics';
import { maxFee, requireSignedFeeBounds, type SponsorResult } from './sponsor';
import { withRelayerLock } from './transaction';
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
  if (body.action === 'clear') return { account, action: body.action, call: clearExpiredGuardianRecoveryCall(account) };
  if (!felt(body.newKind) || !Array.isArray(body.newPubkey) || body.newPubkey.length === 0 || body.newPubkey.length > MAX_GUARDIAN_PUBKEY_FELTS) bad();
  const newPubkey = body.newPubkey!;
  if (!newPubkey.every((f) => typeof f === 'string' && HEX.test(f)) || newPubkey.every((f) => BigInt(f) === 0n)) bad();
  if (body.action === 'finalize') return { account, action: body.action, call: finalizeGuardianRecoveryCall(account, body.newKind!, newPubkey) };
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
  return { account, action: body.action, call: initiateGuardianRecoveryCall(account, body.newKind!, newPubkey, expiresAt!, approvals) };
}

async function fundGuardianRecovery(body: GuardianRecoveryRequest, ctx: WalletSponsorContext): Promise<SponsorResult> {
  const now = ctx.now ?? (() => Math.floor(Date.now() / 1000));
  const parsed = parseGuardianRecovery(body, now());
  if (!ctx.funding) throw new HttpError(503, 'DURABLE_FUNDING_REQUIRED');
  await ctx.assertPaidAvailable?.();
  return withRelayerLock(ctx.relayer as Account, async () => {
    await ctx.assertPaidAvailable?.();
    if (BigInt(await ctx.provider.getChainId()) !== BigInt(ctx.chainId)) throw new HttpError(503, 'WALLET_CHAIN_MISMATCH');
    let classHash: string;
    try { classHash = await ctx.provider.getClassHashAt(parsed.account); }
    catch (error) { if (error instanceof RpcError && error.isType('CONTRACT_NOT_FOUND')) throw new HttpError(400, 'ACCOUNT_NOT_DEPLOYED'); throw error; }
    if (BigInt(classHash) !== BigInt(ctx.classHash)) throw new HttpError(400, 'WRONG_CLASS');
    // One paid attempt per account, action and recovery nonce: the nonce moves with every
    // initiation, cancellation, finalization and clearing, so a retry of the same step is free
    // to the ledger and a replay after the step happened is refused by the account.
    const [nonce] = await ctx.provider.callContract({ contractAddress: parsed.account, entrypoint: 'get_recovery_nonce', calldata: [] });
    if (!nonce || !HEX.test(nonce)) throw new HttpError(503, 'GUARDIAN_STATE_UNREADABLE');
    const debitId = hash.computePoseidonHashOnElements([shortStringFelt('kamui.guardian.v1'), ctx.chainId, parsed.account, shortStringFelt(parsed.action), nonce]);
    let estimate;
    try { estimate = await ctx.relayer.estimateInvokeFee(parsed.call, { skipValidate: false, tip: 0n }); }
    catch (error) { if (error instanceof RpcError && error.isType('CONTRACT_ERROR')) throw new HttpError(400, 'GUARDIAN_REFUSED'); throw error; }
    requireSignedFeeBounds(estimate);
    await ctx.assertPaidAvailable?.();
    await ctx.funding!.debit({ kind: 'recovery', account: parsed.account, maxFee: maxFee(estimate), id: debitId, external: false });
    await ctx.assertPaidAvailable?.();
    // No refund after this boundary: an error can conceal a paid submission.
    return ctx.relayer.execute(parsed.call, { resourceBounds: estimate.resourceBounds, tip: 0n });
  });
}

/** Fixed-label telemetry only; no approval, key or account is logged. */
export async function sponsorGuardianRecovery(body: GuardianRecoveryRequest, ctx: WalletSponsorContext): Promise<SponsorResult> {
  try {
    const result = await fundGuardianRecovery(body, ctx);
    metrics.relayerTransactions.inc({ kind: 'recovery' });
    return result;
  } catch (error) {
    log('warn', 'guardian recovery refused', { code: error instanceof HttpError ? error.message : 'ERROR' });
    throw error;
  }
}
