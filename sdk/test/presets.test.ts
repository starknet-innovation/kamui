// Reviewed session presets: the format, the registry folder this repository commits, and how a
// connect request names one.
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { hash } from 'starknet';
import { shortStringFelt } from '../src/utils';
import {
  beginConnect,
  describeScopedCall,
  finishConnect,
  isPresetOrigin,
  isSponsoredCall,
  loadPresetRegistry,
  parseConnectRequest,
  parsePreset,
  presetChainName,
  presetForOrigin,
  presetProblems,
  presetScope,
  resolvePreset,
  toFragment,
  type Preset,
  type KeyValueStore,
} from '../src';

const SEPOLIA = shortStringFelt('SN_SEPOLIA');
const MAINNET = shortStringFelt('SN_MAIN');
const GAME = '0x2f8ce9fcc5f6e165ab5dcccf865c4c08e7d752d6b930938195683eef9f43dfc';
const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';

type Loose = { id: string; name: string; description?: string; origins: string[]; chains: Record<string, { contracts: { address: string; name: string; description?: string; methods: { entrypoint: string; name: string; description?: string; sponsored?: boolean }[] }[]; limits?: { token: string; maxPerCall: string; maxPerWindow: string; windowSeconds: number }[] }> };

const valid = (): Loose => ({
  id: 'example-game',
  name: 'Example Game',
  origins: ['https://game.example', 'http://localhost:5199'],
  chains: {
    SN_SEPOLIA: {
      contracts: [
        { address: GAME, name: 'Game board', description: 'Where moves are recorded.', methods: [{ entrypoint: 'move', name: 'Move', description: 'Moves your piece.', sponsored: true }, { entrypoint: 'rest', name: 'Rest' }] },
        { address: STRK, name: 'STRK', methods: [{ entrypoint: 'transfer', name: 'Pay an entry fee', description: 'Sends STRK to the game.' }] },
      ],
      limits: [{ token: STRK, maxPerCall: '0xde0b6b3a7640000', maxPerWindow: '0x14d1120d7b160000', windowSeconds: 3600 }],
    },
  },
});

function memoryStore(): KeyValueStore {
  const map = new Map<string, string>();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k) };
}

describe('preset format', () => {
  test('a valid preset has no problems and parses with defaults filled in', () => {
    expect(presetProblems(valid(), 'example-game')).toEqual([]);
    const preset = parsePreset(valid(), 'example-game');
    expect(preset.chains.SN_SEPOLIA!.contracts[0]!.methods[1]!.sponsored).toBe(false);
    expect(preset.chains.SN_SEPOLIA!.limits).toHaveLength(1);
    expect(preset.description).toBeUndefined();
  });

  test('the id must match the file name', () => {
    expect(presetProblems(valid(), 'other')).toEqual(['id "example-game" does not match the file name "other"']);
    expect(presetProblems({ ...valid(), id: 'Bad Id' })[0]).toContain('id must be');
  });

  test('origins are bare https or loopback http origins, listed once', () => {
    expect(isPresetOrigin('https://game.example')).toBe(true);
    expect(isPresetOrigin('http://localhost:5173')).toBe(true);
    expect(isPresetOrigin('http://app.localhost')).toBe(true);
    expect(isPresetOrigin('http://127.0.0.1:8080')).toBe(true);
    expect(isPresetOrigin('http://game.example')).toBe(false);
    expect(isPresetOrigin('https://game.example/')).toBe(false);
    expect(isPresetOrigin('https://game.example/path')).toBe(false);
    expect(isPresetOrigin('game.example')).toBe(false);
    expect(presetProblems({ ...valid(), origins: ['http://game.example'] })[0]).toContain('not a bare https origin');
    expect(presetProblems({ ...valid(), origins: ['https://game.example', 'https://game.example'] })).toEqual(['an origin is listed twice']);
    expect(presetProblems({ ...valid(), origins: [] })[0]).toContain('origins must list');
  });

  test('a network scope follows the keychain rules for any request', () => {
    const blocked = valid();
    blocked.chains.SN_SEPOLIA!.contracts[0]!.methods.push({ entrypoint: 'upgrade', name: 'Upgrade' });
    expect(presetProblems(blocked)).toEqual(["SN_SEPOLIA: session: 'upgrade' can never be called by a session"]);

    const unlimited = valid();
    unlimited.chains.SN_SEPOLIA!.limits = [];
    expect(presetProblems(unlimited)).toEqual([`SN_SEPOLIA: no spending limit for transfer on ${STRK}`]);

    const tooMany = valid();
    tooMany.chains.SN_SEPOLIA!.contracts[0]!.methods = Array.from({ length: 64 }, (_, i) => ({ entrypoint: `fn_${i}`, name: `Function ${i}` }));
    expect(presetProblems(tooMany)).toEqual(['SN_SEPOLIA: session: more than 64 scope entries']);

    expect(presetProblems({ ...valid(), chains: { SN_GOERLI: valid().chains.SN_SEPOLIA! } })[0]).toContain('unknown network "SN_GOERLI"');
    expect(presetProblems({ ...valid(), chains: {} })).toEqual(['chains must name at least one network']);
  });

  test('contracts and methods are checked one by one', () => {
    const twice = valid();
    twice.chains.SN_SEPOLIA!.contracts.push({ ...twice.chains.SN_SEPOLIA!.contracts[0]!, address: GAME.toUpperCase().replace('0X', '0x') });
    expect(presetProblems(twice)[0]).toContain('listed twice');

    const dupMethod = valid();
    dupMethod.chains.SN_SEPOLIA!.contracts[0]!.methods.push({ entrypoint: 'move', name: 'Move again' });
    expect(presetProblems(dupMethod)).toEqual([`SN_SEPOLIA: contract ${GAME}: move is listed twice`]);

    const badName = valid();
    badName.chains.SN_SEPOLIA!.contracts[0]!.methods[0]!.name = 'x'.repeat(61);
    expect(presetProblems(badName)[0]).toContain('name must be text of at most 60');

    const badSponsored = valid() as any;
    badSponsored.chains.SN_SEPOLIA.contracts[0].methods[0].sponsored = 'yes';
    expect(presetProblems(badSponsored)[0]).toContain('sponsored must be true or false');

    const badLimit = valid() as any;
    badLimit.chains.SN_SEPOLIA.limits = [{ token: STRK, maxPerCall: 1, maxPerWindow: '0x1', windowSeconds: 3600 }];
    expect(presetProblems(badLimit)[0]).toContain('a spending limit needs');

    // Holes in sparse arrays are refused like any other entry that is not an object.
    const sparseContracts = valid() as any;
    sparseContracts.chains.SN_SEPOLIA.contracts = [, ...sparseContracts.chains.SN_SEPOLIA.contracts];
    expect(presetProblems(sparseContracts)).toEqual(['SN_SEPOLIA: a contract entry is not an object']);
    const sparseLimits = valid() as any;
    sparseLimits.chains.SN_SEPOLIA.limits = new Array(1);
    expect(presetProblems(sparseLimits)[0]).toContain('a spending limit needs');

    expect(presetProblems('nope')).toEqual(['a preset must be an object']);
    expect(() => parsePreset({ ...valid(), name: '' }, 'example-game')).toThrow('preset example-game: name must be');
  });

  test('a registry refuses two presets sharing an origin on one network', () => {
    const other = { ...valid(), id: 'other-game', chains: { SN_SEPOLIA: valid().chains.SN_SEPOLIA! } };
    expect(() => loadPresetRegistry({ 'example-game': valid(), 'other-game': other })).toThrow('https://game.example on SN_SEPOLIA already belongs to preset example-game');
    const elsewhere = { ...other, chains: { SN_MAIN: valid().chains.SN_SEPOLIA! } };
    expect(Object.keys(loadPresetRegistry({ 'example-game': valid(), 'other-game': elsewhere }))).toEqual(['example-game', 'other-game']);
  });
});

describe('resolving a preset for a request', () => {
  const registry = loadPresetRegistry({ 'example-game': valid() });

  test('network names', () => {
    expect(presetChainName(SEPOLIA)).toBe('SN_SEPOLIA');
    expect(presetChainName(MAINNET)).toBe('SN_MAIN');
    expect(presetChainName('0x1234')).toBeNull();
    expect(presetChainName('not hex')).toBeNull();
  });

  test('applies only to a listed origin on a covered network', () => {
    expect(resolvePreset(registry, 'nope', 'https://game.example', SEPOLIA)).toEqual({ status: 'unknown' });
    expect(resolvePreset(registry, 'example-game', 'https://evil.example', SEPOLIA).status).toBe('origin');
    expect(resolvePreset(registry, 'example-game', 'https://game.example', MAINNET).status).toBe('chain');
    const ok = resolvePreset(registry, 'example-game', 'http://localhost:5199', SEPOLIA);
    expect(ok.status).toBe('ok');
    if (ok.status !== 'ok') throw new Error();
    expect(ok.chainName).toBe('SN_SEPOLIA');
    expect(presetScope(ok.chain)).toEqual({
      calls: [{ to: GAME, entrypoint: 'move' }, { to: GAME, entrypoint: 'rest' }, { to: STRK, entrypoint: 'transfer' }],
      limits: [{ token: STRK, maxPerCall: '0xde0b6b3a7640000', maxPerWindow: '0x14d1120d7b160000', windowSeconds: 3600 }],
    });
  });

  test('the account page finds the preset by origin, and names each call', () => {
    const found = presetForOrigin(registry, 'https://game.example', SEPOLIA);
    expect(found?.preset.id).toBe('example-game');
    expect(presetForOrigin(registry, 'https://game.example', MAINNET)).toBeNull();
    expect(presetForOrigin(registry, 'https://other.example', SEPOLIA)).toBeNull();
    const described = describeScopedCall(found!.chain, { to: GAME.replace('0x2f', '0x02f'), entrypoint: 'move' });
    expect(described?.contract.name).toBe('Game board');
    expect(described?.method.name).toBe('Move');
    expect(describeScopedCall(found!.chain, { to: GAME, entrypoint: 'jump' })).toBeNull();
  });

  test('only methods marked sponsored are sponsored, matched by selector', () => {
    const preset: Preset = registry['example-game']!;
    expect(isSponsoredCall(preset, SEPOLIA, GAME, hash.getSelectorFromName('move'))).toBe(true);
    expect(isSponsoredCall(preset, SEPOLIA, GAME, hash.getSelectorFromName('rest'))).toBe(false);
    expect(isSponsoredCall(preset, SEPOLIA, STRK, hash.getSelectorFromName('transfer'))).toBe(false);
    expect(isSponsoredCall(preset, SEPOLIA, STRK, hash.getSelectorFromName('move'))).toBe(false);
    expect(isSponsoredCall(preset, MAINNET, GAME, hash.getSelectorFromName('move'))).toBe(false);
  });
});

describe('a connect request naming a preset', () => {
  const base = { keychainUrl: 'https://keychain.example', redirectUri: 'https://game.example/', validUntil: 2_000_000_000, maxCalls: 10 };

  test('travels with or without its own calls, and the answer may replace the scope', () => {
    const store = memoryStore();
    const url = beginConnect({ ...base, preset: 'example-game' }, store);
    const request = parseConnectRequest(new URL(url).hash, 'https://game.example/page')!;
    expect(request.preset).toBe('example-game');
    expect(request.override).toBeUndefined();
    expect(request.session.calls).toEqual([]);

    const answer = toFragment({ v: 1, id: request.id, ok: true, account: '0x7a1', chainId: SEPOLIA, classHash: '0x1e12', calls: [{ to: GAME, entrypoint: 'move' }] });
    const connection = finishConnect(answer, store)!;
    expect(connection.session.calls).toEqual([{ to: GAME, entrypoint: 'move' }]);
  });

  test('without a preset the answer leaves the asked scope in place', () => {
    const store = memoryStore();
    const url = beginConnect({ ...base, calls: [{ to: GAME, entrypoint: 'move' }] }, store);
    const request = parseConnectRequest(new URL(url).hash, 'https://game.example/')!;
    expect(request.preset).toBeUndefined();
    const connection = finishConnect(toFragment({ v: 1, id: request.id, ok: true, account: '0x7a1', chainId: SEPOLIA, classHash: '0x1e12' }), store)!;
    expect(connection.session.calls).toEqual([{ to: GAME, entrypoint: 'move' }]);
  });

  test('override travels only with a preset', () => {
    const store = memoryStore();
    const url = beginConnect({ ...base, preset: 'example-game', override: true, calls: [{ to: GAME, entrypoint: 'rest' }] }, store);
    const request = parseConnectRequest(new URL(url).hash, 'https://game.example/')!;
    expect(request.override).toBe(true);
    expect(request.session.calls).toEqual([{ to: GAME, entrypoint: 'rest' }]);
    expect(() => beginConnect({ ...base, override: true, calls: [{ to: GAME, entrypoint: 'rest' }] }, memoryStore())).toThrow('override needs a preset');
    expect(() => beginConnect({ ...base }, memoryStore())).toThrow('needs calls or a preset');
  });

  test('the keychain refuses malformed preset fields and an empty scope without a preset', () => {
    const wire = (extra: Record<string, unknown>) =>
      toFragment({ v: 1, id: '0x1', redirectUri: 'https://game.example/', session: { publicKey: '0x1', validUntil: 2, maxCalls: 1, maxFeePerTx: '0x0', calls: [], limits: [] }, ...extra });
    expect(() => parseConnectRequest(wire({}), 'https://game.example/')).toThrow('names no contract');
    expect(() => parseConnectRequest(wire({ preset: 'Bad Id' }), 'https://game.example/')).toThrow('bad preset id');
    expect(() => parseConnectRequest(wire({ preset: 'x'.repeat(41) }), 'https://game.example/')).toThrow('bad preset id');
    expect(() => parseConnectRequest(wire({ override: true }), 'https://game.example/')).toThrow('bad preset override');
    expect(() => parseConnectRequest(wire({ preset: 'example-game', override: 'yes' }), 'https://game.example/')).toThrow('bad preset override');
    expect(parseConnectRequest(wire({ preset: 'example-game' }), 'https://game.example/')!.preset).toBe('example-game');
  });

  test('a malformed scope in the answer is refused', () => {
    const store = memoryStore();
    const url = beginConnect({ ...base, preset: 'example-game' }, store);
    const request = parseConnectRequest(new URL(url).hash, 'https://game.example/')!;
    const answer = toFragment({ v: 1, id: request.id, ok: true, account: '0x7a1', chainId: SEPOLIA, classHash: '0x1e12', calls: [{ to: 'game', entrypoint: 'move' }] });
    expect(() => finishConnect(answer, store)).toThrow('malformed');
  });
});

describe('the committed registry', () => {
  const folder = new URL('../../presets/', import.meta.url);
  const files = Object.fromEntries(
    readdirSync(folder)
      .filter((name) => name.endsWith('.json') && name !== 'schema.json')
      .map((name) => [name.slice(0, -5), JSON.parse(readFileSync(new URL(name, folder), 'utf8'))]),
  );

  test('every preset in presets/ is valid and matches its file name', () => {
    expect(Object.keys(files).length).toBeGreaterThan(0);
    const registry = loadPresetRegistry(files);
    for (const [id, preset] of Object.entries(registry)) expect(preset.id).toBe(id);
  });

  test('the demo app has a preset', () => {
    expect(files['ping-demo']).toBeDefined();
    const registry = loadPresetRegistry(files);
    expect(resolvePreset(registry, 'ping-demo', 'http://localhost:5175', SEPOLIA).status).toBe('ok');
  });
});
