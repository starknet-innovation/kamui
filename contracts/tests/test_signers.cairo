//! Owners of several kinds: the verifier classes, the tagged owner envelope, and an account
//! whose owners are a device key, a passkey and a Starknet wallet.
use core::num::traits::Zero;
use core::sha256::compute_sha256_byte_array;
use kamui::core::{
    IKamuiAccountDispatcher, IKamuiAccountDispatcherTrait, OutsideExecutionSNIP12Metadata,
};
use kamui::mocks::{ITargetDispatcher, ITargetDispatcherTrait};
use kamui::owners::{
    IOwnerKindsDispatcher, IOwnerKindsDispatcherTrait, IOwnersDispatcherTrait, OWNER_ENVELOPE_TAG,
    new_owner_message_hash,
};
use kamui::session::interface::ISessionKeyManagerDispatcherTrait;
use kamui::signer::classes::{
    STARK_SNIP12_VERIFIER_CLASS, STARK_VERIFIER_CLASS, WEBAUTHN_P256_VERIFIER_CLASS,
};
use kamui::signer::interface::{
    ISignerDispatcher, ISignerDispatcherTrait, KIND_STARK, KIND_STARK_SNIP12, KIND_WEBAUTHN_P256,
    owner_commitment,
};
use kamui::signer::snip12::{
    APPROVAL_TYPE_HASH, GUARDIAN_RECOVERY_TYPE_HASH, STARKNET_DOMAIN_TYPE_HASH_REV1, approval_hash,
    domain_hash,
};
use kamui::signer::stark::STARK_CURVE_ORDER;
use kamui::signer::webauthn_p256::{P256_HALF_ORDER, P256_ORDER};
use openzeppelin_account::extensions::src9::snip12_utils::OutsideExecutionStructHash;
use openzeppelin_interfaces::src9::{ISRC9_V2Dispatcher, ISRC9_V2DispatcherTrait, OutsideExecution};
use openzeppelin_utils::cryptography::snip12::OffchainMessageHash;
use snforge_std::signature::secp256r1_curve::{Secp256r1CurveKeyPairImpl, Secp256r1CurveSignerImpl};
use snforge_std::signature::stark_curve::{StarkCurveKeyPairImpl, StarkCurveSignerImpl};
use snforge_std::signature::{KeyPair, KeyPairTrait, SignerTrait};
use snforge_std::{
    CheatSpan, ContractClass, ContractClassTrait, DeclareResultTrait, cheat_caller_address, declare,
    start_cheat_chain_id_global,
};
use starknet::account::Call;
use starknet::secp256_trait::Secp256PointTrait;
use starknet::secp256r1::Secp256r1Point;
use starknet::{ContractAddress, SyscallResultTrait, get_contract_address};
use super::test_sessions::{
    Env, FEE_CAP, NOW, add_session, as_owner, call, default_fees, manager, owner_key, owners, setup,
    validate_raw, validate_session,
};
use super::{snip12_fixture, webauthn_fixture};

pub const CHAIN_ID: felt252 = 'SN_MAIN';
const BRAMBLE_ADDRESS: felt252 = 0xb4a3b1e;

//
// Helpers
//

/// Declares the three verifier classes so the account can library-call them.
pub fn declare_verifiers() -> (ContractClass, ContractClass, ContractClass) {
    let stark = *declare("StarkVerifier").unwrap_syscall().contract_class();
    let webauthn = *declare("WebAuthnP256Verifier").unwrap_syscall().contract_class();
    let snip12 = *declare("StarkSnip12Verifier").unwrap_syscall().contract_class();
    (stark, webauthn, snip12)
}

fn deploy(class: ContractClass) -> ISignerDispatcher {
    let (address, _) = class.deploy(@array![]).unwrap_syscall();
    ISignerDispatcher { contract_address: address }
}

fn setup_kinds() -> Env {
    start_cheat_chain_id_global(CHAIN_ID);
    let env = setup();
    declare_verifiers();
    env
}

fn kinds(env: Env) -> IOwnerKindsDispatcher {
    IOwnerKindsDispatcher { contract_address: env.account }
}

fn account(env: Env) -> IKamuiAccountDispatcher {
    IKamuiAccountDispatcher { contract_address: env.account }
}

pub fn envelope(slot: u32, kind: felt252, payload: Span<felt252>) -> Array<felt252> {
    let mut out = array![OWNER_ENVELOPE_TAG, slot.into(), kind];
    for felt in payload {
        out.append(*felt);
    }
    out
}

// Passkey

pub fn passkey() -> KeyPair<u256, Secp256r1Point> {
    KeyPairTrait::<u256, Secp256r1Point>::from_secret_key(0x7a55_1234_5678_9abc_def0_1111_2222_3333)
}

pub fn passkey_pubkey(key: KeyPair<u256, Secp256r1Point>) -> Array<felt252> {
    let (x, y) = key.public_key.get_coordinates().unwrap_syscall();
    array![x.low.into(), x.high.into(), y.low.into(), y.high.into()]
}

fn bytes_to_bytearray(bytes: Span<u8>) -> ByteArray {
    let mut out: ByteArray = Default::default();
    for b in bytes {
        out.append_byte(*b);
    }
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

fn pow2(exp: u32) -> u128 {
    let mut r: u128 = 1;
    for _ in 0..exp {
        r *= 2;
    }
    r
}

/// base64url, no padding, of `hash` as 32 big-endian bytes: 43 characters.
fn challenge_of(hash: felt252) -> Array<u8> {
    let v: u256 = hash.into();
    let mut bytes: Array<u8> = array![];
    for i in 0..16_u32 {
        bytes.append(((v.high / pow2(8 * (15 - i))) & 0xff).try_into().unwrap());
    }
    for i in 0..16_u32 {
        bytes.append(((v.low / pow2(8 * (15 - i))) & 0xff).try_into().unwrap());
    }
    let mut out: Array<u8> = array![];
    let mut i: u32 = 0;
    while i < 30 {
        let b0: u32 = (*bytes.at(i)).into();
        let b1: u32 = (*bytes.at(i + 1)).into();
        let b2: u32 = (*bytes.at(i + 2)).into();
        let w = b0 * 0x10000 + b1 * 0x100 + b2;
        out.append(b64url_char((w / 0x40000) & 0x3f));
        out.append(b64url_char((w / 0x1000) & 0x3f));
        out.append(b64url_char((w / 0x40) & 0x3f));
        out.append(b64url_char(w & 0x3f));
        i += 3;
    }
    let b30: u32 = (*bytes.at(30)).into();
    let b31: u32 = (*bytes.at(31)).into();
    let w = b30 * 0x10000 + b31 * 0x100;
    out.append(b64url_char((w / 0x40000) & 0x3f));
    out.append(b64url_char((w / 0x1000) & 0x3f));
    out.append(b64url_char((w / 0x40) & 0x3f));
    out
}

/// `{"type":"<ceremony>","challenge":"<challenge>"<tail>`.
fn client_data_with(ceremony: ByteArray, challenge: Span<u8>, tail: ByteArray) -> ByteArray {
    let mut cd: ByteArray = "{\"type\":\"";
    cd.append(@ceremony);
    cd.append(@"\",\"challenge\":\"");
    cd.append(@bytes_to_bytearray(challenge));
    cd.append(@tail);
    cd
}

pub fn client_data(hash: felt252) -> ByteArray {
    client_data_with(
        "webauthn.get",
        challenge_of(hash).span(),
        "\",\"origin\":\"https://keychain.kamui.example\",\"crossOrigin\":false}",
    )
}

/// rpIdHash (32 bytes) || flags || signCount.
pub fn auth_data(flags: u8) -> ByteArray {
    let mut out: ByteArray = Default::default();
    for i in 0..32_u32 {
        out.append_byte((i + 1).try_into().unwrap());
    }
    out.append_byte(flags);
    out.append_byte(0);
    out.append_byte(0);
    out.append_byte(0);
    out.append_byte(9);
    out
}

fn words_to_u256(w: [u32; 8]) -> u256 {
    let [w0, w1, w2, w3, w4, w5, w6, w7] = w;
    let hi: u128 = w0.into() * 0x1000000000000000000000000
        + w1.into() * 0x10000000000000000
        + w2.into() * 0x100000000
        + w3.into();
    let lo: u128 = w4.into() * 0x1000000000000000000000000
        + w5.into() * 0x10000000000000000
        + w6.into() * 0x100000000
        + w7.into();
    u256 { low: lo, high: hi }
}

fn webauthn_digest(auth: @ByteArray, cd: @ByteArray) -> u256 {
    let [i0, i1, i2, i3, i4, i5, i6, i7] = compute_sha256_byte_array(cd);
    let mut concat: ByteArray = auth.clone();
    for w in array![i0, i1, i2, i3, i4, i5, i6, i7] {
        concat.append_byte(((w / 0x1000000) & 0xff).try_into().unwrap());
        concat.append_byte(((w / 0x10000) & 0xff).try_into().unwrap());
        concat.append_byte(((w / 0x100) & 0xff).try_into().unwrap());
        concat.append_byte((w & 0xff).try_into().unwrap());
    }
    words_to_u256(compute_sha256_byte_array(@concat))
}

fn low_s(s: u256) -> u256 {
    if s > P256_HALF_ORDER {
        P256_ORDER - s
    } else {
        s
    }
}

/// The verifier's signature payload for `auth` and `cd`, signed by `key`.
pub fn webauthn_payload(
    key: KeyPair<u256, Secp256r1Point>, auth: ByteArray, cd: ByteArray,
) -> Array<felt252> {
    let (r, s) = key.sign(webauthn_digest(@auth, @cd)).unwrap();
    let s = low_s(s);
    let mut out = array![];
    auth.serialize(ref out);
    cd.serialize(ref out);
    out.append(r.low.into());
    out.append(r.high.into());
    out.append(s.low.into());
    out.append(s.high.into());
    out
}

/// A complete, valid assertion over `hash` by `key`.
pub fn passkey_payload(key: KeyPair<u256, Secp256r1Point>, hash: felt252) -> Array<felt252> {
    webauthn_payload(key, auth_data(0x05), client_data(hash))
}

/// Payload from the fixture produced by the reference JavaScript signer.
fn fixture_payload(
    auth: Array<u8>, cd: ByteArray, r: (felt252, felt252), s: (felt252, felt252),
) -> Array<felt252> {
    let (r_low, r_high) = r;
    let (s_low, s_high) = s;
    let mut out = array![];
    bytes_to_bytearray(auth.span()).serialize(ref out);
    cd.serialize(ref out);
    out.append(r_low);
    out.append(r_high);
    out.append(s_low);
    out.append(s_high);
    out
}

// Starknet wallet (Bramble)

pub fn bramble() -> KeyPair<felt252, felt252> {
    KeyPairTrait::from_secret_key(0xb4a3)
}

pub fn bramble_pubkey() -> Array<felt252> {
    array![bramble().public_key, BRAMBLE_ADDRESS]
}

/// Bramble's `wallet_signTypedData` approval of `hash` for `account`.
pub fn bramble_approval(account: ContractAddress, hash: felt252) -> Array<felt252> {
    let (r, s) = bramble()
        .sign(approval_hash(CHAIN_ID, account.into(), BRAMBLE_ADDRESS, hash))
        .unwrap();
    array![r, s]
}

// Outside execution

fn outside(calls: Span<Call>, nonce: felt252) -> OutsideExecution {
    OutsideExecution {
        caller: 'ANY_CALLER'.try_into().unwrap(),
        nonce,
        execute_after: NOW - 1,
        execute_before: NOW + 100,
        calls,
    }
}

/// Sent by a relayer. The cheat covers the outer call only, so a self-call inside the batch
/// still sees the account as its caller.
fn src9(env: Env) -> ISRC9_V2Dispatcher {
    cheat_caller_address(env.account, get_contract_address(), CheatSpan::TargetCalls(1));
    ISRC9_V2Dispatcher { contract_address: env.account }
}

pub fn add_passkey(env: Env) -> (KeyPair<u256, Secp256r1Point>, felt252) {
    let key = passkey();
    let pubkey = passkey_pubkey(key);
    let acceptance = passkey_payload(
        key, new_owner_message_hash(env.account, owners(env.account).get_owners_anchor()),
    );
    as_owner(env);
    kinds(env).add_owner_of_kind(KIND_WEBAUTHN_P256, pubkey.clone(), acceptance);
    (key, owner_commitment(KIND_WEBAUTHN_P256, pubkey.span()))
}

fn add_bramble(env: Env) -> felt252 {
    let acceptance = bramble_approval(
        env.account, new_owner_message_hash(env.account, owners(env.account).get_owners_anchor()),
    );
    as_owner(env);
    kinds(env).add_owner_of_kind(KIND_STARK_SNIP12, bramble_pubkey(), acceptance);
    owner_commitment(KIND_STARK_SNIP12, bramble_pubkey().span())
}

//
// Verifier classes
//

#[test]
fn shipped_verifier_class_hashes_match_the_constants() {
    let (stark, webauthn, snip12) = declare_verifiers();
    assert_eq!(stark.class_hash.into(), STARK_VERIFIER_CLASS);
    assert_eq!(webauthn.class_hash.into(), WEBAUTHN_P256_VERIFIER_CLASS);
    assert_eq!(snip12.class_hash.into(), STARK_SNIP12_VERIFIER_CLASS);
}

#[test]
fn webauthn_verifier_accepts_the_reference_assertions() {
    let (_, webauthn, _) = declare_verifiers();
    let verifier = deploy(webauthn);
    assert_eq!(verifier.kind(), KIND_WEBAUTHN_P256);
    let pubkey = webauthn_fixture::pubkey();
    // All 32 bytes significant.
    let payload = fixture_payload(
        webauthn_fixture::full_auth_data(),
        webauthn_fixture::full_client_data(),
        webauthn_fixture::full_r(),
        webauthn_fixture::full_s(),
    );
    assert!(verifier.verify(webauthn_fixture::full_message_hash(), pubkey.span(), payload.span()));
    // Top byte zero: the challenge is left-padded.
    let payload = fixture_payload(
        webauthn_fixture::short_auth_data(),
        webauthn_fixture::short_client_data(),
        webauthn_fixture::short_r(),
        webauthn_fixture::short_s(),
    );
    assert!(verifier.verify(webauthn_fixture::short_message_hash(), pubkey.span(), payload.span()));
    // Another key, and another hash, do not.
    assert!(
        !verifier
            .verify(
                webauthn_fixture::short_message_hash(),
                webauthn_fixture::other_pubkey().span(),
                payload.span(),
            ),
    );
    assert!(!verifier.verify(webauthn_fixture::full_message_hash(), pubkey.span(), payload.span()));
}

#[test]
fn webauthn_verifier_accepts_an_assertion_signed_here() {
    let (_, webauthn, _) = declare_verifiers();
    let verifier = deploy(webauthn);
    let key = passkey();
    let hash = 0x1234;
    assert!(verifier.verify(hash, passkey_pubkey(key).span(), passkey_payload(key, hash).span()));
}

#[test]
fn webauthn_verifier_requires_presence_and_verification_flags() {
    let (_, webauthn, _) = declare_verifiers();
    let verifier = deploy(webauthn);
    let key = passkey();
    let pubkey = passkey_pubkey(key);
    let hash = 0x1234;
    let no_uv = webauthn_payload(key, auth_data(0x01), client_data(hash));
    assert!(!verifier.verify(hash, pubkey.span(), no_uv.span()));
    let no_up = webauthn_payload(key, auth_data(0x04), client_data(hash));
    assert!(!verifier.verify(hash, pubkey.span(), no_up.span()));
    let both = webauthn_payload(key, auth_data(0x1d), client_data(hash));
    assert!(verifier.verify(hash, pubkey.span(), both.span()));
}

#[test]
fn webauthn_verifier_rejects_a_registration_ceremony() {
    let (_, webauthn, _) = declare_verifiers();
    let verifier = deploy(webauthn);
    let key = passkey();
    let hash = 0x1234;
    let cd = client_data_with(
        "webauthn.create", challenge_of(hash).span(), "\",\"origin\":\"https://x.example\"}",
    );
    let payload = webauthn_payload(key, auth_data(0x05), cd);
    assert!(!verifier.verify(hash, passkey_pubkey(key).span(), payload.span()));
}

#[test]
fn webauthn_verifier_checks_every_challenge_character_and_what_follows() {
    let (_, webauthn, _) = declare_verifiers();
    let verifier = deploy(webauthn);
    let key = passkey();
    let pubkey = passkey_pubkey(key);
    let hash = 0x1234;
    // Last character changed, everything else signed consistently.
    let mut challenge = challenge_of(hash);
    let last = challenge.pop_front().unwrap();
    let mut mutated: Array<u8> = array![];
    for i in 1..43_u32 {
        mutated.append(*challenge_of(hash).at(i));
    }
    mutated.append(if last == 65 {
        66
    } else {
        65
    });
    let mut shifted: Array<u8> = array![];
    for i in 0..42_u32 {
        shifted.append(*challenge_of(hash).at(i));
    }
    shifted.append(*mutated.at(42));
    let cd = client_data_with(
        "webauthn.get", shifted.span(), "\",\"origin\":\"https://x.example\"}",
    );
    assert!(
        !verifier.verify(hash, pubkey.span(), webauthn_payload(key, auth_data(0x05), cd).span()),
    );
    // Challenge not closed by a quote and a comma.
    let cd = client_data_with("webauthn.get", challenge_of(hash).span(), "\"}");
    assert!(
        !verifier.verify(hash, pubkey.span(), webauthn_payload(key, auth_data(0x05), cd).span()),
    );
    let cd = client_data_with("webauthn.get", challenge_of(hash).span(), "x,\"a\":1}");
    assert!(
        !verifier.verify(hash, pubkey.span(), webauthn_payload(key, auth_data(0x05), cd).span()),
    );
}

#[test]
fn webauthn_verifier_rejects_malformed_scalars_and_shapes() {
    let (_, webauthn, _) = declare_verifiers();
    let verifier = deploy(webauthn);
    let key = passkey();
    let pubkey = passkey_pubkey(key);
    let hash = 0x1234;
    let good = passkey_payload(key, hash);
    let n = good.len();
    // High s.
    let mut high_s = array![];
    for i in 0..n - 2 {
        high_s.append(*good.at(i));
    }
    let s = u256 {
        low: (*good.at(n - 2)).try_into().unwrap(), high: (*good.at(n - 1)).try_into().unwrap(),
    };
    let flipped = P256_ORDER - s;
    high_s.append(flipped.low.into());
    high_s.append(flipped.high.into());
    assert!(!verifier.verify(hash, pubkey.span(), high_s.span()));
    // r = 0.
    let mut zero_r = array![];
    for i in 0..n - 4 {
        zero_r.append(*good.at(i));
    }
    zero_r.append(0);
    zero_r.append(0);
    zero_r.append(*good.at(n - 2));
    zero_r.append(*good.at(n - 1));
    assert!(!verifier.verify(hash, pubkey.span(), zero_r.span()));
    // Trailing felt.
    let mut trailing = good.clone();
    trailing.append(0);
    assert!(!verifier.verify(hash, pubkey.span(), trailing.span()));
    // 36-byte authenticator data.
    let mut short_auth: ByteArray = Default::default();
    for i in 0..36_u32 {
        short_auth.append_byte(if i == 32 {
            0x05
        } else {
            1
        });
    }
    let payload = webauthn_payload(key, short_auth, client_data(hash));
    assert!(!verifier.verify(hash, pubkey.span(), payload.span()));
    // Empty payload.
    assert!(!verifier.verify(hash, pubkey.span(), array![].span()));
}

#[test]
fn webauthn_verifier_validates_points() {
    let (_, webauthn, _) = declare_verifiers();
    let verifier = deploy(webauthn);
    let pubkey = passkey_pubkey(passkey());
    assert!(verifier.validate_pubkey(pubkey.span()));
    assert!(verifier.validate_pubkey(webauthn_fixture::other_pubkey().span()));
    // Off the curve: y + 1.
    let y_low: felt252 = *pubkey.at(2) + 1;
    assert!(
        !verifier
            .validate_pubkey(array![*pubkey.at(0), *pubkey.at(1), y_low, *pubkey.at(3)].span()),
    );
    // The point at infinity encoding and the field prime are refused.
    assert!(!verifier.validate_pubkey(array![0, 0, 0, 0].span()));
    let p_low: felt252 = 0xffffffffffffffffffffffffffffffff;
    let p_high: felt252 = 0xffffffff00000001000000000000000;
    assert!(!verifier.validate_pubkey(array![p_low, p_high, *pubkey.at(2), *pubkey.at(3)].span()));
    // Wrong lengths and a half that does not fit in u128.
    assert!(!verifier.validate_pubkey(array![*pubkey.at(0), *pubkey.at(1), *pubkey.at(2)].span()));
    assert!(
        !verifier
            .validate_pubkey(
                array![
                    0x100000000000000000000000000000000, *pubkey.at(1), *pubkey.at(2),
                    *pubkey.at(3),
                ]
                    .span(),
            ),
    );
}

#[test]
fn stark_verifier_checks_range_kind_and_key() {
    let (stark, _, _) = declare_verifiers();
    let verifier = deploy(stark);
    assert_eq!(verifier.kind(), KIND_STARK);
    let key = owner_key();
    let hash = 0x5678;
    let (r, s) = key.sign(hash).unwrap();
    assert!(verifier.verify(hash, array![key.public_key].span(), array![r, s].span()));
    assert!(
        !verifier.verify(hash, array![key.public_key].span(), array![STARK_CURVE_ORDER, s].span()),
    );
    assert!(!verifier.verify(hash, array![key.public_key].span(), array![r, 0].span()));
    assert!(!verifier.verify(hash, array![key.public_key].span(), array![r, s, 0].span()));
    assert!(!verifier.verify(hash + 1, array![key.public_key].span(), array![r, s].span()));
    assert!(verifier.validate_pubkey(array![key.public_key].span()));
    assert!(!verifier.validate_pubkey(array![0].span()));
    assert!(!verifier.validate_pubkey(array![1, 2].span()));
}

#[test]
fn snip12_recipes_match_starknet_js() {
    assert_eq!(STARKNET_DOMAIN_TYPE_HASH_REV1, snip12_fixture::DOMAIN_TYPE_HASH);
    assert_eq!(domain_hash(snip12_fixture::CHAIN_ID), snip12_fixture::DOMAIN_HASH);
    assert_eq!(APPROVAL_TYPE_HASH, snip12_fixture::APPROVAL_TYPE_HASH);
    assert_eq!(
        approval_hash(
            snip12_fixture::CHAIN_ID,
            snip12_fixture::WALLET,
            snip12_fixture::SIGNER,
            snip12_fixture::MESSAGE_HASH,
        ),
        snip12_fixture::APPROVAL_HASH,
    );
    assert_eq!(GUARDIAN_RECOVERY_TYPE_HASH, snip12_fixture::GUARDIAN_RECOVERY_TYPE_HASH);
}

#[test]
fn stark_snip12_verifier_accepts_a_wallet_approval_for_this_account_on_this_chain() {
    let (_, _, snip12) = declare_verifiers();
    start_cheat_chain_id_global(snip12_fixture::CHAIN_ID);
    // Deployed at the wallet address the fixture signed for: `get_contract_address` is it.
    snip12.deploy_at(@array![], snip12_fixture::WALLET.try_into().unwrap()).unwrap_syscall();
    let verifier = ISignerDispatcher {
        contract_address: snip12_fixture::WALLET.try_into().unwrap(),
    };
    assert_eq!(verifier.kind(), KIND_STARK_SNIP12);
    let pubkey = array![snip12_fixture::SIGNER_PUBKEY, snip12_fixture::SIGNER];
    let signature = array![snip12_fixture::APPROVAL_R, snip12_fixture::APPROVAL_S];
    assert!(verifier.verify(snip12_fixture::MESSAGE_HASH, pubkey.span(), signature.span()));
    assert!(!verifier.verify(snip12_fixture::MESSAGE_HASH + 1, pubkey.span(), signature.span()));
    // Another signer account changes the hash.
    let other = array![snip12_fixture::SIGNER_PUBKEY, snip12_fixture::SIGNER + 1];
    assert!(!verifier.verify(snip12_fixture::MESSAGE_HASH, other.span(), signature.span()));
    // Another chain too.
    start_cheat_chain_id_global('SN_SEPOLIA');
    assert!(!verifier.verify(snip12_fixture::MESSAGE_HASH, pubkey.span(), signature.span()));
    assert!(verifier.validate_pubkey(pubkey.span()));
    assert!(!verifier.validate_pubkey(array![snip12_fixture::SIGNER_PUBKEY, 0].span()));
    assert!(!verifier.validate_pubkey(array![snip12_fixture::SIGNER_PUBKEY].span()));
}

//
// The account
//

#[test]
fn the_account_ships_with_three_verifier_kinds() {
    let env = setup_kinds();
    assert_eq!(kinds(env).get_verifier_class(KIND_STARK).into(), STARK_VERIFIER_CLASS);
    assert_eq!(
        kinds(env).get_verifier_class(KIND_WEBAUTHN_P256).into(), WEBAUTHN_P256_VERIFIER_CLASS,
    );
    assert_eq!(
        kinds(env).get_verifier_class(KIND_STARK_SNIP12).into(), STARK_SNIP12_VERIFIER_CLASS,
    );
    assert!(kinds(env).get_verifier_class('ED25519').is_zero());
    let (kind, pubkey) = kinds(env).get_owner_at(0);
    assert_eq!(kind, KIND_STARK);
    assert_eq!(pubkey, array![owner_key().public_key]);
    let (kind, pubkey) = kinds(env).get_owner_at(1);
    assert_eq!(kind, 0);
    assert_eq!(pubkey, array![]);
}

#[test]
fn an_owner_adds_a_passkey_and_the_passkey_signs_transactions() {
    let env = setup_kinds();
    let (key, commitment) = add_passkey(env);
    assert_eq!(owners(env.account).get_owners(), array![owner_key().public_key, commitment]);
    assert!(owners(env.account).is_owner(commitment));
    let (kind, pubkey) = kinds(env).get_owner_at(1);
    assert_eq!(kind, KIND_WEBAUTHN_P256);
    assert_eq!(pubkey, passkey_pubkey(key));

    // A self-paid transaction.
    let tx_hash = 0xfeed;
    let signature = envelope(1, KIND_WEBAUTHN_P256, passkey_payload(key, tx_hash).span());
    assert_eq!(
        validate_raw(
            env, array![call(env.target, selector!("ping"))], signature.span(), tx_hash, 1,
        ),
        starknet::VALIDATED,
    );
    // An off-chain message.
    let hash = 0xbeef;
    let signature = envelope(1, KIND_WEBAUTHN_P256, passkey_payload(key, hash).span());
    assert_eq!(account(env).is_valid_signature(hash, signature.clone()), starknet::VALIDATED);
    assert_eq!(account(env).is_valid_signature(hash + 1, signature), 0);
}

#[test]
fn a_passkey_owner_executes_a_sponsored_call() {
    let env = setup_kinds();
    let (key, _) = add_passkey(env);
    let execution = outside(array![call(env.target, selector!("ping"))].span(), 7);
    let hash = execution.get_message_hash(env.account);
    let signature = envelope(1, KIND_WEBAUTHN_P256, passkey_payload(key, hash).span());
    src9(env).execute_from_outside_v2(execution, signature.span());
    assert_eq!(ITargetDispatcher { contract_address: env.target }.count(), 1);
}

#[test]
#[should_panic(expected: 'Kamui: invalid signature')]
fn a_sponsored_call_with_the_wrong_passkey_slot_panics() {
    let env = setup_kinds();
    let (key, _) = add_passkey(env);
    let execution = outside(array![call(env.target, selector!("ping"))].span(), 7);
    let hash = execution.get_message_hash(env.account);
    let signature = envelope(0, KIND_WEBAUTHN_P256, passkey_payload(key, hash).span());
    src9(env).execute_from_outside_v2(execution, signature.span());
}

#[test]
fn an_envelope_must_name_the_slot_and_kind_of_a_real_owner() {
    let env = setup_kinds();
    let (key, _) = add_passkey(env);
    let tx_hash = 0xfeed;
    let payload = passkey_payload(key, tx_hash);
    let calls = array![call(env.target, selector!("ping"))];
    // Wrong kind for the slot, empty slot, slot out of range.
    assert_eq!(
        validate_raw(
            env, calls.clone(), envelope(1, KIND_STARK, payload.span()).span(), tx_hash, 1,
        ),
        0,
    );
    assert_eq!(
        validate_raw(
            env, calls.clone(), envelope(2, KIND_WEBAUTHN_P256, payload.span()).span(), tx_hash, 1,
        ),
        0,
    );
    assert_eq!(
        validate_raw(
            env, calls.clone(), envelope(5, KIND_WEBAUTHN_P256, payload.span()).span(), tx_hash, 1,
        ),
        0,
    );
    // The STARK owner may use the envelope too, with its `[r, s]` as payload.
    let (r, s) = owner_key().sign(tx_hash).unwrap();
    assert_eq!(
        validate_raw(
            env, calls.clone(), envelope(0, KIND_STARK, array![r, s].span()).span(), tx_hash, 1,
        ),
        starknet::VALIDATED,
    );
    assert_eq!(
        validate_raw(
            env, calls.clone(), envelope(0, KIND_STARK, array![r, s, 0].span()).span(), tx_hash, 1,
        ),
        0,
    );
    // Four felts starting with the tag are not a session.
    assert_eq!(
        validate_raw(
            env, calls, array![OWNER_ENVELOPE_TAG, 1, KIND_WEBAUTHN_P256, r].span(), tx_hash, 1,
        ),
        0,
    );
}

#[test]
fn adding_a_passkey_revokes_every_session() {
    let env = setup_kinds();
    default_fees(env);
    add_session(env, 5, FEE_CAP, array![selector!("ping")]);
    let calls = array![call(env.target, selector!("ping"))];
    assert_eq!(validate_session(env, calls.clone(), 1), starknet::VALIDATED);
    add_passkey(env);
    assert_eq!(validate_session(env, calls, 2), 0);
}

#[test]
fn a_starknet_wallet_becomes_co_owner_and_approves_a_session() {
    let env = setup_kinds();
    let commitment = add_bramble(env);
    assert!(owners(env.account).is_owner(commitment));
    let (kind, pubkey) = kinds(env).get_owner_at(1);
    assert_eq!(kind, KIND_STARK_SNIP12);
    assert_eq!(pubkey, bramble_pubkey());

    // Bramble approves a session for a game: a sponsored self-call signed with its wallet.
    let session_pubkey = 0x5e55;
    let mut calldata = array![];
    session_pubkey.serialize(ref calldata);
    5_000_u64.serialize(ref calldata);
    10_u32.serialize(ref calldata);
    FEE_CAP.serialize(ref calldata);
    array![selector!("ping")].serialize(ref calldata);
    let calls = array![
        Call {
            to: env.account,
            selector: selector!("add_or_update_session_key"),
            calldata: calldata.span(),
        },
    ];
    let execution = outside(calls.span(), 3);
    let hash = execution.get_message_hash(env.account);
    let signature = envelope(1, KIND_STARK_SNIP12, bramble_approval(env.account, hash).span());
    src9(env).execute_from_outside_v2(execution, signature.span());
    assert_eq!(manager(env).get_session_data(session_pubkey).valid_until, 5_000);

    // Its approval of something else, or by another wallet address, is not an owner signature.
    let other = envelope(1, KIND_STARK_SNIP12, bramble_approval(env.account, hash + 1).span());
    assert_eq!(account(env).is_valid_signature(hash, other), 0);
    let good = envelope(1, KIND_STARK_SNIP12, bramble_approval(env.account, hash).span());
    assert_eq!(account(env).is_valid_signature(hash, good), starknet::VALIDATED);
}

#[test]
fn an_owner_of_a_kind_is_removed_by_its_commitment_but_never_as_the_last_owner() {
    let env = setup_kinds();
    let (_, commitment) = add_passkey(env);
    as_owner(env);
    owners(env.account).remove_owner(owner_key().public_key);
    assert_eq!(owners(env.account).get_owners(), array![commitment]);
    let (kind, _) = kinds(env).get_owner_at(0);
    assert_eq!(kind, 0);
    // Re-add the device key, now accepted by a passkey-owned account, then remove the passkey.
    let (r, s) = owner_key()
        .sign(new_owner_message_hash(env.account, owners(env.account).get_owners_anchor()))
        .unwrap();
    as_owner(env);
    owners(env.account).add_owner(owner_key().public_key, array![r, s].span());
    as_owner(env);
    owners(env.account).remove_owner(commitment);
    assert_eq!(owners(env.account).get_owners(), array![owner_key().public_key]);
}

#[test]
#[should_panic(expected: 'Owners: last owner')]
fn the_last_owner_of_any_kind_cannot_be_removed() {
    let env = setup_kinds();
    let (_, commitment) = add_passkey(env);
    as_owner(env);
    owners(env.account).remove_owner(owner_key().public_key);
    as_owner(env);
    owners(env.account).remove_owner(commitment);
}

#[test]
#[should_panic(expected: 'Owners: invalid pubkey')]
fn a_malformed_passkey_is_refused_at_registration() {
    let env = setup_kinds();
    let key = passkey();
    let mut pubkey = passkey_pubkey(key);
    let bad = array![*pubkey.at(0), *pubkey.at(1), *pubkey.at(2) + 1, *pubkey.at(3)];
    let _ = pubkey.pop_front();
    as_owner(env);
    kinds(env).add_owner_of_kind(KIND_WEBAUTHN_P256, bad, array![]);
}

#[test]
#[should_panic(expected: 'Owners: invalid signature')]
fn a_passkey_must_accept_ownership_with_its_own_signature() {
    let env = setup_kinds();
    let key = passkey();
    let acceptance = passkey_payload(key, 0x1234);
    as_owner(env);
    kinds(env).add_owner_of_kind(KIND_WEBAUTHN_P256, passkey_pubkey(key), acceptance);
}

#[test]
#[should_panic(expected: 'Owners: unknown kind')]
fn an_unregistered_kind_is_refused() {
    let env = setup_kinds();
    as_owner(env);
    kinds(env).add_owner_of_kind('ED25519', array![1, 2], array![]);
}

#[test]
#[should_panic(expected: 'Account: unauthorized')]
fn only_the_account_adds_owners_of_a_kind() {
    let env = setup_kinds();
    kinds(env).add_owner_of_kind(KIND_WEBAUTHN_P256, passkey_pubkey(passkey()), array![]);
}

#[test]
fn a_session_cannot_add_owners_of_a_kind() {
    let env = setup_kinds();
    default_fees(env);
    add_session(env, 5, FEE_CAP, array![]);
    let calls = array![
        Call {
            to: env.account, selector: selector!("add_owner_of_kind"), calldata: array![].span(),
        },
    ];
    assert_eq!(validate_session(env, calls, 1), 0);
    let calls = array![
        Call { to: env.other, selector: selector!("add_owner_of_kind"), calldata: array![].span() },
    ];
    assert_eq!(validate_session(env, calls, 1), 0);
}

//
// Cost. snforge reports L2 gas per test; the difference between a `cost_*` test and
// `cost_baseline` is the cost of the extra `__validate__` it runs. Figures go in the README.
//

fn cost_env() -> (Env, KeyPair<u256, Secp256r1Point>) {
    let env = setup_kinds();
    let (key, _) = add_passkey(env);
    let _ = add_bramble(env);
    (env, key)
}

#[test]
fn cost_baseline() {
    let (env, key) = cost_env();
    // Build every signature the other tests build, without validating anything.
    let _ = passkey_payload(key, 0xfeed);
    let _ = owner_key().sign(0xfeed).unwrap();
    let _ = bramble_approval(env.account, 0xfeed);
}

#[test]
fn cost_validate_stark_owner() {
    let (env, key) = cost_env();
    let _ = passkey_payload(key, 0xfeed);
    let (r, s) = owner_key().sign(0xfeed).unwrap();
    let _ = bramble_approval(env.account, 0xfeed);
    let calls = array![call(env.target, selector!("ping"))];
    assert_eq!(validate_raw(env, calls, array![r, s].span(), 0xfeed, 1), starknet::VALIDATED);
}

#[test]
fn cost_validate_passkey_owner() {
    let (env, key) = cost_env();
    let payload = passkey_payload(key, 0xfeed);
    let _ = owner_key().sign(0xfeed).unwrap();
    let _ = bramble_approval(env.account, 0xfeed);
    let calls = array![call(env.target, selector!("ping"))];
    let signature = envelope(1, KIND_WEBAUTHN_P256, payload.span());
    assert_eq!(validate_raw(env, calls, signature.span(), 0xfeed, 1), starknet::VALIDATED);
}

#[test]
fn cost_validate_wallet_owner() {
    let (env, key) = cost_env();
    let _ = passkey_payload(key, 0xfeed);
    let _ = owner_key().sign(0xfeed).unwrap();
    let approval = bramble_approval(env.account, 0xfeed);
    let calls = array![call(env.target, selector!("ping"))];
    let signature = envelope(2, KIND_STARK_SNIP12, approval.span());
    assert_eq!(validate_raw(env, calls, signature.span(), 0xfeed, 1), starknet::VALIDATED);
}
