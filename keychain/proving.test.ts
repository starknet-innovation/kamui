import { afterEach, describe, expect, test } from 'bun:test';
import { RpcError, RpcProvider } from 'starknet';
import { canRunProver, assertBrowserProvingSupported, createVirtualTransaction, pinnedBuild, PROVER_PROFILES, provingSupported, provingThreads, readAtNewBlock } from './src/proving';
import { hasThreads, isolationHeaders, MAINNET_PROVER_RPC, PROVERS, proverSetting, type ProverName, SEPOLIA_PROVER_RPC } from './server-config';

const args = ['0x123', '0x456', ['0x1'], '0x0'] as const;

describe('virtual transaction chain info', () => {
  test('mainnet commits to SN_MAIN and its exact fee tokens', () => {
    expect(createVirtualTransaction('0x534e5f4d41494e', ...args).chain_info).toEqual({
      chain_id: 'SN_MAIN', is_l3: false, fee_token_addresses: {
        eth_fee_token_address: '0x49d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7',
        strk_fee_token_address: '0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d',
      },
    });
  });
  test('Sepolia is unchanged', () => {
    expect(createVirtualTransaction('0x534e5f5345504f4c4941', ...args).chain_info).toEqual({
      chain_id: 'SN_SEPOLIA', is_l3: false, fee_token_addresses: {
        eth_fee_token_address: '0x216e06f4761eb833ec9fbc9d08ae554427a2e6f23539d669a26d7e9997222b3',
        strk_fee_token_address: '0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d',
      },
    });
  });
  test('any other chain throws', () => {
    expect(() => createVirtualTransaction('0x1234', ...args)).toThrow('no pinned profile for this network');
  });
});

describe('proving endpoint', () => {
  test('only the pinned endpoint of the keychain\'s own network is accepted', () => {
    // The browser checks below (Worker, WebAssembly memory64) fail under bun; the endpoint check comes first.
    expect(() => assertBrowserProvingSupported(MAINNET_PROVER_RPC, 'SN_SEPOLIA')).toThrow('pinned public RPC endpoint');
    expect(() => assertBrowserProvingSupported(SEPOLIA_PROVER_RPC, 'SN_MAIN')).toThrow('pinned public RPC endpoint');
    expect(() => assertBrowserProvingSupported('https://rpc.example', 'SN_MAIN')).toThrow('pinned public RPC endpoint');
    expect(() => assertBrowserProvingSupported(MAINNET_PROVER_RPC, 'SN_GOERLI')).toThrow('pinned public RPC endpoint');
    for (const [endpoint, chain] of [[MAINNET_PROVER_RPC, 'SN_MAIN'], [SEPOLIA_PROVER_RPC, 'SN_SEPOLIA']]) {
      try { assertBrowserProvingSupported(endpoint!, chain!); } catch (error) { expect((error as Error).message).not.toContain('pinned public RPC endpoint'); }
    }
  });
});

describe('pinned prover releases', () => {
  test('each has its own served path, and the circuit and module of its own files', async () => {
    expect(Object.keys(PROVER_PROFILES)).toEqual(Object.keys(PROVERS));
    for (const [name, { dir, assets }] of Object.entries(PROVERS)) {
      const manifest = await Bun.file(`${import.meta.dir}/${dir}/manifest.json`).json();
      expect(manifest.release).toBe(name);
      // Assets are served immutable, so each release needs its own path.
      expect(assets).toBe(`/prover/${name}/` as typeof assets);
      const { header, wasm, threads } = PROVER_PROFILES[name as ProverName];
      expect(manifest.files['sequencer-prover.wasm']).toEqual(wasm);
      expect(manifest.files['threaded-prover.wasm']).toEqual(threads);
      expect(hasThreads(name as ProverName)).toBe(threads !== undefined);
      const { PROOF_HEADER } = await import(`./${dir}/prover-profile.mjs`);
      expect(Buffer.from(PROOF_HEADER).toString('hex')).toBe(header);
    }
  });
  test('KEYCHAIN_PROVER picks a release this build ships; unset is v1.1.2', () => {
    expect(proverSetting(undefined)).toBe('v1.1.2');
    expect(proverSetting('')).toBe('v1.1.2');
    for (const name of Object.keys(PROVERS)) expect(proverSetting(name)).toBe(name as ProverName);
    for (const bad of ['v9', 'V1.1.2', ' v1.1.2', 'toString', '__proto__']) expect(() => proverSetting(bad)).toThrow('KEYCHAIN_PROVER must be one of');
  });
});

describe('a read at a block the node has just reported', () => {
  // The real provider over a fake endpoint, so the error is the one starknet.js makes.
  const nonceFrom = (answers: object[]) => {
    let calls = 0;
    const provider = new RpcProvider({
      nodeUrl: 'https://rpc.example',
      baseFetch: (async (_url: unknown, init: RequestInit) => {
        const { id } = JSON.parse(String(init.body));
        return Response.json({ jsonrpc: '2.0', id, ...answers[Math.min(calls++, answers.length - 1)] });
      }) as unknown as typeof fetch,
    });
    return { read: () => provider.getNonceForAddress('0x1', '0x2'), calls: () => calls };
  };
  const missing = { error: { code: 24, message: 'Block not found' } };
  const waits: number[] = [];
  const sleep = async (ms: number) => { waits.push(ms); };

  test('is tried again while the block is not found, then answers', async () => {
    const node = nonceFrom([missing, missing, { result: '0x5' }]);
    expect(await readAtNewBlock(node.read, () => {}, sleep)).toBe('0x5');
    expect(node.calls()).toBe(3);
  });
  test('gives up after about 8 seconds with the node\'s own error', async () => {
    waits.length = 0;
    const node = nonceFrom([missing]);
    const error = await readAtNewBlock(node.read, () => {}, sleep).catch((e) => e);
    expect(error).toBeInstanceOf(RpcError);
    expect(error.message).toContain('Block not found');
    expect(node.calls()).toBe(7);
    expect(waits.reduce((a, b) => a + b, 0)).toBe(8000);
  });
  test('any other error is thrown at once', async () => {
    const node = nonceFrom([{ error: { code: 20, message: 'Contract not found' } }]);
    await expect(readAtNewBlock(node.read, () => {}, sleep)).rejects.toThrow('Contract not found');
    expect(node.calls()).toBe(1);
  });
  test('stops when the sign-in is cancelled', async () => {
    const node = nonceFrom([missing]);
    await expect(readAtNewBlock(node.read, () => { throw new Error('cancelled'); }, sleep)).rejects.toThrow('cancelled');
    expect(node.calls()).toBe(1);
  });
});

describe('which module a browser proves with', () => {
  const names = ['Worker', 'navigator', 'crossOriginIsolated'] as const;
  const before = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  const validate = WebAssembly.validate;
  afterEach(() => {
    for (const [name, descriptor] of before) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
    WebAssembly.validate = validate;
  });
  const browser = (navigator: object, { isolated = true, memory64 = true, threads = true } = {}) => {
    const set = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    set('Worker', class {});
    set('navigator', navigator);
    set('crossOriginIsolated', isolated);
    // The memory64 test module declares one memory, with flag 4, at its end.
    WebAssembly.validate = (module) => ((module as Uint8Array).at(-2) === 4 ? memory64 : threads);
  };
  const desktop = { userAgentData: { mobile: false, platform: 'Linux' }, deviceMemory: 8 };
  const safari = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/27.3 Safari/605.1.15', maxTouchPoints: 0 };
  const firefox = { userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:162.0) Gecko/20100101 Firefox/162.0', maxTouchPoints: 0 };
  const phone = { userAgentData: { mobile: true, platform: 'Android' }, deviceMemory: 8 };

  test('threads need a release that has them, an isolated page and a browser that runs them', () => {
    const { wasm, threads } = PROVER_PROFILES['v2.3.1'];
    browser(desktop);
    expect(pinnedBuild('v2.3.1')).toEqual({ build: 'threads', expectedWasm: threads! });
    for (const name of ['v1.1.2', 'v2.0.0', 'v2.0.1'] as const) {
      expect(pinnedBuild(name)).toEqual({ build: 'standard', expectedWasm: PROVER_PROFILES[name].wasm });
    }
    browser(desktop, { isolated: false });
    expect(pinnedBuild('v2.3.1')).toEqual({ build: 'standard', expectedWasm: wasm });
    browser(desktop, { threads: false });
    expect(pinnedBuild('v2.3.1')).toEqual({ build: 'standard', expectedWasm: wasm });
    browser(safari);
    expect(pinnedBuild('v2.3.1')).toEqual({ build: 'threads', expectedWasm: threads! });
  });

  test('it proves with one thread per core, up to eight, on a phone too', () => {
    for (const [cores, threads] of [[undefined, 2], [1, 2], [4, 4], [8, 8], [14, 8]] as const) {
      browser({ ...safari, hardwareConcurrency: cores });
      expect(provingThreads('v2.3.1')).toEqual({ threads });
      expect(provingThreads('v2.0.1')).toEqual({});
    }
    browser({ ...phone, hardwareConcurrency: 7 });
    expect(provingThreads('v2.3.1')).toEqual({ threads: 7 });
  });

  test('a phone needs threads and 8 GB; without threads the rules are the ones of every release', () => {
    browser(phone, { memory64: false });
    expect(provingSupported('v2.3.1')).toBe(true);
    expect(provingSupported('v2.0.1')).toBe(false);
    browser(phone);
    expect(provingSupported('v2.0.1')).toBe(false);
    for (const deviceMemory of [4, undefined]) {
      browser({ ...phone, deviceMemory });
      expect(provingSupported('v2.3.1')).toBe(false);
      browser({ userAgentData: { mobile: false, platform: 'Android' }, deviceMemory });
      expect(provingSupported('v2.3.1')).toBe(false);
    }
    browser(phone, { isolated: false });
    expect(provingSupported('v2.3.1')).toBe(false);
    browser(desktop, { isolated: false });
    expect(provingSupported('v2.3.1')).toBe(true);
    browser(desktop, { isolated: false, memory64: false });
    expect(provingSupported('v2.3.1')).toBe(false);
  });

  test('Firefox and Safari on a computer are offered the sign-in before the page is isolated', () => {
    for (const navigator of [safari, firefox]) {
      browser(navigator, { isolated: false, memory64: false });
      expect(provingSupported('v2.3.1')).toBe(true);
      expect(provingSupported('v2.0.1')).toBe(false);
      browser(navigator, { isolated: false });
      expect(provingSupported('v2.0.1')).toBe(true);
      browser(navigator, { isolated: false, memory64: false, threads: false });
      expect(provingSupported('v2.3.1')).toBe(false);
    }
  });

  test('a phone or tablet without client hints is refused on every release, also with memory64', () => {
    for (const userAgent of [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Version/27.3 Mobile/15E148 Safari/604.1',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/27.3 Safari/605.1.15', // An iPad.
      'Mozilla/5.0 (Android 16; Mobile; rv:162.0) Gecko/162.0 Firefox/162.0',
    ]) {
      browser({ userAgent, maxTouchPoints: 5 });
      for (const name of ['v2.0.1', 'v2.3.1'] as const) expect(provingSupported(name)).toBe(false);
    }
    // A computer with a touch screen is not one.
    browser({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:162.0) Gecko/20100101 Firefox/162.0', maxTouchPoints: 10 });
    expect(provingSupported('v2.0.1')).toBe(true);
  });

  test('on Sepolia an iPad that reports 8 cores is offered the threaded module, and nothing else on iOS is', () => {
    const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';
    const ipads = [
      `${mac} Version/26.5 Safari/605.1.15`,
      `${mac} CriOS/158 Version/11.1.1 Safari/605.1.15`,
      'Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 CriOS/158.0.0.0 Mobile/15E148 Safari/604.1',
    ];
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Version/27.3 Mobile/15E148 Safari/604.1';
    for (const userAgent of ipads) {
      const ipad = { userAgent, maxTouchPoints: 5, hardwareConcurrency: 8 };
      browser(ipad, { isolated: false, memory64: false });
      expect(provingSupported('v2.3.1', 'SN_SEPOLIA')).toBe(true);
      expect(provingSupported('v2.0.1', 'SN_SEPOLIA')).toBe(false);
      // Mainnet waits for the results on Sepolia.
      expect(provingSupported('v2.3.1', 'SN_MAIN')).toBe(false);
      expect(provingSupported('v2.3.1')).toBe(false);
      for (const hardwareConcurrency of [4, undefined]) {
        browser({ ...ipad, hardwareConcurrency }, { isolated: false });
        expect(provingSupported('v2.3.1', 'SN_SEPOLIA')).toBe(false);
      }
      browser(ipad, { isolated: false, threads: false });
      expect(provingSupported('v2.3.1', 'SN_SEPOLIA')).toBe(false);
    }
    // An iPhone reports 4, and one that asks for desktop sites also says it is a Mac.
    for (const userAgent of [iphone, ipads[0]!]) {
      browser({ userAgent, maxTouchPoints: 5, hardwareConcurrency: 4 }, { isolated: false });
      expect(provingSupported('v2.3.1', 'SN_SEPOLIA')).toBe(false);
    }
    // An iPhone or an Android phone without client hints is out by its name, whatever cores it reports.
    for (const userAgent of [iphone, 'Mozilla/5.0 (Android 16; Mobile; rv:162.0) Gecko/162.0 Firefox/162.0']) {
      browser({ userAgent, maxTouchPoints: 5, hardwareConcurrency: 8 });
      expect(provingSupported('v2.3.1', 'SN_SEPOLIA')).toBe(false);
    }
  });

  test('an iPad whose page got no threads does not fall back to the standard module', () => {
    const ipad = { ...safari, maxTouchPoints: 5, hardwareConcurrency: 8 };
    browser(ipad);
    expect(canRunProver('v2.3.1')).toBe(true);
    browser(ipad, { isolated: false });
    expect(canRunProver('v2.3.1')).toBe(false);
    browser(safari, { isolated: false });
    expect(canRunProver('v2.3.1')).toBe(true);
  });

  test('only a release with threads isolates the page', () => {
    for (const name of ['v1.1.2', 'v2.0.0', 'v2.0.1'] as const) expect(isolationHeaders(name)).toEqual({});
    for (const name of ['v2.1.0', 'v2.2.0', 'v2.3.0', 'v2.3.1'] as const) expect(isolationHeaders(name)).toEqual({ 'document-isolation-policy': 'isolate-and-require-corp', 'cross-origin-embedder-policy': 'require-corp' });
  });
});
