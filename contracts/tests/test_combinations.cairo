//! What happens where two parts of the class meet: upgrades with every kind of owner, with
//! recoveries and sessions in place, and RSA-4096 logins across an upgrade.
use kamui::class_list::{
    IAccountClassListDispatcherTrait, IAccountClassListSafeDispatcher,
    IAccountClassListSafeDispatcherTrait, LIST_DELAY,
};
use kamui::core::OutsideExecutionSNIP12Metadata;
use kamui::guardians::{
    IGuardiansDispatcherTrait, IGuardiansSafeDispatcher, IGuardiansSafeDispatcherTrait,
    RECOVERY_DELAY as GUARDIAN_DELAY,
};
use kamui::jwt::registry::IJwkRegistry4096DispatcherTrait;
use kamui::owners::IOwnersDispatcherTrait;
use kamui::pending_ops::{PendingOpsComponent, TIMELOCK_ADD};
use kamui::session::interface::ISessionKeyManagerExtDispatcherTrait;
use kamui::session::spending::{
    ISessionSpendingPolicyDispatcher, ISessionSpendingPolicyDispatcherTrait,
};
use kamui::signer::interface::{
    KIND_EIP191_SECP256K1, KIND_STARK, KIND_STARK_SNIP12, KIND_WEBAUTHN_P256,
};
use kamui::social::component::{
    ISocialRecoverableDispatcher, ISocialRecoverableDispatcherTrait,
    ISocialRecoverableSafeDispatcher, ISocialRecoverableSafeDispatcherTrait, RECOVERY_DELAY,
};
use kamui::upgrade::{
    ACCOUNT_CLASS_MAGIC, AccountUpgradeComponent, CLASS_LIST_ADDRESS,
    IAccountUpgradeDispatcherTrait, IAccountUpgradeSafeDispatcher,
    IAccountUpgradeSafeDispatcherTrait,
};
use openzeppelin_account::extensions::src9::snip12_utils::OutsideExecutionStructHash;
use openzeppelin_interfaces::src9::{ISRC9_V2Dispatcher, ISRC9_V2DispatcherTrait, ISRC9_V2_ID};
use openzeppelin_utils::cryptography::snip12::OffchainMessageHash;
use snforge_std::signature::SignerTrait;
use snforge_std::signature::stark_curve::{StarkCurveKeyPairImpl, StarkCurveSignerImpl};
use snforge_std::{
    ContractClassTrait, DeclareResultTrait, EventSpyAssertionsTrait, declare, get_class_hash, load,
    mock_call, spy_events, start_cheat_block_number, start_cheat_block_timestamp,
    start_cheat_caller_address, start_cheat_chain_id_global, start_cheat_proof_facts,
    stop_cheat_block_timestamp, stop_cheat_caller_address,
};
use starknet::account::Call;
use starknet::{ClassHash, ContractAddress, SyscallResultTrait};
use super::test_guardians::{
    add_stark_guardian, g1, g2, guardians, initiated, new_device, setup_guardians, warp,
};
use super::test_override_replay::attacker;
use super::test_rsa4096::{
    NEW_KEY, TOKEN_NOW, deploy_account, deploy_owned, discord_aud, discord_identity, facts_of, keys,
    prove as prove_4096, token as token_4096,
};
use super::test_sessions::{
    Env, IDENTITY, call, deploy_registry, ext, new_owner_signature, owner_key, owners, recover_onto,
    recovery_facts_at, session_key, session_signature, setup, validate_raw,
};
use super::test_signers::{
    CHAIN_ID, add_bramble, add_passkey, bramble_approval, envelope, passkey, passkey_payload,
};
use super::test_signers_secp256k1::{add_eip191_owner, eth_key, eth_sign, personal_sign_digest};
use super::test_upgrade::{
    add_spending_session, announce_v2, class, deploy_list, execute, execute_error, forward,
    forwarder, list, outside, owner_sends, propose, propose_call, session_sends, transfer, upgraded,
    upgrades,
};

fn social(account: ContractAddress) -> ISocialRecoverableDispatcher {
    ISocialRecoverableDispatcher { contract_address: account }
}

fn env_of(account: ContractAddress) -> Env {
    let target_class = declare("Target").unwrap_syscall().contract_class();
    let (target, _) = target_class.deploy(@array![]).unwrap_syscall();
    Env { account, target, other: target }
}

#[feature("safe_dispatcher")]
fn recover_error(
    account: ContractAddress, new_key: felt252, facts: Span<felt252>, block: u64,
) -> felt252 {
    start_cheat_proof_facts(account, facts);
    start_cheat_block_number(account, block);
    stop_cheat_caller_address(account);
    let safe = ISocialRecoverableSafeDispatcher { contract_address: account };
    match safe.recover(new_key, array![].span()) {
        Ok(_) => 'OK',
        Err(e) => *e.at(0),
    }
}

/// One raw storage value by variable name.
fn raw(account: ContractAddress, name: felt252) -> felt252 {
    *load(account, name, 1).at(0)
}

//
// Every kind of owner
//

/// Slot 0 STARK, 1 passkey, 2 Starknet wallet, 3 Ethereum wallet.
fn setup_four_owners() -> Env {
    let env = setup_guardians();
    add_passkey(env);
    add_bramble(env);
    let commitment = add_eip191_owner_at_3(env);
    assert!(owners(env.account).is_owner(commitment));
    env
}

fn add_eip191_owner_at_3(env: Env) -> felt252 {
    add_eip191_owner(env)
}

fn signed_by(env: Env, slot: u32, hash: felt252) -> Span<felt252> {
    if slot == 0 {
        let (r, s) = owner_key().sign(hash).unwrap();
        array![r, s].span()
    } else if slot == 1 {
        envelope(1, KIND_WEBAUTHN_P256, passkey_payload(passkey(), hash).span()).span()
    } else if slot == 2 {
        envelope(2, KIND_STARK_SNIP12, bramble_approval(env.account, hash).span()).span()
    } else {
        let payload = eth_sign(eth_key(), personal_sign_digest(hash));
        envelope(3, KIND_EIP191_SECP256K1, payload.span()).span()
    }
}

fn slot_validates(env: Env, slot: u32) -> bool {
    let calls = array![call(env.target, selector!("ping"))];
    validate_raw(env, calls, signed_by(env, slot, 0xfeed), 0xfeed, 1) == starknet::VALIDATED
}

fn sent_by_slot(env: Env, slot: u32, calls: Span<Call>, nonce: felt252) -> Array<Span<felt252>> {
    stop_cheat_caller_address(env.account);
    let execution = outside(calls, nonce);
    let signature = signed_by(env, slot, execution.get_message_hash(env.account));
    ISRC9_V2Dispatcher { contract_address: env.account }
        .execute_from_outside_v2(execution, signature)
}

/// The owner in `slot` alone approves the upgrade. Afterwards all four owners still sign.
fn upgrade_approved_by(slot: u32) {
    let env = setup_four_owners();
    let before = owners(env.account).get_owners();
    let v2 = announce_v2(env);
    let answers = sent_by_slot(env, slot, array![propose_call(env, v2)].span(), 'up');
    let op = *(*answers.at(0)).at(0);
    warp(TIMELOCK_ADD);
    execute(env, op, v2);
    assert_eq!(get_class_hash(env.account), v2);
    assert_eq!(owners(env.account).get_owners(), before);
    for i in 0_u32..4 {
        assert!(slot_validates(env, i), "slot {} after an upgrade by {}", i, slot);
    }
}

#[test]
fn a_stark_owner_upgrades_an_account_with_four_kinds() {
    upgrade_approved_by(0);
}
#[test]
fn a_passkey_owner_upgrades_an_account_with_four_kinds() {
    upgrade_approved_by(1);
}
#[test]
fn a_starknet_wallet_owner_upgrades_an_account_with_four_kinds() {
    upgrade_approved_by(2);
}
#[test]
fn an_ethereum_wallet_owner_upgrades_an_account_with_four_kinds() {
    upgrade_approved_by(3);
}

#[test]
fn a_passkey_only_account_upgrades_and_still_signs() {
    let env = setup_guardians();
    add_passkey(env);
    start_cheat_caller_address(env.account, env.account);
    owners(env.account).remove_owner(owner_key().public_key);
    let v2 = announce_v2(env);
    let answers = sent_by_slot(env, 1, array![propose_call(env, v2)].span(), 'up');
    warp(TIMELOCK_ADD);
    execute(env, *(*answers.at(0)).at(0), v2);
    assert!(slot_validates(env, 1));
    assert!(!slot_validates(env, 0));
}

/// Any other owner cancels what one owner approved.
#[test]
fn an_ethereum_owner_cancels_what_a_passkey_owner_approved() {
    let env = setup_four_owners();
    let v2 = announce_v2(env);
    let answers = sent_by_slot(env, 1, array![propose_call(env, v2)].span(), 'up');
    let op = *(*answers.at(0)).at(0);
    let cancel = Call {
        to: env.account, selector: selector!("cancel_upgrade"), calldata: array![op].span(),
    };
    sent_by_slot(env, 3, array![cancel].span(), 'cancel');
    warp(TIMELOCK_ADD);
    assert_eq!(execute_error(env, op, v2), 'Ops: cancelled');
}

//
// Everything pending at once
//

/// Four owners, two guardians, a guardian recovery and an override recovery both pending, a
/// session that spent part of its limit. The upgrade changes none of it.
#[test]
fn guardian_and_override_recoveries_and_a_spent_session_cross_an_upgrade_together() {
    let env = setup_four_owners();
    let v2 = announce_v2(env);
    let (t0, _, _) = initiated(env);
    let valid_until = add_spending_session(env);
    assert!(session_sends(env, array![transfer(env, 100)].span(), 0, valid_until).is_ok());
    let thief = attacker().public_key;
    let facts = recovery_facts_at(env.account, thief, 10, true);
    assert_eq!(recover_error(env.account, thief, facts, 11), 'OK');
    let names = array![
        selector!("Social_identity"), selector!("Social_original_aud"),
        selector!("Social_last_recovery"), selector!("Social_pending_recovery"),
        selector!("Social_pending_ready_at"), selector!("Social_pending_revocation_count"),
        selector!("Social_override_after_block"), selector!("Owners_counter"),
        selector!("Owners_anchor"), selector!("Session_epoch"), selector!("Pending_count"),
        selector!("Pending_generation"), selector!("Guardians_count"),
        selector!("Guardians_threshold"), selector!("Guardians_version"),
        selector!("Guardians_recovery_nonce"), selector!("Guardians_last_initiated_at"),
    ];
    let op = propose(env, owner_key(), v2, 'up');
    let mut before = array![];
    for name in names.span() {
        before.append(raw(env.account, *name));
    }
    assert!(raw(env.account, selector!("Social_pending_recovery")) != 0);
    assert_eq!(raw(env.account, selector!("Social_override_after_block")), 10);
    let recovery = guardians(env).get_pending_guardian_recovery();
    warp(TIMELOCK_ADD);
    execute(env, op, v2);
    let mut after = array![];
    for name in names.span() {
        after.append(raw(env.account, *name));
    }
    assert_eq!(after, before);
    assert_eq!(guardians(env).get_pending_guardian_recovery(), recovery);
    assert_eq!(recovery.ready_at, t0 + GUARDIAN_DELAY);
    // The session: 100 of 250 spent.
    let policy = ISessionSpendingPolicyDispatcher { contract_address: env.account }
        .get_spending_policy(session_key().public_key, env.target);
    assert_eq!(policy.spent_in_window, 100);
    assert!(session_sends(env, array![transfer(env, 100)].span(), 1, valid_until).is_ok());
    assert!(session_sends(env, array![transfer(env, 51)].span(), 2, valid_until).is_err());
    // Under the new class an owner still stops both recoveries.
    start_cheat_caller_address(env.account, env.account);
    guardians(env).cancel_guardian_recovery();
    social(env.account).cancel_override_recovery();
    assert!(!guardians(env).get_pending_guardian_recovery().active);
    assert_eq!(raw(env.account, selector!("Social_pending_recovery")), 0);
}

/// A finished recovery changes the owners, so it ends an upgrade they approved.
#[test]
fn a_finished_guardian_recovery_kills_a_pending_upgrade() {
    let env = setup_guardians();
    let v2 = announce_v2(env);
    let (_, new_key, _) = initiated(env);
    warp(GUARDIAN_DELAY - TIMELOCK_ADD);
    let op = propose(env, owner_key(), v2, 'up');
    warp(TIMELOCK_ADD);
    guardians(env).finalize_guardian_recovery(KIND_STARK, array![new_key]);
    assert_eq!(execute_error(env, op, v2), 'Ops: owners changed');
}

#[test]
fn a_finished_override_kills_a_pending_upgrade() {
    let env = setup();
    let v2 = announce_v2(env);
    let key = new_device();
    let first = propose(env, owner_key(), v2, 'up');
    let facts = recovery_facts_at(env.account, key.public_key, 10, true);
    assert_eq!(recover_error(env.account, key.public_key, facts, 11), 'OK');
    warp(RECOVERY_DELAY);
    // Still valid: 7 days are inside the 14.
    let signature = new_owner_signature(env.account, key);
    social(env.account).finalize_override_recovery(key.public_key, signature);
    assert_eq!(execute_error(env, first, v2), 'Ops: owners changed');
}

#[test]
fn adding_or_removing_an_owner_kills_a_pending_upgrade() {
    let env = setup();
    let v2 = announce_v2(env);
    let op = propose(env, owner_key(), v2, 'one');
    let signature = new_owner_signature(env.account, new_device());
    start_cheat_caller_address(env.account, env.account);
    owners(env.account).add_owner(new_device().public_key, signature);
    warp(TIMELOCK_ADD);
    assert_eq!(execute_error(env, op, v2), 'Ops: owners changed');
    let op = propose(env, owner_key(), v2, 'two');
    start_cheat_caller_address(env.account, env.account);
    owners(env.account).remove_owner(new_device().public_key);
    warp(TIMELOCK_ADD);
    assert_eq!(execute_error(env, op, v2), 'Ops: owners changed');
}

/// Guardians cannot hold an upgrade back.
#[test]
fn a_guardian_change_leaves_a_pending_upgrade_alone_and_a_proposal_crosses_it() {
    let env = setup_guardians();
    let v2 = announce_v2(env);
    let op = propose(env, owner_key(), v2, 'up');
    start_cheat_caller_address(env.account, env.account);
    let guardian_op = guardians(env).propose_add_guardian(KIND_STARK, array![g2().public_key], 1);
    add_stark_guardian(env, g1(), 1); // waits 48 hours
    execute(env, op, v2);
    // Proposed under the old class, executed under the new one.
    start_cheat_caller_address(env.account, env.account);
    guardians(env).execute_add_guardian(guardian_op, KIND_STARK, array![g2().public_key], 1);
    assert_eq!(guardians(env).get_guardian_count(), 2);
}

/// Upgrade and guardian proposals share one queue. Neither side cancels or runs the other's.
#[test]
#[feature("safe_dispatcher")]
fn upgrade_and_guardian_proposals_do_not_mix() {
    let env = setup_guardians();
    let v2 = announce_v2(env);
    let upgrade_op = propose(env, owner_key(), v2, 'up');
    start_cheat_caller_address(env.account, env.account);
    let guardian_op = guardians(env).propose_add_guardian(KIND_STARK, array![g1().public_key], 1);
    let safe = IAccountUpgradeSafeDispatcher { contract_address: env.account };
    assert_eq!(*safe.cancel_upgrade(guardian_op).unwrap_err().at(0), 'Upgrade: not an upgrade op',);
    let safe_guardians = IGuardiansSafeDispatcher { contract_address: env.account };
    assert!(safe_guardians.cancel_guardians_op(upgrade_op).is_err());
    warp(TIMELOCK_ADD);
    assert_eq!(execute_error(env, guardian_op, v2), 'Ops: wrong kind');
    execute(env, upgrade_op, v2);
}

//
// An account before its first login
//

/// Nobody can approve for an account that has no owner yet.
#[test]
fn an_account_with_no_owner_cannot_be_upgraded_by_anyone() {
    start_cheat_chain_id_global(CHAIN_ID);
    deploy_registry();
    warp(1_000);
    let env = env_of(deploy_account("aud", IDENTITY));
    let v2 = announce_v2(env);
    warp(LIST_DELAY);
    assert_eq!(execute_error(env, 0, v2), 'Ops: unknown op');
    recover_onto(env.account, owner_key());
    let op = propose(env, owner_key(), v2, 'up');
    warp(TIMELOCK_ADD);
    execute(env, op, v2);
}

//
// RSA-4096 logins across an upgrade
//

#[test]
fn a_4096_proof_made_before_an_upgrade_is_refused_and_a_new_one_works() {
    start_cheat_chain_id_global(CHAIN_ID);
    let t = token_4096("combined/list");
    // The first owner signed in 1,000 seconds before the token was issued.
    warp(TOKEN_NOW - 1_100);
    deploy_registry();
    keys().set_key_4096(kamui::jwt::types::Issuer::Discord, t.kid.clone(), t.modulus);
    let env = env_of(deploy_owned(discord_aud(), discord_identity(), owner_key()));
    warp(1_100);
    // The real `prove_jwt` accepts the token under the old class.
    assert_eq!(prove_4096(env.account, t.clone()), 'OK');
    let anchor = owners(env.account).get_owners_anchor();
    let old = facts_of(env.account, discord_identity(), anchor, 50, 0);
    start_cheat_block_number(env.account, 60);
    upgraded(env);
    assert_eq!(recover_error(env.account, NEW_KEY, old, 70), 'UPGRADED_SINCE_PROOF');
    // In the block of the upgrade: refused too.
    let same = facts_of(env.account, discord_identity(), anchor, 60, 0);
    assert_eq!(recover_error(env.account, NEW_KEY, same, 70), 'UPGRADED_SINCE_PROOF');
    // The new class checks the same token (at its own time), and a proof based after the upgrade
    // gets through to the new key's signature, which is empty here.
    start_cheat_block_timestamp(env.account, TOKEN_NOW);
    assert_eq!(prove_4096(env.account, t), 'OK');
    stop_cheat_block_timestamp(env.account);
    let new = facts_of(env.account, discord_identity(), anchor, 61, 0);
    assert_eq!(recover_error(env.account, NEW_KEY, new, 70), 'Owners: invalid signature');
}

//
// Sessions
//

#[test]
fn a_session_cannot_call_any_new_entry_point_of_the_account_even_a_view() {
    let env = setup();
    announce_v2(env);
    let valid_until = add_spending_session(env);
    let mut offset = 0;
    for selector in array![
        selector!("propose_upgrade"), selector!("cancel_upgrade"), selector!("execute_upgrade"),
        selector!("migrate_account"), selector!("account_class_version"), selector!("login_state"),
        selector!("get_pending_override_recovery"), selector!("cancel_override_recovery"),
        selector!("recover"), selector!("prove_jwt"), selector!("set_login_delay"),
        selector!("get_login_delay"), selector!("add_owner_keep_sessions"),
    ] {
        let calls = array![call(env.account, selector)];
        let result = session_sends(env, calls.span(), offset, valid_until);
        assert_eq!(*result.unwrap_err().at(0), 'Kamui: invalid session');
        let signature = session_signature(session_key(), 0xabc, valid_until.into());
        assert_eq!(validate_raw(env, calls, signature, 0xabc, 1), 0);
        offset += 1;
    }
}

/// The same after an upgrade: the new class keeps the rule.
#[test]
fn a_session_from_before_an_upgrade_cannot_start_the_next_one() {
    let env = setup();
    let valid_until = add_spending_session(env);
    let v2 = upgraded(env);
    list().announce(v2, class("RenamedStorage"));
    let next = propose_call(env, class("RenamedStorage"));
    let result = session_sends(env, array![next].span(), 0, valid_until);
    assert_eq!(*result.unwrap_err().at(0), 'Kamui: invalid session');
    let result = session_sends(env, array![forward(forwarder(), next)].span(), 0, valid_until);
    assert_eq!(*result.unwrap_err().at(0), 'Account: unauthorized');
    assert_eq!(ext(env).get_session_epoch(), 1);
}

//
// The approval names one move and one migration argument
//

#[test]
#[feature("safe_dispatcher")]
fn an_approval_covers_only_its_own_class_and_data() {
    let env = setup();
    let v2 = announce_v2(env);
    let other = class("RenamedStorage");
    list().announce(get_class_hash(env.account), other);
    let op = propose(env, owner_key(), v2, 'up');
    warp(TIMELOCK_ADD);
    assert_eq!(execute_error(env, op, other), 'Ops: payload mismatch');
    let safe = IAccountUpgradeSafeDispatcher { contract_address: env.account };
    let e = safe.execute_upgrade(op, v2, array!['other data']).unwrap_err();
    assert_eq!(*e.at(0), 'Ops: payload mismatch');
}

/// Two approved moves from the same class: after the first runs, the second is dead.
#[test]
fn a_second_approved_move_dies_with_the_class_it_started_from() {
    let env = setup();
    let v2 = announce_v2(env);
    let other = class("RenamedStorage");
    list().announce(get_class_hash(env.account), other);
    list().announce(v2, other);
    let op = propose(env, owner_key(), v2, 'up');
    let second = propose(env, owner_key(), other, 'second');
    warp(TIMELOCK_ADD);
    execute(env, op, v2);
    assert_eq!(execute_error(env, second, other), 'Ops: payload mismatch');
}

#[test]
fn both_classes_state_the_constant_and_their_version() {
    let env = setup();
    assert_eq!(upgrades(env).account_class_version(), (ACCOUNT_CLASS_MAGIC, 2));
    assert_eq!(raw(env.account, selector!("Upgrade_version")), 2);
    upgraded(env);
    assert_eq!(upgrades(env).account_class_version(), (ACCOUNT_CLASS_MAGIC, 3));
    assert_eq!(raw(env.account, selector!("Upgrade_version")), 3);
}

/// `WrongMagic` has the entry point and a high version, but not the constant.
#[test]
fn a_class_with_another_constant_is_refused() {
    let env = setup();
    deploy_list();
    let wrong = class("WrongMagic");
    list().announce(get_class_hash(env.account), wrong);
    let op = propose(env, owner_key(), wrong, 'up');
    warp(TIMELOCK_ADD);
    assert_eq!(execute_error(env, op, wrong), 'Upgrade: not a Kamui account');
}

//
// The state check: a migration that touches one thing is rolled back
//

#[feature("safe_dispatcher")]
fn corrupted(slot: felt252, value: felt252) -> felt252 {
    let env = setup_guardians();
    // Two owners and one guardian.
    recover_onto(env.account, new_device());
    add_stark_guardian(env, g1(), 1);
    let v2 = announce_v2(env);
    let data = array!['note', slot, value];
    let mut calldata = array![v2.into()];
    data.serialize(ref calldata);
    let propose = Call {
        to: env.account, selector: selector!("propose_upgrade"), calldata: calldata.span(),
    };
    let answers = owner_sends(env, owner_key(), array![propose].span(), 'up');
    warp(TIMELOCK_ADD);
    stop_cheat_caller_address(env.account);
    let result = IAccountUpgradeSafeDispatcher { contract_address: env.account }
        .execute_upgrade(*(*answers.at(0)).at(0), v2, data);
    let v1 = class("KamuiAccount");
    match result {
        Ok(_) => {
            assert_eq!(get_class_hash(env.account), v2);
            'OK'
        },
        Err(e) => {
            assert_eq!(get_class_hash(env.account), v1);
            *e.at(0)
        },
    }
}

fn entry(name: felt252, key: felt252) -> felt252 {
    snforge_std::map_entry_address(name, array![key].span())
}

#[test]
fn a_migration_that_writes_elsewhere_passes() {
    assert_eq!(corrupted(selector!("V2_unused"), 5), 'OK');
}
#[test]
fn a_migration_that_changes_the_identity_is_rolled_back() {
    assert_eq!(corrupted(selector!("Social_identity"), 5), 'Upgrade: state lost');
}
#[test]
fn a_migration_that_changes_the_anchor_is_rolled_back() {
    assert_eq!(corrupted(selector!("Owners_anchor"), 5), 'Upgrade: state lost');
}
#[test]
fn a_migration_that_changes_the_age_of_an_owner_is_rolled_back() {
    // The oldest owner is the one a recovery replaces.
    assert_eq!(corrupted(entry(selector!("Owners_added_at"), 0), 99), 'Upgrade: state lost');
}
#[test]
fn a_migration_that_changes_an_owners_kind_is_rolled_back() {
    assert_eq!(corrupted(entry(selector!("Owners_kind"), 1), 5), 'Upgrade: state lost');
}
#[test]
fn a_migration_that_changes_the_guardian_count_is_rolled_back() {
    assert_eq!(corrupted(selector!("Guardians_count"), 0), 'Upgrade: state lost');
}
#[test]
fn a_migration_that_changes_the_guardian_threshold_is_rolled_back() {
    assert_eq!(corrupted(selector!("Guardians_threshold"), 7), 'Upgrade: state lost');
}
#[test]
fn a_migration_that_changes_a_guardian_is_rolled_back() {
    assert_eq!(corrupted(entry(selector!("Guardians_pubkey_len"), 0), 0), 'Upgrade: state lost');
}

#[test]
fn a_migration_that_changes_the_guardian_version_is_rolled_back() {
    assert_eq!(corrupted(selector!("Guardians_version"), 99), 'Upgrade: state lost');
}
#[test]
fn a_migration_that_changes_the_recovery_nonce_is_rolled_back() {
    assert_eq!(corrupted(selector!("Guardians_recovery_nonce"), 99), 'Upgrade: state lost');
}
/// The first felt of the pending record: the new owner's kind or key.
#[test]
fn a_migration_that_plants_a_guardian_recovery_is_rolled_back() {
    assert_eq!(corrupted(selector!("Guardians_pending"), 5), 'Upgrade: state lost');
}
/// The owner added in `corrupted` moved the epoch, so 0 brings ended sessions back.
#[test]
fn a_migration_that_brings_ended_sessions_back_is_rolled_back() {
    assert_eq!(corrupted(selector!("Session_epoch"), 0), 'Upgrade: state lost');
}
/// The same for proposals: owner changes in `corrupted` moved this counter.
#[test]
fn a_migration_that_brings_ended_proposals_back_is_rolled_back() {
    assert_eq!(corrupted(selector!("Pending_generation"), 0), 'Upgrade: state lost');
}
#[test]
fn a_migration_may_end_all_proposals() {
    assert_eq!(corrupted(selector!("Pending_generation"), 99), 'OK');
}
#[test]
fn a_migration_may_end_all_sessions() {
    assert_eq!(corrupted(selector!("Session_epoch"), 99), 'OK');
}

#[test]
fn a_migration_that_resets_the_version_is_rolled_back() {
    assert_eq!(corrupted(selector!("Upgrade_version"), 1), 'Upgrade: state lost');
}
/// An account that says it is a receiver is asked for a hook it does not have.
#[test]
fn a_migration_that_claims_the_erc721_hook_is_rolled_back() {
    let id = openzeppelin_interfaces::erc721::IERC721_RECEIVER_ID;
    let entry = entry(selector!("SRC5_supported_interfaces"), id);
    assert_eq!(corrupted(entry, 1), 'Upgrade: state lost');
}
#[test]
fn a_migration_that_claims_the_erc1155_hook_is_rolled_back() {
    let id = openzeppelin_interfaces::erc1155::IERC1155_RECEIVER_ID;
    let entry = entry(selector!("SRC5_supported_interfaces"), id);
    assert_eq!(corrupted(entry, 1), 'Upgrade: state lost');
}
/// NFT contracts send safely only to an address that says it is an account.
#[test]
fn a_migration_after_which_nfts_cannot_be_received_is_rolled_back() {
    let entry = entry(
        selector!("SRC5_supported_interfaces"), openzeppelin_interfaces::accounts::ISRC6_ID,
    );
    assert_eq!(corrupted(entry, 0), 'Upgrade: state lost');
}
/// Relayers send for an account only when it says it takes SNIP-9 calls.
#[test]
fn a_migration_after_which_relayers_do_not_know_the_account_is_rolled_back() {
    let entry = entry(selector!("SRC5_supported_interfaces"), ISRC9_V2_ID);
    assert_eq!(corrupted(entry, 0), 'Upgrade: state lost');
}
/// The mock answers once, for the class before the upgrade, so the new class seems to answer
/// something else to the same signature.
#[test]
fn a_class_that_judges_signatures_otherwise_is_rolled_back() {
    let env = setup();
    let v2 = announce_v2(env);
    let op = propose(env, owner_key(), v2, 'up');
    warp(TIMELOCK_ADD);
    mock_call(env.account, selector!("is_valid_signature"), starknet::VALIDATED, 1);
    assert_eq!(execute_error(env, op, v2), 'Upgrade: state lost');
}

#[test]
fn a_migration_that_changes_the_length_of_the_original_aud_is_rolled_back() {
    assert_eq!(corrupted(selector!("Social_original_aud"), 0), 'Upgrade: state lost');
}
/// The same length, another text: 'aud' becomes 'bud'.
#[test]
fn a_migration_that_changes_the_text_of_the_original_aud_is_rolled_back() {
    let (word, _, _) = core::poseidon::hades_permutation(
        selector!("Social_original_aud"), 0, 'ByteArray',
    );
    assert_eq!(corrupted(word, 'bud'), 'Upgrade: state lost');
}
#[test]
fn a_migration_that_changes_the_last_recovery_is_rolled_back() {
    assert_eq!(corrupted(selector!("Social_last_recovery"), 0), 'Upgrade: state lost');
}
/// The upgrade itself moves this limit to its own block. 0 is the value from before that: a
/// migration that undoes the step is rolled back, and so is one that moves the limit elsewhere.
#[test]
fn a_migration_that_undoes_the_proof_limit_is_rolled_back() {
    assert_eq!(corrupted(selector!("Social_proofs_after_block"), 0), 'Upgrade: state lost');
}
#[test]
fn a_migration_that_moves_the_proof_limit_is_rolled_back() {
    assert_eq!(corrupted(selector!("Social_proofs_after_block"), 5), 'Upgrade: state lost');
}
#[test]
fn a_migration_that_changes_the_override_limit_is_rolled_back() {
    assert_eq!(corrupted(selector!("Social_override_after_block"), 5), 'Upgrade: state lost');
}
#[test]
fn a_migration_that_plants_a_pending_recovery_is_rolled_back() {
    assert_eq!(corrupted(selector!("Social_pending_recovery"), 5), 'Upgrade: state lost');
}
#[test]
fn a_migration_that_changes_when_a_recovery_is_ready_is_rolled_back() {
    assert_eq!(corrupted(selector!("Social_pending_ready_at"), 5), 'Upgrade: state lost');
}
#[test]
fn a_migration_that_changes_the_recoverys_revocation_count_is_rolled_back() {
    assert_eq!(corrupted(selector!("Social_pending_revocation_count"), 5), 'Upgrade: state lost');
}

/// The value the check expects: the block of the upgrade, not the value from before.
#[test]
fn an_honest_upgrade_leaves_the_proof_limit_at_its_own_block() {
    let env = setup();
    start_cheat_block_number(env.account, 4_321);
    assert_eq!(raw(env.account, selector!("Social_proofs_after_block")), 0);
    upgraded(env);
    assert_eq!(raw(env.account, selector!("Social_proofs_after_block")), 4_321);
}

//
// What a watcher sees
//

/// The proposal names the class and the data. The same op id ends it, by a cancel or by the
/// upgrade, and the same move proposed again has another id.
#[test]
fn the_events_name_the_class_and_link_a_proposal_to_its_end() {
    let env = setup();
    let v2 = announce_v2(env);
    let proposed = |op_id: felt252| {
        (
            env.account,
            AccountUpgradeComponent::Event::UpgradeProposed(
                AccountUpgradeComponent::UpgradeProposed {
                    op_id, new_class: v2, data: array!['note'].span(),
                },
            ),
        )
    };
    let kind = AccountUpgradeComponent::OP_UPGRADE;
    let mut spy = spy_events();
    let first = propose(env, owner_key(), v2, 'one');
    spy.assert_emitted(@array![proposed(first)]);
    start_cheat_caller_address(env.account, env.account);
    upgrades(env).cancel_upgrade(first);
    let cancelled = PendingOpsComponent::Event::OpCancelled(
        PendingOpsComponent::OpCancelled { op_id: first, kind },
    );
    spy.assert_emitted(@array![(env.account, cancelled)]);

    let second = propose(env, owner_key(), v2, 'two');
    assert!(second != first);
    spy.assert_emitted(@array![proposed(second)]);
    warp(TIMELOCK_ADD);
    execute(env, second, v2);
    let executed = PendingOpsComponent::Event::OpExecuted(
        PendingOpsComponent::OpExecuted { op_id: second, kind },
    );
    spy.assert_emitted(@array![(env.account, executed)]);
    let not_executed = PendingOpsComponent::Event::OpExecuted(
        PendingOpsComponent::OpExecuted { op_id: first, kind },
    );
    spy.assert_not_emitted(@array![(env.account, not_executed)]);
}

//
// The class list
//

#[test]
#[feature("safe_dispatcher")]
fn only_the_admin_changes_the_class_list_and_a_move_is_announced_once() {
    deploy_list();
    let (a, b): (ClassHash, ClassHash) = (0xa.try_into().unwrap(), 0xb.try_into().unwrap());
    list().announce(a, b);
    let ready_at = list().ready_at(a, b);
    assert_eq!(ready_at, starknet::get_block_timestamp() + LIST_DELAY);
    let safe = IAccountClassListSafeDispatcher { contract_address: CLASS_LIST_ADDRESS };
    assert_eq!(*safe.announce(a, b).unwrap_err().at(0), 'LIST_ALREADY_LISTED');
    // A move has a direction.
    assert_eq!(list().ready_at(b, a), 0);
    start_cheat_caller_address(CLASS_LIST_ADDRESS, 'stranger'.try_into().unwrap());
    assert_eq!(*safe.announce(b, a).unwrap_err().at(0), 'LIST_NOT_ADMIN');
    assert_eq!(*safe.withdraw(a, b).unwrap_err().at(0), 'LIST_NOT_ADMIN');
    assert_eq!(list().ready_at(a, b), ready_at);
}

/// Refused on every contract, not only on the account: a session cannot drive another account
/// that trusts this one either.
#[test]
fn the_upgrade_entry_points_are_on_the_list_a_session_can_never_call() {
    for selector in array![
        selector!("upgrade"), selector!("propose_upgrade"), selector!("cancel_upgrade"),
        selector!("execute_upgrade"), selector!("upgrade_and_call"), selector!("migrate_account"),
    ] {
        assert!(kamui::session::interface::is_blocked_selector(selector));
    }
    assert!(!kamui::session::interface::is_blocked_selector(selector!("transfer")));
}

#[test]
fn the_class_is_checked_again_when_the_upgrade_runs() {
    let env = setup();
    deploy_list();
    let shifting = class("ShiftingClass");
    list().announce(get_class_hash(env.account), shifting);
    start_cheat_block_number(env.account, 10);
    let op = propose(env, owner_key(), shifting, 'up');
    warp(TIMELOCK_ADD);
    start_cheat_block_number(env.account, 1000);
    assert_eq!(execute_error(env, op, shifting), 'Upgrade: not a Kamui account');
}
