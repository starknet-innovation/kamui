//! Reference vectors for the secp256k1 verifier classes. Do not edit by hand.
//!
//! All three vectors are signed by the same key, private key
//! 0x0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20; `pubkey` is its point.
//!
//! The raw and EIP-191 vectors come from haycarlitos/shhh-wallet-cairo (MIT),
//! `tests/signer_secp256k1_fixture.cairo` and `tests/signer_eip191_fixture.cairo`, produced
//! there by ethers (`SigningKey.sign` and `Wallet.signMessage(bytes)`). Neither depends on a
//! domain, so they hold for Kamui as they are; both were re-checked by recovering the key with
//! @noble/curves. The SHHH EIP-712 vector was signed under the Shhh domain and is not used.
//!
//! The EIP-712 vector is Kamui's own, produced with @noble/curves 1.7.0 and @noble/hashes 1.6.0
//! by a one-off bun script in `sdk/` (not kept):
//!
//!     DOMAIN_TYPEHASH = keccak256("EIP712Domain(string name,string version,uint256 chainId,bytes32
//!     salt)")
//!     NAME_HASH       = keccak256("Kamui")
//!     VERSION_HASH    = keccak256("1")
//!     MSG_TYPEHASH    = keccak256("MessageHash(bytes32 hash)")
//!     domain_separator = keccak256(DOMAIN_TYPEHASH || NAME_HASH || VERSION_HASH
//!                                  || be32(chainId) || be32(salt))
//!     struct_hash      = keccak256(MSG_TYPEHASH || be32(message_hash))
//!     final_hash       = keccak256(0x19 0x01 || domain_separator || struct_hash)
//!     (r, s, v)        = secp256k1.sign(final_hash, private_key, { lowS: true })
//!
//! with chainId = 0x534e5f4d41494e ('SN_MAIN' as uint256), salt = 0x5eba (the account address)
//! and message_hash = MESSAGE_HASH. The script checked `recoverPublicKey(final_hash)` against
//! `getPublicKey(private_key)` before printing.

/// Signed by every vector; the SNIP-12 fixture's message hash.
pub const MESSAGE_HASH: felt252 = 0x5bcd634ce46c7234bd7a4b0959c3c5edeed7f569dcfb7b33e23d7e2197a2a2;
/// The raw and EIP-191 vectors sign this hash (one nibble longer, as SHHH produced it).
pub const SHHH_MESSAGE_HASH: felt252 =
    0x5bcd634ce46c7234bd7a4b0959c3c5edeed7f569dcfb7b33e23d7e2197a2a2f;

/// `[x_low, x_high, y_low, y_high]` of the signing key:
/// x = 0x84bf7562262bbd6940085748f3be6afa52ae317155181ece31b66351ccffa4b0,
/// y = 0x8cc43d63b2859d469fee15f31c9edb5324266e6fd0407e87382d60fc4511acd8.
pub fn pubkey() -> Array<felt252> {
    array![
        0x52ae317155181ece31b66351ccffa4b0, 0x84bf7562262bbd6940085748f3be6afa,
        0x24266e6fd0407e87382d60fc4511acd8, 0x8cc43d63b2859d469fee15f31c9edb53,
    ]
}

// Raw secp256k1 over SHHH_MESSAGE_HASH.
//   r = 0x4e63a4ca733205851fc9884e0d230d0a077fc46b2b029f2b8362ad9a68b963ab
//   s = 0x3a8fe8c16ee56382624fad3f65a36d9b292d617d0b639a58ddf79c047a01e95c
//   y_parity = 1

pub fn raw_signature() -> Array<felt252> {
    array![
        0x77fc46b2b029f2b8362ad9a68b963ab, 0x4e63a4ca733205851fc9884e0d230d0a,
        0x292d617d0b639a58ddf79c047a01e95c, 0x3a8fe8c16ee56382624fad3f65a36d9b, 0x1,
    ]
}

// EIP-191 `personal_sign` over SHHH_MESSAGE_HASH: the wallet signed
// keccak256("\x19Ethereum Signed Message:\n32" || be32(SHHH_MESSAGE_HASH))
//   = 0x07e7565468a0f6095e49944c7a7e93c1a80161a934f7625826775f87708e50af.
//   r = 0x7ee521432a511441926a07e495a0016f540eebef7dc1572e5d7f429522334d36
//   s = 0x6cad2c6b8577ed622a965f1cae106a99ef490c9af86156b20176779c1cce26bd
//   v = 27 (y_parity = 0)

pub const EIP191_DIGEST: u256 = 0x07e7565468a0f6095e49944c7a7e93c1a80161a934f7625826775f87708e50af;

pub fn eip191_signature() -> Array<felt252> {
    array![
        0x540eebef7dc1572e5d7f429522334d36, 0x7ee521432a511441926a07e495a0016f,
        0xef490c9af86156b20176779c1cce26bd, 0x6cad2c6b8577ed622a965f1cae106a99, 0x0,
    ]
}

// EIP-712 `eth_signTypedData_v4` over MESSAGE_HASH under the Kamui domain.

pub const EIP712_CHAIN_ID: felt252 = 'SN_MAIN';
pub const EIP712_SALT: felt252 = 0x5eba;
pub const EIP712_DOMAIN_TYPEHASH: u256 =
    0xa604fff5a27d5951f334ccda7abff3286a8af29caeeb196a6f2b40a1dce7612b;
pub const EIP712_NAME_HASH: u256 =
    0x49b0c98995079c0090c8644f933868755b9d3d3d375ea5913a9ce7fc1c8b5536;
pub const EIP712_VERSION_HASH: u256 =
    0xc89efdaa54c0f20c7adf612882df0950f5a951637e0307cdcb4c672f298b8bc6;
pub const EIP712_MSG_TYPEHASH: u256 =
    0xddbb42c14c926ce2b204d00ecc48d770e111c85fe954c1bbbb4a7f6f4b2fbbb9;
pub const EIP712_DOMAIN_SEPARATOR: u256 =
    0xb9822739e7ae5a8508b59af5797fc3526bcd3bda338e32daecc509451e09daf6;
pub const EIP712_STRUCT_HASH: u256 =
    0x92ac16b89b4dfe74e24a16f97ac83f639336a0dc04ddcee6dacab8eadb889e65;
pub const EIP712_FINAL_HASH: u256 =
    0x53b520fa6e462a818b05b31cc2100762b8a8829ae80959c2a24c8999b3656f13;

//   r = 0x3b09237555f89e80565f4798c314a44de513d7c6553fb1e7ae6fae776fcb15c5
//   s = 0x3f6b77cab17a0a6d36de3620cffef687fafd6063fef0d2581d44608bafba7fe0
//   v = 27 (y_parity = 0)
pub fn eip712_signature() -> Array<felt252> {
    array![
        0xe513d7c6553fb1e7ae6fae776fcb15c5, 0x3b09237555f89e80565f4798c314a44d,
        0xfafd6063fef0d2581d44608bafba7fe0, 0x3f6b77cab17a0a6d36de3620cffef687, 0x0,
    ]
}
