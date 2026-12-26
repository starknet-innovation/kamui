// Sign-in: the sign-in page, the trip to the issuer, and adding this device to the account on return.
import { browserProver, assertBrowserProvingSupported, onPhone, proverBuild, provingRuntimeAvailable, provingSupported, type ProofArtifact, type ProofMetrics } from './proving';
import { beginProving, diedWhileProving } from './proving-session';
import { chainIdFelt, hasThreads } from '../server-config';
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
  deployedAccounts,
  findPasskeyOwner,
  newKeyPair,
  parseAuthenticatorData,
  exchangeDiscordCode,
  parseLoginRedirect,
  parsePepperFile,
  webAuthnAvailable,
  pepperFromFile,
  toBase64Url,
  type KeyPair,
  type LoginAttempt,
  type LoginProvider,
  type LoginResult,
  type Pepper,
  type PepperFile,
} from '../../sdk/src';
import { askToKeepStorage, consumePending, loadKnownSignIns, loadLogin, loadPendingAccount, loadPendingDevice, loadPendingGuardianRecovery, saveLogin, savePendingAccount, savePendingDevice, saveKnownSignIns, savePendingPepperFile, savePrevious, takePendingPepperFile, type AccountRecord } from './vault';
import { accountLeftBehind, lastSignIn, signInSubject, withSignIn, type KnownSignIn } from './returning';
import { evictionQuestion, ownerEvictedBySignIn } from './eviction';
import { declined } from './explain';
import { classNow, isKnownClass, provesHere, servedClass, servedClasses } from './account-classes';
import { showGuardianRecovery } from './recover-guardian';
import { finishWaitingLogin, showWaitingSignIn, waitingSignIn } from './login-waiting';
import { ownChange } from './recovery-notice';
import { rpId, signingFor, storedStarkOwner } from './owner';
import { DISCORD_ISS } from '@kamui/shared/discord';
import { FACEBOOK_ISS } from '@kamui/shared/facebook';
import { TWITCH_ISS } from '@kamui/shared/twitch';
import { config, provider, signInServices, view } from './context';
import { answer, noteLeavingForIssuer, pendingRequest } from './request';
import { ask, button, el, guardLeaving, noteDone, sameFelt, short, show, signInButton, status } from './ui';
import { elapsedWords, formatNumber, inWords, reached } from './time';
import { ltr, plainText, setText } from './bidi';
import { t } from './i18n';

const ATTEMPT = 'kamui.keychain.attempt';
/** A recovery file is a few hundred bytes. Anything much larger is not one. */
const MAX_RECOVERY_FILE_BYTES = 16_384;

/** Shows the right page for where things stand. Passed in by main.ts, which owns routing. */
type Resume = () => Promise<void>;

const browserProving = () => config.browserProving !== false;
/**
 * This site offers Google or Apple sign-in and this browser can make the proof it needs. Checked
 * before the sign-in starts, so a phone is never sent to Google only to fail after it.
 */
const offersSignIn = () => browserProving() && provingSupported(config.prover);
/** This page is on a phone that can make the proof itself, with the release's threads. */
const provesOnPhone = () => onPhone() && proverBuild(config.prover) === 'threads';

/**
 * The Sepolia test setting of issue #44: a sign-in that makes the login proof and stops before
 * anything is sent, offered also on a phone whose browser has memory64, to measure it there.
 */
const measureOffered = () => config.measureProof === true && browserProving() && provingRuntimeAvailable(config.prover);

function assertProvingAvailable(measuring = false) {
  if (!browserProving()) throw new Error(t.noBrowserProving);
  assertBrowserProvingSupported(config.proverRpcUrl, config.chain ?? 'SN_SEPOLIA', measuring, config.prover);
  if (!config.proverReady) throw new Error('Browser prover assets are unavailable. The wallet operator must install the pinned release before recovery.');
  if (![config.proverExecutor, config.jwkRegistry].every(v => /^0x[0-9a-f]+$/i.test(v) && BigInt(v) !== 0n)) throw new Error('Browser proving is not configured for this network.');
}

const ISSUERS: Record<LoginProvider, { name: string; iss: string }> = {
  google: { name: 'Google', iss: 'https://accounts.google.com' },
  apple: { name: 'Apple', iss: 'https://appleid.apple.com' },
  discord: { name: 'Discord', iss: DISCORD_ISS },
  facebook: { name: 'Facebook', iss: FACEBOOK_ISS },
  twitch: { name: 'Twitch', iss: TWITCH_ISS },
};

const clientIdOf = (provider: LoginProvider) => ({ google: config.googleClientId, apple: config.appleClientId, discord: config.discordClientId, facebook: config.facebookClientId, twitch: config.twitchClientId })[provider] ?? '';

/**
 * What the tab keeps while the user is at the issuer. The recovery file itself is in the vault.
 * `forClass` pins the account class, and `movingFrom` names the account this sign-in replaces,
 * when the sign-in creates the new account of a move (src/migration.ts).
 */
type StoredAttempt = { attempt: LoginAttempt; fromFile: boolean; forClass?: string; movingFrom?: { account: string; classHash: string }; asPrevious?: true; measure?: true; keepFiles?: true };

/**
 * Where a sign-in is going: a class other than the current one, a move from an existing account,
 * or (`asPrevious`) the account the signed-in one replaces, kept as the previous login so its
 * funds can be moved from here (src/migration.ts).
 */
export type LoginTarget = { forClass?: string; movingFrom?: { account: string; classHash: string }; asPrevious?: true; measure?: true; keepFiles?: true };

/**
 * Reads a recovery file the user chose and checks what can be checked before the sign-in: that
 * it is a recovery file, for this network and this version of the account. Whether it is this
 * user's can only be told once the issuer has answered (`finishLogin`).
 */
async function readRecoveryFile(chosen: File): Promise<PepperFile> {
  if (chosen.size > MAX_RECOVERY_FILE_BYTES) throw new Error(t.fileTooLarge);
  let file: PepperFile;
  try {
    file = parsePepperFile(await chosen.text());
  } catch (error) {
    throw new Error(t.fileNotRecoveryFile(ltr((error as Error).message.replace(/^pepper file: /, ''))));
  }
  if (!sameFelt(file.chainId, await provider.getChainId())) throw new Error(t.fileOtherNetwork);
  // The file names the class at birth. What the account proves against is the class it runs now.
  const served = isKnownClass(file.classHash) ? servedClass(await classNow(file.account, file.classHash)) : undefined;
  if (!served) throw new Error(t.fileOtherVersion);
  if (!provesHere(served)) throw new Error(t.fileOlderVersion(signInServices()));
  return file;
}

async function startLogin(via: LoginProvider, file: PepperFile | null, resume: Resume, target: LoginTarget = {}) {
  // This page may be stale: the user may have signed in from another tab since it was drawn.
  // A second sign-in would add a second key for the same device, so look again first. A move
  // starts from a signed-in device on purpose: its login is the one being replaced.
  const existing = await loadLogin();
  if (existing && !target.movingFrom && !target.asPrevious && (await signingFor(existing.owner, existing.account).isOwner())) {
    return resume();
  }
  if (target.movingFrom && (!existing || !sameFelt(existing.account.account, target.movingFrom.account))) {
    throw new Error(t.moveFromSignedOut);
  }
  // Signing in to the previous account is pinned to its class, and only makes sense from the
  // new account of a move.
  if (target.asPrevious && !existing?.account.movingFrom) throw new Error(t.doesNotReplace);
  const forClass = target.asPrevious ? existing!.account.movingFrom!.classHash : target.forClass;
  assertProvingAvailable(target.measure === true);
  if (file) {
    const issuer = ISSUERS[via];
    if (file.iss !== issuer.iss) {
      const other = Object.values(ISSUERS).find((known) => known.iss === file.iss);
      throw new Error(t.fileOtherIssuer(other ? other.name : t.anotherService, issuer.name));
    }
    if (file.aud !== clientIdOf(via)) throw new Error(t.fileOtherApplication);
  }
  const device = await deviceKeyFor(existing, target);
  await savePendingDevice(device);
  await savePendingAccount(null);
  // The file waits in the vault, sealed like the keys, and is taken out again by `finishLogin`.
  // Without a file, this also removes one left by a sign-in that was never finished.
  await savePendingPepperFile(file);
  const attempt = beginLogin(via, device.publicKey);
  sessionStorage.setItem(ATTEMPT, JSON.stringify({ attempt, fromFile: file !== null, ...target, ...(forClass ? { forClass } : {}) } satisfies StoredAttempt));
  noteLeavingForIssuer();
  location.assign(authUrl(attempt, clientIdOf(via), config.redirectUri));
}

/**
 * The device key a sign-in registers. A key left by a sign-in that did not finish is used again
 * rather than replaced: if its submission landed after the page was left, the account already
 * lists it and no proof is needed; if it did not, nothing is lost. A fresh key each time would
 * leave the old one an owner nobody holds.
 * A move keeps this browser's one device key: the key that owns the account being left becomes
 * the first owner of the new one, so nothing new has to be kept. A device signed in with a
 * passkey has no such key, and gets one.
 */
async function deviceKeyFor(existing: Awaited<ReturnType<typeof loadLogin>>, target: LoginTarget): Promise<KeyPair> {
  if (existing?.owner.kind === 'STARK' && (target.movingFrom || target.asPrevious)) {
    return { privateKey: existing.owner.privateKey, publicKey: existing.owner.publicKey };
  }
  return (await loadPendingDevice()) ?? newKeyPair();
}

/** The first step of a move: a sign-in pinned to the current class, from the account page of a legacy-class account. */
export function startMovingLogin(via: LoginProvider, from: { account: string; classHash: string }, resume: Resume): Promise<void> {
  return withSignInLock(() => startLogin(via, null, resume, { forClass: config.classHash, movingFrom: from }));
}

/**
 * From the new account of a move whose previous login is not on this device (another device,
 * or site data cleared): a sign-in to the account it replaces, kept as the previous login. This
 * device's key is added to that account, and the funds can then be moved from here.
 */
export function startPreviousLogin(via: LoginProvider, resume: Resume): Promise<void> {
  return withSignInLock(() => startLogin(via, null, resume, { asPrevious: true }));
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
  if (!found.account) throw new Error(t.passkeyNoAccount);
  checkClientData(found.assertion.clientDataJSON, found.challengeHash, location.origin);
  if (!(await assertionIsForRpId(found.assertion.authenticatorData, rpId()))) throw new Error(t.passkeyOtherSite);
  const chainId = await provider.getChainId();
  let classHash: string;
  try {
    classHash = await provider.getClassHashAt(found.account);
  } catch {
    throw new Error(t.passkeyAccountNotDeployed);
  }
  if (!isKnownClass(classHash)) throw new Error(t.passkeyAccountOtherVersion);
  const owners = await new KamuiReader(provider, found.account).ownersDetailed();
  const candidates = owners.filter((owner) => sameFelt(owner.kind, OWNER_KINDS.WEBAUTHN_P256));
  const match = await findPasskeyOwner(candidates, found.assertion);
  if (!match) {
    throw new Error(
      offersSignIn() ? t.passkeyNotOwnerSignIn(signInServices()) : t.passkeyNotOwnerNoSignIn,
    );
  }
  // Acquire the lock after the gesture-sensitive authenticator ceremony, but before reading
  // or writing the vault so an OAuth callback can't commit between the two.
  const account = { account: found.account, chainId, classHash };
  if (await withSignInLock(() => storePasskey(found, match, account))) askToKeepStorage();
  await resume();
}

async function storePasskey(
  found: Awaited<ReturnType<typeof discoverPasskey>>,
  match: NonNullable<Awaited<ReturnType<typeof findPasskeyOwner>>>,
  account: AccountRecord,
): Promise<boolean> {
  const existing = await loadLogin();
  if (existing && (await signingFor(existing.owner, existing.account).isOwner())) {
    noteDone(t.alreadySignedInOtherTab);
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
  noteDone(t.signedInWithPasskey);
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
  return withSignInLock(resumeInterruptedLoginHeld, () => {
    diedWhileProving(); // A copy: the tab that proves is alive, and holds the lock.
    return t.runningElsewhere;
  });
}

async function resumeInterruptedLoginHeld(): Promise<'signed-in' | string | null> {
  const died = diedWhileProving();
  if (await loadLogin()) return 'signed-in';
  const [device, account] = await Promise.all([loadPendingDevice(), loadPendingAccount()]);
  if (!device || !account) return died ? t.closedWhileProving : null;
  let listed = false;
  let checked = false;
  try {
    listed = await new KamuiReader(provider, account.account).isOwner(device.publicKey);
    checked = true;
  } catch { /* the chain could not be read: the sign-in page says the sign-in was interrupted */ }
  if (listed) {
    await adoptListed(device, account);
    return 'signed-in';
  }
  // It waited, and it is not on the account any more (`waitingSignIn` came first).
  if (checked && account.loginWait) return t.loginWaitEnded;
  if (died) return checked ? t.closedWhileProvingNotAdded : t.closedWhileProving;
  return t.signInInterrupted(signInServices());
}

/** The pending sign-in is finished: this device is signed in with it. */
async function adoptPending(device: KeyPair, { loginWait: _, ...account }: AccountRecord): Promise<void> {
  await saveLogin(storedStarkOwner(device), account, { consumePending: true });
  await rememberSignIn(account);
}

/** The account lists the pending key already: the sign-in landed while nobody was looking. */
async function adoptListed(device: KeyPair, account: AccountRecord): Promise<void> {
  await adoptPending(device, account);
  await ownChange(account, { addedKey: device.publicKey });
  noteDone(t.earlierSignInFinished);
  askToKeepStorage();
}

/**
 * The stored key lost its access, and the sign-in that was to replace it has landed since: it
 * waited and somebody finished it, or the page closed before it was stored. True when this device
 * is signed in with it now.
 */
export function replaceLostLogin(): Promise<boolean> {
  return withSignInLock(async () => {
    const [device, account] = await Promise.all([loadPendingDevice(), loadPendingAccount()]);
    if (!device || !account) return false;
    const listed = await new KamuiReader(provider, account.account).isOwner(device.publicKey).catch(() => false);
    if (listed) await adoptListed(device, account);
    return listed;
  }, () => false);
}

/** The measuring part of the sign-in page (issue #44), with the box of KAMUI_EXPORT_PIE when that is on. */
function measureSection(resume: Resume): HTMLElement {
  const measure = el('div', '', 'signin-measure');
  measure.id = 'measure-proof';
  measure.append(
    el('h3', t.measureHeading),
    el('p', t.measureNote, 'note'),
  );
  // KAMUI_EXPORT_PIE=1 (issue #44, step 3): the user may ask, for this sign-in only, that the
  // execution and the proof stay in the page to be saved from its result. Off unless ticked.
  let keep: HTMLInputElement | null = null;
  if (config.exportPie === true) {
    keep = el('input');
    keep.type = 'checkbox';
    keep.id = 'measure-keep-files';
    const label = el('label', t.measureKeepFiles);
    label.htmlFor = keep.id;
    const row = el('p');
    row.append(keep, ' ', label);
    measure.append(el('p', t.measureFilesNote, 'warn'), row);
  }
  const measuring = (): LoginTarget => ({ measure: true, ...(keep?.checked ? { keepFiles: true as const } : {}) });
  measure.append(button(t.measureWithGoogle, () => withSignInLock(() => startLogin('google', null, resume, measuring()))));
  if (config.discordClientId) measure.append(' ', button(t.measureWithDiscord, () => withSignInLock(() => startLogin('discord', null, resume, measuring()))));
  return measure;
}

/**
 * Shows the sign-in from this device that waits for the period the account's owners chose, with
 * the button that finishes it once the period is over. False when none waits.
 */
export async function showSignInThatWaits(resume: Resume): Promise<boolean> {
  const found = await waitingSignIn();
  if (!found) return false;
  const { device, account } = found;
  const finish = () =>
    withSignInLock(async () => {
      // The owners may have changed since the sign-in, and a full account still loses its oldest one.
      await confirmEviction(account.account, device.publicKey);
      const transaction = await finishWaitingLogin(account.account, device);
      await adoptPending(device, account);
      await ownChange(account, { transaction });
      noteDone(t.doneExisted, { hash: transaction, chainId: account.chainId });
      askToKeepStorage();
    }).then(resume);
  showWaitingSignIn(found, finish, resume, () => showSignIn(resume));
  return true;
}

/**
 * A signed-in device whose sign-in for a move was interrupted: the pending account is either the
 * new account the login is moving to (step 1, interrupted while its submission was in flight) or
 * the previous account being signed in to again. When the chain lists the key, the step is
 * finished as the redirect would have, and true says the stored login changed; otherwise the step
 * stays to do, and the account page offers it again.
 */
export function resumeInterruptedMove(): Promise<boolean> {
  return withSignInLock(resumeInterruptedMoveHeld, () => false);
}

async function resumeInterruptedMoveHeld(): Promise<boolean> {
  const [login, device, account] = await Promise.all([loadLogin(), loadPendingDevice(), loadPendingAccount()]);
  if (!login || !device || !account) return false;
  const moving = !!account.movingFrom && sameFelt(account.movingFrom.account, login.account.account);
  const previous = !!login.account.movingFrom && sameFelt(login.account.movingFrom.account, account.account);
  if (!moving && !previous) return false;
  let listed = false;
  try {
    listed = await new KamuiReader(provider, account.account).isOwner(device.publicKey);
  } catch { /* the chain could not be read: the account page shows the step as still to do */ }
  if (!listed) return false;
  if (moving) {
    await keepPreviousLogin(account.movingFrom!.account);
    await saveLogin(storedStarkOwner(device), account, { consumePending: true });
    await rememberSignIn(account);
    await ownChange(account, { addedKey: device.publicKey });
    noteDone(t.earlierMoveFinished);
  } else {
    await savePrevious({ owner: storedStarkOwner(device), account });
    await consumePending();
    await ownChange(account, { addedKey: device.publicKey });
    noteDone(t.earlierPreviousFinished);
  }
  return true;
}

/** The button of each service. Read when drawing: the words follow the language. */
const CONTINUE_WITH: Record<LoginProvider, () => string> = {
  google: () => t.continueWithGoogle,
  apple: () => t.continueWithApple,
  discord: () => t.continueWithDiscord,
  facebook: () => t.continueWithFacebook,
  twitch: () => t.continueWithTwitch,
};

/** Google, and the services this server has a client id for. */
const offeredProviders = (): LoginProvider[] =>
  (['google', 'apple', 'discord', 'facebook', 'twitch'] as const).filter((via) => via === 'google' || clientIdOf(via));

export function showSignIn(resume: Resume, reason = '') {
  const pending = pendingRequest();
  const request = pending?.request;
  const page = el('div', '', 'signin');
  const nodes: Node[] = [el('h2', t.signIn)];
  if (pending) {
    const origin = new URL(pending.request.redirectUri).origin;
    const asks = pending.kind === 'connect' ? t.pendingConnect : pending.kind === 'execute' ? t.pendingExecute : t.pendingSign;
    nodes.push(el('p', asks(ltr(origin)), 'origin'));
  }
  if (reason) nodes.push(el('p', reason, 'warn'));

  // The recovery file, if the user chooses one. It stays in this page until a sign-in starts.
  let file: PepperFile | null = null;
  let reading: Promise<void> = Promise.resolve();
  const input = el('input');
  input.type = 'file';
  input.id = 'recovery-file';
  input.accept = '.json,application/json';
  const label = el('label', t.recoveryFileOptional);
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
        setText(fileNote, t.recoveryFileFor(ltr(short(file.account))));
      } catch (error) {
        input.value = '';
        fileNote.className = 'error';
        setText(fileNote, (error as Error).message);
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
  if (offersSignIn()) {
    primary.append(
      el('p', t.continueToCreate(signInServices())),
      ...offeredProviders().map((via) => signInButton(via, CONTINUE_WITH[via](), signIn(via))),
    );
    primary.append(
      el('p', provesOnPhone() ? t.firstSignInNotePhone : t.firstSignInNote, 'note'),
    );
  } else if (!browserProving()) {
    const note = el('p', t.noBrowserProving, 'note');
    note.id = 'no-browser-proving';
    primary.append(note);
  } else {
    const note = el('p', t.browserCannotProve(signInServices()), 'note');
    note.id = 'browser-cannot-prove';
    primary.append(note);
  }
  primary.append(
    el('p', t.storageCanDisappear, 'note'),
  );
  nodes.push(primary);

  // The fast path for someone who already has an account: no wait, no session ended.
  if (webAuthnAvailable()) {
    const passkey = el('div', '', 'signin-passkey');
    passkey.append(
      el('h3', t.alreadyHaveAccount),
      el('p', t.passkeyFastPath, 'note'),
      button(t.usePasskey, () => signInWithPasskey(resume)),
    );
    nodes.push(passkey);
  }
  if (measureOffered() && !request) nodes.push(measureSection(resume));
  if (request) nodes.push(button(t.cancel, () => answer(request, { ok: false, error: 'cancelled by the user' })));

  // Everything else folds away, so the page is one decision for a first-time user. Where there
  // is no Google or Apple sign-in these are the only ways in, so they start open; so do they
  // when a guardian recovery is in progress from this device.
  const more = el('details', '', 'more');
  more.append(el('summary', t.moreWaysToSignIn));
  more.open = !offersSignIn();
  const guardianNote = el('p', '', 'note');
  const guardianButton = button(t.recoverWithGuardian, () => showGuardianRecovery(resume));
  guardianNote.hidden = true;
  more.append(
    el('h3', t.lostKeyAndPasskeys),
    el('p', t.guardiansCanHelp, 'note'),
    guardianNote,
    guardianButton,
  );
  void loadPendingGuardianRecovery().then((record) => {
    if (!record) return;
    setText(guardianNote, t.guardianRecoveryInProgress(ltr(short(record.account))));
    guardianNote.hidden = false;
    setText(guardianButton, t.continueGuardianRecovery);
    more.open = true;
  });
  // A recovery file only serves a Google or Apple sign-in.
  if (offersSignIn()) more.append(
    el('h3', t.haveRecoveryFile),
    el('p', t.chooseRecoveryFile(signInServices()), 'note'),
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
const signInSteps = () => [
  { name: t.stepFinding, normal: t.stepFindingNormal },
  { name: t.stepCreating, normal: t.stepCreatingNormal },
  { name: t.stepVerifying, normal: provesOnPhone() ? t.stepVerifyingNormalPhone : t.stepVerifyingNormal },
  { name: t.stepAdding, normal: t.stepAddingNormal },
];

/** The status lines the SDK reports in English (sdk/src/client-proving.ts), as the table says them. */
const sdkStatus = (text: string) =>
  text === 'Deploying your account…' ? t.statusDeploying : text === 'Submitting your proof…' ? t.statusSubmitting : text;

/** Which step a status line from the SDK or from this file belongs to, once said in the page's language. */
const stepOf = (text: string): number | undefined => {
  const steps: [string, number][] = [
    [t.statusLookingUp, 0],
    [t.statusChecking, 0],
    [t.statusDeploying, 1],
    [t.statusPreparingProof, 2],
    [t.statusLoadingVerifier, 2],
    [t.statusPreparingSignIn, 2],
    [t.statusVerifying, 2],
    [t.statusSubmitting, 3],
  ];
  return steps.find(([line]) => text === line)?.[1];
};

/**
 * The sign-in page while it works: the heading says which step of four is running, the list says
 * which steps are over, how long the current one has run and what is normal for it, and the tab
 * title says the same for a user who switched away. The status line under it keeps the finer
 * detail each step reports. `note` takes every status text; `stop` ends the clock.
 */
function signInProgress(): { nodes: Node[]; note: (text: string) => void; stop: () => void } {
  const steps = signInSteps();
  const heading = el('h2', t.signingIn);
  const list = el('ol', '', 'steps');
  list.setAttribute('aria-label', t.signInStepsLabel);
  const items = steps.map((step) => el('li', step.name));
  list.append(...items);
  let current = -1;
  let since = Date.now();
  const skipped = new Set<number>();
  const render = () => {
    items.forEach((item, index) => {
      const step = steps[index]!;
      item.removeAttribute('aria-current');
      if (index === current) {
        item.setAttribute('aria-current', 'step');
        setText(item, t.stepRunning(step.name, elapsedWords(Date.now() - since), step.normal));
      } else if (skipped.has(index)) {
        setText(item, t.stepSkipped(step.name));
      } else if (index < current) {
        setText(item, t.stepDone(step.name));
      } else {
        setText(item, step.name);
      }
    });
    if (current >= 0) {
      setText(heading, t.signingInStep(formatNumber(current + 1), formatNumber(steps.length)));
      document.title = plainText(t.signingInTitle(formatNumber(current + 1), formatNumber(steps.length)));
    }
  };
  const timer = setInterval(render, 1000);
  return {
    nodes: [heading, el('p', provesOnPhone() ? t.keepPageOpenPhone : t.keepPageOpen, 'note'), list],
    note(text) {
      const step = stepOf(text);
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



function signInBusy(): never {
  throw new Error(t.runningElsewhere);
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
 * A read of the chain that a sign-in must not guess about. When it fails, the page says the check
 * could not be made and offers to try again; declining stops the sign-in with `stopped`.
 */
async function readOrAsk<T>(read: () => Promise<T>, couldNotCheck: string, stopped: string): Promise<T> {
  for (;;) {
    try {
      return await read();
    } catch {
      if (!(await ask(couldNotCheck, t.tryAgain))) throw declined(stopped);
    }
  }
}

/**
 * Asks before a sign-in creates an account when the same sign-in last opened another account on
 * this device and that one still exists (`returning.ts`). Saying no stops the sign-in with nothing
 * created and says how to reach the other account. When the chain cannot be read, the question is
 * whether to try again: a failed read never passes for "no account there".
 */
async function confirmNewAccount(signIn: KnownSignIn, iss: string): Promise<void> {
  const known = await loadKnownSignIns().catch((): KnownSignIn[] => []);
  const last = lastSignIn(known, signIn);
  if (!last || sameFelt(last.account, signIn.account)) return;
  const { couldNotCheck, stopped, back } = uncheckedWords(last.account);
  // Only "not deployed" is false; any other failed read throws, and `accountLeftBehind` passes it on.
  const deployed = (account: string) => new KamuiReader(provider, account).isDeployed();
  const previous = await readOrAsk(() => accountLeftBehind(known, signIn, deployed), couldNotCheck, stopped);
  if (!previous) return;
  const service = Object.values(ISSUERS).find((issuer) => issuer.iss === iss)?.name;
  const question = t.newAccountQuestion(service, ltr(short(previous)), ltr(short(signIn.account)));
  if (await ask(question, t.createNewAccount)) return;
  throw new Error(back ? `${t.nothingCreated} ${back}` : t.nothingCreated);
}

/**
 * Asks before a sign-in on a full account replaces an owner (`eviction.ts`): the account keeps at
 * most MAX_OWNERS owners, and a login adds this device's key by replacing the oldest one, which
 * may be a passkey or a wallet. Saying no stops the sign-in with nothing changed. When the owners
 * cannot be read, the question is whether to try again: a failed read never passes for a free slot.
 */
/**
 * What a sign-in says when Starknet cannot be read to tell which account it opens: naming the
 * account this sign-in opened here last time, when there is one.
 */
function uncheckedWords(lastAccount: string | undefined) {
  if (!lastAccount) {
    return { couldNotCheck: t.uncheckedNoAccount, stopped: t.uncheckedStopped, back: '' };
  }
  const back = t.uncheckedBack(ltr(short(lastAccount)));
  return {
    couldNotCheck: t.uncheckedAccount(ltr(short(lastAccount))),
    stopped: `${t.nothingCreated} ${back}`,
    back,
  };
}

async function confirmEviction(account: string, deviceKey: string): Promise<void> {
  const reader = new KamuiReader(provider, account);
  const eviction = await readOrAsk(() => ownerEvictedBySignIn(reader, deviceKey), t.ownersUnreadable, t.ownersUnchecked);
  if (!eviction) return;
  if (await ask(evictionQuestion(eviction), t.yesSignInHere)) return;
  throw declined(t.evictionRefused);
}

/** Finishes a sign-in. 'measured' when it only measured the proof: its result is on the page. */
export async function finishLogin(): Promise<'measured' | void> {
  if (navigator.locks) return navigator.locks.request(SIGN_IN_LOCK, () => finishLoginHeld());
  return finishLoginHeld();
}

async function finishLoginHeld(): Promise<'measured' | void> {
  const taken = await takeStoredAttempt();
  const { fromFile, movingFrom, asPrevious, response, device, measure } = taken;
  if (!browserProving()) throw new Error(t.noBrowserProving);

  const progress = signInProgress();
  show(...progress.nodes);
  // Every status text goes to the line under the page and to the step list above it.
  const tell = (text: string) => {
    const line = sdkStatus(text);
    status(line);
    progress.note(line);
  };
  let login: Awaited<ReturnType<typeof completeLogin>>;
  let record: AccountRecord;
  const chainId = await provider.getChainId();
  try {
    tell(t.statusLookingUp);
    // `classHash` is the class at birth, which gives the address; the account proves against the
    // registry and executor of the class it runs now.
    const { pepper, classHash, running, leftBehind } = await pepperAndClass(taken, chainId, tell);
    const address = accountAddressFromLogin(classHash, response.claims, pepper.pepper);
    const served = servedClass(running);
    if (!served) throw new Error(t.signInOtherVersion);
    if (!provesHere(served)) {
      throw new Error(t.accountOlderVersion(signInServices()));
    }
    if (measure) {
      await measureProof(served, classHash, taken, pepper, tell);
      return 'measured';
    }
    // Everything the login will store is known now. It waits with the key, so that a visit after
    // an interrupted submission can tell whether the key landed (`resumeInterruptedLogin`).
    const subject = await signInSubject(response.claims.iss, response.claims.sub);
    record = {
      signInSubject: subject,
      account: address,
      chainId,
      classHash: running,
      classAtBirth: classHash,
      pepper: pepper.pepper,
      keyVersion: pepper.keyVersion,
      pepperFile: exportPepper({ chainId, classHash, claims: response.claims, pepper: pepper.pepper, keyVersion: pepper.keyVersion }),
      // A move names the account it replaces; a sign-in that found the user's accounts on both
      // the current and a legacy class remembers the legacy one, so the page offers to move its
      // funds (the previous login is not on this device: src/migration.ts asks to sign in to it).
      ...(movingFrom ? { movingFrom } : leftBehind ? { movingFrom: leftBehind } : {}),
    };
    // A recovery file names its account: the file decides, and nothing is asked. A move creates
    // the new account on purpose, and signing in to the previous one creates nothing.
    if (!fromFile && !movingFrom && !asPrevious) await confirmNewAccount({ subject, chainId, account: record.account }, response.claims.iss);
    // Whichever way the account was named: when it is full, the login replaces its oldest owner. Ask first.
    await confirmEviction(record.account, device.publicKey);
    await savePendingAccount(record);
    login = await proveAndSubmit({ classHash, chainId }, served, taken, pepper, tell);
    // The key and the account wait in the vault. The page is showSignInThatWaits, from main.ts.
    if (login.waiting && !(await finishedWaiting(login, record, device, Boolean(movingFrom || asPrevious)))) return;
  } finally {
    progress.stop();
  }

  const transaction = 'transactionHash' in login && typeof login.transactionHash === 'string' ? { hash: login.transactionHash, chainId } : undefined;
  const followed = () => ownChange({ chainId, account: login.account }, transaction ? { transaction: transaction.hash } : { addedKey: device.publicKey });
  if (asPrevious) {
    // The signed-in account stays the login; the one just signed in to is kept next to it.
    const current = await loadLogin();
    if (!current?.account.movingFrom || !sameFelt(current.account.movingFrom.account, login.account)) {
      throw new Error(t.previousWrongAccount(ltr(short(login.account))));
    }
    await savePrevious({ owner: storedStarkOwner(device), account: { ...record, account: login.account } });
    await consumePending();
    await followed();
    noteDone(t.signedInPrevious, transaction);
    status('');
    return;
  }
  if (movingFrom) await keepPreviousLogin(movingFrom.account);
  await saveLogin(storedStarkOwner(device), { ...record, account: login.account }, { consumePending: true });
  await rememberSignIn({ ...record, account: login.account });
  await followed();
  noteDone(doneMessage(Boolean(movingFrom), login.existed), transaction);
  askToKeepStorage();
  status('');
}

/**
 * A login that waits: finishes it when its time is up already, and otherwise notes that it waits
 * and answers false. `elsewhere`: another account stays signed in here, so no page can wait for this one.
 */
async function finishedWaiting(
  login: LoginResult,
  record: AccountRecord,
  device: KeyPair,
  elsewhere: boolean,
): Promise<boolean> {
  const { readyAt } = login.waiting!;
  if (reached(readyAt)) {
    login.transactionHash = await finishWaitingLogin(login.account, device);
    return true;
  }
  if (elsewhere) throw new Error(t.loginWaitsHere(inWords(readyAt)));
  await savePendingAccount({ ...record, loginWait: login.waiting });
  status('');
  return false;
}

/**
 * The attempt this redirect answers: the token out of the address bar, and the stored attempt,
 * device and recovery file out of storage, all before anything can fail.
 */
async function takeStoredAttempt() {
  const { hash: fragment, search: query } = location;
  history.replaceState(null, '', '/');
  const stored = sessionStorage.getItem(ATTEMPT);
  sessionStorage.removeItem(ATTEMPT);
  const device = await loadPendingDevice();
  const file = await takePendingPepperFile();
  if (!stored || !device) throw new Error(t.signInNotStartedHere);
  const attempt = JSON.parse(stored) as StoredAttempt;
  const response = attempt.attempt.provider === 'discord'
    ? await exchangeDiscordCode(query, attempt.attempt, clientIdOf('discord'), config.redirectUri)
    : parseLoginRedirect(fragment, attempt.attempt, query);
  if (!response) throw new Error(t.noSignInAnswer);
  return { ...attempt, device, file, response };
}

type TakenAttempt = Awaited<ReturnType<typeof takeStoredAttempt>>;

/**
 * The pepper, and the class at birth of the account this sign-in is for (`classHash`), with the
 * class it runs now (`running`): the current class, unless the
 * user's account exists only under a legacy class (then they sign in to that one), the recovery
 * file says otherwise, or the sign-in was pinned (a move always goes to the current class).
 */
async function pepperAndClass(taken: TakenAttempt, chainId: string, tell: (text: string) => void) {
  const { fromFile, forClass, file, response, attempt, device } = taken;
  if (fromFile) {
    // The sign-in was started with a recovery file. The lookup service is not asked, and is
    // not fallen back to: if the file is gone or is someone else's, the sign-in stops.
    if (!file) throw new Error(t.recoveryFileGone);
    let pepper: Pepper;
    try {
      pepper = pepperFromFile(file, response.claims, chainId);
    } catch {
      throw new Error(t.recoveryFileNotYours);
    }
    // The file names the class its account was made with; readRecoveryFile checked it is served here.
    return { pepper, classHash: file.classHash, running: await runningClass(file.account, file.classHash) };
  }
  const pepper = await fetchPepper({ serviceUrl: config.pepperUrl, idToken: response.idToken, attempt, device });
  if (forClass) {
    const account = accountAddressFromLogin(forClass, response.claims, pepper.pepper);
    return { pepper, classHash: forClass, running: await runningClass(account, forClass) };
  }
  let classHash = config.classHash;
  let running = classHash;
  let leftBehind: { account: string; classHash: string } | undefined;
  if (servedClasses().length > 1) {
    tell(t.statusChecking);
    // Only "not deployed" skips a class: a read that fails for another reason asks to try again
    // (as confirmNewAccount does), or a returning user would be sent to a new, empty account on
    // the current class.
    const subject = await signInSubject(response.claims.iss, response.claims.sub);
    const known = await loadKnownSignIns().catch((): KnownSignIn[] => []);
    const last = lastSignIn(known, { subject, chainId, account: '0x0' });
    const { couldNotCheck, stopped } = uncheckedWords(last?.account);
    const found = await readOrAsk(
      () => deployedAccounts(servedClasses().map((served) => served.classHash), response.claims, pepper.pepper, provider),
      couldNotCheck,
      stopped,
    );
    if (found[0]) ({ classHash, classNow: running } = found[0]);
    // An account on the current class and one on a legacy class: the sign-in goes to the current
    // one, and remembers the other so its funds can be moved (src/migration.ts).
    const legacy = found.find((entry) => !sameFelt(entry.classNow, config.classHash));
    if (found[0] && sameFelt(found[0].classNow, config.classHash) && legacy) leftBehind = { account: legacy.account, classHash: legacy.classHash };
  } else {
    // It may have been upgraded to a class this site does not know, which could not be signed in to.
    running = await runningClass(accountAddressFromLogin(classHash, response.claims, pepper.pepper), classHash);
  }
  return { pepper, classHash, running, leftBehind };
}

/** The class the account runs now, asking to try again when the chain cannot be read. */
function runningClass(account: string, atBirth: string): Promise<string> {
  const { couldNotCheck, stopped } = uncheckedWords(account);
  return readOrAsk(() => classNow(account, atBirth), couldNotCheck, stopped);
}

/** Thrown where a measured sign-in would send its proof, so nothing is sent. */
class ProofMeasured extends Error {}

/**
 * Issue #44: makes the login proof for an account that already exists, then shows the timings and
 * stops. Nothing is deployed (an account that does not exist yet is refused first, since the
 * recovery backend would deploy it), nothing goes to /relay, nothing is stored as a login.
 */
async function measureProof(
  served: NonNullable<ReturnType<typeof servedClass>>,
  classHash: string,
  taken: TakenAttempt,
  pepper: Pepper,
  tell: (text: string) => void,
) {
  const account = accountAddressFromLogin(classHash, taken.response.claims, pepper.pepper);
  if (!(await new KamuiReader(provider, account).isDeployed())) {
    throw new Error(t.measureNeedsAccount);
  }
  const chainId = await provider.getChainId();
  const started = performance.now();
  let metrics: ProofMetrics = {};
  // Issue #44, step 3: with KAMUI_EXPORT_PIE=1 and the box ticked on the sign-in page, the
  // execution's PIE and the proof wait here, in memory only, for the buttons of the result page.
  // Never to storage, never to a server, and never to a file without a click.
  const kept: ProofArtifact[] = [];
  const onArtifact = config.exportPie === true && taken.keepFiles === true
    ? (artifact: ProofArtifact) => { kept.push(artifact); }
    : undefined;
  try {
    await proveAndSubmit({ classHash, chainId }, served, taken, pepper, tell, { onMetrics: (m) => { metrics = m; }, onArtifact });
    throw new Error(t.measureAlreadyOwner);
  } catch (error) {
    if (!(error instanceof ProofMeasured)) {
      // A failed or cancelled proof offers no files: what the execution left is dropped.
      kept.length = 0;
      throw error;
    }
  }
  const hints = (navigator as { userAgentData?: { mobile?: boolean; platform?: string } }).userAgentData;
  const result = {
    measuredAt: new Date().toISOString(),
    wall_ms: Math.round(performance.now() - started),
    ...metrics,
    userAgent: navigator.userAgent,
    mobile: hints?.mobile ?? null,
    platform: hints?.platform ?? null,
    deviceMemoryGb: (navigator as { deviceMemory?: number }).deviceMemory ?? null,
    hardwareConcurrency: navigator.hardwareConcurrency,
  };
  const pre = el('pre', JSON.stringify(result, null, 2));
  pre.id = 'proof-measurement';
  // One button per file: a browser lets a page save one file without a click and asks before a
  // second, so each file is saved by its own click.
  const stamp = result.measuredAt.replace(/[:.]/g, '-');
  const save = ({ kind, bytes }: ProofArtifact) => (): false => {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
    link.download = kind === 'pie' ? `kamui-login-${stamp}.pie.zip` : `kamui-login-${stamp}.proof.bin`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
    return false as const; // The page stays as it is: the other file can still be saved.
  };
  const pie = kept.find((a) => a.kind === 'pie');
  const proof = kept.find((a) => a.kind === 'proof');
  const files = el('div');
  files.id = 'measure-files';
  if (pie || proof) files.append(el('p', t.measureFilesWarning, 'warn'));
  if (pie) files.append(button(t.saveExecution, save(pie)), ' ');
  if (proof) files.append(button(t.saveProof, save(proof)));
  show(
    el('h2', t.proofMeasured),
    el('p', t.proofMeasuredIn(formatNumber(Math.round(result.wall_ms / 1000))), 'note'),
    ...(pie || proof ? [files] : []),
    pre,
    button(t.backToSignIn, () => location.assign('/')),
  );
  status('');
}

/** Proves the login and submits it, with a cancel button while proving and a leave guard throughout. */
async function proveAndSubmit(
  /** `classHash` is the class at birth: it gives the address. */
  record: { classHash: string; chainId: string },
  served: NonNullable<ReturnType<typeof servedClass>>,
  taken: TakenAttempt,
  pepper: Pepper,
  tell: (text: string) => void,
  measuring?: { onMetrics: (metrics: ProofMetrics) => void; onArtifact?: (artifact: ProofArtifact) => void },
) {
  tell(t.statusChecking);
  const proving = new AbortController();
  const cancel = button(t.cancelSignIn, () => proving.abort());
  view.append(cancel);
  // Leaving the page now would lose minutes of proving, or a submission in flight.
  const unguard = guardLeaving();
  const prove = browserProver({
    // A legacy class proves against the registry and executor its own entry pins.
    chain: config.chain ?? 'SN_SEPOLIA', prover: config.prover, rpcUrl: config.proverRpcUrl, executor: served.proverExecutor, registry: served.jwkRegistry, classHash: served.classHash, onStatus: tell, signal: proving.signal,
    ...(measuring ? { anyDevice: true, onMetrics: measuring.onMetrics, onArtifact: measuring.onArtifact } : {}),
  });
  try {
    return await completeLogin({
      provider,
      backend: browserRecoverBackend({
        apiUrl: config.apiUrl, provider, classHash: record.classHash, chainId: chainIdFelt(config.chain ?? 'SN_SEPOLIA'),
        assertSupported: () => assertProvingAvailable(Boolean(measuring)),
        onStatus: tell,
        onSubmitting: () => {
          cancel.remove(); // A broadcast cannot be cancelled by closing a Worker.
          // Measuring stops here: the proof is made and checked, and /relay is never called.
          if (measuring) throw new ProofMeasured();
        },
        prove: async (request, anchor) => {
          const endProving = hasThreads(config.prover) ? beginProving() : () => {};
          try {
            return await prove(request, anchor);
          } finally {
            endProving();
          }
        },
      }),
      chainId: record.chainId,
      classHash: record.classHash,
      idToken: taken.response.idToken,
      attempt: taken.attempt,
      device: taken.device,
      pepper,
    });
  } finally {
    unguard();
    cancel.remove();
  }
}

/**
 * The login being replaced by a move is kept, so this device can still sign for the account it
 * leaves (the funds move from there). Gone meanwhile: the move cannot be finished from here, and
 * the account page says so.
 */
async function keepPreviousLogin(movingFromAccount: string) {
  const previous = await loadLogin();
  if (previous && sameFelt(previous.account.account, movingFromAccount)) await savePrevious(previous);
}

function doneMessage(moving: boolean, existed: boolean): string {
  if (moving) return existed ? t.doneMoveExisted : t.doneMoveNew;
  return existed ? t.doneExisted : t.doneNew;
}
