// Reviewed presets as `/sponsor` reads them: the folder, the sponsored flag, and the refusal of
// any call a budget's preset does not sponsor.
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { hash, type Call } from 'starknet';
import { shortStringFelt } from '../../short-string';
import { outsideExecutionCall } from '../../../../../sdk/src/outside';
import { HttpError } from '../../http';
import { assertSponsoredCalls } from '../recovery/sponsor';
import { parseBudgets, defaultAnonymous } from './budgets';
import { parseFundingPolicy } from './funding';
import { isSponsoredCall, loadSponsoredPresets, presetChainName, sponsoredPreset } from './presets';

const SEPOLIA = '0x534e5f5345504f4c4941';
const MAINNET = shortStringFelt('SN_MAIN');
const GAME = '0x2f8ce9fcc5f6e165ab5dcccf865c4c08e7d752d6b930938195683eef9f43dfc';
const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
const ACCOUNT = '0x3ec3b3ead6762ecf0172e0d5e3f9df472e66608e3f483f300a784dc9652d193';

const preset = () => ({
  id: 'example-game',
  name: 'Example Game',
  origins: ['https://game.example'],
  chains: {
    SN_SEPOLIA: {
      contracts: [
        { address: GAME, name: 'Game board', methods: [{ entrypoint: 'move', name: 'Move', sponsored: true }, { entrypoint: 'rest', name: 'Rest' }] },
        { address: STRK, name: 'STRK', methods: [{ entrypoint: 'transfer', name: 'Pay', sponsored: false }] },
      ],
      limits: [{ token: STRK, maxPerCall: '0x1', maxPerWindow: '0x1', windowSeconds: 60 }],
    },
  },
});

function folder(files: Record<string, unknown>): string {
  const dir = mkdtempSync(`${tmpdir()}/kamui-presets-`);
  for (const [name, value] of Object.entries(files)) writeFileSync(`${dir}/${name}`, typeof value === 'string' ? value : JSON.stringify(value));
  return dir;
}

const status = (work: () => unknown) => {
  try {
    work();
    return 'ok';
  } catch (e) {
    return `${(e as HttpError).status} ${(e as Error).message}`;
  }
};
const signed = (calls: Call[]) => outsideExecutionCall(ACCOUNT, calls, '0x1', { executeBefore: 1_800_000_600 }, ['0x2', '0x3', '0x4', '0x5']).calldata as string[];

describe('reading presets for sponsorship', () => {
  test('keeps only the sponsored address and selector pairs, by network', () => {
    const read = sponsoredPreset(preset(), 'example-game');
    expect(read.sponsored.SN_SEPOLIA!.size).toBe(1);
    expect(isSponsoredCall({ 'example-game': read }, 'example-game', SEPOLIA, GAME, hash.getSelectorFromName('move'))).toBe(true);
    // Addresses and selectors compare as felts, not as spellings.
    expect(isSponsoredCall({ 'example-game': read }, 'example-game', SEPOLIA, GAME.replace('0x2f', '0x002f'), hash.getSelectorFromName('move'))).toBe(true);
    expect(isSponsoredCall({ 'example-game': read }, 'example-game', SEPOLIA, GAME, hash.getSelectorFromName('rest'))).toBe(false);
    expect(isSponsoredCall({ 'example-game': read }, 'example-game', SEPOLIA, STRK, hash.getSelectorFromName('transfer'))).toBe(false);
    expect(isSponsoredCall({ 'example-game': read }, 'example-game', MAINNET, GAME, hash.getSelectorFromName('move'))).toBe(false);
    expect(isSponsoredCall({ 'example-game': read }, 'other', SEPOLIA, GAME, hash.getSelectorFromName('move'))).toBe(false);
    expect(presetChainName(SEPOLIA)).toBe('SN_SEPOLIA');
    expect(presetChainName('0x1')).toBeNull();
  });

  test('refuses what it cannot read', () => {
    expect(() => sponsoredPreset(preset(), 'other')).toThrow('PRESET_INVALID other: id does not match');
    expect(() => sponsoredPreset({ ...preset(), chains: { SN_GOERLI: preset().chains.SN_SEPOLIA } }, 'example-game')).toThrow('unknown network');
    const badFlag = preset() as any;
    badFlag.chains.SN_SEPOLIA.contracts[0].methods[0].sponsored = 'yes';
    expect(() => sponsoredPreset(badFlag, 'example-game')).toThrow('bad sponsored flag');
    const badAddress = preset() as any;
    badAddress.chains.SN_SEPOLIA.contracts[0].address = 'game';
    expect(() => sponsoredPreset(badAddress, 'example-game')).toThrow('bad contract');
  });

  test('reads a folder, skipping the schema; a missing folder is empty', () => {
    const dir = folder({ 'example-game.json': preset(), 'schema.json': { $schema: 'x' }, 'notes.md': 'text' });
    expect(Object.keys(loadSponsoredPresets(dir))).toEqual(['example-game']);
    expect(loadSponsoredPresets(`${dir}/nowhere`)).toEqual({});
    expect(() => loadSponsoredPresets(folder({ 'broken.json': '{' }))).toThrow('PRESET_INVALID broken: not JSON');
    expect(() => loadSponsoredPresets(folder({ 'renamed.json': preset() }))).toThrow('PRESET_INVALID renamed');
  });

  test('the repository folder reads', () => {
    const registry = loadSponsoredPresets(new URL('../../../../../presets', import.meta.url).pathname);
    expect(registry['ping-demo']?.sponsored.SN_SEPOLIA?.size).toBe(1);
  });
});

describe('a budget that names a preset', () => {
  const presets = { 'example-game': sponsoredPreset(preset(), 'example-game') };
  const budget = { name: 'app', txPerPeriod: 10, periodSeconds: 3600, perAccountPerPeriod: 10, maxFeePerTx: 1n, preset: 'example-game' };
  const ctx = { presets, chainId: SEPOLIA };

  test('pays only for sponsored calls, each of them', () => {
    expect(status(() => assertSponsoredCalls(budget, signed([{ contractAddress: GAME, entrypoint: 'move', calldata: [] }]), ctx))).toBe('ok');
    expect(status(() => assertSponsoredCalls(budget, signed([{ contractAddress: GAME, entrypoint: 'move', calldata: [] }, { contractAddress: GAME, entrypoint: 'move', calldata: ['0x1'] }]), ctx))).toBe('ok');
    expect(status(() => assertSponsoredCalls(budget, signed([{ contractAddress: GAME, entrypoint: 'rest', calldata: [] }]), ctx))).toBe('403 CALL_NOT_SPONSORED');
    expect(status(() => assertSponsoredCalls(budget, signed([{ contractAddress: GAME, entrypoint: 'move', calldata: [] }, { contractAddress: STRK, entrypoint: 'transfer', calldata: ['0x1', '0x1', '0x0'] }]), ctx))).toBe('403 CALL_NOT_SPONSORED');
    // A call to the account itself, however it is signed, is not something an app's budget pays for.
    expect(status(() => assertSponsoredCalls(budget, signed([{ contractAddress: ACCOUNT, entrypoint: 'revoke_all_sessions', calldata: [] }]), ctx))).toBe('403 CALL_NOT_SPONSORED');
    expect(status(() => assertSponsoredCalls(budget, signed([{ contractAddress: GAME, entrypoint: 'move', calldata: [] }]), { presets, chainId: MAINNET }))).toBe('403 CALL_NOT_SPONSORED');
  });

  test('an outside execution bound to the local relayer is still checked by its calls, not refused for its caller', () => {
    const bound = (calls: Call[]) => outsideExecutionCall(ACCOUNT, calls, '0x1', { caller: '0x123', executeBefore: 1_800_000_600 }, ['0x2', '0x3', '0x4', '0x5']).calldata as string[];
    expect(status(() => assertSponsoredCalls(budget, bound([{ contractAddress: GAME, entrypoint: 'move', calldata: [] }]), ctx))).toBe('ok');
    expect(status(() => assertSponsoredCalls(budget, bound([{ contractAddress: GAME, entrypoint: 'rest', calldata: [] }]), ctx))).toBe('403 CALL_NOT_SPONSORED');
  });

  test('a budget without a preset is not checked; a preset without a registry cannot be served', () => {
    expect(status(() => assertSponsoredCalls({ ...budget, preset: undefined }, signed([{ contractAddress: GAME, entrypoint: 'rest', calldata: [] }]), ctx))).toBe('ok');
    expect(status(() => assertSponsoredCalls(budget, signed([{ contractAddress: GAME, entrypoint: 'move', calldata: [] }]), {}))).toBe('503 PRESETS_UNAVAILABLE');
    // Calldata the relayer could not send is refused before anything is read from it.
    expect(status(() => assertSponsoredCalls(budget, ['0x1', '0x2'], ctx))).toBe('400 BAD_CALLDATA');
    expect(status(() => assertSponsoredCalls(budget, signed([{ contractAddress: GAME, entrypoint: 'move', calldata: [] }]).slice(0, 6), ctx))).toBe('400 BAD_CALLDATA');
  });

  test('preset ids travel from the budgets file and the funding policy', () => {
    const budgets = parseBudgets({ apps: [{ name: 'game', key: 'kamui_app_test_0123456789abcdef', txPerPeriod: 10, preset: 'example-game' }] }, defaultAnonymous('SN_SEPOLIA', undefined));
    expect(budgets.byKey.get('kamui_app_test_0123456789abcdef')?.preset).toBe('example-game');
    expect(() => parseBudgets({ apps: [{ name: 'game', key: 'kamui_app_test_0123456789abcdef', txPerPeriod: 10, preset: 'Bad Id' }] }, defaultAnonymous('SN_SEPOLIA', undefined))).toThrow('preset must be a preset id');

    const limit = { periodSeconds: 3600, txPerPeriod: 10, perAccountPerPeriod: 10, maxFeePerTx: '1000', maxFeePerPeriod: '10000', perAccountMaxFeePerPeriod: '10000' };
    const credentialHash = 'a'.repeat(64);
    const policy = (preset: unknown) => ({ global: limit, operations: { sponsor: limit, deployment: limit, recovery: limit }, apps: { kamui_app_test_0123456789abcdef: { ...limit, credentialHash, ...(preset === undefined ? {} : { preset }) } }, allowExternalPaymaster: false });
    expect(parseFundingPolicy(policy('example-game')).apps['kamui_app_test_0123456789abcdef']!.preset).toBe('example-game');
    expect(parseFundingPolicy(policy(undefined)).apps['kamui_app_test_0123456789abcdef']!.preset).toBeUndefined();
    expect(() => parseFundingPolicy(policy('Bad Id'))).toThrow();
  });
});
