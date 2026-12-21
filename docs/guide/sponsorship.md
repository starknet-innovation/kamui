# Sponsorship

Kamui pays the fees of session calls for **approved apps**. Your browser code signs a call with the session key; your **server** forwards it with your app's credential; Kamui checks the credential, the account and your budget, and submits it.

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

There is no self-serve registration or dashboard yet. On mainnet (`https://keychain.kamui.page/api/sponsor`) no app has a budget as of 20 December 2026: `GET https://keychain.kamui.page/api/health/api` reports `sponsor: false`, and every call to `/sponsor` is refused until the first app is registered there. The Sepolia endpoint is `https://sepolia.kamui.page/api/sponsor`.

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

## Errors

Errors come back as `{ "error": "CODE" }` with an HTTP status, and SDK 0.2.0 includes the refusal code in the error message. The unreleased SDK adds typed errors and retry guidance. The common ones:

| Code | Status | Meaning | What to do |
|---|---|---|---|
| `APP_AUTH_REQUIRED` | 403 | No credential, or a wrong one | Check your server's headers and secrets |
| `UNKNOWN_APP_KEY` | 403 | App key not registered | Check `KAMUI_APP_KEY` |
| `CALL_NOT_SPONSORED` | 403 | A call is not one your preset sponsors | Pay for it yourself, or ask for the method to be marked sponsored in your preset |
| `FUNDING_CAP`, `ACCOUNT_FUNDING_CAP` | 429 | Your app's, the global or this account's budget is spent for this period | Wait (`retryAfterMs`), or ask for a larger budget |
| `SPENDING_PAUSED`, `FUNDING_DISABLED`, `SPONSOR_DISABLED` | 503, 403, 403 | Sponsorship is paused or off | Retry later, or ask the Kamui team |
| `FEE_ABOVE_CEILING`, `FUNDING_FEE_CEILING` | 402 | The call costs more than allowed | Split the work into smaller calls |
| `ACCOUNT_NOT_DEPLOYED`, `WRONG_CLASS` | 400 | The address is not a Kamui account | Check the connection |
| `SPONSOR_NONCE_USED`, `SPONSOR_NONCE_IN_FLIGHT` | 409 | The same signed call was already sent (the account has consumed its nonce), or was already paid for by an earlier request and may be in the pool | Do not resend it; check the chain, then sign a fresh call with the next nonce |
| `REVERTED: <reason>` | 400 | The account refused the call; `detail` carries the reason | `checkSessionEnded`, see [When a call fails](/guide/sessions#when-a-call-fails) |
| `RELAYER_BUSY` | 503 | The relayer's nonce was out of step; it is re-read on the next send. Nothing was sent or spent | Send again (`retry-after: 1`) |
| `RELAYER_VALIDATION_FAILED` | 503 | Starknet could not validate the relayer as the transaction sender | Retry later |
| `RATE_LIMITED` | 429 | Too many attempts from one client or overall | Wait `retryAfterMs`; rate-limit your own route |
| `PAYMASTER_SUBMISSION_UNCERTAIN`, `RPC_ERROR`, `UPSTREAM_UNAVAILABLE` | 502 | The transaction may have been sent | Check the chain before you retry |

A timeout or a lost answer may still have spent a nonce and budget. Reconcile with the chain before you send the same work again. Full list, with what was spent: [Errors](/reference/errors#from-the-sponsor-route).
