# Build a game on Kamui

A game is the case Kamui's sessions were made for: many small transactions, each one signed by a key the player's account allowed for a while, none of them interrupting play. This page follows the [game starter](https://github.com/haycarlitos/kamui-game-starter), a [Dojo](https://dojoengine.org) world with one action and a web client on the SDK, and says what each part does for the player.

## What the player goes through

1. Opens the game and clicks "Play with Kamui". The page sends the keychain a connect request that names the game's [preset](/guide/presets).
2. Signs in at the keychain, with a passkey or a Google account, the first time on this device.
3. Approves the session. The screen names the game's contract and its one function in words ("Move: moves your piece one square"), marked as reviewed, with the addresses still visible, and says how many calls the session may make and until when.
4. Is back in the game. Every move is a session call: the page signs it with the session key, the game's server asks `/sponsor` to pay for it, and the account checks on chain that the key is allowed to call that function. The player confirms nothing and pays nothing.
5. Can see and end the session from the keychain's account page, where it is listed by the same names.

## The world

The starter's world is deliberately small, so the Kamui part is easy to see:

- One model, `Position`, keyed by the player's address: `x`, `y` and a `moves` counter.
- One action, `move(direction)`, that steps the caller's piece one square and stays on the board at the edges. The caller is the account that executes the call, so a session key moving for an account moves that account's piece, and no key is a player.
- One view, `position(player)`, so the client can read a square with a plain `call` and no indexer.

Nothing in the world knows about Kamui. A Kamui account calls it like any other account.

## The client

The client is one page on the SDK, served by a small server that also proxies `/sponsor` with the game's credentials, so the browser never holds them.

The connect request names the preset and, for a keychain released before presets, the same scope as plain calls:

```ts
beginConnect(
  {
    keychainUrl,
    redirectUri: `${location.origin}/`,
    appName: 'Kamui game starter',
    validUntil: Math.floor(Date.now() / 1000) + 2 * 3600,
    maxCalls: 200,
    preset: 'game-starter',
    calls: [{ to: actions, entrypoint: 'move' }],
  },
  localStorage,
);
```

The request sets no `maxFeePerTx`, so the session the keychain approves is sponsored only: the player's account never pays a fee for a move, and the account refuses a move that asks it to. Every move therefore goes through the game's sponsor route, where the game's credential and budget pay for it through Kamui's relayer. A game that wants moves paid from the player's own account instead sets `maxFeePerTx` and uses [self-paid session transactions](/guide/sessions#self-paid-session-transactions).

Each move is a session call, paid through the game's sponsor route:

```ts
const prepared = await sessionCall(connection, [{ contractAddress: actions, entrypoint: 'move', calldata: ['1'] }], provider);
const transaction = await sponsor('/api/sponsor', prepared.call);
await provider.waitForTransaction(transaction);
```

The session key stays in `localStorage` and is checked against the account at every load, so closing the tab does not ask for a new approval. `sessionCall` returns `null` when the session has used all its calls, so the starter [renews](/guide/sessions#renewing-a-session) before that: when under a tenth of the moves or of the time is left, the page offers Renew, one approval through `beginExtend` that gives the same session key fresh moves and time while play goes on. A session that is spent anyway rests the controls until the player renews; a session that expired, or that the account stopped accepting, says why and offers a new one.

### Faster feedback

`waitForTransaction` settles once the transaction is `ACCEPTED_ON_L2`, and starknet.js waits 5 seconds before its first look and between looks. A game can show a move earlier, when the transaction is `PRE_CONFIRMED`: included in the block being built.

<<< @/snippets/browser/transaction-result.ts

- **A pre-confirmed result can still change.** Use it to move the piece on screen. Wait for `ACCEPTED_ON_L2` (`accepted` above) before anything of value: a prize, a trade, a purchase, a record on your server.
- **A revert is not an error to `waitForTransaction`.** A reverted transaction has a finality status like any other, pre-confirmed included, so the call returns its receipt without throwing. Check `isReverted()`, as above, and put the piece back.
- **Read the same state you waited for.** starknet.js reads at the `latest` block by default, which does not hold a pre-confirmed move yet. Pass `'pre_confirmed'` as the block: `provider.callContract(call, 'pre_confirmed')`.

## The preset

The game's `preset.json` names the actions contract on each network, the one function, and marks it sponsored:

```json
{
  "id": "game-starter",
  "name": "Kamui game starter",
  "origins": ["https://game.example"],
  "chains": {
    "SN_MAIN": {
      "contracts": [
        {
          "address": "0x...",
          "name": "Game board",
          "methods": [
            { "entrypoint": "move", "name": "Move", "description": "Moves your piece one square: left, right, up or down.", "sponsored": true }
          ]
        }
      ]
    }
  }
}
```

Submitting it is a pull request to the Kamui repository; the review and what it checks are in [Presets](/guide/presets#submitting-a-preset). Two effects follow from the merge: the approval screen shows the names above instead of a selector, and `/sponsor` pays only for `move`, whoever holds the game's credential.

## Sponsorship

The game pays for its players' moves. Its entry in Kamui's funding policy names its preset and sets how much it is willing to pay per hour and per player; [Sponsorship](/guide/sponsorship) has the fields. On the hosted mainnet API no app has such an entry yet (its health page reports `sponsor: false`), so a game on mainnet today runs its own backend and relayer, as the run below did, pays through [its own paymaster](/guide/sponsorship#paying-with-your-own-paymaster), or waits for its app to be approved. A game that wants to charge for some actions marks them `"sponsored": false` in the preset and lets the player's own account pay for those, or leaves them out of the session altogether so the player approves each one.

## Adding to the game

Every function a session may call gets a line in the preset with a name and a description, and the sponsor flag that says who pays. The scope of one session is at most 64 functions; a game that outgrows that gives different parts of play different sessions. The keychain shows a token transfer or approval with its amount and a spending limit, so a game with an in-game currency asks for a limit in the preset's `limits` and the player sees exactly how much the session may move.

## On mainnet

The starter has played on mainnet through a Kamui session. On 10 December 2026 the account `0x61bb2843377c6ad3c6f7810d1b87ac1dbd47b9eafc1c1c1f680ca481aaae377` (the DevAccount of `contracts/docs/mainnet-proof-final-class.md`, signed in to a local keychain with its device key) opened the game, approved the `game-starter` preset's session, and sent ten moves with the arrow keys. Every move was signed by the session key and paid by the game's budget through `/sponsor`; the player confirmed nothing and paid nothing.

The session grant, sent by the keychain through `/wallet/sponsor`: [0x780d6d23...](https://voyager.online/tx/0x780d6d239d1666c55faac587adbace9f8953c853c136a79fef430ebc8d024c0), block 19270005, 0.0766 STRK.

| Move | Direction | Transaction | Block | Fee (STRK, paid by the game) | Confirmed after |
|---|---|---|---|---|---|
| 1 | Right | [0x3d3bff63...](https://voyager.online/tx/0x3d3bff634121cc49d6fe57666eec12334129a2807c498c650ee5c65021c97f5) | 19270010 | 0.1044 | 7.3 |
| 2 | Right | [0x41647bca...](https://voyager.online/tx/0x41647bca6b03808425e75a4ca8c33e82c33d2e5248b4d33dfe5d0dd605d2dd3) | 19270015 | 0.0877 | 7.2 |
| 3 | Down | [0x6e3260d1...](https://voyager.online/tx/0x6e3260d1d9dfb64e5849a8ec4ae54fbcb47a491d6c8e6e3cf6b3014f10a9a95) | 19270020 | 0.0961 | 7.2 |
| 4 | Down | [0x7d2f85d8...](https://voyager.online/tx/0x7d2f85d803c4ff1d5ebf01fab1bbb32978b2c54b860fa63d2387ceee3270e91) | 19270025 | 0.0877 | 7.3 |
| 5 | Right | [0x485ed812...](https://voyager.online/tx/0x485ed81271abf51970b9cd3148b6311679654497d6f3dab1105c7101c2341ca) | 19270030 | 0.0877 | 7.2 |
| 6 | Down | [0xe8b026d0...](https://voyager.online/tx/0xe8b026d0f244e8418c6089bf6e5dbd98218b309b91777bf214de6e7301fc97) | 19270035 | 0.0877 | 7.2 |
| 7 | Left | [0x35242d7d...](https://voyager.online/tx/0x35242d7d0353f222df19e36f372bb6547a1625c123f2ae896d33f9361ab643c) | 19270040 | 0.0877 | 7.8 |
| 8 | Up | [0x71e4d9bf...](https://voyager.online/tx/0x71e4d9bf5fa7d53c3b65db1d099dc6e3e7d5f62da3f71c65cf07124146fbb89) | 19270045 | 0.0877 | 7.2 |
| 9 | Left | [0x7590ee09...](https://voyager.online/tx/0x7590ee09367736acbba4eb0991f1b34732e4ea7c7c0a6b67324231aff069024) | 19270050 | 0.0877 | 7.4 |
| 10 | Up | [0x7a8b5338...](https://voyager.online/tx/0x7a8b53389d5413bc9e97566e438e6acadfa4f18522a64ff15348c8d87c34ecd) | 19270055 | 0.0876 | 7.2 |

Ten moves cost 0.90 STRK and each was confirmed 7 to 8 seconds after the key press, with the game's server asking the backend to pay and the page waiting for the receipt. The world is `0x248ea2bc56b9521453fca8e75db97dae0b892edc86fe0fe8bec4fafbc12b8c2`, its `actions` contract `0xb95737c09a85e8ac3cb3202d3137090d9602d0fe566952c2465500aa85d981`.

Three more sessions were opened the same night for the recordings, grants [0x21dcab56...](https://voyager.online/tx/0x21dcab5698784fc3bcee77762ce9ce4940426a5eb3c81f7b78c61f0b6889cde), [0x19d82c01...](https://voyager.online/tx/0x19d82c01fc395ff8ed337042e6e305d1f9e891963497105082ebb098a7bb35d) and [0x3f38a5ef...](https://voyager.online/tx/0x3f38a5eff4e5085c3126cf001b7138413dae6b8c045b35ccb5132cf5a3308ca), 22 more moves; the account's piece stands at (5, 3) after 32 moves. One of those recordings stopped after two moves when a public RPC rate-limited the page's reads, which is a reason to give a game its own RPC endpoint.

What this run used, and what a hosted game uses instead: the keychain and the backend ran on this machine against mainnet, the backend in PostgreSQL mode with a funding policy whose app entry names the preset (so `/sponsor` paid for `move` and would have refused anything else), and the relayer was a funded account of ours. The account signed in with a device key placed in the keychain, because a passkey or Google sign-up on mainnet needs the hosted keychain and its pepper service, which were not open yet at the time of this run. Nothing in the game or the SDK knows the difference.

The starter has played on mainnet since then too. On 12 December the same account added a passkey as an owner and played through it with no device key, with a session short on purpose so that the renewal was exercised in the middle of play; on 14 December, after a UX audit of the client, it played three more sessions of ten moves. The transaction tables, with what each step cost and why a passkey transaction costs about twenty times a move, are in the [game's README](https://github.com/haycarlitos/kamui-game-starter#reference-run-a-passkey-a-session-that-runs-out-a-renewal).
