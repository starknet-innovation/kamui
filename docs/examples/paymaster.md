# Your own paymaster

This example pays for your players' calls with a [SNIP-29](https://github.com/starknet-io/SNIPs/blob/master/SNIPS/snip-29.md) paymaster account of your own, instead of Kamui's `/sponsor`. You need no app key, no approval and no budget from Kamui. [Sponsorship](/guide/sponsorship#paying-with-your-own-paymaster) explains when to choose this and what stays with Kamui.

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

- Install `@starknetfoundation/kamui-sdk` 0.4.0 or later and `starknet@11.12.0`, as in the [Quickstart](/guide/quickstart#_1-add-the-sdk).
- Get an API key from a paymaster that sponsors calls. With AVNU, [make one in its portal](https://docs.avnu.fi/docs/paymaster/gasfree); its Sepolia endpoint is `https://sepolia.paymaster.avnu.fi`.
- Have a login of your own. The route needs to know which player is asking.

## The browser

`sponsor` names your route. Everything else is the wallet of any other Kamui app.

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

**It pays for nobody until you write `playerOf`.** Return the player your login knows, with the Kamui account you linked to them. To link an account, have the player [sign a message in the keychain](/guide/sessions#signing-messages) once with `beginSignMessage`, and check it on your server with `verifyMessageSignature`. An address the browser merely sends you proves nothing.

The handler decodes the signed call and refuses what you do not pay for before your paymaster hears of it:

<<< @/snippets/paymaster/handler.ts

The limits decide who may spend your money:

<<< @/snippets/paymaster/limits.ts

- **Their own account only.** Otherwise one player could put another player's calls on record and block them.
- **Once per signed call.** The account runs a signed call once, but you could pay for a second transaction that reverts.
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
- **Several servers need a shared record.** `limits.ts` keeps its two lists in memory. With more than one process, move both to a shared store and make each check and write one atomic step.
- **Change the network in three places:** `keychainUrl`, `chainId` and the two endpoints. A chain id from another network makes every signature wrong.
- **Try a call approved with a passkey**, if you use one-off approvals. It costs far more to verify, and one service [refused it](https://github.com/starknet-innovation/kamui/blob/main/services/backend/PAYMASTER.md).

## What is tested

On 24 December 2026 the server files ran end to end on a local devnet, with `KamuiWallet`, the real account contract and a stand-in paymaster that submits what it is given: calls landed, a call posted twice was paid for once, a visitor who was not signed in was refused, and of eight calls started together the six within the limit landed and two got `RATE_LIMITED`. The test is [`docs/tests/paymaster-devnet.test.ts`](https://github.com/starknet-innovation/kamui/blob/main/docs/tests/paymaster-devnet.test.ts).

**Not tested:** these files against a real paymaster service, and `play.ts` in a browser (its handling of results was checked with fakes). Kamui's own backend has sent the same kind of request through [AVNU on Sepolia and another service on mainnet](https://github.com/starknet-innovation/kamui/blob/main/services/backend/PAYMASTER.md).
