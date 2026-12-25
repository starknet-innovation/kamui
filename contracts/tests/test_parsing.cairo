//! What a hostile token text can hold: escapes, claims given twice, and names full of quotes.
use kamui::jwt::parsing::extract_payload;
use starknet::ContractAddress;
use super::test_aud::{IParseSafeDispatcher, IParseSafeDispatcherTrait, parser};

const DISCORD: felt252 = 'https://discord.com';

/// `iss`, `aud`, `sub` and `nonce` are inserted as written.
fn claims(
    iss: ByteArray, aud: ByteArray, sub: ByteArray, nonce: ByteArray, rest: ByteArray,
) -> ByteArray {
    "{\"iss\":\""
        + iss
        + "\",\"aud\":\""
        + aud
        + "\",\"sub\":\""
        + sub
        + "\",\"iat\":1000000000,\"exp\":1000003600,\"nonce\":\""
        + nonce
        + "\""
        + rest
        + "}"
}
fn iss() -> ByteArray {
    "https://discord.com"
}

#[feature("safe_dispatcher")]
fn result(at: ContractAddress, json: ByteArray) -> felt252 {
    match (IParseSafeDispatcher { contract_address: at }).parse_raw(json) {
        Ok(iss) => iss,
        Err(e) => *e.at(0),
    }
}

/// Cairo literals are ASCII only.
fn bytes(from: Array<u8>) -> ByteArray {
    let mut out: ByteArray = "";
    for b in from {
        out.append_byte(b);
    }
    out
}

#[test]
fn an_escape_in_any_claim_the_contract_reads_is_refused() {
    let at = parser();
    let bad: Array<ByteArray> = array![
        claims("https:\\u002f\\u002fdiscord.com", "1", "2", "0x3", ""),
        claims("https://discord.com\\\\", "1", "2", "0x3", ""),
        claims("https://discord.com\\", "1", "2", "0x3", ""), // escapes the closing quote
        claims(iss(), "a\\/b", "2", "0x3", ""),
        claims(iss(), "1", "a\\/b", "0x3", ""),
        claims(iss(), "1", "2", "0x\\/3", ""),
    ];
    let mut i = 0;
    for json in bad {
        assert!(result(at, json) == 'BAD_PAYLOAD', "form {}", i);
        i += 1;
    }
    // The text ends inside the escape.
    assert_eq!(result(at, "{\"iss\":\"https:\\"), 'BAD_PAYLOAD');
}

/// JSON gives both spellings one meaning, and Facebook uses the escaped one.
#[test]
fn an_escaped_slash_in_iss_reads_as_a_slash_and_nothing_else_does() {
    let at = parser();
    assert_eq!(result(at, claims("https:\\/\\/discord.com", "1", "2", "0x3", "")), DISCORD);
    assert_eq!(result(at, claims("https:\\//discord.com", "1", "2", "0x3", "")), DISCORD);
    let twice = claims(iss(), "1", "2", "0x3", ",\"iss\":\"https:\\/\\/discord.com\"");
    let bad: Array<ByteArray> = array![
        twice, claims("https:\\\\/discord.com", "1", "2", "0x3", ""),
        claims("https:\\/\\/discord.com\\\"", "1", "2", "0x3", ""),
        claims("https:\\n//discord.com", "1", "2", "0x3", ""),
    ];
    for json in bad {
        assert_eq!(result(at, json), 'BAD_PAYLOAD');
    }
}

#[test]
fn an_escape_in_a_claim_name_or_a_claim_given_twice_is_refused() {
    let at = parser();
    let bad: Array<ByteArray> = array![
        claims(iss(), "1", "2", "0x3", ",\"gi\\/ven\":\"A\""),
        "{\"\\u0069ss\":\"https://discord.com\"}", "{\"is\\/s\":\"https://discord.com\"}",
        claims(iss(), "1", "2", "0x3", ",\"iss\":\"https://discord.com\""),
        claims(iss(), "1", "2", "0x3", ",\"sub\":\"2\""),
        claims(iss(), "1", "2", "0x3", ",\"nonce\":\"0x3\""),
    ];
    let mut i = 0;
    for json in bad {
        assert!(result(at, json) == 'BAD_PAYLOAD', "form {}", i);
        i += 1;
    }
}

#[test]
fn names_with_escapes_quotes_or_bytes_outside_ascii_are_skipped_whole() {
    let at = parser();
    // Raw UTF-8: Zoe with a diaeresis, and an emoji of four bytes.
    let raw = ",\"given_name\":\"Zo"
        + bytes(array![0xc3, 0xab])
        + "\",\"name\":\""
        + bytes(array![0xf0, 0x9f, 0x98, 0x80])
        + "\"";
    assert_eq!(result(at, claims(iss(), "1", "2", "0x3", raw)), DISCORD);
    let unicode: ByteArray =
        ",\"given_name\":\"Zo\\u00eb\",\"name\":\"\\ud83d\\ude00\",\"picture\":\"https:\\/\\/x.example\\/p?a=1&b=\\u0026\"";
    assert_eq!(result(at, claims(iss(), "1", "2", "0x3", unicode)), DISCORD);
    // Names that try to plant a second `sub`.
    let hostile: ByteArray =
        ",\"given_name\":\"\\\",\\\"sub\\\":\\\"9\",\"family_name\":\"\\\\\",\"name\":\"\\u0022,\\u0022sub\\u0022:\"";
    let p = extract_payload(claims(iss(), "1", "2", "0x3", hostile));
    assert!(p.sub == "2" && p.iss == iss());
}
