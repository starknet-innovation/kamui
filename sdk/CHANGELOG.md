# Changelog

## Unreleased

Added:

- `KamuiSponsorError`, thrown by `sponsor()` in place of a plain `Error`: `code` (the backend's code, `REVERTED` for `REVERTED: <reason>` with the reason in `detail`; `NETWORK` when the request never got an answer; `HTTP_ERROR` for an error answer without a code; `NO_TRANSACTION_HASH` for a 2xx without a hash), `status`, `retryAfterMs` from the `retry-after` header. `message` is unchanged (`sponsor: <error>`, `sponsor: <status>`), so apps that matched on it keep working. A failed `fetch` is now caught and thrown as `NETWORK` instead of the browser's raw `TypeError` or `AbortError`; the original error is `cause`, so code that checked `instanceof TypeError` or `name === 'AbortError'` should check `error.cause` instead. `retryAfterMs` falls back to the backend's defaults (1 s for `RELAYER_BUSY`, 60 s for other 429 and 503 answers) when the header is unreadable, as it is cross-origin unless the route sends `Access-Control-Expose-Headers: retry-after`.
- `describeSponsorError(code)`: `{ title, hint, retry: 'now' | 'later' | 'never' | 'check-chain', spent }` for every code the backend answers on `/sponsor` and `/wallet/sponsor`, with a generic answer for an unknown one; `SPONSOR_ERRORS` is the table; `parseRetryAfter(header)`.
- A time window and caller for session calls: `sessionCall` options `validFor`, `executeBefore`, `executeAfter` and `caller` (`SessionWindowOptions`), the same on `KamuiWallet.execute(calls, window?)` and as the wallet's `window` option, and as `sessionOutsideExecution`'s `window`. `sessionWindow(session, options?, now?)` computes the window; `DEFAULT_SESSION_CALL_VALID_FOR` is 600.
- `unmeteredSpendingEntrypoints(scope)` and `UNMETERED_SPENDING_ENTRYPOINTS`: the scope entries (`transfer_from`, `transferFrom`, `permit`, `set_approval_for_all`, `setApprovalForAll`, `safe_transfer_from`, `safeTransferFrom`) that move or release tokens without counting against any spending limit, for apps and the keychain to flag.
- `fetchPepper` option `timeoutMs` (default 15 s; past it a `KamuiServiceError` with code `TIMEOUT`), `completeLogin` option `confirmTimeoutMs` (default `DEFAULT_LOGIN_CONFIRM_TIMEOUT_MS`, 5 minutes, for the wait on the recovery transaction), `MAX_PEPPER` (`2^250 - 1`) exported, `safeServiceText(text, max?)` and `MAX_SERVICE_DETAIL_LENGTH`.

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

- `completeLogin` refuses an existing account whose class has no `get_owner_at` (owner slots) before the proof and the sponsored `recover`: such an account could be recovered but not used afterwards. New `KamuiReader.supportsOwnerSlots()`.

## 0.2.0 (2026-12-10)

First release on npm as `@starknetfoundation/kamui-sdk` (0.0.0 is a deprecated placeholder). Breaking compared with 0.1.0:

- `clientProofFacts(preimage, expectedMessage, chainId)` takes the network's chain id (felt). The proof's OS config hash is now checked against that network's pin (`v2ConfigFor`): Sepolia `0x57ed4d5e…dc57`, mainnet `0x5b3bc83b…e2d7a`. A network without a pin throws `prover: no proving profile for this network`.
- `browserRecoverBackend({ chainId, ... })` takes the network the caller is configured for, and refuses before any request or proof when its provider reports another network.

Added: `V2_MAINNET_CONFIG`, `v2ConfigFor(chainId)`.

## 0.1.0

First version.
