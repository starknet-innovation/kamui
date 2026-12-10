//! JWT ES256 verifier class: a JSON Web Signature (RFC 7515) signed with ECDSA P-256 over
//! SHA-256 (RFC 7518 `ES256`), checked on chain, with the issuer fixed to Sign in with Apple.
//!
//! The identity provider never signs our hash. It signs
//! `sha256(header_b64url || "." || payload_b64url)`, and the token's `nonce` claim carries our
//! hash: the app asks for a login with `nonce = base64url(message_hash as 32 big-endian bytes)`,
//! the provider copies that string into the token it signs, and this class checks that the
//! 43 characters of the `nonce` claim are that encoding of `message_hash`. So the signature
//! binds the message hash the way a passkey assertion binds its challenge.
//!
//! The issuer is the constant `https://appleid.apple.com`. The owner is "whoever this signing
//! key signs for", not a user: see `jwt_es256_apple_sub` for the class that also binds the
//! user's `sub` claim. Apple publishes RSA keys at `appleid.apple.com/auth/keys` and signs its
//! id tokens RS256 as of 2026-12; this class only accepts ES256 and so needs an ES256 key under
//! the Apple issuer string. Google tokens use Kamui's SNIP-36 path (`src/jwt/`, `src/social/`),
//! not this class.
//!
//! Pubkey: `[x_low, x_high, y_low, y_high]`, the provider's P-256 signing key as two u256 in
//! u128 halves.
//! Signature (Serde over the span, consumed completely):
//!   header_b64url:   ByteArray   the JOSE header as sent, base64url without padding
//!   payload_decoded: ByteArray   the claims JSON, decoded (the nonce and issuer are literal
//!                                ASCII only in this form). The class re-encodes it to build
//!                                the signing input, so a payload that was not signed fails
//!                                the ECDSA check.
//!   nonce_offset:    u32         index of the 43-character nonce value in payload_decoded
//!   iss_offset:      u32         index of the 25-character issuer value in payload_decoded
//!   r: u256 (low, high)
//!   s: u256 (low, high), low form (`s <= n / 2`)
//!   y_parity:        felt252     0 or 1, kept for the envelope shape, not used
//!
//! Checks, in order of cost (any failure returns false):
//!   1. shape: pubkey is a P-256 point below the field prime and not (0, 0); the span is
//!      consumed completely; y_parity is 0 or 1
//!   2. sizes: header_b64url in [HEADER_B64_MIN_LEN, HEADER_B64_MAX_LEN], payload_decoded in
//!      [PAYLOAD_MIN_LEN, PAYLOAD_MAX_LEN]
//!   3. offsets: nonce_offset and iss_offset are below the payload length and leave room for
//!      their value, their key and their closing quote, checked before any indexing
//!   4. nonce: the 43 bytes at nonce_offset equal base64url(message_hash as 32 big-endian
//!      bytes), preceded by `"nonce":"` and followed by `"`
//!   5. issuer: the 25 bytes at iss_offset equal `https://appleid.apple.com`, preceded by
//!      `"iss":"` and followed by `"`
//!   6. r and s in (0, n), s in low form
//!   7. alg: the header decodes from base64url and has a top-level member `"alg":"ES256"`
//!      (preceded by `{` or `,`, followed by `,` or `}`)
//!   8. sha256 of `header_b64url || "." || base64url(payload_decoded)`, then P-256 verify under
//!      the stored point
//!
//! Not checked, by design: `aud`, `exp`, `iat` (the signed message is a transaction or SNIP-12
//! hash, so it already carries chain id, account and nonce, and a token is only usable for the
//! one hash it names), `kid` (the stored key is the only key accepted).
//!
//! Ported from haycarlitos/shhh-wallet-cairo `src/signer/jwt_es256/verifier.cairo` (MIT), with
//! the r/s range and low-s checks, the header and payload size bounds, overflow-free offset
//! checks, the `"nonce":"` and `"iss":"` anchors with their closing quotes, the `alg` check and
//! the point validation at verify time added.

use super::webauthn_p256::{P256_HALF_ORDER, P256_ORDER};

/// `{"alg":"ES256"}` is 15 bytes, 20 characters once encoded.
pub const HEADER_B64_MIN_LEN: u32 = 20;
/// Apple's header `{"kid":"...","alg":"..."}` is about 42 characters; room for `typ` and `x5t`.
pub const HEADER_B64_MAX_LEN: u32 = 256;
/// `{"iss":"<25>","nonce":"<43>"}` is 89 bytes.
pub const PAYLOAD_MIN_LEN: u32 = 89;
/// An Apple id token payload with every documented claim is about 450 bytes.
pub const PAYLOAD_MAX_LEN: u32 = 1024;
/// The decoded header is at most three quarters of its encoding.
pub const HEADER_MAX_LEN: u32 = 192;
pub const CHALLENGE_B64URL_LEN: u32 = 43;
/// `https://appleid.apple.com`.
pub const ISSUER_LEN: u32 = 25;
/// `"nonce":"`.
pub const NONCE_KEY_LEN: u32 = 9;
/// `"iss":"`.
pub const ISS_KEY_LEN: u32 = 7;
/// `"alg":"ES256"`.
pub const ALG_MEMBER_LEN: u32 = 13;

/// `https://appleid.apple.com`, 25 bytes.
pub fn apple_issuer() -> Array<u8> {
    array![
        0x68, 0x74, 0x74, 0x70, 0x73, 0x3A, 0x2F, 0x2F, 0x61, 0x70, 0x70, 0x6C, 0x65, 0x69, 0x64,
        0x2E, 0x61, 0x70, 0x70, 0x6C, 0x65, 0x2E, 0x63, 0x6F, 0x6D,
    ]
}

/// `"nonce":"`, 9 bytes.
pub fn nonce_key() -> Array<u8> {
    array![0x22, 0x6E, 0x6F, 0x6E, 0x63, 0x65, 0x22, 0x3A, 0x22]
}

/// `"iss":"`, 7 bytes.
pub fn iss_key() -> Array<u8> {
    array![0x22, 0x69, 0x73, 0x73, 0x22, 0x3A, 0x22]
}

/// `"alg":"ES256"`, 13 bytes.
pub fn alg_member() -> Array<u8> {
    array![0x22, 0x61, 0x6C, 0x67, 0x22, 0x3A, 0x22, 0x45, 0x53, 0x32, 0x35, 0x36, 0x22]
}

/// Whether the bytes of `data` at `[at, at + expected.len())` equal `expected`. The caller
/// has already checked that the window is inside `data`.
pub fn bytes_at_equal(data: @ByteArray, at: u32, expected: Span<u8>) -> bool {
    let mut i: u32 = 0;
    let mut ok = true;
    while i < expected.len() {
        if data.at(at + i) != Option::Some(*expected.at(i)) {
            ok = false;
            break;
        }
        i += 1;
    }
    ok
}

/// Whether `payload[at - key.len() .. at + value_len + 1]` is `key || value || '"'` for a value
/// the caller compares separately: here only the key before and the quote after are checked.
/// Returns false, without indexing, when the window does not fit.
pub fn claim_window_fits(payload: @ByteArray, at: u32, key: Span<u8>, value_len: u32) -> bool {
    let len = payload.len();
    if at < key.len() || at >= len {
        return false;
    }
    // `len - at` cannot underflow here, and a value plus its closing quote must fit.
    if len - at < value_len + 1 {
        return false;
    }
    if !bytes_at_equal(payload, at - key.len(), key) {
        return false;
    }
    payload.at(at + value_len) == Option::Some(0x22)
}

/// The decoded header has `"alg":"ES256"` as a member: the 13 bytes appear with `{` or `,`
/// before them and `,` or `}` after them.
pub fn header_declares_es256(header: @ByteArray) -> bool {
    let member = alg_member();
    let len = header.len();
    if len < ALG_MEMBER_LEN + 2 {
        return false;
    }
    let last_start = len - ALG_MEMBER_LEN - 1;
    let mut at: u32 = 1;
    let mut found = false;
    while at <= last_start {
        let before = header.at(at - 1);
        if (before == Option::Some(0x7B) || before == Option::Some(0x2C))
            && bytes_at_equal(header, at, member.span()) {
            let after = header.at(at + ALG_MEMBER_LEN);
            if after == Option::Some(0x2C) || after == Option::Some(0x7D) {
                found = true;
                break;
            }
        }
        at += 1;
    }
    found
}

/// base64url without padding of `input`: each 3 bytes give 4 characters, a 1-byte tail gives
/// 2, a 2-byte tail gives 3.
pub fn base64url_encode_bytes(input: @ByteArray) -> ByteArray {
    let mut out: ByteArray = Default::default();
    let total = input.len();
    let full_groups = total / 3;
    let mut g: u32 = 0;
    while g < full_groups {
        let i = g * 3;
        let b0: u32 = input.at(i).unwrap().into();
        let b1: u32 = input.at(i + 1).unwrap().into();
        let b2: u32 = input.at(i + 2).unwrap().into();
        let v: u32 = (b0 * 0x10000) + (b1 * 0x100) + b2;
        out.append_byte(b64url_char((v / 0x40000) & 0x3f));
        out.append_byte(b64url_char((v / 0x1000) & 0x3f));
        out.append_byte(b64url_char((v / 0x40) & 0x3f));
        out.append_byte(b64url_char(v & 0x3f));
        g += 1;
    }
    let tail_start = full_groups * 3;
    let tail = total - tail_start;
    if tail == 1 {
        let b0: u32 = input.at(tail_start).unwrap().into();
        let v: u32 = b0 * 0x10000;
        out.append_byte(b64url_char((v / 0x40000) & 0x3f));
        out.append_byte(b64url_char((v / 0x1000) & 0x3f));
    } else if tail == 2 {
        let b0: u32 = input.at(tail_start).unwrap().into();
        let b1: u32 = input.at(tail_start + 1).unwrap().into();
        let v: u32 = (b0 * 0x10000) + (b1 * 0x100);
        out.append_byte(b64url_char((v / 0x40000) & 0x3f));
        out.append_byte(b64url_char((v / 0x1000) & 0x3f));
        out.append_byte(b64url_char((v / 0x40) & 0x3f));
    }
    out
}

/// Inverse of `base64url_encode_bytes`. None for a padding character, a character outside
/// the alphabet, or a length of the form 4k + 1.
pub fn base64url_decode_bytes(input: @ByteArray) -> Option<ByteArray> {
    let total = input.len();
    if total % 4 == 1 {
        return Option::None;
    }
    let mut out: ByteArray = Default::default();
    let full_groups = total / 4;
    let mut g: u32 = 0;
    let mut ok = true;
    while g < full_groups {
        let i = g * 4;
        let c0 = b64url_value(input.at(i).unwrap());
        let c1 = b64url_value(input.at(i + 1).unwrap());
        let c2 = b64url_value(input.at(i + 2).unwrap());
        let c3 = b64url_value(input.at(i + 3).unwrap());
        if c0 == 64 || c1 == 64 || c2 == 64 || c3 == 64 {
            ok = false;
            break;
        }
        let v: u32 = (c0 * 0x40000) + (c1 * 0x1000) + (c2 * 0x40) + c3;
        out.append_byte(((v / 0x10000) & 0xff).try_into().unwrap());
        out.append_byte(((v / 0x100) & 0xff).try_into().unwrap());
        out.append_byte((v & 0xff).try_into().unwrap());
        g += 1;
    }
    if !ok {
        return Option::None;
    }
    let tail_start = full_groups * 4;
    let tail = total - tail_start;
    if tail == 2 {
        let c0 = b64url_value(input.at(tail_start).unwrap());
        let c1 = b64url_value(input.at(tail_start + 1).unwrap());
        if c0 == 64 || c1 == 64 {
            return Option::None;
        }
        let v: u32 = (c0 * 0x40000) + (c1 * 0x1000);
        out.append_byte(((v / 0x10000) & 0xff).try_into().unwrap());
    } else if tail == 3 {
        let c0 = b64url_value(input.at(tail_start).unwrap());
        let c1 = b64url_value(input.at(tail_start + 1).unwrap());
        let c2 = b64url_value(input.at(tail_start + 2).unwrap());
        if c0 == 64 || c1 == 64 || c2 == 64 {
            return Option::None;
        }
        let v: u32 = (c0 * 0x40000) + (c1 * 0x1000) + (c2 * 0x40);
        out.append_byte(((v / 0x10000) & 0xff).try_into().unwrap());
        out.append_byte(((v / 0x100) & 0xff).try_into().unwrap());
    }
    Option::Some(out)
}

/// The 6-bit value of a base64url character, or 64 for any other byte.
pub fn b64url_value(c: u8) -> u32 {
    let c: u32 = c.into();
    if c >= 65 && c <= 90 {
        c - 65
    } else if c >= 97 && c <= 122 {
        c - 97 + 26
    } else if c >= 48 && c <= 57 {
        c - 48 + 52
    } else if c == 45 {
        62
    } else if c == 95 {
        63
    } else {
        64
    }
}

pub fn b64url_char(v: u32) -> u8 {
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

/// base64url without padding of the 32 big-endian bytes of `message_hash`: ten full
/// three-byte groups (40 chars) and a two-byte tail (3 chars).
pub fn base64url_encode_32(message_hash: felt252) -> Array<u8> {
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

pub fn felt_to_be_bytes_32(x: felt252) -> Array<u8> {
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

/// `sha256(header_b64url || "." || base64url(payload_decoded))` as a u256.
pub fn jws_digest(header_b64: @ByteArray, payload_decoded: @ByteArray) -> u256 {
    let payload_b64 = base64url_encode_bytes(payload_decoded);
    let mut signing_input: ByteArray = header_b64.clone();
    signing_input.append_byte(0x2E);
    signing_input.append(@payload_b64);
    let [w0, w1, w2, w3, w4, w5, w6, w7] = core::sha256::compute_sha256_byte_array(@signing_input);
    sha_words_to_u256(w0, w1, w2, w3, w4, w5, w6, w7)
}

const POW_2_96: u128 = 0x1000000000000000000000000;
const POW_2_64: u128 = 0x10000000000000000;
const POW_2_32: u128 = 0x100000000;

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

/// secp256r1 field prime.
pub const P256_PRIME: u256 = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff;

/// The P-256 point in the first four felts of `pubkey`, if they are four u128 halves below the
/// field prime and not (0, 0). Coordinates are compared without reduction, so a value of
/// `x + p` is refused and the same point has one encoding.
pub fn read_point(pubkey: Span<felt252>) -> Option<(u256, u256)> {
    if pubkey.len() < 4 {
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

pub fn read_u32(ref cursor: Span<felt252>) -> Option<u32> {
    (*cursor.pop_front()?).try_into()
}

pub fn read_u256(ref cursor: Span<felt252>) -> Option<u256> {
    let low: u128 = (*cursor.pop_front()?).try_into()?;
    let high: u128 = (*cursor.pop_front()?).try_into()?;
    Option::Some(u256 { low, high })
}

/// `r` and `s` in (0, n), `s` in low form.
pub fn scalars_in_range(r: u256, s: u256) -> bool {
    r != 0 && r < P256_ORDER && s != 0 && s <= P256_HALF_ORDER
}

/// The checks every ES256 token goes through, shared with `jwt_es256_apple_sub`: sizes,
/// offsets, nonce, issuer, scalars and `alg`. Returns the digest to verify when they all pass.
pub fn check_token(
    message_hash: felt252,
    header_b64: @ByteArray,
    payload: @ByteArray,
    nonce_offset: u32,
    iss_offset: u32,
    r: u256,
    s: u256,
) -> Option<u256> {
    // 2. Sizes.
    if header_b64.len() < HEADER_B64_MIN_LEN || header_b64.len() > HEADER_B64_MAX_LEN {
        return Option::None;
    }
    if payload.len() < PAYLOAD_MIN_LEN || payload.len() > PAYLOAD_MAX_LEN {
        return Option::None;
    }

    // 3 and 4. The nonce window, its key, its closing quote and its value.
    if !claim_window_fits(payload, nonce_offset, nonce_key().span(), CHALLENGE_B64URL_LEN) {
        return Option::None;
    }
    if !bytes_at_equal(payload, nonce_offset, base64url_encode_32(message_hash).span()) {
        return Option::None;
    }

    // 3 and 5. The issuer window, its key, its closing quote and its value.
    if !claim_window_fits(payload, iss_offset, iss_key().span(), ISSUER_LEN) {
        return Option::None;
    }
    if !bytes_at_equal(payload, iss_offset, apple_issuer().span()) {
        return Option::None;
    }

    // 6. Signature scalars.
    if !scalars_in_range(r, s) {
        return Option::None;
    }

    // 7. The header is well-formed base64url and declares ES256.
    let header = base64url_decode_bytes(header_b64)?;
    if header.len() > HEADER_MAX_LEN || !header_declares_es256(@header) {
        return Option::None;
    }

    // 8. The signing input.
    Option::Some(jws_digest(header_b64, payload))
}

#[starknet::contract]
pub mod JwtES256AppleVerifier {
    use starknet::secp256_trait::{Secp256Trait, is_valid_signature};
    use starknet::secp256r1::Secp256r1Point;
    use crate::signer::interface::{ISigner, KIND_JWT_ES256};
    use super::{check_token, read_point, read_u256, read_u32};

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
            // 1. Shape.
            if pubkey.len() != 4 {
                return false;
            }
            let (x, y) = match read_point(pubkey) {
                Option::Some(p) => p,
                Option::None => { return false; },
            };
            let mut cursor = signature;
            let header_b64: ByteArray = match Serde::deserialize(ref cursor) {
                Option::Some(b) => b,
                Option::None => { return false; },
            };
            let payload: ByteArray = match Serde::deserialize(ref cursor) {
                Option::Some(b) => b,
                Option::None => { return false; },
            };
            let nonce_offset = match read_u32(ref cursor) {
                Option::Some(v) => v,
                Option::None => { return false; },
            };
            let iss_offset = match read_u32(ref cursor) {
                Option::Some(v) => v,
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
            let y_parity = match cursor.pop_front() {
                Option::Some(v) => *v,
                Option::None => { return false; },
            };
            if !cursor.is_empty() {
                return false;
            }
            if y_parity != 0 && y_parity != 1 {
                return false;
            }

            // 2 to 8.
            let digest =
                match check_token(
                    message_hash, @header_b64, @payload, nonce_offset, iss_offset, r, s,
                ) {
                Option::Some(d) => d,
                Option::None => { return false; },
            };
            let point = match Secp256Trait::<Secp256r1Point>::secp256_ec_new_syscall(x, y) {
                Result::Ok(Option::Some(p)) => p,
                Result::Ok(Option::None) => { return false; },
                Result::Err(_) => { return false; },
            };
            is_valid_signature::<Secp256r1Point>(digest, r, s, point)
        }

        fn kind(self: @ContractState) -> felt252 {
            KIND_JWT_ES256
        }

        /// Four u128 halves, coordinates below the field prime, and the point on the curve.
        fn validate_pubkey(self: @ContractState, pubkey: Span<felt252>) -> bool {
            if pubkey.len() != 4 {
                return false;
            }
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
}
