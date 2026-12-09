// The Kamui keychain, version 1: full-page redirects (see sdk/src/keychain.ts), and the same
// requests posted into a frame over the app's page (sdk/src/frame.ts, ./frame.ts).
//
// Pages:
//   /connect   an app asks to connect; the request is in the URL fragment
//   /execute   an app asks for one transaction to be approved
//   /sign      an app asks for one message to be signed
//   /frame     an app embeds the keychain; requests arrive by postMessage, one at a time
//   /callback  the issuer returns here after a sign-in
//   /          this device's account: owners, sessions, recovery file
//
// Everything a site or a token supplies is written with textContent, never as HTML.
//
// Modules:
//   context.ts   the page's fixed elements, the configuration and the RPC provider
//   ui.ts        small DOM helpers
//   request.ts   the pending request from a site, and the answer sent back
//   tokens.ts    tokens and limits as the pages show them
//   login.ts     sign-in
//   sessions.ts  the session registry, and what the account says
//   approval.ts  the connect, execute and sign-message approval pages
//   home.ts      the account page
//   frame.ts     frame mode: the embedding app, its messages, storage access, consent guards
//   main.ts      routing (this file)
import { finishLogin, showSignIn } from './login';
import { fragmentId, parseConnectRequest, parseExecuteRequest, parseSignMessageRequest } from '../../sdk/src';
import { enterFrameMode, framed, postFrameResult, type FrameRequest } from './frame';
import { loadLogin, saveSignCount } from './vault';
import { signingFor } from './owner';
import { REQUEST, answer, pendingRequest, type Pending } from './request';
import { showApproval, showMessage, showTransaction } from './approval';
import { showHome } from './home';
import { button, el, show, status } from './ui';

//
// Routing
//

/** Shows the right page for where things stand: sign in, a pending request, or home. */
async function resume() {
  status('');
  // Framed with no request to show: the app's page keeps the frame hidden, and nothing is drawn.
  if (framed() && !pendingRequest()) return show();
  const login = await loadLogin();
  if (!login) return showSignIn(resume);
  // The key or passkey may have been removed from another device since the last visit.
  const signing = signingFor(login.owner, login.account, (count) => void saveSignCount(count).catch(() => {}));
  if (!(await signing.isOwner())) {
    return showSignIn(resume, login.owner.kind === 'STARK'
      ? 'This device no longer has access to your account. Sign in again to add it back.'
      : 'This passkey is no longer an owner of your account. Sign in another way, or with a passkey that still is.');
  }
  const pending = pendingRequest();
  // The app withdrew its request while this was loading: the frame goes back to drawing nothing.
  if (framed() && !pending) return show();
  if (pending?.kind === 'connect') return showApproval(pending.request, signing, login.account);
  if (pending?.kind === 'execute') return showTransaction(pending.request, signing, login.account);
  if (pending?.kind === 'signMessage') return showMessage(pending.request, signing, login.account);
  return showHome(signing, login.account, resume);
}

/**
 * A request posted by the app's page into the frame. Parsed as a redirect request would be, with
 * the app's origin where the referrer would be, kept like one and shown. One request at a time:
 * the SDK queues its own, and another one arriving while one is pending is refused.
 */
async function takeFrameRequest({ kind, fragment }: FrameRequest, origin: string) {
  const id = fragmentId(fragment);
  const current = pendingRequest();
  if (current) {
    if (id && id !== current.request.id) postFrameResult(origin, { v: 1, id, ok: false, error: 'the keychain is busy with another request' });
    return;
  }
  let request: Pending['request'] | null = null;
  let problem = 'the keychain could not read the request';
  try {
    request = kind === 'connect' ? parseConnectRequest(fragment, origin) : kind === 'execute' ? parseExecuteRequest(fragment, origin) : parseSignMessageRequest(fragment, origin);
  } catch (error) {
    // A malformed request, or one whose redirect address is not the embedding app's: refused,
    // and nothing is drawn, so a page that posts junk cannot make the hidden frame show anything.
    problem = (error as Error).message;
  }
  if (!request) {
    if (id) postFrameResult(origin, { v: 1, id, ok: false, error: problem });
    return;
  }
  sessionStorage.setItem(REQUEST, JSON.stringify({ kind, request } as Pending));
  await resume();
}

async function main() {
  if (location.pathname === '/frame') {
    // A request does not survive a reload of the frame: the app's page asks again.
    sessionStorage.removeItem(REQUEST);
    enterFrameMode({
      onRequest: (request, origin) => void takeFrameRequest(request, origin).catch(fail),
      onCancel: (id) => {
        const pending = pendingRequest();
        if (!pending || pending.request.id !== id) return;
        sessionStorage.removeItem(REQUEST);
        status('');
        show();
      },
    });
    return resume();
  }
  if (location.pathname === '/connect') {
    // Read the request once, while the referrer still says who sent it, and take it out of the
    // address bar before anything else, whether or not it turns out to be acceptable.
    const fragment = location.hash;
    history.replaceState(null, '', '/connect');
    const request = parseConnectRequest(fragment, document.referrer);
    if (request) sessionStorage.setItem(REQUEST, JSON.stringify({ kind: 'connect', request } satisfies Pending));
  } else if (location.pathname === '/execute') {
    const fragment = location.hash;
    history.replaceState(null, '', '/execute');
    const request = parseExecuteRequest(fragment, document.referrer);
    if (request) sessionStorage.setItem(REQUEST, JSON.stringify({ kind: 'execute', request } satisfies Pending));
  } else if (location.pathname === '/sign') {
    const fragment = location.hash;
    history.replaceState(null, '', '/sign');
    const request = parseSignMessageRequest(fragment, document.referrer);
    if (request) sessionStorage.setItem(REQUEST, JSON.stringify({ kind: 'signMessage', request } satisfies Pending));
  } else if (location.pathname === '/callback') {
    await finishLogin();
  }
  await resume();
}

function fail(error: unknown) {
  status('');
  const nodes: Node[] = [el('h2', 'Something went wrong'), el('p', (error as Error).message, 'error')];
  const pending = pendingRequest();
  if (pending) nodes.push(button('Go back to the site', () => answer(pending.request, { ok: false, error: 'the keychain could not complete the request' }), true));
  nodes.push(button('Start again', () => (framed() ? location.reload() : location.assign('/'))));
  show(...nodes);
}

main().catch(fail);
