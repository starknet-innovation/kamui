//! STARK-curve range helper used by `StarkSnip12Verifier`. Owners of kind `STARK` are checked
//! inline by `OwnersComponent`.

/// Order of the STARK curve. `r` and `s` must be in `(0, ORDER)`.
pub const STARK_CURVE_ORDER: felt252 =
    0x800000000000010ffffffffffffffffb781126dcae7b2321e66a241adc64d2f;

/// `0 < v < STARK_CURVE_ORDER`.
pub fn is_in_stark_range(v: felt252) -> bool {
    if v == 0 {
        return false;
    }
    let v_u256: u256 = v.into();
    let order: u256 = STARK_CURVE_ORDER.into();
    v_u256 < order
}
