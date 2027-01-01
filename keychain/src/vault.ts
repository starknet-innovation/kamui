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
import { noteAlsoLater } from './ui';
import { t } from './i18n';
import type { KnownSignIn } from './returning';
import { restoreRecovery, storedRecovery, type PendingGuardianRecoveryRecord, type StoredGuardianRecovery } from './guardian-recovery-state';

const DATABASE = 'kamui-keychain';
const STORE = 'vault';

type Sealed = { iv: Uint8Array; data: ArrayBuffer };

export type AccountRecord = {
  account: string;
  chainId: string;
  /** The class the account runs, as last read: an upgrade changes it (`noteAccountClass`). */
  classHash: string;
  /** The class the account was deployed with, which gives its address. Missing when unknown or the same. */
  classAtBirth?: string;
  /** Identifies this local login even when the same account signs in again. */
  loginId?: string;
  /** The pepper and the recovery file come from a login. A device signed in with a passkey has neither. */
  pepper?: string;
  keyVersion?: number;
  /** Built at login, when the token's claims were at hand. Holds no user id. */
  pepperFile?: PepperFile;
  /** Unix seconds when the user confirmed keeping a copy outside the browser. */
  recoveryFileConfirmedAt?: number;
  /**
   * When this device got in through a guardian recovery, if it did. The account page then points
   * at the owners from before, which the recovery left listed, until they are removed or the
   * note is dismissed.
   */
  recoveredAt?: number;
  /**
   * When this account was created to replace one on a legacy class, the account it replaces,
   * until the user finishes moving (src/migration.ts). The replaced login itself is kept under
   * `previous`, so this device can still sign for it. `classHash` is its class at birth.
   */
  movingFrom?: { account: string; classHash: string; movedAt?: number };
  /** The sign-in's hashed issuer and subject (`returning.ts`), so a login resumed after a reload is remembered too. */
  signInSubject?: string;
  /** Only on the pending account: this sign-in waits for the period its owners chose (login-waiting.ts), Unix seconds. */
  loginWait?: { readyAt: number; endsAt: number };
};

/** The login this device replaced by creating an account on the current class. */
export type PreviousLogin = { owner: StoredOwner; account: AccountRecord };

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

type SubmissionEntry = { revision: string; sealed: Sealed };

export async function readSubmission<T>(key: string): Promise<{ revision: string; value: T } | null> {
  const entry = await get<SubmissionEntry>(key);
  if (!entry) return null;
  const value = await unseal<T>(entry.sealed);
  return value === null ? null : { revision: entry.revision, value };
}

export async function submissionKeys(prefix: string): Promise<string[]> {
  const keys = await run('readonly', (store) => store.getAllKeys(IDBKeyRange.bound(prefix, `${prefix}\uffff`)));
  return keys as string[];
}

// Encrypt outside the transaction, then compare and write inside one transaction across tabs.
// Wait for commit before handing any signed authorization to the relayer.
export async function writeSubmission(key: string, expected: string | null, value: unknown): Promise<boolean> {
  const entry = value === null ? null : { revision: crypto.randomUUID(), sealed: await seal(value) };
  return compareAndWrite<SubmissionEntry>(key, (current) => (current?.revision ?? null) === expected, entry);
}

async function compareAndWrite<T>(key: string, matches: (current: T | undefined) => boolean, value: T | null): Promise<boolean> {
  const db = await open();
  try {
    return await new Promise<boolean>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      const read = store.get(key);
      let written = false;
      read.onsuccess = () => {
        if (!matches(read.result as T | undefined)) return;
        if (value !== null) store.put(value, key);
        else store.delete(key);
        written = true;
      };
      tx.oncomplete = () => resolve(written);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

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

// Each seal has a fresh IV, so it also identifies the version read before encryption.
function replaceSealed(key: string, previous: Sealed, replacement: Sealed): Promise<boolean> {
  return compareAndWrite<Sealed>(key, (current) => previous.iv.every((byte, index) => byte === current?.iv[index]), replacement);
}

async function unsealAccount(sealed: Sealed): Promise<AccountRecord | null> {
  const account = await unseal<AccountRecord>(sealed);
  // Give existing logins a stable identity from their seal until the first account update stores it.
  if (account) account.loginId ??= sealed.iv.join('.');
  return account;
}

export async function savePendingGuardianRecovery(record: PendingGuardianRecoveryRecord): Promise<void> {
  await put('pending-guardian-recovery', await seal(storedRecovery(record)));
}

export async function observePendingGuardianRecovery(device: KeyPair, readyAt: number): Promise<void> {
  const key = 'pending-guardian-recovery';
  const sealed = await get<Sealed>(key);
  if (!sealed) return;
  const saved = await unseal<StoredGuardianRecovery>(sealed);
  if (!saved || saved.device.publicKey !== device.publicKey) return;
  const current = restoreRecovery(saved);
  if (current.phase === 'observed' && current.readyAt === readyAt) return;
  await replaceSealed(key, sealed, await seal(storedRecovery({ ...current, phase: 'observed', readyAt })));
}

export async function loadPendingGuardianRecovery(): Promise<PendingGuardianRecoveryRecord | null> {
  const record = await unseal<StoredGuardianRecovery>(await get<Sealed>('pending-guardian-recovery'));
  return record && restoreRecovery(record);
}

/**
 * Changes the kept recovery of `device` to what `change` makes of it, unless another tab changes
 * it first: then `change` gets that one. Returns what is kept, null when nothing is.
 */
export async function changePendingGuardianRecovery(
  device: KeyPair,
  change: (current: PendingGuardianRecoveryRecord) => PendingGuardianRecoveryRecord,
): Promise<PendingGuardianRecoveryRecord | null> {
  const key = 'pending-guardian-recovery';
  for (;;) {
    const sealed = await get<Sealed>(key);
    const saved = await unseal<StoredGuardianRecovery>(sealed);
    if (!sealed || !saved) return null;
    const current = restoreRecovery(saved);
    if (current.device.publicKey !== device.publicKey) return current;
    const next = change(current);
    if (next === current || (await replaceSealed(key, sealed, await seal(storedRecovery(next))))) return next;
  }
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
export async function saveLogin(owner: StoredOwner, account: AccountRecord, { consumePending = false } = {}): Promise<void> {
  if (owner.kind === 'STARK') {
    await put('device', await seal({ privateKey: owner.privateKey, publicKey: owner.publicKey } satisfies KeyPair));
    await remove('owner');
  } else {
    await put('owner', await seal(owner));
    await remove('device');
  }
  await put('account', await seal({ ...account, loginId: crypto.randomUUID() }));
  // Only the OAuth sign-in that keeps the pending key as its owner can consume it.
  if (consumePending) await consumePendingLogin();
}

/** Forgets the key and account of a sign-in in progress, once that sign-in has been stored (as the login or as the previous one). */
export async function consumePending(): Promise<void> {
  await consumePendingLogin();
}

async function consumePendingLogin(): Promise<void> {
  await remove('pending-device');
  await remove('pending-account');
}

export async function savePrevious(login: PreviousLogin): Promise<void> {
  await put('previous', await seal(login));
}

export async function loadPrevious(): Promise<PreviousLogin | null> {
  return unseal<PreviousLogin>(await get<Sealed>('previous'));
}

/** Keeps the class the chain reports for the signed-in account, when it was upgraded since the last visit. */
export async function noteAccountClass(record: AccountRecord, classHash: string): Promise<void> {
  const sealed = await get<Sealed>('account');
  if (!sealed) return;
  const current = await unsealAccount(sealed);
  if (!current || current.loginId !== record.loginId) return;
  await replaceSealed('account', sealed, await seal({ ...current, classHash }));
}

/** Records that the funds were moved, while the login that moved them is still current. */
export async function markMoved(record: AccountRecord): Promise<boolean> {
  const sealed = await get<Sealed>('account');
  if (!sealed) return false;
  const current = await unsealAccount(sealed);
  if (!current?.movingFrom || current.loginId !== record.loginId) return false;
  const movedAt = Math.floor(Date.now() / 1000);
  const stored = await replaceSealed('account', sealed, await seal({ ...current, movingFrom: { ...current.movingFrom, movedAt } }));
  if (stored) record.movingFrom = { ...current.movingFrom, movedAt };
  return stored;
}

/** Ends the move: the account record forgets what it replaced, and the previous login is removed from this device. */
export async function finishMoving(record: AccountRecord): Promise<boolean> {
  const sealed = await get<Sealed>('account');
  if (!sealed) return false;
  const current = await unsealAccount(sealed);
  if (!current || current.loginId !== record.loginId) return false;
  const { movingFrom: _moving, ...rest } = current;
  const stored = await replaceSealed('account', sealed, await seal(rest));
  if (stored) {
    await remove('previous');
    delete record.movingFrom;
  }
  return stored;
}

export async function dismissRecoveryNotice(record: AccountRecord): Promise<boolean> {
  const sealed = await get<Sealed>('account');
  if (!sealed) return false;
  const current = await unsealAccount(sealed);
  if (!current || current.loginId !== record.loginId || current.recoveredAt !== record.recoveredAt) return false;
  return replaceSealed('account', sealed, await seal({ ...current, recoveredAt: undefined }));
}

/** Saves the user's confirmation only while the login that showed the file is still current. */
export async function confirmRecoveryFileSaved(account: AccountRecord): Promise<boolean> {
  const sealed = await get<Sealed>('account');
  if (!sealed) return false;
  const current = await unsealAccount(sealed);
  if (!current?.pepperFile || current.loginId !== account.loginId) return false;
  const confirmedAt = current.recoveryFileConfirmedAt ?? Math.floor(Date.now() / 1000);
  const stored = await replaceSealed('account', sealed, await seal({ ...current, recoveryFileConfirmedAt: confirmedAt }));
  if (stored) account.recoveryFileConfirmedAt = confirmedAt;
  return stored;
}

export async function loadLogin(): Promise<{ owner: StoredOwner; account: AccountRecord } | null> {
  const sealed = await get<Sealed>('account');
  if (!sealed) return null;
  const account = await unsealAccount(sealed);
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

/** Which account each sign-in last opened on this device (`returning.ts`). Kept by `forget`. */
export async function loadKnownSignIns(): Promise<KnownSignIn[]> {
  return (await unseal<KnownSignIn[]>(await get<Sealed>('sign-ins'))) ?? [];
}

export async function saveKnownSignIns(signIns: KnownSignIn[]): Promise<void> {
  if (signIns.length) await put('sign-ins', await seal(signIns));
  else await remove('sign-ins');
}

/**
 * What this browser remembers after a cancel was sent from here, per account and network: when,
 * and the owners at that time. Later owners that are not the result of a change made in this
 * browser were changed from elsewhere (recovery-controller.ts). Kept by `forget`: the sign-in
 * page needs it once this device is no longer an owner.
 */
export type CancelledRecovery = {
  /** Unix seconds, on the chain's clock. */
  at: number;
  /** The owners anchor, and the block it was read at: an earlier block says nothing about a change. Older records have no block. */
  anchor: string;
  block?: number;
  /** Whether a recovery started by a sign-in was cancelled, not only ones by the guardians. Holds once the cancel is confirmed. */
  override: boolean;
  /** How it ended, when the account showed it. Without it nothing may say that the user cancelled. */
  outcome?: 'cancelled' | 'completed';
  /** The block of a cancel that went through, until the account was read again after it. */
  landedIn?: number;
};

type AccountId = Pick<AccountRecord, 'chainId' | 'account'>;
const cancelledKey = ({ chainId, account }: AccountId) => `cancelled-recovery:${BigInt(chainId)}:${BigInt(account)}`;

/** Null when there is none, or when it cannot be read: it only ever adds a notice to a page. */
export async function loadCancelledRecovery(id: AccountId): Promise<CancelledRecovery | null> {
  try {
    const record = await unseal<CancelledRecovery>(await get<Sealed>(cancelledKey(id)));
    if (!record || typeof record.at !== 'number' || typeof record.anchor !== 'string') return null;
    BigInt(record.anchor);
    return typeof record.block === 'number' ? record : { ...record, block: undefined };
  } catch {
    return null;
  }
}

/** Null removes it. Storage that refuses must not turn a recovery that was cancelled into an error. */
export async function saveCancelledRecovery(id: AccountId, record: CancelledRecovery | null): Promise<void> {
  try {
    if (!record) await remove(cancelledKey(id));
    else await put(cancelledKey(id), await seal(record));
  } catch { /* the next visit then has nothing to compare with */ }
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

export function queueSession(session: RegistrySession, preserveExisting = false): Promise<SessionUpload> {
  return updateUploads((entries) => {
    const index = entries.findIndex((entry) => BigInt(entry.session.publicKey) === BigInt(session.publicKey));
    if (preserveExisting && index >= 0) return entries[index]!;
    const next = queued(session);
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
  await remove('previous');
  await remove('pending-device');
  await remove('pending-account');
  await remove('pending-guardian-recovery');
  await remove('pending-pepper-file');
  await withQueueLock(() => remove(SESSION_QUEUE));
  await remove('guardian-candidates');
}


/**
 * Asks the browser to keep this site's storage, now that this device holds a key worth keeping.
 * Browsers decide on their own rules: Chrome answers without asking, Firefox asks the user and
 * answers only when they press Allow or Block, which may be never. So nothing waits for the
 * answer. A browser that says no, or cannot be asked, gets one line under the success line saying
 * what removes the key. Called once per sign-in, after `noteDone`.
 */
export function askToKeepStorage(): void {
  const noteAlso = noteAlsoLater();
  const ask = async () => {
    let kept = false;
    try {
      const storage = navigator.storage;
      kept = Boolean(storage && ((await storage.persisted()) || (await storage.persist())));
    } catch { /* not available here: the hint says so */ }
    if (!kept) noteAlso(t.storageHint);
  };
  void ask();
}
