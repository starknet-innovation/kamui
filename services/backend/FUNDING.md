# Durable paid-attempt limits

PostgreSQL mode uses `FUNDING_POLICY_FILE` for approved-app sponsorship, owner-authorized wallet maintenance, first deployment and recovery. New databases start **paused**. A missing policy or the committed zero-valued [example](funding-policy.example.json) disables all paid work. Limits and credential ownership require wallet/security and funding-operator review; no live funds or approvals are supplied here. SQLite remains development compatibility and uses its historical in-memory accounting.

## Policy and app authentication

The policy has `global`, `operations.sponsor`, `operations.deployment`, `operations.recovery` (social recovery relays the guardian recovery steps of `POST /recovery/guardian`, and finishing a login that waited, `POST /recovery/login`), `operations.wallet`, optionally `operations.nft`, `operations.removal`, `operations.revocation` and `operations.signup` ([sign-up passes](#sign-up-passes)), `apps`, and `allowExternalPaymaster`. Every limit contains `periodSeconds`, `txPerPeriod`, `perAccountPerPeriod`, `maxFeePerTx`, `maxFeePerPeriod`, and `perAccountMaxFeePerPeriod`. Fee values are decimal or hexadecimal strings in fri; counts and durations are whole numbers. Each app is keyed by its public app key and has the same limits plus `credentialHash`, a SHA-256 hex digest of a strong random server credential, and optionally `preset`, the id of a reviewed preset in the repository's `presets/` folder (see `presets/README.md`). With `preset`, `POST /sponsor` decodes the outside execution and pays only for calls to the methods the preset marks `"sponsored": true` on the current chain; anything else is `403 CALL_NOT_SPONSORED`. The api reads the folder from `PRESETS_DIR` (default: the repository's `presets/`; the api image does not include it, so a deployment sets `PRESETS_DIR` to a mounted copy from the same commit) and refuses to start when an app names a preset the folder lacks or that sponsors nothing on this chain. An app without `preset` is paid for any call its users' sessions allow, which is the gap the preset closes. Do not put the bearer credential in policy JSON, Git, browser configuration or screenshots.

An approved app's **server** sends its public identifier in `x-kamui-app-key` and private credential in `x-kamui-sponsor-token`. Anonymous sponsorship is off. A public key, Origin header or fee-valid session signature alone does not establish app authorization. The keychain proxy forwards caller credentials only on `POST /api/sponsor`; it never injects a privileged server credential into public browser requests. Approval of an app does not authenticate that app's end users: the app's server must control how its credential is used. The account remains the authority over call signatures/scopes.

Ping uses a server-configured public `SPONSOR_APP_KEY` and optional private `SPONSOR_SERVER_TOKEN_FILE` or `SPONSOR_SERVER_TOKEN`, and never exposes it through `/config.json` or browser JavaScript. It ignores a browser-supplied sponsorship token. This is an integration example, not an automatic approval or an end-user authentication system.

## Apps in the database

With `SPONSOR_APPS=true` (off by default; PostgreSQL only) the API also serves apps kept in the tables `sponsor_apps` and `sponsor_app_tokens` (`src/services/sponsor/apps.ts`). Their limits, preset and tokens are read for every request, so they change without a new policy version and without stopping the API. The policy file stays the ceiling: its `global` and `operations.sponsor` bounds hold for every debit on top of the app's own limits. A key that is in the file is always the file's app.

`POST /apps/usage` and `POST /apps/token/rotate` answer an app about itself, with the credential it sends to `/sponsor`; `docs/guide/sponsorship.md` describes both. A file app can read its usage but not rotate its token (`409 APP_MANAGED_BY_OPERATOR`). A rotation inserts the digest of a new random token and gives every other token of the app an end, never a later one than it had.

The operator adds and changes apps with `sponsor-apps.ts`, **while the API runs**:

```sh
bun run src/scripts/sponsor-apps.ts list
bun run src/scripts/sponsor-apps.ts create <app key> name=<name> credentialHash=<sha256 hex> periodSeconds=3600 txPerPeriod=... perAccountPerPeriod=... maxFeePerTx=... maxFeePerPeriod=... perAccountMaxFeePerPeriod=...
bun run src/scripts/sponsor-apps.ts set <app key> txPerPeriod=...      # only the fields given change
bun run src/scripts/sponsor-apps.ts set <app key> suspended=true       # paid for nothing until set to false
bun run src/scripts/sponsor-apps.ts set <app key> totalMaxFee=<fri> endsAt=2027-03-31T00:00:00Z   # the grant; none removes either
bun run src/scripts/sponsor-apps.ts token <app key> credentialHash=... # lost or stolen token: all earlier ones stop now
```

`totalMaxFee` and `endsAt` are the most the app may use over its whole life, counted at the signed maximum fee, and the time it stops. The rolling limits only slow a drain; the total ends it, so give every mainnet app both. The total counts every debit the app ever made, those from before the grant included. Past either one, `/sponsor` answers `403 APP_GRANT_SPENT` or `403 APP_GRANT_ENDED`.

`sponsor-apps.ts` is the one operator command that by default does not take the writer lease. It writes those two tables only (the sign-up limits are a column of the first), each change under the ledger's advisory lock, and a debit reads the app again under that lock: a budget cut or a replaced token holds from the next debit on. It refuses while the restore gate is blocked, except with `--api-stopped` (below). The app's owner makes the token and hands over its digest, so the script neither sees nor prints one. The preset name is not checked against the folder: an unknown one is paid for nothing (`403 CALL_NOT_SPONSORED`).

### Sign-up passes

An app in the database can have limits of its own for the accounts its users create and the sign-ins they make, so that its new users do not share the deployment's hourly limits with everyone else's. **Kamui still pays.** `src/services/sponsor/passes.ts`:

1. The app's server calls `POST /apps/pass` with its credential and gets `{ pass, expiresAt }`. The pass is random, and only its SHA-256 digest is stored, in `sponsor_signup_passes`. It works for one hour.
2. The app's page puts it in its connect request, and the keychain sends it with `POST /deploy/authenticated` and `POST /relay`.
3. The pass pays for **one account creation and one sign-in**, of the first account it is used for. Those debits keep their kind, with `signup:` and the digest of the app key as their `app` value.

A browser cannot prove which site it came from, so the pass is the only thing that says it: never an `Origin` header or a name in the request.

Such a debit counts against the app's own sign-up limits and against `operations.signup`, which bounds the sign-ups of all apps together. It uses up nothing of `global`, `operations.deployment`, `operations.recovery`, `DEPLOYS_PER_HOUR` or the limit of three new accounts per client address, and the reverse. Those bounds must still be open, and their `maxFeePerTx` holds. So **the most the relayer can pay grows by `operations.signup`**. Size the relayer's balance and the alerts for it.

Both settings are off until an operator makes them: without `operations.signup` in the policy no app has any, and `/apps/pass` answers `403 APP_SIGNUPS_DISABLED`. Then, for each app, the same six fields with `signup.` in front:

```sh
bun run src/scripts/sponsor-apps.ts set <app key> signup.periodSeconds=3600 signup.txPerPeriod=... signup.perAccountPerPeriod=2 signup.maxFeePerTx=... signup.maxFeePerPeriod=... signup.perAccountMaxFeePerPeriod=...
bun run src/scripts/sponsor-apps.ts set <app key> signup=none          # its passes stop paying at the next debit
```

A new user takes two of them, a creation and a sign-in. `totalMaxFee` and `endsAt` hold for sponsored calls and sign-ups together. A suspended app's passes pay for nothing, and the pause stops them like everything else. The app decides who gets a pass, so its sign-up limits are the most a careless one can lose.

**A pass never makes a sign-in fail.** When it is unknown, used, expired or another account's, or the app's limits are spent, the request goes on as if it had none: it takes the shared limits, and is refused only if those refuse it. The log line `signup_pass_unused` gives the reason, without the pass, the app or the account. A debit that is released (a proof refused at admission, a dropped transaction) gives the pass its step back. Passes past their hour are deleted when the next one is made.

An older API ignores the table, the column and `operations.signup`, and counts these debits in the shared bounds, so it can be put back. The bounds are then tighter until the debits leave the period.

### Apps that register themselves

With `SPONSOR_APPS_SIGNUP=true` as well (off by default; startup refuses it without `SPONSOR_APPS`) two more routes answer, both in `src/services/sponsor/signup.ts`:

- `POST /apps/signup {account, name, timestamp, nonce, signature}` returns `{ appKey, token }`;
- `POST /apps/token/reset {account, appKey, timestamp, nonce, signature}` returns `{ token }`, and every earlier token stops at once.

`account` is any deployed Starknet account. It signs SNIP-12 typed data and is asked with `is_valid_signature`; each message is accepted once, within 300 seconds of its time. For a Kamui account only an owner's signature counts, never a session key's.

Signing up proves control of an address and nothing more, so the app starts with every limit at zero. An operator gives it a budget with `set`, which refuses an app that has an owner and no `totalMaxFee` (`SPONSOR_APP_TOTAL_REQUIRED`). On mainnet such an app is paid for nothing until it also has a preset. One account can register five apps. `list` shows each app's `owner`.

The tables are created at startup whether or not the setting is on, and an older API ignores them. A restored database can bring back a token that was rotated out, or a budget that was cut: before `ready`, with the API stopped and the gate still blocked, compare the apps with the last known state, stop every app you cannot vouch for, and replace the tokens of any app that rotated since the backup:

```sh
bun run src/scripts/sponsor-apps.ts --api-stopped list
bun run src/scripts/sponsor-apps.ts --api-stopped set <app key> suspended=true
bun run src/scripts/sponsor-apps.ts --api-stopped token <app key> credentialHash=...
```

`--api-stopped` skips the restore gate and takes the writer lease instead, so it fails while an API runs.

## Owner-authorized wallet maintenance

`POST /wallet/sponsor` accepts the existing `{account, calldata}` outside-execution wire format, with no app credential. It requires the pinned account class, configured/actual chain agreement, a current-owner signature over the actual outside-execution hash (two felts from a Stark key, or a tagged owner envelope of 5 to 128 felts from a passkey or a Starknet wallet), an unused nonce and a bounded unexpired window. Every call must target that account and match an exact permitted management ABI: sessions, spending policies, owners, guardians and their threshold, and cancelling a pending recovery (guardian or override). The full allow-list is the `validators` table in [`management/index.ts`](src/services/recovery/management/index.ts). Empty calls, mixed external calls, any other entrypoint, malformed arrays and four-element session signatures are refused. The contract remains the authority over owners and allowed state transitions.

The keychain uses this route for session approval, device management and revocations. It still sends ordinary app transaction requests to `/sponsor`; arbitrary transfers/contracts cannot use wallet funding. The route pays for two kinds of transfer. The first is a sweep (`src/services/recovery/sweep.ts`, [account classes](../../docs/guide/account-classes.md)): every call a `transfer` on a token in `SWEEP_TOKENS` or `<CHAIN>_SWEEP_TOKENS` (STRK and ETH are always in), one per token, from an account of a legacy class, to the same user's deployed account on the current class (the recipient is derived from the sending account's `identity()` and a served audience, and checked on chain). It is debited from the `wallet` operation like any management call and counted under the `wallet_sweep` budget label. No server bearer is embedded in the wallet or injected by its proxy. Wallet funding has a separate operation policy and shares global/account limits. Omitted wallet policy in an older document defaults to **disabled**. Schema version 3 widens the existing funding-kind constraint transactionally without clearing debits or pause state; older APIs do not support rollback onto this schema.

The second is one NFT leaving the user's account (`src/services/recovery/nft-transfer.ts`): a single `transfer_from` (ERC-721) or `safe_transfer_from` with empty data (ERC-1155), alone in the request, from the account itself, on a collection listed in `NFT_COLLECTIONS` or `<CHAIN>_NFT_COLLECTIONS` under that standard (`NFT_COLLECTION` otherwise). The list is empty by default, and nothing is then paid for. The recipient is the user's choice and is not checked here; the keychain checks it before the user approves. It has a budget of its own, `operations.nft`, and is counted under the `wallet_nft` budget label. Without `operations.nft` the defaults hold (`DEFAULT_NFT_LIMIT`): per 86400 seconds, 3 transfers for one account and 10 in all, 1 STRK each at most, 3 STRK for one account and 10 STRK in all. A spent budget is `429 NFT_FUNDING_CAP` or `ACCOUNT_NFT_FUNDING_CAP`, and zeros stop paying for NFTs alone.

An NFT transfer uses up none of the `global` or `wallet` count and fee sums, and they use up none of its own, so sending NFTs cannot block session approvals, device changes or sign-ins. The most the relayer can pay in a period is therefore the `global` bound **plus** `operations.nft`. The `global` and `wallet` bounds must still be open, and their `maxFeePerTx` holds for an NFT transfer too. In the ledger it is a `wallet` debit whose `app` is `nft`; an older API reads it as a plain `wallet` debit, so it can be put back. The relayer pays to run the collection's code, and for ERC-1155 the recipient's too when it is a receiver contract, each time up to `maxFeePerTx` and the NFT budget. So list a contract only after reading it, and check whether its owner can change it.

**Removals and revocations.** A user who lost a device must still be able to remove it after approving sessions all day, so these requests are not paid from the `wallet` budget. A request made only of `remove_owner` calls is paid from `operations.removal`. One made only of `revoke_session_key`, `revoke_all_sessions` or a cancellation (`cancel_registry_op`, `cancel_guardians_op`, `cancel_guardian_recovery`, `cancel_override_recovery`, `cancel_upgrade`) is paid from `operations.revocation`. Any other request, a mixed one included, stays on the `wallet` budget. The two are apart because sessions can be revoked any number of times, which must not use up the removals. Without a setting each has the same default (`DEFAULT_PROTECTION_LIMIT`): per 86400 seconds, 10 requests for one account and 80 in all, 5 STRK each at most, 10 STRK for one account and 40 STRK in all. As with NFT transfers, they use up nothing of `global` and `wallet` and the reverse, but those bounds must be open and their `maxFeePerTx` holds. So the most the relayer can pay grows by these two budgets. A spent one is `FUNDING_CAP` or `ACCOUNT_FUNDING_CAP`, the budget labels are `wallet_removal` and `wallet_revocation`, and in the ledger they are `wallet` debits whose `app` is `removal` or `revocation`. An older API reads those as plain `wallet` debits, so it can be put back.

**When a budget is spent, the user can pay.** On `FUNDING_CAP`, `ACCOUNT_FUNDING_CAP` and their NFT forms the keychain works out the fee, says what it should cost and the most it can cost, and offers to pay it from the account's own STRK (`keychain/src/paying.ts`). After a yes, the account sends itself the outside execution its owner already signed, so the call keeps its nonce and runs once, whoever pays. Removing owners and revoking sessions, which do no harm twice, go out as their plain calls: the account then checks one signature, not two, which with a passkey halves the fee. This API sees none of it and debits nothing. An account that holds less than the most it can cost gets the refusal with its wait, as before. The move of funds to a new account is never offered this way: it sends the whole STRK balance, so nothing would be left for the fee.

Wallet paid-attempt IDs bind chain, account and outside nonce, so changing calls, padding or signature does not pay twice for the same nonce. A timeout or malformed response remains spent and must be reconciled, never automatically retried. Local fee estimates explicitly use `skipValidate:false`, all three validated resource bounds and zero tip. An unavailable database/guard, disabled funding or used nonce prevents sending.

On this route the bounds the relayer signs, checks against `maxFeePerTx` and debits are not the ones starknet.js returns. Its parser adds 50 percent to every amount and every unit price of an estimate (2.25 times the estimated fee; on mainnet the relayer signed about 2.5 times the fee it paid), and the route re-margins them to `WALLET_FEE_MARGIN_AMOUNT_PERCENT` on amounts (default 15) and `WALLET_FEE_MARGIN_PRICE_PERCENT` on unit prices (default 25), each rounded up (`src/services/recovery/fees.ts`, `applyMargins`), 1.44 times the estimate (the declare scripts use 10 and 10 for a one-off declaration; a live route keeps more room for the price to move). Estimates on the shared provider for `/sponsor`, deployments and recovery are unchanged.

Session grants (`add_or_update_session_key`, `add_or_update_scoped_session_key`) are also bounded in magnitude, since the contract accepts any u64 `valid_until`, u32 `max_calls` and u128 `max_fee_per_tx`: `valid_until` may be at most `WALLET_SESSION_MAX_LIFETIME_SECONDS` after now (default 2592000, 30 days; refusal `400 WALLET_SESSION_TOO_LONG`), `max_calls` at most `WALLET_SESSION_MAX_CALLS` (default 10000; `WALLET_SESSION_TOO_MANY_CALLS`) and `max_fee_per_tx` at most `WALLET_SESSION_MAX_FEE_FRI` (default 5000000000000000000, 5 STRK; `WALLET_SESSION_FEE_TOO_HIGH`), where 0, a paymaster-only session, is always accepted. The five settings are read once at startup; an empty value is the default and a malformed one stops the api. The owner signs every grant; the ceilings bound what the paid route relays, not what the account accepts.

This route needs PostgreSQL funding even in local development. SQLite compatibility does not provide a fallback wallet subsidy. The zero-valued example and initial persisted pause remain off until reviewed limits are explicitly configured. The separately authorized run-12 local policy is not a hosted spending approval.

## Accounting guarantees and limits

An atomic PostgreSQL transaction checks the persisted pause and rolling global, operation, app and account counts/fee sums, then commits a debit **before** a call that can broadcast. All four kinds share the global bound, with separate operation bounds; NFT transfers, removals and revocations are outside both, in `operations.nft`, `operations.removal` and `operations.revocation`, and so are the creations and sign-ins an app's pass pays for, in `operations.signup`. Signed deployment/recovery debits use maximum resource bounds including tip. Local sponsorship uses the checked resource bounds and an explicit zero tip. A database or journal commit failure prevents that send.

Timeouts, bad responses and accepted reverts remain debited. On `/sponsor`, a send that certainly put nothing on chain (the relayer nonce was busy, or the node refused the transaction outright) releases its debit; on `/wallet/sponsor` only `RELAYER_BUSY` does. A deployment or recovery confirmed dropped releases its debit too ([RECOVERY-JOBS.md](RECOVERY-JOBS.md)). After the single-attempt proof broadcast returns an explicit `INVALID_PROOF` admission verdict, the recovery journal records the refusal for the signed hash. PostgreSQL releases that debit in the same commit that completes the job. An attempt may consume quota without ever reaching the network, including a crash between debit and broadcast; this is deliberately conservative. Deterministic transaction-hash debits reject repeat sends. Sponsor paid-attempt IDs bind chain, account and outside nonce under their own tag (`kamui.sponsor.v1`), so a resubmitted outside execution is `409 SPONSOR_NONCE_IN_FLIGHT` and is neither debited nor sent again, whatever changed in its signature or calls; before the estimate the account is also asked `is_valid_outside_execution_nonce` (`409 SPONSOR_NONCE_USED` when consumed). A caller must still reconcile a lost answer before signing new work. Changing policy does not erase retained history; debit rows are not automatically pruned. Review data growth and retention before operating a long-lived beta.

PostgreSQL is the only count/fee authority when it is configured. Generic HTTP attempt limits remain in memory and can reset after restart. These application controls do not cap bandwidth bills, protect a server against upstream denial of service, or establish an absolute cloud spending ceiling.

AVNU cannot carry Kamui's signed resource bounds through the current adapter. External sponsorship is refused unless `allowExternalPaymaster` is explicitly enabled after external-controls review. The recorded AVNU fee debit is a **preflight allowance**, not a bound on AVNU's actual final charge. Separately verify its operator spending limits, authorization and terms. No local fallback after external uncertainty. The 8 December 2026 mainnet run of `/wallet/sponsor` through an external service ([PAYMASTER.md](PAYMASTER.md), "Wallet management route") is evidence for that review, not the review itself: one debit there stayed spent for a request the service refused, and the preflight allowance for a passkey owner was 35 times the one for a Stark owner's signature on the same call.

**Nonce fillers.** With `RELAYER_NONCE_FILLER=true` (off by default; [RECOVERY-JOBS.md](RECOVERY-JOBS.md)) the API may send a do-nothing relayer transaction to use up the nonce of a dropped deployment or recovery. No route triggers it directly. It is debited from the operation of the dropped transaction (`recovery` or `deployment`), so it counts against that operation and the global bound, and it is charged to the relayer's address, not to the user's account, so the filler itself does not count against that account, and `perAccountPerPeriod` also bounds the fillers. The debit and the single attempt for that nonce commit in one transaction before the broadcast. A pause or a spent bound rolls back both, so nothing is sent and the attempt stays available. The debit is never released, not even when the gateway refuses the filler.

## Pause, resume and incidents

For immediate containment, stop the API through its supervisor. Confirm it exited and cannot restart automatically. With private PostgreSQL configuration available, persist the pause:

```sh
bun run src/scripts/spending-control.ts --api-stopped pause
```

Restarting the API then allows reads while paid work remains paused. `status` reports only the pause flag. To resume after review, stop the API again, ensure the restore gate is ready and the policy is approved, run the same command with `resume`, then start one API. The command takes the same writer lease, refuses a running API and reads no signing key. Its `--api-stopped` acknowledgement cannot discover independent signers. It loads only the database runtime file when `DATABASE_URL_FILE` is configured.

Database pause and the host restore fence are independent. A stale restore may lose debits or a pause; the external restore gate must remain blocked until signer history, uncertain journal intents, registry replay history and funding state are reconciled conservatively. Stop the API and rotator before restore; a database lock cannot fence a Starknet send already prepared by an old process. See [POSTGRESQL.md](POSTGRESQL.md).

## Validation

Explicit disposable-PostgreSQL tests exercise concurrent limits, fee/count scope boundaries, policy parsing, app authorization before RPC, restart persistence, pause/resume, duplicate hashes, ambiguous local/external responses, debit/journal/send ordering and a restore fence appearing before broadcast. No live funding, cloud deployment or external-provider spending-limit validation is claimed.
