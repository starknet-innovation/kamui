//! STARK signatures from Starknet browser wallets (Bramble, Braavos, Ready, OpenZeppelin
//! accounts) through `wallet_signTypedData`.
//!
//! A browser wallet never signs a raw hash: SNIP-12 folds the signing account's own address
//! into the hash. So the account wraps the hash it wants approved in Kamui's `Approval` typed
//! data and this class checks the STARK ECDSA over that wrapper. It is the Starknet twin of an
//! EIP-712 verifier.
//!
//! Pubkey: `[stark_pubkey, signer_account]`. The signer is bound to its key; if the wallet
//! rotates its key, the user registers the new one. The signer account need not be deployed
//! (counterfactual wallets work), so nothing is read from it.
//! Signature: `[r, s]`. Off-chain code normalizes wallet-specific shapes first (Ready returns
//! `[1, 0, pubkey, r, s]`).
//!
//! Ported from haycarlitos/shhh-wallet-cairo `src/signer/stark_snip12/verifier.cairo` (MIT),
//! with Kamui's SNIP-12 domain.

#[starknet::contract]
pub mod StarkSnip12Verifier {
    use core::ecdsa::check_ecdsa_signature;
    use starknet::{get_contract_address, get_tx_info};
    use crate::signer::interface::{ISigner, KIND_STARK_SNIP12};
    use crate::signer::snip12::approval_hash;
    use crate::signer::stark::is_in_stark_range;

    #[storage]
    struct Storage {}

    #[abi(embed_v0)]
    impl ISignerImpl of ISigner<ContractState> {
        fn verify(
            self: @ContractState,
            message_hash: felt252,
            pubkey: Span<felt252>,
            signature: Span<felt252>,
        ) -> bool {
            if pubkey.len() != 2 || signature.len() != 2 {
                return false;
            }
            let stark_pubkey = *pubkey.at(0);
            let signer_account = *pubkey.at(1);
            let r = *signature.at(0);
            let s = *signature.at(1);
            if !is_in_stark_range(r) || !is_in_stark_range(s) {
                return false;
            }
            // Runs inside the account through a library call, so `get_contract_address` is
            // the Kamui account: the approval only works for this wallet, on this chain.
            let chain_id = get_tx_info().unbox().chain_id;
            let wallet: felt252 = get_contract_address().into();
            let hash = approval_hash(chain_id, wallet, signer_account, message_hash);
            check_ecdsa_signature(hash, stark_pubkey, r, s)
        }

        fn kind(self: @ContractState) -> felt252 {
            KIND_STARK_SNIP12
        }

        /// Both felts non-zero.
        fn validate_pubkey(self: @ContractState, pubkey: Span<felt252>) -> bool {
            pubkey.len() == 2 && *pubkey.at(0) != 0 && *pubkey.at(1) != 0
        }
    }
}
