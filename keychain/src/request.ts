// The pending connect, execute or sign-message request (survives the trip to the issuer), and the
// answer sent back.
import { POPUP_LEAVING, resultUrl, type ConnectRequest, type ExecuteRequest, type SignMessageRequest } from '../../sdk/src';
import { framed, postFrameResult } from './frame';
import { show } from './ui';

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
  | { ok: true; account: string; chainId: string; classHash: string }
  | { ok: true; transactionHash: string }
  | { ok: true; account: string; chainId: string; signature: string[] }
  | { ok: false; error: string };

/**
 * Whether a framed request has been withdrawn: the app cancelled it, and the frame may since have
 * taken another one. Work started for it (a page still loading token details, an approval still
 * being signed) must then stop without drawing, sending or answering anything. Outside a frame a
 * request is never withdrawn.
 */
export function withdrawn(request: { id: string }): boolean {
  return framed() && pendingRequest()?.request.id !== request.id;
}

export function answer(request: { id: string; redirectUri: string }, result: Answer) {
  // A withdrawn request has no one waiting for its answer, and the record pending now, if any, is
  // another request's.
  if (withdrawn(request)) return;
  sessionStorage.removeItem(REQUEST);
  // Framed, the answer is posted to the app's page and this frame waits for the next request.
  if (framed()) {
    postFrameResult(new URL(request.redirectUri).origin, { v: 1, id: request.id, ...result });
    show();
    return;
  }
  location.assign(resultUrl(request, { v: 1, id: request.id, ...result }));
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
