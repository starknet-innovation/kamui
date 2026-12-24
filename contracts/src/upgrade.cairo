//! The rules around OpenZeppelin's `UpgradeableComponent`, which does the class replacement. That
//! component has no external function. The only way to it is `execute_upgrade`, after every check.
//! Not audited.
use starknet::{ClassHash, ContractAddress};

/// The version list (`src/class_list.cairo`) this class trusts, pinned per network like the
/// JwkRegistry, and fixed before the list is deployed. The Universal Deployer deploys it with
/// `unique = false`, `CLASS_LIST_SALT` and the admin below as its only constructor argument, so the
/// address follows from these and the list's class hash. `scripts/class-list-address.ts` and
/// `tests/test_class_list.cairo` compute it again.
#[cfg(feature: 'mainnet')]
pub const CLASS_LIST_ADDRESS: ContractAddress =
    0x113b28eeb215258390585823c4c922b419886636a458805235d351013dd2dfc;
#[cfg(feature: 'sepolia')]
pub const CLASS_LIST_ADDRESS: ContractAddress =
    0x1703c326749ecdaa0cbcd96e9fab2a5d2e9af0b0217a7628e979602d4e15649;

/// Mainnet: the governance multisig (`MAINNET_PINS.governance` in
/// infra/registry-admin/networks.ts).
#[cfg(feature: 'mainnet')]
pub const CLASS_LIST_ADMIN: ContractAddress =
    0x0023d9f61bfcff1288cfe381431d39253521a3d1c5230c0b30e289798490c391;
/// Sepolia: its stand-in (`SEPOLIA_REHEARSAL_PINS.governance`, same file).
#[cfg(feature: 'sepolia')]
pub const CLASS_LIST_ADMIN: ContractAddress =
    0x66fb4e0de0cc19a658c014bcc6e15d26e3dc1d53357b7762b0ffe12dedf8573;

pub const CLASS_LIST_SALT: felt252 = 'account_class_list_snf_v1';

/// Returned by every Kamui account class, as a constant. Not SRC-5: an SRC-5 answer comes from
/// the account's own storage when it is read through a library call.
pub const ACCOUNT_CLASS_MAGIC: felt252 = 'KAMUI_ACCOUNT_CLASS';

#[starknet::interface]
pub trait IAccountUpgrade<T> {
    /// Account only. Starts the delay. The move must be listed, possibly still waiting.
    fn propose_upgrade(ref self: T, new_class: ClassHash, data: Array<felt252>) -> felt252;
    /// Account only: any owner.
    fn cancel_upgrade(ref self: T, op_id: felt252);
    /// Anyone, once the account's delay and the list's delay have both passed.
    fn execute_upgrade(ref self: T, op_id: felt252, new_class: ClassHash, data: Array<felt252>);
    /// Runs in the new class, called by the account itself, once per version.
    fn migrate_account(ref self: T, data: Array<felt252>);
    /// `(ACCOUNT_CLASS_MAGIC, version)`, constants of the class.
    fn account_class_version(self: @T) -> (felt252, u32);
    /// One hash of the login state that no other view reports: the original `aud`, the last
    /// recovery, the proof limits and the pending override recovery. For the state check.
    fn login_state(self: @T) -> felt252;
}

/// What the embedding class provides.
pub trait UpgradeConfig<TContractState> {
    fn version() -> u32;
    /// Before the class is replaced, in the old class.
    fn before_upgrade(ref self: TContractState);
    fn login_state(self: @TContractState) -> felt252;
    /// In the new class.
    fn migrate(ref self: TContractState, from_version: u32, data: Span<felt252>);
}

#[starknet::component]
pub mod AccountUpgradeComponent {
    use OwnersComponent::ReadTrait as OwnersReadTrait;
    use PendingOpsComponent::InternalTrait as PendingInternalTrait;
    use UpgradeableComponent::InternalTrait as UpgradeableInternalTrait;
    use core::poseidon::poseidon_hash_span;
    use openzeppelin_interfaces::accounts::ISRC6_ID;
    use openzeppelin_interfaces::erc1155::IERC1155_RECEIVER_ID;
    use openzeppelin_interfaces::erc721::IERC721_RECEIVER_ID;
    use openzeppelin_interfaces::src9::ISRC9_V2_ID;
    use openzeppelin_upgrades::UpgradeableComponent;
    use starknet::storage::{StoragePointerReadAccess, StoragePointerWriteAccess};
    use starknet::syscalls::{call_contract_syscall, get_class_hash_at_syscall};
    use starknet::{ClassHash, SyscallResultTrait, get_block_timestamp, get_contract_address};
    use crate::class_list::{IAccountClassListDispatcher, IAccountClassListDispatcherTrait};
    use crate::owners::OwnersComponent;
    use crate::pending_ops::{PendingOpsComponent, TIMELOCK_ADD};
    use super::{
        ACCOUNT_CLASS_MAGIC, CLASS_LIST_ADDRESS, IAccountUpgrade, IAccountUpgradeDispatcherTrait,
        IAccountUpgradeLibraryDispatcher, UpgradeConfig,
    };

    pub const OP_UPGRADE: felt252 = 'UPGRADE';

    #[storage]
    pub struct Storage {
        /// Version whose storage layout the account has.
        pub Upgrade_version: u32,
    }

    #[event]
    #[derive(Drop, Debug, PartialEq, starknet::Event)]
    pub enum Event {
        UpgradeProposed: UpgradeProposed,
    }

    /// Names what `OpProposed` only hashes. If the proposal is cancelled or executed, the
    /// `OpCancelled` or `OpExecuted` event has the same `op_id`. A change of owners or the expiry
    /// ends it without an event of its own.
    #[derive(Drop, Debug, PartialEq, starknet::Event)]
    pub struct UpgradeProposed {
        #[key]
        pub op_id: felt252,
        #[key]
        pub new_class: ClassHash,
        pub data: Span<felt252>,
    }

    pub mod Errors {
        pub const NOT_LISTED: felt252 = 'Upgrade: class not listed';
        pub const LIST_NOT_READY: felt252 = 'Upgrade: list delay not met';
        pub const NOT_AN_ACCOUNT: felt252 = 'Upgrade: not a Kamui account';
        pub const NOT_NEWER: felt252 = 'Upgrade: not a newer version';
        pub const STATE_LOST: felt252 = 'Upgrade: state lost';
        pub const WRONG_OP: felt252 = 'Upgrade: not an upgrade op';
        pub const ALREADY_MIGRATED: felt252 = 'Upgrade: already migrated';
    }

    #[embeddable_as(AccountUpgradeImpl)]
    impl AccountUpgrade<
        TContractState,
        +HasComponent<TContractState>,
        impl Owners: OwnersComponent::HasComponent<TContractState>,
        impl Pending: PendingOpsComponent::HasComponent<TContractState>,
        impl Upgradeable: UpgradeableComponent::HasComponent<TContractState>,
        impl Config: UpgradeConfig<TContractState>,
        +Drop<TContractState>,
    > of IAccountUpgrade<ComponentState<TContractState>> {
        fn propose_upgrade(
            ref self: ComponentState<TContractState>, new_class: ClassHash, data: Array<felt252>,
        ) -> felt252 {
            get_dep_component!(@self, Owners).assert_only_self();
            let from = class_now();
            // No question to the new class here: a library call would run its code in this account
            // before either delay. `execute_upgrade` asks it.
            assert(listed_at(from, new_class) != 0, Errors::NOT_LISTED);
            let mut pending = get_dep_component_mut!(ref self, Pending);
            let op_id = pending
                .propose(OP_UPGRADE, payload(from, new_class, data.span()), TIMELOCK_ADD);
            self.emit(UpgradeProposed { op_id, new_class, data: data.span() });
            op_id
        }

        fn cancel_upgrade(ref self: ComponentState<TContractState>, op_id: felt252) {
            get_dep_component!(@self, Owners).assert_only_self();
            let mut pending = get_dep_component_mut!(ref self, Pending);
            assert(pending.read_op(op_id).kind == OP_UPGRADE, Errors::WRONG_OP);
            pending.cancel(op_id);
        }

        fn execute_upgrade(
            ref self: ComponentState<TContractState>,
            op_id: felt252,
            new_class: ClassHash,
            data: Array<felt252>,
        ) {
            let from = class_now();
            let mut pending = get_dep_component_mut!(ref self, Pending);
            // Delay, expiry, cancel, owner set unchanged. Marked done before anything else runs.
            pending.execute(op_id, OP_UPGRADE, payload(from, new_class, data.span()));
            let list_ready_at = listed_at(from, new_class);
            assert(list_ready_at != 0, Errors::NOT_LISTED);
            assert(get_block_timestamp() >= list_ready_at, Errors::LIST_NOT_READY);

            let mut contract = self.get_contract_mut();
            Config::before_upgrade(ref contract);

            // Taken after `before_upgrade` moved the proof limit, so it holds the value that limit
            // must still have at the end, and before any code of the new class runs.
            let before = fingerprint();
            let epoch = counter(selector!("get_session_epoch"));
            let generation = counter(selector!("get_pending_generation"));
            let version = assert_newer_account(new_class, Config::version());
            let mut calldata = array![];
            data.serialize(ref calldata);
            let mut upgradeable = get_dep_component_mut!(ref self, Upgradeable);
            upgradeable.upgrade_and_call(new_class, selector!("migrate_account"), calldata.span());
            // Answered by the new class: a renamed storage variable shows up here.
            assert(fingerprint() == before, Errors::STATE_LOST);
            // Otherwise the migration could run a second time.
            assert(self.Upgrade_version.read() == version, Errors::STATE_LOST);
            // A migration may end all sessions or proposals, never bring ended ones back.
            assert(counter(selector!("get_session_epoch")) >= epoch, Errors::STATE_LOST);
            assert(counter(selector!("get_pending_generation")) >= generation, Errors::STATE_LOST);
        }

        fn migrate_account(ref self: ComponentState<TContractState>, data: Array<felt252>) {
            get_dep_component!(@self, Owners).assert_only_self();
            let from = self.Upgrade_version.read();
            assert(from < Config::version(), Errors::ALREADY_MIGRATED);
            self.Upgrade_version.write(Config::version());
            let mut contract = self.get_contract_mut();
            Config::migrate(ref contract, from, data.span());
        }

        fn account_class_version(self: @ComponentState<TContractState>) -> (felt252, u32) {
            (ACCOUNT_CLASS_MAGIC, Config::version())
        }

        fn login_state(self: @ComponentState<TContractState>) -> felt252 {
            Config::login_state(self.get_contract())
        }
    }

    #[generate_trait]
    pub impl InternalImpl<
        TContractState, +HasComponent<TContractState>, impl Config: UpgradeConfig<TContractState>,
    > of InternalTrait<TContractState> {
        fn initializer(ref self: ComponentState<TContractState>) {
            self.Upgrade_version.write(Config::version());
        }
    }

    fn class_now() -> ClassHash {
        get_class_hash_at_syscall(get_contract_address()).unwrap_syscall()
    }

    fn listed_at(from: ClassHash, to: ClassHash) -> u64 {
        IAccountClassListDispatcher { contract_address: CLASS_LIST_ADDRESS }.ready_at(from, to)
    }

    fn assert_newer_account(class_hash: ClassHash, version: u32) -> u32 {
        let (magic, new_version) = IAccountUpgradeLibraryDispatcher { class_hash }
            .account_class_version();
        assert(magic == ACCOUNT_CLASS_MAGIC, Errors::NOT_AN_ACCOUNT);
        assert(new_version > version, Errors::NOT_NEWER);
        new_version
    }

    /// Counters whose old values stand for sessions and proposals an owner change ended.
    fn counter(selector: felt252) -> u64 {
        let answer = call_contract_syscall(get_contract_address(), selector, array![].span())
            .unwrap_syscall();
        (*answer.at(0)).try_into().unwrap()
    }

    fn payload(from: ClassHash, to: ClassHash, data: Span<felt252>) -> felt252 {
        poseidon_hash_span(
            array!['upgrade', from.into(), to.into(), poseidon_hash_span(data)].span(),
        )
    }

    /// Who controls the account, as its external views report it: identity, login state,
    /// owners, guardians and a waiting guardian recovery. Also that it still is an account to
    /// others. A later class must keep these views. One that really has a token hook registers its
    /// receiver interface in an owner call after the upgrade: in the migration it is refused.
    fn fingerprint() -> felt252 {
        let this = get_contract_address();
        let mut parts: Array<felt252> = array![];
        for selector in array![
            selector!("identity"), selector!("login_state"), selector!("get_owners"),
            selector!("get_owners_anchor"), selector!("get_guardian_count"),
            selector!("get_guardian_threshold"), selector!("get_guardians_version"),
            selector!("get_recovery_nonce"), selector!("get_pending_guardian_recovery"),
        ] {
            let answer = call_contract_syscall(this, selector, array![].span()).unwrap_syscall();
            parts.append(poseidon_hash_span(answer));
        }
        // ERC-721 and ERC-1155 contracts send safely to an address that says it is an account, or a
        // receiver, which this one is not. An upgrade that lost the first or claimed the second
        // would leave the account unable to receive NFTs. Relayers ask for the SNIP-9 interface.
        for id in array![ISRC6_ID, ISRC9_V2_ID, IERC721_RECEIVER_ID, IERC1155_RECEIVER_ID] {
            let answer = call_contract_syscall(
                this, selector!("supports_interface"), array![id].span(),
            )
                .unwrap_syscall();
            parts.append(poseidon_hash_span(answer));
        }
        // A class that forgot to be an account has no answer to this, and could never act again.
        let answer = call_contract_syscall(
            this, selector!("is_valid_signature"), array![0, 0].span(),
        )
            .unwrap_syscall();
        parts.append(poseidon_hash_span(answer));
        for i in 0_u8..5 {
            let answer = call_contract_syscall(
                this, selector!("get_owner_at"), array![i.into()].span(),
            )
                .unwrap_syscall();
            parts.append(poseidon_hash_span(answer));
        }
        for i in 0_u8..8 {
            let answer = call_contract_syscall(
                this, selector!("get_guardian"), array![i.into()].span(),
            )
                .unwrap_syscall();
            parts.append(poseidon_hash_span(answer));
        }
        poseidon_hash_span(parts.span())
    }
}
