// The pending connect, execute or sign-message request (survives the trip to the issuer), the
// answer sent back, and the record of what was sent for a site but may never have been answered.
import { POPUP_LEAVING, resultUrl, type ConnectRequest, type ExecuteRequest, type RegistrySession, type ScopedCall, type SignMessageRequest } from '../../sdk/src';

export const REQUEST = 'kamui.keychain.request';
/** In localStorage, not sessionStorage: it has to outlive the tab or popup that was closed. */
export const COMMITTED = 'kamui.keychain.committed';
const MAX_COMMITTED = 10;

/**
 * A grant or transaction this keychain handed to the relayer for a site, noted just before it
 * goes out and forgotten once the answer is on its way back to the site. When the tab or popup is
 * closed in between, the site never hears what happened; the next request from that site finds
 * the note here and settles it against the account (sessions.ts). `nonce` and `executeBefore`
 * are the signed call's: a used nonce means it landed, a closed window with the nonce unused
 * means it never will.
 */
export type Committed =
  | { kind: 'connect'; origin: string; nonce: string; executeBefore: number; at: number; session: RegistrySession }
  | { kind: 'execute'; origin: string; nonce: string; executeBefore: number; at: number };

export function loadCommitted(): Committed[] {
  try {
    const text = localStorage.getItem(COMMITTED);
    const list = text ? (JSON.parse(text) as unknown) : [];
    return Array.isArray(list) ? (list as Committed[]) : [];
  } catch {
    return [];
  }
}

export function saveCommitted(list: Committed[]): void {
  try {
    if (list.length === 0) localStorage.removeItem(COMMITTED);
    else localStorage.setItem(COMMITTED, JSON.stringify(list.slice(-MAX_COMMITTED)));
  } catch { /* storage is full or off: the account page still shows what landed */ }
}

/** Notes a call about to go to the relayer. */
export function noteCommitted(record: Committed): void {
  saveCommitted([...loadCommitted().filter((other) => other.nonce !== record.nonce), record]);
}

/** Forgets a call whose answer is on its way to the site. */
export function forgetCommitted(nonce: string): void {
  saveCommitted(loadCommitted().filter((other) => other.nonce !== nonce));
}

export type Pending =
  | { kind: 'connect'; request: ConnectRequest }
  | { kind: 'execute'; request: ExecuteRequest }
  | { kind: 'signMessage'; request: SignMessageRequest };

export function pendingRequest(): Pending | null {
  const text = sessionStorage.getItem(REQUEST);
  return text ? (JSON.parse(text) as Pending) : null;
}

type Answer =
  | { ok: true; account: string; chainId: string; classHash: string; calls?: ScopedCall[] }
  | { ok: true; transactionHash: string }
  | { ok: true; account: string; chainId: string; signature: string[] }
  | { ok: false; error: string };

export function answer(request: { id: string; redirectUri: string }, result: Answer) {
  sessionStorage.removeItem(REQUEST);
  location.assign(resultUrl(request, { v: 1, id: request.id, ...result }));
}

/**
 * The way back from a refused request: a link to the site, "Back to <host>", that carries the
 * refusal to the site as `answer` would. A link, not a button: nothing is about to be done, and
 * the address shows where it goes.
 */
export function refusalLink(request: { id: string; redirectUri: string }, error: string): HTMLAnchorElement {
  const link = document.createElement('a');
  link.className = 'back';
  link.textContent = `Back to ${new URL(request.redirectUri).host}`;
  link.href = resultUrl(request, { v: 1, id: request.id, ok: false, error });
  link.onclick = () => sessionStorage.removeItem(REQUEST);
  return link;
}

/**
 * Popup mode (sdk/src/popup.ts): when an app opened this window for a request, tells the app's
 * page that the window is about to visit the issuer. An issuer that sets
 * Cross-Origin-Opener-Policy cuts the link between the two windows, and the app's page would
 * otherwise take that for the user closing the popup. The note carries only the request's id
 * and is addressed to the origin the answer goes to, so no other opener can read it.
 */
export function noteLeavingForIssuer() {
  const pending = pendingRequest();
  if (!pending || !window.opener) return;
  try {
    window.opener.postMessage({ kamui: POPUP_LEAVING, id: pending.request.id }, new URL(pending.request.redirectUri).origin);
  } catch { /* the opener is gone: nothing to tell */ }
}
