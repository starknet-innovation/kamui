//! Timelocked operations: a proposal is recorded with the hash of what it will do, becomes
//! executable after its timelock and expires two weeks later. Used by the verifier registry and
//! by the guardian set. Owner changes are not timelocked (plan D4); only what is new is.
//!
//! Every proposal belongs to the owner set that made it: it records the current generation, and
//! the embedding account bumps the generation on every change of the owner set, so a proposal
//! made by a key that was since removed (or before a new key joined) cannot be executed. The
//! surviving owners propose it again if they still want it.
//!
//! Ported from haycarlitos/shhh-wallet-cairo `src/governance/` (MIT, see THIRD_PARTY.md), with
//! prefixed storage names, no per-kind constants (the caller passes the timelock) and the
//! generation check.
/// Two days: adding a verifier class or a guardian, changing the guardian threshold.
pub const TIMELOCK_ADD: u64 = 172_800;
/// One day: removing a verifier class or a guardian.
pub const TIMELOCK_REMOVE: u64 = 86_400;
/// How long an executable proposal stays executable.
pub const OP_EXPIRY: u64 = 1_209_600;

#[derive(Drop, Copy, Serde, PartialEq, Debug, starknet::Store)]
pub struct PendingOp {
    /// What the operation does, as a short string (`'ADD_VERIFIER'`, `'ADD_GUARDIAN'`, ...).
    pub kind: felt252,
    /// Poseidon of the operation's arguments. Execution recomputes and compares it.
    pub payload: felt252,
    pub proposed_at: u64,
    pub valid_after: u64,
    pub expires_at: u64,
    pub executed: bool,
    pub cancelled: bool,
    /// Owner set generation at proposal. Execution requires the generation to be unchanged.
    pub generation: u64,
}

#[starknet::interface]
pub trait IPendingOps<TContractState> {
    fn get_pending_op(self: @TContractState, op_id: felt252) -> PendingOp;
    /// Goes up at every owner change. An op from a lower generation is dead.
    fn get_pending_generation(self: @TContractState) -> u64;
}

#[starknet::component]
pub mod PendingOpsComponent {
    use core::poseidon::poseidon_hash_span;
    use starknet::get_block_timestamp;
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess,
        StoragePointerWriteAccess,
    };
    use super::{IPendingOps, OP_EXPIRY, PendingOp};

    #[storage]
    pub struct Storage {
        pub Pending_ops: Map<felt252, PendingOp>,
        /// `poseidon([kind, payload])` -> id of the op proposed for it last, so the same change
        /// is never pending twice.
        pub Pending_live: Map<felt252, felt252>,
        /// Number of proposals made so far; part of every op id.
        pub Pending_count: u64,
        /// Bumped by `on_owners_changed`. An op from an older generation is dead.
        pub Pending_generation: u64,
    }

    #[event]
    #[derive(Drop, Debug, PartialEq, starknet::Event)]
    pub enum Event {
        OpProposed: OpProposed,
        OpExecuted: OpExecuted,
        OpCancelled: OpCancelled,
    }

    #[derive(Drop, Debug, PartialEq, starknet::Event)]
    pub struct OpProposed {
        #[key]
        pub op_id: felt252,
        #[key]
        pub kind: felt252,
        pub payload: felt252,
        pub valid_after: u64,
        pub expires_at: u64,
        pub generation: u64,
    }

    #[derive(Drop, Debug, PartialEq, starknet::Event)]
    pub struct OpExecuted {
        #[key]
        pub op_id: felt252,
        #[key]
        pub kind: felt252,
    }

    #[derive(Drop, Debug, PartialEq, starknet::Event)]
    pub struct OpCancelled {
        #[key]
        pub op_id: felt252,
        #[key]
        pub kind: felt252,
    }

    pub mod Errors {
        pub const NOT_FOUND: felt252 = 'Ops: unknown op';
        pub const NOT_READY: felt252 = 'Ops: timelock not met';
        pub const EXPIRED: felt252 = 'Ops: expired';
        pub const DONE: felt252 = 'Ops: already executed';
        pub const CANCELLED: felt252 = 'Ops: cancelled';
        pub const WRONG_KIND: felt252 = 'Ops: wrong kind';
        pub const WRONG_PAYLOAD: felt252 = 'Ops: payload mismatch';
        pub const DUPLICATE: felt252 = 'Ops: already pending';
        pub const OWNERS_CHANGED: felt252 = 'Ops: owners changed';
    }

    #[embeddable_as(PendingOpsImpl)]
    impl PendingOps<
        TContractState, +HasComponent<TContractState>, +Drop<TContractState>,
    > of IPendingOps<ComponentState<TContractState>> {
        fn get_pending_generation(self: @ComponentState<TContractState>) -> u64 {
            self.Pending_generation.read()
        }

        fn get_pending_op(self: @ComponentState<TContractState>, op_id: felt252) -> PendingOp {
            self.Pending_ops.read(op_id)
        }
    }

    #[generate_trait]
    pub impl InternalImpl<
        TContractState, +HasComponent<TContractState>, +Drop<TContractState>,
    > of InternalTrait<TContractState> {
        /// Records a proposal and returns its id. The id depends on the kind, the payload and
        /// the proposal count, so the same change proposed twice gets two ids; `propose`
        /// refuses the second while the first is still pending (`DUPLICATE`). The op records
        /// the current owner set generation.
        fn propose(
            ref self: ComponentState<TContractState>,
            kind: felt252,
            payload: felt252,
            timelock: u64,
        ) -> felt252 {
            let now = get_block_timestamp();
            let count = self.Pending_count.read();
            let generation = self.Pending_generation.read();
            // One live proposal per (kind, payload).
            let live_id = self.live_op_id(kind, payload);
            assert(live_id == 0, Errors::DUPLICATE);
            let op_id = poseidon_hash_span(array![kind, payload, count.into()].span());
            let op = PendingOp {
                kind,
                payload,
                proposed_at: now,
                valid_after: now + timelock,
                expires_at: now + timelock + OP_EXPIRY,
                executed: false,
                cancelled: false,
                generation,
            };
            self.Pending_ops.write(op_id, op);
            self.Pending_live.write(live_key(kind, payload), op_id);
            self.Pending_count.write(count + 1);
            self
                .emit(
                    OpProposed {
                        op_id,
                        kind,
                        payload,
                        valid_after: op.valid_after,
                        expires_at: op.expires_at,
                        generation,
                    },
                );
            op_id
        }

        /// The op must exist, be of `kind`, carry `payload`, not be executed or cancelled, come
        /// from the current owner set generation, be past its timelock and not expired. Marks
        /// it executed.
        fn execute(
            ref self: ComponentState<TContractState>,
            op_id: felt252,
            kind: felt252,
            payload: felt252,
        ) {
            let mut op = self.Pending_ops.read(op_id);
            assert(op.kind != 0, Errors::NOT_FOUND);
            assert(op.kind == kind, Errors::WRONG_KIND);
            assert(op.payload == payload, Errors::WRONG_PAYLOAD);
            assert(!op.executed, Errors::DONE);
            assert(!op.cancelled, Errors::CANCELLED);
            assert(op.generation == self.Pending_generation.read(), Errors::OWNERS_CHANGED);
            let now = get_block_timestamp();
            assert(now >= op.valid_after, Errors::NOT_READY);
            assert(now <= op.expires_at, Errors::EXPIRED);
            op.executed = true;
            self.Pending_ops.write(op_id, op);
            self.release_live(kind, payload, op_id);
            self.emit(OpExecuted { op_id, kind });
        }

        /// Cancels a pending op. Executed or cancelled ops cannot be cancelled again. An op
        /// from an older generation can still be cancelled, for bookkeeping.
        fn cancel(ref self: ComponentState<TContractState>, op_id: felt252) {
            let mut op = self.Pending_ops.read(op_id);
            assert(op.kind != 0, Errors::NOT_FOUND);
            assert(!op.executed, Errors::DONE);
            assert(!op.cancelled, Errors::CANCELLED);
            op.cancelled = true;
            self.Pending_ops.write(op_id, op);
            self.release_live(op.kind, op.payload, op_id);
            self.emit(OpCancelled { op_id, kind: op.kind });
        }

        /// The owner set changed. Every proposal made so far is dead: it cannot execute and no
        /// longer blocks the same change from being proposed again.
        fn on_owners_changed(ref self: ComponentState<TContractState>) {
            self.Pending_generation.write(self.Pending_generation.read() + 1);
        }

        fn read_op(self: @ComponentState<TContractState>, op_id: felt252) -> PendingOp {
            self.Pending_ops.read(op_id)
        }

        /// Cancels the live op for `(kind, payload)` if it was proposed before `changed_at`: for
        /// the caller it is dead, so it must not block the same change from being proposed again.
        fn drop_older(
            ref self: ComponentState<TContractState>,
            kind: felt252,
            payload: felt252,
            changed_at: u64,
        ) {
            let live = self.live_op_id(kind, payload);
            if live != 0 && self.Pending_ops.read(live).proposed_at < changed_at {
                self.cancel(live);
            }
        }

        /// The id of the live (not executed, not cancelled, not expired, same owner set
        /// generation) op for `(kind, payload)`, or 0.
        fn live_op_id(
            self: @ComponentState<TContractState>, kind: felt252, payload: felt252,
        ) -> felt252 {
            let op_id = self.Pending_live.read(live_key(kind, payload));
            if op_id == 0 {
                return 0;
            }
            let op = self.Pending_ops.read(op_id);
            if op.executed
                || op.cancelled
                || get_block_timestamp() > op.expires_at
                || op.generation != self.Pending_generation.read() {
                return 0;
            }
            op_id
        }

        /// Clears the live pointer for `(kind, payload)` only while it still names `op_id`.
        /// After the op expired, a newer proposal may own the pointer; it must not be dropped
        /// by executing or cancelling the old one.
        fn release_live(
            ref self: ComponentState<TContractState>,
            kind: felt252,
            payload: felt252,
            op_id: felt252,
        ) {
            let key = live_key(kind, payload);
            if self.Pending_live.read(key) == op_id {
                self.Pending_live.write(key, 0);
            }
        }
    }

    fn live_key(kind: felt252, payload: felt252) -> felt252 {
        poseidon_hash_span(array![kind, payload].span())
    }
}
