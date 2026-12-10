// A Kamui session behind the standard Starknet wallet interface: an object with `request`, `on`
// and `off` (the get-starknet "window object" shape), so wallet libraries can drive a session
// without knowing about the redirect helpers in ./keychain.
//
// What is different from an extension wallet:
//
//   - Connecting leaves the page, by default. `connect()` sends the user to the keychain and never
//     settles; the answer is picked up by `resume()` on the next page load. With `mode: 'popup'`
//     or `mode: 'frame'` the keychain opens over the page instead and the promises settle
//     (./popup, ./frame).
//   - The app holds a session key, not the account. Calls inside the session are signed here and
//     sent without asking; anything else is refused with a `KamuiWalletError`, never silently
//     turned into a prompt.
//
// No React and no wallet library in here. The wallet-standard adapter for Starknet Start is
// ./starknet-start.
import type { Call, ProviderInterface, TypedData } from 'starknet';
import {
  beginConnect,
  beginExecute,
  beginExtend,
  finishConnect,
  finishExecute,
  forgetConnection,
  isConnectionAlive,
  loadConnection,
  pendingRequestKind,
  saveConnection,
  sessionCall,
  sponsor,
  storeConnection,
  type ConnectOptions,
  type Connection,
  type KeyValueStore,
} from './keychain.js';
import { KeychainFrameError, connectWithFrame, executeWithFrame, extendWithFrame, prepareFrame, type FrameOptions } from './frame.js';
import { sessionSignTypedData, typedDataFelt } from './messages.js';
import { connectWithPopup, executeWithPopup, extendWithPopup, type PopupOptions } from './popup.js';
import { KamuiReader } from './reader.js';
import { SessionAccount, SessionSigner, createSessionAccount } from './sessionAccount.js';
import { sameFelt } from './utils.js';

type Scope = Connection['session']['calls'];
/** What a renewal may have registered as its scope; `verify` when it must be read back from the account. */
type Scopes = { candidates: Scope[]; verify: boolean };

/**
 * The scopes a renewal whose answer was lost may have registered. Without a preset (or with
 * `override`) it is the one asked for. A preset's scope replaces what was asked when the keychain
 * has one, and only the lost answer said which: the scope this connection had under the preset,
 * then the one asked for, each checked against the account.
 */
function renewalScopes(connection: Connection, options: ConnectOptions): Scopes {
  if (options.preset === undefined || options.override) return { candidates: [options.calls], verify: false };
  return { candidates: [connection.session.calls, options.calls], verify: true };
}
import { renewedConnection, watchSession, type SessionEnd, type WatchSessionOptions } from './watch.js';

export const KAMUI_WALLET_ID = 'kamui';

const ICON =
  'data:image/svg+xml;base64,' +
  btoa(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#e2502f"/>' +
      '<path d="M10 7v18M22 7l-9 9 9 9" fill="none" stroke="#fff" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  );

export type KamuiWalletErrorCode =
  /** There is no session. Call `connect()`. */
  | 'NOT_CONNECTED'
  /** A call is not one the session was approved for. `error.calls` lists them. */
  | 'OUT_OF_SCOPE'
  /** The session has used all its `maxCalls` sponsored calls. Connect again for a new one. */
  | 'SESSION_EXHAUSTED'
  /** The session is past its `validUntil`. Connect again for a new one. */
  | 'SESSION_EXPIRED'
  /** A wallet request a session cannot serve (declaring, deploying, another chain, a message for another chain). */
  | 'UNSUPPORTED';

/** Why the wallet refused, as a `code` to branch on. `name` is always `KamuiWalletError`. */
export class KamuiWalletError extends Error {
  override readonly name = 'KamuiWalletError';

  constructor(
    readonly code: KamuiWalletErrorCode,
    message: string,
    /** For `OUT_OF_SCOPE`: the calls the session does not cover. */
    readonly calls: Call[] = [],
  ) {
    super(message);
  }
}

/** What the wallet needs from the page. The default uses `window`; tests pass their own. */
export type KamuiPage = {
  /** The URL fragment, `#…` included. */
  fragment(): string;
  /** Removes the keychain's answer from the address bar. */
  clearFragment(): void;
  /** Where the keychain sends the user back to. No fragment. */
  redirectUri(): string;
  /** Leaves the page. */
  navigate(url: string): void;
};

export function browserPage(): KamuiPage {
  const here = () => `${window.location.origin}${window.location.pathname}`;
  return {
    fragment: () => window.location.hash,
    clearFragment: () => window.history.replaceState(null, '', here() + window.location.search),
    redirectUri: here,
    navigate: (url) => window.location.assign(url),
  };
}

export type KamuiSessionRequest = Omit<ConnectOptions, 'keychainUrl' | 'redirectUri'>;

export type KamuiWalletOptions = {
  /** The keychain, e.g. `https://sepolia.kamui.page`. */
  keychainUrl: string;
  /** Reads the account: whether the session is alive, and its next sponsored nonce. */
  provider: ProviderInterface;
  /** The session to ask for. A function is called at connect time, so `validUntil` can be relative to now. */
  session: KamuiSessionRequest | (() => KamuiSessionRequest);
  /**
   * How calls are paid for. A URL is your sponsor route (`POST { account, calldata }`); a
   * function hands the signed outside execution to your own relayer and returns the transaction
   * hash. Leave it out for self-paid session transactions, which need `maxFeePerTx` above zero
   * and STRK on the account.
   */
  sponsor?: string | ((call: Call) => Promise<string>);
  /** Where the session key and connection are kept. Defaults to `localStorage`. */
  store?: KeyValueStore;
  /** Defaults to `browserPage()`. */
  page?: KamuiPage;
  /**
   * How the keychain is shown. `redirect` (default): the page leaves for the keychain and comes
   * back, and `connect`, `renew` and `approveInKeychain` never settle. `popup`: the keychain opens
   * in a popup and they settle; a blocked popup falls back to the redirect. `frame`: the keychain
   * opens in a frame over the page and they settle; nothing is reloaded.
   */
  mode?: 'redirect' | 'popup' | 'frame';
  /** Popup mode settings. */
  popup?: PopupOptions;
  /** Frame mode settings. */
  frame?: FrameOptions;
};

/** The calls of a `wallet_addInvokeTransaction` request. */
type WalletApiCall = { contract_address: string; entry_point: string; calldata?: string[] };
type WalletRequest = { type: string; params?: unknown };
type WalletEvent = 'accountsChanged' | 'networkChanged';
type WalletListener = (...args: any[]) => void;

/** The calls of `calls` that `connection`'s session was not approved for. Empty if the scope is unknown. */
export function callsOutsideSession(connection: Connection, calls: Call[]): Call[] {
  const scope = connection.session.calls;
  if (!scope) return [];
  return calls.filter((call) => !scope.some((allowed) => allowed.entrypoint === call.entrypoint && sameFelt(allowed.to, call.contractAddress)));
}

export class KamuiWallet {
  readonly id = KAMUI_WALLET_ID;
  readonly name = 'Kamui';
  readonly version = '1';
  readonly icon = ICON;

  private readonly options: KamuiWalletOptions;
  private current: Connection | null = null;
  private resuming: Promise<Connection | null> | undefined;
  private resumeError: string | null = null;
  private approved: string | null = null;
  private ended: SessionEnd | null = null;
  /** Each active `watch`: how to move it onto another connection, and how to cancel it. */
  private readonly watches = new Map<(connection: Connection) => void, () => void>();
  /** A popup or frame renewal in flight (`renew`), until it settles. */
  private renewal: Promise<Connection> | null = null;
  /**
   * A frame renewal that ended with `outcome-unknown` before the chain showed it: the connection
   * it would give. If the watch later sees the session replaced and the chain shows this one, the
   * wallet carries on with it instead of ending the session. `nonceBase` is the session's nonce
   * base before the renewal: every registration moves it, so it tells the renewal apart from the
   * session it replaces even when both have the same deadline.
   */
  private unsettled: { connection: Connection; scopes: Scopes; nonceBase: string | null } | null = null;
  /** Sponsored calls go one at a time, so two of them never sign the same nonce. */
  private queue: Promise<unknown> = Promise.resolve();
  private readonly listeners: Record<WalletEvent, Set<WalletListener>> = { accountsChanged: new Set(), networkChanged: new Set() };

  constructor(options: KamuiWalletOptions) {
    this.options = options;
    // get-starknet and starknet.js call these detached from the object.
    this.request = this.request.bind(this);
    this.on = this.on.bind(this);
    this.off = this.off.bind(this);
  }

  private get store(): KeyValueStore {
    return this.options.store ?? globalThis.localStorage;
  }

  private get page(): KamuiPage {
    return this.options.page ?? browserPage();
  }

  /** False on a server, where there is no page to redirect and nowhere to keep the session. */
  available(): boolean {
    if (this.options.store && this.options.page) return true;
    return typeof window !== 'undefined' && typeof globalThis.localStorage !== 'undefined';
  }

  /** The live session, once `resume()` or `connect()` has found one. */
  get connection(): Connection | null {
    return this.current;
  }

  /** Why the last trip to the keychain did not succeed, e.g. "keychain: denied by the user". */
  get error(): string | null {
    return this.resumeError;
  }

  /** How the watched session ended (`watch`), until the wallet is disconnected. */
  get lastEnd(): SessionEnd | null {
    return this.ended;
  }

  /** Hash of the transaction the user approved in the keychain just before this page load. */
  get lastApproved(): string | null {
    return this.approved;
  }

  /**
   * Picks up where the page left off. Run once per page load (later calls return the same
   * result): reads the keychain's answer from the URL fragment if the user just came back, removes
   * it from the address bar, loads the stored connection and checks on chain that the session is
   * still alive. Never redirects and never throws: a refusal is in `error`.
   */
  resume(): Promise<Connection | null> {
    this.resuming ??= this.readPage().then((connection) => (this.current = connection));
    return this.resuming;
  }

  private async readPage(): Promise<Connection | null> {
    if (!this.available()) return null;
    // In frame mode the keychain is loaded now, hidden, so the first request finds it ready.
    if (this.options.mode === 'frame' && typeof document !== 'undefined') {
      try {
        prepareFrame(this.options.keychainUrl, this.options.frame);
      } catch { /* no page to mount in: the request mounts it later */ }
    }
    const { store, page } = this;
    const fragment = page.fragment();
    let fresh: Connection | null = null;
    try {
      if (pendingRequestKind(store) === 'execute') {
        this.approved = finishExecute(fragment, store)?.transactionHash ?? null;
      } else {
        fresh = finishConnect(fragment, store);
      }
    } catch (error) {
      this.resumeError = (error as Error).message;
    }
    if (fragment.includes('kamui=')) page.clearFragment();

    const connection = fresh ?? loadConnection(store);
    if (!connection) return null;
    try {
      // A session ends when it expires, when it is revoked, and when the user adds or removes a device.
      if (await isConnectionAlive(connection, this.options.provider)) return connection;
      forgetConnection(store);
      return null;
    } catch (error) {
      // The node could not be asked. Keep the stored session: it may well be alive.
      this.resumeError = `could not check the session: ${(error as Error).message}`;
      return null;
    }
  }

  /**
   * The session, asking the user for one if there is none. With a live session this settles at
   * once. Without one it sends the user to the keychain and never settles: the page is going
   * away, and `resume()` finishes the job when the user is back.
   */
  async connect(): Promise<Connection> {
    const existing = await this.resume();
    if (existing) return existing;
    if (this.current) return this.current;
    const options = this.connectOptions();
    if (this.options.mode === 'popup') return this.adopt(() => connectWithPopup(options, this.store, this.options.popup));
    if (this.options.mode === 'frame') return this.adopt(() => connectWithFrame(options, this.store, this.options.frame));
    this.page.navigate(beginConnect(options, this.store));
    return new Promise<never>(() => {});
  }

  private connectOptions(): ConnectOptions {
    const { session } = this.options;
    const request = typeof session === 'function' ? session() : session;
    return { ...request, keychainUrl: this.options.keychainUrl, redirectUri: this.page.redirectUri() };
  }

  /** Runs a popup or frame request for a connection and takes its answer as the live session. */
  private async adopt(run: () => Promise<Connection>): Promise<Connection> {
    try {
      const connection = await run();
      this.carryOn(connection);
      this.resumeError = null;
      this.emit('accountsChanged', [connection.account]);
      return connection;
    } catch (error) {
      this.resumeError = (error as Error).message;
      throw error;
    }
  }

  /**
   * Sends the user to the keychain to renew the session under the key it already has: a new
   * deadline and a fresh count of calls, from the `session` option. In redirect mode this leaves
   * the page and never settles; `resume()` picks the renewed session up when the user is back.
   * In popup and frame mode it resolves with the renewed session. If the user denies it, the
   * session stays as it was.
   */
  async renew(): Promise<Connection> {
    const connection = this.connected();
    const options = this.connectOptions();
    if (this.options.mode === 'popup') return this.renewing(this.adopt(() => extendWithPopup(connection, options, this.store, this.options.popup)));
    if (this.options.mode === 'frame') {
      return this.renewing(
        this.adopt(async () => {
          // Read before anything is posted, so the renewal cannot have landed yet.
          const nonceBase = await this.nonceBase(connection);
          return extendWithFrame(connection, options, this.store, this.options.frame).catch((error) => this.renewalOutcome(error, connection, options, nonceBase));
        }),
      );
    }
    this.page.navigate(beginExtend(connection, options, this.store));
    return new Promise<never>(() => {});
  }

  /**
   * A frame renewal the app aborted or timed out after the user approved it, with no answer from
   * the keychain (`outcome-unknown`). The renewal keeps the session key, so the chain tells
   * whether it landed: if it did, the renewed connection is stored and taken as the answer; if
   * not (yet), the error stands and the wallet remembers the renewal, so that a `replaced` seen
   * later is taken for it rather than for the session's end.
   */
  private async renewalOutcome(error: unknown, connection: Connection, options: ConnectOptions, nonceBase: string | null): Promise<Connection> {
    if (!(error instanceof KeychainFrameError) || error.code !== 'outcome-unknown') throw error;
    const renewed: Connection = {
      account: connection.account,
      chainId: connection.chainId,
      classHash: connection.classHash,
      session: {
        privateKey: connection.session.privateKey,
        publicKey: connection.session.publicKey,
        validUntil: options.validUntil,
        maxCalls: options.maxCalls,
      },
    };
    const scopes = renewalScopes(connection, options);
    const landed = await this.landed(renewed, scopes, nonceBase);
    if (landed) {
      storeConnection(landed, this.store);
      return landed;
    }
    this.unsettled = { connection: renewed, scopes, nonceBase };
    throw error;
  }

  /** The session's nonce base, or null when the node cannot be asked. */
  private async nonceBase(connection: Connection): Promise<string | null> {
    try {
      return await new KamuiReader(this.options.provider, connection.account).sessionNonceBase(connection.session.publicKey);
    } catch {
      return null;
    }
  }

  /**
   * The renewal to `connection` (without its scope), if it is on chain: the account holds the
   * session with its deadline, registered again since `before` (its nonce base moved). A deadline
   * alone cannot tell, since a renewal may keep it. Its scope is the first of `scopes.candidates`
   * with exactly the account's number of entries, each of them allowed (so not a part of a wider
   * scope), or the only one when there is nothing to choose.
   * Null when it has not landed, no candidate matches, the node cannot be asked or `before` is unknown.
   */
  private async landed(connection: Connection, scopes: Scopes, before: string | null): Promise<Connection | null> {
    if (before === null) return null;
    try {
      const reader = new KamuiReader(this.options.provider, connection.account);
      const key = connection.session.publicKey;
      const [data, base] = await Promise.all([reader.session(key), reader.sessionNonceBase(key)]);
      if (!data.exists || data.validUntil !== connection.session.validUntil || BigInt(base) === BigInt(before)) return null;
      const scoped = (calls: Scope) => ({ ...connection, session: { ...connection.session, ...(calls ? { calls } : {}) } });
      if (!scopes.verify) return scoped(scopes.candidates[0]);
      for (const calls of scopes.candidates) {
        // The whole scope, not a part of it: as many entries as the account registered, each allowed.
        if (!calls || calls.length === 0 || calls.length !== data.scopeEntries) continue;
        const allowed = await Promise.all(calls.map((call) => reader.isSessionCallAllowed(key, call.to, call.entrypoint)));
        if (allowed.every(Boolean)) return scoped(calls);
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Marks a popup or frame renewal as in flight until it settles. The keychain registers the
   * renewal on chain before it answers, so a watch can see it (`replaced`) before the renewed
   * connection is stored; the watch waits for the renewal instead of ending the session.
   */
  private renewing(adopting: Promise<Connection>): Promise<Connection> {
    this.renewal = adopting;
    const settled = () => {
      if (this.renewal === adopting) this.renewal = null;
    };
    adopting.then(settled, settled);
    return adopting;
  }

  /** Forgets the session key. The session itself stays on the account until it expires or the user revokes it. */
  disconnect(): void {
    this.drop(null);
  }

  /**
   * Takes `connection` as the live session in place of the current one (a renewal, or a first
   * connection), and moves every active watch onto it: a watch left on the connection it replaced
   * would stop at the renewal's own `replaced` and leave the new session unwatched.
   */
  private carryOn(connection: Connection): void {
    this.current = connection;
    this.unsettled = null;
    this.resuming = Promise.resolve(connection);
    for (const restart of [...this.watches.keys()]) restart(connection);
  }

  private drop(end: SessionEnd | null): void {
    // No session to watch any more: the watches end here, and a later connection starts its own.
    for (const cancel of [...this.watches.values()]) cancel();
    this.watches.clear();
    if (this.available()) forgetConnection(this.store);
    this.current = null;
    this.unsettled = null;
    this.resuming = Promise.resolve(null);
    this.ended = end;
    this.emit('accountsChanged', []);
  }

  private connected(): Connection {
    if (!this.current) throw new KamuiWalletError('NOT_CONNECTED', 'kamui: not connected');
    return this.current;
  }

  /**
   * Sends calls inside the session: signed here with the session key, no prompt. Throws a
   * `KamuiWalletError` before anything is sent when a call is outside the session
   * (`OUT_OF_SCOPE`), when the session has expired (`SESSION_EXPIRED`) or when it has used all
   * its sponsored calls (`SESSION_EXHAUSTED`).
   */
  async execute(calls: Call | Call[]): Promise<{ transaction_hash: string }> {
    const connection = this.connected();
    const list = Array.isArray(calls) ? calls : [calls];
    if (connection.session.validUntil <= Math.floor(Date.now() / 1000)) {
      throw new KamuiWalletError('SESSION_EXPIRED', 'kamui: this session has expired: connect again');
    }
    const outside = callsOutsideSession(connection, list);
    if (outside.length > 0) {
      const names = outside.map((call) => `${call.entrypoint} on ${call.contractAddress}`).join(', ');
      throw new KamuiWalletError(
        'OUT_OF_SCOPE',
        `kamui: the session does not cover ${names}. Ask for it when connecting, or have it approved in the keychain (approveInKeychain).`,
        outside,
      );
    }

    const { sponsor: route, provider } = this.options;
    if (route === undefined) {
      const account = createSessionAccount({
        provider,
        address: connection.account,
        sessionPrivateKey: connection.session.privateKey,
        validUntil: connection.session.validUntil,
      });
      const { transaction_hash } = await account.execute(list);
      return { transaction_hash };
    }

    const send = async () => {
      // `sessionCall` keeps its place on the connection, tied to the session's nonce base: a
      // renewed session has another base, so a place kept from before the renewal is not used.
      const prepared = await sessionCall(connection, list, provider);
      if (!prepared) {
        saveConnection(connection, this.store);
        throw new KamuiWalletError(
          'SESSION_EXHAUSTED',
          `kamui: this session has used all its ${connection.session.maxCalls} calls: renew it (renew()) or connect again`,
        );
      }
      try {
        const transaction_hash = typeof route === 'string' ? await sponsor(route, prepared.call) : await route(prepared.call);
        return { transaction_hash };
      } catch (error) {
        // If sending fails the nonce is still free: the next call starts on it again. If it was
        // spent after all (a lost answer), the account says so and the search moves past it.
        const nonces = connection.session.nonces;
        if (nonces && nonces.next === prepared.offset + 1) nonces.next = prepared.offset;
        throw error;
      } finally {
        saveConnection(connection, this.store);
      }
    };
    const result = this.queue.then(send, send);
    this.queue = result.catch(() => {});
    return result;
  }

  /**
   * Signs a SNIP-12 message as the account, with the session key: `[session_pubkey, r, s,
   * valid_until]`. No prompt and no trip to the keychain. The account accepts it
   * (`is_valid_session_message`) for as long as the session lives. Refused with `SESSION_EXPIRED` once
   * the session is past its deadline, and with `UNSUPPORTED` for a message whose domain names
   * another chain or that cannot be hashed.
   */
  signTypedData(data: TypedData): string[] {
    const connection = this.connected();
    if (connection.session.validUntil <= Math.floor(Date.now() / 1000)) {
      throw new KamuiWalletError('SESSION_EXPIRED', 'kamui: this session has expired: connect again');
    }
    const chain = (data as { domain?: { chainId?: unknown } } | undefined)?.domain?.chainId;
    if (chain !== undefined && typedDataFelt(chain) !== BigInt(connection.chainId)) {
      throw new KamuiWalletError('UNSUPPORTED', `kamui: the message is for chain ${String(chain)}, the session is on ${connection.chainId}`);
    }
    try {
      return sessionSignTypedData(connection, data);
    } catch (error) {
      throw new KamuiWalletError('UNSUPPORTED', `kamui: this message cannot be signed: ${(error as Error).message}`);
    }
  }

  /**
   * Calls `onEnded` once, when the live session ends (expired, revoked, devices changed). The
   * wallet disconnects first, so listeners see the account go, and keeps the reason in `lastEnd`. See `watchSession` for how it learns
   * that and for `options`. A renewal stored by this app, in this tab or another, is not an end:
   * the wallet carries on with the renewed session. Returns a function that stops watching.
   */
  watch(onEnded: (end: SessionEnd) => void = () => {}, options: WatchSessionOptions = {}): () => void {
    let stopped = false;
    let stop = () => {};
    const start = (connection: Connection) => {
      stop();
      if (stopped) return;
      const ended = (end: SessionEnd): void => {
        if (stopped || this.current !== connection) return;
        const renewed = end.reason === 'replaced' ? renewedConnection(connection, this.store) : null;
        // Moves this watch, and any other, onto the renewed session.
        if (renewed) return this.carryOn(renewed);
        // This wallet's own renewal is in flight: seen on chain before the keychain answered
        // (`replaced`), or still waiting for the user when the old deadline passed (`expired`).
        // The watch stays listed: a renewal that is adopted moves it (and `current` changes, so
        // this returns); one that is refused or cancelled leaves the session replaced or expired,
        // and it ends here.
        const renewable = end.reason === 'replaced' || end.reason === 'expired';
        if (renewable && this.renewal) {
          const again = () => ended(end);
          return void this.renewal.then(again, again);
        }
        // This wallet's own renewal whose outcome the keychain could not tell (the app gave up on
        // it after the user approved): if the chain shows it, the session was renewed, not ended.
        const unsettled = renewable ? this.unsettled : null;
        if (unsettled && sameFelt(unsettled.connection.session.publicKey, connection.session.publicKey)) {
          return void this.landed(unsettled.connection, unsettled.scopes, unsettled.nonceBase).then((renewed) => {
            if (stopped || this.current !== connection) return;
            if (!renewed) return finish(end);
            storeConnection(renewed, this.store);
            this.carryOn(renewed);
          });
        }
        finish(end);
      };
      const finish = (end: SessionEnd): void => {
        this.watches.delete(start);
        this.drop(end);
        onEnded(end);
      };
      stop = watchSession(connection, this.options.provider, ended, options);
    };
    const cancel = () => {
      stopped = true;
      this.watches.delete(start);
      stop();
    };
    start(this.connected());
    this.watches.set(start, cancel);
    return cancel;
  }

  /**
   * Sends the user to the keychain to approve one transaction with the account's full
   * authority: the way to make a call the session does not cover. In redirect mode this leaves
   * the page and never settles; after the user is back, `resume()` puts the transaction hash in
   * `lastApproved`. In popup and frame mode it resolves with the hash, also kept in `lastApproved`.
   */
  async approveInKeychain(calls: Call[], appName?: string): Promise<{ transactionHash: string }> {
    this.connected();
    const options = { keychainUrl: this.options.keychainUrl, redirectUri: this.page.redirectUri(), appName, calls };
    if (this.options.mode === 'popup' || this.options.mode === 'frame') {
      const approved = this.options.mode === 'popup' ? await executeWithPopup(options, this.store, this.options.popup) : await executeWithFrame(options, this.options.frame);
      this.approved = approved.transactionHash;
      return approved;
    }
    this.page.navigate(beginExecute(options, this.store));
    return new Promise<never>(() => {});
  }

  /**
   * A starknet.js account for the session. `execute` goes through this wallet (sponsored if a
   * sponsor is configured, with the same refusals); everything else is the plain session account.
   */
  account(provider: ConstructorParameters<typeof SessionAccount>[0]['provider'] = this.options.provider): SessionAccount {
    const connection = this.connected();
    const wallet = this;
    class KamuiAccount extends SessionAccount {
      override execute(transactions: Call | Call[]) {
        return wallet.execute(transactions);
      }
    }
    return new KamuiAccount({
      provider,
      address: connection.account,
      signer: new SessionSigner(connection.session.privateKey, connection.session.validUntil),
    });
  }

  /**
   * The wallet API (`wallet_requestAccounts`, `wallet_addInvokeTransaction`, …). A request for
   * accounts without `silent_mode` connects, so it may leave the page.
   */
  async request(call: WalletRequest): Promise<any> {
    const params = (call.params ?? {}) as Record<string, unknown>;
    switch (call.type) {
      case 'wallet_getPermissions':
        return (await this.resume()) || this.current ? ['accounts'] : [];
      case 'wallet_requestAccounts': {
        const connection = (await this.resume()) ?? this.current;
        if (connection) return [connection.account];
        if (params.silent_mode === true) return [];
        return [(await this.connect()).account];
      }
      case 'wallet_requestChainId':
        return this.connected().chainId;
      case 'wallet_switchStarknetChain': {
        if (typeof params.chainId === 'string' && sameFelt(params.chainId, this.connected().chainId)) return true;
        throw new KamuiWalletError('UNSUPPORTED', 'kamui: a session belongs to one chain and cannot switch');
      }
      case 'wallet_addInvokeTransaction': {
        const calls = (params.calls ?? []) as WalletApiCall[];
        return this.execute(calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata ?? [] })));
      }
      case 'wallet_signTypedData':
        return this.signTypedData(call.params as TypedData);
      case 'wallet_supportedWalletApi':
        return ['0.7'];
      default:
        throw new KamuiWalletError('UNSUPPORTED', `kamui: a session cannot serve ${call.type}`);
    }
  }

  on(event: WalletEvent, handler: WalletListener): void {
    this.listeners[event]?.add(handler);
  }

  off(event: WalletEvent, handler: WalletListener): void {
    this.listeners[event]?.delete(handler);
  }

  private emit(event: WalletEvent, ...args: unknown[]): void {
    for (const handler of this.listeners[event]) handler(...args);
  }
}

/** What `injectKamuiWallet` needs from the page: the global object, and its events when it is a window. */
export type InjectTarget = Record<string, unknown> & Partial<Pick<EventTarget, 'addEventListener' | 'removeEventListener' | 'dispatchEvent'>>;

/**
 * Makes the wallet discoverable the way extension wallets are: as `window.starknet_kamui`, for
 * get-starknet v4 and every connector that reads `window.starknet_<id>`, and announced with
 * `starknet:announceWallet`, now and whenever a page asks with `starknet:requestWallets`, for
 * discovery that listens rather than scans. Returns how to undo it. Does nothing to events where
 * `target` has none (a server).
 */
export function injectKamuiWallet(wallet: KamuiWallet, target: InjectTarget = globalThis as InjectTarget): () => void {
  const key = `starknet_${wallet.id}`;
  target[key] = wallet;
  const events = typeof target.dispatchEvent === 'function' && typeof target.addEventListener === 'function' && typeof CustomEvent !== 'undefined';
  const announce = () => void target.dispatchEvent!(new CustomEvent('starknet:announceWallet', { detail: wallet }));
  if (events) {
    target.addEventListener!('starknet:requestWallets', announce);
    announce();
  }
  return () => {
    if (events) target.removeEventListener!('starknet:requestWallets', announce);
    // Only this wallet is removed: a newer one under the same key is left alone.
    if (target[key] === wallet) delete target[key];
  };
}
