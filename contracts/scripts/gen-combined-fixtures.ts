// Self-made key and tokens only. Usage: bun gen-combined-fixtures.ts <out dir for .txt> <out dir for token json>
// Every .txt is header, payload, kid (ByteArrays), modulus (43), hint (1505). No dependency.
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { limbs, rsa4096Hint } from './hint4096';
const [out, json] = [process.argv[2]!, process.argv[3]!];
mkdirSync(out, { recursive: true });
mkdirSync(json, { recursive: true });
const big = (b: Buffer) => BigInt('0x' + (b.toString('hex') || '0'));
const ba = (s: string) => {
  const b = Buffer.from(s),
    w = Math.floor(b.length / 31);
  return [
    BigInt(w),
    ...Array.from({ length: w }, (_, i) => big(b.subarray(i * 31, i * 31 + 31))),
    big(b.subarray(w * 31)),
    BigInt(b.length % 31),
  ];
};
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 4096, publicExponent: 65537 });
const n = big(Buffer.from((publicKey.export({ format: 'jwk' }) as { n: string }).n, 'base64url'));
// poseidon(0x222, 0x333), as in tests/data/test_jwt.txt
const nonce = '0x49fefec2cc245090660e3f4a13970d177d0e89650b0d3126bddb71e7ff3dabc';
const kid = 'yQ5JCk8zI3K1iz8pL4Ul6GyGzlNbP00rQZaR7VdoEtU',
  aud = '1'.repeat(19),
  sub = '1234567890123456789';
const claims = (iss: string, audJson: string, extra = '') =>
  `{"iss":"${iss}","aud":${audJson},"iat":1000000000,"exp":4000000000,"auth_time":1000000000,"nonce":"${nonce}","at_hash":"${'A'.repeat(22)}",${extra}"sub":"${sub}"}`;
const D = 'https://discord.com';
const cases: [string, string][] = [
  ['list', claims(D, `["${aud}"]`)],
  ['string', claims(D, `"${aud}"`)],
  ['long', claims(D, `["${aud}"]`, `"filler":"${'x'.repeat(280)}",`)],
  ['two_auds', claims(D, `["${aud}","other"]`)],
  ['aud_object', claims(D, `{"a":"${aud}"}`)],
  ['google', claims('https://accounts.google.com', `"${aud}"`)],
];
for (const [name, payloadText] of cases) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url'),
    payload = Buffer.from(payloadText).toString('base64url');
  const hint = rsa4096Hint(big(sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey)), n);
  writeFileSync(
    `${out}/${name}.txt`,
    [...ba(header), ...ba(payload), ...ba(kid), ...limbs(n), ...hint].join('\n') + '\n',
  );
  if (name === 'list' || name === 'long')
    writeFileSync(
      `${json}/token_discord${name}.json`,
      JSON.stringify(
        {
          header,
          payload,
          kid,
          new_pubkey: 0x222n,
          blinding: 0x333n,
          m4: limbs(n),
          hint4: hint,
          claims: { iss: D, aud, sub },
        },
        (_, v) => (typeof v === 'bigint' ? '0x' + v.toString(16) : v),
      ),
    );
  console.log(name, 'payload bytes', payloadText.length, 'signing input', header.length + 1 + payload.length);
}
