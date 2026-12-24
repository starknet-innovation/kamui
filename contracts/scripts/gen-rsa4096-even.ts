// A modulus n = 2p (even, 4096 bits) with a signature that is arithmetically right: s^65537 = m mod n.
// Only the check that n is odd refuses it. modulus (43), then hint (1505). Usage: bun gen-rsa4096-even.ts <out file>
import { createHash, generatePrimeSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { limbs, rsa4096Hint } from './hint4096';
const pow = (b: bigint, e: bigint, n: bigint) => {
  let r = 1n;
  for (b %= n; e; e >>= 1n, b = (b * b) % n) if (e & 1n) r = (r * b) % n;
  return r;
};
const inv = (a: bigint, n: bigint) => {
  let [r0, r1, t0, t1] = [n, a % n, 0n, 1n];
  while (r1) {
    const q = r0 / r1;
    [r0, r1, t0, t1] = [r1, r0 - q * r1, t1, t0 - q * t1];
  }
  if (r0 !== 1n) throw new Error('retry');
  return ((t0 % n) + n) % n;
};
const e = 65537n,
  p = generatePrimeSync(4095, { bigint: true }),
  n = 2n * p;
if (n >> 4095n !== 1n) throw new Error('retry');
const digest = createHash('sha256').update('header.payload').digest('hex');
const m = BigInt('0x0001' + 'ff'.repeat(512 - 3 - 19 - 32) + '00' + '3031300d060960864801650304020105000420' + digest);
let s = pow(m, inv(e, p - 1n), p);
if (s % 2n !== m % 2n) s += p; // right modulo 2 as well
if (pow(s, e, n) !== m) throw new Error('wrong');
writeFileSync(process.argv[2]!, [...limbs(n), ...rsa4096Hint(s, n)].join('\n') + '\n');
