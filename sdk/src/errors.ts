export { KamuiServiceError, KamuiSponsorError, parseRetryAfter } from './service-error.js';

// What the sponsor route's refusals mean, as fields an app can branch on instead of parsing
// `Error.message`. The codes are the backend's (services/backend/src, every HttpError the
// /sponsor route can answer, and the route wrapper's), plus three of the SDK's own for answers
// that carried no code, and the one the docs' sponsor route (docs/snippets/server) adds. docs/reference/errors.md lists them; sdk/test/errors.test.ts checks
// that the table below has an entry for every code the backend source can answer on /sponsor.

/**
 * What to do after a refusal. `now`: send again right away (with a fresh signed call where the
 * old one was the problem). `later`: wait, `retryAfterMs` when the answer gave one. `never`: the
 * same request fails again until something is fixed. `check-chain`: the transaction may have
 * been sent; look the session's nonce or the account up on chain before signing another call.
 */
export type SponsorRetry = 'now' | 'later' | 'never' | 'check-chain';

export type SponsorErrorDescription = {
  /** One sentence for a person. */
  title: string;
  /** The next step, for the developer or the app's own copy. */
  hint: string;
  retry: SponsorRetry;
  /**
   * Whether the app's sponsorship budget was debited for the attempt. `unknown` for codes
   * that can come back before the debit (nothing spent) or after the send (the debit stays).
   */
  spent: boolean | 'unknown';
};

const never = (title: string, hint: string): SponsorErrorDescription => ({ title, hint, retry: 'never', spent: false });
const later = (title: string, hint: string, spent: boolean | 'unknown' = false): SponsorErrorDescription => ({ title, hint, retry: 'later', spent });
const checkChain = (title: string, hint: string, spent: boolean | 'unknown' = 'unknown'): SponsorErrorDescription => ({ title, hint, retry: 'check-chain', spent });

/**
 * Every code `sponsor()` can produce, by code. Apps call `describeSponsorError(code)`, which
 * also answers for a code that is not here (an app's own route can add its own).
 */
export const SPONSOR_ERRORS: Readonly<Record<string, SponsorErrorDescription>> = {
  // The request, before anything is paid for.
  BAD_REQUEST: never('The sponsor request was not what Kamui expects.', 'The body must be JSON with a string `account` and the `calldata` array; your route may have dropped a field.'),
  BAD_ACCOUNT: never('The account address is malformed.', 'Send the account and calldata of the `execute_from_outside_v2` call as `sessionCall` gives them.'),
  BAD_CALLDATA: never('The call is malformed.', 'Send the calldata as `sessionCall` gives it: hex felts, at most 600, a well-formed outside execution.'),
  BAD_OUTSIDE_WINDOW: { title: 'The call\'s time window is not valid.', hint: 'Its `Execute Before` must come after `Execute After`, within range. Sign a fresh call.', retry: 'now', spent: false },
  PAYMASTER_CALLER_MUST_BE_ANY: never('The call names a specific caller.', 'This backend sends through an external paymaster, which needs the outside execution signed for any caller (`ANY_CALLER`).'),
  NOT_FOUND: never('The sponsor route was not found.', 'Check the URL you pass to `sponsor()` and the route on your server.'),
  METHOD_NOT_ALLOWED: never('The sponsor route refused the request method.', '`sponsor()` sends POST; your route or proxy must accept it.'),
  RATE_LIMITED: later('Too many requests. Slow down.', 'The route\'s per-client or global attempt limit. Retry after `retryAfterMs`, and put your own rate limit in front of your route.'),
  // The app and its budget.
  APP_AUTH_REQUIRED: never('Kamui did not accept this app\'s credentials.', 'Your sponsor route must send `x-kamui-app-key` and `x-kamui-sponsor-token` for a registered app. Check your server\'s secrets.'),
  UNKNOWN_APP_KEY: never('This app key is not registered.', 'Check `KAMUI_APP_KEY` on your server.'),
  SPONSOR_DISABLED: never('Sponsorship is switched off for this app.', 'The app\'s budget is zero. Ask the Kamui team.'),
  APP_GRANT_SPENT: never('This app\'s sponsorship is used up.', 'The total granted to the app is spent. Ask the Kamui team for more, or pay with a paymaster of your own.'),
  APP_GRANT_ENDED: never('This app\'s sponsorship has ended.', 'The grant is past its end date. Ask the Kamui team to extend it, or pay with a paymaster of your own.'),
  APPS_NOT_AVAILABLE: never('This deployment does not serve app usage or token rotation.', 'An operator setting. `/sponsor` itself never answers this code.'),
  APP_MANAGED_BY_OPERATOR: never('This app\'s token can only be replaced by the operator.', 'The app is registered in the operator\'s file. Ask the Kamui team for a new token.'),
  APP_SIGNUPS_DISABLED: never('This app has no sign-up allowance.', 'Let the user sign in without a pass, and ask the Kamui team for an allowance. `/sponsor` itself never answers this code.'),
  BAD_GRACE_SECONDS: never('The grace period is not valid.', '`graceSeconds` must be a whole number from 0 to 86400.'),
  APP_LIMIT_REACHED: never('This account has registered as many apps as it can.', 'One Starknet account can register five apps. Use one of them, or ask the Kamui team.'),
  APP_OWNER_REQUIRED: never('This account does not own this app.', 'Sign the request with the account that registered the app, and check the app key.'),
  BAD_APP_KEY: never('The app key is not valid.', '`appKey` must be the key that sign-up returned.'),
  CALL_NOT_SPONSORED: never('Kamui does not pay for this call.', 'A call is not marked sponsored in your app\'s preset on this network. Pay for it yourself, or ask for the method to be added to the preset.'),
  PRESETS_UNAVAILABLE: later('Kamui cannot check your app\'s preset right now.', 'The backend has no preset registry for this network: an operator problem. Retry later.'),
  FEE_ABOVE_CEILING: never('This call costs more than Kamui pays for one transaction.', 'Split the work into smaller calls, or ask for a higher per-transaction ceiling.'),
  FUNDING_FEE_CEILING: never('This call costs more than Kamui pays for one transaction.', 'Split the work into smaller calls, or ask for a higher per-transaction ceiling.'),
  FUNDING_CAP: later('The sponsorship budget for this period is spent.', 'Wait for the period to roll over (`retryAfterMs`), or ask for a larger budget.'),
  ACCOUNT_FUNDING_CAP: later('This account\'s sponsored budget for the period is spent.', 'Wait for the period to roll over, or let the user pay for the call.'),
  NFT_FUNDING_CAP: later('The budget for sending NFTs is spent for this period.', 'Wait for the period to roll over (`retryAfterMs`). NFT transfers have their own budget, so nothing else is held up.'),
  ACCOUNT_NFT_FUNDING_CAP: later('This account\'s budget for sending NFTs is spent for this period.', 'Wait for the period to roll over (`retryAfterMs`).'),
  FUNDING_DISABLED: never('Sponsorship is off for this kind of work.', 'A funding bound is zero (global, sponsor or app). Ask the Kamui team.'),
  SPENDING_PAUSED: later('Sponsorship is paused.', 'The operator paused all paid work. Retry later.'),
  EXTERNAL_SPENDING_CONTROLS_REQUIRED: never('Sponsorship through the external paymaster is not enabled.', 'An operator setting. Ask the Kamui team.'),
  FUNDING_ALREADY_DEBITED: checkChain('This attempt was already paid for.', 'The same attempt was seen before. Look the transaction up on chain before sending it again.', true),
  SPONSOR_NONCE_IN_FLIGHT: never('This call was already paid for and may be in the pool.', 'An earlier request sponsored the same outside execution (this account and nonce on this network); the same signed call is never paid for twice. Do not send it again: look that transaction up on chain, then sign a fresh call with the next nonce.'),
  // The account and the chain.
  ACCOUNT_NOT_DEPLOYED: never('This account is not deployed on this network.', 'The user has no account here yet. Connect again.'),
  WRONG_CLASS: never('This address is not a Kamui account of the supported class.', 'Another wallet, or an older Kamui class. Connect again with a Kamui account.'),
  SPONSOR_NONCE_USED: never('This call was already sent.', 'The account reports its outside nonce consumed: the earlier send went through, or the session spent the nonce another way. Read the account instead of sending it again, and sign a fresh call with the next nonce.'),
  REVERTED: { title: 'The account refused the call.', hint: 'The reason is in `detail` (`Kamui: invalid session`, `Spending: over per-call limit`, ...). Call `checkSessionEnded`: an ended session needs a new connection. Not spent when the fee estimate refused, which is the usual case; a refusal of the send keeps the debit.', retry: 'never', spent: 'unknown' },
  RELAYER_BUSY: { title: 'Kamui\'s relayer is busy. Try again.', hint: 'The relayer\'s nonce was out of step; it is re-read on the next send. Nothing was sent and nothing was spent; retry after `retryAfterMs`.', retry: 'now', spent: false },
  RELAYER_UNFUNDED: later('Kamui\'s relayer cannot pay fees right now.', 'An operator outage, nothing on your side. Retry later. Not spent when the fee estimate failed; a refusal of the send keeps the debit.', 'unknown'),
  RELAYER_VALIDATION_FAILED: later('Starknet could not validate the Kamui relayer.', 'The relayer operator needs to check its signer and account configuration. Retry later.', 'unknown'),
  SIGNED_FEE_BOUNDS_REQUIRED: later('The node did not give a complete fee estimate.', 'An operator problem. Retry later.'),
  PAYMASTER_SUBMISSION_UNCERTAIN: checkChain('The transaction may have been sent.', 'The paymaster did not answer cleanly. Check the chain for the session nonce before you sign another call.', true),
  RPC_ERROR: checkChain('The Starknet node answered with an error.', 'Before the send nothing was spent. After the send the transaction may be in the pool and the budget was debited: check the chain before signing another call.'),
  UPSTREAM_UNAVAILABLE: checkChain('Kamui could not reach the network.', 'A node or service timed out. Before the send nothing was spent; after it the transaction may be in the pool: check the chain before signing another call.'),
  INTERNAL: later('Kamui hit an internal error.', 'Retry later. If it keeps happening, report it with the time. Spent only if the failure came after the send.', 'unknown'),
  RESTORE_RECONCILIATION_REQUIRED: later('Kamui is being restored and does not pay for work right now.', 'Operator maintenance. Retry later.'),
  // The keychain's own route, /wallet/sponsor, which it calls through sponsor() too.
  WALLET_OWNER_SIGNATURE_REQUIRED: never('This action needs an owner\'s signature.', 'Only an owner can approve a session or change owners; a session key cannot.'),
  WALLET_OUTSIDE_WINDOW: { title: 'The approval took too long and its window closed.', hint: 'Sign the approval again.', retry: 'now', spent: false },
  WALLET_CALL_NOT_ALLOWED: never('Kamui does not pay for this call on the account.', 'Only the account\'s own session, owner and guardian management calls are paid on this route; an app\'s calls go to /sponsor.'),
  WALLET_SESSION_TOO_LONG: never('Kamui does not pay to register a session that lasts this long.', 'The grant\'s `validUntil` is further ahead than the operator\'s maximum session lifetime (30 days by default). Ask for a shorter session.'),
  WALLET_SESSION_TOO_MANY_CALLS: never('Kamui does not pay to register a session with this many calls.', 'The grant\'s `maxCalls` is above the operator\'s maximum (10,000 by default). Ask for fewer calls.'),
  WALLET_SESSION_FEE_TOO_HIGH: never('Kamui does not pay to register a session with this fee cap.', 'The grant\'s `maxFeePerTx` is above the operator\'s maximum (5 STRK by default); 0, every transaction sponsored, is always accepted. Ask for a lower cap.'),
  WALLET_BAD_OWNER_SIGNATURE: never('The account did not recognise the owner\'s signature.', 'The signing key is not an owner of this account (removed, or another account). Sign in again.'),
  WALLET_NONCE_USED: checkChain('This approval was already sent.', 'The outside nonce is consumed on chain: the earlier send went through. Read the account instead of sending again.', true),
  WALLET_CHAIN_MISMATCH: later('Kamui\'s node is on another network than this keychain.', 'An operator problem. Retry later.'),
  DURABLE_FUNDING_REQUIRED: later('Kamui cannot pay for approvals on this deployment.', 'The backend has no durable funding ledger. An operator problem.'),
  WALLET_SUBMISSION_UNCERTAIN: checkChain('The transaction may have been sent.', 'The relayer did not answer cleanly. Read the account before sending the approval again.', true),
  // Moving funds to a new account (docs/guide/account-classes.md), also on /wallet/sponsor.
  SWEEP_TOKEN: never('Kamui does not pay to move this token.', 'Only STRK, ETH and the tokens the operator lists are moved to a new account. Move the rest yourself.'),
  SWEEP_RECIPIENT: never('The funds can only move to your own new account.', 'The recipient is not this user\'s address on the current account class. The keychain derives it; sign in again and retry.'),
  SWEEP_RECIPIENT_NOT_DEPLOYED: never('Your new account does not exist yet.', 'Create the new account first (sign in with Google or Apple on the new class), then move the funds.'),
  SWEEP_FROM_CURRENT_CLASS: never('This account is already on the current class.', 'There is nothing to move: funds are swept only from an account of an older class.'),
  // Sending an NFT from the keychain, also on /wallet/sponsor.
  NFT_COLLECTION: never('Kamui does not pay to send this NFT.', 'The collection is not one the operator lists, or not under this token standard. Send it from an app that pays its own fees.'),
  // Upgrading an account's class (docs/guide/account-classes.md), on /wallet/sponsor and /wallet/upgrade/execute.
  UPGRADES_DISABLED: never('Kamui does not pay for account upgrades here.', 'The operator lists no class to upgrade to on this network. Cancelling an upgrade is still paid for.'),
  UPGRADE_CLASS_NOT_ALLOWED: never('Kamui does not pay to upgrade to this class.', 'The new class is not one the operator lists. Propose one that is.'),
  UPGRADE_NOT_LISTED: never('This account cannot be upgraded to this version.', 'The move from the class the account runs now to the new one is not on the network\'s class list, or was withdrawn.'),
  UPGRADE_NOT_PENDING: never('There is no such upgrade to finish.', 'The proposal is unknown, executed, cancelled or expired. Read it with `upgradeOpState`; propose again if it is still wanted.'),
  UPGRADE_NOT_READY: later('This upgrade has to wait longer.', 'The account\'s 48 hours or the class list\'s are not over: the later of the proposal\'s `validAfter` and `classListReadyAt`.'),
  UPGRADE_BAD_REQUEST: never('The upgrade request was not what Kamui expects.', 'Send `opId`, `newClass` and `data` (hex felts, at most 500) as `latestProposedUpgrade` gives them.'),
  UPGRADE_STATE_UNREADABLE: later('Kamui could not read the upgrade from the chain.', 'The node answered something else than the account or the class list would. Retry later.'),
  // The app's own sponsor route, as the docs give it (docs/snippets/server/sponsor-route.ts).
  FORBIDDEN: never('This app is not paying for your calls right now.', 'Your own sponsor route refused the request before it reached Kamui. The route in the docs answers 403 `FORBIDDEN` until you write `isAllowed`: sign the user in, or check your route\'s own rules.'),
  // The SDK's own, for answers without a code.
  NETWORK: checkChain('Could not reach the sponsor route.', 'The request got no answer (offline, CORS, DNS, a dropped connection, your own timeout); the original error is `cause`. It may have reached the route: check the chain for the session nonce before signing another call.'),
  HTTP_ERROR: checkChain('The sponsor route answered an error without a Kamui code.', 'Your route, a proxy or a CDN answered `status` without `{ error }`. Check its logs; pass the backend\'s body and status through unchanged. Whether the call was sent is unknown.'),
  NO_TRANSACTION_HASH: checkChain('The sponsor route answered without a transaction hash.', 'Your route answered 2xx without Kamui\'s `{ transaction_hash }`. The transaction was probably sent: check the chain, and pass the backend\'s body through unchanged.'),
};

/** What a `KamuiSponsorError.code` means and what to do; a generic answer for a code not in the table. */
export function describeSponsorError(code: string): SponsorErrorDescription {
  return SPONSOR_ERRORS[code] ?? { title: 'Kamui could not sponsor this call.', hint: `The code ${code} is not one the SDK knows; see the Errors reference, or your own sponsor route.`, retry: 'later', spent: 'unknown' };
}
