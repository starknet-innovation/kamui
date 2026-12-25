//! `add_owner_keep_sessions`: an owner that adds a key can leave the sessions alone. No other
//! change of the owners can.
use kamui::guardians::IGuardiansDispatcherTrait;
use kamui::owners::{
    IKeepSessionsSafeDispatcher, IKeepSessionsSafeDispatcherTrait, IOwnerKindsDispatcher,
    IOwnerKindsDispatcherTrait, IOwnersDispatcherTrait, MAX_OWNERS,
};
use kamui::session::interface::ISessionKeyManagerExtDispatcherTrait;
use kamui::signer::interface::KIND_STARK;
use kamui::social::component::ILoginDelayDispatcherTrait;
use snforge_std::signature::stark_curve::StarkCurveKeyPairImpl;
use snforge_std::signature::{KeyPair, KeyPairTrait};
use snforge_std::{start_cheat_caller_address, stop_cheat_caller_address};
use starknet::account::Call;
use super::test_guardians::{guardians, initiated, new_device, setup_guardians, warp};
use super::test_login_delay::{DAY, delays, set_error, try_login};
use super::test_override_replay::{BASE, attacker, override_proof, try_finalize, try_submit};
use super::test_sessions::{
    Env, as_owner, call, ext, new_owner_signature, owner_key, owners, recover_onto, setup,
};
use super::test_upgrade::{
    add_spending_session, announce_v2, execute_error, forward, forwarder, owner_sends, propose,
    session_sends, transfer,
};

fn device(i: felt252) -> KeyPair<felt252, felt252> {
    KeyPairTrait::from_secret_key(0xd00 + i)
}

fn add_keeping(env: Env, key: KeyPair<felt252, felt252>) -> felt252 {
    let signature = new_owner_signature(env.account, key);
    as_owner(env);
    let safe = IKeepSessionsSafeDispatcher { contract_address: env.account };
    #[feature("safe_dispatcher")]
    match safe.add_owner_keep_sessions(KIND_STARK, array![key.public_key], signature.into()) {
        Result::Ok(()) => 'OK',
        Result::Err(panic) => *panic.at(0),
    }
}

fn plays(env: Env, offset: felt252, valid_until: u64) -> bool {
    session_sends(env, array![call(env.target, selector!("ping"))].span(), offset, valid_until)
        .is_ok()
}

#[test]
fn the_session_goes_on_with_its_limits() {
    let env = setup();
    let valid_until = add_spending_session(env);
    assert!(session_sends(env, array![transfer(env, 100)].span(), 0, valid_until).is_ok());
    let epoch = ext(env).get_session_epoch();
    let anchor = owners(env.account).get_owners_anchor();
    assert_eq!(add_keeping(env, new_device()), 'OK');
    assert!(owners(env.account).is_owner(new_device().public_key));
    assert!(owners(env.account).get_owners_anchor() != anchor);
    assert_eq!(ext(env).get_session_epoch(), epoch);
    // The used nonce stays used, and 100 of 250 stay spent.
    assert!(!plays(env, 0, valid_until));
    assert!(session_sends(env, array![transfer(env, 100)].span(), 1, valid_until).is_ok());
    assert!(session_sends(env, array![transfer(env, 51)].span(), 2, valid_until).is_err());
}

#[test]
fn an_owner_approves_it_with_a_signature() {
    let env = setup();
    let valid_until = add_spending_session(env);
    let key = new_device();
    let mut calldata = array![KIND_STARK, 1, key.public_key];
    new_owner_signature(env.account, key).serialize(ref calldata);
    let add = Call {
        to: env.account, selector: selector!("add_owner_keep_sessions"), calldata: calldata.span(),
    };
    owner_sends(env, owner_key(), array![add].span(), 'add');
    assert!(owners(env.account).is_owner(key.public_key));
    assert!(plays(env, 0, valid_until));
}

/// The default: `add_owner` and `add_owner_of_kind` end every session, as before.
#[test]
fn without_the_choice_every_session_ends() {
    let env = setup();
    let valid_until = add_spending_session(env);
    let key = device(1);
    let signature = new_owner_signature(env.account, key);
    as_owner(env);
    owners(env.account).add_owner(key.public_key, signature);
    assert!(!plays(env, 0, valid_until));

    let valid_until = add_spending_session(env);
    let key = device(2);
    let signature = new_owner_signature(env.account, key);
    as_owner(env);
    IOwnerKindsDispatcher { contract_address: env.account }
        .add_owner_of_kind(KIND_STARK, array![key.public_key], signature.into());
    assert!(!plays(env, 0, valid_until));
}

/// Logins, recoveries and removals end every session, also right after a key was added that kept
/// them.
#[test]
fn a_removal_ends_them() {
    let env = setup();
    let valid_until = add_spending_session(env);
    assert_eq!(add_keeping(env, new_device()), 'OK');
    as_owner(env);
    owners(env.account).remove_owner(new_device().public_key);
    assert!(!plays(env, 0, valid_until));
}

#[test]
fn a_login_ends_them() {
    let env = setup();
    let valid_until = add_spending_session(env);
    recover_onto(env.account, new_device());
    assert!(!plays(env, 0, valid_until));
}

#[test]
fn a_finished_guardian_recovery_ends_them() {
    let env = setup_guardians();
    let (_, new_key, _) = initiated(env);
    let valid_until = add_spending_session(env);
    warp(7 * DAY);
    guardians(env).finalize_guardian_recovery(KIND_STARK, array![new_key]);
    assert!(!plays(env, 0, valid_until));
}

#[test]
fn everything_else_an_owner_change_ends_still_ends() {
    let env = setup_guardians();
    let v2 = announce_v2(env);
    let op = propose(env, owner_key(), v2, 'up');
    initiated(env);
    assert_eq!(set_error(env, DAY), 'OK');
    assert_eq!(try_submit(env, override_proof(env), BASE + 1, 'anyone'), 'OK');
    assert_eq!(add_keeping(env, new_device()), 'OK');
    assert!(!guardians(env).get_pending_guardian_recovery().active);
    assert_eq!(delays(env).get_login_delay().next_at, 0);
    warp(7 * DAY);
    assert_eq!(try_finalize(env), 'NO_PENDING_RECOVERY');
    assert_eq!(execute_error(env, op, v2), 'Ops: owners changed');
}

#[test]
fn it_keeps_the_rules_for_a_new_key() {
    let env = setup();
    // Not the key's own signature.
    let signature = new_owner_signature(env.account, attacker());
    as_owner(env);
    let safe = IKeepSessionsSafeDispatcher { contract_address: env.account };
    #[feature("safe_dispatcher")]
    let error = safe
        .add_owner_keep_sessions(KIND_STARK, array![new_device().public_key], signature.into())
        .unwrap_err();
    assert_eq!(*error.at(0), 'Owners: invalid signature');
    assert_eq!(add_keeping(env, owner_key()), 'Owners: already an owner');
    for i in 1..MAX_OWNERS {
        assert_eq!(add_keeping(env, device(i.into())), 'OK');
    }
    // It never replaces an owner.
    assert_eq!(add_keeping(env, new_device()), 'Owners: full');
}

#[test]
fn only_the_account_can_call_it() {
    let env = setup();
    let valid_until = add_spending_session(env);
    let key = new_device();
    let signature = new_owner_signature(env.account, key);
    start_cheat_caller_address(env.account, 'stranger'.try_into().unwrap());
    let safe = IKeepSessionsSafeDispatcher { contract_address: env.account };
    #[feature("safe_dispatcher")]
    let error = safe
        .add_owner_keep_sessions(KIND_STARK, array![key.public_key], signature.into())
        .unwrap_err();
    assert_eq!(*error.at(0), 'Account: unauthorized');
    stop_cheat_caller_address(env.account);
    // Nor a session, which would outlive what it did.
    let mut calldata = array![KIND_STARK, 1, key.public_key];
    signature.serialize(ref calldata);
    let add = Call {
        to: env.account, selector: selector!("add_owner_keep_sessions"), calldata: calldata.span(),
    };
    let direct = session_sends(env, array![add].span(), 0, valid_until);
    assert_eq!(*direct.unwrap_err().at(0), 'Kamui: invalid session');
    let through = session_sends(env, array![forward(forwarder(), add)].span(), 0, valid_until);
    assert_eq!(*through.unwrap_err().at(0), 'Account: unauthorized');
}

/// The epoch only moves up: a session that ended before is not brought back by a key added later.
#[test]
fn an_ended_session_stays_ended() {
    let env = setup();
    let valid_until = add_spending_session(env);
    as_owner(env);
    ext(env).revoke_all_sessions();
    assert_eq!(add_keeping(env, new_device()), 'OK');
    assert!(!plays(env, 0, valid_until));
    assert_eq!(try_login(env, attacker(), 300), 'OK');
    assert!(!plays(env, 0, valid_until));
}
