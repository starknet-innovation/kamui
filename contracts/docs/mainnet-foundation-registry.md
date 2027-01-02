# Mainnet: the Foundation-owned JwkRegistry and the KamuiAccount class that pins it

Status: **done on 15 December 2026.** Every transaction from A to E2 landed on mainnet, each one confirmed by Adrien before it was sent: the dev-wallet ones from the dev wallet he named, the admin ones signed by him with Cloud KMS in the operator tooling. See [Mainnet run (15 December 2026)](#mainnet-run-15-december-2026) for the transactions and the checks. Nothing here was or may be sent from a treasury, signer or Council wallet. The rest of this document is the plan as it was prepared, kept for review and for later rotations.

Decided 10 December 2026: production mainnet gets a Foundation-owned `JwkRegistry` and a new `KamuiAccount` class compiled for it. Carlos's registry `0x1c3441b8…f8237` and class `0x10af11fa…52d0` stay proof artifacts (`mainnet-proof.md`, `mainnet-proof-final-class.md`).

The numbers below come from `services/backend/src/scripts/plan-mainnet-registry.ts`, which only reads (see [The planner](#the-planner)). They were read at **mainnet block 19279844** (10 December 2026, chain `SN_MAIN`), through `https://mainnet.nodes.starknet.org/rpc/v0_10`. The registry class, the registry address, the KamuiAccount class and the B0, C1, C2 and D figures were read again at **block 19293464**, after the registry got its `KEY_WRITER_ROLE`, its delayed upgrade and its delayed key-writer grant (see [Roles](#roles)). The registry class, the registry address and the KamuiAccount class changed again when the registry got its delayed revoker removal. **Everything was read again at block 19298752** (10 December 2026), on main at `e86b0a0` with the class `0x471aadfa…409a`: the addresses, the classes and compiled hashes, Google's kids, the fee table and the C1 hash below. **On 11 December 2026 the registry class changed again**: `set_key` no longer overwrites a kid (decision 7, [Google key rotation on mainnet](#google-key-rotation-on-mainnet)). **Everything was read again at block 19392774** (12 December 2026), on main at `7f8eb9e`, with the dev wallet named in [decision 1](#decisions): the addresses, the classes and compiled hashes, Google's kids, the fee table, the A2 amount and the C1 hash below. The registry class and address were unchanged. The KamuiAccount class was not: #95 (`f57f1e2`, 11 December) removed unused verifier code from the account, so its class moved from `0x21dc6c28…55a` to `0x3d42ef38…edc7`. Before you sign anything, run the planner again: fees, nonces and Google's keys change.

## Addresses and classes

| What | Value | How it was computed |
|---|---|---|
| KmsK1Admin class | `0x2c3d6c69e68e4e6410ee4f321b9d012506e4dc52d8d26183dc3968c2dec9aa0` | already declared on mainnet; `scarb build` reproduces it |
| KMS admin public key | `0x04d483fdd20d5faf3f4219f01e549f81e8d9c28fdfdb6bc3631d0556eff1e5e6f27c12e0ef0686d5b76b3134c1f92a8a92c18de9dc7d473e36816e6695f645ad2d` | Cloud KMS key ring `kamui-registry-admin-mainnet`, key `registry-admin`, version 1 (`EC_SIGN_SECP256K1_SHA256`, `HSM`, `ENABLED`). Read with `infra/registry-admin/gcp-admin-key.ts describe` and checked against `gcloud kms keys versions get-public-key`: they match. The full key-version name stays in the operator's private input (GCP.md). |
| KMS admin salt | `0x6b616d75695f72656769737472795f61646d696e5f7631` (`'kamui_registry_admin_v1'`) | proposed here |
| **KMS admin account** | **`0x47a69bea97ed0561d974cf2ce78ef38aac07394b070a7ee96cad7596185030f`** | `gcp-admin-key.ts describe` and the planner agree. Deployed on 15 December 2026 (step A). |
| JwkRegistry class | `0x265e85231091ca3f339a5b6a2257b867f145f6768739a3e2881f969b34d558`, compiled class hash `0xee68a0fea1205e85eb2df2b9e578f8046cd11183c380c663b7e3d1a98182d4` (Blake2s) | `scarb build` (scarb 2.22.0), with `set_key`'s no-overwrite rule. Declared on mainnet on 15 December 2026 (step B0). The previous class `0x471aadfa…409a` (no such rule) was only declared on Sepolia. The class declared on mainnet on 1 December, `0x49d0fdd5…5506`, is the registry before `KEY_WRITER_ROLE` and is not used. |
| Registry salt | `0x6a776b5f72656769737472795f736e665f7631` (`'jwk_registry_snf_v1'`) | proposed here |
| **JwkRegistry** | **`0x42af5e310e393f7e83533cea62f907b8cd08eb745fef0e0243faf0b5bc1d403`** | UDC, `unique = false`, constructor `[owner = KMS admin]`. Deployed on 15 December 2026 (step B). |
| **KamuiAccount class** | **`0x3d42ef387d26be1c300c9590a17b3941ee5fe3389bd868ceb3334385401edc7`**, compiled class hash `0x4efa67f91955bd9cef7f91a65ed87addc1eefb3754ef1845cbf571a9622782d` (Blake2s) | `scarb build` (scarb 2.22.0, default feature `mainnet`) with `JWK_REGISTRY_ADDRESS` set to the registry above. Declared on 15 December 2026 (step D). |
| ProverExecutor class | `0x7cd70481617236b1f51c391a7e514995ba937a11ffec590bb489d8b1f1e631a`, compiled `0x13414bad2fb13db8e7ef9bdd6ee54065f9ee936616d3e132d507010417708e7` | `scarb build`. Declared on mainnet on 15 December 2026 (step E1). |
| **ProverExecutor** | **`0xd17ddd1b715a5f2da677578508f019b01a868dafebadedff511b33f6167e67`** | UDC, `unique = false`, salt `'prover_executor_v1'`, no calldata (as `deploy-executor.ts`). Deployed on 15 December 2026 (step E2). This is **not** Sepolia's `0x44c92150…bd4c`: today's toolchain gives a different class hash than the Sepolia deploy, although `prover_executor.cairo` has not changed. |

### How the counterfactual addresses work

The Universal Deployer (`0x02ceed65a4bd731034c01113685c831b01c15d7d432f71afb1cf1634b53a2125`, `deploy_contract`, the address starknet.js 11.12 uses, live on mainnet) deploys **from zero** when `unique` (`not_from_zero`) is false: the deployer address in the derivation is `0` and the salt is used as given. So:

`address = calculateContractAddressFromHash(salt, class_hash, constructor_calldata, 0)`

That is the same derivation as a `DEPLOY_ACCOUNT`, and it does not depend on who sends the transaction. Checked three ways:
- it matches starknet.js `defaultDeployer.buildDeployerCall({ unique: false })`;
- it reproduces Carlos's registry from his own deploy transaction `0x57f66feb…c19f` (UDC, salt `'jwk_registry_v1_1'`, `unique = 0`, owner `0x22f9d7d5…70a9`): it gives `0x1c3441b8…f8237`, the address the chain has;
- `mainnet-registry-plan.test.ts` keeps the registry address and the constant in `contracts/src/social/component.cairo` equal.

So the KamuiAccount class can be compiled and checked before the registry exists. Anyone may send the same UDC call before we do. The result is the same contract with the same owner, so it does no harm: our transaction then fails and we move on to the checks.

## Roles

The registry has three roles (`contracts/src/jwt/registry.cairo`, `rec_aud_component.cairo`):

| Role | May | Held by, once C2 has landed |
|---|---|---|
| `DEFAULT_ADMIN_ROLE` (`0x0`) | revoke `DEFAULT_ADMIN_ROLE` and `KEY_WRITER_ROLE` at once; grant `DEFAULT_ADMIN_ROLE` and `REVOKER_ROLE`; `add_whitelisted`; `propose_upgrade`, then `upgrade` 48 hours later; `propose_key_writer`, then `grant_key_writer` 48 hours later; `propose_revoker_removal`, then `remove_revoker` 48 hours later, and `cancel_revoker_removal` | the governance account (a multisig, decision 9) |
| `REVOKER_ROLE` | `remove_key`, `remove_whitelisted`, `cancel_upgrade` and `cancel_key_writer`, with no delay; `renounce_role` for itself at any time. It cannot cancel its own removal | the governance account (decision 2, decided 12 December 2026: no separate holder) |
| `KEY_WRITER_ROLE` | `initialize` (once) and `set_key` for a kid that holds no key (`KEY_EXISTS` otherwise) | the KMS admin (manual backup) and, once onboarded, the rotator's account (decision 7) |

The constructor gives its owner, the KMS admin, all three, so the registry's address still depends only on the owner. C2 then moves the first two to governance in one transaction, and the KMS admin keeps `KEY_WRITER_ROLE` only. After C2:
- **If the Cloud KMS key is lost, disabled or destroyed**, governance withdraws the old key writer at once with `revoke_role` and names a new one in two steps 48 hours apart (see [Replacing the key writer](#replacing-the-key-writer)). Before this split, the KMS account was the only admin and nothing could replace it.
- **The KMS key cannot upgrade the registry**, name another role holder or add a recovery audience. It can still add a key under a new kid, which is what decides whose tokens the accounts accept: a stolen signature with this key is still serious, and governance answers it by revoking the role and the revoker by removing the key. It can no longer replace a key that is already trusted: `set_key` fails with `KEY_EXISTS` on any kid that holds a key, even with the same modulus.
- **An upgrade takes 48 hours and is announced on chain.** `upgrade(class)` only accepts the class that `propose_upgrade(class)` announced at least `UPGRADE_DELAY` (172800 s) earlier; the proposal emits `UpgradeProposed(class_hash, ready_at)`. The admin or a revoker can drop it with `cancel_upgrade()`, so a REVOKER holder separate from governance (decision 2) is an independent brake. 
- **A new key writer takes 48 hours too.** Without this, the admin could grant itself `KEY_WRITER_ROLE` and write a forged key in one transaction, and the upgrade delay would protect nothing. `grant_role(KEY_WRITER_ROLE, ·)` fails with `KEY_WRITER_NEEDS_DELAY`; the only path is `propose_key_writer(account)`, then `grant_key_writer()` after the delay, and the admin or a revoker can drop the proposal with `cancel_key_writer()`. Every role's admin is `DEFAULT_ADMIN_ROLE` and nothing can change that, and OpenZeppelin's `grantRole` and `grant_role_with_delay` are not entrypoints of this contract. Revoking `DEFAULT_ADMIN_ROLE` or `KEY_WRITER_ROLE` is instant. Grants of the other two roles and `add_whitelisted` are not delayed: an added audience only opens the override path, which has its own 7-day delay in the account, and a new admin or revoker still meets both delays before it can change a key.
- **Removing a revoker takes 48 hours too.** Otherwise a compromised governance account could remove an independent revoker and then propose an upgrade the revoker can no longer cancel. `revoke_role(REVOKER_ROLE, ·)` fails with `REVOKER_NEEDS_DELAY`; the only path is `propose_revoker_removal(account)`, which emits `RevokerRemovalProposed(account, ready_at)`, then `remove_revoker()` after the delay. `remove_revoker()` also fails with `PROPOSAL_PENDING` while an upgrade or a key writer is proposed, so anything proposed while the revoker still holds the role stays cancellable by it. Only the admin can cancel a removal (`cancel_revoker_removal()`, `RevokerRemovalCancelled(account)`): a revoker that could cancel its own removal could never be removed if it were compromised. A revoker can still `renounce_role` itself at once.
- **What this does not stop.** Nothing on chain can refuse governance in the end; the delays only buy time to notice and react off chain.
  - **On mainnet, governance holds `REVOKER_ROLE` itself** (decision 2). There is no other revoker to remove first, so a compromised governance account (two of its three signers) gets **48 hours** of public on-chain warning, not 96, before it can change what accounts trust: `UPGRADE_PROPOSED` before an upgrade, or `KEY_WRITER_PROPOSED` before a new key writer can write a key. Only governance can cancel either, so the honest signer left cannot.
  - **Instant, with no warning**, it can: `remove_key` and `remove_whitelisted` (sign-in and recovery fail for those kids and audiences), revoke the key writers, `add_whitelisted` (an added audience still meets the account's own 7-day override delay) and grant `DEFAULT_ADMIN_ROLE` or `REVOKER_ROLE` to other accounts. These disrupt; none of them makes an account accept a forged key.
  - **With a separate revoker** (not the mainnet layout), governance would first have to propose its removal and wait 48 hours, so an upgrade nobody can cancel comes at least 96 hours after the first warning (`REVOKER_REMOVAL_PROPOSED`, then `UPGRADE_PROPOSED`).
  - **The response is off chain**: the watcher alerts on every one of these events, then the operators act. Taking the keychain and the API down protects users who go through them, but a forged key in the registry is trusted by the accounts themselves: anyone can use it on chain directly. The 48 hours are for detection and for warning users, not for a fix.
- Nothing in the contract forces C2. This runbook and the planner do: the planner refuses D (declaring the account class) on a deployed registry until C1 and C2 are both done.

## Order of operations

**Prerequisites before A** (from the independent check of 10 December 2026):
- **Rebuild and re-check the class before D.** Done after #68 merged (`b354bcd`): rebuilt on main with scarb 2.22.0, the class was `0xbaceb0a5…2aab`. It was `0x6c0a1536…ac92` (compiled `0x74be6139…f9f4`) once it pinned the registry with `KEY_WRITER_ROLE`, the delayed upgrade and the delayed key-writer grant. It was `0x200db672…7a15` (compiled `0x41c94766…e487`) once it pinned the registry whose class also delays the removal of a revoker. It was `0x21dc6c28…55a` (compiled `0x568b6b34…bb`) once it pinned the registry whose `set_key` never overwrites. It is `0x3d42ef38…edc7` (compiled `0x4efa67f9…782d`, block 19392774) since #95 removed unused verifier code from the account. Any later change to the contracts on main changes it again: rebuild and compare with the planner's output immediately before D.
- **The `kms_admin.cairo` review and the mainnet KMS operator tooling, both before B** (decisions 3 and 4). B gives the unaudited KMS admin all three roles, and `DEFAULT_ADMIN_ROLE` can also upgrade the registry (after the 48-hour delay), so until C2 lands one KMS key can announce a replacement of its code. C2 needs the governance account (decision 9), so that decision is a prerequisite of B too: do not deploy a registry whose admin role has nowhere to go. The tooling now accepts `SN_MAIN` behind an explicit `--network mainnet` (see [Signing C1 and C2 with Cloud KMS](#signing-c1-and-c2-with-cloud-kms)). Adrien reported the review done on 12 December 2026, with no critical or high findings.

| # | Transaction | Signed by | Estimate (STRK) | Max with planner bounds (STRK) |
|---|---|---|---:|---:|
| A | Deploy the KMS admin through the UDC | dev wallet | 0.072069 | 0.216208 |
| A2 | Send 8 STRK to the KMS admin, for its fees | dev wallet | 0.038642 | 0.115926 |
| B0 | Declare the JwkRegistry class | dev wallet | 24.498497 | 73.495491 |
| B | Deploy the JwkRegistry through the UDC | dev wallet | about 0.07: it cannot be estimated until B0 lands | — |
| C1 | `initialize` + `set_key` for each current Google key | KMS admin | 0.616563 (proxy) | 3.690887 |
| C2 | Hand `DEFAULT_ADMIN_ROLE` and `REVOKER_ROLE` to governance; the admin renounces both | KMS admin | 0.069376 (proxy) | 2.049324 |
| D | Declare the KamuiAccount class | dev wallet | 91.160661 | 273.481984 |
| E1 | Declare ProverExecutor | dev wallet | 1.697558 | 5.092674 |
| E2 | Deploy ProverExecutor through the UDC | dev wallet | about 0.07, like B: it cannot be estimated until E1 lands | — |

Total estimated: **about 118 STRK**, about 91 of it for D and 24 for B0 (block 19392774). Plan to hold about 360 STRK across the two signers, because a wallet usually needs its maximum fee available, not the estimate. For comparison, the 10 December KamuiAccount declaration cost 87.0 STRK, and the Sepolia rehearsal's D cost 84.9 STRK. The C1 and C2 rows are still proxies (below); on Sepolia, with the real registry and validation counted, C1 cost 0.85–0.89 STRK and C2 0.38–0.40 STRK.

How the estimates were made: `starknet_estimateFee` with `SKIP_VALIDATE`, query version `0x1…03`, zero resource bounds, at block 19392774. The l2 gas price was 23,014,959,723 fri (the bounds use twice that).
- **Dev-wallet rows (A, A2, B, D, E1).** The sender is a stand-in: `0x5dfd1daa…f787`, the mainnet-proof DevAccount. The dev wallet has not been named yet. The wallet's own `__validate__` is not counted; for a standard account it adds roughly 0.01–0.05 STRK. A2 was estimated with a 1-fri transfer, so the stand-in's balance does not matter.
- **Admin rows (C1, C2).** These are **proxy** estimates, because the admin and the registry do not exist yet. The planner runs the same calls on Carlos's registry, which is still uninitialized, from its `DEFAULT_ADMIN_ROLE` holder `0x22f9d7d5…70a9`. That registry has the class before `KEY_WRITER_ROLE`: `initialize` and `set_key` check a different role there and do the same work. The KMS admin's `__validate__` (one secp256k1 ECDSA verification) is skipped. The bounds therefore add **40,000,000 L2 gas** for it, about 0.87 STRK at today's price. The [Sepolia dress rehearsal](#sepolia-dress-rehearsal-10-december-2026) measured it at **about 18.45M L2 gas** (C1 and C2 both), so the allowance has roughly 2× headroom.
- **Planner bounds.** Amounts ×1.5, prices ×2, for review only. For the dev-wallet rows the wallet sets the real bounds at signing time. **The operator tooling does not estimate fees** (`infra/registry-admin/OPERATOR.md`), so the C1 and C2 bounds in its input must come from a validation-enabled estimate against the deployed KMS admin (not the proxy, not the 40M allowance), reviewed independently before anything is signed.
- **A2 after B.** The planner sizes A2 from the C1 and C2 maxima. Before B these are proxy figures; once B has landed it estimates C1 and C2 on the real registry from the admin, which is what the rehearsal did. Prefer running A2 after B. The planner subtracts the admin's balance, so a re-run after funding shows A2 as not needed instead of asking for the same transfer again.

Do D after C1 and C2 on purpose. That way the ~100 STRK declaration happens only once the registry it pins exists, is initialized and is governed by the governance account, with the KMS admin reduced to key writer. The planner refuses D on a deployed registry until then. E1 and E2 do not depend on the registry and can go at any point.

### A. Deploy the KMS admin (dev wallet)

Call: `UDC.deploy_contract`, executed by the dev wallet:

```
to       0x02ceed65a4bd731034c01113685c831b01c15d7d432f71afb1cf1634b53a2125
selector deploy_contract
calldata [0x2c3d6c69e68e4e6410ee4f321b9d012506e4dc52d8d26183dc3968c2dec9aa0,   class
          0x6b616d75695f72656769737472795f61646d696e5f7631,                      salt
          0x0,                                                                  unique = false
          0x4,                                                                  constructor length
          0xd9c28fdfdb6bc3631d0556eff1e5e6f2, 0xd483fdd20d5faf3f4219f01e549f81e8, x.low, x.high
          0xc18de9dc7d473e36816e6695f645ad2d, 0x7c12e0ef0686d5b76b3134c1f92a8a92] y.low, y.high
```

Why the UDC and not a KMS-signed `DEPLOY_ACCOUNT`: both give the same address, but the UDC route needs no KMS signature and no mainnet unlock of the operator tooling for this step. The constructor checks that the key is a valid secp256k1 point. Note that **`kms_admin.cairo` says it is unaudited and that registry roles must not be handed to it before a custody/security review**. Step B hands them over in its constructor. **Do not send B until Adrien has decided on that review** (decision 3) and on the governance account (decision 9).

Checks after A:
- `starknet_getClassHashAt(0x47a69bea…5030f)` returns `0x2c3d6c69…aa0`.
- `get_public_key()` returns `(x, y)`, equal to the limbs above.
- `starknet_getNonce` returns `0`.

### A2. Fund the KMS admin (dev wallet)

`STRK.transfer(0x47a69bea…5030f, 8 STRK)` at block 19392774: calldata `[0x47a69bea97ed0561d974cf2ce78ef38aac07394b070a7ee96cad7596185030f, 0x6f05b59d3b200000, 0x0]`. The amount is the C1 and C2 maxima plus a 2 STRK buffer, rounded up. The planner recomputes it on every run. The submit tool's per-attempt cap is 5 STRK (see below).

Check after A2: `STRK.balance_of(admin)` is at least the C1 and C2 maxima plus 2 STRK (8 STRK at block 19392774; re-run the planner after B to size it on the real registry).

### B0. Declare the JwkRegistry class (dev wallet)

Declare `target/dev/kamui_JwkRegistry.contract_class.json` from the same `scarb build` as D: class `0x265e8523…d558`, compiled class hash `0xee68a0fe…82d4`. The planner refuses B0 if the local build gives another class.

Check after B0: `starknet_getClass(0x265e8523…d558)` returns the class.

### B. Deploy the JwkRegistry (dev wallet)

```
to       0x02ceed65a4bd731034c01113685c831b01c15d7d432f71afb1cf1634b53a2125
selector deploy_contract
calldata [0x265e85231091ca3f339a5b6a2257b867f145f6768739a3e2881f969b34d558,     class
          0x6a776b5f72656769737472795f736e665f7631,                              salt
          0x0, 0x1,
          0x47a69bea97ed0561d974cf2ce78ef38aac07394b070a7ee96cad7596185030f]   owner
```

The constructor gives the owner `DEFAULT_ADMIN_ROLE`, `REVOKER_ROLE` and `KEY_WRITER_ROLE` (`contracts/src/jwt/registry.cairo`, `constructor`), and refuses a zero owner. No one else gets any role, and only the admin can grant one.

Checks after B:
- `getClassHashAt(0x42af5e31…d403)` returns `0x265e8523…d558`.
- `has_role(0x0, admin)`, `has_role(REVOKER_ROLE, admin)` and `has_role(KEY_WRITER_ROLE, admin)` return 1. `REVOKER_ROLE` is `0x23f34913921da558f105cefb578d87278debbbd073a8d552b5de0d168deee30`; `KEY_WRITER_ROLE` is `starknet_keccak("KEY_WRITER_ROLE")`, which the planner uses (`KEY_WRITER_ROLE` in `mainnet-registry-plan.ts`).
- `has_role(·, dev wallet)` returns 0 for the three roles.
- `has_role(·, API relayer)` returns 0 for the three roles. Read this on chain; the planner's `--relayer` flag only compares addresses.
- `is_initialized()` returns 0.
- `pending_upgrade()`, `pending_key_writer()` and `pending_revoker_removal()` each return `(0, 0)`. The planner reads all three.

### C1. Initialize and load Google's keys (KMS admin)

One multicall from the admin, nonce 0:
1. `initialize([(Issuer::Google = 0, "900868881003-lf9r4l2cb9hei61lovavrscur3gc8r3c.apps.googleusercontent.com")])`. Calldata: `[1 (one pair), 0 (Google), <the aud as a ByteArray: 2 full words, pending word, 10>]`, 7 felts in all. The planner prints it in full; it is built with `byteArrayFromString`, like `deploy-registry.ts`.
2. `set_key(Google, kid, 24 u96 limbs)` for each Google RS256 key, using the limbs from `jwk/modulus.ts` `modulusLimbs`, as the rotator builds them. At block 19392774 (fetched read-only from `https://www.googleapis.com/oauth2/v3/certs`) Google had the same two keys as at blocks 19279844 and 19298752:
   - `943a3a5d7d919625a454e489b75c29adab57acba`, modulus hash `0x3f2391b684125930c3b17aafa4bd9768547af43d6a703ad55abc97a3f3e3129`
   - `9e7b714e8bfb4ef03bac2570eb322bfb7d686ee9`, modulus hash `0x35dbf571e3a66f39ec10e97798ff21908cfd31a5ef2c178096117dfd74145e`

   Google rotates its keys. Run the planner again just before signing; it fetches the keys again.

The operator tooling does not take these calls on trust from the plan file. It decodes each one and shows the issuer, audience, kid and a fingerprint of each modulus before the confirmation phrase. It refuses an `initialize` whose Google audience is not the one above, and it refuses a `set_key` whose modulus is not the key Google publishes under that kid when the tool itself fetches `https://www.googleapis.com/oauth2/v3/certs`. See [What the tooling enforces on mainnet](#what-the-tooling-enforces-on-mainnet). The `KeySet modulus_hash` it prints for each key is the value to compare with the `KeySet` events in the checks below.

What Cloud KMS signs is the V3 INVOKE transaction hash, as a 32-byte big-endian digest. With the planner's bounds at block 19392774 (nonce 0, tip 0, L1 DA, no paymaster) and the registry `0x42af5e31…d403`, that hash was `0x517cb16fa6f99c69eb1844c1056f6756e15010c28b73cb61a039e8d09870bd8`; at block 19298752, for the registry address of that day `0x75c83742…f7f6` (before the no-overwrite class), it was `0x18176890cf95649c2473f6232a8762af6e48a2271f6884adc496cf3db91ffab`; at block 19279844 it was `0x1933e17e…6a9`; for the previous registry address `0x5dbb76de…c7e8`, at block 19293464, it was `0x148c6704f69001dc98af0d55af57024765306e4fc046c5e1c08368c6469393d`. **This value is for illustration only.** It changes with the bounds and with Google's keys. The operator tooling recomputes it at signing time and shows it for `SIGN <hash>`. Use the planner's `--json` output to fill the operator input: `transaction.kind = "invoke"`, `calls`, and `details` with `walletAddress` = admin and `cairoVersion` `"1"`.

Checks after C1:
- `is_initialized()` returns 1.
- `is_whitelisted("https://accounts.google.com", <aud>)` returns 1.
- `get_key(iss, kid)` returns the limbs, for each kid.
- The `KeySet` events carry the modulus hashes above.
- `revocation_count()` and `last_revocation_block()` return 0.
- `bun run watch:once` (the key watcher), pointed at the registry, reports no mismatch. Run this way, with no state file, it also lists the registry's administration events so far as `registry_governance_history` log lines (the constructor's two `RoleGranted`, then `WhitelistAdded` and `Initialized`) and logs the class hash it read; check them against this plan.

What the watcher covers once it runs on a schedule with a state file, or continuously (`services/backend/README.md`, "Rotator and watcher"): every `KeySet` against the issuer's published keys; every published Google key, and Apple's while the registry holds an Apple key, against storage; and an alert for every later `RoleGranted`, `RoleRevoked`, `RoleAdminChanged`, `UpgradeProposed`, `UpgradeCancelled`, `Upgraded`, `KeyWriterProposed`, `KeyWriterCancelled`, `RevokerRemovalProposed`, `RevokerRemovalCancelled`, `Initialized`, `WhitelistAdded` and `WhitelistRemoved`, for any event it does not know, and for a class hash other than `SN_MAIN_REGISTRY_CLASS_HASH`. Set that variable for the mainnet watcher to the JwkRegistry class hash in the table at the top of this document. It does not read the current role holders or the current audience list, and it does not judge whether a change was authorized: each alert is for a person to confirm against the planned change.

#### Re-baseline the watcher after each step

Every governance event is an alert, planned or not, and the scheduled watcher keeps failing until its boundary is moved past the event. While it is failing, a later unplanned event raises no new job-failure alert. So each step below ends with this check: **the watcher alerted on exactly the planned events of this step; re-baseline it at the step's block (`infra/gcp/README.md`, "Re-baselining"); run it once by hand; it exits 0.** Do not start the next step with the watcher red.

- After **B** (the constructor's role grants), if the watcher was already running against the registry address. Simpler: start the watcher after B with `SN_MAIN_REGISTRY_BLOCK` set to B's block, so the constructor's grants are history.
- After **C1** (`Initialized`, `WhitelistAdded`; the `KeySet` events are checked against Google and need no re-baseline when they match).
- After **C2** (each `RoleGranted` and `RoleRevoked` of the handoff).
- After every later role change: a key-writer grant or revocation, a new revoker, a change of the governance account.
- After every audience added or removed.
- After an upgrade is **proposed** (`UpgradeProposed`), after it is **cancelled** (`UpgradeCancelled`), and after it is **executed** (`Upgraded`). The class settings of the watcher and the rotator change before and after the execution: see [Upgrading the registry](#upgrading-the-registry). The mainnet watcher does not start without that variable.
- After a key writer is **proposed** (`KeyWriterProposed`), after the proposal is **cancelled** (`KeyWriterCancelled`), and after it is **granted** (`RoleGranted`), as for any role change.
- After a revoker's removal is **proposed** (`RevokerRemovalProposed`), after the proposal is **cancelled** (`RevokerRemovalCancelled`), and after it is **executed** (`RoleRevoked`). A removal nobody planned is the warning that an upgrade nobody can cancel may follow: find out before re-baselining.

How to re-baseline at block `B` (rehearsed on Sepolia, see [Watcher state file and re-baseline](#watcher-state-file-and-re-baseline)):

```bash
B=<block of the step's last planned event>
curl -s $RPC_URL -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"starknet_getBlockWithTxHashes","params":{"block_id":{"block_number":'$B'}}}' | jq -r .result.block_hash
curl -s $RPC_URL -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"starknet_getClassHashAt","params":{"block_id":{"block_number":'$B'},"contract_address":"'$REGISTRY'"}}' | jq -r .result
```

Check the class is `SN_MAIN_REGISTRY_CLASS_HASH` (or, around an upgrade, the one of its two classes you expect at `B`), write `{"version":5,"missing_keys":[],"published_keys":[],"chain":"SN_MAIN","registry_address":"<registry>","last_checked_block":B,"last_checked_block_hash":"<hash>","registry_class_hash":"<class>"}` over `watcher-state.json` in `kamui-watcher-state-mainnet`, run the job once by hand and check it exits 0 with `governance_alerts: 0`. Its `last_checked_block` then moves to the head. If the current file lists keys in `missing_keys` (a published key is missing from the registry), keep that list, and `published_keys` too: an empty list restarts each key's grace period. After C1 no key should be missing, so an empty list is right from then on.

The Google audience `900868881003-lf9r4l2cb9hei61lovavrscur3gc8r3c.apps.googleusercontent.com` is the mainnet OAuth client `kamui-keychain-mainnet` (GCP project `kamui`, origin `https://keychain.kamui.page`, redirect `/callback`), created 10 December 2026. It is the same `google_client_id` as in kamui-offchain's mainnet tfvars.

#### Recovery audiences after `initialize`

`initialize` runs once, from the key writer: it fails with `ALREADY_INITIALIZED` on a second call. `DEFAULT_ADMIN_ROLE` can still add audiences later, though: the KMS admin until C2, the governance account after it. `add_whitelisted(issuer, aud)` (`contracts/src/jwt/rec_aud_component.cairo:79-84`) checks only `assert_only_role(DEFAULT_ADMIN_ROLE)` and then calls the same `add_in_whitelist` that `initialize` uses. It does not look at `initialized`, and it can be called at any time, before or after `initialize`.

So the D3 override-recovery client does not need to be in `initialize`: add it later with `add_whitelisted(0, <D3 aud>)` from the governance account, and Apple's audience with `add_whitelisted(1, <aud>)` from governance plus a KMS-signed `set_key` for each of Apple's keys. Removing an audience is different: `remove_whitelisted` needs `REVOKER_ROLE`, counts as a revocation, and refuses to remove the last audience of an issuer (`LAST_AUD_FOR_ISS`).

### C2. Hand the registry to governance (KMS admin)

**Done on 15 December 2026** ([Mainnet run](#mainnet-run-15-december-2026)); decisions 9 and 2 came first. This is one multicall from the admin, nonce 1, and it lands before D:

```
grant_role(0x0, <governance account>)
grant_role(0x23f34913921da558f105cefb578d87278debbbd073a8d552b5de0d168deee30, <REVOKER holder>)
renounce_role(0x23f34913921da558f105cefb578d87278debbbd073a8d552b5de0d168deee30, 0x47a69bea97ed0561d974cf2ce78ef38aac07394b070a7ee96cad7596185030f)
renounce_role(0x0, 0x47a69bea97ed0561d974cf2ce78ef38aac07394b070a7ee96cad7596185030f)
```

It is atomic: either governance holds the admin role and the KMS admin holds neither role, or nothing changed. The admin role is renounced last, because the admin needs it to grant. Without a separate REVOKER holder, governance takes `REVOKER_ROLE` too. The KMS admin keeps `KEY_WRITER_ROLE`, which this transaction never names.

Run the planner with `--governance <address>` (and `--revoker <address>` for a separate holder). It then prints the hash KMS signs; until then it reports that the hash is not derivable. Neither holder may be the API relayer, the dev wallet or the KMS admin itself. The planner refuses a holder that is not a deployed contract, which is the least it can read. **Before signing, prove that the governance account can act**: it is deployed, its signers and threshold are the intended ones, and it has sent a transaction. A grant to an address nobody controls cannot be undone once the admin has renounced.

Checks after C2:
- `has_role(0x0, governance)` returns 1 and `has_role(0x0, admin)` returns 0.
- `has_role(REVOKER_ROLE, holder)` returns 1 and `has_role(REVOKER_ROLE, admin)` returns 0.
- `has_role(KEY_WRITER_ROLE, admin)` returns 1, and 0 for governance and the holder.
- The three roles return 0 for the relayer and the dev wallet.
- The registry's `RoleGranted` and `RoleRevoked` events since B are exactly the four above.
- `pending_upgrade()`, `pending_key_writer()` and `pending_revoker_removal()` each return `(0, 0)`. The planner reads all three and refuses D otherwise.
- From the governance account, as a rehearsal of key-loss recovery on a throwaway address if wanted: `propose_key_writer(x)` then `cancel_key_writer()`. A full rehearsal (`grant_key_writer()` 48 hours later, then `revoke_role(KEY_WRITER_ROLE, x)`) makes `x` a key writer for a moment: do it only with an address whose key is held.

### D. Declare the KamuiAccount class (dev wallet)

Build it with `cd contracts && scarb build`. The default features are `mainnet`, and the toolchain is scarb 2.22.0 (`.tool-versions`). Declare `target/dev/kamui_KamuiAccount.contract_class.json` with compiled class hash `0x4efa67f91955bd9cef7f91a65ed87addc1eefb3754ef1845cbf571a9622782d`. Expect class hash `0x3d42ef387d26be1c300c9590a17b3941ee5fe3389bd868ceb3334385401edc7`. `bun run declare:account` does this with `OWNER_*` env keys. Under this runbook, use Adrien's wallet tool instead (sncast or starknet.js), so that no key sits in an env file.

Checks after D:
- `starknet_getClass(0x3d42ef38…edc7)` returns the class.
- Deploy one throwaway KamuiAccount and check that a login proof is verified against `0x42af5e31…d403`. This is the same check as `mainnet-proof-final-class.md`.

#### `PROOF_VALIDITY_BLOCKS` stays 1000

Mainnet and Sepolia both produce a block every ~1.67–1.70 s. Mainnet measured 1.668 s over blocks 19269694–19279694; the Sepolia figure is the earlier observation and was not measured again here. So 1000 blocks is about 28 minutes on both networks. That leaves the same margin over the keychain's 20-minute proving timeout (`keychain/src/proving.ts`, `PROVING_TIMEOUT_MS`). The rationale is now written next to the constant in `component.cairo`.

### E1, E2. ProverExecutor (dev wallet)

E1 declares `target/dev/kamui_ProverExecutor.contract_class.json`: class `0x7cd70481…31a`, compiled `0x13414bad…8e7`. E2 calls `UDC.deploy_contract` with calldata `[0x7cd70481617236b1f51c391a7e514995ba937a11ffec590bb489d8b1f1e631a, 0x70726f7665725f6578656375746f725f7631, 0x0, 0x0]`, which deploys at `0xd17ddd1b715a5f2da677578508f019b01a868dafebadedff511b33f6167e67`. `deploy-executor.ts` does both, but it signs with `OWNER_PRIVATE_KEY`; under this runbook, use Adrien's wallet tool instead.

Check after E2: `getClassHashAt(0xd17ddd1b…e67)` returns `0x7cd70481…31a`.

> **Browser prover: v1.1.2 or later (fixed in #84).** scarb 2.22.0 emits **Sierra 1.10.0**. SNIP-36 browser prover v1.0.x compiles classes with Cairo 2.19.6 and cannot load it, so with that pin a KamuiAccount and ProverExecutor built per D and E1 could not be proved in the browser, and Google/Apple sign-in on a new device failed with "Browser proving failed" (finding 15). The keychain now pins [v1.1.2](https://github.com/starknet-innovation/snip-36-prover-wasm/releases/tag/v1.1.2), which compiles them with Cairo 2.22.0 (#84). The virtual OS program (`0x1c7be3…fd324`, `V2_PROGRAM` in `sdk/src/client-proving.ts`) and the proof version `PROOF2` are unchanged, so proofs verify on chain as before. Before the keychain serves these classes on mainnet, check that the deployed keychain is a release that includes #84: `/prover/v1.1.2/` must serve the files in `keychain/prover/manifest.json`. Nothing on chain depends on the prover version, so D and E can be declared first.

## Upgrading the registry

The registry's code decides which keys and audiences every pinned account trusts, so an upgrade is the most powerful thing its admin can do. It takes two governance transactions, 48 hours apart:

1. `propose_upgrade(new_class_hash)`. Emits `UpgradeProposed(class_hash, ready_at)`. A second proposal replaces the first and restarts the delay.
2. After `ready_at`: `upgrade(new_class_hash)`, with the same class. Any other class fails with `UPGRADE_NOT_PROPOSED`; an early call fails with `UPGRADE_NOT_READY`.

`pending_upgrade()` returns the proposed class and `ready_at`, or zeros. During the 48 hours anyone can read the proposed class and compare it with reviewed source, and the admin or any `REVOKER_ROLE` holder can stop it with `cancel_upgrade()`. The watcher alerts on both (`UPGRADE_PROPOSED`, with the class and the time from which it can be applied, and `UPGRADE_CANCELLED`): an unexpected proposal is the signal to cancel.

An upgrade changes the class the registry runs, never its address: the address comes from the class it was **deployed** with, `0x265e8523…d558` (`JWK_REGISTRY_DEPLOYED_CLASS`), so that constant never moves. The rotator and the watcher check the class it runs **now**. So that both keep working through the upgrade without a redeploy at that moment:

1. Before step 2 (best before step 1), deploy images whose reviewed list (`JWK_REGISTRY_CLASSES_NOW`) holds the exact class proposed, and set `ROTATOR_REGISTRY_CLASS_HASH` and `SN_MAIN_REGISTRY_CLASS_HASH` to the old and the new class, comma separated without spaces. The new hash is written in `services/backend/src/scripts/next-jwk-registry-class.txt`, which a contract test compares with the build.
2. After the upgrade is confirmed on chain, set both to the new class alone.

Any other class stops the rotator (`ROTATOR_REGISTRY_CLASS_MISMATCH`) and is a watcher alert (`CLASS_HASH_MISMATCH`), as is the new class while only the old one is configured.

The delay protects against the first upgrade only as far as the new class keeps it: review a proposed class for its own `upgrade` path. There is no emergency upgrade without the delay; removing a bad key or audience is immediate and is the emergency lever.

## Replacing the key writer

If the Cloud KMS key is lost, disabled, destroyed or suspected stolen, the governance account:

1. `revoke_role(KEY_WRITER_ROLE, old)`, at once. Skip this only if the old key is merely being rotated and is still trusted.
2. `propose_key_writer(new)`. Emits `KeyWriterProposed(account, ready_at)`. A second proposal replaces the first and restarts the delay.
3. After `ready_at` (48 hours): `grant_key_writer()`. An early call fails with `KEY_WRITER_NOT_READY`; with nothing proposed, `NO_PENDING_KEY_WRITER`.

`pending_key_writer()` returns the proposed account and `ready_at`, or zeros. The admin or a revoker can drop a proposal with `cancel_key_writer()`, which emits `KeyWriterCancelled(account)`. A proposal nobody expected means the admin is compromised or mistaken: cancel it and find out.

**For 48 hours this key writer cannot be replaced.** With two key writers (the rotator and the manual KMS backup, decision 7), revoking one leaves the other able to write. If both are revoked, nobody can write a key for those 48 hours. Google publishes a new signing key ahead of using it, so one missed rotation is normally absorbed (how far ahead is not guaranteed: verify before relying on it); check the JWKS against the registry before step 1 if there is a choice of when to act. If Google starts signing with a key the registry does not hold before the new writer is in place, sign-in and recovery with tokens under that key fail until `set_key` lands; existing keys keep working. There is no faster path, on purpose: a faster path would be the bypass this delay closes.

## Removing a revoker

To take `REVOKER_ROLE` from an account (decision 2's holder replaced, or suspected compromised), the governance account:

1. `propose_revoker_removal(account)`. The account must hold `REVOKER_ROLE` (`NOT_A_REVOKER` otherwise). Emits `RevokerRemovalProposed(account, ready_at)`. A second proposal replaces the first and restarts the delay.
2. After `ready_at` (48 hours): `remove_revoker()`. An early call fails with `REMOVAL_NOT_READY`; with nothing proposed, `NO_PENDING_REMOVAL`; while an upgrade or a key writer is proposed, `PROPOSAL_PENDING`.

`pending_revoker_removal()` returns the account and `ready_at`, or zeros. Only the admin can drop it, with `cancel_revoker_removal()`. Grant the replacement revoker first (`grant_role(REVOKER_ROLE, new)` is instant), so the registry is never without an independent brake. A compromised revoker can do harm during the 48 hours only with what a revoker can do at once: remove keys and audiences, and cancel proposals. Those are disruptive, not a takeover; the admin can put keys back with the key writer.

## The API relayer holds no role

On a fresh registry, only the constructor's owner (the KMS admin) holds any role. Only `DEFAULT_ADMIN_ROLE` can grant a role, and this plan grants only `DEFAULT_ADMIN_ROLE` and `REVOKER_ROLE`, to the C2 holders. The relayer therefore holds no role, provided neither C2 holder is the relayer. Pass `--relayer` to the planner to check that.

The API's governance gate enforces this at startup (`services/backend/src/services/registry/governance.ts`, `assertRegistryAdminOffHost`). With `REQUIRE_OFFLINE_REGISTRY_ADMIN=true`, it reads `has_role(0x0, relayer)`, `has_role(REVOKER_ROLE, relayer)` and `has_role(KEY_WRITER_ROLE, relayer)` on the pinned registry and refuses to start with `REGISTRY_ADMIN_STILL_ONLINE` if any returns 1. Once B lands, start the API against the registry once and confirm the gate passes. This needs #68 merged, because the mainnet path of the gate (`SN_MAIN_PINNED_REGISTRY_ADDRESS`) exists only there.

The planner's `relayerIsNotAdminOrRevoker` only compares addresses. Once the registry exists it also reads the relayer's three roles (`relayerRoles`); still run the `has_role` reads yourself after B and after C2.

**Key rotation.** The API relayer holds no role and must not. Google's new kids are written by the rotator, a separate service with its own Cloud KMS key that holds `KEY_WRITER_ROLE` only, with the manual KMS admin as backup; retired kids are removed by the `REVOKER_ROLE` holder. See [Google key rotation on mainnet](#google-key-rotation-on-mainnet) (decision 7). Before the rotator is onboarded, every new kid needs a KMS-signed `set_key` by hand.

## Google key rotation on mainnet

Decision 7, taken 11 December 2026. Google rotates its signing keys, and its JWKS carries a cache max-age of about 6.7 hours. A token signed under a kid the registry does not hold cannot sign in or recover until that kid is written. Writing each new kid by hand would need an on-call rota, so:

- **The rotator writes new Google kids automatically.** On `SN_MAIN` it runs as a key-writer-only signer (`services/backend/src/services/rotator/`, mainnet mode). It signs with its own Cloud KMS secp256k1 key through its own KmsK1Admin account, reusing the KMS signer code the operator tooling uses.
- **`set_key` never overwrites.** The registry refuses a `set_key` on any `(issuer, kid)` that already holds a key, with `KEY_EXISTS`, even when the modulus is the same. The key writer can only add.
- **The watcher is the independent check.** It fetches Google's JWKS itself, and never reads the rotator's state. It alerts on any key in effect in the registry that Google does not publish (`KID_NOT_PUBLISHED`), on any key whose modulus differs from Google's (`MODULUS_MISMATCH`), and on a key Google publishes that has been missing from the registry for longer than a configurable grace period (`REGISTRY_KEY_MISSING`; `WATCHER_MISSING_KEY_GRACE_SECONDS`, default 8 hours: one JWKS cache cycle, the rotator's normal lag, plus headroom). The first two alert at once. A key the watcher itself saw published and Google then retired is not one of these: its removal is due within 7 days (below). The watcher always writes a version 5 state file, including `missing_keys` and `published_keys` even when empty. To roll back to an image that writes version 4, rewrite the file as version 4 without `published_keys`. To roll back to a version 3 image from before #91, rewrite the file as version 3 without `missing_keys` (`infra/gcp/README.md`, "Durable boundary").
- **The manual Cloud KMS key writer stays as the backup.** The KMS admin keeps `KEY_WRITER_ROLE` after C2. If the rotator is down, revoked or distrusted, an operator writes the missing kid by hand, as in C1: `operator.ts` with `--network mainnet`, which decodes the `set_key` and checks it against Google's JWKS before Cloud KMS is called.

### What the rotator may do on mainnet

On `SN_MAIN` the rotator only ever sends `set_key(Google, kid, modulus)` to the pinned registry, with `ROTATOR_APPLE_KEYS=on` also `set_key(Apple, kid, modulus)`, with `ROTATOR_FACEBOOK_KEYS=on` also `set_key(Facebook, kid, modulus)`, with `ROTATOR_TWITCH_KEYS=on` also `set_key(Twitch, kid, modulus)`, and with `ROTATOR_DISCORD_KEYS=on` also `set_key_4096(Discord, kid, modulus)` (all below). Everything else is refused in code, before anything is signed:
- **Only new kids.** A kid is written only if Google publishes it and the registry's storage holds no key for it. A kid whose stored modulus differs from Google's is not replaced: the rotator logs it at error level and leaves it to the watcher and the revoker. A kid Google no longer publishes is not removed.
- **Only Google, only well-formed keys.** The keys come from `https://www.googleapis.com/oauth2/v3/certs` and nowhere else, with redirects refused and the response size capped. Each key must be RS256, a signing key, with `e` = 65537 and an odd modulus of exactly 2048 bits: the same checks as the operator tooling's `assertIssuerKeys` and the planner's eligibility filter.
- **Apple, off by default.** With `ROTATOR_APPLE_KEYS=on` the same rules apply to Apple's keys, from `https://appleid.apple.com/auth/keys`. The registry takes them with today's class. The host needs egress to `appleid.apple.com`. Writing them does not turn Apple sign-in on: that also needs `apple` in the class's `issuers` (`packages/shared/src/class-registry.ts`) and a client id.
- **Discord, off by default.** With `ROTATOR_DISCORD_KEYS=on` the same rules apply to Discord's keys, from `https://discord.com/api/oauth2/keys` and with a modulus of exactly 4096 bits. Turn it on only once the registry runs a class with `set_key_4096`: before that, every Discord sync fails. Google's keys are synced on their own and do not wait for Discord's. The host needs egress to `discord.com`.
- **Facebook, off by default.** With `ROTATOR_FACEBOOK_KEYS=on` the same rules apply to Facebook's keys, from `https://www.facebook.com/.well-known/oauth/openid/jwks/`. Turn it on only once the registry runs a class whose issuer list has Facebook: before that, every Facebook sync fails. The host needs egress to `www.facebook.com`.
- **Twitch, off by default.** With `ROTATOR_TWITCH_KEYS=on` the same rules apply to Twitch's key, from `https://id.twitch.tv/oauth2/keys`. Turn it on only once the registry runs a class whose issuer list has Twitch. The host needs egress to `id.twitch.tv`. Twitch publishes one key, with the id `1`. If it ever published another under the same id, the rotator would leave it and the watcher would raise an alert: Twitch sign-in stops until the revoker removes the old key and the new one is written. Removing it is a revocation like any other: it also ends the recovery proofs in flight and everything that waits (pending overrides, and pending logins from account class version 2 on) for the users of every issuer, not only Twitch's.
- **Only key writes.** It never calls `remove_key`, any role function (`grant_role`, `revoke_role`, `renounce_role`, `propose_key_writer`, ...), any upgrade function or `initialize`. A final guard checks every outgoing call's target, entrypoint and issuer before signing.
- **A fee cap per transaction.** The fee is estimated first, the transaction is refused if the estimate is above the cap, and the resource bounds keep the signed transaction under it.
- **Explicit configuration.** On `SN_MAIN` the rotator refuses to start unless the registry address, the registry class hash and the key-writer account are set explicitly, with no defaults. At startup it checks that they are the pinned ones, that the registry's on-chain class is that class hash, that the account holds `KEY_WRITER_ROLE`, and that it holds neither `DEFAULT_ADMIN_ROLE` nor `REVOKER_ROLE`. It refuses a raw private key on mainnet.

Configuration on `SN_MAIN` (`services/backend/src/services/rotator/mainnet.ts`, `services/backend/.env.example`), with no defaults and nothing read from `deployments.env`:
- `CHAIN_ID=SN_MAIN`, set explicitly (the rotator checks the node agrees before it signs), and `RPC_URL`, the mainnet node (`RPC_FALLBACK_URL` optional; it then needs egress too);
- `ROTATOR_KMS_KEY_VERSION`: the full Cloud KMS key-version name of the rotator's own key (`EC_SIGN_SECP256K1_SHA256`, `HSM`, generated in KMS);
- `ROTATOR_ACCOUNT_ADDRESS`: its key-writer account, whose on-chain public key must be the KMS key's;
- `ROTATOR_REGISTRY_ADDRESS` and `ROTATOR_REGISTRY_CLASS_HASH`: the registry in [Addresses and classes](#addresses-and-classes), and the class it runs now, which must be a reviewed one (`JWK_REGISTRY_CLASSES_NOW` in `mainnet-registry-plan.ts`). Around an upgrade, the old and the new class, comma separated without spaces ([Upgrading the registry](#upgrading-the-registry));
- `ROTATOR_REGISTRY_BLOCK`: B's block, where the rotator starts reading the registry's events;
- `ROTATOR_MAX_FEE_FRI`: optional, the per-transaction cap, default 3 STRK, refused above 5 STRK. One `set_key` from a secp256k1 KMS account is about 31M L2 gas: about 12M for the write, measured on the two Sepolia rotator transactions to `0x4bc2b2af…808` (24.9M L2 gas for two keys, 36.8M for three), plus about 18.45M for the secp256k1 `__validate__` (rehearsal finding 7). At mainnet block 19325990 (L2 gas 20.8 gfri) that is about 0.65 STRK, and starknet.js's +50% on amount and on price puts the signed maximum near 1.5 STRK, so a 1 STRK cap would refuse every rotation;
- `ROTATOR_APPLE_KEYS`: optional, `on` or unset; any other value is refused;
- `ROTATOR_DISCORD_KEYS`: optional, `on` or unset; any other value is refused;
- `ROTATOR_FACEBOOK_KEYS`: optional, `on` or unset; any other value is refused;
- `ROTATOR_TWITCH_KEYS`: optional, `on` or unset; any other value is refused;
- `OWNER_PRIVATE_KEY` must be unset (`ROTATOR_MAINNET_PRIVATE_KEY_FORBIDDEN`).

The registry state (class, `KEY_WRITER_ROLE`, no admin or revoker role) is checked again before every transaction, and the guard and the fee cap again on every hash given to Cloud KMS, fee-estimate signatures included.

### Onboarding the rotator (after C2)

The rotator's account is a second key writer next to the KMS admin, and a new key writer always takes 48 hours (see [Replacing the key writer](#replacing-the-key-writer)):

1. The offchain side provides the rotator's Cloud KMS key and infrastructure (see below). Its KmsK1Admin account is derived from the key's public key, like the KMS admin's in A, deployed by a dev wallet, and funded with STRK.
2. Governance (the 2-of-3 multisig) calls `propose_key_writer(<rotator account>)`. The watcher alerts `KEY_WRITER_PROPOSED`; confirm it is the planned account, then re-baseline the watcher.
3. During the 48 hours, anyone can compare the proposed account with the planned one, and the admin or a revoker can drop it with `cancel_key_writer()`.
4. After `ready_at`, governance calls `grant_key_writer()`. Re-baseline the watcher after the `RoleGranted`.
5. Check on chain: `has_role(KEY_WRITER_ROLE, rotator) == 1`, `has_role(0x0, rotator) == 0`, `has_role(REVOKER_ROLE, rotator) == 0`. The KMS admin keeps `KEY_WRITER_ROLE` as the backup.
6. Start the rotator in mainnet mode. Its startup checks repeat step 5.

To take the rotator out of service, governance calls `revoke_role(KEY_WRITER_ROLE, <rotator account>)`, which is immediate. The manual KMS key writer then writes new kids by hand until a rotator is onboarded again, with the same 48-hour delay.

### What the no-overwrite rule means for rotations

- **A normal rotation is unaffected.** Google publishes each new key under a new kid and does not reuse kids, so the rotator only ever adds.
- **Retired kids stay until the revoker removes them.** When Google stops publishing a kid, the rotator leaves it in place. The watcher, if it saw the kid published before, logs `registry_key_retired` once and `registry_key_removal_due` after 7 days (`WATCHER_RETIRED_KEY_REMOVAL_SECONDS`), or at once when Google drops all its kids together; a kid it never saw published alerts `KID_NOT_PUBLISHED` on every pass. The `REVOKER_ROLE` holder then calls `remove_key(Google, kid)`. That counts as a revocation: it cancels the recovery proofs in flight and the pending overrides of every user, so batch these removals. A retired key is still a key Google may have lost control of, so do not leave it for long.
- **A compromised or wrong key is removed by the revoker**, at once, with `remove_key`. If Google ever did publish different material under an existing kid, the rotator does not replace it: the watcher alerts `MODULUS_MISMATCH`, the revoker removes the kid, and the next rotator pass (or the manual key writer) writes Google's key. Neither key writer can do this alone.
- **A forged key cannot replace a trusted one.** Whoever controls a key writer can add a forged key under a new kid, but cannot change a key accounts already rely on.

### What the offchain side must provide

This belongs to the `kamui-offchain` repository. It is the list of requirements; that repository records what is built:
- **A dedicated Cloud KMS key** for the rotator, `EC_SIGN_SECP256K1_SHA256`, `HSM` protection, in its own GCP project, separate from the KMS admin's key ring `kamui-registry-admin-mainnet` and from every other Kamui key.
- **A dedicated service identity** that holds `roles/cloudkms.signerVerifier` (plus `publicKeyViewer`) on that one key version and nothing else in that project. No human holds `signerVerifier`, `admin` or any role that could grant them on that key; break-glass access, if any, alerts and is reviewed.
- **Attested images only.** The rotator runs from an image built by CI from a reviewed commit, referenced by digest, with Binary Authorization (or an equivalent attestation check) enforced, so that nothing else can run as the service identity.
- **Egress only to Google and the RPC.** `www.googleapis.com` for the JWKS, the Cloud KMS API, and the mainnet RPC endpoint. Nothing else.
- **Alerts on every signature and every IAM change.** Cloud KMS data-access audit logs for every `AsymmetricSign` on the key, alerted on, so that every signature can be matched to a `KeySet` and a rotator log line; and alerts on any IAM policy change on the key, key ring and project, and on any new key version.
- **STRK funding** for the rotator's account: enough for a few months of `set_key` fees with headroom, and an alert on a low balance, so a rotation is never missed for lack of fees. One `set_key` costs about 0.65 STRK at December 2026 prices, but the account must hold the signed maximum (about 1.5 STRK, up to the 3 STRK default cap) for the transaction to be accepted. So keep the low-balance alert above the cap, at 5 STRK or more.
- **The watcher**, running continuously or on a schedule with its state file, with its alerts routed to people who can call the revoker. It must not share the rotator's identity, project or JWKS fetch.

### The risk that remains

Anyone who controls the rotator (its code, its image, its service identity or its KMS key), or what it reads from Google (DNS, TLS, or the JWKS response), can write a forged key under a new kid. **That key works at once**, for every account: with it, an attacker can mint Google tokens for any user and use them as that user's Kamui accounts accept them, until the watcher alerts and the revoker removes the key. For a token under the account's own audience that means an owner added at once, with no delay and no owner veto (`social/component.cairo`, the non-override branch of `recover`); only a token under another whitelisted audience waits the account's 7-day override delay. The attacker also needs the victim's pepper, which the pepper service (run by the same operator) returns to whoever presents a valid token. The watcher, the revoker's response time and the account's own recovery delays are what bound the damage; the no-overwrite rule only stops existing keys from being replaced. The manual KMS key writer carries the same risk for whoever controls its key, but it only signs when an operator approves each transaction.

## Signing C1 and C2 with Cloud KMS

`infra/registry-admin/operator.ts` signs the admin transactions on mainnet. It signs and writes a file; it **sends nothing**. Its RPC transport refuses every `starknet_add*Transaction` method, and the repository has no submitter: the Sepolia one (`submit.ts`) was removed in #102. The operator submits each signed transaction by hand, after the checks below.

### What the tooling enforces on mainnet

The network is an explicit argument everywhere: `--network mainnet` on the command line, `"schema": "kamui.kms-operator.v2"` with `"network": "mainnet"` in the input, and `network: 'mainnet'` in `KmsK1Signer`'s config. A missing or misspelled network is an error (`OPERATOR_NETWORK_REQUIRED`, `KMS_NETWORK_REQUIRED`); nothing defaults to mainnet. The old `kamui.kms-operator.v1` inputs still mean Sepolia and cannot express mainnet. A mainnet input run as `--network sepolia`, or the other way round, stops with `OPERATOR_NETWORK_MISMATCH`.

The pins live in `infra/registry-admin/networks.ts`. With `network: 'mainnet'` the signer refuses (`KMS_NETWORK_KEY_MISMATCH`) unless all of these hold:
- the key is a **Cloud KMS** key version in key ring `kamui-registry-admin-mainnet`, key `registry-admin` (no AWS key, no Sepolia ring);
- its public key is exactly the one in [Addresses and classes](#addresses-and-classes), i.e. **key version 1**;
- the account is `0x47a69bea…5030f` and its class `0x2c3d6c69…aa0`.

With `network: 'sepolia'` the signer refuses the mainnet key ring, the mainnet public key and the mainnet admin address. Each transaction's chain id must equal the configured network's (`KMS_TRANSACTION_DOMAIN_INVALID`), and the node must report it too (`OPERATOR_CHAIN_MISMATCH`), before KMS is contacted.

On mainnet the signer also only signs these calls, all on the registry `0x42af5e31…d403` (`KMS_OPERATION_FORBIDDEN` otherwise, before the review prompt):
- `initialize`, `set_key`, `add_whitelisted`;
- `grant_role(DEFAULT_ADMIN_ROLE, governance)` and `grant_role(REVOKER_ROLE, holder)`, where each account is the one pinned in `networks.ts` (`MAINNET_PINS.governance`, and `MAINNET_PINS.revoker` or governance when that is unset). Any other address is `KMS_HOLDER_MISMATCH`. The governance multisig `0x0023d9f6…c391` is pinned (decision 9) and `revoker` is unset (decision 2), so both grants must name it. Without a governance pin every grant is refused with `KMS_GOVERNANCE_UNPINNED`; C1 is not affected;
- `renounce_role(REVOKER_ROLE, admin)`;
- `renounce_role(DEFAULT_ADMIN_ROLE, admin)`, only when the same transaction has already granted `DEFAULT_ADMIN_ROLE` to another account, so the registry is never left without an admin.

No `propose_upgrade`, `cancel_upgrade` or `upgrade`, no `propose_key_writer`, `cancel_key_writer` or `grant_key_writer`, no `propose_revoker_removal`, `cancel_revoker_removal` or `remove_revoker`, no `KEY_WRITER_ROLE` grant or renounce, no `revoke_role`, no `remove_key`, no other contract. After C2 the registry itself refuses everything in this list from the KMS admin except `set_key`. Adding one needs its own reviewed change. The per-transaction fee ceiling is 5 STRK, whatever the input says.

The arguments of those calls are checked too. Each call must decode exactly into what its entrypoint takes, with no felt missing or left over (`KMS_OPERATION_FORBIDDEN` otherwise):
- an issuer is index 0 (Google) or 1 (Apple);
- a kid or an audience is a well-formed ByteArray of printable ASCII, not empty;
- a key is 24 limbs below 2^96, least significant first, forming an odd modulus of exactly 2048 bits;
- an audience, in `initialize` and in `add_whitelisted` alike, must be the Google one, `900868881003-lf9r4l2cb9hei61lovavrscur3gc8r3c.apps.googleusercontent.com`, pinned in `networks.ts` (`KMS_AUDIENCE_MISMATCH` otherwise). No Apple audience is pinned, so every Apple audience is refused with the same code until one is decided (decision 5) and pinned. Any other Google audience, such as D3's, is refused too: after C2 it is the governance account that adds audiences, not the KMS admin.

**Issuer check.** For every `set_key`, the operator tool fetches the issuer's published keys itself (`https://www.googleapis.com/oauth2/v3/certs` or `https://appleid.apple.com/auth/keys`, and no other URL) and requires that kid to be published exactly once, as an RS256 signing key with `e` = `AQAB` and the same modulus. A different modulus or an unpublished kid stops with `OPERATOR_JWK_MISMATCH`; keys that cannot be fetched stop with `OPERATOR_JWK_UNAVAILABLE`. It runs in `prepare`, in `check`, and in `sign` both before the prompt and again after the confirmation, before Cloud KMS is called. This matters because `prepare`'s hash comparison takes both the calls and `kmsSignsHash` from the same plan file: a plan edited to replace a key's modulus, with its hash recomputed, passes that comparison. It does not pass the issuer check.

**Decoded review.** `sign` prints the raw calls, then each call decoded: issuer and audience for `initialize` and `add_whitelisted`; issuer, kid, the modulus's SHA-256, the ends of its base64url `n` and its `KeySet` modulus hash for `set_key`; role and holder for the role calls; and a line for each key the issuer check matched. The confirmation phrase comes after that. `infra/registry-admin/OPERATOR.md` shows a sample.

**What these checks do not do.** They are in the operator tool, so they protect only signatures made through it. A principal with `cloudkms.signerVerifier` on the key can ask Cloud KMS to sign any digest directly, and neither the allowlist nor the decoding nor the issuer check applies. No issuer publishes its audiences, so an audience is compared with the pin in `networks.ts` and with nothing else: a wrong pin would be signed. The tool still does not simulate the transaction or estimate its fee.

Tests: `infra/registry-admin/mainnet.test.ts`. It reuses the planner's KMS digest known-answer vector (`KAT_INVOKE_HASH`, from `mainnet-registry-plan.test.ts`) and checks that the production-pinned mainnet signer asks to sign exactly that hash. It also checks that a Sepolia key or chain cannot yield a mainnet signature, and the other way round, that malformed or arbitrary calldata is refused before the review, and that a `set_key` whose modulus is not the issuer's is refused before Cloud KMS. They use synthetic keys, fake KMS/RPC and fixture issuer keys only.

### Who runs it, and with which key

- **Who.** One operator, a member of the Cloud KMS operators group (`roles/cloudkms.signerVerifier`, `publicKeyViewer`, `viewer` on the key; see `infra/registry-admin/GCP.md`). They work from their own workstation with their own `gcloud auth login`. No service account and no hosted service signs.
- **Which key.** Cloud KMS key ring `kamui-registry-admin-mainnet`, key `registry-admin`, **version 1** (`EC_SIGN_SECP256K1_SHA256`, `HSM`, `ENABLED`). Its public key is pinned. A different version has a different public key, so it is a different admin address: that needs a new runbook and a code change, not an input change. The full key-version name (project, location) goes only in the private base file.
- **Which wallet submits.** C1 and C2 are sent **by the KMS admin account itself**. It pays its own fee from the STRK that A2 sent it, so no dev wallet signs or pays for them. Whoever posts the signed request to an RPC node cannot change it. The operator still confirms each submission, one at a time.

### Step by step (C1; C2 is the same with `--step C2`)

Prerequisites: A, A2 and B have landed and their checks passed, and decision 3 (the `kms_admin.cairo` review) is settled. For C2, decisions 9 and 2 are settled and the planner gets `--governance` (and `--revoker` for a separate holder).

1. **Run the planner** on a fresh block and keep its JSON:
   ```sh
   cd services/backend
   bun run src/scripts/plan-mainnet-registry.ts --network mainnet --dev-wallet 0x… --relayer 0x… [--governance 0x…] [--revoker 0x…] --json /abs/private/plan.json
   ```
2. **Write the private base file** once, mode `0600` in a `0700` directory, from `infra/registry-admin/operator-base.mainnet.example.json`. It holds `keyId` (the full key-version name), `maxFeeFri` (at most 5 STRK) and `rpcUrl` (a mainnet HTTPS endpoint).
3. **Prepare** the operator input. This reads the chain and does not contact KMS:
   ```sh
   cd infra/registry-admin
   bun operator.ts prepare --network mainnet --step C1 --plan /abs/private/plan.json \
     --base /abs/private/base.json --output /abs/private/c1-input.json
   ```
   It takes the calls, nonce and bounds of step C1 from the plan. It recomputes the hash KMS will sign and stops unless it equals the planner's `kmsSignsHash` (`OPERATOR_PLAN_HASH_MISMATCH`). It decodes every call and compares each `set_key` with the key Google publishes now (`OPERATOR_JWK_MISMATCH`; if Google has rotated since the planner ran, run the planner again). It then runs the normal preflight at one accepted block: chain `SN_MAIN`, admin class, full public key on chain and the **live nonce**. If the nonce has moved since the planner ran, it stops with `OPERATOR_NONCE_MISMATCH`: run the planner again. It prints `OPERATOR_PREPARED_NOT_SIGNED`.
4. **Replace the fee bounds with a validation-enabled estimate. This is required before step 5.** The bounds `prepare` copied are the planner's: a proxy estimate plus a 40M L2 gas allowance for `__validate__` (measured at about 18.45M on Sepolia). Do not sign a real transaction with them. Instead:
   1. Copy `c1-input.json` to `c1-estimate-input.json`. Set `version` to the query version `"0x100000000000000000000000000000003"` and all six resource-bound values to `"0"`.
   2. Run `bun operator.ts sign --network mainnet --input …/c1-estimate-input.json --output …/c1-estimate-signed.json`, and type **`SIGN SN_MAIN ESTIMATE <hash>`**. Paste the phrase on one line: some terminals cut long pastes, and a short phrase is refused (`KMS_NOT_APPROVED`, nothing signed). A refused or failed run keeps its empty `--output` file and the next run stops with `OPERATOR_OUTPUT_EXISTS`: check that the file is empty, delete it, and run again. A query-version signature can never be submitted. Its `unsentRequest` is a `starknet_estimateFee` request with validation enabled (`simulation_flags: []`), so the KMS admin's real secp256k1 `__validate__` is counted.
   3. Send that request by hand (read-only; it costs nothing and uses no nonce): `jq '.unsentRequest' …/c1-estimate-signed.json | curl -sS -X POST -H 'content-type: application/json' --data @- "$MAINNET_RPC_URL"`.
   4. Put bounds derived from the result into `c1-input.json` (amounts ×1.5, prices ×2, as the planner does). Check that the maximum fee stays under 5 STRK and under the admin's balance. A second person reviews the estimate and the new bounds.

   `c1-input.json` then no longer matches the planner's `kmsSignsHash`; that is expected. Do not run `prepare` again on top of it. Go to step 5.
5. **Check, then sign**:
   ```sh
   bun operator.ts check --network mainnet --input /abs/private/c1-input.json
   bun operator.ts sign  --network mainnet --input /abs/private/c1-input.json --output /abs/private/c1-signed.json
   ```
   Both commands repeat the issuer check. `sign` prints a mainnet banner, the full review and then the decoded calls. Read them before typing anything: the audience is the one in step C1, each kid is one the planner listed, and each `KeySet modulus_hash` equals the planner's modulus hash for that kid. Then it asks you to type **`SIGN SN_MAIN <hash>`**. The Sepolia phrase `SIGN <hash>` does not work on mainnet. It re-runs the preflight and the issuer check right before Cloud KMS is called and prints `OPERATOR_SIGNED_NOT_BROADCAST`.

### Before submitting

Check all of these in `c1-signed.json`:
- `schema` is `kamui.kms-signed.v2` and `network` is `mainnet`.
- `transactionHash` equals the hash you typed. It differs from the planner's `kmsSignsHash` because step 4 changed the bounds; everything else (calls, nonce) must equal the plan.
- The bounds are the reviewed validation-enabled ones from step 4, not the planner's.
- `unsentRequest.method` is `starknet_addInvokeTransaction` (never `starknet_estimateFee`: that is a query signature). In `unsentRequest.params.invoke_transaction`, `sender_address` is `0x47a69bea…5030f` and `nonce` equals `starknet_getNonce(admin)` read now.
- Every call in `transaction.calls` targets `0x42af5e31…d403`, with the entrypoints and arguments you reviewed: the Google audience and kids for C1; for C2, the four calls of the handoff with the decided governance account and REVOKER holder, in that order.
- `STRK.balance_of(admin)` is at least the reviewed maximum fee.
- Nothing else has been signed for this nonce. Two signed transactions with the same nonce can both be valid until one lands.
- The RPC node you submit to reports `SN_MAIN`.

Then submit that one request yourself, and only after confirming it:

```sh
jq '.unsentRequest' /abs/private/c1-signed.json \
  | curl -sS -X POST -H 'content-type: application/json' --data @- "$MAINNET_RPC_URL"
```

Wait for the receipt (`starknet_getTransactionReceipt`) until `finality_status` is `ACCEPTED_ON_L2`; reads made while it is still `PRE_CONFIRMED` can disagree with it (a declared class answered "not found" for a few seconds in the rehearsal). Then run the "Checks after C1" above before preparing C2. A signed artifact can be submitted by anyone who holds it, so keep it private until it is used. Do not keep one you decided not to send: remove it, and move the nonce past it with the next reviewed transaction.

### Still not covered

- **Direct use of Cloud KMS.** Everything in "What the tooling enforces on mainnet" constrains this tool, not the key. IAM on the key decides who else can sign.
- **Simulation.** The tool does not simulate a transaction before signing it. The decoded review says what the calls are, not what they will do on chain.
- **Audiences.** Only the Google audience of `initialize` is pinned. Other audiences are shown decoded and checked against nothing.
- **Automatic fee estimation.** The validation-enabled estimate in step 4 is done by hand. The tooling signs the query, and its RPC transport does not call `starknet_estimateFee` itself.
- **A KMS-signed `DEPLOY_ACCOUNT`** for the admin. The signer supports it on mainnet (pinned class, key and address), but `prepare` does not build it. The runbook deploys the admin through the UDC in step A instead, which needs no KMS signature.
- **Any submitter.** The Sepolia live-budget journal and paid submitter (`submit.ts`) were removed in #102; nothing in the repository sends a signed admin transaction.

## The planner

```sh
cd contracts && scarb build
cd ../services/backend
bun run src/scripts/plan-mainnet-registry.ts --network mainnet \
  [--dev-wallet 0x…] [--governance 0x…] [--revoker 0x…] [--relayer 0x…] [--json /abs/path/plan.json]
```

- **Read-only.** It imports no `Account`, holds no key and never contacts KMS. Every chain request goes through one `rpc()` function that refuses any JSON-RPC method outside a fixed read-only list (`starknet_chainId`, `blockNumber`, `getBlockWithTxHashes`, `call`, `estimateFee`, `getClassHashAt`, `getClass`, `getNonce`). `--network` is required: `mainnet` stops unless the node reports `SN_MAIN`; `sepolia` is the dress-rehearsal profile (rehearsal KMS key, the Sepolia Google audience, no proxy registry) and stops unless the node reports `SN_SEPOLIA`. On Sepolia it also refuses a KamuiAccount artifact that pins the hosted Sepolia registry or the mainnet one. Where the KmsK1Admin class is not declared it adds an A0 row to declare it, and landed UDC deploys (A, B, E2) show as done.
- **What it prints.** The addresses; deployed and declared state; Google's kids; each transaction's signer, calls and full `__execute__` calldata; the estimate, bounds and maximum fee; and, for the admin transactions, the hash KMS would sign.
- **Compiled class hashes.** Computed for the head block's `starknet_version` (Blake2s on Starknet 0.14.x; Poseidon before 0.14.1). At block 19392774 the KamuiAccount compiled hash is `0x4efa67f91955bd9cef7f91a65ed87addc1eefb3754ef1845cbf571a9622782d` and the JwkRegistry's `0xee68a0fea1205e85eb2df2b9e578f8046cd11183c380c663b7e3d1a98182d4`; a Poseidon value would be rejected.
- **Safety checks.** It refuses a `--public-key` that is not a valid secp256k1 point. C2 is shown as done, and costs nothing in A2, once the KMS admin holds neither `DEFAULT_ADMIN_ROLE` nor `REVOKER_ROLE`. From then on the KMS admin cannot grant anything, so a change of governance or of the revoker is a governance transaction with its own reviewed plan; the planner stops if `--governance` does not hold the admin role (`HANDOFF_MISMATCH`), if `--revoker` does not hold its role (`REVOKER_MISMATCH`), or if the KMS admin holds one of the two roles without the other (`HANDOFF_PARTIAL`). It refuses B0 unless the local build gives the planned registry class. It refuses D on a deployed registry until C1 and C2 are both done and `--governance` has been read on chain as the holder of `DEFAULT_ADMIN_ROLE`; a run without `--governance` after C2 still plans, but D stays refused. C1 counts as done only when the registry is initialized, the Google recovery audience is whitelisted and every key Google publishes now is stored with the same modulus (`get_key`); on an initialized registry with keys missing it plans the missing `set_key` calls without `initialize`, and a stored key that differs from Google's stops the plan (`REGISTRY_KEY_MISMATCH`). It stops if the registry runs a class that is not a reviewed one (`REGISTRY_CLASS_UNKNOWN`). It stops if `--governance` or `--revoker` is not a deployed contract (`HOLDER_NOT_DEPLOYED`), if the KMS admin has lost `KEY_WRITER_ROLE` (`KEY_WRITER_MISSING`), and, after C2 with no `--revoker`, if governance does not hold `REVOKER_ROLE`. It refuses D unless the built KamuiAccount artifact (the CASM it would declare) carries this registry and not the Sepolia one, so a stale or Sepolia build is caught. It checks the proxy registry still has the class it was deployed with before using its estimates. A Google outage blocks C1 only. `--governance` and `--revoker` also need `--dev-wallet` and `--relayer`, so the holders are checked against both; `--revoker` needs `--governance`. The exported JSON omits the RPC URL. It does not plan C1 when no eligible Google key was fetched. It refuses a `--governance` or `--revoker` that is the KMS admin, the dev wallet or the relayer. Without `--governance`, C2 is estimated with a stand-in holder but its calls, calldata and hash are not exported. A2's amount is left pending if either admin maximum is unavailable. The admin nonces come from the chain once the admin exists, and C1 is shown as done once the registry is initialized.
- **Consistency checks.** It also confirms that the `component.cairo` mainnet constant equals the registry it plans to deploy, and that the local toolchain builds the planned JwkRegistry class and the declared KmsK1Admin class.
- **Public key.** It uses the public key above. Pass `--public-key` to override it, which you should do only after re-running `gcp-admin-key.ts describe`.
- **Tests.** Its pure helpers are covered by `src/scripts/mainnet-registry-plan.test.ts`.

## Mainnet run (15 December 2026)

Every step was run on 15 December 2026, in the order A, B0, B, A2, C1, C2, D, E1, E2 (A2 after B, as [Order of operations](#order-of-operations) prefers). Adrien confirmed each transaction in chat before it was sent. The planner was run again before each step. Total fees: **105.34 STRK**, plus the 8 STRK sent to the KMS admin in A2.

| Step | Transaction | Block | Fee (STRK) | Checked after it landed |
|---|---|---:|---:|---|
| A | `0x043e838106012a5320450247ff7364763cebe9429fe20afc9b407b41980661ce` | 19550380 | 0.066 | class `0x2c3d6c69…aa0`, `get_public_key` equals the pinned limbs, nonce 0 |
| B0 | `0x0511e05ab0b1040b10cfab2eb7ced0b9e7074b3e1180d948eacd3d35cbc78814` | 19551060 | 21.391 | `starknet_getClass(0x265e8523…d558)` returns the class |
| B | `0x01262248796d39cc4e2f1fdccd72ee25648f47e2b9f76fc6cecbec806b8d0127` | 19551088 | 0.071 | class `0x265e8523…d558`; the KMS admin holds all three roles and nobody else holds any; three `RoleGranted`; not initialized; nothing pending |
| A2 | `0x044f21ffd598e132bc4a7a2255a34b363da9f6fb1797a03f254793dd7fb643d0` | 19551184 | 0.037 | KMS admin balance 8 STRK (the planner sized it at 8 STRK against the deployed registry) |
| C1 | `0xa2c64d2bbedc0bdeebe732c6a8c54d89aec607c8ab2c8efb69f0de8d7ba99f` | 19551522 | 0.885 | `is_initialized` 1; the Google audience whitelisted; `get_key` for kids `943a3a5d…acba` and `9e7b714e…6ee9` equals Google's published moduli; events `WhitelistAdded`, `Initialized`, `KeySet` ×2 |
| C2 | `0x1cc1a82d94ebdab13d1fa6df9f807ea4bf984b74c6e1e3a587bb06cde6f198a` | 19552038 | 0.397 | governance holds `DEFAULT_ADMIN_ROLE` and `REVOKER_ROLE`; the KMS admin holds only `KEY_WRITER_ROLE`; the dev wallet and the relayer hold none; two `RoleGranted`, two `RoleRevoked`; nothing pending |
| D | `0x3111aaab1448b51448b51001c8a0526afb8c4dfdb9cd101e74aae92227c9eee` | 19552140 | 80.961 | `starknet_getClass(0x3d42ef38…edc7)` returns the class |
| E1 | `0x1d599663ad0143b369d495c08b2801616754f14ad60185ba55305e90efb438d` | 19552184 | 1.512 | `starknet_getClass(0x7cd70481…631a)` returns the class |
| E2 | `0x0088763d542c39fb0345b2ec1de7a1511a7c98a80f8bd111c15ddf847400bfed` | 19552231 | 0.026 | class at `0xd17ddd1b…67e67` is `0x7cd70481…631a` |

After E2 the planner (block 19552237) reports every step done. The watcher was armed at B's block and re-baselined at C1's and C2's, each time with a manual run that exited 0 with `governance_alerts: 0`. Adrien turned its scheduler on at 16:50 UTC the same day; the scheduled runs since have been clean.

What this run showed:
- **The declarations come from the release build.** `sncast declare` builds with the `release` profile. Before B0, D and E1 its class and compiled class hashes were checked against the `dev` build the planner reads: they are the same.
- **C1 and C2 fees.** With validation counted (the query signature of step 4), C1 took 48,940,409 L2 gas (0.964 STRK estimated, 0.885 paid) and C2 21,703,033 (0.428 estimated, 0.397 paid). The planner's figures leave out the KMS admin's `__validate__`; its 40M L2 gas allowance covered it.
- **The relayer for C2's planner run.** `--governance` needs `--relayer`, and no mainnet relayer account existed yet. The planner was given its counterfactual address, `0x7867e99dd8d7675ea74bb90ae13e41b5a95ee7dd9ad698a8430bc1834dfdfa4`, from `relayer:kms describe` on Cloud KMS key ring `kamui-relayer-mainnet`, key `relayer`, version 1, with the default class and salt. It holds no role. It was deployed later the same day (see below); the API's `REQUIRE_OFFLINE_REGISTRY_ADMIN` gate checks its roles again at each start.
- **The watcher's known audiences.** The watcher logged C1's `WhitelistAdded` with `audience_known: false` because `AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID` was not set on the mainnet job. The hash is the pinned audience `900868881003-lf9r4l2cb9…`. Set it on the mainnet watcher job so that an unplanned audience stands out.

### The mainnet relayer (15 December 2026)

The relayer the API signs with on mainnet (`RELAYER_SIGNER=gcp-kms`) was funded and deployed after the run, each transaction confirmed by Adrien before it was sent. It is an OpenZeppelin `EthAccountUpgradeable` (class `0xb5bcc16b…d7c`, salt `kamui-relayer`) whose key is Cloud KMS key ring `kamui-relayer-mainnet`, key `relayer`, version 1.

| Step | Transaction | Block | Fee (STRK) | Checked after it landed |
|---|---|---:|---:|---|
| Fund (50 STRK from the dev wallet) | `0x0770610b82bd866ae55f49a404d3a33d4e88e6d84c637184071d4d7793ea0797` | 19560091 | 0.037 | relayer balance 50 STRK |
| Deploy (`relayer:kms deploy --allow-mainnet --yes`, KMS-signed `DEPLOY_ACCOUNT`) | `0x5caad259433ef735c5f750e07bd51d9407e7ca1b6d2db70773b27c57f7993a5` | 19560106 | 0.385 | class `0xb5bcc16b…d7c` at the address; `get_public_key` equals the KMS key's constructor calldata; nonce 1; balance 49.615 STRK |

Address: `0x7867e99dd8d7675ea74bb90ae13e41b5a95ee7dd9ad698a8430bc1834dfdfa4`, the one `relayer:kms describe` gives and the planner used for C2. After the deploy it holds no role on the registry (`has_role` is 0 for `DEFAULT_ADMIN_ROLE`, `KEY_WRITER_ROLE` and `REVOKER_ROLE`). The deploy's estimated maximum was 0.95 STRK.

50 STRK is a first amount, not a sized budget. The relayer pays for account deployments and recoveries; the first of each on mainnet cost 0.441 and 1.958 STRK (see [Go-live](#go-live-15-december-2026)). Guardian recovery calls cost about 2 STRK each (`contracts/docs/mainnet-proof.md`).

The class is marked production in `packages/shared/src/class-registry.ts`, with this registry and executor.

### Go-live (15 December 2026)

The mainnet services went live on kamui `c11ce95` at 20:48 UTC, and sign-up opened at 21:02 UTC. The service facts below are as Kamui offchain reported them; the transactions were read on chain afterwards.

- **Funding policy**: the mainnet funding policy and the hourly deploy cap (`DEPLOYS_PER_HOUR`) are set by the operator (kamui-offchain); the code also caps `/deploy/authenticated` at 3 per client address per hour (`authenticated-deploy.ts`). At go-live the wallet budget (owner changes through `/wallet/sponsor`) and the sponsor budget (apps through `/sponsor`) were zero. The wallet budget was turned on on 16 December 2026, sized by the operator in the mainnet funding policy (kamui-offchain; the numbers are not in this repository): `GET /api/health/api` on `keychain.kamui.page` reports `wallet: true`. The sponsor budget is still zero (`sponsor: false`): no app is registered on mainnet.
- **Checks after the deploy:** the `X-Forwarded-For` spoofing checks passed on both hosts. The alert test notification is still open.

The first account, `0x7569d6ab1fee1f9c78959157a282bbd1aabf66e7ce9fa24e8b0b6133ea6b9f9`, is of the Foundation class `0x3d42ef38…edc7`. Both transactions came from the relayer:

| Step | Transaction | Block (UTC) | Fee (STRK) | Read on chain |
|---|---|---:|---:|---|
| Deploy (`/deploy/authenticated`) | `0x55572a51187954fbd6d2e69790207aff2f0fdb47fbd6661a42f12f9bc2fff66` | 19561396 (21:03:25) | 0.441 | `SUCCEEDED`; the UDC's `ContractDeployed` for the account, deployer the relayer |
| Browser-proved recovery relay (`/relay`) | `0x418739aadfa261198dc7852399899e2486e0bdc4be914eb4ad0e3f502d18d7c` | 19561478 (21:05:43) | 1.958 | `SUCCEEDED`; owner events from the account, the first with kind `STARK` |

After these two the relayer's nonce is 3 and its balance 47.22 STRK. Right after sign-up the keychain's account page sent a change to `/wallet/sponsor` and got `403 FUNDING_DISABLED`, which is what a zero wallet budget does. Since PR #159 the API reports `wallet: false` on `GET /health/api`, and the page says before any click that account changes are refused.

**While the wallet budget was zero (15 to 16 December):** a mainnet user could not add a passkey, revoke a session or cancel a guardian recovery, because each is an owner change paid through `/wallet/sponsor`. The non-zero wallet budget of 16 December closed this; the health page's `wallet` field is where to look if it is ever paused again.

### The mainnet rotator (16 to 21 December 2026)

The rotator's account was derived, deployed and funded as in [Onboarding the rotator](#onboarding-the-rotator-after-c2), step 1, each transaction confirmed by Adrien before it was sent from the dev wallet. Its key is Cloud KMS key ring `kamui-rotator-mainnet`, key `rotator`, version 1, with the KmsK1Admin class `0x2c3d6c69…aa0` and salt `kamui_rotator_v1`.

| Step | Transaction | Block | Fee (STRK) | Checked after it landed |
|---|---|---:|---:|---|
| Deploy (UDC, from the dev wallet) | `0x048cdb442767cdf55c2fb30753d3e79e302644607bdebcf64274ab20e8488f27` | 19577178 | 0.066 | class `0x2c3d6c69…aa0`; `get_public_key` equals the KMS key's four limbs; nonce 0 |
| Fund (20 STRK from the dev wallet) | `0x020f1ede52a4d4b86e79aeb00efe2bdd70b4f204dc78908a5122e6cf329d7822` | 19577207 | 0.037 | balance 20 STRK |

Address: `0x3cff327a434b20136a20932447c21590e2a0ef4cac05e2687459d5d67eb00ba`, the one `infra/registry-admin/gcp-admin-key.ts describe` gives for that key, class and salt.

Governance then made it a key writer (step 2), read on chain on 22 December 2026:

| Step | Transaction | Block (UTC) |
|---|---|---|
| `propose_key_writer(0x3cff327a…00ba)` | `0x24ac7bba10c8ab075c909ab193cda4732a14f15b01a28234d347b04d2aafc4a` | 19605471 (16 December, 17:32:08) |
| `grant_key_writer()` | `0xd732568993fe54197895a8118bb85bf8e4e7506a3ee23e282ea0acff14b794` | 19843206 (21 December, 08:26:41) |

The account now holds `KEY_WRITER_ROLE` and neither other role, and `pending_key_writer` reads `(0, 0)`. Turning the rotator job on is the operator's step (kamui-offchain); this repository has no record of its first run.

## Sepolia dress rehearsal (10 December 2026)

The whole runbook, A to E2, was run once on Sepolia with the same tooling, to find what the mainnet run would trip on. The first run (A to E2) used the registry class of the time, `0x5ce15331…19b8`. After #82 (delayed revoker removal) changed it to `0x471aadfa…409a`, B0 to C2 were **run again on the new class** the same day, with the same KMS admin and holders (see [Re-run on the current class](#re-run-on-the-current-class-b0-to-c2)). `SEPOLIA_REHEARSAL_PINS.registry` names that second registry; a test fails if the class changes without the pin. Every transaction was shown decoded, with its fee and network, and approved before it was signed. Every "Checks after" list was run against the chain.

### What was deployed (Sepolia only)

| | Address or class | Notes |
|---|---|---|
| KMS admin (KmsK1Admin) | `0x5d5d1ed8392e874352c450af58f2009b503b7dba4f237e8100af10c039c106d` | Dedicated Sepolia Cloud KMS key (ring `kamui-registry-admin-sepolia`, key `registry-admin`, v1), never the mainnet ring. Pinned in `networks.ts` as `SEPOLIA_REHEARSAL_PINS`. |
| JwkRegistry (first run) | `0x7652fd1837b208338b8d64ba1915be18d33b0c4d7fea40a690f2a9ce9cfe761` | Earlier class `0x5ce15331…19b8`, deployed at block 19442467. Sepolia Google audience whitelisted; both current Google kids stored. |
| Governance stand-in | `0x66fb4e0de0cc19a658c014bcc6e15d26e3dc1d53357b7762b0ffe12dedf8573` | A Sepolia dev account; holds `DEFAULT_ADMIN_ROLE` after C2. |
| Revoker stand-in | `0x2e96e6e563f18dfdfa0cd4db57e7ba948037bd9bf9033b43c018f3ad2710384` | A Sepolia dev account; holds `REVOKER_ROLE` after C2. |
| KamuiAccount (rehearsal build) | `0x416c0795a0139a46aa48d3395f52aa2d8d133ca6e42f00b6eb18bd41bf3c5e` | `scarb build` with the mainnet constant in `component.cairo` replaced, locally, by the rehearsal registry. Not committed. |
| ProverExecutor | `0xd17ddd1b715a5f2da677578508f019b01a868dafebadedff511b33f6167e67` | Class `0x7cd70481…31a`: the same address and class as the mainnet plan. |

Fees paid (STRK): A0 4.71, A 0.068, B0 19.62, B ≈0.07, A2 0.037, C1 0.891, C2 0.395, D 84.94, E1 1.480, E2 0.025. The C1 and C2 maxima with ×1.5/×2 bounds were 2.909 and 1.304 STRK, under the 5 STRK cap.

Checks that passed: the admin's class and public-key limbs; after B, the admin held all three roles and nobody else (dev wallet, both Sepolia relayers, governance, revoker) held any; after C1, `is_initialized`, the audience whitelisted, `get_key` and the `KeySet` events for both kids, revocation counters zero, and `watch:once` with 4 keys verified and 0 alerts; after C2, the admin held only `KEY_WRITER_ROLE`, governance only `DEFAULT_ADMIN_ROLE`, the revoker only `REVOKER_ROLE`, and the `RoleGranted`/`RoleRevoked` events matched. The planner accepted D only after C2 and confirmed the artifact carries the rehearsal registry. The API's `REQUIRE_OFFLINE_REGISTRY_ADMIN` gate logic passed for both relayers and refused the admin and governance accounts (run through the `SN_MAIN` code path; see finding 11). A local keychain, API and pepper service pointed at these contracts deployed a KamuiAccount for a real Google sign-in (`0x6c2bd403…d718`, 0.147 STRK, relayer-paid). With the keychain's pinned prover (v1.0.2), browser proving then failed (finding 15). With the v1.1.2 executor module swapped in locally (not committed; the prover module and the virtual OS program unchanged), the same sign-in proved in the browser (Chrome, Incognito) and the relayer submitted `recover`: tx `0x5633c0f2…88b7`, `SUCCEEDED`, 1.65 STRK, recovery job `succeeded`. So the classes built per D and E work end to end once the prover pin moves. After #84 moved the pin, the same local stack ran with the committed v1.1.2 bundle, unmodified. A new-device Google sign-in proved in Chrome, and the relayer recovered the same account: tx `0x13d24df0…0dda`, `SUCCEEDED`, block 19446103, 1.548 STRK.

### Re-run on the current class (B0 to C2)

| | Value |
|---|---|
| JwkRegistry | `0x4a5464ae43b3fe4955c314f42bd72b1a9027fc67d18df5b171d43e8c0df6a4e`, class `0x471aadfa…409a` (compiled `0x271c10a5…04a`), deployed at block 19445493 |
| Fees (STRK) | B0 20.771, B 0.068, A2 0.028 (2 STRK sent: the planner's shortfall after the admin's 6.71 STRK), C1 0.851 (max 2.809), C2 0.377 (max 1.245) |
| `__validate__` | 18,445,702 L2 gas on C1 and 18,454,645 on C2, as in the first run |

All the checks after B, C1 and C2 passed again, now including `pending_revoker_removal() == (0, 0)`. After C1, `watch:once` (with #77's class-hash and governance checks) reported 4 keys verified, 0 key alerts, 0 governance alerts, class `0x471aadfa…409a`. After C2, the admin held only `KEY_WRITER_ROLE`, governance only `DEFAULT_ADMIN_ROLE`, the revoker only `REVOKER_ROLE`, and the `RoleGranted`/`RoleRevoked` events matched the handoff. #82's delay applies to removing a revoker through governance; the admin's own `renounce_role(REVOKER_ROLE)` in C2 still takes effect at once, as the runbook assumes. A one-shot `watch:once` without a state file logs these role changes as history, not alerts, by design (`governance.ts`); live alerting on them needs the watcher running with a state file from before C2. D and E were not re-run: D needs a KamuiAccount built for this registry, and E does not depend on it.

### Watcher state file and re-baseline

Rehearsed on 10 December 2026 against the re-run registry `0x4a5464ae…a4e`, with `watch:once`, `WATCHER_STATE_FILE`, `SN_SEPOLIA_REGISTRY_BLOCK` set to B's block (19445493) and `SN_SEPOLIA_REGISTRY_CLASS_HASH` set to `0x471aadfa…409a`. Two governance transactions came from the Sepolia stand-ins: the governance account's `propose_key_writer(<revoker stand-in>)` (tx `0x2fbdb7b0…a6d8`, 0.046 STRK), then the revoker's `cancel_key_writer()` (tx `0x4445bf69…84f6`, 0.031 STRK).

| Run | State file before | Exit | What it reported | State file after |
|---|---|---:|---|---|
| 1 | none | 0 | B's three `RoleGranted`, C1 and C2 as `registry_governance_history`; 4 keys verified | written, boundary at the head (19446860) |
| 2 | 19446860 | 1 | `registry_governance_alert` `KEY_WRITER_PROPOSED`, with `ready_at_utc` 48 hours on | unchanged |
| 3 | 19446860 | 1 | the same alert again, plus `KEY_WRITER_CANCELLED`: an open alert repeats on every run | unchanged |
| 4 | re-baselined at 19446890 (the cancel's block), as above | 0 | 4 keys verified, 0 key alerts, 0 governance alerts, class matches | advanced to the head (19446900) |

After the cancel, `pending_key_writer()` returned `(0, 0)`. This confirms on chain what [Re-baseline the watcher after each step](#re-baseline-the-watcher-after-each-step) relies on: a planned event fails the job exactly like an unplanned one, the boundary does not move while an alert is open, and a hand-written version 3 file at the step's block clears it. It also shows a revoker that is not governance cancelling a proposed key writer. Not covered: the Cloud Run job, the GCS mount, the webhook and the log-match alert policies (run locally, no webhook).

### Third run: the no-overwrite registry becomes the hosted Sepolia registry (11 December 2026)

After the no-overwrite `set_key` change (decision 7), B0 to D were run once more, and this time the result was kept: the rehearsal registry is now the hosted Sepolia registry. `component.cairo`'s `sepolia` constant, `governance.ts`'s `PINNED_SEPOLIA_REGISTRY` and `deployments.env` point at it, which also closes finding 11 for Sepolia. The planner's `SEPOLIA_REGISTRY` keeps the previous hosted registry `0x4bc2b2af…9808`, so a stale Sepolia build is still refused. Same KMS admin and stand-ins as above. The dev wallet was a separate Sepolia account (`0x2d7b50de…dd30`), not the governance stand-in: the planner refuses C2 when the two are the same (`HANDOFF_INVALID`).

| | Value |
|---|---|
| JwkRegistry | `0x7cb870e570a286ecea871866723ad148693273c1227cacff1cc213415e2e8a2` (= `SEPOLIA_REHEARSAL_PINS.registry`), class `0x265e85231091ca3f339a5b6a2257b867f145f6768739a3e2881f969b34d558`, deployed at block **19487744** |
| KamuiAccount | `0x617c76d33e18b19a99a49333a9af850dddd6e790cddaf83ec20d11840b3a2a8`, built with `--no-default-features --features sepolia` (no source edit, unlike finding 13) |
| Transactions | B0 `0x80f47e6a…7f83`; B `0x0051743d…63de`; C1 `0x742cfeac…83d5` (block 19495349); C2 `0x1d1ccede…118c` (block 19495420); D `0x45e51d12…1522` (block 19495452) |
| Fees (STRK) | B0 22.90, B 0.082, A2 1 STRK sent, C1 0.980 (max 3.235), C2 0.435 (max 1.435), D 87.28 |
| `__validate__` | C1 48,940,409 L2 gas validated against 30,494,707 skip-validate; C2 21,703,033 against 3,248,388: about 18.45M, as before |

The checks after B (only the admin holds roles; `is_initialized`, revocation counters and every `pending_*` at zero), after C1 (initialized, audience whitelisted, both current Google kids stored) and after C2 (the admin holds only `KEY_WRITER_ROLE`) passed, and the planner accepted D only after C2. The signing key is the one in GCP project `kamui-offchain` (location `europe`) that the pins name; the newer key of the same name in `kamui-offchain-sepolia` does not match `SEPOLIA_REHEARSAL_PINS.publicKey` and cannot sign for this admin. On Sepolia, with Adrien's explicit go, the C2 confirmation phrases were typed by a guard script that only answers a `SIGN SN_SEPOLIA …` prompt. Mainnet phrases stay typed by a person.

**Google key rotation on hosted Sepolia changes with this registry.** Hosted Sepolia runs no rotator (`ROTATOR_URL` is empty in kamui-offchain's `modules/kamui/env.tf`), and only the KMS admin holds `KEY_WRITER_ROLE`. A new Google kid therefore needs either a KMS-signed `set_key` from the KMS admin, or a second key writer onboarded as in [Onboarding the rotator](#onboarding-the-rotator-after-c2): the governance stand-in calls `propose_key_writer(<account>)`, then `grant_key_writer()` 48 hours later. The `OWNER_ADDRESS` signer of `jwk-rotator.ts`'s non-`SN_MAIN` path writes keys only once it holds the role. Until one of these is done, recovery works only for the two kids C1 stored, and fails once Google signs with a newer kid. Start the 48-hour onboarding right after the cut-over. (Done since: the rotator's account was granted the role on 15 December 2026, [infra/gcp](../../infra/gcp/README.md#rotator-on-sepolia-cloud-run-job-kamui-rotator-sepolia).)

### Findings, and what changed

1. **Nothing could be rehearsed on Sepolia.** The planner, `prepare`, the decoded review and the JWKS issuer check were `SN_MAIN` only. *Fixed:* `--network sepolia` on the planner and on `operator.ts prepare`, with every mainnet check active for the pinned rehearsal key, account, registry and audience (`networks.ts`, `rehearsal.test.ts`). Any other Sepolia key keeps the old behaviour.
2. **The planner defaulted to mainnet.** *Fixed:* `--network mainnet|sepolia` is now required.
3. **The KmsK1Admin class is not declared on Sepolia.** The runbook assumes it is. *Fixed:* the planner adds an A0 row (declare, 4.71 STRK on Sepolia).
4. **The planner crashed once the registry existed.** `starknet_call` calldata was sent as decimals ("felt: expected hex string"), which mainnet never hit because its registry does not exist yet. *Fixed:* calldata is sent as `0x` hex.
5. **Landed A and B showed as estimate errors**, and A2 asked for the same transfer again after funding. *Fixed:* landed UDC deploys show as done, and A2 subtracts the admin's balance.
6. **The C1/C2 estimates are proxies until B lands.** *Fixed:* once the registry exists, the planner estimates C1 and C2 on it from the admin. Run A2 after B.
7. **The secp256k1 `__validate__` cost was unmeasured.** *Measured:* about 18.45M L2 gas (C1: 48.94M validated against 30.50M skip-validate; C2 the same). The 40M allowance stays as headroom.
8. **The confirmation phrase is easy to paste short** (about 70 characters). The first estimate signature received only `SIGN`: it was refused correctly and nothing was signed, but the retry then failed with a generic `OPERATOR_FAILED` because the empty output file was still there. *Fixed:* `OPERATOR_OUTPUT_EXISTS`, plus a one-line hint for it and for `KMS_NOT_APPROVED`.
9. **On Sepolia the estimate phrase did not say ESTIMATE.** *Fixed:* the rehearsal profile types `SIGN SN_SEPOLIA [ESTIMATE] <hash>`, the same shape as mainnet. Legacy Sepolia keeps `SIGN <hash>`.
10. **Reads right after a receipt can disagree.** B0's class answered "not found" while its receipt was `PRE_CONFIRMED`. In the re-run a new class answered "not found" once even after `ACCEPTED_ON_L2`, and the planner once failed with "Block not found" on the head block, because the public RPC sits behind several nodes. *Runbook:* wait for `ACCEPTED_ON_L2` before each "Checks after", and retry a not-found read once before acting on it.
11. **The API governance gate cannot point at a second Sepolia registry.** Sepolia is pinned in code to the hosted registry (`governance.ts`), so `REQUIRE_OFFLINE_REGISTRY_ADMIN=true` refuses the rehearsal registry with `REGISTRY_GOVERNANCE_PIN_MISMATCH`. That is by design, and the code was not changed. The gate's role checks were run through the `SN_MAIN` path instead, with a configured pin.
12. **Wallet metadata can be stale.** Two sncast accounts marked `deployed = true` were not deployed on Sepolia. The planner caught it (`HOLDER_NOT_DEPLOYED`). *Runbook:* read the governance and revoker accounts on chain before C2.
13. **D for a non-mainnet registry needs a source edit.** Only the `mainnet` and `sepolia` features exist, and each pins one registry. The rehearsal replaced the mainnet constant locally and reverted it afterwards. That is acceptable for a rehearsal, but it must never be committed.
14. **D's ×1.5/×2 bounds (255 STRK) exceeded the dev wallet's balance**, even though the estimate was 85 STRK. The dev wallet set explicit bounds (max ≈150 STRK). On mainnet, either fund for the planner's maximum or have the wallet set reviewed bounds.
15. **Browser proving failed for scarb 2.22.0 classes** with the keychain's v1.0.2 prover pin. *Fixed in #84:* the pin is now SNIP-36 v1.1.2, and a live Sepolia recovery on the committed bundle succeeded (see [E1, E2](#e1-e2-proverexecutor-dev-wallet)).

The rehearsal also confirmed the C-01 caveat: Sepolia CI can still reach the Sepolia key, which is why the rehearsal key is not the mainnet one.

## Still to do in the code

- `services/backend/src/services/registry/governance.ts`: add `SN_MAIN → 0x42af5e31…d403` to `CODE_PINS`, and remove the `SN_MAIN_PINNED_REGISTRY_ADDRESS` path and its `REGISTRY_GOVERNANCE_PIN_UNSET` case for mainnet. Update the tests.
- If accounts of the proof class `0x10af…` are to keep signing in to the same keychain, list it in `SN_MAIN_KAMUI_LEGACY_ACCOUNT_CLASS_HASHES` (API and keychain): they are then served for passkeys and guardians and offered the move to the Foundation class (`docs/guide/account-classes.md`), but never created and never proved, since the class is not production.

## Decisions

Numbered, because the code and the other documents cite them. Those without a decision date are described as they stood on 12 December 2026, before the mainnet run.

1. **The dev wallet** that signs A, A2, B0, B, D, E1 and E2. **Decided 12 December 2026 by Adrien: an OpenZeppelin account he controls (sncast account `kamui-deployer`), deployed on mainnet.** It needs about 118 STRK of estimated fees plus the 8 STRK it sends the admin, or about 360 STRK if it must hold every transaction's maximum fee (block 19392774). Each of its mainnet transactions is confirmed by Adrien.
2. **Who holds `REVOKER_ROLE`. Decided 12 December 2026 by Adrien: the governance account (decision 9) holds it, with no separate holder.** He accepted the residual risk: a compromised governance account gets 48 hours of on-chain warning and no on-chain veto (see "What this does not stop" in [Roles](#roles)). C2 is run without `--revoker`. The options that were weighed:
   - a second Cloud KMS key, with its own KmsK1Admin account, separate IAM and a separate operator;
   - a Foundation multisig account (e.g. Argent or Braavos multisig);
   - a hardware-wallet-backed account (Ledger);
   - the governance account of decision 9 (the planner's default when no `--revoker` is given);
   - leaving it with the KMS admin is no longer an option: C2 moves it.

   The holder must be able to act quickly, since revocation has no delay. It must not be the relayer. A holder separate from governance can also cancel a proposed upgrade or key writer on its own; if governance holds the role itself, only governance can. Governance cannot remove a separate holder at once: `remove_revoker` takes 48 hours after `propose_revoker_removal` and waits until no upgrade or key writer is pending (see [Removing a revoker](#removing-a-revoker)). That is a warning, not a veto: a compromised governance account can still remove the revoker and then upgrade, with at least 96 hours of public on-chain notice. So the holder only helps if someone watches the alerts and can act on them, off chain, within that time.
3. **Custody/security review of `kms_admin.cairo`.** It is marked unaudited, and its header says registry roles must not be handed over before such a review. Step B hands over the three roles at construction, so this has to be decided before B. After C2 the account holds `KEY_WRITER_ROLE` only, which narrows what a flaw in it can reach, but not to nothing: it still writes the keys. Related: an upgrade by whoever holds `DEFAULT_ADMIN_ROLE` takes 48 hours and can be cancelled by a revoker (see [Roles](#roles)).
4. **Whether to use the mainnet KMS operator tooling** described in [Signing C1 and C2 with Cloud KMS](#signing-c1-and-c2-with-cloud-kms). The change that adds it (behind `--network mainnet`) has not signed anything on mainnet. It still needs its own review, and the `kms_admin.cairo` review (decision 3) still applies.
5. **Apple's recovery audience.** Initialize with Google only and add Apple later with `add_whitelisted(1, aud)` plus Apple `set_key`s, or include Apple in C1. The operator tooling refuses every Apple audience from the KMS admin until one is pinned in `networks.ts`, so including Apple in C1 needs that pin first.
6. **When to add D3, the override-recovery client.** It can be any time after B, with `add_whitelisted(0, <D3 aud>)` from the governance account (from the KMS admin before C2). It does not have to be in `initialize`. The operator tooling only lets the KMS admin whitelist the pinned Google audience, so in practice D3 is added by the governance account after C2, or after a reviewed change to the pin.
7. **Who writes Google's key rotations on mainnet. Decided 11 December 2026:** automate it. The rotator writes Google's new kids as a key-writer-only signer on its own Cloud KMS key; the contract's `set_key` never overwrites a kid; the watcher checks every key independently; and the manual Cloud KMS key writer (the KMS admin) stays as the backup. Manual signing alone would need an on-call rota: Google's JWKS has a cache max-age of about 6.7 hours, and until a new kid is written, sign-in and recovery fail for tokens signed with it. See [Google key rotation on mainnet](#google-key-rotation-on-mainnet) for the onboarding, the infrastructure it needs and the risk it leaves.
8. **The salts** `'kamui_registry_admin_v1'` and `'jwk_registry_snf_v1'`. Both are proposals. Changing either changes the addresses and needs a rebuild of the class.
9. **The governance account** that takes `DEFAULT_ADMIN_ROLE` in C2: a Foundation multisig (for example 3 of 5) whose signers are not the Cloud KMS operators, deployed and exercised on mainnet before B. It can upgrade the registry and replace the key writer, so it is the registry's root of trust from C2 on. It is not in the constructor, so choosing it does not change any address.
   **Decided 15 December 2026 by Adrien: `0x0023d9f61bfcff1288cfe381431d39253521a3d1c5230c0b30e289798490c391`**, pinned as `MAINNET_PINS.governance`. Read on chain: Argent Multisig 0.2.0 (class `0x7aeca3456816e3b833506d7cc5c1313d371fbdb0ae95ee70af72a4ddbf42594`), threshold 2 of 3 Starknet signers (public keys `0x541993c7…6070`, `0x3600fc52…f63f`, `0x7a8197d1…301d`), external recovery off, no guardian. Deployed in block 19545334 (tx `0x3293a313…90ebd`). The multisig deploy is valid with one signer's signature, so it was then exercised with two: on 15 December 2026 it sent itself 0.02 STRK in a transaction signed by the signers `0x541993c7…` and `0x3600fc52…` (tx `0x3cdf7e12e4ab15e4f791a12e997cfafcacf1d248d22669753bada310b881202`, block 19546214, `SUCCEEDED`). Its nonce then read 2. Adrien confirmed on 15 December 2026 that the three signers are the intended holders and that none of them is a Cloud KMS operator.

## Independent check (10 December 2026, read-only)

A second, read-only pass recomputed the numbers above:
- The counterfactual addresses of the admin, the registry and the executor match, using the public key quoted here (KMS was not read). The registry equals the value in `component.cairo`, and the same formula reproduces Carlos's registry.
- A scarb 2.22.0 rebuild reproduces the class, given this branch's base.
- The calldata argument order and the RSA limbs match the Cairo ABI and the rotator.
- The fee spot checks were B at 0.06555 STRK and C1 at 0.58390 STRK.
- The planner imports no account or signer, allows only read-only RPC methods, and refuses any chain but `SN_MAIN`.

It does not replace the human review below.

## What was not verified

As of 12 December 2026, before the mainnet run; what the run settled has been removed.

- The independent check above predates `KEY_WRITER_ROLE` and the delayed revoker removal: its addresses and class hashes are the earlier ones.
- The rotator in mainnet mode: this repository has no record of a run against mainnet.
- Sepolia's block time (only mainnet's was measured).

---
A human must review this runbook, and each transaction, before anything is signed. Fee figures are read-only estimates, not quotes.
