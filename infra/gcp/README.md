# Kamui on Google Cloud

The GCP hosting is defined in **starknet-innovation/kamui-offchain** (Terraform): Cloud Run, Cloud SQL, Secret Manager, Artifact Registry, Cloud KMS, a global external HTTPS load balancer with Cloud Armor, and Cloudflare DNS records. Nothing here creates infrastructure. This page is the contract between this repository's code and that Terraform: the images it deploys and the environment each service reads. Region `europe-west1`; one Terraform root per network (sepolia, mainnet), resource names carry the network suffix. **The API and keychain start on mainnet with reduced scope**: sign-in with an existing passkey or with a Starknet wallet that owns the account works, and a signed-in device can add wallet co-owners; Google and Apple sign-in (browser proving) do not. See "Mainnet: what works and what is missing" before applying a mainnet root with services enabled.

The AWS lean hosting (`infra/aws/`) is unchanged and keeps working with the same images.

## Images

`.github/workflows/images.yml` builds and pushes `keychain`, `backend` and `pepper` to `GCP_ARTIFACT_REGISTRY` on **every push to `main`** (and on a manual run with `push: true` and `registry: gcp`), and prints each pushed digest in the job summary. Pull requests only build. The tag is exactly `<GCP_ARTIFACT_REGISTRY>/<image>:ci-<first 12 hex characters of the commit>`, e.g. `…/kamui-ci/backend:ci-0123456789ab`; the deploy pipeline in kamui-offchain looks for that tag, copies the images into the immutable release repository (`…/kamui`) and deploys by digest (`…@sha256:…`). A commit has a complete set only when its run's `gcp-images` job succeeded: that job fails if any of the three builds or pushes failed (or the postgres build, which shares the matrix), so a partial set is a failed run. `kamui-ci` has mutable tags and a 90-day cleanup policy, so a rerun of the same commit replaces its tags. The base image is not taken from a moving tag at build time: each Dockerfile names it as a build argument (`BUN_IMAGE`, `POSTGRES_IMAGE`) defaulting to a version tag, the workflow resolves that tag once to its index digest and single `linux/amd64` manifest digest, builds `FROM <repository>@<amd64 digest>` (the same pin `infra/aws/lean/install/release.py` applies), and writes the tag, both base digests, the built image id and the pushed digest to the job summary. Keep that summary with the deployment record: it is what a rerun of the same commit is compared with. Repository variables: `GCP_WIF_PROVIDER` (`projects/456997778730/locations/global/workloadIdentityPools/github/providers/github-actions`), `GCP_IMAGE_PUSH_SA` (`image-push@kamui-offchain.iam.gserviceaccount.com`), `GCP_ARTIFACT_REGISTRY` (`europe-west1-docker.pkg.dev/kamui-offchain/kamui-ci`). The push jobs run in the GitHub environment `gcp-image-push`, the only one the workload identity provider accepts. Because the push on `main` is automatic, that environment must have **no required reviewers**; its deployment branch policy must allow **`main` only**, which is what keeps any other branch from getting the token (a manual run with `registry: gcp` therefore works only from `main`). No postgres or caddy image: Cloud SQL and the load balancer replace them.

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
| `RELAYER_ADDRESS`, `KAMUI_ACCOUNT_CLASS_HASH`, `<CHAIN>_REGISTRY_ADDRESS` | Public chain values. **The class and the registry must match:** a KamuiAccount class has its JWK registry compiled in (`contracts/src/social/component.cairo`, `JWK_REGISTRY_ADDRESS`), and `SN_MAIN_REGISTRY_ADDRESS` and its pin must equal it, or the gate and the watcher check one registry while accounts trust another. There is no mainnet default for either. The declared mainnet-proof class `0x10af11fa…52d0` binds the test registry `0x1c3441b8…f8237` and is a proof artifact only; production waits for a new class compiled for the Foundation's own registry. |
| `AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID`, `AUTHORIZED_APPLE_RECOVERY_CLIENT_ID` (optional) | OAuth client ids |
| `PEPPER_SERVICE_URL` | `https://<pepper host>` |
| `REQUIRE_OFFLINE_REGISTRY_ADMIN` | `true`. The gate (`services/backend/src/services/registry/governance.ts`) selects the pinned registry by `CHAIN_ID`: on Sepolia the code pin `PINNED_SEPOLIA_REGISTRY`; on mainnet, which has no code pin yet, `SN_MAIN_PINNED_REGISTRY_ADDRESS`. `<CHAIN>_REGISTRY_ADDRESS` must equal the pin, the node must report `CHAIN_ID`, and the relayer must hold neither role on the pinned registry; otherwise startup fails. Any other chain fails. |
| `SN_MAIN_PINNED_REGISTRY_ADDRESS` | Mainnet only, required with the gate on: the production mainnet registry, set to the same value as `SN_MAIN_REGISTRY_ADDRESS` once it is decided. Unset: `REGISTRY_GOVERNANCE_PIN_UNSET`. Both values are operator settings, so on mainnet the gate checks the relayer's roles, not the registry's identity, until the registry is pinned in code. Never Carlos's test registry `0x1c3441b8…f8237`: production mainnet gets its own Foundation-owned registry and a KamuiAccount class compiled for it (decided 10 December 2026); `0x1c3441b8…f8237` and class `0x10af…` stay proof artifacts. Leave unset on Sepolia (a different value there fails with `REGISTRY_GOVERNANCE_PIN_MISMATCH`). |
| `TRUSTED_PROXY_HOPS` | `2` (see "Client addresses") |
| `PAYMASTER_URL` | AVNU hosted endpoint. On mainnet, either leave it unset (no AVNU sponsorship) or also set `PAYMASTER_MAINNET=enabled`, an operator decision taken after the external spending controls in `services/backend/FUNDING.md`; `paymasterFromEnvironment` refuses a mainnet `PAYMASTER_URL` without it, and any value other than `enabled`. |
| `ROTATOR_URL` | empty |

Notes checked against the code:

- **Cloud SQL TLS.** `sslmode=require` alone encrypts but accepts any server certificate, so something on the path to the database could impersonate it and take the password and the replay/funding state. With `DATABASE_CA_FILE` set, every PostgreSQL connection the backend opens (the API's writer lease, and the operator scripts `restore-control`, `spending-control`, `migrate-postgres`, `reconcile-recovery`, which all go through `acquirePostgresWriterLock`) verifies the server's certificate chain against that CA and refuses anything else (libpq `verify-ca`). The host name is not checked: the API reaches Cloud SQL through a Private Service Connect endpoint IP that the server certificate does not name. The explicit CA overrides any `sslmode` in the URL, and a server that offers no TLS is refused. Tested with Bun 1.4.4 (the image's version, on macOS and inside the linux/amd64 image) against PostgreSQL 16 whose certificate came from a test CA for another host name: right CA connects; another CA, a self-signed server and a plaintext-only server are refused (`services/backend/src/storage/postgres.test.ts`, with `KAMUI_TEST_POSTGRES_TLS_URL`, `KAMUI_TEST_POSTGRES_CA_FILE`, `KAMUI_TEST_POSTGRES_OTHER_CA_FILE`). The file may hold several certificates: during a Cloud SQL server CA rotation mount both the current and the upcoming CA. Residual: any certificate issued by that CA is accepted, so with a CA shared between instances another instance could stand in; the per-instance CA (Cloud SQL's default) avoids that. A malformed or unreadable file stops startup (`DATABASE_CA_FILE_INVALID`, `DATABASE_CA_FILE_UNREADABLE`).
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
| `WATCHER_STATE_FILE` | `/state/watcher-state.json`. GCS bucket `kamui-watcher-state-<net>` mounted **read-write** at `/state` (mount options `uid=1000`, `gid=1000`: the image runs as `bun`). |

**Durable boundary.** Without `WATCHER_STATE_FILE`, each `--once` run judges every removed or replaced write as history, so a bad key set and removed between two runs is only logged as `registry_key_unverifiable`. With it, the file holds `{"version":2,"chain":…,"registry_address":…,"last_checked_block":N,"last_checked_block_hash":"0x…"}`. A run reads the head block and its hash first, reads events up to it (and, for a `KeySet` without a hash, reads the key from storage as of that block, not latest), and holds every write after `N` to the live rule (any mismatch is an alert, even if already removed), exactly like the continuous watcher. Only a run that exits `0` writes the head and its hash as the new boundary; a run with an alert or something unchecked leaves it, so the next run raises the same alert again. To clear an alert after investigation, re-baseline (below) at the reported block. First run (no file): history rules, then the file is written. A malformed file, or one for another chain or registry address, exits `1` (`watcher_state_refused`); a node behind the stored block exits `2`. A `version 1` file (no hash, written before this check existed) is accepted once with a `watcher_boundary_unverified` warning and rewritten as version 2 by the next successful run.

Before checking anything, a run with a state file also refuses two situations, exit `1` and no change to the file:
- `watcher_boundary_reorged`: the node's block at `N` no longer has the stored hash (a reorganization replaced it, so writes judged as history may not be the ones on chain now), or the node cannot return that block.
- `watcher_from_block_after_boundary`: `<CHAIN>_REGISTRY_BLOCK` is greater than `N + 1`, which would skip unchecked blocks yet advance the boundary past them. Lower the setting, or re-baseline deliberately.

**Re-baselining** (after a reorg alert, or to clear an investigated alert): decide which block `B` is trustworthy from your own review (for a reorg, the last block before the fork; for an old alert, the reported block), then either delete `watcher-state.json` from `kamui-watcher-state-<net>` (the next run uses history rules over the whole registry and writes a fresh boundary), or write `{"version":2,"chain":"<CHAIN>","registry_address":"<address>","last_checked_block":B,"last_checked_block_hash":"<hash of B>"}` with `starknet_getBlockWithTxHashes` `{"block_number":B}` as the source of the hash. Every write after `B` is then held to the live rule. Run the job once by hand and check it exits `0`.

The file is written to a temporary object unique to each write (`watcher-state.json.<pid>.<uuid>.tmp`), fsynced, then renamed over the target, so overlapping executions never share a temporary file; the temporary file is removed if the write or rename fails. On Cloud Storage FUSE the temporary object is uploaded on close and the rename replaces the target object, so a reader sees the old or the new boundary, never a partial one; a temporary object left by a killed run is ignored and can be deleted. The job's service account needs `roles/storage.objectUser` on that bucket (create, read, delete for the rename).

**Chain check.** With `CHAIN_ID` set, `--once` waits up to 30 s for the node to confirm it before checking anything: exit `2` if it cannot (`watcher_chain_unconfirmed`), `1` if the node is on another chain (`wrong_chain`).

Exit codes: `0` every key in effect verified, `1` at least one alert or a startup failure, `2` something could not be checked (an issuer or the RPC unavailable). Any non-zero code fails the job execution, which is what the Cloud Monitoring alert should watch.

## Keychain: Cloud Run service `kamui-keychain-<net>` (project `kamui-offchain`)

Public only through the load balancer (ingress `internal-and-cloud-load-balancing`), Direct VPC egress to reach the internal API. On mainnet the keychain offers sign-in with an existing passkey or with a Starknet wallet that already owns the account (a signed-in device can add wallet co-owners): browser recovery proving is pinned to Sepolia (see "Mainnet: what works and what is missing").

| Variable | Value |
|---|---|
| `CHAIN_ID` | **Required** (`NODE_ENV=production` refuses to start without it): `SN_SEPOLIA` or `SN_MAIN`. Set `SN_SEPOLIA` on the Sepolia keychain too. **Rollout dependency:** a Sepolia keychain that runs this image without `CHAIN_ID` fails to start, so apply `CHAIN_ID=SN_SEPOLIA` in kamui-offchain before rolling the image out (it is applied on the Sepolia keychain as of 10 December 2026). Selects the chain profile in `keychain/server-config.ts` (`chainProfile`); any other value fails startup. The keychain then checks in the background that `PUBLIC_RPC_URL` and, if set, `PUBLIC_RPC_FALLBACK_URL` each report the same chain, retrying while one is unreachable, and exits (`wrong_chain`, naming the setting) if either does not. It serves while a node is unconfirmed: a keychain whose egress cannot reach the public nodes (no Cloud NAT on the VPC) keeps working, since only the browser talks to them. Chain values (`KAMUI_ACCOUNT_CLASS_HASH`, registry, EIP-191 verifier class) are read from the generic name, then the chain-prefixed environment name (`SN_MAIN_KAMUI_ACCOUNT_CLASS_HASH`, …). |
| `KEYCHAIN_PUBLIC_ORIGIN` | `https://<keychain host>` (mainnet: `https://keychain.kamui.page`) |
| `API_URL` | The API's `run.app` URL |
| `KEYCHAIN_TRUST_PROXY` | `2` (see "Client addresses"). Not `true`. |
| `GOOGLE_CLIENT_ID`, `APPLE_CLIENT_ID` (optional) | OAuth client ids. Required on Sepolia; optional and unused on mainnet. |
| `PUBLIC_RPC_URL`, `PUBLIC_RPC_FALLBACK_URL` (optional) | Public HTTPS RPC URLs, no credentials |
| `KAMUI_ACCOUNT_CLASS_HASH`, `PROVER_EXECUTOR_ADDRESS`, `JWK_REGISTRY_ADDRESS` | Public chain values. On mainnet set no `PROVER_EXECUTOR_ADDRESS` (none exists; the keychain ignores it with a warning). |
| `EIP191_SECP256K1_VERIFIER_CLASS` | The EIP-191 verifier class declared on this network (mainnet: `SN_MAIN_EIP191_SECP256K1_VERIFIER_CLASS` in `services/backend/deployments.env`). The production image reads no `deployments.env`, so set it explicitly. |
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

With `CHAIN_ID=SN_MAIN` the API and keychain start and serve passkey and Starknet-wallet owners (sign-in with an existing passkey owner, sign-in with a Starknet wallet that owns the account, which adds a device key for the browser; once signed in, adding owners including Starknet and Ethereum wallet co-owners, sessions, guardians and guardian recovery). Google and Apple sign-in, and so browser recovery and Google sign-up, are off on mainnet.

**The hosted mainnet keychain cannot create accounts yet; it can only add a device to an existing one.** Google and Apple sign-in need browser proving, which is Sepolia only. An existing account gets a key for a new browser in one of three ways: *Sign in with a Starknet wallet* (a Starknet wallet already listed as a STARK_SNIP12 owner of the account signs one sponsored `add_owner_of_kind` through `/wallet/sponsor`; the keychain checks ownership on chain before asking for a signature, and every session ends), a passkey already registered for this keychain's origin (`keychain.kamui.page`), or guardian recovery (seven days). Only accounts of the configured `KAMUI_ACCOUNT_CLASS_HASH` are served, and a KamuiAccount on mainnet cannot get its first owner without the proving profile, so in practice the first accounts reach the keychain only if they were given a wallet owner out of band. The page says so where Google and Apple sign-in would be.

Checked in the code:

- **Registry governance gate.** `services/backend/src/services/registry/governance.ts`: the pin is selected by the configured chain (`pinnedRegistryFor`). Sepolia keeps its code pin; mainnet has none yet and reads `SN_MAIN_PINNED_REGISTRY_ADDRESS`, which the operator must set to the production registry once it is decided (unset: `REGISTRY_GOVERNANCE_PIN_UNSET`). The node must report the configured chain, and the same admin and revoker role checks run on the pinned registry. **Until the production registry is pinned in code, the mainnet gate verifies the relayer's roles, not the registry's identity:** the pin and `SN_MAIN_REGISTRY_ADDRESS` are both operator settings, so the gate only checks that they agree. Do not set Carlos's test registry `0x1c3441b8…f8237` as the pin: production has its own Foundation-owned registry (decided 10 December 2026, not deployed yet). TODO: once it is deployed, pin it in code like Sepolia's.
- **Paymaster.** `services/backend/src/services/sponsor/paymaster.ts`: a mainnet `PAYMASTER_URL` needs `PAYMASTER_MAINNET=enabled`. Without `PAYMASTER_URL` there is no AVNU sponsorship.
- **Proof relay (API).** `services/backend/src/services/recovery/relay.ts` selects the proof's OS config hash by the configured chain. Only Sepolia has one, so a mainnet API refuses every `/relay` with `PROOF_PROFILE_UNAVAILABLE` before reading the proof.
- **Keychain.** `keychain/server-config.ts` (`chainProfile`): on `SN_MAIN` the page gets `browserProving: false`, no prover executor, no prover RPC (the Sepolia prover nodes leave the connect allow-list), and the prover assets are neither required nor served (503). The sign-in page shows no Google or Apple button and no recovery-file input, and says why; a Google redirect that still arrives is refused with the same message. The class hash and registry come from the `SN_MAIN_` values or the environment, never the Sepolia ones; there is no mainnet class default (it must match the registry, see the API table).
- **Public values.** `services/backend/deployments.env` carries the mainnet verifier classes but no account class (it must match the registry). The mainnet registry, its block and the pin are deliberately not there (no default to a test registry). There is no mainnet prover executor.

Not covered here:

- **`/deploy/authenticated` on mainnet.** Google sign-up is out of scope on mainnet and the keychain no longer starts it, but the API route still exists. A mainnet deployment should give it no budget (or the operator should confirm it is unreachable) until a mainnet Google flow is reviewed.
- **The mainnet watcher** needs `SN_MAIN_REGISTRY_ADDRESS` and `SN_MAIN_REGISTRY_BLOCK` set explicitly once the registry exists.

What a mainnet proving profile (Google and Apple sign-in on mainnet) would need:

1. The prover's mainnet OS config hash (chain id `SN_MAIN`, mainnet STRK fee token) added to `V2_CONFIG_BY_CHAIN` in `relay.ts` and next to `V2_SEPOLIA_CONFIG` in `sdk/src/client-proving.ts` (which must also select it by chain rather than accept either), and confirmation that the V2 program hash and header are chain-independent for the pinned prover release.
2. `keychain/src/proving.ts`: a `PROVING_CHAINS` entry (mainnet fee token addresses) and mainnet proving RPC endpoints that the pinned upstream transport accepts; `keychain/server-config.ts`: a mainnet profile with `browserProving: true` and those endpoints.
3. A prover executor deployed on mainnet.
4. A mainnet run of the pinned Wasm prover (memory, state availability): an acceptance step, not only a code change.

The pepper service and the watcher are chain-agnostic.

## Registry admin

Operators only, off-server: a Cloud KMS `EC_SIGN_SECP256K1_SHA256` HSM key, `registry-admin` in key ring `kamui-registry-admin-<net>`, usable by an operators group and no service account. Nothing in the services reads it.
