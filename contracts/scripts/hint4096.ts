// The client side hint for RSA-4096, plain BigInt. Same reductions as garaga's 2048 builder:
// 16 squarings then one multiply by s. No dependency.
export const LIMBS = 43;
const MASK = (1n << 96n) - 1n;
export const limbs = (v: bigint, count = LIMBS): bigint[] => {
  if (v < 0n || v >> (96n * BigInt(count))) throw new Error('does not fit');
  return Array.from({ length: count }, (_, i) => (v >> (96n * BigInt(i))) & MASK);
};
/** [q, r] of each of the 17 reductions. */
export function reductions(s: bigint, n: bigint): [bigint, bigint][] {
  const out: [bigint, bigint][] = [];
  let x = s;
  for (let i = 0; i < 17; i++) {
    const p = x * (i === 16 ? s : x);
    out.push([p / n, p % n]);
    x = p % n;
  }
  return out;
}
export const layout = (s: bigint, rs: [bigint, bigint][]) => [
  ...limbs(s),
  ...rs.flatMap(([q, r]) => [...limbs(q), ...limbs(r)]),
];
export const rsa4096Hint = (s: bigint, n: bigint) => layout(s, reductions(s, n));
