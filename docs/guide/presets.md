# Presets

A preset is a reviewed description of what your app asks a session for: your contracts and functions on each network, in words the user can read, and which of those calls your sponsorship pays for. It lives as one JSON file in the Kamui repository, [`presets/<id>.json`](https://github.com/starknet-innovation/kamui/tree/main/presets), and ships with the keychain and the backend.

The user still approves every session. A preset changes what the approval screen can say, what `/sponsor` pays for, and whether a session may include [token calls no spending limit covers](/guide/sessions#token-calls-outside-a-preset). It does not change whether approval happens.

## What the user sees

Without a preset, the approval screen lists shortened contract addresses and raw entry point names. With one, it shows your contracts and functions by their names and descriptions, marked as reviewed, with the addresses and entry points still visible. If the preset includes a token call no spending limit covers, the screen warns about it. The account page lists the session the same way afterwards.

## Naming your preset

Pass the preset's id instead of `calls` and `limits`:

<<< @/snippets/presets/connect.ts

The keychain looks the preset up for the origin that sent the request and the network the user's account is on, and uses the preset's scope and spending limits. The answer tells your app what the session covers: `connection.session.calls` holds the preset's scope, so `sessionCall` can still refuse an out-of-scope call before it is sent.

| The request | The keychain |
|---|---|
| Names a preset the keychain has, from an origin it lists, on a network it covers | Uses the preset's scope and limits, shows the reviewed screen. `calls` and `limits` in the request are ignored. |
| Names a preset that has no scope for this network | Uses the request's own `calls` and `limits`, shows the plain screen with a note. |
| Names a preset and sets `override: true` | Uses the request's own `calls` and `limits`, shows the plain screen with a note that the site chose its own scope. |
| Names a preset the keychain does not have | Refuses the request: `refused by the keychain: the keychain has no preset named "<id>"`. |
| Names a preset that does not list the origin | Refuses the request: `refused by the keychain: the preset "<id>" is not for <origin>`. |
| Names no preset | As before. |

Whenever the request's own `calls` and `limits` are used, the keychain refuses [token calls no spending limit covers](/guide/sessions#token-calls-outside-a-preset).

A keychain released before presets ignores the field and uses the request's `calls`, so send them too if you need to work against one. The SDK refuses a request with neither.

## Sponsorship

When your app's entry in Kamui's funding policy names your preset, `/sponsor` pays only for calls to the functions the preset marks `"sponsored": true` on the current network. Anything else is refused with `CALL_NOT_SPONSORED`, whoever holds your app credential. Ask for this when your app is approved; see [Sponsorship](/guide/sponsorship#what-kamui-checks).

## Submitting a preset

Open a pull request that adds `presets/<id>.json`. The format, the rules it is checked against, and what the reviewer looks for are in the folder's [README](https://github.com/starknet-innovation/kamui/blob/main/presets/README.md). In short:

- `id` is the file name: 1 to 40 lower-case letters, digits and hyphens.
- `origins` are the 1 to 8 bare origins your app runs on. Two presets cannot list the same origin on the same network. A loopback `http://localhost:<port>` origin is accepted for development if the reviewer agrees; the preset never applies to an origin it does not list.
- Each network lists contracts, each with `address`, `name`, `methods` and an optional `description`; each method has `entrypoint`, `name`, and an optional `description` and `sponsored` flag. A network's scope is at most 64 methods in all, and none may be one of the [`BLOCKED_ENTRYPOINTS`](https://github.com/starknet-innovation/kamui/blob/main/sdk/src/constants.ts).
- A token call (`transfer`, `approve`, `increase_allowance`, `increaseAllowance`) needs a spending limit for that token in `limits`, as in any request.
- A [token call no limit covers](/guide/sessions#token-calls-outside-a-preset) is allowed, but call it out in the pull request and say why the app needs it in a session.
- Names are at most 60 characters, descriptions at most 200. They are shown to users as written.

A preset is validated in CI with the SDK's session rules, and reviewed by a keychain maintainer who is not its author. To withdraw it, delete the file in a pull request. Sessions already approved keep working until they expire or are revoked; only the names and the sponsorship stop.
