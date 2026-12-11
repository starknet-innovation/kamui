# PostgreSQL storage

Hosted deployments run PostgreSQL for backend storage. This document covers application storage configuration and backup/restore requirements; it does not provision databases, change cloud permissions, implement cloud backups or authorize deployment. Production operation, keys, database privileges and restore procedures still need their respective reviewers.

## Runtime configuration

Set `STORAGE_BACKEND=postgres` and configure `DATABASE_URL` privately in the backend's runtime configuration. A PostgreSQL URL also selects PostgreSQL when `STORAGE_BACKEND` is absent. Do not put credentials in shell history, command arguments, Git, screenshots or chat. Do not create a file named `.env`; local development uses the existing ignored `.env.local`. Do not print that file. Unset `REGISTRY_DB` and `RECOVERY_DB` in PostgreSQL mode; ambiguous mixed configuration is refused rather than silently opening SQLite.

The database listener belongs on a local interface/private service network. Do not publish PostgreSQL to the internet or expose its credentials to the keychain/browser. Run the application as a separate database role, with privileges scoped to this database. Database credentials, TLS/local socket policy and bootstrap-versus-runtime privileges need operator review; this migration does not create users or permissions. Set `DATABASE_CA_FILE` to a PEM file of the server's CA certificate(s) to authenticate the server on every connection (verify-ca: the chain must verify, the host name is not checked, and it overrides the URL's `sslmode`); without it `sslmode=require` encrypts but accepts any certificate. See `infra/gcp/README.md`, "Cloud SQL TLS".

Schema initialization is versioned and transactional. Registry sessions/replay hashes and recovery metadata are separate tables in one database. Recovery storage binds the database to the configured Starknet chain ID and account class. Journal JSON is stored as text so intent compare-and-swap and migrated fingerprints remain byte-exact.

Exactly one API or operator writer is allowed. PostgreSQL mode holds an advisory lock on the same sole database connection that performs all reads/writes. The connection pool closes terminally on connection loss rather than reconnecting without its lease. Another API/operator command fails rather than sharing the same relayer. Loss of the serving API's writer lease is fatal. Startup requires `fsync=on` and `full_page_writes=on`; the connection uses `synchronous_commit=on`. These checks do not prove physical storage durability. This does not coordinate an independent rotator or another service using the same Starknet signer: signer separation/nonce ownership still require review. Do not run multiple API replicas merely because PostgreSQL supports concurrent clients. The database lease is not a distributed fence for an already-prepared Starknet RPC send: a process may lose its SQL connection after the intent commit. Stop and confirm exit of the old API before starting a replacement, including after lease failure. Account journal locks do not solve shared relayer nonce ownership across different accounts.

PostgreSQL funding now persists global/operation/app/account count and fee debits plus operator pause; see [FUNDING.md](FUNDING.md). New databases start paused and policies default to zero. Approved app servers authenticate separately from public app identifiers. The public keychain's management flow now uses the owner-authorized `/wallet/sponsor` route with a separate default-off wallet budget; it cannot fund arbitrary app calls. Schema version 3 preserves old debit/pause history while permitting that kind. The host restore gate guards startup, POSTs and paid sends.

## Local database

`compose.postgres.yml` starts only a local PostgreSQL service, bound to `127.0.0.1:55432`, with a persistent Docker volume. Set `POSTGRES_PASSWORD` privately in `.env.local`, then run from `services/backend`:

```sh
docker compose --env-file .env.local -f compose.postgres.yml up -d
```

Configure `DATABASE_URL` privately for database/user `kamui` on that local port, using the same password. Use URL encoding for credential characters; do not paste the URL in a command. This local Compose file does not start the API or add backups. The development `postgres:16` image tag needs a reviewed digest for hosting.

## Backup and restore requirements

Local PostgreSQL survives ordinary API/container restarts only if its data volume is retained. Server/disk loss needs private off-host backups. Recommend PostgreSQL base backups plus continuous WAL archiving, failure/lag alerts and a restore drill. Logical dumps alone do not retain the database's continuous transaction history for point-in-time recovery. Retention, recovery-point/recovery-time objectives, storage sizing and the backup implementation remain pending. [PostgreSQL backup and recovery](https://www.postgresql.org/docs/current/continuous-archiving.html)

A stale backup can omit a paid send, consumed registry nonce or funding debit. **Keep admission, relaying, sponsorship and rotator writes stopped after restoring stale data.** Independently reconcile signer history and account state, retain uncertain locks and reconstruct conservative replay/budget state before resuming. If completeness cannot be established, stay paused for operator resolution. Absence of a transaction row is not proof that no transaction was broadcast.

## Local integration checks

Integration tests run only when `KAMUI_TEST_POSTGRES_URL` is explicitly set to a disposable local PostgreSQL instance. Never point this variable at a shared, hosted or production database. No real signing keys or JWTs are used.

The PostgreSQL suites exercise live store concurrency, funding debits, and recovery lifecycle behavior. This is local database evidence, not cloud deployment, power-loss durability or cloud backup validation.

## Validation — migration step, 12 November 2026

With the bundled Bun 1.4.4 and a disposable local PostgreSQL 16 container, the complete backend suite passed: **188 tests, zero failures**. Backend TypeScript (`tsc --noEmit`), local Compose configuration validation and `git diff --check` passed. Tests exercise both the existing SQLite implementation and explicit PostgreSQL paths. At that migration step no signing transaction, existing-database cutover, EC2 deployment, physical power-loss trial or backup restore drill was run. The later lean backup package adds a disposable local base-backup/WAL restore drill; see its evidence/runbook. No AWS/S3 validation follows from that local drill. The disposable test database was removed after validation.
