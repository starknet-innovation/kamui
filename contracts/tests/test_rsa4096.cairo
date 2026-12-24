//! RSA-4096 keys through the whole `prove_jwt`: the registry's rules, which check a token gets,
//! and mismatches between issuer, key and hint. Tokens are self-signed (tests/data/combined).
use core::poseidon::poseidon_hash_span;
use garaga::signatures::rsa::RSA2048PublicKey;
use kamui::jwt::registry::{
    IJwkRegistry4096Dispatcher, IJwkRegistry4096DispatcherTrait, IJwkRegistry4096SafeDispatcher,
    IJwkRegistry4096SafeDispatcherTrait, IJwkRegistryDispatcherTrait, IJwkRegistrySafeDispatcher,
    IJwkRegistrySafeDispatcherTrait, JwkRegistry,
};
use kamui::jwt::types::{Issuer, IssuerTrait, JwtPayload, JwtPayloadTrait};
use kamui::social::component::{
    ISocialRecoverableDispatcher, ISocialRecoverableDispatcherTrait,
    ISocialRecoverableSafeDispatcher, ISocialRecoverableSafeDispatcherTrait, JWK_REGISTRY_ADDRESS,
};
use snforge_std::fs::{FileTrait, read_txt};
use snforge_std::signature::KeyPair;
use snforge_std::{
    ContractClassTrait, DeclareResultTrait, EventSpyAssertionsTrait, MessageToL1,
    MessageToL1SpyAssertionsTrait, declare, load, map_entry_address, spy_events, spy_messages_to_l1,
    start_cheat_block_number, start_cheat_block_timestamp, start_cheat_caller_address,
    start_cheat_proof_facts,
};
use starknet::{ContractAddress, SyscallResultTrait};
use super::test_sessions::{deploy_registry, new_owner_signature};
use super::upstream_test_prove_jwt::token as google_2048_token;

pub const LIMBS: usize = 43;
pub const NEW_KEY: felt252 = 0x222;
pub const BLINDING: felt252 = 0x333;
/// 100 seconds after every Discord token here was issued.
pub const TOKEN_NOW: u64 = 1_000_000_100;

#[derive(Drop, Clone)]
pub struct Token4096 {
    pub header: ByteArray,
    pub payload: ByteArray,
    pub kid: ByteArray,
    pub modulus: Span<felt252>,
    /// The modulus, then the hint: what the client sends.
    pub hint: Span<felt252>,
}

pub fn token(file: ByteArray) -> Token4096 {
    let mut f = read_txt(@FileTrait::new("tests/data/" + file + ".txt")).span();
    let header = Serde::<ByteArray>::deserialize(ref f).unwrap();
    let payload = Serde::<ByteArray>::deserialize(ref f).unwrap();
    let kid = Serde::<ByteArray>::deserialize(ref f).unwrap();
    Token4096 { header, payload, kid, modulus: f.slice(0, LIMBS), hint: f }
}

pub fn discord_aud() -> ByteArray {
    "1111111111111111111"
}

pub fn discord_identity() -> felt252 {
    JwtPayload {
        iss: "https://discord.com",
        aud: discord_aud(),
        sub: "1234567890123456789",
        nonce: 0,
        exp: 0,
        iat: 0,
    }
        .identity(0)
}

pub fn deploy_account(aud: ByteArray, identity: felt252) -> ContractAddress {
    let mut calldata = array![];
    aud.serialize(ref calldata);
    calldata.append(identity);
    let class = declare("KamuiAccount").unwrap_syscall().contract_class();
    let (account, _) = class.deploy(@calldata).unwrap_syscall();
    account
}

/// The same with `key` as its owner, added by a first login at the current block time. Tokens
/// issued up to that time are stale for this account.
pub fn deploy_owned(
    aud: ByteArray, identity: felt252, key: KeyPair<felt252, felt252>,
) -> ContractAddress {
    let account = deploy_account(aud, identity);
    start_cheat_proof_facts(account, facts_for(account, identity, key.public_key, 0, 10, 0));
    start_cheat_block_number(account, 10);
    ISocialRecoverableDispatcher { contract_address: account }
        .recover(key.public_key, new_owner_signature(account, key));
    account
}

pub fn keys() -> IJwkRegistry4096Dispatcher {
    IJwkRegistry4096Dispatcher { contract_address: JWK_REGISTRY_ADDRESS }
}

/// A registry with the Discord key of `t`, and a Discord account.
pub fn setup_discord(t: @Token4096) -> ContractAddress {
    deploy_registry();
    keys().set_key_4096(Issuer::Discord, t.kid.clone(), *t.modulus);
    let account = deploy_account(discord_aud(), discord_identity());
    start_cheat_block_timestamp(account, TOKEN_NOW);
    account
}

#[feature("safe_dispatcher")]
pub fn prove(account: ContractAddress, t: Token4096) -> felt252 {
    match (ISocialRecoverableSafeDispatcher { contract_address: account })
        .prove_jwt(t.header, t.payload, t.kid, t.hint, NEW_KEY, BLINDING, 0) {
        Ok(_) => 'OK',
        Err(e) => *e.at(0),
    }
}

fn assert_proves(file: ByteArray) {
    let t = token(file);
    let account = setup_discord(@t);
    let mut spy = spy_messages_to_l1();
    ISocialRecoverableDispatcher { contract_address: account }
        .prove_jwt(t.header, t.payload, t.kid, t.hint, NEW_KEY, BLINDING, 0);
    let payload = array![account.into(), discord_identity(), NEW_KEY, 0, 0];
    spy.assert_sent(@array![(account, MessageToL1 { to_address: 0.try_into().unwrap(), payload })]);
}

//
// Accepted
//

#[test]
fn a_discord_token_with_a_list_aud_proves() {
    assert_proves("combined/list");
}

#[test]
fn a_discord_token_with_a_string_aud_proves_the_same_identity() {
    assert_proves("combined/string");
}

#[test]
fn a_long_discord_token_proves() {
    assert_proves("combined/long");
}

//
// Refused by the token's content
//

#[test]
fn a_signed_token_with_two_auds_or_an_object_is_refused() {
    let t = token("combined/two_auds");
    let account = setup_discord(@t);
    assert_eq!(prove(account, t), 'BAD_AUD');
    assert_eq!(prove(account, token("combined/aud_object")), 'NOT_FLAT');
}

fn changed(b: @ByteArray, at: usize) -> ByteArray {
    let mut out: ByteArray = "";
    for i in 0..b.len() {
        let c = b.at(i).unwrap();
        out.append_byte(if i != at {
            c
        } else if c == 'A' {
            'B'
        } else {
            'A'
        });
    }
    out
}

#[test]
fn an_altered_header_or_payload_is_refused() {
    let t = token("combined/long");
    let account = setup_discord(@t);
    assert_eq!(
        prove(account, Token4096 { header: changed(@t.header, 9), ..t.clone() }), 'BAD_SIGNATURE'
    );
    // Inside the filler claim, which the parser skips. The last base64 character of a group, so the
    // changed byte is still a printable one.
    assert_eq!(
        prove(account, Token4096 { payload: changed(@t.payload, 403), ..t }), 'BAD_SIGNATURE',
    );
}

//
// Issuer, key and hint that do not belong together
//

/// Another real 4096-bit key, with a valid signature by it under the same issuer: only the hash
/// in the registry refuses it.
#[test]
fn a_key_the_registry_does_not_hold_is_refused() {
    let real = token("combined/list");
    let account = setup_discord(@real);
    let forged = token("rsa4096/token_discord_4096");
    // The forged token names the trusted kid.
    assert_eq!(prove(account, Token4096 { kid: real.kid.clone(), ..forged.clone() }), 'WRONG_KEY');
    // The trusted modulus in front of the forged signature: the signature fails.
    let mut mixed: Array<felt252> = array![];
    mixed.append_span(real.modulus);
    mixed.append_span(forged.hint.slice(LIMBS, forged.hint.len() - LIMBS));
    assert_eq!(
        prove(account, Token4096 { kid: real.kid, hint: mixed.span(), ..forged }), 'BAD_SIGNATURE',
    );
}

#[test]
fn a_hint_of_another_length_is_refused_for_a_4096_issuer() {
    let t = token("combined/list");
    let account = setup_discord(@t);
    // A 2048 hint, the hint without the modulus, one felt less, one more.
    assert_eq!(
        prove(account, Token4096 { hint: google_2048_token().hint, ..t.clone() }), 'BAD_RSA_HINT'
    );
    assert_eq!(
        prove(account, Token4096 { hint: t.hint.slice(LIMBS, 1505), ..t.clone() }), 'BAD_RSA_HINT'
    );
    assert_eq!(
        prove(account, Token4096 { hint: t.hint.slice(0, 1547), ..t.clone() }), 'BAD_RSA_HINT'
    );
    let mut longer: Array<felt252> = array![];
    longer.append_span(t.hint);
    longer.append(0);
    assert_eq!(prove(account, Token4096 { hint: longer.span(), ..t }), 'BAD_RSA_HINT');
}

/// A token of a 2048 issuer signed with a 4096 key, with an honest 4096 hint. The hint does not
/// choose: the token goes down the 2048 path.
#[test]
fn a_google_token_never_reaches_the_4096_check() {
    let t = token("combined/google");
    let registry = deploy_registry();
    keys().set_key_4096(Issuer::Discord, t.kid.clone(), t.modulus);
    let account = deploy_account("aud", 0xabc);
    start_cheat_block_timestamp(account, TOKEN_NOW);
    assert_eq!(prove(account, t.clone()), 'UNKNOWN_KID');
    registry.set_key(Issuer::Google, t.kid.clone(), google_2048_token().key);
    assert_eq!(prove(account, t), 'BAD_SIGNATURE');
}

#[test]
fn an_unknown_kid_and_a_removed_key_are_refused() {
    let t = token("combined/list");
    let account = setup_discord(@t);
    assert_eq!(prove(account, Token4096 { kid: "other", ..t.clone() }), 'UNKNOWN_KID');
    let registry = kamui::jwt::registry::IJwkRegistryDispatcher {
        contract_address: JWK_REGISTRY_ADDRESS,
    };
    registry.remove_key(Issuer::Discord, t.kid.clone());
    assert_eq!(prove(account, t), 'UNKNOWN_KID');
}

//
// The registry
//

#[feature("safe_dispatcher")]
fn set_4096(issuer: Issuer, kid: ByteArray, modulus: Span<felt252>) -> felt252 {
    match (IJwkRegistry4096SafeDispatcher { contract_address: JWK_REGISTRY_ADDRESS })
        .set_key_4096(issuer, kid, modulus) {
        Ok(_) => 'OK',
        Err(e) => *e.at(0),
    }
}

#[feature("safe_dispatcher")]
fn read_4096(iss: ByteArray, kid: ByteArray) -> felt252 {
    match (IJwkRegistry4096SafeDispatcher { contract_address: JWK_REGISTRY_ADDRESS })
        .get_key_hash_4096(iss, kid) {
        Ok(hash) => hash,
        Err(e) => *e.at(0),
    }
}

#[test]
#[feature("safe_dispatcher")]
fn each_issuer_has_one_key_size() {
    let registry = deploy_registry();
    let small: RSA2048PublicKey = google_2048_token().key;
    let big = token("combined/list").modulus;
    let safe = IJwkRegistrySafeDispatcher { contract_address: JWK_REGISTRY_ADDRESS };
    assert_eq!(*safe.set_key(Issuer::Discord, "k", small).unwrap_err().at(0), 'WRONG_KEY_SIZE');
    assert_eq!(set_4096(Issuer::Google, "k", big), 'WRONG_KEY_SIZE');
    assert_eq!(set_4096(Issuer::Apple, "k", big), 'WRONG_KEY_SIZE');
    // The same kid under both issuers: each call sees only its own size.
    registry.set_key(Issuer::Google, "k", small);
    assert_eq!(set_4096(Issuer::Discord, "k", big), 'OK');
    assert_eq!(*safe.get_key(Issuer::Discord.iss(), "k").unwrap_err().at(0), 'UNKNOWN_KID');
    assert_eq!(read_4096(Issuer::Google.iss(), "k"), 'UNKNOWN_KID');
    assert_eq!(read_4096(Issuer::Discord.iss(), "k"), poseidon_hash_span(big));
}

fn with(n: Span<felt252>, at: usize, value: felt252) -> Span<felt252> {
    let mut out: Array<felt252> = array![];
    for i in 0..n.len() {
        out.append(if i == at {
            value
        } else {
            *n[i]
        });
    }
    out.span()
}

#[test]
fn a_malformed_4096_key_is_never_stored() {
    deploy_registry();
    let n = token("combined/list").modulus;
    let mut longer: Array<felt252> = array![];
    longer.append_span(n);
    longer.append(0);
    let bad = array![
        n.slice(0, 42),
        longer.span(),
        array![].span(),
        with(n, 0, *n[0] + 1), // even
        with(n, 5, 0x1000000000000000000000000), // a limb of 97 bits
        with(n, 42, 0x7fffffffffffffff), // 4095 bits
        with(n, 42, 0x10000000000000000), // 4097 bits
        with(n, 42, 0),
    ];
    for modulus in bad {
        assert_eq!(set_4096(Issuer::Discord, "k", modulus), 'BAD_KEY');
    }
    assert_eq!(read_4096(Issuer::Discord.iss(), "k"), 'UNKNOWN_KID');
}

#[test]
fn a_4096_key_is_written_once_and_removal_is_a_revocation() {
    let registry = deploy_registry();
    let n = token("combined/list").modulus;
    let mut spy = spy_events();
    assert_eq!(set_4096(Issuer::Discord, "k", n), 'OK');
    let event = JwkRegistry::Event::KeySet4096(
        JwkRegistry::KeySet4096 {
            iss: Issuer::Discord.iss(), kid: "k", modulus_hash: poseidon_hash_span(n),
        },
    );
    spy.assert_emitted(@array![(JWK_REGISTRY_ADDRESS, event)]);
    assert_eq!(set_4096(Issuer::Discord, "k", n), 'KEY_EXISTS');
    let other = token("rsa4096/token_discord_4096").modulus;
    assert_eq!(set_4096(Issuer::Discord, "k", other), 'KEY_EXISTS');

    registry.remove_key(Issuer::Discord, "missing");
    assert_eq!(registry.revocation_count(), 0);
    start_cheat_block_number(JWK_REGISTRY_ADDRESS, 77);
    registry.remove_key(Issuer::Discord, "k");
    assert_eq!(registry.revocation_count(), 1);
    assert_eq!(registry.last_revocation_block(), 77);
    assert_eq!(read_4096(Issuer::Discord.iss(), "k"), 'UNKNOWN_KID');
    assert_eq!(set_4096(Issuer::Discord, "k", other), 'OK');
}

#[test]
fn only_the_key_writer_sets_a_4096_key() {
    deploy_registry();
    start_cheat_caller_address(JWK_REGISTRY_ADDRESS, 'stranger'.try_into().unwrap());
    let n = token("combined/list").modulus;
    assert_eq!(set_4096(Issuer::Discord, "k", n), 'Caller is missing role');
}

/// Facts for the message a real `prove_jwt` run sent, as the sequencer would attach them.
pub fn facts_of(
    account: ContractAddress, identity: felt252, anchor: felt252, base: u64, is_override: felt252,
) -> Span<felt252> {
    facts_for(account, identity, NEW_KEY, anchor, base, is_override)
}

fn facts_for(
    account: ContractAddress,
    identity: felt252,
    new_key: felt252,
    anchor: felt252,
    base: u64,
    is_override: felt252,
) -> Span<felt252> {
    let message = array![
        account.into(), 0, 5, account.into(), identity, new_key, anchor, is_override,
    ];
    array![
        1, kamui::social::proof_facts::VIRTUAL_SNOS, 0x11,
        kamui::social::proof_facts::VIRTUAL_SNOS0, base.into(), 0x22, 0x33, 1,
        poseidon_hash_span(message.span()),
    ]
        .span()
}

#[test]
#[feature("safe_dispatcher")]
fn removing_the_discord_key_kills_a_proof_made_with_it() {
    let t = token("combined/list");
    let account = setup_discord(@t);
    assert_eq!(prove(account, t.clone()), 'OK');
    let registry = kamui::jwt::registry::IJwkRegistryDispatcher {
        contract_address: JWK_REGISTRY_ADDRESS,
    };
    start_cheat_block_number(JWK_REGISTRY_ADDRESS, 105);
    registry.remove_key(Issuer::Discord, t.kid);
    start_cheat_proof_facts(account, facts_of(account, discord_identity(), 0, 100, 0));
    start_cheat_block_number(account, 110);
    let safe = ISocialRecoverableSafeDispatcher { contract_address: account };
    let e = safe.recover(NEW_KEY, array![].span()).unwrap_err();
    assert_eq!(*e.at(0), 'REVOKED_SINCE_PROOF');
}

/// The slot the browser test's made-up state writes (proof/state.ts): the map entry holds the hash
/// itself.
#[test]
fn the_key_hash_is_one_slot_at_the_map_entry() {
    deploy_registry();
    let n = token("combined/list").modulus;
    set_4096(Issuer::Discord, "k", n);
    let kid: ByteArray = "k";
    let entry = map_entry_address(
        selector!("keys_4096"),
        array![kamui::jwt::types::slot(@Issuer::Discord.iss()), kamui::jwt::types::slot(@kid),]
            .span(),
    );
    assert_eq!(load(JWK_REGISTRY_ADDRESS, entry, 2), array![poseidon_hash_span(n), 0]);
}
