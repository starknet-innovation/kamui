//! The on-chain list of account class moves `(from, to)` that an account may make. The list only
//! allows a move: an owner of each account approves it, see `src/upgrade.cairo`.
//!
//! One admin, set at deployment, with no way to change it. The contract cannot be upgraded.
//! Not audited.
//!
//! The class hash of this contract fixes its address, which `src/upgrade.cairo` pins. After any
//! change here, compute the address again: `scripts/class-list-address.ts` prints it and
//! `tests/test_class_list.cairo` fails until the pin matches.
use starknet::{ClassHash, ContractAddress};

/// Seconds between announcing a move and the first upgrade that may use it.
pub const LIST_DELAY: u64 = 172_800;

#[starknet::interface]
pub trait IAccountClassList<T> {
    /// Announces that accounts running `from` may move to `to`, once `LIST_DELAY` has passed. Admin
    /// only. A withdrawn move can be announced again and waits again.
    fn announce(ref self: T, from: ClassHash, to: ClassHash);
    /// Withdraws a move at once, ready or not. Admin only. Accounts that already moved stay.
    fn withdraw(ref self: T, from: ClassHash, to: ClassHash);
    /// When the move becomes usable, or 0 if it is not listed.
    fn ready_at(self: @T, from: ClassHash, to: ClassHash) -> u64;
    /// The one account that can change the list.
    fn admin(self: @T) -> ContractAddress;
}

#[starknet::contract]
pub mod AccountClassList {
    use core::num::traits::Zero;
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess,
        StoragePointerWriteAccess,
    };
    use starknet::{ClassHash, ContractAddress, get_block_timestamp, get_caller_address};
    use super::LIST_DELAY;

    #[storage]
    struct Storage {
        admin: ContractAddress,
        moves: Map<(ClassHash, ClassHash), u64>,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    enum Event {
        MoveAnnounced: MoveAnnounced,
        MoveWithdrawn: MoveWithdrawn,
    }
    #[derive(Drop, starknet::Event)]
    struct MoveAnnounced {
        #[key]
        from: ClassHash,
        #[key]
        to: ClassHash,
        ready_at: u64,
    }
    #[derive(Drop, starknet::Event)]
    struct MoveWithdrawn {
        #[key]
        from: ClassHash,
        #[key]
        to: ClassHash,
    }

    #[constructor]
    fn constructor(ref self: ContractState, admin: ContractAddress) {
        assert(admin.is_non_zero(), 'LIST_ZERO_ADMIN');
        self.admin.write(admin);
    }

    #[abi(embed_v0)]
    impl ListImpl of super::IAccountClassList<ContractState> {
        fn announce(ref self: ContractState, from: ClassHash, to: ClassHash) {
            assert(get_caller_address() == self.admin.read(), 'LIST_NOT_ADMIN');
            assert(to.is_non_zero(), 'LIST_ZERO_CLASS');
            assert(self.moves.read((from, to)) == 0, 'LIST_ALREADY_LISTED');
            let ready_at = get_block_timestamp() + LIST_DELAY;
            self.moves.write((from, to), ready_at);
            self.emit(MoveAnnounced { from, to, ready_at });
        }
        fn withdraw(ref self: ContractState, from: ClassHash, to: ClassHash) {
            assert(get_caller_address() == self.admin.read(), 'LIST_NOT_ADMIN');
            self.moves.write((from, to), 0);
            self.emit(MoveWithdrawn { from, to });
        }
        fn ready_at(self: @ContractState, from: ClassHash, to: ClassHash) -> u64 {
            self.moves.read((from, to))
        }
        fn admin(self: @ContractState) -> ContractAddress {
            self.admin.read()
        }
    }
}
