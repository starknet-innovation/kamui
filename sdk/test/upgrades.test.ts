// Account upgrades: calls, reads and the proposal lookup, against fakes and the Cairo source.
import { describe, expect, test } from 'bun:test';
import { hash, RpcError, type ProviderInterface } from 'starknet';
import {
  ACCOUNT_CLASS_MAGIC,
  CLASS_LIST_ADDRESSES,
  UPGRADE_DELAY_SECONDS,
  UPGRADE_WINDOW_SECONDS,
  accountClassVersion,
  cancelUpgradeCall,
  classListAddress,
  classListReadyAt,
  executeUpgradeCall,
  latestProposedUpgrade,
  proposeUpgradeCall,
  supportsUpgrades,
  upgradeOpState,
} from '../src';
import { shortStringFelt } from '../src/utils';

const ACCOUNT = '0x222c6332e5b184b8b0ff1016ca6d7cb54a169221b65700cff35ff637e055b3e';
const cairo = (file: string) => Bun.file(`${import.meta.dir}/../../contracts/src/${file}`).text();
const hex = (value: number) => '0x' + value.toString(16);

test('the pins and constants are the ones in the Cairo source', async () => {
  const upgrade = await cairo('upgrade.cairo');
  const pin = (feature: string) =>
    new RegExp(
      `#\\[cfg\\(feature: '${feature}'\\)\\]\\s*pub const CLASS_LIST_ADDRESS: ContractAddress =\\s*(0x[0-9a-f]+);`,
    ).exec(upgrade)?.[1];
  expect(pin('mainnet')).toBe(CLASS_LIST_ADDRESSES.SN_MAIN);
  expect(pin('sepolia')).toBe(CLASS_LIST_ADDRESSES.SN_SEPOLIA);
  const magic = /ACCOUNT_CLASS_MAGIC: felt252 = '([A-Z_]+)'/.exec(upgrade)?.[1];
  expect(shortStringFelt(magic!)).toBe(ACCOUNT_CLASS_MAGIC);
  expect(upgrade).toContain("OP_UPGRADE: felt252 = 'UPGRADE'");
  const ops = await cairo('pending_ops.cairo');
  const seconds = (name: string) =>
    Number(new RegExp(`pub const ${name}: u64 = ([0-9_]+);`).exec(ops)?.[1]?.replaceAll('_', ''));
  expect(seconds('TIMELOCK_ADD')).toBe(UPGRADE_DELAY_SECONDS);
  expect(seconds('OP_EXPIRY')).toBe(UPGRADE_WINDOW_SECONDS);
  expect(classListAddress(shortStringFelt('SN_MAIN'))).toBe(CLASS_LIST_ADDRESSES.SN_MAIN);
  expect(classListAddress(shortStringFelt('SN_SEPOLIA'))).toBe(CLASS_LIST_ADDRESSES.SN_SEPOLIA);
  expect(() => classListAddress(shortStringFelt('SN_OTHER'))).toThrow('no class list');
});

test('calls carry the class and the data span the way the contract reads them', () => {
  expect(proposeUpgradeCall(ACCOUNT, '0xabc')).toEqual({
    contractAddress: ACCOUNT,
    entrypoint: 'propose_upgrade',
    calldata: ['0xabc', '0x0'],
  });
  expect(proposeUpgradeCall(ACCOUNT, '0xabc', ['0x1', '0x2']).calldata).toEqual(['0xabc', '0x2', '0x1', '0x2']);
  expect(cancelUpgradeCall(ACCOUNT, '0x77')).toEqual({
    contractAddress: ACCOUNT,
    entrypoint: 'cancel_upgrade',
    calldata: ['0x77'],
  });
  expect(executeUpgradeCall(ACCOUNT, '0x77', '0xabc', ['0x1'])).toEqual({
    contractAddress: ACCOUNT,
    entrypoint: 'execute_upgrade',
    calldata: ['0x77', '0xabc', '0x1', '0x1'],
  });
});

const answering = (answer: string[] | Error) =>
  ({
    callContract: async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    },
  }) as unknown as ProviderInterface;
const rpc = (code: number) => new RpcError({ code, message: 'node' } as never, 'starknet_call' as never, {} as never);

test('a class without the version entry point or with another magic does not support upgrades; a node failure is thrown', async () => {
  expect(await accountClassVersion(answering([ACCOUNT_CLASS_MAGIC, '0x2']), ACCOUNT)).toBe(2);
  expect(await supportsUpgrades(answering([ACCOUNT_CLASS_MAGIC, '0x1']), ACCOUNT)).toBe(true);
  expect(await supportsUpgrades(answering([shortStringFelt('OTHER'), '0x1']), ACCOUNT)).toBe(false);
  expect(await supportsUpgrades(answering(rpc(21)), ACCOUNT)).toBe(false);
  await expect(supportsUpgrades(answering(rpc(20)), ACCOUNT)).rejects.toBeInstanceOf(RpcError);
  await expect(supportsUpgrades(answering(new Error('timed out')), ACCOUNT)).rejects.toThrow('timed out');
});

test('the class list answers when a move is ready, or null when it is not listed', async () => {
  let asked: unknown;
  const provider = {
    callContract: async (call: unknown) => {
      asked = call;
      return ['0x64'];
    },
  } as unknown as ProviderInterface;
  expect(await classListReadyAt(provider, '0x15', '0xa', '0xb')).toBe(100);
  expect(asked).toEqual({ contractAddress: '0x15', entrypoint: 'ready_at', calldata: ['0xa', '0xb'] });
  expect(await classListReadyAt(answering(['0x0']), '0x15', '0xa', '0xb')).toBeNull();
  await expect(classListReadyAt(answering([]), '0x15', '0xa', '0xb')).rejects.toThrow('ready_at');
});

describe('the state of a proposal', () => {
  const state = (
    over: { kind?: string; executed?: boolean; cancelled?: boolean; generation?: number; now?: number } = {},
  ) => {
    const provider = {
      callContract: async () => [
        shortStringFelt(over.kind ?? 'UPGRADE'),
        '0x99',
        hex(100),
        hex(200),
        hex(300),
        over.executed ? '0x1' : '0x0',
        over.cancelled ? '0x1' : '0x0',
        '0x2',
      ],
      getStorageAt: async (_: string, key: string) =>
        BigInt(key) === hash.starknetKeccak('Pending_generation') ? hex(over.generation ?? 2) : '0x0',
      getBlock: async () => ({ block_number: 1, timestamp: over.now ?? 250 }),
    } as unknown as ProviderInterface;
    return upgradeOpState(provider, ACCOUNT, '0x77');
  };
  test('follows the block time, both ends included as in the contract', async () => {
    for (const [now, status] of [
      [199, 'waiting'],
      [200, 'ready'],
      [300, 'ready'],
      [301, 'expired'],
    ] as const)
      expect((await state({ now }))?.status).toBe(status);
    expect((await state())?.op).toMatchObject({ validAfter: 200, expiresAt: 300 });
  });
  test('says how it ended, and null for an id that is no upgrade', async () => {
    expect((await state({ executed: true, generation: 3 }))?.status).toBe('executed');
    expect((await state({ cancelled: true, now: 999 }))?.status).toBe('cancelled');
    expect((await state({ generation: 3 }))?.status).toBe('owners-changed');
    expect(await state({ kind: 'ADD_GUARDIAN' })).toBeNull();
    expect(
      await upgradeOpState(
        {
          callContract: async () => Array(8).fill('0x0'),
          getStorageAt: async () => '0x0',
          getBlock: async () => ({ timestamp: 1 }),
        } as unknown as ProviderInterface,
        ACCOUNT,
        '0x1',
      ),
    ).toBeNull();
  });
});

describe('the latest proposal', () => {
  const proposed = (block_number: number, opId: string, data: string[] = []) => ({
    keys: [hash.getSelectorFromName('UpgradeProposed'), opId, '0xabc'],
    data: [hex(data.length), ...data],
    block_number,
    transaction_hash: hex(block_number),
  });
  /** A chain with one block per `blockSeconds`, serving two events per page. */
  function chain(latest: number, blockSeconds: number, events: ReturnType<typeof proposed>[]) {
    const ranges: [number, number][] = [];
    const time = (block: number) => 1_000_000_000 + block * blockSeconds;
    const provider = {
      getBlock: async (id: number | 'latest') => {
        const block = id === 'latest' ? latest : id;
        return { block_number: block, timestamp: time(block) };
      },
      getEvents: async (filter: {
        address: string;
        from_block: { block_number: number };
        to_block: { block_number: number };
        keys: string[][];
        continuation_token?: string;
      }) => {
        expect(filter.address).toBe(ACCOUNT);
        expect(filter.keys).toEqual([[hash.getSelectorFromName('UpgradeProposed')]]);
        const from = filter.from_block.block_number,
          to = filter.to_block.block_number;
        if (!filter.continuation_token) ranges.push([from, to]);
        const start = Number(filter.continuation_token ?? 0);
        const inside = events.filter((event) => event.block_number >= from && event.block_number <= to);
        return {
          events: inside.slice(start, start + 2),
          ...(inside.length > start + 2 ? { continuation_token: String(start + 2) } : {}),
        };
      },
    } as unknown as ProviderInterface;
    return { provider, ranges };
  }
  test('is the last event of the newest window that has one, through every page', async () => {
    const { provider, ranges } = chain(1_000_000, 2, [
      proposed(10, '0x1'),
      proposed(995_000, '0x2'),
      proposed(996_000, '0x3'),
      proposed(997_000, '0x4', ['0x5', '0x6']),
    ]);
    expect(await latestProposedUpgrade(provider, ACCOUNT)).toEqual({
      opId: '0x4',
      newClass: '0xabc',
      data: ['0x5', '0x6'],
      blockNumber: 997_000,
      transactionHash: hex(997_000),
    });
    expect(ranges).toEqual([[990_001, 1_000_000]]);
  });
  test('is found further back, in windows that leave no gap', async () => {
    const { provider, ranges } = chain(1_000_000, 2, [proposed(970_000, '0x9')]);
    expect((await latestProposedUpgrade(provider, ACCOUNT))?.opId).toBe('0x9');
    expect(ranges).toEqual([
      [990_001, 1_000_000],
      [970_001, 990_000],
      [930_001, 970_000],
    ]);
  });
  test('stops once blocks are older than a proposal can live, or at the first block', async () => {
    const old = chain(10_000_000, 2, [proposed(10, '0x1')]);
    expect(await latestProposedUpgrade(old.provider, ACCOUNT)).toBeNull();
    // 16 days of 2 second blocks are 691,200: seven doubling windows cover 1,270,000.
    expect(old.ranges).toHaveLength(7);
    const young = chain(5, 2, []);
    expect(await latestProposedUpgrade(young.provider, ACCOUNT)).toBeNull();
    expect(young.ranges).toEqual([[0, 5]]);
  });
});
