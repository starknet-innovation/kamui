// Sign-in: the sign-in page, the trip to the issuer, and adding this device to the account on return.
import { browserProver, assertBrowserProvingSupported } from './proving';
import { chainIdFelt } from '../server-config';
import {
  KamuiReader,
  OWNER_KINDS,
  accountAddressFromLogin,
  assertionIsForRpId,
  authUrl,
  beginLogin,
  browserRecoverBackend,
  bytesToHex,
  checkClientData,
  completeLogin,
  discoverPasskey,
  exportPepper,
  fetchPepper,
  findPasskeyOwner,
  newKeyPair,
  parseAuthenticatorData,
  parseLoginRedirect,
  parsePepperFile,
  webAuthnAvailable,
  pepperFromFile,
  toBase64Url,
  type LoginAttempt,
  type LoginProvider,
  type Pepper,
  type PepperFile,
} from '../../sdk/src';
import { askToKeepStorage, loadKnownSignIns, loadLogin, loadPendingAccount, loadPendingDevice, loadPendingGuardianRecovery, saveLogin, savePendingAccount, savePendingDevice, saveKnownSignIns, savePendingPepperFile, takePendingPepperFile, type AccountRecord } from './vault';
import { accountLeftBehind, signInSubject, withSignIn, type KnownSignIn } from './returning';
import { showGuardianRecovery } from './recover-guardian';
import { rpId, signingFor, storedStarkOwner } from './owner';
import { config, provider, signInServices, view } from './context';
import { answer, noteLeavingForIssuer, pendingRequest } from './request';
import { ask, button, el, guardLeaving, noteDone, sameFelt, short, show, status } from './ui';
import { elapsedWords } from './time';

const ATTEMPT = 'kamui.keychain.attempt';
/** A recovery file is a few hundred bytes. Anything much larger is not one. */
const MAX_RECOVERY_FILE_BYTES = 16_384;

/** Shows the right page for where things stand. Passed in by main.ts, which owns routing. */
type Resume = () => Promise<void>;

/** Why Google and Apple sign-in are missing on a chain without browser proving. The first sentence is what the page shows (and a test pins). */
export const NO_BROWSER_PROVING = 'Accounts cannot be created on this site yet. If you already have an account, sign in with your passkey, or recover it with a guardian. To create one, use a Kamui site that offers Google or Apple sign-in.';
const browserProving = () => config.browserProving !== false;

function assertProvingAvailable() {
  if (!browserProving()) throw new Error(NO_BROWSER_PROVING);
  assertBrowserProvingSupported(config.proverRpcUrl, config.chain ?? 'SN_SEPOLIA');
  if (!config.proverReady) throw new Error('Browser prover assets are unavailable. The wallet operator must install the pinned release before recovery.');
  if (![config.proverExecutor, config.jwkRegistry].every(v => /^0x[0-9a-f]+$/i.test(v) && BigInt(v) !== 0n)) throw new Error('Browser proving is not configured for this network.');
}

const ISSUERS: Record<LoginProvider, { name: string; iss: string }> = {
  google: { name: 'Google', iss: 'https://accounts.google.com' },
  apple: { name: 'Apple', iss: 'https://appleid.apple.com' },
};

const clientIdOf = (provider: LoginProvider) => (provider === 'google' ? config.googleClientId : config.appleClientId ?? '');

/** What the tab keeps while the user is at the issuer. The recovery file itself is in the vault. */
type StoredAttempt = { attempt: LoginAttempt; fromFile: boolean };

/**
 * Reads a recovery file the user chose and checks what can be checked before the sign-in: that
 * it is a recovery file, for this network and this version of the account. Whether it is this
 * user's can only be told once the issuer has answered (`finishLogin`).
 */
async function readRecoveryFile(chosen: File): Promise<PepperFile> {
  if (chosen.size > MAX_RECOVERY_FILE_BYTES) throw new Error('This is not a Kamui recovery file: it is too large.');
  let file: PepperFile;
  try {
    file = parsePepperFile(await chosen.text());
  } catch (error) {
    throw new Error(`This is not a Kamui recovery file (${(error as Error).message.replace(/^pepper file: /, '')}).`);
  }
  if (!sameFelt(file.chainId, await provider.getChainId())) throw new Error('This recovery file is for another network and cannot be used here.');
  if (!sameFelt(file.classHash, config.classHash)) throw new Error('This recovery file is for another version of the Kamui account and cannot be used here.');
  return file;
}

async function startLogin(via: LoginProvider, file: PepperFile | null, resume: Resume) {
  // This page may be stale: the user may have signed in from another tab since it was drawn.
  // A second sign-in would add a second key for the same device, so look again first.
  const existing = await loadLogin();
  if (existing && (await signingFor(existing.owner, existing.account).isOwner())) {
    return resume();
  }
  assertProvingAvailable();
  if (file) {
    const issuer = ISSUERS[via];
    if (file.iss !== issuer.iss) {
      const other = Object.values(ISSUERS).find((known) => known.iss === file.iss);
      throw new Error(`This recovery file is for a sign-in with ${other ? other.name : 'another service'}, not with ${issuer.name}.`);
    }
    if (file.aud !== clientIdOf(via)) throw new Error('This recovery file was made for another application and cannot be used here.');
  }
  // A key left by a sign-in that did not finish is used again rather than replaced: if its
  // submission landed after the page was left, the account already lists it and no proof is
  // needed; if it did not, nothing is lost. A fresh key each time would leave the old one an
  // owner nobody holds.
  const device = (await loadPendingDevice()) ?? newKeyPair();
  await savePendingDevice(device);
  await savePendingAccount(null);
  // The file waits in the vault, sealed like the keys, and is taken out again by `finishLogin`.
  // Without a file, this also removes one left by a sign-in that was never finished.
  await savePendingPepperFile(file);
  const attempt = beginLogin(via, device.publicKey);
  sessionStorage.setItem(ATTEMPT, JSON.stringify({ attempt, fromFile: file !== null } satisfies StoredAttempt));
  noteLeavingForIssuer();
  location.assign(authUrl(attempt, clientIdOf(via), config.redirectUri));
}

/**
 * Signs in with a passkey the user added to their account on another device: no login, no proof,
 * no pepper service. The authenticator names the account (the passkey was registered with the
 * account address as its user handle); that is a hint, and the account is what decides: the
 * passkey must verify against one of the account's passkey owners before anything is stored.
 */
async function signInWithPasskey(resume: Resume) {
  // The authenticator is asked first, straight from the click: some browsers want the gesture.
  const found = await discoverPasskey({ rpId: rpId() });
  if (!found.account) throw new Error('This passkey is not attached to a Kamui account.');
  checkClientData(found.assertion.clientDataJSON, found.challengeHash, location.origin);
  if (!(await assertionIsForRpId(found.assertion.authenticatorData, rpId()))) throw new Error('This passkey was made for another site.');
  const chainId = await provider.getChainId();
  let classHash: string;
  try {
    classHash = await provider.getClassHashAt(found.account);
  } catch {
    throw new Error('The account this passkey names is not deployed on this network.');
  }
  if (!sameFelt(classHash, config.classHash)) throw new Error('The account this passkey names runs another version of Kamui and cannot be used here.');
  const owners = await new KamuiReader(provider, found.account).ownersDetailed();
  const candidates = owners.filter((owner) => sameFelt(owner.kind, OWNER_KINDS.WEBAUTHN_P256));
  const match = await findPasskeyOwner(candidates, found.assertion);
  if (!match) {
    throw new Error(
      `This passkey is not an owner of the account it names. It may have been removed; ${browserProving() ? `sign in with ${signInServices()} to add a key for this device instead` : 'use another passkey added to your account, or recover with your guardians'}.`,
    );
  }
  // Acquire the lock after the gesture-sensitive authenticator ceremony, but before reading
  // or writing the vault so an OAuth callback can't commit between the two.
  const account = { account: found.account, chainId, classHash };
  if (await withSignInLock(() => storePasskey(found, match, account))) await askToKeepStorage();
  await resume();
}

async function storePasskey(
  found: Awaited<ReturnType<typeof discoverPasskey>>,
  match: NonNullable<Awaited<ReturnType<typeof findPasskeyOwner>>>,
  account: AccountRecord,
): Promise<boolean> {
  const existing = await loadLogin();
  if (existing && (await signingFor(existing.owner, existing.account).isOwner())) {
    noteDone('This device was already signed in from another tab. Nothing was changed.');
    return false;
  }
  await saveLogin(
    {
      kind: 'WEBAUTHN_P256',
      credentialId: toBase64Url(found.credentialId),
      publicKey: { x: bytesToHex(match.publicKey.x), y: bytesToHex(match.publicKey.y) },
      signCount: parseAuthenticatorData(found.assertion.authenticatorData).signCount,
    },
    account,
  );
  noteDone('Signed in with your passkey. No session was ended.');
  return true;
}

/**
 * A sign-in that was interrupted between proving and the account change landing (the tab closed
 * or reloaded during "Submitting your proof"): the key it was adding is still here, with the
 * account it was for. If the account lists the key by now, the sign-in did finish and this
 * device is signed in with it, with no second trip to the issuer and no second key. If not, the
 * sign-in page says what happened; `startLogin` then uses the same key again. Answers
 * 'signed-in', the sentence for the sign-in page, or null when nothing was interrupted.
 */
export async function resumeInterruptedLogin(): Promise<'signed-in' | string | null> {
  return withSignInLock(resumeInterruptedLoginHeld, () => RUNNING_ELSEWHERE);
}

async function resumeInterruptedLoginHeld(): Promise<'signed-in' | string | null> {
  if (await loadLogin()) return 'signed-in';
  const [device, account] = await Promise.all([loadPendingDevice(), loadPendingAccount()]);
  if (!device || !account) return null;
  let listed = false;
  try {
    listed = await new KamuiReader(provider, account.account).isOwner(device.publicKey);
  } catch { /* the chain could not be read: the sign-in page says the sign-in was interrupted */ }
  if (listed) {
    await saveLogin(storedStarkOwner(device), account, { consumePending: true });
    await rememberSignIn(account);
    noteDone('An earlier sign-in on this device had finished after all: this device is signed in. Every session on your account ended when it was added.');
    await askToKeepStorage();
    return 'signed-in';
  }
  return `A sign-in on this device was interrupted before it finished. Nothing was added to your account; continue with ${signInServices()} to finish it.`;
}

export function showSignIn(resume: Resume, reason = '') {
  const pending = pendingRequest();
  const request = pending?.request;
  const page = el('div', '', 'signin');
  const nodes: Node[] = [el('h2', 'Sign in')];
  if (pending) {
    const origin = new URL(pending.request.redirectUri).origin;
    const asks = pending.kind === 'connect' ? 'wants to connect' : pending.kind === 'execute' ? 'asks you to approve a transaction' : 'asks you to sign a message';
    nodes.push(el('p', `${origin} ${asks}. Sign in first.`, 'origin'));
  }
  if (reason) nodes.push(el('p', reason, 'warn'));

  // The recovery file, if the user chooses one. It stays in this page until a sign-in starts.
  let file: PepperFile | null = null;
  let reading: Promise<void> = Promise.resolve();
  const input = el('input');
  input.type = 'file';
  input.id = 'recovery-file';
  input.accept = '.json,application/json';
  const label = el('label', 'Recovery file (optional)');
  label.htmlFor = input.id;
  const fileNote = el('p', '', 'note');
  fileNote.id = 'recovery-file-note';
  input.onchange = () => {
    reading = (async () => {
      file = null;
      fileNote.className = 'note';
      fileNote.textContent = '';
      const chosen = input.files?.[0];
      if (!chosen) return;
      try {
        file = await readRecoveryFile(chosen);
        fileNote.textContent = `Recovery file for the account ${short(file.account)}. Your account will be taken from this file, and Kamui's account lookup will not be asked.`;
      } catch (error) {
        input.value = '';
        fileNote.className = 'error';
        fileNote.textContent = (error as Error).message;
      }
    })();
  };
  const signIn = (via: LoginProvider) => async () => {
    await reading;
    await withSignInLock(() => startLogin(via, file, resume));
  };

  // One primary action. A first-time user reads one sentence and presses one button; what the
  // sign-in costs (a few minutes, every session ended) is said once, under it, in plain words.
  const primary = el('div', '', 'signin-primary');
  if (browserProving()) {
    primary.append(
      el('p', `Continue with ${signInServices()} to create your account, or to add this device to the account you already have.`),
      button('Continue with Google', signIn('google'), true),
    );
    if (config.appleClientId) primary.append(button('Continue with Apple', signIn('apple'), true));
    primary.append(
      el('p', 'The first sign-in on a device takes a few minutes and ends every session your sites have, on every device. It needs a recent desktop Chromium browser, with 8 GB of memory recommended.', 'note'),
    );
  } else {
    const note = el('p', NO_BROWSER_PROVING, 'note');
    note.id = 'no-browser-proving';
    primary.append(note);
  }
  primary.append(
    el('p', 'Browser storage can disappear. If this browser loses this device\'s key (Safari after inactivity, a private window, clearing website data), you sign in again; a recovery file does not bring the key back.', 'note'),
  );
  nodes.push(primary);

  // The fast path for someone who already has an account: no wait, no session ended.
  if (webAuthnAvailable()) {
    const passkey = el('div', '', 'signin-passkey');
    passkey.append(
      el('h3', 'Already have an account?'),
      el('p', 'A passkey you added to your account on another device signs you in here at once. Nothing is verified for minutes, and no session is ended.', 'note'),
      button('Use a passkey', () => signInWithPasskey(resume)),
    );
    nodes.push(passkey);
  }
  if (request) nodes.push(button('Cancel', () => answer(request, { ok: false, error: 'cancelled by the user' })));

  // Everything else folds away, so the page is one decision for a first-time user. Where there
  // is no Google or Apple sign-in these are the only ways in, so they start open; so do they
  // when a guardian recovery is in progress from this device.
  const more = el('details', '', 'more');
  more.append(el('summary', 'More ways to sign in'));
  more.open = !browserProving();
  const guardianNote = el('p', '', 'note');
  const guardianButton = button('Recover with a guardian', () => showGuardianRecovery(resume));
  guardianNote.hidden = true;
  more.append(
    el('h3', 'Lost this device\'s key and your passkeys?'),
    el('p', 'If your account has guardians (a Starknet or Ethereum wallet you named), they can give this device a new key. A recovery takes seven days, and an owner who still has access can stop it.', 'note'),
    guardianNote,
    guardianButton,
  );
  void loadPendingGuardianRecovery().then((record) => {
    if (!record) return;
    guardianNote.textContent = `A guardian recovery of the account ${short(record.account)} is in progress from this device.`;
    guardianNote.hidden = false;
    guardianButton.textContent = 'Continue the guardian recovery';
    more.open = true;
  });
  // A recovery file only serves a Google or Apple sign-in.
  if (browserProving()) more.append(
    el('h3', 'Have a recovery file?'),
    el('p', `Choose it here, then continue with ${signInServices()} as usual. The file tells Kamui which account is yours when its account lookup cannot be reached; it is not a key and does not sign you in by itself.`, 'note'),
    label,
    input,
    fileNote,
  );
  nodes.push(more);
  page.append(...nodes);
  show(page);
}

/**
 * The steps of a sign-in on a new device, in the order they run, with what is normal for each.
 * The hard limits are the prover's 20-minute deadline (proving.ts) and the backend client's
 * 20-minute polling timeout (sdk/src/login.ts), after which the sign-in stops by itself.
 */
const SIGN_IN_STEPS = [
  { name: 'Finding your account', normal: 'usually seconds' },
  { name: 'Creating your account on Starknet', normal: 'usually a minute or two, never more than 20' },
  { name: 'Verifying your sign-in in this browser', normal: 'usually a few minutes on a desktop computer, never more than 20' },
  { name: 'Adding this device to your account', normal: 'usually a minute or two, never more than 20' },
] as const;

/** Which step a status line from the SDK or from this file belongs to. */
const STEP_OF: [RegExp, number][] = [
  [/^(Looking up|Checking) your account/, 0],
  [/^Deploying your account/, 1],
  [/^(Preparing the browser proof|Loading the verifier|Preparing your sign-in|Verifying your sign-in in this browser)/, 2],
  [/^Submitting your proof/, 3],
];

/**
 * The sign-in page while it works: the heading says which step of four is running, the list says
 * which steps are over, how long the current one has run and what is normal for it, and the tab
 * title says the same for a user who switched away. The status line under it keeps the finer
 * detail each step reports. `note` takes every status text; `stop` ends the clock.
 */
function signInProgress(): { nodes: Node[]; note: (text: string) => void; stop: () => void } {
  const heading = el('h2', 'Signing in');
  const list = el('ol', '', 'steps');
  list.setAttribute('aria-label', 'Sign-in steps');
  const items = SIGN_IN_STEPS.map((step) => el('li', step.name));
  list.append(...items);
  let current = -1;
  let since = Date.now();
  const skipped = new Set<number>();
  const render = () => {
    items.forEach((item, index) => {
      const step = SIGN_IN_STEPS[index]!;
      item.removeAttribute('aria-current');
      if (index === current) {
        item.setAttribute('aria-current', 'step');
        item.textContent = `${step.name}: ${elapsedWords(Date.now() - since)} so far; ${step.normal}.`;
      } else if (skipped.has(index)) {
        item.textContent = `${step.name}: not needed, your account already exists.`;
      } else if (index < current) {
        item.textContent = `${step.name}: done.`;
      } else {
        item.textContent = step.name;
      }
    });
    if (current >= 0) {
      heading.textContent = `Signing in (step ${current + 1} of ${SIGN_IN_STEPS.length})`;
      document.title = `Kamui: signing in, step ${current + 1} of ${SIGN_IN_STEPS.length}`;
    }
  };
  const timer = setInterval(render, 1000);
  return {
    nodes: [heading, el('p', 'Keep this page open. Signing in on a new device takes a few minutes the first time.', 'note'), list],
    note(text) {
      const step = STEP_OF.find(([pattern]) => pattern.test(text))?.[1];
      if (step === undefined || step === current) return;
      // A step that never ran was not needed: the account was already on Starknet.
      for (let index = current + 1; index < step; index++) skipped.add(index);
      current = step;
      since = Date.now();
      render();
    },
    stop() {
      clearInterval(timer);
      document.title = 'Kamui';
    },
  };
}

/**
 * Held by the tab that is finishing a sign-in, from the issuer's answer until the key is stored.
 * Other tabs acquire it before starting, resuming, or saving another sign-in.
 */
const SIGN_IN_LOCK = 'kamui.keychain.sign-in';

const RUNNING_ELSEWHERE = 'A sign-in is running in another tab of this browser. Let it finish there, then reload this page.';

function signInBusy(): never {
  throw new Error(RUNNING_ELSEWHERE);
}

async function withSignInLock<T>(work: () => Promise<T>, busy: () => T = signInBusy): Promise<T> {
  if (!navigator.locks) return work();
  return navigator.locks.request(SIGN_IN_LOCK, { ifAvailable: true }, (lock) => lock ? work() : busy());
}

/** Remembers, past sign-out, which account this sign-in opened (`returning.ts`). Best effort. */
async function rememberSignIn(record: AccountRecord): Promise<void> {
  const subject = record.signInSubject;
  if (!subject) return;
  await loadKnownSignIns()
    .then((known) => saveKnownSignIns(withSignIn(known, { subject, chainId: record.chainId, account: record.account })))
    .catch(() => {});
}

/**
 * Asks before a sign-in creates an account when the same sign-in last opened another account on
 * this device and that one still exists (`returning.ts`). Saying no stops the sign-in with nothing
 * created and says how to reach the other account.
 */
async function confirmNewAccount(signIn: KnownSignIn, iss: string): Promise<void> {
  const known = await loadKnownSignIns().catch((): KnownSignIn[] => []);
  // Only "not deployed" is false; any other failed read throws, and `accountLeftBehind` then asks nothing.
  const deployed = (account: string) => new KamuiReader(provider, account).isDeployed();
  const previous = await accountLeftBehind(known, signIn, deployed);
  if (!previous) return;
  const service = Object.values(ISSUERS).find((issuer) => issuer.iss === iss)?.name ?? 'this';
  const question = `The last time you signed in here with this ${service} account, it opened your Kamui account ${short(previous)}. This time the sign-in leads to ${short(signIn.account)}, where there is no account yet. Continuing creates a new, empty account; nothing moves from ${short(previous)}.`;
  if (await ask(question, 'Create a new account')) return;
  throw new Error(`Nothing was created. To get back to ${short(previous)}, sign in with a passkey of that account, or start again and choose its recovery file.`);
}

export async function finishLogin() {
  if (navigator.locks) return navigator.locks.request(SIGN_IN_LOCK, () => finishLoginHeld());
  return finishLoginHeld();
}

async function finishLoginHeld() {
  // Take the token out of the address bar, and the recovery file out of storage, before
  // anything can fail.
  const fragment = location.hash;
  history.replaceState(null, '', '/');
  const stored = sessionStorage.getItem(ATTEMPT);
  sessionStorage.removeItem(ATTEMPT);
  const device = await loadPendingDevice();
  const file = await takePendingPepperFile();
  if (!stored || !device) throw new Error('This sign-in was not started here. Please start again.');
  const { attempt, fromFile } = JSON.parse(stored) as StoredAttempt;

  const response = parseLoginRedirect(fragment, attempt);
  if (!response) throw new Error('No sign-in answer was found.');
  if (!browserProving()) throw new Error(NO_BROWSER_PROVING);

  const progress = signInProgress();
  show(...progress.nodes);
  // Every status text goes to the line under the page and to the step list above it.
  const tell = (text: string) => {
    status(text);
    progress.note(text);
  };
  let login: Awaited<ReturnType<typeof completeLogin>>;
  let pepper: Pepper;
  let record: AccountRecord;
  const chainId = await provider.getChainId();
  try {
    tell('Looking up your account…');
    if (fromFile) {
      // The sign-in was started with a recovery file. The lookup service is not asked, and is
      // not fallen back to: if the file is gone or is someone else's, the sign-in stops.
      if (!file) throw new Error('The recovery file you chose is no longer here. Please start again.');
      try {
        pepper = pepperFromFile(file, response.claims, chainId, config.classHash);
      } catch {
        throw new Error('This recovery file does not belong to the account you signed in with. Nothing was changed. Start again with the right file, or without one.');
      }
    } else {
      pepper = await fetchPepper({ serviceUrl: config.pepperUrl, idToken: response.idToken, attempt, device });
    }
    // Everything the login will store is known now. It waits with the key, so that a visit after
    // an interrupted submission can tell whether the key landed (`resumeInterruptedLogin`).
    const subject = await signInSubject(response.claims.iss, response.claims.sub);
    record = {
      signInSubject: subject,
      account: accountAddressFromLogin(config.classHash, response.claims, pepper.pepper),
      chainId,
      classHash: config.classHash,
      pepper: pepper.pepper,
      keyVersion: pepper.keyVersion,
      pepperFile: exportPepper({ chainId, classHash: config.classHash, claims: response.claims, pepper: pepper.pepper, keyVersion: pepper.keyVersion }),
    };
    // A recovery file names its account: the file decides, and nothing is asked.
    if (!fromFile) await confirmNewAccount({ subject, chainId, account: record.account }, response.claims.iss);
    await savePendingAccount(record);

    tell('Checking your account on Starknet…');
    const proving = new AbortController();
    const cancel = button('Cancel the sign-in', () => proving.abort());
    view.append(cancel);
    // Leaving the page now would lose minutes of proving, or a submission in flight.
    const unguard = guardLeaving();
    try {
      login = await completeLogin({
        provider,
        backend: browserRecoverBackend({
          apiUrl: config.apiUrl, provider, classHash: config.classHash, chainId: chainIdFelt(config.chain ?? 'SN_SEPOLIA'),
          assertSupported: assertProvingAvailable,
          onStatus: tell,
          onSubmitting: () => cancel.remove(), // A broadcast cannot be cancelled by closing a Worker.
          prove: browserProver({ chain: config.chain ?? 'SN_SEPOLIA', rpcUrl: config.proverRpcUrl, executor: config.proverExecutor, registry: config.jwkRegistry, onStatus: tell, signal: proving.signal }),
        }),
        chainId,
        classHash: config.classHash,
        idToken: response.idToken,
        attempt,
        device,
        pepper,
      });
    } finally {
      unguard();
      cancel.remove();
    }
  } finally {
    progress.stop();
  }

  await saveLogin(storedStarkOwner(device), { ...record, account: login.account }, { consumePending: true });
  await rememberSignIn({ ...record, account: login.account });
  const transaction = 'transactionHash' in login && typeof login.transactionHash === 'string' ? { hash: login.transactionHash, chainId } : undefined;
  noteDone(
    login.existed ? 'Signed in. This device was added to your account; every session on it has ended.' : 'Your account is ready, and this device is signed in.',
    transaction,
  );
  await askToKeepStorage();
  status('');
}
