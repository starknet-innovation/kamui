# Errors

Errors reach your app in five ways.

1. The keychain answers a request with `{ ok: false, error }`, and `finishConnect`, `finishExecute` and `finishSignMessage` throw it as `Error('keychain: <reason>')`.
2. Popup mode fails to get an answer at all: a `KeychainPopupError` with a `code`.
3. A wallet connector refuses before anything is signed: a `KamuiWalletError` with a `code`.
4. The sponsor route refuses or fails. Since 0.3.0 the SDK throws a `KamuiSponsorError` with a `code`, a `status` and, when the backend sent one, `retryAfterMs`.
5. Recovery, pepper lookup and the session registry report service failures through `KamuiServiceError`, since SDK 0.3.0.

The backend answers every refusal as `{ "error": "CODE" }` with an HTTP status, and nothing else: no free text, except the contract's own reason after `REVERTED: ` and the pepper service's code after `PEPPER_SERVICE: `. The tables below are checked against the backend source by a test (`services/backend/src/errors-documented.test.ts`): every code the backend can answer is here, and every code here exists.

## Service errors

Since SDK 0.3.0, check `error instanceof KamuiServiceError` and branch on `error.service` and `error.code`. Existing message prefixes and recovery advice remain available in `message`. `KamuiSponsorError` extends this class and keeps its existing constructor and name.

- `service` is `sponsor`, `recovery`, `pepper` or `registry`.
- `code` is the part of the service's error before the first colon. For `PEPPER_SERVICE: BAD_JWT`, the code is `PEPPER_SERVICE` and `detail` is `BAD_JWT`. An HTTP refusal without a code uses `HTTP_ERROR`.
- `status` is the HTTP status, or the job's reported HTTP status for a failed recovery returned by a successful poll. It is zero when no response is available.
- `retryAfterMs` is the delay from an exposed `Retry-After` header. The sponsor route also supplies defaults.

The SDK uses `POLL_TIMEOUT` and `SUBMISSION_UNAVAILABLE` when recovery could still complete. Check ownership before signing in again. Other client codes include `INVALID_POLLING_OPTIONS`, `MALFORMED_JOB_STATUS`, `INVALID_PEPPER`, `MISSING_KEY_VERSION` and `MALFORMED_SESSION_LIST`. A fetch rejection from the pepper or registry client still passes through as the original error.

## From the keychain

`finishConnect`, `finishExecute` and `finishSignMessage` throw `Error('keychain: <reason>')`.

| Reason | Cause |
|---|---|
| `denied by the user` | The user clicked Deny on the approval screen |
| `denied by the user, but the request had already been sent` | The user clicked Deny after an uncertain send (the relayer did not confirm, or the wait for the network ended), and the account shows the call was taken: the transaction or session is on chain. Treat it as done, not refused; read the result from the chain |
| `denied by the user, but the request may still go through` | The user clicked Deny after an uncertain send, and the account has not taken the call yet. It can still land until its 10-minute window closes. Do not offer an immediate retry; check the chain before acting on it |
| `the transaction was sent but the keychain could not get its hash` | An execute request went through on Starknet, but the relayer never handed over the transaction hash, so there is none to return. The transaction happened; read its effects from the chain |
| `the approved transaction already went through` | An execute request with `send: 'app'` was approved again after the signed call it was handed back had landed. The transaction happened; read its effects from the chain |
| `cancelled by the user` | The user cancelled at sign-in |
| `refused by the keychain: <problem>` | The request broke a [session rule](/guide/sessions#rules-the-keychain-enforces), or named a [preset](/guide/presets) the keychain does not have or that is not for your origin, and the user went back to your site. If the problem is that the keychain could not read a token contract, the same request can pass later. `Kamui does not pay for this transaction, ...`: an execute request without `send: 'app'` on a keychain that pays for none |
| `the keychain could not complete the request` | Sign-in or the transaction failed, and the user went back to your site |
| `an answer arrived but nothing was asked` | No pending request in the store (other tab, cleared storage, different store) |
| `the answer is not for this request` | The answer's `id` does not match the pending request |
| `this session is not on the account yet: …` | `finishConnect` read the answer to a request with `send: 'app'`. Use `finishConnectApproval` |
| `the session approval was undone on chain`, `the session approval has not landed yet` | From `sendSessionApproval`. After the first, ask the user again. After the second, call it again: the account takes the approval once |
| `the answer is malformed` | The answer is missing a field, or a handed-back transaction is not one owner-signed `execute_from_outside_v2` within the request's bounds |

The two `denied by the user, but …` reasons start with `denied by the user`; an app that only needs to know that the user said no can match that prefix, but should not treat them as "nothing happened".

When the request itself cannot be read or trusted, the keychain shows the reason to the user and does not answer, so your app sees only that the user did not come back:

| Message on the keychain | Fix |
|---|---|
| `cannot tell which site sent this request` | Your page sent no referrer. Remove `no-referrer` policies; navigate with `location.assign` from your page |
| `this request was not sent by the site it names` | The page that navigated is on a different origin than `redirectUri` |
| `the redirect address must be https` | Use HTTPS, or `http:` on a loopback host in development |
| `the redirect address must not have a fragment` | Remove `#…` from `redirectUri` |
| `bad app name` | `appName` is longer than 60 characters |

## From popup mode

`connectWithPopup`, `executeWithPopup` and `signMessageWithPopup` reject with the errors above when the keychain answered, and with a `KeychainPopupError` when it did not. See [Popup mode](/guide/popup#when-it-does-not-answer).

| `code` | Message | Cause |
|---|---|---|
| `closed` | `the popup was closed before answering` | The user closed the popup |
| `timeout` | `no answer from the popup in time` | No answer within `timeoutMs`. Also how a popup closed after the sign-in ends |
| `aborted` | `the request was cancelled` | The `signal` was aborted |
| `blocked` | `the browser blocked the popup` | Only with `fallback: 'none'`; otherwise a blocked popup becomes a redirect |

## From the wallet connectors

`KamuiWallet` and `KamuiStandardWallet` refuse, before anything is signed or sent, with a `KamuiWalletError` whose `code` says why. See [SDK reference](/reference/sdk#kamuiwalleterror).

| `code` | Meaning | What to do |
|---|---|---|
| `NOT_CONNECTED` | There is no session | Call `connect()` |
| `OUT_OF_SCOPE` | A call is not one the session was approved for; `error.calls` lists them | Ask for it when connecting, or have it approved in the keychain (`approveInKeychain`) |
| `SESSION_EXHAUSTED` | The session has no sponsored call left: all `maxCalls` are used, or [the last ones may still land](/guide/sessions#sending-several-calls-at-once) | `renew()`, or connect again |
| `SESSION_EXPIRED` | The session is past its `validUntil` | Connect again |
| `UNSUPPORTED` | A wallet request a session cannot serve: declaring, deploying, another chain, a message for another chain, `wallet_signTypedData` | Open the keychain for an owner signature, or pay for it yourself |

## From the sponsor route

Since SDK 0.3.0, `sponsor()` throws a `KamuiSponsorError`, and `describeSponsorError` explains its code. SDK 0.2.0 threw a plain error with the code in its message.

| Field | |
|---|---|
| `code` | The backend's code: the token before the first colon of its `error` (`REVERTED` for `REVERTED: Kamui: invalid session`). Three are the SDK's own: `NETWORK` when the request never got an answer, `HTTP_ERROR` when the answer had a status but no `{ error }`, `NO_TRANSACTION_HASH` when a 2xx answer had no hash |
| `status` | The HTTP status; `0` for `NETWORK` |
| `retryAfterMs` | From the `retry-after` header when the answer sent one (429 and 503 do). A browser reads it from another origin only if the route sends `Access-Control-Expose-Headers: retry-after`; without it, a 429 or 503 gets the backend's own defaults (1 s for `RELAYER_BUSY`, 60 s otherwise) |
| `detail` | What followed the code (`Kamui: invalid session`), or the browser's text for `NETWORK` |
| `message` | `sponsor: <code>` or `sponsor: <code>: <detail>`, the text apps matched on before the class existed, or `sponsor: <status>` when there was no code or the `error` was not shaped like one (upper case, digits and underscores). The detail is cleaned of control characters and cut at 120 characters, since the route is the app's own; `code` and `detail` keep what was sent |

`describeSponsorError(code)` returns `{ title, hint, retry, spent }` for every code below, and a generic answer for one it does not know (your own route can add codes). `retry` is `now` (send again, with a fresh signed call where the old one was the problem), `later` (wait, `retryAfterMs` when given), `never` (fix something first) or `check-chain` (the transaction may have been sent: look the session's nonce up before signing another call).

<<< @/snippets/errors/send-sponsored.ts

The budget column says whether your app's sponsorship budget was debited for the attempt. Preflight refusals never are. A send that may have reached the pool stays debited and is not refunded, whatever the answer. A send that certainly did not is released: the gateway refused it before the pool (`RELAYER_BUSY`, and `RELAYER_UNFUNDED` or `RELAYER_VALIDATION_FAILED` at the send), or the chain shows the transaction never arrived. The same signed call can then be sent again.

### The request

| Code | Status | Meaning | What to do | Budget |
|---|---|---|---|---|
| `BAD_REQUEST` | 400 | The body is not JSON with a string `account` (and the route's other fields). The body also carries `detail` | Your route dropped or renamed a field; forward the body as `sponsor()` sends it | no |
| `BAD_ACCOUNT`, `BAD_CALLDATA` | 400 | Malformed address or calldata: not hex, empty, more than 600 felts, or not a well-formed `execute_from_outside_v2` payload | Send what `sessionCall` gives you unchanged | no |
| `BAD_OUTSIDE_WINDOW` | 400 | The outside execution's `Execute Before` is not after `Execute After`, or out of range (the payload is decoded for every request, before anything is read from the chain) | Sign a fresh call | no |
| `PAYMASTER_CALLER_MUST_BE_ANY` | 400 | The backend sends through an external paymaster, and the call names a specific caller | Sign the outside execution for any caller | no |
| `NOT_FOUND` | 404 | Unknown path | Check the URL you pass to `sponsor()` and your server's route | no |
| `METHOD_NOT_ALLOWED` | 405 | Not a POST | `sponsor()` sends POST; your route or proxy must accept it | no |
| `RATE_LIMITED` | 429 | The route's attempt limit, per client (30 a minute on `/sponsor`) or global. `retry-after` is set | Wait `retryAfterMs`; put your own rate limit in front of your route | no |

### Your app and its budget

| Code | Status | Meaning | What to do | Budget |
|---|---|---|---|---|
| `APP_AUTH_REQUIRED` | 403 | Missing or wrong `x-kamui-app-key` / `x-kamui-sponsor-token` (hosted deployments require them; a development backend without a policy file does not) | Check your server's headers and secrets | no |
| `UNKNOWN_APP_KEY` | 403 | The app key is not in the funding policy | Check `KAMUI_APP_KEY` | no |
| `SPONSOR_DISABLED` | 403 | Your app's budget is zero | Ask the Kamui team | no |
| `APP_GRANT_SPENT` | 403 | The total granted to your app is used up, counted at the signed maximum fee. Waiting does not bring it back | Ask the Kamui team for more, or [use your own paymaster](/guide/sponsorship#paying-with-your-own-paymaster) | no |
| `APP_GRANT_ENDED` | 403 | Your app's grant is past its end date | Ask the Kamui team to extend it | no |
| `APPS_NOT_AVAILABLE` | 404 | The `/apps` route is not turned on for this deployment | Ask the Kamui team | no |
| `APP_MANAGED_BY_OPERATOR` | 409 | `/apps/token/rotate` and `/apps/pass`: your app is registered in the operator's file, where a token cannot be replaced by a request and there are no sign-up passes | Ask the Kamui team for a new token, or to move your app | no |
| `APP_SIGNUPS_DISABLED` | 403 | `/apps/pass`: your app has no [sign-up allowance](/guide/sponsorship#your-own-sign-up-allowance), or is suspended | Let the user sign in without a pass; ask the Kamui team for an allowance | no |
| `BAD_GRACE_SECONDS` | 400 | `/apps/token/rotate`: `graceSeconds` is not a whole number from 0 to 86400 | Fix the field, or leave it out for one hour | no |
| `APP_LIMIT_REACHED` | 409 | `/apps/signup`: the account has registered five apps already | Use one of them, or ask the Kamui team | no |
| `APP_OWNER_REQUIRED` | 403 | `/apps/token/reset`: no app with this key was registered by this account | Sign with the account that registered the app | no |
| `BAD_APP_KEY` | 400 | `/apps/token/reset`: `appKey` is malformed | Send the key that sign-up returned | no |
| `CALL_NOT_SPONSORED` | 403 | Your app's [preset](/guide/presets) does not mark one of the calls as sponsored on this network | Pay for it yourself, or ask for the method to be marked sponsored | no |
| `PRESETS_UNAVAILABLE` | 503 | Your app's budget names a preset but the backend has no registry for this network; an operator problem | Retry later | no |
| `FEE_ABOVE_CEILING`, `FUNDING_FEE_CEILING` | 402 | The most the transaction can cost is above the per-transaction ceiling (your app's, or a global or operation bound) | Split the work into smaller calls, or ask for a higher ceiling | no |
| `FUNDING_CAP` | 429 | The count or fee sum for the period is reached, at the global, operation or app scope. The window slides: `retry-after` is the seconds until the oldest debit counted against that cap leaves it, the soonest a retry can pass | Wait for the period, or ask for a larger budget | no |
| `ACCOUNT_FUNDING_CAP` | 429 | The same, for this account alone, with `retry-after` from this account's oldest debit | Wait for the period, or let the user pay | no |
| `FUNDING_DISABLED` | 403 | A funding bound has a zero field (global, the `sponsor` operation, or your app) | Ask the Kamui team | no |
| `SPENDING_PAUSED` | 503 | The operator paused all paid work | Retry later | no |
| `EXTERNAL_SPENDING_CONTROLS_REQUIRED` | 403 | The backend uses an external paymaster and the policy does not allow it | An operator setting | no |
| `SPONSOR_NONCE_IN_FLIGHT` | 409 | This outside execution's nonce was already paid for on this network and account: the first request is in the pool, or its send ended without a clear answer (a timeout or a node error after the broadcast), so it may still land. A send the gateway refused is released instead and does not cause this. The attempt id is derived from the chain, the account and the SNIP-9 nonce, so a changed signature or call list does not buy another attempt | Do not send it again. Look the first transaction up on chain; sign a fresh call with the next nonce for new work | no (the first request's debit stands) |

### The account and the chain

| Code | Status | Meaning | What to do | Budget |
|---|---|---|---|---|
| `ACCOUNT_NOT_DEPLOYED` | 400 | No contract at the address on this network | Connect again | no |
| `WRONG_CLASS` | 400 | Deployed, but not a Kamui class this backend serves (the current class or one of its [legacy classes](/guide/account-classes)): another wallet, or a Kamui account from a deployment this backend does not know | Connect again with a Kamui account | no |
| `SPONSOR_NONCE_USED` | 409 | The account reports the outside execution's nonce consumed (`is_valid_outside_execution_nonce` is false): an earlier send of it went through, or the session spent the nonce another way. Checked before the fee estimate | Do not send it again; read the account or the transaction instead, and sign a fresh call with the next nonce | no |
| `REVERTED: <reason>` | 400 | The account, or a contract it called, refused. `reason` is the contract's own text when it has a Kamui prefix (`Kamui: invalid session`, `Spending: over per-call limit`, `Owners: already an owner`, `Guardians: not ready`, `Session: already expired`, `Ops: timelock not met`, `Account: unauthorized`), else `the account refused the call` | `isSessionRefusal(error)` is true when the reason is `Kamui: invalid session`. Call `checkSessionEnded`; see [When a call fails](/guide/sessions#when-a-call-fails) | no when the fee estimate refused (the usual case); yes when the gateway refused the send |
| `RELAYER_BUSY` | 503 | The relayer's nonce was out of step: the fee estimate kept meeting new blocks, or the gateway refused the send before the pool. Or the gateway did not acknowledge the send and the chain has no such transaction. In every case nothing was sent and the nonce is free again. `retry-after: 1` | Send the same call again | no, released |
| `RELAYER_UNFUNDED` | 503 | The relayer cannot pay fees: an operator outage, logged as one | Retry later | no at the estimate; released if the send was refused |
| `RELAYER_VALIDATION_FAILED` | 503 | Starknet could not validate the relayer as the transaction sender. The operator should check its signer and account configuration | Retry later | no at the estimate; released if the send was refused |
| `SIGNED_FEE_BOUNDS_REQUIRED` | 503 | The node's estimate did not carry all three V3 resource bounds | Retry later | no |
| `PAYMASTER_SUBMISSION_UNCERTAIN` | 502 | The external paymaster did not answer cleanly: transport failure, a non-2xx, or a malformed answer. The transaction may have been sent | Check the chain before you sign another call | yes |
| `RPC_ERROR` | 502 | The Starknet node answered an error that is none of the above (a node 429 or 5xx, a duplicate transaction) | Before the send: retry later. After the send: the transaction may be in the pool; check the chain | no at the estimate; yes after the send |
| `UPSTREAM_UNAVAILABLE` | 502 | A node or service timed out or refused the connection | As `RPC_ERROR` | no at the estimate; yes after the send |
| `INTERNAL` | 500 | Anything unclassified, including a broken invariant (its own SCREAMING_CASE name is answered instead of `INTERNAL`) | Retry later; report it if it persists | unknown |
| `RESTORE_RECONCILIATION_REQUIRED` | 503 | The backend is being restored from a backup and does not pay for work until reconciled | Retry later | no |

### Your own route

| Code | Status | Meaning | What to do | Budget |
|---|---|---|---|---|
| `FORBIDDEN` | 403 | Your sponsor route refused the request before it reached Kamui. The [route in Sponsorship](/guide/sponsorship#your-sponsor-route) answers it until you write `isAllowed` | Write `isAllowed` (your login, a rate limit, an allow-list); show the user they cannot be paid for, not an outage | no |

A route that pays through [your own paymaster](/guide/sponsorship#paying-with-your-own-paymaster) answers with the codes on this page. The budget it spends is the one you have with your paymaster, not Kamui's.

### The SDK's own

| Code | Status | Meaning | What to do | Budget |
|---|---|---|---|---|
| `NETWORK` | 0 | The request got no answer: offline, CORS, DNS, a dropped connection or your own `send`'s timeout. `detail` is the error's text, `cause` the error | Check the chain for the session nonce before signing another call: the request may have reached the route | unknown |
| `HTTP_ERROR` | the answer's | An error answer without `{ error }`: your route, a proxy or a CDN error page. `message` is `sponsor: <status>` | Check your route's logs; pass the backend's status and body through unchanged | unknown |
| `NO_TRANSACTION_HASH` | the answer's | A 2xx without `transaction_hash` | Your route swallowed the body. The transaction was probably sent: check the chain | unknown |

## Codes the keychain receives

The keychain calls the same backend for the user's own account, through `sponsor()` as well, so these come back as `KamuiSponsorError` to the keychain and are painted on its screens. Your app sees them only indirectly, as `the keychain could not complete the request`.

### `/wallet/sponsor`: approving a session, changing owners and guardians

Owner-signed `execute_from_outside_v2` calls to the account's own management functions. Needs a durable funding ledger (PostgreSQL).

| Code | Status | Meaning | Budget |
|---|---|---|---|
| `BAD_ACCOUNT`, `BAD_CALLDATA` | 400 | As on `/sponsor`; also an account address of zero or out of range | no |
| `WALLET_OWNER_SIGNATURE_REQUIRED` | 400 | The signature is a session's four felts, not an owner's | no |
| `WALLET_OUTSIDE_WINDOW` | 400 | The window is not open now, or longer than 900 seconds. A slow approval can hit this: sign again | no |
| `WALLET_CALL_NOT_ALLOWED` | 400 | A call that is not in the management allow-list, to another contract, or with the wrong calldata shape; or a [sweep](/guide/account-classes) that mixes transfers with other calls, repeats a token, names two recipients or moves nothing | no |
| `SWEEP_TOKEN` | 400 | A sweep names a token the backend does not pay to move: not STRK, ETH or the operator's `SWEEP_TOKENS` | no |
| `SWEEP_FROM_CURRENT_CLASS` | 400 | A sweep from an account that already runs the current class | no |
| `SWEEP_RECIPIENT` | 400 | A sweep's recipient is not this user's own address under the current class, for an audience this backend serves | no |
| `SWEEP_RECIPIENT_NOT_DEPLOYED` | 400 | The user's new account is not deployed yet: create it first | no |
| `NFT_COLLECTION` | 400 | An NFT transfer from a contract the operator does not list in `NFT_COLLECTIONS`, or lists under the other token standard | no |
| `UPGRADES_DISABLED` | 403 | `propose_upgrade` or an execution, and the operator lists no class to upgrade to (`KAMUI_UPGRADE_CLASS_HASHES`). `cancel_upgrade` is paid for all the same | no |
| `UPGRADE_CLASS_NOT_ALLOWED` | 400 | `propose_upgrade` names a class the operator does not list | no |
| `UPGRADE_NOT_LISTED` | 400 | The move from the class the account runs now to the new one is not on the network's class list | no |
| `UPGRADE_STATE_UNREADABLE` | 503 | The node answered the account's identity or the class list with something else than expected | no |
| `WALLET_SESSION_TOO_LONG` | 400 | A session grant whose `valid_until` is more than the operator's maximum lifetime after now (30 days by default, `WALLET_SESSION_MAX_LIFETIME_SECONDS`) | no |
| `WALLET_SESSION_TOO_MANY_CALLS` | 400 | A session grant whose `max_calls` is above the operator's maximum (10,000 by default, `WALLET_SESSION_MAX_CALLS`) | no |
| `WALLET_SESSION_FEE_TOO_HIGH` | 400 | A session grant whose `max_fee_per_tx` is above the operator's maximum (5 STRK by default, `WALLET_SESSION_MAX_FEE_FRI`); 0, a paymaster-only session with every transaction sponsored, is always allowed | no |
| `ACCOUNT_NOT_DEPLOYED`, `WRONG_CLASS` | 400 | As on `/sponsor` | no |
| `REVERTED: <reason>` | 400 | The account refused at the fee estimate (a session key already registered, an owner already gone), or the gateway refused the send | no at the estimate; yes after |
| `WALLET_BAD_OWNER_SIGNATURE` | 401 | `is_valid_signature` reverted or did not answer `VALID` | no |
| `WALLET_NONCE_USED` | 409 | The outside nonce is already consumed: an earlier send went through | no |
| `FUNDING_ALREADY_DEBITED` | 409 | This account and nonce were paid for before (the debit id is the nonce), and the send's outcome is unknown | yes |
| `DURABLE_FUNDING_REQUIRED` | 503 | No durable funding ledger | no |
| `WALLET_CHAIN_MISMATCH` | 503 | The node's chain id is not the configured one | no |
| `RELAYER_BUSY`, `RELAYER_UNFUNDED`, `RELAYER_VALIDATION_FAILED`, `SIGNED_FEE_BOUNDS_REQUIRED` | 503 | As on `/sponsor`, except that only `RELAYER_BUSY` releases the paid nonce reservation | `RELAYER_BUSY` and `SIGNED_FEE_BOUNDS_REQUIRED` no; the other two no at the estimate, yes when the send was refused |
| `SPENDING_PAUSED`, `FUNDING_DISABLED`, `FUNDING_FEE_CEILING`, `FUNDING_CAP`, `ACCOUNT_FUNDING_CAP`, `EXTERNAL_SPENDING_CONTROLS_REQUIRED` | as above | The `wallet` operation's bounds. Removing owners, and revoking sessions or cancelling, each have a budget of their own (`operations.removal`, `operations.revocation`), so session approvals do not use them up. When one of these budgets is spent and the account holds enough STRK, the keychain offers to pay the fee from the account instead | no |
| `NFT_FUNDING_CAP`, `ACCOUNT_NFT_FUNDING_CAP` | 429 | The NFT transfers paid for in the period are used up, in all or for this account (`operations.nft`, a day by default), with `retry-after`. Other wallet operations are not affected | no |
| `WALLET_SUBMISSION_UNCERTAIN` | 502 | The relayer or paymaster answered without a valid hash, or the node failed after the debit | yes |
| `RPC_ERROR` | 502 | A node failure before the debit | no |

### `/wallet/upgrade/execute`: finishing an account upgrade

The relayer sends `execute_upgrade`, which the account accepts from anyone once the delays are over. The codes of `/wallet/sponsor` apply, without those about a signature, a window or an outside nonce, and these. The account asks the new class for its version only here, not at the proposal, so a class that is no newer Kamui account is `REVERTED: Upgrade: ...` on this route:

| Code | Status | Meaning | Budget |
|---|---|---|---|
| `UPGRADE_BAD_REQUEST` | 400 | A malformed `opId`, `newClass` or `data` | no |
| `UPGRADE_NOT_PENDING` | 409 | The account has no upgrade proposal with this id, or it was executed, was cancelled or has expired | no |
| `UPGRADE_NOT_READY` | 409 | The proposal's 48 hours or the class list's are not over | no |
| `FUNDING_ALREADY_DEBITED` | 409 | This proposal's execution was already paid for in this clock hour. Read the account; if it did not go through, try again in the next hour | yes |

### `/recovery/login`: finishing a login that waited

For an account whose owners set a waiting period for logins (account class version 2 or later, on Sepolia only so far).

| Code | Status | Meaning |
|---|---|---|
| `LOGIN_BAD_REQUEST`, `BAD_ACCOUNT` | 400 | A malformed key, signature or account |
| `ACCOUNT_NOT_DEPLOYED`, `WRONG_CLASS` | 400 | As on `/sponsor` |
| `LOGIN_NOT_WAITING` | 409 | No login of this key waits on the account: it was cancelled, replaced by another, ran out or is finished, or the class has no waiting period |
| `LOGIN_NOT_READY` | 409 | The waiting period is not over |
| `LOGIN_REFUSED` | 400 | The account refused the call, for example because the signature is for earlier owners |
| `LOGIN_RELAY_PENDING` | 409 | An earlier attempt is still in flight; it must fail on chain before another is paid |
| `LOGIN_STATE_UNREADABLE` | 503 | The node did not answer the reads the route needs |

The funding and relayer codes are those of `/recovery/guardian`.

### `/recovery/guardian`: guardian recovery

| Code | Status | Meaning |
|---|---|---|
| `GUARDIAN_BAD_REQUEST`, `BAD_ACCOUNT` | 400 | Not `initiate`, `finalize` or `clear`, or a malformed key, approval or account |
| `ACCOUNT_NOT_DEPLOYED`, `WRONG_CLASS` | 400 | As on `/sponsor` |
| `GUARDIAN_REFUSED` | 400 | The account refused the call (threshold not met, recovery not ready, an owner's veto), whichever error type the node reported the revert as. At the fee estimate, the usual case, nothing is paid; when the gateway refused the signed transaction at admission (a validation failure), the attempt is forgotten and the step can be sent again; any other refusal of the send leaves the attempt paid and the step `GUARDIAN_RELAY_PENDING` until its receipt or expiry shows it failed |
| `GUARDIAN_RELAY_PENDING` | 409 | An earlier attempt of this step is still in flight; it must fail on chain before another is paid |
| `FUNDING_ALREADY_DEBITED` | 409 | Another request paid for the same attempt first |
| `DURABLE_FUNDING_REQUIRED`, `WALLET_CHAIN_MISMATCH` | 503 | As on `/wallet/sponsor` |
| `GUARDIAN_STATE_UNREADABLE` | 503 | The node did not answer the reads the route needs (latest block, the earlier attempt's receipt, the nonce) |
| `SPENDING_PAUSED`, `FUNDING_DISABLED`, `FUNDING_FEE_CEILING`, `FUNDING_CAP`, `ACCOUNT_FUNDING_CAP` | as above | The `recovery` operation's bounds |
| `RELAYER_BUSY`, `RELAYER_UNFUNDED`, `RELAYER_VALIDATION_FAILED` | 503 | As on `/sponsor`. At the fee estimate nothing is paid; when the gateway refused the send at admission, the attempt and its debit are forgotten, so the step can be sent again |
| `RPC_ERROR` | 502 | Any other node failure. After the send the transaction may be in the pool and the attempt stays paid |

### `/registry/sessions`, `/registry/sessions/list`, `/registry/sessions/remove`: the session registry

Reached through the SDK's `registryClient`, which preserves the message `registry: <CODE>`.

| Code | Status | Meaning |
|---|---|---|
| `BAD_ACCOUNT`, `BAD_TIMESTAMP`, `BAD_NONCE`, `BAD_SIGNATURE_FORMAT` | 400 | Malformed request fields |
| `BAD_SESSION`, `BAD_PUBLIC_KEY`, `BAD_ORIGIN`, `BAD_APP_NAME`, `BAD_VALID_UNTIL`, `BAD_MAX_CALLS`, `BAD_MAX_FEE`, `BAD_CALLS`, `BAD_LIMITS` | 400 | A malformed session record (`put`) |
| `SESSION_EXPIRED` | 400 | The record's `validUntil` is already in the past. Not the wallet connector's `SESSION_EXPIRED`, which is a live session past its deadline |
| `ACCOUNT_NOT_DEPLOYED`, `WRONG_CLASS` | 400 | As on `/sponsor` |
| `STALE_TIMESTAMP` | 401 | The request's `timestamp` is outside the allowed clock skew |
| `BAD_SIGNATURE` | 401 | The account did not accept the owner's signature of the request |
| `REPLAYED` | 401 | The nonce was used before |
| `REGISTRY_FULL` | 409 | The account has as many stored sessions as the registry keeps |

### `/recover`, `/recover/status`, `/relay`, `/deploy`, `/deploy/authenticated`: sign-in, deployment and recovery

The keychain's `recover API: <CODE>` errors. `/recover` and `/deploy` are retired in favour of browser proving and authenticated deployment.

| Code | Status | Meaning |
|---|---|---|
| `CLIENT_PROVING_REQUIRED` | 410 | `/recover` no longer proves on the server; the keychain proves in the browser and uses `/relay` |
| `AUTHENTICATED_DEPLOYMENT_REQUIRED` | 410 | `/deploy` is retired; use `/deploy/authenticated` |
| `BAD_SIGNATURE_FORMAT`, `BAD_PUBLIC_KEY`, `BAD_BLINDING`, `BAD_PEPPER`, `BAD_ACCOUNT`, `BAD_NONCE`, `BAD_JOB_ID` | 400 | Malformed request fields |
| `BAD_JWT`, `UNSUPPORTED_ALG`, `BAD_PAYLOAD` | 400 | The id token cannot be split, is not RS256 with a `kid`, or lacks a claim |
| `WRONG_ISSUER`, `WRONG_AUDIENCE`, `TOKEN_EXPIRED`, `NONCE_MISMATCH`, `UNKNOWN_KID`, `BAD_SIGNATURE` | 400 | The token is not from a known issuer for this keychain, is expired, was not issued for this key and blinding, or its signature does not verify against the issuer's keys |
| `PEPPER_REQUIRED`, `KEY_PROOF_REQUIRED`, `WRONG_PEPPER` | 400 | Mainnet needs a pepper from the pepper service, with a proof of the new key; the pepper sent is not the one the service derives |
| `PEPPER_SERVICE: <code>` | 400 or 429 | The pepper service refused; its own code follows |
| `WRONG_ACCOUNT` | 400 | The account derived from the token and pepper is not the one named, under the current class or any [legacy class](/guide/account-classes) |
| `LEGACY_CLASS_NOT_DEPLOYABLE` | 400 | The account named is this user's address under a legacy class and is not deployed. Only the current class is deployed: sign in to the current class's address instead |
| `OVERRIDE_NOT_SUPPORTED`, `BAD_OVERRIDE` | 400 | `override` is not accepted here, or not a boolean |
| `BAD_PROOF`, `BAD_PROOF_FACTS`, `BAD_PROOF_PROFILE`, `PROOF_PROFILE_UNAVAILABLE`, `PROOF_TOO_RECENT`, `PROOF_MISMATCH` | 400 | The browser proof is malformed, for another profile or network, newer than the node allows, or does not match the request |
| `WRONG_CLASS`, `ACCOUNT_NOT_DEPLOYED` | 400 | As on `/sponsor` |
| `REVERTED: <reason>` | 400 | The relayer's `recover` call failed at the fee estimate or the send |
| `RELAYER_BUSY` | 503 | The relayer's nonce was out of step at the fee estimate; nothing was sent or paid. Start again |
| `DEPLOY_DISABLED` | 403 | Deployments are off on this backend |
| `KEY_NOT_IN_REGISTRY` | 409 | The issuer key that signed the token is not in the account class's registry yet, so the proof would fail: nothing is deployed. Try again once the key is written |
| `RECOVERY_JOB_NOT_FOUND` | 404 | No job with this id |
| `IN_PROGRESS` | 409 | An earlier job for this account has not finished. If the network dropped its transaction, this can last 10 minutes or more. Try again later |
| `JOB_CONFLICT` | 409 | The job id was already used with another request. Start again with a new job id |
| `RECOVERY_INTENT_CHANGED` | 409 | Another request for the same job recorded its transaction first; read the job's status |
| `RATE_LIMITED`, `DEPLOY_CAP` | 429 | The route's attempt limit, or the hourly deployment cap |
| `JWKS_UNAVAILABLE`, `PEPPER_SERVICE_UNAVAILABLE` | 502 | The issuer's keys or the pepper service could not be fetched |
| `DURABLE_JOURNAL_REQUIRED`, `RECOVERY_JOBS_FULL`, `TRANSACTION_NOT_ACCEPTED` | 503 | No durable journal, too many jobs, or the transaction did not reach acceptance |

A finished job's status carries `{ status: 'failed', error, httpStatus }` with one of the codes above, or:

| Code | Status | Meaning |
|---|---|---|
| `RECOVERY_REVERTED` | 400 | The recovery was accepted on chain and reverted |
| `RECOVERY_INVALID_PROOF` | 400 | The gateway refused the proof during admission; the transaction never entered the pool |
| `RECOVERY_INTERRUPTED` | 409 | The recovery's transaction can no longer land (the relayer's nonce moved past it); start again |
| `RECOVERY_SUPERSEDED` | 409 | An operator replaced the transaction |

## Every route

The route wrapper answers these before or around any handler. `retry-after` is set on every 429 and 503: `1` for `RELAYER_BUSY`, `60` otherwise.

| Code | Status | Meaning |
|---|---|---|
| `RESTORE_RECONCILIATION_REQUIRED` | 503 | The backend is being restored and refuses all POST work |
| `RATE_LIMITED` | 429 | Per-client or global attempt limit on the route |
| `BAD_REQUEST` | 400 | The body is not a JSON object with the route's string fields; `detail` names them |
| `NOT_FOUND`, `METHOD_NOT_ALLOWED` | 404, 405 | Unknown path, or GET on a POST route |
| `RPC_ERROR` | 502 | A Starknet node error the handler did not translate; the node's text is never echoed |
| `UPSTREAM_UNAVAILABLE` | 502 | A timeout or connection failure to a node or service |
| `INTERNAL` | 500 | Anything else. A broken server invariant answers its own name (for example `TRANSACTION_HASH_MISMATCH`) with 500 |

## On chain

A sponsored call that passes the sponsor checks can still revert. The account refuses, among others, a call outside the session's scope, an amount above a spending limit, an expired or revoked session, and a nonce outside the session's range.

To tell an ended session from the other refusals, call `checkSessionEnded` after the failure. See [When a call fails](/guide/sessions#when-a-call-fails).
