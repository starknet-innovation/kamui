# Kamui on Google Cloud

The GCP hosting is defined in **starknet-innovation/kamui-offchain** (Terraform): Cloud Run, Cloud SQL, Secret Manager, Artifact Registry, Cloud KMS, a global external HTTPS load balancer with Cloud Armor, and Cloudflare DNS records. Nothing here creates infrastructure. This page is the contract between this repository's code and that Terraform: the images it deploys and the environment each service reads. Region `europe-west1`; one Terraform root per network (sepolia, mainnet), resource names carry the network suffix. **The API and keychain start on mainnet with reduced scope**: sign-in with an existing passkey and guardian recovery work; Google and Apple sign-in (browser proving) is supported in code but stays off until a production KamuiAccount class, with its registry and prover executor, is added to `class-registry.ts`. See "Mainnet: what works and what is missing" before applying a mainnet root with services enabled.

The AWS lean EC2 package (`infra/aws/lean/`) has been retired in favor of this GCP hosting.

## Images

`.github/workflows/images.yml` builds and pushes `keychain`, `backend` and `pepper` to `GCP_ARTIFACT_REGISTRY` on **every push to `main`** (and on a manual run with `push: true` and `registry: gcp`), and prints each pushed digest in the job summary. Pull requests only build. The tag is exactly `<GCP_ARTIFACT_REGISTRY>/<image>:ci-<first 12 hex characters of the commit>`, e.g. `…/kamui-ci/backend:ci-0123456789ab`; the deploy pipeline in kamui-offchain looks for that tag, copies the images into the immutable release repository (`…/kamui`) and deploys by digest (`…@sha256:…`). A commit has a complete set only when its run's `gcp-images` job succeeded: that job fails if any of the three builds or pushes failed, so a partial set is a failed run. `kamui-ci` has mutable tags and a 90-day cleanup policy, so a rerun of the same commit replaces its tags. The base image is not taken from a moving tag at build time: each Dockerfile names it as a build argument (`BUN_IMAGE`) defaulting to a version tag, the workflow resolves that tag once to its index digest and single `linux/amd64` manifest digest, builds `FROM <repository>@<amd64 digest>`, and writes the tag, both base digests, the built image id and the pushed digest to the job summary. Keep that summary with the deployment record: it is what a rerun of the same commit is compared with. Repository variables: `GCP_WIF_PROVIDER` (`projects/456997778730/locations/global/workloadIdentityPools/github/providers/github-actions`), `GCP_IMAGE_PUSH_SA` (`image-push@kamui-offchain.iam.gserviceaccount.com`), `GCP_ARTIFACT_REGISTRY` (`europe-west1-docker.pkg.dev/kamui-offchain/kamui-ci`). The push jobs run in the GitHub environment `gcp-image-push`, the only one the workload identity provider accepts. Because the push on `main` is automatic, that environment must have **no required reviewers**; its deployment branch policy must allow **`main` only**, which is what keeps any other branch from getting the token (a manual run with `registry: gcp` therefore works only from `main`). No postgres or caddy image: Cloud SQL and the load balancer replace them.

## Pepper: Cloud Run service `kamui-pepper-<net>` (project `kamui-pepper`)

| Variable | Value |
|---|---|
| `PEPPER_KEY_SOURCE` | `gcp-kms` |
| `GCP_KMS_KEY_VERSION` | Full version name, `projects/kamui-pepper/locations/europe-west1/keyRings/kamui-pepper-<net>/cryptoKeys/pepper/cryptoKeyVersions/1`. Anything shorter is refused. |
| `PEPPER_KEY_CHECK` | 16 hex characters, mandatory. Computed once with the image's `--print-key-check` under an identity allowed to `macSign`. |
| `PEPPER_KEY_VERSION` | `1` |
| `GOOGLE_AUDIENCES`, `APPLE_AUDIENCES` | OAuth client ids, comma separated (Apple optional). |
| `ALLOWED_ORIGINS` | `https://<keychain host>` |
| `TRUST_PROXY` | `2`, for the load-balancer path only (it appends `<client>,<lb ip>`); `true` would rate-limit every client as the load balancer. See "Ingress" below. |
| `PORT` | Set by Cloud Run; the service listens on it. |
| `GCP_KMS_ALLOW_SOFTWARE_KEY` | Unset in sepolia and mainnet. `true` accepts a SOFTWARE key, development projects only. |

**Ingress.** Like the keychain, the pepper service must run with ingress `internal-and-cloud-load-balancing` (kamui-offchain's `modules/pepper` sets it), so its public `run.app` URL refuses internet callers. `TRUST_PROXY=2` is only correct on the load-balancer path: a caller reaching `run.app` directly gets one entry appended by Cloud Run, so its own forged `X-Forwarded-For` value would be second from the right and choose its rate-limit bucket. With ingress restricted, the only direct callers left are inside the project's VPC (the keychain and API do not call the pepper service through `run.app`; they use `https://<pepper host>`); do not add VPC workloads that call the pepper `run.app` URL, and do not widen ingress to `all`. If a direct path is ever needed, give it its own service with `TRUST_PROXY=true`.

Key: purpose `MAC`, algorithm `HMAC_SHA256`, protection `HSM`, generated by Cloud KMS. The service refuses any other key, a version that is not `ENABLED`, or a key check mismatch, before serving. Service account on the key: `roles/cloudkms.signerVerifier` and `roles/cloudkms.viewer`. Token from the metadata server. See `services/pepper/README.md`.

## Backend API: Cloud Run service `kamui-api-<net>` (project `kamui-offchain`)

One instance (min = max = 1), CPU always allocated, ingress `internal`, reached only by the keychain over Direct VPC egress. One instance does not serialize revision rollouts: follow "API rollouts and recovery" below for every new revision.

| Variable | Value |
|---|---|
| `PORT`, `HOST` | `3000`, `0.0.0.0` |
| `METRICS_PORT` | `0` (Cloud Run exposes one port; the metrics listener is off) |
| `SECRET_SOURCE` | `env` |
| `RELAYER_PRIVATE_KEY`, `DATABASE_URL`, `PAYMASTER_API_KEY`, `RPC_URL`, `RPC_FALLBACK_URL` (optional) | Secret Manager, injected as env. `DATABASE_URL=postgres://kamui:<pw>@<PSC endpoint ip>:5432/kamui?sslmode=require`. |
| `DATABASE_CA_FILE` | `/etc/kamui/db-ca/server-ca.pem`: the Cloud SQL instance's server CA certificate(s), PEM, mounted read-only. Required on GCP; see "Cloud SQL TLS". |
| `FUNDING_POLICY_FILE` | `/etc/kamui/funding/funding-policy.json` (Secret Manager volume) |
| `RESTORE_GATE_FILE` | `/gate/restore-gate.json` (GCS bucket `kamui-restore-gate-<net>` mounted read-only at `/gate`) |
| `CHAIN_ID` | `SN_SEPOLIA` or `SN_MAIN` |
| `RELAYER_ADDRESS`, `KAMUI_ACCOUNT_CLASS_HASH`, `<CHAIN>_REGISTRY_ADDRESS` | Public chain values. Mainnet class: `0x10af11fa59a86e922eb295d89e70b49f98ef23a5afdab11ba0fa25b0e6152d0` (also the image's `SN_MAIN_KAMUI_ACCOUNT_CLASS_HASH` default). The mainnet registry is not decided and has no default. |
| `AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID`, `AUTHORIZED_APPLE_RECOVERY_CLIENT_ID` (optional) | OAuth client ids |
| `PEPPER_SERVICE_URL` | `https://<pepper host>` |
| `REQUIRE_OFFLINE_REGISTRY_ADMIN` | `true`. The gate (`services/backend/src/services/registry/governance.ts`) selects the pinned registry by `CHAIN_ID`: on Sepolia the code pin `PINNED_SEPOLIA_REGISTRY`; on mainnet, which has no code pin yet, `SN_MAIN_PINNED_REGISTRY_ADDRESS`. `<CHAIN>_REGISTRY_ADDRESS` must equal the pin, the node must report `CHAIN_ID`, and the relayer must hold neither role on the pinned registry; otherwise startup fails. Any other chain fails. |
| `SN_MAIN_PINNED_REGISTRY_ADDRESS` | Mainnet only, required with the gate on: the production mainnet registry, set to the same value as `SN_MAIN_REGISTRY_ADDRESS` once it is decided. Unset: `REGISTRY_GOVERNANCE_PIN_UNSET`. Both values are operator settings, so on mainnet the gate checks the relayer's roles, not the registry's identity, until the registry is pinned in code. Never Carlos's test registry `0x1c3441b8…f8237`. Leave unset on Sepolia (a different value there fails with `REGISTRY_GOVERNANCE_PIN_MISMATCH`). |
| `TRUSTED_PROXY_HOPS` | `2` (see "Client addresses") |
| `PAYMASTER_URL` | AVNU hosted endpoint. On mainnet, either leave it unset (no AVNU sponsorship) or also set `PAYMASTER_MAINNET=enabled`, an operator decision taken after the external spending controls in `services/backend/FUNDING.md`; `paymasterFromEnvironment` refuses a mainnet `PAYMASTER_URL` without it, and any value other than `enabled`. |
| `ROTATOR_URL` | empty |

Notes checked against the code:

- **Cloud SQL TLS.** `sslmode=require` alone encrypts but accepts any server certificate, so something on the path to the database could impersonate it and take the password and the replay/funding state. With `DATABASE_CA_FILE` set, every PostgreSQL connection the backend opens (the API's writer lease, and the operator scripts `restore-control`, `spending-control`, `reconcile-recovery`, which all go through `acquirePostgresWriterLock`) verifies the server's certificate chain against that CA and refuses anything else (libpq `verify-ca`). The host name is not checked: the API reaches Cloud SQL through a Private Service Connect endpoint IP that the server certificate does not name. The explicit CA overrides any `sslmode` in the URL, and a server that offers no TLS is refused. Tested with Bun 1.4.4 (the image's version, on macOS and inside the linux/amd64 image) against PostgreSQL 16 whose certificate came from a test CA for another host name: right CA connects; another CA, a self-signed server and a plaintext-only server are refused (`services/backend/src/storage/postgres.test.ts`, with `KAMUI_TEST_POSTGRES_TLS_URL`, `KAMUI_TEST_POSTGRES_CA_FILE`, `KAMUI_TEST_POSTGRES_OTHER_CA_FILE`). The file may hold several certificates: during a Cloud SQL server CA rotation mount both the current and the upcoming CA. Residual: any certificate issued by that CA is accepted, so with a CA shared between instances another instance could stand in; the per-instance CA (Cloud SQL's default) avoids that. A malformed or unreadable file stops startup (`DATABASE_CA_FILE_INVALID`, `DATABASE_CA_FILE_UNREADABLE`).
- **Durability.** The writer lease requires `fsync` and `full_page_writes` on, which Cloud SQL does not let you turn off.
- **Restore gate on GCS FUSE.** The gate is read with `lstat` (regular file, not a symlink, at most 4096 bytes) and `readFile`. Cloud Storage FUSE shows an object as a regular file with its size, and as a symlink only if the object carries gcsfuse's symlink metadata, which `gcloud storage cp` does not set. A missing or malformed object fails closed (503). The gate is read on each admission; FUSE metadata caching can delay a change written by an operator by up to the mount's cache TTL (60 s by default), so wait that long after flipping the gate before relying on it.

## API rollouts and recovery

The PostgreSQL writer lease (`services/backend/POSTGRESQL.md`, "Exactly one API or operator writer") makes a second API fail with `POSTGRES_WRITER_ALREADY_RUNNING`, but it does not fence a Starknet send the old process has already prepared. Cloud Run starts a new revision's instance before it stops the old one, and min = max = 1 does not change that. So no new API revision may start while the old process can still run. For every API image or configuration change:

1. **Stop the old API.** Bring the service to zero instances with Cloud Run manual scaling (service-level instance count 0; in Terraform `scaling { scaling_mode = "MANUAL", manual_instance_count = 0 }` on `google_cloud_run_v2_service`) and wait until the service reports no running instance. Confirm on a Sepolia deployment that count 0 is accepted by your provider/gcloud version (`gcloud run services update --scaling` documents a positive integer) before relying on this step.
2. **Confirm the process exited.** In Cloud SQL Studio (or any session as `kamui`), `SELECT pid, backend_start FROM pg_stat_activity WHERE application_name = 'kamui-writer-lease';` must return no row. A row that stays after Cloud Run reports zero instances is a session the server has not noticed is dead: only after confirming no API instance exists, end it with `SELECT pg_terminate_backend(<pid>);`.
3. **Pause funding.** Run the operator job: `gcloud run jobs execute kamui-operator-<net> --region europe-west1 --wait --args=src/scripts/spending-control.ts,--api-stopped,pause`. It takes the writer lease itself, so it also fails if step 2 missed a writer. (It cannot run earlier: the running API holds the lease.)
4. **Deploy** the new revision (Terraform apply with the new image digest) while the service is still at zero instances, then scale back to one.
5. **Verify** health and reads, then resume paid work as `services/backend/FUNDING.md` describes (stop the API again, `spending-control.ts --api-stopped resume`, start one API).

The same applies after a failure: if the API lost its writer lease (`postgres_writer_lease_lost`), failed to start, or an instance was replaced unexpectedly, scale to zero and complete steps 1 to 3 before letting any API start again, and reconcile uncertain recovery intents (`reconcile-recovery.ts`) as `services/backend/RECOVERY-JOBS.md` describes. Never run two API revisions at once, and never split traffic between revisions.

## Watcher: Cloud Run job `kamui-watcher-<net>`

Backend image, command `bun run src/services/watcher/key-watcher.ts --once`, triggered every 5 minutes by Cloud Scheduler. Job parallelism 1, task timeout under the schedule interval.

| Variable | Value |
|---|---|
| `RPC_URL` | Secret |
| `CHAIN_ID` | `SN_SEPOLIA` or `SN_MAIN` (the watcher itself is chain-agnostic) |
| `<CHAIN>_REGISTRY_ADDRESS`, `<CHAIN>_REGISTRY_BLOCK` | The registry the watcher checks and its deployment block. The image carries Sepolia defaults in `services/backend/deployments.env`; set both explicitly for mainnet and for any new registry. |
| `WATCHER_WEBHOOK_URL` | Secret, optional |
| `<CHAIN>_REGISTRY_CLASS_HASH` | The class hash the registry must have; any other is an alert (`CLASS_HASH_MISMATCH`). **Required on mainnet** (`SN_MAIN_REGISTRY_CLASS_HASH`): the job fails at startup without it (`WATCHER_CLASS_HASH_REQUIRED`). Optional on Sepolia: unset, the class hash recorded in the state file by the first successful run is the reference. A planned upgrade means updating this variable, which redeploys the job. |
| `WATCHER_APPLE_KEYS` | Optional: `auto` (default), `on` or `off`. Whether every key Apple publishes must be in the registry. `auto` checks only while the registry holds an Apple key. |
| `WATCHER_MISSING_KEY_GRACE_SECONDS` | Optional, default `28800` (8 h: one Google JWKS cache cycle, about 6.7 h, is the rotator's normal lag). How long a published key may be missing from the registry before it is an alert (`REGISTRY_KEY_MISSING`, with `missing_since` and `missing_for_seconds`); until then a warn-level `registry_key_missing_within_grace` line. `0` alerts at once. A wrong modulus always alerts at once. The first sighting is kept in the state file. |
| `AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID`, `AUTHORIZED_APPLE_RECOVERY_CLIENT_ID` | Optional, comma-separated. Lets a recovery-audience alert name the audience instead of giving only its hash. |
| `WATCHER_STATE_FILE` | `/state/watcher-state.json`. GCS bucket `kamui-watcher-state-<net>` mounted **read-write** at `/state` (mount options `uid=1000`, `gid=1000`: the image runs as `bun`). |

**Durable boundary.** Without `WATCHER_STATE_FILE`, each `--once` run judges every removed or replaced write as history, so a bad key set and removed between two runs is only logged as `registry_key_unverifiable`. With it, the file holds `{"version":4,"missing_keys":[],"chain":…,"registry_address":…,"last_checked_block":N,"last_checked_block_hash":"0x…","registry_class_hash":"0x…"}`. A run reads the head block and its hash first, reads events up to it (and, for a `KeySet` without a hash, reads the key from storage as of that block, not latest), and holds every write after `N` to the live rule (any mismatch is an alert, even if already removed), exactly like the continuous watcher. Only a run that exits `0` writes the head and its hash as the new boundary; a run with an alert or something unchecked leaves it, so the next run raises the same alert again. To clear an alert after investigation, re-baseline (below) at the reported block. First run (no file): history rules, then the file is written. A malformed file, or one for another chain or registry address, exits `1` (`watcher_state_refused`); a node behind the stored block exits `2`. A `version 1` file (no hash, written before this check existed) is accepted once with a `watcher_boundary_unverified` warning. The watcher reads versions 1 through 4 and always writes version 4. The next successful run upgrades an older file in place. Versions 1 and 2 have no class hash to compare against.

**Missing keys.** Version 4 records first sightings in `"missing_keys":[{"iss":…,"kid":…,"first_seen":"<ISO 8601>"}]`. The list is empty when all keys are present. A nonzero result can update this list on a version 3 or 4 checkpoint while retaining the boundary, block hash and class hash, so an unrelated open alert cannot restart the grace period. Before rolling back to a version 3 image, drop `missing_keys` and set `version` to 3. This restarts the grace period, as does re-baselining with an empty list.

**Registry administration.** The same job alerts on every event of the registry other than key writes that lands after the boundary: role grants and revocations, a changed role admin, `UpgradeProposed`, `UpgradeCancelled`, `Upgraded`, `KeyWriterProposed`, `KeyWriterCancelled`, `RevokerRemovalProposed`, `RevokerRemovalCancelled`, `Initialized`, recovery audiences added or removed, and events it does not know (`registry_governance_alert`, exit `1`). It also reads the registry's class hash as of the head and compares it with `<CHAIN>_REGISTRY_CLASS_HASH`, or with `registry_class_hash` in the state file when that variable is unset. `services/backend/README.md` ("What the watcher covers besides keys") lists the alerts and what is not covered. These are deliberate acts, so each one needs an operator: confirm it against the planned change, then re-baseline at its block. After a planned upgrade also set `<CHAIN>_REGISTRY_CLASS_HASH` to the new class and redeploy the job (on Sepolia without the variable, put the new class in the file's `registry_class_hash`).

**Re-baseline after every planned governance step, the same day.** A planned event fails the job exactly like an unplanned one, and the job keeps failing until the boundary moves past it. While it fails, an alert on job failure is already firing, so a second, unplanned event during that time does not page again through that alert. Do not leave the job red: after each planned role grant or renounce, `initialize`, audience change, `UpgradeProposed`, `UpgradeCancelled` and `Upgraded`, confirm the event is the planned one, re-baseline at its block, run the job by hand and check exit `0`. The mainnet runbook lists the steps (`contracts/docs/mainnet-foundation-registry.md`, "Re-baseline the watcher after each step").

**Page on each governance alert, not only on job failure.** Job failure is one signal for any number of alerts. A second pair of alert policies matches the log lines themselves, so each new event notifies on its own even while the job is already failing: `resource.type="cloud_run_job" AND resource.labels.job_name="<watcher job>" AND jsonPayload.event="registry_governance_alert"`, and the same with `registry_key_alert`. Do not add a severity clause: the watcher's lines carry `level` inside the JSON and no severity field. A failing run logs every alert still open on each execution, so expect a repeat per run until the re-baseline; a log-match policy notifies at most once per 5 minutes and opens at most 20 incidents a day. The watcher also posts every open alert to `WATCHER_WEBHOOK_URL` on each run, which is best effort. The policies are in kamui-offchain's Terraform (`modules/monitoring`, `watcher_alert`, starknet-innovation/kamui-offchain#14).

Before checking anything, a run with a state file also refuses two situations, exit `1` and no change to the file:
- `watcher_boundary_reorged`: the node's block at `N` no longer has the stored hash (a reorganization replaced it, so writes judged as history may not be the ones on chain now), or the node cannot return that block.
- `watcher_from_block_after_boundary`: `<CHAIN>_REGISTRY_BLOCK` is greater than `N + 1`, which would skip unchecked blocks yet advance the boundary past them. Lower the setting, or re-baseline deliberately.

**Re-baselining** (after a reorg alert, or to clear an investigated alert): decide which block `B` is trustworthy from your own review (for a reorg, the last block before the fork; for an old alert, the reported block), then either delete `watcher-state.json` from `kamui-watcher-state-<net>` (the next run uses history rules over the whole registry and writes a fresh boundary), or write `{"version":4,"missing_keys":[],"chain":"<CHAIN>","registry_address":"<address>","last_checked_block":B,"last_checked_block_hash":"<hash of B>","registry_class_hash":"<class hash>"}` with `starknet_getBlockWithTxHashes` `{"block_number":B}` as the source of the block hash and `starknet_getClassHashAt` for the registry at block `B` as the source of the class hash (check it is the class you expect). Every write after `B` is then held to the live rule. Run the job once by hand and check it exits `0`.

The file is written to a temporary object unique to each write (`watcher-state.json.<pid>.<uuid>.tmp`), fsynced, then renamed over the target, so overlapping executions never share a temporary file; the temporary file is removed if the write or rename fails. On Cloud Storage FUSE the temporary object is uploaded on close and the rename replaces the target object, so a reader sees the old or the new boundary, never a partial one; a temporary object left by a killed run is ignored and can be deleted. The job's service account needs `roles/storage.objectUser` on that bucket (create, read, delete for the rename).

**Chain check.** With `CHAIN_ID` set, `--once` waits up to 30 s for the node to confirm it before checking anything: exit `2` if it cannot (`watcher_chain_unconfirmed`), `1` if the node is on another chain (`wrong_chain`).

Exit codes: `0` every key in effect verified, `1` at least one alert or a startup failure, `2` something could not be checked (an issuer or the RPC unavailable). Any non-zero code fails the job execution, which is what the Cloud Monitoring alert should watch.

## Rotator on Sepolia: Cloud Run job `kamui-rotator-sepolia`

Writes Google's new keys to the hosted Sepolia registry `0x7cb870e5…e8a2` without a person, in the key-writer mode built for mainnet (`services/backend/src/services/rotator/mainnet.ts`): its own Cloud KMS key, an account that holds `KEY_WRITER_ROLE` and nothing else, `set_key(Google, kid, modulus)` only for a kid the registry lacks, never `remove_key` or an overwrite. Every call is checked before it is estimated, signed and sent; class and roles are checked again before each transaction; the fee is capped per transaction. Running it on Sepolia is also the first live run of the mainnet rotator code.

Backend image, command `bun run src/services/rotator/jwk-rotator.ts --once`, triggered every 30 minutes by Cloud Scheduler. Job parallelism 1, task timeout under the schedule interval. A run exits `1` when the sync failed (an RPC, KMS or Google error, a refused call, a fee above the cap), so the job-failure alert covers it. The API keeps `ROTATOR_URL` empty: a job serves no `/health`.

| Variable | Value |
|---|---|
| `CHAIN_ID` | `SN_SEPOLIA`, set explicitly |
| `RPC_URL` | Secret |
| `ROTATOR_KMS_KEY_VERSION` | Full key-version name of the rotator's own key. Setting it is what selects the key-writer mode on Sepolia. |
| `ROTATOR_ACCOUNT_ADDRESS` | The rotator's KmsK1Admin account for that key |
| `ROTATOR_REGISTRY_ADDRESS` | `0x7cb870e570a286ecea871866723ad148693273c1227cacff1cc213415e2e8a2` (pinned in code; any other value is refused) |
| `ROTATOR_REGISTRY_CLASS_HASH` | `0x265e85231091ca3f339a5b6a2257b867f145f6768739a3e2881f969b34d558` (pinned; must also be the class on chain) |
| `ROTATOR_REGISTRY_BLOCK` | `19487744` |
| `ROTATOR_MAX_FEE_FRI` | Optional, default 3 STRK, at most 5 STRK |
| `OWNER_PRIVATE_KEY` | Must be unset (`ROTATOR_MAINNET_PRIVATE_KEY_FORBIDDEN`) |

**Key and identity.** A Cloud KMS key `EC_SIGN_SECP256K1_SHA256`, protection `HSM`, generated in KMS, in its own key ring (for example `kamui-rotator-sepolia`), not the registry-admin ring. Only the job's service account gets `roles/cloudkms.signerVerifier` and `roles/cloudkms.viewer` on that key; nobody else signs with it. No CI identity gets either role.

**Onboarding, in order:**
1. Create the key and the service account (above).
2. Derive the account: `bun run infra/aws/registry-admin/gcp-admin-key.ts describe --key-version <version> --class-hash 0x2c3d6c69e68e4e6410ee4f321b9d012506e4dc52d8d26183dc3968c2dec9aa0 --salt <salt>`, with the KmsK1Admin class and a salt of its own as a hex felt (for example `0x6b616d75695f726f7461746f725f7631`, the short string `'kamui_rotator_v1'`), so the account is not the registry admin's.
3. Deploy that account through the UDC (`unique = false`, the class, salt and constructor calldata from step 2) from any funded Sepolia account, and send it STRK for fees (10 STRK covers months of `set_key`; one is about 0.65 STRK).
4. The registry admin (on Sepolia the `deployer` stand-in for governance) calls `propose_key_writer(<rotator account>)`. The registry holds one pending key writer at a time, so this waits until a pending proposal is granted or cancelled. The watcher alerts `KEY_WRITER_PROPOSED`: confirm it and re-baseline.
5. After 48 hours, the admin calls `grant_key_writer()`. Confirm the watcher alert and re-baseline.
6. Check on chain: `has_role(KEY_WRITER_ROLE, rotator) == 1`, and `0` for `DEFAULT_ADMIN_ROLE` and `REVOKER_ROLE`.
7. Create the job and its schedule, run it once by hand and check it exits `0`. The startup checks repeat step 6 and refuse to sign otherwise.

**Alerts:** job execution failed; every `AsymmetricSign` on the rotator key (each one should match a `set_key`, which happens only when Google publishes a new kid); IAM changes on the key; the account's STRK balance below 2 STRK, from a log-based metric on the line each sync cycle writes: `jsonPayload.event="rotator_balance"`, field `jsonPayload.balance_fri` (a decimal string, in fri; `chain` and `account` alongside). A balance it cannot read logs `rotator_balance_unavailable` at warn and does not fail the run. The watcher stays the independent check: a key Google does not publish is an alert at once, and a key still missing after `WATCHER_MISSING_KEY_GRACE_SECONDS` means the rotator did not write it.

**Taking it out of service:** the admin calls `revoke_role(KEY_WRITER_ROLE, <rotator account>)`, which is immediate, and disables the schedule. The manual key writers (the KMS admin, and `sepolia-master` once granted) still write by hand.

## Keychain: Cloud Run service `kamui-keychain-<net>` (project `kamui-offchain`)

Public only through the load balancer (ingress `internal-and-cloud-load-balancing`), Direct VPC egress to reach the internal API. On mainnet the keychain offers sign-in with an existing passkey and guardian recovery, and also Google and Apple sign-in once the configured class is marked production in `class-registry.ts` (see "Mainnet: what works and what is missing").

| Variable | Value |
|---|---|
| `CHAIN_ID` | **Required** (`NODE_ENV=production` refuses to start without it): `SN_SEPOLIA` or `SN_MAIN`. Set `SN_SEPOLIA` on the Sepolia keychain too. **Rollout dependency:** a Sepolia keychain that runs this image without `CHAIN_ID` fails to start, so apply `CHAIN_ID=SN_SEPOLIA` in kamui-offchain before rolling the image out (it is applied on the Sepolia keychain as of 10 December 2026). Selects the chain profile in `keychain/server-config.ts` (`chainProfile`); any other value fails startup. The keychain then checks in the background that `PUBLIC_RPC_URL` and, if set, `PUBLIC_RPC_FALLBACK_URL` each report the same chain, retrying while one is unreachable, and exits (`wrong_chain`, naming the setting) if either does not. It serves while a node is unconfirmed: a keychain whose egress cannot reach the public nodes (no Cloud NAT on the VPC) keeps working, since only the browser talks to them. Chain values (`KAMUI_ACCOUNT_CLASS_HASH`, registry) are read from the generic name, then the chain-prefixed environment name (`SN_MAIN_KAMUI_ACCOUNT_CLASS_HASH`, …). |
| `KEYCHAIN_PUBLIC_ORIGIN` | `https://<keychain host>` (mainnet: `https://keychain.kamui.page`) |
| `API_URL` | The API's `run.app` URL |
| `KEYCHAIN_TRUST_PROXY` | `2` (see "Client addresses"). Not `true`. |
| `GOOGLE_CLIENT_ID`, `APPLE_CLIENT_ID` (optional) | OAuth client ids. Required wherever browser proving is on (Sepolia; mainnet once the executor and registry are set); otherwise optional and unused. |
| `PUBLIC_RPC_URL`, `PUBLIC_RPC_FALLBACK_URL` (optional) | Public HTTPS RPC URLs, no credentials |
| `KAMUI_ACCOUNT_CLASS_HASH`, `PROVER_EXECUTOR_ADDRESS`, `JWK_REGISTRY_ADDRESS` | Public chain values. On mainnet the class decides the rest: `class-registry.ts` (one table, identical in `keychain/` and `services/backend/src/`) maps each mainnet class to the registry compiled into it and, for a production class, its ProverExecutor. Browser proving turns on only for a class marked production. `PROVER_EXECUTOR_ADDRESS` and `JWK_REGISTRY_ADDRESS` are optional there, and if set must name the table's values or startup fails (`CLASS_EXECUTOR_MISMATCH`, `CLASS_REGISTRY_MISMATCH`). Today only the proof class `0x10af…` (test registry, not production) is in the table, so proving stays off. |
| `PEPPER_URL` | `https://<pepper host>` |
| `PORT` | Set by Cloud Run (the image's default is 5173); `HOST=0.0.0.0` and `NODE_ENV=production` are baked into the image. |

## Client addresses

Rate limits are keyed by client address, taken from `X-Forwarded-For` counted from the right.

1. The load balancer appends `<client>,<lb ip>` to whatever the client sent.
2. The keychain (`KEYCHAIN_TRUST_PROXY=2`) takes the second entry from the right, the client, and forwards it alone to the API. Its own socket peer is Cloud Run's internal proxy and is not forwarded.
3. The API's Cloud Run front end appends the keychain's egress address, so the API sees `<client>,<keychain egress>`; `TRUSTED_PROXY_HOPS=2` selects the client.
4. The pepper service behind its own load balancer: `TRUST_PROXY=2`.

These hop counts hold for the load-balancer path only. Keychain and pepper must keep ingress `internal-and-cloud-load-balancing` (the API `internal`): a direct `run.app` request adds one entry instead of two, and the caller's forged value would then be counted as the client.

Steps 2 to 4 assume Cloud Run adds no entry behind a serverless NEG and exactly one on the internal `run.app` hop (Google documents the load balancer's two entries; the Cloud Run behaviour is from observation, not documentation). Check it after the first deployment: send a request with a spoofed `X-Forwarded-For` and confirm that the rate limits do not follow the spoofed value. If the header is shorter than expected, each service falls back to its socket peer: all users then share one bucket, which limits capacity but cannot be spoofed.

## Mainnet: what works and what is missing

With `CHAIN_ID=SN_MAIN` the API and keychain start and offer sign-in with an existing passkey owner and guardian recovery (once signed in, the account page also manages owners, sessions and guardians). The keychain has no sign-in path for a wallet owner itself: `StoredOwner` and `signingFor` cover device keys and passkeys only. Google and Apple sign-in, browser recovery and Google sign-up are supported in code on mainnet, and turn on once the configured class has a production entry in `class-registry.ts` (its registry and executor). No class is production yet, so today they are off: the keychain does not prove, and the API refuses `/relay` and `/deploy/authenticated` with `PROOF_PROFILE_UNAVAILABLE`.

**Until then the hosted mainnet keychain cannot onboard anyone.** It cannot create a new account, and it cannot add a new device to an existing account, unless that account already has a passkey registered for this keychain's origin (`keychain.kamui.page`) or guardians already set up (guardian recovery then takes seven days). A passkey can only be registered for the origin after signing in there, so on a fresh deployment every account reaches it only through guardians, or through a passkey added for that origin some other way. The page says so where Google and Apple sign-in would be. Browser proving is the planned first-time entry path.

**There is no production mainnet configuration yet, even for passkey and guardian mode.** On `SN_MAIN` the API starts only with a class in `class-registry.ts`, and the only class there is the proof class `0x10af…`, which requires `SN_MAIN_REGISTRY_ADDRESS` (and, with `REQUIRE_OFFLINE_REGISTRY_ADMIN=true`, `SN_MAIN_PINNED_REGISTRY_ADDRESS`) to name Carlos's test registry, which must never be pinned. So a production mainnet API and keychain wait for the Foundation class and registry (runbook in kamui PR 71, `contracts/docs/mainnet-foundation-registry.md`) to be declared, deployed and added to the table. Until then `CHAIN_ID=SN_MAIN` is for test deployments only.

Done in the code:

- **Proof profile.** The proof's OS config hash is the only chain-dependent part of the pinned V2 profile (the program hash `0x1c7be322…` and the proof header are the prover build's, the same on both networks). Sepolia `0x57ed4d5e…dc57` and mainnet `0x5b3bc83b3a47231aa5f15e73309ef7e09e087bd4ace767656fe5d713f6e2d7a` are both Blake2s over `['StarknetOsConfig4', chain id, STRK fee token]`, the formula of `OsChainInfo::compute_virtual_os_config_hash` in starkware-libs/sequencer (`crates/starknet_api/src/core.rs`, V4 from Starknet 0.14.3; mainnet ran 0.14.4 when this was checked). `sdk/test/client-proving.test.ts` recomputes both; the formula reproduces the Sepolia pin that the prover produced. `sdk/src/client-proving.ts` (`v2ConfigFor`) and `relay.ts` (`V2_CONFIG_BY_CHAIN`) accept only the configured chain's hash: a Sepolia proof is refused on mainnet and the other way round (`BAD_PROOF_FACTS`). The API has no separate switch: with `CHAIN_ID=SN_MAIN` it relays any well-formed mainnet proof. It only pays after the free fee estimate passes, and that needs a proof the account accepts on chain (a real executor run against the class's own registry), so until the executor and registry exist nothing it is sent can land.
- **Keychain proving.** `keychain/src/proving.ts`: mainnet chain info (STRK `0x04718f5a…938d`, ETH `0x049d3657…4dc7`; both answer `symbol()` STRK and ETH on mainnet) and the pinned transport's mainnet endpoints (`mainnet.nodes.starknet.org`, ZAN fallback; the same list as `keychain/prover/anchored-rpc.mjs`, which a test checks). Nothing else in the vendored prover modules is Sepolia-only.
- **Class, registry and executor bound in code.** `class-registry.ts` maps each mainnet KamuiAccount class to the registry compiled into it and, for a production class, its ProverExecutor (today only the proof class `0x10af…` → test registry, not production). The keychain's `chainProfile` turns browser proving on only for a production class, proves against that class's registry and executor, and refuses to start if `JWK_REGISTRY_ADDRESS` or `PROVER_EXECUTOR_ADDRESS` names another one. The API refuses to start on `SN_MAIN` if the configured class is not in the table (`class_registry_unknown`) or if `SN_MAIN_REGISTRY_ADDRESS` or `SN_MAIN_PINNED_REGISTRY_ADDRESS` names another registry than the class trusts (`class_registry_mismatch`, naming the setting). It relays and pays for proofs (`/relay`, `/deploy/authenticated`) only for a production class, otherwise `PROOF_PROFILE_UNAVAILABLE`. So a Foundation registry set while the class is still `0x10af…` fails at startup, and the test registry's class is never paid for.
- **Keychain gate.** No environment default can turn mainnet proving on (`deployments.env` cannot). Then the mainnet prover nodes join the connect allow-list, the pinned prover assets are required, and `GOOGLE_CLIENT_ID` is required. Otherwise the page offers passkey sign-in and guardian recovery only.
- **Proof age.** The account accepts a proof whose base block is at most `PROOF_VALIDITY_BLOCKS = 1000` blocks old. Mainnet and Sepolia both run at about 1.7 s per block (1.67 and 1.70 s over the last 10,000 blocks when checked), so the window is about 28 minutes on both: the same margin as Sepolia over the keychain's 20-minute proving timeout and the relay's 10-block minimum age. No contract change.
- **Registry governance gate.** `services/backend/src/services/registry/governance.ts`: the pin is selected by the configured chain (`pinnedRegistryFor`). Sepolia keeps its code pin; mainnet reads `SN_MAIN_PINNED_REGISTRY_ADDRESS`, which must equal `SN_MAIN_REGISTRY_ADDRESS` (unset: `REGISTRY_GOVERNANCE_PIN_UNSET`). **Until the production registry is pinned in code, the mainnet gate verifies the relayer's roles, not the registry's identity.** Never pin Carlos's test registry `0x1c3441b8…f8237`: production has its own Foundation-owned registry (decided 10 December 2026, item 1 below).
- **Paymaster.** `services/backend/src/services/sponsor/paymaster.ts`: a mainnet `PAYMASTER_URL` needs `PAYMASTER_MAINNET=enabled`. Without `PAYMASTER_URL` there is no AVNU sponsorship.
- **Public values.** `services/backend/deployments.env` carries the mainnet verifier classes but no account class (it must match the registry). The mainnet registry, its block, the pin and the executor are deliberately not there.

Remaining before Google and Apple sign-in on mainnet (none of it is code in this repository):

1. **The JWK registry and a matching class.** A KamuiAccount class has its registry compiled in (`contracts/src/social/component.cairo`, `JWK_REGISTRY_ADDRESS`, feature `mainnet`); a proof is only valid against that registry. Decided 10 December 2026: production mainnet gets a Foundation-owned JwkRegistry (owner: a KMS admin account) loaded with Google's (and Apple's) keys, and a new KamuiAccount class compiled for it. Carlos's registry `0x1c3441b8…f8237` and class `0x10af…` stay proof artifacts. Add the new class to `class-registry.ts` (both copies) with `production: true` and its `executor`, then set `KAMUI_ACCOUNT_CLASS_HASH`, `JWK_REGISTRY_ADDRESS` (optional), `SN_MAIN_REGISTRY_ADDRESS`, `SN_MAIN_PINNED_REGISTRY_ADDRESS` (until the pin is in code) and `SN_MAIN_REGISTRY_BLOCK` (watcher) to the new class and registry.
2. **A prover executor on mainnet.** `contracts/src/social/prover_executor.cairo` has no chain assert and can be declared and deployed as is. Set `PROVER_EXECUTOR_ADDRESS` to it.
3. **An acceptance run**: one Google sign-in on mainnet with the pinned Wasm prover (memory, `starknet_getStorageProof` availability on both mainnet nodes, which answered when checked), relayed and landed, before the keychain is opened to users. It also confirms the config hash end to end.
4. **`/deploy/authenticated` on mainnet** (Google sign-up deploys an account): give it a reviewed budget before enabling, or none.
5. **The mainnet watcher** needs `SN_MAIN_REGISTRY_ADDRESS`, `SN_MAIN_REGISTRY_BLOCK` and `SN_MAIN_REGISTRY_CLASS_HASH` set explicitly once the registry is decided.

The pepper service and the watcher are chain-agnostic.

## Registry admin

Operators only, off-server: a Cloud KMS `EC_SIGN_SECP256K1_SHA256` HSM key, `registry-admin` in key ring `kamui-registry-admin-<net>`, usable by an operators group and no service account. Nothing in the services reads it.
