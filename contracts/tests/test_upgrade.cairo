//! An account upgraded in place, with owners, guardians, a session with spending state
//! and pending recoveries, and the attempts that must fail.
use kamui::class_list::{IAccountClassListDispatcher, IAccountClassListDispatcherTrait, LIST_DELAY};
use kamui::core::OutsideExecutionSNIP12Metadata;
use kamui::guardians::{IGuardiansDispatcherTrait, RECOVERY_DELAY};
use kamui::owners::IOwnersDispatcherTrait;
use kamui::pending_ops::{OP_EXPIRY, TIMELOCK_ADD};
use kamui::session::interface::{
    ISessionKeyManagerDispatcher, ISessionKeyManagerDispatcherTrait,
    ISessionKeyManagerExtDispatcherTrait,
};
use kamui::session::spending::{
    ISessionSpendingPolicyDispatcher, ISessionSpendingPolicyDispatcherTrait,
};
use kamui::signer::interface::KIND_STARK;
use kamui::social::component::{ISocialRecoverableDispatcher, ISocialRecoverableDispatcherTrait};
use kamui::upgrade::{
    CLASS_LIST_ADDRESS, CLASS_LIST_ADMIN, IAccountUpgradeDispatcher, IAccountUpgradeDispatcherTrait,
    IAccountUpgradeSafeDispatcher, IAccountUpgradeSafeDispatcherTrait,
};
use openzeppelin_account::extensions::src9::snip12_utils::OutsideExecutionStructHash;
use openzeppelin_interfaces::accounts::ISRC6_ID;
use openzeppelin_interfaces::introspection::{ISRC5DispatcherTrait, ISRC5LibraryDispatcher};
use openzeppelin_interfaces::src9::{
    ISRC9_V2Dispatcher, ISRC9_V2DispatcherTrait, ISRC9_V2SafeDispatcher,
    ISRC9_V2SafeDispatcherTrait, OutsideExecution,
};
use openzeppelin_utils::cryptography::snip12::OffchainMessageHash;
use snforge_std::signature::stark_curve::{StarkCurveKeyPairImpl, StarkCurveSignerImpl};
use snforge_std::signature::{KeyPair, KeyPairTrait, SignerTrait};
use snforge_std::{
    ContractClassTrait, DeclareResultTrait, declare, get_class_hash, interact_with_state,
    start_cheat_block_number, start_cheat_caller_address, start_cheat_proof_facts,
    stop_cheat_caller_address,
};
use starknet::account::Call;
use starknet::{ClassHash, ContractAddress, SyscallResultTrait, get_block_timestamp};
use super::account_v2::{IV2StateDispatcher, IV2StateDispatcherTrait};
use super::mocks::{ITargetDispatcher, ITargetDispatcherTrait};
use super::test_guardians::{
    expiry, g1, g2, guardians, initiated, new_device, setup_guardians, stark_approval, warp,
};
use super::test_sessions::{
    Env, FEE_CAP, call, default_fees, ext, new_owner_signature, owner_key, owners, recover_onto,
    recovery_facts_at, session_key, session_signature, setup, validate_raw,
};

pub fn thief() -> KeyPair<felt252, felt252> {
    KeyPairTrait::from_secret_key(0x9999)
}

pub fn class(name: ByteArray) -> ClassHash {
    *declare(name).unwrap_syscall().contract_class().class_hash
}

pub fn list() -> IAccountClassListDispatcher {
    IAccountClassListDispatcher { contract_address: CLASS_LIST_ADDRESS }
}

pub fn deploy_list() {
    let list_class = declare("AccountClassList").unwrap_syscall().contract_class();
    list_class.deploy_at(@array![CLASS_LIST_ADMIN.into()], CLASS_LIST_ADDRESS).unwrap_syscall();
    start_cheat_caller_address(CLASS_LIST_ADDRESS, CLASS_LIST_ADMIN);
}

/// The list, with the move from the account's class to V2 announced now.
pub fn announce_v2(env: Env) -> ClassHash {
    deploy_list();
    let v2 = class("KamuiAccountV2");
    list().announce(get_class_hash(env.account), v2);
    v2
}

pub fn upgrades(env: Env) -> IAccountUpgradeDispatcher {
    IAccountUpgradeDispatcher { contract_address: env.account }
}

pub fn note() -> Array<felt252> {
    array!['note']
}

pub fn outside(calls: Span<Call>, nonce: felt252) -> OutsideExecution {
    let now = get_block_timestamp();
    OutsideExecution {
        caller: 'ANY_CALLER'.try_into().unwrap(),
        nonce,
        execute_after: now - 1,
        execute_before: now + 10_000_000,
        calls,
    }
}

pub fn sign_owner(
    env: Env, key: KeyPair<felt252, felt252>, execution: OutsideExecution,
) -> Span<felt252> {
    let (r, s) = key.sign(execution.get_message_hash(env.account)).unwrap();
    array![r, s].span()
}

/// `calls` sent for `key` by a relayer, with a real owner signature and no caller cheat.
pub fn owner_sends(
    env: Env, key: KeyPair<felt252, felt252>, calls: Span<Call>, nonce: felt252,
) -> Array<Span<felt252>> {
    stop_cheat_caller_address(env.account);
    let execution = outside(calls, nonce);
    ISRC9_V2Dispatcher { contract_address: env.account }
        .execute_from_outside_v2(execution, sign_owner(env, key, execution))
}

pub fn propose_call(env: Env, new_class: ClassHash) -> Call {
    let mut calldata = array![new_class.into()];
    note().serialize(ref calldata);
    Call { to: env.account, selector: selector!("propose_upgrade"), calldata: calldata.span() }
}

/// Proposed through a real owner-signed outside execution.
pub fn propose(
    env: Env, key: KeyPair<felt252, felt252>, new_class: ClassHash, nonce: felt252,
) -> felt252 {
    let answers = owner_sends(env, key, array![propose_call(env, new_class)].span(), nonce);
    *(*answers.at(0)).at(0)
}

#[feature("safe_dispatcher")]
pub fn execute_error(env: Env, op: felt252, new_class: ClassHash) -> felt252 {
    stop_cheat_caller_address(env.account);
    let result = IAccountUpgradeSafeDispatcher { contract_address: env.account }
        .execute_upgrade(op, new_class, note());
    match result {
        Ok(_) => 'no error',
        Err(data) => *data.at(0),
    }
}

pub fn execute(env: Env, op: felt252, new_class: ClassHash) {
    stop_cheat_caller_address(env.account);
    upgrades(env).execute_upgrade(op, new_class, note());
}

pub fn upgraded(env: Env) -> ClassHash {
    let v2 = announce_v2(env);
    let op = propose(env, owner_key(), v2, 'up');
    warp(TIMELOCK_ADD);
    execute(env, op, v2);
    v2
}

pub fn owner_validates(env: Env, key: KeyPair<felt252, felt252>) -> bool {
    let (r, s) = key.sign(0x999).unwrap();
    let calls = array![call(env.target, selector!("ping"))];
    validate_raw(env, calls, array![r, s].span(), 0x999, 0) == starknet::VALIDATED
}

pub fn transfer(env: Env, amount: felt252) -> Call {
    Call {
        to: env.target, selector: selector!("transfer"), calldata: array![0x1, amount, 0].span(),
    }
}

fn session_execution(
    env: Env, calls: Span<Call>, offset: felt252, valid_until: u64,
) -> (OutsideExecution, Span<felt252>) {
    let base = ext(env).get_session_nonce_base(session_key().public_key);
    let execution = outside(calls, base + offset);
    let hash = execution.get_message_hash(env.account);
    (execution, session_signature(session_key(), hash, valid_until.into()))
}

#[feature("safe_dispatcher")]
pub fn session_sends(
    env: Env, calls: Span<Call>, offset: felt252, valid_until: u64,
) -> Result<Array<Span<felt252>>, Array<felt252>> {
    let (execution, signature) = session_execution(env, calls, offset, valid_until);
    stop_cheat_caller_address(env.account);
    ISRC9_V2SafeDispatcher { contract_address: env.account }
        .execute_from_outside_v2(execution, signature)
}

/// A session with no whitelist, valid for 40 days, 20 calls, limited to 100 per call and 250 per
/// 40-day window on the target.
pub fn add_spending_session(env: Env) -> u64 {
    default_fees(env);
    let valid_until = get_block_timestamp() + 3_456_000;
    start_cheat_caller_address(env.account, env.account);
    ISessionKeyManagerDispatcher { contract_address: env.account }
        .add_or_update_session_key(session_key().public_key, valid_until, 20, FEE_CAP, array![]);
    ISessionSpendingPolicyDispatcher { contract_address: env.account }
        .set_spending_policy(session_key().public_key, env.target, 100, 250, 3_456_000);
    valid_until
}

//
// What survives
//

#[test]
fn everything_survives_an_upgrade_in_place() {
    let env = setup_guardians();
    let v2 = announce_v2(env);
    // Two guardians, threshold 2 and a pending guardian recovery.
    let (t0, new_key, _) = initiated(env);
    let valid_until = add_spending_session(env);
    assert!(session_sends(env, array![transfer(env, 100)].span(), 0, valid_until).is_ok());
    // Signed before the upgrade, sent after it.
    let unsent = outside(array![call(env.target, selector!("ping"))].span(), 'unsent');
    let unsent_signature = sign_owner(env, owner_key(), unsent);

    let anchor = owners(env.account).get_owners_anchor();
    let op = propose(env, owner_key(), v2, 'up');
    warp(TIMELOCK_ADD);
    execute(env, op, v2);

    assert_eq!(get_class_hash(env.account), v2);
    let (from, stored) = IV2StateDispatcher { contract_address: env.account }.v2_state();
    assert_eq!((from, stored), (1, 'note'));
    // Owners.
    assert_eq!(owners(env.account).get_owners(), array![owner_key().public_key]);
    assert_eq!(owners(env.account).get_owners_anchor(), anchor);
    assert!(owner_validates(env, owner_key()));
    // Guardians.
    assert_eq!(guardians(env).get_guardian_count(), 2);
    assert_eq!(guardians(env).get_guardian_threshold(), 2);
    // The session, its used nonce and what it already spent: 100 of 250.
    assert!(session_sends(env, array![transfer(env, 1)].span(), 0, valid_until).is_err());
    assert!(session_sends(env, array![transfer(env, 100)].span(), 1, valid_until).is_ok());
    assert!(session_sends(env, array![transfer(env, 51)].span(), 2, valid_until).is_err());
    assert!(session_sends(env, array![transfer(env, 50)].span(), 2, valid_until).is_ok());
    // An owner's outside execution signed before, and no replay of one used before.
    let src9 = ISRC9_V2Dispatcher { contract_address: env.account };
    assert!(!src9.is_valid_outside_execution_nonce('up'));
    src9.execute_from_outside_v2(unsent, unsent_signature);
    assert_eq!(ITargetDispatcher { contract_address: env.target }.count(), 4);
    // The guardian recovery started before the upgrade finishes under the new class.
    assert_eq!(guardians(env).get_pending_guardian_recovery().ready_at, t0 + RECOVERY_DELAY);
    warp(RECOVERY_DELAY);
    guardians(env).finalize_guardian_recovery(KIND_STARK, array![new_key]);
    assert!(owners(env.account).is_owner(new_key));
}

#[test]
fn an_override_recovery_queued_before_finishes_after() {
    let env = setup();
    let key = new_device();
    start_cheat_proof_facts(env.account, recovery_facts_at(env.account, key.public_key, 10, true));
    start_cheat_block_number(env.account, 11);
    stop_cheat_caller_address(env.account);
    let social = ISocialRecoverableDispatcher { contract_address: env.account };
    social.recover(key.public_key, array![].span());
    upgraded(env);
    warp(RECOVERY_DELAY);
    social.finalize_override_recovery(key.public_key, new_owner_signature(env.account, key));
    assert!(owners(env.account).is_owner(key.public_key));
}

#[test]
fn guardian_approvals_signed_before_start_a_recovery_after() {
    let env = setup_guardians();
    let _ = initiated(env);
    start_cheat_caller_address(env.account, env.account);
    guardians(env).cancel_guardian_recovery();
    let v2 = announce_v2(env);
    let op = propose(env, owner_key(), v2, 'up');
    warp(TIMELOCK_ADD);
    let key = new_device().public_key;
    let expires_at = expiry();
    let approvals = array![
        stark_approval(env, 0, g1(), key, expires_at),
        stark_approval(env, 1, g2(), key, expires_at),
    ];
    execute(env, op, v2);
    guardians(env).initiate_guardian_recovery(KIND_STARK, array![key], expires_at, approvals);
    assert!(guardians(env).get_pending_guardian_recovery().active);
}

#[test]
fn a_login_proof_made_after_the_upgrade_works() {
    let env = setup();
    start_cheat_block_number(env.account, 50);
    upgraded(env);
    let key = new_device();
    start_cheat_proof_facts(env.account, recovery_facts_at(env.account, key.public_key, 51, false));
    start_cheat_block_number(env.account, 52);
    ISocialRecoverableDispatcher { contract_address: env.account }
        .recover(key.public_key, new_owner_signature(env.account, key));
    assert!(owners(env.account).is_owner(key.public_key));
}

#[test]
#[should_panic(expected: 'UPGRADED_SINCE_PROOF')]
fn a_login_proof_made_by_the_old_class_is_refused() {
    let env = setup();
    start_cheat_block_number(env.account, 50);
    upgraded(env);
    let key = new_device();
    start_cheat_proof_facts(env.account, recovery_facts_at(env.account, key.public_key, 50, false));
    start_cheat_block_number(env.account, 52);
    ISocialRecoverableDispatcher { contract_address: env.account }
        .recover(key.public_key, new_owner_signature(env.account, key));
}

//
// Delay, cancel, owner changes
//

#[test]
fn not_before_the_delay() {
    let env = setup();
    let v2 = announce_v2(env);
    let op = propose(env, owner_key(), v2, 'up');
    warp(TIMELOCK_ADD - 1);
    assert_eq!(execute_error(env, op, v2), 'Ops: timelock not met');
    warp(1);
    execute(env, op, v2);
}

#[test]
fn both_delays_count() {
    let env = setup();
    let v2 = announce_v2(env);
    let op = propose(env, owner_key(), v2, 'up');
    // Withdrawn and announced again: the list's delay restarts, the account's does not.
    warp(LIST_DELAY / 2);
    list().withdraw(get_class_hash(env.account), v2);
    warp(LIST_DELAY / 2);
    assert_eq!(execute_error(env, op, v2), 'Upgrade: class not listed');
    list().announce(get_class_hash(env.account), v2);
    assert_eq!(execute_error(env, op, v2), 'Upgrade: list delay not met');
    warp(LIST_DELAY);
    execute(env, op, v2);
}

#[test]
fn not_after_a_cancel_and_not_after_the_window() {
    let env = setup();
    let v2 = announce_v2(env);
    let op = propose(env, owner_key(), v2, 'up');
    let cancel = Call {
        to: env.account, selector: selector!("cancel_upgrade"), calldata: array![op].span(),
    };
    owner_sends(env, owner_key(), array![cancel].span(), 'cancel');
    warp(TIMELOCK_ADD);
    assert_eq!(execute_error(env, op, v2), 'Ops: cancelled');
    let op = propose(env, owner_key(), v2, 'up again');
    warp(TIMELOCK_ADD + OP_EXPIRY + 1);
    assert_eq!(execute_error(env, op, v2), 'Ops: expired');
}

#[test]
fn a_newly_added_owner_waits_and_the_first_owner_cancels() {
    let env = setup();
    let v2 = announce_v2(env);
    warp(LIST_DELAY);
    // A stolen login adds the thief's key, which proposes at once.
    recover_onto(env.account, thief());
    let op = propose(env, thief(), v2, 'thief');
    assert_eq!(execute_error(env, op, v2), 'Ops: timelock not met');
    let cancel = Call {
        to: env.account, selector: selector!("cancel_upgrade"), calldata: array![op].span(),
    };
    owner_sends(env, owner_key(), array![cancel].span(), 'cancel');
    warp(TIMELOCK_ADD);
    assert_eq!(execute_error(env, op, v2), 'Ops: cancelled');
}

#[test]
fn an_owner_change_kills_a_ready_upgrade() {
    let env = setup();
    let v2 = announce_v2(env);
    let op = propose(env, owner_key(), v2, 'up');
    warp(TIMELOCK_ADD);
    recover_onto(env.account, thief());
    assert_eq!(execute_error(env, op, v2), 'Ops: owners changed');
}

//
// Sessions and other paths
//

fn upgrade_selectors() -> Array<felt252> {
    array![
        selector!("upgrade"), selector!("propose_upgrade"), selector!("cancel_upgrade"),
        selector!("execute_upgrade"), selector!("upgrade_and_call"), selector!("migrate_account"),
    ]
}

#[test]
fn a_session_never_validates_an_upgrade_call() {
    let env = setup();
    let v2 = announce_v2(env);
    let valid_until = add_spending_session(env);
    for selector in upgrade_selectors() {
        // On the account, and on any other contract.
        for to in array![env.account, env.target] {
            let calls = array![
                call(env.target, selector!("ping")),
                Call { to, selector, calldata: propose_call(env, v2).calldata },
            ];
            let signature = session_signature(session_key(), 0xabc, valid_until.into());
            assert_eq!(validate_raw(env, calls.clone(), signature, 0xabc, 1), 0);
            let result = session_sends(env, calls.span(), 0, valid_until);
            assert_eq!(*result.unwrap_err().at(0), 'Kamui: invalid session');
        }
    }
}

pub fn forwarder() -> ContractAddress {
    let forwarder_class = declare("Forwarder").unwrap_syscall().contract_class();
    let (address, _) = forwarder_class.deploy(@array![]).unwrap_syscall();
    address
}

pub fn forward(via: ContractAddress, inner: Call) -> Call {
    let mut calldata = array![inner.to.into(), inner.selector];
    inner.calldata.serialize(ref calldata);
    Call { to: via, selector: selector!("forward"), calldata: calldata.span() }
}

#[test]
fn a_session_going_through_another_contract_cannot_propose_cancel_or_migrate() {
    let env = setup();
    let v2 = announce_v2(env);
    let valid_until = add_spending_session(env);
    let via = forwarder();
    let op = propose(env, owner_key(), v2, 'up');
    let cancel = Call {
        to: env.account, selector: selector!("cancel_upgrade"), calldata: array![op].span(),
    };
    let migrate = Call {
        to: env.account, selector: selector!("migrate_account"), calldata: array![0].span(),
    };
    for inner in array![propose_call(env, v2), cancel, migrate] {
        // The names are not visible to the blocklist: only the caller check stops these.
        let result = session_sends(env, array![forward(via, inner)].span(), 0, valid_until);
        assert_eq!(*result.unwrap_err().at(0), 'Account: unauthorized');
    }
}

#[test]
fn a_session_can_only_trigger_an_upgrade_an_owner_approved_and_nothing_else_changes() {
    let env = setup();
    let v2 = announce_v2(env);
    let valid_until = add_spending_session(env);
    let via = forwarder();
    let op = propose(env, owner_key(), v2, 'up');
    let mut calldata = array![op, v2.into()];
    note().serialize(ref calldata);
    let inner = Call {
        to: env.account, selector: selector!("execute_upgrade"), calldata: calldata.span(),
    };
    let calls = array![transfer(env, 100), forward(via, inner), transfer(env, 100)].span();
    assert_eq!(
        *session_sends(env, calls, 0, valid_until).unwrap_err().at(0), 'Ops: timelock not met',
    );
    warp(TIMELOCK_ADD);
    // The class changes in the middle of the session's multicall. The rest still runs, and both
    // transfers count.
    assert!(session_sends(env, calls, 0, valid_until).is_ok());
    assert_eq!(get_class_hash(env.account), v2);
    let policy = ISessionSpendingPolicyDispatcher { contract_address: env.account }
        .get_spending_policy(session_key().public_key, env.target);
    assert_eq!(policy.spent_in_window, 200);
    assert!(session_sends(env, array![transfer(env, 51)].span(), 1, valid_until).is_err());
}

#[test]
#[feature("safe_dispatcher")]
fn a_v0_meta_transaction_cannot_reach_execute() {
    let env = setup();
    let v2 = announce_v2(env);
    default_fees(env);
    stop_cheat_caller_address(env.account);
    snforge_std::stop_cheat_transaction_version(env.account);
    let mut data = array![];
    array![propose_call(env, v2)].serialize(ref data);
    let mut calldata = array![env.account.into()];
    data.serialize(ref calldata);
    let result = starknet::syscalls::call_contract_syscall(
        forwarder(), selector!("meta"), calldata.span(),
    );
    assert_eq!(*result.unwrap_err().at(0), 'Kamui: invalid tx version');
}

#[test]
#[feature("safe_dispatcher")]
fn a_stranger_can_do_nothing_early() {
    let env = setup();
    let v2 = announce_v2(env);
    start_cheat_caller_address(env.account, 'stranger'.try_into().unwrap());
    let safe = IAccountUpgradeSafeDispatcher { contract_address: env.account };
    assert_eq!(*safe.propose_upgrade(v2, note()).unwrap_err().at(0), 'Account: unauthorized',);
    assert_eq!(*safe.cancel_upgrade(1).unwrap_err().at(0), 'Account: unauthorized');
    assert_eq!(*safe.migrate_account(note()).unwrap_err().at(0), 'Account: unauthorized');
    assert_eq!(*safe.execute_upgrade(1, v2, note()).unwrap_err().at(0), 'Ops: unknown op');
}

//
// Which classes
//

#[test]
#[should_panic(expected: 'Upgrade: class not listed')]
fn an_unlisted_class_cannot_be_proposed() {
    let env = setup();
    deploy_list();
    propose(env, owner_key(), class("KamuiAccountV2"), 'up');
}

#[test]
#[should_panic(expected: 'Upgrade: class not listed')]
fn going_back_to_the_old_class_is_not_listed() {
    let env = setup();
    let v1 = get_class_hash(env.account);
    upgraded(env);
    propose(env, owner_key(), v1, 'back');
}

#[test]
fn going_back_is_refused_even_when_listed() {
    let env = setup();
    let v1 = get_class_hash(env.account);
    let v2 = upgraded(env);
    list().announce(v2, v1);
    let op = propose(env, owner_key(), v1, 'back');
    warp(TIMELOCK_ADD);
    assert_eq!(execute_error(env, op, v1), 'Upgrade: not a newer version');
}

#[test]
fn a_listed_class_that_is_not_an_account_is_refused() {
    let env = setup();
    deploy_list();
    let wrong = class("JwkRegistry");
    list().announce(get_class_hash(env.account), wrong);
    let op = propose(env, owner_key(), wrong, 'up');
    warp(TIMELOCK_ADD);
    assert_eq!(execute_error(env, op, wrong), 'ENTRYPOINT_NOT_FOUND');
}

/// `EagerClass` writes to the account when it is asked for its version. A proposal runs nothing of
/// the new class. Once the delays are over it is refused, because it cannot answer as an account.
#[test]
fn a_listed_class_runs_nothing_before_the_delays_are_over() {
    let env = setup();
    deploy_list();
    let v1 = get_class_hash(env.account);
    let eager = class("EagerClass");
    list().announce(v1, eager);
    let anchor = owners(env.account).get_owners_anchor();
    let op = propose(env, owner_key(), eager, 'up');
    assert_eq!(owners(env.account).get_owners_anchor(), anchor);
    assert_eq!(execute_error(env, op, eager), 'Ops: timelock not met');
    assert_eq!(owners(env.account).get_owners_anchor(), anchor);
    assert_eq!(get_class_hash(env.account), v1);
    warp(TIMELOCK_ADD);
    assert_eq!(execute_error(env, op, eager), 'ENTRYPOINT_NOT_FOUND');
    assert_eq!(owners(env.account).get_owners_anchor(), anchor);
    assert_eq!(get_class_hash(env.account), v1);
}

/// Why the check is a constant and not SRC-5: asked through a library call, a class that is not
/// an account answers from the account's own storage.
#[test]
fn an_src5_check_through_a_library_call_proves_nothing() {
    let env = setup();
    let registry = class("JwkRegistry");
    let fooled = interact_with_state(
        env.account,
        || ISRC5LibraryDispatcher { class_hash: registry }.supports_interface(ISRC6_ID),
    );
    assert!(fooled);
}

#[test]
fn a_class_that_loses_the_owners_is_rolled_back() {
    let env = setup();
    deploy_list();
    let v1 = get_class_hash(env.account);
    let bad = class("RenamedStorage");
    list().announce(v1, bad);
    let op = propose(env, owner_key(), bad, 'up');
    warp(TIMELOCK_ADD);
    assert_eq!(execute_error(env, op, bad), 'Upgrade: state lost');
}

#[test]
#[should_panic(expected: 'Upgrade: already migrated')]
fn an_owner_cannot_run_the_migration_again() {
    let env = setup();
    upgraded(env);
    let mut calldata = array![];
    array!['other'].serialize(ref calldata);
    let again = Call {
        to: env.account, selector: selector!("migrate_account"), calldata: calldata.span(),
    };
    owner_sends(env, owner_key(), array![again].span(), 'again');
}

// The op names the class it starts from, so under V2 it no longer matches at all.
#[test]
#[should_panic(expected: 'Ops: payload mismatch')]
fn an_executed_upgrade_cannot_run_twice() {
    let env = setup();
    let v2 = announce_v2(env);
    let op = propose(env, owner_key(), v2, 'up');
    warp(TIMELOCK_ADD);
    execute(env, op, v2);
    execute(env, op, v2);
}
