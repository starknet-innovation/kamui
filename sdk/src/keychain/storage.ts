import type { Call } from 'starknet';
import type { ScopedCall } from '../sessions.js';
import { sameFelt } from '../utils.js';
import { fragmentId, fromFragment, KEYCHAIN_PROTOCOL_VERSION } from './wire.js';

/** Where the app keeps a pending request and its connection. `sessionStorage` fits. */
export type KeyValueStore = { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };

export type Connection = {
  account: string;
  chainId: string;
  classHash: string;
  /** The session key pair. The private key never left this app. */
  session: {
    privateKey: string;
    publicKey: string;
    validUntil: number;
    maxCalls: number;
    /** What the session was asked to cover. Absent on a connection stored by an older SDK. */
    calls?: ScopedCall[];
    /**
     * Where `sessionCall` got to in the session's sponsored nonces, so the next call does not
     * search again. Only a hint: it is dropped when the account's nonce base no longer matches,
     * which is what happens when the session is renewed. `unsettled` is `KamuiWallet`'s: the calls
     * it signed and has no clear answer for, as `[offset, executeBefore]`.
     */
    nonces?: { base: string; next: number; exhausted?: boolean; unsettled?: [offset: number, executeBefore: number][] };
  };
};

const CONNECTION = 'kamui.connection';
export const SESSION_APPROVAL = 'kamui.approval';

const pendingKeys = {
  connect: 'kamui.pending',
  execute: 'kamui.pending.execute',
  signMessage: 'kamui.pending.sign',
};

type Pending = {
  connect: {
    id: string;
    key: { privateKey: string; publicKey: string };
    validUntil: number;
    maxCalls: number;
    calls?: ScopedCall[];
  };
  execute: { id: string };
  signMessage: { id: string };
};

export function rememberRequest<K extends keyof Pending>(store: KeyValueStore, kind: K, pending: Pending[K]): void {
  store.setItem(pendingKeys[kind], JSON.stringify(pending));
}

// A mismatch leaves the request pending. A matching answer consumes it exactly once,
// even on refusal or if the caller subsequently rejects the result payload.
export function takeAnswer<K extends keyof Pending>(fragment: string, store: KeyValueStore, kind: K) {
  const data = fromFragment(fragment) as Record<string, unknown> | null;
  if (data === null) return null;
  const key = pendingKeys[kind];
  const pendingText = store.getItem(key);
  if (!pendingText) throw new Error('keychain: an answer arrived but nothing was asked');
  const pending = JSON.parse(pendingText) as Pending[K];
  if (typeof data !== 'object' || data.v !== KEYCHAIN_PROTOCOL_VERSION || data.id !== pending.id) {
    throw new Error('keychain: the answer is not for this request');
  }
  store.removeItem(key);
  if (data.ok !== true) throw new Error(`keychain: ${typeof data.error === 'string' ? data.error : 'refused'}`);
  return { data, pending };
}

/** Stores `connection` as the app's connection, as `finishConnect` does with the one it reads. */
export function storeConnection(connection: Connection, store: KeyValueStore): void {
  store.setItem(CONNECTION, JSON.stringify(connection));
}

export function loadConnection(store: KeyValueStore): Connection | null {
  const text = store.getItem(CONNECTION);
  return text ? (JSON.parse(text) as Connection) : null;
}

/**
 * Writes `connection` over the stored one, if the store still holds a connection for the same
 * session key and deadline. A store that was emptied, or that holds a renewed session, is left
 * alone. Returns whether it wrote.
 */
export function saveConnection(connection: Connection, store: KeyValueStore): boolean {
  const stored = loadConnection(store);
  if (!stored || !sameFelt(stored.session.publicKey, connection.session.publicKey) || stored.session.validUntil !== connection.session.validUntil) return false;
  store.setItem(CONNECTION, JSON.stringify(connection));
  return true;
}

/** A session the user approved and the keychain handed back unsent: `call` puts it on the account. */
export type SessionApproval = { connection: Connection; call: Call };

export function storeSessionApproval(approval: SessionApproval, store: KeyValueStore): void {
  store.setItem(SESSION_APPROVAL, JSON.stringify(approval));
}

/**
 * The session approval this app has not seen land yet (`finishConnectApproval`), if its signature
 * still holds: the account takes it for ten minutes. One that is too old is forgotten.
 */
export function loadSessionApproval(store: KeyValueStore, now = Math.floor(Date.now() / 1000)): SessionApproval | null {
  const text = store.getItem(SESSION_APPROVAL);
  if (!text) return null;
  const approval = JSON.parse(text) as SessionApproval;
  if (Number(BigInt((approval.call.calldata as string[])[3]!)) > now) return approval;
  forgetSessionApproval(store);
  return null;
}

export function forgetSessionApproval(store: KeyValueStore): void {
  store.removeItem(SESSION_APPROVAL);
}

/** Removes the connection only: the answers the app still waits for can be read. */
export function removeConnection(store: KeyValueStore): void {
  store.removeItem(CONNECTION);
}

export function forgetConnection(store: KeyValueStore): void {
  removeConnection(store);
  forgetSessionApproval(store);
  for (const key of Object.values(pendingKeys)) store.removeItem(key);
}

/**
 * Which answer the app is waiting for, if any. Tells it which `finish…` to call.
 *
 * Pass the page's `fragment`: the answer in it names its request, and null means that it answers
 * none of the pending ones. Without it, a request the user walked away from can hide a later one
 * of another kind.
 */
export function pendingRequestKind(store: KeyValueStore, fragment?: string): keyof Pending | null {
  const id = fragment === undefined ? undefined : fragmentId(fragment);
  for (const kind of ['signMessage', 'execute', 'connect'] as const) {
    const pending = store.getItem(pendingKeys[kind]);
    if (pending && (id === undefined || (JSON.parse(pending) as { id: string }).id === id)) return kind;
  }
  return null;
}
