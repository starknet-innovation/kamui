# Account classes

A Kamui account has two classes. Its **class at birth** is the one it was deployed with: the address is derived from it, the sign-in audience and the user's identity, so it never changes. Its **class now** is the one the chain reports. Accounts of the first classes cannot be upgraded, so the two are always the same: when Kamui ships a newer class, their users get a new address with it, and what the old account holds has to be moved. An account of an upgradeable class keeps its address through an upgrade, and only its class now changes. The keychain and the backend derive addresses with the class at birth (any class they serve) and decide everything else, such as the registry a proof is checked against, with the class now. Both classes must be served, so keep a class in the legacy list for as long as accounts born with it are to be served, upgraded ones included.

This page is for operators who run a keychain and a backend through such a change, and for app developers who want to know what their users will see. Most apps need nothing: an app learns the account address at connect time and the SDK keeps working against either class.

## Two classes side by side

A deployment serves one **current class**, the class new accounts are created with, and any number of **legacy classes**, classes it still serves but no longer creates:

| Setting | Meaning |
| --- | --- |
| `KAMUI_ACCOUNT_CLASS_HASH` or `<CHAIN>_KAMUI_ACCOUNT_CLASS_HASH` | The current class, as before. |
| `KAMUI_LEGACY_ACCOUNT_CLASS_HASHES` or `<CHAIN>_KAMUI_LEGACY_ACCOUNT_CLASS_HASHES` | Legacy classes, comma separated. The generic name wins when it is set, even to an empty value, which means none. |
| `SWEEP_TOKENS` or `<CHAIN>_SWEEP_TOKENS` | Tokens the keychain moves and the backend pays to move, in addition to STRK and ETH. |
| `KAMUI_UPGRADE_CLASS_HASHES` or `<CHAIN>_KAMUI_UPGRADE_CLASS_HASHES` | Backend only. Classes the relayer pays to upgrade accounts to. Each must be one of the classes above. Empty, the default, means none; cancelling an upgrade is still paid for. |

Both the backend (`services/backend`) and the keychain server (`keychain/server.ts`) read the others, the keychain from `services/backend/deployments.env` outside production. The `declare-account.ts` script, which declares a class and writes its hash into `deployments.env`, moves the class it replaces into the legacy list on its own.

An account of a legacy class keeps every service it had: it signs in (a passkey, a guardian recovery, a recovery file, or a Google or Apple sign-in when the class can still be proved on that network), approves sessions, adds and removes owners and guardians, and relays proofs. What it no longer gets is created: `/deploy/authenticated` deploys the current class only, and refuses a user's address under a legacy class that is not deployed with `LEGACY_CLASS_NOT_DEPLOYABLE`.

A user who signs in with Google or Apple is taken to the account they have: the keychain derives the address under the current class first, then under each legacy class, and signs in to the first one that is deployed. A user with no account under any class gets one on the current class. A user with an account under both signs in to the current one.

On `SN_MAIN` every served class, current or legacy, must be in the shared class table (`packages/shared/src/class-registry.ts`), which names the registry and executor the class was compiled against; the backend refuses to start otherwise. The registry settings (`SN_MAIN_REGISTRY_ADDRESS`, `SN_MAIN_PINNED_REGISTRY_ADDRESS`) describe the current class's registry and are checked against it alone: a legacy class proves against the registry its own table entry pins, so the proof class `0x10af…`, which trusts the test registry, can be listed as legacy next to a current class that trusts the Foundation's. A legacy class the table does not mark `production` is served for passkeys and guardians, but proofs for it are not relayed and the keychain does not offer Google or Apple sign-in to it.

## Moving to the new account

The account page of a legacy-class account shows "Move to your new Kamui account", three steps:

1. **Create your new account.** The user continues with the same Google or Apple sign-in. The keychain pins the sign-in to the current class: the user's new address is derived, deployed if needed, and the key this device already signs with becomes its first owner through the usual login proof (a device signed in with a passkey gets a device key, since a passkey cannot be copied to another account). No session on the old account ends. The old login is kept on the device, so the next step can sign for it. A sign-in interrupted after its submission (the page reloaded while it said "Submitting") is finished on the next visit once the chain lists the key, as any interrupted sign-in is.
2. **Move your funds.** The keychain reads the old account's balance of each listed token and sends one transaction from the old account: a `transfer` of the full balance of every token that has one, to the new address, signed by the old account's owner as an outside execution through `/wallet/sponsor`. Kamui pays for it, under the same `wallet` operations budget and fee ceiling as any other management call. "Finish moving" then forgets the old login on the device; the old account stays on Starknet with its owners, guardians and sessions.
3. **Protect the new account.** Passkeys, guardians and sessions do not move; the "Protect this account" list of the new account asks for them again.

On another device, or after the browser's site data was cleared, the old login is not there to sign the move. A Google or Apple sign-in whose account exists on both the current class and a legacy one opens the current-class account and remembers the other: the page shows the previous account's balances and, while it holds any listed token, offers to sign in to it from there with the same sign-in (this device's key is added to the previous account, and the new account stays signed in), after which the move is the same one transaction. When the previous account holds none of the listed tokens, "Finish moving" is all that is left. Signing out of the new account while the previous login is on the device forgets that key too, and the sign-out confirmation says so.

What the backend checks before it pays for a move (`services/backend/src/services/recovery/sweep.ts`): every call is a `transfer` on a token in the list (`SWEEP_TOKEN` otherwise), all to one recipient, one call per token, no zero amount; the sending account's class is a legacy class (`SWEEP_FROM_CURRENT_CLASS`); the recipient is the sender's own address under the current class, derived from the `identity()` the old account reports and one of the audiences the backend serves (`SWEEP_RECIPIENT`); and that address is deployed (`SWEEP_RECIPIENT_NOT_DEPLOYED`). A request that mixes transfers with other calls, or sends a transfer from an account on the current class, is refused as any other call to another contract (`WALLET_CALL_NOT_ALLOWED`). The amount is not checked: the recipient is the user. Moves are counted under their own label, `wallet_sweep`.

Apps see a new account address for a user who moved, as they would for a new user. Sessions granted to the old account stay with it and keep working against it until they expire or are revoked; a user who wants to keep using your app from the new account connects again.

## Upgrades in place

An account of an upgradeable class can move to a later class and keep its address, tokens, owners, guardians and sessions. The current class on both networks is upgradeable. The first class on each network is not.

| | Mainnet | Sepolia |
|---|---|---|
| Current class | version 1 | version 3, since 29 December 2026 |
| Also served | the first class | version 1 and the first class |
| Upgrade offered | **none** | versions 1 and 2 to version 3 |

The keychain's `/config.json` lists what it offers under `upgrades`. On Sepolia, an upgrade to version 3 can be carried out from 31 December 2026, 20:55 UTC at the earliest. Upgrades from version 1 to version 2, from version 1 to version 3 and from version 2 to version 3 were tried on separate Sepolia setups with test builds of the classes, the last with the account's real wait of 48 hours. None has been carried out on the hosted keychain yet. The [runs](https://github.com/starknet-innovation/kamui/blob/main/contracts/README.md#version-3-on-sepolia-december-2026) are listed with their transactions. [Owners](/guide/owners#version-2-of-the-class-two-choices-for-the-user) says what version 2 added. Version 3 keeps that and [closes the allowances a session grants](/guide/sessions#what-a-spending-limit-covers). An upgrade does not close the ones granted before it.

When one is offered, nothing happens to an account by itself:

1. The Foundation announces the move from one class to another in a list on the chain. It can be used 48 hours later, and withdrawn at any time.
2. An owner of the account approves it in the keychain. Another 48 hours start.
3. Until it is carried out, any owner can cancel it. Any change of the owners ends it. It also expires 14 days after that second wait, so 16 days after the owner approved it. Guardians cannot cancel it.
4. After both waits, anyone can carry it out. The new class must be a Kamui account of a higher version, and the account compares its identity, login state, owners and guardians before and after: a difference undoes everything.

The comparison finds mistakes, not bad intent. An owner who approves an upgrade trusts the new class with the account. [contracts/README.md](https://github.com/starknet-innovation/kamui/blob/main/contracts/README.md#upgrades) says what the comparison covers.

In an app, the address does not change, so there is nothing to migrate. `accountClassVersion(provider, account)` returns the version an account runs, or `null` for a class from before versions.

## Operator steps for a class change

These are the steps for a new current class. Offering an upgrade in place also needs the move on the network's list, an entry in `CLASS_UPGRADES` (`packages/shared/src/class-registry.ts`), and `<CHAIN>_KAMUI_UPGRADE_CLASS_HASHES` if the relayer pays for it.


1. Declare the new class on the chain (`declare-account.ts`, or by hand) and, on `SN_MAIN`, add it to `class-registry.ts` with its registry, its executor and `production: true`. On every network, add it to `PENDING_RECOVERY_CLASSES` in `sdk/src/pending-recovery.ts` with its registry, after checking that its storage names are the ones listed there: for a class that is not in that table, the keychain says it could not check for a pending recovery.
2. In `deployments.env` and the backend's environment, set `<CHAIN>_KAMUI_ACCOUNT_CLASS_HASH` to the new class and add the old one to `<CHAIN>_KAMUI_LEGACY_ACCOUNT_CLASS_HASHES`; list any token besides STRK and ETH your users should be able to move in `<CHAIN>_SWEEP_TOKENS`.
3. Restart the backend and the keychain. The backend's recovery database is bound to `chainId:classHash`; a binding to a legacy class opens as it is, and is logged as `recovery_db_legacy_binding` with both values. It is not rewritten, so the previous image still opens the database if the deployment is rolled back; keep that class in the legacy list for as long as the database is bound to it. A binding to a class that is neither is still refused (`RECOVERY_DB_NETWORK_MISMATCH`).
4. Keep the old class in the legacy list for as long as you want its users to be able to sign in and move. Removing it leaves their accounts on the chain, reachable through any SDK, but the keychain and the backend stop serving them.

## What a move does not do

Owners, guardians and sessions are not copied: each is bound to the account address and the owner anchor, and copying them would need a contract change. Tokens outside the list, and anything that is not an ERC20 balance, stay where they are; a user moves those with any wallet that can sign for the old account. The user pays nothing; the move is sponsored only toward the user's own new account.
