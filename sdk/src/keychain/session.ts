import type { Call, ProviderInterface } from 'starknet';
import { KamuiSponsorError, parseRetryAfter } from '../errors.js';
import { searchSessionNonce, sessionOutsideExecution } from '../outside.js';
import { KamuiReader } from '../reader.js';
import { sameFelt } from '../utils.js';
import { type Connection, type KeyValueStore, saveConnection } from './storage.js';

/** Whether the session still exists on the account. It dies with any change of owners. */
export async function isConnectionAlive(connection: Connection, provider: ProviderInterface): Promise<boolean> {
  const data = await new KamuiReader(provider, connection.account).session(connection.session.publicKey);
  return data.exists && data.validUntil >= Math.floor(Date.now() / 1000);
}

export type SessionCallOptions = {
  /** Never use an offset below this one. For apps that track offsets themselves. */
  fromOffset?: number;
  /** Where the connection is kept. When given, the nonce position is saved there too. */
  store?: KeyValueStore;
  /** See `SessionNonceOptions.scanGaps`. */
  scanGaps?: boolean;
};

/**
 * App side: the sponsored call for `calls`, signed by the session key and ready to hand to a
 * relayer. Returns null if the session has used all its calls: renew it with `beginExtend`.
 *
 * It remembers on `connection` (and in `options.store`, if given) which nonce it handed out, so
 * the next call reads the account twice: once for the session's nonce base, once to check the
 * next nonce. Without that memory it searches the range in about `2·log2(used)` reads. Do not
 * prepare two calls at once from the same connection: they would get the same nonce.
 */
export async function sessionCall(
  connection: Connection,
  calls: Call[],
  provider: ProviderInterface,
  options: number | SessionCallOptions = {},
): Promise<{ call: Call; offset: number } | null> {
  const { fromOffset = 0, store, scanGaps }: SessionCallOptions = typeof options === 'number' ? { fromOffset: options } : options;
  const session = connection.session;
  const reader = new KamuiReader(provider, connection.account);
  const base = await reader.sessionNonceBase(session.publicKey);
  const known = session.nonces && sameFelt(session.nonces.base, base) ? session.nonces : undefined;
  const remember = (next: number, exhausted?: boolean) => {
    session.nonces = { base, next, ...(exhausted ? { exhausted } : {}) };
    if (store) saveConnection(connection, store);
  };

  // A used nonce stays used, so a range found full stays full until the base changes.
  if (known?.exhausted) return null;
  const next = await searchSessionNonce(reader, BigInt(base), session.maxCalls, fromOffset, { hint: known?.next, scanGaps });
  if (!next) {
    if (scanGaps !== false && fromOffset <= 0) remember(session.maxCalls, true);
    return null;
  }
  remember(next.offset + 1);
  const call = sessionOutsideExecution({ chainId: connection.chainId, account: connection.account, calls, session, nonce: next.nonce });
  return { call, offset: next.offset };
}

/**
 * Hands an `execute_from_outside_v2` call to a relayer over HTTP: `POST {url}` with
 * `{ account, calldata }`. A refusal, a failed request or an answer without a hash throws a
 * `KamuiSponsorError` (`code`, `status`, `retryAfterMs`, `detail`); `describeSponsorError(code)`
 * says what to do. A call that is not an outside execution is a plain `Error` (misuse).
 */
export async function sponsor(url: string, call: Call, send: (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<Response> = (u, i) => fetch(u, i)): Promise<string> {
  if (call.entrypoint !== 'execute_from_outside_v2') throw new Error('sponsor: only outside executions can be sponsored');
  let response: Response;
  try {
    response = await send(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: call.contractAddress, calldata: call.calldata }),
    });
  } catch (cause) {
    // The browser's own failure (offline, CORS, DNS): nothing reached the route.
    throw new KamuiSponsorError('NETWORK', 0, { detail: cause instanceof Error ? cause.message : String(cause), cause });
  }
  const body = (await response.json().catch(() => ({}))) as { transaction_hash?: unknown; error?: unknown };
  if (!response.ok) {
    // A cross-origin answer hides `retry-after` unless the route exposes it: fall back to the backend's own values.
    const fallbackMs = (code: string) => (code === 'RELAYER_BUSY' ? 1_000 : response.status === 429 || response.status === 503 ? 60_000 : undefined);
    const header = parseRetryAfter(response.headers?.get('retry-after'));
    if (typeof body.error !== 'string') throw new KamuiSponsorError('HTTP_ERROR', response.status, { retryAfterMs: header ?? fallbackMs(''), message: `sponsor: ${response.status}` });
    // `REVERTED: Kamui: invalid session` is the code, then the contract's reason.
    const colon = body.error.indexOf(':');
    const code = colon < 0 ? body.error : body.error.slice(0, colon);
    const detail = colon < 0 ? undefined : body.error.slice(colon + 1).trim();
    throw new KamuiSponsorError(code, response.status, { retryAfterMs: header ?? fallbackMs(code), detail, message: `sponsor: ${body.error}` });
  }
  if (typeof body.transaction_hash !== 'string') throw new KamuiSponsorError('NO_TRANSACTION_HASH', response.status, { message: 'sponsor: no transaction hash in the answer' });
  return body.transaction_hash;
}
