//! Owner set for Kamui accounts (plan decision D4): one key per device, at most `MAX_OWNERS`.
//!
//! - An owner is `(kind, pubkey)`. The built-in kinds are a STARK key (verified inline), a
//!   WebAuthn P-256 passkey, a Starknet wallet (`wallet_signTypedData`), and an Ethereum wallet
//!   (`personal_sign` / EIP-191). Non-STARK kinds are verified by `library_call` into their
//!   compile-time pinned verifier classes in `crate::signer::classes`.
//! - Any owner signs for the account. A STARK owner signs `[r, s]`, as for a single-key account;
//!   it is checked against each STARK owner in turn. Any owner, of any kind, signs the tagged
//!   envelope `[OWNER_ENVELOPE_TAG, slot, kind, payload...]`.
//! - A recovery adds the new device's key. If the set is full it replaces the oldest key, so a
//!   user who lost every device can get back in. A thief who holds an owner key can stand in the
//!   way: each owner change makes login proofs started before it worthless.
//! - An owner can add a key (which must prove it exists by signing) and remove one, but never
//!   the last one.
//! - `anchor` changes on every change of the set. Recovery proofs and new-owner signatures are
//!   bound to it, so neither can be replayed after the set has changed.
//! - The embedding account is told about every change through `OwnersHooksTrait`.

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
    /// The pinned verifier class for `kind`, or 0 (for `KIND_STARK`, which is verified inline, or
    /// any unsupported kind).
    fn get_verifier_class(self: @TContractState, kind: felt252) -> ClassHash;
}

#[starknet::interface]
pub trait IKeepSessions<TContractState> {
    /// `add_owner_of_kind` that leaves the sessions as they are. Account only: the owner that signs
    /// this call chooses it. Everything else an owner change ends still ends. Logins, recoveries
    /// and removals have no such choice.
    fn add_owner_keep_sessions(
        ref self: TContractState, kind: felt252, pubkey: Array<felt252>, acceptance: Array<felt252>,
    );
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

/// Whether `x` is the x of a point of the STARK curve, which every STARK public key is.
pub fn is_on_stark_curve(x: felt252) -> bool {
    core::ec::EcPointTrait::new_nz_from_x(x).is_some()
}

#[starknet::component]
pub mod OwnersComponent {
    use core::num::traits::Zero;
    use core::poseidon::poseidon_hash_span;
    use openzeppelin_account::utils::is_valid_stark_signature;
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess,
        StoragePointerWriteAccess,
    };
    use starknet::{ClassHash, ContractAddress, get_caller_address, get_contract_address};
    use crate::signer::classes::{
        EIP191_SECP256K1_VERIFIER_CLASS, STARK_SNIP12_VERIFIER_CLASS, WEBAUTHN_P256_VERIFIER_CLASS,
    };
    use crate::signer::interface::{
        ISignerSafeDispatcherTrait, ISignerSafeLibraryDispatcher, KIND_EIP191_SECP256K1, KIND_STARK,
        KIND_STARK_SNIP12, KIND_WEBAUTHN_P256, owner_commitment,
    };
    use super::{
        IKeepSessions, IOwnerKinds, IOwners, MAX_OWNERS, MAX_PUBKEY_FELTS, OWNER_ENVELOPE_MAX_LEN,
        OWNER_ENVELOPE_MIN_LEN, OWNER_ENVELOPE_TAG, is_on_stark_curve, new_owner_message_hash,
    };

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
    }

    #[event]
    #[derive(Drop, Debug, PartialEq, starknet::Event)]
    pub enum Event {
        OwnerAdded: OwnerAdded,
        OwnerRemoved: OwnerRemoved,
        OwnerKind: OwnerKind,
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

    pub mod Errors {
        pub const UNAUTHORIZED: felt252 = 'Account: unauthorized';
        pub const ZERO_KEY: felt252 = 'Owners: zero key';
        pub const ALREADY_OWNER: felt252 = 'Owners: already an owner';
        pub const NOT_OWNER: felt252 = 'Owners: not an owner';
        pub const FULL: felt252 = 'Owners: full';
        pub const LAST_OWNER: felt252 = 'Owners: last owner';
        pub const INVALID_SIGNATURE: felt252 = 'Owners: invalid signature';
        pub const UNKNOWN_KIND: felt252 = 'Owners: unknown kind';
        pub const INVALID_PUBKEY: felt252 = 'Owners: invalid pubkey';
        pub const PUBKEY_TOO_LONG: felt252 = 'Owners: pubkey too long';
        pub const IS_GUARDIAN: felt252 = 'Owners: is a guardian';
    }

    /// What the embedding account tells the owner set.
    pub trait OwnersHooksTrait<TContractState> {
        /// Called after every change of the owner set: a key added, removed or replaced.
        /// `keep_sessions` only when an owner added a key and asked for it.
        fn after_owners_changed(ref self: ComponentState<TContractState>, keep_sessions: bool);
        /// Whether `(kind, pubkey)` is taken by something outside the owner set (a guardian), so
        /// it cannot become an owner through any path.
        fn owner_reserved_elsewhere(
            self: @ComponentState<TContractState>, kind: felt252, pubkey: Span<felt252>,
        ) -> bool;
    }

    pub fn is_supported_kind(kind: felt252) -> bool {
        kind == KIND_STARK
            || kind == KIND_WEBAUTHN_P256
            || kind == KIND_STARK_SNIP12
            || kind == KIND_EIP191_SECP256K1
    }

    pub fn builtin_verifier_class(kind: felt252) -> ClassHash {
        if kind == KIND_WEBAUTHN_P256 {
            WEBAUTHN_P256_VERIFIER_CLASS.try_into().unwrap()
        } else if kind == KIND_STARK_SNIP12 {
            STARK_SNIP12_VERIFIER_CLASS.try_into().unwrap()
        } else if kind == KIND_EIP191_SECP256K1 {
            EIP191_SECP256K1_VERIFIER_CLASS.try_into().unwrap()
        } else {
            Zero::zero()
        }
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
            self._add(KIND_STARK, array![new_owner].span(), signature, true, false, false);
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
            OwnersHooksTrait::after_owners_changed(ref self, false);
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
            self._add(kind, pubkey.span(), acceptance.span(), true, false, false);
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
            builtin_verifier_class(kind)
        }
    }

    #[embeddable_as(KeepSessionsImpl)]
    impl KeepSessions<
        TContractState,
        +HasComponent<TContractState>,
        +OwnersHooksTrait<TContractState>,
        +Drop<TContractState>,
    > of IKeepSessions<ComponentState<TContractState>> {
        fn add_owner_keep_sessions(
            ref self: ComponentState<TContractState>,
            kind: felt252,
            pubkey: Array<felt252>,
            acceptance: Array<felt252>,
        ) {
            self.assert_only_self();
            self._add(kind, pubkey.span(), acceptance.span(), true, false, true);
        }
    }

    /// Read-only helpers. No hooks needed, so other components can depend on these alone.
    #[generate_trait]
    pub impl ReadImpl<
        TContractState, +HasComponent<TContractState>, +Drop<TContractState>,
    > of ReadTrait<TContractState> {
        /// The caller is the account itself.
        fn assert_only_self(self: @ComponentState<TContractState>) {
            assert(get_caller_address() == get_contract_address(), Errors::UNAUTHORIZED);
        }

        fn is_supported_kind(self: @ComponentState<TContractState>, kind: felt252) -> bool {
            is_supported_kind(kind)
        }

        fn verifier_class(self: @ComponentState<TContractState>, kind: felt252) -> ClassHash {
            builtin_verifier_class(kind)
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

        /// Whether `signature` is a well-formed owner envelope over `hash`.
        fn is_valid_owner_envelope(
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

        /// Whether `signature`, in `kind`'s format, is `pubkey`'s signature over `hash`. STARK
        /// is checked inline; every other built-in kind through its pinned verifier class.
        fn verify_kind(
            self: @ComponentState<TContractState>,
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
            self.verify_with_class(kind, pubkey, hash, signature)
        }

        /// Whether `pubkey` is a well-formed key of `kind`. A STARK key is the x of a point of the
        /// curve; every other built-in kind delegates to its pinned verifier class. A number that
        /// is no such x has no private key, so it could never sign. Nor could a wallet whose
        /// address is out of range.
        fn validate_kind_pubkey(
            self: @ComponentState<TContractState>, kind: felt252, pubkey: Span<felt252>,
        ) -> bool {
            if kind == KIND_STARK {
                return pubkey.len() == 1 && is_on_stark_curve(*pubkey.at(0));
            }
            self.validate_pubkey_with_class(kind, pubkey)
                && (kind != KIND_STARK_SNIP12
                    || (is_on_stark_curve(*pubkey.at(0))
                        && TryInto::<felt252, ContractAddress>::try_into(*pubkey.at(1)).is_some()))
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

        /// `verify` on the pinned class for `kind`. A missing class, a panic, an error or any
        /// answer but `true` is `false`.
        #[feature("safe_dispatcher")]
        fn verify_with_class(
            self: @ComponentState<TContractState>,
            kind: felt252,
            pubkey: Span<felt252>,
            hash: felt252,
            signature: Span<felt252>,
        ) -> bool {
            let class_hash = builtin_verifier_class(kind);
            if class_hash.is_zero() {
                return false;
            }
            let verifier = ISignerSafeLibraryDispatcher { class_hash };
            match verifier.verify(hash, pubkey, signature) {
                Result::Ok(valid) => valid,
                Result::Err(_) => false,
            }
        }

        /// `validate_pubkey` on the pinned class for `kind`, with the same fail-closed rule.
        #[feature("safe_dispatcher")]
        fn validate_pubkey_with_class(
            self: @ComponentState<TContractState>, kind: felt252, pubkey: Span<felt252>,
        ) -> bool {
            let class_hash = builtin_verifier_class(kind);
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

    #[generate_trait]
    pub impl InternalImpl<
        TContractState,
        +HasComponent<TContractState>,
        +OwnersHooksTrait<TContractState>,
        +Drop<TContractState>,
    > of InternalTrait<TContractState> {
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
            self._add(KIND_STARK, array![new_owner].span(), signature, true, true, false);
        }

        /// Reverts when `add_recovered_owner` could never add this key.
        fn assert_recoverable_owner(self: @ComponentState<TContractState>, new_owner: felt252) {
            assert(
                self.validate_kind_pubkey(KIND_STARK, array![new_owner].span()),
                Errors::INVALID_PUBKEY,
            );
            assert(!self.is_owner_key(new_owner), Errors::ALREADY_OWNER);
            assert(
                !OwnersHooksTrait::owner_reserved_elsewhere(
                    self, KIND_STARK, array![new_owner].span(),
                ),
                Errors::IS_GUARDIAN,
            );
        }

        /// Adds an owner of any kind whose right to join was established by the caller (a
        /// guardian recovery). No acceptance signature; the key is still validated. Replaces
        /// the oldest key if the set is full.
        fn add_recovered_owner_of_kind(
            ref self: ComponentState<TContractState>, kind: felt252, pubkey: Span<felt252>,
        ) {
            self._add(kind, pubkey, array![].span(), false, true, false);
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
            keep_sessions: bool,
        ) {
            assert(is_supported_kind(kind), Errors::UNKNOWN_KIND);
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
            OwnersHooksTrait::after_owners_changed(ref self, keep_sessions);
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
