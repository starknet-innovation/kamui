//! The Ed25519 verifier class: the reference vector through garaga, every way an envelope can be
//! malformed, and an account that installs the class and takes a Solana wallet as owner.
//!
//! garaga asserts, rather than returns false, when a hint no longer matches its scalar or point,
//! so a tampered envelope panics inside the class. The account's safe library call turns that
//! into a rejected signature; the tests here see it through `ISignerSafeDispatcher`.
use kamui::core::{IKamuiAccountDispatcher, IKamuiAccountDispatcherTrait};
use kamui::owners::{
    IOwnerKindsDispatcher, IOwnerKindsDispatcherTrait, IOwnersDispatcherTrait,
    IVerifierRegistryDispatcher, IVerifierRegistryDispatcherTrait, new_owner_message_hash,
};
use kamui::pending_ops::TIMELOCK_ADD;
use kamui::signer::ed25519::{ED25519_ORDER, ED25519_PRIME};
use kamui::signer::interface::{
    ISignerDispatcher, ISignerDispatcherTrait, ISignerSafeDispatcher, ISignerSafeDispatcherTrait,
    KIND_ED25519, owner_commitment,
};
use snforge_std::{
    ContractClass, ContractClassTrait, DeclareResultTrait, declare,
    start_cheat_block_timestamp_global, start_cheat_chain_id_global,
};
use starknet::{ClassHash, ContractAddress, SyscallResultTrait};
use super::ed25519_fixture;
use super::test_sessions::{
    Env, IDENTITY, NOW, as_owner, call, deploy_registry, owner_key, owners, recover_onto,
    validate_raw,
};
use super::test_signers::{CHAIN_ID, declare_verifiers, envelope};

//
// Helpers
//

fn declare_ed25519() -> ContractClass {
    *declare("Ed25519Verifier").unwrap_syscall().contract_class()
}

fn deploy(class: ContractClass) -> ContractAddress {
    let (address, _) = class.deploy(@array![]).unwrap_syscall();
    address
}

fn verifier() -> ISignerDispatcher {
    ISignerDispatcher { contract_address: deploy(declare_ed25519()) }
}

fn safe(verifier: ISignerDispatcher) -> ISignerSafeDispatcher {
    ISignerSafeDispatcher { contract_address: verifier.contract_address }
}

/// The class answered `false`, with no panic.
#[feature("safe_dispatcher")]
fn returns_false(
    verifier: ISignerSafeDispatcher, hash: felt252, pubkey: Span<felt252>, signature: Span<felt252>,
) -> bool {
    match verifier.verify(hash, pubkey, signature) {
        Result::Ok(valid) => !valid,
        Result::Err(_) => false,
    }
}

/// The class answered `false` or panicked: a rejected signature either way once the account's
/// safe library call has caught it.
#[feature("safe_dispatcher")]
fn refused(
    verifier: ISignerSafeDispatcher, hash: felt252, pubkey: Span<felt252>, signature: Span<felt252>,
) -> bool {
    match verifier.verify(hash, pubkey, signature) {
        Result::Ok(valid) => !valid,
        Result::Err(_) => true,
    }
}

/// `envelope` with its `s` (felts 2 and 3) replaced.
fn with_s(envelope: @Array<felt252>, s: u256) -> Array<felt252> {
    let mut out = array![*envelope.at(0), *envelope.at(1), s.low.into(), s.high.into()];
    for i in 4..envelope.len() {
        out.append(*envelope.at(i));
    }
    out
}

/// `envelope` with the felt at `at` replaced.
fn with_felt(envelope: @Array<felt252>, at: u32, value: felt252) -> Array<felt252> {
    let mut out = array![];
    for i in 0..envelope.len() {
        out.append(if i == at {
            value
        } else {
            *envelope.at(i)
        });
    }
    out
}

fn fixture_s() -> u256 {
    let envelope = ed25519_fixture::envelope();
    u256 { low: (*envelope.at(2)).try_into().unwrap(), high: (*envelope.at(3)).try_into().unwrap() }
}

/// An envelope with no hints: Ry and s zero, then `msg_len` and `count` copies of `byte`.
fn bare(msg_len: felt252, byte: felt252, count: u32) -> Array<felt252> {
    let mut out = array![0, 0, 0, 0, msg_len];
    for _ in 0..count {
        out.append(byte);
    }
    out
}

/// `test_sessions::setup`, with the account at `ed25519_fixture::ACCOUNT`: the acceptance
/// vector signs that address and the anchor, so the account cannot move.
fn setup_fixed() -> Env {
    start_cheat_chain_id_global(CHAIN_ID);
    start_cheat_block_timestamp_global(NOW);
    deploy_registry();
    let account_class = declare("KamuiAccount").unwrap_syscall().contract_class();
    let mut calldata = array![];
    let aud: ByteArray = "aud";
    aud.serialize(ref calldata);
    calldata.append(IDENTITY);
    let account: ContractAddress = ed25519_fixture::ACCOUNT.try_into().unwrap();
    account_class.deploy_at(@calldata, account).unwrap_syscall();
    recover_onto(account, owner_key());
    let target_class = declare("Target").unwrap_syscall().contract_class();
    let (target, _) = target_class.deploy(@array![]).unwrap_syscall();
    let (other, _) = target_class.deploy(@array![]).unwrap_syscall();
    declare_verifiers();
    Env { account, target, other }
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

/// Proposes the Ed25519 class as the account and executes it once the 48 hours have passed.
fn install_ed25519(env: Env) -> ClassHash {
    let class = declare_ed25519().class_hash;
    as_owner(env);
    let op = registry(env).propose_verifier_class(KIND_ED25519, class);
    start_cheat_block_timestamp_global(NOW + TIMELOCK_ADD);
    registry(env).execute_verifier_class(op, KIND_ED25519, class);
    class
}

//
// The verifier class
//

#[test]
fn ed25519_verifier_accepts_the_reference_vector() {
    let verifier = verifier();
    assert_eq!(verifier.kind(), KIND_ED25519);
    let pubkey = ed25519_fixture::pubkey();
    let envelope = ed25519_fixture::envelope();
    assert!(verifier.validate_pubkey(pubkey.span()));
    assert!(verifier.verify(ed25519_fixture::message_hash(), pubkey.span(), envelope.span()));
    // The other two vectors of the same key.
    assert!(
        verifier
            .verify(
                ed25519_fixture::acceptance_hash(),
                pubkey.span(),
                ed25519_fixture::acceptance_envelope().span(),
            ),
    );
    assert!(
        verifier
            .verify(
                ed25519_fixture::tx_hash(), pubkey.span(), ed25519_fixture::tx_envelope().span(),
            ),
    );
    // Another key, and another hash, do not.
    assert!(
        !verifier
            .verify(
                ed25519_fixture::message_hash(), array![0xdead, 0xbeef].span(), envelope.span()
            ),
    );
    assert!(!verifier.verify(0x1234, pubkey.span(), envelope.span()));
    assert!(!verifier.verify(ed25519_fixture::message_hash() + 1, pubkey.span(), envelope.span()));
    assert!(
        !verifier
            .verify(ed25519_fixture::tx_hash(), pubkey.span(), ed25519_fixture::envelope().span()),
    );
}

#[test]
fn ed25519_verifier_rejects_a_scalar_at_or_above_the_order() {
    let verifier = safe(verifier());
    let hash = ed25519_fixture::message_hash();
    let pubkey = ed25519_fixture::pubkey();
    let envelope = ed25519_fixture::envelope();
    let s = fixture_s();
    assert!(s < ED25519_ORDER);
    // s + L: the same scalar modulo the order, RFC 8032's malleable twin. Refused before garaga.
    assert!(
        returns_false(verifier, hash, pubkey.span(), with_s(@envelope, s + ED25519_ORDER).span()),
    );
    assert!(returns_false(verifier, hash, pubkey.span(), with_s(@envelope, ED25519_ORDER).span()));
    assert!(
        returns_false(
            verifier,
            hash,
            pubkey.span(),
            with_s(@envelope, 0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff)
                .span(),
        ),
    );
    // Any other scalar below the order fails inside garaga, whose hint no longer matches.
    assert!(refused(verifier, hash, pubkey.span(), with_s(@envelope, s + 1).span()));
    assert!(refused(verifier, hash, pubkey.span(), with_s(@envelope, 0).span()));
}

#[test]
fn ed25519_verifier_rejects_a_tampered_envelope() {
    let verifier = safe(verifier());
    let hash = ed25519_fixture::message_hash();
    let pubkey = ed25519_fixture::pubkey();
    let envelope = ed25519_fixture::envelope();
    // A trailing felt.
    let mut trailing = envelope.clone();
    trailing.append(0);
    assert!(returns_false(verifier, hash, pubkey.span(), trailing.span()));
    // The last hint felt missing.
    let mut short = array![];
    for i in 0..envelope.len() - 1 {
        short.append(*envelope.at(i));
    }
    assert!(returns_false(verifier, hash, pubkey.span(), short.span()));
    // One message byte changed: '0' for '5' at the second position.
    assert!(returns_false(verifier, hash, pubkey.span(), with_felt(@envelope, 6, 0x30).span()));
    // Uppercase hex of the same hash is another message.
    assert!(returns_false(verifier, hash, pubkey.span(), with_felt(@envelope, 7, 0x42).span()));
    // The message length claims 32, or 65.
    assert!(returns_false(verifier, hash, pubkey.span(), with_felt(@envelope, 4, 32).span()));
    assert!(returns_false(verifier, hash, pubkey.span(), with_felt(@envelope, 4, 65).span()));
    // A message felt that is not a byte.
    assert!(returns_false(verifier, hash, pubkey.span(), with_felt(@envelope, 5, 0x100).span()));
    // Ry changed by a bit of its low half, a hint felt changed, the sqrt hints swapped: garaga
    // asserts on each.
    assert!(
        refused(verifier, hash, pubkey.span(), with_felt(@envelope, 0, *envelope.at(0) + 1).span()),
    );
    assert!(
        refused(
            verifier, hash, pubkey.span(), with_felt(@envelope, 70, *envelope.at(70) + 1).span(),
        ),
    );
    let n = envelope.len();
    let mut swapped = array![];
    for i in 0..n - 4 {
        swapped.append(*envelope.at(i));
    }
    swapped.append(*envelope.at(n - 2));
    swapped.append(*envelope.at(n - 1));
    swapped.append(*envelope.at(n - 4));
    swapped.append(*envelope.at(n - 3));
    assert!(refused(verifier, hash, pubkey.span(), swapped.span()));
}

#[test]
fn ed25519_verifier_rejects_malformed_shapes() {
    let verifier = safe(verifier());
    let hash: felt252 = 0xdead;
    let pubkey = array![0x11, 0x22];
    // Four felts, no message length; nothing at all.
    assert!(returns_false(verifier, hash, pubkey.span(), array![1, 2, 3, 4].span()));
    assert!(returns_false(verifier, hash, pubkey.span(), array![].span()));
    // Message length 32, or 64 with no bytes after it.
    assert!(returns_false(verifier, hash, pubkey.span(), bare(32, 0, 0).span()));
    assert!(returns_false(verifier, hash, pubkey.span(), bare(64, 0, 0).span()));
    // A one-byte message whose felt is not a byte, and a 64-byte message of 'x'.
    assert!(returns_false(verifier, hash, pubkey.span(), bare(1, 0x100, 1).span()));
    assert!(returns_false(verifier, hash, pubkey.span(), bare(64, 0x78, 64).span()));
    // The right 64 bytes for hash 0 with no hints behind them, and with 200 felts of noise.
    assert!(returns_false(verifier, 0, pubkey.span(), bare(64, 0x30, 64).span()));
    let mut noisy = bare(64, 0x30, 64);
    for _ in 0..200_u32 {
        noisy.append(0xaa);
    }
    assert!(returns_false(verifier, 0, pubkey.span(), noisy.span()));
    // A message length that is not a u32, and Ry or s halves that are not u128.
    let too_big: felt252 = 0x100000000000000000000000000000000;
    let hash0 = bare(64, 0x30, 64);
    assert!(returns_false(verifier, 0, pubkey.span(), with_felt(@hash0, 4, too_big).span()));
    assert!(returns_false(verifier, 0, pubkey.span(), with_felt(@hash0, 1, too_big).span()));
    assert!(returns_false(verifier, 0, pubkey.span(), with_felt(@hash0, 2, too_big).span()));
    // Pubkeys of the wrong shape, with the good envelope.
    let envelope = ed25519_fixture::envelope();
    let good_hash = ed25519_fixture::message_hash();
    assert!(returns_false(verifier, good_hash, array![].span(), envelope.span()));
    assert!(returns_false(verifier, good_hash, array![1, 2, 3].span(), envelope.span()));
    assert!(returns_false(verifier, good_hash, array![too_big, 0].span(), envelope.span()));
}

#[test]
fn ed25519_verifier_validates_pubkey_shape_and_range() {
    let verifier = verifier();
    assert!(verifier.validate_pubkey(ed25519_fixture::pubkey().span()));
    // Any two halves in range pass: the curve is only checked at verify time.
    assert!(verifier.validate_pubkey(array![0xaaaa, 0xbbbb].span()));
    assert!(verifier.validate_pubkey(array![0, 0].span()));
    // The field prime, with and without the sign bit, and anything above.
    let p_low: felt252 = ED25519_PRIME.low.into();
    let p_high: felt252 = ED25519_PRIME.high.into();
    assert!(!verifier.validate_pubkey(array![p_low, p_high].span()));
    assert!(verifier.validate_pubkey(array![p_low - 1, p_high].span()));
    let signed: felt252 = (ED25519_PRIME.high + 0x80000000000000000000000000000000).into();
    assert!(!verifier.validate_pubkey(array![p_low, signed].span()));
    assert!(verifier.validate_pubkey(array![p_low - 1, signed].span()));
    // Wrong lengths and halves that do not fit in u128.
    assert!(!verifier.validate_pubkey(array![].span()));
    assert!(!verifier.validate_pubkey(array![1].span()));
    assert!(!verifier.validate_pubkey(array![1, 2, 3].span()));
    assert!(!verifier.validate_pubkey(array![0x100000000000000000000000000000000, 0].span()));
    assert!(!verifier.validate_pubkey(array![0, 0x100000000000000000000000000000000].span()));
}

//
// The account
//

#[test]
fn an_owner_installs_the_ed25519_class_and_a_solana_wallet_signs_transactions() {
    let env = setup_fixed();
    let class = install_ed25519(env);
    assert_eq!(kinds(env).get_verifier_class(KIND_ED25519), class);

    // The wallet accepts ownership by signing the account and its anchor. The fixture was made
    // for this exact hash; if the anchor recipe changes, regenerate it (see the fixture header).
    let acceptance_hash = new_owner_message_hash(
        env.account, owners(env.account).get_owners_anchor(),
    );
    assert_eq!(acceptance_hash, ed25519_fixture::acceptance_hash());
    let pubkey = ed25519_fixture::pubkey();
    as_owner(env);
    kinds(env)
        .add_owner_of_kind(KIND_ED25519, pubkey.clone(), ed25519_fixture::acceptance_envelope());
    let commitment = owner_commitment(KIND_ED25519, pubkey.span());
    assert!(owners(env.account).is_owner(commitment));
    let (kind, stored) = kinds(env).get_owner_at(1);
    assert_eq!(kind, KIND_ED25519);
    assert_eq!(stored, pubkey);

    // A self-paid transaction.
    let tx_hash = ed25519_fixture::tx_hash();
    let signature = envelope(1, KIND_ED25519, ed25519_fixture::tx_envelope().span());
    assert_eq!(
        validate_raw(
            env, array![call(env.target, selector!("ping"))], signature.span(), tx_hash, 1,
        ),
        starknet::VALIDATED,
    );
    // The same signature as an off-chain message, and not for another hash or slot.
    assert_eq!(account(env).is_valid_signature(tx_hash, signature.clone()), starknet::VALIDATED);
    assert_eq!(account(env).is_valid_signature(tx_hash + 1, signature.clone()), 0);
    let wrong_slot = envelope(0, KIND_ED25519, ed25519_fixture::tx_envelope().span());
    assert_eq!(account(env).is_valid_signature(tx_hash, wrong_slot), 0);
    // A tampered hint panics inside garaga; the account reports an invalid signature.
    let tampered = ed25519_fixture::tx_envelope();
    let tampered = with_felt(@tampered, 70, *tampered.at(70) + 1);
    let signature = envelope(1, KIND_ED25519, tampered.span());
    assert_eq!(account(env).is_valid_signature(tx_hash, signature), 0);
}

#[test]
#[should_panic(expected: 'Owners: invalid signature')]
fn a_solana_wallet_must_accept_ownership_with_its_own_signature() {
    let env = setup_fixed();
    install_ed25519(env);
    as_owner(env);
    // The reference vector signs another hash.
    kinds(env)
        .add_owner_of_kind(KIND_ED25519, ed25519_fixture::pubkey(), ed25519_fixture::envelope());
}

#[test]
#[should_panic(expected: 'Owners: invalid pubkey')]
fn an_out_of_range_ed25519_key_is_refused_at_registration() {
    let env = setup_fixed();
    install_ed25519(env);
    as_owner(env);
    kinds(env)
        .add_owner_of_kind(
            KIND_ED25519,
            array![ED25519_PRIME.low.into(), ED25519_PRIME.high.into()],
            ed25519_fixture::acceptance_envelope(),
        );
}
