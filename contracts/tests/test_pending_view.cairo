//! `get_pending_override_recovery`: what a client sees, next to what `finalize_override_recovery`
//! answers at the same moment.
use core::poseidon::poseidon_hash_span;
use kamui::jwt::registry::{IJwkRegistryDispatcher, IJwkRegistryDispatcherTrait};
use kamui::jwt::types::Issuer;
use kamui::owners::IOwnersDispatcherTrait;
use kamui::social::component::{
    FINALIZE_WINDOW, IPendingOverrideRecoveryDispatcher, IPendingOverrideRecoveryDispatcherTrait,
    ISocialRecoverableSafeDispatcher, ISocialRecoverableSafeDispatcherTrait, JWK_REGISTRY_ADDRESS,
    PendingOverrideRecovery, RECOVERY_DELAY,
};
use snforge_std::{
    EventSpyTrait, get_class_hash, load, spy_events, start_cheat_block_number,
    start_cheat_block_timestamp_global, start_cheat_caller_address,
};
use super::test_override_replay::{
    BASE, add_device, attacker, cancel, override_proof, try_finalize, try_submit,
};
use super::test_sessions::{Env, NOW, as_owner, owners, setup};
use super::test_upgrade::upgraded;
use super::upstream_test_prove_jwt::token;

const NONE: PendingOverrideRecovery = PendingOverrideRecovery {
    ready_at: 0, recovery_hash: 0, live: false,
};
const READY_AT: u64 = NOW + RECOVERY_DELAY;

fn view(env: Env) -> PendingOverrideRecovery {
    // Open to anyone.
    start_cheat_caller_address(env.account, 'anyone'.try_into().unwrap());
    (IPendingOverrideRecoveryDispatcher { contract_address: env.account })
        .get_pending_override_recovery()
}

/// An account with an override recovery queued at `NOW`, and the record it must report.
fn queued() -> (Env, PendingOverrideRecovery) {
    let env = setup();
    let anchor = owners(env.account).get_owners_anchor();
    assert_eq!(try_submit(env, override_proof(env), BASE + 1, 'anyone'), 'OK');
    let recovery_hash = poseidon_hash_span(array![attacker().public_key, anchor].span());
    (env, PendingOverrideRecovery { ready_at: READY_AT, recovery_hash, live: true })
}

fn dead(record: PendingOverrideRecovery) -> PendingOverrideRecovery {
    PendingOverrideRecovery { live: false, ..record }
}

/// At `NOW` the time and the revocation count alone would pass: only the empty hash says no.
#[test]
fn nothing_pending() {
    let env = setup();
    assert!(NOW <= FINALIZE_WINDOW);
    assert_eq!(view(env), NONE);
    assert_eq!(try_finalize(env), 'NO_PENDING_RECOVERY');
}

#[test]
fn waiting_is_live() {
    let (env, record) = queued();
    assert_eq!(view(env), record);
    start_cheat_block_timestamp_global(READY_AT - 1);
    assert_eq!(view(env), record);
    assert_eq!(try_finalize(env), 'PENDING_RECOVERY_NOT_READY');
}

#[test]
fn ready_is_live_and_a_finished_recovery_is_gone() {
    let (env, record) = queued();
    start_cheat_block_timestamp_global(READY_AT);
    assert_eq!(view(env), record);
    assert_eq!(try_finalize(env), 'OK');
    assert_eq!(view(env), NONE);
}

#[test]
fn live_in_the_last_second_of_the_window() {
    let (env, record) = queued();
    start_cheat_block_timestamp_global(READY_AT + FINALIZE_WINDOW);
    assert_eq!(view(env), record);
    assert_eq!(try_finalize(env), 'OK');
}

/// The record stays readable, but it is dead.
#[test]
fn not_live_one_second_after_the_window() {
    let (env, record) = queued();
    start_cheat_block_timestamp_global(READY_AT + FINALIZE_WINDOW + 1);
    assert_eq!(view(env), dead(record));
    assert_eq!(try_finalize(env), 'PENDING_RECOVERY_EXPIRED');
}

#[test]
fn not_live_after_a_revocation_in_the_registry() {
    let (env, record) = queued();
    let registry = IJwkRegistryDispatcher { contract_address: JWK_REGISTRY_ADDRESS };
    registry.set_key(Issuer::Google, "k", token().key);
    assert_eq!(view(env), record);
    registry.remove_key(Issuer::Google, "k");
    assert_eq!(view(env), dead(record));
    start_cheat_block_timestamp_global(READY_AT);
    assert_eq!(view(env), dead(record));
    assert_eq!(try_finalize(env), 'REVOKED_SINCE_PENDING');
}

/// A revocation from before it was queued does not count against it.
#[test]
fn an_earlier_revocation_leaves_it_live() {
    let env = setup();
    let registry = IJwkRegistryDispatcher { contract_address: JWK_REGISTRY_ADDRESS };
    registry.set_key(Issuer::Google, "k", token().key);
    start_cheat_block_number(JWK_REGISTRY_ADDRESS, BASE - 1);
    registry.remove_key(Issuer::Google, "k");
    assert_eq!(registry.revocation_count(), 1);
    assert_eq!(try_submit(env, override_proof(env), BASE + 1, 'anyone'), 'OK');
    assert!(view(env).live);
    start_cheat_block_timestamp_global(READY_AT);
    assert_eq!(try_finalize(env), 'OK');
}

#[test]
fn nothing_pending_after_a_cancel() {
    let (env, _) = queued();
    cancel(env);
    assert_eq!(view(env), NONE);
}

#[test]
fn nothing_pending_after_an_owner_change() {
    let (env, _) = queued();
    add_device(env);
    assert_eq!(view(env), NONE);
}

#[test]
fn the_same_answer_across_an_upgrade() {
    let (env, record) = queued();
    let v1 = get_class_hash(env.account);
    upgraded(env);
    assert!(get_class_hash(env.account) != v1);
    assert_eq!(view(env), record);
    start_cheat_block_timestamp_global(READY_AT + FINALIZE_WINDOW + 1);
    assert_eq!(view(env), dead(record));
}

//
// What `cancel_override_recovery` needs: a stored record, live or not
//

fn try_cancel(env: Env) -> felt252 {
    as_owner(env);
    let safe = ISocialRecoverableSafeDispatcher { contract_address: env.account };
    #[feature("safe_dispatcher")]
    match safe.cancel_override_recovery() {
        Result::Ok(()) => 'OK',
        Result::Err(panic) => *panic.at(0),
    }
}

/// Both limits a cancel moves: the override block and the time of the last recovery.
fn limits(env: Env) -> (felt252, felt252) {
    (
        *load(env.account, selector!("Social_override_after_block"), 1).at(0),
        *load(env.account, selector!("Social_last_recovery"), 1).at(0),
    )
}

/// Refused, silent, and nothing moved.
fn assert_nothing_to_cancel(env: Env) {
    let before = limits(env);
    let mut spy = spy_events();
    assert_eq!(try_cancel(env), 'NO_PENDING_RECOVERY');
    assert_eq!(spy.get_events().events.len(), 0);
    assert_eq!(limits(env), before);
}

#[test]
fn a_cancel_with_nothing_pending_is_refused() {
    let env = setup();
    start_cheat_block_number(env.account, BASE + 50);
    start_cheat_block_timestamp_global(NOW + 60);
    assert_nothing_to_cancel(env);
}

/// The recovery ends just before the owner's cancel: the owner must not be told it worked.
#[test]
fn a_cancel_right_after_the_recovery_finished_is_refused() {
    let (env, _) = queued();
    let anchor = owners(env.account).get_owners_anchor();
    start_cheat_block_timestamp_global(READY_AT);
    assert_eq!(try_finalize(env), 'OK');
    let after = owners(env.account).get_owners_anchor();
    assert!(after != anchor);
    start_cheat_block_number(env.account, BASE + 50);
    start_cheat_block_timestamp_global(READY_AT + 1);
    assert_nothing_to_cancel(env);
    assert_eq!(owners(env.account).get_owners_anchor(), after);
}

/// The other order: the cancel lands first, and the recovery cannot end.
#[test]
fn a_cancel_right_before_the_recovery_would_finish_wins() {
    let (env, _) = queued();
    start_cheat_block_timestamp_global(READY_AT);
    assert_eq!(try_cancel(env), 'OK');
    assert_eq!(try_finalize(env), 'NO_PENDING_RECOVERY');
}

#[test]
fn a_second_cancel_is_refused() {
    let (env, _) = queued();
    assert_eq!(try_cancel(env), 'OK');
    start_cheat_block_number(env.account, BASE + 50);
    start_cheat_block_timestamp_global(NOW + 60);
    assert_nothing_to_cancel(env);
}

#[test]
fn an_expired_recovery_can_still_be_cancelled() {
    let (env, record) = queued();
    start_cheat_block_timestamp_global(READY_AT + FINALIZE_WINDOW + 1);
    assert_eq!(view(env), dead(record));
    assert_eq!(try_cancel(env), 'OK');
    assert_eq!(view(env), NONE);
}

#[test]
fn a_revoked_recovery_can_still_be_cancelled() {
    let (env, record) = queued();
    let registry = IJwkRegistryDispatcher { contract_address: JWK_REGISTRY_ADDRESS };
    registry.set_key(Issuer::Google, "k", token().key);
    registry.remove_key(Issuer::Google, "k");
    assert_eq!(view(env), dead(record));
    assert_eq!(try_cancel(env), 'OK');
    assert_eq!(view(env), NONE);
}
