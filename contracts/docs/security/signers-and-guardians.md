# Signers and guardians: what changed, what to look at

For the auditor of KamuiAccount. Covers the owner kinds, the verifier registry and the
guardian recovery added in December 2026 (milestone 1 of the Chipi Pay engagement). Sessions,
spending policies, social login and override recovery are unchanged and documented elsewhere.

## 1. What is new, in one screen

- An owner is `(kind, pubkey)`. The class ships with three kinds: `STARK` (a device key, or the
  key a login adds), `WEBAUTHN_P256` (a passkey, verified on chain) and `STARK_SNIP12` (a
  Starknet wallet approving through `wallet_signTypedData`). A STARK owner keeps signing
  `[r, s]`; any owner may sign the envelope `['KAMUI_SIGNER_V1', slot, kind, payload...]`.
- Every kind but STARK is verified by a separately declared class the account `library_call`s.
  The classes allowed are a registry seeded at deployment with three pinned hashes and changed
  only through 48-hour (add) or 24-hour (remove) proposals.
- Guardians are `(kind, pubkey, weight)` of any accepted kind. They never sign transactions.
  Approvals whose weights reach a threshold start a recovery; seven days later anyone finalizes
  it, which adds the new owner the way a login does. Any owner cancels at once. Changes to the
  guardian set and threshold are timelocked (48 hours add and threshold, 24 remove).
- Owner add and remove stay immediate (plan D4). Every owner change still revokes every session
  and drops a pending override (D5), and now also drops a pending guardian recovery and every
  pending registry or guardian proposal (section 4).

Source: haycarlitos/shhh-wallet-cairo (MIT, main `ab9a9e9`), live on Starknet mainnet since
April 2026 and the reference implementation of the pluggable-signer SNIP draft. Nothing is
copied unchanged; `THIRD_PARTY.md` lists each file and its changes.

## 2. Trust model

| Party | Can do | Cannot do |
|---|---|---|
| Any owner, any kind | Everything an owner could do before: sign transactions, add and remove owners, manage sessions, cancel recoveries, propose registry and guardian changes | Skip a timelock; remove the last owner; remove the STARK kind or a kind in use |
| Guardians reaching the threshold | Start a recovery that adds one owner after 7 days | Sign a transaction; finalize early; recover onto an existing owner or guardian; survive an owner's cancel or any change of owners, guardians or threshold |
| A registered verifier class | Decide whether a signature of its kind is valid; and, because a library call runs in the account's storage, anything at all (section 4) | Enter the registry without a 48-hour proposal by an owner, the account's own call to `execute_verifier_class` and a successful `kind()` probe |
| Anyone | Execute a matured guardian or threshold proposal; initiate a recovery with valid approvals; finalize a ready recovery; clear an expired one | Execute a registry proposal; change state without a proposal or valid approvals |
| A session | Only what its whitelist allows, never a self-call, never a blocked selector | Reach any owner, guardian or registry function |

## 3. Signature paths

`__validate__`, `is_valid_signature` and `execute_from_outside_v2` route by the first felt
before any length rule: the tag means an owner envelope; otherwise 2 felts is a STARK owner and
4 felts a session. A tagged signature of length 4 is never a session, and `__execute__` applies
the session spending check only to untagged 4-felt signatures.

Envelope checks, in order: length in `[5, 128]`; tag; slot below `MAX_OWNERS`; the slot's kind
equals the envelope's kind and is non-zero; the slot is occupied. STARK payloads are checked
directly (`[r, s]`, range-checked by OpenZeppelin's helper). Other kinds go to
`verify_with_class`: a missing class, a panic, an error or any answer but `true` is `false`.

`is_valid_signature` is a view and cannot set the reentrancy flag; it calls the verifier
without it. The transaction paths set the flag, which matters only for an honest class
(section 5).

## 4. The verifier class is the trust root

A library-called class executes with the account's storage and address. It can read and write
any slot, emit events as the account, call out, reenter, and replace the account's class.
`tests/test_guardians.cairo` demonstrates this with `EvilWriteVerifier` (overwrites the first
owner) and `EvilFlagVerifier` (clears the reentrancy flag with one raw storage write, then
calls back into the account and succeeds). Nothing inside the account contains a malicious
class. The two defences that do work are against honest mistakes: `EvilReenterVerifier` (its
call back into the account fails on the flag) and `EvilPanicVerifier` (a panic is an invalid
answer, not a revert).

Library calls are not a choice. Starknet's validation rules forbid `__validate__` from calling
functions in external contracts (so that one account's storage cannot invalidate another's
transactions), so a verifier deployed as a contract and reached with `call_contract` could not
check an owner signature on a transaction. A class the account `library_call`s is the only way
to verify a non-STARK signature in `__validate__`, and it comes with the account's authority.

So who may run a class is the control, and it is the owner, twice:

- A kind's class enters the registry through `propose_verifier_class` (account only) and, 48
  hours later, `execute_verifier_class` (account only since the review of #50). The `kind()`
  probe in `execute_verifier_class` runs the proposed class as the account, so only the account
  may trigger it; a stranger who finds a matured proposal cannot
  (`a_proposed_class_runs_only_when_the_account_executes_the_proposal`). The 48 hours are the
  time the other owners have to remove a key that proposed something they did not want, and a
  proposal dies with any change of the owner set (below). Removal is account only on both steps
  too.
- Once registered, a class runs on every signature check of its kind: `__validate__` and
  `execute_from_outside_v2` for owner envelopes, `is_valid_signature` from any caller, and
  `validate_pubkey` when a guardian recovery or a guardian proposal names a key of that kind,
  from any caller as well. Registering a class is therefore the same decision as trusting its
  code with the account. In that one sense the account is upgradeable: by its owner, through a
  48-hour timelock, to a class that may `replace_class_syscall`. There is no other upgrade path
  and no `replace_class` entry point.

Before an owner proposes a class, and before the Foundation ships one in
`src/signer/classes.cairo`, review it for: no `storage_write_syscall`, no
`replace_class_syscall`, no `call_contract_syscall`, no `emit_event_syscall`, no
`send_message_to_l1_syscall`, no dependence on the caller, and full consumption of its
signature span. The three shipped classes meet this; `scripts/class-hashes.mjs` reproduces
their hashes and a test compares them with the constants. The keychain does not expose the
registry to users; a wallet UI that let a user paste a class hash would be handing them the
account.

An option not taken yet: a Foundation-maintained allowlist contract that
`execute_verifier_class` consults (it runs in `__execute__`, where external calls are allowed),
so that a phished owner could not admit an unreviewed class. It adds a party who can veto and
never act, and it is the registry admin's call.

`execute_verifier_class` probes `kind()` through the safe library dispatcher under the flag.
That proves the class is declared on this chain and claims the kind; it proves nothing about
its behaviour.

A proposal belongs to the owner set that made it. `PendingOpsComponent` keeps a generation
counter that the account bumps on every change of the owner set (a key added, removed or
replaced, by an owner, a login or a guardian recovery), and every proposal records the
generation it was made in. Executing a proposal from an older generation fails with
`'Ops: owners changed'`, and such a proposal no longer counts as pending, so the surviving
owners can propose the same change again. In particular a verifier class proposed by a key that
was then removed as compromised never enters the registry on that key's say-so; the two-day
timelock is what gives the other owners the time to remove it. The same holds for guardian and
threshold proposals.

## 5. Reentrancy

`Owners_inside_verifier` is set around every `verify`, `validate_pubkey` and `kind` dispatch on
the transaction paths. `OwnersComponent::assert_only_self` asserts the caller is the account
and the flag is unset; every account-only function in the owner set, the registry, the
guardians, the sessions (through `HasAccountOwner`), the spending policies and the social
component goes through it. The flag is a storage write in `__validate__` for non-STARK owners;
it is written back to `false` in the same call, so it leaves no state diff.

What the flag is for: an honest class that calls back into the account, through a dispatcher or
by mistake, finds every account-only function closed and gets a refusal. What it is not: a
boundary against a malicious class. The class runs in the account's storage and can clear the
flag with one `storage_write_syscall` before calling back (`EvilFlagVerifier`,
`a_class_that_clears_the_flag_reenters_the_account`), or skip the call and write what it wants
directly (`EvilWriteVerifier`). Section 4 is the control.

`is_valid_signature` is a view and cannot set the flag; it calls the registered verifier
without it, from any caller. For an honest class this changes nothing, since it does not call
back; against a malicious one the flag would not have helped.

## 6. Guardian recovery: bindings and invariants

Each approval is the SNIP-12 (revision 1) hash of `GuardianRecovery { Account, Anchor,
GuardiansVersion, RecoveryNonce, NewOwner, ExpiresAt }` under the domain `{ Kamui, 1, chainId,
1 }`, signed by the guardian in its kind's format (a Starknet wallet wraps it once more in the
`Approval` type its verifier checks). `tests/snip12_fixture.cairo` holds the hashes starknet.js
produces for the same data.

Invariants, each with a test:

- Threshold is never 0 while guardians exist and never above the total weight; it follows
  removals down. No guardians, no recovery.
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
- A guardian's kind cannot leave the registry while it is one, and a pending recovery pins the
  kind of the owner it will add (`uses_kind`, `'Owners: kind in use'`) for as long as it is
  pending; the owner's veto releases it. Without this the class could be removed during the
  seven days and the recovery would fail at finalization.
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

- SHHH timelocks owner additions (48h); Kamui keeps owner add and remove immediate (D4) and
  timelocks only the registry and the guardians.
- SHHH lets a single guardian initiate and ignores weights; Kamui sums weights against a
  threshold and takes approvals as signatures in one call instead of a guardian-signed
  outside execution.
- SHHH does not revoke sessions on owner changes; Kamui does (D5), and extends it to guardian
  recovery.
- SHHH's reentrancy flag is set around `verify` and `validate_pubkey`; Kamui also sets it
  around the `kind()` probe and asserts it in every account-only function through one helper.
  Neither flag stops a malicious class (section 5).
- SHHH lets anyone execute a matured registry proposal; Kamui's `execute_verifier_class` and
  `execute_remove_verifier_class` are account only, so a proposed class never runs on a
  stranger's call (section 4).
- WebAuthn: UV flag, r/s range, low-s, fixed challenge position, closing quote and comma, size
  bounds added; `challenge_offset` and `y_parity` removed from the envelope.
- Owner threshold (SHHH V8.5's N-of-M for owners) is not ported: owners stay 1-of-N as in Kamui.
- SHHH's timelocked proposals survive changes of the owner set; Kamui's record the owner set
  generation and die with it (section 4), and Kamui refuses a guardian's key as an owner on
  every path, not only an owner's key as a guardian.

## 8a. Verifier classes added for milestone 2

Seven more classes under the same `ISigner` interface, none seeded: an account adopts one
through `propose_verifier_class` and `execute_verifier_class` (48 hours), so the account class
hash and the three pinned constants in `src/signer/classes.cairo` do not move. All ported from
SHHH V8.5 (`THIRD_PARTY.md`) and hardened the same way as the WebAuthn class: every malformed
input returns false, every scalar is range-checked, `s` is required in low form, and every
point is checked on its curve before it is stored.

| Kind | Class | Signs | Added over SHHH |
|---|---|---|---|
| `SECP256K1` | `Secp256k1Verifier` | the hash itself, `[r, s, y_parity]`, key recovered and compared | r and s in (0, n), low-s, coordinates below p |
| `EIP191_SECP256K1` | `EIP191Secp256k1Verifier` | `personal_sign`: keccak of the EIP-191 prefix and the 32-byte hash | the same |
| `EIP712_SECP256K1` | `EIP712Secp256k1Verifier` | `eth_signTypedData_v4` under `EIP712Domain(name Kamui, version 1, chainId, salt)` and `MessageHash(bytes32 hash)`; chain id from `get_tx_info`, salt from `get_contract_address` | the same; domain name `Kamui` |
| `P256` | `P256Verifier` | raw ECDSA over the hash, `[r, s]` | r and s in (0, n), low-s, coordinates below p; the unused `y_parity` felt removed |
| `ED25519` | `Ed25519Verifier` | EdDSA over the 64 hex characters of the hash, with garaga's hints | `s < L` (garaga does not check it), exact message length, no trailing felts |
| `JWT_ES256` | `JwtES256AppleVerifier` | an ES256 id token whose `nonce` is the hash, under the Apple issuer | r and s range and low-s, size bounds, offsets checked before indexing, anchored `nonce` and `iss` members, `alg` checked on the decoded header |
| `JWT_ES256_APPLE_SUB` | `JwtES256AppleSubVerifier` | the same, bound to one `sub` through a poseidon commitment in the fifth key felt | the same, plus a non-zero `sub_hash` |

Four facts for the auditor:

- garaga 1.1.0 panics rather than returning false on a hint that does not match its scalar or
  point (`Wrong FakeGLV decomposition`, `point not on curve`). A tampered Ed25519 envelope
  therefore panics inside the class; the account's safe library call turns that into a
  refusal, and `tests/test_signers_ed25519.cairo` covers that path through the account.
- Apple signs id tokens with RS256 today; the two ES256 classes need an ES256 key published
  under the Apple issuer. They are shipped for parity with SHHH and tested with a synthetic key.
  Because the account stores the signing key itself, these classes trust whoever holds that key,
  not Apple: any token it signs with the right `iss` string verifies.
- `JWT_ES256` binds no subject. It checks the token's signature, `alg`, `iss` and that `nonce`
  is the hash, but not `sub` or `aud`. Every user the stored key issues tokens to can therefore
  sign for every account that stores that key, as owner or as guardian (a guardian approval is
  just a token whose nonce is the approval hash). Neither the owner set nor the guardian set
  refuses the kind. Use it only with a key that issues tokens to one person;
  `JWT_ES256_APPLE_SUB` is the kind for a shared issuer, since it also binds one `sub`.
  Google tokens use the SNIP-36 path, not these classes.
- MetaMask refuses an EIP-712 domain whose `chainId` is not the EVM chain it is connected to,
  and the Starknet chain id never is; the SDK defaults to the EIP-191 kind for browser wallets.

Tests: `tests/test_signers_secp256k1.cairo` (23), `tests/test_signers_p256.cairo` (8),
`tests/test_signers_ed25519.cairo` (8), `tests/test_signers_jwt_es256.cairo` (18). Each kind has
an account-level test: proposal, 48-hour warp, execution, `add_owner_of_kind` with a signed
acceptance, then `__validate__` and `is_valid_signature` through the owner envelope.

## 9. Open items

- The mainnet class hash depends on the Foundation's mainnet `JwkRegistry` address, a constant
  in the account.
- `is_valid_signature` without the flag (section 5).
- The fee meter for Sierra 1.7 classes prices L2 gas differently from the snforge resource
  meter; the devnet profile in the README has receipt figures.
- No third-party audit of any of this, nor of the source. The review of #50 (proposals
  surviving owner changes, guardians as owners, oversized recovery keys, an unpinned recovery
  kind, the live pointer on cancel) is addressed and tested; see sections 4 and 6.
