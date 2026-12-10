//! JwkRegistry: the RS256 public keys the accounts trust, keyed by the
//! the issuer and the token header's kid.
//!
//! The address of this contract is pinned in the `SocialComponent` component.
//! `prove_jwt` virtual method reads it inside the prover, so a key counts
//! if it was set at the base block.

use garaga::signatures::rsa::RSA2048PublicKey;
use starknet::storage_access::StorePacking;
use crate::jwt::types::Issuer;

/// May add or replace issuer keys (`set_key`) and seed the registry once (`initialize`). Nothing
/// else: no role administration, no upgrade, no audience policy after `initialize`, no removal.
/// Kamui: split from `DEFAULT_ADMIN_ROLE` so the key that follows the issuers' rotations (an
/// operational, single-signer key) is not the key that governs the registry. `DEFAULT_ADMIN_ROLE`
/// administers this role, so governance can replace a lost or compromised key writer.
pub const KEY_WRITER_ROLE: felt252 = selector!("KEY_WRITER_ROLE");

#[starknet::interface]
pub trait IJwkRegistry<T> {
    /// Seed the recovery (issuer, aud) pairs. Key writer only, once. Panics with
    /// 'ALREADY_INITIALIZED' and with 'NO_AUDIENCES' on an empty list.
    /// Kept out of the constructor so the address depends only on the owner.
    fn initialize(ref self: T, audiences: Array<(Issuer, ByteArray)>);
    fn is_initialized(self: @T) -> bool;
    /// The garaga public key for `kid`. `iss` is the raw claim from the token, so the prover
    /// looks up without mapping it to an `Issuer`. Panics with 'UNKNOWN_KID'.
    fn get_key(self: @T, iss: ByteArray, kid: ByteArray) -> RSA2048PublicKey;
    /// Insert or replace the key for `kid`. Key writer only.
    /// Kamui: replacing a key with different material counts as a revocation of the old one.
    fn set_key(ref self: T, issuer: Issuer, kid: ByteArray, key: RSA2048PublicKey);
    /// Stop accepting `kid`. Revoker only, so a compromised key can go without a delay.
    fn remove_key(ref self: T, issuer: Issuer, kid: ByteArray);
    /// How many keys and recovery auds were removed so far. A pending override finalizes only
    /// if this has not moved since it was queued.
    fn revocation_count(self: @T) -> u64;
    /// Kamui: the block in which a key or a recovery aud was last revoked (removed, or a key
    /// replaced with different material). 0 if that never happened. A recovery proof reads the
    /// registry at its base block, so `recover` only accepts proofs based after this block.
    fn last_revocation_block(self: @T) -> u64;
}

/// Seconds between `propose_upgrade` and the earliest `upgrade`. Fixed at 48 hours.
pub const UPGRADE_DELAY: u64 = 172800;

/// Kamui: the registry's code decides what every account that pins it trusts, so replacing it
/// is announced on chain first. `upgrade` only accepts the class proposed at least
/// `UPGRADE_DELAY` earlier, and a revoker can cancel a proposal without the admin.
#[starknet::interface]
pub trait IDelayedUpgrade<T> {
    /// Announce `new_class_hash`. Admin only. Replaces any earlier proposal and restarts the delay.
    /// Panics with 'ZERO_CLASS_HASH'.
    fn propose_upgrade(ref self: T, new_class_hash: starknet::ClassHash);
    /// Drop the pending proposal. Admin or revoker. Panics with 'NO_PENDING_UPGRADE'.
    fn cancel_upgrade(ref self: T);
    /// The proposed class and the timestamp from which `upgrade` accepts it; (0, 0) if none.
    fn pending_upgrade(self: @T) -> (starknet::ClassHash, u64);
}

/// Four u96 limbs of one u384, low to high, widened to felts so storage can hold them.
#[derive(Copy, Drop, Serde, starknet::Store)]
struct Chunk {
    l0: felt252,
    l1: felt252,
    l2: felt252,
    l3: felt252,
}

/// Storage mirror of `RSA2048Chunks`: same six chunks, same limb order.
#[derive(Copy, Drop, Serde, starknet::Store)]
struct PackedKey {
    w0: Chunk,
    w1: Chunk,
    w2: Chunk,
    w3: Chunk,
    w4: Chunk,
    w5: Chunk,
}

/// garaga's u96 limbs have no `Store`, so the key is packed through its own Serde output.
/// Both sides serialize to the same 24 felts, so the round trip is exact.
impl RSA2048PublicKeyPacking of StorePacking<RSA2048PublicKey, PackedKey> {
    fn pack(value: RSA2048PublicKey) -> PackedKey {
        let mut felts: Array<felt252> = array![];
        value.serialize(ref felts);
        let mut span = felts.span();
        Serde::<PackedKey>::deserialize(ref span).unwrap()
    }

    fn unpack(value: PackedKey) -> RSA2048PublicKey {
        let mut felts: Array<felt252> = array![];
        value.serialize(ref felts);
        let mut span = felts.span();
        Serde::<RSA2048PublicKey>::deserialize(ref span).unwrap()
    }
}

#[starknet::contract]
pub mod JwkRegistry {
    use AccessControlComponent::InternalTrait;
    use RecoveryAudienceComponent::RecoveryAudienceInternalTrait;
    use core::num::traits::Zero;
    use core::poseidon::poseidon_hash_span;
    use garaga::signatures::rsa::RSA2048PublicKey;
    use openzeppelin_access::accesscontrol::{AccessControlComponent, DEFAULT_ADMIN_ROLE};
    use openzeppelin_interfaces::upgrades::IUpgradeable;
    use openzeppelin_introspection::src5::SRC5Component;
    use openzeppelin_upgrades::UpgradeableComponent;
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess,
        StoragePointerWriteAccess,
    };
    use starknet::{ClassHash, ContractAddress, get_block_timestamp, get_caller_address};
    use crate::jwt::rec_aud_component::{REVOKER_ROLE, RecoveryAudienceComponent};
    use crate::jwt::types::{Issuer, IssuerTrait, slot};
    use super::{IDelayedUpgrade, IJwkRegistry, KEY_WRITER_ROLE, UPGRADE_DELAY};

    component!(path: AccessControlComponent, storage: accesscontrol, event: AccessControlEvent);
    component!(path: SRC5Component, storage: src5, event: SRC5Event);
    component!(path: UpgradeableComponent, storage: upgradeable, event: UpgradeableEvent);
    component!(
        path: RecoveryAudienceComponent, storage: recovery_audience, event: RecoveryAudienceEvent,
    );

    #[abi(embed_v0)]
    impl AccessControlMixinImpl =
        AccessControlComponent::AccessControlMixinImpl<ContractState>;
    impl AccessControlInternalImpl = AccessControlComponent::InternalImpl<ContractState>;
    impl UpgradeableInternalImpl = UpgradeableComponent::InternalImpl<ContractState>;
    #[abi(embed_v0)]
    impl RecoveryAudienceImpl =
        RecoveryAudienceComponent::WhitelistedAudienceRecoverableImpl<ContractState>;
    impl RecoveryAudienceInternalImpl =
        RecoveryAudienceComponent::RecoveryAudienceInternalImpl<ContractState>;

    #[storage]
    struct Storage {
        #[substorage(v0)]
        accesscontrol: AccessControlComponent::Storage,
        #[substorage(v0)]
        src5: SRC5Component::Storage,
        #[substorage(v0)]
        upgradeable: UpgradeableComponent::Storage,
        #[substorage(v0)]
        recovery_audience: RecoveryAudienceComponent::Storage,
        /// Keyed by (poseidon(iss), poseidon(kid)).
        /// None for a kid that was never set or was removed.
        keys: Map<(felt252, felt252), Option<RSA2048PublicKey>>,
        /// Set once by `initialize`.
        initialized: bool,
        /// The class `upgrade` will accept, and from when. Zero when nothing is proposed.
        pending_upgrade: ClassHash,
        upgrade_ready_at: u64,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        Initialized: Initialized,
        KeySet: KeySet,
        KeyRemoved: KeyRemoved,
        UpgradeProposed: UpgradeProposed,
        UpgradeCancelled: UpgradeCancelled,
        #[flat]
        AccessControlEvent: AccessControlComponent::Event,
        #[flat]
        SRC5Event: SRC5Component::Event,
        #[flat]
        UpgradeableEvent: UpgradeableComponent::Event,
        #[flat]
        RecoveryAudienceEvent: RecoveryAudienceComponent::Event,
    }

    #[derive(Drop, starknet::Event)]
    pub struct Initialized {}

    #[derive(Drop, starknet::Event)]
    pub struct KeySet {
        pub iss: ByteArray,
        pub kid: ByteArray,
        /// poseidon over the key's 24 serialized u96 limbs, low to high. A watcher can
        /// recompute it from the issuer's JWKS and alert on a mismatch. In the keys, not the
        /// data, so the data layout stays two byte arrays.
        #[key]
        pub modulus_hash: felt252,
    }

    #[derive(Drop, starknet::Event)]
    pub struct KeyRemoved {
        pub iss: ByteArray,
        pub kid: ByteArray,
    }

    #[derive(Drop, starknet::Event)]
    pub struct UpgradeProposed {
        #[key]
        pub class_hash: ClassHash,
        /// Block timestamp from which `upgrade(class_hash)` is accepted.
        pub ready_at: u64,
    }

    #[derive(Drop, starknet::Event)]
    pub struct UpgradeCancelled {
        #[key]
        pub class_hash: ClassHash,
    }

    #[constructor]
    /// `owner` starts with all three roles, so the address depends only on the owner. Before
    /// anything relies on the registry, the owner hands DEFAULT_ADMIN_ROLE (role administration,
    /// audience additions, upgrade) to the governance account and REVOKER_ROLE to its holder
    /// through `grant_role` / `renounce_role`, and keeps KEY_WRITER_ROLE only. From then on the
    /// loss of the key writer's key is repaired by governance (`grant_role(KEY_WRITER_ROLE, new)`),
    /// and the key writer cannot upgrade the registry or change who holds a role.
    fn constructor(ref self: ContractState, owner: ContractAddress) {
        assert(owner.is_non_zero(), 'ZERO_OWNER');
        self.accesscontrol.initializer();
        self.accesscontrol._grant_role(DEFAULT_ADMIN_ROLE, owner);
        self.accesscontrol._grant_role(REVOKER_ROLE, owner);
        self.accesscontrol._grant_role(KEY_WRITER_ROLE, owner);
    }

    #[abi(embed_v0)]
    impl JwkRegistryImpl of IJwkRegistry<ContractState> {
        fn initialize(ref self: ContractState, audiences: Array<(Issuer, ByteArray)>) {
            self.accesscontrol.assert_only_role(KEY_WRITER_ROLE);
            assert(!self.initialized.read(), 'ALREADY_INITIALIZED');
            assert(audiences.len() > 0, 'NO_AUDIENCES');
            self.initialized.write(true);
            for (issuer, aud) in audiences {
                self.recovery_audience.add_in_whitelist(issuer, aud);
            }
            self.emit(Initialized {});
        }

        fn is_initialized(self: @ContractState) -> bool {
            self.initialized.read()
        }

        fn get_key(self: @ContractState, iss: ByteArray, kid: ByteArray) -> RSA2048PublicKey {
            let map_key = (slot(@iss), slot(@kid));
            self.keys.read(map_key).expect('UNKNOWN_KID')
        }

        fn set_key(ref self: ContractState, issuer: Issuer, kid: ByteArray, key: RSA2048PublicKey) {
            self.accesscontrol.assert_only_role(KEY_WRITER_ROLE);
            let iss = issuer.iss();
            let map_key = (slot(@iss), slot(@kid));
            // Kamui: writing different material over an existing key withdraws trust from the
            // old one, exactly as removing it would. Count it as a revocation, so that pending
            // overrides and proofs made under the old key stop being usable. A new kid, or the
            // same material written again, revokes nothing.
            if let Some(old) = self.keys.read(map_key) {
                if modulus_hash(old) != modulus_hash(key) {
                    self.recovery_audience.bump_revocations();
                }
            }
            self.keys.write(map_key, Some(key));
            self.emit(KeySet { iss, kid, modulus_hash: modulus_hash(key) });
        }

        fn remove_key(ref self: ContractState, issuer: Issuer, kid: ByteArray) {
            self.accesscontrol.assert_only_role(REVOKER_ROLE);
            let iss = issuer.iss();
            let map_key = (slot(@iss), slot(@kid));
            // Removing a kid that holds no key withdraws no trust, so it is not a revocation.
            if self.keys.read(map_key).is_some() {
                self.recovery_audience.bump_revocations();
            }
            self.keys.write(map_key, None);
            self.emit(KeyRemoved { iss, kid });
        }

        fn revocation_count(self: @ContractState) -> u64 {
            self.recovery_audience.revocations()
        }

        fn last_revocation_block(self: @ContractState) -> u64 {
            self.recovery_audience.last_revocation_block()
        }
    }

    pub fn modulus_hash(key: RSA2048PublicKey) -> felt252 {
        let mut felts: Array<felt252> = array![];
        key.serialize(ref felts);
        poseidon_hash_span(felts.span())
    }

    #[abi(embed_v0)]
    impl DelayedUpgradeImpl of IDelayedUpgrade<ContractState> {
        fn propose_upgrade(ref self: ContractState, new_class_hash: ClassHash) {
            self.accesscontrol.assert_only_role(DEFAULT_ADMIN_ROLE);
            assert(new_class_hash.is_non_zero(), 'ZERO_CLASS_HASH');
            let ready_at = get_block_timestamp() + UPGRADE_DELAY;
            self.pending_upgrade.write(new_class_hash);
            self.upgrade_ready_at.write(ready_at);
            self.emit(UpgradeProposed { class_hash: new_class_hash, ready_at });
        }

        fn cancel_upgrade(ref self: ContractState) {
            let caller = get_caller_address();
            assert(
                self.accesscontrol.has_role(DEFAULT_ADMIN_ROLE, caller)
                    || self.accesscontrol.has_role(REVOKER_ROLE, caller),
                'Caller is missing role',
            );
            let class_hash = self.pending_upgrade.read();
            assert(class_hash.is_non_zero(), 'NO_PENDING_UPGRADE');
            self.clear_pending_upgrade();
            self.emit(UpgradeCancelled { class_hash });
        }

        fn pending_upgrade(self: @ContractState) -> (ClassHash, u64) {
            (self.pending_upgrade.read(), self.upgrade_ready_at.read())
        }
    }

    #[generate_trait]
    impl UpgradeInternalImpl of UpgradeInternalTrait {
        fn clear_pending_upgrade(ref self: ContractState) {
            self.pending_upgrade.write(Zero::zero());
            self.upgrade_ready_at.write(0);
        }
    }

    #[abi(embed_v0)]
    impl UpgradeableImpl of IUpgradeable<ContractState> {
        /// Admin only, and only the class announced with `propose_upgrade` at least
        /// `UPGRADE_DELAY` ago. Panics with 'UPGRADE_NOT_PROPOSED' or 'UPGRADE_NOT_READY'.
        fn upgrade(ref self: ContractState, new_class_hash: ClassHash) {
            self.accesscontrol.assert_only_role(DEFAULT_ADMIN_ROLE);
            assert(
                new_class_hash.is_non_zero() && self.pending_upgrade.read() == new_class_hash,
                'UPGRADE_NOT_PROPOSED',
            );
            assert(get_block_timestamp() >= self.upgrade_ready_at.read(), 'UPGRADE_NOT_READY');
            self.clear_pending_upgrade();
            self.upgradeable.upgrade(new_class_hash);
        }
    }
}

#[cfg(test)]
mod tests {
    use core::num::traits::Zero;
    use garaga::signatures::rsa::RSA2048PublicKey;
    use openzeppelin_access::accesscontrol::DEFAULT_ADMIN_ROLE;
    use openzeppelin_interfaces::accesscontrol::{
        IAccessControlDispatcher, IAccessControlDispatcherTrait, IAccessControlSafeDispatcher,
        IAccessControlSafeDispatcherTrait,
    };
    use openzeppelin_interfaces::upgrades::{
        IUpgradeableSafeDispatcher, IUpgradeableSafeDispatcherTrait,
    };
    use snforge_std::{
        ContractClassTrait, DeclareResultTrait, EventSpyAssertionsTrait, declare, get_class_hash,
        spy_events, start_cheat_block_timestamp, start_cheat_caller_address,
    };
    use starknet::syscalls::call_contract_syscall;
    use starknet::{ClassHash, ContractAddress, SyscallResultTrait};
    use crate::jwt::rec_aud_component::{
        IWhitelistedAudienceRecoverableSafeDispatcher,
        IWhitelistedAudienceRecoverableSafeDispatcherTrait, REVOKER_ROLE,
    };
    use crate::jwt::types::Issuer;
    use super::{
        IDelayedUpgradeDispatcher, IDelayedUpgradeDispatcherTrait, IDelayedUpgradeSafeDispatcher,
        IDelayedUpgradeSafeDispatcherTrait, IJwkRegistryDispatcher, IJwkRegistryDispatcherTrait,
        IJwkRegistrySafeDispatcher, IJwkRegistrySafeDispatcherTrait, JwkRegistry, KEY_WRITER_ROLE,
        UPGRADE_DELAY,
    };

    fn owner() -> ContractAddress {
        'owner'.try_into().unwrap()
    }

    fn deploy_uninitialized() -> ContractAddress {
        let class = declare("JwkRegistry").unwrap_syscall().contract_class();
        let (address, _) = class.deploy(@array![owner().into()]).unwrap_syscall();
        start_cheat_caller_address(address, owner());
        address
    }

    fn deploy() -> ContractAddress {
        let address = deploy_uninitialized();
        IJwkRegistryDispatcher { contract_address: address }
            .initialize(array![(Issuer::Google, "aud")]);
        address
    }

    #[test]
    #[feature("safe_dispatcher")]
    fn initializes_once() {
        let address = deploy();
        let registry = IJwkRegistryDispatcher { contract_address: address };
        let safe = IJwkRegistrySafeDispatcher { contract_address: address };
        assert!(registry.is_initialized());
        match safe.initialize(array![(Issuer::Google, "aud2")]) {
            Ok(_) => panic!("initialized twice"),
            Err(e) => assert!(*e.at(0) == 'ALREADY_INITIALIZED'),
        }
    }

    #[test]
    #[feature("safe_dispatcher")]
    fn initialize_rejects_empty_list() {
        let address = deploy_uninitialized();
        let registry = IJwkRegistryDispatcher { contract_address: address };
        let safe = IJwkRegistrySafeDispatcher { contract_address: address };
        match safe.initialize(array![]) {
            Ok(_) => panic!("initialized with nothing"),
            Err(e) => assert!(*e.at(0) == 'NO_AUDIENCES'),
        }
        assert!(!registry.is_initialized());
    }

    #[test]
    fn initialize_rejects_unknown_issuer_index() {
        let address = deploy_uninitialized();
        // [len=1, variant=2 (no such issuer), aud "a"]
        let calldata: Array<felt252> = array![1, 2, 0, 'a', 1];
        let result = call_contract_syscall(address, selector!("initialize"), calldata.span());
        assert!(result.is_err(), "unknown issuer accepted");
    }

    /// 24 distinct limbs, as the calldata builder would emit them.
    fn key() -> RSA2048PublicKey {
        let mut felts: Array<felt252> = array![];
        for i in 0_u32..24 {
            felts.append(i.into() + 1);
        }
        let mut span = felts.span();
        Serde::<RSA2048PublicKey>::deserialize(ref span).unwrap()
    }

    #[test]
    #[feature("safe_dispatcher")]
    fn owner_sets_reads_and_removes() {
        let address = deploy();
        let registry = IJwkRegistryDispatcher { contract_address: address };
        let safe = IJwkRegistrySafeDispatcher { contract_address: address };
        start_cheat_caller_address(address, owner());

        match safe.get_key("https://accounts.google.com", "kid-1") {
            Ok(_) => panic!("unset kid resolved"),
            Err(e) => assert!(*e.at(0) == 'UNKNOWN_KID'),
        }
        let mut spy = spy_events();
        registry.set_key(Issuer::Google, "kid-1", key());
        assert!(registry.get_key("https://accounts.google.com", "kid-1") == key());
        spy
            .assert_emitted(
                @array![
                    (
                        address,
                        JwkRegistry::Event::KeySet(
                            JwkRegistry::KeySet {
                                iss: "https://accounts.google.com",
                                kid: "kid-1",
                                modulus_hash: JwkRegistry::modulus_hash(key()),
                            },
                        ),
                    ),
                ],
            );
        match safe.get_key("https://appleid.apple.com", "kid-1") {
            Ok(_) => panic!("kid resolved under the wrong iss"),
            Err(e) => assert!(*e.at(0) == 'UNKNOWN_KID'),
        }
        assert!(registry.revocation_count() == 0);
        registry.remove_key(Issuer::Google, "kid-1");
        match safe.get_key("https://accounts.google.com", "kid-1") {
            Ok(_) => panic!("removed kid resolved"),
            Err(e) => assert!(*e.at(0) == 'UNKNOWN_KID'),
        }
        assert!(registry.revocation_count() == 1);
    }

    #[test]
    #[feature("safe_dispatcher")]
    fn stranger_cannot_write() {
        let address = deploy();
        let safe = IJwkRegistrySafeDispatcher { contract_address: address };
        start_cheat_caller_address(address, 'stranger'.try_into().unwrap());
        match safe.set_key(Issuer::Google, "kid-1", key()) {
            Ok(_) => panic!("stranger wrote a key"),
            Err(e) => assert!(*e.at(0) == 'Caller is missing role'),
        }
    }

    #[test]
    #[feature("safe_dispatcher")]
    fn revoker_removes_but_cannot_set() {
        let address = deploy();
        let registry = IJwkRegistryDispatcher { contract_address: address };
        let safe = IJwkRegistrySafeDispatcher { contract_address: address };
        let revoker: ContractAddress = 'revoker'.try_into().unwrap();
        start_cheat_caller_address(address, owner());
        registry.set_key(Issuer::Google, "kid-1", key());
        IAccessControlDispatcher { contract_address: address }.grant_role(REVOKER_ROLE, revoker);

        start_cheat_caller_address(address, revoker);
        match safe.set_key(Issuer::Google, "kid-2", key()) {
            Ok(_) => panic!("revoker wrote a key"),
            Err(e) => assert!(*e.at(0) == 'Caller is missing role'),
        }
        registry.remove_key(Issuer::Google, "kid-1");
        assert!(registry.revocation_count() == 1);
    }

    fn governance() -> ContractAddress {
        'governance'.try_into().unwrap()
    }

    /// The handoff the runbook asks for: governance gets the admin and revoker roles, the owner
    /// renounces both and stays key writer only. Leaves the caller cheated to the owner.
    fn deploy_handed_off() -> ContractAddress {
        let address = deploy();
        let roles = IAccessControlDispatcher { contract_address: address };
        roles.grant_role(DEFAULT_ADMIN_ROLE, governance());
        roles.grant_role(REVOKER_ROLE, governance());
        roles.renounce_role(REVOKER_ROLE, owner());
        roles.renounce_role(DEFAULT_ADMIN_ROLE, owner());
        address
    }

    #[test]
    fn owner_starts_with_the_three_roles() {
        let address = deploy_uninitialized();
        let roles = IAccessControlDispatcher { contract_address: address };
        assert!(roles.has_role(DEFAULT_ADMIN_ROLE, owner()));
        assert!(roles.has_role(REVOKER_ROLE, owner()));
        assert!(roles.has_role(KEY_WRITER_ROLE, owner()));
        assert!(roles.get_role_admin(KEY_WRITER_ROLE) == DEFAULT_ADMIN_ROLE);
    }

    #[test]
    fn zero_owner_rejected() {
        let class = declare("JwkRegistry").unwrap_syscall().contract_class();
        assert!(class.deploy(@array![0]).is_err(), "zero owner accepted");
    }

    #[test]
    #[feature("safe_dispatcher")]
    fn key_writer_writes_keys_and_nothing_else_after_handoff() {
        let address = deploy_handed_off();
        let registry = IJwkRegistryDispatcher { contract_address: address };
        let roles = IAccessControlSafeDispatcher { contract_address: address };
        assert!(!roles.has_role(DEFAULT_ADMIN_ROLE, owner()).unwrap());
        assert!(!roles.has_role(REVOKER_ROLE, owner()).unwrap());

        registry.set_key(Issuer::Google, "kid-1", key());
        assert!(registry.get_key("https://accounts.google.com", "kid-1") == key());

        let class = declare("JwkRegistry").unwrap_syscall().contract_class();
        match (IUpgradeableSafeDispatcher { contract_address: address })
            .upgrade(*class.class_hash) {
            Ok(_) => panic!("key writer upgraded the registry"),
            Err(e) => assert!(*e.at(0) == 'Caller is missing role'),
        }
        match (IDelayedUpgradeSafeDispatcher { contract_address: address })
            .propose_upgrade(*class.class_hash) {
            Ok(_) => panic!("key writer proposed an upgrade"),
            Err(e) => assert!(*e.at(0) == 'Caller is missing role'),
        }
        match roles.grant_role(DEFAULT_ADMIN_ROLE, owner()) {
            Ok(_) => panic!("key writer granted itself the admin role"),
            Err(e) => assert!(*e.at(0) == 'Caller is missing role'),
        }
        match roles.grant_role(KEY_WRITER_ROLE, 'other'.try_into().unwrap()) {
            Ok(_) => panic!("key writer named another key writer"),
            Err(e) => assert!(*e.at(0) == 'Caller is missing role'),
        }
        match roles.grant_role(REVOKER_ROLE, owner()) {
            Ok(_) => panic!("key writer granted itself the revoker role"),
            Err(e) => assert!(*e.at(0) == 'Caller is missing role'),
        }
        let auds = IWhitelistedAudienceRecoverableSafeDispatcher { contract_address: address };
        match auds.add_whitelisted(Issuer::Google, "aud2") {
            Ok(_) => panic!("key writer added a recovery audience"),
            Err(e) => assert!(*e.at(0) == 'Caller is missing role'),
        }
        match (IJwkRegistrySafeDispatcher { contract_address: address })
            .remove_key(Issuer::Google, "kid-1") {
            Ok(_) => panic!("key writer removed a key"),
            Err(e) => assert!(*e.at(0) == 'Caller is missing role'),
        }
    }

    #[test]
    #[feature("safe_dispatcher")]
    fn admin_role_alone_cannot_write_keys() {
        let address = deploy_handed_off();
        start_cheat_caller_address(address, governance());
        match (IJwkRegistrySafeDispatcher { contract_address: address })
            .set_key(Issuer::Google, "kid-1", key()) {
            Ok(_) => panic!("admin without the key writer role wrote a key"),
            Err(e) => assert!(*e.at(0) == 'Caller is missing role'),
        }
    }

    /// The key writer's key is lost or compromised: governance names a new key writer and
    /// withdraws the old one, without the old key's cooperation.
    #[test]
    #[feature("safe_dispatcher")]
    fn governance_replaces_the_key_writer() {
        let address = deploy_handed_off();
        let registry = IJwkRegistryDispatcher { contract_address: address };
        let safe = IJwkRegistrySafeDispatcher { contract_address: address };
        let roles = IAccessControlDispatcher { contract_address: address };
        let replacement: ContractAddress = 'replacement'.try_into().unwrap();

        start_cheat_caller_address(address, governance());
        roles.grant_role(KEY_WRITER_ROLE, replacement);
        roles.revoke_role(KEY_WRITER_ROLE, owner());

        start_cheat_caller_address(address, owner());
        match safe.set_key(Issuer::Google, "kid-1", key()) {
            Ok(_) => panic!("withdrawn key writer wrote a key"),
            Err(e) => assert!(*e.at(0) == 'Caller is missing role'),
        }
        start_cheat_caller_address(address, replacement);
        registry.set_key(Issuer::Google, "kid-1", key());
        assert!(registry.get_key("https://accounts.google.com", "kid-1") == key());
    }

    #[test]
    #[feature("safe_dispatcher")]
    fn initialize_needs_the_key_writer_role() {
        let address = deploy_uninitialized();
        let roles = IAccessControlDispatcher { contract_address: address };
        roles.grant_role(DEFAULT_ADMIN_ROLE, governance());
        start_cheat_caller_address(address, governance());
        match (IJwkRegistrySafeDispatcher { contract_address: address })
            .initialize(array![(Issuer::Google, "aud")]) {
            Ok(_) => panic!("admin without the key writer role initialized"),
            Err(e) => assert!(*e.at(0) == 'Caller is missing role'),
        }
    }

    /// A second declared class to upgrade to. Its code does not matter here.
    fn other_class() -> ClassHash {
        *declare("KmsK1Admin").unwrap_syscall().contract_class().class_hash
    }

    #[test]
    #[feature("safe_dispatcher")]
    fn upgrade_needs_a_proposal_and_the_delay() {
        let address = deploy_handed_off();
        let original = get_class_hash(address);
        let target = other_class();
        let delayed = IDelayedUpgradeDispatcher { contract_address: address };
        let upgrade = IUpgradeableSafeDispatcher { contract_address: address };
        start_cheat_caller_address(address, governance());
        start_cheat_block_timestamp(address, 1000);

        match upgrade.upgrade(target) {
            Ok(_) => panic!("upgraded without a proposal"),
            Err(e) => assert!(*e.at(0) == 'UPGRADE_NOT_PROPOSED'),
        }
        let mut spy = spy_events();
        delayed.propose_upgrade(target);
        assert!(delayed.pending_upgrade() == (target, 1000 + UPGRADE_DELAY));
        spy
            .assert_emitted(
                @array![
                    (
                        address,
                        JwkRegistry::Event::UpgradeProposed(
                            JwkRegistry::UpgradeProposed {
                                class_hash: target, ready_at: 1000 + UPGRADE_DELAY,
                            },
                        ),
                    ),
                ],
            );
        match upgrade.upgrade(target) {
            Ok(_) => panic!("upgraded before the delay"),
            Err(e) => assert!(*e.at(0) == 'UPGRADE_NOT_READY'),
        }
        start_cheat_block_timestamp(address, 1000 + UPGRADE_DELAY - 1);
        match upgrade.upgrade(target) {
            Ok(_) => panic!("upgraded one second early"),
            Err(e) => assert!(*e.at(0) == 'UPGRADE_NOT_READY'),
        }
        start_cheat_block_timestamp(address, 1000 + UPGRADE_DELAY);
        // Only the announced class is accepted, even once the delay has passed.
        match upgrade.upgrade(original) {
            Ok(_) => panic!("upgraded to a class that was not proposed"),
            Err(e) => assert!(*e.at(0) == 'UPGRADE_NOT_PROPOSED'),
        }
        assert!(get_class_hash(address) == original);
        upgrade.upgrade(target).unwrap();
        assert!(get_class_hash(address) == target);
    }

    #[test]
    #[feature("safe_dispatcher")]
    fn a_new_proposal_restarts_the_delay() {
        let address = deploy_handed_off();
        let target = other_class();
        let delayed = IDelayedUpgradeDispatcher { contract_address: address };
        start_cheat_caller_address(address, governance());
        start_cheat_block_timestamp(address, 1000);
        delayed.propose_upgrade(target);
        start_cheat_block_timestamp(address, 1000 + UPGRADE_DELAY - 1);
        delayed.propose_upgrade(target);
        start_cheat_block_timestamp(address, 1000 + UPGRADE_DELAY);
        match (IUpgradeableSafeDispatcher { contract_address: address }).upgrade(target) {
            Ok(_) => panic!("the first proposal's delay was kept"),
            Err(e) => assert!(*e.at(0) == 'UPGRADE_NOT_READY'),
        }
    }

    #[test]
    #[feature("safe_dispatcher")]
    fn revoker_cancels_a_proposal_without_the_admin() {
        let address = deploy_handed_off();
        let target = other_class();
        let delayed = IDelayedUpgradeDispatcher { contract_address: address };
        let safe = IDelayedUpgradeSafeDispatcher { contract_address: address };
        let revoker: ContractAddress = 'revoker'.try_into().unwrap();
        start_cheat_caller_address(address, governance());
        IAccessControlDispatcher { contract_address: address }.grant_role(REVOKER_ROLE, revoker);
        start_cheat_block_timestamp(address, 1000);
        delayed.propose_upgrade(target);

        // Neither the key writer nor a stranger can cancel; a revoker cannot propose.
        start_cheat_caller_address(address, owner());
        match safe.cancel_upgrade() {
            Ok(_) => panic!("key writer cancelled a proposal"),
            Err(e) => assert!(*e.at(0) == 'Caller is missing role'),
        }
        start_cheat_caller_address(address, revoker);
        match safe.propose_upgrade(target) {
            Ok(_) => panic!("revoker proposed an upgrade"),
            Err(e) => assert!(*e.at(0) == 'Caller is missing role'),
        }
        let mut spy = spy_events();
        delayed.cancel_upgrade();
        spy
            .assert_emitted(
                @array![
                    (
                        address,
                        JwkRegistry::Event::UpgradeCancelled(
                            JwkRegistry::UpgradeCancelled { class_hash: target },
                        ),
                    ),
                ],
            );
        let (pending, ready_at) = delayed.pending_upgrade();
        assert!(pending.is_zero() && ready_at == 0);
        match safe.cancel_upgrade() {
            Ok(_) => panic!("cancelled twice"),
            Err(e) => assert!(*e.at(0) == 'NO_PENDING_UPGRADE'),
        }

        start_cheat_caller_address(address, governance());
        start_cheat_block_timestamp(address, 1000 + UPGRADE_DELAY);
        match (IUpgradeableSafeDispatcher { contract_address: address }).upgrade(target) {
            Ok(_) => panic!("upgraded to a cancelled proposal"),
            Err(e) => assert!(*e.at(0) == 'UPGRADE_NOT_PROPOSED'),
        }
    }

    #[test]
    #[feature("safe_dispatcher")]
    fn zero_class_is_never_proposed() {
        let address = deploy_handed_off();
        start_cheat_caller_address(address, governance());
        match (IDelayedUpgradeSafeDispatcher { contract_address: address })
            .propose_upgrade(0.try_into().unwrap()) {
            Ok(_) => panic!("zero class proposed"),
            Err(e) => assert!(*e.at(0) == 'ZERO_CLASS_HASH'),
        }
    }

    #[test]
    fn rejects_limb_wider_than_u96() {
        let address = deploy();
        start_cheat_caller_address(address, owner());
        let mut calldata: Array<felt252> = array![];
        Issuer::Google.serialize(ref calldata);
        let kid: ByteArray = "kid-1";
        kid.serialize(ref calldata);
        calldata.append(0x1000000000000000000000000); // 2^96, one too many bits
        for _ in 0_u32..23 {
            calldata.append(1);
        }
        let result = call_contract_syscall(address, selector!("set_key"), calldata.span());
        assert!(result.is_err(), "oversized limb accepted");
    }
}
