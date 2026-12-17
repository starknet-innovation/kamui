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

/**
 * The account to warn about before creating `account`, or null. Only when this sign-in last opened
 * another account on this network, `account` is not deployed (the sign-in is about to create it)
 * and the other one is (so there is something to go back to). A failed read counts as deployed for
 * `account` and as missing for the other: no warning then, the sign-in goes on as before.
 */
export async function accountLeftBehind(
  known: KnownSignIn[],
  entry: KnownSignIn,
  isDeployed: (account: string) => Promise<boolean>,
): Promise<string | null> {
  const last = known.find((k) => k.subject === entry.subject && sameFelt(k.chainId, entry.chainId));
  if (!last || sameFelt(last.account, entry.account)) return null;
  if (await isDeployed(entry.account).catch(() => true)) return null;
  return (await isDeployed(last.account).catch(() => false)) ? last.account : null;
}
