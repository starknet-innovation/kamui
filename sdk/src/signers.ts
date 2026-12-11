// Owners of several kinds. An owner is `(kind, pubkey)`; a STARK owner keeps signing `[r, s]`,
// any owner may sign the envelope `['KAMUI_SIGNER_V1', slot, kind, payload...]`, which the account
// routes to the verifier class of that kind. See contracts/src/owners.cairo and
// contracts/src/signer/. This module builds the payloads on the client side: a passkey through
// WebAuthn, a Starknet wallet through SNIP-12 typed data, a device key through the Stark curve.
//
// The slot an owner occupies comes from `KamuiReader.ownerSlot`,
// and the caller adds the envelope with `ownerEnvelope` once it knows it.
export * from './signers/envelope.js';
export * from './signers/encoding.js';
export * from './signers/p256.js';
export * from './signers/attestation.js';
export {
  WEBAUTHN_LIMITS,
  webauthnChallenge,
  type WebAuthnAssertion,
  parseAuthenticatorData,
  checkClientData,
  webauthnPayload,
  verifyWebauthnAssertion,
  assertionIsForRpId,
} from './signers/webauthn.js';
export * from './signers/passkey.js';
export * from './signers/stark.js';
export * from './signers/ethereum.js';
