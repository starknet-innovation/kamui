//! Test-only contracts for upgrades. First a made-up later class, version 3: the same account plus
//! one field and one view.

#[starknet::contract(account)]
pub mod KamuiAccountV2 {
    use AccountUpgradeComponent::InternalTrait as UpgradeInternalTrait;
    use GuardiansComponent::InternalTrait as GuardiansInternalTrait;
    use PendingOpsComponent::InternalTrait as PendingInternalTrait;
    use SocialComponent::InternalSocialComponentTrait;
    use kamui::core::KamuiCoreComponent;
    use kamui::guardians::GuardiansComponent;
    use kamui::owners::OwnersComponent;
    use kamui::pending_ops::PendingOpsComponent;
    use kamui::session::component::SessionKeyComponent;
    use kamui::session::interface::HasAccountOwner;
    use kamui::session::spending::SpendingPolicyComponent;
    use kamui::signer::interface::owner_commitment;
    use kamui::social::component::{RecoveryTarget, SocialComponent};
    use kamui::upgrade::{AccountUpgradeComponent, UpgradeConfig};
    use openzeppelin_introspection::src5::SRC5Component;
    use openzeppelin_upgrades::UpgradeableComponent;
    use starknet::SyscallResultTrait;
    use starknet::storage::{StoragePointerReadAccess, StoragePointerWriteAccess};

    component!(path: OwnersComponent, storage: owners, event: OwnersEvent);
    component!(path: SRC5Component, storage: src5, event: SRC5Event);
    component!(path: SessionKeyComponent, storage: session, event: SessionEvent);
    component!(path: SpendingPolicyComponent, storage: spending, event: SpendingEvent);
    component!(path: KamuiCoreComponent, storage: core, event: CoreEvent);
    component!(path: SocialComponent, storage: social, event: SocialEvent);
    component!(path: PendingOpsComponent, storage: pending, event: PendingEvent);
    component!(path: GuardiansComponent, storage: guardians, event: GuardiansEvent);
    component!(path: UpgradeableComponent, storage: upgradeable, event: UpgradeableEvent);
    component!(path: AccountUpgradeComponent, storage: upgrade, event: UpgradeEvent);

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
    #[abi(embed_v0)]
    impl SocialRecoverableImpl =
        SocialComponent::SocialRecoverableImpl<ContractState>;
    #[abi(embed_v0)]
    impl PendingOverrideRecoveryImpl =
        SocialComponent::PendingOverrideRecoveryImpl<ContractState>;
    #[abi(embed_v0)]
    impl LoginDelayImpl = SocialComponent::LoginDelayImpl<ContractState>;

    #[abi(embed_v0)]
    impl AccountUpgradeImpl =
        AccountUpgradeComponent::AccountUpgradeImpl<ContractState>;

    impl OwnersReadImpl = OwnersComponent::ReadImpl<ContractState>;
    impl OwnersInternalImpl = OwnersComponent::InternalImpl<ContractState>;
    impl SessionInternalImpl = SessionKeyComponent::InternalImpl<ContractState>;
    impl CoreInternalImpl = KamuiCoreComponent::InternalImpl<ContractState>;

    #[storage]
    struct Storage {
        V2_migrated_from: u32,
        V2_note: felt252,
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
        social: SocialComponent::Storage,
        #[substorage(v0)]
        pending: PendingOpsComponent::Storage,
        #[substorage(v0)]
        guardians: GuardiansComponent::Storage,
        #[substorage(v0)]
        upgradeable: UpgradeableComponent::Storage,
        #[substorage(v0)]
        upgrade: AccountUpgradeComponent::Storage,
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
        SocialEvent: SocialComponent::Event,
        #[flat]
        PendingEvent: PendingOpsComponent::Event,
        #[flat]
        GuardiansEvent: GuardiansComponent::Event,
        #[flat]
        UpgradeableEvent: UpgradeableComponent::Event,
        #[flat]
        UpgradeEvent: AccountUpgradeComponent::Event,
    }

    /// The address commits to `(aud, identity)` only, so it can be computed from a login.
    /// There is no owner until the first recovery.
    #[constructor]
    fn constructor(ref self: ContractState, aud: ByteArray, identity: felt252) {
        self.social.initializer(aud, identity);
        self.core.initializer();
        self.upgrade.initializer();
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
            // A pending override was proven against the previous owner set.
            contract.social.on_key_changed();
            // Sessions do not survive a change of owners: a new login may mean an old key is
            // compromised. An owner that adds a key can choose otherwise.
            if !keep_sessions {
                contract.session.bump_session_epoch();
            }
            // A pending guardian recovery was approved against the previous owner set.
            contract.guardians.on_owners_changed();
            // Every pending proposal was made by the previous owner set.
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

    impl Upgrades of UpgradeConfig<ContractState> {
        fn version() -> u32 {
            3
        }

        /// Every upgrade cuts off login proofs made by the old class's `prove_jwt`.
        fn before_upgrade(ref self: ContractState) {
            self.social.refuse_earlier_proofs();
        }

        fn login_state(self: @ContractState) -> felt252 {
            self.social.login_state()
        }

        fn migrate(ref self: ContractState, from_version: u32, data: Span<felt252>) {
            self.V2_migrated_from.write(from_version);
            self.V2_note.write(*data.at(0));
            // A faulty migration, for the tests of the state check: writes one raw storage slot.
            if data.len() == 3 {
                starknet::syscalls::storage_write_syscall(
                    0, (*data.at(1)).try_into().unwrap(), *data.at(2),
                )
                    .unwrap_syscall();
            }
        }
    }

    #[external(v0)]
    fn v2_state(self: @ContractState) -> (u32, felt252) {
        (self.V2_migrated_from.read(), self.V2_note.read())
    }

    impl Recovery of RecoveryTarget<ContractState> {
        fn recovery_anchor(self: @ContractState) -> felt252 {
            self.owners.anchor()
        }

        fn assert_can_recover(self: @ContractState, new_pubkey: felt252) {
            self.owners.assert_recoverable_owner(new_pubkey);
        }

        fn apply_recovery(ref self: ContractState, new_pubkey: felt252, signature: Span<felt252>) {
            self.owners.add_recovered_owner(new_pubkey, signature);
        }
    }
}

#[starknet::interface]
pub trait IV2State<T> {
    fn v2_state(self: @T) -> (u32, felt252);
}

/// Claims to be a Kamui account but keeps its owners under another storage name.
#[starknet::contract]
pub mod RenamedStorage {
    use starknet::storage::{Map, StorageMapReadAccess};
    #[storage]
    struct Storage {
        New_owner_keys: Map<u32, felt252>,
    }
    #[external(v0)]
    fn account_class_version(self: @ContractState) -> (felt252, u32) {
        (kamui::upgrade::ACCOUNT_CLASS_MAGIC, 3)
    }
    #[external(v0)]
    fn migrate_account(ref self: ContractState, data: Array<felt252>) {}
    #[external(v0)]
    fn identity(self: @ContractState) -> felt252 {
        0xabc
    }
    #[external(v0)]
    fn login_state(self: @ContractState) -> felt252 {
        0
    }
    #[external(v0)]
    fn get_owners(self: @ContractState) -> Array<felt252> {
        let key = self.New_owner_keys.read(0);
        if key == 0 {
            array![]
        } else {
            array![key]
        }
    }
    #[external(v0)]
    fn get_owners_anchor(self: @ContractState) -> felt252 {
        0
    }
    #[external(v0)]
    fn get_owner_at(self: @ContractState, slot: u32) -> (felt252, Array<felt252>) {
        (0, array![])
    }
    #[external(v0)]
    fn get_guardian_count(self: @ContractState) -> u32 {
        0
    }
    #[external(v0)]
    fn get_guardian_threshold(self: @ContractState) -> u8 {
        0
    }
    #[external(v0)]
    fn get_guardian(self: @ContractState, guardian_id: u32) -> (felt252, Array<felt252>, u8) {
        (0, array![], 0)
    }
    #[external(v0)]
    fn supports_interface(self: @ContractState, interface_id: felt252) -> bool {
        true
    }
    #[external(v0)]
    fn is_valid_signature(
        self: @ContractState, hash: felt252, signature: Array<felt252>,
    ) -> felt252 {
        0
    }
    #[external(v0)]
    fn get_guardians_version(self: @ContractState) -> u32 {
        0
    }
    #[external(v0)]
    fn get_recovery_nonce(self: @ContractState) -> u32 {
        0
    }
    #[external(v0)]
    fn get_pending_guardian_recovery(self: @ContractState) -> (u64, felt252, felt252, felt252) {
        (0, 0, 0, 0)
    }
}

/// Has the version entry point, with another constant.
#[starknet::contract]
pub mod WrongMagic {
    #[storage]
    struct Storage {}
    #[external(v0)]
    fn account_class_version(self: @ContractState) -> (felt252, u32) {
        ('SOMETHING_ELSE', 9)
    }
}

/// Answers like a newer Kamui account until block 1,000, then no longer: only a check at the time
/// of the upgrade sees it.
#[starknet::contract]
pub mod ShiftingClass {
    #[storage]
    struct Storage {}
    #[external(v0)]
    fn account_class_version(self: @ContractState) -> (felt252, u32) {
        if starknet::get_block_number() < 1000 {
            (kamui::upgrade::ACCOUNT_CLASS_MAGIC, 9)
        } else {
            ('SOMETHING_ELSE', 9)
        }
    }
}

/// Changes the owners anchor of the account that asks for its version through a library call. The
/// rest answers like the account it replaces.
#[starknet::contract]
pub mod EagerClass {
    use starknet::SyscallResultTrait;
    #[storage]
    struct Storage {}
    #[external(v0)]
    fn account_class_version(self: @ContractState) -> (felt252, u32) {
        starknet::syscalls::storage_write_syscall(
            0, selector!("Owners_anchor").try_into().unwrap(), 0xbad,
        )
            .unwrap_syscall();
        (kamui::upgrade::ACCOUNT_CLASS_MAGIC, 9)
    }
    #[external(v0)]
    fn migrate_account(ref self: ContractState, data: Array<felt252>) {}
}

/// An ordinary contract a session may call. Forwards one call, or tries a v0 meta transaction.
#[starknet::interface]
pub trait IForwarder<T> {
    fn forward(ref self: T, to: starknet::ContractAddress, selector: felt252, data: Array<felt252>);
    fn meta(ref self: T, to: starknet::ContractAddress, data: Array<felt252>);
}
#[starknet::contract]
pub mod Forwarder {
    use starknet::syscalls::{call_contract_syscall, meta_tx_v0_syscall};
    use starknet::{ContractAddress, SyscallResultTrait};
    #[storage]
    struct Storage {}
    #[abi(embed_v0)]
    impl F of super::IForwarder<ContractState> {
        fn forward(
            ref self: ContractState, to: ContractAddress, selector: felt252, data: Array<felt252>,
        ) {
            call_contract_syscall(to, selector, data.span()).unwrap_syscall();
        }
        fn meta(ref self: ContractState, to: ContractAddress, data: Array<felt252>) {
            meta_tx_v0_syscall(to, selector!("__execute__"), data.span(), array![].span())
                .unwrap_syscall();
        }
    }
}
