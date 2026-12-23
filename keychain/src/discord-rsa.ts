// Fixed-width Serde blocks shared with contracts/src/jwt/discord.cairo.
export function discordLimbs(n: bigint) {
  if (n < 0n || n >= 1n << 4096n) throw Error('Invalid RSA-4096 integer');
  return Array.from({ length: 48 }, (_, i) => (n >> BigInt(i * 96)) & ((1n << 96n) - 1n));
}

export function discordWitness(signature: bigint, modulus: bigint) {
  if (modulus < 1n << 4095n || modulus >= 1n << 4096n || !(modulus & 1n) || signature >= modulus)
    throw Error('Invalid Discord signing key or signature');
  const hint = discordLimbs(signature);
  let x = signature;
  for (let i = 0; i < 17; i++) {
    const product = x * (i === 16 ? signature : x);
    x = product % modulus;
    hint.push(...discordLimbs(product / modulus), ...discordLimbs(x));
  }
  return hint;
}
