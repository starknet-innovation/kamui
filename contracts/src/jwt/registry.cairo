//! JwkRegistry: the RS256 public keys the accounts trust, keyed by the
//! the issuer and the token header's kid.
//!
//! The address of this contract is pinned in the `SocialComponent` component.
//! `prove_jwt` virtual method reads it inside the prover, so a key counts
//! if it was set at the base block.

use garaga::signatures::rsa::RSA2048PublicKey;
use starknet::storage_access::StorePacking;
use crate::jwt::types::Issuer;

/// May add issuer keys for new kids (`set_key`, which never overwrites) and seed the registry once
/// (`initialize`). Nothing else: no role administration, no upgrade, no audience policy after
/// `initialize`, no removal.
/// Kamui: split from `DEFAULT_ADMIN_ROLE` so the key that follows the issuers' rotations (an
/// operational, single-signer key) is not the key that governs the registry. `DEFAULT_ADMIN_ROLE`
/// can revoke this role at once, and can grant it only through `IDelayedKeyWriter`: a key writer
/// decides which keys every account trusts, so a new one is announced `UPGRADE_DELAY` ahead, like
/// an upgrade. `grant_role(KEY_WRITER_ROLE, ..)` is refused.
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
    /// Insert the key for a `kid` that holds none. Key writer only. Panics with 'KEY_EXISTS' if
    /// the kid already holds a key, even the same one.
    /// Kamui: the key writer can only add. Replacing a key takes the revoker's `remove_key`
    /// (which counts as a revocation) and then a new `set_key`, so a compromised key writer
    /// cannot swap out a key that accounts already trust, only add a kid next to them.
    fn set_key(ref self: T, issuer: Issuer, kid: ByteArray, key: RSA2048PublicKey);
    /// Stop accepting `kid`. Revoker only, so a compromised key can go without a delay.
    fn remove_key(ref self: T, issuer: Issuer, kid: ByteArray);
    /// How many keys and recovery auds were removed so far. A pending override finalizes only
    /// if this has not moved since it was queued.
    fn revocation_count(self: @T) -> u64;
    /// Kamui: the block in which a key or a recovery aud was last revoked (removed). 0 if that
    /// never happened. A recovery proof reads the registry at its base block, so `recover` only
    /// accepts proofs based after this block.
    fn last_revocation_block(self: @T) -> u64;
}

/// Kamui: RSA-4096 keys, in their own map behind their own calls. `IJwkRegistry` is unchanged, so
/// accounts of earlier classes see no difference.
#[starknet::interface]
pub trait IJwkRegistry4096<T> {
    /// `modulus_hash_4096` of the key for `kid`. The caller brings the 43 limbs and checks them
    /// against this. Panics with 'UNKNOWN_KID'.
    fn get_key_hash_4096(self: @T, iss: ByteArray, kid: ByteArray) -> felt252;
    /// Insert the key for a `kid` that holds none: 43 limbs of 96 bits, low to high. Key writer
    /// only. Panics with 'WRONG_KEY_SIZE' for an issuer whose keys are not 4096 bits, 'BAD_KEY' for
    /// a malformed modulus and 'KEY_EXISTS'.
    fn set_key_4096(ref self: T, issuer: Issuer, kid: ByteArray, modulus: Span<felt252>);
}

/// Seconds between `propose_upgrade` and the earliest `upgrade`. Fixed at 48 hours.
pub const UPGRADE_DELAY: u64 = 172800;
/// Seconds a proposal can be used once its delay is over.
pub const PROPOSAL_WINDOW: u64 = 1209600;

/// Kamui: the registry's code decides what every account that pins it trusts, so replacing it
/// is announced on chain first. `upgrade` only accepts the class proposed at least
/// `UPGRADE_DELAY` earlier, for less than `PROPOSAL_WINDOW` after that, and a revoker can cancel
/// a proposal without the admin.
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

/// Kamui: the only way to give an account `KEY_WRITER_ROLE` after construction. Without it the
/// admin could grant itself the role and write a forged key in one transaction, which would make
/// the upgrade delay pointless. The delay is `UPGRADE_DELAY`. Revoking the role is not delayed.
#[starknet::interface]
pub trait IDelayedKeyWriter<T> {
    /// Announce `account` as a future key writer. Admin only. Replaces any earlier proposal and
    /// restarts the delay. Panics with 'ZERO_KEY_WRITER'.
    fn propose_key_writer(ref self: T, account: starknet::ContractAddress);
    /// Drop the pending proposal. Admin or revoker. Panics with 'NO_PENDING_KEY_WRITER'.
    fn cancel_key_writer(ref self: T);
    /// Grant `KEY_WRITER_ROLE` to the proposed account. Admin only, once the delay has passed.
    /// Panics with 'NO_PENDING_KEY_WRITER', 'KEY_WRITER_NOT_READY' or 'KEY_WRITER_EXPIRED'.
    fn grant_key_writer(ref self: T);
    /// The proposed account and the timestamp from which `grant_key_writer` works; (0, 0) if none.
    fn pending_key_writer(self: @T) -> (starknet::ContractAddress, u64);
}

/// Kamui: the only way for `DEFAULT_ADMIN_ROLE` to take `REVOKER_ROLE` from another account.
/// A revoker can cancel a pending upgrade or key writer; if the admin could remove it at once, a
/// compromised admin could remove an independent revoker and then propose an upgrade nobody can
/// cancel. Removal is announced `UPGRADE_DELAY` ahead, and refused while an upgrade or key-writer
/// proposal is pending, so everything proposed while the revoker holds the role stays cancellable
/// by it. `revoke_role(REVOKER_ROLE, ..)` is refused; a revoker may still `renounce_role` itself.
#[starknet::interface]
pub trait IDelayedRevokerRemoval<T> {
    /// Announce the removal of `account`'s REVOKER_ROLE. Admin only. Replaces any earlier
    /// proposal and restarts the delay. Panics with 'NOT_A_REVOKER'.
    fn propose_revoker_removal(ref self: T, account: starknet::ContractAddress);
    /// Drop the pending proposal. Admin only: the revoker cannot cancel its own removal, or a
    /// compromised revoker could never be removed. Panics with 'NO_PENDING_REMOVAL'.
    fn cancel_revoker_removal(ref self: T);
    /// Revoke REVOKER_ROLE from the proposed account. Admin only, once the delay has passed, and
    /// only while no upgrade or key writer is pending: an expired one must be cancelled first.
    /// Panics with 'NO_PENDING_REMOVAL', 'REMOVAL_NOT_READY', 'REMOVAL_EXPIRED' or
    /// 'PROPOSAL_PENDING'.
    fn remove_revoker(ref self: T);
    /// The account proposed for removal and the timestamp from which `remove_revoker` works;
    /// (0, 0) if none.
    fn pending_revoker_removal(self: @T) -> (starknet::ContractAddress, u64);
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
    use openzeppelin_interfaces::accesscontrol::IAccessControl;
    use openzeppelin_interfaces::upgrades::IUpgradeable;
    use openzeppelin_introspection::src5::SRC5Component;
    use openzeppelin_upgrades::UpgradeableComponent;
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess,
        StoragePointerWriteAccess,
    };
    use starknet::{ClassHash, ContractAddress, get_block_timestamp, get_caller_address};
    use crate::jwt::rec_aud_component::{REVOKER_ROLE, RecoveryAudienceComponent};
    use crate::jwt::rsa::is_rsa2048_modulus;
    use crate::jwt::rsa4096::is_rsa4096_modulus;
    use crate::jwt::types::{Issuer, IssuerTrait, slot, uses_rsa4096};
    use super::{
        IDelayedKeyWriter, IDelayedRevokerRemoval, IDelayedUpgrade, IJwkRegistry, IJwkRegistry4096,
        KEY_WRITER_ROLE, PROPOSAL_WINDOW, UPGRADE_DELAY,
    };

    component!(path: AccessControlComponent, storage: accesscontrol, event: AccessControlEvent);
    component!(path: SRC5Component, storage: src5, event: SRC5Event);
    component!(path: UpgradeableComponent, storage: upgradeable, event: UpgradeableEvent);
    component!(
        path: RecoveryAudienceComponent, storage: recovery_audience, event: RecoveryAudienceEvent,
    );

    // Kamui: OpenZeppelin's AccessControl entrypoints are not embedded. Its `grant_role`,
    // `grantRole` and `grant_role_with_delay` (whose delay the caller picks) would each give
    // KEY_WRITER_ROLE at once. `AccessControlImpl` below exposes the five standard snake_case
    // entrypoints and refuses that one grant.
    #[abi(embed_v0)]
    impl SRC5Impl = SRC5Component::SRC5Impl<ContractState>;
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
        /// Kamui: RSA-4096 keys, same map key. The modulus hash, or 0 for none.
        keys_4096: Map<(felt252, felt252), felt252>,
        /// Set once by `initialize`.
        initialized: bool,
        /// The class `upgrade` will accept, and from when. Zero when nothing is proposed.
        pending_upgrade: ClassHash,
        upgrade_ready_at: u64,
        /// The account `grant_key_writer` will give KEY_WRITER_ROLE, and from when. Zero when
        /// nothing is proposed.
        pending_key_writer: ContractAddress,
        key_writer_ready_at: u64,
        /// The account `remove_revoker` will take REVOKER_ROLE from, and from when. Zero when
        /// nothing is proposed.
        pending_revoker_removal: ContractAddress,
        revoker_removal_ready_at: u64,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        Initialized: Initialized,
        KeySet: KeySet,
        KeySet4096: KeySet4096,
        KeyRemoved: KeyRemoved,
        UpgradeProposed: UpgradeProposed,
        UpgradeCancelled: UpgradeCancelled,
        KeyWriterProposed: KeyWriterProposed,
        KeyWriterCancelled: KeyWriterCancelled,
        RevokerRemovalProposed: RevokerRemovalProposed,
        RevokerRemovalCancelled: RevokerRemovalCancelled,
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

    /// Kamui: its own event, so a watcher of `KeySet` never compares a 43-limb hash with a 24-limb
    /// one.
    #[derive(Drop, starknet::Event)]
    pub struct KeySet4096 {
        pub iss: ByteArray,
        pub kid: ByteArray,
        /// poseidon over the 43 limbs, low to high.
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

    #[derive(Drop, starknet::Event)]
    pub struct KeyWriterProposed {
        #[key]
        pub account: ContractAddress,
        /// Block timestamp from which `grant_key_writer()` is accepted.
        pub ready_at: u64,
    }

    #[derive(Drop, starknet::Event)]
    pub struct KeyWriterCancelled {
        #[key]
        pub account: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    pub struct RevokerRemovalProposed {
        #[key]
        pub account: ContractAddress,
        /// Block timestamp from which `remove_revoker()` is accepted.
        pub ready_at: u64,
    }

    #[derive(Drop, starknet::Event)]
    pub struct RevokerRemovalCancelled {
        #[key]
        pub account: ContractAddress,
    }

    #[constructor]
    /// `owner` starts with all three roles, so the address depends only on the owner. Before
    /// anything relies on the registry, the owner hands DEFAULT_ADMIN_ROLE (role administration,
    /// audience additions, upgrade) to the governance account and REVOKER_ROLE to its holder
    /// through `grant_role` / `renounce_role`, and keeps KEY_WRITER_ROLE only. From then on the
    /// loss of the key writer's key is repaired by governance (`propose_key_writer(new)`, then
    /// `grant_key_writer()` after the delay, and `revoke_role` for the old one, which keeps the
    /// role until then), and the key writer cannot upgrade the registry or
    /// change who holds a role. This is the only grant of KEY_WRITER_ROLE that is not delayed.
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
            assert(!uses_rsa4096(@iss), 'WRONG_KEY_SIZE');
            assert(is_rsa2048_modulus(@key), 'BAD_KEY');
            let map_key = (slot(@iss), slot(@kid));
            // Kamui: no overwrite. Issuers do not reuse a kid for new material, so a write over an
            // existing kid is either a mistake or an attempt to swap out a trusted key. Replacing
            // one is the revoker's `remove_key` (a revocation) and then `set_key`. A new kid
            // revokes nothing.
            assert(self.keys.read(map_key).is_none(), 'KEY_EXISTS');
            self.keys.write(map_key, Some(key));
            self.emit(KeySet { iss, kid, modulus_hash: modulus_hash(key) });
        }

        fn remove_key(ref self: ContractState, issuer: Issuer, kid: ByteArray) {
            self.accesscontrol.assert_only_role(REVOKER_ROLE);
            let iss = issuer.iss();
            let map_key = (slot(@iss), slot(@kid));
            // Removing a kid that holds no key withdraws no trust: no revocation, no event.
            if self.keys.read(map_key).is_some() || self.keys_4096.read(map_key) != 0 {
                self.recovery_audience.bump_revocations();
                self.keys.write(map_key, None);
                self.keys_4096.write(map_key, 0);
                self.emit(KeyRemoved { iss, kid });
            }
        }

        fn revocation_count(self: @ContractState) -> u64 {
            self.recovery_audience.revocations()
        }

        fn last_revocation_block(self: @ContractState) -> u64 {
            self.recovery_audience.last_revocation_block()
        }
    }

    #[abi(embed_v0)]
    impl JwkRegistry4096Impl of IJwkRegistry4096<ContractState> {
        fn get_key_hash_4096(self: @ContractState, iss: ByteArray, kid: ByteArray) -> felt252 {
            let hash = self.keys_4096.read((slot(@iss), slot(@kid)));
            assert(hash != 0, 'UNKNOWN_KID');
            hash
        }

        fn set_key_4096(
            ref self: ContractState, issuer: Issuer, kid: ByteArray, modulus: Span<felt252>,
        ) {
            self.accesscontrol.assert_only_role(KEY_WRITER_ROLE);
            let iss = issuer.iss();
            assert(uses_rsa4096(@iss), 'WRONG_KEY_SIZE');
            assert(is_rsa4096_modulus(modulus), 'BAD_KEY');
            let map_key = (slot(@iss), slot(@kid));
            assert(self.keys_4096.read(map_key) == 0, 'KEY_EXISTS');
            self.keys_4096.write(map_key, poseidon_hash_span(modulus));
            self.emit(KeySet4096 { iss, kid, modulus_hash: poseidon_hash_span(modulus) });
        }
    }

    /// A proposal can be used for `PROPOSAL_WINDOW` once its delay is over, so a forgotten one does
    /// not stay ready for years.
    fn is_live(ready_at: u64) -> bool {
        get_block_timestamp() < ready_at + PROPOSAL_WINDOW
    }

    pub fn modulus_hash(key: RSA2048PublicKey) -> felt252 {
        let mut felts: Array<felt252> = array![];
        key.serialize(ref felts);
        poseidon_hash_span(felts.span())
    }

    /// Kamui: the standard AccessControl entrypoints, with three differences from OpenZeppelin's.
    /// Every role's admin is DEFAULT_ADMIN_ROLE, for good: nothing in this contract can change a
    /// role's admin, so no role can be re-pointed to escape these rules. KEY_WRITER_ROLE is never
    /// granted here (see `IDelayedKeyWriter`). And REVOKER_ROLE is never revoked here (see
    /// `IDelayedRevokerRemoval`).
    #[abi(embed_v0)]
    impl AccessControlImpl of IAccessControl<ContractState> {
        fn has_role(self: @ContractState, role: felt252, account: ContractAddress) -> bool {
            self.accesscontrol.is_role_effective(role, account)
        }

        fn get_role_admin(self: @ContractState, role: felt252) -> felt252 {
            DEFAULT_ADMIN_ROLE
        }

        /// Admin only. Panics with 'KEY_WRITER_NEEDS_DELAY' for KEY_WRITER_ROLE.
        fn grant_role(ref self: ContractState, role: felt252, account: ContractAddress) {
            self.accesscontrol.assert_only_role(DEFAULT_ADMIN_ROLE);
            assert(role != KEY_WRITER_ROLE, 'KEY_WRITER_NEEDS_DELAY');
            self.accesscontrol._grant_role(role, account);
        }

        /// Admin only, at once: removal is the emergency lever. Panics with
        /// 'REVOKER_NEEDS_DELAY' for REVOKER_ROLE, the role that checks the admin.
        fn revoke_role(ref self: ContractState, role: felt252, account: ContractAddress) {
            self.accesscontrol.assert_only_role(DEFAULT_ADMIN_ROLE);
            assert(role != REVOKER_ROLE, 'REVOKER_NEEDS_DELAY');
            self.accesscontrol._revoke_role(role, account);
        }

        fn renounce_role(ref self: ContractState, role: felt252, account: ContractAddress) {
            assert(get_caller_address() == account, 'Can only renounce role for self');
            self.accesscontrol._revoke_role(role, account);
        }
    }

    #[abi(embed_v0)]
    impl DelayedKeyWriterImpl of IDelayedKeyWriter<ContractState> {
        fn propose_key_writer(ref self: ContractState, account: ContractAddress) {
            self.accesscontrol.assert_only_role(DEFAULT_ADMIN_ROLE);
            assert(account.is_non_zero(), 'ZERO_KEY_WRITER');
            let ready_at = get_block_timestamp() + UPGRADE_DELAY;
            self.pending_key_writer.write(account);
            self.key_writer_ready_at.write(ready_at);
            self.emit(KeyWriterProposed { account, ready_at });
        }

        fn cancel_key_writer(ref self: ContractState) {
            self.assert_admin_or_revoker();
            let account = self.pending_key_writer.read();
            assert(account.is_non_zero(), 'NO_PENDING_KEY_WRITER');
            self.clear_pending_key_writer();
            self.emit(KeyWriterCancelled { account });
        }

        fn grant_key_writer(ref self: ContractState) {
            self.accesscontrol.assert_only_role(DEFAULT_ADMIN_ROLE);
            let account = self.pending_key_writer.read();
            assert(account.is_non_zero(), 'NO_PENDING_KEY_WRITER');
            assert(
                get_block_timestamp() >= self.key_writer_ready_at.read(), 'KEY_WRITER_NOT_READY',
            );
            assert(is_live(self.key_writer_ready_at.read()), 'KEY_WRITER_EXPIRED');
            self.clear_pending_key_writer();
            self.accesscontrol._grant_role(KEY_WRITER_ROLE, account);
        }

        fn pending_key_writer(self: @ContractState) -> (ContractAddress, u64) {
            (self.pending_key_writer.read(), self.key_writer_ready_at.read())
        }
    }

    #[abi(embed_v0)]
    impl DelayedRevokerRemovalImpl of IDelayedRevokerRemoval<ContractState> {
        fn propose_revoker_removal(ref self: ContractState, account: ContractAddress) {
            self.accesscontrol.assert_only_role(DEFAULT_ADMIN_ROLE);
            assert(self.accesscontrol.is_role_effective(REVOKER_ROLE, account), 'NOT_A_REVOKER');
            let ready_at = get_block_timestamp() + UPGRADE_DELAY;
            self.pending_revoker_removal.write(account);
            self.revoker_removal_ready_at.write(ready_at);
            self.emit(RevokerRemovalProposed { account, ready_at });
        }

        fn cancel_revoker_removal(ref self: ContractState) {
            self.accesscontrol.assert_only_role(DEFAULT_ADMIN_ROLE);
            let account = self.pending_revoker_removal.read();
            assert(account.is_non_zero(), 'NO_PENDING_REMOVAL');
            self.clear_pending_revoker_removal();
            self.emit(RevokerRemovalCancelled { account });
        }

        fn remove_revoker(ref self: ContractState) {
            self.accesscontrol.assert_only_role(DEFAULT_ADMIN_ROLE);
            let account = self.pending_revoker_removal.read();
            assert(account.is_non_zero(), 'NO_PENDING_REMOVAL');
            assert(
                get_block_timestamp() >= self.revoker_removal_ready_at.read(), 'REMOVAL_NOT_READY',
            );
            assert(is_live(self.revoker_removal_ready_at.read()), 'REMOVAL_EXPIRED');
            // Whatever was proposed while this revoker held the role, it can still cancel.
            assert(
                self.pending_upgrade.read().is_zero() && self.pending_key_writer.read().is_zero(),
                'PROPOSAL_PENDING',
            );
            self.clear_pending_revoker_removal();
            self.accesscontrol._revoke_role(REVOKER_ROLE, account);
        }

        fn pending_revoker_removal(self: @ContractState) -> (ContractAddress, u64) {
            (self.pending_revoker_removal.read(), self.revoker_removal_ready_at.read())
        }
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
            self.assert_admin_or_revoker();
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

        fn clear_pending_key_writer(ref self: ContractState) {
            self.pending_key_writer.write(Zero::zero());
            self.key_writer_ready_at.write(0);
        }

        fn clear_pending_revoker_removal(ref self: ContractState) {
            self.pending_revoker_removal.write(Zero::zero());
            self.revoker_removal_ready_at.write(0);
        }

        /// Who may cancel a pending upgrade or key writer.
        fn assert_admin_or_revoker(self: @ContractState) {
            let caller = get_caller_address();
            assert(
                self.accesscontrol.is_role_effective(DEFAULT_ADMIN_ROLE, caller)
                    || self.accesscontrol.is_role_effective(REVOKER_ROLE, caller),
                'Caller is missing role',
            );
        }
    }

    #[abi(embed_v0)]
    impl UpgradeableImpl of IUpgradeable<ContractState> {
        /// Admin only, and only the class announced with `propose_upgrade` at least
        /// `UPGRADE_DELAY` ago. Panics with 'UPGRADE_NOT_PROPOSED', 'UPGRADE_NOT_READY' or
        /// 'UPGRADE_EXPIRED'.
        fn upgrade(ref self: ContractState, new_class_hash: ClassHash) {
            self.accesscontrol.assert_only_role(DEFAULT_ADMIN_ROLE);
            assert(
                new_class_hash.is_non_zero() && self.pending_upgrade.read() == new_class_hash,
                'UPGRADE_NOT_PROPOSED',
            );
            assert(get_block_timestamp() >= self.upgrade_ready_at.read(), 'UPGRADE_NOT_READY');
            assert(is_live(self.upgrade_ready_at.read()), 'UPGRADE_EXPIRED');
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
        IDelayedKeyWriterDispatcher, IDelayedKeyWriterDispatcherTrait,
        IDelayedKeyWriterSafeDispatcher, IDelayedKeyWriterSafeDispatcherTrait,
        IDelayedRevokerRemovalDispatcher, IDelayedRevokerRemovalDispatcherTrait,
        IDelayedRevokerRemovalSafeDispatcher, IDelayedRevokerRemovalSafeDispatcherTrait,
        IDelayedUpgradeDispatcher, IDelayedUpgradeDispatcherTrait, IDelayedUpgradeSafeDispatcher,
        IDelayedUpgradeSafeDispatcherTrait, IJwkRegistryDispatcher, IJwkRegistryDispatcherTrait,
        IJwkRegistrySafeDispatcher, IJwkRegistrySafeDispatcherTrait, JwkRegistry, KEY_WRITER_ROLE,
        PROPOSAL_WINDOW, UPGRADE_DELAY,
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
        // [len=1, variant=3 (no such issuer), aud "a"]
        let calldata: Array<felt252> = array![1, 3, 0, 'a', 1];
        let result = call_contract_syscall(address, selector!("initialize"), calldata.span());
        assert!(result.is_err(), "unknown issuer accepted");
    }

    /// 24 distinct limbs, as the calldata builder would emit them.
    fn key() -> RSA2048PublicKey {
        let mut felts: Array<felt252> = array![];
        for i in 0_u32..21 {
            felts.append(i.into() + 1);
        }
        // Bit 2047 set, and nothing above it.
        felts.append_span([0x80000000, 0, 0].span());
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

    /// A different key with the same limbs except the first.
    fn other_key() -> RSA2048PublicKey {
        let mut felts: Array<felt252> = array![1001];
        for i in 1_u32..21 {
            felts.append(i.into() + 1);
        }
        felts.append_span([0x80000000, 0, 0].span());
        let mut span = felts.span();
        Serde::<RSA2048PublicKey>::deserialize(ref span).unwrap()
    }

    #[test]
    #[feature("safe_dispatcher")]
    fn set_key_never_overwrites() {
        let address = deploy();
        let registry = IJwkRegistryDispatcher { contract_address: address };
        let safe = IJwkRegistrySafeDispatcher { contract_address: address };
        start_cheat_caller_address(address, owner());

        // The first write of a kid is accepted.
        registry.set_key(Issuer::Google, "kid-1", key());
        // Writing the same material again is refused.
        match safe.set_key(Issuer::Google, "kid-1", key()) {
            Ok(_) => panic!("same key written over itself"),
            Err(e) => assert!(*e.at(0) == 'KEY_EXISTS'),
        }
        // So is different material under the same kid.
        match safe.set_key(Issuer::Google, "kid-1", other_key()) {
            Ok(_) => panic!("key overwritten"),
            Err(e) => assert!(*e.at(0) == 'KEY_EXISTS'),
        }
        assert!(registry.get_key("https://accounts.google.com", "kid-1") == key());
        assert!(registry.revocation_count() == 0);
        // The same kid under another issuer is a different slot.
        registry.set_key(Issuer::Apple, "kid-1", other_key());
        assert!(registry.get_key("https://appleid.apple.com", "kid-1") == other_key());
    }

    #[test]
    fn a_key_is_replaced_by_removing_it_then_setting_it() {
        let address = deploy();
        let registry = IJwkRegistryDispatcher { contract_address: address };
        start_cheat_caller_address(address, owner());
        registry.set_key(Issuer::Google, "kid-1", key());
        registry.remove_key(Issuer::Google, "kid-1");
        assert!(registry.revocation_count() == 1);
        registry.set_key(Issuer::Google, "kid-1", other_key());
        assert!(registry.get_key("https://accounts.google.com", "kid-1") == other_key());
        // The set after the removal is not a second revocation.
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
        match (IDelayedKeyWriterSafeDispatcher { contract_address: address })
            .propose_key_writer('other'.try_into().unwrap()) {
            Ok(_) => panic!("key writer proposed another key writer"),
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

        // The old writer is withdrawn at once; the new one is announced and waits out the delay.
        let delayed = IDelayedKeyWriterDispatcher { contract_address: address };
        start_cheat_caller_address(address, governance());
        start_cheat_block_timestamp(address, 1000);
        roles.revoke_role(KEY_WRITER_ROLE, owner());
        delayed.propose_key_writer(replacement);
        start_cheat_block_timestamp(address, 1000 + UPGRADE_DELAY);
        delayed.grant_key_writer();
        assert!(roles.has_role(KEY_WRITER_ROLE, replacement));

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

    /// `deploy_with_revoker`, with the governance as caller at second 1000.
    fn proposer() -> ContractAddress {
        let address = deploy_with_revoker();
        start_cheat_caller_address(address, governance());
        start_cheat_block_timestamp(address, 1000);
        address
    }

    /// An upgrade, a key writer and a revoker's removal can be used for `PROPOSAL_WINDOW`, up to
    /// the last second and no longer.
    #[test]
    #[feature("safe_dispatcher")]
    fn a_forgotten_proposal_expires() {
        let last = 1000 + UPGRADE_DELAY + PROPOSAL_WINDOW - 1;
        let target = other_class();
        for (now, works) in array![(last, true), (last + 1, false)] {
            let address = proposer();
            IDelayedUpgradeDispatcher { contract_address: address }.propose_upgrade(target);
            start_cheat_block_timestamp(address, now);
            match (IUpgradeableSafeDispatcher { contract_address: address }).upgrade(target) {
                Ok(_) => assert!(works, "an expired upgrade ran"),
                Err(e) => assert!(!works && *e.at(0) == 'UPGRADE_EXPIRED'),
            }

            let address = proposer();
            IDelayedKeyWriterDispatcher { contract_address: address }.propose_key_writer(owner());
            start_cheat_block_timestamp(address, now);
            match (IDelayedKeyWriterSafeDispatcher { contract_address: address })
                .grant_key_writer() {
                Ok(_) => assert!(works, "an expired key writer was granted"),
                Err(e) => assert!(!works && *e.at(0) == 'KEY_WRITER_EXPIRED'),
            }

            let address = proposer();
            IDelayedRevokerRemovalDispatcher { contract_address: address }
                .propose_revoker_removal(revoker());
            start_cheat_block_timestamp(address, now);
            match (IDelayedRevokerRemovalSafeDispatcher { contract_address: address })
                .remove_revoker() {
                Ok(_) => assert!(works, "an expired removal ran"),
                Err(e) => assert!(!works && *e.at(0) == 'REMOVAL_EXPIRED'),
            }
        }
    }

    /// Zero, even, one bit short, one bit too long, and a limb above the last one.
    #[test]
    #[feature("safe_dispatcher")]
    fn a_malformed_2048_bit_key_is_refused() {
        let address = deploy();
        start_cheat_caller_address(address, owner());
        let safe = IJwkRegistrySafeDispatcher { contract_address: address };
        for (low, top, above) in array![
            (0, 0, 0), (2, 0x80000000, 0), (1, 0x7fffffff, 0), (1, 0x100000000, 0),
            (1, 0x80000000, 1),
        ] {
            let mut felts: Array<felt252> = array![low];
            for _ in 1_u32..21 {
                felts.append(7);
            }
            felts.append_span([top, above, 0].span());
            let mut span = felts.span();
            let bad = Serde::<RSA2048PublicKey>::deserialize(ref span).unwrap();
            match safe.set_key(Issuer::Google, "bad", bad) {
                Ok(_) => panic!("a malformed key was stored"),
                Err(e) => assert!(*e.at(0) == 'BAD_KEY'),
            }
        }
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

    /// The bypass this closes: an admin that grants itself KEY_WRITER_ROLE and writes a key in
    /// one transaction. Every instant path to the role is refused or absent.
    #[test]
    #[feature("safe_dispatcher")]
    fn key_writer_role_is_never_granted_at_once() {
        let address = deploy_handed_off();
        let roles = IAccessControlSafeDispatcher { contract_address: address };
        start_cheat_caller_address(address, governance());
        match roles.grant_role(KEY_WRITER_ROLE, governance()) {
            Ok(_) => panic!("admin granted itself the key writer role at once"),
            Err(e) => assert!(*e.at(0) == 'KEY_WRITER_NEEDS_DELAY'),
        }
        assert!(!roles.has_role(KEY_WRITER_ROLE, governance()).unwrap());
        match (IJwkRegistrySafeDispatcher { contract_address: address })
            .set_key(Issuer::Google, "kid-1", key()) {
            Ok(_) => panic!("admin wrote a key"),
            Err(e) => assert!(*e.at(0) == 'Caller is missing role'),
        }
        // OpenZeppelin's other ways to grant a role, and the one way to change a role's admin,
        // are not entrypoints of this contract. With the role as first argument each would have
        // given the role, or the power to give it.
        let me: felt252 = governance().into();
        for name in array![
            selector!("grantRole"), selector!("grant_role_with_delay"), selector!("set_role_admin"),
            selector!("setRoleAdmin"), selector!("_grant_role"),
        ] {
            let called = call_contract_syscall(
                address, name, array![KEY_WRITER_ROLE, me, 0].span(),
            );
            assert!(called.is_err(), "an instant path to the key writer role exists");
        }
        assert!(!roles.has_role(KEY_WRITER_ROLE, governance()).unwrap());
        // The role's admin is fixed, so no RoleAdminChanged can move it to another role.
        assert!(roles.get_role_admin(KEY_WRITER_ROLE).unwrap() == DEFAULT_ADMIN_ROLE);
        // Other roles are still granted at once.
        roles.grant_role(REVOKER_ROLE, 'revoker'.try_into().unwrap()).unwrap();
        assert!(roles.has_role(REVOKER_ROLE, 'revoker'.try_into().unwrap()).unwrap());
    }

    #[test]
    #[feature("safe_dispatcher")]
    fn key_writer_grant_needs_a_proposal_and_the_delay() {
        let address = deploy_handed_off();
        let roles = IAccessControlDispatcher { contract_address: address };
        let delayed = IDelayedKeyWriterDispatcher { contract_address: address };
        let safe = IDelayedKeyWriterSafeDispatcher { contract_address: address };
        let new_writer: ContractAddress = 'new_writer'.try_into().unwrap();
        start_cheat_caller_address(address, governance());
        start_cheat_block_timestamp(address, 1000);

        match safe.grant_key_writer() {
            Ok(_) => panic!("granted without a proposal"),
            Err(e) => assert!(*e.at(0) == 'NO_PENDING_KEY_WRITER'),
        }
        match safe.propose_key_writer(0.try_into().unwrap()) {
            Ok(_) => panic!("zero key writer proposed"),
            Err(e) => assert!(*e.at(0) == 'ZERO_KEY_WRITER'),
        }
        let mut spy = spy_events();
        delayed.propose_key_writer(new_writer);
        assert!(delayed.pending_key_writer() == (new_writer, 1000 + UPGRADE_DELAY));
        spy
            .assert_emitted(
                @array![
                    (
                        address,
                        JwkRegistry::Event::KeyWriterProposed(
                            JwkRegistry::KeyWriterProposed {
                                account: new_writer, ready_at: 1000 + UPGRADE_DELAY,
                            },
                        ),
                    ),
                ],
            );
        match safe.grant_key_writer() {
            Ok(_) => panic!("granted before the delay"),
            Err(e) => assert!(*e.at(0) == 'KEY_WRITER_NOT_READY'),
        }
        start_cheat_block_timestamp(address, 1000 + UPGRADE_DELAY - 1);
        match safe.grant_key_writer() {
            Ok(_) => panic!("granted one second early"),
            Err(e) => assert!(*e.at(0) == 'KEY_WRITER_NOT_READY'),
        }
        assert!(!roles.has_role(KEY_WRITER_ROLE, new_writer));
        // The proposed account cannot take the role itself, whenever it calls.
        start_cheat_block_timestamp(address, 1000 + UPGRADE_DELAY);
        start_cheat_caller_address(address, new_writer);
        match safe.grant_key_writer() {
            Ok(_) => panic!("the proposed account granted itself the role"),
            Err(e) => assert!(*e.at(0) == 'Caller is missing role'),
        }
        start_cheat_caller_address(address, governance());
        delayed.grant_key_writer();
        assert!(roles.has_role(KEY_WRITER_ROLE, new_writer));
        let (pending, ready_at) = delayed.pending_key_writer();
        assert!(pending.is_zero() && ready_at == 0);
        // One proposal, one grant.
        match safe.grant_key_writer() {
            Ok(_) => panic!("granted twice from one proposal"),
            Err(e) => assert!(*e.at(0) == 'NO_PENDING_KEY_WRITER'),
        }
        // Withdrawing a key writer is not delayed.
        roles.revoke_role(KEY_WRITER_ROLE, new_writer);
        assert!(!roles.has_role(KEY_WRITER_ROLE, new_writer));
    }

    #[test]
    #[feature("safe_dispatcher")]
    fn a_new_key_writer_proposal_restarts_the_delay() {
        let address = deploy_handed_off();
        let delayed = IDelayedKeyWriterDispatcher { contract_address: address };
        let first: ContractAddress = 'first'.try_into().unwrap();
        let second: ContractAddress = 'second'.try_into().unwrap();
        start_cheat_caller_address(address, governance());
        start_cheat_block_timestamp(address, 1000);
        delayed.propose_key_writer(first);
        // Just before the first proposal is ready, another account is put in its place.
        start_cheat_block_timestamp(address, 1000 + UPGRADE_DELAY - 1);
        delayed.propose_key_writer(second);
        start_cheat_block_timestamp(address, 1000 + UPGRADE_DELAY);
        match (IDelayedKeyWriterSafeDispatcher { contract_address: address }).grant_key_writer() {
            Ok(_) => panic!("the first proposal's delay was kept for another account"),
            Err(e) => assert!(*e.at(0) == 'KEY_WRITER_NOT_READY'),
        }
        let roles = IAccessControlDispatcher { contract_address: address };
        assert!(!roles.has_role(KEY_WRITER_ROLE, first));
        assert!(!roles.has_role(KEY_WRITER_ROLE, second));
    }

    #[test]
    #[feature("safe_dispatcher")]
    fn revoker_cancels_a_key_writer_proposal_without_the_admin() {
        let address = deploy_handed_off();
        let delayed = IDelayedKeyWriterDispatcher { contract_address: address };
        let safe = IDelayedKeyWriterSafeDispatcher { contract_address: address };
        let revoker: ContractAddress = 'revoker'.try_into().unwrap();
        let new_writer: ContractAddress = 'new_writer'.try_into().unwrap();
        start_cheat_caller_address(address, governance());
        IAccessControlDispatcher { contract_address: address }.grant_role(REVOKER_ROLE, revoker);
        start_cheat_block_timestamp(address, 1000);
        delayed.propose_key_writer(new_writer);

        // The current key writer cannot cancel; a revoker cannot propose or grant.
        start_cheat_caller_address(address, owner());
        match safe.cancel_key_writer() {
            Ok(_) => panic!("key writer cancelled a proposal"),
            Err(e) => assert!(*e.at(0) == 'Caller is missing role'),
        }
        start_cheat_caller_address(address, revoker);
        match safe.propose_key_writer(revoker) {
            Ok(_) => panic!("revoker proposed a key writer"),
            Err(e) => assert!(*e.at(0) == 'Caller is missing role'),
        }
        let mut spy = spy_events();
        delayed.cancel_key_writer();
        spy
            .assert_emitted(
                @array![
                    (
                        address,
                        JwkRegistry::Event::KeyWriterCancelled(
                            JwkRegistry::KeyWriterCancelled { account: new_writer },
                        ),
                    ),
                ],
            );
        let (pending, ready_at) = delayed.pending_key_writer();
        assert!(pending.is_zero() && ready_at == 0);
        match safe.cancel_key_writer() {
            Ok(_) => panic!("cancelled twice"),
            Err(e) => assert!(*e.at(0) == 'NO_PENDING_KEY_WRITER'),
        }
        start_cheat_caller_address(address, governance());
        start_cheat_block_timestamp(address, 1000 + UPGRADE_DELAY);
        match safe.grant_key_writer() {
            Ok(_) => panic!("granted a cancelled proposal"),
            Err(e) => assert!(*e.at(0) == 'NO_PENDING_KEY_WRITER'),
        }
        assert!(
            !IAccessControlDispatcher { contract_address: address }
                .has_role(KEY_WRITER_ROLE, new_writer),
        );
    }

    fn revoker() -> ContractAddress {
        'revoker'.try_into().unwrap()
    }

    /// Handed off, plus an independent revoker next to governance. Caller cheated to governance,
    /// clock at 1000.
    fn deploy_with_revoker() -> ContractAddress {
        let address = deploy_handed_off();
        start_cheat_caller_address(address, governance());
        start_cheat_block_timestamp(address, 1000);
        IAccessControlDispatcher { contract_address: address }.grant_role(REVOKER_ROLE, revoker());
        address
    }

    /// The bypass this closes: a compromised admin removes the independent revoker at once, then
    /// proposes an upgrade that nobody can cancel.
    #[test]
    #[feature("safe_dispatcher")]
    fn revoker_role_is_never_revoked_at_once() {
        let address = deploy_with_revoker();
        let roles = IAccessControlSafeDispatcher { contract_address: address };
        match roles.revoke_role(REVOKER_ROLE, revoker()) {
            Ok(_) => panic!("admin removed a revoker at once"),
            Err(e) => assert!(*e.at(0) == 'REVOKER_NEEDS_DELAY'),
        }
        assert!(roles.has_role(REVOKER_ROLE, revoker()).unwrap());
        // Nor its own revoker role.
        match roles.revoke_role(REVOKER_ROLE, governance()) {
            Ok(_) => panic!("admin removed its own revoker role through revoke_role"),
            Err(e) => assert!(*e.at(0) == 'REVOKER_NEEDS_DELAY'),
        }
        // OpenZeppelin's camelCase revoke is not an entrypoint of this contract.
        let called = call_contract_syscall(
            address, selector!("revokeRole"), array![REVOKER_ROLE, revoker().into()].span(),
        );
        assert!(called.is_err(), "an instant path to remove a revoker exists");
        assert!(roles.has_role(REVOKER_ROLE, revoker()).unwrap());
    }

    #[test]
    #[feature("safe_dispatcher")]
    fn revoking_other_roles_is_still_instant() {
        let address = deploy_with_revoker();
        let roles = IAccessControlDispatcher { contract_address: address };
        let other_admin: ContractAddress = 'other_admin'.try_into().unwrap();
        roles.grant_role(DEFAULT_ADMIN_ROLE, other_admin);
        roles.revoke_role(DEFAULT_ADMIN_ROLE, other_admin);
        assert!(!roles.has_role(DEFAULT_ADMIN_ROLE, other_admin));
        roles.revoke_role(KEY_WRITER_ROLE, owner());
        assert!(!roles.has_role(KEY_WRITER_ROLE, owner()));
    }

    #[test]
    fn a_revoker_still_renounces_at_once() {
        let address = deploy_with_revoker();
        let roles = IAccessControlDispatcher { contract_address: address };
        start_cheat_caller_address(address, revoker());
        roles.renounce_role(REVOKER_ROLE, revoker());
        assert!(!roles.has_role(REVOKER_ROLE, revoker()));
    }

    #[test]
    #[feature("safe_dispatcher")]
    fn revoker_removal_needs_a_proposal_and_the_delay() {
        let address = deploy_with_revoker();
        let roles = IAccessControlDispatcher { contract_address: address };
        let delayed = IDelayedRevokerRemovalDispatcher { contract_address: address };
        let safe = IDelayedRevokerRemovalSafeDispatcher { contract_address: address };

        match safe.remove_revoker() {
            Ok(_) => panic!("removed without a proposal"),
            Err(e) => assert!(*e.at(0) == 'NO_PENDING_REMOVAL'),
        }
        match safe.propose_revoker_removal('stranger'.try_into().unwrap()) {
            Ok(_) => panic!("proposed removing an account that is not a revoker"),
            Err(e) => assert!(*e.at(0) == 'NOT_A_REVOKER'),
        }
        match safe.propose_revoker_removal(0.try_into().unwrap()) {
            Ok(_) => panic!("proposed removing the zero address"),
            Err(e) => assert!(*e.at(0) == 'NOT_A_REVOKER'),
        }
        let mut spy = spy_events();
        delayed.propose_revoker_removal(revoker());
        assert!(delayed.pending_revoker_removal() == (revoker(), 1000 + UPGRADE_DELAY));
        spy
            .assert_emitted(
                @array![
                    (
                        address,
                        JwkRegistry::Event::RevokerRemovalProposed(
                            JwkRegistry::RevokerRemovalProposed {
                                account: revoker(), ready_at: 1000 + UPGRADE_DELAY,
                            },
                        ),
                    ),
                ],
            );
        match safe.remove_revoker() {
            Ok(_) => panic!("removed before the delay"),
            Err(e) => assert!(*e.at(0) == 'REMOVAL_NOT_READY'),
        }
        start_cheat_block_timestamp(address, 1000 + UPGRADE_DELAY - 1);
        match safe.remove_revoker() {
            Ok(_) => panic!("removed one second early"),
            Err(e) => assert!(*e.at(0) == 'REMOVAL_NOT_READY'),
        }
        assert!(roles.has_role(REVOKER_ROLE, revoker()));
        start_cheat_block_timestamp(address, 1000 + UPGRADE_DELAY);
        // Only the admin removes, even once the delay has passed.
        start_cheat_caller_address(address, owner());
        match safe.remove_revoker() {
            Ok(_) => panic!("the key writer removed a revoker"),
            Err(e) => assert!(*e.at(0) == 'Caller is missing role'),
        }
        start_cheat_caller_address(address, governance());
        delayed.remove_revoker();
        assert!(!roles.has_role(REVOKER_ROLE, revoker()));
        let (pending, ready_at) = delayed.pending_revoker_removal();
        assert!(pending.is_zero() && ready_at == 0);
        match safe.remove_revoker() {
            Ok(_) => panic!("removed twice from one proposal"),
            Err(e) => assert!(*e.at(0) == 'NO_PENDING_REMOVAL'),
        }
    }

    #[test]
    #[feature("safe_dispatcher")]
    fn only_the_admin_proposes_a_revoker_removal() {
        let address = deploy_with_revoker();
        let safe = IDelayedRevokerRemovalSafeDispatcher { contract_address: address };
        start_cheat_caller_address(address, owner());
        match safe.propose_revoker_removal(revoker()) {
            Ok(_) => panic!("the key writer proposed a revoker removal"),
            Err(e) => assert!(*e.at(0) == 'Caller is missing role'),
        }
        start_cheat_caller_address(address, revoker());
        match safe.propose_revoker_removal(governance()) {
            Ok(_) => panic!("a revoker proposed removing another revoker"),
            Err(e) => assert!(*e.at(0) == 'Caller is missing role'),
        }
    }

    /// A revoker that holds the role while an upgrade is proposed can still cancel that upgrade:
    /// governance cannot finish removing it first.
    #[test]
    #[feature("safe_dispatcher")]
    fn revoker_removal_waits_for_a_pending_upgrade() {
        let address = deploy_with_revoker();
        let delayed = IDelayedRevokerRemovalDispatcher { contract_address: address };
        let safe = IDelayedRevokerRemovalSafeDispatcher { contract_address: address };
        let upgrade = IDelayedUpgradeDispatcher { contract_address: address };
        delayed.propose_revoker_removal(revoker());
        upgrade.propose_upgrade(other_class());
        start_cheat_block_timestamp(address, 1000 + UPGRADE_DELAY);
        match safe.remove_revoker() {
            Ok(_) => panic!("removed a revoker while an upgrade was pending"),
            Err(e) => assert!(*e.at(0) == 'PROPOSAL_PENDING'),
        }
        // The revoker it was meant to silence cancels the upgrade; then the removal goes through.
        start_cheat_caller_address(address, revoker());
        upgrade.cancel_upgrade();
        start_cheat_caller_address(address, governance());
        delayed.remove_revoker();
        assert!(
            !IAccessControlDispatcher { contract_address: address }
                .has_role(REVOKER_ROLE, revoker()),
        );
    }

    #[test]
    #[feature("safe_dispatcher")]
    fn revoker_removal_waits_for_a_pending_key_writer() {
        let address = deploy_with_revoker();
        let delayed = IDelayedRevokerRemovalDispatcher { contract_address: address };
        let safe = IDelayedRevokerRemovalSafeDispatcher { contract_address: address };
        let writer = IDelayedKeyWriterDispatcher { contract_address: address };
        delayed.propose_revoker_removal(revoker());
        writer.propose_key_writer('new_writer'.try_into().unwrap());
        start_cheat_block_timestamp(address, 1000 + UPGRADE_DELAY);
        match safe.remove_revoker() {
            Ok(_) => panic!("removed a revoker while a key writer was pending"),
            Err(e) => assert!(*e.at(0) == 'PROPOSAL_PENDING'),
        }
        start_cheat_caller_address(address, revoker());
        writer.cancel_key_writer();
        start_cheat_caller_address(address, governance());
        delayed.remove_revoker();
        assert!(
            !IAccessControlDispatcher { contract_address: address }
                .has_role(REVOKER_ROLE, revoker()),
        );
    }

    #[test]
    #[feature("safe_dispatcher")]
    fn admin_cancels_a_revoker_removal() {
        let address = deploy_with_revoker();
        let delayed = IDelayedRevokerRemovalDispatcher { contract_address: address };
        let safe = IDelayedRevokerRemovalSafeDispatcher { contract_address: address };
        match safe.cancel_revoker_removal() {
            Ok(_) => panic!("cancelled with nothing pending"),
            Err(e) => assert!(*e.at(0) == 'NO_PENDING_REMOVAL'),
        }
        delayed.propose_revoker_removal(revoker());
        let mut spy = spy_events();
        delayed.cancel_revoker_removal();
        spy
            .assert_emitted(
                @array![
                    (
                        address,
                        JwkRegistry::Event::RevokerRemovalCancelled(
                            JwkRegistry::RevokerRemovalCancelled { account: revoker() },
                        ),
                    ),
                ],
            );
        let (pending, ready_at) = delayed.pending_revoker_removal();
        assert!(pending.is_zero() && ready_at == 0);
        start_cheat_block_timestamp(address, 1000 + UPGRADE_DELAY);
        match safe.remove_revoker() {
            Ok(_) => panic!("removed after the proposal was cancelled"),
            Err(e) => assert!(*e.at(0) == 'NO_PENDING_REMOVAL'),
        }
        assert!(
            IAccessControlDispatcher { contract_address: address }
                .has_role(REVOKER_ROLE, revoker()),
        );
    }

    /// A compromised revoker could otherwise never be removed.
    #[test]
    #[feature("safe_dispatcher")]
    fn a_revoker_cannot_cancel_its_own_removal() {
        let address = deploy_with_revoker();
        let delayed = IDelayedRevokerRemovalDispatcher { contract_address: address };
        let safe = IDelayedRevokerRemovalSafeDispatcher { contract_address: address };
        delayed.propose_revoker_removal(revoker());
        start_cheat_caller_address(address, revoker());
        match safe.cancel_revoker_removal() {
            Ok(_) => panic!("a revoker cancelled its own removal"),
            Err(e) => assert!(*e.at(0) == 'Caller is missing role'),
        }
        start_cheat_caller_address(address, owner());
        match safe.cancel_revoker_removal() {
            Ok(_) => panic!("the key writer cancelled a revoker removal"),
            Err(e) => assert!(*e.at(0) == 'Caller is missing role'),
        }
        start_cheat_caller_address(address, governance());
        start_cheat_block_timestamp(address, 1000 + UPGRADE_DELAY);
        delayed.remove_revoker();
        assert!(
            !IAccessControlDispatcher { contract_address: address }
                .has_role(REVOKER_ROLE, revoker()),
        );
    }

    #[test]
    #[feature("safe_dispatcher")]
    fn a_new_revoker_removal_proposal_restarts_the_delay() {
        let address = deploy_with_revoker();
        let delayed = IDelayedRevokerRemovalDispatcher { contract_address: address };
        delayed.propose_revoker_removal(revoker());
        // Just before the first proposal is ready, another revoker is put in its place.
        start_cheat_block_timestamp(address, 1000 + UPGRADE_DELAY - 1);
        delayed.propose_revoker_removal(governance());
        assert!(delayed.pending_revoker_removal() == (governance(), 1000 + 2 * UPGRADE_DELAY - 1),);
        start_cheat_block_timestamp(address, 1000 + UPGRADE_DELAY);
        match (IDelayedRevokerRemovalSafeDispatcher { contract_address: address })
            .remove_revoker() {
            Ok(_) => panic!("the first proposal's delay was kept for another account"),
            Err(e) => assert!(*e.at(0) == 'REMOVAL_NOT_READY'),
        }
        let roles = IAccessControlDispatcher { contract_address: address };
        assert!(roles.has_role(REVOKER_ROLE, revoker()));
        assert!(roles.has_role(REVOKER_ROLE, governance()));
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
