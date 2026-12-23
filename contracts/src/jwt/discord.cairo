pub fn check_key(n: Span<felt252>) {
    assert(n.len() == 48, 'BAD_KEY');
    let top: u128 = (*n[42]).try_into().unwrap();
    let low: u128 = (*n[0]).try_into().unwrap();
    assert(low % 2 == 1 && top >= 0x8000000000000000 && top <= 0xffffffffffffffff, 'BAD_KEY');
    for i in 43_usize..48 {
        assert(*n[i] == 0, 'BAD_KEY');
    }
}

use core::sha256::compute_sha256_byte_array;
use super::registry::{IDiscordKeysDispatcher, IDiscordKeysDispatcherTrait};
use super::rsa::{normalize, pkcs1_sha256_limbs, product};

// 48 little-endian 96-bit limbs. The top 512 bits are padding so we can reuse the
// existing unrolled 24 by 24 multiplication. Each coefficient is below 48 * 2^192.
fn wide_product(a: Span<felt252>, b: Span<felt252>) -> Span<felt252> {
    let (al, ah) = (a.slice(0, 24), a.slice(24, 24));
    let (bl, bh) = (b.slice(0, 24), b.slice(24, 24));
    let ll = product(al, bl);
    let lh = product(al, bh);
    let hl = product(ah, bl);
    let hh = product(ah, bh);
    let mut out = array![];
    for i in 0_usize..95 {
        let mut v = if i < 47 {
            *ll[i]
        } else {
            0
        };
        if i >= 24 && i < 71 {
            v += *lh[i - 24] + *hl[i - 24];
        }
        if i >= 48 {
            v += *hh[i - 48];
        }
        out.append(v);
    }
    out.span()
}

fn read_integer(ref hint: Span<felt252>) -> Span<felt252> {
    let value = hint.slice(0, 48);
    hint = hint.slice(48, hint.len() - 48);
    for limb in value {
        let v: u128 = (*limb).try_into().expect('BAD_LIMB');
        assert(v <= 0xffffffffffffffffffffffff, 'BAD_LIMB');
    }
    value
}

fn below(x: Span<felt252>, n: Span<felt252>) -> bool {
    let mut i = 48_usize;
    while i != 0 {
        i -= 1;
        if *x[i] != *n[i] {
            let a: u128 = (*x[i]).try_into().unwrap();
            let b: u128 = (*n[i]).try_into().unwrap();
            return a < b;
        }
    }
    false
}

fn encoded(message: @ByteArray) -> Span<felt252> {
    let prefix = pkcs1_sha256_limbs(compute_sha256_byte_array(message));
    let mut out = array![];
    out.append_span(prefix.slice(0, 21));
    for _ in 21_usize..42 {
        out.append(0xffffffffffffffffffffffff);
    }
    out.append(0x0001ffffffffffff);
    for _ in 43_usize..48 {
        out.append(0);
    }
    out.span()
}

pub fn verify(
    registry: starknet::ContractAddress,
    kid: ByteArray,
    mut hint: Span<felt252>,
    message: @ByteArray,
) {
    let key = IDiscordKeysDispatcher { contract_address: registry }.get_discord_key(kid);
    let mut limbs = array![];
    key.serialize(ref limbs);
    let n = limbs.span();
    check_key(n);
    assert(hint.len() == 48 * 35, 'BAD_RSA_HINT');
    let s = read_integer(ref hint);
    assert(below(s, n), 'BAD_SIGNATURE');
    let mut x = s;
    for i in 0_usize..17 {
        let q = read_integer(ref hint);
        let r = read_integer(ref hint);
        let b = if i == 16 {
            s
        } else {
            x
        };
        assert(below(r, n), 'BAD_REMAINDER');
        assert(
            normalize(wide_product(x, b), [].span()) == normalize(wide_product(q, n), r),
            'BAD_REDUCTION',
        );
        x = r;
    }
    assert(x == encoded(message), 'BAD_SIGNATURE');
}
