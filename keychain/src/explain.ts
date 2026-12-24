// One place that turns every error the keychain can meet into a sentence for the person reading
// the page: what happened, and what to do next. The text the error carried stays in `raw`, for
// the collapsed "Details" the page shows under the sentence, so support can still see the code.
//
// What arrives here: the backend's error codes behind the SDK's prefixes (`sponsor: <CODE>`,
// `recover API: <CODE>`, `pepper service: <CODE or status>`), the SDK's own messages (`login:`,
// `prover:`, `signers:`, `keychain:`), the recovery relay's sentence with a code in brackets,
// WebAuthn DOMExceptions, wallet extensions' refusals, starknet.js errors (RpcError, a reverted
// transaction from waitForTransaction) and the browser's fetch failures. A sentence the keychain
// wrote itself passes through unchanged.
//
// Prefer structured service errors. Older SDKs and plain strings still use the prefixes below.
import { KamuiServiceError } from '../../sdk/src';

export type Explained = {
  /** One or two sentences: what happened, in the user's terms, and what to do next. */
  title: string;
  /** A second line when the title needs one. */
  detail?: string;
  /** The text the error carried, for the Details disclosure. */
  raw: string;
  /** True when the user chose this (cancelled a prompt, denied at Google): nothing went wrong. */
  cancelled?: boolean;
};

/** The one short form of a felt or address: the first 10 and last 6 characters. */
export const short = (felt: string) => (felt.length > 20 ? `${felt.slice(0, 10)}…${felt.slice(-6)}` : felt);

const TRY_LATER = 'Try again in a few minutes.';
const SERVICE_SILENT = 'Kamui\'s service did not answer. The request may or may not have been sent: wait a moment, reload the page and check before trying again.';
const UPGRADE_REFUSED = 'Your account cannot be upgraded to this version. It stays on its current version.';
const SIGNATURE_REFUSED = 'Your account did not accept this device\'s signature. If you changed your account from another device, reload this page and try again; otherwise sign in again.';
const ALREADY_SENT = 'This request was already sent once. Reload the page to see whether it went through before trying again.';
const CANNOT_READ = 'Kamui\'s service could not read what this page sent. Reload the page and try again.';
const OUT_OF_DATE = 'Reload the page; if it keeps happening, this site is out of date.';

/** The backend's codes, whichever route answered them. */
const CODES: Record<string, string> = {
  // Budgets and funding: what Kamui pays for.
  SPONSOR_CAP: 'Kamui has paid for as many transactions as it can for now. Try again in an hour.',
  FUNDING_CAP: 'Kamui has paid for as many transactions as it can for now. Try again in an hour.',
  ACCOUNT_FUNDING_CAP: 'Kamui has paid for as many transactions from your account as it allows for now. Try again in an hour.',
  ACCOUNT_BUDGET_SPENT: 'Kamui has paid for as many transactions from your account as it allows for now. Try again in an hour.',
  DEPLOY_CAP: 'Kamui has created as many accounts as it can for now. Try again in an hour.',
  DEPLOY_DISABLED: 'Kamui is not creating new accounts right now. Try again later.',
  KEY_NOT_IN_REGISTRY: 'Kamui cannot create your account yet: your sign-in service is using a new key that Kamui has not registered. Nothing was created. Try again later.',
  FUNDING_DISABLED: 'Kamui has paused paying for transactions. Try again later.',
  SPONSOR_DISABLED: 'Kamui has paused paying for transactions. Try again later.',
  SPENDING_PAUSED: 'Kamui has paused paying for transactions. Try again later.',
  FUNDING_FEE_CEILING: 'Starknet fees are higher right now than Kamui will pay for one transaction. Try again when Starknet is quieter.',
  FEE_ABOVE_CEILING: 'Starknet fees are higher right now than Kamui will pay for one transaction. Try again when Starknet is quieter.',
  FUNDING_ALREADY_DEBITED: ALREADY_SENT,
  SPONSOR_NONCE_IN_FLIGHT: ALREADY_SENT,
  SPONSOR_NONCE_USED: ALREADY_SENT,
  DURABLE_FUNDING_REQUIRED: `Kamui's service is not ready to pay for transactions right now. Nothing was sent. ${TRY_LATER}`,
  DURABLE_JOURNAL_REQUIRED: `Kamui's service is not ready to add devices right now. Nothing was sent. ${TRY_LATER}`,
  EXTERNAL_SPENDING_CONTROLS_REQUIRED: 'Kamui\'s service refused to pay for this transaction as it was sent. Nothing was sent. Reload the page and try again.',
  SIGNED_FEE_BOUNDS_REQUIRED: 'Kamui\'s service refused to pay for this transaction as it was sent. Nothing was sent. Reload the page and try again.',
  // The account.
  WRONG_CLASS: 'Your account runs another version of Kamui than this site, so this site cannot act for it. Use the site made for your account\'s version.',
  ACCOUNT_NOT_DEPLOYED: 'Your account does not exist on Starknet yet, so nothing can be sent from it. If you just created it, wait a minute and reload the page.',
  // Sites.
  CALL_NOT_SPONSORED: 'Kamui does not pay for this kind of transaction for this site. The site has to pay for it, or ask Kamui to allow it.',
  APP_AUTH_REQUIRED: 'This site has not been set up to have Kamui pay for its transactions. Tell the site; nothing was sent.',
  UNKNOWN_APP_KEY: 'This site has not been set up to have Kamui pay for its transactions. Tell the site; nothing was sent.',
  PRESETS_UNAVAILABLE: `Kamui's service could not load its reviewed site descriptions. ${TRY_LATER}`,
  // Transport.
  RATE_LIMITED: 'Too many requests reached Kamui in a short time. Wait a minute and try again.',
  RPC_ERROR: 'Your account or Starknet refused this change, so nothing changed. If another device changed your account meanwhile, reload the page and try again.',
  UPSTREAM_UNAVAILABLE: SERVICE_SILENT,
  API_UNAVAILABLE: SERVICE_SILENT,
  BAD_GATEWAY: SERVICE_SILENT,
  INTERNAL: `Something failed inside Kamui's service. ${TRY_LATER}`,
  BAD_CALLDATA: CANNOT_READ,
  BAD_ACCOUNT: CANNOT_READ,
  BAD_REQUEST: CANNOT_READ,
  BAD_PAYLOAD: CANNOT_READ,
  NOT_FOUND: `This page asked Kamui's service for something it does not offer. ${OUT_OF_DATE}`,
  METHOD_NOT_ALLOWED: `This page asked Kamui's service for something it does not offer. ${OUT_OF_DATE}`,
  // Changes to the account, paid by Kamui.
  WALLET_CALL_NOT_ALLOWED: 'Kamui pays only for changes to your own account, and this was something else. Nothing was sent.',
  WALLET_OUTSIDE_WINDOW: 'This request took too long to reach Kamui and has expired. Check that this device\'s clock is right, and try again.',
  WALLET_OWNER_SIGNATURE_REQUIRED: SIGNATURE_REFUSED,
  WALLET_BAD_OWNER_SIGNATURE: SIGNATURE_REFUSED,
  WALLET_NONCE_USED: ALREADY_SENT,
  WALLET_CHAIN_MISMATCH: `Kamui's service is talking to another Starknet network than this site. Nothing was sent. ${TRY_LATER}`,
  WALLET_SUBMISSION_UNCERTAIN: 'Kamui sent the transaction but did not get its receipt. Wait a moment and reload the page to see whether it went through before trying again.',
  // Moving funds to the account on the current class, paid by Kamui.
  SWEEP_TOKEN: 'Kamui moves only the tokens it lists (STRK, ETH and any its operator added), and this transaction named another one. Nothing was sent.',
  SWEEP_FROM_CURRENT_CLASS: 'Your account already runs the current version of Kamui, so there is nothing to move it from. Nothing was sent.',
  SWEEP_RECIPIENT: 'Kamui pays for moving funds only to your own new account, and this transaction sent them somewhere else. Nothing was sent.',
  SWEEP_RECIPIENT_NOT_DEPLOYED: 'Your new account does not exist on Starknet yet, so nothing can be moved to it. Create it first, then try again.',
  LEGACY_CLASS_NOT_DEPLOYABLE: 'This account runs an older version of Kamui, and accounts of that version are no longer created. Sign in to the account you already have, or create one on the current version.',
  // Upgrading the account, paid by Kamui.
  UPGRADES_DISABLED: 'Kamui is not paying for account upgrades on this network right now. Nothing was sent.',
  UPGRADE_CLASS_NOT_ALLOWED: UPGRADE_REFUSED,
  UPGRADE_NOT_LISTED: UPGRADE_REFUSED,
  UPGRADE_BAD_REQUEST: CANNOT_READ,
  UPGRADE_NOT_PENDING: 'This upgrade is no longer open. Reload the page.',
  UPGRADE_NOT_READY: 'The waiting period is not over on Starknet yet. Try again in a few minutes.',
  UPGRADE_STATE_UNREADABLE: `Kamui could not read your account on Starknet. Nothing was sent. ${TRY_LATER}`,
  // Sign-in and adding a device.
  TOKEN_EXPIRED: 'Your sign-in took too long and has expired. Sign in again.',
  TOKEN_TOO_OLD: 'Your sign-in is too old to use. Sign in again.',
  TOKEN_NOT_YET_VALID: 'Your sign-in could not be checked because this device\'s clock looks wrong. Check the time, then sign in again.',
  IN_PROGRESS: 'Kamui is still processing an earlier sign-in to your account. This can take 10 minutes or more. Try signing in again later.',
  JOB_CONFLICT: 'Kamui could not match this request to your sign-in. Sign in again.',
  RECOVERY_INTERRUPTED: 'Adding this device was interrupted on Kamui\'s side. Sign in again.',
  RECOVERY_SUPERSEDED: 'Another sign-in replaced this one. Sign in again.',
  RECOVERY_REVERTED: 'Starknet refused to add this device to your account. Sign in again; if it happens twice, your account may have changed meanwhile.',
  RECOVERY_JOB_NOT_FOUND: 'Kamui lost track of this sign-in. It may still have completed: reload the page, and sign in again only if this device is not signed in.',
  RECOVERY_INVALID_PROOF: 'Starknet did not accept Kamui\'s check of your sign-in, so this device was not added. The problem may be on Kamui\'s side: if signing in again fails too, try later.',
  BAD_PROOF: 'Kamui could not verify your sign-in. Sign in again.',
  BAD_PROOF_FACTS: 'Kamui could not verify your sign-in. Sign in again.',
  BAD_PROOF_PROFILE: 'Kamui could not verify your sign-in. Sign in again.',
  PROOF_MISMATCH: 'Kamui could not verify your sign-in. Sign in again.',
  PROOF_TOO_RECENT: 'Kamui could not verify your sign-in yet. Wait a minute, then sign in again.',
  RECOVERY_JOBS_FULL: `Kamui is busy adding other devices right now. ${TRY_LATER}`,
  PROOF_PROFILE_UNAVAILABLE: `This site cannot sign in to Kamui's service for this network. ${OUT_OF_DATE}`,
  CLIENT_PROVING_REQUIRED: `This site cannot sign in to Kamui's service for this network. ${OUT_OF_DATE}`,
  AUTHENTICATED_DEPLOYMENT_REQUIRED: `This site cannot sign in to Kamui's service for this network. ${OUT_OF_DATE}`,
  WRONG_ISSUER: 'This sign-in came from a service Kamui does not accept here. Sign in with the buttons on this page.',
  UNKNOWN_ISSUER: 'This sign-in came from a service Kamui does not accept here. Sign in with the buttons on this page.',
  WRONG_AUDIENCE: 'This sign-in was made for another site. Sign in with the buttons on this page.',
  BAD_JWT: `Kamui could not read your sign-in. ${TRY_LATER}`,
  UNKNOWN_KID: `Kamui could not check the sign-in your sign-in service answered with. ${TRY_LATER}`,
  JWKS_UNAVAILABLE: `Kamui could not reach your sign-in service to check your sign-in. ${TRY_LATER}`,
  ORIGIN_NOT_ALLOWED: 'This site is not allowed to use Kamui\'s sign-in service.',
  // Guardian recovery, relayed by Kamui.
  GUARDIAN_REFUSED: 'Your account refused this recovery step, so nothing was sent. The usual reasons: a recovery was started less than 12 hours ago, the waiting period is not over yet, or the account changed since the guardians approved.',
  GUARDIAN_RELAY_PENDING: 'Kamui is still sending an earlier request for this recovery. Wait a minute, then check again.',
  GUARDIAN_STATE_UNREADABLE: `Kamui could not read your account on Starknet. Nothing was sent. ${TRY_LATER}`,
  GUARDIAN_BAD_REQUEST: CANNOT_READ,
};

/** What the account says when it refuses, as the backend quotes it (`REVERTED: <reason>`) or as a node's revert reason. */
const REVERTS: [RegExp, string][] = [
  [/Kamui: invalid session/, 'Your account no longer accepts this session: it expired, was revoked, or ended when an owner changed. Connect to the site again.'],
  [/Kamui: invalid signature|Owners: invalid signature|Account: unauthorized|Kamui: invalid caller/, SIGNATURE_REFUSED],
  [/Kamui: duplicated nonce/, ALREADY_SENT],
  [/Kamui: now >= execute_before/, 'This request expired before Starknet ran it. Try again.'],
  [/Kamui: now <= execute_after/, 'This request is not valid yet. Check that this device\'s clock is right, and try again.'],
  [/Owners: already an owner/, 'That key is already an owner of your account.'],
  [/Owners: is a guardian/, 'That wallet is a guardian of your account, and a guardian cannot also be an owner. Remove it as a guardian first.'],
  [/Guardians: is an owner/, 'That wallet is an owner of your account, and an owner cannot also be a guardian.'],
  [/Guardians: already a guardian/, 'That wallet is already a guardian of your account.'],
  [/Owners: last owner/, 'Your account must keep at least one owner, so this one cannot be removed.'],
  [/Owners: full/, 'Your account already has as many owners as it can hold. Remove one first.'],
  [/Guardians: full/, 'Your account already has as many guardians as it can hold. Remove one first.'],
  [/Owners: not an owner/, 'That key is no longer an owner of your account. Reload the page.'],
  [/Guardians: too soon/, 'A recovery of this account was started less than 12 hours ago. Wait before starting another.'],
  [/Guardians: last one waits 48h/, 'This is your last guardian, so removing it takes 48 hours from when you proposed it. Try again then.'],
  [/Guardians: older than a change/, 'Your guardians changed since this was proposed, so it can no longer be completed. Propose it again.'],
  [/Guardians: not ready|Ops: timelock not met/, 'The waiting period is not over on Starknet yet. Try again in a few minutes.'],
  [/Guardians: state changed|Ops: owners changed/, 'Your account changed since this was proposed, so it can no longer be completed. Propose it again.'],
  [/Guardians: recovery pending/, 'A recovery of this account is already in flight.'],
  [/Guardians: (below threshold|bad approval|approval expired|duplicate approval|unknown guardian)/, 'Your account did not accept the guardians\' approvals. Ask them to approve again.'],
  [/Guardians: window closed/, 'The time to complete this recovery has run out.'],
  [/Guardians: not expired/, 'This recovery has not expired yet, so it cannot be cleared.'],
  [/Guardians: no recovery/, 'There is no recovery in flight on this account. Reload the page.'],
  [/Guardians: (threshold too high|threshold zero|zero weight|no guardians)/, 'Your account refused that number of guardians. Reload the page and look at the guardians again.'],
  [/Ops: expired/, 'This proposal expired before it was completed. Propose it again.'],
  [/Ops: (already executed|cancelled|unknown op|wrong kind|payload mismatch)/, 'This proposal is no longer open. Reload the page.'],
  [/Ops: already pending/, 'This change is already proposed. Reload the page.'],
  [/Upgrade: list delay not met/, 'The waiting period is not over on Starknet yet. Try again in a few minutes.'],
  [/Upgrade: /, UPGRADE_REFUSED],
  [/Spending: /, 'Your account refused this because it goes past a spending limit.'],
  [/Session: /, 'Your account refused this change to a session.'],
];

/** The keychain's own sentences about verifying a sign-in in this browser, said without the jargon. */
const PROVING: [RegExp, Explained][] = [
  [/^Browser proving cancelled/, { title: 'You stopped the sign-in before it finished. Nothing was changed; sign in again whenever you like.', raw: '', cancelled: true }],
  [/^Browser proving timed out/, { title: 'Verifying your sign-in in this browser took too long and was stopped. Sign in again; it works best in desktop Chrome with free memory.', raw: '' }],
  [/^Browser proving failed/, { title: 'Kamui could not verify your sign-in in this browser. Sign in again; it works best in desktop Chrome with free memory.', raw: '' }],
  [/^Sign in again: this token expires too soon/, { title: 'Your sign-in would expire before Kamui could verify it. Sign in again.', raw: '' }],
  [/^Recovery proving requires a recent desktop/, { title: 'Signing in on a new device needs a recent desktop Chrome or Edge on a computer with at least 8 GB of memory. Open this page there, or sign in with a passkey you already added.', raw: '' }],
  [/^Browser proving requires the pinned|^Browser proving is not configured|^Browser prover assets are unavailable/, { title: 'This site cannot add new devices right now: it is not set up to verify sign-ins. Tell the site.', raw: '' }],
];

/** The sign-in services' answers that mean the user walked away. */
const ISSUER_CANCELLED = /^(access_denied|user_cancelled_authorize|consent_required|interaction_required|login_required)$/;

/** WebAuthn and other browser exceptions, by name. */
const DOM_EXCEPTIONS: Record<string, Explained> = {
  NotAllowedError: { title: 'You cancelled, or the passkey prompt timed out. Try again when you are ready.', raw: '', cancelled: true },
  AbortError: { title: 'The passkey prompt was interrupted. Try again.', raw: '', cancelled: true },
  InvalidStateError: { title: 'This passkey is already registered on this device for your account. Nothing was added.', raw: '' },
  SecurityError: { title: 'This browser does not allow passkeys for this site from here. Open Kamui in its own tab and try again.', raw: '' },
  NotSupportedError: { title: 'This browser or device cannot make the kind of passkey Kamui needs. Try another device or a security key, or a password manager that syncs passkeys.', raw: '' },
  ConstraintError: { title: 'This browser or device cannot make the kind of passkey Kamui needs. Try another device or a security key, or a password manager that syncs passkeys.', raw: '' },
  QuotaExceededError: { title: 'This browser has no room left to store Kamui\'s data. Free some storage, or allow site data for this site, and try again.', raw: '' },
  UnknownError: { title: 'Your device or security key failed without saying why. Try again.', raw: '' },
};

const sentence = (title: string, raw: string, detail?: string): Explained => (detail ? { title, detail, raw } : { title, raw });

/** The name of an error that says the user declined a confirmation the keychain asked. */
export const DECLINED = 'Declined';

/** An error for a confirmation the user said no to: the page shows `message` under "cancelled", not "went wrong". */
export const declined = (message: string): Error => Object.assign(new Error(message), { name: DECLINED });

const capitalise = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** A reverted call's reason, in the user's terms, if the text names one the account gives. */
function revertSentence(text: string): string | null {
  for (const [pattern, words] of REVERTS) if (pattern.test(text)) return words;
  return null;
}

/** A code from the backend, or an HTTP status, as a sentence. Null when neither is known. */
function codeSentence(code: string, silent = SERVICE_SILENT): string | null {
  if (Object.hasOwn(CODES, code)) return CODES[code]!;
  const reverted = /^REVERTED(?::\s*(.*))?$/.exec(code);
  if (reverted) return revertSentence(reverted[1] ?? '') ?? 'Your account refused this transaction, so nothing changed. If another device changed your account meanwhile, reload the page and try again.';
  if (/^\d{3}$/.test(code)) {
    const status = Number(code);
    if (status === 429) return CODES.RATE_LIMITED!;
    if (status >= 500) return silent;
    return 'Kamui\'s service refused this request. Reload the page and try again.';
  }
  return null;
}

/** What Kamui pays for: `sponsor: <CODE>` from the SDK's `sponsor()`. */
function sponsorSentence(code: string, raw = `sponsor: ${code}`): Explained {
  if (code === 'NO_TRANSACTION_HASH' || code === 'no transaction hash in the answer') return sentence(SERVICE_SILENT, raw);
  if (code === 'only outside executions can be sponsored') return sentence(`This page asked Kamui to pay for something it cannot. ${OUT_OF_DATE}`, raw);
  return sentence(codeSentence(code) ?? `Kamui's service refused to send this. ${TRY_LATER}`, raw);
}

/** Adding a device: `recover API: <CODE>[; advice]` from the SDK's backend client. */
function recoverSentence(code: string, raw: string): Explained {
  if (code === 'POLL_TIMEOUT' || code === 'polling timed out' || code === 'request timed out') return sentence('Kamui\'s service is taking too long to add this device. It may still complete: wait a few minutes, then reload the page before signing in again.', raw);
  if (code === 'SUBMISSION_UNAVAILABLE' || code === 'submission unavailable') return sentence('Kamui\'s service could not be reached. Adding this device may still complete: wait a few minutes, then reload the page before signing in again.', raw);
  if (['MALFORMED_JOB_STATUS', 'INVALID_POLLING_OPTIONS', 'malformed job status', 'invalid polling options'].includes(code)) return sentence(`Kamui's service answered in a way this page could not read. ${OUT_OF_DATE}`, raw);
  return sentence(codeSentence(code, 'Kamui\'s service did not answer. Adding this device may still complete: wait a few minutes, then reload the page before signing in again.') ?? `Kamui's service could not add this device. ${TRY_LATER}`, raw);
}

/** The account lookup service: `pepper service: <CODE or status>`. */
function pepperSentence(code: string, raw = `pepper service: ${code}`): Explained {
  const alternative = 'If you have a recovery file, choose it on the sign-in page and sign in again.';
  if (code === 'INVALID_PEPPER' || code === 'MISSING_KEY_VERSION' || /no usable pepper|no key version/.test(code)) return sentence(`Kamui's account lookup answered in a way this page could not read. ${OUT_OF_DATE}`, raw);
  if (code === 'TIMEOUT') return sentence(`Kamui's account lookup did not answer in time. Nothing was changed. Sign in again. ${alternative}`, raw);
  if (code === 'RATE_LIMITED' || code === '429') return sentence('Too many sign-ins reached Kamui\'s account lookup in a short time. Wait a minute and sign in again.', raw);
  if (/^5\d\d$/.test(code) || code === 'INTERNAL') return sentence(`Kamui's account lookup is not answering. ${TRY_LATER} ${alternative}`, raw);
  if (/^\d{3}$/.test(code)) return sentence(`Kamui's account lookup refused this sign-in. Sign in again. ${alternative}`, raw);
  return sentence(Object.hasOwn(CODES, code) ? CODES[code]! : `Kamui's account lookup refused this sign-in. Sign in again. ${alternative}`, raw);
}

/** Verifying the sign-in in this browser: `prover: ...`. */
function proverSentence(text: string): Explained {
  const raw = `prover: ${text}`;
  if (/owners changed/.test(text)) return sentence('Your account changed while this device was being added. Start a fresh sign-in.', raw);
  if (/account mismatch|another network/.test(text)) return sentence('This sign-in does not match the account Kamui expected. Reload the page and sign in again.', raw);
  if (/no proving profile|no pinned profile|incompatible proof profile/.test(text)) return sentence(`This site cannot verify sign-ins for this network. ${OUT_OF_DATE}`, raw);
  if (/unsupported login token|invalid registered RSA key|signing key could not be read/.test(text)) return sentence('Kamui cannot verify sign-ins from this account provider right now. Try again later.', raw);
  return sentence('Kamui could not verify your sign-in in this browser. Start a fresh sign-in; if it happens again, use desktop Chrome with enough free memory.', raw);
}

/** The sign-in round trip: `login: ...`. */
function loginSentence(text: string): Explained {
  const raw = `login: ${text}`;
  const answered = /^(\w+) answered (.+)$/.exec(text);
  if (answered) {
    const who = answered[1] === 'google' ? 'Google' : answered[1] === 'apple' ? 'Apple' : capitalise(answered[1]!);
    if (ISSUER_CANCELLED.test(answered[2]!)) return { title: `You cancelled the sign-in at ${who}. Nothing was changed.`, raw, cancelled: true };
    return sentence(`${who} could not complete the sign-in. Try again; if it keeps happening, try another account.`, raw);
  }
  if (/state mismatch|another nonce|not the one the attempt was started with/.test(text)) return sentence('This sign-in answer does not match the sign-in started on this device. Start again from this page.', raw);
  if (/id_token/.test(text)) return sentence('The sign-in service answered with something Kamui could not read. Try again.', raw);
  if (/not an owner of the account/.test(text)) return sentence('Kamui sent the request to add this device, but your account does not list it yet. Wait a minute and reload the page; if this device is still not signed in, sign in again.', raw);
  // completeLogin's confirmTimeoutMs: the transaction was sent and may still land, so starting again
  // would pay for a second one and could replace another owner. A reload resumes the sign-in.
  if (/was sent but not confirmed/.test(text)) return sentence('Kamui\'s service is taking too long to add this device. It may still complete: wait a few minutes, then reload the page before signing in again.', raw);
  if (/recovery file/.test(text)) return sentence('This recovery file does not belong to the account you signed in with. Nothing was changed. Start again with the right file, or without one.', raw);
  return sentence('The sign-in could not be completed. Start again from this page.', raw);
}

/** A request from a site that could not be read: `keychain: ...`. */
function keychainSentence(text: string): Explained {
  const raw = `keychain: ${text}`;
  const site = 'Go back to the site and try again; if it keeps happening, the site has a bug.';
  if (/must be https/.test(text)) return sentence('The site asked Kamui to answer at an address that is not https, which Kamui never does. Tell the site; nothing was approved.', raw);
  if (/cannot tell which site sent this request/.test(text)) return sentence('Kamui cannot tell which site sent this request. Start again from the site itself, not from a bookmark or a pasted link.', raw);
  if (/not sent by the site it names/.test(text)) return sentence('This request was not sent by the site it names, so Kamui refused it. Go back to the site and try again.', raw);
  if (/more than (\d+) calls/.test(text)) return sentence(`The site asked for more than ${/more than (\d+) calls/.exec(text)![1]} calls in one transaction, which Kamui does not approve. Tell the site.`, raw);
  if (/SNIP-12|bad message/.test(text)) return sentence('The site asked for a kind of signature Kamui does not make. Tell the site; nothing was signed.', raw);
  if (/too large to show/.test(text)) return sentence('The message the site asked you to sign is too large for Kamui to show you, so Kamui will not sign it.', raw);
  if (/unsupported request version/.test(text)) return sentence('This site uses a version of Kamui this page does not understand. The site has to update; nothing was approved.', raw);
  if (/the browser blocked the popup/.test(text)) return sentence('The browser blocked the Kamui window. Allow popups for this site and try again.', raw);
  if (/cancelled by the user|denied by the user|popup was closed/.test(text)) return { title: 'You cancelled. Nothing was changed.', raw, cancelled: true };
  return sentence(`The request this site sent could not be read, so nothing was approved. ${site}`, raw);
}

/** A signature that did not check out: `signers: ...`. */
function signersSentence(text: string): Explained {
  const raw = `signers: ${text}`;
  if (/did not verify the user/.test(text)) return sentence('The passkey did not confirm it was you (no PIN, fingerprint or face check). Try again and complete the check.', raw);
  if (/used from|inside a frame/.test(text)) return sentence('This passkey answered for another site, so Kamui cannot use its signature here. Open Kamui in its own tab and try again.', raw);
  if (/answered with another passkey/.test(text)) return sentence('Your device answered with a different passkey than the one it signs with here. Choose the passkey for this account.', raw);
  if (/no credentials API|returned no credential|returned no assertion/.test(text)) return sentence('This browser did not return a passkey. Try again, or use another browser.', raw);
  if (/chose algorithm/.test(text)) return sentence('This device made a kind of passkey Kamui cannot use. Try another device or a security key, or a password manager that syncs passkeys.', raw);
  if (/another account selected/.test(text)) return sentence('Your wallet has another account selected than the one that started this. Select it again and retry.', raw);
  if (/is not supported|out of range/.test(text)) return sentence('Your wallet signed in a way Kamui cannot use. An account with a guardian, a hardware signer or several signers is not supported.', raw);
  if (/returned no signature/.test(text)) return sentence('Your wallet returned no signature. Try again.', raw);
  if (/does not verify|not from the wallet address|from another key/.test(text)) return sentence('The wallet\'s signature did not match its account. Check which account is selected in the wallet and try again.', raw);
  return sentence('The signature did not check out. Try again.', raw);
}

/** The browser's storage for this site: `storage: ...` from vault.ts, where the device's key lives. */
function storageSentence(text: string): Explained {
  const raw = `storage: ${text}`;
  if (/unavailable|SecurityError|not defined/.test(text)) return sentence('This browser does not let Kamui keep anything for this site, so it cannot sign you in here. Allow site data for this site, or open Kamui outside a private window, then reload the page.', raw);
  if (/QuotaExceededError/.test(text)) return sentence(DOM_EXCEPTIONS.QuotaExceededError!.title, raw);
  return sentence('This browser\'s storage for Kamui is not working right now: a private window, or a browser low on space, can do that. Open Kamui in a regular window, or free some space, then reload the page.', raw);
}

/** The site's own settings: `config: <status or reason>` from context.ts, before any page is drawn. */
function configSentence(text: string): Explained {
  const raw = `config: ${text}`;
  if (/fetch|network|load failed/i.test(text)) return sentence('Kamui could not reach its own site to load its settings. Check your connection, then reload the page.', raw);
  return sentence('Kamui could not load this site\'s settings, so nothing can be shown. Reload the page; if it keeps happening, the site is down.', raw);
}

/** The relay of a guardian recovery: "Kamui could not send the recovery (<CODE>)." */
function relaySentence(code: string, raw: string): Explained {
  if (/^\d{3}$/.test(code) || /^(BAD_GATEWAY|API_UNAVAILABLE|UPSTREAM_UNAVAILABLE|WALLET_SUBMISSION_UNCERTAIN)$/.test(code)) {
    return sentence('Kamui\'s service did not answer. The recovery request may still be on its way; this page keeps the new key and checks the account.', raw);
  }
  const known = codeSentence(code);
  return sentence(known ? `The recovery was not sent. ${known}` : `The recovery was not sent: Kamui's service refused it. ${TRY_LATER}`, raw);
}

const errorName = (error: unknown): string => (typeof error === 'object' && error !== null && typeof (error as { name?: unknown }).name === 'string' ? (error as { name: string }).name : '');

const messageOf = (error: unknown): string => {
  if (typeof error === 'string') return error;
  if (typeof error === 'object' && error !== null && typeof (error as { message?: unknown }).message === 'string') return (error as { message: string }).message;
  return String(error ?? '');
};

/** Whether `error` is a `DOMException` (WebAuthn, IndexedDB, WebCrypto), by instance or by name. */
const isDomException = (error: unknown) => (typeof DOMException !== 'undefined' && error instanceof DOMException) || Object.prototype.hasOwnProperty.call(DOM_EXCEPTIONS, errorName(error));

/** Whether a message is a sentence the keychain wrote for the user: it starts with a capital and carries no code or prefix. */
const isSentence = (message: string) => /^[A-Z]/.test(message) && !/\b[A-Z][A-Z0-9_]{3,}\b/.test(message.replace(/\([^)]*\)/g, ''));

const registrySentence = (message: string) => sentence('Kamui could not reach its list of your sessions. The session itself is unaffected. Reload the page to try again.', message);

function explainService(error: KamuiServiceError): Explained {
  const { service, message, status, detail } = error;
  const code = error.code === 'HTTP_ERROR' ? String(status) : error.code;
  switch (service) {
    case 'sponsor': return sponsorSentence(code === 'REVERTED' && detail ? `REVERTED: ${detail}` : code, message);
    case 'recovery': return recoverSentence(code, message);
    case 'pepper': return pepperSentence(code, message);
    case 'registry': return registrySentence(message);
  }
}

// Plain SDK messages and errors from clients predating structured service errors.
function explainSdkMessage(message: string): Explained | null {
  const prefixed = /^(sponsor|recover API|pepper service|prover|login|keychain|signers|registry|pepper file|session|token amount|storage|config): ?(.*)$/s.exec(message);
  if (!prefixed) return null;
  const prefix = prefixed[1]!;
  const rest = prefixed[2]!;
  switch (prefix) {
    case 'sponsor': return sponsorSentence(rest);
    case 'recover API': return recoverSentence(rest.split(';')[0]!.trim(), message);
    case 'pepper service': return pepperSentence(rest);
    case 'prover': return proverSentence(rest);
    case 'login': return loginSentence(rest);
    case 'keychain': return keychainSentence(rest);
    case 'signers': return signersSentence(rest);
    case 'registry': return registrySentence(message);
    case 'storage': return storageSentence(rest);
    case 'config': return configSentence(rest);
    case 'session': return sentence(explainProblem(message), message);
    default: return sentence(`Kamui could not finish this. Try again; if it keeps happening, the details below say why.`, message);
  }
}

function explainNode(message: string): Explained {
  const node = /429|Too Many Requests|rate limit/i.test(message)
    ? 'Starknet\'s node is busy right now (too many requests). Wait a moment and try again.'
    : /CONTRACT_NOT_FOUND|Contract not found/i.test(message)
      ? 'That account does not exist on this network.'
      : /CONTRACT_ERROR|execution error|revert/i.test(message)
        ? revertSentence(message) ?? 'Starknet refused this call. If you changed your account from another device, reload the page and try again.'
        : 'Could not reach Starknet right now. Try again in a moment.';
  return sentence(node, message);
}

export function explain(error: unknown): Explained {
  if (error instanceof KamuiServiceError) return explainService(error);
  const message = messageOf(error).trim();
  const name = errorName(error);

  // The browser's own exceptions: passkeys first (the common case), then storage.
  if (isDomException(error)) {
    const known = DOM_EXCEPTIONS[name];
    if (known) return { ...known, raw: `${name}: ${message}` };
    return sentence(`The browser reported a problem (${name || 'unknown'}). Reload the page and try again.`, `${name}: ${message}`);
  }

  // Wallet extensions refuse in their own words, with a code when they follow EIP-1193.
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  if (code === 4001 || /user (abort|reject|denied|cancel)|rejected by the user|denied message signature/i.test(message)) {
    return { title: 'You cancelled in your wallet. Nothing was changed.', raw: message, cancelled: true };
  }

  // A transaction starknet.js waited for, accepted and reverted (waitForTransaction with errorStates).
  const reverted = /^REVERTED: (ACCEPTED_ON_L2|ACCEPTED_ON_L1|PRE_CONFIRMED|RECEIVED)$/.exec(message);
  if (reverted) {
    // starknet.js attaches the transaction status, whose revert text is `failure_reason`
    // (starknet_getTransactionStatus); `revert_reason` is the receipt's name for it.
    const response = (error as { response?: { failure_reason?: unknown; revert_reason?: unknown } }).response;
    const text = response?.failure_reason ?? response?.revert_reason;
    const reason = typeof text === 'string' ? text : '';
    return sentence(revertSentence(reason) ?? 'Starknet accepted the transaction, but your account refused the change, so nothing changed. If another device changed your account meanwhile, reload the page and try again.', reason ? `${message}; ${reason}` : message);
  }

  return explainMessage(error, name, message);
}

function explainMessage(error: unknown, name: string, message: string): Explained {
  for (const [pattern, words] of PROVING) if (pattern.test(message)) return { ...words, raw: message };

  const sdk = explainSdkMessage(message);
  if (sdk) return sdk;

  // The recovery relay's sentence, with the backend's code or the HTTP status in brackets.
  const relayed = /^Kamui could not send the recovery \((.+)\)\.?$/.exec(message);
  if (relayed) return relaySentence(relayed[1]!, message);

  // starknet.js talking to a node.
  if (name === 'RpcError' || /^RPC: /.test(message) || /\bstarknet_\w+\b/.test(message)) {
    return explainNode(message);
  }

  // The browser could not fetch something.
  if (/dynamically imported module|importing a module script failed|error loading dynamically imported module/i.test(message)) {
    return sentence('The browser could not load the files Kamui needs to verify your sign-in. Reload the page and try again.', message);
  }
  if (name === 'TypeError' && /fetch|network|load failed/i.test(message)) return sentence('Kamui could not reach its service. Check your connection and try again.', message);
  if (/^(Failed to fetch|Load failed|NetworkError|network error|fetch failed|ECONN\w*)/i.test(message)) return sentence('Kamui could not reach its service. Check your connection and try again.', message);
  if (/^\d{3}$/.test(message)) return sentence(codeSentence(message)!, message);
  if (/^[A-Z][A-Z0-9_]{2,40}$/.test(message)) return sentence(codeSentence(message) ?? `Kamui could not finish this. ${TRY_LATER}`, message);

  // A confirmation the user declined (`declined` in login.ts): their choice, not a failure.
  if (name === DECLINED && message) return { title: message, raw: message, cancelled: true };

  // A sentence the keychain wrote for the user passes through.
  if (message && isSentence(message)) return ownSentence(error, message);

  // Anything else: say that it failed, and keep what it said.
  return sentence('Kamui could not finish this. Try again; if it keeps happening, the details below say why.', message || String(error));
}

/**
 * A sentence the keychain wrote for the user. When it was written over another error
 * (`new Error(sentence, { cause })`), that error's text is what Details shows.
 */
function ownSentence(error: unknown, message: string): Explained {
  const cause = typeof error === 'object' && error !== null ? (error as { cause?: unknown }).cause : undefined;
  return { title: message, raw: cause === undefined ? message : explain(cause).raw || message };
}

/** The service's codes after which a transaction may be on its way all the same. */
const UNCERTAIN_CODES = /^(WALLET_SUBMISSION_UNCERTAIN|PAYMASTER_SUBMISSION_UNCERTAIN|RPC_ERROR|UPSTREAM_UNAVAILABLE|API_UNAVAILABLE|BAD_GATEWAY|INTERNAL)$/;

/**
 * Whether an error from sending a transaction (the SDK's `sponsor()`, or waiting for the network
 * afterwards) leaves it unknown if the transaction was sent. False only when something said that
 * nothing went out: the service refused before submitting (a 4xx code), or the network ran the
 * transaction and reverted it. A service that did not answer, answered 5xx, or answered with a
 * code this page does not know, and a wait that ended without a receipt, are all uncertain.
 */
export function mayHaveBeenSent(error: unknown): boolean {
  const message = messageOf(error).trim();
  if (/^REVERTED: (ACCEPTED_ON_L2|ACCEPTED_ON_L1|PRE_CONFIRMED|RECEIVED)$/.test(message)) return false;
  const sponsored = /^sponsor: ?(.*)$/s.exec(message);
  if (!sponsored) return true;
  const code = sponsored[1]!;
  if (/^\d{3}$/.test(code)) return Number(code) >= 500;
  if (/^REVERTED/.test(code) || code === 'only outside executions can be sponsored') return false;
  if (UNCERTAIN_CODES.test(code) || code === 'no transaction hash in the answer') return true;
  return !(code in CODES);
}

/**
 * A refusal the approval pages list ("Kamui will not approve this request"), as a sentence. The
 * raw text still goes back to the site, which switches on it.
 */
export function explainProblem(problem: string): string {
  let match: RegExpExecArray | null;
  if (/^session: validUntil is in the past$/.test(problem)) return 'The session the site asked for has already expired. The site must ask again with a later end time.';
  if (/^session: maxCalls /.test(problem)) return 'The site asked for a session with no transactions in it.';
  if (/^session: maxFeePerTx /.test(problem)) return 'The site asked for a fee cap below zero.';
  if (/^session: the public key is zero$/.test(problem)) return 'The site sent an empty session key.';
  if (/^session: the scope is empty$/.test(problem)) return 'The site did not say which contracts the session may call.';
  if ((match = /^session: more than (\d+) scope entries$/.exec(problem))) return `The site asked for more than ${match[1]} permissions in one session.`;
  if ((match = /^session: '(.+)' can never be called by a session$/.exec(problem))) return `The site asked to call '${match[1]}', which a session may never do.`;
  if (/^session: a session can never call the account itself$/.test(problem)) return 'The site asked for a session that acts on your account itself, which a session may never do.';
  if ((match = /^no spending limit for (\S+) on (0x[0-9a-fA-F]+)$/.exec(problem))) return `The site set no spending limit for ${match[1]} on the token ${short(match[2]!)}. Kamui approves a token call only with a limit.`;
  if ((match = /^no spending limit covers (\S+) on (0x[0-9a-fA-F]+)(, which is not a fungible token)?: /.exec(problem))) {
    const which = match[3] ? ', which is not a token Kamui can set a limit for' : '';
    return `The site asked to call '${match[1]}' on ${short(match[2]!)}${which}, without asking you each time. No spending limit protects you there. The site can ask you to approve it one transaction at a time instead.`;
  }
  if ((match = /^could not check that (0x[0-9a-fA-F]+) is a fungible token, /.exec(problem))) return `Kamui could not check that ${short(match[1]!)} is a token a spending limit works on. Reload this page to try again.`;
  if ((match = /^the keychain has no preset named "(.+)"$/.exec(problem))) return `The site asked for a description reviewed by Kamui ("${match[1]}") that this site does not have. Nothing was approved; tell the site.`;
  if ((match = /^the preset "(.+)" is not for (.+)$/.exec(problem))) return `The reviewed description "${match[1]}" the site asked for was not made for ${match[2]}. Nothing was approved; tell the site.`;
  if ((match = /^this session key already belongs to a session approved for (.+)$/.exec(problem))) return `This session was first approved for ${match[1]}, so only that site may renew it.`;
  return problem;
}
