//! EIP-712 secp256k1 verifier class: `eth_signTypedData_v4` from MetaMask and every other EVM
//! wallet, checked on chain.
//!
//! `personal_sign` shows the user a hex blob. Typed data shows named fields, so the user can
//! read what the signature is for. The account passes in a message hash; the verifier wraps it
//! in Kamui's EIP-712 domain, bound to this chain and this account, and recovers the key
//! against the final hash:
//!
//!     domain_separator = keccak256(DOMAIN_TYPEHASH || NAME_HASH || VERSION_HASH
//!                                  || chainId as uint256 || salt as bytes32)
//!     struct_hash      = keccak256(MSG_TYPEHASH || message_hash as bytes32)
//!     digest           = keccak256("\x19\x01" || domain_separator || struct_hash)
//!     (r, s, v)        = secp256k1_sign(digest)
//!
//! Domain: `EIP712Domain(string name,string version,uint256 chainId,bytes32 salt)`. The Starknet
//! chain id is the felt of its short string ('SN_MAIN' is 0x534e5f4d41494e), as uint256. The
//! account address travels in `salt`, not in `verifyingContract`: a Starknet address is up to
//! 252 bits and fits `bytes32`, while a 20-byte `verifyingContract` would not hold it and ethers
//! would try to resolve it as an ENS name. Both come from the execution context
//! (`get_tx_info().chain_id` and `get_contract_address()`, the account the class runs inside),
//! so a signature is valid for one account on one chain.
//!
//! Struct: `MessageHash(bytes32 hash)`, with `hash` the message hash the account asked to be
//! signed, as 32 big-endian bytes.
//!
//! What the wallet popup shows for a Kamui account on mainnet:
//!
//!     Domain
//!       name:     Kamui
//!       version:  1
//!       chainId:  23448594291968334                (0x534e5f4d41494e, 'SN_MAIN')
//!       salt:     0x0000...<the Kamui account address, 32 bytes>
//!     MessageHash
//!       hash:     0x<the message hash, 32 bytes>
//!
//! The four type hashes are keccak256 of the strings in their doc comments, recomputed with
//! @noble/hashes; `tests/secp256k1_fixture.cairo` pins them with a reference signature. A change
//! to the domain or the struct must change the constants with it, or wallets would render one
//! thing and the verifier check another.
//!
//! Pubkey: `[x_low, x_high, y_low, y_high]`, the secp256k1 point as two u256 in u128 halves.
//! Signature: `[r_low, r_high, s_low, s_high, y_parity]`, five felts, consumed completely.
//! `y_parity` is `v - 27` for a wallet that returns `v` in {27, 28}.
//!
//! Checks, in order of cost (any failure returns false):
//!   1. shapes: four pubkey felts and five signature felts, each one within u128 range, and
//!      `y_parity` in {0, 1}
//!   2. pubkey coordinates below the field prime and not both zero
//!   3. r and s in (0, n), with n the secp256k1 group order
//!   4. s in low form (`s <= n / 2`), as wallets produce (EIP-2)
//!   5. the EIP-712 digest for this chain and account, recovery, then comparison with the
//!      stored point
//!
//! Ported from haycarlitos/shhh-wallet-cairo `src/signer/eip712_secp256k1/verifier.cairo`
//! (MIT), with the Kamui domain name, the r/s range and low-s checks and the coordinate range
//! check added through the shared secp256k1 helpers.
use core::integer::u128_byte_reverse;
use core::keccak::{compute_keccak_byte_array, keccak_u256s_be_inputs};

/// keccak256("EIP712Domain(string name,string version,uint256 chainId,bytes32 salt)")
pub const DOMAIN_TYPEHASH: u256 =
    0xa604fff5a27d5951f334ccda7abff3286a8af29caeeb196a6f2b40a1dce7612b;
/// keccak256("Kamui")
pub const NAME_HASH: u256 = 0x49b0c98995079c0090c8644f933868755b9d3d3d375ea5913a9ce7fc1c8b5536;
/// keccak256("1")
pub const VERSION_HASH: u256 = 0xc89efdaa54c0f20c7adf612882df0950f5a951637e0307cdcb4c672f298b8bc6;
/// keccak256("MessageHash(bytes32 hash)")
pub const MSG_TYPEHASH: u256 = 0xddbb42c14c926ce2b204d00ecc48d770e111c85fe954c1bbbb4a7f6f4b2fbbb9;

/// `keccak256(DOMAIN_TYPEHASH || NAME_HASH || VERSION_HASH || chain_id || account)`, five
/// 32-byte words.
pub fn domain_separator(chain_id: felt252, account: felt252) -> u256 {
    let chain: u256 = chain_id.into();
    let salt: u256 = account.into();
    keccak_be([DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, chain, salt].span())
}

/// `keccak256(MSG_TYPEHASH || message_hash)`, two 32-byte words.
pub fn struct_hash(message_hash: felt252) -> u256 {
    let value: u256 = message_hash.into();
    keccak_be([MSG_TYPEHASH, value].span())
}

/// `keccak256("\x19\x01" || domain_separator || struct_hash)`: what the wallet signs for
/// `message_hash` on behalf of `account` on `chain_id`. 66 bytes, so the byte-array keccak.
pub fn eip712_digest(chain_id: felt252, account: felt252, message_hash: felt252) -> u256 {
    let domain = domain_separator(chain_id, account);
    let message = struct_hash(message_hash);
    let mut buf: ByteArray = "\x19\x01";
    buf.append_word(domain.high.into(), 16);
    buf.append_word(domain.low.into(), 16);
    buf.append_word(message.high.into(), 16);
    buf.append_word(message.low.into(), 16);
    to_be(compute_keccak_byte_array(@buf))
}

/// keccak256 of whole big-endian words, as the big-endian integer Ethereum tooling treats a
/// digest as.
fn keccak_be(inputs: Span<u256>) -> u256 {
    to_be(keccak_u256s_be_inputs(inputs))
}

/// The core keccak returns the digest bytes read little-endian; swap to big-endian.
fn to_be(le: u256) -> u256 {
    u256 { low: u128_byte_reverse(le.high), high: u128_byte_reverse(le.low) }
}

#[starknet::contract]
pub mod EIP712Secp256k1Verifier {
    use starknet::{get_contract_address, get_tx_info};
    use crate::signer::interface::{ISigner, KIND_EIP712_SECP256K1};
    use crate::signer::secp256k1::{is_on_curve, read_point, read_signature, recovers_to};
    use super::eip712_digest;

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
            let (x, y) = match read_point(pubkey) {
                Option::Some(p) => p,
                Option::None => { return false; },
            };
            let sig = match read_signature(signature) {
                Option::Some(s) => s,
                Option::None => { return false; },
            };
            // Under a library call these are the account's chain and address.
            let chain_id = get_tx_info().unbox().chain_id;
            let account: felt252 = get_contract_address().into();
            recovers_to(eip712_digest(chain_id, account, message_hash), sig, x, y)
        }

        fn kind(self: @ContractState) -> felt252 {
            KIND_EIP712_SECP256K1
        }

        /// Four u128 halves, coordinates below the field prime, and the point on the curve.
        fn validate_pubkey(self: @ContractState, pubkey: Span<felt252>) -> bool {
            match read_point(pubkey) {
                Option::Some((x, y)) => is_on_curve(x, y),
                Option::None => false,
            }
        }
    }
}
