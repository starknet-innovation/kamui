# Keychain protocol

The keychain protocol is version 1: full-page redirects with JSON in the URL fragment. Use it to integrate from a language without the TypeScript SDK. The reference implementation is [`sdk/src/keychain.ts`](https://github.com/starknet-innovation/kamui/blob/main/sdk/src/keychain.ts).

## Encoding

A request or answer travels as `#kamui=<payload>`, where `<payload>` is the JSON object, UTF-8 encoded, then **base64url without padding**.

All felts are `0x`-prefixed hex strings of 1 to 64 hex digits. Request ids are random felts in lowercase hex.

## Connect

Send the user to `GET {keychainUrl}/connect#kamui=<payload>`:

```json
{
  "v": 1,
  "id": "0x5c1e…",
  "redirectUri": "https://mygame.example/",
  "appName": "My game",
  "lang": "es-MX",
  "preset": "my-game",
  "session": {
    "publicKey": "0x0123…",
    "validUntil": 1763200000,
    "maxCalls": 200,
    "maxFeePerTx": "0x0",
    "calls": [
      { "to": "0x2f8c…", "entrypoint": "ping" },
      { "to": "0x0471…", "entrypoint": "transfer" }
    ],
    "limits": [
      { "token": "0x0471…", "maxPerCall": "0xde0b6b3a7640000", "maxPerWindow": "0x4563918244f40000", "windowSeconds": 86400 }
    ]
  }
}
```

| Field | Rule |
|---|---|
| `redirectUri` | `https:`, or `http:` on a loopback host (`localhost`, `*.localhost`, `127.0.0.1`, `[::1]`). No fragment. Its origin must equal the origin of the page that navigated to the keychain (`document.referrer`). |
| `appName` | Optional, at most 60 characters. Shown as text next to the origin. |
| `lang` | Optional. The app's language, a BCP 47 tag of at most 35 characters matching `[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*` (`es`, `es-MX`, `pt-BR`). The keychain shows its screens in that language when it has it (exact tag, then the base language) and the browser's `navigator.languages` lists that language too, in any region; otherwise it follows the browser's languages, then English. An app cannot put the approval screen in a language the player does not read. A value that is not well formed is ignored, never refused. A right-to-left language the keychain has a table for lays the screens out right to left. `GET {keychainUrl}/config.json` lists the languages the keychain has in `locales`. The same field is accepted on [execute](#execute) and [sign](#sign-a-message) requests. |
| `preset` | Optional. The id of a [reviewed preset](/guide/presets), `[a-z0-9][a-z0-9-]{0,39}`. When the keychain has it for the request's origin and the account's network, the preset's scope and limits replace `session.calls` and `session.limits`. A preset the keychain does not have, or that does not list the origin, refuses the request. |
| `send` | Optional, and `"app"` is its only value: the keychain signs the approval and hands it back, and your app sends it and pays for it. See [Sending the approval yourself](#sending-the-approval-yourself). |
| `pass` | Optional. A one-time [sign-up pass](/guide/sponsorship#your-own-sign-up-allowance) that your server got from Kamui: `[A-Za-z0-9_-]`, 16 to 128 characters. If the user has to sign in first, the keychain sends it with the account creation and the sign-in, which then count against your app's own allowance. It is not shown to the user. A malformed value is ignored, and one that no longer works changes nothing else. |
| `override` | Optional, only with `preset`. `true` asks for `session.calls` and `session.limits` as sent even where the preset has a scope; the user sees the request as unverified. |
| `session.publicKey` | The Stark public key (x coordinate) of the session key. You keep the private key. |
| `session.validUntil`, `session.maxCalls` | Positive integers. `validUntil` is unix seconds and must be in the future. |
| `session.maxFeePerTx` | Required, a hex string in fri. `"0x0"` makes the session [sponsored only](/guide/sessions). |
| `session.calls` | At least one entry (may be empty with `preset`), at most 64. `entrypoint` matches `[A-Za-z_][A-Za-z0-9_]{0,63}`. `to` may not be the user's account, and `entrypoint` may not be one of the [`BLOCKED_ENTRYPOINTS`](https://github.com/starknet-innovation/kamui/blob/main/sdk/src/constants.ts). Unless a preset's scope replaces them, the keychain refuses [token calls no spending limit covers](/guide/sessions#token-calls-outside-a-preset). |
| `session.limits` | Required, a list; `[]` when the session calls no token. It needs an entry for each token whose `transfer`, `approve`, `increase_allowance` or `increaseAllowance` is in `calls`. In an entry, `token`, `maxPerCall` and `maxPerWindow` are hex strings, the amounts in the token's smallest unit, and `windowSeconds` is a positive integer. `maxPerWindow` must be above zero. |

The keychain redirects to `redirectUri#kamui=<answer>`:

```json
{ "v": 1, "id": "0x5c1e…", "ok": true, "account": "0x07a1…", "chainId": "0x534e5f5345504f4c4941", "classHash": "0x1e12…" }
{ "v": 1, "id": "0x5c1e…", "ok": true, "account": "0x07a1…", "chainId": "0x534e5f5345504f4c4941", "classHash": "0x1e12…", "calls": [{ "to": "0x2f8c…", "entrypoint": "ping" }] }
{ "v": 1, "id": "0x5c1e…", "ok": false, "error": "denied by the user" }
```

`calls` is present when a preset's scope replaced the request's: it is what the session covers. Check that `id` matches the request you sent before trusting the answer.

An `error` is one of the [keychain reasons](/reference/errors#from-the-keychain). Two of them (`denied by the user, but the request had already been sent` and `… may still go through`) mean the session or transaction may exist even though the answer is not `ok`.

### Sending the approval yourself

Without `send`, the keychain puts the session on the account through Kamui's backend, which pays for it, and the session exists when the user comes back.

With `"send": "app"`, the keychain signs the approval and sends nothing. The answer has one more field, `calldata`: the calldata of `execute_from_outside_v2` on `account`, with `caller` = `ANY_CALLER`, `execute_before` ten minutes after the approval, and an owner's signature. The session exists once that call has landed, so do not treat the user as connected before. It calls `add_or_update_scoped_session_key` on `account`, then `set_spending_policy` once for each limit, and nothing else. Send it through your own paymaster, or from any account you fund: Kamui's `/sponsor` does not take calls to the account itself. The account accepts it once.

The same request approved again before the call lands or expires answers with the same `calldata`; once it has landed, without `calldata`. A keychain older than this field ignores it, sends the approval itself and answers without `calldata` too, so read both answers.

### Renewing

A connect request whose `session.publicKey` already has a session on the account is a renewal. There is no separate message: the keychain reads the account, shows the request as a renewal, and on approval the account replaces the session under the same key. The nonce base changes, the call count and the spending periods start again, and anything signed for the previous session is refused. The keychain refuses a renewal whose origin differs from the one it recorded for that key.

## Execute

Send the user to `GET {keychainUrl}/execute#kamui=<payload>`:

```json
{
  "v": 1,
  "kind": "execute",
  "id": "0x9a0b…",
  "redirectUri": "https://mygame.example/",
  "appName": "My game",
  "lang": "es-MX",
  "calls": [{ "to": "0x0471…", "entrypoint": "approve", "calldata": ["0x2f8c…", "0x14d1120d7b160000", "0x0"] }],
  "send": "app"
}
```

At most 10 calls and 100 calldata felts per call. No call may target the user's account. `send` is optional, and `"app"` is its only value. `appName` and `lang` follow the rules of the [connect request](#connect).

Without `send`, the keychain sends the transaction through the backend's `/sponsor` and the answer is `{ v, id, ok: true, transactionHash }`: the transaction has been accepted by the network when the user comes back.

With `"send": "app"`, the keychain signs the transaction and sends nothing. The answer is `{ v, id, ok: true, account, calldata }`: `calldata` is the calldata of `execute_from_outside_v2` on `account`, with `caller` = `ANY_CALLER`, `execute_before` ten minutes after the approval, and an owner's signature (an `[r, s]`, or an [owner envelope](/guide/owners) of up to 128 felts). Post `{ account, calldata }` to the [sponsor endpoint](/guide/sponsorship) from your server, with your credential. The account accepts it once. The same request approved again before it lands or expires answers with the same `calldata`; once it has landed, with the error `the approved transaction already went through`.

Either way, a refusal is `{ v, id, ok: false, error }`. A keychain older than this field ignores it and sends the transaction itself, so read both answers.

## Sign a message

Send the user to `GET {keychainUrl}/sign#kamui=<payload>`:

```json
{
  "v": 1,
  "kind": "signMessage",
  "id": "0x77d2…",
  "redirectUri": "https://mygame.example/",
  "appName": "My game",
  "lang": "es-MX",
  "typedData": {
    "types": {
      "StarknetDomain": [
        { "name": "name", "type": "shortstring" },
        { "name": "version", "type": "shortstring" },
        { "name": "chainId", "type": "shortstring" },
        { "name": "revision", "type": "shortstring" }
      ],
      "SignIn": [
        { "name": "statement", "type": "string" },
        { "name": "nonce", "type": "felt" }
      ]
    },
    "primaryType": "SignIn",
    "domain": { "name": "My game", "version": "1", "chainId": "SN_SEPOLIA", "revision": "1" },
    "message": { "statement": "Sign in to My game", "nonce": "0x1234" }
  }
}
```

| Rule | |
|---|---|
| Revision | SNIP-12 revision 1 only: a `StarknetDomain` type and `domain.revision` = 1. |
| Network | `domain.chainId` must be the chain of the user's account. |
| Size | The typed data is at most 16,384 characters of JSON and 200 values. |
| Message | Every value of `message` must be declared by its type, and every declared value present. |
| Never signed | A message whose domain name is `Account.execute_from_outside` (an outside execution): that is a transaction. Use [execute](#execute). |

The user is shown the requesting origin, the domain, and every value of the message with its type. The answer is `{ v, id, ok: true, account, chainId, signature }` or `{ v, id, ok: false, error }`. `signature` is over the SNIP-12 message hash for `account`: `[r, s]` from a device key, or an owner envelope of 5 to 128 felts starting with the short string `KAMUI_SIGNER_V1` when a passkey or a Starknet wallet signed (see [Owners](/guide/owners#the-envelope)).

The answer comes back through the browser, so verify it where it matters: call `is_valid_signature(hash, signature)` on `account` and expect `'VALID'` (`0x56414c4944`).

## Signing messages with a session

A live session can sign a SNIP-12 message for app authentication without opening the keychain. It signs the Poseidon hash of `[KAMUI_SESSION_MESSAGE_V1, account, snip12_message_hash]` and returns `[session_pubkey, r, s, valid_until]`. Call `is_valid_session_message` with the original SNIP-12 message hash and the signature. SRC-6 `is_valid_signature` accepts owner signatures only. Relying parties should check the intended app domain and a fresh challenge before treating a session message as a sign-in. Transaction scope and spending limits apply only to calls. A session key can sign challenges for other apps, so app-specific user consent requires an owner signature.

## Popup mode

The requests and answers above are unchanged when the keychain runs in a popup; the keychain does not know the difference. Two conventions are added around them, both in [`sdk/src/popup.ts`](https://github.com/starknet-innovation/kamui/blob/main/sdk/src/popup.ts):

- The app adds the query parameter `kamui_popup=1` to `redirectUri`. Its page at that address, seeing the parameter and an answer in the fragment, posts `{ "kamui": "popup-result", "fragment": "#kamui=<answer>" }` on the `BroadcastChannel` named `kamui.popup` (and to `window.opener` with its own origin as the target, if there is one), then closes. The page that opened the popup takes the first such message whose answer carries its request's `id`.
- Before it navigates to the issuer, a keychain that has a pending request and a `window.opener` posts `{ "kamui": "leaving-for-issuer", "id": "<request id>" }` to the opener, with the origin of `redirectUri` as the target origin. It tells the app that the popup may from now on look closed without being closed.

## Signing session calls

A sponsored session call is an SNIP-9 v2 outside execution (`execute_from_outside_v2`) on the user's account.

1. **Nonce.** Call `get_session_nonce_base(session_pubkey)` on the account and pick a `base + i`, `0 ≤ i < maxCalls`, for which `is_valid_outside_execution_nonce` returns true. Any other nonce is refused. The account accepts the range in any order and keeps no count of it; if you use it in order, the used nonces are a prefix and a binary search finds the first free one. The base changes whenever the session is renewed, so read it each time.
2. **Hash.** The SNIP-12 (revision 1) message hash of the `OutsideExecution` struct for the account, with `caller` = `ANY_CALLER` (`0x414e595f43414c4c4552`), `execute_after` = 0, `execute_before` ≤ `validUntil`, your nonce and calls. starknet.js: `outsideExecution.getTypedData(..., OutsideExecutionVersion.V2)`.
3. **Signature.** Stark ECDSA over the hash with the session private key, sent as `[session_pubkey, r, s, valid_until]`.
4. **Call.** `execute_from_outside_v2(outside_execution, signature)` on the account. Post `{ account, calldata }` to the [sponsor endpoint](/guide/sponsorship).

Self-paid session transactions use the same four-felt signature over the transaction hash.

## Chain

| | Mainnet | Sepolia |
|---|---|---|
| Keychain | `https://keychain.kamui.page` | `https://sepolia.kamui.page` |
| Sponsor endpoint | `https://keychain.kamui.page/api/sponsor` (no app has a budget there yet, see [Sponsorship](/guide/sponsorship#getting-approved)) | `https://sepolia.kamui.page/api/sponsor` |
| Chain id | `SN_MAIN` (`0x534e5f4d41494e`) | `SN_SEPOLIA` (`0x534e5f5345504f4c4941`) |
| Account class hash | Returned in each connect answer as `classHash`; each keychain also publishes it at `/config.json` | same |
