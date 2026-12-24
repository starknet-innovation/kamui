//! The constructor `(aud, identity)`: the address rule every client computes, and an account that
//! starts with no owner.
use kamui::owners::IOwnersDispatcherTrait;
use kamui::social::component::{ISocialRecoverableDispatcher, ISocialRecoverableDispatcherTrait};
use snforge_std::{ContractClassTrait, DeclareResultTrait, declare};
use starknet::{ContractAddress, SyscallResultTrait};
use super::test_rsa4096::deploy_account;
use super::test_sessions::owners;

fn address(aud: ByteArray, identity: felt252) -> ContractAddress {
    let mut calldata = array![];
    aud.serialize(ref calldata);
    calldata.append(identity);
    declare("KamuiAccount").unwrap_syscall().contract_class().precalculate_address(@calldata)
}

#[test]
fn the_address_commits_to_the_audience_and_the_identity() {
    let base = address("aud", 0xabc);
    assert!(base != address("aud2", 0xabc));
    assert!(base != address("aud", 0xabd));
}

/// Two arguments and no more: a first owner cannot be slipped in.
#[test]
fn a_third_constructor_argument_is_refused() {
    let class = declare("KamuiAccount").unwrap_syscall().contract_class();
    let aud: ByteArray = "aud";
    let mut calldata = array![];
    aud.serialize(ref calldata);
    calldata.append(0xabc);
    calldata.append(0x7);
    assert!(class.deploy(@calldata).is_err());
}

#[test]
fn an_account_starts_with_its_identity_and_no_owner() {
    let account = deploy_account("aud", 0xabc);
    assert_eq!(ISocialRecoverableDispatcher { contract_address: account }.identity(), 0xabc);
    assert_eq!(owners(account).get_owners(), array![]);
    assert_eq!(owners(account).get_owners_anchor(), 0);
}
