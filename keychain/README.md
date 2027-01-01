# Kamui keychain

The page a user signs in on, where their device key lives, and where they approve what an app may do. Version 1, not audited. The Foundation hosts it on Starknet mainnet (`https://keychain.kamui.page`, since 15 December 2026) and on Sepolia (`https://sepolia.kamui.page`).

## How an app uses it

Full-page redirects, like an OAuth login (`../sdk/src/keychain.ts`):

1. The app creates a session key and sends the user to `/connect` with a request: where to come back to, and what the session should be allowed to do.
2. The keychain signs the user in if needed, shows the request, and on approval has the account register the session.
3. The keychain sends the user back with the account address. The app then signs calls with its session key and has them sponsored. The keychain is not involved again until the session ends.

For anything a session does not cover, the app sends the user to `/execute` with the calls it wants. The keychain shows them, and on approval signs them once with the account's full authority. By default it sends the transaction through `/api/sponsor` and the user comes back with its hash. With `send: 'app'` it sends nothing: the user comes back with the signed call, and the app's own server sends it with the app's credential. The signed call is kept like any other approval (`src/submissions.ts`, `signForSite`), so the same request gets the same call back until it lands or its ten minutes run out.

To have the user sign a message (SNIP-12 typed data) outside a session, for example to sign in, the app sends them to `/sign`. The keychain shows the requesting origin, the message's domain and every value of the message with its type, and on approval signs it with the device key and returns the signature. It refuses a message that is really a transaction (an outside execution), one for another network, and one whose values its types do not declare.

The session's private key never leaves the app, and the device key never leaves the keychain.

Why redirects by default and not an iframe or a popup: browsers isolate storage inside third-party iframes, so one keychain shared by every app cannot reliably see the user's key in an iframe; and a popup can lose its link to the app while it visits the issuer. Redirects have neither problem. The cost is that the app's page reloads when the user connects. Popup mode exists for apps that cannot pay it.

**Popup mode.** An app that cannot afford the reload can run the same redirects in a popup window (`../sdk/src/popup.ts`: `connectWithPopup`, `executeWithPopup`, `signMessageWithPopup`, `relayPopupResult`). The keychain does nothing different: it reads the request, checks the referrer against `redirectUri`, and navigates the popup to `redirectUri` with the answer. That last page is the app's own, and it hands the answer to the page that opened the popup over a `BroadcastChannel`, which only reaches the app's origin. So nothing depends on `window.opener` surviving the visit to the issuer. The one thing the keychain adds is a note to its opener just before that visit (`noteLeavingForIssuer` in `src/request.ts`), carrying the request's id and addressed to the origin of `redirectUri`: an issuer that sets `Cross-Origin-Opener-Policy` makes the popup look closed to the app, and the note tells the app not to believe it. A blocked popup falls back to the redirect. `tests/popup.spec.ts` runs it in the browser with an app page that uses the SDK, including an issuer that isolates its pages.

## What the keychain checks

- **Who is asking.** It shows the origin the answer will go to, and refuses a request that did not come from a page on that origin (the browser's referrer). A link on another site cannot ask in an app's name.
- **What is asked.** For a session it refuses, whatever the user clicks: token calls with no spending limit, functions a session can never call, the account itself as a target, and any scope that does not name its contracts. Outside a reviewed preset it also refuses token calls that no spending limit covers (`src/token-calls.ts`; the rule is in [Sessions](../docs/guide/sessions.md#token-calls-outside-a-preset)). For a single transaction it refuses any call to the account itself: device keys, sessions and spending limits are only ever changed from the keychain's own pages, never at a site's request.
- **What it tells the user.** For a session: the contracts and functions, the expiry, the transaction and fee limits, the spending limits, that the app can sign messages as the account while the session lasts, and that signing in on a new device ends every session. For a single transaction: every call, that it uses the account's full authority, and in plain words when a call sends tokens out or lets another address spend them.
- **What an amount means.** Amounts are shown in whole units with the token's name ("1.5 STRK"), exactly, next to the raw value. The name and decimals are the ones the token contract gives, and the contract address is always shown beside them; Kamui keeps no list of tokens, and only STRK is built in. For a contract that does not answer like a token it shows raw units and says the amount may not be what it looks like. An allowance with no limit is called unlimited.

## Where the device key lives

In IndexedDB, in the keychain's origin, encrypted with an AES-GCM key that the browser will not export (`src/vault.ts`). A Stark-curve key cannot itself be a non-exportable browser key, so this is the closest available: the stored bytes are useless elsewhere, and no script can read the wrapping key. Code running in the keychain's origin can still use the key, which is why the page is served with a strict content security policy (only its own script and style, no framing) and loads nothing from third parties.

The account address, the pepper and the recovery file are stored the same way. So are two things that wait there for a short time: a recovery file chosen for a sign-in, and sessions the registry has not recorded yet (both below). Once a cancel of a recovery is sent from here, the time and the owners anchor are kept the same way, per account and network, and signing out does not remove them (see [Pending recoveries](#pending-recoveries)).

## Passkeys

A signed-in device can add a passkey to the account ("Add a passkey" on the account page). The passkey is a P-256 key in the device's authenticator or password manager, registered for this keychain's host as relying party, resident and user-verified, with the account address as its user handle. It signs its own acceptance, the device key sends `add_owner_of_kind` through wallet sponsorship, and the account lists it as an owner of kind `WEBAUTHN_P256` (`src/home.ts`, `../sdk/src/signers.ts`). Adding one ends every session, like any owner change.

An account made with a Google or Apple sign-in starts with one owner: a Stark key this browser made. While that is its only kind of owner, the account page offers "Replace this device key with a passkey": one sponsored outside execution adds the passkey (`add_owner_of_kind`) and removes the browser's key (`remove_owner`), so the account is never without an owner and nothing is written to the vault until the account shows the passkey. The device then signs as the passkey, its private key is gone from browser storage, and the recovery file made at sign-in stays. "Add a passkey and keep this device key" adds it as a co-owner instead. A refused sponsorship or a cancelled prompt leaves the device key as it was.

From then on the passkey signs for the account with the owner envelope `['KAMUI_SIGNER_V1', slot, kind, payload...]`, and a device that holds it signs in with "Use a passkey": the authenticator names the account, the keychain reads the account's passkey owners and keeps the one the assertion verifies against, and stores only the credential id, the public key and the slot. No login, no proof, no pepper service, and no session is ended. Such a device has no recovery file; the page says so. "Forget this device" forgets the account on the device and leaves the passkey an owner, which the owners list can remove.

Before a passkey's signature leaves the page, the keychain checks what the account's verifier checks (user verification, the challenge at the fixed place in `clientDataJSON`, a low-s signature) and what it does not: that the assertion is for this host and this origin, not from a frame of another origin, and that it verifies under the registered key. The slot is read from the account right before each signature.

## Wallets

A signed-in device can add a wallet as an owner from the account page ("Wallets"). The wallet signs only its ownership acceptance (`signNewOwnerWith`); the device key sends `add_owner_of_kind` through wallet sponsorship, and the page shows the owner once the account lists it.

**Starknet wallets** (Ready, Braavos, Bramble) are found two ways, as get-starknet does: every `window.starknet_*` object, and the ones that answer `starknet:requestWallets` with `starknet:announceWallet`. The wallet must be on the account's network (`wallet_requestChainId`), its signing key is read from the wallet contract (`get_owner`, then `get_public_key`), and the `wallet_signTypedData` answer is checked against that key before anything is sent; a wallet with a guardian or several signers is refused. The kind is `STARK_SNIP12`, pinned in the account class.

**Ethereum wallets** (`window.ethereum`: MetaMask, Rabby, Coinbase Wallet) sign with `personal_sign` under the `EIP191_SECP256K1` kind, which is also pinned in the account class. The wallet's public key is not known until it signs, so the acceptance signature is what reveals it, and the signer checks that it came from the selected address.

## Guardians

A guardian is a key of any kind the account accepts that can, together with the other guardians, give the account a new owner; it never signs for the account. From the account page ("Guardians") a signed-in device proposes a Starknet wallet extension or an Ethereum wallet as a guardian (the wallet reveals its key and signs nothing for the account), changes the threshold, proposes a removal, and finishes any of those once its timelock has passed (48 hours to add or change the threshold, 24 to remove, 48 to remove the last one). Removing a guardian the threshold depends on proposes the lower threshold with it. Proposals are found again on any device from their ids. A recovery the guardians have started is shown at the top of the page, as any other: see below.

"Invite a guardian" adds one who is on another device (`src/guardian-invite.ts`). The invitation is a link to `/guardian` with the account in it, so one serves several friends, and its message has the whole address, which a person who lost every device has to type. The friend's wallet signs the same probe as a wallet added here, and the answer carries its key. The owner opens the answer in a browser signed in to that account. Both pages show sixteen digits made from the account and that key, and the button that proposes the guardian works once the owner ticks that they compared them. The friend is not a guardian until the owner finishes the proposal, 48 hours later, and their page says so.

From the sign-in page ("Recover with a guardian"), a device that lost every owner names the account; the page reads its guardians and looks for them in this browser: a Starknet wallet extension whose signing key and address match a guardian, or an Ethereum wallet, which signs one statement so its key is known. When the guardians present reach the threshold, each signs the account's recovery hash (`guardian_recovery_hash`) in its own format, a fresh Stark key is made here, and the backend relays `initiate_guardian_recovery` (`POST /recovery/guardian`, funded as recovery). The device keeps the key and the account in its vault, the sign-in page remembers the recovery, and after seven days "Complete the recovery" relays the finalization and signs the device in with the new key. 

Below the threshold, the page asks the guardians who are elsewhere (`src/guardian-request.ts` on the device that asks, `src/guardian-page.ts` and `src/guardian-tab.ts` for whoever opens a link):

- **The links** (`src/guardian-links.ts`) go to `/guardian`, with the data in the fragment: a request holds the account, the new key and the expiry; an approval holds the guardian's id and signature. A checksum tells a cut link from a whole one. Nothing in them is believed: the guardian's page checks the account's class, reads `guardian_recovery_hash` itself and shows sixteen digits of it, the same as on the device that asks. The button to approve works once the guardian ticks that both compared them.
- **An answer** is opened in the browser that asked, or pasted there; the whole chat message will do. It is checked with `initiate_guardian_recovery` as a call that is not sent (`src/guardian-relay.ts`): "below threshold" means that all approvals so far are good. With enough of them the recovery starts by itself.
- **What is kept.** The key, the expiry and the approvals, in the vault, from before the request is shared. A refusal by the relay leaves them there, and the page offers to send them again when the backend's `retry-after` has passed, if they still live then. When time runs out or the owners or guardians change, the page says which and asks again with a new expiry, so the code changes.

## Pending recoveries

Two kinds of recovery wait seven days before they give the account a new owner: one started by a sign-in through another authorized keychain, and one the guardians approved. Any owner can cancel either. The keychain shows and cancels both (`src/recovery-notice.ts` draws them, `src/recovery-controller.ts` holds the rules):

- **Where.** At the top of the account page, with when it started, when it gets control, and the new key and the transaction under "Details". Above a connection, renewal, transaction or message request, in short, with "See details", which opens the account page in a new tab. It never blocks an approval, and the approval checks do not read it. While a move is not finished, the account page also shows one that waits on the previous account.
- **How it is read** (`../sdk/src/pending-recovery.ts`, not exported by the package). The first kind has no getter, so it is read from the account's storage, with the revocation count of the registry the class has compiled in, `get_pending_guardian_recovery`, `get_owners_anchor` and the account's class: one batch, at one accepted block, whose time decides, not this computer's clock. The storage names and the registry are pinned per account class. A class that is not in that table, a read that failed twice or one that took more than three seconds is "Kamui could not check", never "nothing is waiting". The read starts beside the check that this device is still an owner.
- **What is not shown.** A recovery that can no longer be completed: its seven days to complete it have passed, or a key or a recovery audience was revoked since it started. That nothing is waiting is not announced either.
- **Cancelling.** One click, no question, paid by Kamui like any other account change. A receipt is not taken as proof: the account accepts a cancel that finds nothing waiting. The page reads the account again at a block that has the transaction, and says "Recovery cancelled" only when no recovery of that kind waits and the owners anchor is the one from before. A state from a block before the one the page was drawn from is never used: that node is behind. When the outcome of a send is not known, the box stays, and a second press on the same page reads the account first, then sends the same signed call, which the account takes once. Another recovery that started meanwhile is shown, and needs its own cancel.
- **What is remembered.** The owners anchor of the page the user saw, with its block, from just before the cancel is sent, so closing the tab loses nothing; it is taken back when the cancel is refused. Whether the user cancelled is kept apart, and is only said once the account has shown it.
- **Afterwards.** A later anchor, at the same block or a later one, that is not the result of a change made in this browser shows "The owners of this account changed", once, on the account page, and until then in short above a request; if this device is no longer an owner, the sign-in page says it. It says "The recovery finished before it could be cancelled" only when the key that recovery was for is an owner now and adding it is all that changed. A change made here is recognized from the events of its transaction: they must account for the whole step from the anchor before its block to the one after, so another change in the same block is announced. A sign-in that finished while no page was open is recognized by the key it added. The new login is stored first, and the page waits at most ten seconds for this.

## The waiting period for new devices

Only for an account that runs version 2 or 3 of the class, which only the hosted Sepolia keychain serves, not mainnet; the page asks the account (`get_login_delay`) and shows nothing when it has no such entry point.

- **The setting** (`src/login-delay.ts`), under the guardians: off, 24 hours, 3 days or 7 days. A change takes 48 hours, or the period in force if that is longer; until then it can be dropped, and any change of the owners drops it, which the questions about owners say.
- **The device that waits** (`src/login-waiting.ts`). After the proof is sent, the page says when the device can join. The key and the account stay in the vault as a pending sign-in, so the page comes back on every visit, also when Starknet cannot be read, and also on a device whose earlier key was removed. Once the period is over, "Finish signing in" sends the key's signature to `/recovery/login`. Signing in again on the same device uses the same key: nothing is proved twice and the wait does not start again. A sign-in that was cancelled or ran out is said to be over. During a move to a new account there is no such page: the user signs in to it again when the wait is over.
- **The devices that can cancel it** see it as a pending recovery (`src/recovery-notice.ts`), in other words and without a start time, which the account does not store.
- **Keeping the sessions.** Adding a passkey or a wallet asks whether the sessions end or stay; ending them comes first. Replacing this device's key with a passkey removes an owner, so it always ends them.

## Signing in

With Google, or with Apple when the server has an Apple client id (`APPLE_CLIENT_ID`, or `AUTHORIZED_APPLE_RECOVERY_CLIENT_ID` in the backend's local file). Without one the Apple button is not shown. It is black on a light page and white on a dark one, as Apple's design rules ask; they also ask for the Apple logo from Apple's own artwork, which is still to be added before Apple sign-in is offered to the public. With Discord when the server has `DISCORD_CLIENT_ID`; that needs an account class and a registry that know Discord's 4096-bit keys. Discord answers with a code, which the page trades for the token directly with Discord (PKCE, no client secret), and the page reads Discord's public key from Discord and checks it against the hash in the registry before proving. With Facebook when the server has `FACEBOOK_CLIENT_ID` (the Meta app's id); that needs version 2 of the account class, which reads Facebook's token, and a registry that holds Facebook's keys. The token comes back in the fragment like Google's, and a cancelled sign-in in the query. Facebook gives a person a different id in each app, so an account made with one Meta app can never sign in through another. With Twitch when the server has `TWITCH_CLIENT_ID`; that needs a registry that knows the issuer and holds its key. It answers like Facebook. Sign-ins with two services are two different users with two different accounts.

**On an account that already has five owners** a Google or Apple sign-in adds this device's key by replacing the oldest owner, whatever its kind (`add_recovered_owner` in `contracts/src/owners.cairo`). Before the recovery that adds the device is submitted, the keychain reads the owners, names the one that would go (a passkey, a wallet or another device's key) and asks; declining leaves the account as it was. If the owners cannot be read it does not guess: it says so and offers to try again, and gives up with nothing changed. The same holds for the check that a returning sign-in is about to create a second account (`returning.ts`): a node that does not answer is "could not check", never "no account".

**No real sign-in with Apple is confirmed from this page yet.** Discord, Twitch and Facebook were tried on the hosted Sepolia keychain. Twitch and Facebook were tried once each, on 28 December 2026, and each made a new account: Twitch on version 1 of the class, Facebook on version 2. Neither was tried on a second device. Discord was tried on 29 December 2026: it made a new account on version 2, and a second sign-in to the same account, with another device key, added a second owner. Discord was not tried on a version 1 account. The browser tests use a fake issuer for each service. For Apple, it is one that answers the way Apple documents for `response_mode=fragment` (a token and a code in the fragment, no scope). Apple does not accept `http://localhost` as a redirect address, so it cannot be tried with this dev server at all; it needs an https domain registered with Apple. Whether the backend and the contracts accept an Apple token is theirs to show.

**With a recovery file.** The sign-in page takes a recovery file. When one is chosen, the account's pepper comes from the file and the pepper service is not contacted, including when the file turns out to be wrong: there is no fallback. The file is checked in three steps:

1. When it is chosen: that it is a recovery file, for this network and this account class. A refused file is dropped on the spot.
2. When a sign-in button is clicked: that it was made for that issuer and this application.
3. When the issuer has answered: that the file's pepper and the signed-in user give the file's account (`pepperFromFile`). Only then is anything sent. A file for someone else stops the sign-in with nothing changed.

During the trip to the issuer the file is kept in the vault, encrypted like the device key, not in web storage. The tab only remembers that this sign-in uses a file. The file is taken out of the vault as soon as the user is back, before anything is checked, and is also removed by the next sign-in that starts and by "forget this device". If it is gone when the user comes back (another tab started a sign-in meanwhile), the sign-in stops and asks to start again.

A new-device sign-in executes and proves locally in dedicated Workers using a pinned `snip-36-prover-wasm` V2 runtime: v1.1.2, or v2.0.0, v2.0.1, v2.1.0, v2.2.0, v2.3.0 or v2.3.1 for a network on the newer circuit (`KEYCHAIN_PROVER`). It requires a recent browser with memory64 on a computer and sufficient memory. From v2.1.0 on, threads do instead of memory64, and Chrome on an Android phone with 8 GB is enough ([threads and phones](CLIENT_PROVING.md#threads-and-phones)); there is no server fallback. Existing owners skip proving. The sign-in page checks the browser before it offers Google or Apple (`provingSupported` in `src/proving.ts`: a Worker, the memory64 feature test, and not a phone or tablet; from v2.1.0 on, threads instead of memory64, and a phone must report 8 GB, which only Chrome does). A browser that fails it, such as any browser on an iPhone, or Chrome on a phone on every other release, sees no sign-in button and no recovery-file input, but a note that it needs a computer, "Use a passkey" and guardian recovery; nothing is sent to the issuer. A passkey the user added on a computer, synced to the phone by their password manager, signs them in there without a proof. The prover still refuses to start in such a browser if a sign-in reaches it. See [CLIENT_PROVING.md](CLIENT_PROVING.md) for asset installation, browser limits, privacy boundaries and live run 11 validation. First deployment sends the token to `/deploy/authenticated` for identity/pepper verification; existing-account recovery sends only the finished proof and authorization to `/relay`.

The SDK submits deployment/recovery transactions as jobs and polls their status, so a submitted transaction can outlive an HTTP connection. The client job ID stays in memory and polling retries transient connection failures. The backend persists results and transaction intents across restart. Closing the page during local proving requires a fresh sign-in; no witness or PIE is stored. Reloading the page does not resume polling. A timed-out sign-in may still complete on chain.

**Measuring the proof (Sepolia only, issue #44).** With `KAMUI_MEASURE_PROOF=1` on a Sepolia keychain with browser proving, the sign-in page also offers "Measure with Google", on a phone too when its browser has memory64, or threads from v2.1.0 on. It signs in, makes the login proof for an account that already exists, shows how long it took and the prover's memory figures (numbers only, `#proof-measurement`), and stops where the proof would be sent: nothing is deployed, nothing goes to `/relay`, and no login is stored. An account that does not exist yet is refused, since proving for it would first deploy it. The server refuses the setting on mainnet. `tests/measure.spec.ts` covers it; `tests/android-prover.spec.ts` is the opt-in run of the prover on a USB-connected Android phone with a public input.

## Sessions

The account page lists the sessions that are live on the account, each with a "Revoke" button, and has "Revoke all sessions".

**Reviewed presets.** A request may name a preset (`../presets/<id>.json`, see `../presets/README.md`). The keychain ships with the folder: the server reads it once at startup (`PRESETS_DIR`, by default the repository's `presets/`) and serves it in `/config.json`; the page checks every file with the SDK's rules and treats a folder that fails them as empty. A preset applies only when it lists the requesting origin and has a scope for the account's network; then its scope and spending limits replace the request's, the approval screen shows the preset's name and description of each call, which opens on its contract, address and entry point (without a preset the addresses and entry points are always in sight), and the answer tells the app what the session covers. A preset the keychain does not have, or that does not list the origin, refuses the request. A preset with no scope for the network, or a request that overrides its preset, falls back to the request's own scope with a note that it is unverified, and with the stricter rule for token calls (above). A preset may include token calls no spending limit covers; the approval screen then warns about them. The account page names the calls of a session the same way, by the preset for the origin it was recorded with. The user approves in every case; a preset never approves anything by itself.

The account contract cannot list its sessions, so the keychain keeps a record of each one in the session registry (`../sdk/src/registry.ts`; the server is the backend's). The registry only helps to find sessions. What the page shows is read from the account:

- A record is shown only if its session exists on the account and has not expired. Records of dead sessions are removed from the registry in the background.
- The expiry, the transaction count and the fee cap are the account's. Each call in the record is shown only if the account confirms the session may make it. Spending limits are the account's, for every token the record names or the session may spend.
- If the account holds more permissions for the session than the record accounts for, the page says so. If the session may spend a token with no limit, or holds a token call no limit counts, the page says so.
- The site's origin and the name it gave are not on chain. They are what was recorded at approval, and are written as text.

**When the registry cannot be reached at approval.** The session is real once the account has it, so the user goes back to the app regardless; the keychain waits at most five seconds for the registry. The record is written to this device's storage before the registry is asked and removed once the registry has it. If the registry failed, the account page on this device still lists the session from that copy, says that Kamui's list could not be loaded when that is the case, and sends the record again on each visit until it is accepted. A session approved this way does not show on the user's other devices until then.

The same holds when the registry answers but refuses the record. A full registry (`REGISTRY_FULL`, 50 live records for an account) leaves the session on this device, and the page says the list is full. A session that expired before its record got through (`SESSION_EXPIRED`) is dropped: there is nothing left to list.

**The registry is untrusted display data.** Its requests are signed by this device's key over the whole record, and the server accepts each signed request once, so a record cannot be altered or re-sent by someone who sees it in transit. The server itself can still answer anything. Nothing the keychain does with a session depends on a record being right: a record only tells it which session keys to look up on the account, and supplies the site's origin and name, which are shown as text and may be wrong. Session keys are compared by value, never as strings.

**"Revoke"** sends one sponsored call from the account, `revoke_session_key`, signed by this device's key, and then removes the record. **"Revoke all sessions"** sends `revoke_all_sessions` after a confirmation. It needs nothing from the registry, so it works when the registry is empty, wrong or down, and it is the way to end a session that is not listed.

## NFTs

`src/nfts.ts` (the pages) and `src/nft-reads.ts` (the reads and checks). The account page shows and sends NFTs (ERC-721 and ERC-1155) from the collections the operator lists, and has no NFT part when the list is empty, which is the default:

```sh
NFT_COLLECTIONS=erc721:0x…,erc1155:0x…   # or <CHAIN>_NFT_COLLECTIONS; the same value on the API
```

- **Only listed collections.** An NFT from any other contract is not shown, so one sent unasked to lead someone to a site never appears here. The API pays to send from its own list ([FUNDING.md](../services/backend/FUNDING.md), "Owner-authorized wallet maintenance").
- **No pictures or descriptions.** The page does not read `token_uri` and loads nothing it points to: whoever hosts it would learn the visitor's address and what they hold. The collection's `name()` is the one text shown. It is cleaned of control, invisible and direction-changing characters, cut at 40, written as text, and shown with the contract's address.
- **What is read, and when.** Nothing until "Show my NFTs" is clicked; then the page's RPC node sees the account and the collections. For ERC-721: the balance, then the ids from `token_of_owner_by_index`, or else from the transfer events to the account. For ERC-1155: the ids from the transfer events. Each id is then confirmed with the collection. The events are read newest first, in pieces of 81,920 blocks (public nodes stop there), back to the collection's first block or for about 25 million blocks. The page lists at most 50 NFTs of a collection. When it may have missed some it says so, and takes an id typed by the user. It always takes one for an ERC-1155 collection: such a contract has no count to compare with, and an older one may announce transfers in a form the page does not know.
- **Who receives it.** Refused: a value that is not an address, a mixed-case address whose checksum is wrong, the account itself, the collection, and an address with nothing deployed. A contract that does not declare the account interface (SNIP-6) gets a warning on the approval screen, and the user decides.
- **The approval screen** shows the collection, the id, the amount for ERC-1155, the network, who pays, and the collection's and the recipient's addresses in full. Approving signs one transaction, kept like a site's approval (`src/submissions.ts`), so approving again after a lost answer does not send twice.
- **Afterwards** the page asks an ERC-721 collection who owns the NFT, and does not say "sent" when it still names this account.

## Pages

| Page | What it does |
|---|---|
| `/connect` | Receives an app's request for a session, then sign-in if needed, then the approval screen. |
| `/execute` | Receives an app's request for one transaction, then sign-in if needed, then the approval screen. |
| `/sign` | Receives an app's request to sign one message, then sign-in if needed, then the approval screen. |
| `/callback` | Where the issuer returns after a sign-in. |
| `/guardian` | Opens a link from somebody else: a guardian approves a recovery, or an approval comes back to the browser that asked; a friend accepts an invitation, or their acceptance comes back to the owner. Only the last one needs a sign-in. |
| `/` | Sign-in, with Google or Apple and optionally a recovery file. Then the account: device keys with removal, NFTs from the listed collections, sessions with revocation, the recovery file, and "forget this device". |

## Languages

The keychain speaks English and Spanish, and has an Arabic table that awaits its native
reviewer. Every sentence a page shows comes from a string table in [`src/i18n/`](src/i18n/):
`en.ts`, `es.ts` and `ar.ts`, all typed by `strings.ts`, so a table with a missing key, an extra
key or the wrong parameters does not compile. The Spanish was reviewed by a native speaker on the
team and is served everywhere. The six sentences added with prover v2.1.0 (running out of
memory, and proving on a phone) and `provingSignInStale` still await that review in Spanish. The Arabic (Modern Standard Arabic) is the first right-to-left
table: with it the page is `lang="ar"` and `dir="rtl"`, the layout mirrors, and addresses, hashes
and origins stay left to right in their `<bdi dir="ltr">`. Until a native speaker has reviewed
it, it is in `UNREVIEWED` in `src/i18n/index.ts` and served only where the operator sets
`KAMUI_UNREVIEWED_LOCALES=ar` (comma separated for several; a name with no unreviewed table
refuses to start): a review deployment, or the tests, which exercise it as the right-to-left
case. The hosted keychains do not set it. The server writes the languages it serves on
`<html data-locales>` and in `/config.json` (`locales`); the page chooses among those before
it fetches anything. The code never writes a sentence inline; it reads `t`, the active table
(`src/i18n/index.ts`).

**How the language is chosen.** Before the first page is drawn (`src/context.ts`), the keychain
takes the app's `lang` from the request (BCP 47, at most 35 characters, ignored when not well
formed; see [the protocol](../docs/reference/protocol.md#connect)), but only when the browser's
`navigator.languages` lists that language too, in any region; then the browser's languages in
order. Each is matched by its exact tag, then by its base language (`es-MX` finds `es`); when
none matches, English. The app's choice counts only among the languages the player reads, so a
site cannot put the approval screen and its warnings in a language the player does not
understand; it still lets a Spanish app win over a browser that lists English first and Spanish
second. The account page, with no request, follows the browser. The request's language survives the trip to the issuer with the pending request. The
page sets `<html lang>` to the table it uses and `<html dir>` to that table's direction (`rtl`
for Arabic, Hebrew, Persian and Urdu), so the direction always agrees with the words: an Arabic
browser gets the Arabic table right to left, and an app in Hebrew gets English left to right
until there is a Hebrew table. There is no language switcher: the app or the browser decides.
`/config.json` lists the available tables in `locales`.

**Adding a language.** Follow [Languages](../docs/guide/languages.md#add-a-language): one table in
`src/i18n/`, one line in `UNREVIEWED` in `src/i18n/index.ts`, and a review by a native speaker
before it moves to `REVIEWED`. `i18n.test.ts` checks every registered table.

**Bidi rules for values.** A machine value (an address, a felt, a hash, an amount with its token,
an origin, a chain id, calldata) is always drawn left to right and isolated from the sentence
around it, so a right-to-left sentence never reorders its characters:

- In an element, use `code()`, `addressCode()`, `copyable()` or `transactionLink()` from
  `src/ui.ts`; a `code` element is `dir="ltr"` with `unicode-bidi: isolate`.
- Inside a sentence, pass it through `ltr()` from `src/bidi.ts` before it goes into the table's
  function, and a name a site or a wallet chose through `isolate()` (its own direction).
  `el()`, `status()`, `table()` and `setText()` draw those marks as `<bdi>` elements; the marks
  never reach the text a reader or a test sees, and a value loses any mark it carries before it
  is wrapped, so a name a site chose cannot end its own isolation.
- Numbers go through `formatNumber()` and token amounts through `formatAmount()` (`src/time.ts`),
  which use the page's language for digits and separators and keep the SDK's rounding. Counts
  and dates in Arabic use the digits `Intl` writes for the browser's Arabic (Chrome writes `ar`
  with Western digits, some regional variants with Arabic-Indic ones); an amount keeps the SDK's
  ASCII digits, so where the page's digits are not ASCII it keeps ASCII separators too rather
  than mixing the two. Dates
  use `Intl` with the page's language, in the browser's regional variant when it has one
  (`es-MX` dates for a Mexican browser reading Spanish).
- The stylesheet uses logical properties only (`padding-inline-start`, `inset-inline-start`,
  `text-align: start`), so the layout mirrors with `dir="rtl"`. Fonts fall back to Noto Sans
  (Arabic, Hebrew, Thai) and the system font after the theme's, and lines are tall enough for
  Vietnamese stacked diacritics.

Two kinds of English stay in the code on purpose: the protocol reasons a site receives (`denied by
the user`, `refused by the keychain: ...`), which apps switch on, and a few English messages that
`src/explain.ts` matches as codes (the prover's `Browser proving ...` errors), which it turns into
a sentence from the table.

## Theme

How the keychain looks is a theme folder: `theme/tokens.css` (custom properties, the only thing
`style.css` reads) and `theme/fonts/`. An operator mounts a folder of their own and points
`KAMUI_THEME_DIR` at it; `KAMUI_THEME` picks `auto` or any theme the folder offers. The contract
and the JSON token source are described in [theme/README.md](theme/README.md).

## Run

With the backend api and the pepper service running locally (see `../services/backend/README.md` and `../services/pepper/README.md`):

```sh
bun install
bun scripts/prover-assets.ts # fetch and verify the pinned browser runtime
bun run server.ts      # http://localhost:5173
```

`../apps/demo-dapp` is a small app that connects through it. Settings come from the backend's local files. The Google OAuth client must allow `http://localhost:5173/callback`, and the pepper service must allow `http://localhost:5173` as an origin. The session registry is reached through `/api/registry/sessions`, so the backend must serve it.

## Tested

- **The protocol,** its refusals and the app-side helpers: `../sdk/test/keychain.test.ts`.
- **The pages and key storage, in three browsers:** UI tests in `tests/`, with a Playwright project each for Chrome (the installed one), Firefox and WebKit (Playwright's builds), plus an opt-in real Worker runtime test. CI runs Chrome's engine on every change, and Firefox and WebKit on pull requests, where they do not block yet. They run the real keychain server, page, storage and content security policy, and replace everything outside the keychain (the chain, the backend, the session registry, the pepper service and the issuers) with fakes at the network level. They cover:
  - sign-in with Google and with Apple, polling a slow recovery through a dropped connection, a remembered device, a stale sign-in page, a key removed elsewhere, an error from the issuer, and no Apple button without an Apple client id; a full account naming the owner a sign-in would replace, refused and accepted, and a node that cannot read the owners or the returning-sign-in check answered with a retry, never with a guess;
  - sign-in with a recovery file: the pepper service never contacted, the file a device downloads signing another device in, how the file is stored during the trip, and files refused for another user, network, class, application or issuer, or for not being a recovery file;
  - how the key is stored, and forgetting the device;
  - approving and denying a signed message: the origin, domain and every value shown, markup shown as text, an owner signature the fake account verifies, and the messages the keychain refuses (an outside execution, another network, another site);
  - where things are on a request page (`tests/layout.spec.ts`): Approve and Deny in sight at every scroll position on phones, in the popup and on a desktop, no control cut, covered or under 44 px, an error over the buttons, and Approve inactive until the last call of a transaction, the last field of a message or the last spending limit and warning of a session has been in view; on the sign-in page, every way in in sight or one click away, the running step told apart, and the way out of a cancelled or failed sign-in in sight; on the account page, two columns where they fit, sections that stay open when an action draws the page again, and no warning behind a click;
  - approving and denying a session or a single transaction, the requests the keychain refuses, how token calls and amounts are described for tokens and for contracts that do not answer like one, an app name containing markup;
  - the session list: a session recorded at approval with an owner signature the fake registry verifies, revocation sending exactly `revoke_session_key` for that key, "Revoke all sessions" with a registry that is down or empty, a registry that is down or full at approval, keys formatted differently from the account's, a record whose session does not exist or has expired, markup in a recorded origin or name, malformed records, and a record that disagrees with the account;
  - removing a device, the recovery file download, and the content security policy;
  - guardians (`tests/guardians.spec.ts`, `tests/guardian-recovery.spec.ts`): a faked Starknet wallet is proposed and, after the timelock, added as a guardian; the threshold is shown; a recovery in flight is cancelled; a removal is proposed. On a fresh device the same wallet, as the only guardian, approves a recovery onto a key made there, the faked backend route relays it, and after the delay the device completes it and is signed in; an account without guardians is told so.
  - guardians on other devices (`tests/guardians-elsewhere.spec.ts`): each person is a browser of their own over one fake chain. Two guardians, one with a Starknet wallet and one with an Ethereum wallet, open the request, compare the code, approve and send an answer, and the last one starts the recovery; wrong, cut, repeated and late answers, a wallet that is not a guardian, a relay that cannot pay yet and one whose answer is lost. Two friends accept one invitation, and the owner adds them once the codes match.
  - the waiting period and keeping the sessions (`tests/waiting-period.spec.ts`): the setting and its request, a sign-in that waits, finishes, is cancelled or is finished by somebody else, the notice on another device, and a passkey added with and without the sessions
  - pending recoveries (`tests/pending-recovery.spec.ts`, `recovery-controller.test.ts`, `../sdk/test/pending-recovery.test.ts`): each box with its exact text, both kinds at once, the exact bounds of the waiting and completion windows, a recovery that can no longer be completed, an unknown class, a failed and a slow read; a cancel with a device key and with a passkey, a dismissed prompt, a refused payment, a lost answer, a send still on its way, two clicks and two tabs, a recovery completed just before the cancel, another one started after a lost answer, a node that is behind; each request unchanged after a cancel, and approved without one; owners changed from elsewhere and from this browser, both in one block, a login stored before the change is followed, a device that is no longer an owner, and a stored record that cannot be read;
  - wallets as owners (`tests/wallets.spec.ts`): a faked Starknet wallet announced the way extensions do adds itself as a co-owner and is refused when already an owner or on another network; a faked `window.ethereum` enables the EIP-191 kind through the registry, executes it after the timelock and is added, with the public key the signature recovers to.
  - paying the network fee from the account once Kamui's budget is spent (`tests/own-fee.spec.ts`, `fees.test.ts`): the fee and its most shown before anything is signed, and exactly that most signed; a no, no STRK, too little STRK and any other refusal send nothing; a lost answer approved again and sent once; a passkey owner;
  - NFTs (`tests/nfts.spec.ts`, `nft-reads.test.ts`): the send and approval screens in Spanish and in Arabic, right to left; an ERC-721 and an amount of an ERC-1155 listed, reviewed and sent with the exact call; a lost answer approved again and sent once; each refused recipient and the warning for a contract that is no account; a name with markup and hidden characters, and no request to any other host; an NFT with no standard event, a collection that cannot be read and one that ignores the transfer; and no way to send when Kamui pays no fees;
  - reviewed presets (`tests/presets.spec.ts`, with a test registry in `tests/presets/`): a request naming its preset shown by the preset's names with the addresses still visible, the session covering the preset's scope and the account page using the same names; a preset with a spending limit; a preset from an origin it does not list, and one the keychain does not have, refused; a preset with no scope for this network and a site overriding its preset, both shown as unverified; and a request naming no preset unchanged.
  - the state a login proof is expected to read (`known-state.test.ts`, `tests/execution-worker.spec.ts`): fetched before the first execution, with each pinned release's own pipeline and a made-up node; a read nobody expected, a wrong expectation, a refused request and a false value all end in the same result as without it; and both Workers loading before the block is known, and an early failure reported by the proof;
  - token calls no spending limit covers (`token-calls.test.ts`, `tests/keychain.spec.ts`, `tests/presets.spec.ts`): each listed entry point, a limit set on an NFT contract, a contract that cannot be read, a renewal and an overridden preset, all refused; a reviewed preset that lists one, approved with a warning; and a live session that holds one, flagged on the account page;
  - passkeys, in all three browsers (`tests/passkey.spec.ts`: in Chrome a virtual authenticator through Chrome DevTools, so the browser's own WebAuthn stack runs; in Firefox and WebKit the software authenticator in `tests/software-authenticator.ts`, which answers the same `navigator.credentials` calls from the test process with ES256 keys, a `none` attestation, strict client data and DER, and the same refusals): adding a passkey as an owner, replacing the browser's key with a passkey in one transaction (the vault then holds no private key, the recovery file stays, the passkey signs a sponsored call) and a refused sponsorship leaving the key in place, a second registration excluded, signing in with the passkey on a forgotten device without a login, a message and a sponsored call signed with the envelope and accepted by the fake account's P-256 check, an authenticator without user verification refused, and a passkey removed from the account refused at sign-in.
- **Live on Sepolia** on 2026-11-12, through the demo app: sign-in on a new device, the approval screen, a sponsored session call, a call outside the session refused by the account, and the device list ([`spikes/s1/results/RESULTS.md`](https://github.com/starknet-innovation/kamui/blob/c0c664394f70989050479a94a7456f82116c6bbc/spikes/s1/results/RESULTS.md) (archived), run 6); and one transaction approved in the keychain (run 7).

```sh
bun install
bun scripts/prover-assets.ts # fetch and verify the pinned browser runtime
./node_modules/.bin/playwright install firefox webkit   # once; Chrome is the installed one
bun run test                                            # set BUN to the bun binary if `bun` on PATH is older than 1.2
./node_modules/.bin/playwright test --project=firefox   # one browser
scripts/playwright-linux.sh webkit                      # WebKit inside Playwright's Linux image (Docker), for a macOS whose WebKit build is frozen
```

The browser tests found three things, all fixed: a refused request stayed in the address bar; the page waited five seconds before its first look for a transaction (now two, and configurable with `POLL_MS`); and after a declined confirmation or a recovery file download every button on the account page stayed disabled until a reload.

### Browsers

Before the client-proving migration, every case passed in Chrome, Firefox and WebKit; CI then covered Chrome only until 25 December 2026, when Firefox and WebKit were added on pull requests. The client-proving UI tests use a prover test double; they do not demonstrate that Firefox or WebKit can generate real memory64 proofs. Firefox 162 did make one outside the suite, on 24 December 2026. The pre-migration run had one installed-Chrome context close during the slow-recovery test. Client-proving validation and reruns are recorded in [CLIENT_PROVING_VALIDATION.md](CLIENT_PROVING_VALIDATION.md). The points that could have differed did not: a `CryptoKey` that cannot be exported is stored in and read back from IndexedDB in all three, the app's origin arrives in `document.referrer` in all three with default settings, and the recovery file downloads in all three. The one change was in the fakes: WebKit cannot be handed a 302 as a faked answer, so the fake issuers answer with a page that navigates.

What this does not show:

- **WebKit is not Safari.** Safari's script-written storage policy counts seven days of Safari use without interaction with the site, not seven calendar days. Native Safari 27.2 vault reload/non-exportable key mechanics passed on an isolated loopback fixture; explicit storage-loss consequences passed against browser fakes. A naturally elapsed purge on a reviewed HTTPS origin is still pending. The sign-in/account pages warn about local key loss and keeping the pepper recovery file outside the browser. See [SAFARI_STORAGE.md](SAFARI_STORAGE.md) for evidence, limits and the follow-up procedure.
- **Private windows** were not tried in any browser. Storage there is short-lived at best.
- **Referrer settings.** A browser or an extension set to send no referrer makes every request look like it came from nowhere, and the keychain refuses it. This is by design, and the user is told the likely causes: a privacy extension, a browser setting, or the site's own referrer policy.
- **Mobile browsers**: a Pixel 7a made the proof alone in a [measurement run](CLIENT_PROVING_VALIDATION.md), and a Galaxy S24 Ultra (12 GB, Chrome 159) created an account on mainnet with a whole Google sign-in; an iPad Air and an iPhone 12 signed in to that account with a synced passkey. Nothing else on a phone was tried.

## Not done

- **Google-only live checks passed** on Sepolia: revoke-all, stale-device removal, and recovery-file sign-in with pepper stopped ([`spikes/s1/results/run-10-device-session-recovery.md`](https://github.com/starknet-innovation/kamui/blob/c0c664394f70989050479a94a7456f82116c6bbc/spikes/s1/results/run-10-device-session-recovery.md) (archived)).
- **A new account on a phone.** iPhones, iPads (except, on Sepolia with v2.1.0 or later, those that report 8 cores) and, on every prover release before v2.1.0, all phones and any browser without memory64 are not offered the login proof, so a new user cannot create an account there; an existing user signs in there with a synced passkey. One 8 GB Android phone did make the proof in a [measurement run](CLIENT_PROVING_VALIDATION.md), with about 100 MB of memory to spare, so phones stay excluded on those releases. v2.1.0 and later (off by default) offer it in Chrome on an Android phone with 8 GB; a sign-in with a test key worked on one such phone with v2.1.0. A Google sign-in on a real phone (a 12 GB Galaxy, v2.3.1, a new account on mainnet in 149 s of proving) and a passkey synced through iCloud Keychain to an iPad and an iPhone have been tested once each ([CLIENT_PROVING_VALIDATION.md](CLIENT_PROVING_VALIDATION.md)); an Apple sign-in on a phone, a phone with 8 GB on v2.2.0 or later and Google Password Manager have not. The browser tests fake the phone with the client hint and use one authenticator. On a computer, Firefox and Safari are offered the sign-in when they have memory64, or threads from v2.1.0 on. Firefox 162 made one proof with the standard module.
- **Naturally elapsed Safari storage expiry**, private windows and mobile browsers (see Browsers above). Native Safari mechanics alone are not a production browser-support sign-off.
- **Starting an override recovery.** The keychain shows and cancels one that is pending on the account; it cannot start or complete one, and none has been cancelled from it on a live network. Apple is outside the current Google-only scope; its existing implementation remains unchanged.
- **No token list, by design.** Kamui does not vouch for tokens: every token is shown by the symbol and decimals its own contract gives, with its address, and only STRK is built in. Two contracts can give the same name, so the address is what tells them apart.
- **A single transaction never pays its own fee.** The keychain has it sponsored, or with `send: 'app'` hands the signed call to the app's server to send. There is no path for the account to pay its own fee from the keychain.
- **Sessions the registry does not know.** A session approved while the registry was down shows only on the device that approved it until the record gets through, and a session whose record is lost shows nowhere. "Revoke all sessions" still ends them.
- **The registry trusts the keychain's clock** to within five minutes. A device whose clock is further off cannot list or record sessions; the page then says the list could not be loaded.
- **Popup mode with a sign-in inside it.** CI runs popup mode in Chrome, and on pull requests in Playwright's Firefox and WebKit, against the fake issuer. Safari 26.6, Firefox 162 and Chrome on an Android phone each approved a session in a popup against the mainnet keychain with the account already signed in ([docs/guide/popup.md](../docs/guide/popup.md#limits)); Google's real sign-in inside the popup was run once, in Chrome on a Mac: the login went through and the user's denial reached the page. An approval after it, and that sign-in in other browsers, are not verified.
- **Moving the origin.** `KEYCHAIN_PUBLIC_ORIGIN` pins the hosted origin and the callback under it (`<origin>/callback`). It must be a bare HTTPS DNS origin, with no credentials, path, query or fragment; without it, local development uses `http://localhost:${PORT}/callback`. Request `Host` and forwarding headers never select the callback. Stored device keys are scoped to the origin, so moving it requires a new-device sign-in for every user. Keep the same Google OAuth client when you move: a different client, pepper or account class derives a different account. The deployed values are in [infra/gcp](../infra/gcp/README.md).
- **Sponsorship** can use the Kamui relayer or the optional separate AVNU transport. AVNU was tested on Sepolia; external fee/spending controls still need operator review (`../services/backend/PAYMASTER.md`).

## Lean production image

`Dockerfile` builds browser JavaScript ahead of startup and includes the complete verified prover assets/notices. Production mode reads only explicit public configuration, never the backend developer secret file. Its `/api` proxy allows exact routes/methods, bounds bodies and outbound time, strips arbitrary response headers and forwards caller sponsorship credentials only on `POST /api/sponsor`. It does not inject a privileged token. Owner-authorized wallet management uses `/api/wallet/sponsor` with a separate default-off PostgreSQL wallet budget; ordinary app calls still require approved-app sponsorship; local browser tests use mocked services.
