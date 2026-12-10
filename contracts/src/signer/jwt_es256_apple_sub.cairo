//! JWT ES256 verifier class bound to one Apple user: everything `jwt_es256` checks, plus the
//! token's `sub` claim must hash to the identity stored with the key.
//!
//! Why a second class. With `jwt_es256` the owner is the provider's signing key. Every account
//! that trusts Apple stores the same key, and Apple issues a token with the requested nonce to
//! whoever logs in, so any Apple user could sign for any such account. Apple scopes a token to
//! the app (`aud`), not to an account. This class also reads the `sub` claim, Apple's stable
//! per-app user id (a string such as `001234.abcdef.5678`), and compares
//! `poseidon_hash_span` over its bytes, one felt per byte, with the fifth felt of the pubkey.
//! That `sub_hash` is a commitment to the user: the key may rotate with Apple's key set while
//! the identity stays, and only a token Apple issued to that user verifies.
//!
//! The nonce binds the message hash exactly as in `jwt_es256`: the app requests a login with
//! `nonce = base64url(message_hash as 32 big-endian bytes)` and the class checks the 43
//! characters of the `nonce` claim against that encoding. Apple signs its id tokens RS256 as
//! of 2026-12 (RSA keys at `appleid.apple.com/auth/keys`); this class only accepts ES256 under
//! the Apple issuer string. Google tokens use Kamui's SNIP-36 path (`src/jwt/`, `src/social/`).
//!
//! Pubkey: `[x_low, x_high, y_low, y_high, sub_hash]`, the provider's P-256 signing key as two
//! u256 in u128 halves, then the poseidon commitment to the user's `sub` bytes (non-zero).
//! Signature (Serde over the span, consumed completely):
//!   header_b64url:   ByteArray   the JOSE header as sent, base64url without padding
//!   payload_decoded: ByteArray   the claims JSON, decoded
//!   nonce_offset:    u32         index of the 43-character nonce value in payload_decoded
//!   iss_offset:      u32         index of the 25-character issuer value in payload_decoded
//!   sub_offset:      u32         index of the `sub` value in payload_decoded
//!   sub_len:         u32         byte length of the `sub` value
//!   r: u256 (low, high)
//!   s: u256 (low, high), low form (`s <= n / 2`)
//!   y_parity:        felt252     0 or 1, kept for the envelope shape, not used
//!
//! Checks, in order of cost (any failure returns false):
//!   1. shape: pubkey is five felts, a P-256 point below the field prime and not (0, 0), and a
//!      non-zero sub_hash; the span is consumed completely; y_parity is 0 or 1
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
//!   8. sub: sub_len in [1, SUB_MAX_LEN]; sub_offset is checked against the length the same
//!      way; the sub_len bytes there are preceded by `"sub":"` and followed by `"` (so the
//!      window cannot be pointed at `email` or another string the user controls), and poseidon
//!      over them equals sub_hash
//!   9. sha256 of `header_b64url || "." || base64url(payload_decoded)`, then P-256 verify under
//!      the stored point
//!
//! Ported from haycarlitos/shhh-wallet-cairo `src/signer/jwt_es256_apple_sub/verifier.cairo`
//! (MIT), with the r/s range and low-s checks, the header, payload and sub size bounds,
//! overflow-free offset checks, the `"nonce":"` and `"iss":"` anchors with their closing
//! quotes, the `alg` check, the non-zero sub_hash and the point validation at verify time added.

/// Apple's `sub` is 44 characters (`000123.<32 hex>.1234`).
pub const SUB_MAX_LEN: u32 = 128;
/// `"sub":"`.
pub const SUB_KEY_LEN: u32 = 7;

/// `"sub":"`, 7 bytes.
pub fn sub_key() -> Array<u8> {
    array![0x22, 0x73, 0x75, 0x62, 0x22, 0x3A, 0x22]
}

/// `poseidon_hash_span` over the bytes of a `sub` value, one felt per byte: what the fifth
/// pubkey felt commits to. Exposed so registration code and tests compute it the same way.
pub fn sub_hash_of(sub: Span<u8>) -> felt252 {
    let mut felts: Array<felt252> = array![];
    for b in sub {
        felts.append((*b).into());
    }
    core::poseidon::poseidon_hash_span(felts.span())
}

#[starknet::contract]
pub mod JwtES256AppleSubVerifier {
    use starknet::secp256_trait::{Secp256Trait, is_valid_signature};
    use starknet::secp256r1::Secp256r1Point;
    use crate::signer::interface::{ISigner, KIND_JWT_ES256_APPLE_SUB};
    use crate::signer::jwt_es256::{check_token, claim_window_fits, read_point, read_u256, read_u32};
    use super::{SUB_MAX_LEN, sub_hash_of, sub_key};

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
            if pubkey.len() != 5 {
                return false;
            }
            let (x, y) = match read_point(pubkey) {
                Option::Some(p) => p,
                Option::None => { return false; },
            };
            let stored_sub_hash = *pubkey.at(4);
            if stored_sub_hash == 0 {
                return false;
            }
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
            let sub_offset = match read_u32(ref cursor) {
                Option::Some(v) => v,
                Option::None => { return false; },
            };
            let sub_len = match read_u32(ref cursor) {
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

            // 2 to 7, shared with the base class.
            let digest =
                match check_token(
                    message_hash, @header_b64, @payload, nonce_offset, iss_offset, r, s,
                ) {
                Option::Some(d) => d,
                Option::None => { return false; },
            };

            // 8. The sub window, its key, its closing quote and its commitment.
            if sub_len == 0 || sub_len > SUB_MAX_LEN {
                return false;
            }
            if !claim_window_fits(@payload, sub_offset, sub_key().span(), sub_len) {
                return false;
            }
            let mut sub: Array<u8> = array![];
            let mut i: u32 = 0;
            while i < sub_len {
                sub.append(payload.at(sub_offset + i).unwrap());
                i += 1;
            }
            if sub_hash_of(sub.span()) != stored_sub_hash {
                return false;
            }

            // 9. Curve.
            let point = match Secp256Trait::<Secp256r1Point>::secp256_ec_new_syscall(x, y) {
                Result::Ok(Option::Some(p)) => p,
                Result::Ok(Option::None) => { return false; },
                Result::Err(_) => { return false; },
            };
            is_valid_signature::<Secp256r1Point>(digest, r, s, point)
        }

        fn kind(self: @ContractState) -> felt252 {
            KIND_JWT_ES256_APPLE_SUB
        }

        /// Four u128 halves below the field prime, the point on the curve, and a non-zero
        /// sub_hash. The commitment itself cannot be checked at registration; verify compares
        /// it with the token's `sub`.
        fn validate_pubkey(self: @ContractState, pubkey: Span<felt252>) -> bool {
            if pubkey.len() != 5 {
                return false;
            }
            if *pubkey.at(4) == 0 {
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
