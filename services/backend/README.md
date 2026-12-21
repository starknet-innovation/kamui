# Kamui backend

The services behind a login: the API authenticates deployments and relays browser-generated proofs; the selected hosted beta uses manual Google registry administration off-server and an independent read-only watcher. Historical automatic rotator code remains for local tooling/tests and is excluded from the lean host. The api also sponsors transactions and keeps the session registry.

It started as upstream's backend (keep-starknet-strange/social-account, MIT). The Kamui changes are listed in `THIRD_PARTY.md`. It has had one audit pass (findings #2, #3 and #4 are fixed here). It serves the hosted keychain on Starknet mainnet since 15 December 2026 (`https://keychain.kamui.page/api`, behind the keychain's proxy; `contracts/docs/mainnet-foundation-registry.md`, "Go-live") and on Sepolia, with no third-party audit; what has not been exercised live or reviewed is listed under "Not done".

## What it does

| Part | What it does |
|---|---|
| `POST /recover` | Disabled on the public API: `410 CLIENT_PROVING_REQUIRED`. |
| `POST /recover/status` | Takes `{ jobId }` and returns a running job, its successful result, or its terminal error. |
| `POST /relay` | Takes a client-generated `jobId` and completed pinned V2 proof, validates recovery bindings, and returns `202 { jobId }`. A durable job journals the paid recovery before broadcast. No JWT or pepper is sent to this route. |
| `POST /deploy/authenticated` | Authenticates the token and device nonce, derives the account and confirms the pepper before a capped paid deployment; returns a polled durable job. No server proving. |
| `POST /deploy` | Legacy unauthenticated deployment is disabled: `410 AUTHENTICATED_DEPLOYMENT_REQUIRED`. |
| `POST /wallet/sponsor` | Funds only exact account-self management calls with a current owner signature, unused nonce and separate durable wallet limits; no app bearer. |
| `POST /recovery/guardian` | The relayer sends one of the guardian recovery calls anyone may send: `initiate` with the guardians' approvals, `finalize` after the seven-day delay, `clear` for an expired one. Funded as `recovery`, one attempt at a time per account, action and recovery nonce (another, paid again, once the chain shows the last one failed; `409 GUARDIAN_RELAY_PENDING` until then); the account verifies the approvals. |
| `POST /sponsor` | The relayer pays for an `execute_from_outside_v2` call on a Kamui account, out of a budget. The default development relayer, or the optional AVNU transport (Sepolia by default; any other chain needs `PAYMASTER_MAINNET=enabled`, see `PAYMASTER.md`). |
| `POST /registry/sessions`, `/list`, `/remove` | The session registry: which sessions an account approved, and for which site. |
| `GET /health/api`, `/health/rotator`, `/live` | Health. `/live` depends on nothing. |
| `GET /metrics` | Prometheus text, on its own port (9464). |
| Prover | Runs only in the keychain browser, not on the backend. |
| Rotator | Copies the issuers' current signing keys into the on-chain registry. |
| Watcher | Checks every key written to the registry against the issuer's published keys, and alerts. Also alerts on every change to the registry's administration: roles, upgrades, recovery audiences. |

Request errors are a non-2xx status with `{ "error": "CODE" }`. Once a recovery job is accepted, its error is returned by the status route as described below.

## The pepper

When `PEPPER_SERVICE_URL` is set and a request would deploy a new account, `/deploy/authenticated` first asks the pepper service for the pepper of the request's token, using the key proof the client sends (`keyProof`), and refuses unless it equals the pepper the client sent. Nothing is deployed before that. The server never proves the token.

- **Only before a deployment.** An account that already exists is not confirmed with the pepper service: its address was derived from that very pepper, and `prove_jwt` checks the identity again on chain. This is what lets a user sign in from a recovery file when the pepper service is unavailable or lost.
- On mainnet the service is mandatory and pepper 0 is always refused, for new and existing accounts. The api does not start on mainnet without `PEPPER_SERVICE_URL`.
- On a testnet without the service, any pepper is accepted, including 0.
- If the pepper service is down, an accepted job that needs a deployment fails with `httpStatus: 502`. It never falls back to accepting the pepper.

Why: the client picks the pepper it sends, and the pepper decides which account address gets deployed. Without the check, anyone holding a valid token could make the relayer deploy accounts for made-up peppers.

## What one request can cost

Every POST route goes through the same wrapper (`src/services/api/app.ts`):

1. **Rate limits**, before the body is read: attempts per minute per client, then for everyone. Defaults: recover 6 / 60, poll 120 / 6000, relay 10 / 120, deploy 6 / 60, sponsor 30 / 600, registry 60 / 1200 (`RATE_LIMITS`). A refusal is `429 RATE_LIMITED`. These bound attempts; the hourly caps and budgets behind them bound spending.
2. **The handler**, which checks everything it can from the request alone before calling anything.
3. **Deadlines** on every outbound call: issuer keys 5 s, pepper service 10 s, each RPC request 30 s (`RPC_TIMEOUT_MS`), health probes 3 s.

The limiter is one interface (`src/limiter.ts`) with an in-process implementation. With more than one api process, implement it over a shared store.

**The client** is the socket's peer unless `TRUSTED_PROXY_HOPS` says how many of our own proxies are in front; then it is that many entries from the right of `X-Forwarded-For`. The keychain's `/api` proxy and any load balancer must append the address they saw, or every user shares one bucket.

On GCP (Cloud Run behind a Google external Application Load Balancer, see `infra/gcp/README.md`) the keychain runs with `KEYCHAIN_TRUST_PROXY=2`: it takes the client from the `<client>,<load balancer ip>` pair the load balancer appends and forwards that address alone, since its own socket peer is Cloud Run's internal proxy. The API's Cloud Run front end then appends the keychain's egress address, so `TRUSTED_PROXY_HOPS=2` selects the client. This depends on Cloud Run appending exactly one entry on the internal hop; confirm it once per deployment with a spoofed `X-Forwarded-For` (the API must not rate-limit on the spoofed value). If the header turns out shorter, the API falls back to its socket peer: every user then shares one bucket, which is a capacity problem, not a spoofing one.

### Deployment authentication (audit finding #3)

The token's issuer, audience, expiry and device-bound nonce are checked before outbound calls. The issuer's keys come from `JwksCache`: at most one fetch per five minutes per issuer, shared concurrent misses, and bounded refreshes for unknown key IDs. Unavailable keys fail closed. A valid token does not bypass pepper confirmation, account-address derivation or deployment caps.

An existing-account browser recovery skips deployment authentication and sends no JWT or pepper to the API. The pepper service still sees the token during normal lookup, unless the user signs in using a locally read recovery file. Client-side proving is not a claim that the token never leaves the browser.

### Recovery job protocol

The SDK generates a random 31-byte `jobId` and sends it with `POST /deploy/authenticated` or `POST /relay`. After admission, the API returns `202 { "jobId": "0x…" }` without waiting for the transaction. Submission work continues if the client disconnects; browser execution/proving is separate and stops if its page closes. Retrying an identical submission with the same ID joins that job; different content with the same ID is `409 JOB_CONFLICT`.

`POST /recover/status` with `{ "jobId": "0x…" }` returns HTTP 200 with one of:

- `{ "status": "running" }` (deployment or relay, with reconciliation metadata when applicable).
- `{ "status": "succeeded", "result": { "address": "0x…", "identity": "0x…", "transaction_hash": "0x…" } }` after the deployment or recovery transaction is accepted successfully.
- `{ "status": "failed", "error": "CODE", "httpStatus": 502 }` (the status number reflects the failure; it is not always 502). Only the code is retained, not upstream error text.

The ID is a bearer capability: generate it with a cryptographic RNG, send it only in POST bodies, and never log or put it in a URL. The status endpoint never accepts an account as a lookup key and needs no login token. Recovery responses use `Cache-Control: no-store`. Polling has its own `poll` rate bucket, default 120 attempts per client / 6000 globally per minute, so polling does not consume submission limits. `kamui_recovery_jobs_total` records accepted, succeeded, failed and capacity-refused jobs without identifiers.

The job store is bounded to 32 active jobs and 1000 retained jobs total. Terminal jobs expire after 30 minutes and are pruned on access. Deployment token authentication happens before a job takes a slot. Relay shape/profile checks precede admission; chain/message checks happen inside the job before a paid send. Per-account locks apply across both operations. Full job storage answers `503 RECOVERY_JOBS_FULL`. Unknown or expired jobs answer `404 RECOVERY_JOB_NOT_FOUND`.

**Single-process durable metadata.** The API supports PostgreSQL for hosted deployments (`STORAGE_BACKEND=postgres`, `DATABASE_URL`) and retains SQLite for local compatibility (`RECOVERY_DB`, default `recovery.sqlite` beside `REGISTRY_DB`). PostgreSQL startup takes an exclusive writer lease shared with the operator tools. Loss of that lease exits the API. Database failure never switches storage engines. See [POSTGRESQL.md](POSTGRESQL.md) for local setup and restore restrictions. It stores a hash of the polling capability and no JWT, pepper, signature, proof or signed transaction. Before broadcasting, it journals the signed transaction's deterministic hash, sender and nonce. A restart checks accepted receipts for that hash; pre-confirmed receipts keep the lock. An interrupted pre-broadcast job needs a fresh sign-in/proof because its inputs are not saved. Browser proving never resumes from this database. Uncertain submissions remain locked and are never automatically re-sent. See [RECOVERY-JOBS.md](RECOVERY-JOBS.md) for the operator runbook, finalized replacement resolution and remaining limits. Run exactly one API process, stop it before operator resolution, and persist the database volume. The SDK never automatically resubmits after polling begins.

This protocol replaces the old synchronous response; deploy the backend and SDK/keychain together.

## Durable hosted funding

PostgreSQL mode now uses [FUNDING.md](FUNDING.md): global/operation/app/account count and fee limits, separate deployment/recovery budgets, conservative pre-send debits and a persisted pause. New databases start paused and the example policy is all zero. Approved app servers need a private credential distinct from the public app identifier. The keychain uses the separately budgeted `/wallet/sponsor` owner-authorized management route; all wallet limits default to zero and no credential is embedded in public pages.

Hosted runtime supports `SECRET_SOURCE=files` for scoped signing-key mounts, `DATABASE_URL_FILE` and optional `PAYMASTER_API_KEY_FILE`; values and files cannot be configured ambiguously. The restore gate blocks startup, POST admission and paid sends when missing/blocked, and guards JWK rotator writes. See [POSTGRESQL.md](POSTGRESQL.md) and [FUNDING.md](FUNDING.md).

## Sponsorship and budgets

`POST /sponsor` takes `{ account, calldata }` as before. A funding policy (`src/services/sponsor/funding.ts`) sets a number of transactions per period, a share of them one account may use, and the most the relayer pays for one transaction.

- The `x-kamui-app-key` header selects an app's budget. Without the header the request uses the shared `anonymous` budget. An unknown key is refused (`403 UNKNOWN_APP_KEY`); it does not fall back to anonymous.
- Budgets come from the JSON file named by `FUNDING_POLICY_FILE` (see [FUNDING.md](FUNDING.md)). In local SQLite mode without a policy file there is only the in-memory anonymous budget: `SPONSORED_PER_HOUR` an hour, 120 by default on testnets and off on mainnet, with a 1 STRK per-transaction ceiling.
- **An app key says who is billed. It is not a secret and protects nobody.** It ships in the app's front end; anyone can copy it and spend that app's budget, up to its limits. Users are protected by the account, which checks the owner or session signature on every sponsored call. Rotate a key by editing the file and restarting.
- Order of work (audit finding #4): attempt limits, parse, class check, reserve a slot in the budget, estimate the fee, refuse above the ceiling (`402 FEE_ABOVE_CEILING`), send with the bounds that were just checked. The slot counts only once the transaction was submitted; every other outcome gives it back. A submitted transaction that later reverts on chain still counts: the relayer paid for it.
- The accounting is the `SponsorLedger` interface, in process today. `reserve` must be atomic in a shared implementation.

### Optional AVNU service

Set `PAYMASTER_URL` (and optionally the server-side `PAYMASTER_API_KEY`) to send the existing signed SNIP-9 payload to a separate unmodified AVNU service. Empty keeps the development relayer. See [PAYMASTER.md](PAYMASTER.md) and `compose.paymaster.yml` for the operator setup, tests and remaining live checks. No AVNU code is linked into Kamui.

In AVNU mode the app fee ceiling is a **local preflight check only**: SNIP-29 does not carry our relayer's signed resource bounds, and AVNU uses a different relayer and estimate. External fee and total spending controls need operator/security review before production. AVNU mode is Sepolia-only until that review and a live run pass. Ambiguous external submissions keep their budget debit and are never retried or sent through the development relayer as a fallback.

## The session registry

The account contract cannot list its sessions, so the keychain records them here to show and revoke them. It is a convenience, not an authority: what a session may do is decided by the chain, and a reader must check each entry against the account.

Every request, including a read, is signed by an owner key over `poseidon('kamui.registry.v2', chainId, account, action, timestamp, nonce, subject, content)` and checked with the account's `is_valid_signature`. `content` is a hash of the whole record for a `put` and 0 otherwise, so a record cannot be changed after it is signed. `nonce` is a random felt, and each signed message is accepted once (`401 REPLAYED`); used messages are kept in the registry's database for the 300 s their timestamp stays valid. Exactly two signature elements are accepted (a session key signs with four), the timestamp must be within 300 s of the server's clock, and the account must be of the Kamui class. The SDK's `sdk/src/registry.ts` is the client.

- Storage uses the selected PostgreSQL backend, or SQLite for local compatibility (`REGISTRY_DB`, default `data/registry.sqlite`, gitignored). At most 50 live entries per account (`409 REGISTRY_FULL`; replacing an entry always works). Expired entries are dropped on every read or write of their account and hourly.
- The journal mode is explicit: `DELETE` by default. Do not use `WAL` on a network volume, and run exactly one api process against a file on one.
- The file says which sites each account connected to. Keep it private. The api logs nothing from the registry that names an account, an origin or a key.

## Rotator and watcher

**Rotator** (audit finding #2). For each issuer key it reads what the registry stores (`get_key`) and compares the key material limb by limb. Events are used only to list the key ids to look at. A missing key is set, a retired one removed, and a key id whose material changed is removed and set again in one transaction. That replacement is a revocation: it cancels every recovery proof in flight and every pending override, for all users, so it happens only when the stored limbs differ and is logged at error level (`key_material_changed`). A node error while reading stops the sync; it is never read as "no key".

**Watcher** (plan decision D8). `bun run service:watcher` keeps watching; `bun run watch:once` makes one pass and exits 0 (all keys in effect verified), 1 (an alert) or 2 (something could not be checked). For each `KeySet` event it fetches the issuer's keys itself, recomputes the modulus hash as `registry.cairo` does, and alerts when the hash differs, the issuer does not publish the key id, or the issuer is unknown. An alert is an error-level log line (`registry_key_alert`) and, when `WATCHER_WEBHOOK_URL` is set, a JSON POST. The rules for historical writes are at the top of `src/services/watcher/key-watcher.ts`. With `WATCHER_STATE_FILE`, `watch:once` reads up to `WATCHER_HEAD_LAG_BLOCKS` (default 10) blocks behind the head and writes that block as the boundary: a public RPC URL balances requests across nodes at slightly different heights, and a read at the exact head can reach a node that does not have it yet.

The watcher holds no key and shares no cache/state with signing tooling, only arithmetic in `src/jwk/modulus.ts`. Its production process also checks every currently published eligible Google key directly against registry storage, including absent keys with no event history; mismatched keys alert at once, missing keys alert once they have been missing for `WATCHER_MISSING_KEY_GRACE_SECONDS` (default 28800, i.e. 8 hours, one JWKS cache cycle plus headroom; `0` for at once; until then a warn-level `registry_key_missing_within_grace` line), and fetch/RPC failures never report healthy. The first sighting of a missing key is kept in memory by `service:watcher` (a restart starts the period again) and in `WATCHER_STATE_FILE` by `watch:once`; `watch:once` without a state file alerts at once. Apple's published keys are checked the same way while the registry holds an Apple key (the last event for some Apple key id is a `KeySet`); a registry that never had Apple keys is not checked for them, because every Apple key would be reported missing for ever. `WATCHER_APPLE_KEYS=on` checks Apple regardless (use it when Apple sign-in is meant to work and an empty Apple key set should alert), and `WATCHER_APPLE_KEYS=off` never does. Run it apart from the rotator, under another identity. The registry on Sepolia today is an older class whose `KeySet` carries no hash; for those writes the watcher hashes the key it reads from the registry's storage.

**What the watcher covers besides keys.** The registry's admin can also grant and revoke roles, replace the contract's code and change which audiences may recover an account. The watcher reports each of these (`src/services/watcher/governance.ts`):

| Change | How it is seen | Alert `reason` |
|---|---|---|
| A role granted or revoked, or a role's admin role changed | `RoleGranted`, `RoleGrantedWithDelay`, `RoleRevoked`, `RoleAdminChanged` events | `ROLE_GRANTED`, `ROLE_GRANTED_WITH_DELAY`, `ROLE_REVOKED`, `ROLE_ADMIN_CHANGED` |
| An upgrade proposed or cancelled (registry class with the 48-hour upgrade delay) | `UpgradeProposed`, `UpgradeCancelled` events | `UPGRADE_PROPOSED` (with the class and `ready_at`, the time from which it can be applied), `UPGRADE_CANCELLED` |
| A key writer proposed or cancelled (same registry class; the grant 48 hours later shows as `ROLE_GRANTED`) | `KeyWriterProposed`, `KeyWriterCancelled` events | `KEY_WRITER_PROPOSED` (with the account and `ready_at`, the time from which it can be granted `KEY_WRITER_ROLE`), `KEY_WRITER_CANCELLED` |
| A revoker's removal proposed or cancelled (same registry class; the removal 48 hours later shows as `ROLE_REVOKED`) | `RevokerRemovalProposed`, `RevokerRemovalCancelled` events | `REVOKER_REMOVAL_PROPOSED` (with the revoker and `ready_at`, the time from which `remove_revoker` can take its `REVOKER_ROLE`), `REVOKER_REMOVAL_CANCELLED` |
| An upgrade | `Upgraded` event, and the class hash read on every pass (`starknet_getClassHashAt`) | `UPGRADED`, `CLASS_HASH_MISMATCH` |
| `initialize` | `Initialized` event | `INITIALIZED` |
| A recovery audience added or removed | `WhitelistAdded`, `WhitelistRemoved` events | `WHITELIST_ADDED`, `WHITELIST_REMOVED` |
| Any other event from the registry, or one of the above with an unexpected shape | read without a key filter | `UNKNOWN_EVENT`, `MALFORMED_EVENT` (raw keys and data are reported) |

Each is an error-level log line (`registry_governance_alert`) with the decoded fields (role and its name, account, sender, class hash, transaction hash, block), goes to `WATCHER_WEBHOOK_URL` with the key alerts, and makes `watch:once` exit 1. They are treated like key alerts, not as notices, because on a production registry every one is a rare, deliberate act that a person should confirm; with a state file the alert repeats on each run until an operator moves the boundary past it (`infra/gcp/README.md`, "Re-baselining"). Roles are named from a small table (`DEFAULT_ADMIN_ROLE`, `REVOKER_ROLE`, `KEY_WRITER_ROLE`); any other role is reported as `UNKNOWN_ROLE` with its value. One unfiltered, paginated event scan per pass supplies both governance and key checks. Each decodes the same history independently. The class hash is checked even when the scan fails. For example, if the key reads fail in the same pass (an upgrade to a class whose `get_key` reverts, for one), the governance alerts are still logged and sent, and likewise a key alert is still sent when a governance read fails; the pass then fails as before (`watcher_poll_failed`, no boundary written). A `watcher_poll_failed` line carries `error` (the error's class) and `code`, one of a fixed set: `RPC_ERROR_<n>` (a JSON-RPC error from the node), `HTTP_<status>` (the JWKS fetch), `RPC_RESPONSE_NOT_JSON` (the RPC answered with an error page), `NETWORK`, `TIMEOUT`, a `WATCHER_…` code from the watcher itself, `UNCLASSIFIED` or `UNKNOWN`. The error's message is never logged, because it can carry the RPC URL and its key.

- **Whitelist events carry hashes, not strings.** The alert gives both hashes and names the issuer. It names the audience (`audience_known: true`) only when its hash matches one listed in `AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID` or `AUTHORIZED_APPLE_RECOVERY_CLIENT_ID` (comma-separated, optional for the watcher); otherwise `audience_known` is false and the audience has to be identified from the transaction's calldata.
- **Class hash.** Set `<CHAIN>_REGISTRY_CLASS_HASH` to the class the registry must have; any other class is an alert on every pass. **On `SN_MAIN` it is required**: the watcher refuses to start without `SN_MAIN_REGISTRY_CLASS_HASH` (`watcher_startup_failed`, `WATCHER_CLASS_HASH_REQUIRED`). On Sepolia and in development it may be unset; the first class hash the watcher reads is then remembered (in `WATCHER_STATE_FILE`, or in memory for the continuous watcher, so until it restarts) and a later change is the alert.
- **A planned upgrade.** Once the upgrade has been confirmed on chain, set `<CHAIN>_REGISTRY_CLASS_HASH` to the new class and redeploy the watcher (changing the variable redeploys the job or restarts the service); until then every pass raises `CLASS_HASH_MISMATCH`, which is the intended state between the upgrade and its confirmation. Without the variable, the continuous watcher would keep raising it until a restart.
- **Only events seen while watching are alerts**, as for keys: after the continuous watcher started, or after the boundary in `WATCHER_STATE_FILE`. Older ones, such as the deployment's own role grants and `initialize`, are logged at info level (`registry_governance_history`).

What is still not watched: a `watch:once` run with no state file lists governance events but cannot alert on them, and with no state file and no `<CHAIN>_REGISTRY_CLASS_HASH` it has no class hash to compare with. The watcher does not read who currently holds each role or which audiences are currently whitelisted (the registry has no view that lists them); it relies on the events. It does not decide whether a change was authorized, only that it happened. A recovery audience is never compared with an expected list: an unexpected one is flagged, not refused.

## Logs and metrics

Logs are one JSON object per line: `{ ts, level, event, ... }` (`src/log.ts`).

- Never logged: tokens, peppers, keys, signatures, proofs, user ids, request bodies, client addresses, origins, app keys, free-form error text (an RPC error quotes the request and the node URL). A failure is logged as a route, a status and an error code.
- **Account addresses are logged** on `/recover`, `/relay`, `/deploy` and `/sponsor`, next to the transaction hash. They are public on chain beside that same transaction, and a stuck recovery cannot be traced without them. They are never logged with a client address, and never by the registry routes, where the request itself (this account uses the keychain, now) is the private part.
- Metrics (`src/metrics.ts`): requests by route and outcome, rate-limit refusals, proofs by result with duration and queue depth, sponsor decisions by budget, failures of the issuer, pepper service, prover and RPC, relayer transactions by kind, registry requests. Labels come from fixed sets and budget names only.
- `/metrics` is served on `METRICS_PORT` (9464), not on the public port. Do not publish that port. With `METRICS_TOKEN` set it is also on the public port behind a bearer token.

## Keys

The relayer and registry-owner keys are read through `SecretSource` (`src/secrets.ts`): the environment (`SECRET_SOURCE=env`) or scoped private files (`SECRET_SOURCE=files`). A managed secret store plugs in by implementing the interface and returning it from `secretSource`. The relayer can instead sign in a Cloud KMS HSM, below; then no relayer key is read at all.

### Relayer signer: Cloud KMS (`RELAYER_SIGNER=gcp-kms`)

| Variable | Value |
| --- | --- |
| `RELAYER_SIGNER` | unset or `key`: today's behaviour, `RELAYER_PRIVATE_KEY` from the secret source. `gcp-kms`: sign with Cloud KMS. Any other value refuses startup. |
| `RELAYER_KMS_KEY_VERSION` | Full key version name, `projects/<p>/locations/<l>/keyRings/<r>/cryptoKeys/<k>/cryptoKeyVersions/<n>`. Key names without a version and `-/latest` are refused. |
| `RELAYER_ADDRESS` | The relayer account. With `gcp-kms` it must be a **deployed** OpenZeppelin `EthAccountUpgradeable` whose public key is the KMS key. |

The relayer account is an OZ Eth-signer account: its constructor takes a secp256k1 public key and it accepts `[r.low, r.high, s.low, s.high]`, a secp256k1 ECDSA signature over the transaction hash. The key is an `EC_SIGN_SECP256K1_SHA256` key with `HSM` protection; it never leaves KMS. Code: `src/kms/`.

At startup (all fail closed, with the log event in brackets) the API:
1. validates `RELAYER_SIGNER` and `RELAYER_KMS_KEY_VERSION` (`relayer_signer_config_invalid`);
2. reads the key version and its public key with the Cloud Run service account's token from the metadata server, and refuses unless the algorithm is `EC_SIGN_SECP256K1_SHA256`, protection `HSM`, state `ENABLED`, the material was generated in KMS (not imported), and the PEM matches `pemCrc32c` (`relayer_kms_key_invalid`; `relayer_kms_unavailable` when KMS cannot be reached);
3. calls `get_public_key` on `RELAYER_ADDRESS` and refuses unless it equals the KMS key (`relayer_kms_public_key_mismatch`). An address with no contract is `relayer_kms_account_not_deployed`; a contract without an Eth-signer `get_public_key` is `relayer_kms_account_not_eth_signer`; an RPC failure after three attempts is `relayer_kms_account_unavailable`. The on-chain key is checked rather than a counterfactual address: an undeployed account cannot pay for anything, and an upgradeable account's key can be rotated with `set_public_key` after deployment. This check needs `RPC_URL` at startup, also when `CHAIN_ID` is set.

Each signature: the transaction hash (computed as starknet.js computes it, including fee-estimation query versions and SNIP-36 proof facts) is sent as `digest.sha256` to `asymmetricSign` with its CRC32C; the response's key name, `verifiedDigestCrc32c` and `signatureCrc32c` are checked, the DER signature is decoded, normalized to low-s, verified locally against the pinned public key and returned as four felts. The signer refuses other senders, other chains, non-V3 versions, typed messages and DECLARE. Fee estimates run with signature validation, so each estimate is also one KMS signing operation.

IAM for the API's service account, on the key: `roles/cloudkms.signerVerifier` (`useToSign`, `viewPublicKey`) and `roles/cloudkms.viewer` (`cryptoKeyVersions.get`, which neither `signerVerifier` nor `publicKeyViewer` grants). Egress to `cloudkms.googleapis.com` and the metadata server.

**Set-up (operator).** The relayer account must be deployed and funded before the API starts with `gcp-kms`; funding is done by the operator, never by this tooling. Operators need `roles/cloudkms.viewer` and `roles/cloudkms.publicKeyViewer` on the key for `describe`, and `roles/cloudkms.signerVerifier` for `deploy` (remove it once the account is deployed). Credentials are your `gcloud auth` login (`--token-source gcloud`, default), application default credentials (`adc`) or a Google Cloud host's metadata server (`metadata`).

```sh
# Public key, OZ EthAccount constructor calldata and counterfactual address. No RPC, no signing.
bun run relayer:kms describe --key-version projects/<p>/locations/<l>/keyRings/<r>/cryptoKeys/<k>/cryptoKeyVersions/<n>
# Fund the printed address with STRK, then, with RPC_URL set (Sepolia only unless --allow-mainnet):
bun run relayer:kms deploy --key-version ...          # estimates and prints the maximum fee; sends nothing
bun run relayer:kms deploy --key-version ... --yes    # signs DEPLOY_ACCOUNT with KMS and sends it
```

Defaults: `--class-hash 0x000b5bcc16b8b0d86c24996e22206f6071bb8d7307837a02720f0ce2fa1b3d7c`, OpenZeppelin Contracts for Cairo v3.0.0 `EthAccountUpgradeable` (cairo 2.13.1), declared on Sepolia and mainnet; `--salt 0x6b616d75692d72656c61796572`, the short string `kamui-relayer`. `deploy` refuses an undeclared class, an unfunded address, and any chain other than Sepolia (mainnet only with `--allow-mainnet`); an already deployed address is reported and left alone. Then set `RELAYER_ADDRESS` to the printed address with `RELAYER_SIGNER=gcp-kms`.

## Run

Use the pinned Bun 1.4.4 binary described in the repository handoff. Docker is optional for the backend services; it is not needed for proving.

```sh
bun install
cp .env.example .env.local   # fill in the secrets; deployments.env (committed) holds public addresses only
bun run service:api
bun run service:rotator
bun run service:watcher
```

`deployments.env` holds the Sepolia registry, prover executor and account class. On mainnet the class, its registry and its executor come from `packages/shared/src/class-registry.ts` and the operator's environment (`infra/gcp/README.md`); the API refuses to start with settings that disagree with that table. The browser RPC must serve the fixed-block state and storage proofs (`starknet_getStorageProof`) the Wasm executor needs, for blocks about 100 behind the tip, not only the newest block: in the S1 spike `api.zan.top` public Sepolia did, `starknet-sepolia-rpc.publicnode.com` did not ([`spikes/s1/README.md`](https://github.com/starknet-innovation/kamui/blob/c0c664394f70989050479a94a7456f82116c6bbc/spikes/s1/README.md), archived).

In development, `CHAIN_ID` (for example `SN_SEPOLIA`) lets services resolve their configured chain before background RPC confirmation. The selected hosted API additionally requires its read-only offline-admin startup check to succeed, so it will not start or read its signer while those registry views are unavailable.

The scripts under `src/scripts/` build the contracts with `scarb`. Put the pinned version first on `PATH` as described in `../../contracts/README.md`.

## Test

```sh
bun test
```

Backend regression tests use fakes for the chain, the issuers, the prover, the paymaster and the relayer. Recovery tests cover disconnected clients, idempotent submissions, bounded retention, polling retries and sanitized failures. Regression tests for the audit findings: `src/services/rotator/sync.test.ts` (#2), `src/jwk/jwks-cache.test.ts` and `src/services/recovery/recover.test.ts` (#3), `src/services/recovery/sponsor.test.ts` and `src/services/api/app.test.ts` (#4). The pepper and registry tests use the SDK's own client code, so both sides of each protocol are checked together.

## PostgreSQL setup

[POSTGRESQL.md](POSTGRESQL.md) covers configuration, local setup and restore requirements. Switching to PostgreSQL does not import the existing SQLite files. Keep those files for local use or recovery. PostgreSQL integration tests use a disposable database selected through `KAMUI_TEST_POSTGRES_URL`.

## Not done

- **Live runs.** This code ran on Sepolia on 2026-11-12 ([`spikes/s1/results/RESULTS.md`](https://github.com/starknet-innovation/kamui/blob/c0c664394f70989050479a94a7456f82116c6bbc/spikes/s1/results/RESULTS.md) (archived), run 8): a deployment with the pepper confirmed, two proofs, sponsored session and owner calls, the session registry, and a recovery sign-in to an existing account without the pepper check. The rotator set the new registry's keys. Not exercised live: the budgets' refusals, the fee ceiling, the registry's replay refusal and the watcher against the new registry.
- **Google-only live run 10:** revoke-all, removal of a stale device and recovery-file sign-in with pepper stopped passed on Sepolia; see [`spikes/s1/results/run-10-device-session-recovery.md`](https://github.com/starknet-innovation/kamui/blob/c0c664394f70989050479a94a7456f82116c6bbc/spikes/s1/results/run-10-device-session-recovery.md) (archived).
- **One api process is assumed.** The HTTP attempt limiter and issuer cache remain in process. PostgreSQL job locks and funding counters are durable, but one relayer key still means one nonce; the enforced writer lease does not make this a multi-replica service or fence an already-prepared Starknet send.
- **Recovery jobs and AVNU ran live** on Sepolia on 2026-11-12 (run 9): recovery after a dropped submission response, AVNU owner/session calls, scope/replay refusals and a budget refusal after a lost success response. No mainnet claim follows from this.
- **Recovery metadata is durable; proof work is not.** Results and transaction intents survive restart on a retained database volume. Interrupted proving needs a fresh sign-in, unknown transaction intents stay locked, and reloading a keychain page does not resume polling. PostgreSQL paid-attempt count/fee budgets survive restarts; generic HTTP rate limits remain in memory. SQLite development retains its historical memory ledger.
- **The registry's replay check is per database.** It is enforced in the selected database, including PostgreSQL and explicit SQLite imports. Restoring stale history requires the external host fence and conservative reconciliation.
- **Budgets:** PostgreSQL now enforces both counts and worst-case fee totals per period; no per-app usage UI is implemented. AVNU actual fees remain external to signed local bounds. Hosted funding thresholds/app approval and the owner-authorized wallet route still need security review; only the bounded run-12 local test policy is authorized.
- **Keys:** hosted processes support scoped private file mounts, while development may use environment values. Neither is a non-extractable Stark-curve signer; host compromise, custody and role isolation need security review.
- **Client-side V2 acceptance.** The pinned Wasm integration passed an existing-account Google recovery on Sepolia in run 11. Hosted-origin, first-deployment, broader browser/resource and cloud restore acceptance remain pending. See [CLIENT_PROVING.md](../../keychain/CLIENT_PROVING.md) for browser/resources/assets and remaining acceptance.
- **Override recovery with a pepper** has not been exercised.

## Off-server registry administration

Set `ROTATOR_URL` empty for manual-mode health when no unattended rotator is running. The `REQUIRE_OFFLINE_REGISTRY_ADMIN=true` gate checks actual/configured chain, the pinned registry and absence of both registry roles on the API relayer before reading that signer file. The current shared test relayer must complete the operator's unsigned grant/confirm/renounce/verify workflow first. This does not prove new-controller custody or continuous role absence.

## Live PostgreSQL regression — run 12

[Run 12](https://github.com/starknet-innovation/kamui/blob/c0c664394f70989050479a94a7456f82116c6bbc/spikes/s1/results/run-12-postgres-regression.md) passed wallet-authorized session approval/revoke-all, approved-app Ping and Google browser-proof recovery on Sepolia using an isolated persistent PostgreSQL database. Pause and cap refusals survived API/database restarts; an accepted recovery with an unfinished journal row reconciled after restart. Four paid attempts cost 2.116362690347488448 test STRK; final local funding is paused and the test account has five owners. Original SQLite configuration was retained. This used the existing local test relayer with no unattended rotator, not AVNU or the hosted off-server-controller setup; registry role handoff and AWS acceptance remain pending.
