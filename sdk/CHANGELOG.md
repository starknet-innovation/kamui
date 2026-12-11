# Changelog

## Unreleased

Breaking:

- Removed the iframe (`frame`) transport mode: deleted `sdk/src/frame.ts` and its exports, removed `mode: 'frame'` from `KamuiWallet`, removed the `framed` WebAuthn `crossOrigin` bypass from `checkClientData`, `webauthnPayload`, and `passkeyOwnerSigner`, and removed the keychain `/frame` route. Use `mode: 'redirect'` (default) or `mode: 'popup'` instead.
- Pruned deleted owner kinds (`P256`, `SECP256K1`, `EIP712_SECP256K1`, `ED25519`, `JWT_ES256`, `JWT_ES256_APPLE_SUB`) from `OWNER_KINDS`, `ownerKindName`, `OWNER_VALIDATE_GAS`, and `placeholderPayload`, and removed `EVM_KINDS`, `evmTypedData`, `eip712Digest`, `evmDigest`, `passkeysAvailable`, and the `typed_data` / `envelope` option of `evmOwnerSigner` (which now signs `EIP191_SECP256K1` via `personal_sign` only).
- Removed leftover `IVerifierRegistry` plumbing (`VERIFIER_TIMELOCK_SECONDS`, `proposeVerifierClassCall`, `executeVerifierClassCall`, `cancelRegistryOpCall`, `verifierOpId`, `verifierOpPayload`, `KamuiReader.verifierProposal`, and `KamuiReader.liveOp`). All four shipped verifier kinds (`STARK`, `WEBAUTHN_P256`, `STARK_SNIP12`, `EIP191_SECP256K1`) are pinned in the account class.

## 0.2.0 (2026-12-10)

First release on npm as `@starknetfoundation/kamui-sdk` (0.0.0 is a deprecated placeholder). Breaking compared with 0.1.0:

- `clientProofFacts(preimage, expectedMessage, chainId)` takes the network's chain id (felt). The proof's OS config hash is now checked against that network's pin (`v2ConfigFor`): Sepolia `0x57ed4d5e…dc57`, mainnet `0x5b3bc83b…e2d7a`. A network without a pin throws `prover: no proving profile for this network`.
- `browserRecoverBackend({ chainId, ... })` takes the network the caller is configured for, and refuses before any request or proof when its provider reports another network.

Added: `V2_MAINNET_CONFIG`, `v2ConfigFor(chainId)`.

## 0.1.0

First version.
