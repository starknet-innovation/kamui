# Google Cloud KMS provider for the registry admin

The operator tooling in this directory (the directory name is historical) now signs `KmsK1Admin` transactions with either AWS KMS (unchanged default) or a **Google Cloud KMS** secp256k1 key. The account contract, signature ABI (`[r.low, r.high, s.low, s.high]`), operator review/confirmation, artifacts and submitter are identical for both providers. Only the key backend differs.

## Key contract

The key is created by Terraform in the off-chain infrastructure repository, not by this tooling and not by hand:

| Property | Value |
|---|---|
| Key ring / key | `kamui-registry-admin-<net>` / `registry-admin` |
| Purpose | `ASYMMETRIC_SIGN` |
| Algorithm | `EC_SIGN_SECP256K1_SHA256` |
| Protection level | `HSM` |
| IAM | `roles/cloudkms.signerVerifier`, `roles/cloudkms.publicKeyViewer` and `roles/cloudkms.viewer` (the tooling reads the key version's metadata with `cloudkms.cryptoKeyVersions.get` before using it) for the operators group only; **no service account** |

It is used only from an operator workstation with the operator's own Google credentials, never by a hosted service. The provider refuses any key version whose `algorithm`, `protectionLevel` or `state` (`ENABLED`) differs.

For reference only (Terraform owns creation; do not run these against the real project):

```sh
gcloud kms keyrings create kamui-registry-admin-sepolia --location "$LOCATION" --project "$PROJECT"
gcloud kms keys create registry-admin --keyring kamui-registry-admin-sepolia --location "$LOCATION" \
  --project "$PROJECT" --purpose asymmetric-signing --default-algorithm ec-sign-secp256k1-sha256 \
  --protection-level hsm
```

## Operator interface

- **Key reference**: the full, immutable key *version* name, `projects/<project>/locations/<location>/keyRings/<ring>/cryptoKeys/<key>/cryptoKeyVersions/<n>`. A key name without a version, `latest`, aliases or URLs are refused. Keep it in the private input file, not in Git or chat.
- **Credentials**: an OAuth access token from the operator's gcloud login, obtained by running `gcloud` without a shell. Tokens are held in memory for at most five minutes and are never logged, printed or written to artifacts.
  - `KAMUI_GCP_TOKEN_SOURCE=gcloud` (default): `gcloud auth print-access-token` — the operator's `gcloud auth login` identity. Simplest; recommended.
  - `KAMUI_GCP_TOKEN_SOURCE=adc`: `gcloud auth application-default print-access-token` — Application Default Credentials from `gcloud auth application-default login`.
  - `KAMUI_GCP_QUOTA_PROJECT=<project-id>` (optional): sent as `x-goog-user-project` if your ADC user credentials require an explicit quota project.
- **API calls** (REST, `https://cloudkms.googleapis.com/v1/`, 15 s timeout, no retries, redirects refused, provider error bodies discarded):
  - `GET {version}` — checks `name`, `algorithm`, `protectionLevel`, `state`.
  - `GET {version}/publicKey` — checks `name`, `algorithm`, `pemCrc32c`; accepts only the canonical secp256k1 SPKI; compares the point with the pinned `publicKey`.
  - `POST {version}:asymmetricSign` with `digest.sha256` = the 32-byte big-endian Starknet transaction hash and `digestCrc32c`. Requires `verifiedDigestCrc32c`, matching `name` and `signatureCrc32c`. The DER signature is normalised to low-s, verified locally and its recovery parity is recomputed against the pinned key (the account does not consume the parity; it is an extra fail-closed check).
- **New status codes**: `KMS_TOKEN_UNAVAILABLE`, `KMS_INTEGRITY_INVALID` (CRC32C/name mismatch), `KMS_HASH_INVALID`. Existing codes (`KMS_KEY_METADATA_INVALID`, `KMS_PUBLIC_KEY_MISMATCH`, `KMS_SIGNATURE_INVALID`, ...) keep their meaning.

## 1. Fetch the public key and derive the admin account address

After `gcloud auth login` (or ADC), from this directory:

```sh
"$KAMUI_BUN" gcp-admin-key.ts describe \
  --key-version "$KAMUI_GCP_KEY_VERSION" \
  --class-hash <reviewed KmsK1Admin class hash> \
  --salt <reviewed salt>
```

This performs only the two read calls above (no signing, no RPC) and prints `publicKey` (`0x04` + x + y), the four `constructorCalldata` limbs, and the counterfactual `accountAddress`. Independently compare the public key with `gcloud kms keys versions get-public-key <n> --key registry-admin --keyring ... --location ...` before relying on it. Keep the output private until reviewed.

## 2. Prepare, check and sign

Copy [operator-input.gcp.example.json](operator-input.gcp.example.json) to a private `0700` directory (file mode `0600`). It is the AWS schema with `"provider": "gcp"`, `keyId` = the key version name, and **no `region`**. AWS inputs (no `provider`, or `"provider": "aws"` with `region`) are unchanged.

```sh
"$KAMUI_BUN" operator.ts check --network sepolia --input /absolute/private/operator-input.json
"$KAMUI_BUN" operator.ts sign --network sepolia --input /absolute/private/operator-input.json \
  --output /absolute/private/operator-signed.json
```

Everything in [OPERATOR.md](OPERATOR.md) applies: `check` reads RPC only and contacts no KMS; `sign` requires a TTY, shows the full review and needs `SIGN <exact hash>` typed before any token is requested or KMS contacted. Deployment of the new account and the paid-test path continue through [SUBMIT.md](SUBMIT.md) with the same input.

Every command now takes an explicit `--network sepolia|mainnet`. A `kamui.kms-operator.v1` input (like the example) means Sepolia. Mainnet needs a `kamui.kms-operator.v2` input with `"network": "mainnet"`, the pinned key ring `kamui-registry-admin-mainnet` (key `registry-admin`, version 1) and the pinned admin account. It is normally built with `operator.ts prepare` from the planner's output. See [Signing C1 and C2 with Cloud KMS](../../../contracts/docs/mainnet-foundation-registry.md#signing-c1-and-c2-with-cloud-kms). On mainnet the tool decodes every call for the review and compares each `set_key` with the issuer's published key ([OPERATOR.md](OPERATOR.md#mainnet-decoded-review-and-issuer-check)). Those checks, like the call allowlist, apply only to signatures made through this tool: a principal that calls Cloud KMS directly with `cloudkms.signerVerifier` is not bound by them. Nothing here submits a mainnet transaction. The Sepolia dress-rehearsal key (`kamui-registry-admin-sepolia`, key `registry-admin`, version 1) gets the same checks through `--network sepolia` with a v2 input; keep its full key-version name in the private base file, as for mainnet.

## 3. Role handoff (manual, out of scope here)

Moving `DEFAULT_ADMIN_ROLE` and `REVOKER_ROLE` from the current AWS-backed admin account to the new GCP-backed account is a **separate, manual, reviewed on-chain step** performed by operators through the [registry handoff workflow](../lean/readiness/README.md#3-prepare-the-registry-role-handoff-then-let-its-owner-sign): deploy the new account, grant both roles to it, prove the new account can act, then renounce the old roles while the old AWS signer still works. Nothing in this tooling performs or automates that handoff. Do not retire the AWS key until the handoff is confirmed on-chain.

## Tests

`gcp-kms.test.ts` simulates Cloud KMS with `@noble/curves` and fake `fetch` responses (no network, no real GCP): a fixed-key known-answer vector checked as the account verifies it, the exact `asymmetricSign` request shape, high-s normalisation, bad CRC32C (public key, signature, unverified digest), wrong algorithm, wrong/other protection levels, disabled versions, mismatched names/keys, sanitized token failures, key-version validation, address derivation and the full operator `reviewAndSign` flow with `provider: "gcp"`.
