//! ES256 token vectors for `JwtES256AppleSubVerifier`.
//!
//! Origin: haycarlitos/shhh-wallet-cairo `tests/signer_jwt_es256_sub_fixture.cairo` (MIT),
//! generated there by `scripts/ts/gen-jwt-es256-sub-fixture.mjs`. Same token, key and hash as
//! `jwt_es256_fixture`, with the `sub` window added to the envelope. Independent of the Shhh
//! account and domain for the same reasons; `sub_hash` is poseidon over the 18 bytes of
//! `001234.abcdef.5678`, one felt per byte, which is also how Kamui computes it.
//!
//! sub_offset 97, sub_len 18.
//! sub_hash: 0x62f214c3935f82a5b66e132822adb5ce6ceef5e7ceea425a4d332d55fdf921

pub fn message_hash() -> felt252 {
    0x5bcd634ce46c7234bd7a4b0959c3c5edeed7f569dcfb7b33e23d7e2197a2a2f
}

pub fn sub_hash() -> felt252 {
    0x62f214c3935f82a5b66e132822adb5ce6ceef5e7ceea425a4d332d55fdf921
}

/// `001234.abcdef.5678`.
pub fn sub_bytes() -> Array<u8> {
    array![
        0x30, 0x30, 0x31, 0x32, 0x33, 0x34, 0x2E, 0x61, 0x62, 0x63, 0x64, 0x65, 0x66, 0x2E, 0x35,
        0x36, 0x37, 0x38,
    ]
}

pub fn pubkey() -> Array<felt252> {
    array![
        0xcc1e997bf375dca515ad0a6c3b4035f, 0x515c3d6eb9e396b904d3feca7f54fdcd,
        0x2bef0d57e08c53b2cc0a56f17d9f9354, 0x4536be3a50f318fbf9a5475902a22150, sub_hash(),
    ]
}

pub fn envelope() -> Array<felt252> {
    array![
        // header_b64url (ByteArray)
        0x1,
        0x65794a68624763694f694a46557a49314e694973496d74705a434936496e52,
        0x6c63335174613256354c5445696651,
        0xf,
        // payload_decoded (ByteArray)
        0x6,
        0x7b22697373223a2268747470733a2f2f6170706c6569642e6170706c652e63,
        0x6f6d222c22617564223a22696f2e63696672612e617070222c22657870223a,
        0x393939393939393939392c22696174223a313731343532313630302c227375,
        0x62223a223030313233342e6162636465662e35363738222c226e6f6e636522,
        0x3a2242627a574e4d354778794e4c313653776c5a773858743774663161647a,
        0x37657a5069505834686c364b6938222c22656d61696c223a22757365724070,
        0x72697661746572656c61792e6170706c6569642e636f6d227d,
        0x19,
        // nonce_offset, iss_offset, sub_offset, sub_len
        0x7e,
        0x8,
        0x61,
        0x12,
        // r, s, y_parity
        0xb4696ea8f26de9b177a054638917cbc6,
        0xa98dd0fc87f6f8f6ef02c62b070a7b14,
        0x87d08283e4ab3e709e0292e1eb4755b3,
        0x3073b5866ae21a462b49a11012acb9f9,
        0,
    ]
}

/// The same token with `sub` = `999999.attacker.0001` (20 bytes), signed again by the same
/// key, so the signature is valid and only the sub commitment can refuse it.
pub fn envelope_wrong_sub() -> Array<felt252> {
    array![
        0x1, 0x65794a68624763694f694a46557a49314e694973496d74705a434936496e52,
        0x6c63335174613256354c5445696651, 0xf, 0x6,
        0x7b22697373223a2268747470733a2f2f6170706c6569642e6170706c652e63,
        0x6f6d222c22617564223a22696f2e63696672612e617070222c22657870223a,
        0x393939393939393939392c22696174223a313731343532313630302c227375,
        0x62223a223939393939392e61747461636b65722e30303031222c226e6f6e63,
        0x65223a2242627a574e4d354778794e4c313653776c5a773858743774663161,
        0x647a37657a5069505834686c364b6938222c22656d61696c223a2275736572,
        0x407072697661746572656c61792e6170706c6569642e636f6d227d, 0x1b, 0x80, 0x8, 0x61, 0x14,
        0x8d92fdbc3e6e24494b7507bfa28646bb, 0xb85128f8037099c63e2c1eee2411afbd,
        0xadccba5c7355ebfd526458f2ed6c944, 0x30a5e04e4b396a667f2a8cb011692e07, 0,
    ]
}
