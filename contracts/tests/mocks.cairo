//! Test-only contracts. `scripts/build-test-contracts.sh` builds them for the devnet scripts.

#[starknet::interface]
pub trait ITarget<TContractState> {
    fn ping(ref self: TContractState);
    fn transfer(ref self: TContractState, recipient: felt252, amount: u256);
    fn approve(ref self: TContractState, spender: felt252, amount: u256);
    fn count(self: @TContractState) -> u32;
}

/// Counts the calls it receives.
#[starknet::contract]
pub mod Target {
    use starknet::storage::{StoragePointerReadAccess, StoragePointerWriteAccess};

    #[storage]
    struct Storage {
        count: u32,
    }

    #[abi(embed_v0)]
    impl TargetImpl of super::ITarget<ContractState> {
        fn ping(ref self: ContractState) {
            self.count.write(self.count.read() + 1);
        }

        fn transfer(ref self: ContractState, recipient: felt252, amount: u256) {
            self.count.write(self.count.read() + 1);
        }

        fn approve(ref self: ContractState, spender: felt252, amount: u256) {
            self.count.write(self.count.read() + 1);
        }

        fn count(self: @ContractState) -> u32 {
            self.count.read()
        }
    }
}

/// A Kamui account whose first owner key is set at deployment, with no social login. For
/// devnets, where there are no SNIP-36 proofs to recover with. Owners, sessions and outside
/// execution are the production code.
#[starknet::contract(account)]
pub mod DevAccount {
    use GuardiansComponent::InternalTrait as GuardiansInternalTrait;
    use PendingOpsComponent::InternalTrait as PendingInternalTrait;
    use kamui::core::KamuiCoreComponent;
    use kamui::guardians::GuardiansComponent;
    use kamui::owners::OwnersComponent;
    use kamui::pending_ops::PendingOpsComponent;
    use kamui::session::component::SessionKeyComponent;
    use kamui::session::interface::HasAccountOwner;
    use kamui::session::spending::SpendingPolicyComponent;
    use kamui::signer::interface::owner_commitment;
    use openzeppelin_introspection::src5::SRC5Component;

    component!(path: OwnersComponent, storage: owners, event: OwnersEvent);
    component!(path: SRC5Component, storage: src5, event: SRC5Event);
    component!(path: SessionKeyComponent, storage: session, event: SessionEvent);
    component!(path: SpendingPolicyComponent, storage: spending, event: SpendingEvent);
    component!(path: KamuiCoreComponent, storage: core, event: CoreEvent);
    component!(path: PendingOpsComponent, storage: pending, event: PendingEvent);
    component!(path: GuardiansComponent, storage: guardians, event: GuardiansEvent);

    #[abi(embed_v0)]
    impl KamuiAccountImpl = KamuiCoreComponent::KamuiAccountImpl<ContractState>;
    #[abi(embed_v0)]
    impl OutsideExecutionV2Impl =
        KamuiCoreComponent::OutsideExecutionV2Impl<ContractState>;
    #[abi(embed_v0)]
    impl OwnersImpl = OwnersComponent::OwnersImpl<ContractState>;
    #[abi(embed_v0)]
    impl OwnerKindsImpl = OwnersComponent::OwnerKindsImpl<ContractState>;
    #[abi(embed_v0)]
    impl KeepSessionsImpl = OwnersComponent::KeepSessionsImpl<ContractState>;
    #[abi(embed_v0)]
    impl PendingOpsImpl = PendingOpsComponent::PendingOpsImpl<ContractState>;
    #[abi(embed_v0)]
    impl GuardiansImpl = GuardiansComponent::GuardiansImpl<ContractState>;
    #[abi(embed_v0)]
    impl SRC5Impl = SRC5Component::SRC5Impl<ContractState>;
    #[abi(embed_v0)]
    impl SessionKeyManagerImpl =
        SessionKeyComponent::SessionKeyManagerImpl<ContractState>;
    #[abi(embed_v0)]
    impl SessionKeyManagerExtImpl =
        SessionKeyComponent::SessionKeyManagerExtImpl<ContractState>;
    #[abi(embed_v0)]
    impl SessionSpendingPolicyImpl =
        SpendingPolicyComponent::SessionSpendingPolicyImpl<ContractState>;

    impl OwnersReadImpl = OwnersComponent::ReadImpl<ContractState>;
    impl OwnersInternalImpl = OwnersComponent::InternalImpl<ContractState>;
    impl SessionInternalImpl = SessionKeyComponent::InternalImpl<ContractState>;
    impl CoreInternalImpl = KamuiCoreComponent::InternalImpl<ContractState>;

    #[storage]
    struct Storage {
        #[substorage(v0)]
        owners: OwnersComponent::Storage,
        #[substorage(v0)]
        src5: SRC5Component::Storage,
        #[substorage(v0)]
        session: SessionKeyComponent::Storage,
        #[substorage(v0)]
        spending: SpendingPolicyComponent::Storage,
        #[substorage(v0)]
        core: KamuiCoreComponent::Storage,
        #[substorage(v0)]
        pending: PendingOpsComponent::Storage,
        #[substorage(v0)]
        guardians: GuardiansComponent::Storage,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    enum Event {
        #[flat]
        OwnersEvent: OwnersComponent::Event,
        #[flat]
        SRC5Event: SRC5Component::Event,
        #[flat]
        SessionEvent: SessionKeyComponent::Event,
        #[flat]
        SpendingEvent: SpendingPolicyComponent::Event,
        #[flat]
        CoreEvent: KamuiCoreComponent::Event,
        #[flat]
        PendingEvent: PendingOpsComponent::Event,
        #[flat]
        GuardiansEvent: GuardiansComponent::Event,
    }

    #[constructor]
    fn constructor(ref self: ContractState, public_key: felt252) {
        self.owners.initializer(public_key);
        self.core.initializer();
    }

    impl AccountOwner of HasAccountOwner<ContractState> {
        fn assert_only_self(self: @ContractState) {
            self.owners.assert_only_self();
        }
    }

    impl OwnersHooks of OwnersComponent::OwnersHooksTrait<ContractState> {
        fn after_owners_changed(
            ref self: OwnersComponent::ComponentState<ContractState>, keep_sessions: bool,
        ) {
            let mut contract = self.get_contract_mut();
            if !keep_sessions {
                contract.session.bump_session_epoch();
            }
            contract.guardians.on_owners_changed();
            contract.pending.on_owners_changed();
        }

        fn owner_reserved_elsewhere(
            self: @OwnersComponent::ComponentState<ContractState>,
            kind: felt252,
            pubkey: Span<felt252>,
        ) -> bool {
            self.get_contract().guardians.is_guardian(owner_commitment(kind, pubkey))
        }
    }
}
