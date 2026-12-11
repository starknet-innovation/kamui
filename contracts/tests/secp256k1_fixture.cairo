//! Reference vectors for `EIP191Secp256k1Verifier`. Do not edit by hand.
//!
//! Both vectors are signed by the same key, private key
//! 0x0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20; `pubkey` is its point.
//!
//! The raw and EIP-191 vectors come from haycarlitos/shhh-wallet-cairo (MIT),
//! `tests/signer_secp256k1_fixture.cairo` and `tests/signer_eip191_fixture.cairo`, produced
//! there by ethers (`SigningKey.sign` and `Wallet.signMessage(bytes)`). Neither depends on a
//! domain, so they hold for Kamui as they are; both were re-checked by recovering the key with
//! @noble/curves.

/// The raw and EIP-191 vectors sign this hash (as SHHH produced it).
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
