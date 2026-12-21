import { expect, test } from 'bun:test';
import { MAX_OWNERS, OWNER_KINDS, ownerKey, type OwnerRecord } from '../sdk/src';
import {
  EVICTION_REFUSED,
  OWNERS_UNCHECKED,
  OWNERS_UNREADABLE,
  evictedOwnerWords,
  evictionQuestion,
  ownerEvictedBySignIn,
  type OwnersReader,
} from './src/eviction';
import { short } from './src/explain';

const DEVICE = '0x5151';
const passkey: OwnerRecord = { slot: 0, kind: OWNER_KINDS.WEBAUTHN_P256, pubkey: ['0x1', '0x2', '0x3', '0x4'] };
const starkOwner = (slot: number, key: string): OwnerRecord => ({ slot, kind: OWNER_KINDS.STARK, pubkey: [key] });

/** An account as the reader sees it: `owners()` oldest first, `ownersDetailed()` by slot. */
function account(oldestFirst: OwnerRecord[], deployed = true): OwnersReader {
  return {
    isDeployed: async () => deployed,
    owners: async () => oldestFirst.map((owner) => ownerKey(owner.kind, owner.pubkey)),
    ownersDetailed: async () => [...oldestFirst].sort((a, b) => a.slot - b.slot),
  };
}

test('nothing is evicted from an account that does not exist, has room, or already lists this device', async () => {
  const four = [passkey, starkOwner(1, '0xa'), starkOwner(2, '0xb'), starkOwner(3, '0xc')];
  expect(await ownerEvictedBySignIn(account([], false), DEVICE)).toBeNull();
  expect(await ownerEvictedBySignIn(account(four), DEVICE)).toBeNull();
  // Full, but this device's key is among the owners (a sign-in that landed after all): no slot is taken.
  expect(await ownerEvictedBySignIn(account([...four, starkOwner(4, DEVICE)]), DEVICE)).toBeNull();
  expect(await ownerEvictedBySignIn(account([...four, starkOwner(4, '0x0000' + DEVICE.slice(2))]), DEVICE)).toBeNull();
});

test('on a full account the owner get_owners lists first goes, whatever its kind and slot', async () => {
  // The passkey is in slot 3 but was added first: the account evicts by age, not by slot.
  const full = [
    { ...passkey, slot: 3 },
    starkOwner(0, '0xa'),
    starkOwner(1, '0xb'),
    starkOwner(2, '0xc'),
    starkOwner(4, '0xd'),
  ];
  const eviction = await ownerEvictedBySignIn(account(full), DEVICE);
  expect(eviction).toEqual({
    kind: OWNER_KINDS.WEBAUTHN_P256,
    key: ownerKey(passkey.kind, passkey.pubkey),
    count: MAX_OWNERS,
  });
  expect(evictedOwnerWords(eviction!)).toBe(`the passkey ${short(ownerKey(passkey.kind, passkey.pubkey))}`);
  expect(evictionQuestion(eviction!)).toBe(
    `Your account already has 5 owners, the most it can hold. Signing in here removes the oldest one, the passkey ${short(ownerKey(passkey.kind, passkey.pubkey))}, and ends every session on your account. Continue?`,
  );

  const device = await ownerEvictedBySignIn(
    account([starkOwner(0, '0xa'), starkOwner(1, '0xb'), starkOwner(2, '0xc'), starkOwner(3, '0xd'), passkey]),
    DEVICE,
  );
  expect(evictedOwnerWords(device!)).toBe('the key of another device 0xa');
});

test('each kind of owner is named in the words of the pages, and an unknown kind is "the owner"', () => {
  const key = '0x1234567890abcdef1234567890abcdef';
  expect(evictedOwnerWords({ kind: OWNER_KINDS.STARK_SNIP12, key, count: 5 })).toBe(
    `the Starknet wallet ${short(key)}`,
  );
  expect(evictedOwnerWords({ kind: OWNER_KINDS.EIP191_SECP256K1, key, count: 5 })).toBe(
    `the Ethereum wallet ${short(key)}`,
  );
  expect(evictedOwnerWords({ kind: '0x999', key, count: 5 })).toBe(`the owner ${short(key)}`);
  expect(evictedOwnerWords({ kind: '', key, count: 5 })).toBe(`the owner ${short(key)}`);
});

test('a read that fails is passed on, never taken for a free slot', async () => {
  const failing: OwnersReader = {
    isDeployed: async () => true,
    owners: async () => {
      throw new Error('rpc');
    },
    ownersDetailed: async () => [],
  };
  await expect(ownerEvictedBySignIn(failing, DEVICE)).rejects.toThrow('rpc');
  await expect(
    ownerEvictedBySignIn(
      {
        ...failing,
        isDeployed: async () => {
          throw new Error('node');
        },
      },
      DEVICE,
    ),
  ).rejects.toThrow('node');
});

test('the sentences for the user say what did not happen and what to do', () => {
  expect(EVICTION_REFUSED).toBe(
    'Nothing was changed: this device was not added and no owner was removed. To make room, open Kamui on a device that is signed in, remove an owner you no longer use, then sign in here again.',
  );
  expect(OWNERS_UNREADABLE).toMatch(/^Kamui could not read the owners of your account/);
  expect(OWNERS_UNCHECKED).toMatch(/^Nothing was changed: this device was not added\./);
});
