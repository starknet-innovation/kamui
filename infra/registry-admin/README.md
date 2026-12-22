# KMS secp256k1 registry administrator

Operator-only tooling that signs `KmsK1Admin` transactions with a **Google Cloud KMS** secp256k1 HSM key (`EC_SIGN_SECP256K1_SHA256`). It signs and writes a private file; it sends nothing. The administrator contract is not audited.

> **Mainnet:** the signer and operator CLI sign on Starknet mainnet behind an explicit `--network mainnet`, pinned to the Foundation registry's Cloud KMS admin. See [OPERATOR.md](OPERATOR.md#network) and [the mainnet runbook](../../contracts/docs/mainnet-foundation-registry.md#signing-c1-and-c2-with-cloud-kms).
>
> **History:** the tooling started on AWS KMS (live Sepolia signing, deployment and a harmless Ping passed on 12 November 2026) and later gained the Cloud KMS provider. The AWS provider was removed once all hosting moved to GCP; Cloud KMS is the only provider now. Key setup, credentials and API calls are in [GCP.md](GCP.md).

## Design

`contracts/src/kms_admin.cairo` defines a **separate** immutable `KmsK1Admin` account. Its constructor fixes the full secp256k1 public key; it has no social recovery, session keys, key setter, outside execution or upgrade entrypoint. It supports V3 invoke/deploy validation and their query forms. Declaration and generic message signing are intentionally disabled in the operator adapter. This is a minimal administrative account, not a general wallet connector or full SRC-6 integration.

The account verifies the raw Starknet transaction hash as an ECDSA digest, using Cairo's corelib secp256k1 verification. The signature ABI is `[r.low, r.high, s.low, s.high]`, each limb a `u128`. `signer.ts` implements starknet.js 10.8.0's `SignerInterface` over a provider-neutral `K1Provider`; `gcp-kms.ts` is its only implementation. The 32-byte big-endian transaction hash is sent to Cloud KMS as the digest. No SHA-256 pass or Ethereum message prefix is added. The DER signature is normalized to low-s and verified locally before being returned. The public-key parser accepts only the canonical DER SPKI for an uncompressed secp256k1 key.

The adapter pins the immutable key version name and full public key, the predicted/deployed account address, the reviewed account class hash, the network and a per-transaction maximum FRI fee. It validates all three resource bounds, including the L2 tip, snapshots input before awaiting approval, and requires an explicit approval callback on every signature, including fee-estimation queries. A callback returning true is an application hook, not evidence of a human review or a KMS-enforced transaction policy. Do not wire an always-approve callback into a service. Cloud KMS calls have a 15-second timeout, no automatic retry and sanitized errors. A timeout may still mean KMS produced a signature; this adapter cannot broadcast it or spend STRK.

Registry roles are granted to the **account address**, not to a KMS identifier or public key. The registry's constructor gives this account all three; after the hand-over to governance (step C2 of the runbook, done on mainnet and Sepolia) it holds `KEY_WRITER_ROLE` only, and can add an issuer key but not remove one, upgrade the registry or change a role. No hosted service may sign with this key; manual updates go through the operator workstation. The rotator and the relayer sign with Cloud KMS keys of their own. The pepper HMAC key and transaction relayer remain separate.

KMS custody is online availability and IAM authorization, not an air-gapped signer. A principal able to call `asymmetricSign` on the key (`cloudkms.signerVerifier`) can bypass this local review callback and sign arbitrary account transactions. A compromised authorized operator workstation can therefore exercise every registry role this account holds. IAM ownership, session requirements, key destruction/disable controls, independent recovery/governance and audit-log privacy need security review. The immutable account cannot recover a lost or destroyed KMS key or change curves; moving to another key means a new account, which governance makes a key writer (`propose_key_writer`, then `grant_key_writer` 48 hours later) before it revokes this one.

## Operator workflow

1. Derive the admin account from the key with `gcp-admin-key.ts describe` ([GCP.md](GCP.md#1-fetch-the-public-key-and-derive-the-admin-account-address)).
2. Use [operator check/sign](OPERATOR.md) to check an accepted chain/class/key/nonce snapshot, review the complete transaction and type its exact hash. Signing produces exclusive private artifacts and does not broadcast.
3. The hand-over of `DEFAULT_ADMIN_ROLE` and `REVOKER_ROLE` is step [C2 of the runbook](../../contracts/docs/mainnet-foundation-registry.md#c2-hand-the-registry-to-governance-kms-admin). Independently check receipts, role sets, pinned registry/account classes and watcher health after any role change.

For programmatic use, instantiate `KmsK1Signer(gcpKmsProvider(keyVersion), config)` on the operator machine. `config` contains `network`, `keyId`, uncompressed SEC1 `publicKey`, `accountAddress`, `classHash`, positive bigint `maxFeeFri`, and an `approve(review)` callback. `constructorCalldata()` does not contact KMS. `getPubKey()` checks the key metadata and exact key; it returns `0x` followed by x and y, without the SEC1 `04` prefix. A mainnet `set_key` must be signed through `operator.ts`, which adds the issuer check.

## Local verification

Use Bun 1.4.4, the version CI pins (check with `bun --version`):

```sh
cd infra/registry-admin
bun install --frozen-lockfile
bun test
bun run typecheck
```

The signer and operator tests use ephemeral synthetic keys and fake KMS/RPC transports; the shared public vector is locally generated, **not a live KMS result**. The Cairo suite includes real secp256k1 verification, malformed/wrong/high-s rejection, caller/version guards, deploy/query validation, the shared TypeScript DER vector and local registry role calls through the new account. These checks do not prove live KMS interoperability, sequencer validation limits, custody, IAM safety or production readiness.

Dependencies: noble-curves (MIT), starknet.js (MIT), TypeScript (Apache-2.0) and Bun types (MIT). Keep their distributed license notices. No Cartridge source was used.
