// The trip to the keychain and back, in the system browser.
//
//   app ── opens, with APP_HEADER ──▶ https://<domain>/kamui/start/connect#kamui=<request>
//                                     (the app's own page: gives the keychain its referrer)
//                                     https://<keychain>/connect#kamui=<request>
//                                     (passkey, then approval)
//   app ◀── taken over by the app ─── https://<domain>/kamui/return?kamui_popup=1#kamui=<answer>
//
// It plugs into the SDK's popup mode, whose browser is replaceable: the SDK builds the request,
// keeps it (with the new session key) in memory, and accepts one answer carrying its random id.
import type { PopupEnvironment } from '@starknetfoundation/kamui-sdk';
import * as WebBrowser from 'expo-web-browser';
import { Linking, Platform } from 'react-native';
import { KamuiExpoError } from './errors.js';
import { APP_HEADER, RETURN_PATH } from './paths.js';

// `popupRedirectUri` in the SDK adds this to the address the keychain returns to.
const RETURN_SEARCH = '?kamui_popup=1';

/**
 * The answer in `url`, or null when it is not exactly the return address. The system matches it
 * loosely (Expo compares a prefix on Android), and any app or page can open a link into this app.
 */
export function answerFragment(url: string, origin: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const exact = `${origin}${RETURN_PATH}${RETURN_SEARCH}${parsed.hash}`;
  return url === exact && parsed.hash.startsWith('#kamui=') ? parsed.hash : null;
}

function assertSupported(): void {
  if (Platform.OS === 'android') return;
  if (Platform.OS !== 'ios') throw new KamuiExpoError('UNSUPPORTED_OS', 'kamui: only iOS and Android are supported');
  const [major = 0, minor = 0] = String(Platform.Version).split('.').map(Number);
  if (major < 17 || (major === 17 && minor < 4)) {
    throw new KamuiExpoError('UNSUPPORTED_OS', 'kamui: iOS 17.4 or later is needed');
  }
}

/** The SDK's popup environment on a phone, and why its last trip failed if the browser did. */
export type NativeBrowser = { environment: PopupEnvironment; takeFailure(): KamuiExpoError | null };

export function nativeBrowser(origin: string): NativeBrowser {
  const listeners = new Set<(data: unknown) => void>();
  let failure: KamuiExpoError | null = null;

  // Handed over as the SDK's own popup page would. The SDK drops any id but the one it waits for.
  const deliver = (url: string) => {
    const fragment = answerFragment(url, origin);
    if (fragment) for (const listener of [...listeners]) listener({ kamui: 'popup-result', fragment });
  };

  const environment: PopupEnvironment = {
    origin,
    open(url) {
      failure = null;
      const session = { closed: false };
      const run = async () => {
        assertSupported();
        const result = await WebBrowser.openAuthSessionAsync(url, `${origin}${RETURN_PATH}`, {
          additionalHeaderFields: { [APP_HEADER]: '1' },
          preferUniversalLinks: true,
          // Android: the browser goes on top of the app, not beside it. Beside it, the app could come
          // to the front, which Expo reads as "closed", with the approval still open to the user.
          createTask: false,
        });
        if (result.type === 'success') deliver(result.url);
      };
      run()
        .catch((cause: unknown) => {
          failure =
            cause instanceof KamuiExpoError
              ? cause
              : new KamuiExpoError(
                  'BROWSER_FAILED',
                  `kamui: the browser could not be opened: ${cause instanceof Error ? cause.message : String(cause)}`,
                  { cause },
                );
        })
        .finally(() => {
          session.closed = true;
        });
      return {
        get closed() {
          return session.closed;
        },
        close() {
          // Android has no way to close a Custom Tab; there the app is simply back in front.
          if (!session.closed && Platform.OS === 'ios') WebBrowser.dismissAuthSession();
        },
      };
    },
    navigate() {
      throw new KamuiExpoError('BROWSER_FAILED', 'kamui: an app has no page to redirect');
    },
    onWindowMessage: () => () => {},
    onBroadcast(_name, listener) {
      listeners.add(listener);
      // On Android the app can come to the front, which Expo reads as "closed", a moment before
      // the link arrives. Listening here as well catches the answer during the SDK's grace period.
      const subscription =
        Platform.OS === 'android' ? Linking.addEventListener('url', (event) => deliver(event.url)) : null;
      return () => {
        listeners.delete(listener);
        subscription?.remove();
      };
    },
  };
  return {
    environment,
    takeFailure() {
      const taken = failure;
      failure = null;
      return taken;
    },
  };
}
