// The keychain in English: every sentence a page shows, by a stable key. The other tables
// translate these; see strings.ts for the shape and keychain/README.md, "Languages", for the rules.
//
// A value is a string, or a function of the values it names. A value passed in is already
// formatted and, when it is an address, an amount or a name, already isolated (src/bidi.ts):
// put it in the sentence where it reads naturally, never split it.
import type { Strings } from './strings';

export const en: Strings = {
  // ui.ts: shared words
  networkMainnet: 'Starknet mainnet',
  networkSepolia: 'Starknet Sepolia (testnet)',
  networkOther: (chainId: string) => `Starknet (${chainId})`,
  transactionWord: 'Transaction',
  copy: 'Copy',
  addressCopied: 'Address copied.',
  details: 'Details',
  confirm: 'Confirm',
  cancel: 'Cancel',
  kindDeviceKey: 'device key',
  kindPasskey: 'passkey',
  kindStarknetWallet: 'Starknet wallet',
  kindEthereumWallet: 'Ethereum wallet',
  kindUnknown: 'unknown signer',

  // request.ts, main.ts, context.ts: routing and the page's frame
  backToSite: (host: string) => `Back to ${host}`,
  loading: 'Loading…',
  deviceLostAccess: 'This device no longer has access to your account. Sign in again to add it back.',
  passkeyNoLongerOwner:
    'This passkey is no longer an owner of your account. Sign in another way, or with a passkey that still is.',
  signInCancelled: 'Sign-in cancelled',
  somethingWentWrong: 'Something went wrong',
  goBackToSite: 'Go back to the site',
  startAgain: 'Start again',
  reload: 'Reload',
  googleOrApple: 'Google or Apple',

  // time.ts: moments, periods and counts. Counted words take the count (for agreement) and its digits.
  now: 'now',
  inMinutes: (count: number, n: string) => `in ${n} ${count === 1 ? 'minute' : 'minutes'}`,
  inHours: (count: number, n: string) => `in ${n} ${count === 1 ? 'hour' : 'hours'}`,
  inDays: (count: number, n: string) => `in ${n} ${count === 1 ? 'day' : 'days'}`,
  momentWithTime: (relative: string, time: string) => `${relative} (${time})`,
  oneHour: 'hour',
  oneMinute: 'minute',
  days: (count: number, n: string) => `${n} ${count === 1 ? 'day' : 'days'}`,
  hours: (count: number, n: string) => `${n} ${count === 1 ? 'hour' : 'hours'}`,
  minutes: (count: number, n: string) => `${n} ${count === 1 ? 'minute' : 'minutes'}`,
  dayAtTime: (day: string, time: string) => `${day} at ${time}`,
  seconds: (count: number, n: string) => `${n} ${count === 1 ? 'second' : 'seconds'}`,
  elapsedSeconds: (s: string) => `${s} s`,
  elapsedMinutesSeconds: (min: string, s: string) => `${min} min ${s} s`,
  elapsedMinutes: (min: string) => `${min} min`,
  elapsedHoursMinutes: (h: string, min: string) => `${h} h ${min} min`,
  elapsedHours: (h: string) => `${h} h`,
  sessionCount: (count: number, n: string) => `${n} ${count === 1 ? 'session' : 'sessions'}`,
  permissionCount: (count: number, n: string) => `${n} ${count === 1 ? 'permission' : 'permissions'}`,
  guardianCount: (count: number, n: string) => `${n} ${count === 1 ? 'guardian' : 'guardians'}`,

  // tokens.ts, presets.ts: tokens, limits and scopes
  tokenUnidentified: 'unidentified',
  amountUnlimited: 'an unlimited amount',
  amountUnlimitedOf: (symbol: string) => `an unlimited amount of ${symbol}`,
  amountUnits: (amount: string) => `${amount} units`,
  amountEvery: (amount: string, period: string) => `${amount} every ${period}`,
  tokenCaution:
    'Kamui could not identify this token, so the amount is shown in its smallest unit and may be much larger or smaller than it looks.',
  limitUntil: 'Until',
  limitUntilExpired: (time: string) => `${time} (expired)`,
  limitUntilIn: (time: string, relative: string) => `${time} (${relative})`,
  limitTransactions: 'Transactions',
  limitTransactionsSponsored: (calls: string) => `at most ${calls}, all paid by Kamui`,
  limitTransactionsBoth: (calls: string) => `at most ${calls} paid by Kamui, and ${calls} paid by your account`,
  limitFees: 'Fees from your account',
  limitFeesNone: 'none: every transaction is paid by Kamui',
  limitFeesAtMost: (amount: string) => `at most ${amount} per transaction`,
  columnToken: 'Token',
  columnPerCall: 'Per call',
  columnPerPeriod: 'Per period',
  columnContract: 'Contract',
  columnFunction: 'Function',
  columnWhatItDoes: 'What it does',
  unnamedContract: 'Unnamed contract',
  notInReviewedPreset: 'Not in the reviewed preset.',

  // explain.ts: every error as a sentence (what happened, then what to do)
  tryLater: 'Try again in a few minutes.',
  tryAgainLater: 'Try again later.',
  tryAgainWhen: (when: string) => `Try again ${when}.`,
  serviceSilent:
    "Kamui's service did not answer. The request may or may not have been sent: wait a moment, reload the page and check before trying again.",
  signatureRefused:
    "Your account did not accept this device's signature. If you changed your account from another device, reload this page and try again; otherwise sign in again.",
  alreadySent:
    'This request was already sent once. Reload the page to see whether it went through before trying again.',
  cannotRead: "Kamui's service could not read what this page sent. Reload the page and try again.",
  outOfDate: 'Reload the page; if it keeps happening, this site is out of date.',
  capKamuiPaid: 'Kamui has paid for as many transactions as it can for now.',
  capAccountPaid: 'Kamui has paid for as many transactions from your account as it allows for now.',
  capNftPaid: 'Nothing was sent. Kamui has paid to send as many NFTs as it can today. Try again tomorrow.',
  capAccountNftPaid:
    'Nothing was sent. Kamui has paid to send as many NFTs from your account as it allows in a day. Try again tomorrow.',
  payFeeQuestion: (about: string, most: string) =>
    `Or pay the network fee yourself now, from your account: about ${about}, and never more than ${most}.`,
  yesPayFee: (most: string) => `Pay up to ${most}`,
  payingFee: 'Sending it, with the fee paid by your account…',
  payFeeTooLate: 'This waited too long for an answer. Nothing was sent and you paid nothing. Try again.',
  payFeeUncertain:
    'Starknet did not confirm that it received the transaction. It may still go through: wait a moment, reload the page and check before trying again.',
  capDeploy: 'Kamui has created as many accounts as it can for now. Try again in an hour.',
  deployDisabled: 'Kamui is not creating new accounts right now. Try again later.',
  keyNotInRegistry:
    'Kamui cannot create your account yet: your sign-in service is using a new key that Kamui has not registered. Nothing was created. Try again later.',
  payingPaused: 'Kamui has paused paying for transactions. Try again later.',
  feesTooHigh:
    'Starknet fees are higher right now than Kamui will pay for one transaction. Try again when Starknet is quieter.',
  notReadyToPay: "Kamui's service is not ready to pay for transactions right now. Nothing was sent.",
  notReadyToAddDevices: "Kamui's service is not ready to add devices right now. Nothing was sent.",
  refusedAsSent:
    "Kamui's service refused to pay for this transaction as it was sent. Nothing was sent. Reload the page and try again.",
  wrongClass:
    "Your account runs another version of Kamui than this site, so this site cannot act for it. Use the site made for your account's version.",
  accountNotDeployed:
    'Your account does not exist on Starknet yet, so nothing can be sent from it. If you just created it, wait a minute and reload the page.',
  callNotSponsored:
    'Kamui does not pay for this kind of transaction for this site. The site has to pay for it, or ask Kamui to allow it.',
  appNotSetUp: 'This site has not been set up to have Kamui pay for its transactions. Tell the site; nothing was sent.',
  presetsUnavailable: "Kamui's service could not load its reviewed site descriptions.",
  rateLimited: 'Too many requests reached Kamui in a short time. Wait a minute and try again.',
  rpcError:
    'Your account or Starknet refused this change, so nothing changed. If another device changed your account meanwhile, reload the page and try again.',
  internalFailure: "Something failed inside Kamui's service.",
  notOffered: "This page asked Kamui's service for something it does not offer.",
  walletCallNotAllowed:
    'Kamui pays only for changes to your own account, and this was something else. Nothing was sent.',
  walletOutsideWindow:
    "This request took too long to reach Kamui and has expired. Check that this device's clock is right, and try again.",
  walletChainMismatch: "Kamui's service is talking to another Starknet network than this site. Nothing was sent.",
  walletSubmissionUncertain:
    'Kamui sent the transaction but did not get its receipt. Wait a moment and reload the page to see whether it went through before trying again.',
  sweepToken:
    'Kamui moves only the tokens it lists (STRK, ETH and any its operator added), and this transaction named another one. Nothing was sent.',
  sweepFromCurrentClass:
    'Your account already runs the current version of Kamui, so there is nothing to move it from. Nothing was sent.',
  sweepRecipient:
    'Kamui pays for moving funds only to your own new account, and this transaction sent them somewhere else. Nothing was sent.',
  sweepRecipientNotDeployed:
    'Your new account does not exist on Starknet yet, so nothing can be moved to it. Create it first, then try again.',
  legacyClassNotDeployable:
    'This account runs an older version of Kamui, and accounts of that version are no longer created. Sign in to the account you already have, or create one on the current version.',
  // Sending an NFT, paid by Kamui
  nftNotListed:
    'Kamui pays to send NFTs only from the collections it lists, and this one is not on its list now. Nothing was sent.',
  // Upgrading the account, paid by Kamui
  upgradesDisabled: 'Kamui is not paying for account upgrades on this network right now. Nothing was sent.',
  upgradeRefused: 'Your account cannot be upgraded to this version. It stays on its current version.',
  upgradeNotPending: 'This upgrade is no longer open. Reload the page.',
  tokenExpired: 'Your sign-in took too long and has expired. Sign in again.',
  tokenTooOld: 'Your sign-in is too old to use. Sign in again.',
  tokenNotYetValid:
    "Your sign-in could not be checked because this device's clock looks wrong. Check the time, then sign in again.",
  earlierSignInProcessing:
    'Kamui is still processing an earlier sign-in to your account. This can take 10 minutes or more. Try signing in again later.',
  jobConflict: 'Kamui could not match this request to your sign-in. Sign in again.',
  recoveryInterrupted: "Adding this device was interrupted on Kamui's side. Sign in again.",
  recoverySuperseded: 'Another sign-in replaced this one. Sign in again.',
  recoveryReverted:
    'Starknet refused to add this device to your account. Sign in again; if it happens twice, your account may have changed meanwhile.',
  recoveryJobNotFound:
    'Kamui lost track of this sign-in. It may still have completed: reload the page, and sign in again only if this device is not signed in.',
  couldNotVerifySignIn: 'Kamui could not verify your sign-in. Sign in again.',
  recoveryInvalidProof:
    "Starknet did not accept Kamui's check of your sign-in, so this device was not added. The problem may be on Kamui's side: if signing in again fails too, try later.",
  proofTooRecent: 'Kamui could not verify your sign-in yet. Wait a minute, then sign in again.',
  recoveryJobsFull: 'Kamui is busy adding other devices right now.',
  cannotSignInHere: "This site cannot sign in to Kamui's service for this network.",
  issuerNotAccepted:
    'This sign-in came from a service Kamui does not accept here. Sign in with the buttons on this page.',
  wrongAudience: 'This sign-in was made for another site. Sign in with the buttons on this page.',
  badJwt: 'Kamui could not read your sign-in.',
  unknownKid: 'Kamui could not check the sign-in your sign-in service answered with.',
  jwksUnavailable: 'Kamui could not reach your sign-in service to check your sign-in.',
  originNotAllowed: "This site is not allowed to use Kamui's sign-in service.",
  guardianRefused:
    'Your account refused this recovery step, so nothing was sent. The usual reasons: a recovery was started less than 12 hours ago, the waiting period is not over yet, or the account changed since the guardians approved.',
  guardianRelayPending: 'Kamui is still sending an earlier request for this recovery. Wait a minute, then check again.',
  guardianStateUnreadable: 'Kamui could not read your account on Starknet. Nothing was sent.',
  revertInvalidSession:
    'Your account no longer accepts this session: it expired, was revoked, or ended when an owner changed. Connect to the site again.',
  revertExpired: 'This request expired before Starknet ran it. Try again.',
  revertNotYetValid: "This request is not valid yet. Check that this device's clock is right, and try again.",
  revertAlreadyOwner: 'That key is already an owner of your account.',
  revertOwnerIsGuardian:
    'That wallet is a guardian of your account, and a guardian cannot also be an owner. Remove it as a guardian first.',
  revertGuardianIsOwner: 'That wallet is an owner of your account, and an owner cannot also be a guardian.',
  revertAlreadyGuardian: 'That wallet is already a guardian of your account.',
  revertLastOwner: 'Your account must keep at least one owner, so this one cannot be removed.',
  revertOwnersFull: 'Your account already has as many owners as it can hold. Remove one first.',
  revertGuardiansFull: 'Your account already has as many guardians as it can hold. Remove one first.',
  revertNotOwner: 'That key is no longer an owner of your account. Reload the page.',
  revertTooSoon: 'A recovery of this account was started less than 12 hours ago. Wait before starting another.',
  revertLastGuardian:
    'This is your last guardian, so removing it takes 48 hours from when you proposed it. Try again then.',
  revertGuardiansChanged:
    'Your guardians changed since this was proposed, so it can no longer be completed. Propose it again.',
  revertNotReady: 'The waiting period is not over on Starknet yet. Try again in a few minutes.',
  revertStateChanged:
    'Your account changed since this was proposed, so it can no longer be completed. Propose it again.',
  revertRecoveryPending: 'A recovery of this account is already in flight.',
  revertBadApprovals: "Your account did not accept the guardians' approvals. Ask them to approve again.",
  revertWindowClosed: 'The time to complete this recovery has run out.',
  revertNotExpired: 'This recovery has not expired yet, so it cannot be cleared.',
  revertNoRecovery: 'There is no recovery in flight on this account. Reload the page.',
  revertThreshold: 'Your account refused that number of guardians. Reload the page and look at the guardians again.',
  revertProposalExpired: 'This proposal expired before it was completed. Propose it again.',
  revertProposalClosed: 'This proposal is no longer open. Reload the page.',
  revertAlreadyProposed: 'This change is already proposed. Reload the page.',
  revertSpendingLimit: 'Your account refused this because it goes past a spending limit.',
  revertSession: 'Your account refused this change to a session.',
  provingCancelled: 'You stopped the sign-in before it finished. Nothing was changed; sign in again whenever you like.',
  provingTimedOut:
    'Verifying your sign-in in this browser took too long and was stopped. Sign in again; it works best on a computer with free memory.',
  provingOutOfMemory:
    'This device ran out of memory while verifying your sign-in, so it stopped. This device was not added to your account. Close other tabs and apps and sign in again, or sign in on a computer.',
  provingSignInStale:
    'Your account changed after you started this sign-in, so this sign-in can no longer be used. This device was not added to your account. Sign in again.',
  provingFailed:
    'Kamui could not verify your sign-in in this browser. Sign in again; it works best on a computer with free memory.',
  provingTokenTooShort: 'Your sign-in would expire before Kamui could verify it. Sign in again.',
  provingNeedsDesktop:
    'Signing in on a new device works in a recent Chrome, Edge, Firefox or Safari on a computer with at least 8 GB of memory. Open this page there, or sign in with a passkey you already added.',
  provingNotSetUp: 'This site cannot add new devices right now: it is not set up to verify sign-ins. Tell the site.',
  passkeyCancelled: 'You cancelled, or the passkey prompt timed out. Try again when you are ready.',
  passkeyInterrupted: 'The passkey prompt was interrupted. Try again.',
  passkeyAlreadyRegistered: 'This passkey is already registered on this device for your account. Nothing was added.',
  passkeyNotAllowedHere:
    'This browser does not allow passkeys for this site from here. Open Kamui in its own tab and try again.',
  passkeyUnsupported:
    'This browser or device cannot make the kind of passkey Kamui needs. Try another device or a security key, or a password manager that syncs passkeys.',
  storageFull:
    "This browser has no room left to store Kamui's data. Free some storage, or allow site data for this site, and try again.",
  deviceFailed: 'Your device or security key failed without saying why. Try again.',
  accountRefusedTransaction:
    'Your account refused this transaction, so nothing changed. If another device changed your account meanwhile, reload the page and try again.',
  serviceRefused: "Kamui's service refused this request. Reload the page and try again.",
  cannotPayForThis: 'This page asked Kamui to pay for something it cannot.',
  refusedToSend: "Kamui's service refused to send this.",
  addingTooLong:
    "Kamui's service is taking too long to add this device. It may still complete: wait a few minutes, then reload the page before signing in again.",
  addingUnreachable:
    "Kamui's service could not be reached. Adding this device may still complete: wait a few minutes, then reload the page before signing in again.",
  unreadableAnswer: "Kamui's service answered in a way this page could not read.",
  addingSilent:
    "Kamui's service did not answer. Adding this device may still complete: wait a few minutes, then reload the page before signing in again.",
  couldNotAddDevice: "Kamui's service could not add this device.",
  pepperAlternative: 'If you have a recovery file, choose it on the sign-in page and sign in again.',
  pepperUnreadable: "Kamui's account lookup answered in a way this page could not read.",
  pepperTimeout: "Kamui's account lookup did not answer in time. Nothing was changed. Sign in again.",
  pepperRateLimited:
    "Too many sign-ins reached Kamui's account lookup in a short time. Wait a minute and sign in again.",
  pepperDown: "Kamui's account lookup is not answering.",
  pepperRefused: "Kamui's account lookup refused this sign-in. Sign in again.",
  proverOwnersChanged: 'Your account changed while this device was being added. Start a fresh sign-in.',
  proverMismatch: 'This sign-in does not match the account Kamui expected. Reload the page and sign in again.',
  proverNoProfile: 'This site cannot verify sign-ins for this network.',
  proverProvider: 'Kamui cannot verify sign-ins from this account provider right now. Try again later.',
  proverFailed:
    'Kamui could not verify your sign-in in this browser. Start a fresh sign-in; if it happens again, use a computer with enough free memory.',
  loginCancelledAt: (who: string) => `You cancelled the sign-in at ${who}. Nothing was changed.`,
  loginIssuerFailed: (who: string) =>
    `${who} could not complete the sign-in. Try again; if it keeps happening, try another account.`,
  loginStateMismatch:
    'This sign-in answer does not match the sign-in started on this device. Start again from this page.',
  loginUnreadable: 'The sign-in service answered with something Kamui could not read. Try again.',
  loginNotListedYet:
    'Kamui sent the request to add this device, but your account does not list it yet. Wait a minute and reload the page; if this device is still not signed in, sign in again.',
  recoveryFileNotYours:
    'This recovery file does not belong to the account you signed in with. Nothing was changed. Start again with the right file, or without one.',
  loginIncomplete: 'The sign-in could not be completed. Start again from this page.',
  siteAdvice: 'Go back to the site and try again; if it keeps happening, the site has a bug.',
  requestNotHttps:
    'The site asked Kamui to answer at an address that is not https, which Kamui never does. Tell the site; nothing was approved.',
  requestNoSender:
    'Kamui cannot tell which site sent this request. Start again from the site itself, not from a bookmark or a pasted link. If it happens again, a privacy extension or a browser setting may be hiding the site: allow it for this site, or use another browser. If that does not help, tell the site: its referrer policy may be the cause.',
  requestWrongSender:
    'This request was not sent by the site it names, so Kamui refused it. Go back to the site and try again.',
  requestTooManyCalls: (calls: string) =>
    `The site asked for more than ${calls} calls in one transaction, which Kamui does not approve. Tell the site.`,
  requestBadMessage: 'The site asked for a kind of signature Kamui does not make. Tell the site; nothing was signed.',
  requestMessageTooLarge:
    'The message the site asked you to sign is too large for Kamui to show you, so Kamui will not sign it.',
  requestVersion:
    'This site uses a version of Kamui this page does not understand. The site has to update; nothing was approved.',
  popupBlocked: 'The browser blocked the Kamui window. Allow popups for this site and try again.',
  youCancelled: 'You cancelled. Nothing was changed.',
  requestUnreadable: 'The request this site sent could not be read, so nothing was approved.',
  signerNoUserVerification:
    'The passkey did not confirm it was you (no PIN, fingerprint or face check). Try again and complete the check.',
  signerOtherSite:
    'This passkey answered for another site, so Kamui cannot use its signature here. Open Kamui in its own tab and try again.',
  signerOtherPasskey:
    'Your device answered with a different passkey than the one it signs with here. Choose the passkey for this account.',
  signerNoPasskey: 'This browser did not return a passkey. Try again, or use another browser.',
  signerAlgorithm:
    'This device made a kind of passkey Kamui cannot use. Try another device or a security key, or a password manager that syncs passkeys.',
  signerOtherAccount:
    'Your wallet has another account selected than the one that started this. Select it again and retry.',
  signerUnsupported:
    'Your wallet signed in a way Kamui cannot use. An account with a guardian, a hardware signer or several signers is not supported.',
  signerNoSignature: 'Your wallet returned no signature. Try again.',
  signerMismatch:
    "The wallet's signature did not match its account. Check which account is selected in the wallet and try again.",
  signerFailed: 'The signature did not check out. Try again.',
  storageUnavailable:
    'This browser does not let Kamui keep anything for this site, so it cannot sign you in here. Allow site data for this site, or open Kamui outside a private window, then reload the page.',
  storageBroken:
    "This browser's storage for Kamui is not working right now: a private window, or a browser low on space, can do that. Open Kamui in a regular window, or free some space, then reload the page.",
  configUnreachable:
    'Kamui could not reach its own site to load its settings. Check your connection, then reload the page.',
  configFailed:
    "Kamui could not load this site's settings, so nothing can be shown. Reload the page; if it keeps happening, the site is down.",
  relaySilent:
    "Kamui's service did not answer. The recovery request may still be on its way; this page keeps the new key and checks the account.",
  relayNotSent: 'The recovery was not sent.',
  relayRefused: "The recovery was not sent: Kamui's service refused it.",
  registryUnreachable:
    'Kamui could not reach its list of your sessions. The session itself is unaffected. Reload the page to try again.',
  couldNotFinishDetails: 'Kamui could not finish this. Try again; if it keeps happening, the details below say why.',
  nodeBusy: "Starknet's node is busy right now (too many requests). Wait a moment and try again.",
  contractNotFound: 'That account does not exist on this network.',
  starknetRefusedCall:
    'Starknet refused this call. If you changed your account from another device, reload the page and try again.',
  starknetUnreachable: 'Could not reach Starknet right now. Try again in a moment.',
  browserProblem: (name: string) => `The browser reported a problem (${name}). Reload the page and try again.`,
  walletCancelled: 'You cancelled in your wallet. Nothing was changed.',
  acceptedButRefused:
    'Starknet accepted the transaction, but your account refused the change, so nothing changed. If another device changed your account meanwhile, reload the page and try again.',
  verifierFilesFailed:
    'The browser could not load the files Kamui needs to verify your sign-in. Reload the page and try again.',
  serviceUnreachable: 'Kamui could not reach its service. Check your connection and try again.',
  couldNotFinish: 'Kamui could not finish this.',
  problemExpired: 'The session the site asked for has already expired. The site must ask again with a later end time.',
  problemNoCalls: 'The site asked for a session with no transactions in it.',
  problemNegativeFee: 'The site asked for a fee cap below zero.',
  problemEmptyKey: 'The site sent an empty session key.',
  problemEmptyScope: 'The site did not say which contracts the session may call.',
  problemTooManyEntries: (count: string) => `The site asked for more than ${count} permissions in one session.`,
  problemForbiddenEntrypoint: (entrypoint: string) =>
    `The site asked to call '${entrypoint}', which a session may never do.`,
  problemSelfCall: 'The site asked for a session that acts on your account itself, which a session may never do.',
  problemNoLimit: (entrypoint: string, token: string) =>
    `The site set no spending limit for ${entrypoint} on the token ${token}. Kamui approves a token call only with a limit.`,
  problemUncovered: (entrypoint: string, token: string, notFungible: boolean) =>
    `The site asked to call '${entrypoint}' on ${token}${notFungible ? ', which is not a token Kamui can set a limit for' : ''}, without asking you each time. No spending limit protects you there. The site can ask you to approve it one transaction at a time instead.`,
  problemOutlives: (entrypoint: string, token: string) =>
    `The site asked to call '${entrypoint}' on ${token}, without asking you each time. It lets others spend your tokens, and what they do not spend at once stays allowed after the session ends. The site can ask you to approve it one transaction at a time instead.`,
  problemCouldNotCheckToken: (token: string) =>
    `Kamui could not check that ${token} is a token a spending limit works on. Reload this page to try again.`,
  problemUnknownPreset: (preset: string) =>
    `The site asked for a description reviewed by Kamui ("${preset}") that this site does not have. Nothing was approved; tell the site.`,
  problemPresetOrigin: (preset: string, origin: string) =>
    `The reviewed description "${preset}" the site asked for was not made for ${origin}. Nothing was approved; tell the site.`,
  problemRenewOtherSite: (origin: string) =>
    `This session was first approved for ${origin}, so only that site may renew it.`,

  // login.ts: the sign-in page and adding this device on return
  noBrowserProving:
    'Accounts cannot be created on this site yet. If you already have an account, sign in with your passkey, or recover it with a guardian. To create one, use a Kamui site that offers Google or Apple sign-in.',
  browserCannotProve: (services: string) =>
    `This browser cannot create a Kamui account or add itself to one with ${services}: that works in a recent Chrome, Edge, Firefox or Safari on a computer, and on some phones and tablets with enough memory. If you already have an account, use a passkey you added to it. A passkey saved in iCloud Keychain or Google Password Manager is on your phone too. To create an account, open this page on a computer.`,
  fileTooLarge: 'This is not a Kamui recovery file: it is too large.',
  fileNotRecoveryFile: (reason: string) => `This is not a Kamui recovery file (${reason}).`,
  fileOtherNetwork: 'This recovery file is for another network and cannot be used here.',
  fileOtherVersion: 'This recovery file is for another version of the Kamui account and cannot be used here.',
  fileOlderVersion: (services: string) =>
    `This recovery file is for an older version of the Kamui account, and ${services} sign-in to it is not available on this network. Sign in with a passkey added to that account, or recover with a guardian.`,
  moveFromSignedOut: 'The account to move from is no longer signed in on this device. Reload the page.',
  doesNotReplace: 'This account does not replace another one. Reload the page.',
  fileOtherIssuer: (service: string, issuer: string) =>
    `This recovery file is for a sign-in with ${service}, not with ${issuer}.`,
  anotherService: 'another service',
  fileOtherApplication: 'This recovery file was made for another application and cannot be used here.',
  passkeyNoAccount: 'This passkey is not attached to a Kamui account.',
  passkeyOtherSite: 'This passkey was made for another site.',
  passkeyAccountNotDeployed: 'The account this passkey names is not deployed on this network.',
  passkeyAccountOtherVersion: 'The account this passkey names runs another version of Kamui and cannot be used here.',
  passkeyNotOwnerSignIn: (services: string) =>
    `This passkey is not an owner of the account it names. It may have been removed; sign in with ${services} to add a key for this device instead.`,
  passkeyNotOwnerNoSignIn:
    'This passkey is not an owner of the account it names. It may have been removed; use another passkey added to your account, or recover with your guardians.',
  alreadySignedInOtherTab: 'This device was already signed in from another tab. Nothing was changed.',
  signedInWithPasskey: 'Signed in with your passkey. No session was ended.',
  earlierSignInFinished:
    'An earlier sign-in on this device had finished after all: this device is signed in. Every session on your account ended when it was added.',
  signInInterrupted: (services: string) =>
    `A sign-in on this device was interrupted before it finished. Nothing was added to your account; continue with ${services} to finish it.`,
  closedWhileProving:
    'This page was closed while it was verifying your sign-in, most likely because the device ran out of memory. Close other tabs and apps and sign in again, or sign in on a computer.',
  closedWhileProvingNotAdded:
    'This page was closed while it was verifying your sign-in, most likely because the device ran out of memory. This device was not added to your account. Close other tabs and apps and sign in again, or sign in on a computer.',
  earlierMoveFinished:
    'An earlier sign-in on this device had finished after all: your new account exists, and this device is one of its owners. Next: move your funds to it.',
  earlierPreviousFinished:
    'An earlier sign-in on this device had finished after all: this device is signed in to your previous account too, and its funds can be moved from here.',
  signIn: 'Sign in',
  pendingConnect: (origin: string) => `${origin} wants to connect. Sign in first.`,
  pendingExecute: (origin: string) => `${origin} asks you to approve a transaction. Sign in first.`,
  pendingSign: (origin: string) => `${origin} asks you to sign a message. Sign in first.`,
  recoveryFileOptional: 'Recovery file (optional)',
  recoveryFileFor: (account: string) =>
    `Recovery file for the account ${account}. Your account will be taken from this file, and Kamui's account lookup will not be asked.`,
  continueToCreate: (services: string) =>
    `Continue with ${services} to create your account, or to add this device to the account you already have.`,
  continueWithGoogle: 'Continue with Google',
  continueWithApple: 'Continue with Apple',
  continueWithDiscord: 'Continue with Discord',
  continueWithFacebook: 'Continue with Facebook',
  continueWithTwitch: 'Continue with Twitch',
  firstSignInNote:
    'The first sign-in on a device takes a few minutes and ends every session your sites have, on every device. It needs a recent browser, with 8 GB of memory recommended.',
  firstSignInNotePhone:
    'The first sign-in on a device takes a few minutes and ends every session your sites have, on every device. This device does work that uses much of its memory for about one to three minutes: close other tabs and apps first. If it runs short of memory, the page closes and you sign in again.',
  storageCanDisappear:
    "Browser storage can disappear. If this browser loses this device's key (Safari after inactivity, a private window, clearing website data), you sign in again; a recovery file does not bring the key back.",
  alreadyHaveAccount: 'Already have an account?',
  passkeyFastPath:
    'A passkey you added to your account on another device signs you in here at once. Nothing is verified for minutes, and no session is ended.',
  usePasskey: 'Use a passkey',
  measureHeading: 'Measure the login proof (Sepolia test)',
  measureNote:
    'For testing on this network only. Sign in with an account that already exists on Sepolia: this browser makes the login proof, shows how long it took, and stops. Nothing is sent to Starknet and this device is not added to the account.',
  measureWithGoogle: 'Measure with Google',
  measureWithDiscord: 'Measure with Discord',
  moreWaysToSignIn: 'More ways to sign in',
  recoverWithGuardian: 'Recover with a guardian',
  lostKeyAndPasskeys: "Lost this device's key and your passkeys?",
  guardiansCanHelp:
    'If your account has guardians (a Starknet or Ethereum wallet you named), they can give this device a new key. A recovery takes seven days, and an owner who still has access can stop it.',
  guardianRecoveryInProgress: (account: string) =>
    `A guardian recovery of the account ${account} is in progress from this device.`,
  continueGuardianRecovery: 'Continue the guardian recovery',
  haveRecoveryFile: 'Have a recovery file?',
  chooseRecoveryFile: (services: string) =>
    `Choose it here, then continue with ${services} as usual. The file tells Kamui which account is yours when its account lookup cannot be reached; it is not a key and does not sign you in by itself.`,
  stepFinding: 'Finding your account',
  stepFindingNormal: 'usually seconds',
  stepCreating: 'Creating your account on Starknet',
  stepCreatingNormal: 'usually a minute or two, never more than 20',
  stepVerifying: 'Verifying your sign-in in this browser',
  stepVerifyingNormal: 'usually a few minutes on a desktop computer, never more than 20',
  stepVerifyingNormalPhone: 'usually about one to three minutes on a phone or tablet, never more than 20',
  stepAdding: 'Adding this device to your account',
  stepAddingNormal: 'usually a minute or two, never more than 20',
  statusLookingUp: 'Looking up your account…',
  statusChecking: 'Checking your account on Starknet…',
  statusDeploying: 'Deploying your account…',
  statusSubmitting: 'Submitting your proof…',
  signingIn: 'Signing in',
  signInStepsLabel: 'Sign-in steps',
  stepRunning: (step: string, elapsed: string, normal: string) => `${step}: ${elapsed} so far; ${normal}.`,
  stepSkipped: (step: string) => `${step}: not needed, your account already exists.`,
  stepDone: (step: string) => `${step}: done.`,
  signingInStep: (step: string, of: string) => `Signing in (step ${step} of ${of})`,
  signingInTitle: (step: string, of: string) => `Kamui: signing in, step ${step} of ${of}`,
  keepPageOpen: 'Keep this page open. Signing in on a new device takes a few minutes the first time.',
  keepPageOpenPhone:
    'Keep this page open and the screen on, and do not switch to another app. Verifying your sign-in takes about one to three minutes on a phone or tablet.',
  runningElsewhere: 'A sign-in is running in another tab of this browser. Let it finish there, then reload this page.',
  tryAgain: 'Try again',
  newAccountQuestion: (service: string | undefined, previous: string, next: string) =>
    `The last time you signed in here with this ${service ?? 'this'} account, it opened your Kamui account ${previous}. This time the sign-in leads to ${next}, where there is no account yet. Continuing creates a new, empty account; nothing moves from ${previous}.`,
  createNewAccount: 'Create a new account',
  nothingCreated: 'Nothing was created.',
  uncheckedNoAccount: 'Kamui could not check on Starknet which Kamui account this sign-in opens. Nothing was created.',
  uncheckedStopped: 'Nothing was created. Sign in again in a moment.',
  uncheckedBack: (account: string) =>
    `To get back to ${account}, sign in with a passkey of that account, or start again and choose its recovery file.`,
  uncheckedAccount: (account: string) =>
    `Kamui could not check on Starknet whether this sign-in opens your account ${account}, the one it opened here last time, or creates a new one. Nothing was created.`,
  yesSignInHere: 'Yes, sign in here',
  signInOtherVersion: 'This sign-in is for another version of the Kamui account and cannot be used here.',
  accountOlderVersion: (services: string) =>
    `Your account runs an older version of Kamui, and ${services} sign-in to it is not available on this network yet. Nothing was changed. Sign in with a passkey added to your account, or recover with a guardian.`,
  previousWrongAccount: (account: string) =>
    `This sign-in opened ${account}, not the account this one replaces. This device's key was added to it; nothing else changed. Reload the page.`,
  signedInPrevious:
    'Signed in to your previous account too; this device is one of its owners. Its funds can now be moved from this page.',
  signInNotStartedHere: 'This sign-in was not started here. Please start again.',
  noSignInAnswer: 'No sign-in answer was found.',
  recoveryFileGone: 'The recovery file you chose is no longer here. Please start again.',
  measureNeedsAccount:
    'Measuring needs an account that already exists on Sepolia. Sign in on a computer first to create it. Nothing was changed.',
  measureAlreadyOwner: 'This device is already an owner of the account, so no proof was made. Nothing was changed.',
  proofMeasured: 'Proof measured',
  proofMeasuredIn: (seconds: string) =>
    `This browser made the login proof in ${seconds} seconds. Nothing was sent to Starknet, and this device was not added to your account.`,
  backToSignIn: 'Back to sign in',
  cancelSignIn: 'Cancel the sign-in',
  doneMoveExisted:
    'Signed in to your new account; this device was added to its owners, and every session on it has ended. Next: move your funds to it.',
  doneMoveNew: 'Your new account is ready, and this device is its owner. Next: move your funds to it.',
  doneExisted: 'Signed in. This device was added to your account; every session on it has ended.',
  doneNew: 'Your account is ready, and this device is signed in.',

  // home.ts: the account page
  returnWithoutKeyNoProving: (services: string) =>
    `getting back in needs a passkey added to the account, or guardian recovery (${services} sign-in is not available on this network yet)`,
  returnWithoutKey: 'signing in again means verifying your sign-in again, which takes a few minutes',
  accountChangesUnpaid:
    'Kamui is not paying the fees of changes to your account on this network for now, so adding a passkey, a wallet or a guardian, removing an owner and revoking a session are refused. Your account and its sessions keep working.',
  registryFull:
    "Kamui's list of your sessions is full. A session approved on this device is shown here but not on your other devices. Revoke the sessions you no longer use.",
  sessionsHeading: (count: string) => `Sessions (${count})`,
  sessionsNote:
    'A session lets a site act for your account within limits, without asking you each time. The limits shown here are read from your account. The site names are what Kamui recorded when you approved each session.',
  registryUnavailable:
    'Kamui could not load its list of your sessions, so some may be missing here. They keep working until they expire or are revoked. "Revoke all sessions" ends every one of them, listed or not.',
  noSessions: 'No site has a session on your account.',
  calledItself: (name: string) => `It called itself "${name}".`,
  reviewedByKamui: (name: string) => `Reviewed by Kamui: ${name}.`,
  scopeUnknownEntries: (permissions: string, known: string) =>
    `Your account holds ${permissions} for this session, and Kamui knows ${known} of them. It may be able to call more than is shown. Revoke it if you do not recognise it.`,
  unlimitedToken: 'This session can spend any amount of this token: ',
  revoke: 'Revoke',
  revokeQuestion: (origin: string) => `Revoke the session for ${origin}? The site will have to ask you again.`,
  yesRevoke: 'Yes, revoke',
  revokingSession: 'Revoking the session…',
  revokeAll: 'Revoke all sessions',
  revokeAllQuestion: 'Revoke every session on your account? Each site will have to ask you again.',
  yesRevokeAll: 'Yes, revoke all',
  revokingAll: 'Revoking every session…',
  walletsHeading: 'Wallets',
  noWalletExtension:
    'No wallet extension was found in this browser. A Starknet wallet (Ready, Braavos) or an Ethereum wallet (MetaMask, Rabby) installed here can be added as an owner of your account.',
  walletIsOwner:
    'A wallet you add is an owner: it can approve sessions, sign for your account and remove other owners. Adding one ends every session on your account.',
  ownersFullWallet: (count: string) =>
    `Your account has ${count} owners, the most it can hold. Remove one before adding a wallet.`,
  addStarknetWallet: (wallet: string) => `Add ${wallet} (Starknet wallet)`,
  addWalletQuestion: (wallet: string) =>
    `Add ${wallet} as an owner of your account? It will ask you to sign once. Every session on your account will end.`,
  yesAddIt: 'Yes, add it',
  walletAccepts: (wallet: string) => `${wallet} accepts ownership…`,
  addingWallet: 'Adding the wallet to your account…',
  walletAdded: (wallet: string) => `${wallet} added as an owner of your account.`,
  ethereumLookupFailed: 'Could not check Ethereum wallet support. Reload this page to try again.',
  ethereumUnavailable:
    'This account has no EIP-191 verifier. To add an Ethereum wallet as an owner or guardian in the keychain, move to a new Kamui account with EIP-191 support.',
  addEthereumWallet: 'Add an Ethereum wallet',
  addEthereumQuestion:
    'Add your Ethereum wallet as an owner of your account? It will ask you to sign a message once. Every session on your account will end.',
  ethereumAccepts: 'The Ethereum wallet accepts ownership…',
  ethereumAdded: 'Ethereum wallet added as an owner of your account.',
  guardiansHeading: 'Guardians',
  proposingGuardian: 'Proposing the guardian…',
  guardianProposed: 'Guardian proposed. Come back in 48 hours to finish adding it.',
  guardiansExplained: (days: string) =>
    `Guardians can recover this account together if you lose every owner: when enough of them approve, a new owner is added after ${days} days, unless you cancel. A guardian never signs for your account. Adding one takes 48 hours.`,
  cancelRecovery: 'Cancel this recovery',
  yesCancelIt: 'Yes, cancel it',
  cancellingRecovery: 'Cancelling the recovery…',
  recoveryCancelled: 'Recovery cancelled.',
  noGuardians: 'Your account has no guardians.',
  columnKey: 'Key',
  columnWeight: 'Weight',
  remove: 'Remove',
  removeGuardianQuestion: (kind: string) => `Remove this ${kind} as a guardian?`,
  removalAlreadyProposed: (kind: string) => `The removal of this ${kind} is already proposed.`,
  removalLowersCounted: (lower: string, left: string) =>
    `Without it your other guardians could not reach the number who must approve, so this also proposes to require ${lower} of the ${left} left, which takes 48 hours. Come back then and finish both together: with only the first one done, this guardian could start a recovery with fewer approvals.`,
  removalLowersWeighted: (lower: string) =>
    `Without it your other guardians could not reach the number who must approve, so this also proposes to require a total weight of ${lower}, which takes 48 hours. Come back then and finish both together: with only the first one done, this guardian could start a recovery with fewer approvals.`,
  removalTakes24: 'The removal takes 24 hours.',
  removalLastGuardian:
    'It is your last one, so the removal takes 48 hours. After that no guardian can recover your account.',
  yesRemoveIt: 'Yes, remove it',
  proposingRemoval: 'Proposing the removal…',
  removalProposed: 'Removal proposed. Come back in 24 hours to finish it.',
  removalProposed48: 'Removal proposed. Come back in 48 hours to finish it.',
  thresholdCounted: (threshold: string, guardians: string) => `${threshold} of ${guardians} must approve a recovery.`,
  thresholdWeighted: (threshold: string, total: string) =>
    `Your guardians do not all count the same: a recovery needs approvals whose weights add up to ${threshold}, out of ${total} for all of them. This page changes the threshold only when every guardian has weight 1.`,
  requireThreshold: (threshold: string, of: string) => `Require ${threshold} of ${of}`,
  requireThresholdQuestion: (threshold: string, of: string) =>
    `Require ${threshold} of ${of} guardians to approve a recovery? The change takes 48 hours and cancels any recovery in flight.`,
  yesChangeIt: 'Yes, change it',
  proposingThreshold: 'Proposing the threshold…',
  changeProposed: 'Change proposed. Come back in 48 hours to finish it.',
  pendingAdd: (label: string) => `Adding ${label} as a guardian`,
  pendingRemove: (label: string) => `Removing ${label}`,
  pendingThreshold: (label: string) => `Requiring ${label}`,
  finishChange: (what: string) => `Finish: ${what}`,
  finishAdd: (label: string) => `adding ${label} as a guardian`,
  finishRemove: (label: string) => `removing ${label}`,
  finishThreshold: (label: string) => `requiring ${label}`,
  completingChange: 'Completing the change…',
  changeCompleted: 'Change completed.',
  pendingProposed: (what: string, when: string) => `${what} is proposed; it can be completed ${when}.`,
  finishRemoveAndLower: (label: string, threshold: string) =>
    `Finish: removing ${label} and requiring ${threshold} to recover`,
  completingBoth: 'Completing both changes…',
  bothCompleted: 'Both changes completed.',
  removalWaitsCounted: (label: string, count: number, n: string) =>
    `Removing ${label} is proposed. It can be completed once a recovery needs no more than ${n} ${count === 1 ? 'guardian' : 'guardians'}: change that first.`,
  removalWaitsWeighted: (label: string, weight: string) =>
    `Removing ${label} is proposed. It can be completed once a recovery needs no more than ${weight} in total weight: change that first.`,
  walletLabel: (wallet: string) => `${wallet} (Starknet wallet)`,
  addGuardianButton: (label: string) => `Add ${label} as a guardian`,
  addGuardianQuestion: (label: string) =>
    `Add ${label} as a guardian? It signs one message now to show it can approve a recovery, and will be able to recover your account together with the other guardians, after 48 hours. It does not sign for your account.`,
  walletSharesAccount: (wallet: string) => `${wallet} shares its account…`,
  addEthereumGuardian: 'Add an Ethereum wallet as a guardian',
  addEthereumGuardianQuestion:
    'Add your Ethereum wallet as a guardian? It signs one message now so its key is known, and can then recover your account together with the other guardians, after 48 hours.',
  ethereumRevealsKey: 'The Ethereum wallet reveals its key…',
  noEthereumWallet: 'No Ethereum wallet was found.',
  thisPasskey: 'this passkey',
  thisDevice: 'this device',
  protectHeading: 'Protect this account',
  doneMark: 'Done: ',
  checkPasskeyDone:
    'A passkey is an owner of this account. It signs you in on another device, and a lost browser key does not lock you out.',
  checkPasskeyTodo:
    'Add a passkey, so a cleared or lost browser does not lock you out. A passkey your password manager syncs, such as iCloud Keychain or Google Password Manager, also signs you in on your phone.',
  addPasskey: 'Add a passkey',
  checkGuardiansDone: (guardians: string) => `${guardians} can recover this account if you lose every owner.`,
  checkGuardiansTodo:
    'Name a guardian: a wallet, or someone you trust, that can get you back in if you lose every owner.',
  addGuardian: 'Add a guardian',
  checkFileDone: (time: string) => `Recovery file marked as saved on ${time}.`,
  checkFileTodo: 'Download the recovery file and keep it outside the browser.',
  downloadRecoveryFile: 'Download recovery file',
  allDone: 'All done.',
  someDone: (done: string, of: string) => `${done} of ${of} done.`,
  recoveryFileHeading: 'Recovery file',
  noRecoveryFile: (services: string) =>
    `You signed in with a passkey, so this device holds no recovery file. The file is made at a ${services} sign-in; download it from a device that signed in that way.`,
  keepFileOutside:
    'Keep this file outside the browser. Browser storage can be cleared, including by Safari after inactivity. Losing this device’s key requires another sign-in, which ends every session; a lost key may remain in the device list until you remove it.',
  keepACopy:
    "Keep a copy. Together with your sign-in, it lets you reach your account even if Kamui's own account lookup is ever lost: choose the file on the sign-in page. Anyone who has the file can see which account is yours, but cannot use it.",
  savedACopy: 'I saved a copy outside the browser',
  fileMarkedSaved: 'Recovery file marked as saved.',
  fileChangedElsewhere:
    'The account changed in another tab. Reload this page before marking the recovery file as saved.',
  previousAccountWarning: (account: string) =>
    `This device is also signed in to the account this one replaces, ${account}; signing out forgets that key here too, and you can sign in to it again from this page.`,
  readingAccount: 'Reading your account…',
  waitingForStarknet: 'Waiting for Starknet…',
  thisDevicesKey: "this device's key",
  thisKind: (kind: string) => `this ${kind}`,
  removeOwnerQuestion: (what: string) => `Remove ${what} from your account? Every session on your account will end.`,
  removingOwner: 'Removing the owner…',
  recoveredNote: (time: string, count: number, n: string) =>
    `This device got into your account through a guardian recovery (${time}). ${count === 1 ? 'The owner from before is' : `The ${n} owners from before are`} still listed and can still sign for your account: remove the ones you no longer hold.`,
  dismissStillHold: 'Dismiss, I still hold them',
  yourAccount: 'Your account',
  rowAddress: 'Address',
  ownersHeading: (count: string, max: string) => `Owners (${count} of ${max})`,
  ownersNote:
    'Each device you sign in on has its own key. A passkey or a wallet you add is an owner too. Removing any owner ends every session on your account.',
  protectWithPasskey: 'Protect this account with a passkey',
  deviceKeyInBrowser: (returning: string) =>
    `This device signs with a key kept in this browser. Clearing site data loses it, and ${returning}. A passkey lives on this device, a security key, your phone or in your password manager, often syncs with your other devices, and signs you in there without the wait. Replacing the key ends every session on your account.`,
  replaceWithPasskey: "Replace this device's key with a passkey",
  replaceQuestion:
    "Replace this device's key with a passkey? The key in this browser stops being an owner, and every session on your account will end.",
  yesUsePasskey: 'Yes, use a passkey',
  addPasskeyKeepKey: "Add a passkey and keep this device's key",
  addPasskeyQuestion: 'Add a passkey to your account? Every session on your account will end.',
  yesAddPasskey: 'Yes, add a passkey',
  passkeyLivesOn:
    'A passkey lives on this device, a security key, your phone or in your password manager, and signs you in on another device at once. Adding one ends every session on your account.',
  keyOnlyOthers: (services: string) =>
    `${services} sign-in is not available on this network yet: to sign in here again, use a passkey added to this account, or ask your guardians for recovery. Another device that is still signed in keeps working.`,
  keyOnlyAlone: (services: string) =>
    `This key is your account's only owner, and ${services} sign-in is not available on this network yet: without it, only guardian recovery gets you back in. Add a passkey first.`,
  fileDeletedToo: 'The recovery file stored on this device is deleted too; download it first if you have no copy.',
  signOut: 'Sign out',
  signOutPasskeyNote:
    'Signing out forgets your account on this device. The passkey stays where it was made and stays an owner of your account.',
  signOutKeyNote:
    "Signing out forgets this device's key here. The key stays an owner of your account on Starknet until you remove it from a device that is still signed in.",
  signOutPasskeyQuestion:
    'Sign out on this device? Kamui forgets your account here; the passkey stays where it was made and stays an owner of your account, and can be removed from the owners list on a device that is still signed in.',
  signOutKeyQuestion:
    "Sign out on this device? Kamui forgets this device's key here; the key stays an owner of your account until you remove it from another device.",
  yesSignOut: 'Yes, sign out',

  // home-controller.ts: what an account-page action says when it is done
  sessionRevoked: (origin: string) => `Session for ${origin} revoked.`,
  revocationNotShown: 'The revocation was sent but the account still shows the session.',
  walletNotShown:
    'The wallet was sent but the account does not show it. If another device changed your account meanwhile, try again.',
  allSessionsRevoked: 'Every session on your account revoked.',
  ownerRemoved: 'Owner removed. Every session on your account has ended.',
  walletIsGuardian:
    'This wallet is a guardian of your account. A guardian cannot also be an owner: choose another wallet.',
  candidateAlreadyGuardian: (label: string) => `This ${label} is already a guardian.`,
  candidateIsOwner: (label: string) =>
    `This ${label} is an owner of your account. An owner cannot also be a guardian: choose another wallet.`,

  // approval-controller.ts
  sessionNotShown: 'The session was sent but the account does not show it.',
  signatureNotAccepted: "Your account does not accept this device's signature. Sign in again and retry.",

  // owner.ts
  passkeyRemovedSignIn: 'This passkey is no longer an owner of your account. Sign in again.',

  // vault.ts
  storageHint:
    "This browser has not promised to keep Kamui's data for this site. A private window drops it when it closes, and clearing site data removes it; either signs this device out until you sign in again.",

  // proving.ts: status lines while the browser proves (the thrown messages are matched by explain.ts)
  statusVerifying: 'Verifying your sign-in in this browser. Keep this page open…',
  statusPreparingSignIn: 'Preparing your sign-in in this browser…',
  statusPreparingProof: 'Preparing the browser proof…',
  statusLoadingVerifier: 'Loading the verifier (about 100 MB on first use)…',

  // token-calls.ts
  uncoveredUnreadable: (entrypoint: string) =>
    `Kamui could not check whether a spending limit protects you when this site calls '${entrypoint}'. Reload this page to check again.`,
  uncoveredCanMove: (entrypoint: string) =>
    `This site can move or hand over your tokens or NFTs with '${entrypoint}' without asking you again, and no spending limit applies to it.`,
  uncoveredOutlives: (entrypoint: string) =>
    `This site can let others spend your tokens with '${entrypoint}' without asking you again. What they do not spend at once stays allowed after the session ends.`,

  // wallets.ts: wallets as owners
  walletAlreadyOwner: 'This wallet is already an owner of your account.',
  walletGaveNoAccount: (wallet: string) => `${wallet} gave no account.`,
  walletOtherNetwork: (wallet: string) =>
    `${wallet} is on another network. Switch it to this account's network and try again.`,
  walletNoSingleKeyOwner: (wallet: string) =>
    `${wallet}'s account does not expose a single signing key, so it cannot be an owner. A wallet with a guardian or several signers is not supported.`,
  ethereumGaveNoAccount: 'The Ethereum wallet gave no account.',

  // passkey-registration.ts: adding a passkey
  passkeyAlreadyOwner: 'This passkey is already an owner of your account.',
  passkeyNotDiscoverable:
    'Your authenticator made a passkey that cannot sign you in on another device. Nothing was added. Try another authenticator, or a password manager that syncs passkeys.',
  passkeyAccepts: 'The passkey accepts ownership…',
  addingPasskeyRetiring: 'Adding the passkey and retiring this device key…',
  addingPasskey: 'Adding the passkey to your account…',
  passkeyReplacedKey: 'Done: this device now signs with the passkey, and its old key was removed from your account.',
  passkeyAdded: 'Passkey added to your account.',
  passkeyNotShown:
    'The passkey was sent but the account does not show it. If another device changed your account meanwhile, try again.',

  // eviction.ts: a sign-in that replaces an owner
  evictKeyOfAnotherDevice: 'the key of another device',
  evictPasskey: 'the passkey',
  evictStarknetWallet: 'the Starknet wallet',
  evictEthereumWallet: 'the Ethereum wallet',
  evictTheOwner: 'the owner',
  evictedOwner: (what: string, key: string) => `${what} ${key}`,
  evictionQuestion: (count: string, owner: string) =>
    `Your account already has ${count} owners, the most it can hold. Signing in here removes the oldest one, ${owner}, and ends every session on your account. Continue?`,
  evictionRefused:
    'Nothing was changed: this device was not added and no owner was removed. To make room, open Kamui on a device that is signed in, remove an owner you no longer use, then sign in here again.',
  ownersUnreadable:
    'Kamui could not read the owners of your account on Starknet, so it cannot tell whether signing in here would remove one of them. Nothing was changed.',
  ownersUnchecked: 'Nothing was changed: this device was not added. Sign in again when Starknet can be reached.',

  // approval.ts: the connect, execute and sign-message requests
  callsItself: (name: string) => `It calls itself "${name}". Trust the address above, not the name.`,
  checkTheSite: 'Check that this is the site you came from.',
  rowYourAccount: 'Your account',
  rowNetwork: 'Network',
  belowIsWhatWasAsked: 'Below is what the site asked for. None of it was approved.',
  earlierHandedBack: (at: string, until: string) =>
    `Your earlier transaction for this site (${at}) was signed and given back to the site, which may still send it until ${until}. If this request asks for the same thing, wait until then and reload this page: approving now could do it twice.`,
  earlierMayLandSession: (at: string, until: string) =>
    `Your earlier session approval for this site (${at}) was sent, but the window was closed before Starknet confirmed it, and it may still go through until ${until}. If this request asks for the same thing, wait until then and reload this page: approving now could do it twice.`,
  earlierMayLandTransaction: (at: string, until: string) =>
    `Your earlier transaction for this site (${at}) was sent, but the window was closed before Starknet confirmed it, and it may still go through until ${until}. If this request asks for the same thing, wait until then and reload this page: approving now could do it twice.`,
  earlierLostTransaction: (at: string) =>
    `Your earlier transaction for this site (${at}) went through, but the site may never have received Kamui's answer: the window was closed before it could be sent back. What it did is visible from the site.`,
  earlierSessionActive: (until: string) =>
    `That session is on your account until ${until}; it is listed on your account page, where you can revoke it.`,
  earlierCreatesSecond: 'Approving this request creates a second one.',
  earlierLostApproval: (at: string) =>
    `Your earlier approval for this site (${at}) went through, but the site may never have received Kamui's answer: the window was closed before it could be sent back.`,
  existingSessions: (sessions: string, until: string) =>
    `This site already has ${sessions} on your account, the latest ${until}. Approving creates another; they keep working until they expire or you revoke them from your account page.`,
  untilMoment: (time: string, relative: string) => `until ${time} (${relative})`,
  existingSessionCovers: (until: string) =>
    `This site already has a session on your account ${until}, and it already allows everything asked for here. Approving creates a second one; the first keeps working until it expires or you revoke it from your account page.`,
  existingSessionNotCovers: (until: string) =>
    `This site already has a session on your account ${until}, which does not allow everything asked for here. Approving creates a second one; the first keeps working until it expires or you revoke it from your account page.`,
  readingRequest: 'Reading the request…',
  approvingSession: 'Approving the session…',
  sessionRenewal: 'Session renewal',
  connectionRequest: 'Connection request',
  renewalAsks:
    'It asks to renew a session your account already has: permission to act for your account without asking you each time. Approving replaces that session with the limits below; its count of transactions and its spending periods start again.',
  sessionAsks:
    'It asks for a session: permission to act for your account without asking you each time, within these limits.',
  renewalUnchecked:
    'Kamui could not check which site this session was first approved for. Approve only if you came from the site above.',
  whatItMayCall: 'What it may call',
  reviewedPreset: (name: string) =>
    `Reviewed by Kamui: its maintainers checked what "${name}" may call. The names below come from that review; open one to see its address.`,
  presetOtherNetwork: (preset: string) =>
    `Kamui's review of "${preset}" does not cover this Starknet network. What follows is the site's own request.`,
  presetOverride: 'This site asked for more than Kamui reviewed for it. What follows is unverified.',
  limitsHeading: 'Limits',
  spendingLimitsHeading: 'Spending limits',
  sessionCanSign:
    'While the session lasts, this site can also sign messages as your account. It ends when it expires, when you add or remove a device, or when you revoke it.',
  willNotApprove: 'Kamui will not approve this request:',
  approve: 'Approve',
  deny: 'Deny',
  sendingTransaction: 'Sending the transaction…',
  signingTransaction: 'Signing the transaction…',
  transactionRequest: 'Transaction request',
  fullAuthority:
    'It asks you to approve one transaction from your account. This uses your full authority: no session limit or spending limit applies to it.',
  callOf: (call: string, of: string) => `Call ${call} of ${of}`,
  rowArguments: 'Arguments',
  none: 'none',
  sendsAmount: (amount: string, unidentified: boolean) =>
    `Sends ${amount}${unidentified ? ' of an unidentified token' : ''} out of your account.`,
  approvesAmount: (amount: string, unidentified: boolean) =>
    `Lets another address spend up to ${amount}${unidentified ? ' of an unidentified token' : ''} from your account.`,
  rowTo: 'To',
  rowSpender: 'Spender',
  rowAmount: 'Amount',
  amountSmallestUnit: (amount: string, raw: string) => `${amount} (${raw} in the smallest unit)`,
  willNotApproveTransaction:
    'Kamui will not approve this request. Device keys, sessions and limits can only be changed here in Kamui, never by a site.',
  handBackNote: (origin: string) =>
    `If you approve, Kamui signs this transaction and gives it back to ${origin}, which sends it and pays the network fee. It can go through once, exactly as shown, within 10 minutes.`,
  transactionSent: 'Transaction sent',
  transactionNoReference: (origin: string) =>
    `Your transaction went through on Starknet, but Kamui's service never handed over its reference, so Kamui cannot pass it to ${origin}. Go back to the site: what the transaction did is visible there.`,
  signatureRequest: 'Signature request',
  signMessageWarning:
    'It asks you to sign one message as your account. Nothing is sent to Starknet and no fee is paid, but a signature can commit you to what the message says. Sign only what you understand, for a site you trust.',
  whoMessageIsFor: 'Who the message is for',
  siteWrittenValues: 'These values are written by the site. Kamui cannot check them.',
  messageHeading: (type: string) => `Message (${type})`,
  columnField: 'Field',
  columnType: 'Type',
  columnValue: 'Value',
  messageHash: 'Message hash',
  messageHashNote: 'What your account signs, for the account and network named above.',
  rowHash: 'Hash',
  fullTypedData: 'Full typed data',
  willNotSign: 'Kamui will not sign this message:',
  requestTargetsAccount: (entrypoint: string) => `'${entrypoint}' targets your account itself`,
  requestOutsideExecution: 'it is a transaction written as a message (an outside execution)',
  requestNoNetwork: 'it does not name a network',
  requestOtherNetwork: "it is for another network than your account's",
  sign: 'Sign',
  signing: 'Signing…',

  // submissions.ts: a request sent at most once
  earlierUncheckable: 'Cannot check the earlier approval at an accepted block. Try again.',
  approvalChangedTryAgain: 'This approval changed in another window. Try again.',
  requestIntentMismatch:
    'This request matches an earlier approval ID but asks for different actions. Return to the site for a new request.',
  checkingEarlierAttempt: 'Checking whether the earlier attempt went through…',
  requestAlreadyDenied: 'This request was already denied. Return to the site for a new request.',
  requestChangedElsewhere: 'This request changed in another window. Return to the site for a new request.',
  approvalBeingSigned: 'This approval is being signed in another window. Try again after it finishes.',
  approvalChangedReturn: 'This approval changed in another window. Return to the site for a new request.',
  approveAgain:
    'When you are ready, press Approve again: Kamui first checks whether it went through, and never sends it twice.',
  savedApprovalMissing: 'The saved approval is missing its signed transaction.',
  serviceDidNotConfirmSession:
    "Kamui's service did not confirm that the session was sent, so it may or may not have gone through.",
  serviceDidNotConfirmTransaction:
    "Kamui's service did not confirm that the transaction was sent, so it may or may not have gone through.",
  waitingForNetwork: 'Waiting for the network…',
  receiptNotYet: 'The receipt does not yet show a successful accepted transaction.',
  starknetNotConfirmedSession: 'Starknet has not confirmed the session yet, so it may or may not have gone through.',
  starknetNotConfirmedTransaction:
    'Starknet has not confirmed the transaction yet, so it may or may not have gone through.',

  // migration.ts: moving to a new Kamui account
  moveHeading: 'Move to your new Kamui account',
  movePartsStay: 'Passkeys, guardians and sessions stay with the account they were added to and are not moved.',
  moveCreate:
    'Create your new account: continue with the same sign-in you used for this one. The key this device signs with becomes the first owner of the new account, and no session on this account ends.',
  moveCreateNoProving: (services: string) =>
    `Creating the new account needs a ${services} sign-in, which is not available on this network yet.`,
  moveSignInTakes: 'Signing in takes a few minutes the first time, as it did for this account.',
  moveFunds:
    'Move your funds: STRK, ETH and the other tokens Kamui lists, from this account to the new one, in one transaction that Kamui pays for.',
  moveProtect: 'Protect the new account: add a passkey and guardians to it again.',
  moveIntro:
    'Kamui accounts now run a newer version. This account keeps working as it is; moving gives you an account on the new version and brings your funds over, in three steps.',
  yesFinish: 'Yes, finish',
  accountChangedElsewhere: 'The account changed in another tab. Reload this page.',
  readingPreviousBalances: 'Reading the balances of your previous account…',
  previousNotHere: (account: string, funds: string) =>
    `This account replaces ${account}, which still holds ${funds}, but this device is not signed in to that account, so its funds cannot be moved from here yet.`,
  previousNeedsSignIn: (services: string) =>
    `Moving them needs a ${services} sign-in to the previous account, which is not available on this network yet. A device that is still signed in to it can move them.`,
  signInToPrevious:
    'Sign in to the previous account with the same sign-in you used for it. The key this device signs with is added to that account, this account stays signed in, and the funds can then be moved from this page.',
  columnInPrevious: 'In the previous account',
  couldNotBeRead: 'could not be read',
  finishWithoutMoving: 'Finish without moving',
  finishWithoutMovingQuestion: (funds: string, account: string) =>
    `Finish the move without moving ${funds}? They stay in ${account}, and this page then shows only the new account.`,
  fundsStillThere: (funds: string) => `Move your funds: ${funds} are still in the previous account.`,
  balancesUnreadable: 'Move your funds: some balances of the previous account could not be read yet.',
  fundsMoved: 'Your funds were moved to this account.',
  nothingToMove: 'Nothing to move: the previous account holds none of the tokens Kamui moves.',
  newAccountExists: 'Your new account exists, and this device is one of its owners.',
  protectBelow: 'Protect the new account: the list under "Protect this account" below.',
  replacesOlder: (account: string) => `This account replaces ${account}, which runs an older version of Kamui.`,
  previousAccount: 'Previous account',
  thisAccount: 'This account',
  tokenLeftWhereItIs: 'A token that could not be read is left where it is. Reload the page to try again.',
  moveOneTransaction:
    'Everything listed moves in one transaction from the previous account to this one. Kamui pays for it, and accepts only your own new account as the destination.',
  moveEverything: 'Move everything to the new account',
  moveQuestion: (funds: string, account: string) =>
    `Move ${funds} from ${account} to this account? Kamui pays for the transaction.`,
  yesMoveIt: 'Yes, move it',
  movingFunds: 'Moving your funds…',
  movedFunds: (funds: string) => `Moved ${funds} to this account.`,
  previousStays:
    'The previous account stays on Starknet with its owners, guardians and sessions, and the owner this device signed in with there stays an owner of it. Finishing only makes this page show your new account alone.',
  finishMoving: 'Finish moving',
  finishMovingQuestion:
    'Finish the move? This page then shows only the new account; the previous one stays on Starknet as it is.',
  listSeparator: ', ',

  // recovery-notice.ts, recovery-controller.ts: a pending recovery, shown and cancelled
  overrideRecoveryHeading: 'Someone is trying to recover this account',
  guardianRecoveryHeading: 'Your guardians are recovering this account',
  overrideRecoveryStarted: (started: string, service: string) =>
    `On ${started}, a sign-in with your ${service} account in another app was used to add a new device to this account.`,
  overrideRecoveryNotYou:
    'If this is not you, cancel it now. If you started one yourself, check that this time matches.',
  guardianRecoveryStarted: (started: string) => `On ${started} they approved a new owner.`,
  guardianRecoveryNotAsked: 'If you did not ask for this, cancel it now.',
  recoveryControlAnyMoment: 'It can get control at any moment.',
  recoveryControlIn: (left: string) => `It gets control in ${left}.`,
  recoveryControlUntil: (until: string) => `It can get control at any moment, until ${until}.`,
  recoveryControlUnless: (left: string, at: string) => `It gets control in ${left} (${at}) unless you cancel.`,
  recoveryStartedAgain: (service: string) =>
    `You cancelled one before. If you did not start this one either, stop using any app where you recently signed in with ${service}, and check your ${service} account for sign-ins you do not know.`,
  newDeviceNotAdded: 'The new device was not added. Your apps stay connected.',
  guardiansMayStartAnother:
    'They may be able to start another one right away. Remove a guardian you no longer trust: it takes 24 hours.',
  recoveryMayStartAgain:
    'Open this page again within seven days. It may be started again, and a new one also waits seven days.',
  recoveryNotStartedByYou: (service: string) =>
    `If you did not start it, stop using any app where you recently signed in with ${service}, and check your ${service} account for sign-ins you do not know.`,
  isPreviousAccount: (account: string) => `This is your previous account, ${account}.`,
  recoveryUnchecked: 'Kamui could not check whether someone is recovering this account.',
  previousRecoveryUnchecked: (account: string) =>
    `Kamui could not check whether someone is recovering your previous account, ${account}.`,
  checkingAgain: 'Checking…',
  seeDetails: 'See details',
  lookingItUp: 'Looking it up…',
  rowNewKey: 'New key',
  rowNewOwner: 'New owner',
  rowStarted: 'Started',
  rowGetsControl: 'Gets control',
  transactionNotFound: 'Kamui could not find it. Close and open Details to try again.',
  newKeyNotFound: 'Kamui could not find it.',
  ownersChangedHeading: 'The owners of this account changed',
  ownersChangedSinceCancel: (day: string) => `Since you cancelled a recovery on ${day}, an owner was added or removed.`,
  ownersChangedSince: (day: string) => `Since ${day}, an owner was added or removed.`,
  recoveryFinishedFirst: 'The recovery finished before it could be cancelled, and an owner was added.',
  checkOwnersBelow: 'Check the list below and remove any you do not know.',
  cancelUncertain:
    'Kamui could not confirm the cancellation, so it may or may not have gone through. Wait a minute, then press "Cancel this recovery" again: Kamui checks first.',
  cancelUnread:
    'The cancellation went through, but Kamui could not read your account again to check it. Reload this page in a minute.',

  // upgrades.ts: upgrading the account in place
  upgradeAvailable: 'A new version of Kamui is available',
  upgradeSameAccount: 'Your address, tokens and NFTs stay the same. There is nothing to move.',
  upgradeTakes:
    'The upgrade takes 48 hours. Until it is finished your account works as before, and any device signed in to it can cancel. Signing in on a new device, or adding or removing an owner, cancels it too.',
  upgradeExpired: 'Your last upgrade was not finished in time and has expired. You can start it again.',
  upgradeOwnersChanged:
    'Your last upgrade was cancelled because the owners of your account changed. You can start it again.',
  upgradeUnchecked:
    'Kamui could not check whether an upgrade of your account is waiting. Reload the page to try again.',
  startUpgrade: 'Start the upgrade',
  startUpgradeQuestion:
    'Start the upgrade to the new version? You can finish it in 48 hours, and any of your devices can cancel it until then.',
  yesStartIt: 'Yes, start it',
  startingUpgrade: 'Starting the upgrade…',
  upgradeStarted: 'Upgrade started. Come back in 48 hours to finish it.',
  upgradeWithdrawn: 'Kamui has withdrawn this version, so it cannot be finished now.',
  upgradeFinishNow: (until: string) => `It can be finished now, until ${until}.`,
  upgradeFinishLater: (when: string) => `It can be finished ${when}.`,
  upgradeReadyHeading: 'Your upgrade is ready',
  upgradeWaitingHeading: 'Your upgrade is waiting',
  upgradeStartedHere: 'You started an upgrade to the new version of Kamui from this device.',
  upgradeWaitingNote:
    'Your account works as before until the upgrade is finished. Any device signed in to it can cancel. Signing in on a new device, or adding or removing an owner, cancels it too.',
  upgradeStartedElsewhere:
    'An upgrade of your account is waiting, and as far as Kamui can tell this device did not start it.',
  upgradeVersionUnknown: 'It is to a version this site does not know.',
  upgradeNotYou:
    'If you did not start it on another device, cancel it now, then remove every owner you do not recognise.',
  cancelUpgrade: 'Cancel the upgrade',
  cancelUpgradeQuestion: 'Cancel the upgrade? Your account stays on the version it runs now.',
  cancellingUpgrade: 'Cancelling the upgrade…',
  upgradeCancelled: 'Upgrade cancelled. Your account stays on the version it runs now.',
  finishUpgrade: 'Finish the upgrade',
  finishingUpgrade: 'Finishing the upgrade…',
  upgradeFinished: 'Upgrade finished. Your account runs the new version of Kamui.',

  // guardians.ts: guardians and recoveries in flight
  guardianNumbered: (kind: string, n: string) => `${kind} (guardian ${n})`,
  thresholdLabelCounted: (n: string, of: string) => `${n} of ${of} to recover`,
  thresholdLabelWeighted: (n: string, total: string) => `a total weight of ${n} of ${total} to recover`,
  walletOnOtherNetwork: (wallet: string) => `${wallet} is on another network.`,
  walletNoSingleKeyGuardian: (wallet: string) =>
    `${wallet}'s account does not expose a single signing key, so it cannot be a guardian.`,
  walletCannotGuard: (wallet: string) =>
    `${wallet} did not sign with its account's one signing key, so it could not approve a recovery and cannot be a guardian. A wallet with a guardian (such as Argent Shield), a hardware signer or several signers is not supported.`,

  // recover-guardian.ts: recovering an account with its guardians
  accountAddress: 'Account address',
  recoverIntro:
    'If you lost every owner of your account, its guardians can give you a new one. Type the address of your account. If you invited a guardian with a link, it is in that message.',
  findGuardians: 'Find the guardians',
  notAnAddress: 'That is not a Starknet address.',
  readingTheAccount: 'Reading the account…',
  noAccountAtAddress: 'No account is deployed at that address on this network.',
  accountOtherVersion: 'That account runs another version of Kamui and cannot be recovered here.',
  lookingForGuardians: 'Looking for the guardians in this browser…',
  guardiansMustApprove: (guardians: string, threshold: string) => `${guardians}; ${threshold} must approve.`,
  guardianHere: (n: string, kind: string, label: string) => `Guardian ${n}: ${kind} (${label}, in this browser)`,
  guardianNotHere: (n: string, kind: string) => `Guardian ${n}: ${kind} (not in this browser)`,
  approveAndStart: 'Approve and start the recovery',
  back: 'Back',
  earlierRecoveryExpired:
    'An earlier recovery of this account was never completed and can no longer be. It has to be cleared before a new one can start.',
  clearIt: 'Clear it',
  recoveryInFlight: (when: string) =>
    `A recovery of this account is already in flight; it can be completed ${when}. Only the device that started it holds the new key.`,
  onlyPasskeyHere: 'On this site, only a passkey already added to the account can sign in.',
  signInInstead: (services: string) => `Sign in with ${services} instead if the account was made that way.`,
  noGuardiansToRecover: 'This account has no guardians, so it cannot be recovered this way.',
  recoveryTooSoon: (when: string) =>
    `A recovery of this account was started less than 12 hours ago, and the account refuses another until then. Your guardians can approve one ${when}.`,
  makingKey: 'Making a key for this device…',
  guardianApproves: (label: string) => `${label} approves…`,
  startingRecovery: 'Starting the recovery…',
  clearingExpired: 'Clearing the expired recovery…',
  recoveryUncheckable: 'Cannot check the recovery at an accepted block. Try again.',
  recoveryInProgress: 'Recovery in progress',
  recoveryAccountAndKey: (account: string, key: string) => `Account ${account}, new key for this device ${key}.`,
  checkAgain: 'Check again',
  initiationUnknown:
    'The request that starts this recovery may or may not have landed. This device keeps the new key until Starknet can be read again.',
  approvedOnceReadable: (when: string) =>
    `The guardians approved. The recovery can be completed ${when}, once Starknet can be read again; keep this browser's storage until then, the new key lives only here.`,
  waitPassedUnreadable:
    "The waiting time has passed. Check again once Starknet can be read; completing the recovery then adds this device's key as an owner.",
  recoveryComplete:
    "Recovery complete: this device's key is now an owner of your account, and every session on it has ended.",
  recoveryIsComplete:
    "The recovery is complete: this device's key is an owner of the account. The keys of lost devices are still owners too: open the account and remove them.",
  openAccount: 'Open the account',
  recoveryNotInFlight:
    'This recovery is not in flight: it was never started, an owner cancelled it, or it was cleared. The key made here was never added.',
  startOver: 'Start over',
  legacyRecordUncertain:
    'This older recovery record has no approval details. The account does not show the recovery, and this device cannot tell whether it can still start. Keep the key and check again later.',
  recoveryNotShownYet: (latest: string | undefined) =>
    `The account does not show this recovery yet, but the request that starts it may still be on its way. This device keeps the new key until the recovery shows up or can no longer start${latest ? ` (${latest} at the latest)` : ''}.`,
  recoveryTimeRanOut:
    'The time to complete this recovery has run out: it can no longer add the key made here. Clear it, then the guardians can approve a new one.',
  clearAndStartOver: 'Clear it and start over',
  waitPassed:
    "The waiting time has passed. Completing the recovery adds this device's key as an owner and ends every session on the account.",
  completeRecovery: 'Complete the recovery',
  completingRecovery: 'Completing the recovery…',
  recoverySentNotListed:
    'The recovery was sent but the account does not list the new key yet. Check again in a moment.',
  giveUpRecovery: 'Give up this recovery',
  giveUpQuestion:
    'Give up this recovery? The new key made here is deleted. If the recovery is in flight or still starts, nothing else can complete it, and it blocks another until an owner cancels it or it expires.',
  yesGiveUp: 'Yes, give it up',
  recoveryCompletedKept:
    'The recovery is complete: the key made here is now an owner of the account, so it is kept. Open the account to sign in with it.',

  // guardian-request.ts, guardian-page.ts: guardians on other devices
  addressFirst: 'Type or paste the address first.',
  askGuardiansTitle: 'Ask your guardians',
  askGuardiansIntro: 'Send them the link and call them. Each one approves on their own device and sends you an answer.',
  approvalsCount: (n: string, threshold: string) => `${n} of ${threshold} approvals`,
  approvalsWeight: (weight: string, threshold: string) => `Approvals add up to ${weight} of ${threshold}`,
  guardianApproved: (n: string, kind: string) => `Guardian ${n}: ${kind}, approved`,
  guardianWaiting: (n: string, kind: string) => `Guardian ${n}: ${kind}, no answer yet`,
  checkCodeLabel: 'Check this code by phone',
  checkCodeAsker: 'Read it to each guardian on a call. They must see the same one.',
  timeToApprove: (left: string, time: string) => `All approvals must be here within ${left} (by ${time}).`,
  startsAlone: 'The recovery starts by itself with the last approval.',
  shareRequest: 'Share the request',
  shareRequestAgain: 'Share it again',
  copyLink: 'Copy the link',
  linkCopied: 'Link copied.',
  requestMessage: (time: string) =>
    `I lost access to my Kamui account and need your approval as my guardian. Please call me before you approve. The link works until ${time}:`,
  approveHere: 'Approve with a wallet on this device',
  noGuardianHere:
    'No wallet in this browser belongs to a guardian that has not approved yet. If you have several accounts in your wallet, choose the right one and try again.',
  pasteAnswer: 'Paste an answer',
  addAnswer: 'Add the answer',
  answerAdded: 'Approval added.',
  answerKnown: 'This guardian already approved.',
  startRecovery: 'Start the recovery',
  sendAgain: 'Send it again',
  worksWhen: (when: string) => `This button works ${when}.`,
  approvalsKept: (time: string) => `Your approvals are saved on this device. Try again before ${time}.`,
  waitPastDeadline: (when: string) =>
    `Kamui can try again ${when}, after these approvals end. Ask your guardians again then.`,
  requestNotSaved:
    'This browser could not save the new key, so no request was made. Leave private browsing or free some space, then try again.',
  requestEnded:
    'Time ran out before enough approvals arrived. Nothing was started. Ask again: every guardian has to approve the new request.',
  requestOutdated: 'The owners or guardians of the account changed, so these approvals no longer count. Ask again.',
  askAgain: 'Ask again',
  stopAsking: 'Stop asking',
  stopAskingQuestion:
    'Stop asking? The new key and the approvals on this device are deleted, and the link you sent stops being useful.',
  yesStopAsking: 'Yes, stop asking',
  linkUnreadable: 'This is not a whole Kamui link. Copy the complete message and paste it again.',
  linkNewer: 'This link was made by a newer version of this page. Reload and open it again.',
  linkOtherNetwork: (network: string) => `This link is for ${network}. Open it on that site.`,
  notAnAnswer: 'This is not an answer to your request. The answer is the message a guardian gets after approving.',
  answerToAnother: 'This answer is for another request. Send that guardian the current link.',
  answerRefused: 'The account does not accept this approval. Ask that guardian to open the link and approve again.',
  answerElsewhere: 'This answer belongs in the browser that asked for the recovery. Copy it and paste it there.',
  copyAnswer: 'Copy the answer',
  approveTitle: 'Someone asks you to recover their account',
  accountShort: (account: string) => `Account ${account}`,
  approveWarning:
    'Call the person first, on a number you already had. Whoever sent this link gets control of the account.',
  checkCodeGuardian: 'The person reads it from their own screen. If one digit is different, do not approve.',
  spokeTick: 'We talked and the code is the same',
  tickFirst: 'Call, compare the code and tick the box.',
  approveWith: (wallet: string) => `Approve with ${wallet}`,
  approveWithEthereum: 'Approve with an Ethereum wallet',
  approveInWallet: 'Approve it in your wallet. If you do not see it, open the wallet.',
  approveEffect:
    'After enough approvals there are seven days in which an owner can cancel. Your wallet does not pay and does not give access to anything of yours.',
  noWalletForLink:
    'This browser has no wallet. Copy the link and open it in the browser of your wallet app, or on the computer that has your wallet.',
  notAGuardian:
    'This wallet is not a guardian of that account, so nothing was approved. If you have several accounts in your wallet, choose the guardian one and try again.',
  requestExpired: (time: string) => `This request ended at ${time}. Ask the person to send a new one.`,
  requestStale:
    'The account changed after this request was made, so it can no longer be approved. Ask the person to send a new one.',
  answerTitle: 'Now send your answer',
  answerCounts: (time: string) =>
    `Your approval counts only when it reaches the device that asked. It works until ${time} and cannot be taken back before then.`,
  sendAnswer: 'Send the answer',
  sendAnswerAgain: 'Send it again',
  answerMessage: 'I approved your recovery. Open this link in the browser where you asked for it:',
  answerCopied: 'Answer copied.',
  answerShared: 'Answer shared. When the person confirms they have it, you can close this page.',
  stepApproved: 'Your guardians approved',
  stepWait: (time: string) => `Seven days of waiting, until ${time}`,
  stepComplete: (time: string) => `Complete it here before ${time}`,
  keepNewKey:
    'The new key is only in this browser, so do not delete its data. An owner who still has access can cancel.',
  worksAfterWait: 'This button works when the wait ends.',
  visitAgainBefore: (time: string) =>
    `Open this page again before ${time}. This browser can delete the key if you do not visit it for seven days.`,
  footerOnStarknet: 'Your account on Starknet',

  // nfts.ts, nft-reads.ts: the NFTs of the account page, and sending one
  nftHeading: 'NFTs',
  nftNote:
    'Kamui shows NFTs only from collections it lists, so one sent to you unasked by another collection does not appear here. It does not load their pictures: that would tell whoever hosts them that you are looking.',
  nftShow: 'Show my NFTs',
  nftReadAgain: 'Read my NFTs again',
  nftReadingAll: 'Reading your NFTs…',
  nftNone: 'Kamui found no NFT of yours in the collections it lists.',
  nftNoneHere: 'Kamui found no NFT of yours in this collection. If you know the ID of one you hold, look for it here.',
  nftMayHoldMore: 'You may hold more NFTs here than Kamui found.',
  nftCollectionUnread:
    'Kamui could not read this collection, so it cannot say what you hold in it. Try again in a few minutes.',
  nftUnnamed: 'Unnamed collection',
  nftSend: 'Send',
  nftSendOne: (name: string, id: string) => `Send ${name} ${id}`,
  nftIdNotListed: 'ID of an NFT that is not listed',
  nftFind: 'Find it',
  nftIdNotWhole: "An NFT's ID is a whole number.",
  nftReadingOne: 'Reading the NFT…',
  nftNotHeld: 'Your account does not hold this NFT.',
  nftSendHeading: 'Send an NFT',
  nftRowCollection: 'Collection',
  nftRowId: 'ID',
  nftRowAmount: 'Amount',
  nftRowFrom: 'From',
  nftRowFee: 'Fee',
  nftFeePaid: 'paid by Kamui',
  nftRecipient: 'Send to (Starknet address)',
  nftAmountHeld: (held: string) => `Amount (you hold ${held})`,
  nftAmountOfHeld: (amount: string, held: string) => `${amount} of the ${held} you hold`,
  nftReview: 'Review',
  nftAmountWrong: (held: string) => `The amount must be a whole number from 1 to ${held}.`,
  nftCheckingAddress: 'Checking the address…',
  nftNotAnAddress: 'That is not a Starknet address. It starts with 0x.',
  nftAddressTypo: 'That address has a typing mistake: its capital letters do not match the rest. Copy it again.',
  nftToYourself: 'That is your own account. The NFT is already there.',
  nftToCollection: 'That is the address of the NFT collection, not of a person. An NFT sent there would be lost.',
  nftToNobody:
    'No account exists at that address on this network, so the NFT could be lost. Check the address. If it is a new wallet, its owner has to use it once first.',
  nftApproveHeading: 'Send this NFT?',
  nftApproveWarning:
    'It leaves your account for good: only the person who receives it can send it back. Compare the whole address with the one you were given.',
  nftNotAnAccount:
    'This address does not say that it is an account. If it belongs to an app or a token, the NFT may be stuck there for ever. Approve only if you are sure.',
  nftSending: 'Sending the NFT…',
  nftStillHere:
    'The transaction went through, but the collection still says the NFT is in your account. Reload the page before trying again.',
  nftSent: (name: string, id: string) => `Sent ${name} ${id}.`,
  nftSentSome: (amount: string, name: string, id: string) => `Sent ${amount} of ${name} ${id}.`,
  nftChange: 'Change',

  // login-waiting.ts, login.ts: a sign-in that waits, because the owners chose a waiting period
  loginWaitingHeading: 'This device is waiting to join your account',
  loginWaitingUntil: (when: string) =>
    `This account makes a new device wait before it joins. This device can join ${when}.`,
  loginWaitingReady: (until: string) =>
    `The waiting period is over. Finish adding this device before ${until}, or you have to sign in and wait again.`,
  loginWaitingKeep:
    'You can close this page. Come back in this same browser and do not clear its data: it keeps the key made for this sign-in. Any device that is still signed in can cancel it.',
  finishSignIn: 'Finish signing in',
  finishingSignIn: 'Adding this device to your account…',
  signInAnotherWay: 'Sign in another way',
  loginWaitEnded:
    'The sign-in that was waiting on this device ended before it finished: a device that is signed in cancelled it, the owners of the account changed, or its time ran out. This device was not added. Sign in again to start a new wait.',
  loginWaitsHere: (when: string) =>
    `That account makes a new device wait before it joins. Sign in to it again from here to finish. The wait ends ${when}.`,
  loginSentNotListed: 'The request was sent but the account does not list this device yet. Check again in a moment.',
  loginNotWaiting:
    'No sign-in from this device is waiting on your account any more, so nothing was sent. It was cancelled, it ran out of time, or it is already finished. Reload the page.',
  loginNotReady: 'The waiting period of this sign-in is not over yet. Nothing was sent.',
  loginRefused:
    'Your account refused to add this device, so nothing was sent. The usual reason: its owners changed meanwhile. Reload the page.',
  loginRelayPending: 'Kamui is still sending an earlier request for this sign-in. Wait a minute, then check again.',
  // recovery-notice.ts: a sign-in that waits, shown to the devices that can cancel it
  loginNoticeHeading: 'A new device is waiting to join this account',
  loginNoticeStarted: (service: string) => `Somebody signed in with your ${service} account on a new device.`,
  loginNoticeNotYou: 'If this is not you, cancel it now.',
  loginNoticeAgain: (service: string) =>
    `You cancelled one before. If you did not start this one either, somebody can use your ${service} account: change its password and sign out the devices you do not know.`,
  cancelLogin: 'Cancel this sign-in',
  cancellingLogin: 'Cancelling the sign-in…',
  loginCancelled: 'Sign-in cancelled.',
  loginMayStartAgain: 'A new one can be started at any time. It waits again, and you can cancel it here.',
  loginNotStartedByYou: (service: string) =>
    `If you did not start it, somebody can use your ${service} account: change its password and sign out the devices you do not know.`,
  // login-delay.ts: the waiting period, on the account page
  delayHeading: 'Waiting period for new devices',
  delayNote: (services: string) =>
    `A ${services} sign-in on a new device adds that device to your account at once. With a waiting period it waits first, your account page shows it, and any device that is signed in can cancel it. Passkeys you already added are not affected.`,
  delayCost:
    'If you lose every device and passkey, you wait this long too. Somebody who holds one of your keys can cancel your sign-in, and so keep you out. Kamui sends no message when a sign-in waits: open this page to see it.',
  delayNow: (period: string) => `A new device waits ${period}.`,
  delayNowNone: 'There is no waiting period: a new device joins at once.',
  delayNext: (period: string, when: string) =>
    `This changes to ${period} ${when}. Adding or removing an owner before then drops this change.`,
  delayNextNone: (when: string) =>
    `The waiting period is removed ${when}. Adding or removing an owner before then drops this change.`,
  delayDrop: 'Drop this change',
  delayDropped: 'The change of the waiting period was dropped.',
  delayChoice: (period: string) => `Wait ${period}`,
  delayChoiceNone: 'No waiting period',
  delayQuestion: (period: string, notice: string) =>
    `Make a new device wait ${period} before it joins your account? The change itself takes effect after ${notice}.`,
  delayQuestionNone: (notice: string) =>
    `Let a new device join your account at once? The change itself takes effect after ${notice}.`,
  delayChanging: 'Changing the waiting period…',
  delayRequested: (notice: string) => `The waiting period changes after ${notice}. Until then you can drop the change.`,
  delayDroppedByOwners: 'It also drops the change of the waiting period you asked for.',
  // home.ts: keeping the sessions when an owner is added
  addPasskeyChoice:
    'Add a passkey to your account? Your sites can stay connected. End their sessions if you think somebody else has used your account.',
  addWalletChoice: (wallet: string) =>
    `Add ${wallet} as an owner of your account? It will ask you to sign once. Your sites can stay connected. End their sessions if you think somebody else has used your account.`,
  addEthereumChoice:
    'Add your Ethereum wallet as an owner of your account? It will ask you to sign a message once. Your sites can stay connected. End their sessions if you think somebody else has used your account.',
  addAndEndSessions: 'Add it and end every session',
  addAndKeepSessions: 'Add it and keep the sessions',
  passkeyLivesOnChoice:
    'A passkey lives on this device, a security key, your phone or in your password manager, and signs you in on another device at once. When you add one, you choose whether the sessions on your account end.',
  walletIsOwnerChoice:
    'A wallet you add is an owner: it can approve sessions, sign for your account and remove other owners. When you add one, you choose whether the sessions on your account end.',

  // guardian-invite.ts: a friend becomes a guardian from their own device
  inviteGuardian: 'Invite a guardian',
  inviteIntro:
    'Send this link to a person you trust. They need a Starknet or Ethereum wallet. You can send the same link to several people.',
  inviteNext: 'Each one sends you an answer. Open it here to add them.',
  shareInvitation: 'Share the invitation',
  shareInvitationAgain: 'Share it again',
  inviteMessage: (account: string) =>
    `I would like you to be a guardian of my Kamui account ${account}. If I lose access, you can help me get back in. Keep this message: it has the address of my account.`,
  invitedTitle: 'Be a guardian of this account?',
  invitedText:
    'If its owner loses access, you can approve giving them a new key. You cannot move anything in the account. Use a wallet you will keep.',
  invitedSigns: 'Your wallet signs one message to show that it can approve. It pays nothing.',
  invitedTooLate: 'This account already has as many guardians as it can hold.',
  invitedNeedsStarknet:
    'This account takes only Starknet wallets as guardians. Copy the link and open it in a browser that has one.',
  invitedAlready: 'This wallet is already a guardian of that account. There is nothing else to do.',
  invitedIsOwner:
    'This wallet is an owner of that account, and an owner cannot also be a guardian. Use another wallet.',
  acceptWith: (wallet: string) => `Accept with ${wallet}`,
  acceptWithEthereum: 'Accept with an Ethereum wallet',
  acceptMessage: 'I accept to be your guardian. Open this link where you are signed in to Kamui:',
  acceptedText:
    'You become a guardian when the owner adds you and finishes it 48 hours later. Keep this wallet and this message.',
  checkCodeFriend: 'Read it to the person who invited you. They must see the same one.',
  addFriendTitle: 'Add this guardian?',
  checkCodeOwner: 'Your guardian sees the same code. Compare it on a call, so nobody can take their place.',
  addFriend: 'Add as a guardian',
  addFriendEffect: 'You finish it here 48 hours later. From then on they can approve a recovery of your account.',
  acceptanceElsewhere:
    'This answer belongs where you are signed in to that account. Sign in here and open the link again, or copy it and open it there.',
  friendAlreadyProposed:
    'This guardian is already proposed. Finish adding them on your account page when the 48 hours are over.',
  oneIsEnough: (count: string) =>
    `Any one of your ${count} guardians can start a recovery alone. You can require more of them below.`,
};
