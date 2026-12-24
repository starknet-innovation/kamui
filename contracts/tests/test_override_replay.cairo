//! Which override recovery proofs queue: each once, and none based at or before the last cancel.
use kamui::guardians::{
    GuardianApproval, IGuardiansDispatcher, IGuardiansDispatcherTrait, MIN_INITIATION_INTERVAL,
};
use kamui::owners::IOwnersDispatcherTrait;
use kamui::pending_ops::TIMELOCK_ADD;
use kamui::session::interface::ISessionKeyManagerExtDispatcherTrait;
use kamui::signer::interface::KIND_STARK;
use kamui::social::component::{
    ISocialRecoverableDispatcher, ISocialRecoverableDispatcherTrait,
    ISocialRecoverableSafeDispatcher, ISocialRecoverableSafeDispatcherTrait, PROOF_VALIDITY_BLOCKS,
    RECOVERY_DELAY,
};
use snforge_std::signature::stark_curve::{StarkCurveKeyPairImpl, StarkCurveSignerImpl};
use snforge_std::signature::{KeyPair, KeyPairTrait, SignerTrait};
use snforge_std::{
    load, start_cheat_block_number, start_cheat_block_timestamp_global, start_cheat_caller_address,
    start_cheat_chain_id_global, start_cheat_proof_facts,
};
use super::test_sessions::{
    Env, FEE_CAP, NOW, add_session, as_owner, default_fees, ext, new_owner_signature, owner_key,
    owners, ping, recover_onto, recovery_facts_at, setup, validate_session,
};
use super::test_signers::CHAIN_ID;

pub const BASE: u64 = 100;

pub fn attacker() -> KeyPair<felt252, felt252> {
    KeyPairTrait::from_secret_key(0x9001)
}

fn device() -> KeyPair<felt252, felt252> {
    KeyPairTrait::from_secret_key(0x9002)
}

pub fn social(env: Env) -> ISocialRecoverableDispatcher {
    ISocialRecoverableDispatcher { contract_address: env.account }
}

fn pending(env: Env) -> felt252 {
    *load(env.account, selector!("Social_pending_recovery"), 1).at(0)
}

fn ready_at(env: Env) -> u64 {
    (*load(env.account, selector!("Social_pending_ready_at"), 1).at(0)).try_into().unwrap()
}

/// The one override proof every test reuses: bound to the anchor at the time of the call.
pub fn override_proof(env: Env) -> Span<felt252> {
    recovery_facts_at(env.account, attacker().public_key, BASE, true)
}

/// Submits `proof` as `caller`, with an empty signature: the override branch never reads it.
pub fn try_submit(env: Env, proof: Span<felt252>, block: u64, caller: felt252) -> felt252 {
    start_cheat_proof_facts(env.account, proof);
    start_cheat_block_number(env.account, block);
    start_cheat_caller_address(env.account, caller.try_into().unwrap());
    let safe = ISocialRecoverableSafeDispatcher { contract_address: env.account };
    #[feature("safe_dispatcher")]
    match safe.recover(attacker().public_key, array![].span()) {
        Result::Ok(()) => 'OK',
        Result::Err(panic) => *panic.at(0),
    }
}

pub fn try_finalize(env: Env) -> felt252 {
    let signature = new_owner_signature(env.account, attacker());
    start_cheat_caller_address(env.account, 'anyone'.try_into().unwrap());
    let safe = ISocialRecoverableSafeDispatcher { contract_address: env.account };
    #[feature("safe_dispatcher")]
    match safe.finalize_override_recovery(attacker().public_key, signature) {
        Result::Ok(()) => 'OK',
        Result::Err(panic) => *panic.at(0),
    }
}

pub fn cancel(env: Env) {
    as_owner(env);
    social(env).cancel_override_recovery();
    assert_eq!(pending(env), 0);
    assert_eq!(ready_at(env), 0);
}

pub fn add_device(env: Env) {
    let signature = new_owner_signature(env.account, device());
    as_owner(env);
    owners(env.account).add_owner(device().public_key, signature);
}

//
// 1 and 5: the same proof after a cancel
//

#[test]
fn replay_after_cancel_is_refused() {
    let env = setup();
    let proof = override_proof(env);
    let anchor = owners(env.account).get_owners_anchor();
    assert_eq!(try_submit(env, proof, BASE + 1, 'attacker'), 'OK');
    assert!(pending(env) != 0);
    assert_eq!(ready_at(env), NOW + RECOVERY_DELAY);

    cancel(env);
    // The anchor did not move: only the base block rule refuses the proof.
    assert_eq!(owners(env.account).get_owners_anchor(), anchor);
    start_cheat_block_timestamp_global(NOW + 600);
    assert_eq!(try_submit(env, proof, BASE + 300, 'attacker'), 'PROOF_USED');
    assert_eq!(pending(env), 0);
}

/// A second proof, made before the cancel and never sent, is dead as well.
#[test]
fn a_cancel_kills_every_override_proof_made_before_it() {
    let env = setup();
    let proof = override_proof(env);
    let spare = recovery_facts_at(env.account, attacker().public_key, BASE + 40, true);
    assert_eq!(try_submit(env, proof, BASE + 50, 'attacker'), 'OK');
    cancel(env); // in block BASE + 50
    assert_eq!(try_submit(env, spare, BASE + 60, 'attacker'), 'PROOF_USED');
    let same_block = recovery_facts_at(env.account, attacker().public_key, BASE + 50, true);
    assert_eq!(try_submit(env, same_block, BASE + 60, 'attacker'), 'PROOF_USED');
    let next_block = recovery_facts_at(env.account, attacker().public_key, BASE + 51, true);
    assert_eq!(try_submit(env, next_block, BASE + 60, 'attacker'), 'OK');
}

#[test]
fn a_new_proof_after_a_cancel_waits_seven_days_again() {
    let env = setup();
    assert_eq!(try_submit(env, override_proof(env), BASE + 1, 'attacker'), 'OK');
    cancel(env);
    start_cheat_block_timestamp_global(NOW + 600);
    let fresh = recovery_facts_at(env.account, attacker().public_key, BASE + 290, true);
    assert_eq!(try_submit(env, fresh, BASE + 300, 'attacker'), 'OK');

    // The first ready_at has passed: still too early.
    start_cheat_block_timestamp_global(NOW + RECOVERY_DELAY);
    assert_eq!(try_finalize(env), 'PENDING_RECOVERY_NOT_READY');
    start_cheat_block_timestamp_global(NOW + 600 + RECOVERY_DELAY - 1);
    assert_eq!(try_finalize(env), 'PENDING_RECOVERY_NOT_READY');
    start_cheat_block_timestamp_global(NOW + 600 + RECOVERY_DELAY);
    assert_eq!(try_finalize(env), 'OK');
    assert!(owners(env.account).is_owner(attacker().public_key));
}

#[test]
fn a_cancelled_recovery_that_is_not_requeued_never_finalizes() {
    let env = setup();
    assert_eq!(try_submit(env, override_proof(env), BASE + 1, 'attacker'), 'OK');
    cancel(env);
    start_cheat_block_timestamp_global(NOW + RECOVERY_DELAY);
    assert_eq!(try_finalize(env), 'NO_PENDING_RECOVERY');
}

/// A new proof from a new login queues.
#[test]
fn a_fresh_proof_after_cancel_is_accepted_too() {
    let env = setup();
    assert_eq!(try_submit(env, override_proof(env), BASE + 1, 'attacker'), 'OK');
    cancel(env);
    let fresh = recovery_facts_at(env.account, attacker().public_key, BASE + 5_000, true);
    assert_eq!(try_submit(env, fresh, BASE + 5_001, 'attacker'), 'OK');
}

//
// 2: repeated, until the window closes
//

#[test]
fn replay_never_works_inside_the_window() {
    let env = setup();
    let proof = override_proof(env);
    assert_eq!(try_submit(env, proof, BASE + 1, 'attacker'), 'OK');
    cancel(env);
    for n in 1_u64..20 {
        start_cheat_block_timestamp_global(NOW + n * 80);
        assert_eq!(try_submit(env, proof, BASE + 1 + n * 50, 'attacker'), 'PROOF_USED');
        assert_eq!(pending(env), 0);
    }
    assert_eq!(try_submit(env, proof, BASE + PROOF_VALIDITY_BLOCKS, 'attacker'), 'PROOF_USED');
    assert_eq!(try_submit(env, proof, BASE + PROOF_VALIDITY_BLOCKS + 1, 'attacker'), 'STALE_PROOF');
}

/// A cancel once the proof is too old to come back.
#[test]
fn a_cancel_after_the_window_is_final_for_that_proof() {
    let env = setup();
    default_fees(env);
    add_session(env, 5, FEE_CAP, array![]);
    let proof = override_proof(env);
    assert_eq!(try_submit(env, proof, BASE + 1, 'attacker'), 'OK');
    start_cheat_block_timestamp_global(NOW + 1_800);
    cancel(env);
    assert_eq!(try_submit(env, proof, BASE + PROOF_VALIDITY_BLOCKS + 1, 'attacker'), 'STALE_PROOF');
    assert_eq!(pending(env), 0);
    // Sessions are untouched by a cancel.
    assert_eq!(validate_session(env, ping(env), 1), starknet::VALIDATED);
}

//
// 3: the same proof again, with no cancel
//

#[test]
fn a_second_submission_cannot_push_ready_at_later() {
    let env = setup();
    let proof = override_proof(env);
    assert_eq!(try_submit(env, proof, BASE + 1, 'recovering-user'), 'OK');
    let first = pending(env);
    // A stranger, holding only the proof, submits it later in the window.
    start_cheat_block_timestamp_global(NOW + 1_700);
    assert_eq!(try_submit(env, proof, BASE + PROOF_VALIDITY_BLOCKS, 'stranger'), 'PROOF_USED');
    assert_eq!(pending(env), first);
    assert_eq!(ready_at(env), NOW + RECOVERY_DELAY);
    start_cheat_block_timestamp_global(NOW + RECOVERY_DELAY);
    assert_eq!(try_finalize(env), 'OK');
}

/// The proof names the new key: a stranger cannot redirect it to a key of their own.
#[test]
#[should_panic(expected: 'PROOF_MISMATCH')]
fn a_seen_proof_cannot_be_redirected_to_another_key() {
    let env = setup();
    start_cheat_proof_facts(env.account, override_proof(env));
    start_cheat_block_number(env.account, BASE + 1);
    start_cheat_caller_address(env.account, 'stranger'.try_into().unwrap());
    social(env).recover(device().public_key, array![].span());
}

//
// 4: after the anchor moved
//

/// A change of the owner set, instead of a cancel.
#[test]
fn adding_an_owner_kills_the_proof_and_ends_sessions() {
    let env = setup();
    default_fees(env);
    add_session(env, 5, FEE_CAP, array![]);
    assert_eq!(validate_session(env, ping(env), 1), starknet::VALIDATED);
    let epoch = ext(env).get_session_epoch();
    let proof = override_proof(env);
    assert_eq!(try_submit(env, proof, BASE + 1, 'attacker'), 'OK');

    // One call, no separate cancel.
    add_device(env);
    assert_eq!(pending(env), 0);
    assert_eq!(try_submit(env, proof, BASE + 2, 'attacker'), 'PROOF_MISMATCH');
    assert_eq!(pending(env), 0);
    assert_eq!(ext(env).get_session_epoch(), epoch + 1);
    assert_eq!(validate_session(env, ping(env), 2), 0);
}

#[test]
fn removing_an_owner_kills_the_proof_even_if_the_set_is_the_same_as_before() {
    let env = setup();
    let before = override_proof(env);
    add_device(env);
    let between = override_proof(env);
    assert_eq!(try_submit(env, between, BASE + 1, 'attacker'), 'OK');
    as_owner(env);
    owners(env.account).remove_owner(device().public_key);
    assert_eq!(owners(env.account).get_owners(), array![owner_key().public_key]);
    assert_eq!(pending(env), 0);
    assert_eq!(try_submit(env, between, BASE + 2, 'attacker'), 'PROOF_MISMATCH');
    assert_eq!(try_submit(env, before, BASE + 2, 'attacker'), 'PROOF_MISMATCH');
}

#[test]
fn a_normal_recovery_kills_the_proof() {
    let env = setup();
    let proof = override_proof(env);
    assert_eq!(try_submit(env, proof, BASE + 1, 'attacker'), 'OK');
    recover_onto(env.account, device());
    assert_eq!(pending(env), 0);
    assert_eq!(try_submit(env, proof, BASE + 2, 'attacker'), 'PROOF_MISMATCH');
}

#[test]
fn a_finalized_override_kills_the_proof() {
    let env = setup();
    let proof = override_proof(env);
    assert_eq!(try_submit(env, proof, BASE + 1, 'attacker'), 'OK');
    start_cheat_block_timestamp_global(NOW + RECOVERY_DELAY);
    assert_eq!(try_finalize(env), 'OK');
    // The block is kept inside the window, so only the anchor can refuse it.
    assert_eq!(try_submit(env, proof, BASE + 2, 'attacker'), 'PROOF_MISMATCH');
    assert_eq!(pending(env), 0);
}

//
// 6: guardians, for comparison
//

fn guardians(env: Env) -> IGuardiansDispatcher {
    IGuardiansDispatcher { contract_address: env.account }
}

fn guardian() -> KeyPair<felt252, felt252> {
    KeyPairTrait::from_secret_key(0x6001)
}

/// One guardian, a recovery initiated with an approval that lives 23 hours. Returns it.
fn guardian_recovery() -> (Env, u64, Array<felt252>) {
    start_cheat_chain_id_global(CHAIN_ID);
    let env = setup();
    as_owner(env);
    let op = guardians(env).propose_add_guardian(KIND_STARK, array![guardian().public_key], 1);
    start_cheat_block_timestamp_global(NOW + TIMELOCK_ADD);
    guardians(env).execute_add_guardian(op, KIND_STARK, array![guardian().public_key], 1);
    let expires_at = NOW + TIMELOCK_ADD + 82_800;
    let hash = guardians(env)
        .guardian_recovery_hash(KIND_STARK, array![attacker().public_key], expires_at);
    let (r, s) = guardian().sign(hash).unwrap();
    initiate(env, expires_at, array![r, s]);
    assert!(guardians(env).get_pending_guardian_recovery().active);
    (env, expires_at, array![r, s])
}

fn initiate(env: Env, expires_at: u64, signature: Array<felt252>) {
    start_cheat_caller_address(env.account, 'relayer'.try_into().unwrap());
    guardians(env)
        .initiate_guardian_recovery(
            KIND_STARK,
            array![attacker().public_key],
            expires_at,
            array![GuardianApproval { guardian_id: 0, signature }],
        );
}

#[test]
#[should_panic(expected: 'Guardians: recovery pending')]
fn guardian_approvals_cannot_restart_the_clock() {
    let (env, expires_at, signature) = guardian_recovery();
    initiate(env, expires_at, signature);
}

#[test]
#[should_panic(expected: 'Guardians: bad approval')]
fn guardian_approvals_are_dead_after_a_cancel() {
    let (env, expires_at, signature) = guardian_recovery();
    as_owner(env);
    guardians(env).cancel_guardian_recovery();
    // Past the twelve hours, before the approval expires: only the nonce refuses it.
    start_cheat_block_timestamp_global(NOW + TIMELOCK_ADD + MIN_INITIATION_INTERVAL);
    initiate(env, expires_at, signature);
}
