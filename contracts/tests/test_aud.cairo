//! `aud` is a string or a list of exactly one string. Everything else is refused.
use kamui::jwt::parsing::extract_payload;
use kamui::jwt::types::{JwtPayload, JwtPayloadTrait};
use snforge_std::{ContractClassTrait, DeclareResultTrait, declare};

fn t(aud: ByteArray) -> ByteArray {
    "{\"iss\":\"https://discord.com\","
        + aud
        + "\"iat\":1,\"exp\":2,\"auth_time\":1,\"nonce\":\"0x1\",\"at_hash\":\"x\",\"sub\":\"1234567890123456789\"}"
}

/// Reads the payload in a contract call, so that one test can see many refusals.
#[starknet::interface]
pub trait IParse<T> {
    fn parse_raw(self: @T, json: ByteArray) -> felt252;
    fn parse(self: @T, json: ByteArray) -> felt252;
}
#[starknet::contract]
mod Parser {
    use kamui::jwt::parsing::extract_payload;
    use kamui::jwt::types::JwtPayloadTrait;
    #[storage]
    struct Storage {}
    #[abi(embed_v0)]
    impl P of super::IParse<ContractState> {
        /// The issuer it read, as a short string.
        fn parse_raw(self: @ContractState, json: ByteArray) -> felt252 {
            let iss = extract_payload(json).iss;
            let mut out: felt252 = 0;
            for i in 0..iss.len() {
                out = out * 256 + iss.at(i).unwrap().into();
            }
            out
        }
        fn parse(self: @ContractState, json: ByteArray) -> felt252 {
            extract_payload(json).identity(5)
        }
    }
}

#[feature("safe_dispatcher")]
fn refusal(at: starknet::ContractAddress, aud: ByteArray) -> felt252 {
    match (IParseSafeDispatcher { contract_address: at }).parse(t(aud)) {
        Ok(_) => 'accepted',
        Err(e) => *e.at(0),
    }
}

pub fn parser() -> starknet::ContractAddress {
    let (at, _) = declare("Parser").unwrap().contract_class().deploy(@array![]).unwrap();
    at
}

#[test]
fn string_and_one_entry_list_give_one_identity() {
    let a = extract_payload(t("\"aud\":\"app\","));
    let b = extract_payload(t("\"aud\":[\"app\"],"));
    assert!(a.aud == "app" && b.aud == "app");
    assert_eq!(a.identity(5), b.identity(5));
    let expected = JwtPayload {
        iss: "https://discord.com",
        aud: "app",
        sub: "1234567890123456789",
        nonce: 0,
        exp: 0,
        iat: 0,
    };
    assert_eq!(b.identity(5), expected.identity(5));
}

#[test]
fn a_list_may_be_the_last_claim() {
    let p = extract_payload(
        "{\"iss\":\"i\",\"iat\":1,\"exp\":2,\"nonce\":\"0x1\",\"sub\":\"s\",\"aud\":[\"app\"]}",
    );
    assert!(p.aud == "app");
}

#[test]
fn every_other_list_is_refused() {
    let at = parser();
    assert_eq!(refusal(at, "\"aud\":[\"app\"],"), 'accepted');
    let bad: Array<ByteArray> = array![
        "\"aud\":[],", // empty
        "\"aud\":[\"app\",\"b\"],", // two
        "\"aud\":[\"app\",\"app\"],", // the same twice
        "\"aud\":[\"app\",],", // trailing comma
        "\"aud\":[,\"app\"],", // leading comma
        "\"aud\":[[\"app\"]],", // nested
        "\"aud\":[{\"a\":\"app\"}],", // object inside
        "\"aud\":[1],",
        "\"aud\":[null],",
        "\"aud\":[true],", // not a string
        "\"aud\":[ \"app\"],", // space before
        "\"aud\":[\"app\" ],", // space after
        "\"aud\":[\"app\",", // never closed
        "\"aud\":[\"app\"}," // closed by the wrong bracket
    ];
    let mut i = 0;
    for aud in bad {
        assert!(refusal(at, aud) == 'BAD_AUD', "form {}", i);
        i += 1;
    }
}

#[test]
fn other_malformed_forms_are_refused() {
    let at = parser();
    let bad: Array<ByteArray> = array![
        "\"aud\":[\"a\\/p\"],", // escape inside the list
        "\"aud\":[\"\\u0061pp\"],",
        "\"aud\":[\"app\"]],", // one bracket too many
        "\"aud\":\"app\"],", // closed, never opened
        "\"aud\": [\"app\"],", // space before the list
        "\"aud\":[\"app\"] ,",
        "\"aud\":\"app\",\"aud\":[\"app\"],", // twice, every mix
        "\"aud\":[\"app\"],\"aud\":\"app\",",
        "\"aud\":[\"app\"],\"aud\":[\"app\"],",
        "\"\\u0061ud\":[\"app\"],", // escaped name
        "\"aud\":[\n\"app\"],", // a raw control byte
        "\"aud\":null,",
        "\"aud\":1,"
    ];
    let mut i = 0;
    for aud in bad {
        assert!(refusal(at, aud) == 'BAD_PAYLOAD', "form {}", i);
        i += 1;
    }
    assert_eq!(refusal(at, ""), 'MISSING_CLAIM');
}

#[test]
fn only_aud_may_be_a_list() {
    let at = parser();
    let bad: Array<ByteArray> = array![
        "\"aud\":{\"a\":\"app\"},", "\"aud\":\"app\",\"x\":[\"y\"],",
        "\"iss\":[\"y\"],\"aud\":\"app\",", "\"nonce\":[\"0x1\"],\"aud\":\"app\",",
        "\"exp\":[2],\"aud\":\"app\",", "\"Aud\":[\"app\"],\"aud\":\"app\",",
        "\"aud \":[\"app\"],\"aud\":\"app\","
    ];
    let mut i = 0;
    for aud in bad {
        assert!(refusal(at, aud) == 'NOT_FLAT', "form {}", i);
        i += 1;
    }
}
