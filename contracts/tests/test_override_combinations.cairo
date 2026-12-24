//! Override recoveries with a real token, and across an upgrade.
use kamui::jwt::registry::IJwkRegistryDispatcherTrait;
use kamui::jwt::types::{Issuer, JwtPayload, JwtPayloadTrait};
use kamui::owners::IOwnersDispatcherTrait;
use kamui::social::component::{
    ISocialRecoverableDispatcher, ISocialRecoverableDispatcherTrait,
    ISocialRecoverableSafeDispatcher, ISocialRecoverableSafeDispatcherTrait,
};
use snforge_std::signature::stark_curve::StarkCurveKeyPairImpl;
use snforge_std::{
    load, start_cheat_block_number, start_cheat_block_timestamp_global, start_cheat_caller_address,
    start_cheat_proof_facts, stop_cheat_caller_address,
};
use starknet::ContractAddress;
use super::test_rsa4096::{deploy_owned, facts_of};
use super::test_sessions::{Env, deploy_registry, owner_key, owners, recovery_facts_at, setup};
use super::test_upgrade::upgraded;
use super::upstream_test_prove_jwt::token;

/// The fixture token (tests/data/test_jwt.txt) is issued at 1,000,000 and names key 0x222.
pub const IAT: u64 = 1_000_000;
const NEW_KEY: felt252 = 0x222;

fn identity(aud: ByteArray) -> felt252 {
    JwtPayload { iss: "https://accounts.google.com", aud, sub: "sub-1", nonce: 0, exp: 0, iat: 0 }
        .identity(0)
}

/// An account of `aud`, with an owner since long before the token, and a registry that trusts the
/// token's key.
pub fn account_for(aud: ByteArray, now: u64) -> ContractAddress {
    start_cheat_block_timestamp_global(IAT - 1_000);
    deploy_registry().set_key(Issuer::Google, "test-kid", token().key);
    let account = deploy_owned(aud.clone(), identity(aud), owner_key());
    start_cheat_block_timestamp_global(now);
    account
}

#[feature("safe_dispatcher")]
pub fn prove(account: ContractAddress) -> felt252 {
    let t = token();
    stop_cheat_caller_address(account);
    match (ISocialRecoverableSafeDispatcher { contract_address: account })
        .prove_jwt(t.header, t.payload, "test-kid", t.hint, NEW_KEY, 0x333, 0) {
        Ok(_) => 'OK',
        Err(e) => *e.at(0),
    }
}

#[feature("safe_dispatcher")]
fn recover(account: ContractAddress, facts: Span<felt252>, block: u64) -> felt252 {
    start_cheat_proof_facts(account, facts);
    start_cheat_block_number(account, block);
    stop_cheat_caller_address(account);
    match (ISocialRecoverableSafeDispatcher { contract_address: account })
        .recover(NEW_KEY, array![].span()) {
        Ok(_) => 'OK',
        Err(e) => *e.at(0),
    }
}

fn cancel(account: ContractAddress) {
    start_cheat_caller_address(account, account);
    ISocialRecoverableDispatcher { contract_address: account }.cancel_override_recovery();
}

/// Queues an override recovery on an account of `aud`, in block 60 with base block 50.
fn queue(account: ContractAddress, aud: ByteArray) {
    let anchor = owners(account).get_owners_anchor();
    assert_eq!(recover(account, facts_of(account, identity(aud), anchor, 50, 1), 60), 'OK');
    assert!(pending(account) != 0);
}

fn pending(account: ContractAddress) -> felt252 {
    *load(account, selector!("Social_pending_recovery"), 1).at(0)
}

/// With the real `prove_jwt`: after a cancel a token issued before it makes no new proof.
#[test]
fn a_token_issued_before_a_cancel_makes_no_new_override_proof() {
    let account = account_for("original", IAT + 100);
    assert_eq!(prove(account), 'OK');
    let anchor = owners(account).get_owners_anchor();
    assert_eq!(recover(account, facts_of(account, identity("original"), anchor, 50, 1), 60), 'OK');
    cancel(account);
    start_cheat_block_timestamp_global(IAT + 200);
    assert_eq!(prove(account), 'STALE_IAT');
}

/// The same on the normal path: a token older than the cancel is refused.
#[test]
fn a_cancel_also_refuses_an_older_token_on_the_normal_path() {
    let account = account_for("aud", IAT + 100);
    queue(account, "aud");
    // Queueing alone leaves the token good: it is the cancel that refuses it.
    assert_eq!(prove(account), 'OK');
    cancel(account);
    assert_eq!(prove(account), 'STALE_IAT');
}

/// `iat` must be strictly later than the cancel.
#[test]
fn a_cancel_in_the_second_of_the_token_refuses_it_and_one_before_does_not() {
    let account = account_for("original", IAT);
    queue(account, "original");
    cancel(account);
    start_cheat_block_timestamp_global(IAT + 1);
    assert_eq!(prove(account), 'STALE_IAT');
}
#[test]
fn a_cancel_one_second_before_the_token_lets_it_through() {
    let account = account_for("original", IAT - 1);
    queue(account, "original");
    cancel(account);
    start_cheat_block_timestamp_global(IAT + 1);
    assert_eq!(prove(account), 'OK');
}

/// A cancel does not stop a normal login proof already made: that path keeps its own rules.
#[test]
fn a_cancel_leaves_normal_proofs_in_flight_alone() {
    let account = account_for("aud", IAT + 100);
    let anchor = owners(account).get_owners_anchor();
    queue(account, "aud");
    cancel(account); // in block 60
    let facts = facts_of(account, identity("aud"), anchor, 50, 0);
    // Past every proof check, on to the new key's signature (empty here).
    assert_eq!(recover(account, facts, 61), 'Owners: invalid signature');
}

fn override_facts(env: Env, base: u64) -> Span<felt252> {
    recovery_facts_at(env.account, NEW_KEY, base, true)
}

#[test]
fn a_cancelled_override_stays_dead_after_an_upgrade() {
    let env = setup();
    let proof = override_facts(env, 50);
    assert_eq!(recover(env.account, proof, 60), 'OK');
    cancel(env.account);
    start_cheat_block_number(env.account, 70);
    upgraded(env);
    assert_eq!(recover(env.account, proof, 80), 'UPGRADED_SINCE_PROOF');
    assert_eq!(pending(env.account), 0);
}

/// Queued before the upgrade, cancelled after it: the rule and its block live on in the new class.
#[test]
fn an_override_queued_before_an_upgrade_is_cancelled_for_good_after_it() {
    let env = setup();
    let proof = override_facts(env, 50);
    assert_eq!(recover(env.account, proof, 60), 'OK');
    upgraded(env); // in block 60
    assert!(pending(env.account) != 0);
    assert_eq!(recover(env.account, proof, 80), 'UPGRADED_SINCE_PROOF');
    start_cheat_block_number(env.account, 200);
    cancel(env.account);
    // After the upgrade but before the cancel: only the override rule refuses this one.
    assert_eq!(recover(env.account, override_facts(env, 150), 210), 'PROOF_USED');
    assert_eq!(pending(env.account), 0);
    let fresh = override_facts(env, 201);
    assert_eq!(recover(env.account, fresh, 210), 'OK');
    assert_eq!(recover(env.account, fresh, 211), 'PROOF_USED');
}
