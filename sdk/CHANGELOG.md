# Changelog

## 0.6.0 (2027-01-01)

Added:

- `send: 'app'` on a connect request (`ConnectOptions.send`, and the `session` of `KamuiWallet`): your app pays for approving and renewing its sessions, through its own paymaster, instead of Kamui. The keychain hands the signed approval back; `finishConnectApproval` reads it, `sendSessionApproval` sends it and waits for the session, and `loadSessionApproval` finds one that had not landed before a reload. `connectApprovalWithPopup` is the popup form. `KamuiWallet` does all of it, and sends a refused approval again on the next `connect()` or `renew()`. A keychain that does not know the field sends the approval itself, as before.
- `pass` on a connect request (`ConnectOptions.pass`, and the `session` of `KamuiWallet`): a one-time sign-up pass that your server gets from Kamui's `/apps/pass`. A new user's account creation and sign-in then count against your app's own allowance instead of the limits all apps share; Kamui still pays. `browserRecoverBackend` takes a `pass` too, for a keychain of your own. An older keychain ignores it. `describeSponsorError` knows `APP_SIGNUPS_DISABLED`.
- `approvedSession({ account, calls })`: which session a signed call approves, for the server that is asked to pay for it.

## 0.5.1 (2026-12-29)

Added:

- `pendingRequestKind(store, fragment)`: with the page's fragment, the kind of the request the answer in it is for.

Fixed:

- `KamuiWallet.resume()` lost an answer when an older request of another kind was still pending. A user who left a one-off approval unanswered and then approved a renewal or a new session came back to `the answer is not for this request`.
- `KamuiWallet.resume()` lost the answer to a `beginSignMessage` of the app's own. It now leaves it in the address, for `finishSignMessage`.

## 0.5.0 (2026-12-28)

Added:

- `lang`, the app's language as a BCP 47 tag (`es`, `es-MX`), on the connect, execute and sign-message requests: `ConnectOptions.lang`, and `lang` on `beginExecute`, `beginSignMessage`, `executeWithPopup` and `signMessageWithPopup`. `KamuiWallet` takes a `lang` option and sends it with every keychain request it makes, unless the session request names its own. The keychain shows its screens in that language when it has it and the player's browser lists it too, and otherwise follows the browser. `isLanguageTag(value)` and `MAX_LANGUAGE_TAG_LENGTH` (35) say what is accepted; the keychain's parsers drop any other value instead of refusing the request.
- `executeRequestProblems(account, calls)` and `signMessageRequestProblems(chainId, typedData)`: why the keychain refuses an execute or sign-message request, as `RequestProblem` values (`{ code: 'TARGETS_ACCOUNT', entrypoint }`, `{ code: 'OUTSIDE_EXECUTION_AS_MESSAGE' }`, `{ code: 'NO_NETWORK' }`, `{ code: 'OTHER_NETWORK' }`), so a keychain can say it in the page's language. `describeRequestProblem(problem)` gives the English sentence. `executeProblems` and `signMessageProblems` still return the same English sentences, now built from these.
- Account upgrades, for accounts of a class that supports them: `proposeUpgradeCall`, `cancelUpgradeCall`, `executeUpgradeCall`, `supportsUpgrades`, `accountClassVersion`, `latestProposedUpgrade`, `upgradeOpState`, `upgradeStatus`, `classListAddress`, `classListReadyAt` and `CLASS_LIST_ADDRESSES`. `describeSponsorError` knows the backend's `UPGRADE_*` codes.
- `describeSponsorError` knows `APP_GRANT_SPENT` and `APP_GRANT_ENDED`, and the codes of the backend's app routes (`APPS_NOT_AVAILABLE`, `APP_MANAGED_BY_OPERATOR`, `BAD_GRACE_SECONDS`, `APP_LIMIT_REACHED`, `APP_OWNER_REQUIRED`, `BAD_APP_KEY`).
- `describeSponsorError` knows `NFT_COLLECTION`: the API does not pay to send an NFT of this collection. It also knows `NFT_FUNDING_CAP` and `ACCOUNT_NFT_FUNDING_CAP`, the budgets for sending NFTs.
- A waiting period for logins, for accounts of class version 2: `setLoginDelayCall`, `finishLoginCall`, `waitingLogin`, `loginDelayNotice`, `KamuiReader.loginDelay()` and `pendingLogin()`, and the limits `MIN_LOGIN_DELAY_SECONDS`, `MAX_LOGIN_DELAY_SECONDS`, `LOGIN_DELAY_NOTICE_SECONDS` and `LOGIN_FINISH_WINDOW_SECONDS`. Kamui's hosted keychain does not serve that version yet.
- `addOwnerKeepSessionsCall`: adds an owner without ending the account's sessions, on the same class version.
- Discord, Facebook and Twitch in the login functions, for a keychain of your own: `LoginProvider` has the three names, `exchangeDiscordCode` trades Discord's code for the token, and `parseLoginRedirect` takes the redirect's query as an optional last argument. The account's registry must know the issuer.
- `KamuiReader.liveGuardianOp(change)`: the guardian change that waits, if it can still be executed.

Changed:

- `browserRecoverBackend` also accepts proofs of StarkWare's next proof circuit (`V2_HEADER_9EC459A7`, new export). A network accepts one circuit at a time, so your prover must still match it.
- `deployedAccounts` also gives `classNow`, the class each account runs now. `classHash` stays the one it was deployed with.
- The login functions can answer with the status `'waiting'`, on an account whose owners set a waiting period. Code that lists every status must handle it.
- After a login, the owner set is read up to ten times before it fails, because a node can be a block behind.

Fixed:

- `paymasterInvoke` and `decodeOutsideExecution` write a call's arguments in hexadecimal. They were in decimal, which AVNU's paymaster reads as hexadecimal, so it refused every call with arguments; a call without any went through. What was signed does not change. Found by the first run against AVNU's software.

## 0.4.0 (2026-12-22)

Added:

- `paymasterInvoke(call, chainId)`: what a SNIP-29 paymaster needs to pay for a signed `execute_from_outside_v2` call, so an app can pay through its own paymaster instead of Kamui's `/sponsor`. Its `transaction` goes to starknet.js's `PaymasterRpc.executeTransaction` as it is. See [Paying with your own paymaster](../docs/guide/sponsorship.md#paying-with-your-own-paymaster). Tested against a fake paymaster so far, not a real one.
- `parseOutsideExecution(calldata, options?)` and `decodeOutsideExecution(calldata, chainId, options?)`, the decoder under it, now shared with the backend, and `OutsideExecutionError` with a `code`.

Changed:

- `KamuiWallet.execute` no longer waits for one sponsored call to be answered before it sends the next: only the nonce choice and the signature go one at a time. **Calls started together can now land in another order.** Put calls that depend on each other in one `execute`, or wait for the first to be confirmed; see [Sending several calls at once](../docs/guide/sessions.md#sending-several-calls-at-once).
- After a failed send whose outcome is unknown (`NETWORK`, `RPC_ERROR`, any error from a `sponsor` function that is not a `KamuiSponsorError` with a known refusal), `KamuiWallet` keeps the nonce reserved until the signed call has landed or expired. It used to sign the next call with the same nonce. A nonce the sponsor refused is still used by the next call. `connection.session.nonces` has a new optional field, `unsettled`, for the calls without a clear answer.
- `KamuiWallet` throws `SESSION_EXHAUSTED`, without marking the session as used up, while its last calls may still land.
- `KamuiWallet` stores the nonce place before it sends a call instead of after, and writes only that place into the stored connection, so a late answer cannot overwrite a renewed session. A store that cannot be written no longer makes `execute` fail.
- `UNMETERED_SPENDING_ENTRYPOINTS` grows from 7 to 19 names, so `unmeteredSpendingEntrypoints(scope)` reports more entries. Added: the `safe_transfer`, `safe_batch_transfer_from`, `batch_transfer_from`, `transfer_and_call`, `transfer_from_and_call` and `approve_and_call` families, each in snake case and camel case. The SDK does not throw for these names. The keychain refuses them in a session outside a reviewed preset; see [Token calls outside a preset](../docs/guide/sessions.md#token-calls-outside-a-preset).

## 0.3.0 (2026-12-21)

Added:

- `KamuiSponsorError`, thrown by `sponsor()` in place of a plain `Error`: `code` (the backend's code, `REVERTED` for `REVERTED: <reason>` with the reason in `detail`; `NETWORK` when the request never got an answer; `HTTP_ERROR` for an error answer without a code; `NO_TRANSACTION_HASH` for a 2xx without a hash), `status`, `retryAfterMs` from the `retry-after` header. `message` is unchanged (`sponsor: <error>`, `sponsor: <status>`), so apps that matched on it keep working. A failed `fetch` is now caught and thrown as `NETWORK` instead of the browser's raw `TypeError` or `AbortError`; the original error is `cause`, so code that checked `instanceof TypeError` or `name === 'AbortError'` should check `error.cause` instead. `retryAfterMs` falls back to the backend's defaults (1 s for `RELAYER_BUSY`, 60 s for other 429 and 503 answers) when the header is unreadable, as it is cross-origin unless the route sends `Access-Control-Expose-Headers: retry-after`.
- `describeSponsorError(code)`: `{ title, hint, retry: 'now' | 'later' | 'never' | 'check-chain', spent }` for every code the backend answers on `/sponsor` and `/wallet/sponsor`, with a generic answer for an unknown one; `SPONSOR_ERRORS` is the table; `parseRetryAfter(header)`.
- A time window and caller for session calls: `sessionCall` options `validFor`, `executeBefore`, `executeAfter` and `caller` (`SessionWindowOptions`), the same on `KamuiWallet.execute(calls, window?)` and as the wallet's `window` option, and as `sessionOutsideExecution`'s `window`. `sessionWindow(session, options?, now?)` computes the window; `DEFAULT_SESSION_CALL_VALID_FOR` is 600.
- `unmeteredSpendingEntrypoints(scope)` and `UNMETERED_SPENDING_ENTRYPOINTS`: the scope entries (`transfer_from`, `transferFrom`, `permit`, `set_approval_for_all`, `setApprovalForAll`, `safe_transfer_from`, `safeTransferFrom`) that move or release tokens without counting against any spending limit, for apps and the keychain to flag.
- `fetchPepper` option `timeoutMs` (default 15 s; past it a `KamuiServiceError` with code `TIMEOUT`), `completeLogin` option `confirmTimeoutMs` (default `DEFAULT_LOGIN_CONFIRM_TIMEOUT_MS`, 5 minutes, for the wait on the recovery transaction), `MAX_PEPPER` (`2^250 - 1`) exported, `safeServiceText(text, max?)` and `MAX_SERVICE_DETAIL_LENGTH`.

- One-off approvals the app sends itself: `beginExecute` and `executeWithPopup` take `send: 'app'`. The keychain then signs the transaction and hands it back unsent, and `finishExecute` returns `{ account, call }`, the owner-signed `execute_from_outside_v2` call for your own sponsor route, valid for ten minutes and accepted once by the account. Without `send` the answer is `{ transactionHash }` as before. `ExecuteApproval` is the type of either answer.
- `KamuiWallet` asks for `send: 'app'` when it has a `sponsor`, and sends the handed-back call through it (`resume()` in redirect mode, `approveInKeychain` in popup mode). A call it could not send stays in `unsentApproval`, and `sendApproved()` sends the same call again.
- `KamuiServiceError` (`service`, `code`, `status`, `detail`, `retryAfterMs`), thrown by the pepper service, recovery and registry clients; `KamuiSponsorError` extends it.
- `deployedAccounts(classHashes, claims, pepper, provider)` and `findDeployedAccount(...)`: the user's deployed accounts across several account classes, current class first.
- `SPONSOR_ERRORS` describes the new backend codes: `SPONSOR_NONCE_IN_FLIGHT`, `SPONSOR_NONCE_USED`, `SWEEP_TOKEN`, `SWEEP_RECIPIENT`, `SWEEP_RECIPIENT_NOT_DEPLOYED`, `SWEEP_FROM_CURRENT_CLASS`, `WALLET_SESSION_TOO_LONG`, `WALLET_SESSION_TOO_MANY_CALLS`, `WALLET_SESSION_FEE_TOO_HIGH`.

Changed:

- A session's sponsored call is valid for 600 seconds from signing (or until the session's `validUntil`, if sooner) instead of for the whole remaining session. Pass `executeBefore: connection.session.validUntil` for the old window. The caller is still anyone unless `caller` is given.
- `fetchPepper` refuses a pepper above `MAX_PEPPER` (`INVALID_PEPPER`), which no recovery file could hold, and no longer waits without bound for the service; `completeLogin` no longer waits without bound for the recovery transaction (`login: the recovery transaction <hash> was sent but not confirmed within ...`).
- `KamuiReader` throws `reader: unexpected answer from <entrypoint>: <n> felts, expected at least <m>` on a short answer (another account class, a truncated answer) instead of a `TypeError` on an undefined felt.
- A service's free text is no longer put into an error message as is. `KamuiServiceError.message` keeps `<service>: <code>` and `<service>: <code>: <detail>` for a code shaped like the backend's (upper case, digits, underscores), with the detail cleaned of control characters and cut at 120 characters; an `error` that is not shaped like a code reads as `<service>: <status>`. `code` and `detail` hold what was sent.

Breaking:

- Removed the iframe (`frame`) transport mode: deleted `sdk/src/frame.ts` and its exports, removed `mode: 'frame'` from `KamuiWallet`, removed the `framed` WebAuthn `crossOrigin` bypass from `checkClientData`, `webauthnPayload`, and `passkeyOwnerSigner`, and removed the keychain `/frame` route. Use `mode: 'redirect'` (default) or `mode: 'popup'` instead.
- Pruned deleted owner kinds (`P256`, `SECP256K1`, `EIP712_SECP256K1`, `ED25519`, `JWT_ES256`, `JWT_ES256_APPLE_SUB`) from `OWNER_KINDS`, `ownerKindName`, `OWNER_VALIDATE_GAS`, and `placeholderPayload`, and removed `EVM_KINDS`, `evmTypedData`, `eip712Digest`, `evmDigest`, `passkeysAvailable`, and the `typed_data` / `envelope` option of `evmOwnerSigner` (which now signs `EIP191_SECP256K1` via `personal_sign` only).
- Removed leftover `IVerifierRegistry` plumbing (`VERIFIER_TIMELOCK_SECONDS`, `proposeVerifierClassCall`, `executeVerifierClassCall`, `cancelRegistryOpCall`, `verifierOpId`, `verifierOpPayload`, `KamuiReader.verifierProposal`, and `KamuiReader.liveOp`). All four shipped verifier kinds (`STARK`, `WEBAUTHN_P256`, `STARK_SNIP12`, `EIP191_SECP256K1`) are pinned in the account class.

Fixed:

- `normalizeP256Signature` throws a `TypeError` for a signature that is not an object or whose `r` and `s` are not bigints, and `isOnP256` returns `false` for coordinates that are not bigints, instead of computing with other types.
- `KamuiWallet`: a disconnect during `resume()`, `connect()` or a popup is not undone by the late answer of the session check or the popup.
- `completeLogin` refuses an existing account whose class has no `get_owner_at` (owner slots) before the proof and the sponsored `recover`: such an account could be recovered but not used afterwards. New `KamuiReader.supportsOwnerSlots()`.

## 0.2.0 (2026-12-10)

First release on npm as `@starknetfoundation/kamui-sdk` (0.0.0 is a deprecated placeholder). Breaking compared with 0.1.0:

- `clientProofFacts(preimage, expectedMessage, chainId)` takes the network's chain id (felt). The proof's OS config hash is now checked against that network's pin (`v2ConfigFor`): Sepolia `0x57ed4d5e…dc57`, mainnet `0x5b3bc83b…e2d7a`. A network without a pin throws `prover: no proving profile for this network`.
- `browserRecoverBackend({ chainId, ... })` takes the network the caller is configured for, and refuses before any request or proof when its provider reports another network.

Added: `V2_MAINNET_CONFIG`, `v2ConfigFor(chainId)`.

## 0.1.0

First version.
