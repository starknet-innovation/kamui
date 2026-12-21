# M2 on the hosted mainnet keychain

The M2 flows (a passkey as owner, an Ethereum wallet as owner, a session approved with the passkey, a move signed with the session key) run end to end on the Foundation's hosted keychain, `https://keychain.kamui.page`, against an account of the production `KamuiAccount` class, on 20 December 2026. The two other M2 documents exercise the same contract paths from scripts on DevAccount instances; this one exercises them through the keychain's own pages, its backend and the Foundation's relayer, the way a user would.

The steps that change the account went through `POST /wallet/sponsor` under the mainnet funding policy in force on 20 December (set by the operator in kamui-offchain; the numbers are not in this repository), each as its own transaction. None was refused. Fees are what the relayer paid; "signed" is the maximum the relayer's signature allowed (the sum of each resource bound's amount times its price).

## Classes and addresses

| What | Value |
|---|---|
| KamuiAccount (production class) | `0x3d42ef387d26be1c300c9590a17b3941ee5fe3389bd868ceb3334385401edc7` |
| Account under test | `0x44f39b1d3511d1ef930ca7dd500ff8dee222463b37e16a12f5a86decea1dfd6` |
| Foundation relayer (sender of steps 1 to 3) | `0x7867e99dd8d7675ea74bb90ae13e41b5a95ee7dd9ad698a8430bc1834dfdfa4` |
| Game contract (`kamui-game-starter`, entrypoint `move`, preset `game-starter`) | `0xb95737c09a85e8ac3cb3202d3137090d9602d0fe566952c2465500aa85d981` |
| Relayer of step 4 (the game's deployer, standing in for app sponsorship) | `0x22f9d7d5a5d1d49c726dc5a9d4605d01901f92f320027fc1e81150ad38670a9` |
| Ethereum owner added in step 2 | `0xa635d571214a748b8a4bf9a7efc50df34234e023` |

The account was created earlier the same day with a Google sign-in on the hosted keychain (its first owner is that browser's device key) and holds 1 STRK of its own, which no step spent.

## Transactions

| Step | What | Tx | L2 gas | Fee (STRK) | Signed max (STRK) | Block |
|---|---|---|---:|---:|---:|---:|
| 1 | Add a passkey ("Add a passkey and keep this device's key"; the device key signs `add_owner_of_kind`, the passkey signs its acceptance) | [0xdd727917...](https://voyager.online/tx/0xdd7279179ff79ded3f90210bf78eadda7ff104fa8db8a49710cde5d56b7acf) | 71,373,850 | 1.187 | 2.938 | 19818697 |
| 2 | Add an Ethereum wallet (EIP-191 `personal_sign` acceptance; the device key signs the transaction) | [0x5b67ac9f...](https://voyager.online/tx/0x5b67ac9f9ac7649f87de88014ff1fb98895cba8865ed06e94bcc56de148440e) | 42,651,244 | 0.709 | 1.756 | 19818705 |
| 3 | Approve the `game-starter` session from a second browser signed in with "Use a passkey" (the passkey signs `add_or_update_session_key`) | [0x170698e2...](https://voyager.online/tx/0x170698e218e0dbf559450ced6e97fb8540d04d472f8f6fa4ba0e2708994625e) | 66,628,411 | 1.104 | 2.733 | 19818719 |
| 4 | One `move` signed by the session key, sent as `execute_from_outside_v2` by the relayer of step 4 | [0x667a90ec...](https://voyager.online/tx/0x667a90ec08cad86bb42097b4125b7fa8226461f852a02bf68e37c9fcc86f7d4) | 4,991,280 | 0.108 | 0.179 | 19818900 |

After step 3 the account lists four owners: two device keys (one from a browser abandoned during the run, see below), the passkey and the Ethereum wallet. After step 4 the game reports the position moved once.

## How it was driven

A Playwright script (`keychain/tests/mainnet-game/m2-hosted.spec.ts`, kept out of the repository's test run) drove two real Chrome profiles against the hosted keychain and a local `kamui-game-starter` client pointed at it:

- Browser A signed in with Google by hand once; the profile was kept, so the later runs reused the session.
- The passkey is a software WebAuthn authenticator installed in both browsers through the Chrome DevTools protocol, with user verification on, so "Use a passkey" in browser B finds the credential browser A registered.
- The Ethereum wallet is a test key behind a fake EIP-1193 provider injected into the page; the keychain's "Add an Ethereum wallet" flow saw an ordinary `personal_sign` wallet.
- Steps 1 to 3 were confirmed on the keychain's own dialogs; the script clicked "Yes" and recorded the `/wallet/sponsor` answers.
- Step 4 used the SDK's `sessionCall` to sign the outside execution, and the game's deployer relayed it, because no app has a sponsor budget on mainnet yet. The call is the one the backend's `/sponsor` route would send.

Screenshots, a video and the run record (hashes, fees, timings) were kept outside the repository.

## Observations

- Signed max fee ran about 2.5 times the actual fee on the wallet route, from the fee margins starknet.js applies to an estimate (50 percent on amounts and 50 percent on prices). A per-transaction cap is compared with that signed maximum, not with the fee, so a cap sized near the fees above would refuse steps 1 and 3; PR #169 brings the wallet route's margins to 15 and 25 percent, about 1.44 times the estimate.
- A session the keychain approves carries `maxFeePerTx = 0`, the SDK default, so the account refuses a self-paid session transaction at its fee cap check (the first attempt at step 4 failed at `starknet_estimateFee` with `__validate__` returning 0). Session moves need a relayer or an app sponsor budget; this is the documented behaviour.
- A browser that signs in and is then abandoned leaves its device key as an owner. The account under test carries one such key from the first attempt of the run. With five owners, the next sign-in replaces the oldest owner of any kind; PR #171 makes the keychain say so before it happens.

## Not covered

Apple sign-in (not enabled on mainnet), Firefox and WebKit (the run used Chrome), and the app sponsor route `/sponsor` (no mainnet app budget yet).
