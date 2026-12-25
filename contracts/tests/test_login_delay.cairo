//! The waiting period for logins: who sets it, when it counts, and what cannot shorten it.
use kamui::guardians::IGuardiansDispatcherTrait;
use kamui::jwt::registry::{IJwkRegistryDispatcher, IJwkRegistryDispatcherTrait};
use kamui::jwt::types::Issuer;
use kamui::owners::IOwnersDispatcherTrait;
use kamui::social::component::{
    FINALIZE_WINDOW, ILoginDelayDispatcher, ILoginDelayDispatcherTrait, ILoginDelaySafeDispatcher,
    ILoginDelaySafeDispatcherTrait, IPendingOverrideRecoveryDispatcher,
    IPendingOverrideRecoveryDispatcherTrait, ISocialRecoverableSafeDispatcher,
    ISocialRecoverableSafeDispatcherTrait, JWK_REGISTRY_ADDRESS, LOGIN_DELAY_NOTICE, LoginDelay,
    MAX_LOGIN_DELAY, MIN_LOGIN_DELAY, RECOVERY_DELAY,
};
use kamui::upgrade::IAccountUpgradeDispatcherTrait;
use openzeppelin_interfaces::src9::{ISRC9_V2Dispatcher, ISRC9_V2DispatcherTrait};
use snforge_std::signature::KeyPair;
use snforge_std::{
    load, start_cheat_block_number, start_cheat_block_timestamp_global, start_cheat_caller_address,
    start_cheat_proof_facts, stop_cheat_caller_address, store,
};
use starknet::account::Call;
use super::test_guardians::{guardians, initiated, new_device, setup_guardians, warp};
use super::test_override_replay::{add_device, attacker, cancel, try_finalize, try_submit};
use super::test_sessions::{
    Env, NOW, as_owner, new_owner_signature, owner_key, owners, recovery_facts_at, setup,
};
use super::test_upgrade::{
    add_spending_session, forward, forwarder, outside, owner_sends, session_sends, sign_owner,
    upgraded, upgrades,
};
use super::upstream_test_prove_jwt::token;

pub const DAY: u64 = 86_400;

pub fn delays(env: Env) -> ILoginDelayDispatcher {
    ILoginDelayDispatcher { contract_address: env.account }
}

pub fn set_error(env: Env, delay: u64) -> felt252 {
    as_owner(env);
    let safe = ILoginDelaySafeDispatcher { contract_address: env.account };
    #[feature("safe_dispatcher")]
    match safe.set_login_delay(delay) {
        Result::Ok(()) => 'OK',
        Result::Err(panic) => *panic.at(0),
    }
}

/// An account whose waiting period is `delay`, in force.
fn with_delay(delay: u64) -> Env {
    let env = setup();
    assert_eq!(set_error(env, delay), 'OK');
    warp(LOGIN_DELAY_NOTICE);
    assert_eq!(delays(env).get_login_delay().delay, delay);
    env
}

/// A login proof for `key` based at `base`, sent one block later by a relayer.
pub fn try_login(env: Env, key: KeyPair<felt252, felt252>, base: u64) -> felt252 {
    try_recover(env, key, base, false)
}

/// The same, or an override recovery.
fn try_recover(env: Env, key: KeyPair<felt252, felt252>, base: u64, is_override: bool) -> felt252 {
    start_cheat_proof_facts(
        env.account, recovery_facts_at(env.account, key.public_key, base, is_override),
    );
    start_cheat_block_number(env.account, base + 1);
    stop_cheat_caller_address(env.account);
    let signature = new_owner_signature(env.account, key);
    let safe = ISocialRecoverableSafeDispatcher { contract_address: env.account };
    #[feature("safe_dispatcher")]
    match safe.recover(key.public_key, signature) {
        Result::Ok(()) => 'OK',
        Result::Err(panic) => *panic.at(0),
    }
}

fn ready_at(env: Env) -> u64 {
    let view = IPendingOverrideRecoveryDispatcher { contract_address: env.account }
        .get_pending_override_recovery();
    assert!(view.live);
    view.ready_at
}

fn now() -> u64 {
    starknet::get_block_timestamp()
}

fn is_attacker_in(env: Env) -> bool {
    owners(env.account).is_owner(attacker().public_key)
}

//
// The default
//

#[test]
fn off_by_default_and_a_login_adds_its_device_at_once() {
    let env = setup();
    let none = LoginDelay { delay: 0, next_delay: 0, next_at: 0, pending_is_login: false };
    assert_eq!(delays(env).get_login_delay(), none);
    assert_eq!(try_login(env, attacker(), 100), 'OK');
    assert!(is_attacker_in(env));
    assert_eq!(delays(env).get_login_delay(), none);
}

//
// Who, and which values
//

#[test]
fn only_the_account_sets_it() {
    let env = setup();
    start_cheat_caller_address(env.account, 'stranger'.try_into().unwrap());
    let safe = ILoginDelaySafeDispatcher { contract_address: env.account };
    #[feature("safe_dispatcher")]
    let error = safe.set_login_delay(DAY).unwrap_err();
    assert_eq!(*error.at(0), 'Account: unauthorized');
}

#[test]
fn a_session_cannot_set_it_directly_or_through_another_contract() {
    let env = setup();
    let valid_until = add_spending_session(env);
    let set = Call {
        to: env.account, selector: selector!("set_login_delay"), calldata: array![86400].span(),
    };
    let direct = session_sends(env, array![set].span(), 0, valid_until);
    assert_eq!(*direct.unwrap_err().at(0), 'Kamui: invalid session');
    let through = session_sends(env, array![forward(forwarder(), set)].span(), 0, valid_until);
    assert_eq!(*through.unwrap_err().at(0), 'Account: unauthorized');
}

#[test]
fn an_owner_sets_it_with_a_signature() {
    let env = setup();
    let set = Call {
        to: env.account, selector: selector!("set_login_delay"), calldata: array![86400].span(),
    };
    owner_sends(env, owner_key(), array![set].span(), 'set');
    assert_eq!(delays(env).get_login_delay().next_delay, DAY);
}

/// Never longer than an override recovery, which would then be the faster way in.
#[test]
fn from_one_day_to_seven() {
    let env = setup();
    assert_eq!(MAX_LOGIN_DELAY, RECOVERY_DELAY);
    assert_eq!(set_error(env, 1), 'LOGIN_DELAY_OUT_OF_RANGE');
    assert_eq!(set_error(env, MIN_LOGIN_DELAY - 1), 'LOGIN_DELAY_OUT_OF_RANGE');
    assert_eq!(set_error(env, MAX_LOGIN_DELAY + 1), 'LOGIN_DELAY_OUT_OF_RANGE');
    assert_eq!(set_error(env, MIN_LOGIN_DELAY), 'OK');
    assert_eq!(set_error(env, MAX_LOGIN_DELAY), 'OK');
}

#[test]
fn asking_for_what_is_in_force_with_no_request_is_refused() {
    let env = setup();
    assert_eq!(set_error(env, 0), 'LOGIN_DELAY_UNCHANGED');
    assert_eq!(set_error(env, 3 * DAY), 'OK');
    warp(LOGIN_DELAY_NOTICE);
    assert_eq!(set_error(env, 3 * DAY), 'LOGIN_DELAY_UNCHANGED');
}

//
// When a change counts
//

#[test]
fn turning_it_on_takes_two_days() {
    let env = setup();
    assert_eq!(set_error(env, 3 * DAY), 'OK');
    assert_eq!(
        delays(env).get_login_delay(),
        LoginDelay {
            delay: 0,
            next_delay: 3 * DAY,
            next_at: NOW + LOGIN_DELAY_NOTICE,
            pending_is_login: false,
        },
    );
    warp(LOGIN_DELAY_NOTICE - 1);
    assert_eq!(delays(env).get_login_delay().delay, 0);
    warp(1);
    assert_eq!(
        delays(env).get_login_delay(),
        LoginDelay { delay: 3 * DAY, next_delay: 0, next_at: 0, pending_is_login: false },
    );
    assert_eq!(try_login(env, attacker(), 100), 'OK');
    assert!(!is_attacker_in(env));
}

/// Someone who takes an unlocked device cannot shut out the login at once.
#[test]
fn a_login_before_that_time_gets_in_and_ends_the_request() {
    let env = setup();
    assert_eq!(set_error(env, 7 * DAY), 'OK');
    warp(LOGIN_DELAY_NOTICE - 1);
    assert_eq!(try_login(env, new_device(), 100), 'OK');
    assert!(owners(env.account).is_owner(new_device().public_key));
    warp(LOGIN_DELAY_NOTICE);
    assert_eq!(delays(env).get_login_delay().delay, 0);
}

fn turns_off_after(delay: u64, wait: u64) {
    let env = with_delay(delay);
    let start = now();
    assert_eq!(set_error(env, 0), 'OK');
    assert_eq!(delays(env).get_login_delay().next_at, start + wait);
    warp(wait - 1);
    assert_eq!(delays(env).get_login_delay().delay, delay);
    // Still waits in the last second.
    assert_eq!(try_login(env, attacker(), 100), 'OK');
    assert!(!is_attacker_in(env));
    warp(1);
    assert_eq!(delays(env).get_login_delay().delay, 0);
    assert_eq!(try_login(env, attacker(), 200), 'OK');
    assert!(is_attacker_in(env));
}

#[test]
fn turning_off_one_day_takes_two_days() {
    turns_off_after(DAY, LOGIN_DELAY_NOTICE);
}

#[test]
fn turning_off_three_days_takes_three() {
    turns_off_after(3 * DAY, 3 * DAY);
}

#[test]
fn shortening_seven_days_takes_seven() {
    let env = with_delay(7 * DAY);
    let start = now();
    assert_eq!(set_error(env, DAY), 'OK');
    assert_eq!(delays(env).get_login_delay().next_at, start + 7 * DAY);
}

#[test]
fn a_second_request_starts_the_time_again() {
    let env = with_delay(3 * DAY);
    assert_eq!(set_error(env, 0), 'OK');
    warp(3 * DAY - 1);
    assert_eq!(set_error(env, DAY), 'OK');
    warp(1);
    assert_eq!(delays(env).get_login_delay().delay, 3 * DAY);
    warp(3 * DAY - 1);
    assert_eq!(delays(env).get_login_delay().delay, DAY);
}

#[test]
fn an_owner_drops_a_request_at_once() {
    let env = with_delay(3 * DAY);
    assert_eq!(set_error(env, 0), 'OK');
    assert_eq!(set_error(env, 3 * DAY), 'OK');
    warp(30 * DAY);
    assert_eq!(
        delays(env).get_login_delay(),
        LoginDelay { delay: 3 * DAY, next_delay: 0, next_at: 0, pending_is_login: false },
    );
}

/// A request whose time has come is in force, also for the next request, which replaces it.
#[test]
fn a_change_that_took_effect_counts_for_the_next_one() {
    let env = setup();
    assert_eq!(set_error(env, 7 * DAY), 'OK');
    warp(LOGIN_DELAY_NOTICE);
    let start = now();
    assert_eq!(set_error(env, 0), 'OK');
    assert_eq!(
        delays(env).get_login_delay(),
        LoginDelay {
            delay: 7 * DAY, next_delay: 0, next_at: start + 7 * DAY, pending_is_login: false,
        },
    );
}

#[test]
fn an_owner_change_drops_a_request_and_keeps_what_is_in_force() {
    let env = with_delay(3 * DAY);
    assert_eq!(set_error(env, 0), 'OK');
    add_device(env);
    warp(30 * DAY);
    assert_eq!(delays(env).get_login_delay().delay, 3 * DAY);
}

/// Its time had come, but no transaction had stored it yet.
#[test]
fn an_owner_change_keeps_a_period_that_just_took_effect() {
    let env = with_delay(DAY);
    add_device(env);
    assert_eq!(delays(env).get_login_delay().delay, DAY);
}

//
// A login that waits
//

#[test]
fn it_waits_then_anyone_finishes_it() {
    let env = with_delay(3 * DAY);
    let start = now();
    assert_eq!(try_login(env, attacker(), 100), 'OK');
    assert_eq!(ready_at(env), start + 3 * DAY);
    assert!(delays(env).get_login_delay().pending_is_login);
    warp(3 * DAY - 1);
    assert_eq!(try_finalize(env), 'PENDING_RECOVERY_NOT_READY');
    warp(1);
    assert_eq!(try_finalize(env), 'OK');
    assert!(is_attacker_in(env));
    assert!(!delays(env).get_login_delay().pending_is_login);
    // The period stays for the next login.
    assert_eq!(delays(env).get_login_delay().delay, 3 * DAY);
}

/// The only device is lost. The owner signs in on a new one, waits, and is back in: with nobody to
/// cancel, the period can only cost time. An attempt that ran out is started again.
#[test]
fn a_lost_only_device_is_no_lockout() {
    let env = with_delay(7 * DAY);
    assert_eq!(try_login(env, attacker(), 100), 'OK');
    warp(7 * DAY + FINALIZE_WINDOW + 1);
    assert_eq!(try_finalize(env), 'PENDING_RECOVERY_EXPIRED');
    assert_eq!(try_login(env, attacker(), 200), 'OK');
    warp(7 * DAY);
    assert_eq!(try_finalize(env), 'OK');
    as_owner(env);
    owners(env.account).remove_owner(owner_key().public_key);
    assert_eq!(owners(env.account).get_owners(), array![attacker().public_key]);
}

/// An account with no owner has no waiting period: only an owner can ask for one.
#[test]
fn the_first_login_never_waits() {
    let env = setup();
    let first = *load(env.account, selector!("Social_login_delay"), 1).at(0);
    assert_eq!(first, 0);
    // `setup` itself made the first login, and it is an owner at once.
    assert!(owners(env.account).is_owner(owner_key().public_key));
}

#[test]
fn an_owner_cancels_and_no_earlier_proof_gets_in() {
    let env = with_delay(DAY);
    let proof = recovery_facts_at(env.account, attacker().public_key, 100, false);
    assert_eq!(try_submit(env, proof, 101, 'relayer'), 'OK');
    cancel(env);
    assert_eq!(try_submit(env, proof, 110, 'relayer'), 'PROOF_USED');
    // Made before the cancel, never sent.
    let spare = recovery_facts_at(env.account, attacker().public_key, 101, false);
    assert_eq!(try_submit(env, spare, 110, 'relayer'), 'PROOF_USED');
    warp(DAY);
    assert_eq!(try_finalize(env), 'NO_PENDING_RECOVERY');
}

/// The period ends between the cancel and the replay: the proof would now add its device at once.
#[test]
fn a_cancelled_login_does_not_come_back_when_the_period_ends() {
    let env = with_delay(3 * DAY);
    assert_eq!(set_error(env, 0), 'OK');
    warp(3 * DAY - 10);
    let proof = recovery_facts_at(env.account, attacker().public_key, 100, false);
    assert_eq!(try_submit(env, proof, 101, 'relayer'), 'OK');
    cancel(env);
    warp(10);
    assert_eq!(delays(env).get_login_delay().delay, 0);
    assert_eq!(try_login(env, attacker(), 100), 'PROOF_USED');
    assert_eq!(try_login(env, attacker(), 101), 'PROOF_USED');
    assert!(!is_attacker_in(env));
    // One made after it is a new login, with the period off.
    assert_eq!(try_login(env, attacker(), 102), 'OK');
    assert!(is_attacker_in(env));
}

/// The same when an override took the login's place, and the owner cancelled that.
#[test]
fn an_override_does_not_shelter_a_login_from_the_cancel() {
    let env = with_delay(3 * DAY);
    assert_eq!(set_error(env, 0), 'OK');
    warp(3 * DAY - 10);
    assert_eq!(try_login(env, attacker(), 100), 'OK');
    let proof = recovery_facts_at(env.account, attacker().public_key, 101, true);
    assert_eq!(try_submit(env, proof, 102, 'relayer'), 'OK');
    cancel(env);
    warp(10);
    assert_eq!(delays(env).get_login_delay().delay, 0);
    assert_eq!(try_login(env, attacker(), 102), 'PROOF_USED');
}

/// Without a waiting period, cancelling an override leaves a login proof valid, as in version 1.
#[test]
fn with_no_period_a_cancelled_override_changes_nothing_for_logins() {
    let env = setup();
    let proof = recovery_facts_at(env.account, attacker().public_key, 100, true);
    assert_eq!(try_submit(env, proof, 101, 'relayer'), 'OK');
    cancel(env);
    assert_eq!(try_login(env, new_device(), 100), 'OK');
}

/// The period ends while the login waits, and the owner cancels it after that.
#[test]
fn a_login_cancelled_after_the_period_ended_takes_its_spare_proofs_with_it() {
    let env = with_delay(3 * DAY);
    assert_eq!(set_error(env, 0), 'OK');
    warp(3 * DAY - 10);
    assert_eq!(try_login(env, attacker(), 100), 'OK');
    warp(10);
    assert_eq!(delays(env).get_login_delay().delay, 0);
    start_cheat_block_number(env.account, 105);
    cancel(env);
    // Made after the one that waited and before the cancel, never sent.
    assert_eq!(try_login(env, attacker(), 103), 'PROOF_USED');
    assert!(!is_attacker_in(env));
}

/// A login with an older proof would otherwise move the limit back, and the override's proof could
/// queue again.
#[test]
fn a_login_does_not_make_an_override_proof_usable_again() {
    let env = with_delay(3 * DAY);
    let proof = recovery_facts_at(env.account, attacker().public_key, 101, true);
    assert_eq!(try_submit(env, proof, 102, 'relayer'), 'OK');
    assert_eq!(try_login(env, new_device(), 100), 'PROOF_USED');
    assert_eq!(try_submit(env, proof, 103, 'relayer'), 'PROOF_USED');
}

/// Neither could ever finish, so neither takes the place of a login that can.
#[test]
fn a_key_that_cannot_be_added_does_not_replace_a_login_that_waits() {
    let env = with_delay(3 * DAY);
    let start = now();
    assert_eq!(try_login(env, attacker(), 100), 'OK');
    warp(3 * DAY - 1);
    assert_eq!(try_login(env, owner_key(), 200), 'Owners: already an owner');
    assert_eq!(try_recover(env, owner_key(), 201, true), 'Owners: already an owner');
    assert_eq!(ready_at(env), start + 3 * DAY);
    warp(1);
    assert_eq!(try_finalize(env), 'OK');
    assert!(is_attacker_in(env));
}

/// A login that waits keeps its date when the period is shortened or turned off meanwhile.
#[test]
fn a_shorter_period_does_not_speed_up_a_login_that_waits() {
    let env = with_delay(7 * DAY);
    assert_eq!(set_error(env, 0), 'OK');
    warp(7 * DAY - 10);
    assert_eq!(try_login(env, attacker(), 100), 'OK');
    warp(10);
    assert_eq!(delays(env).get_login_delay().delay, 0);
    assert_eq!(try_finalize(env), 'PENDING_RECOVERY_NOT_READY');
    // Nor does sending the same proof again, now that logins no longer wait.
    assert_eq!(try_login(env, attacker(), 100), 'PROOF_USED');
    assert!(!is_attacker_in(env));
}

/// Another login takes the place of the one that waits and starts the time again.
#[test]
fn a_second_login_replaces_the_first_and_waits_in_full() {
    let env = with_delay(3 * DAY);
    assert_eq!(try_login(env, new_device(), 100), 'OK');
    warp(3 * DAY);
    let start = now();
    assert_eq!(try_login(env, attacker(), 200), 'OK');
    assert_eq!(ready_at(env), start + 3 * DAY);
    assert_eq!(try_finalize(env), 'PENDING_RECOVERY_NOT_READY');
}

#[test]
fn an_override_still_waits_seven_days_with_a_shorter_period() {
    let env = with_delay(DAY);
    let start = now();
    let proof = recovery_facts_at(env.account, attacker().public_key, 100, true);
    assert_eq!(try_submit(env, proof, 101, 'relayer'), 'OK');
    assert_eq!(ready_at(env), start + RECOVERY_DELAY);
    assert!(!delays(env).get_login_delay().pending_is_login);
}

#[test]
fn an_owner_change_ends_a_login_that_waits() {
    let env = with_delay(DAY);
    assert_eq!(try_login(env, attacker(), 100), 'OK');
    add_device(env);
    warp(DAY);
    assert_eq!(try_finalize(env), 'NO_PENDING_RECOVERY');
    assert!(!delays(env).get_login_delay().pending_is_login);
}

#[test]
fn a_revocation_in_the_registry_ends_a_login_that_waits() {
    let env = with_delay(DAY);
    let registry = IJwkRegistryDispatcher { contract_address: JWK_REGISTRY_ADDRESS };
    registry.set_key(Issuer::Google, "k", token().key);
    assert_eq!(try_login(env, attacker(), 100), 'OK');
    registry.remove_key(Issuer::Google, "k");
    warp(DAY);
    assert_eq!(try_finalize(env), 'REVOKED_SINCE_PENDING');
}

/// Sessions end when the device gets in, not when the login is only asked for.
#[test]
fn sessions_live_until_the_login_finishes() {
    let env = with_delay(DAY);
    let valid_until = add_spending_session(env);
    assert_eq!(try_login(env, attacker(), 100), 'OK');
    let ping = array![Call { to: env.target, selector: selector!("ping"), calldata: [].span() }];
    assert!(session_sends(env, ping.span(), 0, valid_until).is_ok());
    warp(DAY);
    assert_eq!(try_finalize(env), 'OK');
    assert!(session_sends(env, ping.span(), 1, valid_until).is_err());
}

#[test]
fn guardians_are_not_affected() {
    let env = setup_guardians();
    assert_eq!(set_error(env, DAY), 'OK');
    let (start, new_key, _) = initiated(env);
    assert_eq!(guardians(env).get_pending_guardian_recovery().ready_at, start + RECOVERY_DELAY);
    warp(RECOVERY_DELAY);
    guardians(env)
        .finalize_guardian_recovery(kamui::signer::interface::KIND_STARK, array![new_key]);
    assert!(owners(env.account).is_owner(new_key));
}

//
// Upgrades
//

/// The next upgrade compares the period and a login that waits as well.
#[test]
fn the_state_check_of_an_upgrade_covers_it() {
    let env = setup();
    let before = upgrades(env).login_state();
    assert_eq!(set_error(env, DAY), 'OK');
    let asked = upgrades(env).login_state();
    assert!(asked != before);
    assert_eq!(set_error(env, 0), 'OK');
    assert_eq!(upgrades(env).login_state(), before);
}

/// Each stored field on its own: a later class that lost one would be noticed.
#[test]
fn the_state_check_of_an_upgrade_covers_every_field() {
    let env = setup();
    let before = upgrades(env).login_state();
    for field in array![
        selector!("Social_login_delay"), selector!("Social_login_delay_next"),
        selector!("Social_login_delay_at"), selector!("Social_pending_is_login"),
        selector!("Social_login_after_block"),
    ] {
        store(env.account, field, array![1].span());
        assert!(upgrades(env).login_state() != before);
        store(env.account, field, array![0].span());
        assert_eq!(upgrades(env).login_state(), before);
    }
}

#[test]
fn the_period_and_a_login_that_waits_survive_an_upgrade() {
    let env = with_delay(7 * DAY);
    // Under way before the login, so the login's proof is from the class that runs it.
    assert_eq!(try_login(env, attacker(), 100), 'OK');
    let ready = ready_at(env);
    upgraded(env);
    assert_eq!(delays(env).get_login_delay().delay, 7 * DAY);
    assert!(delays(env).get_login_delay().pending_is_login);
    assert_eq!(ready_at(env), ready);
    start_cheat_block_timestamp_global(ready);
    assert_eq!(try_finalize(env), 'OK');
    assert!(is_attacker_in(env));
}

/// What a stolen, unlocked device can do: with an owner key, a thief cancels every login.
/// Accepted (`contracts/README.md`): the period makes it cheaper, and it needs an owner key.
#[test]
fn a_thief_with_an_owner_key_can_cancel_every_login() {
    let env = with_delay(DAY);
    for i in 1_u64..4 {
        assert_eq!(try_login(env, new_device(), i * 100), 'OK');
        cancel(env);
    }
    warp(DAY);
    assert_eq!(try_finalize(env), 'NO_PENDING_RECOVERY');
}

/// The time counts from the block that has the request, not from the signature.
#[test]
fn a_signed_request_sent_late_still_waits() {
    let env = with_delay(3 * DAY);
    let set = Call {
        to: env.account, selector: selector!("set_login_delay"), calldata: array![0].span(),
    };
    let signed = outside(array![set].span(), 'late');
    let signature = sign_owner(env, owner_key(), signed);
    warp(60 * DAY);
    let start = now();
    stop_cheat_caller_address(env.account);
    ISRC9_V2Dispatcher { contract_address: env.account }.execute_from_outside_v2(signed, signature);
    assert_eq!(delays(env).get_login_delay().next_at, start + 3 * DAY);
}
