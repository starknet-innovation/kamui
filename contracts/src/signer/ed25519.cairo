//! Ed25519 verifier class: Solana wallets (Phantom and others) and any Ed25519 signer.
//!
//! An Ed25519 wallet signs bytes it shows the user, so the signed message is the 64 lowercase
//! hex ASCII bytes of `message_hash` as 32 big-endian bytes, not the hash itself. The class
//! rebuilds those bytes from `message_hash` and requires the envelope to carry exactly them.
//! Verification runs through garaga's `is_valid_eddsa_signature`, which needs hints the signing
//! client computes with garaga's npm or Python package: the MSM hint and the square roots that
//! decompress R and the public key.
//!
//! Pubkey: `[low, high]`, the 32 little-endian bytes of the compressed public key as a u256 in
//! u128 halves (garaga's `Py_twisted`).
//! Signature (Serde of garaga's `EdDSASignatureWithHint`, consumed completely):
//!   Ry: u256 (low, high)       the 32 little-endian bytes of R
//!   s:  u256 (low, high)       below the group order
//!   msg: Span<u8>              its length felt (64), then the 64 hex bytes
//!   msm_hint: Span<felt252>    its length felt, then the hint
//!   sqrt_Rx_hint: u256
//!   sqrt_Px_hint: u256
//!
//! Checks, in order of cost (a failure in 1 to 4 returns false):
//!   1. shapes: pubkey of 2 felts within u128, with y below the field prime; at least 5
//!      signature felts, each of the first four within u128; msg_len exactly 64
//!   2. s below the group order 2^252 + 27742317777372353535851937790883648493 (RFC 8032,
//!      section 5.1.7). garaga uses s as a scalar without this check, so `s + L` would
//!      otherwise be a second valid signature for the same message
//!   3. the 64 message bytes equal the hex ASCII of `message_hash`
//!   4. the whole span deserializes as `EdDSASignatureWithHint` with no felt left over
//!   5. garaga: R and the pubkey decompress, lie on the curve and are not of small order, and
//!      `s * G == R + sha512(R || A || msg) * A`. garaga returns false for a wrong key or a
//!      wrong scalar whose hints match, and asserts when a hint does not match its scalar or
//!      point; the account's safe library call turns that panic into a rejected signature
//!
//! Ported from haycarlitos/shhh-wallet-cairo `src/signer/ed25519/verifier.cairo` (MIT), with
//! the s range check, the fixed message length and the pubkey range check added.

/// Order of the Ed25519 prime-order subgroup: `2^252 + 27742317777372353535851937790883648493`.
pub const ED25519_ORDER: u256 = 0x1000000000000000000000000000000014def9dea2f79cd65812631a5cf5d3ed;
/// Field prime `2^255 - 19`. The compressed key's low 255 bits must be below it.
pub const ED25519_PRIME: u256 = 0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffed;
/// Bytes of the signed message: 32 bytes of hash, two hex characters each.
pub const MSG_LEN: u32 = 64;

/// The compressed key as a u256, or `None` when a half does not fit in u128 or the y
/// coordinate (the value without its top sign bit) is not below the field prime.
pub fn read_ed25519_pubkey(pubkey: Span<felt252>) -> Option<u256> {
    if pubkey.len() != 2 {
        return Option::None;
    }
    let low: u128 = (*pubkey.at(0)).try_into()?;
    let high: u128 = (*pubkey.at(1)).try_into()?;
    let key = u256 { low, high };
    let y = u256 { low, high: high & 0x7fffffffffffffffffffffffffffffff };
    if y >= ED25519_PRIME {
        return Option::None;
    }
    Option::Some(key)
}

#[starknet::contract]
pub mod Ed25519Verifier {
    use garaga::signatures::eddsa_25519::{EdDSASignatureWithHint, is_valid_eddsa_signature};
    use crate::signer::interface::{ISigner, KIND_ED25519};
    use super::{ED25519_ORDER, MSG_LEN, read_ed25519_pubkey};

    /// `0123456789abcdef`.
    const HEX_CHARS: [u8; 16] = [
        0x30, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x61, 0x62, 0x63, 0x64, 0x65,
        0x66,
    ];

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
            let key = match read_ed25519_pubkey(pubkey) {
                Option::Some(k) => k,
                Option::None => { return false; },
            };
            if signature.len() < 5 {
                return false;
            }
            let mut cursor = signature;
            let _ry = match read_u256(ref cursor) {
                Option::Some(v) => v,
                Option::None => { return false; },
            };
            let s = match read_u256(ref cursor) {
                Option::Some(v) => v,
                Option::None => { return false; },
            };
            let msg_len: u32 = match (*signature.at(4)).try_into() {
                Option::Some(v) => v,
                Option::None => { return false; },
            };
            if msg_len != MSG_LEN || signature.len() < 5 + MSG_LEN {
                return false;
            }

            // 2. The scalar.
            if s >= ED25519_ORDER {
                return false;
            }

            // 3. The message is our hash in hex.
            let expected = hash_to_hex_ascii(message_hash);
            let mut i: u32 = 0;
            while i < MSG_LEN {
                let byte: u8 = match (*signature.at(5 + i)).try_into() {
                    Option::Some(v) => v,
                    Option::None => { return false; },
                };
                if byte != *expected.at(i) {
                    return false;
                }
                i += 1;
            }

            // 4. The envelope, hints included, and nothing after it.
            let mut rest = signature;
            let with_hint = match Serde::<EdDSASignatureWithHint>::deserialize(ref rest) {
                Option::Some(v) => v,
                Option::None => { return false; },
            };
            if !rest.is_empty() {
                return false;
            }

            // 5. The curve.
            is_valid_eddsa_signature(with_hint, key)
        }

        fn kind(self: @ContractState) -> felt252 {
            KIND_ED25519
        }

        /// Two u128 halves with y below the field prime. Whether the point decompresses and has
        /// large order is only known with a square-root hint, so garaga settles that at verify
        /// time by returning false; a key that fails there can be registered but never signs.
        fn validate_pubkey(self: @ContractState, pubkey: Span<felt252>) -> bool {
            read_ed25519_pubkey(pubkey).is_some()
        }
    }

    fn read_u256(ref cursor: Span<felt252>) -> Option<u256> {
        let low: u128 = (*cursor.pop_front()?).try_into()?;
        let high: u128 = (*cursor.pop_front()?).try_into()?;
        Option::Some(u256 { low, high })
    }

    /// The 64 lowercase hex characters of `message_hash` as 32 big-endian bytes.
    fn hash_to_hex_ascii(message_hash: felt252) -> Array<u8> {
        let v: u256 = message_hash.into();
        let mut bytes: Array<u8> = array![];
        append_u128_be(ref bytes, v.high);
        append_u128_be(ref bytes, v.low);
        let hex = HEX_CHARS.span();
        let mut out: Array<u8> = array![];
        for b in bytes {
            let hi: u32 = (b / 16).into();
            let lo: u32 = (b % 16).into();
            out.append(*hex.at(hi));
            out.append(*hex.at(lo));
        }
        out
    }

    fn append_u128_be(ref out: Array<u8>, value: u128) {
        let mut le: Array<u8> = array![];
        let mut rest = value;
        for _ in 0..16_u32 {
            le.append((rest % 256).try_into().unwrap());
            rest = rest / 256;
        }
        let mut j: u32 = 16;
        while j > 0 {
            j -= 1;
            out.append(*le.at(j));
        }
    }
}
