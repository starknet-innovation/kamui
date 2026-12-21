import type { BigNumberish } from 'starknet';
import { MAX_SESSION_SCOPE_ENTRIES } from '../constants.js';
import type { ScopedCall, SpendingLimit } from '../sessions.js';
import { newKeyPair, randomFelt, toHex } from '../utils.js';
import { type Connection, type KeyValueStore, rememberRequest, storeConnection, takeAnswer } from './storage.js';
import { type ConnectRequest, isHex, toFragment } from './wire.js';

export type ConnectOptions = {
  keychainUrl: string;
  redirectUri: string;
  appName?: string;
  /** Unix seconds. */
  validUntil: number;
  maxCalls: number;
  /** Fee cap per self-paid transaction, in fri. Leave at 0 for a sponsored-only session. */
  maxFeePerTx?: BigNumberish;
  /** The scope to ask for. May be left out when `preset` names one; with both, the preset wins unless `override` is set. */
  calls?: ScopedCall[];
  limits?: SpendingLimit[];
  /** A reviewed preset's id. The keychain uses its scope for the current network when it has one. */
  preset?: string;
  /** Ask for `calls` and `limits` as given even where the preset has a scope. The user sees the request as unverified. */
  override?: boolean;
};

/**
 * App side, step 1: creates a session key, remembers it, and returns the keychain address to
 * send the user to (`location.assign(url)`).
 */
export function beginConnect(options: ConnectOptions, store: KeyValueStore): string {
  return connectUrl(options, newKeyPair(), store);
}

/**
 * App side: asks the user to renew the session of `connection`, keeping its key. Returns the
 * keychain address to send the user to; read the answer with `finishConnect`, as for a first
 * connection. Use it when the session is about to run out of calls or to expire.
 *
 * It is a connect request for a key the account already knows. The user sees the whole request
 * again and approves it once; the account then replaces the session: a new deadline, a fresh
 * range of `maxCalls` calls, and spending windows that start again. Calls signed for the old
 * session and not yet sent are refused afterwards. Until the user approves, and if they deny,
 * the stored connection is left as it is.
 */
export function beginExtend(connection: Connection, options: ConnectOptions, store: KeyValueStore): string {
  const { privateKey, publicKey } = connection.session;
  return connectUrl(options, { privateKey, publicKey }, store);
}

function connectUrl(options: ConnectOptions, key: { privateKey: string; publicKey: string }, store: KeyValueStore): string {
  const calls = options.calls ?? [];
  if (calls.length === 0 && options.preset === undefined) throw new Error('keychain: a connect request needs calls or a preset');
  if (options.override && options.preset === undefined) throw new Error('keychain: override needs a preset');
  const request: ConnectRequest = {
    v: 1,
    id: randomFelt(),
    redirectUri: options.redirectUri,
    appName: options.appName,
    ...(options.preset !== undefined ? { preset: options.preset } : {}),
    ...(options.override ? { override: true } : {}),
    session: {
      publicKey: key.publicKey,
      validUntil: options.validUntil,
      maxCalls: options.maxCalls,
      maxFeePerTx: toHex(options.maxFeePerTx ?? 0),
      calls,
      limits: (options.limits ?? []).map((limit) => ({
        token: limit.token,
        maxPerCall: toHex(limit.maxPerCall),
        maxPerWindow: toHex(limit.maxPerWindow),
        windowSeconds: limit.windowSeconds,
      })),
    },
  };
  rememberRequest(store, 'connect', {
    id: request.id, key, validUntil: options.validUntil, maxCalls: options.maxCalls, calls: request.session.calls,
  });
  return `${options.keychainUrl.replace(/\/$/, '')}/connect${toFragment(request)}`;
}

/**
 * App side, step 2: reads the keychain's answer from the URL fragment. Returns the connection,
 * or null when the fragment is not an answer. Throws if the user refused, if the keychain
 * reported an error, or if the answer is not for the pending request.
 */
export function finishConnect(fragment: string, store: KeyValueStore): Connection | null {
  const answer = takeAnswer(fragment, store, 'connect');
  if (!answer) return null;
  const { data, pending } = answer;
  if (!isHex(data.account) || !isHex(data.chainId) || !isHex(data.classHash)) throw new Error('keychain: the answer is malformed');
  // A preset's scope replaced what was asked: the keychain says what the session covers.
  let calls = pending.calls;
  if (data.calls !== undefined) {
    if (!Array.isArray(data.calls) || data.calls.length === 0 || data.calls.length > MAX_SESSION_SCOPE_ENTRIES ||
        !data.calls.every((call: any) => isHex(call?.to) && typeof call?.entrypoint === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(call.entrypoint))) {
      throw new Error('keychain: the answer is malformed');
    }
    calls = data.calls.map((call: ScopedCall) => ({ to: call.to, entrypoint: call.entrypoint }));
  }
  const connection: Connection = {
    account: data.account,
    chainId: data.chainId,
    classHash: data.classHash,
    session: {
      ...pending.key,
      validUntil: pending.validUntil,
      maxCalls: pending.maxCalls,
      ...(calls ? { calls } : {}),
    },
  };
  storeConnection(connection, store);
  return connection;
}
