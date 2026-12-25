use starknet::ContractAddress;

/// Kamui: the SNIP-5 id of `ISocialRecoverable` as it is here: the XOR of the `starknet_keccak` of
/// each function's signature, with structs written out as tuples. `tests/test_interface_id.cairo`
/// computes it.
pub const SOCIAL_COMPONENT_ID: felt252 =
    0x3cf593b88eb96b277c3b1e6adecc923fb16b58a4c7bbbdf5dc764f83b123724;

/// How many blocks after its base block a recovery proof stays usable, on both paths.
/// The token checks (`exp`, `iat`, the registry key) ran at the base block, so without a
/// limit an expired token or a removed issuer key would stay provable against the past.
/// Sized for in-browser proving: about 4 minutes of proving at Sepolia's ~1.7 s
/// blocks is ~150 blocks; 1000 leaves room for slow machines and one retry.
/// Same value on mainnet: mainnet and Sepolia both run ~1.67-1.70 s per block (mainnet measured
/// 1.668 s over blocks 19269694-19279694, 10 December 2026), so 1000 blocks is ~28 minutes on
/// both, the same margin over the keychain's 20-minute proving timeout (keychain/src/proving.ts,
/// PROVING_TIMEOUT_MS). Revisit if either network's block time drops well below 1.2 s.
pub const PROOF_VALIDITY_BLOCKS: u64 = 1000;

/// Kamui: seconds after its `iat` for which a sign-in token can be proved, whatever its `exp`. One
/// hour is the life of a Google token.
pub const MAX_TOKEN_AGE: u64 = 3600;

/// Unix seconds of how much a recovery can be delayed, so
/// the affected party has a chance to cancel.
/// Fixed at 7 days.
pub const RECOVERY_DELAY: u64 = 604800;

/// Unix seconds after `pending_ready_at` during which an override can still be finalized.
/// After that the pending record is dead and a new proof is needed. Fixed at 7 days.
pub const FINALIZE_WINDOW: u64 = 604800;

/// Kamui: the waiting period an owner may choose for a login on a new device, in seconds: 0 (none,
/// the default) or anything between these two. Never longer than `RECOVERY_DELAY`: a login through
/// another registered app, which waits that long, would otherwise be the faster way in.
pub const MIN_LOGIN_DELAY: u64 = 86400;
pub const MAX_LOGIN_DELAY: u64 = RECOVERY_DELAY;

/// Kamui: a new waiting period takes effect after this long, or after the period it replaces if
/// that is longer.
pub const LOGIN_DELAY_NOTICE: u64 = 172800;

/// The JwkRegistry this class trusts for its issuer keys and audiences, pinned per network: a
/// Scarb feature picks it, so a mainnet build and a Sepolia build are two class hashes and a
/// build for one network can never verify against the other's registry (see Scarb.toml).
/// Mainnet: the Foundation-owned registry, on chain since 15 December 2026
/// (contracts/docs/mainnet-foundation-registry.md). JwkRegistry class 0x265e8523…d558 deployed
/// through the Universal Deployer with unique = false, salt 'jwk_registry_snf_v1' and
/// owner = the KmsK1Admin account 0x47a69bea…5030f (Cloud KMS key
/// kamui-registry-admin-mainnet/registry-admin, version 1). The 1 December test registry
/// 0x1c3441b8…f8237 (contracts/docs/mainnet-proof.md) is a proof artifact only.
#[cfg(feature: 'mainnet')]
pub const JWK_REGISTRY_ADDRESS: ContractAddress =
    0x42af5e310e393f7e83533cea62f907b8cd08eb745fef0e0243faf0b5bc1d403;
/// Sepolia: the registry the hosted keychain and the prover use
/// (services/backend/deployments.env, SN_SEPOLIA_REGISTRY_ADDRESS). It is the dress-rehearsal
/// registry of the mainnet runbook (no-overwrite `set_key`, Cloud KMS admin, governance stand-in;
/// infra/registry-admin/networks.ts SEPOLIA_REHEARSAL_PINS.registry). Until December 2026 it
/// was 0x4bc2b2af…9808.
#[cfg(feature: 'sepolia')]
pub const JWK_REGISTRY_ADDRESS: ContractAddress =
    0x7cb870e570a286ecea871866723ad148693273c1227cacff1cc213415e2e8a2;

#[starknet::interface]
pub trait ISocialRecoverable<T> {
    fn prove_jwt(
        ref self: T,
        header_b64: ByteArray,
        payload_b64: ByteArray,
        kid: ByteArray,
        rsa_hint: Span<felt252>,
        new_pubkey: felt252,
        blinding: felt252,
        pepper: felt252,
    );
    fn recover(ref self: T, new_pubkey: felt252, signature: Span<felt252>);
    fn identity(self: @T) -> felt252;

    fn finalize_override_recovery(ref self: T, new_pubkey: felt252, signature: Span<felt252>);
    fn cancel_override_recovery(ref self: T);
}

/// Kamui: kept out of `ISocialRecoverable`, so that its functions and id do not change.
#[starknet::interface]
pub trait IPendingOverrideRecovery<T> {
    /// The override recovery waiting on this account, if any, and whether it can still end.
    fn get_pending_override_recovery(self: @T) -> PendingOverrideRecovery;
}

/// Kamui: all zero and false when nothing is pending. A dead record keeps its values, with `live`
/// false.
#[derive(Drop, Copy, Serde, PartialEq, Debug)]
pub struct PendingOverrideRecovery {
    /// Unix seconds from which `finalize_override_recovery` accepts it.
    pub ready_at: u64,
    /// poseidon(new_pubkey, owners anchor when it was queued).
    pub recovery_hash: felt252,
    /// Waiting or ready: neither expired nor cancelled by a revocation in the registry.
    pub live: bool,
}

/// Kamui: a waiting period for logins on a new device, off until an owner turns it on.
#[starknet::interface]
pub trait ILoginDelay<T> {
    /// Account only. Asks for a waiting period of `delay` seconds, 0 for none. It takes effect
    /// after `LOGIN_DELAY_NOTICE`, or after the period in force if that is longer, whether it goes
    /// up or down. A second request replaces the first and starts that time again. Asking for the
    /// period in force drops the request. Any change of the owners drops it too.
    fn set_login_delay(ref self: T, delay: u64);
    fn get_login_delay(self: @T) -> LoginDelay;
}

#[derive(Drop, Copy, Serde, PartialEq, Debug)]
pub struct LoginDelay {
    /// The waiting period in force, in seconds. 0: a login adds its device at once.
    pub delay: u64,
    /// The one asked for, and the Unix second it takes effect. Both 0 when there is no request.
    pub next_delay: u64,
    pub next_at: u64,
    /// Whether the recovery `get_pending_override_recovery` reports is a login that waits, and not
    /// one through another registered app.
    pub pending_is_login: bool,
}

/// Kamui change to upstream: how the component reaches the account's keys. Upstream calls
/// `get_public_key` and `set_public_key` on the account; Kamui has an owner set instead.
pub trait RecoveryTarget<TContractState> {
    /// The value a recovery proof is bound to (the `current_pubkey` slot of the proven message).
    /// Must change whenever the account's keys change, so a proof cannot be replayed.
    fn recovery_anchor(self: @TContractState) -> felt252;
    /// Reverts when `apply_recovery` could never add `new_pubkey`: it is an owner or a guardian, or
    /// not a key. A recovery that waits is refused then, and does not replace one that can finish.
    fn assert_can_recover(self: @TContractState, new_pubkey: felt252);
    /// Gives `new_pubkey` access to the account. Called once the proof has been checked.
    fn apply_recovery(ref self: TContractState, new_pubkey: felt252, signature: Span<felt252>);
}

#[derive(Drop, Debug, PartialEq, starknet::Event)]
pub struct RecoveredEvent {
    pub new_pubkey: felt252,
}

#[derive(Drop, Debug, PartialEq, starknet::Event)]
pub struct PendingOverrideRecoveryEvent {
    pub new_pubkey: felt252,
    pub ready_at: u64,
}

#[derive(Drop, Debug, PartialEq, starknet::Event)]
pub struct PendingOverrideRecoveryCanceledEvent {}

/// Kamui: `next_delay` takes effect at `next_at`. Both 0: a request was dropped, by an owner or by
/// a change of the owners.
#[derive(Drop, Debug, PartialEq, starknet::Event)]
pub struct LoginDelayRequestedEvent {
    pub delay: u64,
    pub next_delay: u64,
    pub next_at: u64,
}

#[starknet::component]
pub mod SocialComponent {
    use SRC5Component::InternalTrait;
    use core::num::traits::Zero;
    use core::poseidon::poseidon_hash_span;
    use openzeppelin_introspection::src5::SRC5Component;
    use starknet::storage::{StoragePointerReadAccess, StoragePointerWriteAccess};
    use starknet::syscalls::send_message_to_l1_syscall;
    use starknet::{
        SyscallResultTrait, get_block_number, get_block_timestamp, get_caller_address,
        get_contract_address, get_execution_info,
    };
    use crate::jwt::registry::{IJwkRegistryDispatcher, IJwkRegistryDispatcherTrait};
    use crate::jwt::types::JwtPayloadTrait;
    use crate::jwt::verification::{verify_and_extract, verify_recovery_aud};
    use crate::social::proof_facts::ProofFactsVerificationTrait;
    use super::{
        FINALIZE_WINDOW, ILoginDelay, IPendingOverrideRecovery, ISocialRecoverable,
        JWK_REGISTRY_ADDRESS, LOGIN_DELAY_NOTICE, LoginDelay, LoginDelayRequestedEvent,
        MAX_LOGIN_DELAY, MAX_TOKEN_AGE, MIN_LOGIN_DELAY, PROOF_VALIDITY_BLOCKS,
        PendingOverrideRecovery, PendingOverrideRecoveryCanceledEvent, PendingOverrideRecoveryEvent,
        RECOVERY_DELAY, RecoveredEvent, RecoveryTarget, SOCIAL_COMPONENT_ID,
    };


    /// Kamui: every name has the prefix `Social_`, and those from `Social_proofs_after_block` on
    /// are new. Those from `Social_login_delay` on came with version 2 of the account class.
    #[storage]
    pub struct Storage {
        Social_original_aud: ByteArray,
        /// poseidon(iss, aud, sub) of the Google account allowed to recover this one.
        Social_identity: felt252,
        /// timestamp of the last recovery.
        Social_last_recovery: u64,
        // h(new_pubkey, current_pubkey) assigned when the user runs recover with override
        Social_pending_recovery: felt252,
        // block timestamp + RECOVERY_DELAY
        Social_pending_ready_at: u64,
        // registry revocation_count when the override was queued
        Social_pending_revocation_count: u64,
        /// Proofs based at or before this block are refused. Set by an account upgrade.
        Social_proofs_after_block: u64,
        /// Override proofs based at or before this block are refused. Moves to the base block of
        /// every override proof that queues, and to the current block when an owner cancels one.
        Social_override_after_block: u64,
        /// The waiting period for logins, and the one that replaces it at `Social_login_delay_at`
        /// (0: none does). Read them through `login_delay`: nobody has to send a transaction when
        /// that time comes.
        Social_login_delay: u64,
        Social_login_delay_next: u64,
        Social_login_delay_at: u64,
        /// The pending recovery is a login that waits.
        Social_pending_is_login: bool,
        /// Login proofs based at or before this block are refused. Moves to the base block of every
        /// login that waits, and to the current block when an owner cancels one: without it a
        /// cancelled proof could be sent again once the waiting period is off.
        Social_login_after_block: u64,
    }

    #[event]
    #[derive(Drop, Debug, PartialEq, starknet::Event)]
    pub enum Event {
        Recovered: RecoveredEvent,
        PendingOverrideRecovery: PendingOverrideRecoveryEvent,
        PendingOverrideRecoveryCanceled: PendingOverrideRecoveryCanceledEvent,
        LoginDelayRequested: LoginDelayRequestedEvent,
    }

    #[embeddable_as(SocialRecoverableImpl)]
    impl SocialRecoverable<
        TContractState,
        +HasComponent<TContractState>,
        +RecoveryTarget<TContractState>,
        +Drop<TContractState>,
    > of ISocialRecoverable<ComponentState<TContractState>> {
        fn prove_jwt(
            ref self: ComponentState<TContractState>,
            header_b64: ByteArray,
            payload_b64: ByteArray,
            kid: ByteArray,
            rsa_hint: Span<felt252>,
            new_pubkey: felt252,
            blinding: felt252,
            pepper: felt252,
        ) {
            let jwt_payload = verify_and_extract(
                header_b64, payload_b64, kid, rsa_hint, JWK_REGISTRY_ADDRESS,
            );

            let last_recovery = self.Social_last_recovery.read();
            let nonce = poseidon_hash_span([new_pubkey, blinding].span());
            assert(jwt_payload.exp > get_block_timestamp(), 'TOKEN_EXPIRED');
            assert(jwt_payload.nonce == nonce, 'NONCE_MISMATCH');
            assert(jwt_payload.iat > last_recovery, 'STALE_IAT');
            // Kamui: `exp` is the issuer's choice and can be far off: Facebook's tokens live 90
            // days. A token that leaks must not open the account for that long.
            assert(jwt_payload.iat + MAX_TOKEN_AGE >= get_block_timestamp(), 'TOKEN_TOO_OLD');

            let mut is_override = false;
            let identity = self.Social_identity.read();
            if (jwt_payload.identity(pepper) != identity) {
                // First check if the user is the same
                // Reconstruct identity from original aud.
                let original_aud = self.Social_original_aud.read();
                let original_identity = jwt_payload.identity_from_other_aud(@original_aud, pepper);
                assert(original_identity == identity, 'WRONG_IDENTITY');
                // Since this is the same user, check if this aud
                // is whitelisted from recovering the account
                assert(
                    verify_recovery_aud(@jwt_payload, JWK_REGISTRY_ADDRESS), 'INVALID_RECOVERY_AUD',
                );
                is_override = true;
            }

            let account_address = get_contract_address();
            let current_pubkey = self.get_contract().recovery_anchor();

            send_message_to_l1_syscall(
                to_address: Zero::zero(),
                payload: [
                    account_address.into(), identity, new_pubkey, current_pubkey,
                    is_override.into(),
                ]
                    .span(),
            )
                .unwrap_syscall();
        }

        fn recover(
            ref self: ComponentState<TContractState>, new_pubkey: felt252, signature: Span<felt252>,
        ) {
            let info = get_execution_info();
            let account_address = get_contract_address();
            let current_pubkey = self.get_contract().recovery_anchor();
            let identity = self.Social_identity.read();

            let facts = ProofFactsVerificationTrait::extract_verified_program(info);
            let is_override = facts
                .verify(
                    account_address,
                    array![account_address.into(), identity, new_pubkey, current_pubkey],
                );

            assert(
                get_block_number() <= facts.base_block_number + PROOF_VALIDITY_BLOCKS,
                'STALE_PROOF',
            );
            // Kamui: the token was checked against the registry as it stood at the proof's base
            // block. If a key or a recovery aud has been revoked since, the proof rests on trust
            // that was withdrawn, however recent it is. This holds for both paths: without it a
            // normal recovery would go through, and an override would be queued with a
            // revocation count taken after the revocation. Strictly after: a proof based in the
            // revocation's own block is refused too, whichever way the prover orders that block.
            assert(
                facts.base_block_number > registry().last_revocation_block(), 'REVOKED_SINCE_PROOF',
            );

            // Kamui: only proofs of the class the account runs now.
            assert(
                facts.base_block_number > self.Social_proofs_after_block.read(),
                'UPGRADED_SINCE_PROOF',
            );

            // Kamui: a login waits too when the owners chose so. There is no waiting period before
            // the first login: only an owner can ask for one.
            let delay = if is_override {
                RECOVERY_DELAY
            } else {
                assert(
                    facts.base_block_number > self.Social_login_after_block.read(), 'PROOF_USED',
                );
                login_delay(@self)
            };

            if delay != 0 {
                self.get_contract().assert_can_recover(new_pubkey);
                // Kamui: each proof that waits needs a base block later than this limit.
                assert(
                    facts.base_block_number > self.Social_override_after_block.read(), 'PROOF_USED',
                );
                self.Social_override_after_block.write(facts.base_block_number);
                if !is_override {
                    self.Social_login_after_block.write(facts.base_block_number);
                }
                let ready_at = get_block_timestamp() + delay;
                self
                    .Social_pending_recovery
                    .write(poseidon_hash_span([new_pubkey, current_pubkey].span()));
                self.Social_pending_ready_at.write(ready_at);
                self.Social_pending_is_login.write(!is_override);
                self.Social_pending_revocation_count.write(registry().revocation_count());
                self.emit(PendingOverrideRecoveryEvent { new_pubkey, ready_at });
            } else {
                let mut contract = self.get_contract_mut();
                contract.apply_recovery(new_pubkey, signature);
                self.Social_last_recovery.write(get_block_timestamp());

                self.emit(RecoveredEvent { new_pubkey });
            }
        }

        fn identity(self: @ComponentState<TContractState>) -> felt252 {
            self.Social_identity.read()
        }

        fn finalize_override_recovery(
            ref self: ComponentState<TContractState>, new_pubkey: felt252, signature: Span<felt252>,
        ) {
            let current_pubkey = self.get_contract().recovery_anchor();

            let pending_recovery = self.Social_pending_recovery.read();
            assert(pending_recovery != 0, 'NO_PENDING_RECOVERY');
            assert(
                pending_recovery == poseidon_hash_span([new_pubkey, current_pubkey].span()),
                'PENDING_RECOVERY_MISSMATCH',
            );

            let ready_at = self.Social_pending_ready_at.read();
            assert(get_block_timestamp() >= ready_at, 'PENDING_RECOVERY_NOT_READY');
            assert(not_expired(ready_at), 'PENDING_RECOVERY_EXPIRED');
            // A key or aud removed since the override was queued cancels it.
            assert(not_revoked_since_queued(@self), 'REVOKED_SINCE_PENDING');

            // Clear before the key change, so the on_key_changed hook sees nothing to cancel.
            clear_pending(ref self);
            let mut contract = self.get_contract_mut();
            contract.apply_recovery(new_pubkey, signature);

            self.Social_last_recovery.write(get_block_timestamp());

            self.emit(RecoveredEvent { new_pubkey });
        }

        fn cancel_override_recovery(ref self: ComponentState<TContractState>) {
            let caller = get_caller_address();
            assert(caller == get_contract_address(), 'Account: unauthorized');
            // Kamui: a record that expired or was revoked is still stored, and can still be
            // cancelled.
            assert(self.Social_pending_recovery.read() != 0, 'NO_PENDING_RECOVERY');

            // Kamui: with a waiting period in force, cancelling an override refuses the login
            // proofs made so far too: one may be meant for the moment the period ends.
            if self.Social_pending_is_login.read() || login_delay(@self) != 0 {
                self.Social_login_after_block.write(get_block_number());
            }
            clear_pending(ref self);
            // Kamui: from here an override proof needs a later base block, and `prove_jwt` a token
            // issued later.
            self.Social_override_after_block.write(get_block_number());
            self.Social_last_recovery.write(get_block_timestamp());
            self.emit(PendingOverrideRecoveryCanceledEvent {});
        }
    }

    #[embeddable_as(PendingOverrideRecoveryImpl)]
    impl PendingOverrideRecoveryView<
        TContractState, +HasComponent<TContractState>,
    > of IPendingOverrideRecovery<ComponentState<TContractState>> {
        fn get_pending_override_recovery(
            self: @ComponentState<TContractState>,
        ) -> PendingOverrideRecovery {
            let recovery_hash = self.Social_pending_recovery.read();
            let ready_at = self.Social_pending_ready_at.read();
            let live = recovery_hash != 0
                && not_expired(ready_at)
                && not_revoked_since_queued(self);
            PendingOverrideRecovery { ready_at, recovery_hash, live }
        }
    }

    #[embeddable_as(LoginDelayImpl)]
    impl LoginDelays<
        TContractState, +HasComponent<TContractState>, +Drop<TContractState>,
    > of ILoginDelay<ComponentState<TContractState>> {
        fn set_login_delay(ref self: ComponentState<TContractState>, delay: u64) {
            assert(get_caller_address() == get_contract_address(), 'Account: unauthorized');
            assert(
                delay == 0 || (delay >= MIN_LOGIN_DELAY && delay <= MAX_LOGIN_DELAY),
                'LOGIN_DELAY_OUT_OF_RANGE',
            );
            settle_login_delay(ref self);
            let current = self.Social_login_delay.read();
            if delay == current {
                assert(self.Social_login_delay_at.read() != 0, 'LOGIN_DELAY_UNCHANGED');
                drop_login_delay_request(ref self);
                return;
            }
            let wait = if current > LOGIN_DELAY_NOTICE {
                current
            } else {
                LOGIN_DELAY_NOTICE
            };
            let next_at = get_block_timestamp() + wait;
            self.Social_login_delay_next.write(delay);
            self.Social_login_delay_at.write(next_at);
            self.emit(LoginDelayRequestedEvent { delay: current, next_delay: delay, next_at });
        }

        fn get_login_delay(self: @ComponentState<TContractState>) -> LoginDelay {
            let next_at = self.Social_login_delay_at.read();
            let waits = next_at > get_block_timestamp();
            LoginDelay {
                delay: login_delay(self),
                next_delay: if waits {
                    self.Social_login_delay_next.read()
                } else {
                    0
                },
                next_at: if waits {
                    next_at
                } else {
                    0
                },
                pending_is_login: self.Social_pending_is_login.read(),
            }
        }
    }

    #[generate_trait]
    pub impl InternalSocialComponentImpl<
        TContractState,
        +HasComponent<TContractState>,
        impl SRC5: SRC5Component::HasComponent<TContractState>,
        +Drop<TContractState>,
    > of InternalSocialComponentTrait<TContractState> {
        fn initializer(
            ref self: ComponentState<TContractState>, aud: ByteArray, identity: felt252,
        ) {
            let mut src5_component = get_dep_component_mut!(ref self, SRC5);
            src5_component.register_interface(SOCIAL_COMPONENT_ID);

            self.Social_original_aud.write(aud);
            self.Social_identity.write(identity);
        }

        /// Kamui: everything this component stores except `identity`, which has its own view: one
        /// hash for the state check of an upgrade. A later class must hash the same values in this
        /// order. The values that came with version 2 are left out while they are all zero, as they
        /// are in an account that comes from version 1: both classes must then give the same hash.
        fn login_state(self: @ComponentState<TContractState>) -> felt252 {
            let mut parts: Array<felt252> = array![
                self.Social_last_recovery.read().into(), self.Social_pending_recovery.read(),
                self.Social_pending_ready_at.read().into(),
                self.Social_pending_revocation_count.read().into(),
                self.Social_proofs_after_block.read().into(),
                self.Social_override_after_block.read().into(),
            ];
            self.Social_original_aud.read().serialize(ref parts);
            let added: Array<felt252> = array![
                self.Social_login_delay.read().into(), self.Social_login_delay_next.read().into(),
                self.Social_login_delay_at.read().into(),
                self.Social_pending_is_login.read().into(),
                self.Social_login_after_block.read().into(),
            ];
            if added.span() != array![0, 0, 0, 0, 0].span() {
                parts.append_span(added.span());
            }
            poseidon_hash_span(parts.span())
        }

        /// Kamui: refuses every proof made up to and including this block: it ran the class being
        /// replaced.
        fn refuse_earlier_proofs(ref self: ComponentState<TContractState>) {
            self.Social_proofs_after_block.write(get_block_number());
        }

        /// The contract must call this after every public key change, including the plain
        /// `set_public_key` entry point. A pending override is bound to the key it was proven
        /// against; if the key is ever reused, a stale record would become valid again.
        fn on_key_changed(ref self: ComponentState<TContractState>) {
            // Kamui: a token issued before the change makes no proof after it (`STALE_IAT`).
            self.Social_last_recovery.write(get_block_timestamp());
            if self.Social_pending_recovery.read() != 0 {
                clear_pending(ref self);
                self.emit(PendingOverrideRecoveryCanceledEvent {});
            }
            // Kamui: a waiting period in force stays. One that was only asked for was asked by the
            // previous owner set.
            settle_login_delay(ref self);
            if self.Social_login_delay_at.read() != 0 {
                drop_login_delay_request(ref self);
            }
        }
    }

    fn registry() -> IJwkRegistryDispatcher {
        IJwkRegistryDispatcher { contract_address: JWK_REGISTRY_ADDRESS }
    }

    /// Kamui: this and the next are shared by `finalize_override_recovery` and the view.
    fn not_expired(ready_at: u64) -> bool {
        get_block_timestamp() <= ready_at + FINALIZE_WINDOW
    }

    fn not_revoked_since_queued<TContractState, +HasComponent<TContractState>>(
        self: @ComponentState<TContractState>,
    ) -> bool {
        self.Social_pending_revocation_count.read() == registry().revocation_count()
    }

    fn clear_pending<TContractState, +HasComponent<TContractState>>(
        ref self: ComponentState<TContractState>,
    ) {
        self.Social_pending_recovery.write(0);
        self.Social_pending_ready_at.write(0);
        self.Social_pending_is_login.write(false);
    }

    /// Kamui: the waiting period in force now.
    fn login_delay<TContractState, +HasComponent<TContractState>>(
        self: @ComponentState<TContractState>,
    ) -> u64 {
        let next_at = self.Social_login_delay_at.read();
        if next_at != 0 && get_block_timestamp() >= next_at {
            self.Social_login_delay_next.read()
        } else {
            self.Social_login_delay.read()
        }
    }

    /// Kamui: stores a period whose time has come as the one in force. Changes no answer.
    fn settle_login_delay<TContractState, +HasComponent<TContractState>>(
        ref self: ComponentState<TContractState>,
    ) {
        let next_at = self.Social_login_delay_at.read();
        if next_at != 0 && get_block_timestamp() >= next_at {
            self.Social_login_delay.write(self.Social_login_delay_next.read());
            self.Social_login_delay_next.write(0);
            self.Social_login_delay_at.write(0);
        }
    }

    fn drop_login_delay_request<TContractState, +HasComponent<TContractState>>(
        ref self: ComponentState<TContractState>,
    ) {
        self.Social_login_delay_next.write(0);
        self.Social_login_delay_at.write(0);
        let delay = self.Social_login_delay.read();
        self.emit(LoginDelayRequestedEvent { delay, next_delay: 0, next_at: 0 });
    }
}
