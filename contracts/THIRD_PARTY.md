# Third-party code

## keep-starknet-strange/social-account (MIT)

Copied unchanged from https://github.com/keep-starknet-strange/social-account at commit
`e1681348afbf5fc55ea410ea7ef93e1df575e969`:

- `src/social.cairo`, `src/social/proof_facts.cairo`, `src/social/prover_executor.cairo`
- `tests/data/rsa_sha256_vector.txt`, `tests/data/test_jwt.txt`

Copied and modified (each change is marked `Kamui:` in the code):

- `src/social/component.cairo`.
  - Upstream reads and replaces the account's single key by calling `get_public_key` and
    `set_public_key` on the account. Kamui has an owner set, so the component goes through a
    `RecoveryTarget` trait (`recovery_anchor`, `apply_recovery`) that the account implements.
  - `recover` refuses a proof whose base block is not after the registry's last revocation
    (`REVOKED_SINCE_PROOF`), on both the normal and the override path.
  - Every change of the owner set and every cancel sets the time before which tokens are refused.
  - `recover` refuses proofs based at or before the block of the last account upgrade, and override
    proofs based at or before the last one that queued or the last cancel.
  - `cancel_override_recovery` needs a stored recovery. `get_pending_override_recovery` returns it.
  - The storage names have the prefix `Social_`, `login_state` hashes them for the upgrade check, and
    the SNIP-5 id is the one of the interface as it is.
- `src/jwt/rec_aud_component.cairo`: records the block of the latest revocation next to the
  revocation count.
- `src/jwt.cairo`: `parsing` is public, and the new module `rsa4096`.
- `src/jwt/parsing.cairo`: `aud` may be a list of exactly one string, and `\/` in `iss` reads as `/`.
- `src/jwt/rsa.cairo`: `product` and `normalize` are visible to `rsa4096.cairo`. Nothing else.
- `src/jwt/types.cairo`: the issuers Discord, Facebook and Twitch, and `uses_rsa4096`.
- `src/jwt/verification.cairo`: sends the token of a 4096-bit issuer to `rsa4096.cairo`.
- `src/jwt/registry.cairo`: a second map with its own calls for the hashes of 4096-bit keys; exposes `last_revocation_block`; `set_key` never overwrites a key
  (`KEY_EXISTS`); a separate `KEY_WRITER_ROLE`; and 48-hour delays on an upgrade, a new key writer
  and the removal of a revoker, announced on chain and cancellable.

The `REVOKED_SINCE_PROOF` check and `last_revocation_block` answer two findings of a first
security audit (issues 1 and 5 on the repository). The proven message, the proof-facts check, the
override delay and the events are upstream's.

Copied with the package name and the account contract name changed (`social_account` to `kamui`,
`SocialAccount` to `KamuiAccount`), so that upstream's tests run against the Kamui account:

- `tests/upstream_test_recover.cairo` (also the new storage names, four call sites adapted to the owner set, and one
  test's revocation moved before its proof's base block)
- `tests/upstream_test_prove_jwt.cairo` (also the new storage names, and a
  block time within an hour of the token's `iat`)
- `tests/upstream_test_prover_executor.cairo`

`src/jwt/rsa4096.cairo` is new. It follows the method of upstream's `src/jwt/rsa.cairo`, and calls
its limb product and carry functions.

Licence: MIT, Copyright (c) 2026 Keep Starknet Strange. The licence text is in
`licenses/social-account-LICENSE`.

Upstream states that this code is a proof of concept and not audited for production.

## OpenZeppelin Contracts for Cairo (MIT)

Used as a dependency at v4.0.1. `src/upgrade.cairo` calls its `UpgradeableComponent` to replace the
class. `src/core.cairo` follows the structure of OpenZeppelin's
`SRC9Component` for the owner path of `execute_from_outside_v2`.

## haycarlitos/shhh-wallet-cairo (MIT)

Ported from https://github.com/haycarlitos/shhh-wallet-cairo at commit `ab9a9e9` (V8.5, the
class live on Starknet mainnet since 2026-10-14). Nothing is copied unchanged: the files below
are rewritten for Kamui's component model, its owner set and its session epoch, and each keeps a
note of its source at the top.

- `src/signer/interface.cairo` from `src/signer/interface.cairo`: the `ISigner` trait, the
  kind tags and `owner_commitment`.
- `src/signer/stark.cairo` from `src/signer/stark/verifier.cairo`, with `r` and `s` range
  checks added.
- `src/signer/webauthn_p256.cairo` from `src/signer/webauthn_p256/verifier.cairo`, with the
  user-verified flag, the fixed challenge position, the closing-quote check, the low-s rule and
  size bounds added, and the unused `y_parity` and `challenge_offset` fields removed.
- `src/signer/stark_snip12.cairo` from `src/signer/stark_snip12/verifier.cairo`, under Kamui's
  SNIP-12 domain (`src/signer/snip12.cairo`).
- `src/signer/secp256k1.cairo` and `src/signer/eip191_secp256k1.cairo` from
  `src/signer/secp256k1/verifier.cairo` and `src/signer/eip191_secp256k1/verifier.cairo`, with
  the r/s range and low-s checks, the coordinate range check and shared parsing helpers added.
- `src/owners.cairo`: the owner-of-a-kind model and the fail-closed dispatch come from
  `src/account.cairo` and `src/owner_set/`; the slot model, anchor and hooks are Kamui's.
- `scripts/gen-webauthn-fixture.mjs` and `scripts/gen-snip12-fixture.mjs` from
  `scripts/ts/gen-webauthn-fixture.mjs` and `scripts/ts/gen-stark-snip12-fixture.mjs`.

Licence: MIT, Copyright (c) 2026 Carlos Castillo. The licence text is in
`licenses/shhh-wallet-cairo-LICENSE`.

Upstream's reviews are listed in its `audits/README.md`; none is a third-party audit.
