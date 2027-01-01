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
import { ltr } from './bidi';
import { t } from './i18n';
import { relative } from './time';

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

/** The one short form of a felt or address: leading zeros dropped, then the first 10 and last 6 characters. */
export const short = (felt: string) => {
  const plain = /^0x0+[0-9a-fA-F]/.test(felt) ? `0x${felt.slice(2).replace(/^0+/, '')}` : felt;
  return plain.length > 20 ? `${plain.slice(0, 10)}…${plain.slice(-6)}` : plain;
};

const TRY_LATER = () => t.tryLater;
const SERVICE_SILENT = () => t.serviceSilent;
const SIGNATURE_REFUSED = () => t.signatureRefused;
const ALREADY_SENT = () => t.alreadySent;
const CANNOT_READ = () => t.cannotRead;
const OUT_OF_DATE = () => t.outOfDate;
const UPGRADE_REFUSED = () => t.upgradeRefused;

/**
 * A spent budget, with when to try again: the wait the service named (`retry-after`), which can be
 * minutes or most of a day, or "later" when the answer named none.
 */
const capped = (spent: string, waitMs?: number) => `${spent} ${waitMs === undefined ? t.tryAgainLater : t.tryAgainWhen(relative(Math.floor(Date.now() / 1000) + Math.ceil(waitMs / 1000)))}`;

/** The backend's codes, whichever route answered them, each with its sentence from the table. `waitMs` is the answer's `retry-after`. */
const CODES: Record<string, (waitMs?: number) => string> = {
  // Budgets and funding: what Kamui pays for.
  SPONSOR_CAP: () => capped(t.capKamuiPaid),
  FUNDING_CAP: (wait) => capped(t.capKamuiPaid, wait),
  ACCOUNT_FUNDING_CAP: (wait) => capped(t.capAccountPaid, wait),
  NFT_FUNDING_CAP: () => t.capNftPaid,
  ACCOUNT_NFT_FUNDING_CAP: () => t.capAccountNftPaid,
  ACCOUNT_BUDGET_SPENT: () => capped(t.capAccountPaid),
  DEPLOY_CAP: () => t.capDeploy,
  DEPLOY_DISABLED: () => t.deployDisabled,
  KEY_NOT_IN_REGISTRY: () => t.keyNotInRegistry,
  FUNDING_DISABLED: () => t.payingPaused,
  SPONSOR_DISABLED: () => t.payingPaused,
  SPENDING_PAUSED: () => t.payingPaused,
  FUNDING_FEE_CEILING: () => t.feesTooHigh,
  FEE_ABOVE_CEILING: () => t.feesTooHigh,
  FUNDING_ALREADY_DEBITED: ALREADY_SENT,
  SPONSOR_NONCE_IN_FLIGHT: ALREADY_SENT,
  SPONSOR_NONCE_USED: ALREADY_SENT,
  DURABLE_FUNDING_REQUIRED: () => `${t.notReadyToPay} ${TRY_LATER()}`,
  DURABLE_JOURNAL_REQUIRED: () => `${t.notReadyToAddDevices} ${TRY_LATER()}`,
  EXTERNAL_SPENDING_CONTROLS_REQUIRED: () => t.refusedAsSent,
  SIGNED_FEE_BOUNDS_REQUIRED: () => t.refusedAsSent,
  // The account.
  WRONG_CLASS: () => t.wrongClass,
  ACCOUNT_NOT_DEPLOYED: () => t.accountNotDeployed,
  // Sites.
  CALL_NOT_SPONSORED: () => t.callNotSponsored,
  APP_AUTH_REQUIRED: () => t.appNotSetUp,
  UNKNOWN_APP_KEY: () => t.appNotSetUp,
  PRESETS_UNAVAILABLE: () => `${t.presetsUnavailable} ${TRY_LATER()}`,
  // Transport.
  RATE_LIMITED: () => t.rateLimited,
  RPC_ERROR: () => t.rpcError,
  UPSTREAM_UNAVAILABLE: SERVICE_SILENT,
  API_UNAVAILABLE: SERVICE_SILENT,
  BAD_GATEWAY: SERVICE_SILENT,
  INTERNAL: () => `${t.internalFailure} ${TRY_LATER()}`,
  BAD_CALLDATA: CANNOT_READ,
  BAD_ACCOUNT: CANNOT_READ,
  BAD_REQUEST: CANNOT_READ,
  BAD_PAYLOAD: CANNOT_READ,
  NOT_FOUND: () => `${t.notOffered} ${OUT_OF_DATE()}`,
  METHOD_NOT_ALLOWED: () => `${t.notOffered} ${OUT_OF_DATE()}`,
  // Changes to the account, paid by Kamui.
  WALLET_CALL_NOT_ALLOWED: () => t.walletCallNotAllowed,
  WALLET_OUTSIDE_WINDOW: () => t.walletOutsideWindow,
  WALLET_OWNER_SIGNATURE_REQUIRED: SIGNATURE_REFUSED,
  WALLET_BAD_OWNER_SIGNATURE: SIGNATURE_REFUSED,
  WALLET_NONCE_USED: ALREADY_SENT,
  WALLET_CHAIN_MISMATCH: () => `${t.walletChainMismatch} ${TRY_LATER()}`,
  WALLET_SUBMISSION_UNCERTAIN: () => t.walletSubmissionUncertain,
  // Moving funds to the account on the current class, paid by Kamui.
  SWEEP_TOKEN: () => t.sweepToken,
  SWEEP_FROM_CURRENT_CLASS: () => t.sweepFromCurrentClass,
  SWEEP_RECIPIENT: () => t.sweepRecipient,
  SWEEP_RECIPIENT_NOT_DEPLOYED: () => t.sweepRecipientNotDeployed,
  LEGACY_CLASS_NOT_DEPLOYABLE: () => t.legacyClassNotDeployable,
  // Sending an NFT, paid by Kamui.
  NFT_COLLECTION: () => t.nftNotListed,
  // Upgrading the account, paid by Kamui.
  UPGRADES_DISABLED: () => t.upgradesDisabled,
  UPGRADE_CLASS_NOT_ALLOWED: UPGRADE_REFUSED,
  UPGRADE_NOT_LISTED: UPGRADE_REFUSED,
  UPGRADE_BAD_REQUEST: CANNOT_READ,
  UPGRADE_NOT_PENDING: () => t.upgradeNotPending,
  UPGRADE_NOT_READY: () => t.revertNotReady,
  UPGRADE_STATE_UNREADABLE: () => `${t.guardianStateUnreadable} ${TRY_LATER()}`,
  // Sign-in and adding a device.
  TOKEN_EXPIRED: () => t.tokenExpired,
  TOKEN_TOO_OLD: () => t.tokenTooOld,
  TOKEN_NOT_YET_VALID: () => t.tokenNotYetValid,
  IN_PROGRESS: () => t.earlierSignInProcessing,
  JOB_CONFLICT: () => t.jobConflict,
  RECOVERY_INTERRUPTED: () => t.recoveryInterrupted,
  RECOVERY_SUPERSEDED: () => t.recoverySuperseded,
  RECOVERY_REVERTED: () => t.recoveryReverted,
  RECOVERY_JOB_NOT_FOUND: () => t.recoveryJobNotFound,
  RECOVERY_INVALID_PROOF: () => t.recoveryInvalidProof,
  BAD_PROOF: () => t.couldNotVerifySignIn,
  BAD_PROOF_FACTS: () => t.couldNotVerifySignIn,
  BAD_PROOF_PROFILE: () => t.couldNotVerifySignIn,
  PROOF_MISMATCH: () => t.couldNotVerifySignIn,
  PROOF_TOO_RECENT: () => t.proofTooRecent,
  RECOVERY_JOBS_FULL: () => `${t.recoveryJobsFull} ${TRY_LATER()}`,
  PROOF_PROFILE_UNAVAILABLE: () => `${t.cannotSignInHere} ${OUT_OF_DATE()}`,
  CLIENT_PROVING_REQUIRED: () => `${t.cannotSignInHere} ${OUT_OF_DATE()}`,
  AUTHENTICATED_DEPLOYMENT_REQUIRED: () => `${t.cannotSignInHere} ${OUT_OF_DATE()}`,
  WRONG_ISSUER: () => t.issuerNotAccepted,
  UNKNOWN_ISSUER: () => t.issuerNotAccepted,
  WRONG_AUDIENCE: () => t.wrongAudience,
  BAD_JWT: () => `${t.badJwt} ${TRY_LATER()}`,
  UNKNOWN_KID: () => `${t.unknownKid} ${TRY_LATER()}`,
  JWKS_UNAVAILABLE: () => `${t.jwksUnavailable} ${TRY_LATER()}`,
  ORIGIN_NOT_ALLOWED: () => t.originNotAllowed,
  // Guardian recovery, relayed by Kamui.
  GUARDIAN_REFUSED: () => t.guardianRefused,
  GUARDIAN_RELAY_PENDING: () => t.guardianRelayPending,
  GUARDIAN_STATE_UNREADABLE: () => `${t.guardianStateUnreadable} ${TRY_LATER()}`,
  GUARDIAN_BAD_REQUEST: CANNOT_READ,
  // A sign-in that waited, finished by Kamui.
  LOGIN_NOT_WAITING: () => t.loginNotWaiting,
  LOGIN_NOT_READY: () => t.loginNotReady,
  LOGIN_REFUSED: () => t.loginRefused,
  LOGIN_RELAY_PENDING: () => t.loginRelayPending,
  LOGIN_STATE_UNREADABLE: () => `${t.guardianStateUnreadable} ${TRY_LATER()}`,
  LOGIN_BAD_REQUEST: CANNOT_READ,
};

/** What the account says when it refuses, as the backend quotes it (`REVERTED: <reason>`) or as a node's revert reason. */
const REVERTS: [RegExp, () => string][] = [
  [/Kamui: invalid session/, () => t.revertInvalidSession],
  [/Kamui: invalid signature|Owners: invalid signature|Account: unauthorized|Kamui: invalid caller/, SIGNATURE_REFUSED],
  [/Kamui: duplicated nonce/, ALREADY_SENT],
  [/Kamui: now >= execute_before/, () => t.revertExpired],
  [/Kamui: now <= execute_after/, () => t.revertNotYetValid],
  [/Owners: already an owner/, () => t.revertAlreadyOwner],
  [/Owners: is a guardian/, () => t.revertOwnerIsGuardian],
  [/Guardians: is an owner/, () => t.revertGuardianIsOwner],
  [/Guardians: already a guardian/, () => t.revertAlreadyGuardian],
  [/Owners: last owner/, () => t.revertLastOwner],
  [/Owners: full/, () => t.revertOwnersFull],
  [/Guardians: full/, () => t.revertGuardiansFull],
  [/Owners: not an owner/, () => t.revertNotOwner],
  [/Guardians: too soon/, () => t.revertTooSoon],
  [/Guardians: last one waits 48h/, () => t.revertLastGuardian],
  [/Guardians: older than a change/, () => t.revertGuardiansChanged],
  [/Guardians: not ready|Ops: timelock not met/, () => t.revertNotReady],
  [/Guardians: state changed|Ops: owners changed/, () => t.revertStateChanged],
  [/Guardians: recovery pending/, () => t.revertRecoveryPending],
  [/Guardians: (below threshold|bad approval|approval expired|duplicate approval|unknown guardian)/, () => t.revertBadApprovals],
  [/Guardians: window closed/, () => t.revertWindowClosed],
  [/Guardians: not expired/, () => t.revertNotExpired],
  [/Guardians: no recovery/, () => t.revertNoRecovery],
  [/Guardians: (threshold too high|threshold zero|zero weight|no guardians)/, () => t.revertThreshold],
  [/Ops: expired/, () => t.revertProposalExpired],
  [/Ops: (already executed|cancelled|unknown op|wrong kind|payload mismatch)/, () => t.revertProposalClosed],
  [/Ops: already pending/, () => t.revertAlreadyProposed],
  [/Upgrade: list delay not met/, () => t.revertNotReady],
  [/Upgrade: /, UPGRADE_REFUSED],
  [/Spending: /, () => t.revertSpendingLimit],
  [/Session: /, () => t.revertSession],
];

/** The keychain's own sentences about verifying a sign-in in this browser, said without the jargon. */
const PROVING: [RegExp, () => Explained][] = [
  [/^Browser proving cancelled/, () => ({ title: t.provingCancelled, raw: '', cancelled: true })],
  [/^Browser proving timed out/, () => ({ title: t.provingTimedOut, raw: '' })],
  [/^Browser proving ran out of memory/, () => ({ title: t.provingOutOfMemory, raw: '' })],
  [/^Browser proving refused an old sign-in/, () => ({ title: t.provingSignInStale, raw: '' })],
  [/^Browser proving failed/, () => ({ title: t.provingFailed, raw: '' })],
  [/^Sign in again: this token expires too soon/, () => ({ title: t.provingTokenTooShort, raw: '' })],
  [/^Recovery proving requires a recent browser/, () => ({ title: t.provingNeedsDesktop, raw: '' })],
  [/^Browser proving requires the pinned|^Browser proving is not configured|^Browser prover assets are unavailable/, () => ({ title: t.provingNotSetUp, raw: '' })],
];

/** The sign-in services' answers that mean the user walked away. */
const ISSUER_CANCELLED = /^(access_denied|user_cancelled_authorize|consent_required|interaction_required|login_required)$/;

/** WebAuthn and other browser exceptions, by name. */
const DOM_EXCEPTIONS: Record<string, () => Explained> = {
  NotAllowedError: () => ({ title: t.passkeyCancelled, raw: '', cancelled: true }),
  AbortError: () => ({ title: t.passkeyInterrupted, raw: '', cancelled: true }),
  InvalidStateError: () => ({ title: t.passkeyAlreadyRegistered, raw: '' }),
  SecurityError: () => ({ title: t.passkeyNotAllowedHere, raw: '' }),
  NotSupportedError: () => ({ title: t.passkeyUnsupported, raw: '' }),
  ConstraintError: () => ({ title: t.passkeyUnsupported, raw: '' }),
  QuotaExceededError: () => ({ title: t.storageFull, raw: '' }),
  UnknownError: () => ({ title: t.deviceFailed, raw: '' }),
};

const sentence = (title: string, raw: string, detail?: string): Explained => (detail ? { title, detail, raw } : { title, raw });

/** The name of an error that says the user declined a confirmation the keychain asked. */
export const DECLINED = 'Declined';

/** An error for a confirmation the user said no to: the page shows `message` under "cancelled", not "went wrong". */
export const declined = (message: string): Error => Object.assign(new Error(message), { name: DECLINED });

const capitalise = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** A reverted call's reason, in the user's terms, if the text names one the account gives. */
function revertSentence(text: string): string | null {
  for (const [pattern, words] of REVERTS) if (pattern.test(text)) return words();
  return null;
}

/** A code from the backend, or an HTTP status, as a sentence. Null when neither is known. */
function codeSentence(code: string, silent = SERVICE_SILENT(), waitMs?: number): string | null {
  if (Object.hasOwn(CODES, code)) return CODES[code]!(waitMs);
  const reverted = /^REVERTED(?::\s*(.*))?$/.exec(code);
  if (reverted) return revertSentence(reverted[1] ?? '') ?? t.accountRefusedTransaction;
  if (/^\d{3}$/.test(code)) {
    const status = Number(code);
    if (status === 429) return CODES.RATE_LIMITED!();
    if (status >= 500) return silent;
    return t.serviceRefused;
  }
  return null;
}

/** What Kamui pays for: `sponsor: <CODE>` from the SDK's `sponsor()`. */
function sponsorSentence(code: string, raw = `sponsor: ${code}`, waitMs?: number): Explained {
  if (code === 'NO_TRANSACTION_HASH' || code === 'no transaction hash in the answer') return sentence(SERVICE_SILENT(), raw);
  if (code === 'only outside executions can be sponsored') return sentence(`${t.cannotPayForThis} ${OUT_OF_DATE()}`, raw);
  return sentence(codeSentence(code, undefined, waitMs) ?? `${t.refusedToSend} ${TRY_LATER()}`, raw);
}

/** Adding a device: `recover API: <CODE>[; advice]` from the SDK's backend client. */
function recoverSentence(code: string, raw: string): Explained {
  if (code === 'POLL_TIMEOUT' || code === 'polling timed out' || code === 'request timed out') return sentence(t.addingTooLong, raw);
  if (code === 'SUBMISSION_UNAVAILABLE' || code === 'submission unavailable') return sentence(t.addingUnreachable, raw);
  if (['MALFORMED_JOB_STATUS', 'INVALID_POLLING_OPTIONS', 'malformed job status', 'invalid polling options'].includes(code)) return sentence(`${t.unreadableAnswer} ${OUT_OF_DATE()}`, raw);
  return sentence(codeSentence(code, t.addingSilent) ?? `${t.couldNotAddDevice} ${TRY_LATER()}`, raw);
}

/** The account lookup service: `pepper service: <CODE or status>`. */
function pepperSentence(code: string, raw = `pepper service: ${code}`): Explained {
  const alternative = t.pepperAlternative;
  if (code === 'INVALID_PEPPER' || code === 'MISSING_KEY_VERSION' || /no usable pepper|no key version/.test(code)) return sentence(`${t.pepperUnreadable} ${OUT_OF_DATE()}`, raw);
  if (code === 'TIMEOUT') return sentence(`${t.pepperTimeout} ${alternative}`, raw);
  if (code === 'RATE_LIMITED' || code === '429') return sentence(t.pepperRateLimited, raw);
  if (/^5\d\d$/.test(code) || code === 'INTERNAL') return sentence(`${t.pepperDown} ${TRY_LATER()} ${alternative}`, raw);
  if (/^\d{3}$/.test(code)) return sentence(`${t.pepperRefused} ${alternative}`, raw);
  return sentence(Object.hasOwn(CODES, code) ? CODES[code]!() : `${t.pepperRefused} ${alternative}`, raw);
}

/** Verifying the sign-in in this browser: `prover: ...`. */
function proverSentence(text: string): Explained {
  const raw = `prover: ${text}`;
  if (/owners changed/.test(text)) return sentence(t.proverOwnersChanged, raw);
  if (/account mismatch|another network/.test(text)) return sentence(t.proverMismatch, raw);
  if (/no proving profile|no pinned profile|incompatible proof profile/.test(text)) return sentence(`${t.proverNoProfile} ${OUT_OF_DATE()}`, raw);
  if (/unsupported login token|invalid registered RSA key|signing key could not be read/.test(text)) return sentence(t.proverProvider, raw);
  return sentence(t.proverFailed, raw);
}

/** The sign-in round trip: `login: ...`. */
function loginSentence(text: string): Explained {
  const raw = `login: ${text}`;
  const answered = /^(\w+) answered (.+)$/.exec(text);
  if (answered) {
    const who = answered[1] === 'google' ? 'Google' : answered[1] === 'apple' ? 'Apple' : capitalise(answered[1]!);
    if (ISSUER_CANCELLED.test(answered[2]!)) return { title: t.loginCancelledAt(who), raw, cancelled: true };
    return sentence(t.loginIssuerFailed(who), raw);
  }
  if (/state mismatch|another nonce|not the one the attempt was started with/.test(text)) return sentence(t.loginStateMismatch, raw);
  if (/id_token/.test(text)) return sentence(t.loginUnreadable, raw);
  if (/not an owner of the account/.test(text)) return sentence(t.loginNotListedYet, raw);
  // completeLogin's confirmTimeoutMs: the transaction was sent and may still land, so starting again
  // would pay for a second one and could replace another owner. A reload resumes the sign-in.
  if (/was sent but not confirmed/.test(text)) return sentence(t.addingTooLong, raw);
  if (/recovery file/.test(text)) return sentence(t.recoveryFileNotYours, raw);
  return sentence(t.loginIncomplete, raw);
}

/** A request from a site that could not be read: `keychain: ...`. */
function keychainSentence(text: string): Explained {
  const raw = `keychain: ${text}`;
  const site = t.siteAdvice;
  if (/must be https/.test(text)) return sentence(t.requestNotHttps, raw);
  if (/cannot tell which site sent this request/.test(text)) return sentence(t.requestNoSender, raw);
  if (/not sent by the site it names/.test(text)) return sentence(t.requestWrongSender, raw);
  if (/more than (\d+) calls/.test(text)) return sentence(t.requestTooManyCalls(/more than (\d+) calls/.exec(text)![1]!), raw);
  if (/SNIP-12|bad message/.test(text)) return sentence(t.requestBadMessage, raw);
  if (/too large to show/.test(text)) return sentence(t.requestMessageTooLarge, raw);
  if (/unsupported request version/.test(text)) return sentence(t.requestVersion, raw);
  if (/the browser blocked the popup/.test(text)) return sentence(t.popupBlocked, raw);
  if (/cancelled by the user|denied by the user|popup was closed/.test(text)) return { title: t.youCancelled, raw, cancelled: true };
  return sentence(`${t.requestUnreadable} ${site}`, raw);
}

/** A signature that did not check out: `signers: ...`. */
function signersSentence(text: string): Explained {
  const raw = `signers: ${text}`;
  if (/did not verify the user/.test(text)) return sentence(t.signerNoUserVerification, raw);
  if (/used from|inside a frame/.test(text)) return sentence(t.signerOtherSite, raw);
  if (/answered with another passkey/.test(text)) return sentence(t.signerOtherPasskey, raw);
  if (/no credentials API|returned no credential|returned no assertion/.test(text)) return sentence(t.signerNoPasskey, raw);
  if (/chose algorithm/.test(text)) return sentence(t.signerAlgorithm, raw);
  if (/another account selected/.test(text)) return sentence(t.signerOtherAccount, raw);
  if (/is not supported|out of range/.test(text)) return sentence(t.signerUnsupported, raw);
  if (/returned no signature/.test(text)) return sentence(t.signerNoSignature, raw);
  if (/does not verify|not from the wallet address|from another key/.test(text)) return sentence(t.signerMismatch, raw);
  return sentence(t.signerFailed, raw);
}

/** The browser's storage for this site: `storage: ...` from vault.ts, where the device's key lives. */
function storageSentence(text: string): Explained {
  const raw = `storage: ${text}`;
  if (/unavailable|SecurityError|not defined/.test(text)) return sentence(t.storageUnavailable, raw);
  if (/QuotaExceededError/.test(text)) return sentence(DOM_EXCEPTIONS.QuotaExceededError!().title, raw);
  return sentence(t.storageBroken, raw);
}

/** The site's own settings: `config: <status or reason>` from context.ts, before any page is drawn. */
function configSentence(text: string): Explained {
  const raw = `config: ${text}`;
  if (/fetch|network|load failed/i.test(text)) return sentence(t.configUnreachable, raw);
  return sentence(t.configFailed, raw);
}

/** The relay of a guardian recovery: "Kamui could not send the recovery (<CODE>)." */
function relaySentence(code: string, raw: string, waitMs?: number): Explained {
  if (/^\d{3}$/.test(code) || /^(BAD_GATEWAY|API_UNAVAILABLE|UPSTREAM_UNAVAILABLE|WALLET_SUBMISSION_UNCERTAIN)$/.test(code)) {
    return sentence(t.relaySilent, raw);
  }
  const known = codeSentence(code, undefined, waitMs);
  return sentence(known ? `${t.relayNotSent} ${known}` : `${t.relayRefused} ${TRY_LATER()}`, raw);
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
// A sentence of the keychain's own starts with a capital, or with a letter of a script that has
// no capitals (Arabic, Hebrew, Thai, CJK: \p{Lo}), or with a bidi mark around a value.
const isSentence = (message: string) => /^[\p{Lu}\p{Lo}¿¡\uE000\uE001]/u.test(message) && !/\b[A-Z][A-Z0-9_]{3,}\b/.test(message.replace(/\([^)]*\)/g, ''));

const registrySentence = (message: string) => sentence(t.registryUnreachable, message);

function explainService(error: KamuiServiceError): Explained {
  const { service, message, status, detail } = error;
  const code = error.code === 'HTTP_ERROR' || (status >= 500 && !/^[A-Z][A-Z0-9_]*$/.test(error.code)) ? String(status) : error.code;
  switch (service) {
    case 'sponsor': return sponsorSentence(code === 'REVERTED' && detail ? `REVERTED: ${detail}` : code, message, error.retryAfterMs);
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
    default: return sentence(t.couldNotFinishDetails, message);
  }
}

function explainNode(message: string): Explained {
  const node = /429|Too Many Requests|rate limit/i.test(message)
    ? t.nodeBusy
    : /CONTRACT_NOT_FOUND|Contract not found/i.test(message)
      ? t.contractNotFound
      : /CONTRACT_ERROR|execution error|revert/i.test(message)
        ? revertSentence(message) ?? t.starknetRefusedCall
        : t.starknetUnreachable;
  return sentence(node, message);
}

export function explain(error: unknown): Explained {
  if (error instanceof KamuiServiceError) return explainService(error);
  const message = messageOf(error).trim();
  const name = errorName(error);

  // The browser's own exceptions: passkeys first (the common case), then storage.
  if (isDomException(error)) {
    const known = DOM_EXCEPTIONS[name];
    if (known) return { ...known(), raw: `${name}: ${message}` };
    return sentence(t.browserProblem(ltr(name || 'unknown')), `${name}: ${message}`);
  }

  // Wallet extensions refuse in their own words, with a code when they follow EIP-1193.
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  if (code === 4001 || /user (abort|reject|denied|cancel)|rejected by the user|denied message signature/i.test(message)) {
    return { title: t.walletCancelled, raw: message, cancelled: true };
  }

  // A transaction starknet.js waited for, accepted and reverted (waitForTransaction with errorStates).
  const reverted = /^REVERTED: (ACCEPTED_ON_L2|ACCEPTED_ON_L1|PRE_CONFIRMED|RECEIVED)$/.exec(message);
  if (reverted) {
    // starknet.js attaches the transaction status, whose revert text is `failure_reason`
    // (starknet_getTransactionStatus); `revert_reason` is the receipt's name for it.
    const response = (error as { response?: { failure_reason?: unknown; revert_reason?: unknown } }).response;
    const text = response?.failure_reason ?? response?.revert_reason;
    const reason = typeof text === 'string' ? text : '';
    return sentence(revertSentence(reason) ?? t.acceptedButRefused, reason ? `${message}; ${reason}` : message);
  }

  return explainMessage(error, name, message);
}

function explainMessage(error: unknown, name: string, message: string): Explained {
  for (const [pattern, words] of PROVING) if (pattern.test(message)) return { ...words(), raw: message };

  const sdk = explainSdkMessage(message);
  if (sdk) return sdk;

  // The recovery relay's sentence, with the backend's code or the HTTP status in brackets.
  const relayed = /^Kamui could not send the recovery \((.+)\)\.?$/.exec(message);
  if (relayed) return relaySentence(relayed[1]!, message, (error as { retryAfterMs?: number }).retryAfterMs);

  // starknet.js talking to a node.
  if (name === 'RpcError' || /^RPC: /.test(message) || /\bstarknet_\w+\b/.test(message)) {
    return explainNode(message);
  }

  // The browser could not fetch something.
  if (/dynamically imported module|importing a module script failed|error loading dynamically imported module/i.test(message)) {
    return sentence(t.verifierFilesFailed, message);
  }
  if (name === 'TypeError' && /fetch|network|load failed/i.test(message)) return sentence(t.serviceUnreachable, message);
  if (/^(Failed to fetch|Load failed|NetworkError|network error|fetch failed|ECONN\w*)/i.test(message)) return sentence(t.serviceUnreachable, message);
  if (/^\d{3}$/.test(message)) return sentence(codeSentence(message)!, message);
  if (/^[A-Z][A-Z0-9_]{2,40}$/.test(message)) return sentence(codeSentence(message) ?? `${t.couldNotFinish} ${TRY_LATER()}`, message);

  // A confirmation the user declined (`declined` in login.ts): their choice, not a failure.
  if (name === DECLINED && message) return { title: message, raw: message, cancelled: true };

  // A sentence the keychain wrote for the user passes through.
  if (message && isSentence(message)) return ownSentence(error, message);

  // Anything else: say that it failed, and keep what it said.
  return sentence(t.couldNotFinishDetails, message || String(error));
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

/** Errors thrown before anything was handed to the network, whatever their text says. */
const unsent = new WeakSet<object>();

/** Marks `error` as one after which nothing can be on its way, for `mayHaveBeenSent`. */
export function neverSent<E extends object>(error: E): E {
  unsent.add(error);
  return error;
}

/**
 * Whether an error from sending a transaction (the SDK's `sponsor()`, or waiting for the network
 * afterwards) leaves it unknown if the transaction was sent. False only when something said that
 * nothing went out: the service refused before submitting (a 4xx code), or the network ran the
 * transaction and reverted it. A service that did not answer, answered 5xx, or answered with a
 * code this page does not know, and a wait that ended without a receipt, are all uncertain.
 */
export function mayHaveBeenSent(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && unsent.has(error)) return false;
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
  if (/^session: validUntil is in the past$/.test(problem)) return t.problemExpired;
  if (/^session: maxCalls /.test(problem)) return t.problemNoCalls;
  if (/^session: maxFeePerTx /.test(problem)) return t.problemNegativeFee;
  if (/^session: the public key is zero$/.test(problem)) return t.problemEmptyKey;
  if (/^session: the scope is empty$/.test(problem)) return t.problemEmptyScope;
  if ((match = /^session: more than (\d+) scope entries$/.exec(problem))) return t.problemTooManyEntries(match[1]!);
  if ((match = /^session: '(.+)' can never be called by a session$/.exec(problem))) return t.problemForbiddenEntrypoint(ltr(match[1]!));
  if (/^session: a session can never call the account itself$/.test(problem)) return t.problemSelfCall;
  if ((match = /^no spending limit for (\S+) on (0x[0-9a-fA-F]+)$/.exec(problem))) return t.problemNoLimit(ltr(match[1]!), ltr(short(match[2]!)));
  if ((match = /^no spending limit covers (\S+) on (0x[0-9a-fA-F]+)(, which is not a fungible token)?: /.exec(problem)))
    return t.problemUncovered(ltr(match[1]!), ltr(short(match[2]!)), match[3] !== undefined);
  if ((match = /^what (\S+) on (0x[0-9a-fA-F]+) allows would outlive the session: /.exec(problem)))
    return t.problemOutlives(ltr(match[1]!), ltr(short(match[2]!)));
  if ((match = /^could not check that (0x[0-9a-fA-F]+) is a fungible token, /.exec(problem))) return t.problemCouldNotCheckToken(ltr(short(match[1]!)));
  if ((match = /^the keychain has no preset named "(.+)"$/.exec(problem))) return t.problemUnknownPreset(ltr(match[1]!));
  if ((match = /^the preset "(.+)" is not for (.+)$/.exec(problem))) return t.problemPresetOrigin(ltr(match[1]!), ltr(match[2]!));
  if ((match = /^this session key already belongs to a session approved for (.+)$/.exec(problem))) return t.problemRenewOtherSite(ltr(match[1]!));
  return problem;
}
