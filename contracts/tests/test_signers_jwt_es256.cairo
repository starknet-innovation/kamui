//! The two ES256 token verifier classes: Shhh's reference vectors, tokens signed here with a
//! test key, every check in their headers, and an account that installs each class through the
//! timelocked registry and then signs with an Apple-shaped token.
use kamui::core::{IKamuiAccountDispatcher, IKamuiAccountDispatcherTrait};
use kamui::owners::{
    IOwnerKindsDispatcher, IOwnerKindsDispatcherTrait, IOwnersDispatcherTrait,
    IVerifierRegistryDispatcher, IVerifierRegistryDispatcherTrait, new_owner_message_hash,
};
use kamui::pending_ops::TIMELOCK_ADD;
use kamui::signer::interface::{
    ISignerDispatcher, ISignerDispatcherTrait, KIND_JWT_ES256, KIND_JWT_ES256_APPLE_SUB,
    owner_commitment,
};
use kamui::signer::jwt_es256::{
    HEADER_B64_MIN_LEN, PAYLOAD_MAX_LEN, PAYLOAD_MIN_LEN, base64url_encode_32,
    base64url_encode_bytes, jws_digest,
};
use kamui::signer::jwt_es256_apple_sub::{SUB_MAX_LEN, sub_hash_of};
use kamui::signer::webauthn_p256::{P256_HALF_ORDER, P256_ORDER};
use snforge_std::signature::secp256r1_curve::{Secp256r1CurveKeyPairImpl, Secp256r1CurveSignerImpl};
use snforge_std::signature::{KeyPair, KeyPairTrait, SignerTrait};
use snforge_std::{
    ContractClass, ContractClassTrait, DeclareResultTrait, declare,
    start_cheat_block_timestamp_global, start_cheat_chain_id_global,
};
use starknet::secp256r1::Secp256r1Point;
use starknet::{ClassHash, SyscallResultTrait};
use super::test_sessions::{Env, NOW, as_owner, call, owner_key, owners, setup, validate_raw};
use super::test_signers::{CHAIN_ID, envelope, passkey, passkey_pubkey};
use super::{jwt_es256_apple_sub_fixture as sub_fixture, jwt_es256_fixture as fixture};

//
// Helpers
//

fn declare_jwt_verifiers() -> (ContractClass, ContractClass) {
    let base = *declare("JwtES256AppleVerifier").unwrap_syscall().contract_class();
    let sub = *declare("JwtES256AppleSubVerifier").unwrap_syscall().contract_class();
    (base, sub)
}

fn deploy(class: ContractClass) -> ISignerDispatcher {
    let (address, _) = class.deploy(@array![]).unwrap_syscall();
    ISignerDispatcher { contract_address: address }
}

fn base_verifier() -> ISignerDispatcher {
    let (base, _) = declare_jwt_verifiers();
    deploy(base)
}

fn sub_verifier() -> ISignerDispatcher {
    let (_, sub) = declare_jwt_verifiers();
    deploy(sub)
}

fn kinds(env: Env) -> IOwnerKindsDispatcher {
    IOwnerKindsDispatcher { contract_address: env.account }
}

fn registry(env: Env) -> IVerifierRegistryDispatcher {
    IVerifierRegistryDispatcher { contract_address: env.account }
}

fn account(env: Env) -> IKamuiAccountDispatcher {
    IKamuiAccountDispatcher { contract_address: env.account }
}

/// Proposes and, two days later, executes a verifier class for `kind`.
fn install_verifier(env: Env, kind: felt252, class: ClassHash) {
    as_owner(env);
    let op = registry(env).propose_verifier_class(kind, class);
    start_cheat_block_timestamp_global(NOW + TIMELOCK_ADD);
    registry(env).execute_verifier_class(op, kind, class);
}

/// The identity provider's signing key, standing in for Apple's.
fn idp_key() -> KeyPair<u256, Secp256r1Point> {
    KeyPairTrait::<u256, Secp256r1Point>::from_secret_key(0x1d9_0000_0000_0000_0000_0000_0000_a991e)
}

fn idp_pubkey() -> Array<felt252> {
    passkey_pubkey(idp_key())
}

fn apple_iss() -> ByteArray {
    "https://appleid.apple.com"
}

fn apple_sub() -> ByteArray {
    "001234.abcdef.5678"
}

fn bytes_of(data: @ByteArray) -> Array<u8> {
    let mut out: Array<u8> = array![];
    for i in 0..data.len() {
        out.append(data.at(i).unwrap());
    }
    out
}

fn bytes_to_bytearray(bytes: Span<u8>) -> ByteArray {
    let mut out: ByteArray = Default::default();
    for b in bytes {
        out.append_byte(*b);
    }
    out
}

/// base64url of a JSON header.
fn header_of(json: ByteArray) -> ByteArray {
    base64url_encode_bytes(@json)
}

fn es256_header() -> ByteArray {
    header_of("{\"alg\":\"ES256\",\"kid\":\"test-key-1\"}")
}

/// Where the nonce, issuer and sub values sit in `payload`.
#[derive(Drop, Copy)]
struct Offsets {
    nonce: u32,
    iss: u32,
    sub: u32,
    sub_len: u32,
}

/// An Apple-shaped claims JSON for `hash`: `{"iss":"<iss>","aud":...,"sub":"<sub>","nonce":"<43>",
/// "email":"<email>"}`, with the value offsets as the envelope needs them.
fn payload_with(
    iss: ByteArray, sub: ByteArray, hash: felt252, email: ByteArray,
) -> (ByteArray, Offsets) {
    let mut p: ByteArray = "{\"iss\":\"";
    let iss_at = p.len();
    p.append(@iss);
    p.append(@"\",\"aud\":\"app.kamui.example\",\"exp\":9999999999,\"iat\":1714521600,\"sub\":\"");
    let sub_at = p.len();
    p.append(@sub);
    p.append(@"\",\"nonce\":\"");
    let nonce_at = p.len();
    p.append(@bytes_to_bytearray(base64url_encode_32(hash).span()));
    p.append(@"\",\"email\":\"");
    p.append(@email);
    p.append(@"\"}");
    (p, Offsets { nonce: nonce_at, iss: iss_at, sub: sub_at, sub_len: sub.len() })
}

fn apple_payload(hash: felt252) -> (ByteArray, Offsets) {
    payload_with(apple_iss(), apple_sub(), hash, "user@privaterelay.appleid.com")
}

fn low_s(s: u256) -> u256 {
    if s > P256_HALF_ORDER {
        P256_ORDER - s
    } else {
        s
    }
}

/// `key`'s ES256 signature over `header_b64 || "." || base64url(payload)`, low form.
fn sign_token(
    key: KeyPair<u256, Secp256r1Point>, header_b64: @ByteArray, payload: @ByteArray,
) -> (u256, u256) {
    let (r, s) = key.sign(jws_digest(header_b64, payload)).unwrap();
    (r, low_s(s))
}

fn serialize_token(
    header_b64: ByteArray, payload: ByteArray, offsets: Span<u32>, r: u256, s: u256,
) -> Array<felt252> {
    let mut out = array![];
    header_b64.serialize(ref out);
    payload.serialize(ref out);
    for o in offsets {
        out.append((*o).into());
    }
    out.append(r.low.into());
    out.append(r.high.into());
    out.append(s.low.into());
    out.append(s.high.into());
    out.append(0);
    out
}

/// A base-class envelope for `payload` under `header_b64`, signed by `key`.
fn token(
    key: KeyPair<u256, Secp256r1Point>, header_b64: ByteArray, payload: ByteArray, at: Offsets,
) -> Array<felt252> {
    let (r, s) = sign_token(key, @header_b64, @payload);
    serialize_token(header_b64, payload, array![at.nonce, at.iss].span(), r, s)
}

/// A sub-class envelope for `payload` under `header_b64`, signed by `key`.
fn sub_token(
    key: KeyPair<u256, Secp256r1Point>, header_b64: ByteArray, payload: ByteArray, at: Offsets,
) -> Array<felt252> {
    let (r, s) = sign_token(key, @header_b64, @payload);
    serialize_token(header_b64, payload, array![at.nonce, at.iss, at.sub, at.sub_len].span(), r, s)
}

/// A complete, valid Apple-shaped token over `hash` by `key`, for the base class.
fn apple_token(key: KeyPair<u256, Secp256r1Point>, hash: felt252) -> Array<felt252> {
    let (payload, at) = apple_payload(hash);
    token(key, es256_header(), payload, at)
}

/// The same for the sub class.
fn apple_sub_token(key: KeyPair<u256, Secp256r1Point>, hash: felt252) -> Array<felt252> {
    let (payload, at) = apple_payload(hash);
    sub_token(key, es256_header(), payload, at)
}

fn apple_sub_hash() -> felt252 {
    sub_hash_of(bytes_of(@apple_sub()).span())
}

fn idp_sub_pubkey() -> Array<felt252> {
    let mut pk = idp_pubkey();
    pk.append(apple_sub_hash());
    pk
}

/// `good` with its `s` replaced by `n - s`: the same signature in high form.
fn with_high_s(good: Array<felt252>) -> Array<felt252> {
    let n = good.len();
    let mut out = array![];
    for i in 0..n - 3 {
        out.append(*good.at(i));
    }
    let s = u256 {
        low: (*good.at(n - 3)).try_into().unwrap(), high: (*good.at(n - 2)).try_into().unwrap(),
    };
    let flipped = P256_ORDER - s;
    out.append(flipped.low.into());
    out.append(flipped.high.into());
    out.append(*good.at(n - 1));
    out
}

/// `good` with `r` and `s` replaced.
fn with_scalars(good: Array<felt252>, r: u256, s: u256) -> Array<felt252> {
    let n = good.len();
    let mut out = array![];
    for i in 0..n - 5 {
        out.append(*good.at(i));
    }
    out.append(r.low.into());
    out.append(r.high.into());
    out.append(s.low.into());
    out.append(s.high.into());
    out.append(*good.at(n - 1));
    out
}

/// `good` with its last felt replaced.
fn with_last(good: Array<felt252>, last: felt252) -> Array<felt252> {
    let n = good.len();
    let mut out = array![];
    for i in 0..n - 1 {
        out.append(*good.at(i));
    }
    out.append(last);
    out
}

fn without_last(good: Array<felt252>) -> Array<felt252> {
    let n = good.len();
    let mut out = array![];
    for i in 0..n - 1 {
        out.append(*good.at(i));
    }
    out
}

fn repeat(byte: u8, count: u32) -> ByteArray {
    let mut out: ByteArray = Default::default();
    for _ in 0..count {
        out.append_byte(byte);
    }
    out
}

//
// Base class: reference vectors
//

#[test]
fn jwt_verifier_accepts_the_reference_token() {
    let verifier = base_verifier();
    assert_eq!(verifier.kind(), KIND_JWT_ES256);
    let pubkey = fixture::pubkey();
    assert!(verifier.verify(fixture::message_hash(), pubkey.span(), fixture::envelope().span()));
    // Another hash: the nonce no longer matches.
    assert!(!verifier.verify(0x1234, pubkey.span(), fixture::envelope().span()));
    assert!(
        !verifier.verify(fixture::message_hash() + 1, pubkey.span(), fixture::envelope().span()),
    );
    // Another issuer and another nonce, each signed consistently.
    assert!(
        !verifier
            .verify(
                fixture::message_hash(), pubkey.span(), fixture::envelope_wrong_issuer().span()
            ),
    );
    assert!(
        !verifier
            .verify(fixture::message_hash(), pubkey.span(), fixture::envelope_wrong_nonce().span()),
    );
    // Another key on the curve.
    assert!(
        !verifier
            .verify(
                fixture::message_hash(),
                passkey_pubkey(passkey()).span(),
                fixture::envelope().span(),
            ),
    );
    // Not a token at all.
    assert!(
        !verifier
            .verify(fixture::message_hash(), pubkey.span(), fixture::raw_p256_signature().span()),
    );
    assert!(!verifier.verify(fixture::message_hash(), pubkey.span(), array![].span()));
}

#[test]
fn jwt_verifier_accepts_a_token_signed_here() {
    let verifier = base_verifier();
    let hash = 0x1234;
    assert!(verifier.verify(hash, idp_pubkey().span(), apple_token(idp_key(), hash).span()));
    // Top byte zero: the challenge is left-padded.
    let small = 0x5;
    assert!(verifier.verify(small, idp_pubkey().span(), apple_token(idp_key(), small).span()));
    // The member order in the header does not matter.
    let (payload, at) = apple_payload(hash);
    let kid_first = token(idp_key(), header_of("{\"kid\":\"k\",\"alg\":\"ES256\"}"), payload, at);
    assert!(verifier.verify(hash, idp_pubkey().span(), kid_first.span()));
    // The smallest payload that holds an issuer and a nonce.
    let mut p: ByteArray = "{\"iss\":\"https://appleid.apple.com\",\"nonce\":\"";
    let nonce_at = p.len();
    p.append(@bytes_to_bytearray(base64url_encode_32(hash).span()));
    p.append(@"\"}");
    assert_eq!(p.len(), PAYLOAD_MIN_LEN);
    let at = Offsets { nonce: nonce_at, iss: 8, sub: 0, sub_len: 0 };
    assert!(
        verifier.verify(hash, idp_pubkey().span(), token(idp_key(), es256_header(), p, at).span())
    );
}

#[test]
fn jwt_verifier_checks_the_issuer_and_its_anchors() {
    let verifier = base_verifier();
    let hash = 0x1234;
    let pubkey = idp_pubkey();
    // Another issuer of the same length.
    let (p, at) = payload_with("https://accounts.google.c", apple_sub(), hash, "e");
    assert!(!verifier.verify(hash, pubkey.span(), token(idp_key(), es256_header(), p, at).span()));
    // The Apple string inside another claim: the `"iss":"` anchor refuses it.
    let (p, at) = payload_with("https://evil.example", apple_sub(), hash, apple_iss());
    let email_at = p.len() - 2 - 25;
    let pointed = Offsets { iss: email_at, ..at };
    assert!(
        !verifier.verify(hash, pubkey.span(), token(idp_key(), es256_header(), p, pointed).span())
    );
    // The Apple string followed by more characters: no closing quote where expected.
    let (p, at) = payload_with("https://appleid.apple.com.evil.example", apple_sub(), hash, "e");
    assert!(!verifier.verify(hash, pubkey.span(), token(idp_key(), es256_header(), p, at).span()));
}

#[test]
fn jwt_verifier_checks_the_nonce_and_its_anchors() {
    let verifier = base_verifier();
    let hash = 0x1234;
    let pubkey = idp_pubkey();
    // The right challenge inside `email`, pointed at from nonce_offset.
    let challenge = bytes_to_bytearray(base64url_encode_32(hash).span());
    let (p, at) = payload_with(apple_iss(), apple_sub(), hash + 1, challenge);
    let email_at = p.len() - 2 - 43;
    let pointed = Offsets { nonce: email_at, ..at };
    assert!(
        !verifier.verify(hash, pubkey.span(), token(idp_key(), es256_header(), p, pointed).span())
    );
    // Last character changed.
    let (p, at) = apple_payload(hash);
    let mut mutated: ByteArray = Default::default();
    for i in 0..p.len() {
        let b = p.at(i).unwrap();
        mutated.append_byte(if i == at.nonce + 42 {
            if b == 65 {
                66
            } else {
                65
            }
        } else {
            b
        });
    }
    assert!(
        !verifier.verify(hash, pubkey.span(), token(idp_key(), es256_header(), mutated, at).span()),
    );
}

#[test]
fn jwt_verifier_checks_offsets_before_indexing() {
    let verifier = base_verifier();
    let hash = 0x1234;
    let pubkey = idp_pubkey();
    let (p, at) = apple_payload(hash);
    let len = p.len();
    // Nonce window past the end, at the end, at the last byte, and a u32 that would overflow
    // when added to 43.
    for bad in array![len - 10, len, len - 1, 0xffffffff, 0xffffffff - 20] {
        let at = Offsets { nonce: bad, ..at };
        assert!(
            !verifier
                .verify(
                    hash, pubkey.span(), token(idp_key(), es256_header(), p.clone(), at).span()
                ),
        );
    }
    for bad in array![len - 10, len, 0xffffffff, 0] {
        let at = Offsets { iss: bad, ..at };
        assert!(
            !verifier
                .verify(
                    hash, pubkey.span(), token(idp_key(), es256_header(), p.clone(), at).span()
                ),
        );
    }
    // Offsets that do not fit in a u32 are refused by the envelope reader.
    let good = apple_token(idp_key(), hash);
    let n = good.len();
    let mut huge = array![];
    for i in 0..n {
        huge.append(if i == n - 7 {
            0x100000000
        } else {
            *good.at(i)
        });
    }
    assert!(!verifier.verify(hash, pubkey.span(), huge.span()));
}

#[test]
fn jwt_verifier_checks_the_header() {
    let verifier = base_verifier();
    let hash = 0x1234;
    let pubkey = idp_pubkey();
    let (p, at) = apple_payload(hash);
    // Another algorithm, signed ES256 all the same.
    let rs256 = token(idp_key(), header_of("{\"alg\":\"RS256\",\"kid\":\"k\"}"), p.clone(), at);
    assert!(!verifier.verify(hash, pubkey.span(), rs256.span()));
    // No `alg`.
    let none = token(
        idp_key(), header_of("{\"kid\":\"test-key-1\",\"typ\":\"JWT\"}"), p.clone(), at,
    );
    assert!(!verifier.verify(hash, pubkey.span(), none.span()));
    // `"alg":"ES256"` only inside a string value.
    let nested = token(
        idp_key(),
        header_of("{\"alg\":\"none\",\"x\":\"\\\"alg\\\":\\\"ES256\\\"\"}"),
        p.clone(),
        at,
    );
    assert!(!verifier.verify(hash, pubkey.span(), nested.span()));
    // Padding, a character outside the alphabet, and a length of 4k + 1.
    let mut padded = es256_header();
    padded.append_byte(0x3D);
    assert!(!verifier.verify(hash, pubkey.span(), token(idp_key(), padded, p.clone(), at).span()));
    let mut bang = es256_header();
    bang.append_byte(0x21);
    assert!(!verifier.verify(hash, pubkey.span(), token(idp_key(), bang, p.clone(), at).span()));
    let mut extra = es256_header();
    extra.append_byte(0x41);
    extra.append_byte(0x41);
    extra.append_byte(0x41);
    assert_eq!(extra.len() % 4, 1);
    assert!(!verifier.verify(hash, pubkey.span(), token(idp_key(), extra, p.clone(), at).span()));
    // Truncated to below the minimum, and above the maximum.
    let mut short: ByteArray = Default::default();
    for i in 0..HEADER_B64_MIN_LEN - 2 {
        short.append_byte(es256_header().at(i).unwrap());
    }
    assert!(!verifier.verify(hash, pubkey.span(), token(idp_key(), short, p.clone(), at).span()));
    let mut long_json: ByteArray = "{\"alg\":\"ES256\",\"kid\":\"";
    long_json.append(@repeat(0x6B, 200));
    long_json.append(@"\"}");
    let long = token(idp_key(), header_of(long_json), p.clone(), at);
    assert!(!verifier.verify(hash, pubkey.span(), long.span()));
    // Exactly `{"alg":"ES256"}` is the shortest header accepted.
    let minimal = header_of("{\"alg\":\"ES256\"}");
    assert_eq!(minimal.len(), HEADER_B64_MIN_LEN);
    assert!(verifier.verify(hash, pubkey.span(), token(idp_key(), minimal, p, at).span()));
}

#[test]
fn jwt_verifier_bounds_the_payload() {
    let verifier = base_verifier();
    let hash = 0x1234;
    let pubkey = idp_pubkey();
    let (p, at) = payload_with(apple_iss(), apple_sub(), hash, repeat(0x65, 900));
    assert!(p.len() > PAYLOAD_MAX_LEN);
    assert!(!verifier.verify(hash, pubkey.span(), token(idp_key(), es256_header(), p, at).span()));
    let (p, at) = payload_with(apple_iss(), apple_sub(), hash, repeat(0x65, 800));
    assert!(p.len() <= PAYLOAD_MAX_LEN);
    assert!(verifier.verify(hash, pubkey.span(), token(idp_key(), es256_header(), p, at).span()));
}

#[test]
fn jwt_verifier_rejects_malformed_scalars_and_shapes() {
    let verifier = base_verifier();
    let hash = 0x1234;
    let pubkey = idp_pubkey();
    let good = apple_token(idp_key(), hash);
    assert!(verifier.verify(hash, pubkey.span(), good.span()));
    assert!(!verifier.verify(hash, pubkey.span(), with_high_s(good.clone()).span()));
    let n = good.len();
    let r = u256 {
        low: (*good.at(n - 5)).try_into().unwrap(), high: (*good.at(n - 4)).try_into().unwrap(),
    };
    let s = u256 {
        low: (*good.at(n - 3)).try_into().unwrap(), high: (*good.at(n - 2)).try_into().unwrap(),
    };
    assert!(!verifier.verify(hash, pubkey.span(), with_scalars(good.clone(), 0, s).span()));
    assert!(
        !verifier.verify(hash, pubkey.span(), with_scalars(good.clone(), P256_ORDER, s).span())
    );
    assert!(!verifier.verify(hash, pubkey.span(), with_scalars(good.clone(), r, 0).span()));
    assert!(
        !verifier
            .verify(hash, pubkey.span(), with_scalars(good.clone(), r, P256_HALF_ORDER + 1).span()),
    );
    // y_parity other than 0 or 1, missing, and a trailing felt.
    assert!(!verifier.verify(hash, pubkey.span(), with_last(good.clone(), 2).span()));
    assert!(!verifier.verify(hash, pubkey.span(), without_last(good.clone()).span()));
    let mut trailing = good.clone();
    trailing.append(0);
    assert!(!verifier.verify(hash, pubkey.span(), trailing.span()));
    // Wrong pubkey shapes.
    assert!(!verifier.verify(hash, array![].span(), good.span()));
    assert!(!verifier.verify(hash, idp_sub_pubkey().span(), good.span()));
    assert!(!verifier.verify(hash, array![0xDEAD, 0xBEEF, 0xCAFE, 0xBABE].span(), good.span()));
    // A sub-class envelope has two more felts.
    assert!(!verifier.verify(hash, pubkey.span(), apple_sub_token(idp_key(), hash).span()));
}

#[test]
fn jwt_verifier_validates_points() {
    let verifier = base_verifier();
    let pubkey = idp_pubkey();
    assert!(verifier.validate_pubkey(pubkey.span()));
    assert!(verifier.validate_pubkey(fixture::pubkey().span()));
    let y_low: felt252 = *pubkey.at(2) + 1;
    assert!(
        !verifier
            .validate_pubkey(array![*pubkey.at(0), *pubkey.at(1), y_low, *pubkey.at(3)].span()),
    );
    assert!(!verifier.validate_pubkey(array![0xDEAD, 0xBEEF, 0xCAFE, 0xBABE].span()));
    assert!(!verifier.validate_pubkey(array![0, 0, 0, 0].span()));
    let p_low: felt252 = 0xffffffffffffffffffffffffffffffff;
    let p_high: felt252 = 0xffffffff00000001000000000000000;
    assert!(!verifier.validate_pubkey(array![p_low, p_high, *pubkey.at(2), *pubkey.at(3)].span()));
    assert!(!verifier.validate_pubkey(array![*pubkey.at(0), *pubkey.at(1), *pubkey.at(2)].span()));
    assert!(!verifier.validate_pubkey(idp_sub_pubkey().span()));
    assert!(
        !verifier
            .validate_pubkey(
                array![
                    0x100000000000000000000000000000000, *pubkey.at(1), *pubkey.at(2), *pubkey.at(3)
                ]
                    .span(),
            ),
    );
}

//
// Sub class
//

#[test]
fn jwt_sub_verifier_accepts_the_reference_token() {
    let verifier = sub_verifier();
    assert_eq!(verifier.kind(), KIND_JWT_ES256_APPLE_SUB);
    // The fixture's commitment is poseidon over the sub bytes, as Kamui computes it.
    assert_eq!(sub_hash_of(sub_fixture::sub_bytes().span()), sub_fixture::sub_hash());
    let pubkey = sub_fixture::pubkey();
    assert!(
        verifier.verify(sub_fixture::message_hash(), pubkey.span(), sub_fixture::envelope().span()),
    );
    assert!(!verifier.verify(0x1234, pubkey.span(), sub_fixture::envelope().span()));
    // Another user's token, signed by the same key.
    assert!(
        !verifier
            .verify(
                sub_fixture::message_hash(),
                pubkey.span(),
                sub_fixture::envelope_wrong_sub().span(),
            ),
    );
    // The same token against an owner committed to another user.
    let other_user = array![
        *pubkey.at(0), *pubkey.at(1), *pubkey.at(2), *pubkey.at(3), sub_fixture::sub_hash() + 1,
    ];
    assert!(
        !verifier
            .verify(sub_fixture::message_hash(), other_user.span(), sub_fixture::envelope().span()),
    );
    // Another key on the curve, the base class's four-felt key, and the base envelope.
    let mut other_key = passkey_pubkey(passkey());
    other_key.append(sub_fixture::sub_hash());
    assert!(
        !verifier
            .verify(sub_fixture::message_hash(), other_key.span(), sub_fixture::envelope().span()),
    );
    assert!(
        !verifier
            .verify(
                sub_fixture::message_hash(),
                fixture::pubkey().span(),
                sub_fixture::envelope().span(),
            ),
    );
    assert!(
        !verifier.verify(sub_fixture::message_hash(), pubkey.span(), fixture::envelope().span())
    );
    assert!(
        !verifier
            .verify(
                sub_fixture::message_hash(), pubkey.span(), fixture::raw_p256_signature().span(),
            ),
    );
}

#[test]
fn jwt_sub_verifier_accepts_a_token_signed_here() {
    let verifier = sub_verifier();
    let hash = 0x1234;
    assert!(
        verifier.verify(hash, idp_sub_pubkey().span(), apple_sub_token(idp_key(), hash).span())
    );
    assert!(
        !verifier.verify(hash + 1, idp_sub_pubkey().span(), apple_sub_token(idp_key(), hash).span())
    );
    // A 128-byte sub is the longest accepted; 129 is refused even when it matches.
    let (p, at) = payload_with(apple_iss(), repeat(0x61, SUB_MAX_LEN), hash, "e");
    let mut pk = idp_pubkey();
    pk.append(sub_hash_of(bytes_of(@repeat(0x61, SUB_MAX_LEN)).span()));
    assert!(verifier.verify(hash, pk.span(), sub_token(idp_key(), es256_header(), p, at).span()));
    let (p, at) = payload_with(apple_iss(), repeat(0x61, SUB_MAX_LEN + 1), hash, "e");
    let mut pk = idp_pubkey();
    pk.append(sub_hash_of(bytes_of(@repeat(0x61, SUB_MAX_LEN + 1)).span()));
    assert!(!verifier.verify(hash, pk.span(), sub_token(idp_key(), es256_header(), p, at).span()));
}

#[test]
fn jwt_sub_verifier_checks_the_sub_window_and_its_anchors() {
    let verifier = sub_verifier();
    let hash = 0x1234;
    let pubkey = idp_sub_pubkey();
    // The sub string inside `email`, pointed at from sub_offset: a token Apple issued to the
    // attacker, who chose that email.
    let (p, at) = payload_with(apple_iss(), "999999.attacker.0001", hash, apple_sub());
    let email_at = p.len() - 2 - 18;
    let pointed = Offsets { sub: email_at, sub_len: 18, ..at };
    assert!(
        !verifier
            .verify(hash, pubkey.span(), sub_token(idp_key(), es256_header(), p, pointed).span()),
    );
    // Zero length, one byte short (no closing quote where expected), one byte long, past the
    // end, before the key, and an offset that would overflow.
    let (p, at) = apple_payload(hash);
    let len = p.len();
    let windows: Array<(u32, u32)> = array![
        (at.sub, 0), (at.sub, at.sub_len - 1), (at.sub, at.sub_len + 1), (len - 5, 18), (len, 18),
        (3, 18), (0xffffffff, 18), (at.sub, 0xffffffff),
    ];
    for window in windows {
        let (sub, sub_len) = window;
        let bad = Offsets { sub, sub_len, ..at };
        assert!(
            !verifier
                .verify(
                    hash,
                    pubkey.span(),
                    sub_token(idp_key(), es256_header(), p.clone(), bad).span(),
                ),
        );
    }
    // A zero commitment never verifies.
    let mut zero = idp_pubkey();
    zero.append(0);
    let (p, at) = apple_payload(hash);
    assert!(
        !verifier.verify(hash, zero.span(), sub_token(idp_key(), es256_header(), p, at).span())
    );
}

#[test]
fn jwt_sub_verifier_shares_the_base_checks() {
    let verifier = sub_verifier();
    let hash = 0x1234;
    let pubkey = idp_sub_pubkey();
    let good = apple_sub_token(idp_key(), hash);
    assert!(!verifier.verify(hash, pubkey.span(), with_high_s(good.clone()).span()));
    assert!(!verifier.verify(hash, pubkey.span(), with_last(good.clone(), 2).span()));
    assert!(!verifier.verify(hash, pubkey.span(), without_last(good.clone()).span()));
    let mut trailing = good.clone();
    trailing.append(0);
    assert!(!verifier.verify(hash, pubkey.span(), trailing.span()));
    let (p, at) = apple_payload(hash);
    let rs256 = sub_token(idp_key(), header_of("{\"alg\":\"RS256\",\"kid\":\"k\"}"), p.clone(), at);
    assert!(!verifier.verify(hash, pubkey.span(), rs256.span()));
    let mut short: ByteArray = Default::default();
    for i in 0..HEADER_B64_MIN_LEN - 2 {
        short.append_byte(es256_header().at(i).unwrap());
    }
    assert!(
        !verifier.verify(hash, pubkey.span(), sub_token(idp_key(), short, p.clone(), at).span())
    );
    let (p, at) = payload_with("https://accounts.google.c", apple_sub(), hash, "e");
    assert!(
        !verifier.verify(hash, pubkey.span(), sub_token(idp_key(), es256_header(), p, at).span())
    );
    let (p, at) = apple_payload(hash);
    let bad_nonce = Offsets { nonce: at.nonce + 1, ..at };
    assert!(
        !verifier
            .verify(hash, pubkey.span(), sub_token(idp_key(), es256_header(), p, bad_nonce).span()),
    );
}

#[test]
fn jwt_sub_verifier_validates_points_and_commitments() {
    let verifier = sub_verifier();
    let pubkey = idp_sub_pubkey();
    assert!(verifier.validate_pubkey(pubkey.span()));
    assert!(verifier.validate_pubkey(sub_fixture::pubkey().span()));
    // Off the curve, wrong lengths, the zero commitment.
    let y_low: felt252 = *pubkey.at(2) + 1;
    assert!(
        !verifier
            .validate_pubkey(
                array![*pubkey.at(0), *pubkey.at(1), y_low, *pubkey.at(3), *pubkey.at(4)].span(),
            ),
    );
    assert!(!verifier.validate_pubkey(array![0xDEAD, 0xBEEF, 0xCAFE, 0xBABE, 0xFEED].span()));
    assert!(!verifier.validate_pubkey(idp_pubkey().span()));
    assert!(!verifier.validate_pubkey(array![1, 2, 3, 4, 5, 6].span()));
    assert!(
        !verifier
            .validate_pubkey(
                array![*pubkey.at(0), *pubkey.at(1), *pubkey.at(2), *pubkey.at(3), 0].span()
            ),
    );
    assert!(!verifier.validate_pubkey(array![0, 0, 0, 0, *pubkey.at(4)].span()));
}

//
// The account
//

fn setup_jwt() -> (Env, ClassHash, ClassHash) {
    start_cheat_chain_id_global(CHAIN_ID);
    let env = setup();
    let (base, sub) = declare_jwt_verifiers();
    (env, base.class_hash, sub.class_hash)
}

#[test]
fn an_owner_installs_the_jwt_class_and_an_apple_login_signs_transactions() {
    let (env, base, _) = setup_jwt();
    install_verifier(env, KIND_JWT_ES256, base);
    let installed: felt252 = kinds(env).get_verifier_class(KIND_JWT_ES256).into();
    assert_eq!(installed, base.into());

    // The provider's key becomes an owner by signing an acceptance token.
    let key = idp_key();
    let pubkey = idp_pubkey();
    let acceptance = apple_token(
        key, new_owner_message_hash(env.account, owners(env.account).get_owners_anchor()),
    );
    as_owner(env);
    kinds(env).add_owner_of_kind(KIND_JWT_ES256, pubkey.clone(), acceptance);
    let commitment = owner_commitment(KIND_JWT_ES256, pubkey.span());
    assert_eq!(owners(env.account).get_owners(), array![owner_key().public_key, commitment]);
    let (kind, stored) = kinds(env).get_owner_at(1);
    assert_eq!(kind, KIND_JWT_ES256);
    assert_eq!(stored, pubkey);

    // A self-paid transaction.
    let tx_hash = 0xfeed;
    let signature = envelope(1, KIND_JWT_ES256, apple_token(key, tx_hash).span());
    assert_eq!(
        validate_raw(
            env, array![call(env.target, selector!("ping"))], signature.span(), tx_hash, 1
        ),
        starknet::VALIDATED,
    );
    // An off-chain message.
    let hash = 0xbeef;
    let signature = envelope(1, KIND_JWT_ES256, apple_token(key, hash).span());
    assert_eq!(account(env).is_valid_signature(hash, signature.clone()), starknet::VALIDATED);
    assert_eq!(account(env).is_valid_signature(hash + 1, signature), 0);
}

#[test]
fn an_owner_installs_the_sub_class_and_one_apple_user_signs_transactions() {
    let (env, _, sub) = setup_jwt();
    install_verifier(env, KIND_JWT_ES256_APPLE_SUB, sub);
    let installed: felt252 = kinds(env).get_verifier_class(KIND_JWT_ES256_APPLE_SUB).into();
    assert_eq!(installed, sub.into());

    let key = idp_key();
    let pubkey = idp_sub_pubkey();
    let acceptance = apple_sub_token(
        key, new_owner_message_hash(env.account, owners(env.account).get_owners_anchor()),
    );
    as_owner(env);
    kinds(env).add_owner_of_kind(KIND_JWT_ES256_APPLE_SUB, pubkey.clone(), acceptance);
    assert!(
        owners(env.account).is_owner(owner_commitment(KIND_JWT_ES256_APPLE_SUB, pubkey.span()))
    );
    let (kind, stored) = kinds(env).get_owner_at(1);
    assert_eq!(kind, KIND_JWT_ES256_APPLE_SUB);
    assert_eq!(stored, pubkey);

    let tx_hash = 0xfeed;
    let signature = envelope(1, KIND_JWT_ES256_APPLE_SUB, apple_sub_token(key, tx_hash).span());
    assert_eq!(
        validate_raw(
            env, array![call(env.target, selector!("ping"))], signature.span(), tx_hash, 1
        ),
        starknet::VALIDATED,
    );
    let hash = 0xbeef;
    let signature = envelope(1, KIND_JWT_ES256_APPLE_SUB, apple_sub_token(key, hash).span());
    assert_eq!(account(env).is_valid_signature(hash, signature.clone()), starknet::VALIDATED);
    assert_eq!(account(env).is_valid_signature(hash + 1, signature), 0);
    // Another Apple user with a token from the same key is not this owner.
    let (p, at) = payload_with(apple_iss(), "999999.attacker.0001", hash, "e");
    let other = envelope(1, KIND_JWT_ES256_APPLE_SUB, sub_token(key, es256_header(), p, at).span());
    assert_eq!(account(env).is_valid_signature(hash, other), 0);
}

#[test]
#[should_panic(expected: 'Owners: invalid pubkey')]
fn a_zero_sub_commitment_is_refused_at_registration() {
    let (env, _, sub) = setup_jwt();
    install_verifier(env, KIND_JWT_ES256_APPLE_SUB, sub);
    let mut pubkey = idp_pubkey();
    pubkey.append(0);
    as_owner(env);
    kinds(env).add_owner_of_kind(KIND_JWT_ES256_APPLE_SUB, pubkey, array![]);
}

#[test]
#[should_panic(expected: 'Owners: invalid signature')]
fn a_jwt_owner_must_accept_ownership_with_a_token_over_the_right_hash() {
    let (env, base, _) = setup_jwt();
    install_verifier(env, KIND_JWT_ES256, base);
    as_owner(env);
    kinds(env).add_owner_of_kind(KIND_JWT_ES256, idp_pubkey(), apple_token(idp_key(), 0x1234));
}
