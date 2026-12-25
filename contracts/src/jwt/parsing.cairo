use super::types::{JwtPayload, parse_hex_felt};

pub fn extract_payload(json: ByteArray) -> JwtPayload {
    let s = to_bytes(@json);
    let mut i: usize = 0;
    assert(byte(s, i) == '{', 'BAD_PAYLOAD');
    i += 1;

    let mut iss: Option<ByteArray> = None;
    let mut aud: Option<ByteArray> = None;
    let mut sub: Option<ByteArray> = None;
    let mut nonce: Option<ByteArray> = None;
    let mut exp: Option<u64> = None;
    let mut iat: Option<u64> = None;

    loop {
        assert(byte(s, i) == '"', 'BAD_PAYLOAD');
        i += 1;
        let mut key: felt252 = 0;
        let mut key_len: usize = 0;
        loop {
            let b = byte(s, i);
            i += 1;
            if b == '"' {
                break;
            }
            assert(b != '\\', 'BAD_PAYLOAD');
            if key_len < 31 {
                key = key * 256 + b.into();
            }
            key_len += 1;
        }
        if key_len > 31 {
            key = 0;
        }
        assert(byte(s, i) == ':', 'BAD_PAYLOAD');
        i += 1;

        // Value.
        let wanted = key == 'iss' || key == 'aud' || key == 'sub' || key == 'nonce';
        let numeric = key == 'exp' || key == 'iat';
        // Kamui: `aud` may be a list of exactly one string: skip the bracket, require its close
        // below.
        let list = key == 'aud' && byte(s, i) == '[';
        if list {
            i += 1;
            assert(byte(s, i) == '"', 'BAD_AUD');
        }
        if byte(s, i) == '"' {
            i += 1;
            let value = read_string(s, ref i, wanted, key == 'iss');
            if key == 'iss' {
                assert(iss.is_none(), 'BAD_PAYLOAD');
                iss = Some(value);
            } else if key == 'aud' {
                assert(aud.is_none(), 'BAD_PAYLOAD');
                aud = Some(value);
                if list {
                    assert(byte(s, i) == ']', 'BAD_AUD');
                    i += 1;
                }
            } else if key == 'sub' {
                assert(sub.is_none(), 'BAD_PAYLOAD');
                sub = Some(value);
            } else if key == 'nonce' {
                assert(nonce.is_none(), 'BAD_PAYLOAD');
                nonce = Some(value);
            } else {
                assert(!numeric, 'BAD_PAYLOAD');
            }
        } else {
            assert(byte(s, i) != '{' && byte(s, i) != '[', 'NOT_FLAT');
            assert(!wanted, 'BAD_PAYLOAD');
            let mut n: u64 = 0;
            loop {
                let b = byte(s, i);
                if b == ',' || b == '}' {
                    break;
                }
                if numeric {
                    assert(b >= '0' && b <= '9', 'BAD_PAYLOAD');
                    n = n * 10 + (b - '0').into();
                }
                i += 1;
            }
            if key == 'exp' {
                assert(exp.is_none(), 'BAD_PAYLOAD');
                exp = Some(n);
            } else if key == 'iat' {
                assert(iat.is_none(), 'BAD_PAYLOAD');
                iat = Some(n);
            }
        }

        let b = byte(s, i);
        i += 1;
        if b == '}' {
            break;
        }
        assert(b == ',', 'BAD_PAYLOAD');
    }
    assert(i == s.len(), 'BAD_PAYLOAD');

    JwtPayload {
        iss: iss.expect('MISSING_CLAIM'),
        aud: aud.expect('MISSING_CLAIM'),
        sub: sub.expect('MISSING_CLAIM'),
        nonce: parse_hex_felt(@nonce.expect('MISSING_CLAIM')),
        exp: exp.expect('MISSING_CLAIM'),
        iat: iat.expect('MISSING_CLAIM'),
    }
}

/// Kamui: Facebook writes its `iss` with escaped slashes, `https:\/\/www.facebook.com`. JSON gives
/// `\/` and `/` the same meaning, so with `slash` the first is read as the second. Every other
/// escape in a claim the contract reads is refused.
fn read_string(s: Span<u8>, ref i: usize, collect: bool, slash: bool) -> ByteArray {
    let mut out: ByteArray = Default::default();
    loop {
        let b = byte(s, i);
        i += 1;
        if b == '"' {
            break;
        }
        if b == '\\' {
            if collect {
                assert(slash && byte(s, i) == '/', 'BAD_PAYLOAD');
                out.append_byte('/');
            }
            // Skip the escaped byte. A `\uXXXX` escape leaves four plain hex bytes behind it,
            // which read as ordinary characters.
            i += 1;
            continue;
        }
        if collect {
            out.append_byte(b);
        }
    }
    out
}

/// JSON has no raw control byte, so one is refused. A zero byte in front of a claim name would
/// otherwise vanish in the packed name.
fn byte(s: Span<u8>, i: usize) -> u8 {
    match s.get(i) {
        Some(b) => {
            let b = *b.unbox();
            assert(b >= 0x20, 'BAD_PAYLOAD');
            b
        },
        None => core::panic_with_felt252('BAD_PAYLOAD'),
    }
}

fn to_bytes(ba: @ByteArray) -> Span<u8> {
    let mut felts: Array<felt252> = array![];
    ba.serialize(ref felts);
    let mut felts = felts.span();
    let n_words: usize = (*felts.pop_front().unwrap()).try_into().unwrap();
    let mut out: Array<u8> = array![];
    for _ in 0..n_words {
        push_word(ref out, *felts.pop_front().unwrap(), 31);
    }
    let pending = *felts.pop_front().unwrap();
    let pending_len: usize = (*felts.pop_front().unwrap()).try_into().unwrap();
    push_word(ref out, pending, pending_len);
    out.span()
}

fn push_word(ref out: Array<u8>, word: felt252, len: usize) {
    let w: u256 = word.into();
    if len > 16 {
        push_bytes(ref out, w.high, len - 16);
        push_bytes(ref out, w.low, 16);
    } else {
        push_bytes(ref out, w.low, len);
    }
}

fn push_bytes(ref out: Array<u8>, x: u128, len: usize) {
    // Move the first wanted byte into the top byte of the u128, then peel one byte per round.
    let mut x = x;
    for _ in 0..(16 - len) {
        x = x * 256;
    }
    let top: NonZero<u128> = 0x1000000000000000000000000000000_u128.try_into().unwrap();
    for _ in 0..len {
        let (b, rem) = DivRem::div_rem(x, top);
        out.append(b.try_into().unwrap());
        x = rem * 256;
    }
}

#[cfg(test)]
mod tests {
    use super::{extract_payload, parse_hex_felt};

    /// A payload in the shape Google emits: compact, flat, with claims the parser skips.
    fn google_shaped_payload() -> ByteArray {
        "{\"iss\":\"https://accounts.google.com\",\"azp\":\"123-abc.apps.googleusercontent.com\",\"aud\":\"123-abc.apps.googleusercontent.com\",\"sub\":\"100000000000000000001\",\"at_hash\":\"REDACTED_AT_HASH\",\"nonce\":\"0x1f2e3d4c5b6a7988\",\"iat\":1790253759,\"exp\":1790257359}"
    }

    #[test]
    fn reads_the_six_claims() {
        let p = extract_payload(google_shaped_payload());
        assert!(p.iss == "https://accounts.google.com");
        assert!(p.aud == "123-abc.apps.googleusercontent.com");
        assert!(p.sub == "100000000000000000001");
        assert!(p.nonce == parse_hex_felt(@"0x1f2e3d4c5b6a7988"));
        assert!(p.exp == 1790257359);
        assert!(p.iat == 1790253759);
    }

    #[test]
    fn steps_over_escapes_and_literals_in_other_fields() {
        // A display name that tries to smuggle a sub claim, then a boolean and a null.
        let p = extract_payload(
            "{\"name\":\"x,\\\"sub\\\":\\\"evil\\\"\",\"email_verified\":true,\"hd\":null,\"iss\":\"i\",\"aud\":\"a\",\"sub\":\"s\",\"nonce\":\"0x1\",\"iat\":3,\"exp\":7}",
        );
        assert!(p.sub == "s");
        assert!(p.exp == 7);
        assert!(p.iat == 3);
    }

    #[test]
    #[should_panic(expected: 'MISSING_CLAIM')]
    fn rejects_a_missing_claim() {
        extract_payload("{\"iss\":\"i\",\"aud\":\"a\",\"sub\":\"s\",\"exp\":7}");
    }

    #[test]
    #[should_panic(expected: 'NOT_FLAT')]
    fn rejects_a_nested_value() {
        extract_payload("{\"iss\":{\"x\":1}}");
    }

    #[test]
    #[should_panic(expected: 'BAD_PAYLOAD')]
    fn rejects_a_zero_byte_in_front_of_a_claim_name() {
        let mut payload: ByteArray = "{\"iss\":\"i\",\"aud\":\"a\",\"";
        payload.append_byte(0);
        payload.append(@"sub\":\"s\",\"nonce\":\"0x1\",\"iat\":3,\"exp\":7}");
        extract_payload(payload);
    }

    #[test]
    #[should_panic(expected: 'BAD_PAYLOAD')]
    fn rejects_an_escape_inside_a_claim() {
        extract_payload(
            "{\"iss\":\"a\\\"b\",\"aud\":\"a\",\"sub\":\"s\",\"nonce\":\"0x1\",\"exp\":7}",
        );
    }
}
