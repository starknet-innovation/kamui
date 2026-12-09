//! WebAuthn (passkey) P-256 verifier class: the authentication assertion of WebAuthn Level 2,
//! section 7.2, checked on chain.
//!
//! The authenticator never signs our hash. It signs
//! `sha256(authenticatorData || sha256(clientDataJSON))`, and `clientDataJSON` carries our hash
//! as its base64url `challenge`. The class binds the two.
//!
//! Pubkey: `[x_low, x_high, y_low, y_high]`, the P-256 point as two u256 in u128 halves.
//! Signature (Serde over the span, consumed completely):
//!   authenticator_data: ByteArray   37 bytes or more
//!   client_data_json:   ByteArray   the JSON the browser produced
//!   r: u256 (low, high)
//!   s: u256 (low, high), low form (`s <= n / 2`)
//!
//! Checks, in order of cost (any failure returns false):
//!   1. sizes: authenticator_data in [37, 256], client_data_json in [81, 512]
//!   2. flags: user present (0x01) and user verified (0x04) both set
//!   3. client_data_json starts with the 36 bytes `{"type":"webauthn.get","challenge":"`
//!      (WebAuthn Level 3, 5.8.1.1 fixes the field order: type, challenge, origin, ...)
//!   4. the 43 bytes after that prefix equal base64url(message_hash as 32 big-endian bytes),
//!      and are followed by `"` and `,`
//!   5. r and s in (0, n), s in low form
//!   6. sha256 twice, then P-256 verify under the stored point
//!
//! Not checked, by design: origin and rpIdHash (the authenticator binds a credential to one RP
//! id, as Base, Daimo and OpenZeppelin also rely on), signCount (per-credential mutable state,
//! risk scoring only), backup flags. The signed message is a transaction or SNIP-12 hash, so it
//! already carries chain id, account and nonce.
//!
//! Ported from haycarlitos/shhh-wallet-cairo `src/signer/webauthn_p256/verifier.cairo` (MIT),
//! with the user-verified flag, the r/s range and low-s checks, the fixed challenge position,
//! the closing-quote check and the size bounds added.

/// secp256r1 group order.
pub const P256_ORDER: u256 = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551;
/// `P256_ORDER / 2`: the largest `s` of a low-form signature.
pub const P256_HALF_ORDER: u256 =
    0x7fffffff800000007fffffffffffffffde737d56d38bcf4279dce5617e3192a8;

pub const AUTH_DATA_MIN_LEN: u32 = 37;
pub const AUTH_DATA_MAX_LEN: u32 = 256;
/// `{"type":"webauthn.get","challenge":"` (36) + challenge (43) + `",` (2) = 81 bytes at least.
pub const CLIENT_DATA_MIN_LEN: u32 = 81;
pub const CLIENT_DATA_MAX_LEN: u32 = 512;
pub const CHALLENGE_PREFIX_LEN: u32 = 36;
pub const CHALLENGE_B64URL_LEN: u32 = 43;

#[starknet::contract]
pub mod WebAuthnP256Verifier {
    use core::sha256::compute_sha256_byte_array;
    use starknet::secp256_trait::{Secp256Trait, is_valid_signature};
    use starknet::secp256r1::Secp256r1Point;
    use crate::signer::interface::{ISigner, KIND_WEBAUTHN_P256};
    use super::{
        AUTH_DATA_MAX_LEN, AUTH_DATA_MIN_LEN, CHALLENGE_B64URL_LEN, CHALLENGE_PREFIX_LEN,
        CLIENT_DATA_MAX_LEN, CLIENT_DATA_MIN_LEN, P256_HALF_ORDER, P256_ORDER,
    };

    const FLAG_UP: u8 = 0x01;
    const FLAG_UV: u8 = 0x04;
    const POW_2_96: u128 = 0x1000000000000000000000000;
    const POW_2_64: u128 = 0x10000000000000000;
    const POW_2_32: u128 = 0x100000000;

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

            // Envelope.
            let mut cursor = signature;
            let auth_data: ByteArray = match Serde::deserialize(ref cursor) {
                Option::Some(b) => b,
                Option::None => { return false; },
            };
            let client_data: ByteArray = match Serde::deserialize(ref cursor) {
                Option::Some(b) => b,
                Option::None => { return false; },
            };
            let r = match read_u256(ref cursor) {
                Option::Some(v) => v,
                Option::None => { return false; },
            };
            let s = match read_u256(ref cursor) {
                Option::Some(v) => v,
                Option::None => { return false; },
            };
            if !cursor.is_empty() {
                return false;
            }

            // 1. Sizes.
            if auth_data.len() < AUTH_DATA_MIN_LEN || auth_data.len() > AUTH_DATA_MAX_LEN {
                return false;
            }
            if client_data.len() < CLIENT_DATA_MIN_LEN || client_data.len() > CLIENT_DATA_MAX_LEN {
                return false;
            }

            // 2. Flags: the user was present and verified.
            let flags: u8 = match auth_data.at(32) {
                Option::Some(b) => b,
                Option::None => { return false; },
            };
            if (flags & FLAG_UP) != FLAG_UP || (flags & FLAG_UV) != FLAG_UV {
                return false;
            }

            // 3. Type and challenge position.
            if !starts_with(@client_data, challenge_prefix().span()) {
                return false;
            }

            // 4. Challenge, then its closing quote and the comma before the next field.
            let expected = base64url_encode_32(message_hash);
            let mut j: u32 = 0;
            while j < CHALLENGE_B64URL_LEN {
                let got = match client_data.at(CHALLENGE_PREFIX_LEN + j) {
                    Option::Some(b) => b,
                    Option::None => { return false; },
                };
                if got != *expected.at(j) {
                    return false;
                }
                j += 1;
            }
            let after = CHALLENGE_PREFIX_LEN + CHALLENGE_B64URL_LEN;
            if client_data.at(after) != Option::Some(0x22) {
                return false;
            }
            if client_data.at(after + 1) != Option::Some(0x2C) {
                return false;
            }

            // 5. Signature scalars.
            if r == 0 || r >= P256_ORDER || s == 0 || s > P256_HALF_ORDER {
                return false;
            }

            // 6. Hashes and curve.
            let [i0, i1, i2, i3, i4, i5, i6, i7] = compute_sha256_byte_array(@client_data);
            let mut concat: ByteArray = auth_data.clone();
            append_u32_be(ref concat, i0);
            append_u32_be(ref concat, i1);
            append_u32_be(ref concat, i2);
            append_u32_be(ref concat, i3);
            append_u32_be(ref concat, i4);
            append_u32_be(ref concat, i5);
            append_u32_be(ref concat, i6);
            append_u32_be(ref concat, i7);
            let [o0, o1, o2, o3, o4, o5, o6, o7] = compute_sha256_byte_array(@concat);
            let digest = sha_words_to_u256(o0, o1, o2, o3, o4, o5, o6, o7);

            let point = match Secp256Trait::<Secp256r1Point>::secp256_ec_new_syscall(x, y) {
                Result::Ok(Option::Some(p)) => p,
                Result::Ok(Option::None) => { return false; },
                Result::Err(_) => { return false; },
            };
            is_valid_signature::<Secp256r1Point>(digest, r, s, point)
        }

        fn kind(self: @ContractState) -> felt252 {
            KIND_WEBAUTHN_P256
        }

        /// Four u128 halves, coordinates below the field prime, and the point on the curve.
        /// `(0, 0)` is not on the curve and is refused; a single zero coordinate is allowed
        /// when the point is on the curve.
        fn validate_pubkey(self: @ContractState, pubkey: Span<felt252>) -> bool {
            let (x, y) = match read_point(pubkey) {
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

    /// secp256r1 field prime.
    const P256_PRIME: u256 = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff;

    fn read_point(pubkey: Span<felt252>) -> Option<(u256, u256)> {
        if pubkey.len() != 4 {
            return Option::None;
        }
        let x_low: u128 = (*pubkey.at(0)).try_into()?;
        let x_high: u128 = (*pubkey.at(1)).try_into()?;
        let y_low: u128 = (*pubkey.at(2)).try_into()?;
        let y_high: u128 = (*pubkey.at(3)).try_into()?;
        let x = u256 { low: x_low, high: x_high };
        let y = u256 { low: y_low, high: y_high };
        // Coordinates are compared after no reduction: a value of `x + p` is refused here, so
        // the same point cannot be registered under several encodings.
        if x >= P256_PRIME || y >= P256_PRIME {
            return Option::None;
        }
        if x == 0 && y == 0 {
            return Option::None;
        }
        Option::Some((x, y))
    }

    fn read_u256(ref cursor: Span<felt252>) -> Option<u256> {
        let low: u128 = (*cursor.pop_front()?).try_into()?;
        let high: u128 = (*cursor.pop_front()?).try_into()?;
        Option::Some(u256 { low, high })
    }

    fn starts_with(data: @ByteArray, prefix: Span<u8>) -> bool {
        if data.len() < prefix.len() {
            return false;
        }
        let mut i: u32 = 0;
        let mut ok = true;
        while i < prefix.len() {
            if data.at(i) != Option::Some(*prefix.at(i)) {
                ok = false;
                break;
            }
            i += 1;
        }
        ok
    }

    /// `{"type":"webauthn.get","challenge":"`, 36 bytes.
    fn challenge_prefix() -> Array<u8> {
        array![
            0x7B, 0x22, 0x74, 0x79, 0x70, 0x65, 0x22, 0x3A, 0x22, 0x77, 0x65, 0x62, 0x61, 0x75,
            0x74, 0x68, 0x6E, 0x2E, 0x67, 0x65, 0x74, 0x22, 0x2C, 0x22, 0x63, 0x68, 0x61, 0x6C,
            0x6C, 0x65, 0x6E, 0x67, 0x65, 0x22, 0x3A, 0x22,
        ]
    }

    /// base64url without padding of the 32 big-endian bytes of `message_hash`: ten full
    /// three-byte groups (40 chars) and a two-byte tail (3 chars). The tail's last character
    /// encodes the low 4 bits of byte 31 followed by two zero bits.
    fn base64url_encode_32(message_hash: felt252) -> Array<u8> {
        let bytes = felt_to_be_bytes_32(message_hash);
        let mut out: Array<u8> = array![];
        let mut i: u32 = 0;
        while i < 30 {
            let b0: u32 = (*bytes.at(i)).into();
            let b1: u32 = (*bytes.at(i + 1)).into();
            let b2: u32 = (*bytes.at(i + 2)).into();
            let v: u32 = (b0 * 0x10000) + (b1 * 0x100) + b2;
            out.append(b64url_char((v / 0x40000) & 0x3f));
            out.append(b64url_char((v / 0x1000) & 0x3f));
            out.append(b64url_char((v / 0x40) & 0x3f));
            out.append(b64url_char(v & 0x3f));
            i += 3;
        }
        let b30: u32 = (*bytes.at(30)).into();
        let b31: u32 = (*bytes.at(31)).into();
        let v: u32 = (b30 * 0x10000) + (b31 * 0x100);
        out.append(b64url_char((v / 0x40000) & 0x3f));
        out.append(b64url_char((v / 0x1000) & 0x3f));
        out.append(b64url_char((v / 0x40) & 0x3f));
        out
    }

    fn b64url_char(v: u32) -> u8 {
        if v < 26 {
            (65 + v).try_into().unwrap()
        } else if v < 52 {
            (97 + v - 26).try_into().unwrap()
        } else if v < 62 {
            (48 + v - 52).try_into().unwrap()
        } else if v == 62 {
            45
        } else {
            95
        }
    }

    fn felt_to_be_bytes_32(x: felt252) -> Array<u8> {
        let v: u256 = x.into();
        let mut out: Array<u8> = array![];
        let mut i: u32 = 0;
        while i < 16 {
            let shift: u128 = pow2_u128(8 * (15 - i));
            out.append(((v.high / shift) & 0xff).try_into().unwrap());
            i += 1;
        }
        let mut j: u32 = 0;
        while j < 16 {
            let shift: u128 = pow2_u128(8 * (15 - j));
            out.append(((v.low / shift) & 0xff).try_into().unwrap());
            j += 1;
        }
        out
    }

    fn pow2_u128(exp: u32) -> u128 {
        let mut result: u128 = 1;
        let mut i: u32 = 0;
        while i < exp {
            result = result * 2;
            i += 1;
        }
        result
    }

    fn append_u32_be(ref out: ByteArray, w: u32) {
        out.append_byte(((w / 0x1000000) & 0xff).try_into().unwrap());
        out.append_byte(((w / 0x10000) & 0xff).try_into().unwrap());
        out.append_byte(((w / 0x100) & 0xff).try_into().unwrap());
        out.append_byte((w & 0xff).try_into().unwrap());
    }

    fn sha_words_to_u256(
        w0: u32, w1: u32, w2: u32, w3: u32, w4: u32, w5: u32, w6: u32, w7: u32,
    ) -> u256 {
        let a0: u128 = w0.into();
        let a1: u128 = w1.into();
        let a2: u128 = w2.into();
        let a3: u128 = w3.into();
        let a4: u128 = w4.into();
        let a5: u128 = w5.into();
        let a6: u128 = w6.into();
        let a7: u128 = w7.into();
        u256 {
            high: (a0 * POW_2_96) + (a1 * POW_2_64) + (a2 * POW_2_32) + a3,
            low: (a4 * POW_2_96) + (a5 * POW_2_64) + (a6 * POW_2_32) + a7,
        }
    }
}
