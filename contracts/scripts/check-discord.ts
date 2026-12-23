// Run after scarb build --no-default-features --features discord. No RPC or signing.
import { hash, json } from 'starknet';
import { discord } from '../../packages/shared/src/discord';
import { readFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';

function classHash(name: string) {
  const path = new URL(`../target/dev/kamui_${name}.contract_class.json`, import.meta.url);
  return hash.computeSierraContractClassHash(json.parse(readFileSync(path, 'utf8')));
}

// Isolated Sepolia test relayer. UDC unique=false.
const owner = '0x5bf22a824e3d20dfe018fab5de043a9cab41c45361f4ded0f2e2fc51776118e';
const salt = '0x' + Buffer.from('kamui_discord_v1').toString('hex');
const registryClass = classHash('JwkRegistry');
const address = hash.calculateContractAddressFromHash(salt, registryClass, [owner], 0);
assert.equal(address, discord.registry);
assert.equal(classHash('KamuiAccount'), discord.account);
const component = readFileSync(new URL('../src/social/component.cairo', import.meta.url), 'utf8');
assert.ok(component.includes(discord.registry));
console.log({ registryClass, address, account: discord.account });
