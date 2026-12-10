import { describe, expect, test } from 'bun:test';
import { hash } from 'starknet';
import { assertRegistryAdminOffHost, GOVERNANCE_REFUSALS, governanceRefusalCode, PINNED_SEPOLIA_REGISTRY, pinnedRegistryFor, type RegistryGovernanceContext } from './governance';

const chainId = '0x534e5f5345504f4c4941' as const;
function fixture() {
  const seen: { contractAddress: string; entrypoint: string; calldata: string[] }[] = [];
  let chainReads = 0;
  const ctx: RegistryGovernanceContext = {
    chainId, registryAddress: PINNED_SEPOLIA_REGISTRY, relayerAddress: '0x0123',
    provider: {
      getChainId: async () => { chainReads++; return chainId; },
      callContract: async (call) => { seen.push(call as typeof seen[number]); return ['0x0']; },
    },
  };
  return { ctx, seen, chainReads: () => chainReads };
}

test('only the pinned Sepolia registry and the configured relayer are queried, read-only', async () => {
  const {ctx,seen,chainReads} = fixture();
  await assertRegistryAdminOffHost(ctx);
  expect(chainReads()).toBe(1);
  expect(seen).toEqual([
    {contractAddress:PINNED_SEPOLIA_REGISTRY,entrypoint:'has_role',calldata:['0x0','0x123']},
    {contractAddress:PINNED_SEPOLIA_REGISTRY,entrypoint:'has_role',calldata:[hash.getSelectorFromName('REVOKER_ROLE'),'0x123']},
    {contractAddress:PINNED_SEPOLIA_REGISTRY,entrypoint:'has_role',calldata:[hash.getSelectorFromName('KEY_WRITER_ROLE'),'0x123']},
  ]);
});

test('invalid config, wrong registry and wrong configured chain refuse before any RPC', async () => {
  for (const override of [{chainId:'0x534e5f4d41494e'}, {registryAddress:'0x123'}, {relayerAddress:'0x0'}, {relayerAddress:'invalid-fixture'}, {relayerAddress:'0x'+(1n<<251n).toString(16)}]) {
    const {ctx,seen,chainReads} = fixture();
    await expect(assertRegistryAdminOffHost({...ctx,...override})).rejects.toThrow();
    expect(chainReads()).toBe(0);expect(seen).toHaveLength(0);
  }
});

test('RPC chain mismatch or malformed chain output refuses before role reads', async () => {
  const {ctx,seen} = fixture();
  ctx.provider.getChainId = async () => '0x534e5f4d41494e';
  await expect(assertRegistryAdminOffHost(ctx)).rejects.toThrow('REGISTRY_GOVERNANCE_CHAIN_MISMATCH');
  ctx.provider.getChainId = async () => 'malformed' as any;
  await expect(assertRegistryAdminOffHost(ctx)).rejects.toThrow('REGISTRY_GOVERNANCE_MALFORMED_RESPONSE');
  expect(seen).toHaveLength(0);
});

test('either admin or revoker authority on the online relayer refuses startup', async () => {
  for(const role of ['0x0',hash.getSelectorFromName('REVOKER_ROLE'),hash.getSelectorFromName('KEY_WRITER_ROLE')]) {
    const {ctx} = fixture();
    ctx.provider.callContract = async call => BigInt((call.calldata as string[])[0]!) === BigInt(role) ? ['0x1'] : ['0x0'];
    await expect(assertRegistryAdminOffHost(ctx)).rejects.toThrow('REGISTRY_ADMIN_STILL_ONLINE');
  }
});

test('malformed booleans, extra values and empty role responses fail closed', async () => {
  for(const response of [[], ['0x2'], ['0x0','0x1'], ['0'], ['private-response-fixture'], [false], null]) {
    const {ctx} = fixture();ctx.provider.callContract = async () => response as any;
    await expect(assertRegistryAdminOffHost(ctx)).rejects.toThrow('REGISTRY_GOVERNANCE_MALFORMED_RESPONSE');
  }
});

test('provider errors expose only a fixed refusal rather than private RPC error text', async () => {
  const sensitive = 'PRIVATE_RPC_CONFIGURATION_FIXTURE_DO_NOT_LOG';
  const chain = fixture();chain.ctx.provider.getChainId = async () => {throw Error(sensitive);};
  await expect(assertRegistryAdminOffHost(chain.ctx)).rejects.toThrow('REGISTRY_GOVERNANCE_UNAVAILABLE');
  const roles = fixture();roles.ctx.provider.callContract = async () => {throw Error(sensitive);};
  try {await assertRegistryAdminOffHost(roles.ctx);throw Error('UNEXPECTED_SUCCESS');}
  catch(error) {expect((error as Error).message).toBe('REGISTRY_GOVERNANCE_UNAVAILABLE');expect((error as Error).message).not.toContain(sensitive);}
});

const MAINNET = '0x534e5f4d41494e';
const MAINNET_REGISTRY = '0x0abc';
function mainnetFixture(nodeChain: string = MAINNET) {
  const seen: { contractAddress: string }[] = [];
  const ctx: RegistryGovernanceContext = {
    chainId: MAINNET, registryAddress: MAINNET_REGISTRY, relayerAddress: '0x0123', configuredPin: '0xabc',
    provider: {
      getChainId: async () => nodeChain as typeof MAINNET,
      callContract: async (call) => { seen.push(call as typeof seen[number]); return ['0x0']; },
    },
  };
  return { ctx, seen };
}

test('the pin is selected by the configured chain', () => {
  expect(pinnedRegistryFor(chainId)).toBe(PINNED_SEPOLIA_REGISTRY);
  expect(pinnedRegistryFor(chainId, '')).toBe(PINNED_SEPOLIA_REGISTRY);
  expect(pinnedRegistryFor(chainId, PINNED_SEPOLIA_REGISTRY.replace('0x', '0x0'))).toBe(PINNED_SEPOLIA_REGISTRY);
  expect(pinnedRegistryFor(MAINNET, '0xabc')).toBe('0xabc');
});

test('Sepolia keeps its code pin: a different configured pin refuses', () => {
  expect(() => pinnedRegistryFor(chainId, '0x123')).toThrow('REGISTRY_GOVERNANCE_PIN_MISMATCH');
});

test('mainnet has no code pin: it needs an explicit, well-formed configured pin', () => {
  expect(() => pinnedRegistryFor(MAINNET)).toThrow('REGISTRY_GOVERNANCE_PIN_UNSET');
  expect(() => pinnedRegistryFor(MAINNET, '')).toThrow('REGISTRY_GOVERNANCE_PIN_UNSET');
  for (const pin of ['0x0', 'abc', '0x' + (1n << 251n).toString(16)]) expect(() => pinnedRegistryFor(MAINNET, pin)).toThrow('REGISTRY_GOVERNANCE_CONFIG_INVALID');
});

test('other chains are refused', () => {
  expect(() => pinnedRegistryFor('0x534e5f474f45524c49', '0xabc')).toThrow('REGISTRY_GOVERNANCE_CHAIN_MISMATCH');
});

test('mainnet passes with the pinned registry and checks the same roles on it', async () => {
  const { ctx, seen } = mainnetFixture();
  await assertRegistryAdminOffHost(ctx);
  expect(seen.map(call => call.contractAddress)).toEqual(['0xabc', '0xabc', '0xabc']);
});

test('mainnet refuses a registry other than its pin, before any RPC', async () => {
  const { ctx, seen } = mainnetFixture();
  await expect(assertRegistryAdminOffHost({ ...ctx, registryAddress: '0xdef' })).rejects.toThrow('REGISTRY_GOVERNANCE_PIN_MISMATCH');
  await expect(assertRegistryAdminOffHost({ ...ctx, configuredPin: undefined })).rejects.toThrow('REGISTRY_GOVERNANCE_PIN_UNSET');
  expect(seen).toHaveLength(0);
});

test('a mainnet config against a Sepolia node refuses before role reads', async () => {
  const { ctx, seen } = mainnetFixture(chainId);
  await expect(assertRegistryAdminOffHost(ctx)).rejects.toThrow('REGISTRY_GOVERNANCE_CHAIN_MISMATCH');
  expect(seen).toHaveLength(0);
});

test('mainnet admin or revoker authority on the relayer still refuses startup', async () => {
  const { ctx } = mainnetFixture();
  ctx.provider.callContract = async () => ['0x1'];
  await expect(assertRegistryAdminOffHost(ctx)).rejects.toThrow('REGISTRY_ADMIN_STILL_ONLINE');
});

describe('governance refusal codes at the startup gate', () => {
  test('every code the gate throws is logged by name; anything else is generic, never a raw message', () => {
    for (const code of ['REGISTRY_GOVERNANCE_PIN_UNSET', 'REGISTRY_GOVERNANCE_PIN_MISMATCH', 'REGISTRY_GOVERNANCE_CHAIN_MISMATCH', 'REGISTRY_GOVERNANCE_CONFIG_INVALID', 'REGISTRY_ADMIN_STILL_ONLINE', 'REGISTRY_GOVERNANCE_UNAVAILABLE', 'REGISTRY_GOVERNANCE_MALFORMED_RESPONSE']) {
      expect(GOVERNANCE_REFUSALS.has(code)).toBe(true);
      expect(governanceRefusalCode(new Error(code))).toBe(code);
    }
    expect(governanceRefusalCode(new Error('fetch failed: https://rpc.example/key=secret'))).toBe('REGISTRY_GOVERNANCE_FAILED');
    expect(governanceRefusalCode('REGISTRY_GOVERNANCE_PIN_UNSET')).toBe('REGISTRY_GOVERNANCE_FAILED');
    expect(governanceRefusalCode(undefined)).toBe('REGISTRY_GOVERNANCE_FAILED');
  });

  test('the allowlist covers every code thrown in governance.ts', async () => {
    const source = await Bun.file(new URL('./governance.ts', import.meta.url)).text();
    const thrown = new Set([...source.matchAll(/new Error\('([A-Z_]+)'\)/g)].map((m) => m[1]!));
    expect([...thrown].sort()).toEqual([...GOVERNANCE_REFUSALS].sort());
  });
});
