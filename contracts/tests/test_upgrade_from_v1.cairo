//! From the frozen versions 1 and 2 to this class, with their own bytecode. This source no longer
//! builds them, so these run only through `scripts/test-upgrade-from-v1.sh`, which builds them from
//! their commits and adds them to the test artifacts as `KamuiAccountV1` and
//! `KamuiAccountFrozenV2`.
//! `setup_from` checks their class hashes.
use kamui::class_list::IAccountClassListDispatcherTrait;
use kamui::guardians::{IGuardiansDispatcherTrait, RECOVERY_DELAY};
use kamui::owners::IOwnersDispatcherTrait;
use kamui::pending_ops::TIMELOCK_ADD;
use kamui::session::interface::ISessionKeyManagerExtDispatcherTrait;
use kamui::signer::interface::KIND_STARK;
use kamui::social::component::{
    ILoginDelayDispatcherTrait, IPendingOverrideRecoveryDispatcher,
    IPendingOverrideRecoveryDispatcherTrait, LOGIN_DELAY_NOTICE, LoginDelay,
};
use kamui::upgrade::{ACCOUNT_CLASS_MAGIC, CLASS_LIST_ADDRESS, IAccountUpgradeDispatcherTrait};
use openzeppelin_interfaces::erc1155::{IERC1155Dispatcher, IERC1155DispatcherTrait};
use openzeppelin_interfaces::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
use openzeppelin_interfaces::erc721::{IERC721Dispatcher, IERC721DispatcherTrait};
use openzeppelin_interfaces::src9::{ISRC9_V2Dispatcher, ISRC9_V2DispatcherTrait};
use snforge_std::fs::{FileTrait, read_txt};
use snforge_std::{
    ContractClassTrait, DeclareResultTrait, declare, get_class_hash, load, start_cheat_block_number,
    start_cheat_chain_id_global,
};
use starknet::account::Call;
use starknet::{ClassHash, ContractAddress, SyscallResultTrait};
use super::test_guardians::{add_stark_guardian, g1, guardians, initiated, warp};
use super::test_login_delay::{DAY, delays, set_error, try_login};
use super::test_override_replay::{BASE, attacker, override_proof, try_finalize, try_submit};
use super::test_sessions::{Env, call, ext, owner_key, owners, setup_class};
use super::test_signers::{CHAIN_ID, declare_verifiers};
use super::test_upgrade::{
    add_spending_session, class, deploy_list, execute, execute_error, list, outside,
    owner_validates, propose, session_sends, sign_owner, transfer, upgrades,
};

/// An account of version 1, with the move to this class announced.
fn setup_v1() -> (Env, ClassHash) {
    setup_from("KamuiAccountV1", "next-account-classes.txt", 1)
}

fn setup_v2() -> (Env, ClassHash) {
    setup_from("KamuiAccountFrozenV2", "account-classes-v2.txt", 2)
}

fn setup_from(name: ByteArray, hashes: ByteArray, version: u32) -> (Env, ClassHash) {
    start_cheat_chain_id_global(CHAIN_ID);
    let env = setup_class(name);
    declare_verifiers();
    let frozen = read_txt(@FileTrait::new(hashes));
    let sepolia: ContractAddress = 0x1703c326749ecdaa0cbcd96e9fab2a5d2e9af0b0217a7628e979602d4e15649
        .try_into()
        .unwrap();
    let line = if CLASS_LIST_ADDRESS == sepolia {
        1
    } else {
        0
    };
    assert_eq!(get_class_hash(env.account).into(), *frozen.at(line));
    assert_eq!(upgrades(env).account_class_version(), (ACCOUNT_CLASS_MAGIC, version));
    deploy_list();
    let v2 = class("KamuiAccount");
    list().announce(get_class_hash(env.account), v2);
    (env, v2)
}

fn upgrade(env: Env, v2: ClassHash) {
    let op = propose(env, owner_key(), v2, 'up');
    assert_eq!(execute_error(env, op, v2), 'Ops: timelock not met');
    warp(TIMELOCK_ADD);
    execute(env, op, v2);
    assert_eq!(get_class_hash(env.account), v2);
    assert_eq!(upgrades(env).account_class_version(), (ACCOUNT_CLASS_MAGIC, 3));
    assert_eq!(*load(env.account, selector!("Upgrade_version"), 1).at(0), 3);
}

#[test]
#[ignore]
fn address_state_and_tokens_stay() {
    let (env, v2) = setup_v1();
    address_state_and_tokens_stay_from(env, v2);
}

#[test]
#[ignore]
fn address_state_and_tokens_stay_from_version_2() {
    let (env, v3) = setup_v2();
    address_state_and_tokens_stay_from(env, v3);
}

fn address_state_and_tokens_stay_from(env: Env, v2: ClassHash) {
    let holder = array![env.account.into()];
    let deploy = |name: ByteArray| -> ContractAddress {
        let (address, _) = declare(name)
            .unwrap_syscall()
            .contract_class()
            .deploy(@holder)
            .unwrap_syscall();
        address
    };
    let (coin, art, items) = (deploy("Coin"), deploy("Art"), deploy("Items"));
    // Guardians, a guardian recovery that waits, and a session that spent 100 of 250.
    let (t0, new_key, _) = initiated(env);
    let valid_until = add_spending_session(env);
    assert!(session_sends(env, array![transfer(env, 100)].span(), 0, valid_until).is_ok());
    let unsent = outside(array![call(env.target, selector!("ping"))].span(), 'unsent');
    let unsent_signature = sign_owner(env, owner_key(), unsent);
    let anchor = owners(env.account).get_owners_anchor();
    let state = upgrades(env).login_state();
    start_cheat_block_number(env.account, 50);

    upgrade(env, v2);

    // Only the proof limit moved, which version 1 does itself.
    assert!(upgrades(env).login_state() != state);
    assert_eq!(*load(env.account, selector!("Social_proofs_after_block"), 1).at(0), 50);
    assert_eq!(owners(env.account).get_owners(), array![owner_key().public_key]);
    assert_eq!(owners(env.account).get_owners_anchor(), anchor);
    assert!(owner_validates(env, owner_key()));
    assert_eq!(guardians(env).get_guardian_count(), 2);
    assert_eq!(guardians(env).get_guardian_threshold(), 2);
    assert!(session_sends(env, array![transfer(env, 1)].span(), 0, valid_until).is_err());
    assert!(session_sends(env, array![transfer(env, 100)].span(), 1, valid_until).is_ok());
    assert!(session_sends(env, array![transfer(env, 51)].span(), 2, valid_until).is_err());
    let src9 = ISRC9_V2Dispatcher { contract_address: env.account };
    assert!(!src9.is_valid_outside_execution_nonce('up'));
    src9.execute_from_outside_v2(unsent, unsent_signature);
    // Tokens.
    assert_eq!(IERC20Dispatcher { contract_address: coin }.balance_of(env.account), 100);
    assert_eq!(IERC721Dispatcher { contract_address: art }.owner_of(1), env.account);
    assert!(IERC1155Dispatcher { contract_address: items }.balance_of(env.account, 7) == 10);
    // The guardian recovery ends under this class.
    assert_eq!(guardians(env).get_pending_guardian_recovery().ready_at, t0 + RECOVERY_DELAY);
    warp(RECOVERY_DELAY);
    guardians(env).finalize_guardian_recovery(KIND_STARK, array![new_key]);
    assert!(owners(env.account).is_owner(new_key));
}

#[test]
#[ignore]
fn both_choices_are_off_after_it_and_can_be_made() {
    let (env, v2) = setup_v1();
    upgrade(env, v2);
    let off = LoginDelay { delay: 0, next_delay: 0, next_at: 0, pending_is_login: false };
    assert_eq!(delays(env).get_login_delay(), off);
    let epoch = ext(env).get_session_epoch();
    assert_eq!(set_error(env, DAY), 'OK');
    warp(LOGIN_DELAY_NOTICE);
    assert_eq!(try_login(env, attacker(), 100), 'OK');
    assert!(!owners(env.account).is_owner(attacker().public_key));
    assert_eq!(ext(env).get_session_epoch(), epoch);
    warp(DAY);
    assert_eq!(try_finalize(env), 'OK');
    assert!(owners(env.account).is_owner(attacker().public_key));
}

#[test]
#[ignore]
fn a_login_after_it_adds_its_device_at_once_by_default() {
    let (env, v2) = setup_v1();
    start_cheat_block_number(env.account, 50);
    upgrade(env, v2);
    assert_eq!(try_login(env, attacker(), 50), 'UPGRADED_SINCE_PROOF');
    assert_eq!(try_login(env, attacker(), 51), 'OK');
    assert!(owners(env.account).is_owner(attacker().public_key));
}

#[test]
#[ignore]
fn an_override_queued_before_it_keeps_its_date() {
    let (env, v2) = setup_v1();
    assert_eq!(try_submit(env, override_proof(env), BASE + 1, 'anyone'), 'OK');
    let pending = IPendingOverrideRecoveryDispatcher { contract_address: env.account };
    let before = pending.get_pending_override_recovery();
    upgrade(env, v2);
    assert_eq!(pending.get_pending_override_recovery(), before);
    assert!(!delays(env).get_login_delay().pending_is_login);
    warp(RECOVERY_DELAY);
    assert_eq!(try_finalize(env), 'OK');
}

/// A guardian added under version 1 signs for version 2: same typed data, same nonce.
#[test]
#[ignore]
fn guardians_from_before_it_still_count() {
    let (env, v2) = setup_v1();
    let id = add_stark_guardian(env, g1(), 1);
    upgrade(env, v2);
    let (kind, pubkey, weight) = guardians(env).get_guardian(id);
    assert_eq!((kind, pubkey, weight), (KIND_STARK, array![g1().public_key], 1));
}

/// The waiting period an owner of version 2 chose is in force after the upgrade.
#[test]
#[ignore]
fn a_waiting_period_of_version_2_stays() {
    let (env, v3) = setup_v2();
    assert_eq!(set_error(env, DAY), 'OK');
    warp(LOGIN_DELAY_NOTICE);
    let chosen = delays(env).get_login_delay();
    upgrade(env, v3);
    assert_eq!(delays(env).get_login_delay(), chosen);
    assert_eq!(try_login(env, attacker(), 100), 'OK');
    assert!(!owners(env.account).is_owner(attacker().public_key));
}

/// The old class leaves a session's allowance open, and the upgrade does not close it. What the
/// same session grants afterwards ends with its transaction.
fn a_session_leaves_nothing_open_after(env: Env, v3: ClassHash) {
    let valid_until = add_spending_session(env);
    let (coin, _) = declare("Coin")
        .unwrap_syscall()
        .contract_class()
        .deploy(@array![env.account.into()])
        .unwrap_syscall();
    let approve = |spender: felt252| -> Span<Call> {
        let calldata = array![spender, 9, 0].span();
        array![Call { to: coin, selector: selector!("approve"), calldata }].span()
    };
    let open = |spender: felt252| -> u256 {
        IERC20Dispatcher { contract_address: coin }
            .allowance(env.account, spender.try_into().unwrap())
    };
    assert!(session_sends(env, approve('before'), 0, valid_until).is_ok());
    assert_eq!(open('before'), 9);
    upgrade(env, v3);
    assert_eq!(open('before'), 9);
    assert!(session_sends(env, approve('after'), 1, valid_until).is_ok());
    assert_eq!(open('after'), 0);
}

#[test]
#[ignore]
fn a_session_of_version_1_leaves_nothing_open_after_it() {
    let (env, v3) = setup_v1();
    a_session_leaves_nothing_open_after(env, v3);
}

#[test]
#[ignore]
fn a_session_of_version_2_leaves_nothing_open_after_it() {
    let (env, v3) = setup_v2();
    a_session_leaves_nothing_open_after(env, v3);
}
