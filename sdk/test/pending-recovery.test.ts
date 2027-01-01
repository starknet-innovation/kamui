// Show and cancel a pending recovery: what the account stores becomes waiting, ready, none or unknown.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { hash, RpcProvider, type ProviderInterface } from 'starknet';
import { SN_MAIN_CLASS_REGISTRIES } from '../../packages/shared/src/class-registry';
import * as sdk from '../src';
import {
  PENDING_RECOVERY_CLASSES,
  PENDING_RECOVERY_TIMEOUT_MS,
  RECOVERY_DELAY_SECONDS,
  RECOVERY_WINDOW_SECONDS,
  cancelOverrideRecoveryCall,
  readPendingRecoveries,
  recoveryPhase,
} from '../src/pending-recovery';
import { sameFelt, toHex } from '../src/utils';

const ACCOUNT = '0x222c6332e5b184b8b0ff1016ca6d7cb54a169221b65700cff35ff637e055b3e';
const [CLASS, PIN] = Object.entries(PENDING_RECOVERY_CLASSES)[0]!;
const READY_AT = 2_000_000_000;
const DAY = 86_400;

type Chain = {
  time: number;
  classHash: string;
  pending: string;
  readyAt: number;
  storedCount: number;
  count: number;
  guardians: { active: boolean; readyAt: number };
  isLogin?: boolean;
};

/** A fake node: every read must name the block the first one answered. */
function node(changes: Partial<Chain> = {}, hooks: { fail?: () => boolean; delayMs?: number } = {}) {
  const chain: Chain = {
    time: READY_AT - DAY,
    classHash: CLASS,
    pending: '0x0',
    readyAt: 0,
    storedCount: 0,
    count: 0,
    guardians: { active: false, readyAt: 0 },
    ...changes,
  };
  const reads: string[] = [];
  const at = async <T>(what: string, block: unknown, answer: T): Promise<T> => {
    reads.push(what);
    if (block !== '0xb10c') throw new Error(`${what} was read at ${String(block)}`);
    if (hooks.delayMs) await new Promise((resolve) => setTimeout(resolve, hooks.delayMs));
    if (hooks.fail?.()) throw new Error('the node did not answer');
    return answer;
  };
  const { layout, registry } = PENDING_RECOVERY_CLASSES[chain.classHash] ?? PIN;
  const slot = (name: string) => toHex(hash.starknetKeccak(name));
  const storage: Record<string, string> = {
    [slot(layout.pending)]: chain.pending,
    [slot(layout.readyAt)]: toHex(chain.readyAt),
    [slot(layout.revocationCount)]: toHex(chain.storedCount),
    [slot('Social_pending_is_login')]: chain.isLogin ? '0x1' : '0x0',
  };
  const provider = {
    getBlock: async (id: string) => {
      expect(id).toBe('latest');
      return { block_hash: '0xb10c', block_number: 77, timestamp: chain.time };
    },
    getClassHashAt: (_: string, block: unknown) => at('class', block, chain.classHash),
    getStorageAt: (_: string, key: string, block: unknown) => at('storage', block, { value: storage[key]! }),
    callContract: (
      { contractAddress, entrypoint }: { contractAddress: string; entrypoint: string },
      block: unknown,
    ) => {
      if (entrypoint === 'revocation_count') {
        expect(sameFelt(contractAddress, registry)).toBe(true);
        return at(entrypoint, block, [toHex(chain.count)]);
      }
      if (entrypoint === 'get_owners_anchor') return at(entrypoint, block, ['0xa']);
      const { active, readyAt } = chain.guardians;
      return at(entrypoint, block, active ? [toHex(readyAt), '0x5', '0x6', '0xa', '0x1', '0x1'] : Array(6).fill('0x0'));
    },
  } as unknown as ProviderInterface;
  return { provider, reads };
}

const read = async (changes: Partial<Chain>) => {
  const answer = await readPendingRecoveries(node(changes).provider, ACCOUNT, CLASS);
  if (answer.state !== 'known') throw new Error('expected a known answer');
  return answer;
};
const override = { pending: '0x123', readyAt: READY_AT, storedCount: 2, count: 2 };

describe('show and cancel a pending recovery', () => {
  test('nothing stored is none, with the anchor and the block it was read at', async () => {
    expect(await read({})).toEqual({
      state: 'known',
      override: { state: 'none' },
      overrideIsLogin: false,
      guardians: { state: 'none' },
      guardiansNewKind: '0x0',
      overrideCommitment: '0x0',
      guardiansCommitment: '0x0',
      anchor: '0xa',
      block: { number: 77, timestamp: READY_AT - DAY },
    });
  });

  test('the exact boundaries, for both kinds', async () => {
    const end = READY_AT + RECOVERY_WINDOW_SECONDS;
    const cases: [number, string][] = [
      [READY_AT - RECOVERY_DELAY_SECONDS, 'waiting'],
      [READY_AT - 1, 'waiting'],
      [READY_AT, 'ready'],
      [end, 'ready'],
      [end + 1, 'none'],
    ];
    for (const [time, state] of cases) {
      expect(recoveryPhase(true, READY_AT, time).state).toBe(state as never);
      expect((await read({ ...override, time })).override.state).toBe(state as never);
      expect((await read({ guardians: { active: true, readyAt: READY_AT }, time })).guardians.state).toBe(
        state as never,
      );
    }
    expect(recoveryPhase(false, READY_AT, READY_AT)).toEqual({ state: 'none' });
    expect((await read(override)).override).toEqual({
      state: 'waiting',
      startedAt: READY_AT - 7 * DAY,
      readyAt: READY_AT,
      endsAt: READY_AT + 7 * DAY,
    });
  });

  test('a login that waits is told apart, and its start is not guessed', async () => {
    const [classHash] = Object.entries(PENDING_RECOVERY_CLASSES).find(([, { layout }]) => layout.isLogin)!;
    for (const isLogin of [true, false]) {
      const fake = node({ ...override, classHash, isLogin });
      const answer = await readPendingRecoveries(fake.provider, ACCOUNT, classHash);
      if (answer.state !== 'known') throw new Error('expected a known answer');
      expect(answer.overrideIsLogin).toBe(isLogin);
      expect(answer.override).toMatchObject({
        state: 'waiting',
        readyAt: READY_AT,
        startedAt: isLogin ? null : READY_AT - 7 * DAY,
      });
    }
  });

  test('a revocation since it started ends an override, and leaves a guardian recovery alone', async () => {
    const answer = await read({ ...override, count: 3, guardians: { active: true, readyAt: READY_AT } });
    expect(answer.override.state).toBe('none');
    expect(answer.guardians.state).toBe('waiting');
  });

  test('both kinds at once', async () => {
    const answer = await read({ ...override, guardians: { active: true, readyAt: READY_AT + 60 } });
    expect(answer.override).toMatchObject({ state: 'waiting', readyAt: READY_AT });
    expect(answer.guardians).toMatchObject({ state: 'waiting', readyAt: READY_AT + 60 });
    expect(answer.guardiansNewKind).toBe('0x5');
    expect(answer.overrideCommitment).toBe('0x123');
    expect(answer.guardiansCommitment).toBe('0x6');
  });

  test('a class that is not pinned is unknown, without a read', async () => {
    const { provider, reads } = node(override);
    expect(await readPendingRecoveries(provider, ACCOUNT, '0x1234')).toEqual({ state: 'unknown' });
    expect(reads).toEqual([]);
  });

  test('an account that runs another class than the record says is unknown', async () => {
    const { provider } = node({ ...override, classHash: '0x1234' });
    expect(await readPendingRecoveries(provider, ACCOUNT, CLASS)).toEqual({ state: 'unknown' });
  });

  test('a failed read is tried once more, then unknown', async () => {
    let failures = 1;
    const once = node(override, { fail: () => failures-- > 0 });
    expect((await readPendingRecoveries(once.provider, ACCOUNT, CLASS)).state).toBe('known');
    const always = node(override, { fail: () => true });
    expect(await readPendingRecoveries(always.provider, ACCOUNT, CLASS)).toEqual({ state: 'unknown' });
  });

  test('a slow read is unknown at the limit', async () => {
    const { provider } = node(override, { delayMs: 20_000 });
    const before = Date.now();
    expect(await readPendingRecoveries(provider, ACCOUNT, CLASS, 30)).toEqual({ state: 'unknown' });
    expect(Date.now() - before).toBeLessThan(3_000);
  });

  test('the limit is three seconds when none is given', async () => {
    expect(PENDING_RECOVERY_TIMEOUT_MS).toBe(3_000);
    const { provider } = node(override, { delayMs: 20_000 });
    const before = Date.now();
    expect(await readPendingRecoveries(provider, ACCOUNT, CLASS)).toEqual({ state: 'unknown' });
    expect(Date.now() - before).toBeGreaterThanOrEqual(2_950);
    expect(Date.now() - before).toBeLessThan(10_000);
  }, 15_000);

  test('a batching provider sends the block, then every other read in one request', async () => {
    const requests: string[][] = [];
    const answers: Record<string, unknown> = {
      starknet_getBlockWithTxHashes: { block_hash: '0xb10c', block_number: 77, timestamp: READY_AT, transactions: [] },
      starknet_getClassHashAt: CLASS,
      starknet_getStorageAt: '0x0',
      starknet_call: Array(6).fill('0x0'),
    };
    const baseFetch = (async (_: unknown, init: RequestInit) => {
      const calls = [JSON.parse(String(init.body))].flat() as {
        id: number;
        method: string;
        params: { block_id: unknown };
      }[];
      requests.push(calls.map((call) => call.method));
      if (requests.length > 1) for (const call of calls) expect(call.params.block_id).toEqual({ block_hash: '0xb10c' });
      return Response.json(calls.map(({ id, method }) => ({ jsonrpc: '2.0', id, result: answers[method] })));
    }) as unknown as typeof fetch;
    const provider = new RpcProvider({ nodeUrl: 'http://node.test', batch: 0, baseFetch });
    expect((await readPendingRecoveries(provider, ACCOUNT, CLASS)).state).toBe('known');
    expect(requests.map((methods) => methods.length)).toEqual([1, 7]);
  });

  test('the cancel call takes no argument', () => {
    expect(cancelOverrideRecoveryCall(ACCOUNT)).toEqual({
      contractAddress: ACCOUNT,
      entrypoint: 'cancel_override_recovery',
      calldata: [],
    });
  });

  test('the pins match the mainnet class table and the names in the contract', () => {
    for (const [classHash, { registry }] of Object.entries(SN_MAIN_CLASS_REGISTRIES)) {
      expect(PENDING_RECOVERY_CLASSES[classHash]?.registry).toBe(registry);
    }
    const source = readFileSync(new URL('../../contracts/src/social/component.cairo', import.meta.url), 'utf8');
    const storage = /struct Storage \{([\s\S]*?)\n {4}\}/.exec(source)![1]!;
    for (const { layout } of Object.values(PENDING_RECOVERY_CLASSES)) {
      expect(storage).toContain(`${layout.pending}: felt252`);
      expect(storage).toContain(`${layout.readyAt}: u64`);
      expect(storage).toContain(`${layout.revocationCount}: u64`);
    }
    expect(source).toContain(`FINALIZE_WINDOW: u64 = ${RECOVERY_WINDOW_SECONDS}`);
  });

  test.each([
    'next-account-classes.txt',
    'account-classes-v2.txt',
    'account-classes-v3.txt',
  ])('the classes of %s are in the table for both networks', (file) => {
    const hashes = readFileSync(new URL(`../../contracts/${file}`, import.meta.url), 'utf8')
      .trim()
      .split('\n');
    const source = readFileSync(new URL('../../contracts/src/social/component.cairo', import.meta.url), 'utf8');
    expect(hashes).toHaveLength(2);
    for (const hash of hashes) {
      const { registry, layout } = PENDING_RECOVERY_CLASSES[hash]!;
      expect(source).toContain(registry);
      expect(layout.pending).toStartWith('Social_');
      // Version 1 has no logins that wait.
      expect(layout.isLogin).toBe(file === 'next-account-classes.txt' ? undefined : 'Social_pending_is_login');
      if (layout.isLogin) expect(source).toContain(`${layout.isLogin}: bool`);
    }
  });

  test('the package does not export it', () => {
    expect(Object.keys(sdk)).not.toContain('readPendingRecoveries');
    expect(Object.keys(sdk)).not.toContain('cancelOverrideRecoveryCall');
  });
});
