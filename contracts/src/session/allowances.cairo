//! No allowance a session grants outlives its transaction.
//!
//! A spending policy (`spending.cairo`, SNIP-41 Part H) counts what a session grants per window,
//! not what is still open. Without this, unused allowances add up over the windows, survive the
//! end of the session, and a spender can take them all at once. So after a session's calls have
//! run, the account reads each allowance they granted and sets what is left to zero.
//!
//! - A session approves and uses an allowance in the same transaction, or not at all.
//! - The whole allowance goes, also what an owner gave the same spender on the same token before:
//!   the token keeps one number per spender, and the session changed it.
//! - A contract that cannot answer `allowance` or that keeps the allowance open makes the
//!   transaction fail. That includes `approve` on an ERC-721, whose argument is a token and not an
//!   amount: an owner has to do it.
//! - A contract that is both an ERC-20 and an ERC-721 is not covered: its `approve` may name one
//!   NFT while `allowance` says zero, and that approval stays. The keychain refuses `approve` in a
//!   session outside a reviewed preset for this reason too.
//! - It applies with or without a policy, on both execution paths, and never to an owner's calls.
//! - Only what the session itself grants through `approve`, `increase_allowance` and
//!   `increaseAllowance` is closed. `set_approval_for_all` and `permit` are not.
use core::num::traits::Zero;
use openzeppelin_interfaces::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
use starknet::account::Call;
use starknet::syscalls::call_contract_syscall;
use starknet::{ContractAddress, SyscallResultTrait, get_contract_address};

pub mod Errors {
    pub const BAD_CALLDATA: felt252 = 'Session: bad approval';
    pub const STILL_OPEN: felt252 = 'Session: allowance still open';
}

/// ERC-20 selectors that let someone else spend.
fn grants_allowance(selector: felt252) -> bool {
    selector == selector!("approve")
        || selector == selector!("increase_allowance")
        || selector == selector!("increaseAllowance")
}

/// Sets to zero what is left of every allowance `calls` granted. Call it once a session's calls
/// have run.
pub fn close_allowances(calls: Span<Call>) {
    let account = get_contract_address();
    for call in calls {
        if !grants_allowance(*call.selector) {
            continue;
        }
        let calldata = *call.calldata;
        assert(calldata.len() != 0, Errors::BAD_CALLDATA);
        let spender: ContractAddress = (*calldata.at(0)).try_into().expect(Errors::BAD_CALLDATA);
        let token = IERC20Dispatcher { contract_address: *call.to };
        if token.allowance(account, spender).is_zero() {
            continue;
        }
        // The answer is not read: a token may return false instead of failing, or nothing.
        call_contract_syscall(*call.to, selector!("approve"), array![spender.into(), 0, 0].span())
            .unwrap_syscall();
        assert(token.allowance(account, spender).is_zero(), Errors::STILL_OPEN);
    }
}
