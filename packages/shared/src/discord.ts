// What is different about a Discord sign-in, shared by the services and the keychain. The contract
// rules these mirror are in contracts/src/jwt/ (types.cairo, parsing.cairo, rsa4096.cairo).

export const DISCORD_ISS = 'https://discord.com';
/** Discord's signing keys. The answer allows any origin, so a browser can read it too. */
export const DISCORD_CERTS = 'https://discord.com/api/oauth2/keys';

const LIMB_BITS = 96n;
/** An RSA-4096 number as the contract takes it: 43 limbs of 96 bits, low to high.
 * The registry stores, and `KeySet4096` emits, the poseidon hash of a key's limbs. */
export const LIMBS_4096 = 43;

export function limbs4096(value: bigint): bigint[] {
  if (value < 0n || value >> 4096n) throw new Error('not a 4096-bit number');
  return Array.from({ length: LIMBS_4096 }, (_, i) => (value >> (LIMB_BITS * BigInt(i))) & ((1n << LIMB_BITS) - 1n));
}

/**
 * What `verify_login` takes in place of garaga's hint for a 4096-bit key: the modulus, the signature
 * s, then quotient and remainder of each of the 17 reductions of s^65537 (16 squarings, then one
 * multiplication by s). 1548 limbs.
 */
export function rsa4096Witness(s: bigint, n: bigint): bigint[] {
  const out = [...limbs4096(n), ...limbs4096(s)];
  let x = s;
  for (let i = 0; i < 17; i++) {
    const product = x * (i === 16 ? s : x);
    x = product % n;
    out.push(...limbs4096(product / n), ...limbs4096(x));
  }
  return out;
}

type PublishedKey = { kid: string; kty: string; alg?: string; use?: string; n: string; e: string };

/**
 * The modulus of a published Discord signing key, or null when it is not one the contract can use:
 * RS256, signing, e = 65537, canonical base64url of exactly 4096 bits, odd.
 */
export function discordModulus(key: PublishedKey): bigint | null {
  if (key.kty !== 'RSA' || key.alg !== 'RS256' || key.use !== 'sig' || key.e !== 'AQAB') return null;
  // 512 bytes are 683 characters; the last one carries 4 bits of data and 2 that must be zero.
  if (typeof key.n !== 'string' || !/^[A-Za-z0-9_-]{682}[AEIMQUYcgkosw048]$/.test(key.n)) return null;
  const binary = atob(key.n.replace(/-/g, '+').replace(/_/g, '/') + '=');
  let n = 0n;
  for (let i = 0; i < binary.length; i++) n = (n << 8n) | BigInt(binary.charCodeAt(i));
  return n >> 4095n === 1n && (n & 1n) === 1n ? n : null;
}

/**
 * The `aud` an account commits to. Google and Apple send one string. Discord sends a list, which
 * must hold exactly one: the contract refuses any other form, so it is refused here first.
 */
export function tokenAudience(payload: { iss?: unknown; aud?: unknown }): unknown {
  if (payload.iss !== DISCORD_ISS) return payload.aud;
  return Array.isArray(payload.aud) && payload.aud.length === 1 ? payload.aud[0] : undefined;
}
