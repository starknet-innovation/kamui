//! The version list on its own, and the address `src/upgrade.cairo` pins for it. Also the class
//! hash the services expect of the next registry.
use core::hash::{HashStateExTrait, HashStateTrait};
use core::pedersen::PedersenTrait;
use kamui::class_list::{
    IAccountClassListDispatcher, IAccountClassListDispatcherTrait, IAccountClassListSafeDispatcher,
    IAccountClassListSafeDispatcherTrait,
};
use kamui::upgrade::{CLASS_LIST_ADDRESS, CLASS_LIST_ADMIN, CLASS_LIST_SALT};
use snforge_std::fs::{FileTrait, read_txt};
use snforge_std::{ContractClassTrait, DeclareResultTrait, declare, start_cheat_caller_address};
use starknet::syscalls::deploy_syscall;
use starknet::{ClassHash, ContractAddress, SyscallResultTrait};

fn list_class() -> ClassHash {
    *declare("AccountClassList").unwrap_syscall().contract_class().class_hash
}

/// The deployment itself: from address zero, as the Universal Deployer does with `unique = false`.
/// It fails when the class of the list, the admin or the salt changes and the pin does not.
#[test]
fn the_list_deploys_at_the_pinned_address() {
    let calldata = array![CLASS_LIST_ADMIN.into()];
    let (address, _) = deploy_syscall(list_class(), CLASS_LIST_SALT, calldata.span(), true)
        .unwrap_syscall();
    assert_eq!(address, CLASS_LIST_ADDRESS);
    // The pinned admin is the one it names and obeys.
    let list = IAccountClassListDispatcher { contract_address: CLASS_LIST_ADDRESS };
    assert_eq!(list.admin(), CLASS_LIST_ADMIN);
    start_cheat_caller_address(address, CLASS_LIST_ADMIN);
    let (a, b): (ClassHash, ClassHash) = (0xa.try_into().unwrap(), 0xb.try_into().unwrap());
    list.announce(a, b);
    assert!(list.ready_at(a, b) != 0);
}

/// The protocol's formula, with the Pedersen builtin.
#[test]
fn the_pinned_address_follows_from_the_class_hash() {
    let calldata = PedersenTrait::new(0).update(CLASS_LIST_ADMIN.into()).update(1).finalize();
    let hash = PedersenTrait::new(0)
        .update('STARKNET_CONTRACT_ADDRESS')
        .update(0)
        .update(CLASS_LIST_SALT)
        .update_with(list_class())
        .update(calldata)
        .update(5)
        .finalize();
    let range: u256 = 0x7ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff00;
    let address: u256 = hash.into() % range;
    let pinned: felt252 = CLASS_LIST_ADDRESS.into();
    assert_eq!(address, pinned.into());
}

/// The hash is written once, in the file the rotator, the watcher and the planner read. A change to
/// the registry that is not reflected there fails here.
#[test]
fn the_next_registry_class_is_the_one_the_services_accept() {
    let registry = *declare("JwkRegistry").unwrap_syscall().contract_class().class_hash;
    let path = "../services/backend/src/scripts/next-jwk-registry-class.txt";
    assert_eq!(array![registry.into()], read_txt(@FileTrait::new(path)));
}

/// The same for the account classes, which the SDK reads by class hash: the first line is the
/// mainnet class, the second the Sepolia one. `next-account-classes.txt` and
/// `account-classes-v2.txt` have the same two lines for versions 1 and 2, which are frozen (commits
/// 433aad6 and ad6c089): this source does not build them any more.
#[test]
fn the_account_class_is_the_one_the_sdk_reads() {
    let account: felt252 = (*declare("KamuiAccount").unwrap_syscall().contract_class().class_hash)
        .into();
    let hashes = read_txt(@FileTrait::new("account-classes-v3.txt"));
    let sepolia: ContractAddress = 0x1703c326749ecdaa0cbcd96e9fab2a5d2e9af0b0217a7628e979602d4e15649
        .try_into()
        .unwrap();
    assert_eq!(account, *hashes.at(if CLASS_LIST_ADDRESS == sepolia {
        1
    } else {
        0
    }));
}

#[test]
fn a_list_without_an_admin_is_refused() {
    let class = *declare("AccountClassList").unwrap_syscall().contract_class();
    let error = class.deploy(@array![0]).unwrap_err();
    assert_eq!(*error.at(0), 'LIST_ZERO_ADMIN');
}

#[test]
#[feature("safe_dispatcher")]
fn a_move_to_no_class_is_refused() {
    let class = *declare("AccountClassList").unwrap_syscall().contract_class();
    let (address, _) = class.deploy(@array![CLASS_LIST_ADMIN.into()]).unwrap_syscall();
    start_cheat_caller_address(address, CLASS_LIST_ADMIN);
    let safe = IAccountClassListSafeDispatcher { contract_address: address };
    let (none, a): (ClassHash, ClassHash) = (0.try_into().unwrap(), 0xa.try_into().unwrap());
    assert_eq!(*safe.announce(a, none).unwrap_err().at(0), 'LIST_ZERO_CLASS');
    assert_eq!(safe.ready_at(a, none).unwrap(), 0);
}
