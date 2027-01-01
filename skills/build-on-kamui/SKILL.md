---
name: build-on-kamui
description: Add sign-in, a Starknet account, sessions and fee sponsorship to an app with Kamui (the Starknet Foundation's embedded wallet). Use when asked to integrate Kamui, connect a Starknet app or game to the Kamui keychain, send session calls, sponsor fees for users, or name a session preset. Covers the browser flow, bots and game servers, renewals, session ends and the words to show users.
---

# Build on Kamui

Kamui is an embedded wallet for Starknet apps: the user signs in on a shared **keychain** page
(passkey, Google, or a guardian recovery), gets a Starknet smart account, and approves a
**session**: a key your app holds that may make only the calls the user agreed to. Your app signs
those calls itself; a relayer pays the fee through your server's sponsor route.

Read this file first, then the docs page that matches the task (links at the end). Code in this
file is taken from the docs' type-checked snippets; prefer those files over memory.

## Facts to get right before writing code

- Package: `@starknetfoundation/kamui-sdk` (ESM, with types). Peer: `starknet@11.12.0`; install
  both. Node 22.12 or later, Bun, Vite, Next.js and SvelteKit need no loader or alias.
- Two entry points: the default one, and `@starknetfoundation/kamui-sdk/starknet-start` for the
  wallet-standard wallet.
- Hosted keychains: `https://keychain.kamui.page` (mainnet) and `https://sepolia.kamui.page`
  (Sepolia). No app has a sponsor budget on mainnet, so `/sponsor` refuses every call there: on
  mainnet the app pays through its own paymaster (docs, "Your own paymaster").
- **Redirects by default.** The app navigates to the keychain and the answer comes back in the
  URL fragment of `redirectUri`. The page reloads. Popup mode is opt-in (`connectWithPopup`), is
  verified in Chrome, Safari, Firefox and Chrome on Android with an account already signed in, and the redirect flow must still work as the fallback.
- **The session key lives in your app's store** (`localStorage` in a browser, a file for a bot),
  under `kamui.*` keys. It never goes to the keychain or to your server.
- **The account enforces the session on chain.** Scope, expiry, call count and spending limits
  are checked by the account contract, not by Kamui's servers. A call outside the session is
  refused by the account whoever submits it.
- **Some token calls cannot be in a session.** Without a reviewed preset, the keychain refuses a
  scope with a token call no spending limit covers (`transfer_from`, `permit`, NFT approvals and
  transfers, and others), and returns `refused by the keychain: ...`. The SDK does not throw
  first. Use a one-off approval (step 6) for these calls. The rule is in the Sessions page,
  "Token calls outside a preset".
- **Sponsorship needs your server.** The app key is public; the sponsor token is private and
  only your server holds it. Kamui approves apps, not users: your route decides who may spend
  your budget.
- **Any change of owners revokes every session** on the account (a passkey added, a device
  removed, a guardian recovery). Your app learns it through `watchSession` and reconnects.
- **`http:` is allowed only on a loopback host** (`localhost`, `*.localhost`, `127.0.0.1`,
  `[::1]`). The page that opens the keychain must send a referrer of the same origin as `redirectUri`, and `redirectUri` carries no fragment.

## The browser flow

1. Connect. `beginConnect(options, store)` creates the session key, stores it, and returns the
   keychain URL to navigate to:

```ts
import { beginConnect } from '@starknetfoundation/kamui-sdk';

const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';

const terms = () => ({
  keychainUrl: 'https://sepolia.kamui.page',
  redirectUri: `${location.origin}/`,
  appName: 'My game',
  validUntil: Math.floor(Date.now() / 1000) + 24 * 3600,
  maxCalls: 200,
  calls: [{ to: GAME, entrypoint: 'move' }, { to: STRK, entrypoint: 'transfer' }],
  limits: [{ token: STRK, maxPerCall: 10n ** 18n, maxPerWindow: 5n * 10n ** 18n, windowSeconds: 86_400 }],
});

location.assign(beginConnect(terms(), localStorage));
```

   If the app has a reviewed preset, pass `preset: 'my-preset-id'` instead of `calls` and
   `limits`; the keychain shows the reviewed names. Keep `calls` too if an older keychain must
   be supported.

2. Read the answer when the user comes back, then take it out of the address bar:

```ts
import { finishConnect, loadConnection } from '@starknetfoundation/kamui-sdk';

const connection = finishConnect(location.hash, localStorage) ?? loadConnection(localStorage);
history.replaceState(null, '', location.pathname);
```

   `finishConnect` throws when the user denied the request or the answer does not match the
   pending request. Show that as a sentence, not as the thrown text.

   To pay for the approval through the app's own paymaster, add `send: 'app'` to the request,
   read the answer with `finishConnectApproval` and send its `call` with `sendSessionApproval`.
   `KamuiWallet` does both when its `session` has `send: 'app'`. The route must accept it: see
   "Paying for session approvals" in the Sponsorship page. Kamui's own `/sponsor` refuses it.

   If the app has a sign-up allowance, its server gets a one-time pass for each new user from
   `/api/apps/pass` and the page adds it to the request as `pass`, fetched before the click: see
   "Your own sign-up allowance" in the Sponsorship page. Sign-in works without one.

3. Send a sponsored call. `sessionCall` signs with the session key and reserves the next
   outside-execution nonce; `sponsor` posts it to your route and returns the transaction hash:

```ts
import { beginExtend, sessionCall, sponsor } from '@starknetfoundation/kamui-sdk';

const prepared = await sessionCall(connection, [{ contractAddress: GAME, entrypoint: 'move', calldata: ['0x1'] }], provider);
if (!prepared) {
  // The session used all its calls: ask for a renewal (step 5); nothing is sent.
  location.assign(beginExtend(connection, terms(), localStorage));
} else {
  const transactionHash = await sponsor('/api/kamui/sponsor', prepared.call);
}
```

   Several calls may be in flight at once; prepare them in order and send without waiting.
   `KamuiWallet.execute` does this itself. Calls in flight can overtake each other: put calls
   that depend on each other in one multicall, or wait for the first to be confirmed.

4. Use `watchSession` to disable session actions and show a reason when the session ends.
   For shared `localStorage`, copy `docs/snippets/browser/watch-session.ts`. Another tab
   can see `replaced` before the renewing tab returns. Preserve shared storage so
   `finishConnect` can read the pending request, then use `renewedConnection` on the next
   storage update to adopt the renewal and restart the watcher. A tab gets no storage event
   for its own writes. Pass the connection returned by `extendWithPopup` to the watcher's
   `adoptRenewal` method, even if the expiry stayed the same. Call `stop` when the app no longer
   needs the connection.

5. Renew before it runs out. `beginExtend(connection, options, store)` asks for new terms under
   the same key; the answer is read by `finishConnect`. Renew when under about a tenth of the
   calls or of the time is left, never in the middle of an action, and send what is already
   prepared first (calls signed before a renewal are refused after it).

6. Anything outside the session goes back to the keychain for a one-off approval:
   `beginExecute({ keychainUrl, redirectUri, appName, calls, send: 'app' }, store)` and
   `finishExecute`, which returns the signed call; send it through your sponsor route.
   Messages: `beginSignMessage` and `finishSignMessage`, or `sessionSignTypedData` inside the
   session.

## The sponsor route

A plain `Request -> Response` handler; it drops into Next.js route handlers, SvelteKit, Hono,
Bun.serve or Remix. Copy `docs/snippets/server/sponsor-route.ts` from the Kamui repository. It
adds two headers, `x-kamui-app-key` and `x-kamui-sponsor-token`, forwards `{ account, calldata }`
to the keychain's `/api/sponsor`, and passes the answer through: `{ transaction_hash }` or
`{ error: CODE }`. **It answers 403 until you fill in `isAllowed`**: the route attaches the
app's private credential to whatever it forwards, so it must decide who may spend the budget
(your own login, a rate limit per user or IP, an allow list of accounts) before it forwards
anything. Do not ship it returning `true` for everyone. Never put the token in the browser.

## Bots, scripts and game servers

The same session, approved once in the user's browser through a localhost round trip: the
script serves a page that navigates to the keychain and a callback page that posts the fragment
back. Copy `docs/snippets/node/` (`connect.ts`, `file-store.ts`, `main.ts`); a `KeyValueStore`
backed by a file replaces `localStorage`. Reuse the stored connection while
`isConnectionAlive(connection, provider)` says so.

## Wallet objects for existing connectors

`new KamuiWallet({ keychainUrl, provider, session, sponsor })` is a get-starknet style wallet
and `injectKamuiWallet(wallet)` announces it; `@starknetfoundation/kamui-sdk/starknet-start`
has the wallet-standard wallet for Starknet Start. A starknet-react 5 app uses `injectKamuiWallet`
and starknet-react's own injected connector with the id `kamui`. They cover a session:
no declares, no `wallet_deploymentData`, no `watchAsset`.

## Errors

The sponsor route answers `{ error: CODE }` with an HTTP status. Since SDK 0.3.0
`sponsor()` throws a `KamuiSponsorError` (0.2.0 threw a plain error, `sponsor: CODE`) with
`code`, `status`, `retryAfterMs` and `detail`, and `describeSponsorError(code)` returns
`{ title, hint, retry, spent }` so the app does not keep its own table. From
`docs/snippets/errors/send-sponsored.ts`: it waits `retryAfterMs` before a retry, stops after
three, and shows the sentence instead of throwing it:

```ts
// Send a prepared session call through your sponsor route, and turn a refusal into a sentence.
import { KamuiSponsorError, describeSponsorError, sponsor } from '@starknetfoundation/kamui-sdk';
import type { Call } from 'starknet';

const SPONSOR_ROUTE = '/api/kamui/sponsor';
const MAX_ATTEMPTS = 3;

declare function show(sentence: string): void; // your app's UI
declare function reconcile(): Promise<void>; // look the session's nonce up on chain before signing again

/** The transaction hash, or null when the refusal was shown to the user or handed to `reconcile`. */
export async function send(call: Call): Promise<string | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await sponsor(SPONSOR_ROUTE, call);
    } catch (error) {
      // Not a sponsor refusal (or SDK 0.2.0, which throws a plain Error): let it surface.
      if (!(error instanceof KamuiSponsorError)) throw error;
      const { title, retry } = describeSponsorError(error.code);
      if (retry === 'now' && attempt < MAX_ATTEMPTS) {
        // RELAYER_BUSY: nothing was sent or spent. Wait as long as the answer asks, then send the same call.
        await new Promise((resolve) => setTimeout(resolve, error.retryAfterMs ?? 1000));
        continue;
      }
      if (retry === 'check-chain') {
        await reconcile(); // the transaction may be on chain: never send the same work again blind
        return null;
      }
      show(title); // a sentence, never the code
      return null;
    }
  }
}
```

What an app does per code, whichever SDK version it has:

| Code | Meaning | Do |
|---|---|---|
| `FORBIDDEN` | Your own route refused it: the docs' route answers this until `isAllowed` is written | Write `isAllowed`; nothing reached Kamui |
| `APP_AUTH_REQUIRED`, `UNKNOWN_APP_KEY` | Credentials missing or wrong | Fix the server's headers and secrets |
| `CALL_NOT_SPONSORED` | The call is not one the app's preset sponsors | Pay for it, or extend the preset |
| `FUNDING_CAP`, `ACCOUNT_FUNDING_CAP` | The app's, the global or this account's budget is spent for the period | Tell the user to wait; ask for a larger budget |
| `SPENDING_PAUSED`, `FUNDING_DISABLED`, `SPONSOR_DISABLED` | Paused or off by the operator | Retry later |
| `FEE_ABOVE_CEILING`, `FUNDING_FEE_CEILING` | The call costs more than allowed | Smaller calls |
| `ACCOUNT_NOT_DEPLOYED`, `WRONG_CLASS` | Not a Kamui account | Check the connection |
| `REVERTED` | The account refused the call; `detail` says why | `checkSessionEnded`; the session may be over |
| `RELAYER_BUSY` | The relayer's nonce was out of step; nothing was sent or spent | Send again |
| `RATE_LIMITED` | Too many attempts | Wait `retryAfterMs`; rate-limit your own route |
| `PAYMASTER_SUBMISSION_UNCERTAIN`, `RPC_ERROR`, `UPSTREAM_UNAVAILABLE` | The transaction may have been sent | Check the chain before retrying |

A timeout or a lost answer may still have spent a nonce and budget: reconcile with the chain
before sending the same work again. `isSessionRefusal(error)` tells a session the account
refused apart from any other failure. Full list, with what was spent: the Errors reference.

## Words to show users

Use the keychain's names so the user reads one story across your screens and Kamui's.
`references/vocabulary.md` has the table: "this device's key", "passkey", "session", "this
site", "Starknet mainnet" or "Starknet Sepolia", "paid by <app>", "waiting period",
"recovery". Never show a felt, a selector, calldata, a nonce, a class hash, an HTTP status or a
`SCREAMING_CASE` code; one or two sentences, what happened and what to do, raw text under a
collapsed "Details".

## Before you say it works

Run through `references/checklist.md`: the redirect round trip on `http://localhost`, a denied
request, a session that ends (revoke it from the keychain's account page and watch the app
react), a call outside the scope refused by the account, the sponsor route with wrong
credentials, and the same call sent twice after a timeout.

## Where the details are

- Docs: `https://starknet-innovation.github.io/kamui/` (every page in one file at
  `/kamui/llms-full.txt`). Quickstart, Sessions (sizing, renewing, when it ends), Sponsorship,
  Presets, Build a game, Popup mode, Status and limitations, and the SDK reference.
- Repository: `https://github.com/starknet-innovation/kamui`. Snippets under `docs/snippets/`,
  the keychain protocol under `docs/reference/protocol.md`, presets under `presets/`.
- A complete game on Kamui: `https://github.com/haycarlitos/kamui-game-starter`.
