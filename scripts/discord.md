# Discord sign-in on an experimental Sepolia class

The [Discord build](../contracts/Scarb.toml) adds direct verification alongside the existing Google and Apple paths. Its registry and account have new class hashes. Existing accounts keep their original code, address and registry. Discord creates a separate identity. Signing in with the same email at another issuer does not link accounts.

The isolated registry is live on Sepolia. The hosted keychain does not offer Discord.

## Verification path

1. The [SDK](../sdk/src/login.ts) requests only `openid` using [Discord's authorization code flow](https://docs.discord.com/developers/topics/oauth2) with S256 PKCE. The keychain removes the query and consumes the tab's attempt before exchanging the code. It checks the response issuer and state, then checks the token issuer, audience and device nonce. No client secret is needed.
2. The [pepper service](../services/pepper/src/jwt.ts) and [deployment API](../services/backend/src/jwk/verification.ts) verify the original RS256 signing input against Discord's published keys. Discord's `aud` must be exactly `["1584919464749703261"]`. If present, `azp` must be the same application ID. The single string enters account identity and address derivation. Google and Apple still require string audiences.
3. For a new device, the [keychain](../keychain/src/proving.ts) reads the modulus from the pinned registry at the proof's base block and builds the RSA-4096 witness in memory. The [Cairo verifier](../contracts/src/jwt/discord.cairo) checks the original signed bytes with SHA-256 and PKCS#1 v1.5, using exponent 65537. It checks 17 reductions, with 48 little-endian 96-bit limbs per integer. The [social component](../contracts/src/social/component.cairo) checks expiry, nonce, recovery time and identity as usual. The contract still trusts the registry's key writers and governance. No service reissues a token for Discord.
4. The registry stores both halves of a key atomically. Removal increments the shared revocation counter. The [Sepolia rotator](../services/backend/src/services/rotator/jwk-rotator.ts) and [watcher](../services/backend/src/services/watcher/verification.ts) compare all 48 limbs. A malformed, empty or duplicate Discord key set stops the refresh. Hosted KMS writer mode remains Google-only.

## Reproduce the checks

From the repository root with the pinned tools, run

```sh
bun install --frozen-lockfile
bun scripts/discord.ts
bun test scripts/discord.test.ts
(cd contracts && scarb build --no-default-features --features discord && bun scripts/check-discord.ts && snforge test --no-default-features --features discord)
(cd keychain && bun scripts/prover-assets.ts && KAMUI_TEST_DISCORD=1 bun run test --project=chrome --retries=0)
```

The public check compares [Discord's keys](https://discord.com/api/oauth2/keys) with the two key formats. The contract test uses a synthetic signed token made with [the fixture generator](../contracts/scripts/discord-fixture.ts) and the same witness builder as the browser. Chrome runs the real keychain with fake external services and prover. It checks first sign-in and adds a second owner from the recovery file with the pepper service offline.

For the live issuer test, register `http://127.0.0.1:48136/callback` for the application in the [Discord developer portal](https://discord.com/developers/applications). Run `DISCORD_CLIENT_ID=1584919464749703261 bun scripts/discord.ts` and open [the loopback listener](http://127.0.0.1:48136/) within five minutes. Keep the callback URL private. The listener consumes one matching response and never requests a pepper or submits a transaction.

The live SDK exchange returned a signed device nonce and exactly one matching application ID, with no `azp`. The two service verifiers ran locally against that same token. It had 3600 seconds remaining, compact JSON and no nested fields apart from the audience. No live token is kept in the fixtures.

## Deployment boundaries

[Profile pins](../packages/shared/src/discord.ts) are for an isolated Sepolia deployment. The [build check](../contracts/scripts/check-discord.ts) computes the registry address with the local Sepolia relayer as administrator, UDC unique=false and salt `kamui_discord_v1`.

| Component | Additional setting |
| --- | --- |
| Keychain | `DISCORD_CLIENT_ID=1584919464749703261` |
| Backend | `AUTHORIZED_DISCORD_RECOVERY_CLIENT_ID=1584919464749703261` |
| Pepper | `DISCORD_AUDIENCES=1584919464749703261` |

The keychain and API require the pinned current account class and registry on SN_SEPOLIA. Existing Google settings still apply. The actual keychain needs its own registered `<origin>/callback`. Suppress callback query strings in access logs. Keep the issuer disabled until the new registry and classes are deployed, the appropriate roles and issuer keys are installed, and a real browser proof has been measured and accepted for both first deployment and recovery. No mainnet profile or KMS delegation is included.

## Isolated Sepolia deployment, 23 December 2026

The relayer controls this registry. The initial deployment seeded only the Discord key. A later benchmark added one Google signing key. Rotation is manual for this test. The registry read matched all 48 limbs of the live signing key.

- [Declare JwkRegistry](https://sepolia.voyager.online/tx/0x8e3268e75aee54951a958a899e96e38c71a0d6c3f522a396f5307d785cda5f) in block 20063657
- [Declare KamuiAccount](https://sepolia.voyager.online/tx/0x6172871980290c812d554e3acb056124077b4205b9af09cfbe3682eab052b95) in block 20063686
- [Deploy registry](https://sepolia.voyager.online/tx/0xe226afb0b46dd9a2a7b47084e888d79ccda0545c806e4569143b1b69feba3) in block 20063694
- [Set Discord key](https://sepolia.voyager.online/tx/0x2468379927b6f4caaa292113c2cd7726afaa6d96d0ab0971eb8723c3c0694ce) in block 20063703

### Live browser results

A local keychain, API and pepper service used the isolated Sepolia profile above with real Discord authorization and the v2.0.0 prover. The account deployed with zero owners. Starknet accepted the first proof and the account gained one owner. After downloading the recovery file and signing out, the test stopped the pepper service and used the file with a fresh Discord authorization in the same browser. Starknet accepted the second proof. The same account then had two distinct owners and a changed owner anchor.

| Run | Execution | Recursive proving | Combined worker time | Proof bytes | Sampled peak renderer RSS |
| --- | ---: | ---: | ---: | ---: | ---: |
| First owner | 70.565 s | 125.330 s | 196.125 s | 276556 | 4.84 GiB |
| Recovery | 70.693 s | 134.973 s | 205.899 s | 277291 | 4.97 GiB |

Each row is one successful run in the macOS in-app Chromium browser. Combined time sums both worker reports including initialization. It excludes OAuth, account deployment, retries and relay confirmation. The prover reported 4.59 GiB of Wasm linear memory and 3.98 GiB peak requested Rust allocations in both runs. The execution worker reported 0.40 GiB and 0.25 GiB respectively. Renderer RSS was sampled about twice a second during browser work and includes page overhead.

The test used a temporary keychain copy with the registered loopback origin, numeric worker metrics and a base block six blocks behind the RPC head. The initial attempt failed in the worker. A retry returned block not found when reading the latest block by hash. Both measured runs used the same older block for all reads within each proof. The [Sepolia keychain](../keychain/src/proof-block.ts) now selects a buffered block and retries transient lookup failures before starting the Worker.


### Same-machine Google comparison

The [benchmark setup transaction](https://sepolia.voyager.online/tx/0x776c0fcf7fb621d030cd4ed0e89aa6a987686263d5eb7ee6bdd1496bf3b4862) added the Google key matching the login and deployed a test account in Sepolia block 20069451. The registry read matched all 24 Google limbs and all 48 Discord limbs. Both accounts used the same class, registry, executor and v2.0.0 prover. The Google account had no owners and the Discord account had two.

To repeat, use a Sepolia keychain with the profile above and `KAMUI_MEASURE_PROOF=1`. Each issuer needs a registered callback, an existing account and its current signing key in the registry. In a signed-out browser, select **Measure with Google** or **Measure with Discord**. Record the numeric results under **Proof measured**. The SDK checks the proof facts locally and stops before relay. Use the same browser build and alternate the order of the two issuers. Measure renderer RSS separately.

On 23 December 2026 the in-app Chromium 159 browser ran four real proofs sequentially on macOS, Apple M3 Max, 36 GiB. The local keychain used an isolated vault, the registered loopback callback for each issuer and a numeric measurement hook. Both pairs used the six-block offset. The second pair also used the final transport timeout and retry handling. The browser displayed **Proof measured** four times. No proof was relayed and neither owner count changed.

| Run in order | Execution (s) | Recursive proving (s) | Wall (s) | Sampled peak renderer RSS (GiB) |
| --- | ---: | ---: | ---: | ---: |
| Discord 1 | 71.608 | 136.663 | 209.015 | 4.880 |
| Google 1 | 39.828 | 121.048 | 161.581 | 5.146 |
| Google 2 | 39.610 | 118.638 | 158.954 | 4.826 |
| Discord 2 | 70.330 | 139.589 | 210.674 | 5.083 |

Wall time starts after authorization, pepper lookup and account setup. It includes proof preparation and local checks up to the submission boundary. The renderer was sampled roughly every half second during browser work. Across two runs per issuer, mean peak requested Rust allocations in the prover were 3.439 GiB for Google and 3.977 GiB for Discord. Prover Wasm linear memory averaged 4.588 and 4.608 GiB respectively. These measurements overlap and should not be added.

Discord took 49.6 s longer on average. Of that difference, 30.6 s came from the combined state acquisition, execution and witness stage, and 18.3 s from recursive proving. Network timing, token contents and account state can all vary. This small sample does not isolate RSA arithmetic.
