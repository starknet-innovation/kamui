# Your own paymaster

This example pays for your players' calls with a [SNIP-29](https://github.com/starknet-io/SNIPs/blob/master/SNIPS/snip-29.md) paymaster account of your own, instead of Kamui's `/sponsor`. **On mainnet this is how an app pays.** You need no app key, no approval and no budget from Kamui. [Sponsorship](/guide/sponsorship#paying-with-your-own-paymaster) explains when to choose this and what stays with Kamui.

```
browser ── signed call ──▶ your route: who, what, how often ── + your key ──▶ your paymaster ──▶ Starknet
```

The full files are in [`docs/snippets/paymaster`](https://github.com/starknet-innovation/kamui/tree/main/docs/snippets/paymaster), type-checked against the SDK in CI.

| File | Runs on | What it does |
|---|---|---|
| `wallet.ts`, `play.ts` | the browser | Connects, sends calls, tells the player what happened |
| `route.ts` | your server | Your settings: the network, the key, the calls you pay for |
| `handler.ts` | your server | Checks the signed call and hands it to the paymaster |
| `limits.ts` | your server | Who you pay for, how often, and once per signed call |

## Before you start

- Install `@starknetfoundation/kamui-sdk` 0.6.0 or later and `starknet@11.12.0`, as in the [Quickstart](/guide/quickstart#_1-add-the-sdk).
- Get an API key from a paymaster that sponsors calls. With AVNU, [make one in its portal](https://docs.avnu.fi/docs/paymaster/gasfree); its endpoints are `https://sepolia.paymaster.avnu.fi` and, for mainnet, `https://starknet.paymaster.avnu.fi`.
- Have a login of your own. The route needs to know which player is asking.

## The browser

`sponsor` names your route. `send: 'app'` makes you pay for [approving and renewing the session](/guide/sponsorship#paying-for-session-approvals) too: leave it out, with `paysApprovals` in the route, and Kamui pays within its limits. Everything else is the wallet of any other Kamui app.

<<< @/snippets/paymaster/wallet.ts

One button that connects the first time and plays after that. It waits with `preConfirmed`, from [Faster feedback](/guide/games#faster-feedback): copy that file too.

<<< @/snippets/paymaster/play.ts

## The server

The route is a plain `Request → Response` handler. In Next.js, save it as `app/api/paymaster/route.ts`; it also works in SvelteKit, Hono, Bun and Remix.

<<< @/snippets/paymaster/route.ts

```sh
STARKNET_RPC_URL=https://YOUR-SEPOLIA-RPC
PAYMASTER_URL=https://sepolia.paymaster.avnu.fi
PAYMASTER_API_KEY=...        # a secret: never in the browser or in Git
KAMUI_ACCOUNT_CLASSES=0x...  # `classHash` in https://sepolia.kamui.page/config.json
```

**It pays for nobody until you write `playerOf`.** Return the player your login knows, with the Kamui account you linked to them, or `null` as the account of a player who has none yet: you then pay for their session approvals only. To link an account, have the player [sign a message in the keychain](/guide/sessions#signing-messages) once with `beginSignMessage`, and check it on your server with `verifyMessageSignature`. An address the browser merely sends you proves nothing.

The handler decodes the signed call and refuses what you do not pay for before your paymaster hears of it:

<<< @/snippets/paymaster/handler.ts

The limits decide who may spend your money:

<<< @/snippets/paymaster/limits.ts

- **Their own account only.** Otherwise one player could put another player's calls on record and block them.
- **Once per signed call.** The account runs a signed call once, but you could pay for a second transaction that reverts.
- **Session approvals apart.** They cost more than a call, so each player gets three a day. A new player's first one arrives before you could link an account, so it is paid for whatever the account is: their login is what limits it.
- **A limit per player.** A player who presses faster gets `RATE_LIMITED`. Nothing was sent, and the wallet uses the same place in the session for the next call.

## What the player sees

| What happened | Code | On screen |
|---|---|---|
| The move is in a block being built | | Your move counted. |
| More calls in a minute than `callsPerMinute` | `RATE_LIMITED` | That was a lot of moves at once. Wait a minute, then play on. |
| The paymaster did not answer cleanly | `PAYMASTER_SUBMISSION_UNCERTAIN` | We do not know yet if that move counted. Look at the board before you repeat it. |
| Sent, but the node did not give a result | | The same sentence. The next press looks again instead of sending a second move. |
| The move was undone on chain | | That move did not count. Try again. |
| Not signed in, or not their account | `FORBIDDEN` | This app is not paying for your calls right now. |
| The session has used all its calls | `SESSION_EXHAUSTED` | The keychain opens and asks for more |

A paymaster that has run out of credit also shows up as `PAYMASTER_SUBMISSION_UNCERTAIN`: the route cannot tell from outside whether a transaction was sent. The paymaster's error code is in your server's log.

## Before you go live

- **Set a spending limit with your paymaster.** A sponsored SNIP-29 request carries no fee limit, so nothing in this code caps what one call costs you.
- **Several servers need a shared record.** `limits.ts` keeps its lists in memory. With more than one process, move them to a shared store and make each check and write one atomic step.
- **Change the network in three places:** `keychainUrl`, `chainId` and the two endpoints. A chain id from another network makes every signature wrong.
- **Try a call approved with a passkey**, if you pay for session approvals or use one-off approvals. It costs far more to verify. AVNU's software paid for it in our run on Sepolia, and Chipi Pay's service [paid for one on mainnet](https://github.com/starknet-innovation/kamui/blob/main/services/backend/PAYMASTER.md#passkey-approvals-through-chipi-pay-28-december-2026) after a fix: it used to ask for more gas than the network allows.

## What is tested

On 24 December 2026 the server files ran end to end on a local devnet, with `KamuiWallet`, the real account contract and a stand-in paymaster that submits what it is given: calls landed, a call posted twice was paid for once, a visitor who was not signed in was refused, and of eight calls started together the six within the limit landed and two got `RATE_LIMITED`. On 1 January 2027 they ran there again with `send: 'app'`: the paymaster put the session on the account, and the calls above followed. The test is [`docs/tests/paymaster-devnet.test.ts`](https://github.com/starknet-innovation/kamui/blob/main/docs/tests/paymaster-devnet.test.ts).

On 28 December 2026 they ran against AVNU's own open source paymaster, version 1.6.0, which we hosted ourselves: first beside a local fork of Sepolia, with an account of the class that Kamui's site uses, then on the public Sepolia network, with an account of a newer class that the site does not use yet. It paid for session calls (one, then five started together), one-off calls approved with a device key, with and without arguments, and a one-off call approved with a passkey. It refused a wrong key. The script is [`docs/tests/paymaster-service.ts`](https://github.com/starknet-innovation/kamui/blob/main/docs/tests/paymaster-service.ts). These are from the public network:

| Call | L2 gas | Fee paid, STRK |
|---|---:|---:|
| [Session call](https://sepolia.voyager.online/tx/0x49161f6020b5fdbb7e7d37dc8db8257ed5e43c3c256b6c112434928a215ea6) | 2.5 million | 0.040 |
| [One-off call, device key](https://sepolia.voyager.online/tx/0x730cd4bec2f8a251ffd9df0c4dbe4e8d79ee8afbe671ad73d54ef05aafff3cd) | 2.3 million | 0.037 |
| [One-off call, passkey](https://sepolia.voyager.online/tx/0x6fc1d04ec0bba5d29b38b7defc8a1f0ca6952373b2ec427840ef48eeb9dbb6f) | 90 million | 1.417 |

**The first run on the public network failed one check.** With AVNU's default settings, four of the five calls started together landed. The fifth was refused with error 156, `lock is unavailable`, which the player's app sees as `PAYMASTER_SUBMISSION_UNCERTAIN`: the setup makes two relayers, and a call waits one second for a free one. With `relayers.lock.retry_timeout` at 10, every check passed. If you host it yourself:

- Raise `relayers.lock.retry_timeout`, and add relayers for a busy game.
- Raise `starknet.timeout`, one second by default, when your node is slow.

The run on the fork found that SDK 0.4.0 wrote arguments in decimal. AVNU's hosted service on Sepolia refuses that form with the same error, and reads the corrected one, which 0.5.0 sends.

On 1 January 2027 the same script ran again beside a local fork of Sepolia, against AVNU's published image of that day, with an account of the class that Kamui's site uses and `send: 'app'` added. The service paid for two session approvals, one signed with a device key (3.9 million L2 gas) and one with a passkey (91 million), a call with each new session landed, and the route refused to pay for the same approval twice. The script signed in the keychain's place, so no keychain page was part of it.

**Not tested:** a session approval through these files on a public network or with AVNU's hosted service (AVNU's service and another one have each sent the same transaction for [Kamui's backend](https://github.com/starknet-innovation/kamui/blob/main/services/backend/PAYMASTER.md)), a call paid for by AVNU's hosted service, which needs an API key and may have other limits on calls sent together, anything on mainnet with these files, and `play.ts` in a browser (its handling of results was checked with fakes). Kamui's own backend has sent the same kind of request through [AVNU on Sepolia and another service on mainnet](https://github.com/starknet-innovation/kamui/blob/main/services/backend/PAYMASTER.md).
