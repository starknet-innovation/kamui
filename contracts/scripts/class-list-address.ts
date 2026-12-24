// The address of the version list (src/class_list.cairo) on each network, from the class hash of
// the build and the admins and salt named in src/upgrade.cairo. Fails if a pinned address there is
// another one. Reads files only. Usage, after `scarb build`:
//   bun run class-list-address.ts
//
// The list is deployed through the Universal Deployer with unique = false, as the JwkRegistry was:
// the deployer in the derivation is 0 and the salt is used as given
// (docs/mainnet-foundation-registry.md, "How the counterfactual addresses work").
import { readFileSync } from 'node:fs';
import { ec, hash, json, num } from 'starknet';

const at = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const source = at('../src/upgrade.cairo').replace(/\s+/g, ' ');
const find = (pattern: string) => {
  const match = source.match(new RegExp(pattern));
  if (!match) throw new Error(`not found in src/upgrade.cairo: ${pattern}`);
  return match[1]!;
};

const short = (text: string) => `0x${Buffer.from(text).toString('hex')}`;

/** The protocol's formula written out, against starknet.js's own function. */
function address(salt: string, classHash: string, calldata: string[]): string {
  const h = (a: string, b: string) => ec.starkCurve.pedersen(BigInt(a), BigInt(b));
  const chain = (v: string[]) => h(v.reduce(h, '0x0'), num.toHex(v.length));
  const full = chain([short('STARKNET_CONTRACT_ADDRESS'), '0x0', salt, classHash, chain(calldata)]);
  const written = num.toHex(BigInt(full) % (2n ** 251n - 256n));
  if (BigInt(written) !== BigInt(hash.calculateContractAddressFromHash(salt, classHash, calldata, 0))) {
    throw new Error('the two derivations disagree');
  }
  return written;
}

// Control: the mainnet JwkRegistry, on chain since 15 December 2026 (same document).
const registry = address(
  '0x6a776b5f72656769737472795f736e665f7631',
  '0x265e85231091ca3f339a5b6a2257b867f145f6768739a3e2881f969b34d558',
  ['0x47a69bea97ed0561d974cf2ce78ef38aac07394b070a7ee96cad7596185030f'],
);
if (registry !== '0x42af5e310e393f7e83533cea62f907b8cd08eb745fef0e0243faf0b5bc1d403') throw new Error('control failed');

const classHash = hash.computeSierraContractClassHash(
  json.parse(at('../target/dev/kamui_AccountClassList.contract_class.json')),
);
const salt = short(find(`CLASS_LIST_SALT: felt252 = '(\\w+)'`));
console.log(`class   ${classHash}\nsalt    ${salt}`);
let wrong = false;
for (const network of ['mainnet', 'sepolia']) {
  const pin = (name: string) =>
    find(`#\\[cfg\\(feature: '${network}'\\)\\] pub const ${name}: ContractAddress = (0x[0-9a-fA-F]+)`);
  const expected = address(salt, classHash, [pin('CLASS_LIST_ADMIN')]);
  const ok = BigInt(pin('CLASS_LIST_ADDRESS')) === BigInt(expected);
  wrong ||= !ok;
  console.log(
    `${network} admin ${pin('CLASS_LIST_ADMIN')} address ${expected} ${ok ? 'pinned' : `WRONG PIN ${pin('CLASS_LIST_ADDRESS')}`}`,
  );
}
if (wrong) process.exit(1);
