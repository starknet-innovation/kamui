//! Facebook sign-in through the whole `prove_jwt`: the escaped `iss`, the token's age, and the
//! registry's new issuer. Tokens are self-signed (tests/data/facebook).
use garaga::signatures::rsa::RSA2048PublicKey;
use kamui::jwt::registry::{
    IJwkRegistry4096SafeDispatcher, IJwkRegistry4096SafeDispatcherTrait,
    IJwkRegistryDispatcherTrait,
};
use kamui::jwt::types::{Issuer, IssuerTrait, JwtPayload, JwtPayloadTrait};
use kamui::social::component::{
    ISocialRecoverableDispatcher, ISocialRecoverableDispatcherTrait,
    ISocialRecoverableSafeDispatcher, ISocialRecoverableSafeDispatcherTrait, JWK_REGISTRY_ADDRESS,
    MAX_TOKEN_AGE,
};
use snforge_std::fs::{FileTrait, read_txt};
use snforge_std::{
    MessageToL1, MessageToL1SpyAssertionsTrait, spy_messages_to_l1, start_cheat_block_timestamp,
};
use starknet::ContractAddress;
use super::test_rsa4096::{deploy_account, token as token_4096};
use super::test_sessions::deploy_registry;

const NEW_KEY: felt252 = 0x222;
const BLINDING: felt252 = 0x333;
const IAT: u64 = 1_000_000_000;

#[derive(Drop, Clone)]
struct Token {
    header: ByteArray,
    payload: ByteArray,
    kid: ByteArray,
    key: RSA2048PublicKey,
    hint: Span<felt252>,
}

fn token(file: ByteArray) -> Token {
    let mut f = read_txt(@FileTrait::new("tests/data/facebook/" + file + ".txt")).span();
    let header = Serde::deserialize(ref f).unwrap();
    let payload = Serde::deserialize(ref f).unwrap();
    let kid = Serde::deserialize(ref f).unwrap();
    let key = Serde::deserialize(ref f).unwrap();
    Token { header, payload, kid, key, hint: f }
}

fn aud() -> ByteArray {
    "1111111111111111"
}

/// The identity uses the plain `iss`, as the SDK reads it.
fn identity(iss: ByteArray) -> felt252 {
    JwtPayload { iss, aud: aud(), sub: "122000000000000001", nonce: 0, exp: 0, iat: 0 }.identity(0)
}

fn setup(t: @Token) -> ContractAddress {
    deploy_registry().set_key(Issuer::Facebook, t.kid.clone(), t.key.clone());
    let account = deploy_account(aud(), identity("https://www.facebook.com"));
    start_cheat_block_timestamp(account, IAT + 100);
    account
}

#[feature("safe_dispatcher")]
fn prove(account: ContractAddress, t: Token) -> felt252 {
    match (ISocialRecoverableSafeDispatcher { contract_address: account })
        .prove_jwt(t.header, t.payload, t.kid, t.hint, NEW_KEY, BLINDING, 0) {
        Ok(_) => 'OK',
        Err(e) => *e.at(0),
    }
}

#[test]
fn a_facebook_token_with_an_escaped_iss_proves_the_plain_identity() {
    let t = token("token");
    let account = setup(@t);
    let mut spy = spy_messages_to_l1();
    ISocialRecoverableDispatcher { contract_address: account }
        .prove_jwt(t.header, t.payload, t.kid, t.hint, NEW_KEY, BLINDING, 0);
    let payload = array![account.into(), identity("https://www.facebook.com"), NEW_KEY, 0, 0];
    spy.assert_sent(@array![(account, MessageToL1 { to_address: 0.try_into().unwrap(), payload })]);
}

/// The token itself lives 90 days.
#[test]
fn a_token_is_refused_once_it_is_older_than_the_limit() {
    let t = token("token");
    let account = setup(@t);
    start_cheat_block_timestamp(account, IAT + MAX_TOKEN_AGE);
    assert_eq!(prove(account, t.clone()), 'OK');
    start_cheat_block_timestamp(account, IAT + MAX_TOKEN_AGE + 1);
    assert_eq!(prove(account, t), 'TOKEN_TOO_OLD');
}

/// The issuers' keys do not mix, in either direction.
#[test]
fn a_facebook_key_signs_for_facebook_only() {
    let google = token("google_iss");
    let account = setup(@google); // the same key, stored under Facebook
    assert_eq!(prove(account, google), 'UNKNOWN_KID');

    let t = token("token");
    let of_google = deploy_account(aud(), identity(Issuer::Google.iss()));
    start_cheat_block_timestamp(of_google, IAT + 100);
    assert_eq!(prove(of_google, t), 'WRONG_IDENTITY');
}

#[test]
fn a_facebook_key_under_google_is_not_found() {
    let t = token("token");
    deploy_registry().set_key(Issuer::Google, t.kid.clone(), t.key.clone());
    let account = deploy_account(aud(), identity("https://www.facebook.com"));
    start_cheat_block_timestamp(account, IAT + 100);
    assert_eq!(prove(account, t), 'UNKNOWN_KID');
}

#[test]
#[feature("safe_dispatcher")]
fn facebook_keys_have_2048_bits() {
    deploy_registry();
    let safe = IJwkRegistry4096SafeDispatcher { contract_address: JWK_REGISTRY_ADDRESS };
    let big = token_4096("combined/list").modulus;
    assert_eq!(
        *safe.set_key_4096(Issuer::Facebook, "k", big).unwrap_err().at(0), 'WRONG_KEY_SIZE',
    );
}

/// The index is part of every call to the registry.
#[test]
fn the_issuer_indexes_never_move() {
    let mut at: Array<felt252> = array![];
    for issuer in array![
        Issuer::Google, Issuer::Apple, Issuer::Discord, Issuer::Facebook, Issuer::Twitch
    ] {
        issuer.serialize(ref at);
    }
    assert_eq!(at, array![0, 1, 2, 3, 4]);
}
