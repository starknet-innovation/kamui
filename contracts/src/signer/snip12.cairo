//! SNIP-12 (revision 1) constants and hashes for the messages Kamui asks external signers to
//! sign: an owner approval by a Starknet wallet, and a guardian's recovery approval.
//!
//! The type hashes are `starknet_keccak` of the SNIP-12 type strings and are recomputed by
//! `scripts/gen-snip12-fixture.mjs` with starknet.js; a test compares both.
use core::poseidon::poseidon_hash_span;

/// `starknet_keccak("StarknetDomain"("name":"shortstring","version":"shortstring","chainId":"shortstring","revision":"shortstring"))`
pub const STARKNET_DOMAIN_TYPE_HASH_REV1: felt252 =
    0x1ff2f602e42168014d405a94f75e8a93d640751d71d16311266e140d8b0a210;

/// SNIP-12 message prefix.
pub const STARKNET_MESSAGE_PREFIX: felt252 = 'StarkNet Message';

/// Domain shared by every Kamui typed-data message: `{ name: 'Kamui', version: 1, chainId,
/// revision: 1 }`. starknet.js encodes the shortstrings "1" as the felt 1.
pub const DOMAIN_NAME: felt252 = 'Kamui';
pub const DOMAIN_VERSION: felt252 = 1;
pub const DOMAIN_REVISION: felt252 = 1;

/// `"Approval"("Wallet":"ContractAddress","Hash":"felt")`: a Starknet wallet approving `Hash`
/// for the Kamui account `Wallet`. Same type as the SHHH approval, under Kamui's domain.
pub const APPROVAL_TYPE_HASH: felt252 =
    0x19ab981aa7f552862f5b614248684a1e633f8749ad277aab3c8871a65db9b3b;

/// `"GuardianRecovery"("Account":"ContractAddress","Anchor":"felt","GuardiansVersion":"u128",
/// "RecoveryNonce":"u128","NewOwner":"felt","ExpiresAt":"timestamp")`. Filled in by
/// `scripts/gen-snip12-fixture.mjs`; see `tests/test_guardians.cairo`.
pub const GUARDIAN_RECOVERY_TYPE_HASH: felt252 =
    0x24b9582f7e32282e643a2506c22e12cec61f32d3a5ac823d1bb844a656c7a43;

pub fn domain_hash(chain_id: felt252) -> felt252 {
    poseidon_hash_span(
        array![
            STARKNET_DOMAIN_TYPE_HASH_REV1, DOMAIN_NAME, DOMAIN_VERSION, chain_id, DOMAIN_REVISION,
        ]
            .span(),
    )
}

/// The hash a Starknet wallet at `signer_account` signs with `wallet_signTypedData` to approve
/// `message_hash` for the Kamui account `wallet`.
pub fn approval_hash(
    chain_id: felt252, wallet: felt252, signer_account: felt252, message_hash: felt252,
) -> felt252 {
    let struct_hash = poseidon_hash_span(array![APPROVAL_TYPE_HASH, wallet, message_hash].span());
    poseidon_hash_span(
        array![STARKNET_MESSAGE_PREFIX, domain_hash(chain_id), signer_account, struct_hash].span(),
    )
}
