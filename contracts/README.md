# Kamui contracts

Cairo contracts for the Kamui account. Not audited: keep only what you can afford to lose on an account.

This source is version 3 of the account class (hashes in `account-classes-v3.txt`). The hosted Sepolia keychain creates accounts with it since 29 December 2026, and still serves version 2, frozen at commit `ad6c089` (hashes in `account-classes-v2.txt`). The mainnet keychain creates accounts of version 1, frozen at commit `433aad6` (hashes in `next-account-classes.txt`). Both keychains still serve the classes before theirs, and the first class on each network cannot be upgraded: on mainnet, the one of the [runbook](docs/mainnet-foundation-registry.md#addresses-and-classes).

## What is here

| File | What it is |
|---|---|
| `src/kms_admin.cairo` | Separate immutable secp256k1 registry administrator for Cloud KMS signing. Deployed on mainnet and Sepolia ([runbook](docs/mainnet-foundation-registry.md)); not audited. See [operator adapter and custody limits](../infra/registry-admin/README.md). |
| `src/account.cairo` | `KamuiAccount`: social login and recovery, an owner set, session keys, outside execution, upgrades. Deployed from `(aud, identity)`, with no owner until the first recovery. No per-account runtime verifier registry (`IVerifierRegistry`): the verifier set is fixed per class, see `docs/security/signers-and-guardians.md` section 4. |
| `src/upgrade.cairo` | `AccountUpgradeComponent`: moves an account to a later class, see [Upgrades](#upgrades). |
| `src/class_list.cairo` | `AccountClassList`: the version list, a separate contract with one fixed admin. It says which moves from class to class are allowed. |
| `src/owners.cairo` | `OwnersComponent`: up to 5 owners, one per device (plan D4), each `(kind, pubkey)`: a STARK key, a passkey, a Starknet wallet, or an Ethereum wallet. Dispatches non-STARK kinds to the verifier classes pinned in `src/signer/classes.cairo`. |
| `src/signer/` | The `ISigner` interface and the three pinned verifier classes the account ships with (`WebAuthnP256Verifier`, `StarkSnip12Verifier`, `EIP191Secp256k1Verifier`) with their compile-time class hashes in `classes.cairo` and Kamui's SNIP-12 domain (`STARK` is verified inline by `OwnersComponent`). Ported from haycarlitos/shhh-wallet-cairo (MIT), see `THIRD_PARTY.md`. |
| `src/pending_ops.cairo` | `PendingOpsComponent`: timelocked proposals for guardian set and threshold changes (48 hours to add a guardian or change the threshold, 24 to remove, 14-day expiry) and for upgrades (48 hours, 14-day expiry). |
| `src/guardians.cairo` | `GuardiansComponent`: guardians of any kind with weights and an N-of-M threshold; a 7-day recovery any owner can cancel. |
| `src/core.cairo` | `KamuiCoreComponent`: `__validate__`, `__execute__`, `is_valid_signature` and Kamui's own SNIP-9 `execute_from_outside_v2`, for owner and session signatures. |
| `src/session/` | `SessionKeyComponent` and `SpendingPolicyComponent` (Part H), written from SNIP-41 (starknet-io/SNIPs PR 180 at `ae0970c`). The choices they make where the SNIP is open are listed at the top of `component.cairo` and `spending.cairo`. |
| `src/jwt/`, `src/social/` | From keep-starknet-strange/social-account (MIT), with changes, and `src/jwt/rsa4096.cairo`, which is new. `THIRD_PARTY.md` lists what changed in each file. |
| `account-classes-v3.txt`, `account-classes-v2.txt`, `next-account-classes.txt` | Class hashes of versions 3, 2 and 1 of the account, mainnet then Sepolia. Version 3 is what this source builds. Versions 2 and 1 are frozen at commits `ad6c089` and `433aad6`: their hashes never change. |
| `tests/mocks.cairo`, `tests/account_v2.cairo` | Test contracts, which `scarb build` does not compile. `DevAccount` is the same core, owners and sessions with a first owner key set at deployment, for devnets. `KamuiAccountV2` is a made-up later class for the upgrade tests. |

## One class per network

The account class pins the JwkRegistry it trusts (`src/social/component.cairo`), and the registry
differs per network, so there is one class hash per network. A Scarb feature picks the pin:
`scarb build` (feature `mainnet`, the default) is the mainnet class; `scarb build
--no-default-features --features sepolia` is the Sepolia class, pinned to the registry the hosted
keychain and the prover use (`services/backend/deployments.env`). Enabling both features does not
compile. A build for one network can never verify a login against the other's registry.

## Owners, recovery and sessions

- An owner is `(kind, pubkey)`. The verifier set is fixed per `KamuiAccount` class and ships with four kinds: `STARK` (a device key, or the key a login adds, verified inline), `WEBAUTHN_P256` (a passkey, verified on chain), `STARK_SNIP12` (Bramble, Braavos or Ready approving through `wallet_signTypedData` under Kamui's SNIP-12 domain), and `EIP191_SECP256K1` (Ethereum wallets approving through `personal_sign`). A STARK owner signs with a plain `[r, s]`; any owner signs the envelope `['KAMUI_SIGNER_V1', slot, kind, payload...]`, which the account routes by its tag before any length rule.
- Every kind but `STARK` is checked by a pinned verifier class (`src/signer/classes.cairo`) that the account `library_call`s through the safe dispatcher. There is no per-account runtime verifier registry (`IVerifierRegistry`), and an upgrade to a later class is the only way to change the set: `get_verifier_class(kind)` returns the compile-time pinned class hash for `WEBAUTHN_P256`, `STARK_SNIP12`, and `EIP191_SECP256K1`, and `0` for every other kind. The account sets no reentrancy flag around verifier calls: only the three reviewed classes, which never call back, can run (security note, sections 4 and 5).
- `add_owner_of_kind` adds a passkey or a wallet; the new key signs `new_owner_message_hash(account, anchor)` in its own format. `get_owner_at(slot)` returns `(kind, pubkey)`.
- A login on a new device (`recover`, or a finalized override) adds that device's key. Existing keys keep working.
- If the set is full (5 keys), a recovery replaces the oldest key, so a user who lost every device can still get back in. An owner adding a key by hand gets an error instead.
- An owner can remove a key, but not the last one.
- Every change of the owner set (a login on a new device, a key added or removed by an owner) revokes every session, with the one exception below, and drops any pending override recovery (plan D5). It also makes every login token issued before it useless for a new proof (`STALE_IAT`), and ends every pending proposal, upgrades included. Sessions have to be approved again afterwards.
- `add_owner_keep_sessions` (version 2) is `add_owner_of_kind` without the end of the sessions: the owner that signs the call chooses it. Everything else a change of owners ends still ends. Logins, recoveries and removals have no such choice.
- Recovery proofs and new-owner signatures are bound to an anchor that changes with every change of the set, so a proof cannot be replayed to bring back a removed key.
- An override recovery (a login through another registered app) waits seven days and can then be finished for seven days. `get_pending_override_recovery` returns it. `cancel_override_recovery` needs one that is stored, live or not (`NO_PENDING_RECOVERY`).
- A login can wait too, see [Waiting period for logins](#waiting-period-for-logins). It uses the same record, so only one of the two waits at a time, and the later one replaces the earlier.
- An override proof queues only if its base block is later than that of the last one that queued and than the block of the last cancel (`PROOF_USED`). A cancel also makes login tokens issued before it useless for a new proof.

## Waiting period for logins

Version 2 only, and off until an owner turns it on. Without it, a login on a new device adds that device at once.

- `set_login_delay(delay)` asks for 1 to 7 days, or 0 for none. Never more than the seven days of an override recovery, which would otherwise be the faster way in. `get_login_delay` returns the period in force and the one asked for.
- Every change takes effect after 48 hours, or after the period in force if that is longer. Turning it off is therefore never faster than waiting for the login itself, and turning it on does not let someone with an unlocked device shut out the login at once. A second request starts that time again. Asking for the period in force drops the request, and so does any change of the owners. A period in force survives a change of owners.
- With a period in force, `recover` stores the login instead of adding its device. `get_pending_override_recovery` shows it, with `get_login_delay().pending_is_login` true. When the time is up anyone can send `finalize_override_recovery`, for seven days. Any owner can cancel, which also refuses every login proof made until then (`PROOF_USED`). Once the period has ended, cancelling an override recovery refuses no login proof, as without a period: remove or add an owner to refuse them all.
- A key that is already an owner or a guardian is refused at once, so it never takes the place of a login that waits.
- The first login of an account never waits: only an owner can ask for a period.
- A user who lost the only device signs in on a new one and waits. Nobody is left to cancel, so the period costs time and never access. A login that was not finished in time starts again.

What it costs:

- An owner key can cancel every login that waits. A thief who has one could already undo a recovery, by removing the device it added; with a period in force the thief has days to do it instead of having to be faster. Guardian recoveries can be cancelled by an owner too, as before.
- Any removal of a key or an audience from the registry ends every login that waits, as it does for override recoveries. The user signs in again and waits again.
- Someone with the user's sign-in account can replace the login that waits by another, which starts the time again.
- Asking for a period and then adding a device within the 48 hours drops the request. Ask again afterwards.

## Login tokens

- The registry holds keys for five issuers: Google, Apple, Discord and, in the class this source builds, Facebook and Twitch. Each issuer has one RSA key size, fixed in `src/jwt/types.cairo`: 4096 bits for Discord, 2048 for the others. The issuer named in the token decides the check, never the caller.
- A 2048-bit key is stored whole. For a 4096-bit key the registry stores the Poseidon hash of its 43 limbs, and the caller sends the limbs in front of the hint.
- `aud` is a string, or a list of exactly one string. No escape is accepted in a claim the contract reads, with one exception in version 2: `\/` in `iss` reads as `/`, because Facebook writes its issuer as `https:\/\/www.facebook.com`.
- A token makes a proof until its `exp`, and in version 2 for at most one hour after its `iat` (`TOKEN_TOO_OLD`): Facebook's tokens live 90 days. A token issued at or before the last change of the owners makes none (`STALE_IAT`).

## Upgrades

An account moves to a later class in place: same address, same storage.

1. The admin of the version list announces the move `(from, to)`. It can be used 48 hours later, and withdrawn at any time.
2. Any owner calls `propose_upgrade`. The move must be on the list. The new class is not asked anything yet. Another 48 hours start. `UpgradeProposed` names the class.
3. Any owner can cancel. Any change of owners ends the proposal, and it expires 14 days after its 48 hours have passed, so 16 days after it was made. Guardians cannot cancel it.
4. After both delays anyone can call `execute_upgrade`. The new class must be a Kamui account with a higher version, or the call reverts. The class is replaced, the new class runs its migration once, and the account compares identity, login state, owners and guardians before and after. A difference undoes everything.

Login proofs based at or before the block of the upgrade are refused afterwards (`UPGRADED_SINCE_PROOF`). An account with no owner cannot approve an upgrade. The comparison calls the views of the new class, so it finds mistakes in an honest class; it is no protection against a dishonest one. It covers a waiting recovery of either kind, and that ended sessions stay ended. It does not cover session records, spending policies, used nonces, the owner counter, the last guardian recovery time or waiting proposals: compare the storage names of both classes for those.

An upgrade keeps the address, so everything the account holds stays where it is: ERC-20, ERC-721 and ERC-1155 tokens need no move (`tests/test_tokens.cairo`). NFT contracts send safely only to an address that says it is an account (SRC-6), so an upgrade that lost this is undone too.

Before a later class is listed, check that it:

- keeps every storage variable, name and type, with a test that compares the layouts, and keeps every view the comparison calls;
- still holds, sends and safely receives ERC-20, ERC-721 and ERC-1155 tokens after an upgrade from each class it can come from;
- keeps the way owners sign, so that no device is locked out;
- has had its own full review.

The address of the list is pinned per network in `src/upgrade.cairo`, before the list is deployed. It follows from the list's class hash, so any change to `src/class_list.cairo` moves it. After `scarb build`, `bun run class-list-address.ts` in `scripts/` prints both addresses and fails on a wrong pin; `tests/test_class_list.cairo` checks the one of the build under test.

## Guardians

Guardians are `(kind, pubkey, weight)` of any accepted kind, added and removed through timelocked proposals (48 and 24 hours), with a threshold the owner sets (48 hours). They never sign transactions. When approvals whose weights reach the threshold are presented to `initiate_guardian_recovery`, a recovery starts; `finalize_guardian_recovery` works seven days later, for seven days, and adds the new owner the way a login does (the oldest key is replaced if the set is full, every session is revoked). Any owner cancels at once with `cancel_guardian_recovery`; any change of owners, guardians or threshold cancels too. Each approval is Kamui SNIP-12 typed data over the account, the owner anchor, the guardian set version, a recovery nonce, the new owner and an expiry of at most a day, so an approval cannot be replayed after anything changed. One recovery is pending at a time and initiations are twelve hours apart. `docs/security/signers-and-guardians.md` has the trust model and the invariants.

## Revocations in the key registry

A recovery proof checks the login token against the registry as it stood at the proof's base block, and a proof stays usable for 1,000 blocks. So a revocation has to cut off proofs made before it:

- The registry records the block of its latest revocation. A revocation is a key removed or a recovery aud removed. Adding a new key is not one. A key is never replaced in place: `set_key` refuses a key id that already holds one (`KEY_EXISTS`).
- `recover` refuses any proof whose base block is not after that block (`REVOKED_SINCE_PROOF`). This applies to a normal recovery and to queuing an override.
- A pending override is still cancelled by any later revocation, as upstream does.

The cost: one revocation cancels every proof in flight and every pending override, for all users. They sign in again. A proof based in the revocation's own block is refused too, whichever way the prover orders that block; that is deliberately strict.

These rules answer findings 1 and 5 of a first security audit. They need a registry of this class: upstream's has no `last_revocation_block`, and `recover` against it fails. The deployed registries are in the [runbook](docs/mainnet-foundation-registry.md#addresses-and-classes) (mainnet) and `services/backend/deployments.env` (Sepolia).

## Spending policies

SNIP-41 Part H, as written. The owner can give a session a limit per token: a maximum per call and a maximum per time window, counted over `transfer`, `approve`, `increase_allowance` and `increaseAllowance`. Limits apply on both the self-paid and the sponsored path and share one window.

As the SNIP says, a token with no policy is unrestricted for the session. The contract does not force a policy to exist, so whoever approves a session (the keychain) must set one for every token the session may call.

A limit counts what a session grants with `approve`, `increase_allowance` and `increaseAllowance`, not what is still open. Up to version 2, an allowance the spender did not use stayed open: unused ones added up over the windows and could be taken after the session had ended. From version 3 (`src/session/allowances.cairo`), what is left of an allowance a session's call granted is set to zero at the end of the transaction, with or without a policy, so a session approves and uses it in one transaction. What an owner had given the same spender on the same token goes with it. A session can no longer call `approve` on a contract without `allowance`, such as an ERC-721. An upgrade does not close allowances granted before it. An `approve` for one NFT on a contract that is both an ERC-20 and an ERC-721 can stay open too. The keychain therefore keeps refusing these three functions in a session outside a reviewed preset, whatever the class.

## Build and test

The pinned tools (see `.tool-versions`) must come first on `PATH`:

```sh
export PATH="$(asdf where scarb 2.22.0)/bin:$(asdf where starknet-foundry 0.64.0)/bin:$PATH"
scarb build
snforge test
```

The tests also run for the Sepolia class: `snforge test --no-default-features --features sepolia`.

`scripts/test-upgrade-from-v1.sh [mainnet|sepolia]` builds the frozen versions 1 and 2 from their commits and upgrades accounts of them to the class of this source: address, owners, guardians, sessions with what they spent, recoveries that wait, used nonces and tokens. A plain `snforge test` lists those tests as ignored.

The tests cover sessions and outside execution, upgrades and the version list, 4096-bit keys, login tokens made stale by an owner change, owners, recovery and registry revocations, spending policies, the registry and its administrator, the signer kinds and verifier classes (`tests/test_signers.cairo`, with fixtures a JavaScript signer produced in `scripts/gen-*-fixture.mjs`), guardians, and upstream's own tests (`tests/upstream_*.cairo` run against `KamuiAccount`, and the unit tests in `src/jwt`). CI runs `scarb fmt --check`, `scarb build`, `snforge test` and the upgrade from version 1.

## Devnet profile

`scripts/devnet-profile.ts` deploys `DevAccount` on a local devnet, sends real transactions through starknet.js, and counts the account's storage writes per transaction from the traces.

```sh
docker run --rm -p 127.0.0.1:5050:5050 shardlabs/starknet-devnet-rs:latest --seed 0
scripts/build-test-contracts.sh
cd scripts && bun install && bun run devnet-profile.ts
```

Result on 2026-12-01 (devnet image `shardlabs/starknet-devnet-rs:latest`, RPC 0.10.2), fees estimated with validation on:

| Transaction | Account storage writes | L2 gas | Fee (STRK) |
|---|---:|---:|---:|
| Owner (STARK): one call | 0 | 1,392,720 | 0.001393 |
| Owner: add a passkey owner | 11 | 93,467,920 | 0.093469 |
| Owner (passkey): one call | 0 | 88,912,640 | 0.088913 |
| Owner: add a Starknet wallet owner | 9 | 5,505,120 | 0.005506 |
| Owner (Starknet wallet): one call | 0 | 1,446,080 | 0.001446 |
| Owner (passkey): add scoped session (1 entry) | 3 | 90,445,680 | 0.090446 |
| Session, self-paid: first transaction | 1 | 1,360,960 | 0.001361 |
| Session, self-paid: later transactions | 0 | 1,280,960 | 0.001281 |
| Session, sponsored: each transaction | 1 | 2,179,280 | 0.002180 |
| Owner (passkey), sponsored: one call | 1 | 89,650,960 | 0.089651 |

This meets SNIP-41's storage budget: at most one write per session transaction, and none on the self-paid path after the first. The sponsored write is the SNIP-9 nonce, which any SNIP-9 account pays.

The L2 gas column is the receipt's, priced by the Sierra gas meter, and it is what the validation cap of 100,000,000 applies to. A passkey signature costs about 88,000,000 of it, almost all in `__validate__`: a passkey owner can sign its own transactions, but the budget is for approving sessions, and game moves then cost 1,300,000 each. A Starknet wallet owner goes through a library call and costs about the same as a STARK key. snforge's resource meter gives lower figures for the same paths (passkey validate 47,300,000); the two meters price differently.

Estimate the fee of any transaction that is not signed by a plain STARK key with validation on (`skipValidate: false` in starknet.js): the default estimate skips the signature check and comes out too low.

The sponsored transactions are signed over typed data built by starknet.js's own `outsideExecution.getTypedData`, so the message hash matches what standard tooling produces.

## Not done

- A real measure of owner-transaction cost with 1 to 5 keys.
- Room to grow: the compiled account is 79,430 felts of the 81,920 a Starknet class may have (78,886 in version 2, 75,273 in version 1).
- On a live network, of version 3: an upgrade to the class whose hash is in `account-classes-v3.txt` (a [test build](#version-3-on-sepolia-december-2026) has done one from version 1 and one from version 2). Of version 2, which version 3 builds on: the classes whose hashes are in `account-classes-v2.txt` with their real waits, a login with an issuer's own token while a waiting period is in force, a Starknet wallet as an owner, the upgrade of an account that has a recovery waiting, and a guardian recovery that finishes. The local tests cover these. Of version 1: a login with a Discord token, a recovery on a full owner set, and override recovery.

## Version 3 on Sepolia (December 2026)

The Sepolia class of `account-classes-v3.txt` was [declared](https://sepolia.voyager.online/tx/0x13a1ce0bdd08cca1b190d95e6649244b1107067edf98c2196ec5525c9a45ad7) on 29 December 2026 for 72.75 STRK, and the hosted keychain serves it since that day. The moves from [version 1](https://sepolia.voyager.online/tx/0x44068fd72cd124ef9563433c47b599d63045884abae0515f20efff683de996a) and [version 2](https://sepolia.voyager.online/tx/0x3ea17515189e24b60ecde4f8487fbbdc06588889dee3c4283849651bdee7d43) are on Sepolia's class list and can be used from 31 December 2026, 20:55 UTC. No account has been upgraded to this class yet.

An account of this class, created by a Google sign-in on the hosted keychain, ran a session with a limit on STRK of 100 units per call and 150 per hour (a unit is 10^-18 STRK) on 30 December 2026. The hosted keychain does not let a session call `approve` outside a reviewed preset, so the calls were signed by a script with an [Ethereum key added as an owner](https://sepolia.voyager.online/tx/0x581fb1c21640579c3dd8a0d945a4d16662876c8a730256e671113493ea384a5) there. The account paid for them. The allowances were read after each transaction:

- That owner [opened the session and approved 1000 units to A](https://sepolia.voyager.online/tx/0x4bba94a806c81f5c64c73178e350e12e982655c4000380189304a1423b93c83). An owner's approval stays: A had 1000.
- The session [approved 100 to B, which nobody used](https://sepolia.voyager.online/tx/0x38bd8bb2d0b9c3a9e9d5762e70178f7ace2edc5ab85f4166a93f321a36b689a). B had 0 at the end of the transaction, and A still 1000.
- The session [approved 20 to the account itself and used 5](https://sepolia.voyager.online/tx/0x7a42c81090ea0c1810c68516a057c8a4fba12122dedc999b417a4fa4d0a216c) with `transfer_from` in the same transaction. The 15 left went to 0.
- The session [increased B by 10 and approved 20 to A](https://sepolia.voyager.online/tx/0x4def7919e530e03834b654a5474021f51abc090bdb9d6812f329aa15d704349). Both ended at 0, so the owner's 1000 for A went too, as documented.
- Fee estimates, not sent, refused 101 units in one call, 100 more in the hour, and the session after its owner [revoked it](https://sepolia.voyager.online/tx/0x54a05624fa1c9f0818855fcbc5f6bcaac9994393bc99059c385e5a330a88492).

The runs below used a test build. They were made on Sepolia on 30 and 31 December 2026, on a separate setup with its own registry and class list. The [test build](https://sepolia.voyager.online/tx/0x160a3d0b6c0e2cc981a5d4824213148783f5afb8b58156d5eb54302767d1671) of version 3 differs from the hosted class in those two addresses only, so its waits are the real ones. The class list and the test build of version 1 had waits of about 4 minutes; the account of version 2 waited the real 48 hours. The proofs were real; a test issuer signed the login tokens.

- An account of version 1 [upgraded in place](https://sepolia.voyager.online/tx/0x18d9bb0fc00043c529bec4d331a994f6999304d917399588cd84761065bd7f1). Its address, identity, owners, session, amount spent and balance did not change.
- The session it had before the upgrade [approved 0.003 STRK that nobody used](https://sepolia.voyager.online/tx/0x236cc5a0406312a65ccb13d62bb76deaef44b31adf5ebb536b096b18d336bfa). The account set that allowance to zero in the same transaction, and the 0.003 STRK still counted toward the session's limit.
- An allowance of 0.003 STRK that a session had granted before the upgrade was not closed by it. It stayed open until [an owner cleared it](https://sepolia.voyager.online/tx/0x2a04d5d6dafc42b2ea4801651db4b83eddf7b58d29c5c82a97fb0dc81b05cfa).
- A [login on another device](https://sepolia.voyager.online/tx/0x4359eee51d5b58a72be0bb840dc7863a9459326b560fa40379abd02852d08b9) after the upgrade added its owner and ended the session, as before.
- An account of version 2 [upgraded in place](https://sepolia.voyager.online/tx/0x1c1a71a799f473c3f5924b9dae0ddbd4fd4cac3bab0904e66587e98a44aedaf) too, and again its address, identity, owners, session, amount spent and balance did not change. The same three steps gave the same results: an [unused approval](https://sepolia.voyager.online/tx/0x329d0735ab1968ae51297fbb191b2cbd587e9d5762fc77ff8badc413a903ae6) ended at zero, an allowance from before the upgrade stayed open until [an owner cleared it](https://sepolia.voyager.online/tx/0x15c1d7017a7ea04975c6531d86bd9e41a0a751377ab6e134efb89997fa7c11d), and a [login on another device](https://sepolia.voyager.online/tx/0xe4f92914ffd17a3721884a0bf6919e4c6b0968b035b5dfad3ca587c11d443) added its owner and ended the session.
- A new account of version 3 did its [first login](https://sepolia.voyager.online/tx/0x42e441ec9308b1661c9756df714ce6bf1c2dfd3bcaaa107a0fe17170364a52b) and a [second one from another device](https://sepolia.voyager.online/tx/0x42551cdee72d93cd1bd1db0497d7092c4a1b75599e9a6e4a8a13edce95de12). Its session's [unused approval](https://sepolia.voyager.online/tx/0x6dd86e01af4d4f6c1a4091b457e6eea6f6b1a6332dead64b6fba904148fce7c) ended at zero too.

## Version 2 on Sepolia (December 2026)

The Sepolia class of `account-classes-v2.txt` was [declared](https://sepolia.voyager.online/tx/0x6f858d31a5849bfd2927212f254f9a6e338a0bf9af521124a408b70db25b3a7) on 28 December 2026, and the hosted keychain created accounts with it from that day until version 3 replaced it a day later. The move from version 1 is [on Sepolia's class list](https://sepolia.voyager.online/tx/0x4397b260f7289f0f763760c224c8c37fad26d1a5445e00a690a63442afbd218) and can be used from 30 December 2026, 20:50 UTC. One real sign-in, with Facebook, has created an account of this class there. A waiting period, kept sessions and an upgrade have not been tried on the hosted keychain yet.

The runs below were made on 25 and 26 December 2026 on a separate setup with its own registry and class list. Those two addresses and most waits (4 to 5 minutes) were the only changes to the source, so the class hashes differ from the ones in this folder. The proofs were real; a test issuer signed the login tokens.

- A login with a waiting period in force was stored, refused before its time, and [finished after it](https://sepolia.voyager.online/tx/0x642e433e0ef58a52ca25dbdad899a77ff7466a80fbae53d9348ebc98a143e).
- Another was [cancelled by an owner](https://sepolia.voyager.online/tx/0x2b63ebefc0a0f80ecc9d959fe697c9a2846b8a892123a0b73616567777e017d). A stranger could not cancel it, and its proof was refused afterwards.
- A session still worked after an owner [added a passkey and kept the sessions](https://sepolia.voyager.online/tx/0x190c45cc8f0b0cee14c1bb299e351f4f1aefdd8e79b1e905bc9d18d8256dfba). A plain `add_owner` ended it.
- An account of version 1 [upgraded in place](https://sepolia.voyager.online/tx/0x4aa7ce0fecd14578ffa1983d3bd64a84f2c0524c12195e7a60b2d3934d41259). Its address, owners, session, amount spent and balance did not change, and the upgrade was refused before its wait was over.
- Another account of version 1, with two guardians, an ERC-721 and ERC-1155 units, [upgraded too](https://sepolia.voyager.online/tx/0x78777ff545bcc57233b72500dffe27d8b48aa753c0d63a75d502bf8ded6fe79) and kept them all. It then [sent the tokens](https://sepolia.voyager.online/tx/0x32f7877a3ea23d3476665562d02689c0037cd839ea7072195fa4f535db14be9), received some again by safe transfer, and an owner cancelled a recovery its guardians had started. The account reports SRC-6 and not the receiver interfaces, in both versions, so a token contract that asks only for those would refuse a safe transfer.

Declaring version 2 takes a request of about 2.1 MB. One public Sepolia node refused it (413), so check the node before a declaration.

## First Sepolia runs (November 2026, earlier classes)

The class before version 1 has run on mainnet since 15 December 2026: see the [runbook](docs/mainnet-foundation-registry.md#go-live-15-december-2026). The runs below used earlier classes.

On 2026-11-12 the class at commit `ac8e8a8` was declared on Sepolia (`0x13c5e8166199db99e894da9e55ce642267e5258c42eae8851357747b6201fdc`) and run end to end with a real proof: a login, an owner adding and removing a key, an owner-approved session with a spending policy, and sponsored and self-paid session transactions, with the refusals checked. An earlier class (commit `f067f32`, before the spending policy) was run the same way with two logins. Results are in [`spikes/s1/results/RESULTS.md`](https://github.com/starknet-innovation/kamui/blob/c0c664394f70989050479a94a7456f82116c6bbc/spikes/s1/results/RESULTS.md) (archived) (runs 3 and 4).

For anyone building on these contracts: estimate the fee of a session transaction with validation on (`skipValidate: false` in starknet.js). The default estimate runs without the session signature, misses the session and spending checks, and comes out too low. Scripts: `scripts/declare-sepolia.ts`, `scripts/sepolia-check.ts`, `scripts/sepolia-session.ts`.
