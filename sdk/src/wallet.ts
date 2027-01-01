// A Kamui session behind the standard Starknet wallet interface: an object with `request`, `on`
// and `off` (the get-starknet "window object" shape), so wallet libraries can drive a session
// without knowing about the redirect helpers in ./keychain.
//
// What is different from an extension wallet:
//
//   - Connecting leaves the page, by default. `connect()` sends the user to the keychain and never
//     settles; the answer is picked up by `resume()` on the next page load. With `mode: 'popup'`
//     the keychain opens in a popup window instead and the promises settle (./popup).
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
  finishConnectApproval,
  finishExecute,
  forgetConnection,
  isConnectionAlive,
  loadConnection,
  loadSessionApproval,
  pendingRequestKind,
  sendSessionApproval,
  sponsor,
  type ConnectApproval,
  type ConnectOptions,
  type Connection,
  type ExecuteApproval,
  type KeyValueStore,
  type SessionApproval,
} from './keychain.js';
import { removeConnection } from './keychain/storage.js';
import { sessionSends } from './keychain/sends.js';
import { sessionSignTypedData, typedDataFelt } from './messages.js';
import type { SessionWindowOptions } from './outside.js';
import { connectApprovalWithPopup, executeWithPopup, type PopupOptions } from './popup.js';
import { SessionAccount, SessionSigner, createSessionAccount } from './sessionAccount.js';
import { sameFelt } from './utils.js';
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
  /** The session has no sponsored call left: all `maxCalls` are used, or the last ones may still land. Renew it. */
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
  /**
   * The session to ask for. A function is called at connect time, so `validUntil` can be relative to now.
   *
   * With `send: 'app'` in it, your app pays for putting the session on the account too: the
   * keychain hands the signed approval back and this wallet sends it through `sponsor`, which must
   * accept it (`approvedSession` tells your server what it approves).
   */
  session: KamuiSessionRequest | (() => KamuiSessionRequest);
  /**
   * How calls are paid for. A URL is your sponsor route (`POST { account, calldata }`); a
   * function hands the signed outside execution to your own relayer and returns the transaction
   * hash. Leave it out for self-paid session transactions, which need `maxFeePerTx` above zero
   * and STRK on the account.
   *
   * With a sponsor, a transaction approved in the keychain (`approveInKeychain`) comes back
   * signed and unsent, and goes through this too. Without one, the keychain sends it itself
   * through the Kamui backend's `/sponsor`.
   */
  sponsor?: string | ((call: Call) => Promise<string>);
  /**
   * How long a sponsored call stays valid once signed, and who may submit it, for every call this
   * wallet sends (`execute` takes the same options per call). Default: 600 seconds, capped at
   * the session's `validUntil`, any caller.
   */
  window?: SessionWindowOptions;
  /** Where the session key and connection are kept. Defaults to `localStorage`. */
  store?: KeyValueStore;
  /** Defaults to `browserPage()`. */
  page?: KamuiPage;
  /**
   * How the keychain is shown. `redirect` (default): the page leaves for the keychain and comes
   * back, and `connect`, `renew` and `approveInKeychain` never settle. `popup`: the keychain opens
   * in a popup and they settle; a blocked popup falls back to the redirect.
   */
  mode?: 'redirect' | 'popup';
  /** Popup mode settings. */
  popup?: PopupOptions;
  /**
   * The app's language as a BCP 47 tag (`es`, `es-MX`), sent with every keychain request this
   * wallet makes (connect, renew, `approveInKeychain`) unless the session request names its own.
   * The keychain shows its screens in it when it has that language, and otherwise follows the browser.
   */
  lang?: string;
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

// Only a connected wallet can renew. The old connection stays usable until the
// answer arrives. A disconnected wallet has already consumed this page's answer.
type WalletState =
  | { kind: 'initial' }
  | { kind: 'resuming'; result: Promise<Connection | null> }
  | { kind: 'disconnected' }
  | { kind: 'connecting'; result: Promise<Connection> }
  | { kind: 'connected'; connection: Connection }
  | { kind: 'renewing'; connection: Connection; result: Promise<Connection>; popupWrite?: string };

export class KamuiWallet {
  readonly id = KAMUI_WALLET_ID;
  readonly name = 'Kamui';
  readonly version = '1';
  readonly icon = ICON;

  private readonly options: KamuiWalletOptions;
  private state: WalletState = { kind: 'initial' };
  // Disconnect and session replacement invalidate outstanding work, even if a
  // new connection is established before an old RPC or popup returns.
  private generation = 0;
  private resumeError: string | null = null;
  private approved: string | null = null;
  private unsent: Call | null = null;
  private ended: SessionEnd | null = null;
  /** Each active `watch`: how to move it onto another connection, and how to cancel it. */
  private readonly watches = new Map<(connection: Connection) => void, () => void>();
  private readonly listeners: Record<WalletEvent, Set<WalletListener>> = { accountsChanged: new Set(), networkChanged: new Set() };

  constructor(options: KamuiWalletOptions) {
    if (options.mode !== undefined && options.mode !== 'redirect' && options.mode !== 'popup') {
      throw new KamuiWalletError('UNSUPPORTED', `unsupported wallet mode: ${String(options.mode)}`);
    }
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
    return this.state.kind === 'connected' || this.state.kind === 'renewing' ? this.state.connection : null;
  }

  /** Why the last trip to the keychain did not succeed, e.g. "keychain: denied by the user". */
  get error(): string | null {
    return this.resumeError;
  }

  /** How the watched session ended (`watch`), until the wallet is disconnected. */
  get lastEnd(): SessionEnd | null {
    return this.ended;
  }

  /**
   * Hash of the transaction the user approved in the keychain just before this page load. With a
   * `sponsor`, once `resume()` has sent it; null if that failed (see `unsentApproval`).
   */
  get lastApproved(): string | null {
    return this.approved;
  }

  /**
   * A transaction the user approved in the keychain that could not be sent through `sponsor`:
   * the owner-signed call, kept so `sendApproved()` can try again. The account accepts it once,
   * within ten minutes of the approval, so trying again cannot run it twice.
   */
  get unsentApproval(): Call | null {
    return this.unsent;
  }

  /**
   * Sends `unsentApproval` through `sponsor` again. Resolves with the transaction hash, also
   * kept in `lastApproved`; throws and keeps the call if sending fails again.
   */
  async sendApproved(): Promise<{ transactionHash: string }> {
    const call = this.unsent;
    if (!call) throw new KamuiWalletError('UNSUPPORTED', 'kamui: there is no unsent approved transaction');
    return { transactionHash: await this.deliver({ account: call.contractAddress, call }) };
  }

  /**
   * The hash of an approved transaction: the keychain's, or, for one handed back unsent, the
   * one `sponsor` returns. A failed send keeps the call in `unsentApproval`.
   */
  private async deliver(approval: ExecuteApproval): Promise<string> {
    if (!approval.call) {
      this.approved = approval.transactionHash;
      return approval.transactionHash;
    }
    const route = this.options.sponsor;
    this.unsent = approval.call;
    if (route === undefined) throw new KamuiWalletError('UNSUPPORTED', 'kamui: the approved transaction needs a sponsor to send it, and none is configured');
    const transaction = typeof route === 'string' ? await sponsor(route, approval.call) : await route(approval.call);
    this.unsent = null;
    this.approved = transaction;
    return transaction;
  }

  /**
   * Picks up where the page left off. Run once per page load (later calls return the same
   * result): reads the keychain's answer from the URL fragment if the user just came back, removes
   * it from the address bar, loads the stored connection and checks on chain that the session is
   * still alive. A transaction the user approved and the keychain handed back is sent here
   * through `sponsor`, and so is a session approval (`send: 'app'`). The answer to a `beginSignMessage` of the app's own is left where it is,
   * for `finishSignMessage`. Never redirects and never throws: a refusal, or a failed send, is in
   * `error`.
   */
  resume(): Promise<Connection | null> {
    if (this.state.kind === 'resuming') return this.state.result;
    if (this.state.kind !== 'initial') return Promise.resolve(this.connection);
    const generation = this.generation;
    const result = this.readPage(generation).then((connection) => {
      if (generation !== this.generation) return null;
      this.state = connection ? { kind: 'connected', connection } : { kind: 'disconnected' };
      return connection;
    });
    this.state = { kind: 'resuming', result };
    return result;
  }

  /** The keychain's answer in the page's address, by the kind of request it is for. */
  private readAnswer(fragment: string): { kind: 'app' } | { kind: 'transaction'; approval: ExecuteApproval } | { kind: 'session'; session: ConnectApproval } | null {
    const { store } = this;
    const kind = pendingRequestKind(store, fragment);
    // The answer to a message the app asked for with `beginSignMessage` is the app's to read.
    if (kind === 'signMessage') return { kind: 'app' };
    if (kind === 'execute') {
      const approval = finishExecute(fragment, store);
      return approval && { kind: 'transaction', approval };
    }
    // Without an answer, the page may have been left or reloaded before an approval was seen to land.
    const session = finishConnectApproval(fragment, store) ?? (this.options.sponsor === undefined ? null : loadSessionApproval(store));
    return session && { kind: 'session', session };
  }

  /** `work`'s result, or null with the reason in `error`. */
  private async attempt<T>(what: string, work: () => Promise<T>): Promise<T | null> {
    try {
      return await work();
    } catch (error) {
      this.resumeError = `kamui: could not send the ${what}: ${(error as Error).message}`;
      return null;
    }
  }

  private async readPage(generation: number): Promise<Connection | null> {
    if (!this.available()) return null;
    const { store, page } = this;
    const fragment = page.fragment();
    let answer: ReturnType<KamuiWallet['readAnswer']> = null;
    try {
      answer = this.readAnswer(fragment);
    } catch (error) {
      this.resumeError = (error as Error).message;
    }
    const forApp = answer?.kind === 'app';
    // Out of the address bar before sending: a reload must not read the answer again.
    if (!forApp && fragment.includes('kamui=')) page.clearFragment();
    let fresh: Connection | null = null;
    if (answer?.kind === 'transaction') {
      const { approval } = answer;
      await this.attempt('approved transaction', () => this.deliver(approval));
    } else if (answer?.kind === 'session') {
      const { session } = answer;
      fresh = session.call ? await this.attempt('session approval', () => this.sendSession(session, this.guarded(generation))) : session.connection;
    }

    const connection = fresh ?? loadConnection(store);
    if (!connection) return null;
    try {
      // A session ends when it expires, when it is revoked, and when the user adds or removes a device.
      if (await isConnectionAlive(connection, this.options.provider)) return connection;
      // The session is over; the signature the user just gave is not.
      if (generation === this.generation) (forApp || loadSessionApproval(store) ? removeConnection : forgetConnection)(store);
      return null;
    } catch (error) {
      // The node could not be asked. Keep the stored session: it may well be alive.
      if (generation === this.generation) this.resumeError = `could not check the session: ${(error as Error).message}`;
      return null;
    }
  }

  /**
   * The session, asking the user for one if there is none. With a live session this settles at
   * once. Without one it sends the user to the keychain and never settles: the page is going
   * away, and `resume()` finishes the job when the user is back.
   *
   * With `send: 'app'` in the session request, an approval that could not be sent is sent again
   * here, without asking the user a second time, as long as its signature holds (ten minutes).
   */
  async connect(): Promise<Connection> {
    if (this.state.kind === 'initial' || this.state.kind === 'resuming') {
      const generation = this.generation;
      await this.resume();
      this.requireCurrent(generation);
    }
    if (this.state.kind === 'connecting') return this.state.result;
    if (this.connection) return this.connection;
    const options = this.connectOptions();
    if (this.options.mode === 'popup' || this.unsentSession(null, options)) return this.adopt(null, options);
    this.page.navigate(beginConnect(options, this.store));
    return new Promise<never>(() => {});
  }

  private connectOptions(): ConnectOptions {
    const { session } = this.options;
    const request = typeof session === 'function' ? session() : session;
    const lang = request.lang ?? this.options.lang;
    if (request.send === 'app' && this.options.sponsor === undefined) {
      throw new KamuiWalletError('UNSUPPORTED', "kamui: a session with send: 'app' needs a sponsor to send its approval, and none is configured");
    }
    return { ...request, ...(lang !== undefined ? { lang } : {}), keychainUrl: this.options.keychainUrl, redirectUri: this.page.redirectUri() };
  }

  private requireCurrent(generation: number): void {
    if (generation !== this.generation) throw new KamuiWalletError('NOT_CONNECTED', 'kamui: connection request superseded');
  }

  /** The app's store, for work of `generation`: once that is superseded, a write throws. */
  private guarded(generation: number): KeyValueStore {
    const store = this.store;
    return {
      getItem: (key) => store.getItem(key),
      setItem: (key, value) => {
        this.requireCurrent(generation);
        if (this.state.kind === 'renewing') this.state.popupWrite = value;
        store.setItem(key, value);
      },
      removeItem: (key) => { this.requireCurrent(generation); store.removeItem(key); },
    };
  }

  /** An approval the user already gave for what `options` asks, and that has not landed: for the session `previous` has, when renewing. */
  private unsentSession(previous: Connection | null, options: ConnectOptions): SessionApproval | null {
    const unsent = options.send === 'app' ? loadSessionApproval(this.store) : null;
    return unsent && (!previous || sameFelt(unsent.connection.session.publicKey, previous.session.publicKey)) ? unsent : null;
  }

  private sendSession(approval: SessionApproval, store: KeyValueStore): Promise<Connection> {
    const { sponsor: route, provider } = this.options;
    if (route === undefined) throw new KamuiWalletError('UNSUPPORTED', 'kamui: the session approval needs a sponsor to send it, and none is configured');
    return sendSessionApproval(approval, { sponsor: route, provider, store });
  }

  private adopt(previous: Connection | null, options: ConnectOptions): Promise<Connection> {
    const generation = this.generation;
    // finishConnect writes before the popup promise resolves. Guard that write
    // too, including when a new session already occupies the same storage slot.
    const guarded = this.guarded(generation);
    const unsent = this.unsentSession(previous, options);
    // Open synchronously for browser activation. A synchronous failure (e.g.
    // invalid session options) follows the same transition as a refusal.
    const open = async () => {
      const approval = unsent ?? (await connectApprovalWithPopup(previous, options, guarded, this.options.popup));
      return approval.call ? this.sendSession(approval, guarded) : approval.connection;
    };
    const result = open().then(
      (connection) => {
        this.requireCurrent(generation);
        this.carryOn(connection);
        this.resumeError = null;
        this.emit('accountsChanged', [connection.account]);
        return connection;
      },
      (error) => {
        if (generation === this.generation) {
          this.state = previous ? { kind: 'connected', connection: previous } : { kind: 'disconnected' };
          this.resumeError = (error as Error).message;
        }
        throw error;
      },
    );
    if (generation === this.generation) {
      this.state = previous ? { kind: 'renewing', connection: previous, result } : { kind: 'connecting', result };
    }
    return result;
  }

  /**
   * Sends the user to the keychain to renew the session under the key it already has: a new
   * deadline and a fresh count of calls, from the `session` option. In redirect mode this leaves
   * the page and never settles; `resume()` picks the renewed session up when the user is back.
   * In popup mode it resolves with the renewed session. If the user denies it, the
   * session stays as it was.
   */
  async renew(): Promise<Connection> {
    if (this.state.kind === 'renewing') return this.state.result;
    const connection = this.connected();
    const options = this.connectOptions();
    if (this.options.mode === 'popup' || this.unsentSession(connection, options)) return this.adopt(connection, options);
    this.page.navigate(beginExtend(connection, options, this.store));
    return new Promise<never>(() => {});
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
    this.generation++;
    this.state = { kind: 'connected', connection };
    for (const restart of [...this.watches.keys()]) restart(connection);
  }

  private drop(end: SessionEnd | null): void {
    // No session to watch any more: the watches end here, and a later connection starts its own.
    for (const cancel of [...this.watches.values()]) cancel();
    this.watches.clear();
    this.generation++;
    this.state = { kind: 'disconnected' };
    this.ended = end;
    if (this.available()) forgetConnection(this.store);
    this.emit('accountsChanged', []);
  }

  private connected(): Connection {
    if (!this.connection) throw new KamuiWalletError('NOT_CONNECTED', 'kamui: not connected');
    return this.connection;
  }

  /**
   * Sends calls inside the session: signed here with the session key, no prompt. Throws a
   * `KamuiWalletError` before anything is sent when a call is outside the session
   * (`OUT_OF_SCOPE`), when the session has expired (`SESSION_EXPIRED`) or when it has used all
   * its sponsored calls (`SESSION_EXHAUSTED`).
   *
   * Sponsored calls are signed in the order of the calls to `execute` and sent without waiting for
   * each other, so they can land in another order. A nonce the sponsor refused is used again by
   * the next call; after a failure that leaves the outcome open (`NETWORK`, `RPC_ERROR`, any error
   * that is not a known `KamuiSponsorError` refusal) it stays reserved until the signed call has
   * landed or can no longer land.
   *
   * A sponsored call is valid for 600 seconds from signing (or until the session's `validUntil`,
   * if sooner) and for any caller; `window` (or the wallet's `window` option) changes that. The
   * self-paid path signs a regular transaction, which has no such window.
   */
  async execute(calls: Call | Call[], window?: SessionWindowOptions): Promise<{ transaction_hash: string }> {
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

    // Only choosing the nonce and signing goes one call at a time; the sends overlap.
    const prepared = await sessionSends(connection, this.store).prepare(connection, list, provider, { ...this.options.window, ...window });
    if (prepared === 'used-up') {
      throw new KamuiWalletError(
        'SESSION_EXHAUSTED',
        `kamui: this session has used all its ${connection.session.maxCalls} calls: renew it (renew()) or connect again`,
      );
    }
    if (prepared === 'held') {
      throw new KamuiWalletError(
        'SESSION_EXHAUSTED',
        `kamui: the last of this session's ${connection.session.maxCalls} calls were sent and may still land: renew it (renew()), or try again later in case one did not`,
      );
    }
    try {
      const transaction_hash = typeof route === 'string' ? await sponsor(route, prepared.call) : await route(prepared.call);
      prepared.settle();
      return { transaction_hash };
    } catch (error) {
      prepared.settle(error ?? new Error('the sponsor failed'));
      throw error;
    }
  }

  /**
   * Signs an app authentication message with the session key: `[session_pubkey, r, s,
   * valid_until]`. The account accepts it through `is_valid_session_message`.
   * Refused with `SESSION_EXPIRED` once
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
        if (stopped || this.connection !== connection) return;
        const renewed = end.reason === 'replaced' ? renewedConnection(connection, this.store) : null;
        // finishConnect can publish our own renewal before adopt resumes. Let adopt
        // move the watches and notify listeners once. A different stored renewal
        // still supersedes the popup, even if it has the same key and deadline.
        if (renewed && (this.state.kind !== 'renewing' || this.state.popupWrite !== JSON.stringify(renewed))) {
          return this.carryOn(renewed);
        }
        // This wallet's own renewal is in flight: seen on chain before the keychain answered
        // (`replaced`), or still waiting for the user when the old deadline passed (`expired`).
        // The watch stays listed: a renewal that is adopted moves it (and `current` changes, so
        // this returns); one that is refused or cancelled leaves the session replaced or expired,
        // and it ends here.
        const renewable = end.reason === 'replaced' || end.reason === 'expired';
        if (renewable && this.state.kind === 'renewing') {
          const again = () => ended(end);
          return void this.state.result.then(again, again);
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
   * authority: the way to make a call the session does not cover. With a `sponsor`, the keychain
   * signs it and hands it back unsent, and this wallet sends it through `sponsor`; without one,
   * the keychain sends it itself. In redirect mode this leaves the page and never settles; after
   * the user is back, `resume()` puts the transaction hash in `lastApproved`. In popup mode it
   * resolves with the hash, also kept in `lastApproved`. If sending through `sponsor` fails, the
   * signed call stays in `unsentApproval` for `sendApproved()`.
   */
  async approveInKeychain(calls: Call[], appName?: string): Promise<{ transactionHash: string }> {
    this.connected();
    const options = {
      keychainUrl: this.options.keychainUrl,
      redirectUri: this.page.redirectUri(),
      appName,
      ...(this.options.lang !== undefined ? { lang: this.options.lang } : {}),
      calls,
      ...(this.options.sponsor === undefined ? {} : { send: 'app' as const }),
    };
    if (this.options.mode === 'popup') {
      const approval = await executeWithPopup(options, this.store, this.options.popup);
      return { transactionHash: await this.deliver(approval) };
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
        await this.resume();
        return this.connection ? ['accounts'] : [];
      case 'wallet_requestAccounts':
        if (params.silent_mode !== true) return [(await this.connect()).account];
        await this.resume();
        return this.connection ? [this.connection.account] : [];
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
        throw new KamuiWalletError('UNSUPPORTED', 'kamui: wallet_signTypedData requires owner approval in the keychain');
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
