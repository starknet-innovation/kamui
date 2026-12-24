// 16 fresh RSA-4096 keys, one RS256 signature each: modulus (43) and hint (1505), one after another. No dependency.
// Usage: bun gen-rsa4096-many.ts <out file>
import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { limbs, rsa4096Hint } from './hint4096';
const big = (b: Buffer) => BigInt('0x' + b.toString('hex')),
  out: bigint[] = [];
for (let i = 0; i < 16; i++) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 4096, publicExponent: 65537 });
  const n = big(Buffer.from((createPublicKey(privateKey).export({ format: 'jwk' }) as { n: string }).n, 'base64url'));
  out.push(...limbs(n), ...rsa4096Hint(big(sign('RSA-SHA256', Buffer.from('header.payload'), privateKey)), n));
}
writeFileSync(process.argv[2]!, out.join('\n') + '\n');
