//! Pluggable signer interface: an owner or a guardian is `(kind, pubkey)`, and the account
//! verifies its signatures by `library_call` into a separately declared verifier class.
//!
//! Ported from haycarlitos/shhh-wallet-cairo `src/signer/interface.cairo` (MIT, see
//! THIRD_PARTY.md). Kind tags are ASCII short strings so they read in explorers and cannot be
//! mistaken for key material.
//!
//! A verifier runs in the account's execution context (a library call has only one contract
//! involved). It must be a pure computation: no storage writes, no calls, no events, no class
//! replacement. The account adds a verifier class only through a timelocked proposal.

/// SRC-5 id of `ISigner`: `starknet_keccak("ISigner_V1")`.
pub const ISIGNER_ID: felt252 = 0x94c5a761f34b25a4e603c651ac0e1fc4fad9cdb5517f7fa1bb54044c7e5ef8;

/// Kinds shipped with the account class.
pub const KIND_STARK: felt252 = 'STARK';
pub const KIND_WEBAUTHN_P256: felt252 = 'WEBAUTHN_P256';
pub const KIND_STARK_SNIP12: felt252 = 'STARK_SNIP12';

/// Kinds reserved for verifier classes added later through the registry.
pub const KIND_P256: felt252 = 'P256';
pub const KIND_SECP256K1: felt252 = 'SECP256K1';
pub const KIND_ED25519: felt252 = 'ED25519';
pub const KIND_EIP191_SECP256K1: felt252 = 'EIP191_SECP256K1';
pub const KIND_EIP712_SECP256K1: felt252 = 'EIP712_SECP256K1';
pub const KIND_JWT_ES256: felt252 = 'JWT_ES256';
pub const KIND_JWT_ES256_APPLE_SUB: felt252 = 'JWT_ES256_APPLE_SUB';
pub const KIND_FALCON_512: felt252 = 'FALCON_512';

#[starknet::interface]
pub trait ISigner<TContractState> {
    /// Whether `signature` authorizes `message_hash` under `pubkey`. Returns `true` only when
    /// the signature verifies and the whole `signature` span was consumed.
    fn verify(
        self: @TContractState,
        message_hash: felt252,
        pubkey: Span<felt252>,
        signature: Span<felt252>,
    ) -> bool;
    /// The kind tag this class implements.
    fn kind(self: @TContractState) -> felt252;
    /// Whether `pubkey` is a well-formed key for this kind (length, range, curve membership
    /// where the primitive can check it without panicking). Called before any key is stored.
    fn validate_pubkey(self: @TContractState, pubkey: Span<felt252>) -> bool;
}

/// `poseidon([kind, pubkey...])`: what the account stores for an owner or guardian whose key is
/// not a single felt. The same raw key under two kinds gives two different commitments.
pub fn owner_commitment(kind: felt252, pubkey: Span<felt252>) -> felt252 {
    let mut data: Array<felt252> = array![kind];
    for felt in pubkey {
        data.append(*felt);
    }
    core::poseidon::poseidon_hash_span(data.span())
}
