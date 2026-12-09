// Frame mode: the keychain runs in an iframe over the app's page, so nothing is reloaded and no
// popup is opened. The app's page gets a promise, as in popup mode.
//
//   app page                                   iframe: keychain /frame?app=<app origin>
//   connectWithFrame() ── postMessage ───────▶ reads the request, signs the user in if needed,
//        │                 { frame-request }    shows the approval
//        ◀── postMessage { frame-result } ─────┘  the frame is hidden again
//
// Who is asking, and who may listen: the frame's address names the app's origin, and the keychain
// is served with `frame-ancestors <that origin>`, so the browser lets no other page embed that
// frame. Inside it, the keychain takes a request only from its parent window and only when the
// message's origin is that same app origin, and it posts the answer to the parent addressed to
// that origin alone. The request's `redirectUri` must be on it too, as for a redirect; it is not
// navigated to, it names the app the user is shown.
//
// Storage: a third-party frame gets its own, partitioned storage in every current browser, so the
// keychain in the frame does not see the key the user made when they visited it as a page. It
// signs in with a passkey (which is not partitioned), or asks the browser for the page's storage
// (the Storage Access API, where the browser grants it), or sends the user to a window. See
// keychain/src/frame.ts.
import type { Call, TypedData } from 'starknet';
import {
  beginConnect,
  beginExecute,
  beginExtend,
  beginSignMessage,
  finishConnect,
  finishExecute,
  finishSignMessage,
  fragmentId,
  type ConnectOptions,
  type Connection,
  type KeyValueStore,
} from './keychain.js';

/** The keychain page that runs framed. Its `app` query parameter is the embedding origin. */
export const FRAME_PATH = '/frame';
/** `kamui` field of the note the framed keychain posts to its parent once it listens for requests. */
export const FRAME_READY = 'frame-ready';
/** `kamui` field of a request posted into the frame: `{ kamui, kind, fragment }`. */
export const FRAME_REQUEST = 'frame-request';
/** `kamui` field of an answer posted by the frame: `{ kamui, fragment }`. */
export const FRAME_RESULT = 'frame-result';
/** `kamui` field of the note that withdraws a request: `{ kamui, id }`. */
export const FRAME_CANCEL = 'frame-cancel';

/** The address of the framed keychain for an app on `appOrigin`. */
export function frameUrl(keychainUrl: string, appOrigin: string): string {
  return `${keychainUrl.replace(/\/$/, '')}${FRAME_PATH}?app=${encodeURIComponent(appOrigin)}`;
}

export type FrameFailure =
  /** The frame did not load, or the keychain in it never said it was ready. */
  | 'unavailable'
  /** No answer within `timeoutMs`. */
  | 'timeout'
  /** The app's `signal` was aborted. */
  | 'aborted';

/** Why a framed request ended without an answer from the keychain. */
export class KeychainFrameError extends Error {
  readonly code: FrameFailure;
  constructor(code: FrameFailure, message: string) {
    super(message);
    this.name = 'KeychainFrameError';
    this.code = code;
  }
}

/** The mounted frame, as frame mode drives it. */
export type FrameHandle = {
  /** Posts into the frame's window, addressed to `targetOrigin`. */
  post(data: unknown, targetOrigin: string): void;
  /** Puts the frame over the page. */
  show(): void;
  /** Takes it away again (it stays loaded). */
  hide(): void;
  /** Whether `source` is the frame's window. */
  owns(source: unknown): boolean;
};

/** What frame mode needs from the browser. The default reads the page's globals; tests pass their own. */
export type FrameEnvironment = {
  /** This page's origin. */
  origin: string;
  /** Adds a hidden iframe for `url` to the page. */
  mount(url: string): FrameHandle;
  /** Subscribes to this window's `message` events. Returns how to unsubscribe. */
  onWindowMessage(listener: (event: { origin: string; source: unknown; data: unknown }) => void): () => void;
};

export type FrameOptions = {
  /** How long to wait for the answer. Default: 10 minutes. */
  timeoutMs?: number;
  /** How long to wait for the keychain to load in the frame. Default: 20 seconds. */
  readyTimeoutMs?: number;
  /** Aborting it hides the frame, withdraws the request and rejects with `aborted`. */
  signal?: AbortSignal;
  environment?: FrameEnvironment;
};

/** The permissions the frame needs delegated: passkeys sign in and sign inside it. */
export const FRAME_ALLOW = 'publickey-credentials-get; publickey-credentials-create';

let browserEnvironment: FrameEnvironment | undefined;

/** The page's own environment, one for the page: the frames are kept by environment. */
function browserFrameEnvironment(): FrameEnvironment {
  return (browserEnvironment ??= makeBrowserFrameEnvironment());
}

function makeBrowserFrameEnvironment(): FrameEnvironment {
  return {
    origin: location.origin,
    mount(url) {
      const node = document.createElement('iframe');
      node.src = url;
      node.title = 'Kamui';
      node.setAttribute('allow', FRAME_ALLOW);
      node.setAttribute('aria-hidden', 'true');
      // Over everything, the full viewport, transparent: the keychain draws its own dimmed backdrop and card.
      node.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0;margin:0;padding:0;z-index:2147483647;background:transparent;display:none;';
      document.body.append(node);
      return {
        post: (data, targetOrigin) => node.contentWindow?.postMessage(data, targetOrigin),
        show() {
          node.style.display = 'block';
          node.setAttribute('aria-hidden', 'false');
        },
        hide() {
          node.style.display = 'none';
          node.setAttribute('aria-hidden', 'true');
        },
        owns: (source) => source === node.contentWindow,
      };
    },
    onWindowMessage(listener) {
      const handler = (event: MessageEvent) => listener({ origin: event.origin, source: event.source, data: event.data });
      window.addEventListener('message', handler);
      return () => window.removeEventListener('message', handler);
    },
  };
}

function memoryStore(): KeyValueStore {
  const data = new Map<string, string>();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

type Frame = {
  handle: FrameHandle;
  keychainOrigin: string;
  /** Settles when the keychain in the frame has said it is ready. */
  ready: Promise<void>;
  /** Requests go one at a time. */
  queue: Promise<unknown>;
};

/** One frame per keychain per page, kept in the environment object so tests get their own. */
const frames = new WeakMap<FrameEnvironment, Map<string, Frame>>();

/**
 * Mounts the keychain's frame for `keychainUrl` if this page has none yet, hidden. Call it early
 * (at page load) so that the first request finds the keychain already loaded. Returns nothing a
 * page needs; the request helpers find the frame themselves.
 */
export function prepareFrame(keychainUrl: string, options: FrameOptions = {}): void {
  frameFor(keychainUrl, options.environment ?? browserFrameEnvironment(), options);
}

function frameFor(keychainUrl: string, environment: FrameEnvironment, options: FrameOptions): Frame {
  const keychainOrigin = new URL(keychainUrl).origin;
  let byOrigin = frames.get(environment);
  if (!byOrigin) frames.set(environment, (byOrigin = new Map()));
  const existing = byOrigin.get(keychainOrigin);
  if (existing) return existing;

  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      stop();
      reject(new KeychainFrameError('unavailable', 'keychain: the frame did not load'));
    }, options.readyTimeoutMs ?? 20_000);
    const stop = environment.onWindowMessage((event) => {
      const note = event.data as { kamui?: unknown } | null;
      if (event.origin !== keychainOrigin || !frame.handle.owns(event.source) || typeof note !== 'object' || note === null || note.kamui !== FRAME_READY) return;
      clearTimeout(timer);
      stop();
      resolve();
    });
  });
  // A frame that fails to load is forgotten, so the next request mounts a new one.
  ready.catch(() => byOrigin!.delete(keychainOrigin));
  const frame: Frame = { handle: environment.mount(frameUrl(keychainUrl, environment.origin)), keychainOrigin, ready, queue: Promise.resolve() };
  byOrigin.set(keychainOrigin, frame);
  return frame;
}

/**
 * One request in the frame: posts it once the keychain is ready, shows the frame, and waits for
 * the answer with that request's id from the keychain's origin.
 */
function awaitFrame(frame: Frame, kind: 'connect' | 'execute' | 'signMessage', fragment: string, options: FrameOptions, environment: FrameEnvironment): Promise<string> {
  const id = fragmentId(fragment)!;
  return new Promise<string>((resolve, reject) => {
    const cleanups: (() => void)[] = [];
    let posted = false;
    let settled = false;
    const settle = (act: () => void) => {
      if (settled) return;
      settled = true;
      for (const cleanup of cleanups) cleanup();
      frame.handle.hide();
      act();
    };
    const fail = (code: FrameFailure, message: string) =>
      settle(() => {
        // The keychain may still be showing the request: tell it to put it away.
        if (posted) frame.handle.post({ kamui: FRAME_CANCEL, id }, frame.keychainOrigin);
        reject(new KeychainFrameError(code, message));
      });

    cleanups.push(
      environment.onWindowMessage((event) => {
        if (event.origin !== frame.keychainOrigin || !frame.handle.owns(event.source)) return;
        const message = event.data as { kamui?: unknown; fragment?: unknown } | null;
        if (typeof message !== 'object' || message === null || message.kamui !== FRAME_RESULT || typeof message.fragment !== 'string') return;
        if (fragmentId(message.fragment) !== id) return;
        const answer = message.fragment;
        settle(() => resolve(answer));
      }),
    );

    const timeout = setTimeout(() => fail('timeout', 'keychain: no answer from the frame in time'), options.timeoutMs ?? 10 * 60_000);
    cleanups.push(() => clearTimeout(timeout));

    const signal = options.signal;
    if (signal) {
      const onAbort = () => fail('aborted', 'keychain: the request was cancelled');
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort);
      cleanups.push(() => signal.removeEventListener('abort', onAbort));
    }

    frame.ready.then(
      () => {
        if (settled) return;
        frame.handle.show();
        frame.handle.post({ kamui: FRAME_REQUEST, kind, fragment }, frame.keychainOrigin);
        posted = true;
      },
      (error: Error) => settle(() => reject(error)),
    );
  });
}

function viaFrame<T>(
  kind: 'connect' | 'execute' | 'signMessage',
  begin: (store: KeyValueStore) => string,
  finish: (fragment: string, pending: KeyValueStore) => T | null,
  keychainUrl: string,
  redirectUri: string,
  options: FrameOptions,
): Promise<T> {
  const environment = options.environment ?? browserFrameEnvironment();
  // The keychain answers to the origin of `redirectUri` and takes requests from the page that
  // embeds it: both must be this page, or the request would be refused in the frame anyway.
  if (new URL(redirectUri).origin !== environment.origin) {
    return Promise.reject(new Error(`keychain: the redirect address must be on this page's origin (${environment.origin})`));
  }
  const frame = frameFor(keychainUrl, environment, options);
  // The pending request stays in this page's memory, as in popup mode. Nothing is reloaded.
  const pending = memoryStore();
  const fragment = new URL(begin(pending)).hash;
  const run = () => awaitFrame(frame, kind, fragment, options, environment).then((answer) => finish(answer, pending)!);
  const result = frame.queue.then(run, run);
  frame.queue = result.catch(() => {});
  return result;
}

/**
 * App side: connects through the keychain in a frame over this page. Resolves with the
 * connection, which is also saved in `store` as `finishConnect` would. The page is not reloaded.
 *
 * `options.redirectUri` must be on this page's origin; it is shown to the user and never
 * navigated to. Rejects with the keychain's reason if the user refused, and with a
 * `KeychainFrameError` if the frame did not load, timed out or was cancelled.
 */
export function connectWithFrame(options: ConnectOptions, store: KeyValueStore, frame: FrameOptions = {}): Promise<Connection> {
  return viaFrame(
    'connect',
    (pending) => beginConnect(options, pending),
    (fragment, pending) =>
      finishConnect(fragment, { getItem: (key) => pending.getItem(key), setItem: (key, value) => store.setItem(key, value), removeItem: (key) => pending.removeItem(key) }),
    options.keychainUrl,
    options.redirectUri,
    frame,
  );
}

/** App side: renews `connection`'s session in a frame, keeping its key. See `beginExtend`. */
export function extendWithFrame(connection: Connection, options: ConnectOptions, store: KeyValueStore, frame: FrameOptions = {}): Promise<Connection> {
  return viaFrame(
    'connect',
    (pending) => beginExtend(connection, options, pending),
    (fragment, pending) =>
      finishConnect(fragment, { getItem: (key) => pending.getItem(key), setItem: (key, value) => store.setItem(key, value), removeItem: (key) => pending.removeItem(key) }),
    options.keychainUrl,
    options.redirectUri,
    frame,
  );
}

/**
 * App side: asks the user to approve one transaction in a frame. Resolves with the transaction
 * hash once the network has accepted it. Same rules and failures as `connectWithFrame`.
 */
export function executeWithFrame(
  options: { keychainUrl: string; redirectUri: string; appName?: string; calls: Call[] },
  frame: FrameOptions = {},
): Promise<{ transactionHash: string }> {
  return viaFrame('execute', (pending) => beginExecute(options, pending), finishExecute, options.keychainUrl, options.redirectUri, frame);
}

/**
 * App side: asks the user to sign one message in a frame. Resolves with the account, its network
 * and the owner's signature; verify it as after `finishSignMessage`. Same rules and failures as
 * `connectWithFrame`.
 */
export function signMessageWithFrame(
  options: { keychainUrl: string; redirectUri: string; appName?: string; typedData: TypedData },
  frame: FrameOptions = {},
): Promise<{ account: string; chainId: string; signature: string[] }> {
  return viaFrame('signMessage', (pending) => beginSignMessage(options, pending), finishSignMessage, options.keychainUrl, options.redirectUri, frame);
}
