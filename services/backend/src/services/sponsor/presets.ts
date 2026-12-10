// Reviewed session presets, as `/sponsor` uses them (presets/README.md). The backend's image is
// built from services/backend alone, so this is its own copy of the part of sdk/src/presets.ts
// it needs: which calls an app's preset marks as sponsored. sdk/test/presets-parity.test.ts pins
// both copies to the same answers.
//
// With a preset named in an app's funding entry, the relayer pays only for calls to the methods
// the preset marks `"sponsored": true` on the current network. A leaked app credential can then
// spend the app's budget only on what the app itself wanted paid for.
import { readdirSync, readFileSync } from 'node:fs';
import { hash } from 'starknet';
import { shortStringText } from '../../short-string';

export type SponsoredPreset = {
  id: string;
  /** By network name: the `address:selector` pairs the preset sponsors, both as decimal felts. */
  sponsored: Record<string, Set<string>>;
};
export type SponsoredPresets = Record<string, SponsoredPreset>;

export const PRESET_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const CHAINS = ['SN_MAIN', 'SN_SEPOLIA'];
const HEX = /^0x[0-9a-fA-F]{1,64}$/;
const ENTRYPOINT = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

const pair = (to: string, selector: string) => `${BigInt(to)}:${BigInt(selector)}`;

/**
 * Reads one preset file for sponsorship. Only the fields `/sponsor` needs are checked here; the
 * full rules run in the SDK's tests on every commit, and a file that fails them never reaches a
 * release. Throws on anything this check cannot read.
 */
export function sponsoredPreset(value: unknown, id: string): SponsoredPreset {
  const bad = (why: string) => new Error(`PRESET_INVALID ${id}: ${why}`);
  if (typeof value !== 'object' || value === null) throw bad('not an object');
  const preset = value as Record<string, unknown>;
  if (preset.id !== id || !PRESET_ID.test(id)) throw bad('id does not match the file name');
  if (typeof preset.chains !== 'object' || preset.chains === null) throw bad('no chains');
  const sponsored: Record<string, Set<string>> = {};
  for (const [chain, scope] of Object.entries(preset.chains as Record<string, any>)) {
    if (!CHAINS.includes(chain)) throw bad(`unknown network ${chain}`);
    if (!Array.isArray(scope?.contracts)) throw bad(`${chain}: no contracts`);
    const set = new Set<string>();
    for (const contract of scope.contracts) {
      if (typeof contract?.address !== 'string' || !HEX.test(contract.address) || !Array.isArray(contract.methods)) throw bad(`${chain}: bad contract`);
      for (const method of contract.methods) {
        if (typeof method?.entrypoint !== 'string' || !ENTRYPOINT.test(method.entrypoint)) throw bad(`${chain}: bad method`);
        if (method.sponsored !== undefined && typeof method.sponsored !== 'boolean') throw bad(`${chain}: bad sponsored flag`);
        if (method.sponsored === true) set.add(pair(contract.address, hash.getSelectorFromName(method.entrypoint)));
      }
    }
    sponsored[chain] = set;
  }
  return { id, sponsored };
}

/** Every `*.json` in `dir` except `schema.json`, by file name. A missing folder is an empty registry. */
export function loadSponsoredPresets(dir: string): SponsoredPresets {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return {};
  }
  const registry: SponsoredPresets = {};
  for (const name of names.sort()) {
    if (!name.endsWith('.json') || name === 'schema.json') continue;
    const id = name.slice(0, -5);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(`${dir}/${name}`, 'utf8'));
    } catch {
      throw new Error(`PRESET_INVALID ${id}: not JSON`);
    }
    registry[id] = sponsoredPreset(parsed, id);
  }
  return registry;
}

/** The network name a chain id spells, or null. */
export function presetChainName(chainId: string): string | null {
  try {
    const name = shortStringText(chainId);
    return CHAINS.includes(name) ? name : null;
  } catch {
    return null;
  }
}

/** Whether the preset sponsors a call to `to` with `selector` on `chainId`. False for a preset or network it does not know. */
export function isSponsoredCall(registry: SponsoredPresets, presetId: string, chainId: string, to: string, selector: string): boolean {
  const chain = presetChainName(chainId);
  const set = chain ? registry[presetId]?.sponsored[chain] : undefined;
  return set?.has(pair(to, selector)) ?? false;
}
