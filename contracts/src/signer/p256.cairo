//! P-256 raw ECDSA verifier class: the signer signs `message_hash` itself, as a 32-byte scalar,
//! with nothing around it. For PIV smart cards, eIDAS qualified certificates, Apple DeviceCheck
//! and any other NIST P-256 signer that signs a digest directly. Passkeys use
//! `WebAuthnP256Verifier` instead: an authenticator signs its own assertion, never our hash.
//!
//! Pubkey: `[x_low, x_high, y_low, y_high]`, the P-256 point as two u256 in u128 halves.
//! Signature: `[r_low, r_high, s_low, s_high]`, with `s` in low form (`s <= n / 2`). SHHH's
//! layout carried a fifth `y_parity` felt for symmetry with its secp256k1 class; the verifier
//! never read it, so it is dropped here and a five-felt signature is refused.
//!
//! Checks, in order of cost (any failure returns false, nothing panics):
//!   1. shapes: pubkey of 4 felts, signature of 4 felts, every felt within u128
//!   2. point: coordinates below the field prime, not `(0, 0)`, on the curve through
//!      `secp256_ec_new_syscall`
//!   3. scalars: r and s in (0, n), s in low form
//!   4. P-256 verify of `message_hash` under the stored point
//!
//! Ported from haycarlitos/shhh-wallet-cairo `src/signer/p256/verifier.cairo` (MIT), with the
//! r/s range and low-s checks, the coordinate range check and the four-felt signature added.

/// secp256r1 field prime. Coordinates are compared unreduced: `x + p` is refused, so one point
/// has one encoding.
pub const P256_PRIME: u256 = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff;

/// `(x, y)` of a four-felt pubkey, or `None` when a felt does not fit in u128, a coordinate is
/// not below the prime, or the point is `(0, 0)`.
pub fn read_p256_point(pubkey: Span<felt252>) -> Option<(u256, u256)> {
    if pubkey.len() != 4 {
        return Option::None;
    }
    let x_low: u128 = (*pubkey.at(0)).try_into()?;
    let x_high: u128 = (*pubkey.at(1)).try_into()?;
    let y_low: u128 = (*pubkey.at(2)).try_into()?;
    let y_high: u128 = (*pubkey.at(3)).try_into()?;
    let x = u256 { low: x_low, high: x_high };
    let y = u256 { low: y_low, high: y_high };
    if x >= P256_PRIME || y >= P256_PRIME {
        return Option::None;
    }
    if x == 0 && y == 0 {
        return Option::None;
    }
    Option::Some((x, y))
}

#[starknet::contract]
pub mod P256Verifier {
    use starknet::secp256_trait::{Secp256Trait, is_valid_signature};
    use starknet::secp256r1::Secp256r1Point;
    use crate::signer::interface::{ISigner, KIND_P256};
    use crate::signer::webauthn_p256::{P256_HALF_ORDER, P256_ORDER};
    use super::read_p256_point;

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
            // 1. Shapes.
            if signature.len() != 4 {
                return false;
            }
            let (x, y) = match read_p256_point(pubkey) {
                Option::Some(p) => p,
                Option::None => { return false; },
            };
            let mut cursor = signature;
            let r = match read_u256(ref cursor) {
                Option::Some(v) => v,
                Option::None => { return false; },
            };
            let s = match read_u256(ref cursor) {
                Option::Some(v) => v,
                Option::None => { return false; },
            };

            // 2. The point.
            let point = match Secp256Trait::<Secp256r1Point>::secp256_ec_new_syscall(x, y) {
                Result::Ok(Option::Some(p)) => p,
                Result::Ok(Option::None) => { return false; },
                Result::Err(_) => { return false; },
            };

            // 3. Scalars.
            if r == 0 || r >= P256_ORDER || s == 0 || s > P256_HALF_ORDER {
                return false;
            }

            // 4. The curve.
            let digest: u256 = message_hash.into();
            is_valid_signature::<Secp256r1Point>(digest, r, s, point)
        }

        fn kind(self: @ContractState) -> felt252 {
            KIND_P256
        }

        /// Four u128 halves, coordinates below the field prime, and the point on the curve.
        /// `(0, 0)` is not on the curve and is refused; a single zero coordinate is allowed
        /// when the point is on the curve.
        fn validate_pubkey(self: @ContractState, pubkey: Span<felt252>) -> bool {
            let (x, y) = match read_p256_point(pubkey) {
                Option::Some(p) => p,
                Option::None => { return false; },
            };
            match Secp256Trait::<Secp256r1Point>::secp256_ec_new_syscall(x, y) {
                Result::Ok(Option::Some(_)) => true,
                Result::Ok(Option::None) => false,
                Result::Err(_) => false,
            }
        }
    }

    fn read_u256(ref cursor: Span<felt252>) -> Option<u256> {
        let low: u128 = (*cursor.pop_front()?).try_into()?;
        let high: u128 = (*cursor.pop_front()?).try_into()?;
        Option::Some(u256 { low, high })
    }
}
