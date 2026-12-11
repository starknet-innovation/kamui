# Kamui contracts

Cairo contracts for the Kamui account. Not audited. Do not deploy with real funds.

## What is here

| File | What it is |
|---|---|
| `src/kms_admin.cairo` | Separate immutable secp256k1 registry administrator for manual AWS KMS signing; local implementation, not deployed or audited. See [operator adapter and custody limits](../infra/aws/registry-admin/README.md). |
| `src/account.cairo` | `KamuiAccount`: social login and recovery, an owner set, session keys, outside execution. Deployed from `(aud, identity)` with no owner until the first recovery. Immutable: no `replace_class` entry point (plan D1) and no per-account runtime verifier registry (`IVerifierRegistry`) upgrade path; the verifier set is fixed per class, see `docs/security/signers-and-guardians.md` section 4. |
| `src/owners.cairo` | `OwnersComponent`: up to 5 owners, one per device (plan D4), each `(kind, pubkey)`: a STARK key, a passkey, a Starknet wallet, or an Ethereum wallet. Dispatches non-STARK kinds to the verifier classes pinned in `src/signer/classes.cairo`. |
| `src/signer/` | The `ISigner` interface and the three pinned verifier classes the account ships with (`WebAuthnP256Verifier`, `StarkSnip12Verifier`, `EIP191Secp256k1Verifier`) with their compile-time class hashes in `classes.cairo` and Kamui's SNIP-12 domain (`STARK` is verified inline by `OwnersComponent`). Ported from haycarlitos/shhh-wallet-cairo (MIT), see `THIRD_PARTY.md`. |
| `src/pending_ops.cairo` | `PendingOpsComponent`: timelocked proposals for guardian set and threshold changes (48 hours to add a guardian or change the threshold, 24 to remove, 14-day expiry). |
| `src/guardians.cairo` | `GuardiansComponent`: guardians of any kind with weights and an N-of-M threshold; a 7-day recovery any owner can cancel. |
| `src/core.cairo` | `KamuiCoreComponent`: `__validate__`, `__execute__`, `is_valid_signature` and Kamui's own SNIP-9 `execute_from_outside_v2`, for owner and session signatures. |
| `src/session/` | `SessionKeyComponent` and `SpendingPolicyComponent` (Part H), written from SNIP-41 (starknet-io/SNIPs PR 180 at `ae0970c`). The choices they make where the SNIP is open are listed at the top of `component.cairo` and `spending.cairo`. |
| `src/jwt/`, `src/social/` | From keep-starknet-strange/social-account (MIT). Unchanged except `social/component.cairo`, which reaches the account's keys through a `RecoveryTarget` trait instead of `get_public_key` and `set_public_key`. See `THIRD_PARTY.md`. |
| `src/mocks.cairo` | Test contracts, including `DevAccount`: the same core, owners and sessions with a first owner key set at deployment, for devnets. |

## One class per network

The account class pins the JwkRegistry it trusts (`src/social/component.cairo`), and the registry
differs per network, so there is one class hash per network. A Scarb feature picks the pin:
`scarb build` (feature `mainnet`, the default) is the mainnet class; `scarb build
--no-default-features --features sepolia` is the Sepolia class, pinned to the registry the hosted
keychain and the prover use (`services/backend/deployments.env`). Enabling both features does not
compile. A build for one network can never verify a login against the other's registry.

## Owners, recovery and sessions

- An owner is `(kind, pubkey)`. The verifier set is fixed per `KamuiAccount` class and ships with four kinds: `STARK` (a device key, or the key a login adds, verified inline), `WEBAUTHN_P256` (a passkey, verified on chain), `STARK_SNIP12` (Bramble, Braavos or Ready approving through `wallet_signTypedData` under Kamui's SNIP-12 domain), and `EIP191_SECP256K1` (Ethereum wallets approving through `personal_sign`). A STARK owner signs with a plain `[r, s]`; any owner signs the envelope `['KAMUI_SIGNER_V1', slot, kind, payload...]`, which the account routes by its tag before any length rule.
- Every kind but `STARK` is checked by a pinned verifier class (`src/signer/classes.cairo`) that the account `library_call`s through the safe dispatcher. There is no per-account runtime verifier registry (`IVerifierRegistry`) or upgrade path: `get_verifier_class(kind)` returns the compile-time pinned class hash for `WEBAUTHN_P256`, `STARK_SNIP12`, and `EIP191_SECP256K1`, and `0` for every other kind. The account sets no reentrancy flag around verifier calls: only the three reviewed classes, which never call back, can run (security note, sections 4 and 5).
- `add_owner_of_kind` adds a passkey or a wallet; the new key signs `new_owner_message_hash(account, anchor)` in its own format. `get_owner_at(slot)` returns `(kind, pubkey)`.
- A login on a new device (`recover`, or a finalized override) adds that device's key. Existing keys keep working.
- If the set is full (5 keys), a recovery replaces the oldest key, so a user who lost every device can still get back in. An owner adding a key by hand gets an error instead.
- An owner can remove a key, but not the last one.
- Every change of the owner set (a login on a new device, a key added or removed by an owner) revokes every session and drops any pending override recovery (plan D5). Sessions have to be approved again afterwards.
- Recovery proofs and new-owner signatures are bound to an anchor that changes with every change of the set, so a proof cannot be replayed to bring back a removed key.

## Guardians

Guardians are `(kind, pubkey, weight)` of any accepted kind, added and removed through timelocked proposals (48 and 24 hours), with a threshold the owner sets (48 hours). They never sign transactions. When approvals whose weights reach the threshold are presented to `initiate_guardian_recovery`, a recovery starts; `finalize_guardian_recovery` works seven days later, for seven days, and adds the new owner the way a login does (the oldest key is replaced if the set is full, every session is revoked). Any owner cancels at once with `cancel_guardian_recovery`; any change of owners, guardians or threshold cancels too. Each approval is Kamui SNIP-12 typed data over the account, the owner anchor, the guardian set version, a recovery nonce, the new owner and an expiry of at most a day, so an approval cannot be replayed after anything changed. One recovery is pending at a time and initiations are twelve hours apart. `docs/security/signers-and-guardians.md` has the trust model and the invariants.

## Revocations in the key registry

A recovery proof checks the login token against the registry as it stood at the proof's base block, and a proof stays usable for 1,000 blocks. So a revocation has to cut off proofs made before it:

- The registry records the block of its latest revocation. A revocation is a key removed, a recovery aud removed, or a key replaced with different material. Adding a new key, or writing the same key again, is not one.
- `recover` refuses any proof whose base block is not after that block (`REVOKED_SINCE_PROOF`). This applies to a normal recovery and to queuing an override.
- A pending override is still cancelled by any later revocation, as upstream does, and that now includes a key replacement.

The cost: one revocation cancels every proof in flight and every pending override, for all users. They sign in again. A proof based in the revocation's own block is refused too, whichever way the prover orders that block; that is deliberately strict.

These two changes answer findings 1 and 5 of a first security audit. They change the registry's interface, so **the account now needs a registry of this class**: upstream's registry on Sepolia does not have `last_revocation_block`, and `recover` against it would fail. The next live run needs a Kamui registry deployed, its address pinned in `JWK_REGISTRY_ADDRESS`, and the account class declared again.

## Spending policies

SNIP-41 Part H, as written. The owner can give a session a limit per token: a maximum per call and a maximum per time window, counted over `transfer`, `approve`, `increase_allowance` and `increaseAllowance`. Limits apply on both the self-paid and the sponsored path and share one window.

As the SNIP says, a token with no policy is unrestricted for the session. The contract does not force a policy to exist, so whoever approves a session (the keychain) must set one for every token the session may call.

## Build and test

The pinned tools (see `.tool-versions`) must come first on `PATH`:

```sh
export PATH="$(asdf where scarb 2.22.0)/bin:$(asdf where starknet-foundry 0.64.0)/bin:$PATH"
scarb build
snforge test
```

251 tests: 64 for sessions and outside execution, 31 for owners, recovery and registry revocations, 24 for spending policies, 11 for the registry administrator, 29 for the signer kinds and verifier classes (`tests/test_signers.cairo`, with fixtures a JavaScript signer produced in `scripts/gen-*-fixture.mjs`), 42 for the verifier registry and guardians (`tests/test_guardians.cairo`), and upstream's 49 (20 in `tests/upstream_*.cairo` run against `KamuiAccount`, with four call sites adapted to the owner set and one test adapted to the revocation rule, and 29 unit tests in `src/jwt`). CI runs `scarb fmt --check`, `scarb build` and `snforge test`.

## Devnet profile

`scripts/devnet-profile.ts` deploys `DevAccount` on a local devnet, sends real transactions through starknet.js, and counts the account's storage writes per transaction from the traces.

```sh
docker run --rm -p 127.0.0.1:5050:5050 shardlabs/starknet-devnet-rs:latest --seed 0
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

- Pepper service (plan D2): upstream supports a pepper in `prove_jwt`; nothing here supplies one yet.
- A real measure of owner-transaction cost with 1 to 5 keys.
- On a live network: a recovery on a full owner set, and override recovery.

## Sepolia run

The registry revocation changes came after these runs, so the class below is no longer the current one, and the current one has not run on a live network.

On 2026-11-12 the class at commit `ac8e8a8` was declared on Sepolia (`0x13c5e8166199db99e894da9e55ce642267e5258c42eae8851357747b6201fdc`) and run end to end with a real proof: a login, an owner adding and removing a key, an owner-approved session with a spending policy, and sponsored and self-paid session transactions, with the refusals checked. An earlier class (commit `f067f32`, before the spending policy) was run the same way with two logins. Results are in [`spikes/s1/results/RESULTS.md`](https://github.com/starknet-innovation/kamui/blob/c0c664394f70989050479a94a7456f82116c6bbc/spikes/s1/results/RESULTS.md) (archived) (runs 3 and 4).

For anyone building on these contracts: estimate the fee of a session transaction with validation on (`skipValidate: false` in starknet.js). The default estimate runs without the session signature, misses the session and spending checks, and comes out too low. Scripts: `scripts/declare-sepolia.ts`, `scripts/sepolia-check.ts`, `scripts/sepolia-session.ts`.
