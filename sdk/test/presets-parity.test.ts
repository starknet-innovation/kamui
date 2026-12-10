// The backend keeps its own reading of the preset registry (its image is built from
// services/backend alone). These tests pin both readings to the same answers on the committed
// folder and on edge cases, so the keychain never shows a call as sponsored that the backend
// would refuse, or the reverse.
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { hash } from 'starknet';
import { shortStringFelt } from '../src/utils';
import { isSponsoredCall, loadPresetRegistry, presetChainName } from '../src/presets';
import {
  isSponsoredCall as backendIsSponsoredCall,
  loadSponsoredPresets as backendLoadPresets,
  presetChainName as backendChainName,
} from '../../services/backend/src/services/sponsor/presets';

const folder = new URL('../../presets/', import.meta.url);
const files = Object.fromEntries(
  readdirSync(folder)
    .filter((name) => name.endsWith('.json') && name !== 'schema.json')
    .map((name) => [name.slice(0, -5), JSON.parse(readFileSync(new URL(name, folder), 'utf8'))]),
);
const CHAINS = ['SN_MAIN', 'SN_SEPOLIA'].map((name) => shortStringFelt(name));

describe('preset parity with the backend', () => {
  test('both read the committed folder to the same presets', () => {
    const sdk = loadPresetRegistry(files);
    const backend = backendLoadPresets(folder.pathname);
    expect(Object.keys(backend).sort()).toEqual(Object.keys(sdk).sort());
  });

  test('both sponsor exactly the same calls', () => {
    const sdk = loadPresetRegistry(files);
    const backend = backendLoadPresets(folder.pathname);
    for (const [id, preset] of Object.entries(sdk)) {
      for (const chainId of CHAINS) {
        for (const chain of Object.values(preset.chains)) {
          for (const contract of chain!.contracts) {
            for (const method of contract.methods) {
              const selector = hash.getSelectorFromName(method.entrypoint);
              expect(backendIsSponsoredCall(backend, id, chainId, contract.address, selector)).toBe(isSponsoredCall(preset, chainId, contract.address, selector));
            }
            expect(backendIsSponsoredCall(backend, id, chainId, contract.address, hash.getSelectorFromName('not_listed'))).toBe(false);
            expect(isSponsoredCall(preset, chainId, contract.address, hash.getSelectorFromName('not_listed'))).toBe(false);
          }
        }
      }
    }
  });

  test('both name the networks the same way', () => {
    for (const chainId of [...CHAINS, '0x1', shortStringFelt('SN_GOERLI')]) {
      expect(backendChainName(chainId)).toBe(presetChainName(chainId));
    }
  });
});
