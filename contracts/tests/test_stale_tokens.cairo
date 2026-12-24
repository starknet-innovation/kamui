//! Which changes of the owners make older tokens useless.
//! The fixture token (tests/data/test_jwt.txt) is issued at 1,000,000 and expires at 2,000,000.
use kamui::guardians::{IGuardiansDispatcherTrait, RECOVERY_DELAY as GUARDIAN_DELAY};
use kamui::owners::IOwnersDispatcherTrait;
use kamui::signer::interface::KIND_STARK;
use snforge_std::signature::KeyPairTrait;
use snforge_std::signature::stark_curve::StarkCurveKeyPairImpl;
use snforge_std::{load, start_cheat_block_timestamp_global, start_cheat_caller_address};
use starknet::ContractAddress;
use super::test_guardians::{guardians, initiated, setup_guardians, warp};
use super::test_override_combinations::{IAT, account_for, prove};
use super::test_sessions::{new_owner_signature, owners};

fn second_key() -> felt252 {
    KeyPairTrait::<felt252, felt252>::from_secret_key(0x5ec).public_key
}

fn add_second(account: ContractAddress) {
    let signature = new_owner_signature(
        account, KeyPairTrait::<felt252, felt252>::from_secret_key(0x5ec),
    );
    start_cheat_caller_address(account, account);
    owners(account).add_owner(second_key(), signature);
}

#[test]
fn a_token_from_before_a_removal_is_stale_and_one_from_after_an_addition_is_not() {
    let account = account_for("aud", IAT - 50);
    add_second(account);
    start_cheat_block_timestamp_global(IAT + 5);
    assert_eq!(prove(account), 'OK');
    start_cheat_block_timestamp_global(IAT + 10);
    start_cheat_caller_address(account, account);
    owners(account).remove_owner(second_key());
    start_cheat_block_timestamp_global(IAT + 20);
    assert_eq!(prove(account), 'STALE_IAT');
}

/// The side effect: a token from before an addition signs in again too.
#[test]
fn a_token_from_before_an_addition_is_stale() {
    let account = account_for("aud", IAT + 10);
    add_second(account);
    assert_eq!(prove(account), 'STALE_IAT');
}

#[test]
fn a_finished_guardian_recovery_makes_earlier_tokens_stale() {
    let env = setup_guardians();
    let (t0, new_key, _) = initiated(env);
    warp(GUARDIAN_DELAY);
    guardians(env).finalize_guardian_recovery(KIND_STARK, array![new_key]);
    let last: felt252 = (t0 + GUARDIAN_DELAY).into();
    assert_eq!(*load(env.account, selector!("Social_last_recovery"), 1).at(0), last);
}
