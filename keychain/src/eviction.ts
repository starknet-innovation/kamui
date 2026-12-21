// What a sign-in costs on an account that is full: the owner it replaces. The account keeps at
// most MAX_OWNERS owners, and a login that adds a device key to a full set replaces the owner with
// the smallest `added_at`, whatever its kind (`add_recovered_owner` in contracts/src/owners.cairo).
// That can be a passkey or a wallet the user relies on, so the keychain names it and asks first.
import { MAX_OWNERS, OWNER_KINDS, ownerKey, type KamuiReader, type OwnerRecord } from '../../sdk/src';
import { sameFelt } from '../../sdk/src/utils';
import { short } from './explain';

/** The owner a sign-in would replace: its kind, the key the account lists it under, and how many owners there are. */
export type Eviction = { kind: string; key: string; count: number };

/** The reads the check needs; `KamuiReader` has them. */
export type OwnersReader = Pick<KamuiReader, 'isDeployed' | 'owners' | 'ownersDetailed'>;

/**
 * The owner that adding `deviceKey` to the account would replace, or null when nothing would be:
 * the account does not exist yet, has room, or already lists the key (a sign-in that finished
 * after all, or a retried one). `get_owners` lists keys oldest first, which is the order the
 * contract evicts in, so the first key listed is the one that goes. A read that fails throws:
 * the caller must not take a failed read for a free slot.
 */
export async function ownerEvictedBySignIn(reader: OwnersReader, deviceKey: string): Promise<Eviction | null> {
  if (!(await reader.isDeployed())) return null;
  const [keys, owners] = await Promise.all([reader.owners(), reader.ownersDetailed()]);
  if (keys.length < MAX_OWNERS) return null;
  const listed = (owner: OwnerRecord) =>
    sameFelt(owner.kind, OWNER_KINDS.STARK) && sameFelt(owner.pubkey[0] ?? '0x0', deviceKey);
  if (owners.some(listed)) return null;
  const oldest = keys[0]!;
  const owner = owners.find((candidate) => sameFelt(ownerKey(candidate.kind, candidate.pubkey), oldest));
  return { kind: owner?.kind ?? '', key: oldest, count: keys.length };
}

/** Each kind of owner as the question names it, in the words the pages use (vocabulary.md). */
const KIND_WORDS: [string, string][] = [
  [OWNER_KINDS.STARK, 'the key of another device'],
  [OWNER_KINDS.WEBAUTHN_P256, 'the passkey'],
  [OWNER_KINDS.STARK_SNIP12, 'the Starknet wallet'],
  [OWNER_KINDS.EIP191_SECP256K1, 'the Ethereum wallet'],
];

/** The owner as the question names it: its kind in words, and the short form of its key. */
export function evictedOwnerWords(eviction: Eviction): string {
  const what = (eviction.kind && KIND_WORDS.find(([kind]) => sameFelt(kind, eviction.kind))?.[1]) || 'the owner';
  return `${what} ${short(eviction.key)}`;
}

/** The question asked before a sign-in replaces an owner. */
export function evictionQuestion(eviction: Eviction): string {
  return `Your account already has ${eviction.count} owners, the most it can hold. Signing in here removes the oldest one, ${evictedOwnerWords(eviction)}, and ends every session on your account. Continue?`;
}

/** What the page says when the user does not want the owner removed. */
export const EVICTION_REFUSED =
  'Nothing was changed: this device was not added and no owner was removed. To make room, open Kamui on a device that is signed in, remove an owner you no longer use, then sign in here again.';

/** What the page asks when the owners could not be read. */
export const OWNERS_UNREADABLE =
  'Kamui could not read the owners of your account on Starknet, so it cannot tell whether signing in here would remove one of them. Nothing was changed.';

/** What the page says when the user gives up on reading the owners. */
export const OWNERS_UNCHECKED =
  'Nothing was changed: this device was not added. Sign in again when Starknet can be reached.';
