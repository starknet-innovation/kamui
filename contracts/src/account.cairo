//! The Kamui account: social login and recovery (keep-starknet-strange/social-account), an
//! owner set with one key per device, session keys with optional per-token spending limits
//! (SNIP-41) and Kamui's own SNIP-9 outside execution.
//!
//! The account is deployed from `(aud, identity)` with no owner. A login proves the identity and
//! adds the device's key; a later login on another device adds another key.
//!
//! Whenever the owner set changes (a login on a new device, a key added or removed by an
//! owner), every session is revoked and any pending override recovery is dropped (plan D5). Pending
//! guardian recoveries, guardian proposals and upgrade proposals end too, and a login token issued
//! before the change makes no new proof.
//!
//! Version 3 of the class. An allowance a session grants ends with its transaction
//! (`src/session/allowances.cairo`). Version 2 (commit ad6c089) added two choices, both off by
//! default: a waiting period before a login adds a device (`set_login_delay`), and an owner that
//! adds a key can keep the sessions (`add_owner_keep_sessions`). Version 1 is commit 433aad6.
//!
//! An owner can move the account to a later class that the version list allows
//! (`src/upgrade.cairo`). Not audited.

#[starknet::contract(account)]
pub mod KamuiAccount {
    use AccountUpgradeComponent::InternalTrait as UpgradeInternalTrait;
    use GuardiansComponent::InternalTrait as GuardiansInternalTrait;
    use PendingOpsComponent::InternalTrait as PendingInternalTrait;
    use SocialComponent::InternalSocialComponentTrait;
    use openzeppelin_introspection::src5::SRC5Component;
    use openzeppelin_upgrades::UpgradeableComponent;
    use crate::core::KamuiCoreComponent;
    use crate::guardians::GuardiansComponent;
    use crate::owners::OwnersComponent;
    use crate::pending_ops::PendingOpsComponent;
    use crate::session::component::SessionKeyComponent;
    use crate::session::interface::HasAccountOwner;
    use crate::session::spending::SpendingPolicyComponent;
    use crate::signer::interface::owner_commitment;
    use crate::social::component::{RecoveryTarget, SocialComponent};
    use crate::upgrade::{AccountUpgradeComponent, UpgradeConfig};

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
            // Every pending proposal (guardians, threshold, upgrade) was made by the previous owner
            // set.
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

        /// Every upgrade cuts off login proofs made by the old class's `prove_jwt`. An override
        /// that is already queued stays, or its owner would wait seven days again: before an
        /// upgrade that repairs the login, owners must cancel one they did not start.
        fn before_upgrade(ref self: ContractState) {
            self.social.refuse_earlier_proofs();
        }

        fn login_state(self: @ContractState) -> felt252 {
            self.social.login_state()
        }

        /// Nothing to do: what version 2 added is zero in an account of version 1, and zero is off.
        /// Version 3 added no storage. Allowances its sessions granted before stay open.
        fn migrate(ref self: ContractState, from_version: u32, data: Span<felt252>) {}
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
