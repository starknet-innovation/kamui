//! Shared secp256k1 point, signature, and recovery helpers used by `EIP191Secp256k1Verifier`.
//!
//! Ported from haycarlitos/shhh-wallet-cairo `src/signer/secp256k1/verifier.cairo` (MIT), with
//! the r/s range and low-s checks, the coordinate range check and the shared helpers added.
use starknet::secp256_trait::{Secp256PointTrait, Secp256Trait, Signature, recover_public_key};
use starknet::secp256k1::Secp256k1Point;

/// secp256k1 group order n. `r` and `s` must be in `(0, n)`.
pub const SECP256K1_ORDER: u256 =
    0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141;
/// `n / 2`: the largest `s` of a low-form signature.
pub const SECP256K1_HALF_ORDER: u256 =
    0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;
/// secp256k1 field prime p. Coordinates must be below it.
pub const SECP256K1_PRIME: u256 =
    0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f;

pub const PUBKEY_LEN: u32 = 4;
pub const SIGNATURE_LEN: u32 = 5;

/// `(x, y)` from `[x_low, x_high, y_low, y_high]`. Refuses a wrong length, a half outside u128,
/// a coordinate at or above the field prime (so a point has one encoding) and `(0, 0)`.
pub fn read_point(pubkey: Span<felt252>) -> Option<(u256, u256)> {
    if pubkey.len() != PUBKEY_LEN {
        return Option::None;
    }
    let x_low: u128 = (*pubkey.at(0)).try_into()?;
    let x_high: u128 = (*pubkey.at(1)).try_into()?;
    let y_low: u128 = (*pubkey.at(2)).try_into()?;
    let y_high: u128 = (*pubkey.at(3)).try_into()?;
    let x = u256 { low: x_low, high: x_high };
    let y = u256 { low: y_low, high: y_high };
    if x >= SECP256K1_PRIME || y >= SECP256K1_PRIME {
        return Option::None;
    }
    if x == 0 && y == 0 {
        return Option::None;
    }
    Option::Some((x, y))
}

/// `Signature { r, s, y_parity }` from `[r_low, r_high, s_low, s_high, y_parity]`. Refuses a
/// wrong length, a half outside u128, `y_parity` outside {0, 1}, `r` or `s` outside `(0, n)` and
/// a high `s`.
pub fn read_signature(signature: Span<felt252>) -> Option<Signature> {
    if signature.len() != SIGNATURE_LEN {
        return Option::None;
    }
    let r_low: u128 = (*signature.at(0)).try_into()?;
    let r_high: u128 = (*signature.at(1)).try_into()?;
    let s_low: u128 = (*signature.at(2)).try_into()?;
    let s_high: u128 = (*signature.at(3)).try_into()?;
    let parity = *signature.at(4);
    let y_parity = if parity == 0 {
        false
    } else if parity == 1 {
        true
    } else {
        return Option::None;
    };
    let r = u256 { low: r_low, high: r_high };
    let s = u256 { low: s_low, high: s_high };
    if r == 0 || r >= SECP256K1_ORDER || s == 0 || s > SECP256K1_HALF_ORDER {
        return Option::None;
    }
    Option::Some(Signature { r, s, y_parity })
}

/// Whether `(x, y)` is a point of secp256k1. `(0, 0)` and off-curve pairs are not.
pub fn is_on_curve(x: u256, y: u256) -> bool {
    match Secp256Trait::<Secp256k1Point>::secp256_ec_new_syscall(x, y) {
        Result::Ok(Option::Some(_)) => true,
        Result::Ok(Option::None) => false,
        Result::Err(_) => false,
    }
}

/// Whether the key recovered from `digest` and `signature` is `(x, y)`. The signature must
/// already have passed `read_signature`, so recovery cannot panic on a bad scalar.
pub fn recovers_to(digest: u256, signature: Signature, x: u256, y: u256) -> bool {
    match recover_public_key::<Secp256k1Point>(digest, signature) {
        Option::Some(recovered) => match recovered.get_coordinates() {
            Result::Ok((rx, ry)) => rx == x && ry == y,
            Result::Err(_) => false,
        },
        Option::None => false,
    }
}
