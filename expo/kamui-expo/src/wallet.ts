import {
  KamuiWallet,
  KeychainPopupError,
  signMessageWithPopup,
  type Connection,
  type KamuiWalletOptions,
  type PopupOptions,
} from '@starknetfoundation/kamui-sdk';
import type { Call, TypedData } from 'starknet';
import { nativeBrowser, type NativeBrowser, type Trip } from './browser.js';
import { KamuiExpoError, type KamuiExpoErrorCode } from './errors.js';
import { RETURN_PATH, START_PATH } from './paths.js';
import { secureStore } from './store.js';

export type KamuiExpoWalletOptions = Omit<KamuiWalletOptions, 'keychainUrl' | 'page' | 'mode' | 'popup'> & {
  /**
   * The app's own domain, e.g. `mygame.example`: the name the user approves in the keychain. It
   * serves the pages of `@starknetfoundation/kamui-expo/server`, which name the keychain.
   */
  domain: string;
  /** How long to wait for the user. Default: 10 minutes. */
  timeoutMs?: number;
  /** Cancels a trip to the keychain that is under way. */
  signal?: AbortSignal;
};

export type SignedMessage = { account: string; chainId: string; signature: string[] };

const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

function originOf(domain: string): string {
  if (!HOST.test(domain)) {
    throw new KamuiExpoError(
      'BAD_OPTIONS',
      `kamui: domain must be a lowercase host name such as mygame.example, not ${domain}`,
    );
  }
  return `https://${domain}`;
}

const FAILURES: Record<KeychainPopupError['code'], KamuiExpoErrorCode> = {
  closed: 'CLOSED',
  timeout: 'TIMEOUT',
  aborted: 'ABORTED',
  blocked: 'BROWSER_FAILED',
};

const CLOSED = 'kamui: the browser was closed before answering';

/**
 * `KamuiWallet` for a phone. The same object, with the same methods and errors: the keychain opens
 * in the system browser, and `connect`, `renew` and `approveInKeychain` settle when the user is
 * back. The session is kept in the device's secure storage.
 *
 * Make one per app, call `resume()` once at startup, then `connect()` from a button.
 */
export class KamuiExpoWallet extends KamuiWallet {
  private readonly trip: { startUrl: string; redirectUri: string; popup: PopupOptions; browser: NativeBrowser };
  /** The `connect` or `renew` under way: a second call shares it. */
  private asking: Promise<Connection> | null = null;
  /** Its visit to the keychain, once open. */
  private askingTrip: Trip | null = null;
  private disconnects = 0;
  /** Android: ends the wait for a tab that may still be open, after `CLOSED`. */
  private dropKept: (() => Promise<void>) | null = null;

  constructor({ domain, timeoutMs, signal, ...options }: KamuiExpoWalletOptions) {
    const origin = originOf(domain);
    const redirectUri = `${origin}${RETURN_PATH}`;
    const startUrl = `${origin}${START_PATH}`;
    const store = options.store ?? secureStore();
    const browser = nativeBrowser(origin, store, signal);
    const popup: PopupOptions = {
      environment: browser.environment,
      fallback: 'none',
      closedGraceMs: 2000,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      // Read by the SDK right after it has opened the browser.
      get signal() {
        return browser.signal;
      },
    };
    super({
      ...options,
      store,
      // The SDK appends /connect or /execute, and the start page passes it on to the keychain.
      keychainUrl: startUrl,
      mode: 'popup',
      popup,
      page: {
        fragment: () => '',
        clearFragment: () => {},
        redirectUri: () => redirectUri,
        navigate: browser.environment.navigate,
      },
    });
    this.trip = { startUrl, redirectUri, popup, browser };
  }

  /**
   * As `KamuiWallet.connect`. On Android, after `CLOSED`, the user may still approve in a tab they
   * minimised. The wallet then connects all the same and emits `accountsChanged`. Another request
   * to the keychain, or `disconnect`, ends that.
   */
  override connect(): Promise<Connection> {
    return this.ask(() => super.connect());
  }

  /** As `KamuiWallet.renew`, and after `CLOSED` as `connect`. */
  override renew(): Promise<Connection> {
    return this.ask(() => super.renew());
  }

  override disconnect(): void {
    this.disconnects++;
    super.disconnect();
    void this.dropKept?.();
    // The SDK no longer takes the answer to a request under way: end it, so that `connect` can start anew.
    this.asking = null;
    this.askingTrip?.abandon();
    this.askingTrip = null;
  }

  override approveInKeychain(calls: Call[], appName?: string): Promise<{ transactionHash: string }> {
    return this.explained(() => super.approveInKeychain(calls, appName));
  }

  /**
   * Asks the user to sign a message with an owner of their account, for example to sign in to your
   * server. Needs no session. Check the signature on your server with `verifyMessageSignature`.
   */
  signMessage(typedData: TypedData, appName?: string): Promise<SignedMessage> {
    const { startUrl: keychainUrl, redirectUri, popup } = this.trip;
    const store = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
    return this.explained(() => signMessageWithPopup({ keychainUrl, redirectUri, appName, typedData }, store, popup));
  }

  private ask(run: () => Promise<Connection>): Promise<Connection> {
    if (this.asking) return this.asking;
    const asking = this.explained(run, true).finally(() => {
      if (this.asking !== asking) return;
      this.asking = null;
      this.askingTrip = null;
    });
    this.asking = asking;
    return asking;
  }

  /**
   * Runs one request, with the SDK's "popup" failures in terms of what happened on the phone.
   * `keep`: an answer that comes after `CLOSED` still counts. Only for a session, which the app
   * can use whenever it arrives: a late transaction or signature would come after the app has
   * told the user that it failed.
   */
  private async explained<T>(run: () => Promise<T>, keep = false): Promise<T> {
    const { disconnects } = this;
    await this.dropKept?.();
    // The SDK has not seen this request yet, so it cannot tell that `disconnect` came after it.
    if (keep && disconnects !== this.disconnects) {
      throw new KamuiExpoError('ABORTED', 'kamui: disconnected before the browser opened');
    }
    const { browser } = this.trip;
    let answer: Promise<T> | undefined;
    const left = new Promise<never>((_, reject) => {
      browser.onOpen = (trip) => {
        if (keep) this.askingTrip = trip;
        void trip.left.then(() => {
          reject(new KamuiExpoError('CLOSED', CLOSED));
          if (keep) this.keep(trip, answer);
          else trip.abandon();
        });
      };
    });
    try {
      answer = run();
      return await Promise.race([answer, left]);
    } catch (error) {
      if (!(error instanceof KeychainPopupError)) throw error;
      const failure = browser.takeFailure();
      if (failure && error.code === 'closed') throw failure;
      throw new KamuiExpoError(FAILURES[error.code], error.code === 'closed' ? CLOSED : error.message, {
        cause: error,
      });
    }
  }

  private keep(trip: Trip, answer: Promise<unknown> | undefined): void {
    // The outcome shows in the wallet's own state: nobody waits for this promise any more.
    const settled = Promise.resolve(answer).then(
      () => {},
      () => {},
    );
    const drop = () => {
      trip.abandon();
      return settled;
    };
    this.dropKept = drop;
    void settled.then(() => {
      if (this.dropKept === drop) this.dropKept = null;
    });
  }
}
