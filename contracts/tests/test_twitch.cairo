//! Twitch sign-in through the whole `prove_jwt`. The token is self-signed (tests/data/twitch), in
//! the shape Twitch documents.
use garaga::signatures::rsa::RSA2048PublicKey;
use kamui::jwt::registry::{
    IJwkRegistry4096SafeDispatcher, IJwkRegistry4096SafeDispatcherTrait,
    IJwkRegistryDispatcherTrait,
};
use kamui::jwt::types::{Issuer, JwtPayload, JwtPayloadTrait};
use kamui::social::component::{
    ISocialRecoverableDispatcher, ISocialRecoverableDispatcherTrait,
    ISocialRecoverableSafeDispatcher, ISocialRecoverableSafeDispatcherTrait, JWK_REGISTRY_ADDRESS,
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

#[derive(Drop)]
struct Token {
    header: ByteArray,
    payload: ByteArray,
    kid: ByteArray,
    key: RSA2048PublicKey,
    hint: Span<felt252>,
}

fn token() -> Token {
    let mut f = read_txt(@FileTrait::new("tests/data/twitch/token.txt")).span();
    let header = Serde::deserialize(ref f).unwrap();
    let payload = Serde::deserialize(ref f).unwrap();
    let kid = Serde::deserialize(ref f).unwrap();
    let key = Serde::deserialize(ref f).unwrap();
    Token { header, payload, kid, key, hint: f }
}

fn aud() -> ByteArray {
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
}

fn identity() -> felt252 {
    JwtPayload {
        iss: "https://id.twitch.tv/oauth2", aud: aud(), sub: "713936733", nonce: 0, exp: 0, iat: 0,
    }
        .identity(0)
}

/// The token's key is stored under `issuer`.
fn setup(t: @Token, issuer: Issuer) -> ContractAddress {
    deploy_registry().set_key(issuer, t.kid.clone(), t.key.clone());
    let account = deploy_account(aud(), identity());
    start_cheat_block_timestamp(account, IAT + 100);
    account
}

#[test]
fn a_twitch_token_proves_its_identity() {
    let t = token();
    let account = setup(@t, Issuer::Twitch);
    let mut spy = spy_messages_to_l1();
    ISocialRecoverableDispatcher { contract_address: account }
        .prove_jwt(t.header, t.payload, t.kid, t.hint, NEW_KEY, BLINDING, 0);
    let payload = array![account.into(), identity(), NEW_KEY, 0, 0];
    spy.assert_sent(@array![(account, MessageToL1 { to_address: 0.try_into().unwrap(), payload })]);
}

/// Twitch's key id is as short as "1": the issuer is what keeps such ids apart.
#[test]
#[feature("safe_dispatcher")]
fn the_same_key_id_under_another_issuer_is_not_found() {
    let t = token();
    let account = setup(@t, Issuer::Google);
    let result = ISocialRecoverableSafeDispatcher { contract_address: account }
        .prove_jwt(t.header, t.payload, t.kid, t.hint, NEW_KEY, BLINDING, 0);
    assert_eq!(*result.unwrap_err().at(0), 'UNKNOWN_KID');
}

#[test]
#[feature("safe_dispatcher")]
fn twitch_keys_have_2048_bits() {
    deploy_registry();
    let safe = IJwkRegistry4096SafeDispatcher { contract_address: JWK_REGISTRY_ADDRESS };
    let big = token_4096("combined/list").modulus;
    assert_eq!(*safe.set_key_4096(Issuer::Twitch, "k", big).unwrap_err().at(0), 'WRONG_KEY_SIZE');
}
