// A sign-in that this device has seen open another account. The account address comes from the
// sign-in and the pepper, so a changed pepper (or account class) gives a returning user a new,
// empty address, and the keychain would create an account there without a word. The device keeps,
// across sign-out, which account each sign-in last opened here, and asks before creating another.
import { sameFelt } from '../../sdk/src/utils';

/** One sign-in seen on this device: a hash of its issuer and subject, never the subject itself. */
export type KnownSignIn = { subject: string; chainId: string; account: string };

/** The most sign-ins kept; the oldest goes first. */
export const KNOWN_SIGN_INS_MAX = 20;

/** SHA-256 of the issuer and the subject, as hex. Not reversible to the subject. */
export async function signInSubject(iss: string, sub: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify(['kamui.sign-in.v1', iss, sub])),
  );
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** `known` with `entry` as the latest sign-in for its subject and network. */
export function withSignIn(known: KnownSignIn[], entry: KnownSignIn): KnownSignIn[] {
  const others = known.filter((k) => !(k.subject === entry.subject && sameFelt(k.chainId, entry.chainId)));
  return [...others, entry].slice(-KNOWN_SIGN_INS_MAX);
}

/** The sign-in `entry` is for, as this device last saw it on the same network, or null. */
export function lastSignIn(known: KnownSignIn[], entry: KnownSignIn): KnownSignIn | null {
  return known.find((k) => k.subject === entry.subject && sameFelt(k.chainId, entry.chainId)) ?? null;
}

/**
 * The account to warn about before creating `account`, or null. Only when this sign-in last opened
 * another account on this network, `account` is not deployed (the sign-in is about to create it)
 * and the other one is (so there is something to go back to). A read that fails throws: a failed
 * read must never pass for "no account there", or an outage would hand a returning user a new,
 * empty account without a word. The caller says the check could not be made, and offers a retry.
 */
export async function accountLeftBehind(
  known: KnownSignIn[],
  entry: KnownSignIn,
  isDeployed: (account: string) => Promise<boolean>,
): Promise<string | null> {
  const last = lastSignIn(known, entry);
  if (!last || sameFelt(last.account, entry.account)) return null;
  if (await isDeployed(entry.account)) return null;
  return (await isDeployed(last.account)) ? last.account : null;
}
