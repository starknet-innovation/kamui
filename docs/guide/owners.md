# Owners

An owner is who may act as the account: send its transactions, approve and revoke sessions, add and remove other owners, sign messages in its name. An account has up to five owners. A Google or Apple sign-in on a new device adds that device's key, and when the account already has five owners it replaces the oldest one, whatever its kind; the keychain reads the owners first, names the one that would go and asks before the device is added. Each one is a pair `(kind, pubkey)`: the kind says which verifier class checks its signatures, the key is what that verifier checks them against. Any change of owners revokes every session on the account; your app learns about it as described in [Sessions](/guide/sessions#being-told-when-it-ends).

When all five slots are taken, a completed guardian recovery also replaces the owner that was added first, whatever its kind, and the keychain does not ask first, because anyone can finalize a recovery; adding a passkey or a wallet from the keychain's account page is refused instead, until an owner is removed. Users should remove the device keys they no longer use.

Most apps never touch owners: they hold a session key and let the keychain deal with the rest. Read on if you show who owns an account, verify owner-signed messages, or let a user act as an owner from your own page (a passkey, a Starknet wallet).

## Kinds

| Kind | Who | Key stored | Signs |
|---|---|---|---|
| `STARK` | A device key: the Stark key the keychain made in the browser at sign-in, or a key a recovery produced | `[pubkey]` | `[r, s]` on the Stark curve |
| `WEBAUTHN_P256` | A passkey: a P-256 key in a platform authenticator or password manager | `[x_low, x_high, y_low, y_high]` | A WebAuthn assertion: authenticator data, client data and an ECDSA signature |
| `STARK_SNIP12` | A Starknet wallet (Ready, Braavos) | `[stark_pubkey, wallet_address]` | `[r, s]` over the SNIP-12 `Approval` typed data |
| `EIP191_SECP256K1` | An Ethereum wallet (MetaMask, Rabby, Coinbase Wallet) through `personal_sign` | `[x_low, x_high, y_low, y_high]` | `[r_low, r_high, s_low, s_high, y_parity]` over the EIP-191 digest of the hash |

The verifier for each kind is pinned in the account class; `KamuiReader.verifierClass(kind)` returns it, `0` for an unknown kind. `OWNER_KINDS` holds the four short strings and `ownerKindName(kind)` the words an approval screen uses: "device key", "passkey", "Starknet wallet", "Ethereum wallet". The four kinds are fixed per class: a new kind means a new account class, which an existing account gets only through an [upgrade](/guide/account-classes#upgrades-in-place), if its class can be upgraded.

### The sign-in is an owner too

The Google account a user signed in with stays able to add an owner for the account's whole life: a fresh login for the account's own keychain adds the signing-in device's key at once, with no delay and no confirmation from the owners already there. Passkeys and wallets added as owners do not restrict that path. Every owner on this page protects a user against losing a device; none of them protects against losing the Google account. See [What a Kamui account trusts](/guide/limitations#what-a-kamui-account-trusts).

## The envelope

A device key signs the way it always has: `[r, s]`, two felts, nothing else. Every other kind signs an **envelope**:

```
['KAMUI_SIGNER_V1', slot, kind, ...payload]
```

- `slot` is the owner's position in the account's set, 0 to 4. Read it with `KamuiReader.ownerSlot(kind, pubkey)` right before signing and never cache it: it changes whenever the owners change, and a stale slot is a refused signature.
- `kind` routes the payload to its verifier.
- The envelope is 5 to 128 felts. A device key's payload in an envelope is 5 felts and the account accepts it; the untagged `[r, s]` is the same signature. A 4-felt signature is always a session's, never an owner's.

Everything that accepts an owner's `[r, s]` accepts the envelope: `is_valid_signature`, `execute_from_outside_v2`, the session registry and the keychain's sponsored management route. Treat a signature as opaque and verify it on chain; never decide by its length what kind of signer made it.

## Signing as an owner

```ts
interface OwnerSigner {
  kind: string;       // one of OWNER_KINDS
  pubkey: string[];   // what the account stores for this owner
  sign(messageHash: string): Promise<string[]>;  // the kind's bare payload; the envelope is added by the caller
}
```

Four factories make one: `starkOwnerSigner(privateKey)`, `passkeyOwnerSigner({ credentialId, publicKey, rpId, origin })`, `walletOwnerSigner({ account, chainId, starkPublicKey, walletAddress, signTypedData })` and `evmOwnerSigner` for an [Ethereum wallet](#ethereum-wallets-as-owners). Each function that took an owner's private key has a sibling that takes a signer and a slot and produces the envelope: `signNewOwnerWith`, `ownerOutsideExecutionWith`, `ownerSignTypedDataWith`, `signRegistryRequestWith`. The functions you already use with a device key are unchanged.

`createOwnerAccount({ provider, address, owner, slot })` is a starknet.js `Account` driven by any owner. A fee estimate normally signs the transaction too, and for a passkey that is a second authenticator prompt on every transaction. So this account estimates with a placeholder signature and validation skipped, and adds the kind's `__validate__` cost to the bounds (`OWNER_VALIDATE_GAS`: 2M L2 gas for a device key, 100M for a passkey, 3M for a Starknet wallet, 60M for an Ethereum wallet; measured on devnet at 1.4M, 89M, 1.5M, and 25.6M for an Ethereum wallet's whole transaction). The user is prompted once, at `execute`.

<<< @/snippets/owners/passkey.ts

A passkey verification is heavy: 50 to 90M L2 gas on mainnet, against about 2M for a device key. Sponsors see it in their fee bounds; see the [mainnet evidence](https://github.com/starknet-innovation/kamui/blob/main/contracts/docs/mainnet-proof.md) for the receipts.

## Passkeys

`registerPasskey({ rpId, rpName, account, label })` registers a passkey on the device's authenticator for the keychain's host as relying party: ES256 only, resident (discoverable), user verification required, no attestation. The account address is the credential's user handle, so a later sign-in on another device can find the account from the passkey alone. It returns the credential id, the public key (checked to be on the curve) and whether the authenticator said the credential is discoverable; nothing is sent to the chain. `excludeCredentialIds` keeps a second click from registering a second passkey on the same authenticator.

On a new device, `discoverPasskey({ rpId })` asks the authenticator for any passkey it holds for the host, with no credential named, and returns the account from the user handle plus an assertion over a random challenge. An assertion does not reveal its public key, so `findPasskeyOwner(candidates, assertion)` verifies it against the account's `WEBAUTHN_P256` owners (from `KamuiReader.ownersDetailed()`) and returns the slot and key of the one that matches. The user handle is a hint; the account's owners are the authority.

`passkeyOwnerSigner(...).sign(hash)` asks the authenticator for an assertion whose challenge is the 32-byte hash, then checks everything the verifier class will check, so a payload the contract would refuse never costs a transaction: ES256; user presence and user verification flags; `clientDataJSON` starting with the exact prefix, the 43-character challenge at byte 36 followed by `",`; sizes within the verifier's bounds (authenticator data 37 to 256 bytes, client data 81 to 512); strict DER and a low-s signature. It also checks what the verifier leaves to the client: the relying party hash is the host's, the origin is the page's and not a cross-origin frame, the credential that answered is the one asked for, and the signature verifies under the registered key with Web Crypto before anything leaves the page. The authenticator's counter is reported through `onSignCount` so a client can warn about a cloned passkey; the contract ignores the counter on purpose.

In the keychain this is three flows. **Add a passkey**: a signed-in device registers one, the passkey signs its own acceptance, and the device key sends `add_owner_of_kind` through sponsorship. **Replace this device key with a passkey**: for an account whose only owner is the browser's Stark key, one sponsored transaction adds the passkey and removes the key, so the account is never without an owner and no private key stays in browser storage; the recovery file made at sign-in stays. **Use a passkey**: a device that holds the passkey signs in with it, with no login, no proof and no pepper service, and no session is ended. These flows are in the hosted keychain; passkey tests run in Chrome, Firefox and WebKit.

## Starknet wallets as owners

A Starknet wallet becomes an owner with the pair `[stark_pubkey, wallet_address]`: the Stark public key of the wallet account's signer and the wallet's address. To act, it signs the SNIP-12 typed data `Approval { Wallet, Hash }` under the domain `{ name: 'Kamui', version: '1', chainId, revision: '1' }` through `wallet_signTypedData`, where `Wallet` is the Kamui account and `Hash` the message being approved. `approvalTypedData(chainId, account, hash)` builds it.

<<< @/snippets/owners/wallet.ts

The wallet's answer is normalised to one `[r, s]` from the registered key: a bare `[r, s]`, or the `[1, 0, pubkey, r, s]` a single-signer Argent or Ready account returns. Anything else is refused, which means a wallet with a guardian or a second signer cannot be an owner today. The selected account is compared with the registered address before and after signing when `selectedAddress` is given. Two things to tell your users: the wallet shows only the domain, the Kamui account and a hash, so the owner approves an opaque value; and the wallet must be on the Kamui account's network. `readStarkPublicKey(provider, walletAddress)` reads the signing key from the wallet contract (`get_owner`, then `get_public_key`).

From the keychain, a signed-in device adds a wallet extension found in the browser from the account page ("Wallets"): the wallet signs its acceptance once and the device key sends the change. The same page adds an Ethereum wallet; see below.

## Ethereum wallets as owners

An Ethereum wallet owns an account with its uncompressed secp256k1 point. The wallet never shows that point to a page, so `evmOwnerSigner` learns it from the first signature the wallet makes: sign the ownership acceptance with `signNewOwnerWith`, and `pubkey` is ready for `addOwnerOfKindCall`. Every later signature is checked to recover the same key and the address the signer was created for; a wallet with another account selected is refused.

<<< @/snippets/owners/evm.ts

From the keychain, "Add an Ethereum wallet" appears on the account page when the browser has an Ethereum wallet and the account accepts EIP-191. The verifier classes are pinned in the account class when it is compiled; there is no registry or proposal that can add a kind to an account once it is deployed. An account whose class lacks the EIP-191 verifier and cannot be upgraded never gains it: adding an Ethereum owner or guardian then means a new Kamui account of a class that has it. [Account classes](/guide/account-classes) describes the move.

Signing uses `personal_sign` (kind `EIP191_SECP256K1`), which hashes our 32-byte hash behind the `\x19Ethereum Signed Message:\n32` prefix; the wallet shows that hash as hex, so the owner approves an opaque value, as with a Starknet wallet. The verifier recomputes the digest on chain from the hash the account passes it, recovers the point from `[r, s, y_parity]` and compares it with the stored one; `s` is folded to low form by `parseEvmSignature` before it leaves the page.

## Adding and removing owners

A new owner accepts first: `signNewOwnerWith(signer, account, anchor)` signs `poseidon('StarkNet Message', 'accept_ownership', account, anchor)` in the new owner's own format, with `anchor` from `KamuiReader.ownersAnchor()`. The anchor changes with every change of the owner set, so an acceptance cannot be replayed on another account or after any later change. `addOwnerOfKindCall(account, kind, pubkey, acceptance)` is the call; it must be sent by the account itself, signed by an existing owner, which in the keychain means an owner-signed outside execution through its sponsored management route.

`removeOwnerOfKindCall(account, kind, pubkey)` removes an owner by the key the account lists it under (`ownerKey`: the key itself for a device key, `poseidon(kind, ...pubkey)` otherwise). The last owner can never be removed. Both calls revoke every session.

## Version 2 of the class: two choices for the user

::: warning On Sepolia only
Version 3, which the hosted Sepolia keychain creates accounts with, has both choices too. Mainnet serves neither version. The keychain shows them only for an account that runs version 2 or 3, and both are off until the user makes them. They were tried on a separate Sepolia setup with test sign-ins, not yet on the hosted keychain. `accountClassVersion(provider, account)` tells which version an account runs.
:::

**Keeping the sessions when a key is added.** An owner who adds a passkey or a wallet can keep the sessions, so a player who adds a passkey is not cut off from the game. The call is `addOwnerKeepSessionsCall`, with the arguments of `addOwnerOfKindCall`. Only an owner that signs the addition has this choice. A sign-in on a new device, a recovery and a removal always end every session.

**A waiting period for new devices.** By default a Google or Apple sign-in on a new device adds that device at once. An owner can make it wait, from 1 to 7 days (`setLoginDelayCall`). Meanwhile the account page of every signed-in device shows the sign-in, and any owner can cancel it. Once the period is over, the new device finishes with one press, within 7 days.

- Turning the period on, off, up or down takes 48 hours, or the period in force if that is longer, so a stolen sign-in cannot switch it off. Any change of owners before then drops the request.
- A user who lost every device waits too: they sign in on a new device, come back after the period in the same browser, and finish.
- It has a cost. Somebody who holds one of the owner keys can cancel each sign-in, and so keep the user out, with less effort than without a waiting period.
- Nothing is sent to the user when a sign-in waits. They see it when they open the keychain, or above the next request of a site.

## What this means for your app

- **Sessions are unchanged.** A session signs `[session_pubkey, r, s, valid_until]` whatever kinds of owners approved it.
- **Owner-signed messages may be envelopes.** `finishSignMessage` and `signMessageWithPopup` return `[r, s]` from a device key or a 5 to 128 felt envelope from a passkey or a wallet. Verify with `verifyMessageSignature`, which asks the account, and store the array as it came.
- **Show owners by kind.** `KamuiReader.ownersDetailed()` returns `{ slot, kind, pubkey }` for each owner and `ownerKindName(kind)` the word for it; `owners()` still returns the keys the account lists, oldest first.
- **A change of owners ends every session**, including a passkey added or removed on another device. From version 2 of the class on, the user can keep the sessions when they add a key. `watchSession` reports it as `owners-changed`.
