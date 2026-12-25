// Writes contracts/tests/data/facebook/*.txt: self-signed RS256 ID tokens in the shape of
// Facebook's (escaped slashes in `iss` and `picture`, a 90 day life, about 800 bytes of payload)
// with made-up people. The key is thrown away. Nothing here comes from a real token.
//
// Layout, one felt per line: header, payload and kid as ByteArrays, the 24 u96 modulus limbs, then
// the garaga hint. Same nonce preimage as gen-jwt-fixture.ts.
// Run from services/backend/: bun run src/scripts/gen-facebook-fixture.ts
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { init, rsa2048Sha256CalldataBuilder } from 'garaga';
import { byteArray, CallData, hash } from 'starknet';

const OUT = new URL('../../../../contracts/tests/data/facebook/', import.meta.url);
const KID = 'f'.repeat(40);
const nonce = `0x${BigInt(hash.computePoseidonHashOnElements([0x222n, 0x333n])).toString(16)}`;
const IAT = 1_000_000_000;
const b64url = (s: string) => Buffer.from(s).toString('base64url');
const slashes = (s: string) => s.replaceAll('/', '\\/');
const payloadOf = (iss: string) =>
  slashes(
    JSON.stringify({
      iss,
      aud: '1'.repeat(16),
      sub: '122000000000000001',
      iat: IAT,
      exp: IAT + 90 * 86400,
      jti: `x.${'a'.repeat(64)}`,
      nonce,
      given_name: 'Ada',
      family_name: 'Example',
      name: 'Ada Example',
      picture: `https://pictures.example/p?${'b'.repeat(300)}`,
    }),
  );

await init();
mkdirSync(OUT, { recursive: true });
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicExponent: 65537 });
const toBig = (b: Buffer) => BigInt(`0x${b.toString('hex')}`);
const n = toBig(Buffer.from(publicKey.export({ format: 'jwk' }).n as string, 'base64url'));
const limbs = Array.from({ length: 24 }, (_, i) => (n >> (96n * BigInt(i))) & ((1n << 96n) - 1n));
const header = b64url(JSON.stringify({ alg: 'RS256', kid: KID, typ: 'JWT' }));
for (const [name, text] of [
  ['token', payloadOf('https://www.facebook.com')],
  ['google_iss', payloadOf('https://accounts.google.com')],
] as const) {
  const payload = b64url(text);
  const message = Buffer.from(`${header}.${payload}`);
  const hint = rsa2048Sha256CalldataBuilder(
    toBig(sign('RSA-SHA256', message, privateKey)),
    new Uint8Array(message),
    n,
    false,
  );
  const texts = CallData.compile([header, payload, KID].map((s) => byteArray.byteArrayFromString(s))) as string[];
  writeFileSync(new URL(`${name}.txt`, OUT), `${[...texts.map(BigInt), ...limbs, ...hint].map(String).join('\n')}\n`);
  console.log(name, 'payload bytes', text.length);
}
