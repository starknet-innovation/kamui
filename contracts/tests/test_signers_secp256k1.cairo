//! The EIP-191 (`personal_sign`) secp256k1 verifier class against its reference vector and
//! against signatures made here, and an account taking an Ethereum key as co-owner directly
//! through its built-in pinned verifier class.
use core::integer::u128_byte_reverse;
use core::keccak::compute_keccak_byte_array;
use kamui::core::{IKamuiAccountDispatcher, IKamuiAccountDispatcherTrait};
use kamui::owners::{
    IOwnerKindsDispatcher, IOwnerKindsDispatcherTrait, IOwnersDispatcherTrait,
    new_owner_message_hash,
};
use kamui::signer::classes::EIP191_SECP256K1_VERIFIER_CLASS;
use kamui::signer::eip191_secp256k1::eip191_digest;
use kamui::signer::interface::{
    ISignerDispatcher, ISignerDispatcherTrait, KIND_EIP191_SECP256K1, owner_commitment,
};
use kamui::signer::secp256k1::{SECP256K1_HALF_ORDER, SECP256K1_ORDER, SECP256K1_PRIME};
use snforge_std::signature::secp256k1_curve::{Secp256k1CurveKeyPairImpl, Secp256k1CurveSignerImpl};
use snforge_std::signature::{KeyPair, KeyPairTrait, SignerTrait};
use snforge_std::{
    ContractClass, ContractClassTrait, DeclareResultTrait, declare, start_cheat_chain_id_global,
};
use starknet::SyscallResultTrait;
use starknet::secp256_trait::{Secp256PointTrait, Signature, recover_public_key};
use starknet::secp256k1::Secp256k1Point;
use super::secp256k1_fixture as fixture;
use super::test_sessions::{Env, as_owner, call, owners, setup, validate_raw};
use super::test_signers::{CHAIN_ID, declare_verifiers, envelope};

//
// Helpers
//

fn declare_class(name: ByteArray) -> ContractClass {
    *declare(name).unwrap_syscall().contract_class()
}

fn deploy(class: ContractClass) -> ISignerDispatcher {
    let (address, _) = class.deploy(@array![]).unwrap_syscall();
    ISignerDispatcher { contract_address: address }
}

fn kinds(env: Env) -> IOwnerKindsDispatcher {
    IOwnerKindsDispatcher { contract_address: env.account }
}

fn account(env: Env) -> IKamuiAccountDispatcher {
    IKamuiAccountDispatcher { contract_address: env.account }
}

fn setup_account() -> Env {
    start_cheat_chain_id_global(CHAIN_ID);
    let env = setup();
    declare_verifiers();
    env
}

// Ethereum keys

/// The fixture's key, so the point derived here must equal the fixture's `pubkey`.
pub fn eth_key() -> KeyPair<u256, Secp256k1Point> {
    KeyPairTrait::<
        u256, Secp256k1Point,
    >::from_secret_key(0x0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20)
}

/// A second key that signed nothing.
fn other_key() -> KeyPair<u256, Secp256k1Point> {
    KeyPairTrait::<u256, Secp256k1Point>::from_secret_key(0xe7e7_0000_1111_2222_3333_4444_5555)
}

fn coordinates(key: KeyPair<u256, Secp256k1Point>) -> (u256, u256) {
    key.public_key.get_coordinates().unwrap_syscall()
}

fn eth_pubkey(key: KeyPair<u256, Secp256k1Point>) -> Array<felt252> {
    let (x, y) = coordinates(key);
    array![x.low.into(), x.high.into(), y.low.into(), y.high.into()]
}

/// `[r_low, r_high, s_low, s_high, y_parity]` of `key` over `digest`, with `s` in low form and
/// `y_parity` the one that recovers `key`'s point, as an Ethereum wallet returns it.
pub fn eth_sign(key: KeyPair<u256, Secp256k1Point>, digest: u256) -> Array<felt252> {
    let (r, s) = key.sign(digest).unwrap();
    let s = if s > SECP256K1_HALF_ORDER {
        SECP256K1_ORDER - s
    } else {
        s
    };
    let (x, y) = coordinates(key);
    let even = recover_public_key::<Secp256k1Point>(digest, Signature { r, s, y_parity: false })
        .unwrap()
        .get_coordinates()
        .unwrap_syscall();
    let y_parity: felt252 = if even == (x, y) {
        0
    } else {
        1
    };
    array![r.low.into(), r.high.into(), s.low.into(), s.high.into(), y_parity]
}

// Wallet-side digests, written out again here rather than taken from the verifier modules.

fn be(le: u256) -> u256 {
    u256 { low: u128_byte_reverse(le.high), high: u128_byte_reverse(le.low) }
}

fn append_u256(ref buf: ByteArray, v: u256) {
    buf.append_word(v.high.into(), 16);
    buf.append_word(v.low.into(), 16);
}

/// `keccak256("\x19Ethereum Signed Message:\n32" || hash)`.
pub fn personal_sign_digest(hash: felt252) -> u256 {
    let mut buf: ByteArray = "\x19Ethereum Signed Message:\n32";
    append_u256(ref buf, hash.into());
    be(compute_keccak_byte_array(@buf))
}

fn with_parity(sig: Array<felt252>, y_parity: felt252) -> Array<felt252> {
    array![*sig.at(0), *sig.at(1), *sig.at(2), *sig.at(3), y_parity]
}

fn swapped(sig: Array<felt252>) -> Array<felt252> {
    array![*sig.at(2), *sig.at(3), *sig.at(0), *sig.at(1), *sig.at(4)]
}

/// The same signature with `s` replaced by `n - s`, under both parities.
fn high_s(sig: Array<felt252>) -> (Array<felt252>, Array<felt252>) {
    let s = u256 { low: (*sig.at(2)).try_into().unwrap(), high: (*sig.at(3)).try_into().unwrap() };
    let flipped = SECP256K1_ORDER - s;
    let a = array![*sig.at(0), *sig.at(1), flipped.low.into(), flipped.high.into(), 0];
    let b = array![*sig.at(0), *sig.at(1), flipped.low.into(), flipped.high.into(), 1];
    (a, b)
}

/// Every malformed signature shape and scalar is refused; `good` must verify first.
fn assert_rejects_malformed(
    verifier: ISignerDispatcher, hash: felt252, pubkey: Span<felt252>, good: Array<felt252>,
) {
    assert!(verifier.verify(hash, pubkey, good.span()));
    // Wrong message, wrong key.
    assert!(!verifier.verify(hash + 1, pubkey, good.span()));
    assert!(!verifier.verify(hash, eth_pubkey(other_key()).span(), good.span()));
    // Swapped r and s.
    assert!(!verifier.verify(hash, pubkey, swapped(good.clone()).span()));
    // High s, under either parity.
    let (high_a, high_b) = high_s(good.clone());
    assert!(!verifier.verify(hash, pubkey, high_a.span()));
    assert!(!verifier.verify(hash, pubkey, high_b.span()));
    // y_parity outside {0, 1}, and the other parity.
    assert!(!verifier.verify(hash, pubkey, with_parity(good.clone(), 2).span()));
    let other_parity = if *good.at(4) == 0 {
        1
    } else {
        0
    };
    assert!(!verifier.verify(hash, pubkey, with_parity(good.clone(), other_parity).span()));
    // r or s zero, r at the order.
    assert!(!verifier.verify(hash, pubkey, array![0, 0, *good.at(2), *good.at(3), 0].span()));
    assert!(!verifier.verify(hash, pubkey, array![*good.at(0), *good.at(1), 0, 0, 0].span()));
    assert!(
        !verifier
            .verify(
                hash,
                pubkey,
                array![
                    SECP256K1_ORDER.low.into(), SECP256K1_ORDER.high.into(), *good.at(2),
                    *good.at(3), 0,
                ]
                    .span(),
            ),
    );
    // A half that does not fit in u128.
    assert!(
        !verifier
            .verify(
                hash,
                pubkey,
                array![
                    0x100000000000000000000000000000000, *good.at(1), *good.at(2), *good.at(3), 0,
                ]
                    .span(),
            ),
    );
    // Wrong lengths.
    assert!(!verifier.verify(hash, pubkey, array![].span()));
    assert!(!verifier.verify(hash, pubkey, array![*good.at(0), *good.at(1), *good.at(2)].span()),);
    let mut trailing = good.clone();
    trailing.append(0);
    assert!(!verifier.verify(hash, pubkey, trailing.span()));
    assert!(
        !verifier
            .verify(hash, array![*pubkey.at(0), *pubkey.at(1), *pubkey.at(2)].span(), good.span()),
    );
    assert!(!verifier.verify(hash, array![].span(), good.span()));
}

/// `validate_pubkey` takes a point and nothing else.
fn assert_validates_points(verifier: ISignerDispatcher) {
    let pubkey = fixture::pubkey();
    assert!(verifier.validate_pubkey(pubkey.span()));
    assert!(verifier.validate_pubkey(eth_pubkey(other_key()).span()));
    // Off the curve: y + 1.
    let y_low: felt252 = *pubkey.at(2) + 1;
    assert!(
        !verifier
            .validate_pubkey(array![*pubkey.at(0), *pubkey.at(1), y_low, *pubkey.at(3)].span()),
    );
    // The point at infinity encoding.
    assert!(!verifier.validate_pubkey(array![0, 0, 0, 0].span()));
    // x at the field prime.
    assert!(
        !verifier
            .validate_pubkey(
                array![
                    SECP256K1_PRIME.low.into(), SECP256K1_PRIME.high.into(), *pubkey.at(2),
                    *pubkey.at(3),
                ]
                    .span(),
            ),
    );
    // Wrong lengths and a half that does not fit in u128.
    assert!(!verifier.validate_pubkey(array![*pubkey.at(0), *pubkey.at(1), *pubkey.at(2)].span()));
    assert!(!verifier.validate_pubkey(array![].span()));
    let mut five = pubkey.clone();
    five.append(0);
    assert!(!verifier.validate_pubkey(five.span()));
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

//
// Keys and digests
//

#[test]
fn the_fixture_key_derives_to_the_fixture_point() {
    assert_eq!(eth_pubkey(eth_key()), fixture::pubkey());
}

#[test]
fn the_eip191_recipe_matches_the_wallet_digest() {
    assert_eq!(personal_sign_digest(fixture::SHHH_MESSAGE_HASH), fixture::EIP191_DIGEST);
    assert_eq!(eip191_digest(fixture::SHHH_MESSAGE_HASH), fixture::EIP191_DIGEST);
}

//
// EIP-191
//

#[test]
fn eip191_verifier_accepts_the_reference_vector() {
    let verifier = deploy(declare_class("EIP191Secp256k1Verifier"));
    assert_eq!(verifier.kind(), KIND_EIP191_SECP256K1);
    assert_rejects_malformed(
        verifier, fixture::SHHH_MESSAGE_HASH, fixture::pubkey().span(), fixture::eip191_signature(),
    );
    // A raw signature over the same hash, by the same key, is not a `personal_sign` one.
    assert!(
        !verifier
            .verify(
                fixture::SHHH_MESSAGE_HASH,
                fixture::pubkey().span(),
                fixture::raw_signature().span(),
            ),
    );
}

#[test]
fn eip191_verifier_accepts_a_signature_made_here() {
    let verifier = deploy(declare_class("EIP191Secp256k1Verifier"));
    let key = eth_key();
    let hash = 0x1234;
    let payload = eth_sign(key, personal_sign_digest(hash));
    assert_rejects_malformed(verifier, hash, eth_pubkey(key).span(), payload);
    // The digest signed for another hash does not carry over.
    assert!(
        !verifier
            .verify(
                hash, eth_pubkey(key).span(), eth_sign(key, personal_sign_digest(0x1235)).span()
            ),
    );
}

#[test]
fn eip191_verifier_validates_points() {
    assert_validates_points(deploy(declare_class("EIP191Secp256k1Verifier")));
}

//
// The account
//

/// Adds `eth_key()` as an EIP-191 owner with a signed acceptance, and returns its commitment.
pub fn add_eip191_owner(env: Env) -> felt252 {
    assert_eq!(
        kinds(env).get_verifier_class(KIND_EIP191_SECP256K1).into(),
        EIP191_SECP256K1_VERIFIER_CLASS,
    );
    let key = eth_key();
    let pubkey = eth_pubkey(key);
    let message = new_owner_message_hash(env.account, owners(env.account).get_owners_anchor());
    let acceptance = eth_sign(key, personal_sign_digest(message));
    as_owner(env);
    kinds(env).add_owner_of_kind(KIND_EIP191_SECP256K1, pubkey.clone(), acceptance);
    owner_commitment(KIND_EIP191_SECP256K1, pubkey.span())
}

/// The owner in slot 1 is `(KIND_EIP191_SECP256K1, eth_key())`, signs a self-paid transaction and
/// an off-chain message, and its signature over another hash is refused.
fn assert_eip191_owner_signs(env: Env, commitment: felt252) {
    assert!(owners(env.account).is_owner(commitment));
    let (stored_kind, pubkey) = kinds(env).get_owner_at(1);
    assert_eq!(stored_kind, KIND_EIP191_SECP256K1);
    assert_eq!(pubkey, eth_pubkey(eth_key()));

    let tx_hash = 0xfeed;
    let payload = eth_sign(eth_key(), personal_sign_digest(tx_hash));
    let signature = envelope(1, KIND_EIP191_SECP256K1, payload.span());
    assert_eq!(
        validate_raw(
            env, array![call(env.target, selector!("ping"))], signature.span(), tx_hash, 1,
        ),
        starknet::VALIDATED,
    );

    let hash = 0xbeef;
    let payload = eth_sign(eth_key(), personal_sign_digest(hash));
    let signature = envelope(1, KIND_EIP191_SECP256K1, payload.span());
    assert_eq!(account(env).is_valid_signature(hash, signature.clone()), starknet::VALIDATED);
    assert_eq!(account(env).is_valid_signature(hash + 1, signature), 0);
}

#[test]
fn a_metamask_personal_sign_owner_is_added_directly_and_signs_transactions() {
    let env = setup_account();
    let commitment = add_eip191_owner(env);
    assert_eip191_owner_signs(env, commitment);
}

#[test]
#[should_panic(expected: 'Owners: invalid signature')]
fn an_eip191_owner_must_accept_with_personal_sign_not_a_raw_signature() {
    let env = setup_account();
    let key = eth_key();
    let message = new_owner_message_hash(env.account, owners(env.account).get_owners_anchor());
    let acceptance = eth_sign(key, message.into());
    as_owner(env);
    kinds(env).add_owner_of_kind(KIND_EIP191_SECP256K1, eth_pubkey(key), acceptance);
}

#[test]
#[should_panic(expected: 'Owners: invalid pubkey')]
fn an_off_curve_ethereum_key_is_refused_at_registration() {
    let env = setup_account();
    let pubkey = eth_pubkey(eth_key());
    let bad = array![*pubkey.at(0), *pubkey.at(1), *pubkey.at(2) + 1, *pubkey.at(3)];
    as_owner(env);
    kinds(env).add_owner_of_kind(KIND_EIP191_SECP256K1, bad, array![]);
}

#[test]
#[should_panic(expected: 'Owners: unknown kind')]
fn an_unsupported_kind_is_refused_at_registration() {
    let env = setup_account();
    as_owner(env);
    kinds(env).add_owner_of_kind('SECP256K1', eth_pubkey(eth_key()), array![]);
}

//
// Cost. snforge reports L2 gas per test; the difference between `cost_validate_eip191_owner` and
// `cost_eip191_baseline` is the cost of the one `__validate__` it runs.
//

fn cost_env() -> Env {
    let env = setup_account();
    add_eip191_owner(env);
    env
}

#[test]
fn cost_eip191_baseline() {
    let _env = cost_env();
    let _ = eth_sign(eth_key(), personal_sign_digest(0xfeed));
}

#[test]
fn cost_validate_eip191_owner() {
    let env = cost_env();
    let payload = eth_sign(eth_key(), personal_sign_digest(0xfeed));
    let signature = envelope(1, KIND_EIP191_SECP256K1, payload.span());
    let calls = array![call(env.target, selector!("ping"))];
    assert_eq!(validate_raw(env, calls, signature.span(), 0xfeed, 1), starknet::VALIDATED);
}
