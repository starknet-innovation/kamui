# Sponsorship

Your users never pay a network fee for a session call. There are two ways to pay for them:

| | Who pays | Use it |
|---|---|---|
| **[Your own paymaster](#paying-with-your-own-paymaster)** | You, through an account with a paymaster such as AVNU | **On mainnet.** No approval or budget from Kamui |
| **Kamui's `/sponsor`**, the rest of this page | Kamui, within a budget it sets for your app | On Sepolia, to build and test. No app has a budget on mainnet |

Your STRK never goes through Kamui: it has no route by which an app pays Kamui for its calls. Kamui also pays when a user approves, renews or revokes a session. With your own paymaster you can [pay for approvals and renewals](#paying-for-session-approvals) yourself, so that Kamui's limits on them do not apply to your users.

With `/sponsor`, your browser code signs a call with the session key; your **server** forwards it with your app's credential; Kamui checks the credential, the account and your budget, and submits it.

```
browser ──{ account, calldata }──▶ your server ──+ x-kamui-app-key
                                                 + x-kamui-sponsor-token ──▶ sepolia.kamui.page/api/sponsor
                                                                             ◀── { transaction_hash }
```

## Getting approved

[Open an issue in the Kamui repository](https://github.com/starknet-innovation/kamui/issues) with your app's name, the origins it runs on and the network; the Kamui team registers it. Registration sets your budget (transactions and fees per period, per account and overall) and gives you:

| Value | Where it goes |
|---|---|
| App key, e.g. `my_game_sepolia_01` | Your server. It is public, but only the server needs it. |
| Sponsor token | Your server's secrets. **Never** in browser code, config served to the browser, Git or screenshots. Kamui stores only its SHA-256. |

On Sepolia you can also [register your app yourself](#registering-your-app-yourself): you get the key and the token at once, then ask the Kamui team for a budget in the same way. Mainnet does not have this yet, and there is no dashboard. On mainnet (`https://keychain.kamui.page/api/sponsor`) no app has a budget as of 20 December 2026: `GET https://keychain.kamui.page/api/health/api` reports `sponsor: false`, and every call to `/sponsor` is refused. Use [your own paymaster](#paying-with-your-own-paymaster) there. The Sepolia endpoint is `https://sepolia.kamui.page/api/sponsor`.

## Your sponsor route

A plain `Request → Response` handler. It works as a Next.js route handler, a SvelteKit `+server.ts`, in Hono, Bun or Remix:

<<< @/snippets/server/sponsor-route.ts

::: warning Kamui approves your app, not your users
Anyone who can call your route can spend your budget, within what each user's session allows. The route above answers 403 until you fill in `isAllowed`: your login, per-user or per-IP rate limits, a captcha, an allow-list. Do not ship it returning `true` for everyone.
:::

In the browser, pass your route to `sponsor`:

```ts
const hash = await sponsor('/api/kamui/sponsor', prepared.call);
```

A server that holds the credential itself can call Kamui directly, see the [Node.js example](/examples/node).

## What Kamui checks

- The app key and token match a registered app.
- The account is a deployed Kamui account of the expected class.
- The outside execution's nonce is still unused on the account, and no earlier request paid for the same nonce on this network: one signed call is paid for and sent once, however many times it is submitted.
- The call is an `execute_from_outside_v2` the account will accept, with a fee within limits.
- When your app's entry names a [preset](/guide/presets), every call in the transaction is to a function the preset marks `"sponsored": true` on this network. Otherwise `CALL_NOT_SPONSORED`, whoever sent it.
- Your app's budget, the account's budget and the global budget are not spent.

The **account** is the authority over what the call may do: a call outside the session's scope or limits fails on chain no matter who submits it.

## Registering your app yourself

On Sepolia since 25 December 2026. Mainnet does not have it yet and answers `404 NOT_FOUND`. A deployment that has the code but not the setting answers `404 APPS_NOT_AVAILABLE`.

A Starknet account you control, in any wallet and deployed on the network, signs a message. It sends no transaction and pays no fee. You get an app key and a sponsor token at once, and **the app is paid for nothing until the Kamui team gives it a budget**: until then `/sponsor` answers `403 SPONSOR_DISABLED`. On mainnet the app also needs a [preset](/guide/presets).

<<< @/snippets/node/register-app.ts

`registerApp` takes a starknet.js `Account`, or the account object of a connected wallet. Kamui's API answers no other site's page, so run it from a script or your server: in a browser, sign on the page and send the request from your server.

Keep the account. It is the only one that can replace a lost or stolen token by itself: `resetToken` returns a new one, and every earlier token stops working at once. One account can register five apps.

## Your usage and your token

Two more routes answer your server about its own app, with the same two headers as `/sponsor`. They are on Sepolia since 25 December 2026. Mainnet does not have them yet.

`POST /api/apps/usage` with the body `{}` returns your limits and what is counted against them:

```json
{
  "name": "My game", "preset": null, "suspended": false,
  "periodSeconds": 3600,
  "calls": { "used": 12, "limit": 1000 },
  "maxFees": { "used": "3100000000000000000", "limit": "100000000000000000000" },
  "perAccount": { "calls": 60, "maxFees": "10000000000000000000" },
  "maxFeePerCall": "1000000000000000000",
  "oldestLeavesAt": 1798200000000,
  "last30Days": { "calls": 4021, "maxFees": "990000000000000000000" },
  "grant": { "used": "2400000000000000000000", "total": "5000000000000000000000", "endsAt": 1806451200000 },
  "signups": null,
  "tokens": [{ "createdAt": 1798000000000, "expiresAt": null }]
}
```

Fees are in fri (10^18 fri is 1 STRK). They are the **signed maximum** of each transaction, which is what your budget counts, not the lower fee the network takes. The period slides: `oldestLeavesAt` is when the oldest call still counted leaves it, in milliseconds. `grant` is what your app may use over its whole life and when that ends, or `null` when neither is set. `signups` is your [sign-up allowance](#your-own-sign-up-allowance), `null` without one. `tokens` lists the tokens that work now, and is empty when the operator keeps your app in a file.

`POST /api/apps/token/rotate` with `{ "graceSeconds": 3600 }` returns a new token, once: `{ "token", "previousExpiresAt" }`. Every earlier token stops working after `graceSeconds` (0 to 86400, one hour when left out), so you can deploy the new one first. If the answer is lost, rotate again with the old token before it expires.

If a token leaked, rotate with `graceSeconds: 0`. Whoever holds the token can rotate it too: if yours stops working, or you lost it, use [`resetToken`](#registering-your-app-yourself) with the account that registered the app, or ask the Kamui team to replace it.

Call both from your server only. They need the sponsor token, which must never reach a browser.

## Your own sign-up allowance

Kamui pays when a user creates an account or signs in on a new device, and limits how many of those it pays for in an hour, for all apps together. A launch can use that up. With a sign-up allowance your app has limits of its own, and your users no longer compete with everyone else's. **Kamui still pays**; your app pays nothing. Ask the Kamui team for one, as for a [budget](#getting-approved).

Your server asks for a **pass** for each new user, with the same two headers as `/sponsor`:

<<< @/snippets/server/signup-pass.ts

Your page gets the pass before it shows its sign-in button, and puts it in the session it asks for:

```ts
const { pass } = await fetch('/api/kamui/signup-pass', { method: 'POST' }).then((r) => r.json());
const kamui = new KamuiWallet({
  keychainUrl, provider, sponsor,
  session: () => ({ appName: 'My game', validUntil, maxCalls, calls, ...(pass ? { pass } : {}) }),
});
```

Get it ahead, not in the click: a browser blocks a popup that opens after a wait.

- A pass pays for **one account creation and one sign-in** of one account, within one hour. A new user needs both; a user with an account needs at most the sign-in.
- **A pass never makes a sign-in fail.** If it is used, too old or unknown, or your allowance is spent, Kamui pays within its usual limits, as without a pass.
- **It does not cover the session approval.** That is a third paid transaction: [pay for it yourself](#paying-for-session-approvals), or Kamui does, within its usual limits.
- **Your server decides who gets one.** Anyone who can call your route can use up your allowance.
- **The limit on attempts per address stays.** Kamui's API takes a few sign-ins a minute from one network address, so many players behind one connection still have to spread out.
- `signups` in the answer of [`/apps/usage`](#your-usage-and-your-token) says how much of it is used. Each creation and each sign-in counts as one.

It needs SDK 0.6.0 and a keychain that knows `pass`; an older keychain ignores it. No hosted deployment has the setting on yet: `/apps/pass` then answers `404` or `403 APP_SIGNUPS_DISABLED`.

## Paying with your own paymaster

This is the way to pay for your users' calls on mainnet, and it works on Sepolia too. If you have an account with a paymaster that speaks [SNIP-29](https://github.com/starknet-io/SNIPs/blob/master/SNIPS/snip-29.md), it can pay for your users' calls in place of Kamui's `/sponsor`. You need no app key, sponsor token or Kamui budget. The wallet is the same; its `sponsor` option names another route.

**[Your own paymaster](/examples/paymaster) is the complete example**, with the browser and the server to copy. Its route turns the signed call into the paymaster's request with [`paymasterInvoke`](/reference/sdk#paymasterinvoke-call-chainid-paymasterinvoke), and starknet.js's `PaymasterRpc.executeTransaction` sends it.

**SDK version.** Up to 0.4.0, `paymasterInvoke` wrote a call's arguments in a form that AVNU's service refuses, so only calls without arguments went through. Use 0.5.0 or later.

**What stays with Kamui.** Your paymaster pays for session calls, for [one-off approvals](/guide/sessions#outside-the-session-one-off-approvals) and, if you ask for it, for approving and renewing the session itself. Creating the account, signing in on a new device and revoking a session still go through Kamui, which pays for them within its own limits. For the first two it can give your app [limits of its own](#your-own-sign-up-allowance).

### Paying for session approvals

Add `send: 'app'` to the session you ask for. The keychain then hands the signed approval back instead of sending it, and the wallet posts it to your `sponsor` route:

```ts
const kamui = new KamuiWallet({
  keychainUrl, provider,
  sponsor: '/api/paymaster',
  session: () => ({ appName: 'My game', validUntil, maxCalls, calls, send: 'app' }),
});
```

The user sees that your site sends the approval and pays for it. `connect` and `renew` settle, and `resume` returns the session, once the account has it. If your route refuses, the wallet keeps the signed approval for its ten minutes, and the next `connect` or `renew` sends it again without asking the user. Without the wallet, use [`finishConnectApproval` and `sendSessionApproval`](/reference/sdk#finishconnectapproval-fragment-store-connectapproval-null).

It needs SDK 0.6.0. A keychain that does not know `send` yet sends the approval itself and Kamui pays, with no change in your code.

Your route has to accept it, and decide for which users:

- **Pay only for your own sessions.** An approval is a call to the user's account, not to your contract. [`approvedSession`](/reference/sdk#approvedsession-account-calls-approvedsession-null) reads what the session may call; the example pays when all of it is in `paidCalls`.
- **A new user's account is not linked to your login yet.** The approval is the first thing your server sees of it. The example pays for a signed-in player's first approvals without a linked account, three a day.
- **It costs more than a call**, and much more when the user approves with a passkey (see below).
- **Kamui's [ceilings](/guide/sessions#sizing-a-session) on a session's length and calls do not apply**, since Kamui does not pay. What the keychain refuses stays the same.

::: warning Your route decides what you pay for
Anyone can post to the route, and the paymaster sees only your key. The example refuses calls outside `paidCalls`, and accounts whose class is not in `accountClasses`. Its `limits.ts` pays only for a signed-in player's own account, a set number of times a minute, and once per signed call; it pays for nobody until you connect it to your login. If you write your own checks:

- **Repeats.** The account runs a signed call once, but the route may be sent it twice, and the second transaction would revert. Record `invoke.account` with `invoke.nonce` until `invoke.executeBefore`, and answer `'in-flight'` for a pair that is on record: the wallet then leaves that nonce alone, while after `false` or `'rate-limited'` its next call uses it again. Do not keep the record longer: once `executeBefore` has passed, `KamuiWallet` can sign a new call with a nonce the account has not used.
- **Bad signatures.** The route does not verify the signature; the account does, on chain. Ask your paymaster whether it simulates a transaction before it pays for it.
- **How much.** A sponsored SNIP-29 request carries no fee limit. Set spending limits with your paymaster.
:::

What to know:

- **Never call `buildTransaction`** (or starknet.js's `executePaymasterTransaction`, which does). The paymaster would build typed data of its own, and a session's nonce must be one of those reserved for it. The user has already signed; only `executeTransaction` is needed.
- **Leave `caller` out of the wallet's `window`.** A call that names its caller is refused with `PAYMASTER_CALLER_MUST_BE_ANY`, since the paymaster's own relayer submits it.
- **Use the right chain id.** The typed data includes it. With another network's id it does not match the signature.
- **A passkey costs more to verify** than a device key or a session key. It took about 90 million L2 gas against 2.3 million in [our run with AVNU's software](/examples/paymaster#what-is-tested), which paid for it. On mainnet, another service first refused such a transaction, because it asked for more gas than the network allows, and [paid for one](https://github.com/starknet-innovation/kamui/blob/main/services/backend/PAYMASTER.md#passkey-approvals-through-chipi-pay-28-december-2026) once that was fixed: 1.49 STRK, against 0.06 for the device key. Try one with your service before you rely on it.
- **After `PAYMASTER_SUBMISSION_UNCERTAIN`**, check the chain before you sign the same work again: the transaction may have been sent.

Without starknet.js, the request is one JSON-RPC POST, with `account`, `typedData` and `signature` from `paymasterInvoke`:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "paymaster_executeTransaction",
  "params": {
    "transaction": {
      "type": "invoke",
      "invoke": { "user_address": "<account>", "typed_data": "<typedData, an object>", "signature": ["0x..."] }
    },
    "parameters": { "version": "0x1", "fee_mode": { "mode": "sponsored" } }
  }
}
```

## Errors

Errors come back as `{ "error": "CODE" }` with an HTTP status, and `sponsor()` throws them as a `KamuiSponsorError` (since SDK 0.3.0). [Errors](/reference/errors#from-the-sponsor-route) lists every code with its cause, what to do and whether your budget was spent. The ones you meet while setting up:

| Code | Status | Check |
|---|---|---|
| `APP_AUTH_REQUIRED` | 403 | Your server's headers and secrets: no credential, or a wrong one |
| `UNKNOWN_APP_KEY` | 403 | `KAMUI_APP_KEY`: the app key is not registered |
| `CALL_NOT_SPONSORED` | 403 | Your preset: a call is not one it marks as sponsored |
| `ACCOUNT_NOT_DEPLOYED`, `WRONG_CLASS` | 400 | The connection: the address is not a Kamui account of a class served here |

A timeout or a lost answer may still have spent a nonce and budget. Reconcile with the chain before you send the same work again.
