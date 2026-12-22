# Manual KMS admin operator

`operator.ts` reads a private transaction plan, checks an accepted snapshot of the network named by `--network` (Sepolia or mainnet) and requests an explicitly confirmed KMS signature. It **does not broadcast**, deploy, fund an account, change registry roles, alter Cloud KMS or IAM settings, or estimate fees. The `check` command performs RPC reads only and does not contact KMS. On mainnet, a transaction that sets an issuer key also makes the tool fetch that issuer's published keys; see [Mainnet: decoded review and issuer check](#mainnet-decoded-review-and-issuer-check). The `sign` command contacts KMS only after local checks and interactive confirmation.

Copy [operator-input.example.json](operator-input.example.json) outside Git, in an operator-owned directory with mode `0700`, and give the input mode `0600`. Every `FILL_...` value is deliberately invalid. Do not paste the completed file into chat or Git. KMS references and authenticated RPC URLs stay private; no private signing key, cloud credential, access token, JWT, proof, cookie or pepper field is accepted by this schema.

Use Bun 1.4.4, the version CI pins (`bun-version` in `.github/workflows/unit-tests.yml`), or another independently reviewed compatible installation. Check it before signing: `bun --version` must print `1.4.4`.

```sh
# Run from infra/registry-admin. These commands are operator-run, not executed by preparation.
bun operator.ts check --network sepolia --input /absolute/private/operator-input.json
bun operator.ts sign --network sepolia --input /absolute/private/operator-input.json \
  --output /absolute/private/operator-signed.json
```

`sign` requires stdin and stderr to be interactive terminals. It prints the complete public transaction review (kind, transaction hash, account, chain, nonce, fee bounds/maximum and all calls or constructor data) to stderr. Type **`SIGN <exact transaction hash>`**, using the hash displayed in that review. There is no `--yes` flag. It then checks chain, account class, public coordinates and nonce again before contacting KMS. The output directory must be mode `0700` and owned by the operator. Output is exclusive mode `0600`; an existing file is never overwritten. The destination is reserved **before** a signature is requested. If anything fails, preserve the empty/partial destination as failure evidence and inspect the cause; automatic retry/overwrite is not offered.

The only success messages are `OPERATOR_PREFLIGHT_OK`, `OPERATOR_PREPARED_NOT_SIGNED` or `OPERATOR_SIGNED_NOT_BROADCAST`. Errors use a fixed allowlist of status codes. KMS identifiers, RPC URLs, local paths and provider error bodies are not printed. A signed artifact is actionable authorization: retain it privately, and do not share or broadcast it without the separately reviewed operation and aggregate spending budget. Query-version signatures cannot be substituted for a real transaction signature.

## Network

`--network` is required on every command and has no default. It must be `sepolia` or `mainnet` and must match the input (`OPERATOR_NETWORK_MISMATCH`). A `kamui.kms-operator.v1` input is Sepolia and cannot name another chain. A `kamui.kms-operator.v2` input carries an explicit `"network"`. On mainnet it must use `"provider": "gcp"`, and the signer applies the pins and call allowlist in `networks.ts`: the pinned Cloud KMS key ring, key version 1's public key, the admin account and class, registry admin calls only, and a 5 STRK ceiling. On mainnet the confirmation phrase is `SIGN SN_MAIN <hash>` (`SIGN SN_MAIN ESTIMATE <hash>` for a query-version signature, whose `unsentRequest` is a validation-enabled `starknet_estimateFee` request, never a submission), and the output is a `kamui.kms-signed.v2` artifact with `network` and `unsentRequest`, the exact JSON-RPC body to submit by hand. This tool never sends it.

`prepare --network mainnet --step C1|C2 --plan <planner json> --base <private base> --output <input>` builds a v2 input from the read-only planner's output (`services/backend/src/scripts/plan-mainnet-registry.ts --json`) and [operator-base.mainnet.example.json](operator-base.mainnet.example.json). It checks that the hash equals the planner's `kmsSignsHash` and that the live nonce still matches, decodes every call, and compares each `set_key` with the issuer's published key (next section). The full mainnet flow, and what to check before submitting, is in [the runbook](../../contracts/docs/mainnet-foundation-registry.md#signing-c1-and-c2-with-cloud-kms).

`prepare --network sepolia` does the same for the **dress-rehearsal profile** (`SEPOLIA_REHEARSAL_PINS` in `networks.ts`): a dedicated Sepolia key ring (`kamui-registry-admin-sepolia`), its admin account and registry, and the Sepolia Google audience. A v2 Sepolia input signed by that account gets every mainnet check: the key binding, the call allowlist, the decoded review, the issuer check, the 5 STRK ceiling and a v2 artifact with `unsentRequest`. Its phrase is `SIGN SN_SEPOLIA <hash>` (`SIGN SN_SEPOLIA ESTIMATE <hash>` for a query signature). Any other Sepolia key keeps the legacy behaviour and `SIGN <hash>`. The planner side is `plan-mainnet-registry.ts --network sepolia`. What the rehearsal found is in [the runbook](../../contracts/docs/mainnet-foundation-registry.md#sepolia-dress-rehearsal-10-december-2026).

Two statuses tell you what to do next, and the tool prints a hint after each. `KMS_NOT_APPROVED`: the typed phrase did not match, so nothing was signed; paste it on one line, because long pastes can be cut. `OPERATOR_OUTPUT_EXISTS`: the `--output` file is already there and is never overwritten. If it is the empty file a refused run leaves, delete it and run again.

## Mainnet: decoded review and issuer check

A list of felts cannot be reviewed by eye, and `prepare` comparing a plan's hash with the `kmsSignsHash` in the same plan file only shows that the file agrees with itself. So on mainnet every call is decoded strictly, and anything that does not decode exactly is refused with `KMS_OPERATION_FORBIDDEN` before the review is shown and before Cloud KMS is contacted:

- `initialize(Array<(Issuer, ByteArray)>)` becomes a list of issuer names and audience strings. Every audience must be the Google one pinned in `networks.ts` (`googleRecoveryAud`, the planner's `GOOGLE_RECOVERY_AUD`); any other Google audience, and every Apple audience (none is pinned yet), is `KMS_AUDIENCE_MISMATCH`.
- `set_key(Issuer, kid, 24 limbs)` becomes the issuer name, the kid and the modulus. Each limb must be below 2^96 and the modulus must be odd and exactly 2048 bits. The limbs are least significant first, as `modulusLimbs` in `services/backend/src/jwk/modulus.ts` builds them and as the registry stores them.
- `add_whitelisted(Issuer, ByteArray)` becomes the issuer name and the audience, under the same pin as `initialize`.
- `grant_role` and `renounce_role` become the role name (`REVOKER_ROLE` or `DEFAULT_ADMIN_ROLE`; the admin role can only be renounced after the same transaction has granted it to another account) and the holder. A grant must name the pinned account: `MAINNET_PINS.governance` for `DEFAULT_ADMIN_ROLE`, `MAINNET_PINS.revoker` (or governance when unset) for `REVOKER_ROLE`; another address is `KMS_HOLDER_MISMATCH`. The governance multisig `0x0023d9f6…c391` is pinned (decision 9) and `revoker` is unset, so both roles go to it. Without a governance pin, every grant is `KMS_GOVERNANCE_UNPINNED`.

The issuer index must be 0 (Google) or 1 (Apple), as in `contracts/src/jwt/types.cairo`. A kid or audience must be a well-formed ByteArray of printable ASCII without spaces, and not empty. No felt may be missing or left over. The decoders are one table in `networks.ts` (`MAINNET_ENTRYPOINTS`): an entrypoint without an entry cannot be signed.

For every `set_key`, the tool then fetches the issuer's published keys itself, from `https://www.googleapis.com/oauth2/v3/certs` for Google and `https://appleid.apple.com/auth/keys` for Apple, and from nowhere else (HTTPS GET, no redirect, 256 KiB limit). The issuer must publish that kid exactly once, as an RS256 signing key (`kty` `RSA`, `alg` `RS256`, `use` `sig`, `e` `AQAB`) whose modulus equals the one in the call. Otherwise the tool stops with `OPERATOR_JWK_MISMATCH`; if the keys cannot be fetched it stops with `OPERATOR_JWK_UNAVAILABLE`. This runs in `prepare`, in `check`, and three times in `sign`: in the first preflight, again just before the prompt, and again after the confirmation, immediately before Cloud KMS is called. An input prepared before the issuer rotated its keys is therefore refused at `sign`: run the planner again. These two URLs are the only network destinations besides the RPC endpoint and Cloud KMS. A transaction without `set_key` fetches nothing from an issuer.

`sign` prints the raw review as before (the calls as felts), then the decoded calls, then one line per key the issuer check matched, and only then asks for the confirmation phrase:

```text
Decoded calls (what this signature authorizes on the registry):
1. initialize: 1 recovery audience(s)
     Google audience "900868881003-lf9r4l2cb9hei61lovavrscur3gc8r3c.apps.googleusercontent.com"
2. set_key: Google kid "943a3a5d7d919625a454e489b75c29adab57acba"
     modulus 2048 bits, sha256 ef3c9e33a6cdfb4021b6043ff45b5e87e877196596b54a9feb3183032b23157b
     n pIpnzA2ezyEERJSx…u-Fg6cGxwk7V16uQ
     KeySet modulus_hash 0x3f2391b684125930c3b17aafa4bd9768547af43d6a703ad55abc97a3f3e3129
Issuer check: Google kid "943a3a5d7d919625a454e489b75c29adab57acba": modulus equals the RS256 key published at https://www.googleapis.com/oauth2/v3/certs
```

`sha256` is over the modulus's 256 big-endian bytes. `n` is the first and last 16 characters of the base64url value in the issuer's JWKS; the tool compares the whole value. `KeySet modulus_hash` is the value the registry will emit in its `KeySet` event. Read the audiences and kids; the tool cannot know which audience you meant to add.

What this does not cover:

- **A principal that calls Cloud KMS directly.** The allowlist, the decoding, the audience pin and the issuer check are all in this tool. They constrain signatures made through it. Anyone who holds `cloudkms.signerVerifier` on the key can ask Cloud KMS to sign any 32-byte digest without running this tool, and none of these checks apply. IAM on the key, and the Cloud KMS audit log, are the controls there (see [GCP.md](GCP.md)).
- **`KmsK1Signer` used without `operator.ts`.** The signer decodes the calls and applies the audience pin, but it makes no network request, so it does not run the issuer check.
- **Audiences against an issuer.** No issuer publishes a list of audiences, so an audience is compared only with the pin in `networks.ts`. Apple audiences are refused until one is pinned.
- **Simulation and fee estimation.** The tool does not simulate the transaction or estimate its fee. The validation-enabled estimate is still made by hand, as the runbook describes.
- **The issuer's endpoint itself.** The check trusts TLS to the two URLs above at the moment it runs.

## Input schema

Cloud KMS is the only provider: `"provider": "gcp"` is required and `keyId` is the full key version name; see [GCP.md](GCP.md). An input without `provider`, with any other value, or with a `region` field (the removed AWS provider's schema) is refused with `OPERATOR_INPUT_INVALID`.

Root fields are exact: `schema: "kamui.kms-operator.v1"` (or `"kamui.kms-operator.v2"` plus a required `network`), `provider: "gcp"`, immutable `keyId` (key version name), full uncompressed `publicKey` (`0x04` + 64 hex x + 64 hex y), `accountAddress`, reviewed `classHash`, positive `maxFeeFri`, `rpcUrl`, `transaction`. Numeric fields in the JSON input are **strings** (decimal or `0x` hexadecimal), including all resource bounds. No unknown field is accepted at the root, transaction, call, details, or resource-bound level. HTTPS is required except for loopback test RPCs. URL userinfo and fragments are rejected. Input must be an ordinary file, owned by the operator, with no group/other permissions; symlink files and oversized input are rejected.

For an invoke, `transaction` has `kind: "invoke"`, a nonempty `calls` array, and `details`. Each call has only `contractAddress`, an identifier `entrypoint`, and felt-string `calldata`. Details contain exactly:

- `walletAddress` matching the root account, `cairoVersion: "1"`, the input network's `chainId`, `version: "0x3"` (or query `"0x100000000000000000000000000000003"`), the current `nonce`, and `tip`.
- `resourceBounds` with `l1_gas`, `l2_gas`, `l1_data_gas`; each has `max_amount` and `max_price_per_unit`. Use a fee estimate with **validation enabled**; this tool does not produce one. The signer caps the sum of all three amount-times-price bounds plus the L2 tip at `maxFeeFri`.
- Empty `paymasterData` and `accountDeploymentData`, and `nonceDataAvailabilityMode: "L1"`, `feeDataAvailabilityMode: "L1"`. This manual tool excludes paymaster/proof/deployment extensions.

For a deploy, replace the transaction with `kind: "deploy"` and `details` only. Keep the common chain/version/nonce/tip/resource-bound/data-availability fields above, with nonce `"0"`. Replace `walletAddress` and `cairoVersion` with `contractAddress` (the root predicted account), `classHash` (the root reviewed class), `addressSalt`, and `constructorCalldata` (the four felt strings from `KmsK1Signer.constructorCalldata()`). The tool requires the root predicted address to match the exact reviewed class, salt and KMS public coordinates. It accepts only the protocol's exact `CONTRACT_NOT_FOUND` code at that address as evidence of nondeployment; other errors fail closed. It fetches the declared Sierra class at that accepted block and recomputes its hash before allowing signing.

## Observation and artifact

All class/key/nonce reads within one preflight use the same accepted block hash returned by the selected RPC. Invoke preflight checks the exact full `get_public_key` coordinates, not an x-only or Ethereum-address approximation. The second preflight after confirmation can use a newer accepted block. A trusted RPC is still an assumption; this does not prove consensus, absence of pending transactions, continuing custody or freedom from a later governance/class change. Another operator/process must not write the account's nonce concurrently.

The result schema is `kamui.kms-signed.v2` for a pinned signature (mainnet, or the Sepolia rehearsal admin): the fields below plus `network` and `unsentRequest`, the JSON-RPC request an operator submits by hand. Any other Sepolia signature is `kamui.kms-signed.v1`: `kind`, `transactionHash`, four-limb `signature`, public `account`, `classHash`, `chainId`, complete original `transaction`, and `observation` with `blockHash`, `chainId`, `account`, `classHash`, `nonce`. It omits KMS references, cloud identity, access tokens and RPC URL. Exported helpers are `parseOperatorInput`, `preflight`, `reviewAndSign`, `readPrivateInput`, `reservePrivateOutput`, `safeStatus`, `HttpReadRpc`, `HttpIssuerKeys`, `assertIssuerKeys`, `reviewText`, and `OperatorRpcError`; the RPC transport accepts only hardcoded read methods, and the issuer transport only its two fixed URLs. No invoke/deploy/broadcast RPC method is implemented.

Local tests use mocked RPC and KMS plus ephemeral synthetic keys. They are not live KMS or Sepolia acceptance and do not authorize registry role handoff.

Signing alone sends nothing.
