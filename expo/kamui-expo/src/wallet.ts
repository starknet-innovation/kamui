import {
  KamuiWallet,
  KeychainPopupError,
  signMessageWithPopup,
  type Connection,
  type KamuiWalletOptions,
  type PopupOptions,
} from '@starknetfoundation/kamui-sdk';
import type { Call, TypedData } from 'starknet';
import { nativeBrowser, type NativeBrowser } from './browser.js';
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

/**
 * `KamuiWallet` for a phone. The same object, with the same methods and errors: the keychain opens
 * in the system browser, and `connect`, `renew` and `approveInKeychain` settle when the user is
 * back. The session is kept in the device's secure storage.
 *
 * Make one per app, call `resume()` once at startup, then `connect()` from a button.
 */
export class KamuiExpoWallet extends KamuiWallet {
  private readonly trip: { startUrl: string; redirectUri: string; popup: PopupOptions; browser: NativeBrowser };

  constructor({ domain, timeoutMs, signal, ...options }: KamuiExpoWalletOptions) {
    const origin = originOf(domain);
    const redirectUri = `${origin}${RETURN_PATH}`;
    const startUrl = `${origin}${START_PATH}`;
    const store = options.store ?? secureStore();
    const browser = nativeBrowser(origin, store);
    const popup: PopupOptions = {
      environment: browser.environment,
      fallback: 'none',
      closedGraceMs: 2000,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(signal ? { signal } : {}),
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

  override connect(): Promise<Connection> {
    return this.explained(() => super.connect());
  }

  override renew(): Promise<Connection> {
    return this.explained(() => super.renew());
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

  /** The SDK's "popup" failures, in terms of what happened on the phone. */
  private async explained<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof KeychainPopupError)) throw error;
      const failure = this.trip.browser.takeFailure();
      if (failure && error.code === 'closed') throw failure;
      const message = error.code === 'closed' ? 'kamui: the browser was closed before answering' : error.message;
      throw new KamuiExpoError(FAILURES[error.code], message, { cause: error });
    }
  }
}
