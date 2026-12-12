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
import { noteAlso } from './ui';
import { restoreRecovery, storedRecovery, type PendingGuardianRecoveryRecord, type StoredGuardianRecovery } from './guardian-recovery-state';

const DATABASE = 'kamui-keychain';
const STORE = 'vault';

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
  /**
   * When this device got in through a guardian recovery, if it did. The account page then points
   * at the owners from before, which the recovery left listed, until they are removed or the
   * note is dismissed.
   */
  recoveredAt?: number;
};

/**
 * A passkey added to an account from this device, so a second registration for that account can
 * exclude it. `account` is missing from records written before it was kept; those are matched to
 * an account by the account's owner list instead.
 */
export type KnownPasskey = { account?: string; credentialId: string; publicKey: { x: string; y: string } };

/** What the browser said when its storage refused, behind a prefix explain.ts turns into a sentence. */
const storageError = (error: unknown) => {
  const named = error as { name?: unknown; message?: unknown } | null;
  return new Error(`storage: ${typeof named?.name === 'string' ? named.name : 'Error'}: ${typeof named?.message === 'string' ? named.message : String(error)}`);
};

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    // Storage switched off, or a webview without IndexedDB: nothing can be kept here.
    if (typeof indexedDB === 'undefined') return reject(new Error('storage: indexedDB is unavailable'));
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DATABASE, 1);
    } catch (error) {
      return reject(storageError(error));
    }
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(storageError(request.error));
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

export async function savePendingGuardianRecovery(record: PendingGuardianRecoveryRecord): Promise<void> {
  await put('pending-guardian-recovery', await seal(storedRecovery(record)));
}

export async function loadPendingGuardianRecovery(): Promise<PendingGuardianRecoveryRecord | null> {
  const record = await unseal<StoredGuardianRecovery>(await get<Sealed>('pending-guardian-recovery'));
  return record && restoreRecovery(record);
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
 * The account a pending key is being added to, known once the issuer has answered and before
 * the proof starts. It is what lets the next visit tell whether a sign-in that was interrupted
 * between proving and the account change landing did land after all. Null removes it.
 */
export async function savePendingAccount(record: AccountRecord | null): Promise<void> {
  if (record) await put('pending-account', await seal(record));
  else await remove('pending-account');
}

export async function loadPendingAccount(): Promise<AccountRecord | null> {
  return unseal<AccountRecord>(await get<Sealed>('pending-account'));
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
  await remove('pending-account');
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

const SESSION_QUEUE = 'unrecorded-sessions';

export type SessionUpload = {
  revision: string;
  session: RegistrySession;
  phase: 'queued' | 'uploading' | 'retryable';
};

function queued(session: RegistrySession): SessionUpload {
  return { revision: crypto.getRandomValues(new Uint32Array(4)).join('-'), session, phase: 'queued' };
}

// Browsers without Web Locks can still reconcile and forget sessions, but can
// serialize queue edits only within this tab.
let localEdits = Promise.resolve();
async function withQueueLock<T>(work: () => Promise<T>): Promise<T> {
  if (navigator.locks) return navigator.locks.request(SESSION_QUEUE, work);
  const next = localEdits.then(work);
  localEdits = next.then(() => {}, () => {});
  return next;
}

// Sealing is asynchronous and cannot run inside a live IndexedDB transaction. Serialize
// the whole read/modify/write across tabs, never holding this lock over a registry call.
async function updateUploads<T>(edit: (entries: SessionUpload[]) => T): Promise<T> {
  return withQueueLock(async () => {
    const saved = await unseal<(RegistrySession | SessionUpload)[]>(await get<Sealed>(SESSION_QUEUE)) ?? [];
    // Give pre-queue records stable revisions before any caller takes a snapshot.
    const entries = saved.map((item) => 'revision' in item ? item : queued(item));
    const before = JSON.stringify(saved);
    const result = edit(entries);
    if (JSON.stringify(entries) !== before) {
      if (entries.length) await put(SESSION_QUEUE, await seal(entries));
      else await remove(SESSION_QUEUE);
    }
    return result;
  });
}

export const pendingUploads = () => updateUploads((entries) => entries);

export function queueSession(session: RegistrySession): Promise<SessionUpload> {
  return updateUploads((entries) => {
    const next = queued(session);
    const index = entries.findIndex((entry) => BigInt(entry.session.publicKey) === BigInt(session.publicKey));
    if (index < 0) entries.push(next);
    else entries[index] = next;
    return next;
  });
}

// An abandoned 'uploading' revision can start again once its tab releases the upload
// lock. A renewal always has a new revision, even if its contents are identical.
export function transitionUpload(revision: string, event: 'start' | 'failed' | 'registered' | 'expired' | 'revoked'): Promise<boolean> {
  return updateUploads((entries) => {
    const index = entries.findIndex((entry) => entry.revision === revision);
    if (index < 0) return false;
    const entry = entries[index]!;
    if (event === 'start') entry.phase = 'uploading';
    else if (event === 'revoked') entries.splice(index, 1);
    else if (entry.phase !== 'uploading') return false;
    else if (event === 'failed') entry.phase = 'retryable';
    else entries.splice(index, 1);
    return true;
  });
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
  await remove('pending-account');
  await remove('pending-guardian-recovery');
  await remove('pending-pepper-file');
  await withQueueLock(() => remove(SESSION_QUEUE));
  await remove('guardian-candidates');
}

const STORAGE_HINT = 'This browser has not promised to keep Kamui\'s data for this site. A private window drops it when it closes, and clearing site data removes it; either signs this device out until you sign in again.';

/**
 * Asks the browser to keep this site's storage, now that this device holds a key worth keeping.
 * Browsers decide on their own rules (Chrome often says no without asking, Firefox may ask); a
 * browser that says no, or cannot be asked, gets one line under the success line saying what
 * removes the key. Called once per sign-in, after `noteDone`.
 */
export async function askToKeepStorage(): Promise<void> {
  let kept = false;
  try {
    const storage = navigator.storage;
    kept = Boolean(storage && ((await storage.persisted()) || (await storage.persist())));
  } catch { /* not available here: the hint says so */ }
  if (!kept) noteAlso(STORAGE_HINT);
}
