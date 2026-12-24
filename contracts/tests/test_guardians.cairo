//! Guardians with an N-of-M threshold who recover a lost account, and the timelocked pending
//! operations that govern guardian changes.
use kamui::guardians::{
    FINALIZE_WINDOW, GuardianApproval, IGuardiansDispatcher, IGuardiansDispatcherTrait,
    IGuardiansSafeDispatcher, IGuardiansSafeDispatcherTrait, MIN_INITIATION_INTERVAL,
    RECOVERY_DELAY, recovery_approval_hash,
};
use kamui::owners::{IOwnersDispatcherTrait, new_owner_message_hash};
use kamui::pending_ops::{
    IPendingOpsDispatcher, IPendingOpsDispatcherTrait, OP_EXPIRY, TIMELOCK_ADD, TIMELOCK_REMOVE,
};
use kamui::session::interface::{ISessionKeyManagerDispatcher, ISessionKeyManagerDispatcherTrait};
use kamui::signer::interface::{KIND_STARK, KIND_STARK_SNIP12, KIND_WEBAUTHN_P256, owner_commitment};
use kamui::signer::snip12::approval_hash;
use snforge_std::signature::stark_curve::{StarkCurveKeyPairImpl, StarkCurveSignerImpl};
use snforge_std::signature::{KeyPair, KeyPairTrait, SignerTrait};
use snforge_std::{
    start_cheat_block_timestamp_global, start_cheat_caller_address, start_cheat_chain_id_global,
};
use starknet::account::Call;
use super::snip12_fixture;
use super::test_sessions::{
    Env, FEE_CAP, add_session, as_owner, call, default_fees, new_owner_signature, owner_key, owners,
    session_key, session_signature, setup, validate_raw, validate_session,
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

pub fn guardians(env: Env) -> IGuardiansDispatcher {
    IGuardiansDispatcher { contract_address: env.account }
}

fn ops(env: Env) -> IPendingOpsDispatcher {
    IPendingOpsDispatcher { contract_address: env.account }
}

pub fn setup_guardians() -> Env {
    start_cheat_chain_id_global(CHAIN_ID);
    let env = setup();
    declare_verifiers();
    env
}

/// Moves the clock forward from wherever it is.
pub fn warp(seconds: u64) {
    start_cheat_block_timestamp_global(block_timestamp() + seconds);
}

pub fn g1() -> KeyPair<felt252, felt252> {
    KeyPairTrait::from_secret_key(0x6001)
}

pub fn g2() -> KeyPair<felt252, felt252> {
    KeyPairTrait::from_secret_key(0x6002)
}

pub fn new_device() -> KeyPair<felt252, felt252> {
    KeyPairTrait::from_secret_key(0x7001)
}

/// Proposes and executes adding a STARK guardian.
pub fn add_stark_guardian(env: Env, key: KeyPair<felt252, felt252>, weight: u8) -> u32 {
    as_owner(env);
    let op = guardians(env).propose_add_guardian(KIND_STARK, array![key.public_key], weight);
    warp(TIMELOCK_ADD);
    guardians(env).execute_add_guardian(op, KIND_STARK, array![key.public_key], weight);
    guardians(env).get_guardian_count() - 1
}

pub fn set_threshold(env: Env, threshold: u8) {
    as_owner(env);
    let op = guardians(env).propose_guardian_threshold(threshold);
    warp(TIMELOCK_ADD);
    guardians(env).execute_guardian_threshold(op, threshold);
}

pub fn expiry() -> u64 {
    starknet::get_block_timestamp() + 3_600
}

pub fn stark_approval(
    env: Env, guardian_id: u32, key: KeyPair<felt252, felt252>, new_key: felt252, expires_at: u64,
) -> GuardianApproval {
    let hash = guardians(env).guardian_recovery_hash(KIND_STARK, array![new_key], expires_at);
    let (r, s) = key.sign(hash).unwrap();
    GuardianApproval { guardian_id, signature: array![r, s] }
}

/// Two STARK guardians, threshold 2, a session, and a recovery initiated for `new_device`.
/// Returns the initiation time, the new key and the session's `valid_until`.
pub fn initiated(env: Env) -> (u64, felt252, u64) {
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
fn guardians_go_one_by_one_once_the_threshold_allows_it() {
    let env = setup_guardians();
    add_stark_guardian(env, g1(), 1);
    add_stark_guardian(env, g2(), 1);
    set_threshold(env, 2);
    // Both can wait at the same time: the owner lowers the threshold, then the guardian goes.
    as_owner(env);
    let op = guardians(env).propose_remove_guardian(1);
    set_threshold(env, 1);
    guardians(env).execute_remove_guardian(op, 1);
    assert_eq!(guardians(env).get_guardian_count(), 1);
    assert_eq!(guardians(env).get_guardian_threshold(), 1);
    as_owner(env);
    let op = guardians(env).propose_remove_guardian(0);
    warp(TIMELOCK_ADD);
    guardians(env).execute_remove_guardian(op, 0);
    assert_eq!(guardians(env).get_guardian_count(), 0);
    assert_eq!(guardians(env).get_guardian_threshold(), 0);
}

/// A proposal that was left waiting does not undo a later change of the threshold.
#[test]
#[should_panic(expected: 'Guardians: older than a change')]
fn an_old_threshold_proposal_dies_when_the_threshold_changes() {
    let env = setup_guardians();
    add_stark_guardian(env, g1(), 1);
    add_stark_guardian(env, g2(), 1);
    as_owner(env);
    let old = guardians(env).propose_guardian_threshold(1);
    let raise = guardians(env).propose_guardian_threshold(2);
    warp(TIMELOCK_ADD);
    guardians(env).execute_guardian_threshold(raise, 2);
    guardians(env).execute_guardian_threshold(old, 1);
}

/// The dead proposal does not stand in the way of a new one, which waits its full delay.
#[test]
fn a_dead_proposal_gives_way_to_a_new_one() {
    let env = setup_guardians();
    add_stark_guardian(env, g1(), 1);
    add_stark_guardian(env, g2(), 1);
    as_owner(env);
    let old = guardians(env).propose_guardian_threshold(1);
    let raise = guardians(env).propose_guardian_threshold(2);
    let key = array![new_device().public_key];
    let first = guardians(env).propose_add_guardian(KIND_STARK, key.clone(), 1);
    let second = guardians(env).propose_add_guardian(KIND_STARK, key.clone(), 2);
    warp(TIMELOCK_ADD);
    guardians(env).execute_guardian_threshold(raise, 2);
    guardians(env).execute_add_guardian(first, KIND_STARK, key.clone(), 1);
    let remove = guardians(env).propose_remove_guardian(2);
    warp(TIMELOCK_REMOVE);
    guardians(env).execute_remove_guardian(remove, 2);
    let lower = guardians(env).propose_guardian_threshold(1);
    let again = guardians(env).propose_add_guardian(KIND_STARK, key.clone(), 2);
    assert!(lower != old && again != second);
    warp(TIMELOCK_ADD);
    guardians(env).execute_guardian_threshold(lower, 1);
    guardians(env).execute_add_guardian(again, KIND_STARK, key, 2);
    assert_eq!(guardians(env).get_guardian_threshold(), 1);
    assert_eq!(guardians(env).get_guardian_count(), 3);
}

/// Nor does it bring a removed guardian back.
#[test]
#[should_panic(expected: 'Guardians: older than a change')]
fn an_old_add_proposal_dies_when_the_guardian_is_removed() {
    let env = setup_guardians();
    add_stark_guardian(env, g1(), 1);
    as_owner(env);
    let key = array![g2().public_key];
    let first = guardians(env).propose_add_guardian(KIND_STARK, key.clone(), 1);
    let second = guardians(env).propose_add_guardian(KIND_STARK, key.clone(), 2);
    warp(TIMELOCK_ADD);
    guardians(env).execute_add_guardian(first, KIND_STARK, key.clone(), 1);
    let remove = guardians(env).propose_remove_guardian(1);
    warp(TIMELOCK_REMOVE);
    guardians(env).execute_remove_guardian(remove, 1);
    guardians(env).execute_add_guardian(second, KIND_STARK, key, 2);
}

#[test]
#[should_panic(expected: 'Guardians: invalid pubkey')]
fn a_wallet_with_an_impossible_address_cannot_be_a_guardian() {
    let env = setup_guardians();
    as_owner(env);
    guardians(env).propose_add_guardian(KIND_STARK_SNIP12, array![g1().public_key, -1], 1);
}

/// Without a guardian there is no threshold, so this too takes 48 hours, also when it was not the
/// last one yet at the proposal.
#[test]
#[should_panic(expected: 'Guardians: last one waits 48h')]
fn the_last_guardian_goes_only_after_the_delay_of_a_threshold_change() {
    let env = setup_guardians();
    add_stark_guardian(env, g1(), 1);
    add_stark_guardian(env, g2(), 1);
    as_owner(env);
    let first = guardians(env).propose_remove_guardian(0);
    let second = guardians(env).propose_remove_guardian(1);
    warp(TIMELOCK_ADD - 1);
    guardians(env).execute_remove_guardian(first, 0);
    guardians(env).execute_remove_guardian(second, 1);
}

/// The proposal itself says when it can be completed: later for the last guardian.
#[test]
fn the_proposal_to_remove_the_last_guardian_shows_the_longer_delay() {
    let env = setup_guardians();
    add_stark_guardian(env, g1(), 1);
    add_stark_guardian(env, g2(), 1);
    as_owner(env);
    let one_of_two = guardians(env).propose_remove_guardian(0);
    let op = ops(env).get_pending_op(one_of_two);
    assert_eq!(op.valid_after - op.proposed_at, TIMELOCK_REMOVE);
    warp(TIMELOCK_REMOVE);
    guardians(env).execute_remove_guardian(one_of_two, 0);
    let last = guardians(env).propose_remove_guardian(1);
    let op = ops(env).get_pending_op(last);
    assert_eq!(op.valid_after - op.proposed_at, TIMELOCK_ADD);
}

/// A removal has a shorter delay than a threshold change, so it never lowers the threshold.
#[test]
#[should_panic(expected: 'Guardians: threshold too high')]
fn a_removal_cannot_lower_the_threshold() {
    let env = setup_guardians();
    add_stark_guardian(env, g1(), 1);
    add_stark_guardian(env, g2(), 1);
    set_threshold(env, 2);
    as_owner(env);
    let op = guardians(env).propose_remove_guardian(1);
    warp(TIMELOCK_REMOVE);
    guardians(env).execute_remove_guardian(op, 1);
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
    // The owner lowers the threshold: the recovery is cancelled, version and nonce move. Then a
    // guardian goes, and the version moves again.
    as_owner(env);
    let op = guardians(env).propose_remove_guardian(1);
    set_threshold(env, 1);
    assert!(!guardians(env).get_pending_guardian_recovery().active);
    let version = guardians(env).get_guardians_version();
    guardians(env).execute_remove_guardian(op, 1);
    assert_eq!(guardians(env).get_guardians_version(), version + 1);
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
fn sessions_cannot_touch_guardians() {
    let env = setup_guardians();
    default_fees(env);
    add_session(env, 5, FEE_CAP, array![]);
    for selector in array![
        selector!("propose_add_guardian"), selector!("execute_add_guardian"),
        selector!("propose_remove_guardian"), selector!("execute_remove_guardian"),
        selector!("propose_guardian_threshold"), selector!("execute_guardian_threshold"),
        selector!("cancel_guardians_op"), selector!("initiate_guardian_recovery"),
        selector!("finalize_guardian_recovery"), selector!("cancel_guardian_recovery"),
        selector!("clear_expired_guardian_recovery"),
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
fn a_guardian_proposal_dies_when_an_owner_is_added() {
    let env = setup_guardians();
    as_owner(env);
    let op = guardians(env).propose_add_guardian(KIND_STARK, array![g1().public_key], 1);
    add_owner(env, new_device());
    warp(TIMELOCK_ADD);
    guardians(env).execute_add_guardian(op, KIND_STARK, array![g1().public_key], 1);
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
    let pubkey = array![g1().public_key];
    as_owner(env);
    let old = guardians(env).propose_add_guardian(KIND_STARK, pubkey.clone(), 1);
    let old_generation = ops(env).get_pending_op(old).generation;
    add_owner(env, new_device());
    // Not `already pending`: the old proposal belongs to the previous owner set.
    as_owner(env);
    let new = guardians(env).propose_add_guardian(KIND_STARK, pubkey.clone(), 1);
    assert!(new != old);
    assert_eq!(ops(env).get_pending_op(new).generation, old_generation + 1);
    warp(TIMELOCK_ADD);
    let safe = IGuardiansSafeDispatcher { contract_address: env.account };
    match safe.execute_add_guardian(old, KIND_STARK, pubkey.clone(), 1) {
        Ok(_) => panic!("the old proposal executed"),
        Err(e) => assert!(*e.at(0) == 'Ops: owners changed'),
    }
    guardians(env).execute_add_guardian(new, KIND_STARK, pubkey, 1);
    assert_eq!(guardians(env).get_guardian_count(), 1);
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
    add_stark_guardian(env, g1(), 1);
    let nine_felts = array![1, 2, 3, 4, 5, 6, 7, 8, 9];
    guardians(env).initiate_guardian_recovery(KIND_STARK, nine_felts, expiry(), array![]);
}

#[test]
#[should_panic(expected: 'Guardians: invalid new key')]
fn a_recovery_onto_an_empty_key_is_refused_at_initiation() {
    let env = setup_guardians();
    add_stark_guardian(env, g1(), 1);
    guardians(env).initiate_guardian_recovery(KIND_STARK, array![], expiry(), array![]);
}

//
// Review of #50: cancelling an old proposal leaves its successor alone
//

#[test]
#[feature("safe_dispatcher")]
fn cancelling_an_expired_proposal_does_not_drop_the_live_one() {
    let env = setup_guardians();
    let pubkey = array![g1().public_key];
    as_owner(env);
    let a = guardians(env).propose_add_guardian(KIND_STARK, pubkey.clone(), 1);
    // A expires; the same change can be proposed again.
    warp(TIMELOCK_ADD + OP_EXPIRY + 1);
    as_owner(env);
    let b = guardians(env).propose_add_guardian(KIND_STARK, pubkey.clone(), 1);
    // Cancelling A must leave the live pointer, which names B, in place.
    as_owner(env);
    guardians(env).cancel_guardians_op(a);
    let safe = IGuardiansSafeDispatcher { contract_address: env.account };
    as_owner(env);
    match safe.propose_add_guardian(KIND_STARK, pubkey.clone(), 1) {
        Ok(_) => panic!("a third proposal went through"),
        Err(e) => assert!(*e.at(0) == 'Ops: already pending'),
    }
    warp(TIMELOCK_ADD);
    guardians(env).execute_add_guardian(b, KIND_STARK, pubkey, 1);
    assert_eq!(guardians(env).get_guardian_count(), 1);
}

/// 5 is not the x of any point of the curve, so no private key belongs to it and it could never
/// approve anything.
#[test]
#[should_panic(expected: 'Guardians: invalid pubkey')]
fn a_stark_key_off_the_curve_cannot_be_a_guardian() {
    let env = setup_guardians();
    as_owner(env);
    guardians(env).propose_add_guardian(KIND_STARK, array![5], 1);
}

/// The same curve as above, held by a Starknet wallet.
#[test]
#[should_panic(expected: 'Guardians: invalid pubkey')]
fn a_wallet_key_off_the_curve_cannot_be_a_guardian() {
    let env = setup_guardians();
    as_owner(env);
    guardians(env).propose_add_guardian(KIND_STARK_SNIP12, array![5, 0x1234], 1);
}
