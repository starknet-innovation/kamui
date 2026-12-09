//! Owner set for Kamui accounts (plan decision D4): one key per device, at most `MAX_OWNERS`.
//!
//! - An owner is `(kind, pubkey)`. The kinds the class ships with are a STARK key (a device key
//!   or a login), a WebAuthn P-256 passkey verified on chain, and a Starknet wallet (Bramble,
//!   Braavos, Ready) approving through `wallet_signTypedData`. Signatures of every kind but
//!   STARK are checked by a verifier class the account `library_call`s; the classes allowed are
//!   listed in a registry seeded at deployment.
//! - Any owner signs for the account. A STARK owner signs `[r, s]`, as for a single-key account;
//!   it is checked against each STARK owner in turn. Any owner, of any kind, signs the tagged
//!   envelope `[OWNER_ENVELOPE_TAG, slot, kind, payload...]`.
//! - A recovery adds the new device's key. If the set is full it replaces the oldest key, so a
//!   user who lost every device can always get back in.
//! - An owner can add a key (which must prove it exists by signing) and remove one, but never
//!   the last one.
//! - `anchor` changes on every change of the set. Recovery proofs and new-owner signatures are
//!   bound to it, so neither can be replayed after the set has changed.
//! - The embedding account is told about every change through `OwnersHooksTrait`.
//! - A library call runs the verifier class as the account: it can read and write any storage
//!   slot, call out as the account and replace the account's class. Nothing inside the account
//!   contains a malicious class; `Owners_inside_verifier` only keeps an honest class from calling
//!   back into account-only functions by mistake, since a class can clear the flag. The control
//!   is who may run a class: a kind's class is chosen by the owner through a 48-hour proposal,
//!   and `execute_verifier_class` is account-only, so unregistered code never runs on a
//!   stranger's call.

use core::hash::{HashStateExTrait, HashStateTrait};
use starknet::ClassHash;

/// Maximum number of owner keys. Bounds the cost of checking an owner signature.
pub const MAX_OWNERS: u32 = 5;
/// Longest public key of any kind, in felts (a P-256 point is 4).
pub const MAX_PUBKEY_FELTS: u32 = 8;
/// First felt of an owner envelope. Never a valid `r` of a `[r, s]` signature in practice, and
/// checked before any length test, so no other signature shape is routed here by accident.
pub const OWNER_ENVELOPE_TAG: felt252 = 'KAMUI_SIGNER_V1';
/// `[tag, slot, kind]` plus at least a two-felt payload.
pub const OWNER_ENVELOPE_MIN_LEN: u32 = 5;
/// A passkey assertion with a 512-byte clientDataJSON fits in about 30 felts.
pub const OWNER_ENVELOPE_MAX_LEN: u32 = 128;

#[starknet::interface]
pub trait IOwners<TContractState> {
    /// The owner keys, oldest first: the key of a STARK owner, the commitment
    /// `poseidon([kind, pubkey...])` of any other.
    fn get_owners(self: @TContractState) -> Array<felt252>;
    fn is_owner(self: @TContractState, key: felt252) -> bool;
    /// A value that changes every time the owner set changes. 0 while there is no owner.
    fn get_owners_anchor(self: @TContractState) -> felt252;
    /// Adds a STARK owner key. Account only. `signature` is the new key's signature over
    /// `new_owner_message_hash(account, anchor)`. Panics if the set is full.
    fn add_owner(ref self: TContractState, new_owner: felt252, signature: Span<felt252>);
    /// Removes an owner by key or commitment. Account only. The last owner cannot be removed.
    fn remove_owner(ref self: TContractState, owner: felt252);
}

#[starknet::interface]
pub trait IOwnerKinds<TContractState> {
    /// Adds an owner of any registered kind. Account only. `acceptance` is the new key's
    /// signature, in its kind's format, over `new_owner_message_hash(account, anchor)`.
    fn add_owner_of_kind(
        ref self: TContractState, kind: felt252, pubkey: Array<felt252>, acceptance: Array<felt252>,
    );
    /// `(kind, pubkey)` of the owner in `slot`; `(0, [])` if the slot is empty.
    fn get_owner_at(self: @TContractState, slot: u32) -> (felt252, Array<felt252>);
    /// The verifier class registered for `kind`, or 0.
    fn get_verifier_class(self: @TContractState, kind: felt252) -> ClassHash;
}

/// The timelocked registry of verifier classes. Adding a class takes 48 hours, removing one 24.
#[starknet::interface]
pub trait IVerifierRegistry<TContractState> {
    /// Account only. `kind` must have no class yet and `class_hash` must be non-zero.
    fn propose_verifier_class(
        ref self: TContractState, kind: felt252, class_hash: ClassHash,
    ) -> felt252;
    /// Account only, after the timelock. The class must answer `kind()` with `kind`: that proves
    /// it is declared on this chain and is a verifier of that kind. The probe runs the class as
    /// the account, which is why a stranger may not trigger it.
    fn execute_verifier_class(
        ref self: TContractState, op_id: felt252, kind: felt252, class_hash: ClassHash,
    );
    /// Account only. Refused for `STARK` and for any kind an owner or a guardian still uses.
    fn propose_remove_verifier_class(ref self: TContractState, kind: felt252) -> felt252;
    /// Account only, after the timelock.
    fn execute_remove_verifier_class(ref self: TContractState, op_id: felt252, kind: felt252);
    /// Account only.
    fn cancel_registry_op(ref self: TContractState, op_id: felt252);
}

/// What a key signs to become an owner: OpenZeppelin's `accept_ownership` message, with the
/// owner set anchor where OpenZeppelin puts the current owner.
pub fn new_owner_message_hash(account: starknet::ContractAddress, anchor: felt252) -> felt252 {
    core::poseidon::PoseidonTrait::new()
        .update_with('StarkNet Message')
        .update_with('accept_ownership')
        .update_with(account)
        .update_with(anchor)
        .finalize()
}

#[starknet::component]
pub mod OwnersComponent {
    use PendingOpsComponent::InternalTrait as PendingInternalTrait;
    use core::num::traits::Zero;
    use core::poseidon::poseidon_hash_span;
    use openzeppelin_account::utils::is_valid_stark_signature;
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess,
        StoragePointerWriteAccess,
    };
    use starknet::{ClassHash, get_caller_address, get_contract_address};
    use crate::pending_ops::{PendingOpsComponent, TIMELOCK_ADD, TIMELOCK_REMOVE};
    use crate::signer::classes::{
        STARK_SNIP12_VERIFIER_CLASS, STARK_VERIFIER_CLASS, WEBAUTHN_P256_VERIFIER_CLASS,
    };
    use crate::signer::interface::{
        ISignerSafeDispatcherTrait, ISignerSafeLibraryDispatcher, KIND_STARK, KIND_STARK_SNIP12,
        KIND_WEBAUTHN_P256, owner_commitment,
    };
    use super::{
        IOwnerKinds, IOwners, IVerifierRegistry, MAX_OWNERS, MAX_PUBKEY_FELTS,
        OWNER_ENVELOPE_MAX_LEN, OWNER_ENVELOPE_MIN_LEN, OWNER_ENVELOPE_TAG, new_owner_message_hash,
    };

    pub const OP_ADD_VERIFIER: felt252 = 'ADD_VERIFIER';
    pub const OP_REMOVE_VERIFIER: felt252 = 'REMOVE_VERIFIER';

    #[storage]
    pub struct Storage {
        /// slot -> owner key (STARK) or commitment (other kinds), 0 if the slot is empty.
        pub Owners_keys: Map<u32, felt252>,
        /// slot -> value of `Owners_counter` when the key was added, for "oldest".
        pub Owners_added_at: Map<u32, u64>,
        /// Number of changes made to the set so far.
        pub Owners_counter: u64,
        pub Owners_anchor: felt252,
        /// slot -> kind tag, 0 if the slot is empty.
        pub Owners_kind: Map<u32, felt252>,
        /// slot -> number of pubkey felts.
        pub Owners_pubkey_len: Map<u32, u32>,
        /// (slot, index) -> pubkey felt.
        pub Owners_pubkey: Map<(u32, u32), felt252>,
        /// kind -> verifier class, 0 if the kind is not accepted.
        pub Owners_verifier: Map<felt252, ClassHash>,
        /// True while a verifier class runs. Every account-only function refuses then.
        pub Owners_inside_verifier: bool,
    }

    #[event]
    #[derive(Drop, Debug, PartialEq, starknet::Event)]
    pub enum Event {
        OwnerAdded: OwnerAdded,
        OwnerRemoved: OwnerRemoved,
        OwnerKind: OwnerKind,
        VerifierClassSet: VerifierClassSet,
        VerifierClassRemoved: VerifierClassRemoved,
    }

    #[derive(Drop, Debug, PartialEq, starknet::Event)]
    pub struct VerifierClassRemoved {
        #[key]
        pub kind: felt252,
    }

    #[derive(Drop, Debug, PartialEq, starknet::Event)]
    pub struct OwnerAdded {
        #[key]
        pub owner: felt252,
    }

    #[derive(Drop, Debug, PartialEq, starknet::Event)]
    pub struct OwnerRemoved {
        #[key]
        pub owner: felt252,
    }

    /// Emitted with `OwnerAdded`: which kind the new owner is and where it sits.
    #[derive(Drop, Debug, PartialEq, starknet::Event)]
    pub struct OwnerKind {
        #[key]
        pub owner: felt252,
        pub kind: felt252,
        pub slot: u32,
    }

    #[derive(Drop, Debug, PartialEq, starknet::Event)]
    pub struct VerifierClassSet {
        #[key]
        pub kind: felt252,
        pub class_hash: ClassHash,
    }

    pub mod Errors {
        pub const UNAUTHORIZED: felt252 = 'Account: unauthorized';
        pub const REENTRANT: felt252 = 'Account: inside verifier';
        pub const ZERO_KEY: felt252 = 'Owners: zero key';
        pub const ALREADY_OWNER: felt252 = 'Owners: already an owner';
        pub const NOT_OWNER: felt252 = 'Owners: not an owner';
        pub const FULL: felt252 = 'Owners: full';
        pub const LAST_OWNER: felt252 = 'Owners: last owner';
        pub const INVALID_SIGNATURE: felt252 = 'Owners: invalid signature';
        pub const UNKNOWN_KIND: felt252 = 'Owners: unknown kind';
        pub const INVALID_PUBKEY: felt252 = 'Owners: invalid pubkey';
        pub const PUBKEY_TOO_LONG: felt252 = 'Owners: pubkey too long';
        pub const KIND_HAS_CLASS: felt252 = 'Owners: kind has a class';
        pub const KIND_IN_USE: felt252 = 'Owners: kind in use';
        pub const NOT_A_VERIFIER: felt252 = 'Owners: not a verifier';
        pub const STARK_IS_FIXED: felt252 = 'Owners: STARK is fixed';
        pub const ZERO_CLASS: felt252 = 'Owners: zero class';
        pub const UNKNOWN_OP: felt252 = 'Owners: unknown op';
        pub const IS_GUARDIAN: felt252 = 'Owners: is a guardian';
    }

    /// What the embedding account tells the owner set.
    pub trait OwnersHooksTrait<TContractState> {
        /// Called after every change of the owner set: a key added, removed or replaced.
        fn after_owners_changed(ref self: ComponentState<TContractState>);
        /// Whether anything outside the owner set (a guardian) still uses `kind`, so its verifier
        /// class cannot be removed.
        fn kind_in_use_elsewhere(self: @ComponentState<TContractState>, kind: felt252) -> bool;
        /// Whether `(kind, pubkey)` is taken by something outside the owner set (a guardian), so
        /// it cannot become an owner through any path.
        fn owner_reserved_elsewhere(
            self: @ComponentState<TContractState>, kind: felt252, pubkey: Span<felt252>,
        ) -> bool;
    }

    #[embeddable_as(OwnersImpl)]
    impl Owners<
        TContractState,
        +HasComponent<TContractState>,
        +OwnersHooksTrait<TContractState>,
        +Drop<TContractState>,
    > of IOwners<ComponentState<TContractState>> {
        fn get_owners(self: @ComponentState<TContractState>) -> Array<felt252> {
            // Oldest first: repeatedly take the smallest `added_at` above the last one taken.
            let mut owners = array![];
            let mut last: u64 = 0;
            loop {
                let mut best_slot = MAX_OWNERS;
                let mut best_at: u64 = 0;
                for slot in 0..MAX_OWNERS {
                    if self.Owners_keys.read(slot) == 0 {
                        continue;
                    }
                    let at = self.Owners_added_at.read(slot);
                    if at > last && (best_slot == MAX_OWNERS || at < best_at) {
                        best_slot = slot;
                        best_at = at;
                    }
                }
                if best_slot == MAX_OWNERS {
                    break;
                }
                owners.append(self.Owners_keys.read(best_slot));
                last = best_at;
            }
            owners
        }

        fn is_owner(self: @ComponentState<TContractState>, key: felt252) -> bool {
            self.is_owner_key(key)
        }

        fn get_owners_anchor(self: @ComponentState<TContractState>) -> felt252 {
            self.Owners_anchor.read()
        }

        fn add_owner(
            ref self: ComponentState<TContractState>, new_owner: felt252, signature: Span<felt252>,
        ) {
            self.assert_only_self();
            self._add(KIND_STARK, array![new_owner].span(), signature, true, false);
        }

        fn remove_owner(ref self: ComponentState<TContractState>, owner: felt252) {
            self.assert_only_self();
            assert(owner != 0, Errors::ZERO_KEY);
            let mut found = MAX_OWNERS;
            let mut count: u32 = 0;
            for slot in 0..MAX_OWNERS {
                let key = self.Owners_keys.read(slot);
                if key != 0 {
                    count += 1;
                    if key == owner {
                        found = slot;
                    }
                }
            }
            assert(found != MAX_OWNERS, Errors::NOT_OWNER);
            assert(count > 1, Errors::LAST_OWNER);

            self._clear_slot(found);
            self._changed('removed', owner);
            self.emit(OwnerRemoved { owner });
            OwnersHooksTrait::after_owners_changed(ref self);
        }
    }

    #[embeddable_as(OwnerKindsImpl)]
    impl OwnerKinds<
        TContractState,
        +HasComponent<TContractState>,
        +OwnersHooksTrait<TContractState>,
        +Drop<TContractState>,
    > of IOwnerKinds<ComponentState<TContractState>> {
        fn add_owner_of_kind(
            ref self: ComponentState<TContractState>,
            kind: felt252,
            pubkey: Array<felt252>,
            acceptance: Array<felt252>,
        ) {
            self.assert_only_self();
            self._add(kind, pubkey.span(), acceptance.span(), true, false);
        }

        fn get_owner_at(
            self: @ComponentState<TContractState>, slot: u32,
        ) -> (felt252, Array<felt252>) {
            if slot >= MAX_OWNERS || self.Owners_keys.read(slot) == 0 {
                return (0, array![]);
            }
            (self.Owners_kind.read(slot), self.read_pubkey(slot))
        }

        fn get_verifier_class(self: @ComponentState<TContractState>, kind: felt252) -> ClassHash {
            self.Owners_verifier.read(kind)
        }
    }

    #[embeddable_as(VerifierRegistryImpl)]
    impl VerifierRegistry<
        TContractState,
        +HasComponent<TContractState>,
        impl Pending: PendingOpsComponent::HasComponent<TContractState>,
        +OwnersHooksTrait<TContractState>,
        +Drop<TContractState>,
    > of IVerifierRegistry<ComponentState<TContractState>> {
        fn propose_verifier_class(
            ref self: ComponentState<TContractState>, kind: felt252, class_hash: ClassHash,
        ) -> felt252 {
            self.assert_only_self();
            assert(kind != 0, Errors::UNKNOWN_KIND);
            assert(!class_hash.is_zero(), Errors::ZERO_CLASS);
            assert(self.Owners_verifier.read(kind).is_zero(), Errors::KIND_HAS_CLASS);
            let mut pending = get_dep_component_mut!(ref self, Pending);
            pending.propose(OP_ADD_VERIFIER, registry_payload(kind, class_hash), TIMELOCK_ADD)
        }

        #[feature("safe_dispatcher")]
        fn execute_verifier_class(
            ref self: ComponentState<TContractState>,
            op_id: felt252,
            kind: felt252,
            class_hash: ClassHash,
        ) {
            // The `kind()` probe below runs code that is not yet registered, as the account.
            // Only the account may pull that trigger (review of #50).
            self.assert_only_self();
            let mut pending = get_dep_component_mut!(ref self, Pending);
            pending.execute(op_id, OP_ADD_VERIFIER, registry_payload(kind, class_hash));
            assert(self.Owners_verifier.read(kind).is_zero(), Errors::KIND_HAS_CLASS);
            // The class must exist on this chain and claim this kind. Run under the flag like
            // any other verifier call.
            self.Owners_inside_verifier.write(true);
            let answer = ISignerSafeLibraryDispatcher { class_hash }.kind();
            self.Owners_inside_verifier.write(false);
            let claimed = match answer {
                Result::Ok(k) => k,
                Result::Err(_) => 0,
            };
            assert(claimed == kind, Errors::NOT_A_VERIFIER);
            self._set_verifier(kind, class_hash);
        }

        fn propose_remove_verifier_class(
            ref self: ComponentState<TContractState>, kind: felt252,
        ) -> felt252 {
            self.assert_only_self();
            self.assert_kind_removable(kind);
            let mut pending = get_dep_component_mut!(ref self, Pending);
            pending
                .propose(OP_REMOVE_VERIFIER, registry_payload(kind, Zero::zero()), TIMELOCK_REMOVE)
        }

        fn execute_remove_verifier_class(
            ref self: ComponentState<TContractState>, op_id: felt252, kind: felt252,
        ) {
            self.assert_only_self();
            let mut pending = get_dep_component_mut!(ref self, Pending);
            pending.execute(op_id, OP_REMOVE_VERIFIER, registry_payload(kind, Zero::zero()));
            self.assert_kind_removable(kind);
            self.Owners_verifier.write(kind, Zero::zero());
            self.emit(VerifierClassRemoved { kind });
        }

        fn cancel_registry_op(ref self: ComponentState<TContractState>, op_id: felt252) {
            self.assert_only_self();
            let mut pending = get_dep_component_mut!(ref self, Pending);
            let op = pending.read_op(op_id);
            assert(op.kind == OP_ADD_VERIFIER || op.kind == OP_REMOVE_VERIFIER, Errors::UNKNOWN_OP);
            pending.cancel(op_id);
        }
    }

    fn registry_payload(kind: felt252, class_hash: ClassHash) -> felt252 {
        poseidon_hash_span(array![kind, class_hash.into()].span())
    }

    /// Read-only helpers. No hooks needed, so other components can depend on these alone.
    #[generate_trait]
    pub impl ReadImpl<
        TContractState, +HasComponent<TContractState>, +Drop<TContractState>,
    > of ReadTrait<TContractState> {
        /// The caller is the account itself, and no verifier class is running.
        fn assert_only_self(self: @ComponentState<TContractState>) {
            assert(get_caller_address() == get_contract_address(), Errors::UNAUTHORIZED);
            assert(!self.Owners_inside_verifier.read(), Errors::REENTRANT);
        }

        fn verifier_class(self: @ComponentState<TContractState>, kind: felt252) -> ClassHash {
            self.Owners_verifier.read(kind)
        }

        /// Whether any owner slot holds a key of `kind`.
        fn kind_in_use(self: @ComponentState<TContractState>, kind: felt252) -> bool {
            let mut used = false;
            for slot in 0..MAX_OWNERS {
                if self.Owners_keys.read(slot) != 0 && self.Owners_kind.read(slot) == kind {
                    used = true;
                    break;
                }
            }
            used
        }

        fn is_owner_key(self: @ComponentState<TContractState>, key: felt252) -> bool {
            if key == 0 {
                return false;
            }
            let mut found = false;
            for slot in 0..MAX_OWNERS {
                if self.Owners_keys.read(slot) == key {
                    found = true;
                    break;
                }
            }
            found
        }

        /// Whether `signature` is `[r, s]` by any STARK owner key over `hash`.
        fn is_valid_owner_signature(
            self: @ComponentState<TContractState>, hash: felt252, signature: Span<felt252>,
        ) -> bool {
            if signature.len() != 2 {
                return false;
            }
            let mut valid = false;
            for slot in 0..MAX_OWNERS {
                let key = self.Owners_keys.read(slot);
                if key != 0
                    && self.Owners_kind.read(slot) == KIND_STARK
                    && is_valid_stark_signature(hash, key, signature) {
                    valid = true;
                    break;
                }
            }
            valid
        }

        /// Whether `signature` is a well-formed owner envelope over `hash`, checked without the
        /// reentrancy flag. For read-only callers (`is_valid_signature`); the transaction paths
        /// use `VerifyTrait::is_valid_owner_envelope`.
        fn is_valid_owner_envelope_unguarded(
            self: @ComponentState<TContractState>, hash: felt252, signature: Span<felt252>,
        ) -> bool {
            match self.parse_envelope(signature) {
                Option::Some((slot, kind, payload)) => {
                    if kind == KIND_STARK {
                        let key = self.Owners_keys.read(slot);
                        payload.len() == 2 && is_valid_stark_signature(hash, key, payload)
                    } else {
                        self.verify_with_class(kind, self.read_pubkey(slot).span(), hash, payload)
                    }
                },
                Option::None => false,
            }
        }

        fn anchor(self: @ComponentState<TContractState>) -> felt252 {
            self.Owners_anchor.read()
        }

        fn read_pubkey(self: @ComponentState<TContractState>, slot: u32) -> Array<felt252> {
            let len = self.Owners_pubkey_len.read(slot);
            let mut pubkey = array![];
            for i in 0..len {
                pubkey.append(self.Owners_pubkey.read((slot, i)));
            }
            pubkey
        }

        /// `(slot, kind, payload)` of a tagged envelope whose slot holds an owner of that kind.
        fn parse_envelope(
            self: @ComponentState<TContractState>, signature: Span<felt252>,
        ) -> Option<(u32, felt252, Span<felt252>)> {
            if signature.len() < OWNER_ENVELOPE_MIN_LEN
                || signature.len() > OWNER_ENVELOPE_MAX_LEN {
                return Option::None;
            }
            if *signature.at(0) != OWNER_ENVELOPE_TAG {
                return Option::None;
            }
            let slot: u32 = (*signature.at(1)).try_into()?;
            if slot >= MAX_OWNERS {
                return Option::None;
            }
            let kind = *signature.at(2);
            if kind == 0 || self.Owners_kind.read(slot) != kind {
                return Option::None;
            }
            if self.Owners_keys.read(slot) == 0 {
                return Option::None;
            }
            Option::Some((slot, kind, signature.slice(3, signature.len() - 3)))
        }

        /// `verify` on the class registered for `kind`. A missing class, a panic, an error or
        /// any answer but `true` is `false`.
        #[feature("safe_dispatcher")]
        fn verify_with_class(
            self: @ComponentState<TContractState>,
            kind: felt252,
            pubkey: Span<felt252>,
            hash: felt252,
            signature: Span<felt252>,
        ) -> bool {
            let class_hash = self.Owners_verifier.read(kind);
            if class_hash.is_zero() {
                return false;
            }
            let verifier = ISignerSafeLibraryDispatcher { class_hash };
            match verifier.verify(hash, pubkey, signature) {
                Result::Ok(valid) => valid,
                Result::Err(_) => false,
            }
        }

        /// `validate_pubkey` on the class registered for `kind`, with the same fail-closed rule.
        #[feature("safe_dispatcher")]
        fn validate_pubkey_with_class(
            self: @ComponentState<TContractState>, kind: felt252, pubkey: Span<felt252>,
        ) -> bool {
            let class_hash = self.Owners_verifier.read(kind);
            if class_hash.is_zero() {
                return false;
            }
            let verifier = ISignerSafeLibraryDispatcher { class_hash };
            match verifier.validate_pubkey(pubkey) {
                Result::Ok(valid) => valid,
                Result::Err(_) => false,
            }
        }
    }

    /// Signature checks that run a verifier class under the reentrancy flag. Any transaction
    /// path that can write uses these.
    #[generate_trait]
    pub impl VerifyImpl<
        TContractState, +HasComponent<TContractState>, +Drop<TContractState>,
    > of VerifyTrait<TContractState> {
        fn is_valid_owner_envelope(
            ref self: ComponentState<TContractState>, hash: felt252, signature: Span<felt252>,
        ) -> bool {
            match self.parse_envelope(signature) {
                Option::Some((slot, kind, payload)) => {
                    if kind == KIND_STARK {
                        let key = self.Owners_keys.read(slot);
                        return payload.len() == 2 && is_valid_stark_signature(hash, key, payload);
                    }
                    let pubkey = self.read_pubkey(slot);
                    self.Owners_inside_verifier.write(true);
                    let valid = self.verify_with_class(kind, pubkey.span(), hash, payload);
                    self.Owners_inside_verifier.write(false);
                    valid
                },
                Option::None => false,
            }
        }

        /// Whether `signature`, in `kind`'s format, is `pubkey`'s signature over `hash`. STARK
        /// is checked directly; every other kind through its verifier class, under the flag.
        fn verify_kind(
            ref self: ComponentState<TContractState>,
            kind: felt252,
            pubkey: Span<felt252>,
            hash: felt252,
            signature: Span<felt252>,
        ) -> bool {
            if kind == KIND_STARK {
                return pubkey.len() == 1
                    && signature.len() == 2
                    && is_valid_stark_signature(hash, *pubkey.at(0), signature);
            }
            self.Owners_inside_verifier.write(true);
            let valid = self.verify_with_class(kind, pubkey, hash, signature);
            self.Owners_inside_verifier.write(false);
            valid
        }

        /// Whether `pubkey` is a well-formed key of `kind`, per its verifier class, under the
        /// flag. A STARK key is one non-zero felt.
        fn validate_kind_pubkey(
            ref self: ComponentState<TContractState>, kind: felt252, pubkey: Span<felt252>,
        ) -> bool {
            if kind == KIND_STARK {
                return pubkey.len() == 1 && *pubkey.at(0) != 0;
            }
            self.Owners_inside_verifier.write(true);
            let valid = self.validate_pubkey_with_class(kind, pubkey);
            self.Owners_inside_verifier.write(false);
            valid
        }
    }

    #[generate_trait]
    pub impl InternalImpl<
        TContractState,
        +HasComponent<TContractState>,
        +OwnersHooksTrait<TContractState>,
        +Drop<TContractState>,
    > of InternalTrait<TContractState> {
        /// `kind` has a class, is not STARK, and no owner or guardian uses it.
        fn assert_kind_removable(self: @ComponentState<TContractState>, kind: felt252) {
            assert(kind != KIND_STARK, Errors::STARK_IS_FIXED);
            assert(!self.Owners_verifier.read(kind).is_zero(), Errors::UNKNOWN_KIND);
            assert(!self.kind_in_use(kind), Errors::KIND_IN_USE);
            assert(!OwnersHooksTrait::kind_in_use_elsewhere(self, kind), Errors::KIND_IN_USE);
        }

        /// Registers the verifier classes the account class ships with. For constructors.
        fn seed_verifier_classes(ref self: ComponentState<TContractState>) {
            self._set_verifier(KIND_STARK, STARK_VERIFIER_CLASS.try_into().unwrap());
            self
                ._set_verifier(
                    KIND_WEBAUTHN_P256, WEBAUTHN_P256_VERIFIER_CLASS.try_into().unwrap(),
                );
            self._set_verifier(KIND_STARK_SNIP12, STARK_SNIP12_VERIFIER_CLASS.try_into().unwrap());
        }

        /// Adds the first owner, a STARK key, without a signature. For constructors only.
        fn initializer(ref self: ComponentState<TContractState>, owner: felt252) {
            assert(owner != 0, Errors::ZERO_KEY);
            self._write_slot(0, KIND_STARK, array![owner].span(), owner);
            self._changed('added', owner);
            self.Owners_added_at.write(0, self.Owners_counter.read());
            self.emit(OwnerAdded { owner });
            self.emit(OwnerKind { owner, kind: KIND_STARK, slot: 0 });
        }

        /// Adds the STARK key a recovery proved. Replaces the oldest key if the set is full.
        /// The caller must have checked the proof.
        fn add_recovered_owner(
            ref self: ComponentState<TContractState>, new_owner: felt252, signature: Span<felt252>,
        ) {
            self._add(KIND_STARK, array![new_owner].span(), signature, true, true);
        }

        /// Adds an owner of any kind whose right to join was established by the caller (a
        /// guardian recovery). No acceptance signature; the key is still validated. Replaces
        /// the oldest key if the set is full.
        fn add_recovered_owner_of_kind(
            ref self: ComponentState<TContractState>, kind: felt252, pubkey: Span<felt252>,
        ) {
            self._add(kind, pubkey, array![].span(), false, true);
        }

        /// The key or commitment that `(kind, pubkey)` is stored under.
        fn key_of(
            self: @ComponentState<TContractState>, kind: felt252, pubkey: Span<felt252>,
        ) -> felt252 {
            if kind == KIND_STARK && pubkey.len() == 1 {
                *pubkey.at(0)
            } else {
                owner_commitment(kind, pubkey)
            }
        }

        fn _add(
            ref self: ComponentState<TContractState>,
            kind: felt252,
            pubkey: Span<felt252>,
            acceptance: Span<felt252>,
            require_acceptance: bool,
            replace_oldest_if_full: bool,
        ) {
            assert(kind != 0 && !self.Owners_verifier.read(kind).is_zero(), Errors::UNKNOWN_KIND);
            assert(pubkey.len() > 0 && pubkey.len() <= MAX_PUBKEY_FELTS, Errors::PUBKEY_TOO_LONG);
            assert(self.validate_kind_pubkey(kind, pubkey), Errors::INVALID_PUBKEY);
            let new_owner = self.key_of(kind, pubkey);
            assert(new_owner != 0, Errors::ZERO_KEY);
            assert(!self.is_owner_key(new_owner), Errors::ALREADY_OWNER);
            // A guardian never becomes an owner, whichever path adds the key: `add_owner`,
            // `add_owner_of_kind`, a login or a guardian recovery.
            assert(
                !OwnersHooksTrait::owner_reserved_elsewhere(@self, kind, pubkey),
                Errors::IS_GUARDIAN,
            );

            // The new key must exist: it signs the account and the current anchor.
            if require_acceptance {
                let message = new_owner_message_hash(
                    get_contract_address(), self.Owners_anchor.read(),
                );
                assert(
                    self.verify_kind(kind, pubkey, message, acceptance), Errors::INVALID_SIGNATURE,
                );
            }

            // First empty slot, or the oldest key's slot if there is none.
            let mut target = MAX_OWNERS;
            let mut oldest_slot = 0;
            let mut oldest_at: u64 = 0;
            for slot in 0..MAX_OWNERS {
                if self.Owners_keys.read(slot) == 0 {
                    target = slot;
                    break;
                }
                let at = self.Owners_added_at.read(slot);
                if slot == 0 || at < oldest_at {
                    oldest_slot = slot;
                    oldest_at = at;
                }
            }

            let mut replaced: felt252 = 0;
            if target == MAX_OWNERS {
                assert(replace_oldest_if_full, Errors::FULL);
                target = oldest_slot;
                replaced = self.Owners_keys.read(target);
            }

            self._write_slot(target, kind, pubkey, new_owner);
            self._changed('added', new_owner);
            self.Owners_added_at.write(target, self.Owners_counter.read());
            if replaced != 0 {
                self.emit(OwnerRemoved { owner: replaced });
            }
            self.emit(OwnerAdded { owner: new_owner });
            self.emit(OwnerKind { owner: new_owner, kind, slot: target });
            OwnersHooksTrait::after_owners_changed(ref self);
        }

        fn _write_slot(
            ref self: ComponentState<TContractState>,
            slot: u32,
            kind: felt252,
            pubkey: Span<felt252>,
            key: felt252,
        ) {
            self.Owners_keys.write(slot, key);
            self.Owners_kind.write(slot, kind);
            self.Owners_pubkey_len.write(slot, pubkey.len());
            let mut i: u32 = 0;
            for felt in pubkey {
                self.Owners_pubkey.write((slot, i), *felt);
                i += 1;
            }
        }

        fn _clear_slot(ref self: ComponentState<TContractState>, slot: u32) {
            self.Owners_keys.write(slot, 0);
            self.Owners_kind.write(slot, 0);
            self.Owners_pubkey_len.write(slot, 0);
        }

        fn _set_verifier(
            ref self: ComponentState<TContractState>, kind: felt252, class_hash: ClassHash,
        ) {
            self.Owners_verifier.write(kind, class_hash);
            self.emit(VerifierClassSet { kind, class_hash });
        }

        /// Bumps the change counter and moves the anchor.
        fn _changed(ref self: ComponentState<TContractState>, what: felt252, key: felt252) {
            let counter = self.Owners_counter.read() + 1;
            self.Owners_counter.write(counter);
            let anchor = poseidon_hash_span(
                array!['kamui.owners', self.Owners_anchor.read(), what, key, counter.into()].span(),
            );
            self.Owners_anchor.write(anchor);
        }
    }
}
