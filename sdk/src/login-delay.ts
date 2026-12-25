// The waiting period for logins (contracts/src/social/component.cairo, class version 2): off until
// an owner turns it on. With it, a login on a new device waits before it adds that device, and any
// owner can cancel it meanwhile.
import { hash, type Call } from 'starknet';
import { KamuiReader, type LoginDelay } from './reader.js';
import { sameFelt, toHex } from './utils.js';

/** A waiting period is 0 (none) or between these two, in seconds. */
export const MIN_LOGIN_DELAY_SECONDS = 86_400;
export const MAX_LOGIN_DELAY_SECONDS = 604_800;
/** A new period takes effect after this long, or after the period in force if that is longer. */
export const LOGIN_DELAY_NOTICE_SECONDS = 172_800;
/** How long a login whose time is up can still be finished. After that the user signs in again. */
export const LOGIN_FINISH_WINDOW_SECONDS = 604_800;

/**
 * Asks for a waiting period of `seconds`, 0 for none. Must be sent by the account itself, signed by
 * an owner. Asking for the period in force drops a request that has not taken effect.
 */
export function setLoginDelayCall(account: string, seconds: number): Call {
  if (
    seconds !== 0 &&
    !(Number.isInteger(seconds) && seconds >= MIN_LOGIN_DELAY_SECONDS && seconds <= MAX_LOGIN_DELAY_SECONDS)
  ) {
    throw new Error(
      `login delay: ${seconds} seconds is not 0 or between ${MIN_LOGIN_DELAY_SECONDS} and ${MAX_LOGIN_DELAY_SECONDS}`,
    );
  }
  return { contractAddress: account, entrypoint: 'set_login_delay', calldata: [toHex(seconds)] };
}

/** When a change asked for now would take effect, in seconds from now. */
export const loginDelayNotice = (current: Pick<LoginDelay, 'delay'>): number =>
  Math.max(current.delay, LOGIN_DELAY_NOTICE_SECONDS);

/**
 * `finalize_override_recovery(new_pubkey, signature)`: adds the device of a login whose time is up.
 * Anyone may send it. `signature` is `signNewOwner` at the account's current owners anchor.
 */
export function finishLoginCall(account: string, newPublicKey: string, signature: readonly [string, string]): Call {
  return {
    contractAddress: account,
    entrypoint: 'finalize_override_recovery',
    calldata: [toHex(newPublicKey), '0x2', ...signature.map((felt) => toHex(felt))],
  };
}

/** A login that waits: Unix seconds on the chain's clock. */
export type WaitingLogin = { readyAt: number; endsAt: number };

/**
 * The login of `publicKey` that waits on `reader`'s account, or null: none waits, it is another
 * key's, or it can no longer be finished.
 */
export async function waitingLogin(reader: KamuiReader, publicKey: string): Promise<WaitingLogin | null> {
  const delay = await reader.loginDelay();
  if (!delay?.pendingIsLogin) return null;
  const [pending, anchor] = await Promise.all([reader.pendingLogin(), reader.ownersAnchor()]);
  if (!pending.live || !sameFelt(pending.commitment, hash.computePoseidonHashOnElements([publicKey, anchor])))
    return null;
  return { readyAt: pending.readyAt, endsAt: pending.readyAt + LOGIN_FINISH_WINDOW_SECONDS };
}
