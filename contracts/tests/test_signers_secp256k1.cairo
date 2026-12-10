//! The three secp256k1 verifier classes (raw, EIP-191 `personal_sign`, EIP-712
//! `eth_signTypedData_v4`), each against its reference vector and against signatures made here,
//! and an account that registers each class through the timelocked registry and then takes an
//! Ethereum key as co-owner.
use core::integer::u128_byte_reverse;
use core::keccak::{compute_keccak_byte_array, keccak_u256s_be_inputs};
use kamui::core::{IKamuiAccountDispatcher, IKamuiAccountDispatcherTrait};
use kamui::owners::{
    IOwnerKindsDispatcher, IOwnerKindsDispatcherTrait, IOwnersDispatcherTrait,
    IVerifierRegistryDispatcher, IVerifierRegistryDispatcherTrait, new_owner_message_hash,
};
use kamui::pending_ops::TIMELOCK_ADD;
use kamui::signer::eip191_secp256k1::eip191_digest;
use kamui::signer::eip712_secp256k1::{
    DOMAIN_TYPEHASH, MSG_TYPEHASH, NAME_HASH, VERSION_HASH, domain_separator, eip712_digest,
    struct_hash,
};
use kamui::signer::interface::{
    ISignerDispatcher, ISignerDispatcherTrait, KIND_EIP191_SECP256K1, KIND_EIP712_SECP256K1,
    KIND_SECP256K1, owner_commitment,
};
use kamui::signer::secp256k1::{SECP256K1_HALF_ORDER, SECP256K1_ORDER, SECP256K1_PRIME};
use snforge_std::signature::secp256k1_curve::{Secp256k1CurveKeyPairImpl, Secp256k1CurveSignerImpl};
use snforge_std::signature::{KeyPair, KeyPairTrait, SignerTrait};
use snforge_std::{
    ContractClass, ContractClassTrait, DeclareResultTrait, declare,
    start_cheat_block_timestamp_global, start_cheat_chain_id_global,
};
use starknet::secp256_trait::{Secp256PointTrait, Signature, recover_public_key};
use starknet::secp256k1::Secp256k1Point;
use starknet::{ContractAddress, SyscallResultTrait};
use super::secp256k1_fixture as fixture;
use super::test_sessions::{Env, as_owner, call, owners, setup, validate_raw};
use super::test_signers::{CHAIN_ID, envelope};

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

fn deploy_at(class: ContractClass, address: felt252) -> ISignerDispatcher {
    class.deploy_at(@array![], address.try_into().unwrap()).unwrap_syscall();
    ISignerDispatcher { contract_address: address.try_into().unwrap() }
}

fn registry(env: Env) -> IVerifierRegistryDispatcher {
    IVerifierRegistryDispatcher { contract_address: env.account }
}

fn kinds(env: Env) -> IOwnerKindsDispatcher {
    IOwnerKindsDispatcher { contract_address: env.account }
}

fn account(env: Env) -> IKamuiAccountDispatcher {
    IKamuiAccountDispatcher { contract_address: env.account }
}

fn setup_account() -> Env {
    start_cheat_chain_id_global(CHAIN_ID);
    setup()
}

/// Proposes `class` for `kind` as the account and executes it once the 48-hour timelock is met.
fn install(env: Env, kind: felt252, class: ContractClass) {
    as_owner(env);
    let op = registry(env).propose_verifier_class(kind, class.class_hash);
    start_cheat_block_timestamp_global(starknet::get_block_timestamp() + TIMELOCK_ADD);
    registry(env).execute_verifier_class(op, kind, class.class_hash);
}

// Ethereum keys

/// The fixture's key, so the point derived here must equal the fixture's `pubkey`.
fn eth_key() -> KeyPair<u256, Secp256k1Point> {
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
fn eth_sign(key: KeyPair<u256, Secp256k1Point>, digest: u256) -> Array<felt252> {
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
fn personal_sign_digest(hash: felt252) -> u256 {
    let mut buf: ByteArray = "\x19Ethereum Signed Message:\n32";
    append_u256(ref buf, hash.into());
    be(compute_keccak_byte_array(@buf))
}

/// The EIP-712 final hash of `MessageHash { hash }` under `EIP712Domain { "Kamui", "1", chain_id,
/// salt: account }`.
fn typed_data_digest(chain_id: felt252, account: felt252, hash: felt252) -> u256 {
    let domain = be(
        keccak_u256s_be_inputs(
            [
                fixture::EIP712_DOMAIN_TYPEHASH, fixture::EIP712_NAME_HASH,
                fixture::EIP712_VERSION_HASH, chain_id.into(), account.into(),
            ]
                .span(),
        ),
    );
    let message = be(keccak_u256s_be_inputs([fixture::EIP712_MSG_TYPEHASH, hash.into()].span()));
    let mut buf: ByteArray = "\x19\x01";
    append_u256(ref buf, domain);
    append_u256(ref buf, message);
    be(compute_keccak_byte_array(@buf))
}

/// What an EVM wallet owner of `kind` signs for `hash` on behalf of `account`.
fn digest_for(kind: felt252, account: ContractAddress, hash: felt252) -> u256 {
    if kind == KIND_SECP256K1 {
        hash.into()
    } else if kind == KIND_EIP191_SECP256K1 {
        personal_sign_digest(hash)
    } else {
        typed_data_digest(CHAIN_ID, account.into(), hash)
    }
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

#[test]
fn the_eip712_recipe_matches_noble() {
    assert_eq!(DOMAIN_TYPEHASH, fixture::EIP712_DOMAIN_TYPEHASH);
    assert_eq!(NAME_HASH, fixture::EIP712_NAME_HASH);
    assert_eq!(VERSION_HASH, fixture::EIP712_VERSION_HASH);
    assert_eq!(MSG_TYPEHASH, fixture::EIP712_MSG_TYPEHASH);
    assert_eq!(
        domain_separator(fixture::EIP712_CHAIN_ID, fixture::EIP712_SALT),
        fixture::EIP712_DOMAIN_SEPARATOR,
    );
    assert_eq!(struct_hash(fixture::MESSAGE_HASH), fixture::EIP712_STRUCT_HASH);
    assert_eq!(
        eip712_digest(fixture::EIP712_CHAIN_ID, fixture::EIP712_SALT, fixture::MESSAGE_HASH),
        fixture::EIP712_FINAL_HASH,
    );
    assert_eq!(
        typed_data_digest(fixture::EIP712_CHAIN_ID, fixture::EIP712_SALT, fixture::MESSAGE_HASH),
        fixture::EIP712_FINAL_HASH,
    );
}

//
// Raw secp256k1
//

#[test]
fn secp256k1_verifier_accepts_the_reference_vector() {
    let verifier = deploy(declare_class("Secp256k1Verifier"));
    assert_eq!(verifier.kind(), KIND_SECP256K1);
    assert_rejects_malformed(
        verifier, fixture::SHHH_MESSAGE_HASH, fixture::pubkey().span(), fixture::raw_signature(),
    );
    // A wallet's EIP-191 signature over the same hash is not a raw signature.
    assert!(
        !verifier
            .verify(
                fixture::SHHH_MESSAGE_HASH,
                fixture::pubkey().span(),
                fixture::eip191_signature().span(),
            ),
    );
}

#[test]
fn secp256k1_verifier_accepts_a_signature_made_here() {
    let verifier = deploy(declare_class("Secp256k1Verifier"));
    let key = eth_key();
    let hash = 0x1234;
    let payload = eth_sign(key, hash.into());
    assert_rejects_malformed(verifier, hash, eth_pubkey(key).span(), payload);
    let other = other_key();
    assert!(verifier.verify(hash, eth_pubkey(other).span(), eth_sign(other, hash.into()).span()),);
}

#[test]
fn secp256k1_verifier_validates_points() {
    assert_validates_points(deploy(declare_class("Secp256k1Verifier")));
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
// EIP-712
//

/// The verifier deployed at the fixture's salt, on the fixture's chain: `get_contract_address`
/// and `get_tx_info().chain_id` inside it are what the vector was signed for.
fn eip712_at_fixture() -> ISignerDispatcher {
    start_cheat_chain_id_global(fixture::EIP712_CHAIN_ID);
    deploy_at(declare_class("EIP712Secp256k1Verifier"), fixture::EIP712_SALT)
}

#[test]
fn eip712_verifier_accepts_the_reference_vector_for_this_account_on_this_chain() {
    let verifier = eip712_at_fixture();
    assert_eq!(verifier.kind(), KIND_EIP712_SECP256K1);
    assert_rejects_malformed(
        verifier, fixture::MESSAGE_HASH, fixture::pubkey().span(), fixture::eip712_signature(),
    );
    // Neither a raw nor a `personal_sign` signature is typed data.
    assert!(
        !verifier
            .verify(
                fixture::SHHH_MESSAGE_HASH,
                fixture::pubkey().span(),
                fixture::raw_signature().span(),
            ),
    );
    assert!(
        !verifier
            .verify(
                fixture::SHHH_MESSAGE_HASH,
                fixture::pubkey().span(),
                fixture::eip191_signature().span(),
            ),
    );
    // Another chain changes the domain.
    start_cheat_chain_id_global('SN_SEPOLIA');
    assert!(
        !verifier
            .verify(
                fixture::MESSAGE_HASH, fixture::pubkey().span(), fixture::eip712_signature().span(),
            ),
    );
}

#[test]
fn eip712_verifier_binds_the_signature_to_the_account_address() {
    start_cheat_chain_id_global(fixture::EIP712_CHAIN_ID);
    let verifier = deploy_at(declare_class("EIP712Secp256k1Verifier"), fixture::EIP712_SALT + 1);
    assert!(
        !verifier
            .verify(
                fixture::MESSAGE_HASH, fixture::pubkey().span(), fixture::eip712_signature().span(),
            ),
    );
}

#[test]
fn eip712_verifier_accepts_a_signature_made_here() {
    let verifier = eip712_at_fixture();
    let key = eth_key();
    let hash = 0x1234;
    let payload = eth_sign(
        key, typed_data_digest(fixture::EIP712_CHAIN_ID, fixture::EIP712_SALT, hash),
    );
    assert_rejects_malformed(verifier, hash, eth_pubkey(key).span(), payload);
    // Signed for another account.
    let elsewhere = eth_sign(
        key, typed_data_digest(fixture::EIP712_CHAIN_ID, fixture::EIP712_SALT + 1, hash),
    );
    assert!(!verifier.verify(hash, eth_pubkey(key).span(), elsewhere.span()));
}

#[test]
fn eip712_verifier_validates_points() {
    assert_validates_points(deploy(declare_class("EIP712Secp256k1Verifier")));
}

//
// The account
//

/// Registers `class` for `kind` through the timelock, adds `eth_key()` as an owner of that
/// kind with a signed acceptance, and returns its commitment.
fn add_eth_owner(env: Env, kind: felt252, class: ContractClass) -> felt252 {
    install(env, kind, class);
    assert_eq!(kinds(env).get_verifier_class(kind), class.class_hash);
    let key = eth_key();
    let pubkey = eth_pubkey(key);
    let message = new_owner_message_hash(env.account, owners(env.account).get_owners_anchor());
    let acceptance = eth_sign(key, digest_for(kind, env.account, message));
    as_owner(env);
    kinds(env).add_owner_of_kind(kind, pubkey.clone(), acceptance);
    owner_commitment(kind, pubkey.span())
}

/// The owner in slot 1 is `(kind, eth_key())`, signs a self-paid transaction and an off-chain
/// message, and its signature over another hash is refused.
fn assert_eth_owner_signs(env: Env, kind: felt252, commitment: felt252) {
    assert!(owners(env.account).is_owner(commitment));
    let (stored_kind, pubkey) = kinds(env).get_owner_at(1);
    assert_eq!(stored_kind, kind);
    assert_eq!(pubkey, eth_pubkey(eth_key()));

    let tx_hash = 0xfeed;
    let payload = eth_sign(eth_key(), digest_for(kind, env.account, tx_hash));
    let signature = envelope(1, kind, payload.span());
    assert_eq!(
        validate_raw(
            env, array![call(env.target, selector!("ping"))], signature.span(), tx_hash, 1,
        ),
        starknet::VALIDATED,
    );

    let hash = 0xbeef;
    let payload = eth_sign(eth_key(), digest_for(kind, env.account, hash));
    let signature = envelope(1, kind, payload.span());
    assert_eq!(account(env).is_valid_signature(hash, signature.clone()), starknet::VALIDATED);
    assert_eq!(account(env).is_valid_signature(hash + 1, signature), 0);
}

#[test]
fn an_owner_registers_the_secp256k1_class_and_an_ethereum_key_signs_transactions() {
    let env = setup_account();
    let commitment = add_eth_owner(env, KIND_SECP256K1, declare_class("Secp256k1Verifier"));
    assert_eth_owner_signs(env, KIND_SECP256K1, commitment);
}

#[test]
fn an_owner_registers_the_eip191_class_and_a_metamask_personal_sign_signs_transactions() {
    let env = setup_account();
    let commitment = add_eth_owner(
        env, KIND_EIP191_SECP256K1, declare_class("EIP191Secp256k1Verifier"),
    );
    assert_eth_owner_signs(env, KIND_EIP191_SECP256K1, commitment);
}

#[test]
fn an_owner_registers_the_eip712_class_and_a_metamask_typed_data_signs_transactions() {
    let env = setup_account();
    let commitment = add_eth_owner(
        env, KIND_EIP712_SECP256K1, declare_class("EIP712Secp256k1Verifier"),
    );
    assert_eth_owner_signs(env, KIND_EIP712_SECP256K1, commitment);
}

#[test]
#[should_panic(expected: 'Owners: invalid signature')]
fn an_eip712_owner_must_accept_with_typed_data_not_personal_sign() {
    let env = setup_account();
    install(env, KIND_EIP712_SECP256K1, declare_class("EIP712Secp256k1Verifier"));
    let key = eth_key();
    let message = new_owner_message_hash(env.account, owners(env.account).get_owners_anchor());
    let acceptance = eth_sign(key, personal_sign_digest(message));
    as_owner(env);
    kinds(env).add_owner_of_kind(KIND_EIP712_SECP256K1, eth_pubkey(key), acceptance);
}

#[test]
#[should_panic(expected: 'Owners: invalid pubkey')]
fn an_off_curve_ethereum_key_is_refused_at_registration() {
    let env = setup_account();
    install(env, KIND_SECP256K1, declare_class("Secp256k1Verifier"));
    let pubkey = eth_pubkey(eth_key());
    let bad = array![*pubkey.at(0), *pubkey.at(1), *pubkey.at(2) + 1, *pubkey.at(3)];
    as_owner(env);
    kinds(env).add_owner_of_kind(KIND_SECP256K1, bad, array![]);
}

#[test]
#[should_panic(expected: 'Owners: unknown kind')]
fn an_ethereum_key_needs_its_class_registered_first() {
    let env = setup_account();
    declare_class("Secp256k1Verifier");
    as_owner(env);
    kinds(env).add_owner_of_kind(KIND_SECP256K1, eth_pubkey(eth_key()), array![]);
}

//
// Cost. snforge reports L2 gas per test; the difference between a `cost_*` test and
// `cost_secp256k1_baseline` is the cost of the one `__validate__` it runs.
//

fn cost_env(kind: felt252, class_name: ByteArray) -> Env {
    let env = setup_account();
    add_eth_owner(env, kind, declare_class(class_name));
    env
}

#[test]
fn cost_secp256k1_baseline() {
    let env = cost_env(KIND_SECP256K1, "Secp256k1Verifier");
    let _ = eth_sign(eth_key(), digest_for(KIND_SECP256K1, env.account, 0xfeed));
}

#[test]
fn cost_validate_secp256k1_owner() {
    let env = cost_env(KIND_SECP256K1, "Secp256k1Verifier");
    let payload = eth_sign(eth_key(), digest_for(KIND_SECP256K1, env.account, 0xfeed));
    let signature = envelope(1, KIND_SECP256K1, payload.span());
    let calls = array![call(env.target, selector!("ping"))];
    assert_eq!(validate_raw(env, calls, signature.span(), 0xfeed, 1), starknet::VALIDATED);
}

#[test]
fn cost_validate_eip191_owner() {
    let env = cost_env(KIND_EIP191_SECP256K1, "EIP191Secp256k1Verifier");
    let payload = eth_sign(eth_key(), digest_for(KIND_EIP191_SECP256K1, env.account, 0xfeed));
    let signature = envelope(1, KIND_EIP191_SECP256K1, payload.span());
    let calls = array![call(env.target, selector!("ping"))];
    assert_eq!(validate_raw(env, calls, signature.span(), 0xfeed, 1), starknet::VALIDATED);
}

#[test]
fn cost_validate_eip712_owner() {
    let env = cost_env(KIND_EIP712_SECP256K1, "EIP712Secp256k1Verifier");
    let payload = eth_sign(eth_key(), digest_for(KIND_EIP712_SECP256K1, env.account, 0xfeed));
    let signature = envelope(1, KIND_EIP712_SECP256K1, payload.span());
    let calls = array![call(env.target, selector!("ping"))];
    assert_eq!(validate_raw(env, calls, signature.span(), 0xfeed, 1), starknet::VALIDATED);
}
