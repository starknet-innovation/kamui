import type { BigNumberish, Call, ProviderInterface } from 'starknet';
import { MAX_SESSION_SCOPE_ENTRIES } from '../constants.js';
import { approvedSession, parseOutsideExecution } from '../paymaster.js';
import { KamuiReader } from '../reader.js';
import { KamuiSponsorError } from '../service-error.js';
import type { ScopedCall, SpendingLimit } from '../sessions.js';
import { newKeyPair, randomFelt, sameFelt, toHex } from '../utils.js';
import { certainlyNotSent } from './sends.js';
import { sponsor } from './session.js';
import { type Connection, type KeyValueStore, type SessionApproval, forgetSessionApproval, rememberRequest, storeConnection, storeSessionApproval, takeAnswer } from './storage.js';
import { type ConnectRequest, isHex, toFragment } from './wire.js';

export type ConnectOptions = {
  keychainUrl: string;
  redirectUri: string;
  appName?: string;
  /** The app's language as a BCP 47 tag (`es`, `es-MX`). The keychain shows its screens in it when it can. */
  lang?: string;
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
  /**
   * `'app'`: your app pays for putting the session on the account. The keychain signs the approval
   * and hands it back unsent: read the answer with `finishConnectApproval` and send it with
   * `sendSessionApproval`. Without it the keychain sends it and Kamui pays, within its own limits.
   */
  send?: 'app';
  /**
   * A one-time sign-up pass, which your server gets from Kamui's `/apps/pass` with your app's
   * credential. If the user has to create an account or sign in first, that counts against your
   * app's own sign-up allowance instead of the limits everyone shares. Kamui pays either way, and a
   * pass that no longer works changes nothing else. Get it before the user clicks.
   */
  pass?: string;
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
    ...(options.lang !== undefined ? { lang: options.lang } : {}),
    ...(options.preset !== undefined ? { preset: options.preset } : {}),
    ...(options.override ? { override: true } : {}),
    ...(options.send === 'app' ? { send: 'app' as const } : {}),
    ...(options.pass !== undefined ? { pass: options.pass } : {}),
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
 *
 * For a request made with `send: 'app'`, use `finishConnectApproval`.
 */
export function finishConnect(fragment: string, store: KeyValueStore): Connection | null {
  const finished = finishConnectApproval(fragment, store);
  if (!finished) return null;
  if (finished.call) throw new Error("keychain: this session is not on the account yet: read the answer to a request with send: 'app' with finishConnectApproval");
  return finished.connection;
}

/** What `finishConnectApproval` read. `call` is null when the session is already on the account. */
export type ConnectApproval = SessionApproval | { connection: Connection; call: null };

/** The signed approval out of an answer, checked to be one of the very session that was asked for. */
function handedBackApproval(account: string, calldata: unknown, publicKey: string): Call {
  try {
    const { calls } = parseOutsideExecution(calldata as string[]);
    const session = approvedSession({ account, calls });
    if (session && sameFelt(session.publicKey, publicKey)) {
      return { contractAddress: account, entrypoint: 'execute_from_outside_v2', calldata: [...(calldata as string[])] };
    }
  } catch { /* not an outside execution */ }
  throw new Error('keychain: the answer is malformed');
}

/**
 * App side, step 2 for a request made with `send: 'app'`: as `finishConnect`, and with the signed
 * approval in `call` when the keychain handed it back unsent. The session does not exist then, and
 * `connection` is not stored as the app's: `sendSessionApproval` sends `call` and stores it. Until
 * then the approval is kept in `store` (`loadSessionApproval`), so a reload does not lose it.
 *
 * `call` is null when there is nothing left to send: an older keychain sent the approval itself, or
 * it had already landed. The connection is stored then.
 */
export function finishConnectApproval(fragment: string, store: KeyValueStore): ConnectApproval | null {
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
  if (data.calldata === undefined) {
    storeConnection(connection, store);
    forgetSessionApproval(store);
    return { connection, call: null };
  }
  const approval = { connection, call: handedBackApproval(data.account, data.calldata, pending.key.publicKey) };
  storeSessionApproval(approval, store);
  return approval;
}

export type SendSessionApprovalOptions = {
  /** Your sponsor route, or a function that sends the call and returns its transaction hash. */
  sponsor: string | ((call: Call) => Promise<string>);
  /** Reads the account, to see the session land. */
  provider: ProviderInterface;
  store: KeyValueStore;
  /** How long to wait for the approval to land. Default: 60 seconds. */
  timeoutMs?: number;
  /** How often the account is read. Default: 2 seconds. */
  pollMs?: number;
};

/** How long an approval is still looked for after a send that failed without a clear no. */
const UNCLEAR_MS = 15_000;

/** Whether the route said no: a refusal the SDK knows, or any other 4xx. 409 means "sent before". */
const refused = (error: unknown) =>
  certainlyNotSent(error) || (error instanceof KamuiSponsorError && error.status >= 400 && error.status < 500 && error.status !== 409);

/**
 * App side: sends a session approval the keychain handed back (`finishConnectApproval`) through your
 * sponsor route, waits until the account has taken it, stores the connection and returns it.
 *
 * Throws what the route refused with, or an `Error` when the approval did not land in time or was
 * undone on chain. The approval stays in `store` until it lands, is undone or is ten minutes old,
 * so calling this again with `loadSessionApproval(store)` is safe: the account takes it once.
 */
export async function sendSessionApproval(approval: SessionApproval, options: SendSessionApprovalOptions): Promise<Connection> {
  const { connection, call } = approval;
  const { provider, store, timeoutMs = 60_000, pollMs = 2_000 } = options;
  const reader = new KamuiReader(provider, connection.account);
  const nonce = (call.calldata as string[])[1]!;
  // The account records the nonce in the transaction that makes the session, and in no other. A
  // node that cannot be read says nothing.
  const landed = () => reader.isOutsideNonceAvailable(nonce).then((free) => !free, () => false);
  const undone = (error: unknown) => {
    forgetSessionApproval(store);
    return error;
  };

  let transaction: string | null = null;
  let failure: unknown = null;
  let patience = timeoutMs;
  try {
    transaction = typeof options.sponsor === 'string' ? await sponsor(options.sponsor, call) : await options.sponsor(call);
  } catch (error) {
    failure = error;
    // A second send of an approval that landed (after a reload, say) reverts too: look for it first.
    const reverts = error instanceof KamuiSponsorError && error.code === 'REVERTED';
    patience = reverts ? 2 * pollMs : refused(error) ? 0 : Math.min(timeoutMs, UNCLEAR_MS);
  }

  const deadline = Date.now() + patience;
  while (true) {
    if (await landed()) {
      storeConnection(connection, store);
      forgetSessionApproval(store);
      return connection;
    }
    if (transaction !== null && (await reverted(provider, transaction))) {
      throw undone(new Error('keychain: the session approval was undone on chain'));
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  if (failure instanceof KamuiSponsorError && failure.code === 'REVERTED') throw undone(failure);
  throw failure ?? new Error('keychain: the session approval has not landed yet');
}

/** Whether the node reports the transaction as reverted. A node that cannot say is a no. */
async function reverted(provider: ProviderInterface, transaction: string): Promise<boolean> {
  try {
    const receipt = (await provider.getTransactionReceipt(transaction)) as { execution_status?: string };
    return receipt.execution_status === 'REVERTED';
  } catch {
    return false;
  }
}
