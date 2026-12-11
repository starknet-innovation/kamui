// Reviewed session presets, as `/sponsor` uses them (presets/README.md).
// Imports parsing and chain-name rules directly from sdk/src/presets.ts so the backend and SDK
// share one implementation instead of maintaining a manual copy.
//
// With a preset named in an app's funding entry, the relayer pays only for calls to the methods
// the preset marks `"sponsored": true` on the current network. A leaked app credential can then
// spend the app's budget only on what the app itself wanted paid for.
import { readdirSync, readFileSync } from 'node:fs';
import { hash } from 'starknet';
import {
  PRESET_ID,
  parsePreset,
  presetChainName,
} from '../../../../../sdk/src/presets';

export { PRESET_ID, presetChainName };

export type SponsoredPreset = {
  id: string;
  /** By network name: the `address:selector` pairs the preset sponsors, both as decimal felts. */
  sponsored: Record<string, Set<string>>;
};
export type SponsoredPresets = Record<string, SponsoredPreset>;

const pair = (to: string, selector: string) => `${BigInt(to)}:${BigInt(selector)}`;

/**
 * Reads and validates one preset file using the SDK's `parsePreset`, then indexes the
 * `"sponsored": true` `(address, selector)` pairs per network for O(1) lookup in `/sponsor`.
 */
export function sponsoredPreset(value: unknown, id: string): SponsoredPreset {
  let preset;
  try {
    preset = parsePreset(value, id);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`PRESET_INVALID ${id}: ${message}`);
  }
  const sponsored: Record<string, Set<string>> = {};
  for (const [chain, scope] of Object.entries(preset.chains)) {
    if (!scope) continue;
    const set = new Set<string>();
    for (const contract of scope.contracts) {
      for (const method of contract.methods) {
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

/** Whether the preset sponsors a call to `to` with `selector` on `chainId`. False for a preset or network it does not know. */
export function isSponsoredCall(registry: SponsoredPresets, presetId: string, chainId: string, to: string, selector: string): boolean {
  const chain = presetChainName(chainId);
  const set = chain ? registry[presetId]?.sponsored[chain] : undefined;
  return set?.has(pair(to, selector)) ?? false;
}
