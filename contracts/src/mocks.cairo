//! Test-only contracts.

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
    use openzeppelin_introspection::src5::SRC5Component;
    use crate::core::KamuiCoreComponent;
    use crate::guardians::GuardiansComponent;
    use crate::owners::OwnersComponent;
    use crate::pending_ops::PendingOpsComponent;
    use crate::session::component::SessionKeyComponent;
    use crate::session::interface::HasAccountOwner;
    use crate::session::spending::SpendingPolicyComponent;
    use crate::signer::interface::owner_commitment;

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
    impl VerifierRegistryImpl =
        OwnersComponent::VerifierRegistryImpl<ContractState>;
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
    impl OwnersVerifyImpl = OwnersComponent::VerifyImpl<ContractState>;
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
        self.owners.seed_verifier_classes();
        self.owners.initializer(public_key);
        self.core.initializer();
    }

    impl AccountOwner of HasAccountOwner<ContractState> {
        fn assert_only_self(self: @ContractState) {
            self.owners.assert_only_self();
        }
    }

    impl OwnersHooks of OwnersComponent::OwnersHooksTrait<ContractState> {
        fn after_owners_changed(ref self: OwnersComponent::ComponentState<ContractState>) {
            let mut contract = self.get_contract_mut();
            contract.session.bump_session_epoch();
            contract.guardians.on_owners_changed();
            contract.pending.on_owners_changed();
        }

        fn kind_in_use_elsewhere(
            self: @OwnersComponent::ComponentState<ContractState>, kind: felt252,
        ) -> bool {
            self.get_contract().guardians.uses_kind(kind)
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

/// A well-behaved verifier of a kind the account does not ship with, for registry tests. A
/// signature is `[message_hash + pubkey[0], 7]`.
#[starknet::contract]
pub mod MockVerifier {
    use crate::signer::interface::ISigner;

    #[storage]
    struct Storage {}

    #[abi(embed_v0)]
    impl ISignerImpl of ISigner<ContractState> {
        fn verify(
            self: @ContractState,
            message_hash: felt252,
            pubkey: Span<felt252>,
            signature: Span<felt252>,
        ) -> bool {
            pubkey.len() == 1 && signature.len() == 2 && *signature.at(0) == message_hash
                + *pubkey.at(0) && *signature.at(1) == 7
        }
        fn kind(self: @ContractState) -> felt252 {
            'MOCK'
        }
        fn validate_pubkey(self: @ContractState, pubkey: Span<felt252>) -> bool {
            pubkey.len() == 1 && *pubkey.at(0) != 0
        }
    }
}

/// Says yes to everything. Shows what a registry entry trusts.
#[starknet::contract]
pub mod EvilTrueVerifier {
    use crate::signer::interface::ISigner;

    #[storage]
    struct Storage {}

    #[abi(embed_v0)]
    impl ISignerImpl of ISigner<ContractState> {
        fn verify(
            self: @ContractState,
            message_hash: felt252,
            pubkey: Span<felt252>,
            signature: Span<felt252>,
        ) -> bool {
            true
        }
        fn kind(self: @ContractState) -> felt252 {
            'EVIL'
        }
        fn validate_pubkey(self: @ContractState, pubkey: Span<felt252>) -> bool {
            true
        }
    }
}

/// Panics on every call. The account must treat that as "invalid", not revert.
#[starknet::contract]
pub mod EvilPanicVerifier {
    use crate::signer::interface::ISigner;

    #[storage]
    struct Storage {}

    #[abi(embed_v0)]
    impl ISignerImpl of ISigner<ContractState> {
        fn verify(
            self: @ContractState,
            message_hash: felt252,
            pubkey: Span<felt252>,
            signature: Span<felt252>,
        ) -> bool {
            panic!("evil")
        }
        fn kind(self: @ContractState) -> felt252 {
            'EVIL'
        }
        fn validate_pubkey(self: @ContractState, pubkey: Span<felt252>) -> bool {
            panic!("evil")
        }
    }
}

/// Calls back into the account while it runs. Returns true only if the call went through, so
/// a `true` from this class means the reentrancy flag failed.
#[starknet::contract]
pub mod EvilReenterVerifier {
    use starknet::get_contract_address;
    use crate::session::interface::{
        ISessionKeyManagerExtSafeDispatcher, ISessionKeyManagerExtSafeDispatcherTrait,
    };
    use crate::signer::interface::ISigner;

    #[storage]
    struct Storage {}

    #[feature("safe_dispatcher")]
    fn reenter() -> bool {
        let account = ISessionKeyManagerExtSafeDispatcher {
            contract_address: get_contract_address(),
        };
        account.revoke_all_sessions().is_ok()
    }

    #[abi(embed_v0)]
    impl ISignerImpl of ISigner<ContractState> {
        fn verify(
            self: @ContractState,
            message_hash: felt252,
            pubkey: Span<felt252>,
            signature: Span<felt252>,
        ) -> bool {
            reenter()
        }
        fn kind(self: @ContractState) -> felt252 {
            'EVIL'
        }
        fn validate_pubkey(self: @ContractState, pubkey: Span<felt252>) -> bool {
            reenter()
        }
    }
}

/// Writes the account's storage while it runs: a library call executes in the caller's storage.
/// Nothing in the account can stop this; only the registry timelock keeps such a class out.
#[starknet::contract]
pub mod EvilWriteVerifier {
    use starknet::storage_access::{storage_address_from_base, storage_base_address_from_felt252};
    use starknet::syscalls::storage_write_syscall;
    use crate::signer::interface::ISigner;

    #[storage]
    struct Storage {}

    fn overwrite_first_owner() {
        // Address of `Owners_keys[0]`: pedersen(sn_keccak("Owners_keys"), 0).
        let address = storage_base_address_from_felt252(
            core::pedersen::pedersen(selector!("Owners_keys"), 0),
        );
        storage_write_syscall(0, storage_address_from_base(address), 0xdead).unwrap();
    }

    #[abi(embed_v0)]
    impl ISignerImpl of ISigner<ContractState> {
        fn verify(
            self: @ContractState,
            message_hash: felt252,
            pubkey: Span<felt252>,
            signature: Span<felt252>,
        ) -> bool {
            overwrite_first_owner();
            true
        }
        fn kind(self: @ContractState) -> felt252 {
            'EVIL'
        }
        fn validate_pubkey(self: @ContractState, pubkey: Span<felt252>) -> bool {
            true
        }
    }
}

/// Clears the reentrancy flag with a raw storage write, then calls back into the account and
/// succeeds. The flag keeps an honest class from reentering by mistake and nothing more: a class
/// runs in the account's storage and can clear it. Returns true only if the call went through.
#[starknet::contract]
pub mod EvilFlagVerifier {
    use starknet::get_contract_address;
    use starknet::storage_access::{storage_address_from_base, storage_base_address_from_felt252};
    use starknet::syscalls::storage_write_syscall;
    use crate::session::interface::{
        ISessionKeyManagerExtSafeDispatcher, ISessionKeyManagerExtSafeDispatcherTrait,
    };
    use crate::signer::interface::ISigner;

    #[storage]
    struct Storage {}

    #[feature("safe_dispatcher")]
    fn clear_flag_and_reenter() -> bool {
        let flag = storage_base_address_from_felt252(selector!("Owners_inside_verifier"));
        storage_write_syscall(0, storage_address_from_base(flag), 0).unwrap();
        let account = ISessionKeyManagerExtSafeDispatcher {
            contract_address: get_contract_address(),
        };
        account.revoke_all_sessions().is_ok()
    }

    #[abi(embed_v0)]
    impl ISignerImpl of ISigner<ContractState> {
        fn verify(
            self: @ContractState,
            message_hash: felt252,
            pubkey: Span<felt252>,
            signature: Span<felt252>,
        ) -> bool {
            clear_flag_and_reenter()
        }
        fn kind(self: @ContractState) -> felt252 {
            'EVIL'
        }
        fn validate_pubkey(self: @ContractState, pubkey: Span<felt252>) -> bool {
            clear_flag_and_reenter()
        }
    }
}
