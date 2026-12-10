# Durable paid-attempt limits

PostgreSQL mode uses `FUNDING_POLICY_FILE` for approved-app sponsorship, owner-authorized wallet maintenance, first deployment and recovery. New databases start **paused**. A missing policy or the committed zero-valued [example](funding-policy.example.json) disables all paid work. Limits and credential ownership require wallet/security and funding-operator review; no live funds or approvals are supplied here. SQLite remains development compatibility and uses its historical in-memory accounting.

## Policy and app authentication

The policy has `global`, `operations.sponsor`, `operations.deployment`, `operations.recovery` (social recovery relays and the guardian recovery steps of `POST /recovery/guardian`), `operations.wallet`, `apps`, and `allowExternalPaymaster`. Every limit contains `periodSeconds`, `txPerPeriod`, `perAccountPerPeriod`, `maxFeePerTx`, `maxFeePerPeriod`, and `perAccountMaxFeePerPeriod`. Fee values are decimal or hexadecimal strings in fri; counts and durations are whole numbers. Each app is keyed by its public app key and has the same limits plus `credentialHash`, a SHA-256 hex digest of a strong random server credential, and optionally `preset`, the id of a reviewed preset in the repository's `presets/` folder (see `presets/README.md`). With `preset`, `POST /sponsor` decodes the outside execution and pays only for calls to the methods the preset marks `"sponsored": true` on the current chain; anything else is `403 CALL_NOT_SPONSORED`. The api reads the folder from `PRESETS_DIR` (default: the repository's `presets/`; the api image does not include it, so a deployment sets `PRESETS_DIR` to a mounted copy from the same commit) and refuses to start when an app names a preset the folder lacks or that sponsors nothing on this chain. An app without `preset` is paid for any call its users' sessions allow, which is the gap the preset closes. Do not put the bearer credential in policy JSON, Git, browser configuration or screenshots.

An approved app's **server** sends its public identifier in `x-kamui-app-key` and private credential in `x-kamui-sponsor-token`. Anonymous sponsorship is off. A public key, Origin header or fee-valid session signature alone does not establish app authorization. The keychain proxy forwards caller credentials only on `POST /api/sponsor`; it never injects a privileged server credential into public browser requests. Approval of an app does not authenticate that app's end users: the app's server must control how its credential is used. The account remains the authority over call signatures/scopes.

Ping uses a server-configured public `SPONSOR_APP_KEY` and optional private `SPONSOR_SERVER_TOKEN_FILE` or `SPONSOR_SERVER_TOKEN`, and never exposes it through `/config.json` or browser JavaScript. It ignores a browser-supplied sponsorship token. This is an integration example, not an automatic approval or an end-user authentication system.

## Owner-authorized wallet maintenance

`POST /wallet/sponsor` accepts the existing `{account, calldata}` outside-execution wire format, with no app credential. It requires the pinned account class, configured/actual chain agreement, a current-owner signature over the actual outside-execution hash (two felts from a Stark key, or a tagged owner envelope of 5 to 128 felts from a passkey or a Starknet wallet), an unused nonce and a bounded unexpired window. Every call must target that account and match an exact permitted management ABI: session grant/update, spending-policy changes, session revocation or owner add/remove (`add_owner`, `add_owner_of_kind`, `remove_owner`). Empty calls, mixed external calls, upgrade/recovery entrypoints, malformed arrays and four-element session signatures are refused. The contract remains the authority over owners and allowed state transitions.

The keychain uses this route for session approval, device management and revocations. It still sends ordinary app transaction requests to `/sponsor`; arbitrary transfers/contracts cannot use wallet funding. No server bearer is embedded in the wallet or injected by its proxy. Wallet funding has a separate operation policy and shares global/account limits. Omitted wallet policy in an older document defaults to **disabled**. Schema version 3 widens the existing funding-kind constraint transactionally without clearing debits or pause state; older APIs do not support rollback onto this schema.

Wallet paid-attempt IDs bind chain, account and outside nonce, so changing calls, padding or signature does not pay twice for the same nonce. A timeout or malformed response remains spent and must be reconciled, never automatically retried. Local fee estimates explicitly use `skipValidate:false`, all three validated resource bounds and zero tip. An unavailable database/guard, disabled funding or used nonce prevents sending.

This route needs PostgreSQL funding even in local development. SQLite compatibility does not provide a fallback wallet subsidy. The zero-valued example and initial persisted pause remain off until reviewed limits are explicitly configured. The separately authorized run-12 local policy is not a hosted spending approval.

## Accounting guarantees and limits

An atomic PostgreSQL transaction checks the persisted pause and rolling global, operation, app and account counts/fee sums, then commits a debit **before** a call that can broadcast. All four kinds share the global bound, with separate operation bounds. Signed deployment/recovery debits use maximum resource bounds including tip. Local sponsorship uses the checked resource bounds and an explicit zero tip. A database or journal commit failure prevents that send.

Timeouts, bad responses and accepted reverts remain debited. After the single-attempt proof broadcast returns an explicit `INVALID_PROOF` admission verdict, the recovery journal records the refusal for the signed hash. PostgreSQL releases that debit in the same commit that completes the job. An attempt may consume quota without ever reaching the network, including a crash between debit and broadcast; this is deliberately conservative. Deterministic transaction-hash debits reject repeat sends. Sponsors use independent paid-attempt IDs, so the caller must reconcile a lost answer before retrying. Changing policy does not erase retained history; debit rows are not automatically pruned. Review data growth and retention before operating a long-lived beta.

The legacy in-memory sponsor count preflight is an additional restriction; PostgreSQL is the durable count/fee authority. Generic HTTP attempt limits remain in memory and can reset after restart. These application controls do not cap bandwidth bills, protect a server against upstream denial of service, or establish an absolute AWS spending ceiling.

AVNU cannot carry Kamui's signed resource bounds through the current adapter. External sponsorship is refused unless `allowExternalPaymaster` is explicitly enabled after external-controls review. The recorded AVNU fee debit is a **preflight allowance**, not a bound on AVNU's actual final charge. Separately verify its operator spending limits, authorization and terms. No local fallback after external uncertainty. The 8 December 2026 mainnet run of `/wallet/sponsor` through an external service ([PAYMASTER.md](PAYMASTER.md), "Wallet management route") is evidence for that review, not the review itself: one debit there stayed spent for a request the service refused, and the preflight allowance for a passkey owner was 35 times the one for a Stark owner's signature on the same call.

## Pause, resume and incidents

For immediate containment, stop the API through its supervisor. Confirm it exited and cannot restart automatically. With private PostgreSQL configuration available, persist the pause:

```sh
bun run src/scripts/spending-control.ts --api-stopped pause
```

Restarting the API then allows reads while paid work remains paused. `status` reports only the pause flag. To resume after review, stop the API again, ensure the restore gate is ready and the policy is approved, run the same command with `resume`, then start one API. The command takes the same writer lease, refuses a running API and reads no signing key. Its `--api-stopped` acknowledgement cannot discover independent signers. It loads only the database runtime file when `DATABASE_URL_FILE` is configured.

Database pause and the host restore fence are independent. A stale restore may lose debits or a pause; the external restore gate must remain blocked until signer history, uncertain journal intents, registry replay history and funding state are reconciled conservatively. Stop the API and rotator before restore; a database lock cannot fence a Starknet send already prepared by an old process. See [POSTGRESQL.md](POSTGRESQL.md) and the [backup runbook](../../infra/aws/lean/backup/README.md).

## Validation

Explicit disposable-PostgreSQL tests exercise concurrent limits, fee/count scope boundaries, policy parsing, app authorization before RPC, restart persistence, pause/resume, duplicate hashes, ambiguous local/external responses, debit/journal/send ordering and a restore fence appearing before broadcast. No live funding, cloud deployment or external-provider spending-limit validation is claimed.
