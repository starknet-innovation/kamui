# Signers and guardians: what changed, what to look at

For the auditor of KamuiAccount. Covers the owner kinds, the pinned verifier classes and the
guardian recovery added in December 2026 (milestone 1 of the Chipi Pay engagement), updated to
reflect the fixed per-class verifier set (no runtime `IVerifierRegistry`). Sessions, spending
policies, social login and override recovery are unchanged and documented elsewhere.

## 1. What is new, in one screen

- An owner is `(kind, pubkey)`. The verifier set is fixed per `KamuiAccount` class: `STARK` (a
  device key, or the key a login adds, verified inline), `WEBAUTHN_P256` (a passkey, verified on
  chain), `STARK_SNIP12` (a Starknet wallet approving through `wallet_signTypedData`) and
  `EIP191_SECP256K1` (an Ethereum wallet approving through `personal_sign`). A STARK owner keeps
  signing `[r, s]`; any owner may sign the envelope `['KAMUI_SIGNER_V1', slot, kind, payload...]`.
- Every kind but `STARK` is verified by a separately declared class the account `library_call`s.
  The three verifier class hashes (`WebAuthnP256Verifier`, `StarkSnip12Verifier`,
  `EIP191Secp256k1Verifier`) are compile-time constants in `src/signer/classes.cairo`. There is no
  per-account runtime verifier registry (`IVerifierRegistry`). An account changes its set only by
  an upgrade to a later class (`src/upgrade.cairo`).
- Guardians are `(kind, pubkey, weight)` of any supported kind. They never sign transactions.
  Approvals whose weights reach a threshold start a recovery; seven days later anyone finalizes
  it, which adds the new owner the way a login does. Any owner cancels at once. Changes to the
  guardian set and threshold are timelocked (48 hours add and threshold, 24 remove).
- Owner add and remove stay immediate (plan D4). Every owner change still revokes every session
  (except `add_owner_keep_sessions`, version 2) and drops a pending override (D5), and now also drops a pending guardian recovery and every
  pending guardian or threshold proposal (section 4).

Source: haycarlitos/shhh-wallet-cairo (MIT, main `ab9a9e9`), live on Starknet mainnet since
April 2026 and the reference implementation of the pluggable-signer SNIP draft. Nothing is
copied unchanged; `THIRD_PARTY.md` lists each file and its changes.

## 2. Trust model

| Party | Can do | Cannot do |
|---|---|---|
| Any owner, any kind | Everything an owner could do before: sign transactions, add and remove owners, manage sessions, cancel recoveries, propose guardian and threshold changes | Skip a timelock; remove the last owner; add or change verifier classes at runtime |
| Guardians reaching the threshold | Start a recovery that adds one owner after 7 days | Sign a transaction; remove or lock an owner (a stolen owner key stays, and can cancel the recovery); finalize early; recover onto an existing owner or guardian; survive an owner's cancel or any change of owners, guardians or threshold |
| A pinned verifier class | Decide whether a signature of its kind is valid; and, because a library call runs in the account's storage, anything at all (section 4) | Be swapped or added at runtime; the three hashes are compile-time constants in `src/signer/classes.cairo` |
| The issuer account behind the sign-in (Google, Apple, Discord, Facebook or Twitch), with the pepper the pepper service returns for it | Add a STARK owner at once with a fresh login proof for the account's own `aud`: no delay, no owner veto, no notice beyond events, unless the owners set a waiting period (`set_login_delay`, version 2: 1 to 7 days, and any owner can cancel); on a full set the oldest owner of any kind is replaced (`social/component.cairo` `recover`, non-override branch; `owners.cairo` `add_recovered_owner`). Through another whitelisted `aud`, queue the same owner behind the 7-day `RECOVERY_DELAY`, which any owner can cancel | Shorten a waiting period, or get in before it ends. Be removed by the owners: the identity and `original_aud` are written once in the constructor and no entry point changes them. Owners of other kinds and guardians do not gate this path |
| The registry's `KEY_WRITER_ROLE` holder (a Foundation operated Cloud KMS key; a second one for the rotator, granted by governance on 21 December 2026) | Add an issuer key under a new `kid` at once (`registry.cairo` `set_key`); every pinned account accepts tokens under it until a revoker removes it, which with a known pepper is the row above for any account | Overwrite a `kid` that already holds a key (`KEY_EXISTS`); remove a key; upgrade the registry; grant or revoke a role |
| The registry's `DEFAULT_ADMIN_ROLE` and `REVOKER_ROLE` holder (one 2 of 3 multisig on mainnet) | Remove a key or a recovery audience at once; after a 48-hour on-chain announcement that a revoker can cancel: upgrade the registry, grant a new key writer, remove a revoker (`UPGRADE_DELAY`) | Skip the 48 hours; be refused on chain once they have passed. The delay is time to notice and warn, not a veto |
| The pepper service (Foundation operated; one Cloud KMS HMAC key, no backup, no rotation) | Compute the pepper, and so the address, of any `(iss, sub)` it knows; refuse or misdirect sign-in on a new device and account creation (`services/pepper/DESIGN.md`, section 2) | Sign for an account or move funds. Existing owners keep working if the service or its key is lost; a user's exported recovery file is the fallback for sign-in |
| Anyone | Execute a matured guardian or threshold proposal; initiate a recovery with valid approvals; finalize a ready recovery; clear an expired one | Change state without a matured proposal or valid approvals |
| A session | Only what its whitelist allows, never a self-call, never a blocked selector; spending limits meter only `transfer`, `approve`, `increase_allowance` and `increaseAllowance` on the token itself (`session/spending.cairo`) | Reach any owner, guardian or legacy registry function |

The last four rows are outside the account and are what the account trusts from the Foundation and the issuer. They are documented for users in `docs/guide/limitations.md`, "What a Kamui account trusts".

## 3. Signature paths

`__validate__`, `is_valid_signature` and `execute_from_outside_v2` route by the first felt
before any length rule: the tag means an owner envelope; otherwise 2 felts is a STARK owner and
4 felts a session. A tagged signature of length 4 is never a session, and `__execute__` applies
the session spending check only to untagged 4-felt signatures.

Envelope checks, in order: length in `[5, 128]`; tag; slot below `MAX_OWNERS`; the slot's kind
equals the envelope's kind and is non-zero; the slot is occupied. STARK payloads are checked
directly (`[r, s]`, range-checked by OpenZeppelin's helper). Other kinds go to
`verify_with_class`: a missing class, a panic, an error or any answer but `true` is `false`.

`is_valid_signature` is a view; it calls the pinned verifier from any caller. No path sets a
reentrancy flag around the call (section 5).

## 4. The verifier class is the trust root

A library-called class executes with the account's storage and address. It can read and write
any slot, emit events as the account, call out, reenter, and replace the account's class. Nothing
inside the account contains a malicious class, so the only control is which classes can run
(below).

Library calls are not a choice. Starknet's validation rules forbid `__validate__` from calling
functions in external contracts (so that one account's storage cannot invalidate another's
transactions), so a verifier deployed as a contract and reached with `call_contract` could not
check an owner signature on a transaction. A class the account `library_call`s is the only way
to verify a non-STARK signature in `__validate__`, and it comes with the account's authority.

Because the verifier class has the account's authority, `KamuiAccount` has no per-account runtime
verifier registry (`IVerifierRegistry`). The class is replaced only through `execute_upgrade`: a
move on the version list, approved by an owner, after 48 hours (`src/upgrade.cairo`). The verifier
set is fixed per `KamuiAccount` class:

- `STARK` is verified inline by `OwnersComponent` and needs no verifier class.
- `WEBAUTHN_P256`, `STARK_SNIP12`, and `EIP191_SECP256K1` map to compile-time class hash constants
  in `src/signer/classes.cairo` (`WebAuthnP256Verifier`, `StarkSnip12Verifier`,
  `EIP191Secp256k1Verifier`). `get_verifier_class(kind)` returns the pinned hash for those three
  kinds and `0` for every other kind.
- Adding a new verifier kind requires a new `KamuiAccount` class. A deployed account gets it by an
  upgrade. Accounts of the class live since 15 December 2026 have no upgrade entry point.

Before shipping a verifier class in `src/signer/classes.cairo`, review it for: no
`storage_write_syscall`, no `replace_class_syscall`, no `call_contract_syscall`, no
`emit_event_syscall`, no `send_message_to_l1_syscall`, no dependence on the caller, and full
consumption of its signature span. The three shipped classes meet this; `tests/test_signers.cairo`
declares each class and compares its hash with the constants in `src/signer/classes.cairo`.

Guardian and threshold proposals belong to the owner set that made them. `PendingOpsComponent`
keeps a generation counter that the account bumps on every change of the owner set (a key added,
removed or replaced, by an owner, a login or a guardian recovery), and every proposal records the
generation it was made in. Executing a proposal from an older generation fails with
`'Ops: owners changed'`, and such a proposal no longer counts as pending, so the surviving
owners can propose the same change again.

## 5. Reentrancy

There is no reentrancy flag. Earlier classes set `Owners_inside_verifier` around every verifier
dispatch, so that an honest class calling back into the account by mistake would be refused. It
was removed together with the runtime verifier registry (#95): the only classes that can run are
the three pinned in `src/signer/classes.cairo`, and each was reviewed to make no syscalls and no
calls back into the account (section 4). A flag would never have stopped a malicious class
anyway, since a library-called class runs in the account's storage and can clear it.

`OwnersComponent::assert_only_self` asserts only that the caller is the account. Every
account-only function in the owner set, the guardians, the sessions (through `HasAccountOwner`),
the spending policies and the social component goes through it.

Adding a verifier kind means a new `KamuiAccount` class. If that class could call back, the flag
(or an equivalent guard) has to come back with it.

## 6. Guardian recovery: bindings and invariants

Each approval is the SNIP-12 (revision 1) hash of `GuardianRecovery { Account, Anchor,
GuardiansVersion, RecoveryNonce, NewOwner, ExpiresAt }` under the domain `{ Kamui, 1, chainId,
1 }`, signed by the guardian in its kind's format (a Starknet wallet wraps it once more in the
`Approval` type its verifier checks). `tests/snip12_fixture.cairo` holds the hashes starknet.js
produces for the same data.

Invariants, each with a test:

- Threshold is never 0 while guardians exist and never above the total weight: a
  removal that would leave less weight than the threshold is refused until the threshold is
  lowered. No guardians, no recovery.
- Approvals: distinct guardian ids, each verified by its own kind, weights summed against the
  threshold, `expires_at` in `(now, now + 24h]`.
- One pending recovery at a time; 12 hours between initiations; finalize in
  `[ready_at, ready_at + 7 days]`; anyone clears an expired one.
- `RecoveryNonce` moves on initiate, cancel, finalize and clear; `GuardiansVersion` moves on
  every guardian or threshold change; the pending record snapshots the anchor and the version
  and finalize re-checks both. Owner changes cancel through the owners hook.
- The new owner is a valid key of an accepted kind, of 1 to `MAX_PUBKEY_FELTS` felts (checked
  at initiation, `'Guardians: invalid new key'`, so a recovery the owner set could never store
  does not wait seven days to fail), not an owner, not a guardian, both at initiation and
  (through `add_recovered_owner_of_kind`) at finalization. A full set replaces the oldest key,
  as a login does.
- A guardian is never an owner, in both directions: a guardian proposal for an owner's key is
  refused (`'Guardians: is an owner'`), and every path that adds an owner (`add_owner`,
  `add_owner_of_kind`, a login, a guardian recovery) refuses a guardian's `(kind, pubkey)`
  through the `owner_reserved_elsewhere` hook (`'Owners: is a guardian'`).
- The supported verifier kinds are fixed per class, so a guardian's kind or a pending recovery's
  new-owner kind can never be removed at runtime.
- Timelocked proposals: one live proposal per change, 14-day expiry, boundary tests at
  `valid_after` exactly and one second before. Every proposal dies with any change of the
  owner set (section 4). Executing or cancelling a proposal clears the "live" pointer for its
  change only while the pointer still names it, so cancelling an expired proposal does not drop
  the newer one proposed in its place.

Product rule, not enforced by the contract: a guardian operated by the Foundation or by Chipi
Pay must never reach the threshold alone (threshold 2, or pair it with a user-held guardian).
The Loopring guardian incident of June 2024 is the reason.

## 7. WebAuthn verifier

Checked: authenticator data in `[37, 256]` bytes; UP and UV flags; the exact 36-byte prefix
`{"type":"webauthn.get","challenge":"`; the challenge is base64url of the hash left-padded to
32 bytes, exactly 43 characters, followed by `"` and `,`; `0 < r < n`, `0 < s <= n/2` with the
secp256r1 half order; `sha256(authData || sha256(clientDataJSON))`; the span is consumed.
Registration checks coordinates below the field prime, not `(0, 0)`, and curve membership
through the syscall; a single zero coordinate is allowed.

Not checked, on purpose: origin and rpIdHash (the authenticator scopes a credential to one
relying party; Base, Daimo and OpenZeppelin take the same position; storing both per signer is
the stronger option for a later milestone), signCount (mutable per-credential state, risk
scoring only), backup flags.

## 8. What changed from the source

- SHHH timelocks owner additions (48h) and exposes a per-account runtime verifier registry;
  Kamui keeps owner add and remove immediate (D4), pins the verifier set at compile time per
  `KamuiAccount` class (no `IVerifierRegistry`), and timelocks only guardian and threshold
  changes.
- SHHH lets a single guardian initiate and ignores weights; Kamui sums weights against a
  threshold and takes approvals as signatures in one call instead of a guardian-signed
  outside execution.
- SHHH does not revoke sessions on owner changes; Kamui does (D5), and extends it to guardian
  recovery.
- SHHH sets a reentrancy flag around `verify` and `validate_pubkey`; Kamui has none, because it
  runs only three pinned, reviewed classes that never call back (section 5). A flag would not
  stop a malicious class either; pinning reviewed classes per `KamuiAccount` class is the
  control.
- WebAuthn: UV flag, r/s range, low-s, fixed challenge position, closing quote and comma, size
  bounds added; `challenge_offset` and `y_parity` removed from the envelope.
- Owner threshold (SHHH V8.5's N-of-M for owners) is not ported: owners stay 1-of-N as in Kamui.
- SHHH's timelocked proposals survive changes of the owner set; Kamui's record the owner set
  generation and die with it (section 4), and Kamui refuses a guardian's key as an owner on
  every path, not only an owner's key as a guardian.

## 8a. EIP-191 Ethereum wallet verifier

`EIP191Secp256k1Verifier` (`EIP191_SECP256K1`) is pinned directly in `src/signer/classes.cairo`
alongside `WebAuthnP256Verifier` and `StarkSnip12Verifier`. It verifies `personal_sign`
signatures (keccak of the EIP-191 prefix and the 32-byte hash), ported from SHHH V8.5
(`THIRD_PARTY.md`) and hardened the same way as the WebAuthn class: malformed inputs return
`false`, `r` and `s` are checked in `(0, n)`, `s` is required in low form, coordinates are
checked below `p`, and points are validated on secp256k1 before being stored. MetaMask refuses
EIP-712 domains whose `chainId` is not the connected EVM chain, so EIP-191 `personal_sign` is
the single shipped Ethereum wallet verifier. Unused verifier classes from earlier drafts
(`Secp256k1Verifier`, `EIP712Secp256k1Verifier`, `P256Verifier`, `Ed25519Verifier`,
`JwtES256AppleVerifier`, `JwtES256AppleSubVerifier`, and the standalone `StarkVerifier`) were
removed from the repository.

Tests: `tests/test_signers_secp256k1.cairo` covers `EIP191Secp256k1Verifier` directly and
through the account (`add_owner_of_kind` with a signed acceptance, `__validate__`, and
`is_valid_signature`).

## 9. Open items

- `is_valid_signature` without the flag (section 5).
- The fee meter for Sierra 1.7 classes prices L2 gas differently from the snforge resource
  meter; the devnet profile in the README has receipt figures.
- No third-party audit of any of this, nor of the source. The review of #50 (proposals
  surviving owner changes, guardians as owners, oversized recovery keys, an unpinned recovery
  kind, the live pointer on cancel) is addressed and tested; see sections 4 and 6.
