# Sessions

A session is a key your app generates and holds, which the user's account accepts for a limited set of calls until a deadline. The user approves it once in the keychain; after that your app signs calls with it and no prompt appears.

## What you ask for

```ts
type ConnectOptions = {
  keychainUrl: string;   // https://sepolia.kamui.page
  redirectUri: string;   // where the answer goes; its origin is what the user sees
  appName?: string;      // up to 60 characters, shown next to the origin
  lang?: string;         // the app's language, BCP 47 ('es', 'es-MX'): the keychain's screens use it when they can
  validUntil: number;    // unix seconds
  maxCalls: number;      // sponsored transactions the session may send
  maxFeePerTx?: bigint;  // fee cap per self-paid transaction, in fri. 0 (default) = sponsored only
  calls?: { to: string; entrypoint: string }[]; // the scope: contract + function pairs
  limits?: SpendingLimit[];                       // per-token spending limits
  preset?: string;       // a reviewed preset's id, in place of calls and limits (see Presets)
  override?: boolean;    // with preset: ask for calls and limits as given, shown as unverified
};

type SpendingLimit = {
  token: string;
  maxPerCall: bigint;     // in the token's smallest unit
  maxPerWindow: bigint;
  windowSeconds: number;
};
```

The keychain shows the user every contract and function, the expiry, the call and fee caps, and each spending limit with the token's name and exact amount. It also tells them the session can sign messages for app authentication while it lasts. With a [preset](/guide/presets), the contracts and functions are shown by the names the review gave them.

Without `maxFeePerTx` the session is **sponsored only**: the request carries a fee cap of 0, the approval screen says every transaction is paid by Kamui, and the account refuses to pay a fee for the session's calls. Set `maxFeePerTx` only if your app needs [self-paid session transactions](#self-paid-session-transactions); the screen then names the cap the account may spend per transaction.

## Language

The keychain shows its screens in English or Spanish (an Arabic table exists and is served once a native speaker has reviewed it; [Languages](/guide/languages) says how to add another). Pass `lang`, your app's language as a BCP 47 tag (`es`, `es-MX`, `pt-BR`), and the keychain uses it when it has that language and the player's browser lists it too (in any region), matching the exact tag and then the base language; otherwise it follows the browser's languages, then English. An app cannot put the approval screen in a language the player does not read. A tag that is not well formed is ignored, never refused. `beginExecute`, `beginSignMessage` and their popup variants take the same `lang`, and `KamuiWallet` takes it once as an option for every request it makes. `GET {keychainUrl}/config.json` lists what the keychain speaks in `locales`. For a right-to-left table the keychain lays its screens out right to left, with addresses and amounts kept left to right.

## Rules the keychain enforces

The keychain refuses these requests whatever the user clicks:

| Rule | Why |
|---|---|
| A `transfer`, `approve`, `increase_allowance` or `increaseAllowance` in scope needs a spending limit for that token. | Under SNIP-41, a token with no policy is unrestricted for a session. |
| Outside a [reviewed preset](/guide/presets), no [token call that no limit covers](#token-calls-outside-a-preset). | A limit on the screen would not bound that call. |
| No call to the user's account itself, and none of the blocked entry points (`upgrade`, session and owner management). | A site must never be able to change who controls the account. |
| The scope names at least one contract and at most 64 entries. | No wildcard sessions from apps. |
| `validUntil` is in the future, `maxCalls` is a positive integer. | |

### Token calls outside a preset

A request is outside a reviewed preset when it names none, sets `override: true`, or names one with no scope for the account's network. The keychain then refuses a scope that lists:

- **a name no limit counts**: any entry point in [`UNMETERED_SPENDING_ENTRYPOINTS`](/reference/sdk#constants), such as `transfer_from`, `permit` or `set_approval_for_all`, on any contract;
- **`approve`, `increase_allowance` or `increaseAllowance`**, even with a limit. What a session allows and the spender does not take stays allowed after the session expires or is revoked ([below](#what-a-spending-limit-covers));
- **`transfer` on a contract that does not show it is a fungible token**, even with a limit. The contract must answer `decimals()` with a number up to 36 and must not report ERC-721 or ERC-1155 through `supports_interface` or `supportsInterface`. STRK is accepted without this check. If the keychain cannot read the contract, it refuses; the user can reload the page to try again.

A renewal follows the same rule. The refusal comes from the keychain, not from the SDK: `beginConnect` does not throw, and your app gets [`refused by the keychain: ...`](/reference/errors#from-the-keychain).

If your app needs one of these calls, ask for it as a [one-off approval](#outside-the-session-one-off-approvals), or [submit a preset](/guide/presets#submitting-a-preset). In a preset the calls are allowed, and the approval screen warns the user that no limit covers them. The keychain's account page shows a warning on a live session that holds one of the names no limit counts.

## What a spending limit covers

A spending limit is keyed by the session and one token, and the account checks it when the session calls **that token** with one of four functions: `transfer`, `approve`, `increase_allowance` or `increaseAllowance`. The amount in the call's second argument is counted against the per-call and per-window amounts. Nothing else is metered:

- Other functions that move or release tokens, such as `transfer_from` and `permit`, are not counted. The keychain refuses the ones it knows by name [outside a preset](#token-calls-outside-a-preset); it does not recognize a function with another name, `burn` included.
- A contract in the session's scope that already holds an allowance from the account (a router, a game, a marketplace the user approved earlier as an owner) can pull that allowance with `transferFrom` from inside its own function, and no limit is consulted, because the session never called the token.
- An allowance is counted when it is granted, not while it is open. One the spender does not use stays open after the window, and after the session. That is why the keychain refuses the three functions that grant one [outside a preset](#token-calls-outside-a-preset). An account of class version 3, on Sepolia only so far, sets what is left of such an allowance to zero at the end of the session's transaction. That includes what an owner had allowed the same spender on the same token before, so an app with a reviewed preset puts the approval and the call that uses it in one `execute`. It does not clear an approval for one NFT on a contract that is both a token and an NFT collection.
- NFT contracts: the second argument of `approve(to, token_id)` is not an amount, so a limit set on an NFT contract bounds nothing. The keychain's check relies on what the contract says about itself.

So a limit bounds what the session itself moves out of the account through the token's own transfer and approval functions. Keep contracts that hold an allowance from the account out of a session's scope unless you accept that exposure, and never present a limit to users as a cap on everything the session can cost them.

### Finding the entries no limit meters

`unmeteredSpendingEntrypoints(scope)` lists the entries of a scope whose name is in [`UNMETERED_SPENDING_ENTRYPOINTS`](/reference/sdk#constants), so you can leave them out before you send a request the keychain would refuse. It checks names only, not whether a contract is a fungible token:

```ts
import { unmeteredSpendingEntrypoints } from '@starknetfoundation/kamui-sdk';

const uncovered = unmeteredSpendingEntrypoints({ kind: 'contracts', calls });
// e.g. [{ to: TOKEN, entrypoint: 'transfer_from' }]: no limit on TOKEN bounds this entry
```

## How many calls

`maxCalls` is counted separately on each payment path: a session may send up to `maxCalls` **sponsored** transactions and up to `maxCalls` **self-paid** ones.

Sponsored transactions use a reserved range of nonces, one per call. The account keeps no counter of how many are used, so `sessionCall` finds a free one by asking the account:

- It remembers its place on the `connection` object. After the first call, each call costs two reads: the session's nonce base and the next nonce.
- With no memory (a fresh page load) it searches the range in about `2·log2(used)` reads: 18 for a session with 500 calls behind it, where it used to take 501.
- Pass the store and the place survives reloads too:

```ts
const prepared = await sessionCall(connection, calls, provider, { store: localStorage });
if (!prepared) {
  // every call is used: renew the session (below)
}
```

Prepare one call at a time per connection (you can send them [at once](#sending-several-calls-at-once)): two `sessionCall`s running at once get the same nonce, and the second transaction is refused. A call you prepared and never sent leaves its nonce free; `sessionCall` finds such leftovers once the rest of the range is used, at the cost of one read per nonce, once.

When the range is used up, `sessionCall` returns `null`.

### Sending several calls at once

The account accepts a session's nonces in any order, so calls do not have to wait for each other. `KamuiWallet.execute` picks the nonce and signs one call at a time, in the order you call it, and does not wait for one send to be answered before the next. With `sessionCall`, do the same: `await` each `sessionCall`, then send without waiting.

- **Order is not guaranteed.** Calls in flight together can overtake each other. If one depends on another, put both in one `execute` (a multicall: they run in order, and all or none take effect), or wait until the first transaction is confirmed (`provider.waitForTransaction`) before you send the second. The hash alone is not enough.
- **Two tabs can still collide.** `KamuiWallet` keeps calls apart within one page. Two tabs that share a session can sign the same nonce; the account accepts one of the two calls, and Kamui's backend refuses the other with `SPONSOR_NONCE_IN_FLIGHT` or `SPONSOR_NONCE_USED`.
- **Rate limits count each call.** A burst can reach the sponsor route's limit (`RATE_LIMITED`, see [Errors](/reference/errors#the-request)), or your own route's. A multicall is one request.

What `KamuiWallet` does with the nonce of a call that failed:

- **The sponsor refused it**, with a code that means nothing was sent (`RATE_LIMITED`, `FUNDING_CAP`, `REVERTED`, ...): the next call uses the nonce.
- **The outcome is unknown** (`NETWORK`, `RPC_ERROR`, `PAYMASTER_SUBMISSION_UNCERTAIN`, a code the SDK does not know, or an error from your own `sponsor` function that is not a `KamuiSponsorError`): the nonce stays reserved, because the signed call may still land. It is used again at the end of the range, once the account reports it free and a block is past the call's `executeBefore`.

When the last nonces of the session are all in flight, `execute` waits for those sends. It throws `SESSION_EXHAUSTED` if none of them gives its nonce back. If some of them may still land, the wallet looks again on the next `execute`.

## How long a signed call stays valid

A call `sessionCall` signs is a bearer object: whoever holds it (your sponsor route, a proxy, a log that kept the request body) can submit it at any moment inside its time window, in any order relative to your other calls. Its nonce stops it from being sent twice; nothing else bounds when. So the window is short by default: a call is valid for 600 seconds from when it is signed, or until the session's `validUntil` if that comes first, and may be submitted by anyone.

`sessionCall` and `KamuiWallet.execute` take the same options to change that:

```ts
await sessionCall(connection, calls, provider, { validFor: 60 }); // one minute
await sessionCall(connection, calls, provider, { executeBefore: connection.session.validUntil }); // as long as the session lives
await sessionCall(connection, calls, provider, { executeAfter: startsAt, caller: RELAYER }); // not before a time, only from one address
await wallet.execute(calls, { validFor: 60 });
new KamuiWallet({ keychainUrl, provider, session, sponsor, window: { validFor: 60 } }); // for every call of the wallet
```

| Option | |
|---|---|
| `validFor` | Seconds from now (default 600). Never past the session's `validUntil`. |
| `executeBefore` | The end of the window, unix seconds, taken as is; `validFor` is then ignored. |
| `executeAfter` | The start of the window, unix seconds (default 0: none). |
| `caller` | The only address that may submit the call (default anyone). Kamui's backend refuses a named caller with `PAYMASTER_CALLER_MUST_BE_ANY` when it sends through its external paymaster, and so does the SDK for [your own](/guide/sponsorship#paying-with-your-own-paymaster). |

What to know:

- The account checks the window against block time: `execute_after < block timestamp < execute_before`. Block time can run a little behind your device's clock, so leave `executeAfter` at 0 unless you need it, and do not sign with a window of a few seconds.
- Sign right before you send. A call prepared early and sent after its window closed is refused by the account; its nonce stays free, like that of any call that was never sent (above).
- Kamui's sponsor route accepts any window whose end comes after its start; it neither shortens nor extends it.

## Renewing a session

`beginExtend` asks the user to renew the session your app already holds: more calls, a later deadline, the same key. It works like `beginConnect`, and the answer is read by `finishConnect`:

```ts
import { beginExtend, finishConnect } from '@starknetfoundation/kamui-sdk';

location.assign(
  beginExtend(
    connection,
    { keychainUrl, redirectUri: `${location.origin}/`, appName: 'My game', validUntil: nextWeek, maxCalls: 2000, calls, limits },
    localStorage,
  ),
);

// after the redirect back:
const renewed = finishConnect(location.hash, localStorage); // same session key, new limits
```

What to know:

- **It is one approval, and still a redirect.** The user sees the whole request again, marked as a renewal, and approves it once. No account change happens without them.
- **It replaces the session.** You state the full terms again (`calls`, `limits`, `validUntil`, `maxCalls`); nothing is carried over. The call count starts again from zero on both payment paths, and each spending limit starts a new period.
- **Calls signed before the renewal and not yet sent are refused after it.** Send what you have prepared, then renew.
- **Only the site the session was approved for can renew it.** The keychain refuses a renewal from an origin other than the one it recorded for the session, and warns the user when it has no record to check against.
- **If the user denies it,** `finishConnect` throws and the stored connection is unchanged: the old session works until it runs out.
- **It does not survive what ends a session.** After a revocation or a change of devices, renewing asks for a session under the old key, which is fine; you may as well `beginConnect`.

### Sizing a session

Each renewal costs the user a trip to the keychain, so ask for enough to make it rare, and no more than you would be comfortable having stolen with the session key:

- **`maxCalls`**: your expected number of sponsored transactions until `validUntil`, with headroom (two to three times). A large number costs nothing on chain: the range is reserved, not stored. It is shown to the user as is.
- **`validUntil`**: as long as a user would expect to stay signed in to your app on this device. Days to weeks for a game; hours for anything that moves value.
- **Ceilings.** Kamui's backend pays to register a session only within its operator's limits: by default `validUntil` at most 30 days ahead, `maxCalls` at most 10,000 and `maxFeePerTx` at most 5 STRK (0, every transaction sponsored, always passes). They do not apply when [your own paymaster pays for the approval](/guide/sponsorship#paying-for-session-approvals). A request above them is refused before anything is paid, with `WALLET_SESSION_TOO_LONG`, `WALLET_SESSION_TOO_MANY_CALLS` or `WALLET_SESSION_FEE_TOO_HIGH` (see [Errors](/reference/errors)).
- **Spending limits** bound what a stolen session key can move through the token calls they cover ([what they do not cover](#what-a-spending-limit-covers)); `maxCalls` bounds nothing of value. Keep the limits tight and the scope free of contracts that hold an allowance, and the other two generous.
- **Renew ahead of time**, at a moment that suits the user: when fewer than about 10% of the calls or of the time are left, and never in the middle of an action. `prepared.offset + 1` is how many calls are used when nonces are used in order; `connection.session.validUntil` is the deadline.

## When a session ends

A session stops working when:

- it reaches `validUntil`;
- the user revokes it, or revokes all sessions, from the keychain's account page;
- **the user adds or removes an owner**: a device key, a passkey or a Starknet wallet. Any change of owners revokes every session on the account, including signing in on a new phone or laptop. From [version 2 of the account class](/guide/owners#version-2-of-the-class-two-choices-for-the-user) on, an owner that adds a passkey or a wallet can keep the sessions.

Check before you rely on a stored session, and offer to reconnect when it is gone:

```ts
import { isConnectionAlive } from '@starknetfoundation/kamui-sdk';

if (!(await isConnectionAlive(connection, provider))) {
  // show "Connect with Kamui" again
}
```

### Being told when it ends

You do not need to ask the account before every call. `watchSession` calls you once, when the session ends, and says why:

```ts
import { watchSession } from '@starknetfoundation/kamui-sdk';

const stop = watchSession(connection, provider, (end) => {
  // end.reason: 'expired' | 'revoked' | 'all-revoked' | 'owners-changed' | 'replaced' | 'gone'
  // Disable session actions and show "Connect with Kamui" again.
});

// when the page or component goes away:
stop();
```

How it knows:

| Cause | How it is seen | `reason` |
|---|---|---|
| `validUntil` passed | A local timer. No network. | `expired` |
| The user revoked this session | The account's `SessionKeyRevoked` event, keyed by the session key | `revoked` |
| The user revoked all sessions | The account's `AllSessionsRevoked` event | `all-revoked` |
| The user added or removed an owner | `AllSessionsRevoked` in a transaction that also emitted `OwnerAdded` or `OwnerRemoved` | `owners-changed` |
| The same key was approved again with another expiry | The account's `SessionKeySet` event | `replaced` |
| It ended before the watcher started | One read of the account at the start | `gone` (or `replaced`) |

By default the watcher reads the account's events every 30 seconds: one `starknet_blockNumber`, and one `starknet_getEvents` from the last block it saw when there is a new block. Change the cadence with `pollIntervalMs`. Read failures go to `onError` and are retried at the next interval.

If your node serves WebSocket subscriptions, pass a starknet.js `WebSocketChannel` and nothing is polled:

```ts
import { WebSocketChannel } from 'starknet';

const channel = new WebSocketChannel({ nodeUrl: 'wss://YOUR-SEPOLIA-RPC' });
await channel.waitForConnection();
const stop = watchSession(connection, provider, onEnded, { channel });
```

Good to know:

- The answer comes from the node you give it. Treat it as a hint for your interface: the account still decides on every call.
- Events are read up to the latest accepted block, so a revocation shows up one block plus one interval later at most.
- The expiry timer follows the device's clock; the account follows block time.
- Over a WebSocket, events emitted while the socket is down are not replayed. The next failed call tells you (below).
- A session that used all its `maxCalls` has not ended on the account. `sessionCall` returns `null` for it.

### Renewals and the watcher

A renewal registers the same key again. A new deadline is what the watcher reports as `replaced`.

- **The page that renews.** `beginExtend` leaves the page, so its watcher goes with it. After the redirect, start a watcher on the connection `finishConnect` returns. It sees the renewal's own event as its session being set, not ended.
- **Another tab still holding the old connection.** Its watcher can report `replaced` while the renewing tab is still at the keychain. Disable session actions in the watching tab and preserve shared storage. `forgetConnection` would delete the pending request that `finishConnect` needs. Listen for a storage update and use `renewedConnection` to pick up the saved renewal and restart the watcher.
- **The page that renews in a popup.** `extendWithPopup` stores the renewal from this page, and a page gets no storage event for its own writes. Its watcher may report `replaced` before the popup answers. Pass the connection returned by `extendWithPopup` to `adoptRenewal(renewed)`. This picks up changes such as a new call limit even when expiry stays the same. After `stop()`, a late popup result has no effect on the watcher.

<<< @/snippets/browser/watch-session.ts

A renewal that keeps the same `validUntil` is not reported at all: the old connection object keeps working, since `sessionCall` reads the session's nonce base on every call. Load the stored connection anyway to pick up the new `maxCalls`.

### When a call fails

A failed call does not say whether the session is over. Ask once, after the failure:

```ts
import { checkSessionEnded, isSessionRefusal } from '@starknetfoundation/kamui-sdk';

try {
  await sponsor(SPONSOR_URL, prepared.call);
} catch (error) {
  const end = await checkSessionEnded(connection, provider); // null, or { reason }
  if (end) {
    // 'expired', or 'gone' (revoked, or a device changed): connect again.
    // 'replaced': renewedConnection(connection, localStorage) if this app renewed it, else connect again
  } else if (isSessionRefusal(error)) {
    // the account refused the call but the session is alive: out of scope, or a used nonce
  }
}
```

`checkSessionEnded` is local for an expired session and one read of the account otherwise. It cannot tell a revocation from a change of devices; `watchSession` can, because it sees the event.

Since SDK 0.3.0, a refusal from the sponsor route is a `KamuiSponsorError`: `error.code` is `REVERTED` for the account's refusal, with the contract's reason in `error.detail` (`isSessionRefusal` is true when that reason is `Kamui: invalid session`), and `describeSponsorError(error.code).retry` says whether to send again, wait, or check the chain first. See [Errors](/reference/errors#from-the-sponsor-route).

### Watching the events yourself

An indexer or a backend can watch the same events without the SDK. They are emitted by the user's account, so filter on its address. The first key is the selector of the event name (`starknet_keccak`):

| Event | Keys after the selector | Data |
|---|---|---|
| `SessionKeyRevoked` | `session_key` | none |
| `AllSessionsRevoked` | none | `new_epoch` |
| `SessionKeySet` | `session_key` | `valid_until`, `max_calls`, `max_fee_per_tx`, `allowed_len`, `scoped`, `generation` |
| `OwnerAdded`, `OwnerRemoved` | `owner` | none |

`SESSION_END_EVENT_KEYS` is the ready-made `keys` filter, and `sessionEventTracker` turns a stream of these events into "alive" or a reason.

## Where the session key lives

`beginConnect` writes to the `KeyValueStore` you pass (`localStorage`, `sessionStorage` or your own):

| Key | Holds |
|---|---|
| `kamui.pending` | The request in flight and its session key pair, until the answer arrives |
| `kamui.connection` | The account, chain, class hash and session key pair |
| `kamui.pending.execute` | The id of a one-off transaction request in flight |
| `kamui.pending.sign` | The id of a sign-message request in flight |

- `localStorage` keeps the session across reloads and tabs. Any script running on your origin can read it, so it is only as safe as your page. The session's scope and limits cap the damage to on-chain calls.
- `sessionStorage` forgets it when the tab closes. The user approves a new session in each tab.

## Signing messages

A session can sign a domain-separated SNIP-12 message, for example to prove to your server who is playing. `sessionSignTypedData` returns the signature in the format the account accepts, with no prompt:

```ts
import { sessionSignTypedData, verifySessionMessageSignature } from '@starknetfoundation/kamui-sdk';

const signature = sessionSignTypedData(connection, typedData); // [session_pubkey, r, s, valid_until]

// on your server:
const ok = await verifySessionMessageSignature(provider, connection.account, typedData, signature);
```

These signatures prove that a live session key signed the message. Transaction scopes and spending limits apply only to calls. A session key can sign challenges for other app domains, even if your server verifies its own domain and a fresh challenge. Require owner approval to establish the user's consent for your app. Session signatures stop verifying when the session expires, is revoked, or the user adds or removes a device.

Without a session, or when the user themself must sign (a sign-in), send them to the keychain with `beginSignMessage`. They see your origin, the domain and every value of the message, and sign with their account's owner key:

```ts
import { beginSignMessage, finishSignMessage, pendingRequestKind } from '@starknetfoundation/kamui-sdk';

location.assign(beginSignMessage({ keychainUrl, redirectUri: `${location.origin}/`, appName: 'My game', typedData }, localStorage));

// after the redirect back. This needs SDK 0.5.1 or later: up to 0.5.0, pendingRequestKind ignores
// the fragment, and this code could throw away the answer to a connection approved after an unanswered signature.
if (pendingRequestKind(localStorage, location.hash) === 'signMessage') {
  try {
    const signed = finishSignMessage(location.hash, localStorage); // { account, chainId, signature } or throws if denied
  } finally {
    history.replaceState(null, '', location.pathname); // a reload must not read it again
  }
}
```

With `KamuiWallet` or Starknet Start on SDK 0.5.0 or earlier, read the answer before the wallet's `resume()` or `useKamuiReconnect` runs, or it is lost. Later versions leave it in the address for you.

The typed data must be SNIP-12 revision 1 with the account's `chainId` in its domain. The keychain never signs an outside execution as a message. Verify the answer with `verifyMessageSignature` before relying on it.

## Outside the session: one-off approvals

For a call the session does not cover, send the user to the keychain with `beginExecute`. They see every call, with token transfers and approvals described in plain words, and approve it with their account's full authority. With `send: 'app'`, the keychain signs the transaction and hands it back unsent: `finishExecute` returns the signed call, and your [sponsor route](/guide/sponsorship#your-sponsor-route) sends it, like a session call.

```ts
import { beginExecute, finishExecute, pendingRequestKind, sponsor } from '@starknetfoundation/kamui-sdk';

location.assign(beginExecute({ keychainUrl, redirectUri: `${location.origin}/`, appName: 'My game', calls, send: 'app' }, localStorage));

// after the redirect back:
if (pendingRequestKind(localStorage, location.hash) === 'execute') {
  const approved = finishExecute(location.hash, localStorage); // throws if denied
  history.replaceState(null, '', location.pathname); // a reload must not read it again
  if (approved?.call) await sponsor('/api/kamui/sponsor', approved.call);
}
```

The signed call is valid for ten minutes from the approval, and the account accepts it once: after an uncertain failure, sending the same call again cannot run it twice. Approving the same request again before then gives back the same call. `KamuiWallet` does all of this when it has a `sponsor`, and keeps a call it could not send in `unsentApproval`.

Without `send: 'app'`, the keychain sends the transaction itself through the Kamui backend's `/sponsor`, without an app credential, and `finishExecute` returns `{ transactionHash }`. The hosted backend does not pay for that, so the transaction is refused; see [Status and limitations](/guide/limitations).

At most 10 calls and 100 calldata felts per call. A call to the user's own account is always refused.

## Self-paid session transactions

A session with `maxFeePerTx` above zero can also pay its own fees from the account's STRK balance, with a regular starknet.js `Account`:

```ts
import { createSessionAccount } from '@starknetfoundation/kamui-sdk';

const account = createSessionAccount({
  provider,
  address: connection.account,
  sessionPrivateKey: connection.session.privateKey,
  validUntil: connection.session.validUntil,
});
await account.execute([{ contractAddress: GAME, entrypoint: 'move', calldata: ['0x1'] }]);
```

`SessionAccount` always estimates fees with validation on. If you build session transactions yourself, pass `skipValidate: false`: the default estimate skips the session checks and comes out too low.
