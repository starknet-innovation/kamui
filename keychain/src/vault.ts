// Where the keychain keeps this device's key: IndexedDB in the keychain's own origin.
//
// A Stark-curve key cannot be a non-extractable WebCrypto key (WebCrypto has no such curve).
// So the private key is encrypted with an AES-GCM key that IS non-extractable and lives in the
// same database: the bytes on disk are useless without the browser's key store, and no page
// script can read the wrapping key's bytes. Code running in the keychain's origin can still
// ask the browser to decrypt, which is why the keychain needs a strict content security policy
// and no third-party scripts.
//
// The account record (address, pepper, recovery file) is sealed the same way, and so are the two
// things that wait here for a short time: a recovery file chosen for a sign-in, while the user
// is at the issuer, and sessions the registry has not recorded yet.
import type { KeyPair, PepperFile, RegistrySession } from '../../sdk/src';
import type { StoredOwner } from './owner';

const DATABASE = 'kamui-keychain';
const STORE = 'vault';

/**
 * Where the database is opened. The page's own IndexedDB, unless the keychain runs framed inside
 * an app's page and the browser handed it the page's unpartitioned storage (src/frame.ts).
 */
let factory: IDBFactory = indexedDB;
export function useIndexedDb(unpartitioned: IDBFactory): void {
  factory = unpartitioned;
}

type Sealed = { iv: Uint8Array; data: ArrayBuffer };

export type AccountRecord = {
  account: string;
  chainId: string;
  classHash: string;
  /** The pepper and the recovery file come from a login. A device signed in with a passkey has neither. */
  pepper?: string;
  keyVersion?: number;
  /** Built at login, when the token's claims were at hand. Holds no user id. */
  pepperFile?: PepperFile;
};

/** A guardian recovery this device started onto a fresh key of its own, until it completes or is given up. */
/**
 * A guardian recovery this device started. `expiresAt` and `recoveryNonce` are what the guardians'
 * approvals were bound to, and `transactionHash` is the relay's answer if one came: together they
 * tell when the initiation can no longer land. Records saved before they existed lack them.
 */
export type PendingGuardianRecoveryRecord = { account: string; chainId: string; classHash: string; device: KeyPair; readyAt: number; expiresAt?: number; recoveryNonce?: number; transactionHash?: string };

/**
 * A passkey added to an account from this device, so a second registration for that account can
 * exclude it. `account` is missing from records written before it was kept; those are matched to
 * an account by the account's owner list instead.
 */
export type KnownPasskey = { account?: string; credentialId: string; publicKey: { x: string; y: string } };

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function run<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const request = work(db.transaction(STORE, mode).objectStore(STORE));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

const get = <T>(key: string) => run<T | undefined>('readonly', (store) => store.get(key));
const put = (key: string, value: unknown) => run('readwrite', (store) => store.put(value, key));
const remove = (key: string) => run('readwrite', (store) => store.delete(key));

/** The non-extractable wrapping key, created on first use. */
async function wrappingKey(): Promise<CryptoKey> {
  const existing = await get<CryptoKey>('wrapping-key');
  if (existing) return existing;
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  await put('wrapping-key', key);
  return key;
}

async function seal(value: unknown): Promise<Sealed> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return { iv, data: await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await wrappingKey(), bytes) };
}

async function unseal<T>(sealed: Sealed | undefined): Promise<T | null> {
  if (!sealed) return null;
  const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: sealed.iv as BufferSource }, await wrappingKey(), sealed.data);
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

/** A key waiting for its login to finish. It replaces any earlier pending key. */
export async function savePendingGuardianRecovery(record: PendingGuardianRecoveryRecord): Promise<void> {
  await put('pending-guardian-recovery', await seal(record));
}

export async function loadPendingGuardianRecovery(): Promise<PendingGuardianRecoveryRecord | null> {
  return unseal<PendingGuardianRecoveryRecord>(await get<Sealed>('pending-guardian-recovery'));
}

export async function clearPendingGuardianRecovery(): Promise<void> {
  await remove('pending-guardian-recovery');
}

export async function savePendingDevice(device: KeyPair): Promise<void> {
  await put('pending-device', await seal(device));
}

export async function loadPendingDevice(): Promise<KeyPair | null> {
  return unseal<KeyPair>(await get<Sealed>('pending-device'));
}

/**
 * After a sign-in: the owner this device signs as (the pending key, or a passkey), with its
 * account. A device key is stored under `device`, as every earlier version of the keychain
 * stored it; a passkey under `owner`.
 */
export async function saveLogin(owner: StoredOwner, account: AccountRecord): Promise<void> {
  if (owner.kind === 'STARK') {
    await put('device', await seal({ privateKey: owner.privateKey, publicKey: owner.publicKey } satisfies KeyPair));
    await remove('owner');
  } else {
    await put('owner', await seal(owner));
    await remove('device');
  }
  await put('account', await seal(account));
  await remove('pending-device');
}

export async function loadLogin(): Promise<{ owner: StoredOwner; account: AccountRecord } | null> {
  const account = await unseal<AccountRecord>(await get<Sealed>('account'));
  if (!account) return null;
  const device = await unseal<KeyPair>(await get<Sealed>('device'));
  if (device) return { owner: { kind: 'STARK', ...device }, account };
  const owner = await unseal<StoredOwner>(await get<Sealed>('owner'));
  return owner ? { owner, account } : null;
}

/** The passkey's counter after each signature, kept for clone detection. */
export async function saveSignCount(count: number): Promise<void> {
  const owner = await unseal<StoredOwner>(await get<Sealed>('owner'));
  if (owner?.kind === 'WEBAUTHN_P256') await put('owner', await seal({ ...owner, signCount: count }));
}

/** Passkeys added from this device, for every account it has configured. Kept by `forget`. */
export async function loadKnownPasskeys(): Promise<KnownPasskey[]> {
  return (await unseal<KnownPasskey[]>(await get<Sealed>('passkeys'))) ?? [];
}

export async function saveKnownPasskeys(passkeys: KnownPasskey[]): Promise<void> {
  if (passkeys.length) await put('passkeys', await seal(passkeys));
  else await remove('passkeys');
}

/**
 * A recovery file chosen on the sign-in screen, kept while the user is at the issuer. Passing
 * null removes it. It names the user's account, so it does not stay longer than the sign-in.
 */
export async function savePendingPepperFile(file: PepperFile | null): Promise<void> {
  if (file) await put('pending-pepper-file', await seal(file));
  else await remove('pending-pepper-file');
}

/** Reads the chosen recovery file and removes it: it is used for one sign-in only. */
export async function takePendingPepperFile(): Promise<PepperFile | null> {
  const file = await unseal<PepperFile>(await get<Sealed>('pending-pepper-file'));
  await remove('pending-pepper-file');
  return file;
}

/**
 * Sessions approved on this device that the registry has not recorded yet, because it could
 * not be reached. They are shown from here and sent again on the next visit.
 */
export async function loadUnrecordedSessions(): Promise<RegistrySession[]> {
  return (await unseal<RegistrySession[]>(await get<Sealed>('unrecorded-sessions'))) ?? [];
}

export async function saveUnrecordedSessions(sessions: RegistrySession[]): Promise<void> {
  if (sessions.length) await put('unrecorded-sessions', await seal(sessions));
  else await remove('unrecorded-sessions');
}

/**
 * Guardians proposed from this device whose key is only known from a signature (an Ethereum
 * wallet), so their proposal can be found and finished after a reload without asking again.
 */
export type GuardianCandidate = { kind: string; pubkey: string[]; label: string };

export async function loadGuardianCandidates(): Promise<GuardianCandidate[]> {
  return (await unseal<GuardianCandidate[]>(await get<Sealed>('guardian-candidates'))) ?? [];
}

export async function saveGuardianCandidates(candidates: GuardianCandidate[]): Promise<void> {
  if (candidates.length) await put('guardian-candidates', await seal(candidates));
  else await remove('guardian-candidates');
}

/** Forgets this device's key and account. The key stays an owner on chain until it is removed. */
export async function forget(): Promise<void> {
  await remove('device');
  await remove('owner');
  await remove('account');
  await remove('pending-device');
  await remove('pending-guardian-recovery');
  await remove('pending-pepper-file');
  await remove('unrecorded-sessions');
  await remove('guardian-candidates');
}
