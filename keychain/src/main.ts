// The Kamui keychain, version 1: full-page redirects (see sdk/src/keychain.ts), or the same
// redirects inside a popup window (sdk/src/popup.ts).
//
// Pages:
//   /connect   an app asks to connect; the request is in the URL fragment
//   /execute   an app asks for one transaction to be approved
//   /sign      an app asks for one message to be signed
//   /callback  the issuer returns here after a sign-in
//   /guardian  a link between an account's owner and a guardian, its data in the URL fragment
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
//   login-waiting.ts    a sign-in that waits, because the owners chose a waiting period
//   login-delay.ts      that waiting period, on the account page
//   proving-session.ts  screen lock and mark while the proof is made
//   sessions.ts  the session registry, and what the account says
//   approval.ts  the connect, execute and sign-message approval pages
//   home.ts      the account page
//   recover-guardian.ts  recovering an account with its guardians
//   guardian-request.ts  asking guardians on other devices for that
//   guardian-page.ts     what a guardian link opens
//   recovery-notice.ts      show and cancel a pending recovery, on the account page and above a request
//   recovery-controller.ts  the rules of that, without the page
//   main.ts      routing (this file)
import { finishLogin, replaceLostLogin, resumeInterruptedLogin, resumeInterruptedMove, showSignIn, showSignInThatWaits } from './login';
import { diedWhileProving } from './proving-session';
import { parseConnectRequest, parseExecuteRequest, parseSignMessageRequest } from '../../sdk/src';
import { loadLogin, noteAccountClass, saveSignCount, type AccountRecord } from './vault';
import { isKnownClass } from './account-classes';
import { provider } from './context';
import { sameFelt } from '../../sdk/src/utils';
import { signingFor } from './owner';
import { REQUEST, answer, pendingRequest, type Pending } from './request';
import { showApproval, showMessage, showTransaction } from './approval';
import { showGuardianLink } from './guardian-page';
import { takeGuardianLink } from './guardian-tab';
import { showHome } from './home';
import { checkRecovery, ownersChangedSentence, recoveryNotice } from './recovery-notice';
import { actions, button, errorNode, ring, show, stacked, status, title } from './ui';
import { explain } from './explain';
import { t } from './i18n';

//
// Routing
//

/** Shows the right page for where things stand: sign in, a pending request, or home. */
async function resume() {
  status(t.loading);
  const login = await loadLogin();
  if (!login) {
    if (await showSignInThatWaits(resume)) return;
    // A sign-in interrupted during its submission may have landed since: then this device is signed in.
    const interrupted = await resumeInterruptedLogin();
    if (interrupted === 'signed-in') return resume();
    return showSignIn(resume, interrupted ?? '');
  }
  diedWhileProving(); // Signed in: nothing to say about an earlier attempt, now or after signing out.
  // A move step interrupted during its submission may have landed since: then the login, or the
  // previous account kept next to it, changed (src/migration.ts).
  if (await resumeInterruptedMove()) return resume();
  // The key or passkey may have been removed from another device since the last visit.
  const signing = signingFor(login.owner, login.account, (count) => void saveSignCount(count).catch(() => {}));
  // A pending recovery is read beside it. That read has its own time limit and never fails, and
  // it decides nothing: the owner check and every approval check stay as they are.
  // It needs the class the account runs now, or a pending recovery could not be read.
  const refreshed = refreshClass(login.account);
  const checking = refreshed.then(() => checkRecovery(login.account));
  if (!(await signing.isOwner())) {
    // This device may be on its way back in with another key, or back in already.
    if (await showSignInThatWaits(resume)) return;
    if (await replaceLostLogin()) return resume();
    const changed = ownersChangedSentence(await checking);
    const reason = login.owner.kind === 'STARK' ? t.deviceLostAccess : t.passkeyNoLongerOwner;
    return showSignIn(resume, changed ? `${changed} ${reason}` : reason);
  }
  await refreshed;
  const pending = pendingRequest();
  if (!pending) return showHome(signing, login.account, resume, checking);
  const notice = checking.then((check) => recoveryNotice({ signing, record: login.account, check, place: 'window', resume }));
  if (pending.kind === 'connect') return showApproval(pending.request, signing, login.account, notice);
  if (pending.kind === 'execute') return showTransaction(pending.request, signing, login.account, notice);
  return showMessage(pending.request, signing, login.account, notice);
}

/** The account may have been upgraded, from here or another device, since its class was stored. */
async function refreshClass(record: AccountRecord): Promise<void> {
  const classHash = await provider.getClassHashAt(record.account).catch(() => undefined);
  if (!classHash || !isKnownClass(classHash) || sameFelt(classHash, record.classHash)) return;
  await noteAccountClass(record, classHash).catch(() => {});
  record.classHash = classHash;
}

async function main() {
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
  } else if (location.pathname === '/guardian') {
    takeGuardianLink();
    status(t.loading);
    return showGuardianLink(resume);
  } else if (location.pathname === '/callback') {
    // A measure-only sign-in (issue #44) leaves its result on the page.
    if ((await finishLogin()) === 'measured') return;
  }
  await resume();
}

/**
 * The page when a request could not be read or a sign-in did not finish. A cancellation is not
 * a failure: the heading says so, and the sentence under it says what to do next.
 */
function fail(error: unknown) {
  status('');
  const explained = explain(error);
  const box = errorNode(error);
  if (explained.cancelled) box.classList.add('calm');
  const pending = pendingRequest();
  const again = button(t.startAgain, () => location.assign('/'), !pending);
  show(
    ring(explained.cancelled ? 'cross' : 'alert'),
    title(explained.cancelled ? t.signInCancelled : t.somethingWentWrong),
    box,
    pending
      ? stacked(button(t.goBackToSite, () => answer(pending.request, { ok: false, error: 'the keychain could not complete the request' }), true), again)
      : actions(again),
  );
}

main().catch(fail);
