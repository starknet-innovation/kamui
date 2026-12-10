// Frame mode: the keychain inside an iframe over an app's page (sdk/src/frame.ts).
//
// The page is /frame?app=<origin>. The server answers it with `frame-ancestors <origin>`, so only
// that origin can embed it, and this module makes the page take requests only from its parent
// window when the message comes from that origin. The answer goes back to the parent, addressed
// to that origin alone. Nothing is navigated: the request arrives by postMessage and the answer
// leaves the same way.
//
// What is different inside a frame:
//   - Storage is partitioned: the browser gives this frame storage of its own, apart from what the
//     keychain stored when the user visited it as a page. The sign-in page offers a passkey (not
//     partitioned), the page's storage through the Storage Access API where the browser grants
//     it, or a window to sign in as usual.
//   - The embedding page could cover or hide the frame and lead the user to click where the
//     approval button is (clickjacking), or paint its own text over the request's details. A
//     consent button is armed only after a pause that starts again whenever it comes back into
//     view, only while it and the whole request card are in view and, where the browser can
//     tell, actually visible, and only when the frame is large enough to show the request.
import { FRAME_CANCEL, FRAME_CANCELLED, FRAME_COMMITTED, FRAME_READY, FRAME_REQUEST, FRAME_RESULT, isLoopbackHost, toFragment } from '../../sdk/src';
import { useIndexedDb } from './vault';
import { CONSENT_RECHECK } from './ui';

/** Set once by `enterFrameMode`; the app origin the frame answers to. */
let app: string | null = null;

/** Whether this page runs framed. */
export const framed = () => app !== null;

/** The origin of the page that embeds the keychain. Throws outside frame mode. */
export function frameApp(): string {
  if (app === null) throw new Error('not in frame mode');
  return app;
}

/** Below this the request cannot be shown in full, and no consent is taken. */
export const MIN_FRAME_WIDTH = 320;
export const MIN_FRAME_HEIGHT = 400;
/** A consent button does nothing for this long after it appears. */
export const CONSENT_DELAY_MS = 600;

/** A bare origin: scheme and host, a port at most, nothing else. */
export function parseOrigin(value: string | null): string | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.origin !== value || url.origin === 'null') return null;
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) return null;
  return url.origin;
}

export type FrameRequest = { kind: 'connect' | 'execute' | 'signMessage'; fragment: string };

/**
 * Checks the page's place: it must be a frame, a direct child of the top window, embedded by the
 * origin its address names (checked against `location.ancestorOrigins` where the browser has it;
 * the server's `frame-ancestors` enforces it everywhere). Then starts listening for requests and
 * tells the parent the keychain is ready. Returns the app origin.
 */
export function enterFrameMode(handlers: {
  onRequest: (request: FrameRequest, origin: string) => void;
  onCancel: (id: string) => void;
}): string {
  const named = parseOrigin(new URL(location.href).searchParams.get('app'));
  if (!named) throw new Error('This page is for apps that embed Kamui, and this address names no app.');
  if (window.parent === window) throw new Error('This page is for apps that embed Kamui. Open Kamui at its own address instead.');
  if (window.parent !== window.top) throw new Error('Kamui cannot run inside a frame that is itself inside a frame.');
  const ancestors = (location as Location & { ancestorOrigins?: DOMStringList }).ancestorOrigins;
  if (ancestors && (ancestors.length !== 1 || ancestors[0] !== named)) throw new Error('This page is embedded by another site than the one its address names.');
  app = named;
  document.body.classList.add('framed');

  window.addEventListener('message', (event: MessageEvent) => {
    if (event.origin !== named || event.source !== window.parent) return;
    const data = event.data as { kamui?: unknown; kind?: unknown; fragment?: unknown; id?: unknown } | null;
    if (typeof data !== 'object' || data === null) return;
    if (data.kamui === FRAME_REQUEST) {
      if ((data.kind !== 'connect' && data.kind !== 'execute' && data.kind !== 'signMessage') || typeof data.fragment !== 'string') return;
      handlers.onRequest({ kind: data.kind, fragment: data.fragment }, event.origin);
    } else if (data.kamui === FRAME_CANCEL && typeof data.id === 'string') {
      handlers.onCancel(data.id);
    }
  });
  window.parent.postMessage({ kamui: FRAME_READY }, named);
  return named;
}

/** Posts an answer to the parent window, addressed to the app's origin, which `redirectOrigin` must equal. */
export function postFrameResult(redirectOrigin: string, result: Parameters<typeof toFragment>[0]): void {
  const to = frameApp();
  if (redirectOrigin !== to) throw new Error('the answer is for another origin than the one embedding Kamui');
  window.parent.postMessage({ kamui: FRAME_RESULT, fragment: toFragment(result) }, to);
}

/**
 * Tells the app that request `id` is committed: the user approved it and the keychain is sending
 * its transaction (with its hash once the relayer has returned it), so a cancel can no longer
 * withdraw it and the answer will come. Carries only the id the app gave and the hash.
 */
export function postFrameCommitted(id: string, transactionHash?: string): void {
  window.parent.postMessage({ kamui: FRAME_COMMITTED, id, ...(transactionHash ? { transactionHash } : {}) }, frameApp());
}

/** Tells the app that its cancel of request `id` was honoured: nothing was or will be sent for it. */
export function postFrameCancelled(id: string): void {
  window.parent.postMessage({ kamui: FRAME_CANCELLED, id }, frameApp());
}

type StorageAccessDocument = Document & {
  hasStorageAccess?: () => Promise<boolean>;
  requestStorageAccess?: (types?: Record<string, boolean>) => Promise<unknown>;
};

/** Whether this browser has the Storage Access API at all. */
export const storageAccessAvailable = () => typeof (document as StorageAccessDocument).requestStorageAccess === 'function';

/**
 * Asks the browser for the keychain's own storage, the one its pages use, from inside the frame.
 * Must run from a click. Chromium hands back a handle with an unpartitioned IndexedDB, which the
 * vault then uses; Firefox unpartitions the page's storage in place; Safari grants cookies only,
 * so the vault stays empty there and the caller says so. Throws when the browser refuses.
 */
export async function requestPageStorage(): Promise<void> {
  const doc = document as StorageAccessDocument;
  if (!doc.requestStorageAccess) throw new Error('This browser cannot share Kamui\'s storage with a frame.');
  let handle: unknown;
  try {
    handle = await doc.requestStorageAccess({ indexedDB: true });
  } catch (error) {
    // A browser that does not know the argument may refuse it; the plain form is asked next.
    if (!(error instanceof TypeError)) throw new Error('The browser did not allow Kamui to use its storage here.');
    try {
      await doc.requestStorageAccess();
    } catch {
      throw new Error('The browser did not allow Kamui to use its storage here.');
    }
    return;
  }
  const db = (handle as { indexedDB?: IDBFactory } | undefined)?.indexedDB;
  if (db) useIndexedDb(db);
}

/**
 * Protects a consent button against clickjacking while framed. The button is disabled:
 *   - while the frame is too small to show the request;
 *   - until the whole button is in view, and until the whole of `card` (the element that shows
 *     the request's details and holds the button) is in view;
 *   - without a browser that reports visibility, or while the
 *     button or any part of `card` is covered, transparent or otherwise not actually visible, so
 *     the page cannot paint its own text over the request's origin, calls or amounts while
 *     leaving the button clear;
 *   - for `CONSENT_DELAY_MS` each time all of that comes to hold: when the button first appears,
 *     and again whenever it comes back after the page hid, moved, shrank or covered the frame.
 * It never re-enables the button while its own action runs. `note` gets the reason, when there
 * is one worth telling the user.
 */
export function guardConsent(node: HTMLButtonElement, note: HTMLElement, card: Element): void {
  if (!framed()) return;
  node.disabled = true;
  node.dataset.consent = 'held';
  const unavailable = () => {
    note.hidden = false;
    note.textContent = 'This browser cannot verify that an embedded Kamui request is visible. Deny this request and ask the app to open Kamui in a separate window.';
  };
  if (typeof IntersectionObserver === 'undefined'
    || typeof IntersectionObserverEntry === 'undefined'
    || !('isVisible' in IntersectionObserverEntry.prototype)) {
    unavailable();
    return;
  }
  /** Whether the button has been showable for a whole `CONSENT_DELAY_MS`, without a break. */
  let armed = false;
  /** Counts the delay down while the button is showable and not yet armed. */
  let arming: ReturnType<typeof setTimeout> | null = null;
  /** How much of the button, and of the card, is in view: 0 none, 1 all of it. */
  let shown = 0;
  let cardShown = 0;
  /** Positive visibility is required for both the button and its details. */
  let visible = false;
  let cardVisible = false;
  const roomy = () => window.innerWidth >= MIN_FRAME_WIDTH && window.innerHeight >= MIN_FRAME_HEIGHT;
  /** Everything but the delay and the button's own action. */
  const showable = () => roomy() && shown >= 1 && visible && cardShown >= 1 && cardVisible;
  let observer: IntersectionObserver | null = null;
  /** Once the button has been drawn and then taken away (another page), the guard stops. */
  let drawn = false;
  const update = () => {
    if (node.isConnected) drawn = true;
    else if (drawn) return stop();
    if (!showable()) {
      // Hidden, moved away, shrunk or covered: when it is back, the delay starts again.
      armed = false;
      if (arming !== null) clearTimeout(arming);
      arming = null;
    } else if (!armed && arming === null) {
      arming = setTimeout(() => {
        arming = null;
        armed = true;
        update();
      }, CONSENT_DELAY_MS);
    }
    // A button whose action is still running (src/ui.ts) stays disabled whatever the frame does.
    const ok = armed && showable() && node.dataset.running !== 'true';
    node.disabled = !ok;
    node.dataset.consent = ok ? 'ready' : 'held';
    note.textContent = !roomy()
      ? 'Kamui needs more room to show this request. Make the window larger, or ask the site to open Kamui in a window.'
      : cardShown < 1
        ? 'The whole request is not in view, so Kamui will not take your approval. Make the window larger, or ask the site to show Kamui in full.'
        : cardVisible === false
          ? 'Something on the page may be covering this request, so Kamui will not take your approval until it can see all of it.'
          : shown > 0 && shown < 1
            ? 'Scroll until the whole button is in view.'
            : shown >= 1 && visible === false
              ? 'Kamui cannot see that this button is fully visible. Something may be covering it.'
              : '';
  };
  const stop = () => {
    observer?.disconnect();
    window.removeEventListener('resize', update);
    if (arming !== null) clearTimeout(arming);
  };
  try {
    observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries as (IntersectionObserverEntry & { isVisible?: boolean })[]) {
          const ratio = entry.intersectionRatio >= 0.999 ? 1 : entry.intersectionRatio;
          const seen = entry.isVisible === true;
          if (entry.target === node) {
            shown = ratio;
            visible = seen;
          } else {
            cardShown = ratio;
            cardVisible = seen;
          }
        }
        update();
      },
      { threshold: [0, 0.5, 0.999], trackVisibility: true, delay: 100 } as IntersectionObserverInit,
    );
    observer.observe(node);
    observer.observe(card);
  } catch {
    stop();
    unavailable();
    return;
  }
  window.addEventListener('resize', update);
  node.addEventListener(CONSENT_RECHECK, update);
  update();
}
