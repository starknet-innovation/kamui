// The pending connect, execute or sign-message request (survives the trip to the issuer), and the
// answer sent back.
import { POPUP_LEAVING, resultUrl, type ConnectRequest, type ExecuteRequest, type ScopedCall, type SignMessageRequest } from '../../sdk/src';
import { framed, postFrameCancelled, postFrameCommitted, postFrameResult } from './frame';
import { show, status } from './ui';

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

/**
 * The request whose transaction is being sent, or was: the user approved it and `send` handed it
 * to the relayer. From then on the app cannot withdraw it: its cancel is answered `committed` and
 * the request is answered when the work ends, so the app learns whether the transaction went
 * through instead of retrying blind. Cleared when the request is answered.
 */
let committed: {
  id: string;
  /** The work is under way (a failed attempt leaves the request committed but idle). */
  running: boolean;
  /** The app asked to cancel while it ran: a failure is then answered, not shown for a retry. */
  abandoned: boolean;
  transactionHash?: string;
} | null = null;

/**
 * Sends the approved request's transaction: `work` hands it to the relayer, calls `sent` with the
 * hash the relayer returns, and answers the request. Does nothing if the app has withdrawn the
 * request (nothing is sent). Otherwise the request is committed first, and the app is told so, so
 * that the check and the commitment happen in one step and a cancel lands either before (the
 * request is withdrawn and nothing is sent) or after (the app waits for this answer).
 */
export async function send(request: { id: string; redirectUri: string }, work: (sent: (transactionHash: string) => void) => Promise<void>): Promise<void> {
  if (withdrawn(request)) return;
  if (committed?.id !== request.id) committed = { id: request.id, running: true, abandoned: false };
  committed.running = true;
  const record = committed;
  if (framed()) postFrameCommitted(request.id, record.transactionHash);
  try {
    await work((transactionHash) => {
      record.transactionHash = transactionHash;
      if (framed()) postFrameCommitted(request.id, transactionHash);
    });
  } catch (error) {
    record.running = false;
    // The app has given up on the request and hidden the frame: no one is there to retry it, so
    // the failure is its answer (the app reads it as an unknown outcome).
    if (record.abandoned && committed === record) {
      status('');
      answer(request, { ok: false, error: `the keychain could not finish the request: ${(error as Error).message}` });
      return;
    }
    throw error;
  }
}

/**
 * The app's cancel of framed request `id`. A request still waiting for the user is withdrawn: put
 * away, the view cleared, and the app told so. A committed one is not withdrawn: the app is told it
 * is committed and gets its answer when the work ends, or at once if its last attempt failed and
 * is not running. A cancel for any other id changes nothing and is confirmed: nothing is pending
 * under that id.
 */
export function cancelFramed(id: string): void {
  const pending = pendingRequest();
  if (!pending || pending.request.id !== id) return postFrameCancelled(id);
  if (committed?.id === id) {
    if (committed.running) {
      committed.abandoned = true;
      return postFrameCommitted(id, committed.transactionHash);
    }
    status('');
    return answer(pending.request, { ok: false, error: 'the approval failed, the transaction may have been sent, and the site withdrew the request' });
  }
  sessionStorage.removeItem(REQUEST);
  status('');
  show();
  postFrameCancelled(id);
}

export function answer(request: { id: string; redirectUri: string }, result: Answer) {
  // A withdrawn request has no one waiting for its answer, and the record pending now, if any, is
  // another request's.
  if (withdrawn(request)) return;
  if (committed?.id === request.id) committed = null;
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
