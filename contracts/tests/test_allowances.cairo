//! What a session grants through `approve` and `increase_allowance` ends with its transaction
//! (`src/session/allowances.cairo`), on both execution paths. The token is OpenZeppelin's.
use core::num::traits::Zero;
use kamui::core::{IKamuiAccountDispatcher, IKamuiAccountDispatcherTrait};
use kamui::session::allowances::close_allowances;
use kamui::session::interface::ISessionKeyManagerDispatcherTrait;
use kamui::session::spending::{
    ISessionSpendingPolicyDispatcher, ISessionSpendingPolicyDispatcherTrait,
};
use openzeppelin_interfaces::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
use snforge_std::signature::stark_curve::StarkCurveSignerImpl;
use snforge_std::{
    ContractClassTrait, DeclareResultTrait, declare, start_cheat_block_timestamp_global,
    start_cheat_caller_address, start_cheat_signature,
};
use starknet::account::Call;
use starknet::{ContractAddress, SyscallResultTrait};
use super::test_sessions::{
    Env, FEE_CAP, NOW, VALID_UNTIL, add_session, as_owner, default_fees, manager, owner_key,
    session_key, session_signature, setup,
};
use super::test_spending::execute_sponsored;
use super::test_upgrade::owner_sends;

const WINDOW: u64 = 600;

/// OpenZeppelin's ERC-20 with the two functions many Starknet tokens add. `mode` makes it odd.
#[starknet::contract]
pub mod Cash {
    use openzeppelin_token::erc20::{DefaultConfig, ERC20Component, ERC20HooksEmptyImpl};
    use starknet::storage::{StoragePointerReadAccess, StoragePointerWriteAccess};
    use starknet::{ContractAddress, get_caller_address};
    component!(path: ERC20Component, storage: erc20, event: ERC20Event);
    impl Erc20 = ERC20Component::ERC20Impl<ContractState>;
    impl Internal = ERC20Component::InternalImpl<ContractState>;
    #[storage]
    struct Storage {
        #[substorage(v0)]
        erc20: ERC20Component::Storage,
        mode: felt252,
    }
    #[event]
    #[derive(Drop, starknet::Event)]
    enum Event {
        #[flat]
        ERC20Event: ERC20Component::Event,
    }
    #[constructor]
    fn constructor(ref self: ContractState, holder: ContractAddress, mode: felt252) {
        self.erc20.initializer("Cash", "C");
        self.erc20.mint(holder, 10_000);
        self.mode.write(mode);
    }
    #[external(v0)]
    fn balance_of(self: @ContractState, account: ContractAddress) -> u256 {
        self.erc20.balance_of(account)
    }
    #[external(v0)]
    fn allowance(self: @ContractState, owner: ContractAddress, spender: ContractAddress) -> u256 {
        self.erc20.allowance(owner, spender)
    }
    #[external(v0)]
    fn transfer(ref self: ContractState, recipient: ContractAddress, amount: u256) -> bool {
        self.erc20.transfer(recipient, amount)
    }
    #[external(v0)]
    fn transfer_from(
        ref self: ContractState, sender: ContractAddress, recipient: ContractAddress, amount: u256,
    ) -> bool {
        self.erc20.transfer_from(sender, recipient, amount)
    }
    /// 'STICKY': a reset is refused by returning false. 'SILENT': nothing is returned.
    #[external(v0)]
    fn approve(ref self: ContractState, spender: ContractAddress, amount: u256) -> Span<felt252> {
        let mode = self.mode.read();
        if mode == 'STICKY' && amount == 0 {
            return array![0].span();
        }
        self.erc20.approve(spender, amount);
        if mode == 'SILENT' {
            array![].span()
        } else {
            array![1].span()
        }
    }
    #[external(v0)]
    fn increase_allowance(ref self: ContractState, spender: ContractAddress, added: u256) -> bool {
        let owner = get_caller_address();
        self.erc20.approve(spender, self.erc20.allowance(owner, spender) + added)
    }
    #[external(v0)]
    fn increaseAllowance(ref self: ContractState, spender: ContractAddress, added: u256) -> bool {
        increase_allowance(ref self, spender, added)
    }
}

#[starknet::interface]
pub trait IShop<T> {
    fn buy(ref self: T, token: ContractAddress, amount: u256);
}

/// An app that takes payment out of an allowance.
#[starknet::contract]
pub mod Shop {
    use openzeppelin_interfaces::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
    use starknet::{ContractAddress, get_caller_address, get_contract_address};
    #[storage]
    struct Storage {}
    #[abi(embed_v0)]
    impl ShopImpl of super::IShop<ContractState> {
        fn buy(ref self: ContractState, token: ContractAddress, amount: u256) {
            IERC20Dispatcher { contract_address: token }
                .transfer_from(get_caller_address(), get_contract_address(), amount);
        }
    }
}

#[derive(Drop, Copy)]
struct Market {
    env: Env,
    cash: IERC20Dispatcher,
    shop: ContractAddress,
}

fn deploy(name: ByteArray, calldata: Array<felt252>) -> ContractAddress {
    let (address, _) = declare(name)
        .unwrap_syscall()
        .contract_class()
        .deploy(@calldata)
        .unwrap_syscall();
    address
}

/// A session that may call anything, with 100 of the token per call and per window.
fn market(mode: felt252) -> Market {
    let env = setup();
    default_fees(env);
    let cash = deploy("Cash", array![env.account.into(), mode]);
    let shop = deploy("Shop", array![]);
    add_session(env, 50, FEE_CAP, array![]);
    as_owner(env);
    ISessionSpendingPolicyDispatcher { contract_address: env.account }
        .set_spending_policy(session_key().public_key, cash, 100, 100, WINDOW);
    Market { env, cash: IERC20Dispatcher { contract_address: cash }, shop }
}

fn grant(m: Market, selector: felt252, spender: ContractAddress, amount: felt252) -> Call {
    Call {
        to: m.cash.contract_address, selector, calldata: array![spender.into(), amount, 0].span(),
    }
}

fn buy(m: Market, amount: felt252) -> Call {
    Call {
        to: m.shop,
        selector: selector!("buy"),
        calldata: array![m.cash.contract_address.into(), amount, 0].span(),
    }
}

fn open(m: Market, spender: ContractAddress) -> u256 {
    m.cash.allowance(m.env.account, spender)
}

fn self_paid(env: Env, calls: Array<Call>) {
    start_cheat_caller_address(env.account, Zero::zero());
    start_cheat_signature(env.account, session_signature(session_key(), 0x1, VALID_UNTIL.into()));
    IKamuiAccountDispatcher { contract_address: env.account }.__execute__(calls);
}

/// Allowances granted window after window and never used are not there for the spenders once the
/// session was revoked.
#[test]
fn unused_allowances_do_not_add_up_over_the_windows() {
    let m = market(0);
    let thief: ContractAddress = 'thief'.try_into().unwrap();
    for i in 0_u8..5 {
        start_cheat_block_timestamp_global(NOW + i.into() * WINDOW);
        let fresh: ContractAddress = ('thief' + 1 + i.into()).try_into().unwrap();
        // Half to one spender that collects, half to a new spender each window.
        execute_sponsored(
            m.env,
            array![
                grant(m, selector!("increase_allowance"), thief, 50),
                grant(m, selector!("approve"), fresh, 50),
            ],
            i.into(),
        );
        assert_eq!(open(m, fresh), 0);
    }
    as_owner(m.env);
    manager(m.env).revoke_session_key(session_key().public_key);
    assert_eq!(open(m, thief), 0);
    assert_eq!(m.cash.balance_of(m.env.account), 10_000);
}

#[test]
fn every_way_to_grant_is_closed_on_both_paths() {
    let m = market(0);
    let spender: ContractAddress = 'spender'.try_into().unwrap();
    let ways = array![
        selector!("approve"), selector!("increase_allowance"), selector!("increaseAllowance"),
    ];
    let mut offset = 0;
    for way in ways {
        execute_sponsored(m.env, array![grant(m, way, spender, 10)], offset);
        assert_eq!(open(m, spender), 0);
        self_paid(m.env, array![grant(m, way, spender, 10)]);
        assert_eq!(open(m, spender), 0);
        offset += 1;
    }
}

#[test]
fn an_allowance_is_used_in_the_same_transaction() {
    let m = market(0);
    execute_sponsored(
        m.env, array![grant(m, selector!("approve"), m.shop, 60), buy(m, 25), buy(m, 15)], 0,
    );
    assert_eq!(m.cash.balance_of(m.shop), 40);
    assert_eq!(open(m, m.shop), 0);
    // Nothing left to close, and twice the same spender.
    self_paid(
        m.env,
        array![
            grant(m, selector!("approve"), m.shop, 10), buy(m, 10),
            grant(m, selector!("increase_allowance"), m.shop, 20), buy(m, 5),
        ],
    );
    assert_eq!(m.cash.balance_of(m.shop), 55);
    assert_eq!(open(m, m.shop), 0);
}

/// The limits count what was granted, used or not, as before.
#[test]
#[should_panic(expected: 'Spending: over window limit')]
fn a_closed_allowance_still_counts_against_the_window() {
    let m = market(0);
    execute_sponsored(m.env, array![grant(m, selector!("approve"), m.shop, 60)], 0);
    execute_sponsored(m.env, array![grant(m, selector!("approve"), m.shop, 60)], 1);
}

/// The token keeps one number per spender, and the session changed it.
#[test]
fn what_an_owner_gave_the_same_spender_goes_too() {
    let m = market(0);
    let other: ContractAddress = 'other'.try_into().unwrap();
    let approvals = array![
        grant(m, selector!("approve"), m.shop, 5_000), grant(m, selector!("approve"), other, 5_000),
    ];
    owner_sends(m.env, owner_key(), approvals.span(), 'o1');
    // An owner's allowance stays open, also while the session does other things.
    execute_sponsored(m.env, array![buy(m, 1)], 0);
    assert_eq!(open(m, m.shop), 4_999);
    execute_sponsored(m.env, array![grant(m, selector!("increase_allowance"), m.shop, 1)], 1);
    assert_eq!(open(m, m.shop), 0);
    assert_eq!(open(m, other), 5_000);
}

#[test]
fn a_token_without_a_policy_is_closed_too() {
    let m = market(0);
    let coin = IERC20Dispatcher { contract_address: deploy("Coin", array![m.env.account.into()]) };
    let call = Call {
        to: coin.contract_address,
        selector: selector!("approve"),
        calldata: array![m.shop.into(), 100, 0].span(),
    };
    execute_sponsored(m.env, array![call], 0);
    assert_eq!(coin.allowance(m.env.account, m.shop), 0);
}

#[test]
fn a_token_that_answers_nothing_is_closed() {
    let m = market('SILENT');
    execute_sponsored(m.env, array![grant(m, selector!("approve"), m.shop, 10)], 0);
    assert_eq!(open(m, m.shop), 0);
}

#[test]
#[should_panic(expected: 'Session: allowance still open')]
fn a_token_that_keeps_the_allowance_open_fails_the_transaction() {
    let m = market('STICKY');
    execute_sponsored(m.env, array![grant(m, selector!("approve"), m.shop, 10)], 0);
}

/// An ERC-721 has no allowance to read, so its approval is left to an owner.
#[test]
#[should_panic(expected: ('ENTRYPOINT_NOT_FOUND', 'ENTRYPOINT_FAILED', 'ENTRYPOINT_FAILED'))]
fn a_session_cannot_approve_an_nft() {
    let m = market(0);
    let art = deploy("Art", array![m.env.account.into()]);
    let call = Call {
        to: art, selector: selector!("approve"), calldata: array![m.shop.into(), 1, 0].span(),
    };
    execute_sponsored(m.env, array![call], 0);
}

#[test]
#[should_panic(expected: 'Session: bad approval')]
fn an_approval_without_a_spender_is_refused() {
    let to = 'token'.try_into().unwrap();
    close_allowances(
        array![Call { to, selector: selector!("approve"), calldata: array![].span() }].span(),
    );
}

#[test]
fn an_owner_approval_stays_open() {
    let m = market(0);
    owner_sends(m.env, owner_key(), array![grant(m, selector!("approve"), m.shop, 7)].span(), 'o1');
    assert_eq!(open(m, m.shop), 7);
}
