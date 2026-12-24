//! What the account holds stays with it: an upgrade keeps the address, so ERC-20, ERC-721 and
//! ERC-1155 need no move. The tokens are OpenZeppelin's own components.
use openzeppelin_interfaces::erc1155::{IERC1155Dispatcher, IERC1155DispatcherTrait};
use openzeppelin_interfaces::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
use openzeppelin_interfaces::erc721::{IERC721Dispatcher, IERC721DispatcherTrait};
use snforge_std::{
    ContractClassTrait, DeclareResultTrait, declare, get_class_hash, start_cheat_caller_address,
    stop_cheat_caller_address,
};
use starknet::account::Call;
use starknet::{ContractAddress, SyscallResultTrait};
use super::test_sessions::{owner_key, setup};
use super::test_upgrade::{owner_sends, upgraded};

/// One contract per standard. The constructor gives everything to `holder`.
#[starknet::contract]
pub mod Coin {
    use openzeppelin_token::erc20::{DefaultConfig, ERC20Component, ERC20HooksEmptyImpl};
    component!(path: ERC20Component, storage: erc20, event: ERC20Event);
    #[abi(embed_v0)]
    impl Erc20 = ERC20Component::ERC20Impl<ContractState>;
    impl Internal = ERC20Component::InternalImpl<ContractState>;
    #[storage]
    struct Storage {
        #[substorage(v0)]
        erc20: ERC20Component::Storage,
    }
    #[event]
    #[derive(Drop, starknet::Event)]
    enum Event {
        #[flat]
        ERC20Event: ERC20Component::Event,
    }
    #[constructor]
    fn constructor(ref self: ContractState, holder: starknet::ContractAddress) {
        self.erc20.initializer("Coin", "C");
        self.erc20.mint(holder, 100);
    }
}

#[starknet::contract]
pub mod Art {
    use openzeppelin_introspection::src5::SRC5Component;
    use openzeppelin_token::erc721::{
        ERC721Component, ERC721HooksEmptyImpl, ERC721OwnerOfDefaultImpl,
    };
    component!(path: ERC721Component, storage: erc721, event: ERC721Event);
    component!(path: SRC5Component, storage: src5, event: SRC5Event);
    #[abi(embed_v0)]
    impl Erc721 = ERC721Component::ERC721Impl<ContractState>;
    impl Internal = ERC721Component::InternalImpl<ContractState>;
    #[storage]
    struct Storage {
        #[substorage(v0)]
        erc721: ERC721Component::Storage,
        #[substorage(v0)]
        src5: SRC5Component::Storage,
    }
    #[event]
    #[derive(Drop, starknet::Event)]
    enum Event {
        #[flat]
        ERC721Event: ERC721Component::Event,
        #[flat]
        SRC5Event: SRC5Component::Event,
    }
    #[constructor]
    fn constructor(ref self: ContractState, holder: starknet::ContractAddress) {
        self.erc721.initializer("Art", "A", "");
        self.erc721.mint(holder, 1);
        self.erc721.mint(holder, 2);
    }
}

#[starknet::contract]
pub mod Items {
    use openzeppelin_introspection::src5::SRC5Component;
    use openzeppelin_token::erc1155::{ERC1155Component, ERC1155HooksEmptyImpl};
    component!(path: ERC1155Component, storage: erc1155, event: ERC1155Event);
    component!(path: SRC5Component, storage: src5, event: SRC5Event);
    #[abi(embed_v0)]
    impl Erc1155 = ERC1155Component::ERC1155Impl<ContractState>;
    impl Internal = ERC1155Component::InternalImpl<ContractState>;
    #[storage]
    struct Storage {
        #[substorage(v0)]
        erc1155: ERC1155Component::Storage,
        #[substorage(v0)]
        src5: SRC5Component::Storage,
    }
    #[event]
    #[derive(Drop, starknet::Event)]
    enum Event {
        #[flat]
        ERC1155Event: ERC1155Component::Event,
        #[flat]
        SRC5Event: SRC5Component::Event,
    }
    #[constructor]
    fn constructor(ref self: ContractState, holder: starknet::ContractAddress) {
        self.erc1155.initializer("");
        self
            .erc1155
            .update(0.try_into().unwrap(), holder, array![7, 8].span(), array![10, 20].span());
    }
}

fn deploy(name: ByteArray, holder: ContractAddress) -> ContractAddress {
    let class = declare(name).unwrap_syscall().contract_class();
    let (address, _) = class.deploy(@array![holder.into()]).unwrap_syscall();
    address
}

fn transfer(to: ContractAddress, selector: felt252, calldata: Array<felt252>) -> Call {
    Call { to, selector, calldata: calldata.span() }
}

#[test]
fn an_upgraded_account_keeps_sends_and_receives_every_kind_of_token() {
    let env = setup();
    let me = env.account;
    // A holder that is an ordinary account, played by a cheated caller. Sending to it safely needs
    // an account too, so what leaves goes out through plain transfers.
    let friend: ContractAddress = 'friend'.try_into().unwrap();
    let coin = IERC20Dispatcher { contract_address: deploy("Coin", friend) };
    let art = IERC721Dispatcher { contract_address: deploy("Art", friend) };
    let items = IERC1155Dispatcher { contract_address: deploy("Items", friend) };
    for token in array![coin.contract_address, art.contract_address, items.contract_address] {
        start_cheat_caller_address(token, friend);
    }

    // Received before the upgrade, NFTs through safe transfers.
    coin.transfer(me, 60);
    art.safe_transfer_from(friend, me, 1, array![].span());
    items.safe_transfer_from(friend, me, 7, 6, array![].span());

    let before = get_class_hash(me);
    let after = upgraded(env);
    assert!(before != after && get_class_hash(me) == after);

    // Still there, with no transfer.
    assert_eq!(coin.balance_of(me), 60);
    assert_eq!(art.owner_of(1), me);
    assert_eq!(items.balance_of(me, 7), 6);

    // Still received, NFTs through safe transfers, one by one and in a batch.
    coin.transfer(me, 5);
    art.safe_transfer_from(friend, me, 2, array![].span());
    items.safe_transfer_from(friend, me, 7, 1, array![].span());
    items
        .safe_batch_transfer_from(
            friend, me, array![7, 8].span(), array![1, 3].span(), array![].span(),
        );
    assert_eq!(coin.balance_of(me), 65);
    assert_eq!(art.owner_of(2), me);
    assert_eq!(items.balance_of(me, 7), 8);
    assert_eq!(items.balance_of(me, 8), 3);

    // Still sent, with the owner's signature. ERC-1155 has only safe transfers, so the receiver is
    // a second Kamui account.
    let mut calldata = array![];
    let aud: ByteArray = "other aud";
    aud.serialize(ref calldata);
    calldata.append(0x07e8);
    let (other, _) = declare("KamuiAccount")
        .unwrap_syscall()
        .contract_class()
        .deploy(@calldata)
        .unwrap_syscall();
    for token in array![coin.contract_address, art.contract_address, items.contract_address] {
        stop_cheat_caller_address(token);
    }
    let (from, to) = (me.into(), other.into());
    let calls = array![
        transfer(coin.contract_address, selector!("transfer"), array![to, 65, 0]),
        transfer(art.contract_address, selector!("safe_transfer_from"), array![from, to, 1, 0, 0],),
        transfer(art.contract_address, selector!("transfer_from"), array![from, to, 2, 0]),
        transfer(
            items.contract_address,
            selector!("safe_transfer_from"),
            array![from, to, 7, 0, 8, 0, 0],
        ),
    ];
    owner_sends(env, owner_key(), calls.span(), 'send');
    assert_eq!(coin.balance_of(other), 65);
    assert!(art.owner_of(1) == other && art.owner_of(2) == other);
    assert_eq!(items.balance_of(other, 7), 8);
    assert_eq!(items.balance_of(me, 7), 0);
}
