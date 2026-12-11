//! Class hashes of the verifier classes the account class ships with. They are compile-time
//! constants, like the registry address, so the constructor and therefore the account address do
//! not depend on them. `STARK` is verified inline by `OwnersComponent` and needs no verifier
//! class.
//!
//! Each value is the class hash of the contract of the same name in `src/signer/`, compiled
//! with the toolchain in `.tool-versions`. `tests/test_signers.cairo` declares each class and
//! checks it against these constants, so a change to a verifier that is not reflected here
//! fails the tests. Declare the three classes on a network before declaring the account.

pub const WEBAUTHN_P256_VERIFIER_CLASS: felt252 =
    0x40e71e4c847683ac7cc83c4d102b1406f323d1556db5bf2a2c84bb0d03b192b;
pub const STARK_SNIP12_VERIFIER_CLASS: felt252 =
    0x24c6fbe6587a7bfef536884fe85df4f0b7fc58f2eb2bf163ca817820034d624;
pub const EIP191_SECP256K1_VERIFIER_CLASS: felt252 =
    0x74cd43934f9bf7380ee7ad40a2693fe48926fd06c4f94cb3f810d7ac9556c04;
