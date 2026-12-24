//! EIP-191 secp256k1 verifier class: `personal_sign` from MetaMask, Rabby, Coinbase Wallet and
//! every other EVM wallet, checked on chain.
//!
//! Browser wallets do not sign a raw hash. `personal_sign` prefixes the message before hashing
//! and signing, so a signature produced by a wallet never verifies under the raw class. This
//! class accepts what the wallet ships:
//!
//!     prefix = "\x19Ethereum Signed Message:\n32"
//!     digest = keccak256(prefix || message_hash as 32 big-endian bytes)
//!     (r, s, v) = secp256k1_sign(digest)
//!
//! The wallet popup shows the 32 bytes of `message_hash` as a hex blob. The verifier recomputes
//! `digest` from the hash the account passes in and recovers the key against it. Replay across
//! chains and accounts must be prevented by the hash itself. A transaction or SNIP-12 hash carries
//! chain id, account and nonce. The message that accepts ownership carries the account and the
//! owner anchor. An app that asks for a signature on its own hash must put them in.
//!
//! Pubkey: `[x_low, x_high, y_low, y_high]`, the secp256k1 point as two u256 in u128 halves.
//! Signature: `[r_low, r_high, s_low, s_high, y_parity]`, five felts, consumed completely.
//! `y_parity` is `v - 27` for a wallet that returns `v` in {27, 28}.
//!
//! Checks, in order of cost (any failure returns false):
//!   1. shapes: four pubkey felts and five signature felts, each one within u128 range, and
//!      `y_parity` in {0, 1}
//!   2. pubkey coordinates below the field prime and not both zero
//!   3. r and s in (0, n), with n the secp256k1 group order
//!   4. s in low form (`s <= n / 2`), as wallets produce (EIP-2)
//!   5. the EIP-191 digest, recovery, then comparison with the stored point
//!
//! Ported from haycarlitos/shhh-wallet-cairo `src/signer/eip191_secp256k1/verifier.cairo`
//! (MIT), with the r/s range and low-s checks and the coordinate range check added through the
//! shared secp256k1 helpers.
use core::integer::u128_byte_reverse;
use core::keccak::compute_keccak_byte_array;

/// `keccak256("\x19Ethereum Signed Message:\n32" || message_hash)` as the big-endian integer
/// Ethereum tooling treats a digest as. The 32 bytes of the hash are its u256 value, big-endian.
pub fn eip191_digest(message_hash: felt252) -> u256 {
    let value: u256 = message_hash.into();
    let mut buf: ByteArray = "\x19Ethereum Signed Message:\n32";
    buf.append_word(value.high.into(), 16);
    buf.append_word(value.low.into(), 16);
    // The core keccak returns the digest bytes read little-endian; swap to big-endian.
    let le = compute_keccak_byte_array(@buf);
    u256 { low: u128_byte_reverse(le.high), high: u128_byte_reverse(le.low) }
}

#[starknet::contract]
pub mod EIP191Secp256k1Verifier {
    use crate::signer::interface::{ISigner, KIND_EIP191_SECP256K1};
    use crate::signer::secp256k1::{is_on_curve, read_point, read_signature, recovers_to};
    use super::eip191_digest;

    #[storage]
    struct Storage {}

    #[abi(embed_v0)]
    impl ISignerImpl of ISigner<ContractState> {
        fn verify(
            self: @ContractState,
            message_hash: felt252,
            pubkey: Span<felt252>,
            signature: Span<felt252>,
        ) -> bool {
            let (x, y) = match read_point(pubkey) {
                Option::Some(p) => p,
                Option::None => { return false; },
            };
            let sig = match read_signature(signature) {
                Option::Some(s) => s,
                Option::None => { return false; },
            };
            recovers_to(eip191_digest(message_hash), sig, x, y)
        }

        fn kind(self: @ContractState) -> felt252 {
            KIND_EIP191_SECP256K1
        }

        /// Four u128 halves, coordinates below the field prime, and the point on the curve.
        fn validate_pubkey(self: @ContractState, pubkey: Span<felt252>) -> bool {
            match read_point(pubkey) {
                Option::Some((x, y)) => is_on_curve(x, y),
                Option::None => false,
            }
        }
    }
}
