import { describe, expect, test } from 'bun:test';
import { assertBrowserProvingSupported, createVirtualTransaction } from './src/proving';
import { MAINNET_PROVER_RPC, SEPOLIA_PROVER_RPC } from './server-config';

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

describe('pinned prover release', () => {
  test('the served path and the prover Wasm the loader expects follow prover/manifest.json', async () => {
    const { PROVER_ASSETS } = await import('./src/proving');
    const manifest = await Bun.file(`${import.meta.dir}/prover/manifest.json`).json();
    // Assets are served immutable, so each release needs its own path.
    expect(PROVER_ASSETS).toBe(`/prover/${manifest.release}/`);
    const pin = manifest.files['sequencer-prover.wasm'];
    const source = await Bun.file(`${import.meta.dir}/src/proving.ts`).text();
    expect(source).toContain(`expectedWasm: { bytes: ${pin.bytes}, sha256: '${pin.sha256}' }`);
  });
});
