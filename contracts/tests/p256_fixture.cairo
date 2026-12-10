//! Reference P-256 vector, from haycarlitos/shhh-wallet-cairo `tests/signer_p256_fixture.cairo`
//! (MIT), produced there by scripts/ts/gen-p256-fixture.mjs with noble-curves. A raw ECDSA
//! signature over the hash has no domain in it, so the vector holds for Kamui unchanged.
//!
//! Private key 0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20.
//! Pubkey X 515c3d6eb9e396b904d3feca7f54fdcd0cc1e997bf375dca515ad0a6c3b4035f,
//! Y 4536be3a50f318fbf9a5475902a221502bef0d57e08c53b2cc0a56f17d9f9354.
//! r 1e6cf8aa045d528575f5804ab0d066276790e476755f2b45a2316f63f1b03d9e,
//! s 066e8840e6fd20bf856e8b9d5e08341126b3e995a1af37863ada83a811183856 (already low form).

pub fn message_hash() -> felt252 {
    0x5bcd634ce46c7234bd7a4b0959c3c5edeed7f569dcfb7b33e23d7e2197a2a2f
}

/// `[x_low, x_high, y_low, y_high]`.
pub fn pubkey() -> Array<felt252> {
    array![
        0xcc1e997bf375dca515ad0a6c3b4035f, 0x515c3d6eb9e396b904d3feca7f54fdcd,
        0x2bef0d57e08c53b2cc0a56f17d9f9354, 0x4536be3a50f318fbf9a5475902a22150,
    ]
}

/// `[r_low, r_high, s_low, s_high]`.
pub fn signature() -> Array<felt252> {
    array![
        0x6790e476755f2b45a2316f63f1b03d9e, 0x1e6cf8aa045d528575f5804ab0d06627,
        0x26b3e995a1af37863ada83a811183856, 0x66e8840e6fd20bf856e8b9d5e083411,
    ]
}
