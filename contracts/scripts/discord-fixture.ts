// Only the public key, token segments and witness enter the Cairo test vector.
import { generateKeyPairSync, sign } from 'node:crypto';
import { byteArray, CallData, hash } from 'starknet';
import { discordLimbs, discordWitness } from '../../keychain/src/discord-rsa';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 4096 });
const n = BigInt('0x' + Buffer.from(publicKey.export({ format: 'jwk' }).n!, 'base64url').toString('hex'));
const encode = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const header = encode({ alg: 'RS256', kid: 'test-kid' });
const payload = encode({
  iss: 'https://discord.com',
  sub: 'sub-1',
  aud: ['1584919464749703261'],
  nonce: hash.computePoseidonHashOnElements([0x222n, 0x333n]),
  iat: 1000000,
  exp: 2000000,
});
const signature = BigInt('0x' + sign('RSA-SHA256', Buffer.from(header + '.' + payload), privateKey).toString('hex'));
const data = [
  ...CallData.compile([byteArray.byteArrayFromString(header), byteArray.byteArrayFromString(payload)]),
  ...discordLimbs(n),
  ...discordWitness(signature, n),
];
await Bun.write(new URL('../tests/data/discord.txt', import.meta.url), data.join('\n') + '\n');
