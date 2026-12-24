import { expect, test } from 'bun:test';
import { ec, hash } from 'starknet';
import {
  ACCOUNT_CLASS_MAGIC,
  OWNER_KINDS,
  keyPairFromPrivateKey,
  ownerOutsideExecution,
  proposeUpgradeCall,
  type PendingOp,
} from '../sdk/src';
import { sameFelt, shortStringFelt } from '../sdk/src/utils';
import { classUpgrades } from '@kamui/shared/class-registry';
import { readUpgrades } from './src/upgrade-state';

const [ACCOUNT, OLD, NEW] = ['0xacc', '0xc1', '0xc2'];
const CHAIN_ID = shortStringFelt('SN_SEPOLIA');
const NOW = 1_800_000_000;
const here = keyPairFromPrivateKey('0x111');
const elsewhere = keyPairFromPrivateKey('0x222');
const offer = { from: OLD, to: NEW, changes: 'Better.' };
const selector = (name: string) => hash.getSelectorFromName(name);
const hex = (n: number | bigint) => '0x' + n.toString(16);

/** What `propose_upgrade` commits to. */
const payload = (from: string, to = NEW) =>
  hash.computePoseidonHashOnElements([shortStringFelt('upgrade'), from, to, hash.computePoseidonHashOnElements([])]);

type Op = Partial<PendingOp> & { newClass?: string; signer?: typeof here; decoy?: typeof here; decoyFrom?: number };
type Chain = { version?: number; listedAt?: number; ops?: Op[]; fail?: string; oldBlocks?: boolean };

/** A node that knows one account, whose owners are `elsewhere` in slot 0 and `here` in slot 1. */
function node({ version, listedAt = 0, ops = [], fail, oldBlocks }: Chain) {
  const eventReads: number[] = [];
  const signed = (op: Op, signer = op.signer!, executeAfter = NOW - 60) =>
    ownerOutsideExecution({
      chainId: CHAIN_ID,
      account: ACCOUNT,
      calls: [proposeUpgradeCall(ACCOUNT, op.newClass ?? NEW)],
      ownerPrivateKey: signer.privateKey,
      window: { executeAfter, executeBefore: executeAfter + 900 },
    }).calldata as string[];
  const views: Record<string, (data: string[]) => string[]> = {
    account_class_version: () => {
      if (version === undefined)
        throw Object.assign(new Error('no entry point'), { isType: (type: string) => type === 'ENTRYPOINT_NOT_FOUND' });
      return [ACCOUNT_CLASS_MAGIC, hex(version)];
    },
    ready_at: () => [hex(listedAt)],
    get_pending_op: ([id]) => {
      const op = ops[Number(id) - 1]!;
      return [
        shortStringFelt('UPGRADE'),
        op.payload ?? payload(OLD, op.newClass),
        hex(NOW),
        hex(op.validAfter ?? NOW + 100),
        hex(op.expiresAt ?? NOW + 200),
        op.executed ? '0x1' : '0x0',
        op.cancelled ? '0x1' : '0x0',
        hex(op.generation ?? 0),
      ];
    },
    get_owner_at: ([slot]) => {
      const owner = [elsewhere, here][Number(slot)];
      return owner ? [OWNER_KINDS.STARK, '0x1', owner.publicKey] : ['0x0', '0x0'];
    },
    is_valid_signature: ([message, , , slot, , r, s]) => {
      const key = [elsewhere, here][Number(slot)]!.publicKey.slice(2).padStart(64, '0');
      const signature = new ec.starkCurve.Signature(BigInt(r!), BigInt(s!));
      const digest = Uint8Array.from(Buffer.from(BigInt(message!).toString(16).padStart(64, '0'), 'hex'));
      const valid = [0, 1].some(
        (bit) => signature.addRecoveryBit(bit).recoverPublicKey(digest).toHex(true).slice(2) === key,
      );
      return [valid ? shortStringFelt('VALID') : '0x0'];
    },
  };
  const provider = {
    async callContract({ entrypoint, calldata }: { entrypoint: string; calldata: string[] }) {
      if (entrypoint === fail) throw new Error('node down');
      return views[entrypoint]!(calldata);
    },
    getClassHashAt: async () => OLD,
    getBlock: async (block: 'latest' | number) =>
      block === 'latest' ? { block_number: 1_000_000, timestamp: NOW } : { timestamp: oldBlocks ? 0 : NOW },
    getStorageAt: async (_: string, key: string) =>
      sameFelt(key, selector('Pending_count')) ? hex(ops.length) : '0x0',
    async getEvents({ from_block }: { from_block: { block_number: number } }) {
      eventReads.push(from_block.block_number);
      return {
        events: ops.map((op, i) => ({
          keys: [selector('UpgradeProposed'), hex(i + 1), op.newClass ?? NEW],
          data: ['0x0'],
          transaction_hash: hex(i),
        })),
      };
    },
    async getTransactionByHash(id: string) {
      const op = ops[Number(id)]!;
      const call = (calldata: string[]) => [
        ACCOUNT,
        selector('execute_from_outside_v2'),
        hex(calldata.length),
        ...calldata,
      ];
      // An old signed call is public, and a transaction can carry it to a contract that ignores it.
      const old = op.decoy ? call(signed(op, op.decoy, op.decoyFrom)) : [];
      return { calldata: ['0x1', ...old, ...(op.signer ? call(signed(op)) : [])] };
    },
  };
  return { provider: provider as unknown as Parameters<typeof readUpgrades>[0], eventReads };
}

const read = (chain: Chain, offered = true) =>
  readUpgrades(
    node(chain).provider,
    { account: ACCOUNT, chainId: CHAIN_ID, owner: { kind: OWNER_KINDS.STARK, pubkey: [here.publicKey] } },
    () => (offered ? offer : undefined),
  );

test('an old signed call of this device does not make an upgrade one it started', async () => {
  const startedHere = async (op: Op) => (await read({ version: 1, listedAt: 1, ops: [op] })).live[0]!.startedHere;
  expect(await startedHere({ signer: here })).toBe(true);
  expect(await startedHere({ signer: elsewhere })).toBe(false);
  expect(await startedHere({ signer: elsewhere, decoy: here })).toBe(false);
  expect(await startedHere({ decoy: here })).toBe(true);
  expect(await startedHere({ decoy: here, decoyFrom: NOW - 10 * 86_400 })).toBe(false);
});

test('a proposal made before a finished upgrade is dead: not shown, and no offer is held back', async () => {
  const ops = [
    { executed: true, newClass: OLD },
    { payload: payload('0xc0'), signer: elsewhere },
  ];
  const state = await read({ version: 1, listedAt: 1, ops });
  expect(state.live).toHaveLength(0);
  expect(state.offer).toEqual(offer);
});

test('a class without upgrades has nothing, whatever the class table offers', async () => {
  expect(await read({ listedAt: 1 })).toEqual({
    upgradeable: false,
    unreadable: false,
    offer: null,
    live: [],
    ended: null,
  });
});

test('an offer needs the class table and the chain list, and no upgrade in flight', async () => {
  expect((await read({ version: 1, listedAt: 1 })).offer).toEqual(offer);
  expect((await read({ version: 1, listedAt: 1 }, false)).offer).toBeNull();
  expect((await read({ version: 1 })).offer).toBeNull();
  expect((await read({ version: 1, listedAt: 1, ops: [{ signer: here }] })).offer).toBeNull();
});

test("an upgrade is this device's only when its key signed it, read from the chain", async () => {
  const { live } = await read({ version: 1, listedAt: 1, ops: [{ signer: here }, { signer: elsewhere }, {}] });
  expect(live.map(({ startedHere }) => startedHere)).toEqual([true, false, false]);
});

test('ready needs both delays; a withdrawn version has no moment', async () => {
  const one = async (chain: Chain) => (await read({ version: 1, ...chain })).live[0]!;
  expect(await one({ listedAt: 1, ops: [{}] })).toMatchObject({ ready: false, readyAt: NOW + 100 });
  expect(await one({ listedAt: 1, ops: [{ validAfter: NOW }] })).toMatchObject({ ready: true, readyAt: NOW });
  expect(await one({ listedAt: NOW + 50, ops: [{ validAfter: NOW }] })).toMatchObject({
    ready: false,
    readyAt: NOW + 50,
  });
  expect(await one({ ops: [{ validAfter: NOW }] })).toMatchObject({ ready: false, readyAt: null });
});

test('every waiting upgrade is reported, also behind a later cancelled one, and none from before an executed one', async () => {
  const ids = async (ops: Op[]) => (await read({ version: 1, listedAt: 1, ops })).live.map(({ opId }) => opId);
  expect(await ids([{}, { cancelled: true }])).toEqual(['0x1']);
  expect(await ids([{}, { newClass: '0xc3' }])).toEqual(['0x1', '0x2']);
  expect(await ids([{}, { executed: true }, {}])).toEqual(['0x3']);
});

test('how the last upgrade ended is said only when it ended by itself', async () => {
  const ended = async (...ops: Op[]) => (await read({ version: 1, listedAt: 1, ops })).ended;
  expect(await ended({ validAfter: 1, expiresAt: NOW - 1 })).toBe('expired');
  expect(await ended({ generation: 7 })).toBe('owners-changed');
  expect(await ended({ cancelled: true })).toBeNull();
  expect(await ended({ generation: 7 }, { cancelled: true })).toBeNull();
  expect(await ended({ generation: 7, newClass: '0xc3' })).toBeNull();
});

test('events are read back past the longest life of a proposal, and not at all without a proposal', async () => {
  const run = async (chain: Chain) => {
    const { provider, eventReads } = node({ version: 1, ...chain });
    await readUpgrades(
      provider,
      { account: ACCOUNT, chainId: CHAIN_ID, owner: { kind: OWNER_KINDS.STARK, pubkey: [here.publicKey] } },
      () => undefined,
    );
    return eventReads;
  };
  expect(await run({})).toEqual([]);
  expect(await run({ ops: [{}], oldBlocks: true })).toEqual([990_000]);
  expect(await run({ ops: [{}] })).toEqual([0]);
});

test('a failed read is reported, never taken for "nothing waiting"', async () => {
  for (const fail of ['account_class_version', 'get_pending_op', 'ready_at']) {
    expect(await read({ version: 1, listedAt: 1, ops: [{}], fail })).toEqual({
      upgradeable: true,
      unreadable: true,
      offer: null,
      live: [],
      ended: null,
    });
  }
});

test('mainnet offers only a version with a production entry in the class registry', () => {
  const table = {
    '0xc2': { registry: '0x1', production: true, note: 'released' },
    '0xc3': { registry: '0x1', production: false, note: 'test class' },
  };
  const upgrades = ['0x00c2', '0xc3', '0xc4'].map((to) => ({ from: OLD, to, changes: 'Better.' }));
  expect(classUpgrades('SN_MAIN', upgrades, table)).toEqual([upgrades[0]!]);
  expect(classUpgrades('SN_SEPOLIA', upgrades, table)).toEqual(upgrades);
});
