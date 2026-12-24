//! Guardians and guardian recovery.
//!
//! A guardian is `(kind, pubkey, weight)` of any signer kind the account accepts. Guardians are
//! not owners: they never sign transactions. Their one power is to start a recovery, together,
//! when the summed weight of their approvals reaches the guardian threshold. Seven days later
//! anyone may finalize it, which adds the new owner the way a login does (the oldest key is
//! replaced if the set is full, every session dies). Any owner cancels a pending recovery at any
//! time with an ordinary owner transaction.
//!
//! Each approval is Kamui SNIP-12 typed data over the account, the owner anchor, the guardian set
//! version, a recovery nonce, the new owner's commitment and an expiry, verified through the
//! guardian's kind. A change of owners, guardians or threshold cancels a pending recovery and
//! makes every approval given before it worthless.
//!
//! Guardian changes and the threshold are timelocked (48 hours to add or change the threshold,
//! 24 to remove, 48 for the last one), both shorter than the recovery delay, so the set cannot be
//! reshaped to flip a recovery in flight without the owner seeing it. A removal that leaves less
//! weight than the threshold is refused: the owner lowers the threshold first, or adds the new
//! guardian first.
//!
//! A recovery adds a key. It does not take the lost device's key away, unless the set is full and
//! that key is the oldest: the owner removes it with the new one. It covers lost devices, not a
//! thief who holds an owner key and keeps acting: any owner can cancel, and every owner change ends
//! what waits.
//!
//! Design informed by haycarlitos/shhh-wallet-cairo `src/recovery/` (MIT, see THIRD_PARTY.md),
//! Argent's escape and Braavos's deferred removal: one pending recovery at a time, a minimum
//! interval between initiations, an expiry, and the owner's veto.
pub const MAX_GUARDIANS: u32 = 8;
pub const MAX_GUARDIAN_PUBKEY_FELTS: u32 = 8;
/// Time between a recovery's initiation and the moment it can be finalized.
pub const RECOVERY_DELAY: u64 = 604_800;
/// How long a ready recovery stays finalizable.
pub const FINALIZE_WINDOW: u64 = 604_800;
/// Minimum time between two initiations, against a leaked guardian key spamming them.
pub const MIN_INITIATION_INTERVAL: u64 = 43_200;
/// Longest validity an approval may carry.
pub const MAX_APPROVAL_VALIDITY: u64 = 86_400;

#[derive(Drop, Copy, Serde, PartialEq, Debug, starknet::Store)]
pub struct GuardianRecord {
    pub kind: felt252,
    pub weight: u8,
    pub added_at: u64,
    /// Commitment `poseidon([kind, pubkey...])`; 0 if the slot is empty.
    pub commitment: felt252,
}

#[derive(Drop, Copy, Serde, PartialEq, Debug, starknet::Store)]
pub struct PendingGuardianRecovery {
    pub ready_at: u64,
    pub new_kind: felt252,
    pub new_commitment: felt252,
    pub anchor_at_initiation: felt252,
    pub guardians_version_at_initiation: u32,
    pub active: bool,
}

/// One guardian's approval: which guardian, and its signature in its kind's format.
#[derive(Drop, Serde)]
pub struct GuardianApproval {
    pub guardian_id: u32,
    pub signature: Array<felt252>,
}

#[starknet::interface]
pub trait IGuardians<TContractState> {
    // Guardian set, timelocked. Account only for propose and cancel; execute is open.
    fn propose_add_guardian(
        ref self: TContractState, kind: felt252, pubkey: Array<felt252>, weight: u8,
    ) -> felt252;
    fn execute_add_guardian(
        ref self: TContractState, op_id: felt252, kind: felt252, pubkey: Array<felt252>, weight: u8,
    );
    fn propose_remove_guardian(ref self: TContractState, guardian_id: u32) -> felt252;
    fn execute_remove_guardian(ref self: TContractState, op_id: felt252, guardian_id: u32);
    fn propose_guardian_threshold(ref self: TContractState, threshold: u8) -> felt252;
    fn execute_guardian_threshold(ref self: TContractState, op_id: felt252, threshold: u8);
    fn cancel_guardians_op(ref self: TContractState, op_id: felt252);

    // Recovery.
    /// Anyone, with approvals whose weights reach the threshold. `expires_at` is the expiry every
    /// approval was signed with.
    fn initiate_guardian_recovery(
        ref self: TContractState,
        new_kind: felt252,
        new_pubkey: Array<felt252>,
        expires_at: u64,
        approvals: Array<GuardianApproval>,
    );
    /// Anyone, once the delay has passed and before the window closes.
    fn finalize_guardian_recovery(
        ref self: TContractState, new_kind: felt252, new_pubkey: Array<felt252>,
    );
    /// Account only: the owner's veto.
    fn cancel_guardian_recovery(ref self: TContractState);
    /// Anyone, once a ready recovery has outlived its window.
    fn clear_expired_guardian_recovery(ref self: TContractState);

    // Views.
    fn get_guardian(self: @TContractState, guardian_id: u32) -> (felt252, Array<felt252>, u8);
    fn get_guardian_count(self: @TContractState) -> u32;
    fn get_guardian_threshold(self: @TContractState) -> u8;
    fn get_guardians_version(self: @TContractState) -> u32;
    fn get_recovery_nonce(self: @TContractState) -> u64;
    fn get_pending_guardian_recovery(self: @TContractState) -> PendingGuardianRecovery;
    /// The SNIP-12 hash a guardian signs to approve `(new_kind, new_pubkey)` with `expires_at`,
    /// at the current anchor, version and nonce.
    fn guardian_recovery_hash(
        self: @TContractState, new_kind: felt252, new_pubkey: Array<felt252>, expires_at: u64,
    ) -> felt252;
}

/// Poseidon of the typed data `GuardianRecovery { Account, Anchor, GuardiansVersion,
/// RecoveryNonce, NewOwner, ExpiresAt }` under Kamui's domain, as signed by `signer_account`.
/// The account passes itself as the signer: a passkey or a STARK key signs this hash directly,
/// and a Starknet wallet signs it wrapped in Kamui's `Approval` typed data.
pub fn recovery_approval_hash(
    chain_id: felt252,
    account: felt252,
    signer_account: felt252,
    anchor: felt252,
    guardians_version: u32,
    recovery_nonce: u64,
    new_commitment: felt252,
    expires_at: u64,
) -> felt252 {
    let struct_hash = core::poseidon::poseidon_hash_span(
        array![
            crate::signer::snip12::GUARDIAN_RECOVERY_TYPE_HASH, account, anchor,
            guardians_version.into(), recovery_nonce.into(), new_commitment, expires_at.into(),
        ]
            .span(),
    );
    core::poseidon::poseidon_hash_span(
        array![
            crate::signer::snip12::STARKNET_MESSAGE_PREFIX,
            crate::signer::snip12::domain_hash(chain_id), signer_account, struct_hash,
        ]
            .span(),
    )
}

#[starknet::component]
pub mod GuardiansComponent {
    use OwnersComponent::{InternalTrait as OwnersInternalTrait, ReadTrait as OwnersReadTrait};
    use PendingOpsComponent::InternalTrait as PendingInternalTrait;
    use core::poseidon::poseidon_hash_span;
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess,
        StoragePointerWriteAccess,
    };
    use starknet::{get_block_timestamp, get_contract_address, get_tx_info};
    use crate::owners::{MAX_PUBKEY_FELTS, OwnersComponent};
    use crate::pending_ops::{PendingOpsComponent, TIMELOCK_ADD, TIMELOCK_REMOVE};
    use crate::signer::interface::owner_commitment;
    use super::{
        FINALIZE_WINDOW, GuardianApproval, GuardianRecord, IGuardians, MAX_APPROVAL_VALIDITY,
        MAX_GUARDIANS, MAX_GUARDIAN_PUBKEY_FELTS, MIN_INITIATION_INTERVAL, PendingGuardianRecovery,
        RECOVERY_DELAY, recovery_approval_hash,
    };

    pub const OP_ADD_GUARDIAN: felt252 = 'ADD_GUARDIAN';
    pub const OP_REMOVE_GUARDIAN: felt252 = 'REMOVE_GUARDIAN';
    pub const OP_GUARDIAN_THRESHOLD: felt252 = 'GUARDIAN_THRESHOLD';

    #[storage]
    pub struct Storage {
        pub Guardians_records: Map<u32, GuardianRecord>,
        pub Guardians_pubkey_len: Map<u32, u32>,
        pub Guardians_pubkey: Map<(u32, u32), felt252>,
        pub Guardians_count: u32,
        /// Summed weight needed to start a recovery. 0 while there are no guardians.
        pub Guardians_threshold: u8,
        /// Bumped on every change of the set or the threshold.
        pub Guardians_version: u32,
        /// Bumped on every initiation, cancellation, finalization and clearing.
        pub Guardians_recovery_nonce: u64,
        pub Guardians_last_initiated_at: u64,
        /// When the threshold last changed. A threshold proposal made before is dead, or it could
        /// undo the change with no notice.
        pub Guardians_threshold_changed_at: u64,
        /// Commitment -> when that guardian was last removed. An add proposal made before is dead.
        pub Guardians_removed_at: Map<felt252, u64>,
        pub Guardians_pending: PendingGuardianRecovery,
    }

    #[event]
    #[derive(Drop, Debug, PartialEq, starknet::Event)]
    pub enum Event {
        GuardianAdded: GuardianAdded,
        GuardianRemoved: GuardianRemoved,
        GuardianThresholdChanged: GuardianThresholdChanged,
        GuardianRecoveryInitiated: GuardianRecoveryInitiated,
        GuardianRecoveryFinalized: GuardianRecoveryFinalized,
        GuardianRecoveryCancelled: GuardianRecoveryCancelled,
    }

    #[derive(Drop, Debug, PartialEq, starknet::Event)]
    pub struct GuardianAdded {
        #[key]
        pub guardian_id: u32,
        pub kind: felt252,
        pub commitment: felt252,
        pub weight: u8,
    }

    #[derive(Drop, Debug, PartialEq, starknet::Event)]
    pub struct GuardianRemoved {
        #[key]
        pub guardian_id: u32,
        pub commitment: felt252,
    }

    #[derive(Drop, Debug, PartialEq, starknet::Event)]
    pub struct GuardianThresholdChanged {
        pub threshold: u8,
    }

    #[derive(Drop, Debug, PartialEq, starknet::Event)]
    pub struct GuardianRecoveryInitiated {
        pub new_kind: felt252,
        pub new_commitment: felt252,
        pub ready_at: u64,
    }

    #[derive(Drop, Debug, PartialEq, starknet::Event)]
    pub struct GuardianRecoveryFinalized {
        pub new_commitment: felt252,
    }

    #[derive(Drop, Debug, PartialEq, starknet::Event)]
    pub struct GuardianRecoveryCancelled {
        /// `'owner'`, `'owners_changed'`, `'guardians_changed'` or `'expired'`.
        pub reason: felt252,
    }

    pub mod Errors {
        pub const FULL: felt252 = 'Guardians: full';
        pub const UNKNOWN: felt252 = 'Guardians: unknown guardian';
        pub const DUPLICATE: felt252 = 'Guardians: already a guardian';
        pub const IS_OWNER: felt252 = 'Guardians: is an owner';
        pub const ZERO_WEIGHT: felt252 = 'Guardians: zero weight';
        pub const THRESHOLD_ZERO: felt252 = 'Guardians: threshold zero';
        pub const OLD_PROPOSAL: felt252 = 'Guardians: older than a change';
        pub const LAST_GUARDIAN: felt252 = 'Guardians: last one waits 48h';
        pub const THRESHOLD_TOO_HIGH: felt252 = 'Guardians: threshold too high';
        pub const BELOW_THRESHOLD: felt252 = 'Guardians: below threshold';
        pub const NO_GUARDIANS: felt252 = 'Guardians: no guardians';
        pub const BAD_APPROVAL: felt252 = 'Guardians: bad approval';
        pub const DUPLICATE_APPROVAL: felt252 = 'Guardians: duplicate approval';
        pub const APPROVAL_EXPIRED: felt252 = 'Guardians: approval expired';
        pub const APPROVAL_TOO_LONG: felt252 = 'Guardians: expiry too far';
        pub const PENDING: felt252 = 'Guardians: recovery pending';
        pub const NO_PENDING: felt252 = 'Guardians: no recovery';
        pub const TOO_SOON: felt252 = 'Guardians: too soon';
        pub const NOT_READY: felt252 = 'Guardians: not ready';
        pub const WINDOW_CLOSED: felt252 = 'Guardians: window closed';
        pub const NOT_EXPIRED: felt252 = 'Guardians: not expired';
        pub const STATE_CHANGED: felt252 = 'Guardians: state changed';
        pub const WRONG_OWNER: felt252 = 'Guardians: wrong new owner';
        pub const INVALID_PUBKEY: felt252 = 'Guardians: invalid pubkey';
        pub const UNKNOWN_KIND: felt252 = 'Guardians: unknown kind';
        pub const NEW_OWNER_TAKEN: felt252 = 'Guardians: new owner taken';
        pub const INVALID_NEW_KEY: felt252 = 'Guardians: invalid new key';
    }

    #[embeddable_as(GuardiansImpl)]
    impl Guardians<
        TContractState,
        +HasComponent<TContractState>,
        impl Owners: OwnersComponent::HasComponent<TContractState>,
        impl Pending: PendingOpsComponent::HasComponent<TContractState>,
        +OwnersComponent::OwnersHooksTrait<TContractState>,
        +Drop<TContractState>,
    > of IGuardians<ComponentState<TContractState>> {
        fn propose_add_guardian(
            ref self: ComponentState<TContractState>,
            kind: felt252,
            pubkey: Array<felt252>,
            weight: u8,
        ) -> felt252 {
            self.assert_only_self();
            assert(weight > 0, Errors::ZERO_WEIGHT);
            assert(
                pubkey.len() > 0 && pubkey.len() <= MAX_GUARDIAN_PUBKEY_FELTS,
                Errors::INVALID_PUBKEY,
            );
            let owners = get_dep_component!(@self, Owners);
            assert(owners.is_supported_kind(kind), Errors::UNKNOWN_KIND);
            assert(owners.validate_kind_pubkey(kind, pubkey.span()), Errors::INVALID_PUBKEY);
            let commitment = owner_commitment(kind, pubkey.span());
            assert(!owners.is_owner_key(owners.key_of(kind, pubkey.span())), Errors::IS_OWNER);
            assert(self.find_guardian(commitment) == MAX_GUARDIANS, Errors::DUPLICATE);
            assert(self.Guardians_count.read() < MAX_GUARDIANS, Errors::FULL);
            let mut pending = get_dep_component_mut!(ref self, Pending);
            let payload = add_payload(kind, pubkey.span(), weight);
            pending
                .drop_older(OP_ADD_GUARDIAN, payload, self.Guardians_removed_at.read(commitment));
            pending.propose(OP_ADD_GUARDIAN, payload, TIMELOCK_ADD)
        }

        fn execute_add_guardian(
            ref self: ComponentState<TContractState>,
            op_id: felt252,
            kind: felt252,
            pubkey: Array<felt252>,
            weight: u8,
        ) {
            let mut pending = get_dep_component_mut!(ref self, Pending);
            pending.execute(op_id, OP_ADD_GUARDIAN, add_payload(kind, pubkey.span(), weight));
            // Re-checked at execution: the world may have changed during the timelock.
            let owners = get_dep_component!(@self, Owners);
            assert(owners.is_supported_kind(kind), Errors::UNKNOWN_KIND);
            assert(owners.validate_kind_pubkey(kind, pubkey.span()), Errors::INVALID_PUBKEY);
            let commitment = owner_commitment(kind, pubkey.span());
            assert(!owners.is_owner_key(owners.key_of(kind, pubkey.span())), Errors::IS_OWNER);
            assert(self.find_guardian(commitment) == MAX_GUARDIANS, Errors::DUPLICATE);
            assert(
                pending.read_op(op_id).proposed_at >= self.Guardians_removed_at.read(commitment),
                Errors::OLD_PROPOSAL,
            );
            let mut slot = MAX_GUARDIANS;
            for i in 0..MAX_GUARDIANS {
                if self.Guardians_records.read(i).commitment == 0 {
                    slot = i;
                    break;
                }
            }
            assert(slot != MAX_GUARDIANS, Errors::FULL);
            self
                .Guardians_records
                .write(
                    slot,
                    GuardianRecord { kind, weight, added_at: get_block_timestamp(), commitment },
                );
            self.Guardians_pubkey_len.write(slot, pubkey.len());
            let mut i: u32 = 0;
            for felt in pubkey.span() {
                self.Guardians_pubkey.write((slot, i), *felt);
                i += 1;
            }
            self.Guardians_count.write(self.Guardians_count.read() + 1);
            // The first guardian sets a threshold of its own weight, so recovery is possible
            // without a second proposal. Later changes go through the threshold op.
            if self.Guardians_threshold.read() == 0 {
                self.set_threshold(weight);
            }
            self.emit(GuardianAdded { guardian_id: slot, kind, commitment, weight });
            self._guardians_changed();
        }

        fn propose_remove_guardian(
            ref self: ComponentState<TContractState>, guardian_id: u32,
        ) -> felt252 {
            self.assert_only_self();
            let record = self.record(guardian_id);
            let mut pending = get_dep_component_mut!(ref self, Pending);
            // The last guardian takes the threshold along, so it waits as long as a threshold
            // change.
            let delay = if self.Guardians_count.read() == 1 {
                TIMELOCK_ADD
            } else {
                TIMELOCK_REMOVE
            };
            pending
                .propose(OP_REMOVE_GUARDIAN, remove_payload(guardian_id, record.commitment), delay)
        }

        fn execute_remove_guardian(
            ref self: ComponentState<TContractState>, op_id: felt252, guardian_id: u32,
        ) {
            let record = self.record(guardian_id);
            let mut pending = get_dep_component_mut!(ref self, Pending);
            pending
                .execute(op_id, OP_REMOVE_GUARDIAN, remove_payload(guardian_id, record.commitment));
            self
                .Guardians_records
                .write(
                    guardian_id, GuardianRecord { kind: 0, weight: 0, added_at: 0, commitment: 0 },
                );
            self.Guardians_pubkey_len.write(guardian_id, 0);
            self.Guardians_removed_at.write(record.commitment, get_block_timestamp());
            let count = self.Guardians_count.read() - 1;
            self.Guardians_count.write(count);
            // The threshold must stay reachable, and only a threshold change lowers it, with its
            // own longer delay. With no guardians left there is no threshold.
            let total = self.total_weight();
            if count == 0 {
                // It may have become the last one after the proposal.
                assert(
                    get_block_timestamp() >= pending.read_op(op_id).proposed_at + TIMELOCK_ADD,
                    Errors::LAST_GUARDIAN,
                );
                self.set_threshold(0);
            } else {
                assert(self.Guardians_threshold.read() <= total, Errors::THRESHOLD_TOO_HIGH);
            }
            self.emit(GuardianRemoved { guardian_id, commitment: record.commitment });
            self._guardians_changed();
        }

        fn propose_guardian_threshold(
            ref self: ComponentState<TContractState>, threshold: u8,
        ) -> felt252 {
            self.assert_only_self();
            assert(threshold > 0, Errors::THRESHOLD_ZERO);
            assert(threshold <= self.total_weight(), Errors::THRESHOLD_TOO_HIGH);
            let mut pending = get_dep_component_mut!(ref self, Pending);
            let payload = threshold_payload(threshold);
            pending
                .drop_older(
                    OP_GUARDIAN_THRESHOLD, payload, self.Guardians_threshold_changed_at.read(),
                );
            pending.propose(OP_GUARDIAN_THRESHOLD, payload, TIMELOCK_ADD)
        }

        fn execute_guardian_threshold(
            ref self: ComponentState<TContractState>, op_id: felt252, threshold: u8,
        ) {
            let mut pending = get_dep_component_mut!(ref self, Pending);
            pending.execute(op_id, OP_GUARDIAN_THRESHOLD, threshold_payload(threshold));
            assert(
                pending.read_op(op_id).proposed_at >= self.Guardians_threshold_changed_at.read(),
                Errors::OLD_PROPOSAL,
            );
            assert(threshold > 0, Errors::THRESHOLD_ZERO);
            assert(threshold <= self.total_weight(), Errors::THRESHOLD_TOO_HIGH);
            self.set_threshold(threshold);
            self._guardians_changed();
        }

        fn cancel_guardians_op(ref self: ComponentState<TContractState>, op_id: felt252) {
            self.assert_only_self();
            let mut pending = get_dep_component_mut!(ref self, Pending);
            let op = pending.read_op(op_id);
            assert(
                op.kind == OP_ADD_GUARDIAN
                    || op.kind == OP_REMOVE_GUARDIAN
                    || op.kind == OP_GUARDIAN_THRESHOLD,
                Errors::UNKNOWN,
            );
            pending.cancel(op_id);
        }

        fn initiate_guardian_recovery(
            ref self: ComponentState<TContractState>,
            new_kind: felt252,
            new_pubkey: Array<felt252>,
            expires_at: u64,
            approvals: Array<GuardianApproval>,
        ) {
            let now = get_block_timestamp();
            assert(!self.Guardians_pending.read().active, Errors::PENDING);
            assert(self.Guardians_count.read() > 0, Errors::NO_GUARDIANS);
            let threshold = self.Guardians_threshold.read();
            assert(threshold > 0, Errors::THRESHOLD_ZERO);
            let last = self.Guardians_last_initiated_at.read();
            assert(last == 0 || now >= last + MIN_INITIATION_INTERVAL, Errors::TOO_SOON);
            assert(expires_at > now, Errors::APPROVAL_EXPIRED);
            assert(expires_at <= now + MAX_APPROVAL_VALIDITY, Errors::APPROVAL_TOO_LONG);

            // The new owner must be a well-formed key of an accepted kind, and not already an
            // owner or a guardian. The owner set stores at most `MAX_PUBKEY_FELTS` felts, so a
            // longer key is refused here rather than at finalization, seven days later.
            let owners = get_dep_component!(@self, Owners);
            assert(owners.is_supported_kind(new_kind), Errors::UNKNOWN_KIND);
            assert(
                new_pubkey.len() > 0 && new_pubkey.len() <= MAX_PUBKEY_FELTS,
                Errors::INVALID_NEW_KEY,
            );
            assert(
                owners.validate_kind_pubkey(new_kind, new_pubkey.span()), Errors::INVALID_PUBKEY,
            );
            let new_commitment = owner_commitment(new_kind, new_pubkey.span());
            let new_key = owners.key_of(new_kind, new_pubkey.span());
            assert(!owners.is_owner_key(new_key), Errors::NEW_OWNER_TAKEN);
            assert(self.find_guardian(new_commitment) == MAX_GUARDIANS, Errors::NEW_OWNER_TAKEN);

            // Approvals: distinct, live guardians, each signature valid for its kind, weights
            // summed against the threshold.
            let anchor = owners.anchor();
            let version = self.Guardians_version.read();
            let nonce = self.Guardians_recovery_nonce.read();
            let account: felt252 = get_contract_address().into();
            let chain_id = get_tx_info().unbox().chain_id;
            let mut seen: Array<u32> = array![];
            let mut weight: u32 = 0;
            for approval in approvals.span() {
                let id = *approval.guardian_id;
                let record = self.record(id);
                for s in seen.span() {
                    assert(*s != id, Errors::DUPLICATE_APPROVAL);
                }
                seen.append(id);
                let pubkey = self.read_pubkey(id);
                // Every guardian approves the same hash, computed under the Kamui account. A
                // Starknet wallet guardian signs it wrapped in Kamui's `Approval` typed data,
                // which is what its verifier class checks; a passkey or a STARK key signs it
                // directly.
                let hash = recovery_approval_hash(
                    chain_id, account, account, anchor, version, nonce, new_commitment, expires_at,
                );
                assert(
                    owners.verify_kind(record.kind, pubkey.span(), hash, approval.signature.span()),
                    Errors::BAD_APPROVAL,
                );
                weight += record.weight.into();
            }
            assert(weight >= threshold.into(), Errors::BELOW_THRESHOLD);

            let ready_at = now + RECOVERY_DELAY;
            self
                .Guardians_pending
                .write(
                    PendingGuardianRecovery {
                        ready_at,
                        new_kind,
                        new_commitment,
                        anchor_at_initiation: anchor,
                        guardians_version_at_initiation: version,
                        active: true,
                    },
                );
            self.Guardians_last_initiated_at.write(now);
            self.Guardians_recovery_nonce.write(nonce + 1);
            self.emit(GuardianRecoveryInitiated { new_kind, new_commitment, ready_at });
        }

        fn finalize_guardian_recovery(
            ref self: ComponentState<TContractState>, new_kind: felt252, new_pubkey: Array<felt252>,
        ) {
            let pending = self.Guardians_pending.read();
            assert(pending.active, Errors::NO_PENDING);
            let now = get_block_timestamp();
            assert(now >= pending.ready_at, Errors::NOT_READY);
            assert(now <= pending.ready_at + FINALIZE_WINDOW, Errors::WINDOW_CLOSED);
            assert(
                pending.new_kind == new_kind
                    && pending.new_commitment == owner_commitment(new_kind, new_pubkey.span()),
                Errors::WRONG_OWNER,
            );
            let mut owners = get_dep_component_mut!(ref self, Owners);
            assert(owners.anchor() == pending.anchor_at_initiation, Errors::STATE_CHANGED);
            assert(
                self.Guardians_version.read() == pending.guardians_version_at_initiation,
                Errors::STATE_CHANGED,
            );
            self._clear_pending();
            self.Guardians_recovery_nonce.write(self.Guardians_recovery_nonce.read() + 1);
            self.emit(GuardianRecoveryFinalized { new_commitment: pending.new_commitment });
            // Validates the key again, replaces the oldest owner if the set is full, bumps the
            // anchor and fires the hook: sessions die, pending override and this recovery's
            // approvals are worthless from here.
            owners.add_recovered_owner_of_kind(new_kind, new_pubkey.span());
        }

        fn cancel_guardian_recovery(ref self: ComponentState<TContractState>) {
            self.assert_only_self();
            assert(self.Guardians_pending.read().active, Errors::NO_PENDING);
            self._cancel('owner');
        }

        fn clear_expired_guardian_recovery(ref self: ComponentState<TContractState>) {
            let pending = self.Guardians_pending.read();
            assert(pending.active, Errors::NO_PENDING);
            assert(get_block_timestamp() > pending.ready_at + FINALIZE_WINDOW, Errors::NOT_EXPIRED);
            self._cancel('expired');
        }

        fn get_guardian(
            self: @ComponentState<TContractState>, guardian_id: u32,
        ) -> (felt252, Array<felt252>, u8) {
            if guardian_id >= MAX_GUARDIANS {
                return (0, array![], 0);
            }
            let record = self.Guardians_records.read(guardian_id);
            if record.commitment == 0 {
                return (0, array![], 0);
            }
            (record.kind, self.read_pubkey(guardian_id), record.weight)
        }

        fn get_guardian_count(self: @ComponentState<TContractState>) -> u32 {
            self.Guardians_count.read()
        }

        fn get_guardian_threshold(self: @ComponentState<TContractState>) -> u8 {
            self.Guardians_threshold.read()
        }

        fn get_guardians_version(self: @ComponentState<TContractState>) -> u32 {
            self.Guardians_version.read()
        }

        fn get_recovery_nonce(self: @ComponentState<TContractState>) -> u64 {
            self.Guardians_recovery_nonce.read()
        }

        fn get_pending_guardian_recovery(
            self: @ComponentState<TContractState>,
        ) -> PendingGuardianRecovery {
            self.Guardians_pending.read()
        }

        fn guardian_recovery_hash(
            self: @ComponentState<TContractState>,
            new_kind: felt252,
            new_pubkey: Array<felt252>,
            expires_at: u64,
        ) -> felt252 {
            let owners = get_dep_component!(self, Owners);
            let account: felt252 = get_contract_address().into();
            recovery_approval_hash(
                get_tx_info().unbox().chain_id,
                account,
                account,
                owners.anchor(),
                self.Guardians_version.read(),
                self.Guardians_recovery_nonce.read(),
                owner_commitment(new_kind, new_pubkey.span()),
                expires_at,
            )
        }
    }

    #[generate_trait]
    pub impl InternalImpl<
        TContractState,
        +HasComponent<TContractState>,
        impl Owners: OwnersComponent::HasComponent<TContractState>,
        +Drop<TContractState>,
    > of InternalTrait<TContractState> {
        /// The owner set changed: a pending recovery was approved against the old one.
        fn on_owners_changed(ref self: ComponentState<TContractState>) {
            if self.Guardians_pending.read().active {
                self._cancel('owners_changed');
            }
        }

        fn assert_only_self(self: @ComponentState<TContractState>) {
            let owners = get_dep_component!(self, Owners);
            owners.assert_only_self();
        }

        fn record(self: @ComponentState<TContractState>, guardian_id: u32) -> GuardianRecord {
            assert(guardian_id < MAX_GUARDIANS, Errors::UNKNOWN);
            let record = self.Guardians_records.read(guardian_id);
            assert(record.commitment != 0, Errors::UNKNOWN);
            record
        }

        fn read_pubkey(self: @ComponentState<TContractState>, guardian_id: u32) -> Array<felt252> {
            let len = self.Guardians_pubkey_len.read(guardian_id);
            let mut pubkey = array![];
            for i in 0..len {
                pubkey.append(self.Guardians_pubkey.read((guardian_id, i)));
            }
            pubkey
        }

        /// Whether a guardian with `commitment` exists.
        fn is_guardian(self: @ComponentState<TContractState>, commitment: felt252) -> bool {
            commitment != 0 && self.find_guardian(commitment) != MAX_GUARDIANS
        }

        /// Slot of the guardian with `commitment`, or `MAX_GUARDIANS`.
        fn find_guardian(self: @ComponentState<TContractState>, commitment: felt252) -> u32 {
            let mut found = MAX_GUARDIANS;
            for i in 0..MAX_GUARDIANS {
                if self.Guardians_records.read(i).commitment == commitment {
                    found = i;
                    break;
                }
            }
            found
        }

        fn set_threshold(ref self: ComponentState<TContractState>, threshold: u8) {
            self.Guardians_threshold.write(threshold);
            self.Guardians_threshold_changed_at.write(get_block_timestamp());
            self.emit(GuardianThresholdChanged { threshold });
        }

        fn total_weight(self: @ComponentState<TContractState>) -> u8 {
            let mut total: u32 = 0;
            for i in 0..MAX_GUARDIANS {
                total += self.Guardians_records.read(i).weight.into();
            }
            if total > 255 {
                255
            } else {
                total.try_into().unwrap()
            }
        }

        fn _guardians_changed(ref self: ComponentState<TContractState>) {
            self.Guardians_version.write(self.Guardians_version.read() + 1);
            if self.Guardians_pending.read().active {
                self._cancel('guardians_changed');
            }
        }

        fn _cancel(ref self: ComponentState<TContractState>, reason: felt252) {
            self._clear_pending();
            self.Guardians_recovery_nonce.write(self.Guardians_recovery_nonce.read() + 1);
            self.emit(GuardianRecoveryCancelled { reason });
        }

        fn _clear_pending(ref self: ComponentState<TContractState>) {
            self
                .Guardians_pending
                .write(
                    PendingGuardianRecovery {
                        ready_at: 0,
                        new_kind: 0,
                        new_commitment: 0,
                        anchor_at_initiation: 0,
                        guardians_version_at_initiation: 0,
                        active: false,
                    },
                );
        }
    }

    fn add_payload(kind: felt252, pubkey: Span<felt252>, weight: u8) -> felt252 {
        poseidon_hash_span(array!['add', owner_commitment(kind, pubkey), weight.into()].span())
    }

    fn remove_payload(guardian_id: u32, commitment: felt252) -> felt252 {
        poseidon_hash_span(array!['remove', guardian_id.into(), commitment].span())
    }

    fn threshold_payload(threshold: u8) -> felt252 {
        poseidon_hash_span(array!['threshold', threshold.into()].span())
    }
}
