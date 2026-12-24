use crate::jwt::types::Issuer;

/// May remove keys and recovery auds, with no delay, down to the last one. `DEFAULT_ADMIN_ROLE`
/// adds recovery auds, also with no delay: what protects an account is the seven-day wait of an
/// override and its owner's cancel. Watch `WhitelistAdded`.
pub const REVOKER_ROLE: felt252 = selector!("REVOKER_ROLE");

#[starknet::interface]
pub trait IWhitelistedAudienceRecoverable<T> {
    /// `iss` is the raw claim from the token, so the prover looks up without mapping it to an
    /// `Issuer`.
    fn is_whitelisted(self: @T, iss: ByteArray, aud: ByteArray) -> bool;
    fn add_whitelisted(ref self: T, issuer: Issuer, aud: ByteArray);
    fn remove_whitelisted(ref self: T, issuer: Issuer, aud: ByteArray);
}

#[derive(Drop, Debug, PartialEq, starknet::Event)]
pub struct WhitelistAddedEvent {
    pub iss: felt252,
    pub aud: felt252,
}

#[derive(Drop, Debug, PartialEq, starknet::Event)]
pub struct WhitelistRemovedEvent {
    pub iss: felt252,
    pub aud: felt252,
}

#[starknet::component]
pub mod RecoveryAudienceComponent {
    use AccessControlComponent::InternalTrait;
    use openzeppelin_access::accesscontrol::{AccessControlComponent, DEFAULT_ADMIN_ROLE};
    use openzeppelin_introspection::src5::SRC5Component;
    use starknet::storage::{
        Map, StoragePathEntry, StoragePointerReadAccess, StoragePointerWriteAccess,
    };
    use crate::jwt::types::{Issuer, IssuerTrait, slot};
    use super::{
        IWhitelistedAudienceRecoverable, REVOKER_ROLE, WhitelistAddedEvent, WhitelistRemovedEvent,
    };

    #[storage]
    pub struct Storage {
        /// (h(iss), h(aud)) => allowed to recover any account under iss.
        whitelist: Map<(felt252, felt252), bool>,
        /// Bumped on every key or aud removal in the registry. A pending override records
        /// it, and finalize refuses if it moved: a revocation cancels queued recoveries.
        // ponytail: one global counter; per-(iss, kid) binding if blanket cancels hurt.
        revocations: u64,
        /// Kamui: the block of the latest revocation. `recover` refuses a proof whose base block
        /// is not after it: such a proof read the registry before the revocation.
        last_revocation_block: u64,
    }

    #[event]
    #[derive(Drop, Debug, PartialEq, starknet::Event)]
    pub enum Event {
        WhitelistAdded: WhitelistAddedEvent,
        WhitelistRemoved: WhitelistRemovedEvent,
    }

    #[embeddable_as(WhitelistedAudienceRecoverableImpl)]
    pub impl WhitelistedAudienceRecoverable<
        TContractState,
        +HasComponent<TContractState>,
        +Drop<TContractState>,
        impl Access: AccessControlComponent::HasComponent<TContractState>,
        +SRC5Component::HasComponent<TContractState>,
    > of IWhitelistedAudienceRecoverable<ComponentState<TContractState>> {
        fn is_whitelisted(
            self: @ComponentState<TContractState>, iss: ByteArray, aud: ByteArray,
        ) -> bool {
            let iss = slot(@iss);
            let aud = slot(@aud);
            self.whitelist.entry((iss, aud)).read()
        }

        fn add_whitelisted(
            ref self: ComponentState<TContractState>, issuer: Issuer, aud: ByteArray,
        ) {
            get_dep_component!(@self, Access).assert_only_role(DEFAULT_ADMIN_ROLE);
            self.add_in_whitelist(issuer, aud);
        }

        fn remove_whitelisted(
            ref self: ComponentState<TContractState>, issuer: Issuer, aud: ByteArray,
        ) {
            get_dep_component!(@self, Access).assert_only_role(REVOKER_ROLE);
            self.remove_from_whitelist(issuer, aud);
        }
    }

    #[generate_trait]
    pub impl RecoveryAudienceInternalImpl<
        TContractState, +HasComponent<TContractState>,
    > of RecoveryAudienceInternalTrait<TContractState> {
        fn add_in_whitelist(
            ref self: ComponentState<TContractState>, issuer: Issuer, aud: ByteArray,
        ) {
            let iss = slot(@issuer.iss());
            let aud = slot(@aud);
            assert(!self.whitelist.entry((iss, aud)).read(), 'ALREADY_WHITELISTED');
            self.whitelist.entry((iss, aud)).write(true);
            self.emit(WhitelistAddedEvent { iss, aud });
        }

        fn remove_from_whitelist(
            ref self: ComponentState<TContractState>, issuer: Issuer, aud: ByteArray,
        ) {
            let iss = slot(@issuer.iss());
            let aud = slot(@aud);
            assert(self.whitelist.entry((iss, aud)).read(), 'NOT_WHITELISTED');
            self.whitelist.entry((iss, aud)).write(false);
            self.bump_revocations();
            self.emit(WhitelistRemovedEvent { iss, aud })
        }

        fn bump_revocations(ref self: ComponentState<TContractState>) {
            self.revocations.write(self.revocations.read() + 1);
            self.last_revocation_block.write(starknet::get_block_number());
        }

        fn last_revocation_block(self: @ComponentState<TContractState>) -> u64 {
            self.last_revocation_block.read()
        }

        fn revocations(self: @ComponentState<TContractState>) -> u64 {
            self.revocations.read()
        }
    }
}

#[cfg(test)]
mod tests {
    use snforge_std::{ContractClassTrait, DeclareResultTrait, declare, start_cheat_caller_address};
    use starknet::{ContractAddress, SyscallResultTrait};
    use crate::jwt::registry::{IJwkRegistryDispatcher, IJwkRegistryDispatcherTrait};
    use crate::jwt::types::{Issuer, IssuerTrait};
    use super::{
        IWhitelistedAudienceRecoverableDispatcher, IWhitelistedAudienceRecoverableDispatcherTrait,
        IWhitelistedAudienceRecoverableSafeDispatcher,
        IWhitelistedAudienceRecoverableSafeDispatcherTrait,
    };

    fn owner() -> ContractAddress {
        'owner'.try_into().unwrap()
    }

    fn google() -> ByteArray {
        Issuer::Google.iss()
    }

    fn apple() -> ByteArray {
        Issuer::Apple.iss()
    }

    fn deploy() -> (
        IWhitelistedAudienceRecoverableDispatcher, IWhitelistedAudienceRecoverableSafeDispatcher,
    ) {
        let class = declare("JwkRegistry").unwrap_syscall().contract_class();
        let (address, _) = class.deploy(@array![owner().into()]).unwrap_syscall();
        start_cheat_caller_address(address, owner());
        IJwkRegistryDispatcher { contract_address: address }
            .initialize(array![(Issuer::Google, "aud"), (Issuer::Apple, "apple-aud")]);
        (
            IWhitelistedAudienceRecoverableDispatcher { contract_address: address },
            IWhitelistedAudienceRecoverableSafeDispatcher { contract_address: address },
        )
    }

    fn error(result: Result<(), Array<felt252>>) -> felt252 {
        match result {
            Ok(_) => panic!("call succeeded"),
            Err(e) => *e.at(0),
        }
    }

    #[test]
    fn initialize_seeds_one_aud_per_iss() {
        let (list, _) = deploy();
        assert!(list.is_whitelisted(google(), "aud"));
        assert!(list.is_whitelisted(apple(), "apple-aud"));
        assert!(!list.is_whitelisted(google(), "apple-aud"));
        assert!(!list.is_whitelisted(apple(), "aud"));
        assert!(!list.is_whitelisted("other", "aud"));
    }

    #[test]
    #[feature("safe_dispatcher")]
    fn owner_adds_once() {
        let (list, safe) = deploy();
        list.add_whitelisted(Issuer::Google, "aud2");
        assert!(list.is_whitelisted(google(), "aud2"));
        assert!(error(safe.add_whitelisted(Issuer::Google, "aud2")) == 'ALREADY_WHITELISTED');
    }

    /// Also the last one: a compromised recovery app must not stay because it is the only one.
    #[test]
    #[feature("safe_dispatcher")]
    fn every_aud_of_an_iss_can_be_removed_and_each_removal_is_a_revocation() {
        let (list, safe) = deploy();
        let registry = IJwkRegistryDispatcher { contract_address: list.contract_address };
        list.add_whitelisted(Issuer::Google, "aud2");
        list.remove_whitelisted(Issuer::Google, "aud");
        assert!(registry.revocation_count() == 1);
        assert!(!list.is_whitelisted(google(), "aud") && list.is_whitelisted(google(), "aud2"));
        list.remove_whitelisted(Issuer::Google, "aud2");
        assert!(registry.revocation_count() == 2);
        assert!(!list.is_whitelisted(google(), "aud2"));
        // Another issuer's list is its own.
        assert!(list.is_whitelisted(apple(), "apple-aud"));
        assert!(error(safe.remove_whitelisted(Issuer::Google, "aud2")) == 'NOT_WHITELISTED');
        list.add_whitelisted(Issuer::Google, "aud");
        assert!(list.is_whitelisted(google(), "aud"));
    }

    #[test]
    #[feature("safe_dispatcher")]
    fn stranger_cannot_write() {
        let (_, safe) = deploy();
        start_cheat_caller_address(safe.contract_address, 'stranger'.try_into().unwrap());
        assert!(error(safe.add_whitelisted(Issuer::Google, "aud2")) == 'Caller is missing role');
        assert!(error(safe.remove_whitelisted(Issuer::Google, "aud")) == 'Caller is missing role');
    }
}
