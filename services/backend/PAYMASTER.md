# AVNU sponsorship

The optional transport in `src/services/sponsor/paymaster.ts` sends Kamui's existing signed SNIP-9 v2 payload to an unmodified AVNU paymaster over the SNIP-29 HTTP API. `/sponsor` remains the browser-facing gateway. Its app budgets, account-class check, rate limits and local preflight estimate still run. The paymaster API key stays in the backend. No AVNU implementation is copied, adapted or linked into Kamui.

This Sepolia integration passed a managed-AVNU live run on 2026-11-12: owner session approval, two session pings, scope/replay refusals, a lost gateway response and a budget refusal (run 9 in [`spikes/s1/results/RESULTS.md`](https://github.com/starknet-innovation/kamui/blob/c0c664394f70989050479a94a7456f82116c6bbc/spikes/s1/results/RESULTS.md) (archived)). Mainnet stays off unless the operator sets `PAYMASTER_MAINNET=enabled` next to `PAYMASTER_URL`, a decision for after the external spending controls in FUNDING.md and an end-to-end run on that chain (`contracts/scripts/paymaster-proof.ts` sends an owner-signed and a session-signed ping through a running backend). With no `PAYMASTER_URL`, the development relayer behaves as before. When AVNU is configured, failures do not fall back to that relayer.

## Mainnet run, 7 December 2026

The transport was run once on Starknet mainnet against a production SNIP-29 service other than AVNU's: Chipi Pay's paymaster, a fork of AVNU's, at its public endpoint. The backend ran locally with `PAYMASTER_URL`, `PAYMASTER_API_KEY`, `PAYMASTER_MAINNET=enabled`, an app budget file, the M1 test account's class pinned and the M1 deployer as the (unused) relayer. `contracts/scripts/paymaster-proof.ts` signed each request with the test account's keys and posted it to `/sponsor`.

| What | Tx | L2 gas | Fee (STRK) | Paid by |
|---|---|---:|---:|---|
| owner-signed ping (`[r, s]`) | [0x17b37a3b...](https://voyager.online/tx/0x17b37a3b165ebeac4f566c84f3f59415b9e7b973d27e80b72c41c0418db519f) | 2050000 | 0.053897 | the paymaster's relayer |
| session-signed ping (4 felts) | [0x2ab694a0...](https://voyager.online/tx/0x2ab694a0baef281fed453531b5ebf4dd5b0703dc0c39ba552537fe083cf7a42) | 2260240 | 0.058464 | the paymaster's relayer |

Both calls reached the account through the service's forwarder, which is why the payload is signed for `ANY_CALLER`. The local preflight estimate, the class check and the budget ran as on Sepolia; the backend saw only the transaction hash. Two things the run showed: an invalid API key comes back as JSON-RPC code 163 with the reason only in `data`, which the backend does not log, so a wrong key looks like `PAYMASTER_SUBMISSION_UNCERTAIN` (check the key with the probe's direct mode first); and a session's SNIP-9 nonces are its nonce base plus an offset below `max_calls`, so a second sponsored call needs the next free nonce, which the probe now finds with `is_valid_outside_execution_nonce`.

### Wallet management route, 8 December 2026

The owner-authorized route `/wallet/sponsor`, which the keychain uses for session approvals, revocations and owner changes, ran on mainnet through the same service. It needs PostgreSQL funding, so the backend ran with `DATABASE_URL` pointing at a disposable local PostgreSQL 18 database, a policy file with `global` and `operations.wallet` above zero and `allowExternalPaymaster: true`, and the new database's pause cleared with `spending-control.ts --api-stopped resume` before the API started. The probe's `wallet-grant`, `wallet-revoke` and `wallet-revoke-passkey` phases signed the keychain's own calls for the M1 test account; the account's owners were the same before and after.

| What | Tx | L2 gas | Fee (STRK) | Debited (STRK) | Paid by |
|---|---|---:|---:|---:|---|
| Stark owner approves a one-call scoped session (`add_or_update_scoped_session_key`, `[r, s]`) | [0x3493ec7b...](https://voyager.online/tx/0x3493ec7bcf5da14a72990467faebcd05351677b17baec60db4183433ec5bfb3) | 3703040 | 0.126204 | 0.117003 | the paymaster's relayer |
| passkey owner revokes it (envelope, slot 1, `WEBAUTHN_P256`) | refused by the paymaster, see below | | | 2.834624 | nobody |
| Starknet wallet owner revokes it (envelope `['KAMUI_SIGNER_V1', 2, 'STARK_SNIP12', r, s]`) | [0x2717b63d...](https://voyager.online/tx/0x2717b63de1a17b98d1c6a62e52cbd88efb0039ee86006332e80b4629349c230) | 2570960 | 0.072548 | 0.080285 | the paymaster's relayer |

What the run showed:

1. The owner envelope travels through `/wallet/sponsor`, the funding ledger and the external service unchanged. The service's forwarder handed the five-felt `STARK_SNIP12` envelope to the account, which verified it and revoked the session. Both debits were `kind = wallet`, `external = true`.
2. The passkey owner's revocation was refused by the paymaster, not by Kamui. The request passed the shape checks, `is_valid_signature`, the nonce check and the preflight (2.83 STRK, about 80M L2 gas with starknet.js's margin), and the ledger debited that allowance. The service answered JSON-RPC code 156, `TRANSACTION_EXECUTION_ERROR`, with the sequencer's reason in `data`: `Max gas amount is too high: GasAmount(4938867500), maximum allowed gas amount: 1210000000`. That fork multiplies its own L2 gas estimate by 50 as a safety margin, which is harmless for a 2M-gas Stark signature and exceeds the network's per-transaction cap for any `__validate__` above about 24M gas; a passkey verification costs 50 to 90M on mainnet (`contracts/docs/mainnet-proof.md`). The fix is the operator's: cap `l2_gas.max_amount` at the network maximum or scale the margin down for large estimates. Until then passkey owners cannot be sponsored through that service, and AVNU's own bounds for heavy validates are untested. The backend's preflight was the only Kamui-side bound and it was right.
3. The first passkey attempt failed earlier, in Kamui: the wallet budget's `maxFeePerTx` was 1 STRK and the preflight asked for 2.83, so the route answered `402 FUNDING_FEE_CEILING` before any RPC to the service. A wallet budget meant to serve passkey owners needs a per-transaction ceiling of several STRK at today's gas price; the preflight bound for the passkey revocation was 35 times the one for the same call signed by the wallet owner.
4. The debit of the refused attempt stays spent, as FUNDING.md says it must (the service may have submitted): 2.83 STRK of the hourly allowance went to a transaction that never existed. Size `maxFeePerPeriod` with refused external attempts in mind.
5. The debit for the grant (0.117 STRK) was below the fee the service paid (0.126 STRK): the service's transaction goes through its forwarder, so it is not the transaction the backend estimated, and its relayer paid at a later block's gas price. The preflight allowance is not a bound in either direction, which is what FUNDING.md already says.

## Self-hosted AVNU, 28 December 2026

The published image `avnulabs/paymaster` 1.6.0 (`sha256:bcfb71df8eb657f3ffca9b16f0ac7c7b933ff83be7b8ffe68324688c102fc8a9`), set up with `paymaster-cli quick-setup`, paid for calls on a local fork of Sepolia and then on the public Sepolia network. The calls were sent by the docs' example route (`docs/tests/paymaster-service.ts`), not by this backend. On the public network the account had class `0x1b7cb045e0acf9de89542e0e37f8be3c46c67aee30769f009b75738aaa76053`, a test build of account version 2 that the site does not use. The two share the decoder in `sdk/src/paymaster.ts`.

- **Arguments in decimal were refused.** starknet.js's `getTypedData` writes calldata in decimal, and AVNU reads felts as hexadecimal: `failed to create Felt from string: hex string too big`. A short argument would be read as another number instead. AVNU's hosted Sepolia service gives the same error. The decoder now puts back the hexadecimal felts that were signed. Before this, only calls without arguments went through.
- **A passkey approval was paid for**, at about 90M L2 gas, 1.42 STRK on Sepolia ([transaction](https://sepolia.voyager.online/tx/0x6fc1d04ec0bba5d29b38b7defc8a1f0ca6952373b2ec427840ef48eeb9dbb6f)), against 0.04 STRK for a session call. The generated profile caps `starknet.max_l2_gas_amount` at 1200000000, below the network's limit that stopped Chipi Pay's fork.
- **With the default lock timeout, one of five simultaneous calls was refused** on the public network: code 156, `lock is unavailable`. The setup makes two relayers and `relayers.lock.retry_timeout` is one second. At 10 seconds, all five landed.
- **The default `starknet.timeout` is one second.** A slow node needs more, or every request fails with code 156.

## What travels to AVNU

The gateway decodes the existing `execute_from_outside_v2` calldata back into the same SNIP-12 typed data. It preserves the calls, selector values, nonce, time bounds and owner or session signature. The time bounds and the arguments are encoded as hexadecimal strings because AVNU's felt decoder refuses JSON numbers and reads every string as hexadecimal; their signed numeric values and message hash are unchanged. It sends `paymaster_executeTransaction` with `type: invoke` and `fee_mode: { mode: sponsored }`. It never asks the paymaster to build a new payload: a paymaster-chosen nonce would not be in a Kamui session's reserved range. Sponsored mode adds no payment call to the user's signed calls. Only `ANY_CALLER` payloads are accepted in this mode, since Kamui's preflight relayer and AVNU's submitting relayer are different accounts.

AVNU receives the account, calls and signature, not the login token, pepper or device private key. This added recipient of transaction data needs privacy review before production.

A submission gets one outbound attempt, bounded to 30 seconds including the response body. Any non-success, invalid response or timeout is `502 PAYMASTER_SUBMISSION_UNCERTAIN`. The gateway keeps the reserved budget debit on these outcomes, because the paymaster may already have submitted a paid transaction. It never retries automatically. Inspect the account nonce and chain before manually retrying with a newly signed payload. Successful submissions return the transaction hash as before; clients still wait on their Starknet provider for confirmation.

## Fee controls need review

The local relayer estimates the original outside call and refuses it above the configured app's `maxFeePerTx`. That is a **preflight check only** in AVNU mode: the estimate's resource bounds are not forwarded to AVNU. SNIP-29's sponsored execution parameters do not provide a signed relayer resource-bound ceiling. AVNU estimates with its own relayer and may have different overhead, fee settings or forwarder calls. The Kamui relayer's enforceable signed ceiling therefore does not carry over.

Before enabling production, the paymaster operator and security reviewer must verify its own per-transaction and total spending controls, funding isolation, supported account/interface checks, relayer nonce handling, authentication and monitoring. Kamui's in-process transaction-count budgets alone do not cap fees in the external service. Keep the external service private or authenticated so clients cannot bypass `/sponsor` and its budgets. Outside Sepolia the API refuses `PAYMASTER_URL` unless `PAYMASTER_MAINNET=enabled`, an operator decision to take only after this review.

## Running a separate unmodified service

The operator prepares an upstream AVNU profile outside this repository, using AVNU's CLI and documentation. It includes signing configuration: keep it private, never paste it into a chat or commit it. Configure its RPC listener on port 12777 and its chain and provider for Sepolia. Give AVNU separate test funding and relayer configuration; this change does not create or fund accounts, import private keys, or deploy its forwarder.

For a service already running, set `PAYMASTER_URL` and, if required, `PAYMASTER_API_KEY` in the backend's gitignored `.env.local`, then restart the api. A URL may not contain credentials or query parameters. HTTPS is required except for the local `localhost`, `127.0.0.1` or compose `paymaster` host.

For the optional compose service, set `PAYMASTER_IMAGE` to a reviewed `avnulabs/paymaster@sha256:…` reference and `PAYMASTER_PROFILE_PATH` to the absolute path of the operator-prepared profile. The profile is mounted read-only; the upstream image runs with its own entrypoint and `PAYMASTER_PROFILE`. Then, from this directory:

```sh
docker compose --env-file .env.local -f compose.yml -f compose.paymaster.yml config --quiet
docker compose --env-file .env.local -f compose.yml -f compose.paymaster.yml up -d paymaster api
```

Do not print the resolved compose configuration: other service settings contain secrets. No image digest or private profile is supplied here, and the container has not been started as part of this change. The backend reaches it at `http://paymaster:12777`; a loopback port also lets an api running on the host use `http://localhost:12777`. Restrict upstream logs and tracing: the currently published RPC handler annotations include serialized execution parameters, so a verbose upstream deployment may record signed calls.

## Validation still required

The tests prove that the decoded owner and session message hashes match Kamui's original signatures, that the session nonce stays unchanged, and that malformed payloads, explicit callers, wrong classes, fee preflight refusals, budget limits, invalid responses and ambiguous failures are handled. These unit tests use fakes. The managed-service behavior was also checked in Sepolia run 9; see the public receipts and remaining limits there.

Run 9 verified owner-approved session creation, session pings, out-of-scope and replay refusals, budget refusal, and a lost successful gateway response. AVNU accepted this Kamui class's two-element owner and four-element session signatures. Still required: an AVNU-to-gateway timeout before a hash, comparison of external fees with recorded preflight estimates, operator spending controls, and independent review. Compatibility evidence applies to the tested class and managed service, not to every AVNU image or future API version.

## Sources and licence review

Reviewed on 2026-11-12:

- [AVNU repository and integration instructions](https://github.com/avnu-labs/paymaster).
- [SNIP-29](https://github.com/starknet-io/SNIPs/blob/master/SNIPS/snip-29.md) and the installed MIT starknet.js 10.8.0 `PaymasterRpc` request shape.
- [AVNU RPC server endpoint declarations](https://github.com/avnu-labs/paymaster/blob/main/crates/paymaster-rpc/src/server.rs). These confirm `paymaster_executeTransaction`; the repository's OpenRPC file still lists older method names and should not be used as the current method map.
- [AVNU LICENSE](https://github.com/avnu-labs/paymaster/blob/main/LICENSE) says GNU GPL v3; its current README's licence paragraph says AGPLv3. The discrepancy needs legal review against the exact image/source revision before deployment or distribution. Running a separate unmodified service is the project's integration decision, not a legal conclusion about the resulting deployment.
