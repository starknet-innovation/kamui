# SDK reference (app side)

The functions an app uses, from `@starknetfoundation/kamui-sdk` ([`sdk/src/keychain.ts`](https://github.com/starknet-innovation/kamui/blob/main/sdk/src/keychain.ts) and neighbours). The SDK also holds the keychain's own helpers (login, registry, pepper); apps don't need those. [Owners and signers](#owners-and-signers) sit in between: an app that lets a user act as an owner, with a passkey or a Starknet wallet, uses them.

## Connecting

### `beginConnect(options, store): string`

Creates a session key pair, stores the pending request in `store` (`kamui.pending`), and returns the keychain URL to navigate to. Options: see [Sessions](/guide/sessions#what-you-ask-for); `lang` is the app's language as a BCP 47 tag (`es`, `es-MX`), which the keychain shows its screens in when it has it ([protocol](/reference/protocol#connect)). `pass` is a one-time [sign-up pass](/guide/sponsorship#your-own-sign-up-allowance) from your server. With `preset` (see [Presets](/guide/presets)), `calls` may be left out; the SDK throws when a request has neither, and when `override` is set without `preset`.

### `finishConnect(fragment, store): Connection | null`

Reads the keychain's answer from `location.hash`. Returns `null` when the fragment holds no answer. Throws when the user denied, the keychain reported an error, or the answer does not match the pending request. On success stores the connection (`kamui.connection`).

```ts
type Connection = {
  account: string;
  chainId: string;
  classHash: string;
  session: {
    privateKey: string;
    publicKey: string;
    validUntil: number;
    maxCalls: number;
    /** The scope the session covers: what was asked for, or the preset's scope when one applied. Absent on a connection stored by an older SDK. */
    calls?: { to: string; entrypoint: string }[];
    nonces?: { base: string; next: number; exhausted?: boolean; unsettled?: [offset: number, executeBefore: number][] }; // kept by sessionCall and KamuiWallet
  };
};
```

### `finishConnectApproval(fragment, store): ConnectApproval | null`

For a request made with `send: 'app'`, in place of `finishConnect`: your app [pays for the approval](/guide/sponsorship#paying-for-session-approvals). Returns `{ connection, call }`. `call` is the owner-signed `execute_from_outside_v2` call that puts the session on the account; until it has landed the session does not exist, so the connection is not stored. It is kept in `store` under `kamui.approval`, and `loadSessionApproval(store)` returns it after a reload, for as long as the account would take it (ten minutes). `call` is `null` when there is nothing to send: the keychain sent the approval itself, or it had landed before. The connection is stored then.

### `sendSessionApproval(approval, { sponsor, provider, store, timeoutMs?, pollMs? }): Promise<Connection>`

Sends that call through `sponsor` (your route's URL, or a function that returns the transaction hash), waits until the account has taken it, stores the connection and returns it. It throws what your route refused with, or an error when the approval was undone on chain or had not landed after `timeoutMs` (60 seconds). Calling it again is safe: the account takes the approval once.

### `beginExtend(connection, options, store): string`

Like `beginConnect`, but for the session key `connection` already holds: the user is asked to renew that session instead of approving a new key. Same options, same answer, read by `finishConnect`. The stored connection is replaced only when the user approves. See [Renewing a session](/guide/sessions#renewing-a-session).

### `loadConnection(store): Connection | null`

The stored connection, without checking it on chain.

### `isConnectionAlive(connection, provider): Promise<boolean>`

Whether the session still exists on the account and has not expired. It ends on any change of devices.

### `watchSession(connection, provider, onEnded, options?): () => void`

Calls `onEnded({ reason, transactionHash?, blockNumber? })` once when the session ends, then stops. Returns a function that stops it early. Expiry is a local timer; revocation and device changes come from the account's events, polled with `starknet_getEvents` or pushed over a WebSocket. See [Being told when it ends](/guide/sessions#being-told-when-it-ends).

| Option | Default | |
|---|---|---|
| `pollIntervalMs` | `30000` | Time between two reads of the account's events |
| `channel` | none | A starknet.js `WebSocketChannel`. Events are pushed and nothing is polled; falls back to polling if the subscription cannot be opened |
| `onError` | none | Called with a failed read. The watcher retries at the next interval |
| `now`, `timers` | system | Clock (unix seconds) and timers, for tests |

`reason` is `expired`, `revoked`, `all-revoked`, `owners-changed`, `replaced` or `gone`; [Being told when it ends](/guide/sessions#being-told-when-it-ends) says how each one is seen. A renewal by this app reads as `replaced` to a watcher holding the connection from before it: see `renewedConnection`.

### `checkSessionEnded(connection, provider, now?): Promise<SessionEnd | null>`

One look: `null` while the session is alive, else `{ reason }` with `expired` (decided locally), `replaced` or `gone`. For use after a failed call.

### `renewedConnection(connection, store): Connection | null`

After a `replaced`: the stored connection, if it is for the same account and session key with another deadline, which is what a renewal through `beginExtend` leaves in the store. `null` when the store holds nothing newer. See [Renewals and the watcher](/guide/sessions#renewals-and-the-watcher).

### `isSessionRefusal(error): boolean`

Whether an error carries the account's `Kamui: invalid session` refusal, as text or as the felt a node prints. The account gives it for an ended session, a call outside the scope and a nonce outside the session's range; follow it with `checkSessionEnded`. `false` proves nothing: a relayer may not pass the reason on, and a self-paid transaction is refused at validation without it.

### `sessionEventTracker(session)`, `SESSION_END_EVENT_KEYS`

For your own event source. `SESSION_END_EVENT_KEYS` is the `keys` filter for `starknet_getEvents` or `starknet_subscribeEvents` on the account's address. `sessionEventTracker({ publicKey, validUntil })` returns `{ push(event), ended }`: push the events in the order they were emitted and read `ended` (`null`, or the reason).

### `saveConnection(connection, store): boolean`

Writes `connection` over the stored one, only if the store still holds a connection with the same session key and deadline. For keeping `connection.session.nonces` across reloads when you do not pass `{ store }` to `sessionCall`.

### `forgetConnection(store): void`

Removes the connection and any pending request. Does not revoke the session on chain; the user does that from the keychain.

### `pendingRequestKind(store, fragment?): 'connect' | 'execute' | 'signMessage' | null`

Which answer the app is waiting for. Call it before `finishConnect`/`finishExecute`/`finishSignMessage` to pick the right one. From SDK 0.5.1, pass `location.hash` too: the answer names its request, so one the user walked away from cannot hide a later one of another kind.

### `unmeteredSpendingEntrypoints(scope): ScopedCall[]`

The entries of a session scope whose entry point is one of [`UNMETERED_SPENDING_ENTRYPOINTS`](#constants): calls that move or release tokens and that no spending limit counts, since the account meters `SPENDING_ENTRYPOINTS` only. The SDK does not throw for them; the keychain refuses them [outside a reviewed preset](/guide/sessions#token-calls-outside-a-preset). For an `entrypoints` scope the entries come back with `to: '*'`; a scope of kind `any` is `[{ to: '*', entrypoint: '*' }]`. See [Entry points a limit does not meter](/guide/sessions#finding-the-entries-no-limit-meters).

## Sending

### `sessionCall(connection, calls, provider, options?): Promise<{ call, offset } | null>`

Signs `calls` with the session key as a sponsored outside execution and returns the `execute_from_outside_v2` call to hand to a relayer. Returns `null` when the session's `maxCalls` sponsored nonces are used. The call is valid for 600 seconds from signing, or until the session's `validUntil` if sooner, for any caller (see [How long a signed call stays valid](/guide/sessions#how-long-a-signed-call-stays-valid)).

It finds a free session nonce and records its place in `connection.session.nonces`, so later calls on the same object cost two reads. Options:

| Option | |
|---|---|
| `store` | The store the connection is kept in. The place is saved there as well, so it survives a reload. |
| `fromOffset` | Never use a nonce below this offset. A number in place of `options` means the same. |
| `scanGaps` | Default `true`: before answering `null`, read every nonce not read yet, in case one was skipped. `false` answers `null` as soon as the end of the range is found used. |
| `validFor` | Seconds the call stays valid for, from now (default `DEFAULT_SESSION_CALL_VALID_FOR`, 600). Clamped to the session's `validUntil`. |
| `executeBefore` | Unix seconds the call is valid strictly before, taken as is; `validFor` is then ignored. `connection.session.validUntil` gives the longest window. |
| `executeAfter` | Unix seconds the call is valid strictly after (default 0). |
| `caller` | The only address that may submit the call (default `ANY_CALLER`). |

### `sessionWindow(session, options?, now?): { caller, executeAfter, executeBefore }`

The window `sessionCall` signs for, from the same options: `executeBefore` as given, else `now + validFor` clamped to `session.validUntil`. Throws on a window that can never pass (`executeBefore` not after `executeAfter`) or a `validFor` that is not a positive number. `sessionOutsideExecution` takes the same options as its `window`.

### `nextSessionNonce(reader, sessionPublicKey, maxCalls, fromOffset = 0, options?): Promise<{ nonce, offset } | null>`

The search `sessionCall` uses, for apps that build outside executions themselves. `options.hint` is the offset to try first; `options.scanGaps` and `options.concurrency` (default 8) control the last-resort scan. With `n` nonces used in order it reads the account about `2·log2(n)` times, once with a good hint. The nonce returned is always one the account reported unused.

### `sponsor(url, call, send?): Promise<string>`

`POST {url}` with `{ account, calldata }` and returns `transaction_hash`. It throws a [`KamuiSponsorError`](#kamuisponsorerror) on an error answer, a failed request or an answer without a hash. `send` defaults to `fetch`; pass your own to add headers server-side.

### `KamuiSponsorError`

What `sponsor()` throws since SDK 0.3.0, with `code`, `status`, `retryAfterMs`, `detail` and `message`. The fields and every code: [Errors](/reference/errors#from-the-sponsor-route).

### `describeSponsorError(code): { title, hint, retry, spent }`

What a code means and what to do, for every backend code and generically for one it does not know. The values of `retry` and `spent` are described in [Errors](/reference/errors#from-the-sponsor-route). `SPONSOR_ERRORS` is the table; `parseRetryAfter(header)` reads a `retry-after` value as milliseconds.

### `paymasterInvoke(call, chainId): PaymasterInvoke`

Turns the signed `execute_from_outside_v2` call that `KamuiWallet` hands to its `sponsor` function (and that `sessionCall` and `finishExecute` return) into what a SNIP-29 paymaster needs. Takes a session's signature, an owner's `[r, s]` or an owner envelope. Meant for a server: see [Paying with your own paymaster](/guide/sponsorship#paying-with-your-own-paymaster).

| Field | |
|---|---|
| `transaction` | The first argument of starknet.js's `PaymasterRpc.executeTransaction`: `{ type: 'invoke', invoke: { userAddress, typedData, signature } }` |
| `account` | The Kamui account the call runs on |
| `typedData` | The SNIP-12 typed data; it hashes to what was signed when `chainId` is the network it was signed for |
| `signature` | The signature, unchanged |
| `calls` | `{ contractAddress, selector, calldata }[]`, unchanged. The signed payload holds selectors, so compare with `hash.getSelectorFromName(name)` |
| `nonce`, `executeAfter`, `executeBefore` | The SNIP-9 nonce, and the window in unix seconds |

It checks the shape of the call, not its signature. It throws an `OutsideExecutionError`, whose `code` is `NOT_OUTSIDE_EXECUTION` (another entry point), `BAD_ACCOUNT`, `BAD_CALLDATA`, `BAD_OUTSIDE_WINDOW` or `PAYMASTER_CALLER_MUST_BE_ANY` (the call names its caller).

### `approvedSession({ account, calls }): ApprovedSession | null`

For a server that pays for session approvals: what `paymasterInvoke`'s result approves, or `null` when it is anything other than one session with its spending limits. `{ publicKey, validUntil, maxCalls, maxFeePerTx, scope }`, where `scope` is every `{ contractAddress, selector }` the session may call. Compare it with what your app asks for before you pay.

### `parseOutsideExecution(calldata, { anyCaller? }?)`, `decodeOutsideExecution(calldata, chainId, { anyCaller? }?)`

The decoder under `paymasterInvoke`, which Kamui's backend uses too. `parseOutsideExecution` returns the fields (`caller`, `nonce`, `executeAfter`, `executeBefore`, `calls`, `signature`); `decodeOutsideExecution` adds `typedData`. `anyCaller: false` accepts a call that names its caller.

### `createSessionAccount({ provider, address, sessionPrivateKey, validUntil }): SessionAccount`

A starknet.js `Account` that signs as the session and pays its own fees (needs `maxFeePerTx > 0`). Fee estimates always run validation.

## One-off approvals

### `beginExecute({ keychainUrl, redirectUri, appName?, lang?, calls, send? }, store): string`

Stores the pending request (`kamui.pending.execute`) and returns the keychain URL that asks the user to approve `calls` with the account's full authority. With `send: 'app'`, the keychain hands the signed transaction back instead of sending it.

### `finishExecute(fragment, store): { transactionHash } | { account, call } | null`

Reads the answer. Throws if the user denied or the keychain reported an error. `{ transactionHash }`: the keychain sent it. `{ account, call }`, for a request with `send: 'app'`: the owner-signed `execute_from_outside_v2` call, not yet sent; send it with `sponsor(url, call)` within ten minutes. The account accepts it once, so sending it again after an uncertain failure cannot run it twice.

## Signing messages

### `sessionSignTypedData(connection, typedData): string[]`

Signs SNIP-12 typed data with the session key, as the connected account: `[session_pubkey, r, s, valid_until]`. No prompt and no transaction. The account's `is_valid_session_message` accepts it while the session exists and has not expired.

### `beginSignMessage({ keychainUrl, redirectUri, appName?, lang?, typedData }, store): string`

Stores the pending request (`kamui.pending.sign`) and returns the keychain URL that asks the user to sign `typedData` with their account's owner key. Needs no session. The typed data must be SNIP-12 revision 1 and its domain must name the account's network.

### `finishSignMessage(fragment, store): { account, chainId, signature } | null`

Reads the answer. `signature` is `[r, s]` from a device key, or an owner envelope of 5 to 128 felts from a passkey or a Starknet wallet (see [Owners](/guide/owners#the-envelope)). Treat it as opaque and verify it with `verifyMessageSignature`. Throws if the user denied or the keychain reported an error.

### `verifyMessageSignature(provider, account, typedData, signature): Promise<boolean>`

Verifies owner signatures through SRC-6 `is_valid_signature`.

### `verifySessionMessageSignature(provider, account, typedData, signature): Promise<boolean>`

Verifies app authentication through `is_valid_session_message`. This requires an account class with the dedicated entry point. Check the app domain and challenge on your server. Verification confirms the signature of a live session key. A session key can sign challenges for any app domain, so use owner approval to establish app-specific user consent.

### `typedDataHash(typedData, account): string`

The SNIP-12 message hash the account signs. It commits to the account address.

## Wallet interface

The helpers above, behind the interface wallet libraries expect. Walkthrough: [Starknet Start](/examples/starknet-start).

### `new KamuiWallet({ keychainUrl, provider, session, sponsor?, window?, store?, page?, mode?, popup?, lang? })`

A get-starknet-style wallet object (`id`, `name`, `version`, `icon`, `request`, `on`, `off`) for one session. With `send: 'app'` in `session`, the wallet also sends the session's approval through `sponsor`: see [Paying for session approvals](/guide/sponsorship#paying-for-session-approvals). `lang` is the app's language as a BCP 47 tag: the wallet sends it with every keychain request (connect, renew, `approveInKeychain`), unless `session` names its own `lang`.

| Member | |
|---|---|
| `resume(): Promise<Connection \| null>` | Once per page load: reads the keychain's answer, loads the stored connection, checks it on chain. Never redirects, never throws. |
| `connect(): Promise<Connection>` | Settles at once with a live session. Otherwise, in redirect mode, navigates to the keychain and never settles; in popup mode, settles with the keychain's answer. |
| `renew(): Promise<Connection>` | Renews the session under the same key, with the `session` option's terms. In redirect mode it navigates to the keychain and never settles; `resume()` picks up the renewed session. In popup mode it settles with it. Use it on `SESSION_EXHAUSTED`, or before the session expires. |
| `disconnect(): void` | Forgets the session key and emits `accountsChanged` with `[]`. |
| `execute(calls, window?): Promise<{ transaction_hash }>` | Sends calls inside the session, sponsored if `sponsor` is set. Sponsored calls are signed in order and sent without waiting for each other, so they can land in another order: see [Sending several calls at once](/guide/sessions#sending-several-calls-at-once). The place in the session's nonces is kept on the connection and in `store`. A sponsored call is valid for 600 seconds (capped at the session's `validUntil`) for any caller; `window` takes `sessionCall`'s `validFor`, `executeBefore`, `executeAfter` and `caller`, on top of the wallet's `window` option. |
| `signTypedData(typedData): string[]` | Signs an app authentication message with the session key (`sessionSignTypedData`). Refuses a message whose domain names another chain. Locally instantiated session accounts also use this signature format for `signMessage`. |
| `watch(onEnded?, options?): () => void` | `watchSession` for the live session. When it ends the wallet disconnects (emitting `accountsChanged` with `[]`), keeps the reason in `lastEnd` and calls `onEnded`. A renewal stored by this app is carried on with, not reported. Returns a stop function. |
| `approveInKeychain(calls, appName?): Promise<{ transactionHash }>` | One transaction with the account's full authority. With a `sponsor`, the keychain hands the signed transaction back and the wallet sends it through `sponsor`; without one, the keychain sends it. In redirect mode it navigates to the keychain's `/execute` page and never settles; `resume()` then sends it and fills `lastApproved`. In popup mode it settles with the hash. |
| `unsentApproval`, `sendApproved(): Promise<{ transactionHash }>` | An approved transaction that `sponsor` could not send, kept with its signature, and a way to send it again. It stays valid for ten minutes from the approval, and the account accepts it once. |
| `account(provider?)` | A starknet.js account whose `execute` is the wallet's. |
| `request({ type, params })` | The wallet API. `wallet_signTypedData` returns `UNSUPPORTED` because it requires owner approval. |
| `connection`, `error`, `lastApproved`, `lastEnd` | The live session, why the last trip to the keychain failed, the hash of a one-off transaction just approved, and how a watched session ended. |

`page` replaces how the wallet reads the URL fragment and navigates (`fragment`, `clearFragment`, `redirectUri`, `navigate`); the default uses `window`. Tests pass their own.

`mode` is `'redirect'` (default) or `'popup'`: how the keychain is shown for `connect`, `renew` and `approveInKeychain`. `popup` carries the [`PopupOptions`](#popupoptions) for it. A blocked popup falls back to the redirect as `connectWithPopup` does.

`window` sets the time window and caller of every sponsored call the wallet signs (`SessionWindowOptions`: `validFor`, `executeBefore`, `executeAfter`, `caller`); each `execute` can override it.

### `KamuiWalletError`

`code` is `NOT_CONNECTED`, `OUT_OF_SCOPE` (with `calls`), `SESSION_EXHAUSTED`, `SESSION_EXPIRED` or `UNSUPPORTED`; see [Errors](/reference/errors#from-the-wallet-connectors).

### `callsOutsideSession(connection, calls): Call[]`

The calls the session's stored scope does not cover. Empty when the connection has no stored scope.

### `injectKamuiWallet(wallet, target = globalThis): () => void`

Sets `target.starknet_kamui`, dispatches `starknet:announceWallet` with the wallet, and answers `starknet:requestWallets` with it, while `target` has events. Returns how to undo it; the undo leaves a newer wallet under the same key alone.

### `@starknetfoundation/kamui-sdk/starknet-start`

`new KamuiStandardWallet(options | wallet, { watch? })` is a wallet-standard wallet (`WalletWithStarknetFeatures`) over a `KamuiWallet` (`.wallet`), for Starknet Start's `extraWallets` and for starknet.js's `WalletAccountV6`.

| Member | |
|---|---|
| `features['standard:connect'].connect({ silent? })` | With a live session, settles with its account. Without one: `silent` settles with no accounts and stays on the page; otherwise navigates to the keychain and never settles. |
| `features['standard:disconnect'].disconnect()` | Forgets the session key. |
| `features['standard:events'].on('change', listener)` | Called with the account on connect, and with no accounts on disconnect and when the watched session ends. |
| `features['starknet:walletApi'].request(call)` | The wallet API, as `KamuiWallet.request`; declare, deploy, watch-asset, add-chain and STRK20 requests are refused with `UNSUPPORTED`. |
| `accounts`, `chains` | The session's account and chain (`starknet:0x…`) once connected; empty before. |
| `lastEnd` | How the watched session ended. |

`watch` is on by default (`watchSession` every 30 seconds while connected); pass its options, or `false`.

`registerKamuiStandardWallet(wallet, target = window): () => void` lists the wallet with every wallet-standard app on the page: it dispatches `wallet-standard:register-wallet` and answers `wallet-standard:app-ready`, as `@wallet-standard/wallet`'s `registerWallet` does, without the dependency. Returns how to unlist it everywhere. Does nothing without a window.

`useKamuiReconnect(wallet)` completes the connection after a page load and returns `{ isResuming, error, lastApproved }`. This entry point needs `@starknetfoundation/starknet-start-react` 2, `@starknet-io/get-starknet-core` 6 and React 19, which the rest of the SDK does not.

## Popup mode

The keychain's requests, in a popup, without leaving the page. See [Popup mode](/guide/popup).

### `connectWithPopup(options, store, popup?): Promise<Connection>`

Opens the keychain's `/connect` page in a popup and resolves with the connection, which is also stored (`kamui.connection`). `options` are those of `beginConnect`. The pending request stays in memory. Must be called synchronously from a user action.

### `extendWithPopup(connection, options, store, popup?): Promise<Connection>`

`beginExtend` in a popup: renews `connection`'s session under its key, and resolves with the renewed connection, also stored.

### `executeWithPopup({ keychainUrl, redirectUri, appName?, lang?, calls, send? }, store, popup?): Promise<{ transactionHash } | { account, call }>`

The same for one approved transaction, resolving as `finishExecute` returns. Without `send` it is always `{ transactionHash }`.

### `signMessageWithPopup({ keychainUrl, redirectUri, appName?, lang?, typedData }, store, popup?): Promise<{ account, chainId, signature }>`

The same for one owner-signed message. Verify the signature as after `finishSignMessage`.

### `relayPopupResult(): boolean`

Call first on the page `redirectUri` names. Returns `true` when the page is the end of a popup request: it has relayed the answer and is closing. Returns `false` otherwise.

### `PopupOptions`

| Option | Default | Meaning |
|---|---|---|
| `timeoutMs` | 10 minutes | How long to wait for the answer |
| `signal` | none | An `AbortSignal`; aborting closes the popup and rejects with `aborted` |
| `fallback` | `'redirect'` | What a blocked popup does: `'redirect'` navigates as `beginConnect` would (the promise never settles), `'none'` rejects with `blocked` |
| `features` | `popup,width=480,height=720` | The `window.open` features. Never `noopener` or `noreferrer` |
| `pollMs`, `closedGraceMs` | 500, 1000 | How often a closed popup is looked for, and how long an answer is still awaited after one |

### `KeychainPopupError`

Thrown when a popup request ends without an answer. `code` is `'blocked'`, `'closed'`, `'timeout'` or `'aborted'`; see [Errors](/reference/errors#from-popup-mode).

## Owners and signers

Owners of several kinds, from [`sdk/src/signers.ts`](https://github.com/starknet-innovation/kamui/blob/main/sdk/src/signers.ts) and [`sdk/src/ownerAccount.ts`](https://github.com/starknet-innovation/kamui/blob/main/sdk/src/ownerAccount.ts). The concepts are in [Owners](/guide/owners).

### `OwnerSigner`

`{ kind, pubkey: string[], sign(messageHash): Promise<string[]> }`. `sign` returns the kind's bare payload; `ownerEnvelope` wraps it.

### `starkOwnerSigner(privateKey): OwnerSigner`

A device key. Payload `[r, s]`, the same signature the account accepts untagged.

### `passkeyOwnerSigner({ credentialId, publicKey, rpId, origin?, timeoutMs?, onSignCount? }): OwnerSigner`

A passkey. `sign` asks the authenticator for an assertion over the hash and returns the verifier's payload after checking it locally: for `rpId` and `origin`, by the named credential, user-verified, within the verifier's size bounds, strict DER, low-s, and verifying under `publicKey`. `onSignCount` receives the authenticator's counter after each signature.

### `walletOwnerSigner({ account, chainId, starkPublicKey, walletAddress, signTypedData, selectedAddress? }): OwnerSigner`

A Starknet wallet. Pubkey `[starkPublicKey, walletAddress]`; payload `[r, s]` over `approvalTypedData`, obtained through `signTypedData` (the app's `wallet_signTypedData`) and normalised with `normalizeWalletSignature`. With `selectedAddress`, the wallet's selected account is checked against `walletAddress` before and after signing.

### `evmOwnerSigner({ provider, address, publicKey? }): OwnerSigner & { publicKey() }`

An Ethereum wallet through EIP-1193 (`window.ethereum`), signing with `personal_sign` under `EIP191_SECP256K1`. Payload `[r_low, r_high, s_low, s_high, y_parity]`, `s` in low form. `pubkey` throws until the wallet has signed once or `publicKey` was given; `publicKey()` returns the point or `undefined`. A signature from another address or another key is refused.

### `parseEvmSignature(hex): EvmSignature`, `evmSignatureFelts(sig): string[]`, `recoverEvmPublicKey(digest, sig): EvmPublicKey | null`, `verifyEvmSignature(digest, sig, key): boolean`

The 65 bytes a wallet returns, folded to low `s` (`v` 27, 28, 0 or 1 accepted), and secp256k1 recovery over a 32-byte digest.

### `eip191Digest(messageHash): Uint8Array`

What the `EIP191_SECP256K1` verifier recomputes from the hash: the `personal_sign` digest (`keccak("\x19Ethereum Signed Message:\n32" || hash)`).

### `evmAddressOf(key): string`, `evmPubkeyFelts(key): string[]`, `evmPublicKeyFromFelts(pubkey): EvmPublicKey`

The 20-byte address of a point, and the `[x_low, x_high, y_low, y_high]` form the account stores.

### `proposedOps(account, receipt): ProposedOp[]`

Reads the `OpProposed` events emitted by `account` in a transaction receipt (op id, op kind, payload hash, and `validAfter`).

### `createOwnerAccount({ provider, address, owner, slot, validateGas? }): OwnerAccount`

A starknet.js `Account` that signs the envelope for `owner` in `slot`. Its fee estimate uses a placeholder signature with validation skipped and adds `validateGas` (default `OWNER_VALIDATE_GAS[kind]`) to the L2 gas bounds, so the owner is asked to sign once, at `execute`.

For a custom signer kind on an older account, supply `validateGas` based on that verifier's measured validation cost. The SDK provides built-in bounds only for the four supported owner kinds.

### `registerPasskey({ rpId, rpName, account, label, excludeCredentialIds?, timeoutMs? }): Promise<PasskeyRecord>`

Registers a passkey for `account`: ES256 only, resident, user-verified, no attestation, the account address as user handle. Returns `{ credentialId, publicKey, discoverable, transports }`. Nothing is sent to the chain.

### `discoverPasskey({ rpId, timeoutMs? }): Promise<DiscoveredPasskey>`

Asks the authenticator for any passkey it holds for `rpId`. Returns `{ credentialId, account, assertion, challengeHash }`; `account` comes from the user handle and is `null` when the handle is not an address.

### `findPasskeyOwner(candidates, assertion): Promise<{ slot, pubkey, publicKey } | null>`

Which of the account's passkey owners (`{ slot, pubkey }` from `ownersDetailed`) produced `assertion`: the first it verifies against, or `null`.

### `webAuthnAvailable(): boolean`

Whether this browser has WebAuthn at all. A passkey on a platform authenticator, security key, phone or password manager signs in through `discoverPasskey` and can be created through `registerPasskey`, so the keychain's "Use a passkey" and "Add a passkey" buttons are gated on this.

### `approvalTypedData(chainId, account, messageHash): TypedData`

What a wallet signs to act for `account`: `Approval { Wallet, Hash }` under the domain `{ Kamui, 1, chainId, 1 }`.

### `normalizeWalletSignature(signature, messageHash, publicKey): [r, s]`

`[r, s]` out of a wallet's answer, verified against `publicKey`: a bare `[r, s]` or the `[1, 0, pubkey, r, s]` of a single-signer Argent or Ready account. Anything else is refused.

### `ownerEnvelope(slot, kind, payload): string[]`, `isOwnerEnvelope(signature): boolean`

The envelope `['KAMUI_SIGNER_V1', slot, kind, ...payload]`, 5 to 128 felts, slot 0 to 4; and whether an array is one, by its tag.

### `ownerCommitment(kind, pubkey): string`, `ownerKey(kind, pubkey): string`

`poseidon(kind, ...pubkey)`; and the felt the account lists an owner under: the key itself for a device key, the commitment otherwise.

### `ownerKindName(kind): string`

"device key", "passkey", "Starknet wallet", "Ethereum wallet" or "unknown signer".

### `signNewOwnerWith(signer, account, anchor): Promise<string[]>`

The new owner's acceptance for `add_owner_of_kind`: the bare payload over `newOwnerMessageHash(account, anchor)`.

### `addOwnerOfKindCall(account, kind, pubkey, acceptance): Call`, `removeOwnerOfKindCall(account, kind, pubkey): Call`

Add an owner of any kind, or remove one by its `ownerKey`. Both must be sent by the account itself, signed by an existing owner; both revoke every session. The last owner cannot be removed.

### `addOwnerKeepSessionsCall(account, kind, pubkey, acceptance): Call`

`addOwnerOfKindCall` that leaves the sessions as they are. From version 2 of the account class on, which the hosted keychain serves on Sepolia and not on mainnet.

### `KamuiReader.loginDelay()`, `setLoginDelayCall(account, seconds): Call`

The waiting period before a sign-in on a new device adds it: `{ delay, next, pendingIsLogin }` in seconds, or null on a class before version 2. `next` is a change that was asked for, `{ delay, at }`, or null. `setLoginDelayCall` asks for a period: 0 for none, or 86,400 to 604,800. It must be signed by an owner, and takes effect after `loginDelayNotice(current)` seconds.

### `waitingLogin(reader, publicKey): Promise<{ readyAt, endsAt } | null>`, `finishLoginCall(account, newPublicKey, signature): Call`

On such an account `completeLogin` returns the status `'waiting'` with these times. Keep the device key. Between `readyAt` and `endsAt` anyone can send `finishLoginCall`, with `signNewOwner(account, anchor, privateKey)` over the current owners anchor; `POST /recovery/login` sends it and Kamui pays.

### `ownerOutsideExecutionWith({ chainId, account, calls, signer, slot, window, nonce? }): Promise<Call>`

A sponsored call signed by an owner of any kind, as the envelope. Any unused nonce works; `window` is `{ caller?, executeAfter?, executeBefore }`.

### `ownerSignTypedDataWith(typedData, account, signer, slot): Promise<string[]>`

Typed data signed by an owner of any kind, as the envelope. `is_valid_signature` accepts it like an owner's `[r, s]`.

### `signRegistryRequestWith(request, signer, slot): Promise<string[]>`

An owner's envelope signature for a session registry request; `registryClient` takes it through its `sign` option.

### Lower-level helpers

The WebAuthn and P-256 pieces the signers are built from are exported for tests and other clients: `webauthnChallenge`, `parseAuthenticatorData`, `checkClientData`, `webauthnPayload`, `verifyWebauthnAssertion`, `assertionIsForRpId`, `parseDerSignature`, `parseRawP256Signature`, `normalizeP256Signature`, `p256SignatureFelts`, `checkP256PublicKey`, `p256PubkeyFelts`, `p256PublicKeyFromFelts`, `passkeyPublicKeyFromSpki`, `passkeyPublicKeyFromAttestation`, `placeholderPayload`, and the byte helpers `be32`, `u256Felts`, `byteArrayFelts`, `toBase64Url`, `fromBase64Url`, `sha256`. `WEBAUTHN_LIMITS` holds the verifier's size bounds.

## Reading an account

### `new KamuiReader(provider, account)`

| Method | Returns |
|---|---|
| `session(publicKey)` | `{ exists, validUntil, maxCalls, maxFeePerTx, … }` |
| `isSessionCallAllowed(publicKey, to, entrypoint)` | Whether the scope allows that call |
| `spendingPolicy(publicKey, token)` | The limit and what has been spent in the current window |
| `owners()` | The keys the account lists its owners under (`ownerKey`), oldest first |
| `ownersDetailed()` | Every owner as `{ slot, kind, pubkey }` |
| `ownerAt(slot)` | The owner in that slot, or `null` |
| `ownerSlot(kind, pubkey)` | The slot an owner occupies, or `null`; read it right before signing an envelope |
| `ownersAnchor()` | Changes with every change of owners; new-owner acceptances bind to it |
| `verifierClass(kind)` | The verifier class for a kind, `0` when the account does not accept it |

An answer with fewer felts than the entry point returns (an account of another class, a node that truncated it) throws `reader: unexpected answer from <entrypoint>: <n> felts, expected at least <m>`.

## Tokens

### `readTokenInfo(provider, token)`, `formatTokenAmount(amount, decimals)`, `describeAmount(...)`

Symbol and exact amounts for display. The symbol and decimals are read from the token contract; only STRK (`STRK_ADDRESS`) is built in. The SDK keeps no token list and vouches for no token.

## Constants

| Name | Value |
|---|---|
| `KEYCHAIN_PROTOCOL_VERSION` | `1` |
| `MAX_EXECUTE_CALLS` | `10` |
| `MAX_EXECUTE_CALLDATA` | `100` |
| `MAX_SESSION_SCOPE_ENTRIES` | `64` |
| `SPENDING_ENTRYPOINTS` | `transfer`, `approve`, `increase_allowance`, `increaseAllowance`: what a spending limit counts on chain |
| `UNMETERED_SPENDING_ENTRYPOINTS` | `transfer_from`, `transferFrom`, `permit`, `set_approval_for_all`, `setApprovalForAll`, `safe_transfer_from`, `safeTransferFrom`, `safe_transfer`, `safeTransfer`, `safe_batch_transfer_from`, `safeBatchTransferFrom`, `batch_transfer_from`, `batchTransferFrom`, `transfer_and_call`, `transferAndCall`, `transfer_from_and_call`, `transferFromAndCall`, `approve_and_call`, `approveAndCall`: token calls no limit counts |
| `DEFAULT_SESSION_CALL_VALID_FOR` | `600` seconds: how long a session call signed now stays valid, unless `sessionCall` is told otherwise |
| `MAX_PEPPER` | `2^250 - 1`: the largest pepper the service can return; `fetchPepper` and the recovery file parsers refuse more |
| `MAX_OWNERS` | `5` |
| `OWNER_KINDS` | `STARK`, `WEBAUTHN_P256`, `STARK_SNIP12`, `EIP191_SECP256K1` (all pinned in the account class), as short strings |
| `SECP256K1_ORDER`, `SECP256K1_HALF_ORDER` | the secp256k1 group order and the largest low `s` |
| `OWNER_ENVELOPE_TAG` | `KAMUI_SIGNER_V1` as a short string |
| `OWNER_ENVELOPE_MIN_LEN`, `OWNER_ENVELOPE_MAX_LEN` | `5`, `128` |
| `OWNER_VALIDATE_GAS` | L2 gas added to an estimate per kind: `2000000` for a device key, `100000000` for a passkey, `3000000` for a Starknet wallet, `60000000` for an Ethereum wallet |
