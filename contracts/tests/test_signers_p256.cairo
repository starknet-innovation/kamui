//! The P-256 raw ECDSA verifier class, and an account that installs it through the registry and
//! takes a smart-card key as owner.
use kamui::core::{IKamuiAccountDispatcher, IKamuiAccountDispatcherTrait};
use kamui::owners::{
    IOwnerKindsDispatcher, IOwnerKindsDispatcherTrait, IOwnersDispatcherTrait,
    IVerifierRegistryDispatcher, IVerifierRegistryDispatcherTrait, new_owner_message_hash,
};
use kamui::pending_ops::TIMELOCK_ADD;
use kamui::signer::interface::{
    ISignerDispatcher, ISignerDispatcherTrait, KIND_P256, owner_commitment,
};
use kamui::signer::webauthn_p256::{P256_HALF_ORDER, P256_ORDER};
use snforge_std::signature::secp256r1_curve::{Secp256r1CurveKeyPairImpl, Secp256r1CurveSignerImpl};
use snforge_std::signature::{KeyPair, KeyPairTrait, SignerTrait};
use snforge_std::{
    ContractClass, ContractClassTrait, DeclareResultTrait, declare,
    start_cheat_block_timestamp_global, start_cheat_chain_id_global,
};
use starknet::secp256_trait::Secp256PointTrait;
use starknet::secp256r1::Secp256r1Point;
use starknet::{ClassHash, SyscallResultTrait};
use super::p256_fixture;
use super::test_sessions::{Env, NOW, as_owner, call, owners, setup, validate_raw};
use super::test_signers::{CHAIN_ID, declare_verifiers, envelope};

//
// Helpers
//

fn declare_p256() -> ContractClass {
    *declare("P256Verifier").unwrap_syscall().contract_class()
}

fn deploy(class: ContractClass) -> ISignerDispatcher {
    let (address, _) = class.deploy(@array![]).unwrap_syscall();
    ISignerDispatcher { contract_address: address }
}

fn verifier() -> ISignerDispatcher {
    deploy(declare_p256())
}

/// The account with the shipped kinds declared, as in `test_signers`.
fn setup_kinds() -> Env {
    start_cheat_chain_id_global(CHAIN_ID);
    let env = setup();
    declare_verifiers();
    env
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

/// Proposes the P-256 class as the account and executes it once the 48 hours have passed.
fn install_p256(env: Env) -> ClassHash {
    let class = declare_p256().class_hash;
    as_owner(env);
    let op = registry(env).propose_verifier_class(KIND_P256, class);
    start_cheat_block_timestamp_global(NOW + TIMELOCK_ADD);
    registry(env).execute_verifier_class(op, KIND_P256, class);
    class
}

/// A PIV card's key: a P-256 key pair that signs digests directly.
fn card_key() -> KeyPair<u256, Secp256r1Point> {
    KeyPairTrait::<u256, Secp256r1Point>::from_secret_key(0xc4d_0001_2222_3333_4444_5555_6666_7777)
}

fn card_pubkey(key: KeyPair<u256, Secp256r1Point>) -> Array<felt252> {
    let (x, y) = key.public_key.get_coordinates().unwrap_syscall();
    array![x.low.into(), x.high.into(), y.low.into(), y.high.into()]
}

fn low_s(s: u256) -> u256 {
    if s > P256_HALF_ORDER {
        P256_ORDER - s
    } else {
        s
    }
}

/// `[r_low, r_high, s_low, s_high]` of `key` over `hash`, in low form.
fn card_signature(key: KeyPair<u256, Secp256r1Point>, hash: felt252) -> Array<felt252> {
    let digest: u256 = hash.into();
    let (r, s) = key.sign(digest).unwrap();
    let s = low_s(s);
    array![r.low.into(), r.high.into(), s.low.into(), s.high.into()]
}

/// `signature` with its `r` replaced.
fn with_r(signature: @Array<felt252>, r: u256) -> Array<felt252> {
    array![r.low.into(), r.high.into(), *signature.at(2), *signature.at(3)]
}

/// `signature` with its `s` replaced.
fn with_s(signature: @Array<felt252>, s: u256) -> Array<felt252> {
    array![*signature.at(0), *signature.at(1), s.low.into(), s.high.into()]
}

fn scalar(signature: @Array<felt252>, at: u32) -> u256 {
    u256 {
        low: (*signature.at(at)).try_into().unwrap(),
        high: (*signature.at(at + 1)).try_into().unwrap(),
    }
}

//
// The verifier class
//

#[test]
fn p256_verifier_accepts_the_reference_vector() {
    let verifier = verifier();
    assert_eq!(verifier.kind(), KIND_P256);
    assert!(
        verifier
            .verify(
                p256_fixture::message_hash(),
                p256_fixture::pubkey().span(),
                p256_fixture::signature().span(),
            ),
    );
    assert!(verifier.validate_pubkey(p256_fixture::pubkey().span()));
}

#[test]
fn p256_verifier_accepts_a_signature_made_here() {
    let verifier = verifier();
    let key = card_key();
    let hash = 0x1234;
    assert!(verifier.verify(hash, card_pubkey(key).span(), card_signature(key, hash).span()));
    // A hash that uses every bit of the felt.
    let hash = 0x7f3a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c;
    assert!(verifier.verify(hash, card_pubkey(key).span(), card_signature(key, hash).span()));
}

#[test]
fn p256_verifier_rejects_the_wrong_hash_and_the_wrong_key() {
    let verifier = verifier();
    let key = card_key();
    let hash = 0x1234;
    let signature = card_signature(key, hash);
    assert!(!verifier.verify(hash + 1, card_pubkey(key).span(), signature.span()));
    assert!(!verifier.verify(0, card_pubkey(key).span(), signature.span()));
    // Another key that exists, and the reference key.
    let other = KeyPairTrait::<u256, Secp256r1Point>::from_secret_key(0x0ddba11);
    assert!(!verifier.verify(hash, card_pubkey(other).span(), signature.span()));
    assert!(!verifier.verify(hash, p256_fixture::pubkey().span(), signature.span()));
    // The reference signature under the key made here.
    assert!(
        !verifier
            .verify(
                p256_fixture::message_hash(),
                card_pubkey(key).span(),
                p256_fixture::signature().span(),
            ),
    );
}

#[test]
fn p256_verifier_rejects_malformed_scalars_and_shapes() {
    let verifier = verifier();
    let key = card_key();
    let pubkey = card_pubkey(key);
    let hash = 0x1234;
    let good = card_signature(key, hash);
    assert!(verifier.verify(hash, pubkey.span(), good.span()));
    // High s: the other valid ECDSA signature for the same (r, hash).
    let flipped = P256_ORDER - scalar(@good, 2);
    assert!(!verifier.verify(hash, pubkey.span(), with_s(@good, flipped).span()));
    // s = 0, s = n, s = n / 2 + 1.
    assert!(!verifier.verify(hash, pubkey.span(), with_s(@good, 0).span()));
    assert!(!verifier.verify(hash, pubkey.span(), with_s(@good, P256_ORDER).span()));
    assert!(!verifier.verify(hash, pubkey.span(), with_s(@good, P256_HALF_ORDER + 1).span()));
    // r = 0, r = n, r = n - 1.
    assert!(!verifier.verify(hash, pubkey.span(), with_r(@good, 0).span()));
    assert!(!verifier.verify(hash, pubkey.span(), with_r(@good, P256_ORDER).span()));
    assert!(!verifier.verify(hash, pubkey.span(), with_r(@good, P256_ORDER - 1).span()));
    // Wrong lengths: three felts, SHHH's five-felt layout with y_parity, empty.
    assert!(
        !verifier.verify(hash, pubkey.span(), array![*good.at(0), *good.at(1), *good.at(2)].span()),
    );
    let mut five = good.clone();
    five.append(0);
    assert!(!verifier.verify(hash, pubkey.span(), five.span()));
    assert!(!verifier.verify(hash, pubkey.span(), array![].span()));
    // A half that does not fit in u128, in the signature and in the key.
    let too_big: felt252 = 0x100000000000000000000000000000000;
    assert!(
        !verifier
            .verify(
                hash, pubkey.span(), array![too_big, *good.at(1), *good.at(2), *good.at(3)].span(),
            ),
    );
    assert!(
        !verifier
            .verify(
                hash,
                array![*pubkey.at(0), *pubkey.at(1), *pubkey.at(2), too_big].span(),
                good.span(),
            ),
    );
    // Wrong key lengths.
    assert!(!verifier.verify(hash, array![].span(), good.span()));
    assert!(
        !verifier
            .verify(hash, array![*pubkey.at(0), *pubkey.at(1), *pubkey.at(2)].span(), good.span()),
    );
}

#[test]
fn p256_verifier_validates_points() {
    let verifier = verifier();
    let pubkey = card_pubkey(card_key());
    assert!(verifier.validate_pubkey(pubkey.span()));
    // Off the curve: y + 1, and four small felts.
    let y_low: felt252 = *pubkey.at(2) + 1;
    assert!(
        !verifier
            .validate_pubkey(array![*pubkey.at(0), *pubkey.at(1), y_low, *pubkey.at(3)].span()),
    );
    assert!(!verifier.validate_pubkey(array![0xdead, 0xbeef, 0xcafe, 0xbabe].span()));
    // The point at infinity encoding and the field prime are refused.
    assert!(!verifier.validate_pubkey(array![0, 0, 0, 0].span()));
    let p_low: felt252 = 0xffffffffffffffffffffffffffffffff;
    let p_high: felt252 = 0xffffffff00000001000000000000000;
    assert!(!verifier.validate_pubkey(array![p_low, p_high, *pubkey.at(2), *pubkey.at(3)].span()));
    // Wrong lengths and a half that does not fit in u128.
    assert!(!verifier.validate_pubkey(array![].span()));
    assert!(!verifier.validate_pubkey(array![*pubkey.at(0), *pubkey.at(1), *pubkey.at(2)].span()));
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
    // An off-curve key never verifies either.
    assert!(
        !verifier
            .verify(
                0x1234,
                array![*pubkey.at(0), *pubkey.at(1), y_low, *pubkey.at(3)].span(),
                card_signature(card_key(), 0x1234).span(),
            ),
    );
}

//
// The account
//

#[test]
fn an_owner_installs_the_p256_class_and_a_card_key_signs_transactions() {
    let env = setup_kinds();
    let class = install_p256(env);
    assert_eq!(kinds(env).get_verifier_class(KIND_P256), class);

    // The card accepts ownership by signing the account and its anchor.
    let key = card_key();
    let pubkey = card_pubkey(key);
    let acceptance = card_signature(
        key, new_owner_message_hash(env.account, owners(env.account).get_owners_anchor()),
    );
    as_owner(env);
    kinds(env).add_owner_of_kind(KIND_P256, pubkey.clone(), acceptance);
    let commitment = owner_commitment(KIND_P256, pubkey.span());
    assert!(owners(env.account).is_owner(commitment));
    let (kind, stored) = kinds(env).get_owner_at(1);
    assert_eq!(kind, KIND_P256);
    assert_eq!(stored, pubkey);

    // A self-paid transaction.
    let tx_hash = 0xfeed;
    let signature = envelope(1, KIND_P256, card_signature(key, tx_hash).span());
    assert_eq!(
        validate_raw(
            env, array![call(env.target, selector!("ping"))], signature.span(), tx_hash, 1,
        ),
        starknet::VALIDATED,
    );
    // An off-chain message.
    let hash = 0xbeef;
    let signature = envelope(1, KIND_P256, card_signature(key, hash).span());
    assert_eq!(account(env).is_valid_signature(hash, signature.clone()), starknet::VALIDATED);
    assert_eq!(account(env).is_valid_signature(hash + 1, signature), 0);
    // The same payload under another slot or kind is not an owner signature.
    let wrong_slot = envelope(0, KIND_P256, card_signature(key, hash).span());
    assert_eq!(account(env).is_valid_signature(hash, wrong_slot), 0);
}

#[test]
#[should_panic(expected: 'Owners: invalid signature')]
fn a_card_key_must_accept_ownership_with_its_own_signature() {
    let env = setup_kinds();
    install_p256(env);
    let key = card_key();
    as_owner(env);
    kinds(env).add_owner_of_kind(KIND_P256, card_pubkey(key), card_signature(key, 0x1234));
}

#[test]
#[should_panic(expected: 'Owners: invalid pubkey')]
fn an_off_curve_card_key_is_refused_at_registration() {
    let env = setup_kinds();
    install_p256(env);
    let pubkey = card_pubkey(card_key());
    let bad = array![*pubkey.at(0), *pubkey.at(1), *pubkey.at(2) + 1, *pubkey.at(3)];
    as_owner(env);
    kinds(env).add_owner_of_kind(KIND_P256, bad, array![]);
}
