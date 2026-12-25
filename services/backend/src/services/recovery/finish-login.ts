// POST /recovery/login: finishes a login that waited (contracts/src/social/component.cairo,
// `set_login_delay`), for an account whose owners chose a waiting period. Anyone may send the call,
// so the account cannot sponsor it itself: the relayer sends it, funded as `recovery`, like the
// guardian steps (guardian-recovery.ts). The account verifies the signature. A recovery through
// another app waits in the same record, and is not paid for here.
import { RpcError, hash, type Call } from 'starknet';
import { HttpError } from '../../http';
import { errorCode, log } from '../../log';
import { metrics } from '../../metrics';
import { shortStringFelt } from '../../short-string';
import { payRecoveryStep, type GuardianRecoveryContext, type StepCodes } from './guardian-recovery';
import type { SponsorResult } from './sponsor';

export type FinishLoginRequest = { account: string; newPubkey: string; signature: [string, string] };

const LOGIN_CODES: StepCodes = {
  refused: () => new HttpError(400, 'LOGIN_REFUSED'),
  pending: () => new HttpError(409, 'LOGIN_RELAY_PENDING'),
  unreadable: () => new HttpError(503, 'LOGIN_STATE_UNREADABLE'),
};
const HEX = /^0x[0-9a-fA-F]{1,64}$/;
const CONTRACT_BOUND = 1n << 251n;
const felt = (value: unknown): value is string => typeof value === 'string' && HEX.test(value) && BigInt(value) !== 0n;
const hex = (value: string) => '0x' + BigInt(value).toString(16);

/** `finalize_override_recovery(new_pubkey, signature)`. A test checks it against the SDK's builder. */
export function parseFinishLogin(body: FinishLoginRequest): { account: string; newPubkey: string; call: Call } {
  const { account, newPubkey, signature } = body;
  if (!felt(account) || BigInt(account) >= CONTRACT_BOUND) throw new HttpError(400, 'BAD_ACCOUNT');
  if (!felt(newPubkey) || !Array.isArray(signature) || signature.length !== 2 || !signature.every(felt))
    throw new HttpError(400, 'LOGIN_BAD_REQUEST');
  const calldata = [hex(newPubkey), '0x2', ...signature.map(hex)];
  return { account, newPubkey, call: { contractAddress: account, entrypoint: 'finalize_override_recovery', calldata } };
}

/** `count` felts from a view, or LOGIN_STATE_UNREADABLE. A class without the view has no login that waits. */
async function view(
  ctx: GuardianRecoveryContext,
  account: string,
  entrypoint: string,
  count: number,
): Promise<bigint[]> {
  let answer: string[];
  try {
    answer = await ctx.provider.callContract({ contractAddress: account, entrypoint, calldata: [] });
  } catch (error) {
    if (error instanceof RpcError && error.isType('ENTRYPOINT_NOT_FOUND'))
      throw new HttpError(409, 'LOGIN_NOT_WAITING');
    throw error;
  }
  if (answer.length !== count || !answer.every((value) => HEX.test(value))) throw LOGIN_CODES.unreadable();
  return answer.map(BigInt);
}

/** The step: this key's login waits on the account and its time is up. Named by the record, so a later login is another step. */
async function loginBase(ctx: GuardianRecoveryContext, account: string, newPubkey: string): Promise<string> {
  const [, , , isLogin] = await view(ctx, account, 'get_login_delay', 4);
  const [readyAt, commitment, live] = await view(ctx, account, 'get_pending_override_recovery', 3);
  const [anchor] = await view(ctx, account, 'get_owners_anchor', 1);
  const expected = hash.computePoseidonHashOnElements([newPubkey, '0x' + anchor!.toString(16)]);
  if (isLogin !== 1n || live !== 1n || commitment !== BigInt(expected)) throw new HttpError(409, 'LOGIN_NOT_WAITING');
  const now = ctx.now?.() ?? Math.floor(Date.now() / 1000);
  if (BigInt(now) < readyAt!) throw new HttpError(409, 'LOGIN_NOT_READY');
  return hash.computePoseidonHashOnElements([
    shortStringFelt('kamui.login.v1'),
    ctx.chainId,
    account,
    '0x' + commitment.toString(16),
    '0x' + readyAt!.toString(16),
  ]);
}

/** Fixed-label telemetry only; no key or account is logged. */
export async function sponsorFinishLogin(
  body: FinishLoginRequest,
  ctx: GuardianRecoveryContext,
): Promise<SponsorResult> {
  try {
    const { account, newPubkey, call } = parseFinishLogin(body);
    const result = await payRecoveryStep(
      { account, call, expiresAt: null, codes: LOGIN_CODES, base: () => loginBase(ctx, account, newPubkey) },
      ctx,
    );
    metrics.relayerTransactions.inc({ kind: 'recovery' });
    return result;
  } catch (error) {
    log('warn', 'finishing a login refused', { code: errorCode(error) });
    throw error;
  }
}
