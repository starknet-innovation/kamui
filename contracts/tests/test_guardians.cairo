//! The timelocked verifier registry, what a malicious verifier class could do, and guardians
//! with an N-of-M threshold who recover a lost account.
use core::num::traits::Zero;
use kamui::guardians::{
    FINALIZE_WINDOW, GuardianApproval, IGuardiansDispatcher, IGuardiansDispatcherTrait,
    MIN_INITIATION_INTERVAL, RECOVERY_DELAY, recovery_approval_hash,
};
use kamui::owners::{
    IOwnerKindsDispatcher, IOwnerKindsDispatcherTrait, IOwnersDispatcherTrait,
    IVerifierRegistryDispatcher, IVerifierRegistryDispatcherTrait, IVerifierRegistrySafeDispatcher,
    IVerifierRegistrySafeDispatcherTrait, OWNER_ENVELOPE_TAG, new_owner_message_hash,
};
use kamui::pending_ops::{
    IPendingOpsDispatcher, IPendingOpsDispatcherTrait, OP_EXPIRY, TIMELOCK_ADD, TIMELOCK_REMOVE,
};
use kamui::session::interface::{ISessionKeyManagerDispatcher, ISessionKeyManagerDispatcherTrait};
use kamui::signer::interface::{KIND_STARK, KIND_STARK_SNIP12, KIND_WEBAUTHN_P256, owner_commitment};
use kamui::signer::snip12::approval_hash;
use snforge_std::signature::stark_curve::{StarkCurveKeyPairImpl, StarkCurveSignerImpl};
use snforge_std::signature::{KeyPair, KeyPairTrait, SignerTrait};
use snforge_std::{
    DeclareResultTrait, declare, start_cheat_block_timestamp_global, start_cheat_caller_address,
    start_cheat_chain_id_global,
};
use starknet::account::Call;
use starknet::{ClassHash, SyscallResultTrait};
use super::snip12_fixture;
use super::test_sessions::{
    Env, FEE_CAP, NOW, add_session, as_owner, call, default_fees, new_owner_signature, owner_key,
    owners, session_key, session_signature, setup, validate_raw, validate_session,
};

/// Ten days of session: the recovery tests move the clock by weeks.
const LONG_SESSION: u64 = 864_000;

fn add_long_session(env: Env) -> u64 {
    let valid_until = block_timestamp() + LONG_SESSION;
    as_owner(env);
    ISessionKeyManagerDispatcher { contract_address: env.account }
        .add_or_update_session_key(
            session_key().public_key, valid_until, 5, FEE_CAP, array![selector!("ping")],
        );
    valid_until
}

fn validate_long_session(env: Env, nonce: felt252, valid_until: u64) -> felt252 {
    let tx_hash = 0xabc000 + nonce;
    let signature = session_signature(session_key(), tx_hash, valid_until.into());
    validate_raw(env, array![call(env.target, selector!("ping"))], signature, tx_hash, nonce)
}
use super::test_signers::{
    CHAIN_ID, add_passkey, declare_verifiers, passkey, passkey_payload, passkey_pubkey,
};

const BRAMBLE_ADDRESS: felt252 = 0xb4a3b1e;

fn registry(env: Env) -> IVerifierRegistryDispatcher {
    IVerifierRegistryDispatcher { contract_address: env.account }
}

fn guardians(env: Env) -> IGuardiansDispatcher {
    IGuardiansDispatcher { contract_address: env.account }
}

fn kinds(env: Env) -> IOwnerKindsDispatcher {
    IOwnerKindsDispatcher { contract_address: env.account }
}

fn ops(env: Env) -> IPendingOpsDispatcher {
    IPendingOpsDispatcher { contract_address: env.account }
}

fn setup_guardians() -> Env {
    start_cheat_chain_id_global(CHAIN_ID);
    let env = setup();
    declare_verifiers();
    env
}

fn declare_class(name: ByteArray) -> ClassHash {
    *declare(name).unwrap_syscall().contract_class().class_hash
}

/// Moves the clock forward from wherever it is.
fn warp(seconds: u64) {
    start_cheat_block_timestamp_global(block_timestamp() + seconds);
}

/// Proposes and, after the timelock, executes a verifier class for `kind`.
fn install_verifier(env: Env, kind: felt252, class: ClassHash) {
    as_owner(env);
    let op = registry(env).propose_verifier_class(kind, class);
    warp(TIMELOCK_ADD);
    registry(env).execute_verifier_class(op, kind, class);
}

fn g1() -> KeyPair<felt252, felt252> {
    KeyPairTrait::from_secret_key(0x6001)
}

fn g2() -> KeyPair<felt252, felt252> {
    KeyPairTrait::from_secret_key(0x6002)
}

fn new_device() -> KeyPair<felt252, felt252> {
    KeyPairTrait::from_secret_key(0x7001)
}

/// Proposes and executes adding a STARK guardian.
fn add_stark_guardian(env: Env, key: KeyPair<felt252, felt252>, weight: u8) -> u32 {
    as_owner(env);
    let op = guardians(env).propose_add_guardian(KIND_STARK, array![key.public_key], weight);
    warp(TIMELOCK_ADD);
    guardians(env).execute_add_guardian(op, KIND_STARK, array![key.public_key], weight);
    guardians(env).get_guardian_count() - 1
}

fn set_threshold(env: Env, threshold: u8) {
    as_owner(env);
    let op = guardians(env).propose_guardian_threshold(threshold);
    warp(TIMELOCK_ADD);
    guardians(env).execute_guardian_threshold(op, threshold);
}

fn expiry() -> u64 {
    starknet::get_block_timestamp() + 3_600
}

fn stark_approval(
    env: Env, guardian_id: u32, key: KeyPair<felt252, felt252>, new_key: felt252, expires_at: u64,
) -> GuardianApproval {
    let hash = guardians(env).guardian_recovery_hash(KIND_STARK, array![new_key], expires_at);
    let (r, s) = key.sign(hash).unwrap();
    GuardianApproval { guardian_id, signature: array![r, s] }
}

/// Two STARK guardians, threshold 2, a session, and a recovery initiated for `new_device`.
/// Returns the initiation time, the new key and the session's `valid_until`.
fn initiated(env: Env) -> (u64, felt252, u64) {
    add_stark_guardian(env, g1(), 1);
    add_stark_guardian(env, g2(), 1);
    set_threshold(env, 2);
    default_fees(env);
    let valid_until = add_long_session(env);
    let new_key = new_device().public_key;
    let expires_at = expiry();
    let approvals = array![
        stark_approval(env, 0, g1(), new_key, expires_at),
        stark_approval(env, 1, g2(), new_key, expires_at),
    ];
    start_cheat_caller_address(env.account, 'relayer'.try_into().unwrap());
    guardians(env).initiate_guardian_recovery(KIND_STARK, array![new_key], expires_at, approvals);
    (starknet::get_block_timestamp(), new_key, valid_until)
}

fn block_timestamp() -> u64 {
    starknet::get_block_timestamp()
}

//
// Registry
//

#[test]
fn a_verifier_class_is_added_after_two_days_and_then_accepts_owners() {
    let env = setup_guardians();
    let mock = declare_class("MockVerifier");
    as_owner(env);
    let op = registry(env).propose_verifier_class('MOCK', mock);
    let record = ops(env).get_pending_op(op);
    assert_eq!(record.kind, 'ADD_VERIFIER');
    assert_eq!(record.valid_after, NOW + TIMELOCK_ADD);
    assert_eq!(record.expires_at, NOW + TIMELOCK_ADD + OP_EXPIRY);
    assert!(kinds(env).get_verifier_class('MOCK').is_zero());

    warp(TIMELOCK_ADD);
    registry(env).execute_verifier_class(op, 'MOCK', mock);
    assert_eq!(kinds(env).get_verifier_class('MOCK'), mock);
    assert!(ops(env).get_pending_op(op).executed);

    // An owner of the new kind: pubkey [k], acceptance [hash + k].
    let k = 0x4242;
    let message = new_owner_message_hash(env.account, owners(env.account).get_owners_anchor());
    as_owner(env);
    kinds(env).add_owner_of_kind('MOCK', array![k], array![message + k, 7]);
    let commitment = owner_commitment('MOCK', array![k].span());
    assert!(owners(env.account).is_owner(commitment));
    // And it signs a transaction through the envelope.
    let tx_hash = 0x9999;
    let signature = array![OWNER_ENVELOPE_TAG, 1, 'MOCK', tx_hash + k, 7];
    assert_eq!(
        validate_raw(
            env, array![call(env.target, selector!("ping"))], signature.span(), tx_hash, 1,
        ),
        starknet::VALIDATED,
    );
}

#[test]
#[should_panic(expected: 'Ops: timelock not met')]
fn executing_a_registry_op_a_second_early_panics() {
    let env = setup_guardians();
    let mock = declare_class("MockVerifier");
    as_owner(env);
    let op = registry(env).propose_verifier_class('MOCK', mock);
    warp(TIMELOCK_ADD - 1);
    registry(env).execute_verifier_class(op, 'MOCK', mock);
}

#[test]
#[should_panic(expected: 'Ops: expired')]
fn an_expired_registry_op_cannot_execute() {
    let env = setup_guardians();
    let mock = declare_class("MockVerifier");
    as_owner(env);
    let op = registry(env).propose_verifier_class('MOCK', mock);
    warp(TIMELOCK_ADD + OP_EXPIRY + 1);
    registry(env).execute_verifier_class(op, 'MOCK', mock);
}

#[test]
#[should_panic(expected: 'Ops: cancelled')]
fn a_cancelled_registry_op_cannot_execute() {
    let env = setup_guardians();
    let mock = declare_class("MockVerifier");
    as_owner(env);
    let op = registry(env).propose_verifier_class('MOCK', mock);
    as_owner(env);
    registry(env).cancel_registry_op(op);
    warp(TIMELOCK_ADD);
    registry(env).execute_verifier_class(op, 'MOCK', mock);
}

#[test]
#[should_panic(expected: 'Ops: already pending')]
fn the_same_registry_change_is_not_pending_twice() {
    let env = setup_guardians();
    let mock = declare_class("MockVerifier");
    as_owner(env);
    registry(env).propose_verifier_class('MOCK', mock);
    as_owner(env);
    registry(env).propose_verifier_class('MOCK', mock);
}

#[test]
#[should_panic(expected: 'Owners: not a verifier')]
fn a_class_that_does_not_claim_the_kind_is_refused_at_execution() {
    let env = setup_guardians();
    let evil = declare_class("EvilTrueVerifier");
    as_owner(env);
    let op = registry(env).propose_verifier_class('MOCK', evil);
    warp(TIMELOCK_ADD);
    registry(env).execute_verifier_class(op, 'MOCK', evil);
}

#[test]
#[should_panic(expected: 'Owners: kind has a class')]
fn a_kind_with_a_class_cannot_get_another_until_it_is_removed() {
    let env = setup_guardians();
    let mock = declare_class("MockVerifier");
    as_owner(env);
    registry(env).propose_verifier_class(KIND_WEBAUTHN_P256, mock);
}

#[test]
#[should_panic(expected: 'Owners: kind in use')]
fn a_kind_an_owner_uses_cannot_be_removed() {
    let env = setup_guardians();
    add_passkey(env);
    as_owner(env);
    registry(env).propose_remove_verifier_class(KIND_WEBAUTHN_P256);
}

#[test]
#[should_panic(expected: 'Owners: kind in use')]
fn a_kind_a_guardian_uses_cannot_be_removed() {
    let env = setup_guardians();
    // A passkey guardian.
    let pubkey = passkey_pubkey(passkey());
    as_owner(env);
    let op = guardians(env).propose_add_guardian(KIND_WEBAUTHN_P256, pubkey.clone(), 1);
    warp(TIMELOCK_ADD);
    guardians(env).execute_add_guardian(op, KIND_WEBAUTHN_P256, pubkey, 1);
    as_owner(env);
    registry(env).propose_remove_verifier_class(KIND_WEBAUTHN_P256);
}

#[test]
#[should_panic(expected: 'Owners: STARK is fixed')]
fn the_stark_kind_cannot_be_removed() {
    let env = setup_guardians();
    as_owner(env);
    registry(env).propose_remove_verifier_class(KIND_STARK);
}

#[test]
fn a_removed_kind_refuses_new_owners() {
    let env = setup_guardians();
    as_owner(env);
    let op = registry(env).propose_remove_verifier_class(KIND_STARK_SNIP12);
    warp(TIMELOCK_REMOVE);
    registry(env).execute_remove_verifier_class(op, KIND_STARK_SNIP12);
    assert!(kinds(env).get_verifier_class(KIND_STARK_SNIP12).is_zero());
}

#[test]
#[should_panic(expected: 'Account: unauthorized')]
fn only_the_account_proposes_registry_changes() {
    let env = setup_guardians();
    registry(env).propose_verifier_class('MOCK', declare_class("MockVerifier"));
}

//
// What a verifier class could do
//

#[test]
#[should_panic(expected: 'Owners: invalid pubkey')]
fn a_verifier_that_calls_back_into_the_account_is_stopped_by_the_flag() {
    let env = setup_guardians();
    install_verifier(env, 'EVIL', declare_class("EvilReenterVerifier"));
    // `validate_pubkey` tries `revoke_all_sessions` on the account from inside the verifier.
    // The flag makes that call fail, so the verifier reports false and the add is refused.
    as_owner(env);
    kinds(env).add_owner_of_kind('EVIL', array![1], array![]);
}

#[test]
#[should_panic(expected: 'Owners: invalid pubkey')]
fn a_panicking_verifier_is_an_invalid_answer_not_a_raw_revert() {
    let env = setup_guardians();
    install_verifier(env, 'EVIL', declare_class("EvilPanicVerifier"));
    as_owner(env);
    kinds(env).add_owner_of_kind('EVIL', array![1], array![]);
}

#[test]
fn a_verifier_that_always_says_yes_shows_what_a_registry_entry_trusts() {
    let env = setup_guardians();
    install_verifier(env, 'EVIL', declare_class("EvilTrueVerifier"));
    as_owner(env);
    kinds(env).add_owner_of_kind('EVIL', array![1], array![]);
    // Any payload now validates for that slot.
    let signature = array![OWNER_ENVELOPE_TAG, 1, 'EVIL', 0, 0];
    assert_eq!(
        validate_raw(env, array![call(env.target, selector!("ping"))], signature.span(), 0x1, 1),
        starknet::VALIDATED,
    );
}

#[test]
fn a_storage_writing_verifier_shows_why_the_registry_is_timelocked() {
    let env = setup_guardians();
    install_verifier(env, 'EVIL', declare_class("EvilWriteVerifier"));
    assert_eq!(owners(env.account).get_owners(), array![owner_key().public_key]);
    as_owner(env);
    kinds(env).add_owner_of_kind('EVIL', array![1], array![]);
    // The library call ran in the account's storage and replaced the first owner key.
    assert!(owners(env.account).is_owner(0xdead));
    assert!(!owners(env.account).is_owner(owner_key().public_key));
}

#[test]
fn a_class_that_clears_the_flag_reenters_the_account() {
    let env = setup_guardians();
    install_verifier(env, 'EVIL', declare_class("EvilFlagVerifier"));
    // `validate_pubkey` writes `Owners_inside_verifier = false` through a raw storage write,
    // then calls `revoke_all_sessions` on the account. The flag is gone, so the call succeeds,
    // the class answers true and the add goes through. Compare with the EvilReenterVerifier
    // test above: the flag stops an honest class that reenters by mistake, not a malicious one.
    as_owner(env);
    kinds(env).add_owner_of_kind('EVIL', array![1], array![]);
    assert!(owners(env.account).is_owner(owner_commitment('EVIL', array![1].span())));
}

#[test]
#[feature("safe_dispatcher")]
fn a_proposed_class_runs_only_when_the_account_executes_the_proposal() {
    let env = setup_guardians();
    let evil = declare_class("EvilWriteVerifier");
    as_owner(env);
    let op = registry(env).propose_verifier_class('EVIL', evil);
    warp(TIMELOCK_ADD);
    // A stranger cannot execute the matured proposal, so the class's `kind()` never runs on
    // their call and the account is untouched.
    start_cheat_caller_address(env.account, 'anyone'.try_into().unwrap());
    let safe = IVerifierRegistrySafeDispatcher { contract_address: env.account };
    match safe.execute_verifier_class(op, 'EVIL', evil) {
        Ok(_) => panic!("a stranger executed the proposal"),
        Err(e) => assert!(*e.at(0) == 'Account: unauthorized'),
    }
    assert!(kinds(env).get_verifier_class('EVIL').is_zero());
    assert!(!ops(env).get_pending_op(op).executed);
    assert_eq!(owners(env.account).get_owners(), array![owner_key().public_key]);
    // The account executes it.
    as_owner(env);
    registry(env).execute_verifier_class(op, 'EVIL', evil);
    assert_eq!(kinds(env).get_verifier_class('EVIL'), evil);
}

#[test]
#[should_panic(expected: 'Account: unauthorized')]
fn a_matured_registry_removal_is_executed_only_by_the_account() {
    let env = setup_guardians();
    install_verifier(env, 'MOCK', declare_class("MockVerifier"));
    as_owner(env);
    let op = registry(env).propose_remove_verifier_class('MOCK');
    warp(TIMELOCK_REMOVE);
    start_cheat_caller_address(env.account, 'anyone'.try_into().unwrap());
    registry(env).execute_remove_verifier_class(op, 'MOCK');
}

//
// Guardians
//

#[test]
fn a_guardian_is_added_after_two_days_and_sets_the_first_threshold() {
    let env = setup_guardians();
    assert_eq!(guardians(env).get_guardian_count(), 0);
    assert_eq!(guardians(env).get_guardian_threshold(), 0);
    let id = add_stark_guardian(env, g1(), 2);
    assert_eq!(id, 0);
    let (kind, pubkey, weight) = guardians(env).get_guardian(0);
    assert_eq!(kind, KIND_STARK);
    assert_eq!(pubkey, array![g1().public_key]);
    assert_eq!(weight, 2);
    assert_eq!(guardians(env).get_guardian_threshold(), 2);
    assert_eq!(guardians(env).get_guardians_version(), 1);
    add_stark_guardian(env, g2(), 1);
    assert_eq!(guardians(env).get_guardian_count(), 2);
    assert_eq!(guardians(env).get_guardian_threshold(), 2);
    assert_eq!(guardians(env).get_guardians_version(), 2);
}

#[test]
#[should_panic(expected: 'Guardians: is an owner')]
fn an_owner_cannot_be_a_guardian() {
    let env = setup_guardians();
    as_owner(env);
    guardians(env).propose_add_guardian(KIND_STARK, array![owner_key().public_key], 1);
}

#[test]
#[should_panic(expected: 'Guardians: threshold too high')]
fn the_threshold_cannot_exceed_the_total_weight() {
    let env = setup_guardians();
    add_stark_guardian(env, g1(), 1);
    as_owner(env);
    guardians(env).propose_guardian_threshold(2);
}

#[test]
fn removing_guardians_keeps_the_threshold_reachable() {
    let env = setup_guardians();
    add_stark_guardian(env, g1(), 1);
    add_stark_guardian(env, g2(), 1);
    set_threshold(env, 2);
    as_owner(env);
    let op = guardians(env).propose_remove_guardian(1);
    warp(TIMELOCK_REMOVE);
    guardians(env).execute_remove_guardian(op, 1);
    assert_eq!(guardians(env).get_guardian_count(), 1);
    assert_eq!(guardians(env).get_guardian_threshold(), 1);
    as_owner(env);
    let op = guardians(env).propose_remove_guardian(0);
    warp(TIMELOCK_REMOVE);
    guardians(env).execute_remove_guardian(op, 0);
    assert_eq!(guardians(env).get_guardian_count(), 0);
    assert_eq!(guardians(env).get_guardian_threshold(), 0);
}

#[test]
fn two_guardians_reach_the_threshold_and_recover_a_lost_account() {
    let env = setup_guardians();
    let (t0, new_key, valid_until) = initiated(env);
    let pending = guardians(env).get_pending_guardian_recovery();
    assert!(pending.active);
    assert_eq!(pending.ready_at, t0 + RECOVERY_DELAY);
    assert_eq!(pending.new_commitment, owner_commitment(KIND_STARK, array![new_key].span()));
    assert_eq!(guardians(env).get_recovery_nonce(), 1);
    // The session still works while the recovery waits.
    assert_eq!(validate_long_session(env, 1, valid_until), starknet::VALIDATED);

    start_cheat_block_timestamp_global(t0 + RECOVERY_DELAY);
    start_cheat_caller_address(env.account, 'anyone'.try_into().unwrap());
    guardians(env).finalize_guardian_recovery(KIND_STARK, array![new_key]);
    assert!(owners(env.account).is_owner(new_key));
    assert!(owners(env.account).is_owner(owner_key().public_key));
    assert!(!guardians(env).get_pending_guardian_recovery().active);
    assert_eq!(guardians(env).get_recovery_nonce(), 2);
    // Every session died with the owner change.
    assert_eq!(validate_long_session(env, 2, valid_until), 0);
}

#[test]
#[should_panic(expected: 'Guardians: not ready')]
fn a_recovery_cannot_be_finalized_early() {
    let env = setup_guardians();
    let (t0, new_key, _) = initiated(env);
    start_cheat_block_timestamp_global(t0 + RECOVERY_DELAY - 1);
    guardians(env).finalize_guardian_recovery(KIND_STARK, array![new_key]);
}

#[test]
#[should_panic(expected: 'Guardians: window closed')]
fn a_recovery_expires_after_its_window() {
    let env = setup_guardians();
    let (t0, new_key, _) = initiated(env);
    start_cheat_block_timestamp_global(t0 + RECOVERY_DELAY + FINALIZE_WINDOW + 1);
    guardians(env).finalize_guardian_recovery(KIND_STARK, array![new_key]);
}

#[test]
fn an_expired_recovery_is_cleared_by_anyone() {
    let env = setup_guardians();
    let (t0, _, _) = initiated(env);
    start_cheat_block_timestamp_global(t0 + RECOVERY_DELAY + FINALIZE_WINDOW + 1);
    start_cheat_caller_address(env.account, 'anyone'.try_into().unwrap());
    guardians(env).clear_expired_guardian_recovery();
    assert!(!guardians(env).get_pending_guardian_recovery().active);
}

#[test]
#[should_panic(expected: 'Guardians: wrong new owner')]
fn finalizing_with_another_key_panics() {
    let env = setup_guardians();
    let (t0, _, _) = initiated(env);
    start_cheat_block_timestamp_global(t0 + RECOVERY_DELAY);
    guardians(env).finalize_guardian_recovery(KIND_STARK, array![0x1234]);
}

#[test]
#[should_panic(expected: 'Guardians: below threshold')]
fn one_guardian_below_the_threshold_cannot_initiate() {
    let env = setup_guardians();
    add_stark_guardian(env, g1(), 1);
    add_stark_guardian(env, g2(), 1);
    set_threshold(env, 2);
    let new_key = new_device().public_key;
    let expires_at = expiry();
    let approvals = array![stark_approval(env, 0, g1(), new_key, expires_at)];
    guardians(env).initiate_guardian_recovery(KIND_STARK, array![new_key], expires_at, approvals);
}

#[test]
#[should_panic(expected: 'Guardians: duplicate approval')]
fn the_same_guardian_does_not_count_twice() {
    let env = setup_guardians();
    add_stark_guardian(env, g1(), 1);
    add_stark_guardian(env, g2(), 1);
    set_threshold(env, 2);
    let new_key = new_device().public_key;
    let expires_at = expiry();
    let approvals = array![
        stark_approval(env, 0, g1(), new_key, expires_at),
        stark_approval(env, 0, g1(), new_key, expires_at),
    ];
    guardians(env).initiate_guardian_recovery(KIND_STARK, array![new_key], expires_at, approvals);
}

#[test]
#[should_panic(expected: 'Guardians: bad approval')]
fn an_approval_by_the_wrong_key_is_refused() {
    let env = setup_guardians();
    add_stark_guardian(env, g1(), 1);
    let new_key = new_device().public_key;
    let expires_at = expiry();
    // g2 signs but claims to be guardian 0.
    let approvals = array![stark_approval(env, 0, g2(), new_key, expires_at)];
    guardians(env).initiate_guardian_recovery(KIND_STARK, array![new_key], expires_at, approvals);
}

#[test]
#[should_panic(expected: 'Guardians: no guardians')]
fn with_no_guardians_nobody_can_initiate() {
    let env = setup_guardians();
    guardians(env)
        .initiate_guardian_recovery(
            KIND_STARK, array![new_device().public_key], expiry(), array![],
        );
}

#[test]
fn an_owner_cancels_a_pending_recovery_at_once() {
    let env = setup_guardians();
    let _ = initiated(env);
    as_owner(env);
    guardians(env).cancel_guardian_recovery();
    assert!(!guardians(env).get_pending_guardian_recovery().active);
    assert_eq!(guardians(env).get_recovery_nonce(), 2);
}

#[test]
fn an_owner_change_cancels_a_pending_recovery() {
    let env = setup_guardians();
    let _ = initiated(env);
    add_passkey(env);
    assert!(!guardians(env).get_pending_guardian_recovery().active);
}

#[test]
#[should_panic(expected: 'Guardians: bad approval')]
fn a_guardian_change_cancels_a_pending_recovery_and_kills_its_approvals() {
    let env = setup_guardians();
    let (_, new_key, _) = initiated(env);
    // Approvals signed for the pending recovery, kept by an attacker.
    let expires_at = block_timestamp() + 3_000;
    let replay = array![
        stark_approval(env, 0, g1(), new_key, expires_at),
        stark_approval(env, 1, g2(), new_key, expires_at),
    ];
    // The owner removes a guardian: the recovery is cancelled, version and nonce move.
    as_owner(env);
    let op = guardians(env).propose_remove_guardian(1);
    start_cheat_block_timestamp_global(block_timestamp() + TIMELOCK_REMOVE);
    guardians(env).execute_remove_guardian(op, 1);
    assert!(!guardians(env).get_pending_guardian_recovery().active);
    // Twelve hours later the replay is attempted: refused, the hash it signed is gone.
    start_cheat_block_timestamp_global(block_timestamp() + MIN_INITIATION_INTERVAL);
    let expires_at = block_timestamp() + 3_000;
    let mut late = array![];
    for a in replay {
        late.append(GuardianApproval { guardian_id: a.guardian_id, signature: a.signature });
    }
    guardians(env).initiate_guardian_recovery(KIND_STARK, array![new_key], expires_at, late);
}

#[test]
#[should_panic(expected: 'Guardians: recovery pending')]
fn a_second_recovery_cannot_start_while_one_is_pending() {
    let env = setup_guardians();
    let (_, new_key, _) = initiated(env);
    let expires_at = expiry();
    let approvals = array![
        stark_approval(env, 0, g1(), new_key, expires_at),
        stark_approval(env, 1, g2(), new_key, expires_at),
    ];
    guardians(env).initiate_guardian_recovery(KIND_STARK, array![new_key], expires_at, approvals);
}

#[test]
#[should_panic(expected: 'Guardians: too soon')]
fn a_cancelled_recovery_cannot_be_restarted_within_twelve_hours() {
    let env = setup_guardians();
    let (_, new_key, _) = initiated(env);
    as_owner(env);
    guardians(env).cancel_guardian_recovery();
    start_cheat_block_timestamp_global(block_timestamp() + MIN_INITIATION_INTERVAL - 1);
    let expires_at = expiry();
    let approvals = array![
        stark_approval(env, 0, g1(), new_key, expires_at),
        stark_approval(env, 1, g2(), new_key, expires_at),
    ];
    start_cheat_caller_address(env.account, 'relayer'.try_into().unwrap());
    guardians(env).initiate_guardian_recovery(KIND_STARK, array![new_key], expires_at, approvals);
}

#[test]
#[should_panic(expected: 'Guardians: expiry too far')]
fn an_approval_may_not_live_longer_than_a_day() {
    let env = setup_guardians();
    add_stark_guardian(env, g1(), 1);
    let new_key = new_device().public_key;
    let expires_at = block_timestamp() + 86_401;
    let approvals = array![stark_approval(env, 0, g1(), new_key, expires_at)];
    guardians(env).initiate_guardian_recovery(KIND_STARK, array![new_key], expires_at, approvals);
}

#[test]
#[should_panic(expected: 'Guardians: approval expired')]
fn an_expired_approval_is_refused() {
    let env = setup_guardians();
    add_stark_guardian(env, g1(), 1);
    let new_key = new_device().public_key;
    let expires_at = block_timestamp();
    let approvals = array![stark_approval(env, 0, g1(), new_key, expires_at)];
    guardians(env).initiate_guardian_recovery(KIND_STARK, array![new_key], expires_at, approvals);
}

#[test]
#[should_panic(expected: 'Guardians: new owner taken')]
fn the_new_owner_cannot_already_be_an_owner() {
    let env = setup_guardians();
    add_stark_guardian(env, g1(), 1);
    let expires_at = expiry();
    let approvals = array![stark_approval(env, 0, g1(), owner_key().public_key, expires_at)];
    guardians(env)
        .initiate_guardian_recovery(
            KIND_STARK, array![owner_key().public_key], expires_at, approvals,
        );
}

#[test]
fn a_recovery_on_a_full_set_replaces_the_oldest_key() {
    let env = setup_guardians();
    add_stark_guardian(env, g1(), 1);
    // Fill the five slots.
    for seed in array![0x8001, 0x8002, 0x8003, 0x8004] {
        let key: KeyPair<felt252, felt252> = KeyPairTrait::from_secret_key(seed);
        let anchor = owners(env.account).get_owners_anchor();
        let (r, s) = key.sign(new_owner_message_hash(env.account, anchor)).unwrap();
        as_owner(env);
        owners(env.account).add_owner(key.public_key, array![r, s].span());
    }
    assert_eq!(owners(env.account).get_owners().len(), 5);
    let new_key = new_device().public_key;
    let expires_at = expiry();
    let approvals = array![stark_approval(env, 0, g1(), new_key, expires_at)];
    start_cheat_caller_address(env.account, 'relayer'.try_into().unwrap());
    guardians(env).initiate_guardian_recovery(KIND_STARK, array![new_key], expires_at, approvals);
    start_cheat_block_timestamp_global(block_timestamp() + RECOVERY_DELAY);
    guardians(env).finalize_guardian_recovery(KIND_STARK, array![new_key]);
    let after = owners(env.account).get_owners();
    assert_eq!(after.len(), 5);
    assert!(owners(env.account).is_owner(new_key));
    // The oldest key, the one the account was recovered onto at setup, is gone.
    assert!(!owners(env.account).is_owner(owner_key().public_key));
}

#[test]
fn a_passkey_and_a_starknet_wallet_can_be_guardians() {
    let env = setup_guardians();
    // Passkey guardian, weight 1.
    let key = passkey();
    let pubkey = passkey_pubkey(key);
    as_owner(env);
    let op = guardians(env).propose_add_guardian(KIND_WEBAUTHN_P256, pubkey.clone(), 1);
    warp(TIMELOCK_ADD);
    guardians(env).execute_add_guardian(op, KIND_WEBAUTHN_P256, pubkey, 1);
    // Bramble guardian, weight 1.
    let bramble: KeyPair<felt252, felt252> = KeyPairTrait::from_secret_key(0xb4a3);
    let bramble_pubkey = array![bramble.public_key, BRAMBLE_ADDRESS];
    as_owner(env);
    let op = guardians(env).propose_add_guardian(KIND_STARK_SNIP12, bramble_pubkey.clone(), 1);
    warp(2 * TIMELOCK_ADD);
    guardians(env).execute_add_guardian(op, KIND_STARK_SNIP12, bramble_pubkey, 1);
    set_threshold(env, 2);

    let new_key = new_device().public_key;
    let expires_at = expiry();
    let hash = guardians(env).guardian_recovery_hash(KIND_STARK, array![new_key], expires_at);
    // The passkey signs the hash as a WebAuthn challenge; Bramble signs it wrapped in Kamui's
    // Approval typed data under its own account address.
    let (r, s) = bramble
        .sign(approval_hash(CHAIN_ID, env.account.into(), BRAMBLE_ADDRESS, hash))
        .unwrap();
    let approvals = array![
        GuardianApproval { guardian_id: 0, signature: passkey_payload(key, hash) },
        GuardianApproval { guardian_id: 1, signature: array![r, s] },
    ];
    start_cheat_caller_address(env.account, 'relayer'.try_into().unwrap());
    guardians(env).initiate_guardian_recovery(KIND_STARK, array![new_key], expires_at, approvals);
    assert!(guardians(env).get_pending_guardian_recovery().active);
}

#[test]
fn the_recovery_hash_matches_starknet_js() {
    assert_eq!(
        recovery_approval_hash(
            snip12_fixture::CHAIN_ID,
            snip12_fixture::WALLET,
            snip12_fixture::SIGNER,
            0x777,
            3,
            9,
            0x999,
            1_700_000_000,
        ),
        snip12_fixture::GUARDIAN_RECOVERY_HASH,
    );
}

#[test]
fn sessions_cannot_touch_guardians_or_the_registry() {
    let env = setup_guardians();
    default_fees(env);
    add_session(env, 5, FEE_CAP, array![]);
    for selector in array![
        selector!("propose_verifier_class"), selector!("execute_verifier_class"),
        selector!("propose_remove_verifier_class"), selector!("execute_remove_verifier_class"),
        selector!("cancel_registry_op"), selector!("propose_add_guardian"),
        selector!("execute_add_guardian"), selector!("propose_remove_guardian"),
        selector!("execute_remove_guardian"), selector!("propose_guardian_threshold"),
        selector!("execute_guardian_threshold"), selector!("cancel_guardians_op"),
        selector!("initiate_guardian_recovery"), selector!("finalize_guardian_recovery"),
        selector!("cancel_guardian_recovery"), selector!("clear_expired_guardian_recovery"),
    ] {
        let calls = array![Call { to: env.other, selector, calldata: array![].span() }];
        assert_eq!(validate_session(env, calls, 1), 0);
    }
}

#[test]
#[should_panic(expected: 'Account: unauthorized')]
fn only_the_account_cancels_a_recovery() {
    let env = setup_guardians();
    let _ = initiated(env);
    start_cheat_caller_address(env.account, 'anyone'.try_into().unwrap());
    guardians(env).cancel_guardian_recovery();
}

//
// Review of #50: proposals die with the owner set
//

/// Adds `key` as a STARK owner through `add_owner`, with its acceptance signature.
fn add_owner(env: Env, key: KeyPair<felt252, felt252>) {
    let signature = new_owner_signature(env.account, key);
    as_owner(env);
    owners(env.account).add_owner(key.public_key, signature);
}

#[test]
#[should_panic(expected: 'Ops: owners changed')]
fn a_registry_proposal_dies_when_an_owner_is_added() {
    let env = setup_guardians();
    let mock = declare_class("MockVerifier");
    as_owner(env);
    let op = registry(env).propose_verifier_class('MOCK', mock);
    add_owner(env, new_device());
    warp(TIMELOCK_ADD);
    registry(env).execute_verifier_class(op, 'MOCK', mock);
}

#[test]
#[should_panic(expected: 'Ops: owners changed')]
fn a_guardian_proposal_dies_when_an_owner_is_removed() {
    let env = setup_guardians();
    add_owner(env, new_device());
    as_owner(env);
    let op = guardians(env).propose_add_guardian(KIND_STARK, array![g1().public_key], 1);
    // The key that may have made the proposal is removed.
    as_owner(env);
    owners(env.account).remove_owner(new_device().public_key);
    warp(TIMELOCK_ADD);
    guardians(env).execute_add_guardian(op, KIND_STARK, array![g1().public_key], 1);
}

#[test]
#[feature("safe_dispatcher")]
fn the_new_owner_set_proposes_the_same_change_again_and_executes_it() {
    let env = setup_guardians();
    let mock = declare_class("MockVerifier");
    as_owner(env);
    let old = registry(env).propose_verifier_class('MOCK', mock);
    let old_generation = ops(env).get_pending_op(old).generation;
    add_owner(env, new_device());
    // Not `already pending`: the old proposal belongs to the previous owner set.
    as_owner(env);
    let new = registry(env).propose_verifier_class('MOCK', mock);
    assert!(new != old);
    assert_eq!(ops(env).get_pending_op(new).generation, old_generation + 1);
    warp(TIMELOCK_ADD);
    let safe = IVerifierRegistrySafeDispatcher { contract_address: env.account };
    match safe.execute_verifier_class(old, 'MOCK', mock) {
        Ok(_) => panic!("the old proposal executed"),
        Err(e) => assert!(*e.at(0) == 'Ops: owners changed'),
    }
    registry(env).execute_verifier_class(new, 'MOCK', mock);
    assert_eq!(kinds(env).get_verifier_class('MOCK'), mock);
}

//
// Review of #50: a guardian is never an owner
//

#[test]
#[should_panic(expected: 'Owners: is a guardian')]
fn a_stark_guardian_key_cannot_be_added_as_an_owner() {
    let env = setup_guardians();
    add_stark_guardian(env, g1(), 1);
    add_owner(env, g1());
}

#[test]
#[should_panic(expected: 'Owners: is a guardian')]
fn a_passkey_guardian_cannot_be_added_as_an_owner_of_its_kind() {
    let env = setup_guardians();
    let pubkey = passkey_pubkey(passkey());
    as_owner(env);
    let op = guardians(env).propose_add_guardian(KIND_WEBAUTHN_P256, pubkey.clone(), 1);
    warp(TIMELOCK_ADD);
    guardians(env).execute_add_guardian(op, KIND_WEBAUTHN_P256, pubkey, 1);
    // The same passkey, with a valid acceptance signature, through `add_owner_of_kind`.
    add_passkey(env);
}

//
// Review of #50: the recovery's new key fits the owner set
//

#[test]
#[should_panic(expected: 'Guardians: invalid new key')]
fn a_recovery_onto_a_key_too_long_for_the_owner_set_is_refused_at_initiation() {
    let env = setup_guardians();
    // A verifier that accepts any key, so only the owner set's bound can stop this.
    install_verifier(env, 'EVIL', declare_class("EvilTrueVerifier"));
    add_stark_guardian(env, g1(), 1);
    let nine_felts = array![1, 2, 3, 4, 5, 6, 7, 8, 9];
    guardians(env).initiate_guardian_recovery('EVIL', nine_felts, expiry(), array![]);
}

#[test]
#[should_panic(expected: 'Guardians: invalid new key')]
fn a_recovery_onto_an_empty_key_is_refused_at_initiation() {
    let env = setup_guardians();
    add_stark_guardian(env, g1(), 1);
    guardians(env).initiate_guardian_recovery(KIND_STARK, array![], expiry(), array![]);
}

//
// Review of #50: a pending recovery pins its kind
//

/// One STARK guardian and a recovery pending onto a `'MOCK'` key: a kind no owner and no
/// guardian uses.
fn recovery_pending_onto_mock(env: Env) {
    install_verifier(env, 'MOCK', declare_class("MockVerifier"));
    add_stark_guardian(env, g1(), 1);
    let new_pubkey = array![0x4242];
    let expires_at = expiry();
    let hash = guardians(env).guardian_recovery_hash('MOCK', new_pubkey.clone(), expires_at);
    let (r, s) = g1().sign(hash).unwrap();
    let approvals = array![GuardianApproval { guardian_id: 0, signature: array![r, s] }];
    start_cheat_caller_address(env.account, 'relayer'.try_into().unwrap());
    guardians(env).initiate_guardian_recovery('MOCK', new_pubkey, expires_at, approvals);
    assert!(guardians(env).get_pending_guardian_recovery().active);
}

#[test]
#[should_panic(expected: 'Owners: kind in use')]
fn the_kind_a_pending_recovery_adds_cannot_be_removed() {
    let env = setup_guardians();
    recovery_pending_onto_mock(env);
    as_owner(env);
    registry(env).propose_remove_verifier_class('MOCK');
}

#[test]
fn the_owner_veto_releases_the_kind_a_recovery_pinned() {
    let env = setup_guardians();
    recovery_pending_onto_mock(env);
    as_owner(env);
    guardians(env).cancel_guardian_recovery();
    as_owner(env);
    let op = registry(env).propose_remove_verifier_class('MOCK');
    assert_eq!(ops(env).get_pending_op(op).kind, 'REMOVE_VERIFIER');
}

//
// Review of #50: cancelling an old proposal leaves its successor alone
//

#[test]
#[feature("safe_dispatcher")]
fn cancelling_an_expired_proposal_does_not_drop_the_live_one() {
    let env = setup_guardians();
    let mock = declare_class("MockVerifier");
    as_owner(env);
    let a = registry(env).propose_verifier_class('MOCK', mock);
    // A expires; the same change can be proposed again.
    warp(TIMELOCK_ADD + OP_EXPIRY + 1);
    as_owner(env);
    let b = registry(env).propose_verifier_class('MOCK', mock);
    // Cancelling A must leave the live pointer, which names B, in place.
    as_owner(env);
    registry(env).cancel_registry_op(a);
    let safe = IVerifierRegistrySafeDispatcher { contract_address: env.account };
    as_owner(env);
    match safe.propose_verifier_class('MOCK', mock) {
        Ok(_) => panic!("a third proposal went through"),
        Err(e) => assert!(*e.at(0) == 'Ops: already pending'),
    }
    warp(TIMELOCK_ADD);
    registry(env).execute_verifier_class(b, 'MOCK', mock);
    assert_eq!(kinds(env).get_verifier_class('MOCK'), mock);
}
