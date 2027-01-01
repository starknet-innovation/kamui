# Session presets

A preset is a reviewed description of what one app may ask a Kamui session for: the contracts
and functions on each network, in words a person can read, and which of those calls the app's
sponsor pays for. One file per app, `presets/<id>.json`, checked against
[schema.json](schema.json) and the rules in `sdk/src/presets.ts`.

The user still approves every session. A preset changes what the approval screen can say, what
`/sponsor` pays for, and whether a session may include
[token calls no spending limit covers](../docs/guide/sessions.md#token-calls-outside-a-preset).
It does not change whether approval happens.

## What a preset does

| Where | Effect |
|---|---|
| Keychain, approval screen | A connect request that names the preset, from an origin it lists, on a network it covers, is shown with the preset's names and descriptions and a "reviewed" mark. The preset's scope and spending limits replace the request's. Each call's contract, address and entry point open from its line. Token calls no spending limit covers are allowed, with a warning. |
| Keychain, account page | Sessions approved for an origin the preset lists are shown with the same names. |
| Backend, `POST /sponsor` | When the app's entry in the funding policy (or budgets file) names the preset, the relayer pays only for calls to functions marked `"sponsored": true` on the current network. Anything else is refused with `CALL_NOT_SPONSORED`, whoever holds the app credential. |

## Format

```json
{
  "id": "my-game",
  "name": "My game",
  "description": "What the app is, in one sentence.",
  "origins": ["https://mygame.example", "http://localhost:5173"],
  "chains": {
    "SN_MAIN": {
      "contracts": [
        {
          "address": "0x...",
          "name": "Game world",
          "description": "Where moves are recorded.",
          "methods": [
            { "entrypoint": "move", "name": "Move", "description": "Moves your piece one square.", "sponsored": true }
          ]
        }
      ],
      "limits": [
        { "token": "0x...", "maxPerCall": "0xde0b6b3a7640000", "maxPerWindow": "0x4563918244f40000", "windowSeconds": 86400 }
      ]
    }
  }
}
```

Rules, all checked by `sdk/test/presets.test.ts` on every commit:

- `id` is the file name: 1 to 40 lower-case letters, digits and hyphens.
- `origins` are bare origins (no path), `https:` or `http:` on a loopback host (`localhost`,
  `*.localhost`, `127.0.0.1`, `[::1]`). At most 8. A preset never applies to an origin it does not
  list, and no two presets may list the same origin on the same network.
- Loopback origins are for development. A request from `http://localhost:5173` uses the preset
  only if that exact origin is listed; the reviewer decides whether to accept one.
- Each network's scope passes the same rules as any request: no blocked entry points (`upgrade`,
  owner, session and spending management), at most 64 entries, and a spending limit for every
  token whose `transfer`, `approve`, `increase_allowance` or `increaseAllowance` is listed. These
  checks do not refuse a token call no limit covers: the review decides (below).
- Names are at most 60 characters, descriptions at most 200. They are shown to users as written.
- `sponsored` defaults to false. Mark only the calls the app wants its budget to pay for.

## How the registry reaches the keychain and the backend

The folder is bundled, not fetched: the keychain image copies `presets/` and serves it to the
page in `/config.json`; the backend reads `PRESETS_DIR` (default: this folder) at startup. A
change to a preset is a release of both, which is what a reviewed registry means. Neither reads
the registry from a third party at run time.

The two run the same version when they are released from the same commit. Between releases, a
newly sponsored method is paid for only once the backend has it, and a newly reviewed name
appears only once the keychain has it. Neither mismatch can approve or pay for anything the
older version would not have.

## Review

A preset is reviewed like keychain code: a pull request to this folder, approved by a
maintainer of the keychain who is not the preset's author. The reviewer checks:

1. The origins belong to the app. For an `https` origin, the app is reachable there and names
   Kamui, or the submitter controls the domain (a DNS record or a file at a known path).
2. Every contract address is the one the app uses, verified on a block explorer, and the
   contract's source is public or the submitter explains what each method does.
3. Each method's name and description say what the call does for the user, in plain words, and
   do not overstate safety ("free", "cannot lose") or understate effect (a `transfer` called
   "Sync").
4. Spending limits are present for every token call a limit can cover, and sized for the app's use.
5. Every [token call no limit covers](../docs/guide/sessions.md#token-calls-outside-a-preset) is
   called out in the pull request, with why the app needs it in a session and not as a one-off
   approval. This includes `transfer` and `approve` on a contract that is not a fungible token,
   and `approve`, `increase_allowance` and `increaseAllowance` on any token: what they allow
   outlives the session.
   The method's description says what the call can move.
6. `sponsored` is set only where the submitter has a sponsorship agreement (see
   `docs/guide/sponsorship.md`).

To withdraw a preset, delete its file in a pull request; a maintainer may merge that without
the author. Sessions already approved keep working until they expire or are revoked (the
account holds the scope, not the registry); only the names and the sponsorship stop.

A preset that a sponsorship budget still names cannot simply be deleted. The API checks at
startup that every app in the funding policy (`apps.<key>.preset`) and every entry of the
budgets file (`preset`) names a preset this registry has for its network, and refuses to start
with `PRESET_MISSING` otherwise, taking deployment, recovery and sponsorship down with it.
Setting that app's budget to zero does not help: disabled entries are checked too. So, in this
order:

1. In every deployment's funding policy and budgets file, remove the app entries that name the
   preset, or point them at a replacement preset, and deploy that configuration.
2. Then merge the pull request that deletes the preset, and deploy it.

The owner of this process is the keychain's maintainer team at the Starknet Foundation. What a
"reviewed" mark commits the Foundation to needs its legal review before launch (issue #45).
