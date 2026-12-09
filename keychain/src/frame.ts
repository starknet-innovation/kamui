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
//     approval button is (clickjacking). A consent button is armed only after a pause, only
//     while the browser reports the button as actually visible (where it can tell), and only when
//     the frame is large enough to show the request.
import { FRAME_CANCEL, FRAME_READY, FRAME_REQUEST, FRAME_RESULT, isLoopbackHost, toFragment } from '../../sdk/src';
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
 * Protects a consent button against clickjacking while framed: disabled for `CONSENT_DELAY_MS`
 * after it appears, disabled while the frame is too small to show the request, disabled until the
 * whole button is in view, and, where the browser reports it (`IntersectionObserver` with
 * `trackVisibility`), disabled while the button is covered, transparent or otherwise not actually
 * visible. It never re-enables the button while its own action runs. `note` gets the reason, when
 * there is one worth telling the user.
 */
export function guardConsent(node: HTMLButtonElement, note: HTMLElement): void {
  if (!framed()) return;
  node.disabled = true;
  node.dataset.consent = 'held';
  let armed = false;
  /** How much of the button is in view: 0 none, 1 all of it. */
  let shown = 0;
  /** What the browser says about the button being really visible; null where it cannot tell. */
  let visible: boolean | null = null;
  const roomy = () => window.innerWidth >= MIN_FRAME_WIDTH && window.innerHeight >= MIN_FRAME_HEIGHT;
  const update = () => {
    // A button whose action is still running (src/ui.ts) stays disabled whatever the frame does.
    const ok = armed && roomy() && shown >= 1 && visible !== false && node.dataset.running !== 'true';
    node.disabled = !ok;
    node.dataset.consent = ok ? 'ready' : 'held';
    note.textContent = !roomy()
      ? 'Kamui needs more room to show this request. Make the window larger, or ask the site to open Kamui in a window.'
      : shown > 0 && shown < 1
        ? 'Scroll until the whole button is in view.'
        : shown >= 1 && visible === false
          ? 'Kamui cannot see that this button is fully visible. Something may be covering it.'
          : '';
  };
  setTimeout(() => {
    armed = true;
    update();
  }, CONSENT_DELAY_MS);
  window.addEventListener('resize', update);
  node.addEventListener(CONSENT_RECHECK, update);
  if (typeof IntersectionObserver !== 'undefined') {
    const tracks = 'isVisible' in IntersectionObserverEntry.prototype;
    const observer = new IntersectionObserver(
      (entries) => {
        const last = entries[entries.length - 1] as (IntersectionObserverEntry & { isVisible?: boolean }) | undefined;
        if (!last) return;
        shown = last.intersectionRatio >= 0.999 ? 1 : last.intersectionRatio;
        if (tracks) visible = last.isVisible === true;
        update();
      },
      { threshold: [0, 0.5, 0.999], ...(tracks ? { trackVisibility: true, delay: 100 } : {}) } as IntersectionObserverInit,
    );
    observer.observe(node);
  } else {
    shown = 1;
  }
  update();
}
