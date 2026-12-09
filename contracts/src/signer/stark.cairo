//! STARK-curve ECDSA verifier class. Owners of kind `STARK` are checked directly by the account
//! on the plain `[r, s]` path; this class exists so the registry lists every kind the account
//! accepts, so `validate_pubkey` has one home per kind, and so tagged envelopes work for every
//! kind the same way.
//!
//! Ported from haycarlitos/shhh-wallet-cairo `src/signer/stark/verifier.cairo` (MIT).

/// Order of the STARK curve. `r` and `s` must be in `(0, ORDER)`.
pub const STARK_CURVE_ORDER: felt252 =
    0x800000000000010ffffffffffffffffb781126dcae7b2321e66a241adc64d2f;

/// `0 < v < STARK_CURVE_ORDER`.
pub fn is_in_stark_range(v: felt252) -> bool {
    if v == 0 {
        return false;
    }
    let v_u256: u256 = v.into();
    let order: u256 = STARK_CURVE_ORDER.into();
    v_u256 < order
}

#[starknet::contract]
pub mod StarkVerifier {
    use core::ecdsa::check_ecdsa_signature;
    use crate::signer::interface::{ISigner, KIND_STARK};
    use super::is_in_stark_range;

    #[storage]
    struct Storage {}

    #[abi(embed_v0)]
    impl ISignerImpl of ISigner<ContractState> {
        /// pubkey `[pk]`, signature `[r, s]`.
        fn verify(
            self: @ContractState,
            message_hash: felt252,
            pubkey: Span<felt252>,
            signature: Span<felt252>,
        ) -> bool {
            if pubkey.len() != 1 || signature.len() != 2 {
                return false;
            }
            let r = *signature.at(0);
            let s = *signature.at(1);
            if !is_in_stark_range(r) || !is_in_stark_range(s) {
                return false;
            }
            check_ecdsa_signature(message_hash, *pubkey.at(0), r, s)
        }

        fn kind(self: @ContractState) -> felt252 {
            KIND_STARK
        }

        /// One non-zero felt. Off-curve values fail at verify time.
        fn validate_pubkey(self: @ContractState, pubkey: Span<felt252>) -> bool {
            pubkey.len() == 1 && *pubkey.at(0) != 0
        }
    }
}
