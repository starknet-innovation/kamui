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

Errors come back as `{ "error": "CODE" }` with an HTTP status, and `sponsor()` throws them as a `KamuiSponsorError` (since SDK 0.3.0). [Errors](/reference/errors#from-the-sponsor-route) lists every code with its cause, what to do and whether your budget was spent. The ones you meet while setting up:

| Code | Status | Check |
|---|---|---|
| `APP_AUTH_REQUIRED` | 403 | Your server's headers and secrets: no credential, or a wrong one |
| `UNKNOWN_APP_KEY` | 403 | `KAMUI_APP_KEY`: the app key is not registered |
| `CALL_NOT_SPONSORED` | 403 | Your preset: a call is not one it marks as sponsored |
| `ACCOUNT_NOT_DEPLOYED`, `WRONG_CLASS` | 400 | The connection: the address is not a Kamui account of a class served here |

A timeout or a lost answer may still have spent a nonce and budget. Reconcile with the chain before you send the same work again.
