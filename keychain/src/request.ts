// The pending site request (survives the trip to the issuer) and the answer sent back.
import { POPUP_LEAVING, resultUrl, type ConnectRequest, type ExecuteRequest, type ScopedCall, type SignMessageRequest } from '../../sdk/src';

export const REQUEST = 'kamui.keychain.request';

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
  | { ok: true; account: string; calldata: string[] }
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
