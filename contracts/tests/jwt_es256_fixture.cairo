//! ES256 token vectors for `JwtES256AppleVerifier`.
//!
//! Origin: haycarlitos/shhh-wallet-cairo `tests/signer_jwt_es256_fixture.cairo` (MIT),
//! generated there by `scripts/ts/gen-jwt-es256-fixture.mjs` with noble-curves (P-256,
//! `prehash: false`) and Node's base64url. The vectors are independent of the Shhh account and
//! domain: the verifier reads only the token and the message hash, and the nonce is
//! base64url(message_hash as 32 big-endian bytes), which is what Kamui's class expects too. The
//! `aud` (`io.cifra.app`) is a Shhh app id and is not checked. The signing key is the test key
//! 0x0102...1f20, not an Apple key.
//!
//! Signed hash: 0x5bcd634ce46c7234bd7a4b0959c3c5edeed7f569dcfb7b33e23d7e2197a2a2f
//! Header:      {"alg":"ES256","kid":"test-key-1"}
//!              eyJhbGciOiJFUzI1NiIsImtpZCI6InRlc3Qta2V5LTEifQ
//! Payload:     {"iss":"https://appleid.apple.com","aud":"io.cifra.app","exp":9999999999,
//!              "iat":1714521600,"sub":"001234.abcdef.5678",
//!              "nonce":"BbzWNM5GxyNL16SwlZw8Xt7tf1adz7ezPiPX4hl6Ki8",
//!              "email":"user@privaterelay.appleid.com"}
//! nonce_offset 126, iss_offset 8.
//! r: a98dd0fc87f6f8f6ef02c62b070a7b14b4696ea8f26de9b177a054638917cbc6
//! s: 3073b5866ae21a462b49a11012acb9f987d08283e4ab3e709e0292e1eb4755b3 (low form)

pub fn message_hash() -> felt252 {
    0x5bcd634ce46c7234bd7a4b0959c3c5edeed7f569dcfb7b33e23d7e2197a2a2f
}

pub fn pubkey() -> Array<felt252> {
    array![
        0xcc1e997bf375dca515ad0a6c3b4035f, 0x515c3d6eb9e396b904d3feca7f54fdcd,
        0x2bef0d57e08c53b2cc0a56f17d9f9354, 0x4536be3a50f318fbf9a5475902a22150,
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
        // nonce_offset, iss_offset
        0x7e,
        0x8,
        // r, s, y_parity
        0xb4696ea8f26de9b177a054638917cbc6,
        0xa98dd0fc87f6f8f6ef02c62b070a7b14,
        0x87d08283e4ab3e709e0292e1eb4755b3,
        0x3073b5866ae21a462b49a11012acb9f9,
        0,
    ]
}

/// The same token with `iss` = `https://example.com/oauth`, signed again by the same key, so
/// the signature is valid and only the issuer check can refuse it.
pub fn envelope_wrong_issuer() -> Array<felt252> {
    array![
        0x1, 0x65794a68624763694f694a46557a49314e694973496d74705a434936496e52,
        0x6c63335174613256354c5445696651, 0xf, 0x6,
        0x7b22697373223a2268747470733a2f2f6578616d706c652e636f6d2f6f6175,
        0x7468222c22617564223a22696f2e63696672612e617070222c22657870223a,
        0x393939393939393939392c22696174223a313731343532313630302c227375,
        0x62223a223030313233342e6162636465662e35363738222c226e6f6e636522,
        0x3a2242627a574e4d354778794e4c313653776c5a773858743774663161647a,
        0x37657a5069505834686c364b6938222c22656d61696c223a22757365724070,
        0x72697661746572656c61792e6170706c6569642e636f6d227d, 0x19, 0x7e, 0x8,
        0x8f436e04952d1d7b9d4622ced7f35aea, 0xdded3bd7c376a7e7061ba33131bf4c92,
        0x4461920334bdeb6b27aa696feb78b9dc, 0x8e88cd13ecf92d338d25a530ece8606, 0,
    ]
}

/// The same token with a nonce of 43 other characters, signed again by the same key, so only
/// the nonce check can refuse it.
pub fn envelope_wrong_nonce() -> Array<felt252> {
    array![
        0x1, 0x65794a68624763694f694a46557a49314e694973496d74705a434936496e52,
        0x6c63335174613256354c5445696651, 0xf, 0x6,
        0x7b22697373223a2268747470733a2f2f6170706c6569642e6170706c652e63,
        0x6f6d222c22617564223a22696f2e63696672612e617070222c22657870223a,
        0x393939393939393939392c22696174223a313731343532313630302c227375,
        0x62223a223030313233342e6162636465662e35363738222c226e6f6e636522,
        0x3a227171717171717171717171717171717171717171717171717171717171,
        0x717171717171717171717171716f222c22656d61696c223a22757365724070,
        0x72697661746572656c61792e6170706c6569642e636f6d227d, 0x19, 0x7e, 0x8,
        0x72b950cadfb24e88efc2c83f8da51673, 0xc0524a4d44246fe3d7357659ddb05da7,
        0xd2de80dd011933272731c8b9402f98c7, 0x6c41dbfb35e1c19f7c050f19b2383ab1, 0,
    ]
}

/// A raw P-256 signature over `message_hash()` by the same key, in Shhh's five-felt
/// `[r_low, r_high, s_low, s_high, y_parity]` shape (from `tests/signer_p256_fixture.cairo`
/// there). Not a token: the JWT classes must refuse it.
pub fn raw_p256_signature() -> Array<felt252> {
    array![
        0x6790e476755f2b45a2316f63f1b03d9e, 0x1e6cf8aa045d528575f5804ab0d06627,
        0x26b3e995a1af37863ada83a811183856, 0x66e8840e6fd20bf856e8b9d5e083411, 0,
    ]
}
