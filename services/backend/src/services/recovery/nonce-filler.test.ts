// The do-nothing transaction that uses up the nonce of a dropped one. The relayer is a real
// starknet.js Account and only the node is a double, so what is broadcast is what a node would get.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { randomUUID } from 'node:crypto';
import { Account, RpcProvider } from 'starknet';
import { setLogSink } from '../../log';
import { initializePostgres } from '../../storage/postgres';
import {
  disabledFundingPolicy,
  type FundingController,
  type FundingDebit,
  type FundingPolicy,
  NONCE_FILLERS_PER_HOUR,
  type NonceFillerAttempt,
  PostgresFunding,
} from '../sponsor/funding';
import { DROP_CHECK_INTERVAL_MS, DROP_CONFIRM_MS } from './job-runner';
import type { JobRequest, RecoveryJobsService, TransactionIntent } from './jobs';
import { FILLER_MAX_FEE, type FillerContext, nonceFillerEnabled, nonceFillerFrom, nonceFiller } from './nonce-filler';
import { PostgresRecoveryJobs } from './postgres-store';
import { temporaryJobs } from './test-jobs';
import {
  forgetRelayerNonce,
  nextRelayerNonce,
  REMEMBERED_NONCES,
  REMEMBERED_SENDS_PER_NONCE,
  rememberedSend,
  relayerSendsAt,
  sendRelayerCall,
  signedTransactionHash,
  withRelayerLock,
} from './transaction';

const RELAYER = '0xabc123';
const CHAIN_ID = '0x534e5f5345504f4c4941';
const OLD = '0x8';
const intent: TransactionIntent = {
  kind: 'recover',
  address: '0x1',
  identity: '0x7',
  transaction_hash: OLD,
  sender_address: '0x0ABC123',
  nonce: '0x7',
};
const NOT_FOUND = { code: 29, message: 'Transaction hash not found' };

type Line = Record<string, unknown> & { event: string; level: string };
let logs: Line[] = [];
let previousSink: ReturnType<typeof setLogSink>;
beforeEach(() => {
  logs = [];
  previousSink = setLogSink((line) => logs.push(JSON.parse(line)));
});
afterEach(() => {
  setLogSink(previousSink);
});
const fillerLogs = () =>
  logs.filter(({ event }) => event.startsWith('relayer_filler')).map(({ ts, ...fields }) => fields);

type Hooks = {
  /** Runs before the node answers a method; may change the state or return a JSON-RPC error. */
  before?: (method: string, params: any) => { code: number; message: string; data?: unknown } | undefined;
};
/** A node with the relayer at nonce 7. `status` holds the transactions it knows. */
function node(hooks: Hooks = {}) {
  const state = {
    latest: 7n,
    preConfirmed: undefined as bigint | undefined,
    status: new Map<string, string>(),
    l2Gas: 1n,
    sent: [] as any[],
    hooks,
  };
  const results: Record<string, (params: any) => unknown> = {
    starknet_chainId: () => CHAIN_ID,
    starknet_getNonce: ({ block_id }) =>
      `0x${(block_id === 'latest' ? state.latest : (state.preConfirmed ?? state.latest)).toString(16)}`,
    starknet_getTransactionStatus: ({ transaction_hash }) =>
      state.status.has(transaction_hash) ? { finality_status: state.status.get(transaction_hash) } : undefined,
    starknet_estimateFee: () => [
      {
        l1_gas_consumed: '0x0',
        l1_gas_price: '0x1',
        l2_gas_consumed: `0x${state.l2Gas.toString(16)}`,
        l2_gas_price: '0x3b9aca00',
        l1_data_gas_consumed: '0x0',
        l1_data_gas_price: '0x1',
        overall_fee: `0x${(state.l2Gas * 1_000_000_000n).toString(16)}`,
        unit: 'FRI',
      },
    ],
    starknet_addInvokeTransaction: ({ invoke_transaction }) => {
      state.sent.push(invoke_transaction);
      return { transaction_hash: '0x0' };
    },
  };
  const provider = new RpcProvider({
    nodeUrl: 'http://node.test',
    baseFetch: (async (_url: unknown, init: RequestInit) => {
      const { id, method, params } = JSON.parse(init.body as string);
      if (!results[method]) throw new Error(`unexpected ${method}`);
      const error = state.hooks.before?.(method, params);
      if (error) return Response.json({ jsonrpc: '2.0', id, error });
      const result = results[method](params);
      return Response.json(
        result === undefined ? { jsonrpc: '2.0', id, error: NOT_FOUND } : { jsonrpc: '2.0', id, result },
      );
    }) as unknown as typeof fetch,
  });
  const hashes: string[] = [];
  const broadcast = provider.invokeSignedTx.bind(provider);
  provider.invokeSignedTx = (async (tx: Parameters<typeof broadcast>[0]) => {
    const transaction_hash = signedTransactionHash(tx as never, CHAIN_ID);
    hashes.push(transaction_hash);
    await broadcast(tx);
    return { transaction_hash };
  }) as typeof provider.invokeSignedTx;
  const relayer = new Account({ provider, address: RELAYER, signer: '0x1234', cairoVersion: '1' });
  return { state, provider, relayer, hashes };
}
type Node = ReturnType<typeof node>;

/** A durable ledger in memory, for the tests that are not about PostgreSQL. */
function ledger() {
  const records: { request: Pick<FundingDebit, 'kind' | 'account' | 'maxFee'>; attempt: NonceFillerAttempt }[] = [];
  const funding = {
    durable: true,
    nonceFiller: async ({ nonce }: { nonce: bigint }) =>
      records.find((r) => r.attempt.nonce === nonce)?.attempt ?? null,
    debitNonceFiller: async (request: any, attempt: NonceFillerAttempt) => {
      records.push({ request, attempt });
    },
  } as unknown as FundingController;
  return { records, funding };
}
const contextOf = (n: Node, funding: FundingController | undefined, over: Partial<FillerContext> = {}) => ({
  relayer: n.relayer,
  provider: n.provider,
  check: n.provider,
  chainId: CHAIN_ID,
  funding,
  poolProbe: { attempts: 1, intervalMs: 0 },
  ...over,
});
function setup(hooks: Hooks = {}, over: Partial<FillerContext> = {}) {
  const n = node(hooks);
  const { records, funding } = ledger();
  const ctx = contextOf(n, funding, over);
  return { ...n, records, ctx, fill: nonceFiller(ctx) };
}
/** Nothing was sent or recorded, one line says why, and the next send still takes the free nonce. */
async function expectSkipped(s: ReturnType<typeof setup>, reason: string, next = 7n) {
  expect(s.state.sent).toEqual([]);
  expect(s.records).toEqual([]);
  expect(fillerLogs()).toEqual([
    { level: 'warn', event: 'relayer_filler_skipped', nonce: '0x7', reason, dropped_tx: OLD },
  ]);
  s.state.hooks = {};
  expect(await nextRelayerNonce(s.relayer)).toBe(next);
}

describe('one filler', () => {
  test('is an empty multicall with the dropped nonce, recorded before the broadcast and charged to the relayer', async () => {
    let recordedAtSend = -1;
    const s = setup({
      before: (method) => {
        if (method === 'starknet_addInvokeTransaction') recordedAtSend = s.records.length;
        return undefined;
      },
    });
    await s.fill(intent);
    expect(s.state.sent).toHaveLength(1);
    // The exact calldata: a calls array of length zero.
    expect(s.state.sent[0]).toMatchObject({ type: 'INVOKE', nonce: '0x7', calldata: ['0x0'], tip: '0x0' });
    expect(BigInt(s.state.sent[0].sender_address)).toBe(BigInt(RELAYER));
    expect(recordedAtSend).toBe(1);
    const filler = s.hashes[0]!;
    expect(s.records).toEqual([
      {
        request: { kind: 'recovery', account: RELAYER, maxFee: 1_500_000_000n },
        attempt: { chainId: CHAIN_ID, relayer: RELAYER, nonce: 7n, transactionHash: filler, droppedHash: OLD },
      },
    ]);
    // Hashes and nonces only.
    expect(fillerLogs()).toEqual([
      { level: 'warn', event: 'relayer_filler_sent', nonce: '0x7', filler_tx: filler, dropped_tx: OLD },
    ]);
  });

  test('is sent at the highest mainnet price sampled in December 2026', async () => {
    const s = setup();
    // 18,995,284 L2 gas, as estimated on Sepolia, at 35.5 gwei. This node's price is 1 gwei.
    s.state.l2Gas = (18_995_284n * 355n) / 10n;
    await s.fill(intent);
    expect(s.hashes).toHaveLength(1);
    expect(s.records[0]!.request.maxFee).toBeGreaterThan(15n * 10n ** 17n);
  });

  test('a dropped deployment charges the deployment operation', async () => {
    const s = setup();
    await s.fill({ ...intent, kind: 'prepare' });
    expect(s.records[0]!.request.kind).toBe('deployment');
  });

  test('waits for the relayer lock, and reads the chain only once it holds it', async () => {
    const methods: string[] = [];
    const s = setup({
      before: (method) => {
        methods.push(method);
        return undefined;
      },
    });
    let release!: () => void;
    const holding = withRelayerLock(s.relayer, () => new Promise<void>((resolve) => (release = resolve)));
    const filling = s.fill(intent);
    await Bun.sleep(20);
    expect(methods).toEqual([]);
    release();
    await Promise.all([holding, filling]);
    expect(s.state.sent).toHaveLength(1);
  });

  test('a send that waited for the lock takes the next nonce', async () => {
    const s = setup();
    const filling = s.fill(intent);
    await Bun.sleep(0);
    const next = withRelayerLock(s.relayer, () => nextRelayerNonce(s.relayer));
    await filling;
    expect(await next).toBe(8n);
    expect(s.state.sent).toHaveLength(1);
  });
});

describe('sends and records nothing', () => {
  test('when pre_confirmed is already past the nonce', async () => {
    const s = setup();
    s.state.preConfirmed = 8n;
    await s.fill(intent);
    await expectSkipped(s, 'NONCE_RESERVED', 8n);
  });

  test('when the single endpoint sees a used nonce that the relayer provider does not', async () => {
    for (const ahead of ['pre_confirmed', 'latest']) {
      logs = [];
      const other = node();
      const check = {
        getTransactionStatus: other.provider.getTransactionStatus.bind(other.provider),
        getNonceForAddress: async (_address: unknown, block: unknown) => (block === ahead ? '0x8' : '0x7'),
      } as FillerContext['check'];
      const s = setup({}, { check });
      await s.fill(intent);
      await expectSkipped(s, 'NONCE_CHANGED');
    }
  });

  test('when pre_confirmed cannot be read, although nextRelayerNonce would fall back to latest', async () => {
    const s = setup({
      before: (method, params) =>
        method === 'starknet_getNonce' && params.block_id === 'pre_confirmed'
          ? { code: 24, message: 'Block not found' }
          : undefined,
    });
    await s.fill(intent);
    await expectSkipped(s, 'RPC_24');
  });

  test('when a live send holds the nonce; the send after it still takes the next one', async () => {
    const s = setup();
    expect(await nextRelayerNonce(s.relayer)).toBe(7n);
    await s.fill(intent);
    await expectSkipped(s, 'NONCE_RESERVED', 8n);
  });

  test.each([
    'RECEIVED',
    'CANDIDATE',
    'PRE_CONFIRMED',
    'ACCEPTED_ON_L2',
  ])('when the old transaction reappears as %s after the estimate', async (status) => {
    const s = setup({
      before: (method) => {
        if (method === 'starknet_estimateFee') s.state.status.set(OLD, status);
        return undefined;
      },
    });
    await s.fill(intent);
    await expectSkipped(s, 'TRANSACTION_VISIBLE');
  });

  test('when the status answer is any other error', async () => {
    const s = setup({
      before: (method) =>
        method === 'starknet_getTransactionStatus' ? { code: 63, message: 'Unexpected error' } : undefined,
    });
    await s.fill(intent);
    await expectSkipped(s, 'RPC_63');
  });

  test('above the fee ceiling', async () => {
    const s = setup();
    s.state.l2Gas = FILLER_MAX_FEE / 1_000_000_000n; // the estimate is at the ceiling, the signed bounds above it
    await s.fill(intent);
    await expectSkipped(s, 'FEE_ABOVE_CEILING');
  });

  test('when the account refuses the call at the validating estimate', async () => {
    let skipValidate: unknown;
    const s = setup({
      before: (method, params) => {
        if (method !== 'starknet_estimateFee') return undefined;
        skipValidate = params.simulation_flags;
        return {
          code: 41,
          message: 'Transaction execution error',
          data: { transaction_index: 0, execution_error: 'x' },
        };
      },
    });
    await s.fill(intent);
    expect(skipValidate).toEqual([]);
    await expectSkipped(s, 'RPC_41');
  });

  test('when the signer fails after the estimate', async () => {
    const s = setup();
    s.relayer.getSignedTransaction = async () => {
      throw new Error('KMS_SIGN_UNAVAILABLE');
    };
    await s.fill(intent);
    await expectSkipped(s, 'KMS_SIGN_UNAVAILABLE');
  });

  test('when paid work is fenced', async () => {
    const s = setup(
      {},
      {
        assertPaidAvailable: () => {
          throw new Error('RESTORE_BLOCKED');
        },
      },
    );
    await s.fill(intent);
    await expectSkipped(s, 'RESTORE_BLOCKED');
  });

  test('for another sender, an intent without a nonce, or without durable funding, logged once', async () => {
    for (const [change, reason] of [
      [{ sender_address: '0xdead' }, 'SENDER_NOT_RELAYER'],
      [{ nonce: undefined }, 'INTENT_WITHOUT_NONCE'],
    ] as const) {
      logs = [];
      const s = setup();
      await s.fill({ ...intent, ...change });
      await s.fill({ ...intent, ...change });
      expect(s.state.sent).toEqual([]);
      expect(fillerLogs()).toHaveLength(1);
      expect(fillerLogs()[0]!.reason).toBe(reason);
    }
    for (const funding of [undefined, { ...ledger().funding, durable: false }] as (FundingController | undefined)[]) {
      logs = [];
      const s = setup({}, { funding });
      await s.fill(intent);
      await s.fill(intent);
      await expectSkipped(s, 'DURABLE_FUNDING_REQUIRED');
    }
  });
});

describe('a send at the same nonce that is older than the nonce memory', () => {
  const call = { contractAddress: '0x9', entrypoint: 'ping', calldata: [] };
  const bound = { max_amount: 1n, max_price_per_unit: 1n };
  const details = { resourceBounds: { l1_gas: bound, l2_gas: bound, l1_data_gas: bound }, tip: 0n, nonce: 7n };
  /** Sends an ordinary call with nonce 7, then lets the 120 s memory run out. */
  async function olderSend(s: ReturnType<typeof setup>, chainId: string | undefined = CHAIN_ID) {
    await nextRelayerNonce(s.relayer);
    const done = sendRelayerCall(s.relayer, s.provider, chainId, 7n, call, details);
    await done.catch(() => {});
    forgetRelayerNonce(s.relayer);
    s.state.sent.length = 0;
    logs = [];
  }

  test('stops the filler while the endpoint knows it', async () => {
    const s = setup();
    await olderSend(s);
    s.state.status.set(s.hashes[0]!, 'RECEIVED');
    await s.fill(intent);
    await expectSkipped(s, 'OTHER_SEND_AT_NONCE');
  });

  test('stops the filler when its status cannot be read', async () => {
    const s = setup();
    await olderSend(s);
    s.state.hooks.before = (method, params) =>
      method === 'starknet_getTransactionStatus' && params.transaction_hash === s.hashes[0]
        ? { code: 63, message: 'Unexpected error' }
        : undefined;
    await s.fill(intent);
    await expectSkipped(s, 'RPC_63');
  });

  test('does not stop it once the endpoint definitely does not know it', async () => {
    const s = setup();
    await olderSend(s);
    await s.fill(intent);
    expect(s.state.sent).toHaveLength(1);
    expect(s.records).toHaveLength(1);
  });

  test('stops it when the hash is not known: execute() that succeeded or gave no clear answer', async () => {
    for (const error of [undefined, { code: 63, message: 'Unexpected error' }]) {
      logs = [];
      const s = setup({ before: (method) => (method === 'starknet_addInvokeTransaction' ? error : undefined) });
      const noChainId = '';
      await olderSend(s, noChainId);
      s.state.hooks = {};
      await s.fill(intent);
      await expectSkipped(s, 'OTHER_SEND_AT_NONCE');
    }
  });

  test('is forgotten when the gateway definitely refused it, on both paths', async () => {
    for (const chainId of [CHAIN_ID, '']) {
      const refused = { code: 55, message: 'Account validation failed' };
      const s = setup({ before: (method) => (method === 'starknet_addInvokeTransaction' ? refused : undefined) });
      await olderSend(s, chainId);
      expect(relayerSendsAt(s.relayer, 7n)).toStrictEqual([]);
      s.state.hooks = {};
      await s.fill(intent);
      expect(s.records).toHaveLength(1);
    }
  });

  test('the memory is bounded, and what it dropped counts as an unknown send', async () => {
    const relayer = {};
    const ok = async () => 'sent';
    for (let i = 0; i <= REMEMBERED_SENDS_PER_NONCE; i++) await rememberedSend(relayer, 1n, `0x${i + 1}`, ok);
    expect(relayerSendsAt(relayer, 1n)).toHaveLength(REMEMBERED_SENDS_PER_NONCE);
    expect(relayerSendsAt(relayer, 1n)).toContain(undefined);
    for (let i = 2; i <= REMEMBERED_NONCES; i++) await rememberedSend(relayer, BigInt(i), '0x1', ok);
    expect(relayerSendsAt(relayer, 2n)).toStrictEqual(['0x1']);
    await rememberedSend(relayer, BigInt(REMEMBERED_NONCES + 1), '0x1', ok);
    await rememberedSend(relayer, BigInt(REMEMBERED_NONCES + 2), '0x1', ok);
    expect(relayerSendsAt(relayer, 1n)).toStrictEqual([undefined]);
    expect(relayerSendsAt(relayer, 2n)).toStrictEqual([undefined]);
    expect(relayerSendsAt(relayer, 3n)).toStrictEqual(['0x1']);
  });
});

describe('after the attempt is recorded nothing more is sent', () => {
  const refusing = (code: number, message: string) => ({
    before: (method: string) => (method === 'starknet_addInvokeTransaction' ? { code, message } : undefined),
  });

  test('an underpriced replacement: one broadcast, an error line, and the nonce goes back for other sends', async () => {
    const s = setup(refusing(64, 'Replacement transaction is underpriced'));
    await s.fill(intent);
    expect(s.hashes).toHaveLength(1);
    expect(fillerLogs()).toEqual([
      {
        level: 'error',
        event: 'relayer_filler_refused',
        nonce: '0x7',
        filler_tx: s.hashes[0],
        reason: 'RPC_64',
        dropped_tx: OLD,
      },
    ]);
    s.state.hooks = {};
    await s.fill(intent);
    await s.fill(intent);
    expect(s.hashes).toHaveLength(1);
    expect(s.records).toHaveLength(1);
    expect(await nextRelayerNonce(s.relayer)).toBe(7n);
  });

  test('a second job with the same nonce does not call the filler lost while its broadcast is in flight', async () => {
    const s = setup();
    const broadcast = s.provider.invokeSignedTx;
    let answer!: () => void;
    let started!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      started = resolve;
    });
    s.provider.invokeSignedTx = (async (tx: never) => {
      started();
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
      const result = await broadcast(tx);
      s.state.status.set(result.transaction_hash, 'RECEIVED');
      return result;
    }) as typeof broadcast;
    const first = s.fill(intent);
    await inFlight;
    const second = s.fill({ ...intent, address: '0x2', transaction_hash: '0x9' });
    await Bun.sleep(20);
    answer();
    await Promise.all([first, second]);
    expect(fillerLogs().map(({ level, event }) => `${level} ${event}`)).toEqual([
      'warn relayer_filler_sent',
      'warn relayer_filler_waiting',
    ]);
    expect(s.hashes).toHaveLength(1);
  });

  test('a lost answer: an error line, the reservation stands, no second broadcast', async () => {
    const s = setup();
    const answer = s.provider.invokeSignedTx;
    s.provider.invokeSignedTx = (async (tx: never) => {
      await answer(tx);
      throw new TypeError('timed out');
    }) as typeof answer;
    await s.fill(intent);
    expect(fillerLogs()[0]).toMatchObject({ level: 'error', event: 'relayer_filler_uncertain', reason: 'TypeError' });
    expect(await nextRelayerNonce(s.relayer)).toBe(8n);
    await s.fill(intent);
    expect(s.hashes).toHaveLength(1);
  });

  test('a filler that is pending, then dropped too: one warning, then one error', async () => {
    const s = setup();
    await s.fill(intent);
    const filler = s.hashes[0]!;
    s.state.status.set(filler, 'RECEIVED');
    await s.fill(intent);
    await s.fill(intent);
    s.state.status.delete(filler);
    await s.fill(intent);
    await s.fill(intent);
    expect(fillerLogs().map(({ level, event }) => `${level} ${event}`)).toEqual([
      'warn relayer_filler_sent',
      'warn relayer_filler_waiting',
      'error relayer_filler_lost',
    ]);
    expect(s.hashes).toHaveLength(1);
    expect(s.records).toHaveLength(1);
  });

  test('a fence that closes between the record and the broadcast stops the broadcast', async () => {
    const s = setup(
      {},
      {
        assertPaidAvailable: () => {
          if (s.records.length) throw new Error('RESTORE_BLOCKED');
        },
      },
    );
    await s.fill(intent);
    await s.fill(intent);
    expect(s.hashes).toEqual([]);
    expect(s.records).toHaveLength(1);
    expect(fillerLogs().map(({ event }) => event)).toEqual(['relayer_filler_skipped', 'relayer_filler_lost']);
  });
});

test('RELAYER_NONCE_FILLER is off unless it is exactly true', () => {
  for (const value of [undefined, '', 'false']) expect(nonceFillerEnabled({ RELAYER_NONCE_FILLER: value })).toBe(false);
  expect(nonceFillerEnabled({ RELAYER_NONCE_FILLER: 'true' })).toBe(true);
  expect(() => nonceFillerEnabled({ RELAYER_NONCE_FILLER: 'yes' })).toThrow('RELAYER_NONCE_FILLER');
  const unused = () => {
    throw new Error('built while off');
  };
  expect(nonceFillerFrom({}, unused)).toBeUndefined();
  expect(nonceFillerFrom({ RELAYER_NONCE_FILLER: 'true' }, () => setup().ctx)).toBeFunction();
});

const jobId = (n: number) => `0x${n.toString(16).padStart(62, '0')}`;
const requestFor = (account: string): JobRequest => ({ account, operation: 'relay', payload: {} });
const failure = () => ({ status: 502, error: 'UPSTREAM_UNAVAILABLE' });
/** A job whose transaction was journaled and whose broadcast answer was lost. */
async function lostJob(jobs: RecoveryJobsService, n: number, nonce: string, hash = `0x8${n}`) {
  const account = `0x${n}`;
  await jobs.submit(
    jobId(n),
    requestFor(account),
    async (journal) => {
      await journal.beforeSend({ ...intent, address: account, transaction_hash: hash, nonce });
      throw new Error('timeout');
    },
    failure,
  );
  for (let i = 0; i < 200; i++) {
    const status = await jobs.status(jobId(n));
    if (status.status === 'running' && status.phase === 'reconciling') return;
    await Bun.sleep(5);
  }
  throw new Error('job did not become uncertain');
}
/** The drop check's endpoint: receipts are never found, statuses and nonces come from `n`. */
function endpoint(n: Node) {
  const notFound = () => n.provider.getTransactionStatus('0xdead') as never;
  return {
    getTransactionReceipt: notFound,
    getNonceForAddress: n.provider.getNonceForAddress.bind(n.provider),
    getTransactionStatus: n.provider.getTransactionStatus.bind(n.provider),
  } as any;
}

describe('when the reconcile pass asks for a filler', () => {
  function watch() {
    let clock = 1_000_000;
    const jobs = temporaryJobs({ now: () => clock }) as RecoveryJobsService;
    const n = node();
    const single = endpoint(n);
    const asked: string[] = [];
    const fill = async (i: TransactionIntent) => {
      asked.push(i.transaction_hash);
    };
    const pass = async (ms: number, filler: typeof fill | null = fill) => {
      clock += ms;
      await jobs.reconcile(single, undefined, single, filler ?? undefined);
    };
    return { jobs, n, asked, pass };
  }

  test('only after the nonce stayed unused for the whole window, then once per window', async () => {
    const w = watch();
    await lostJob(w.jobs, 1, '0x7');
    await w.pass(0);
    await w.pass(DROP_CONFIRM_MS - 1);
    expect(w.asked).toEqual([]);
    await w.pass(DROP_CHECK_INTERVAL_MS);
    expect(w.asked).toEqual(['0x81']);
    await w.pass(DROP_CHECK_INTERVAL_MS);
    expect(w.asked).toEqual(['0x81']);
    // Asking for a filler never finishes the job.
    expect((await w.jobs.status(jobId(1))).status).toBe('running');
  });

  test('a transaction in the pool, or an unreadable status, restarts the window', async () => {
    for (const disturb of [
      (n: Node) => n.state.status.set('0x81', 'RECEIVED'),
      (n: Node) => {
        n.state.hooks.before = (method, params) =>
          method === 'starknet_getTransactionStatus' && params.transaction_hash === '0x81'
            ? { code: 63, message: 'Unexpected error' }
            : undefined;
      },
    ]) {
      const w = watch();
      await lostJob(w.jobs, 1, '0x7');
      await w.pass(0);
      disturb(w.n);
      await w.pass(DROP_CONFIRM_MS / 2);
      w.n.state.status.clear();
      w.n.state.hooks = {};
      await w.pass(DROP_CONFIRM_MS / 2);
      expect(w.asked).toEqual([]);
      await w.pass(DROP_CONFIRM_MS);
      expect(w.asked).toEqual(['0x81']);
    }
  });

  test('once the nonce is used, the drop check takes its own full window before the job finishes', async () => {
    const w = watch();
    await lostJob(w.jobs, 1, '0x7');
    await w.pass(0);
    await w.pass(DROP_CONFIRM_MS / 2);
    w.n.state.latest = 8n;
    await w.pass(DROP_CONFIRM_MS / 2);
    await w.pass(DROP_CONFIRM_MS - 1);
    expect((await w.jobs.status(jobId(1))).status).toBe('running');
    await w.pass(DROP_CHECK_INTERVAL_MS);
    expect(await w.jobs.status(jobId(1))).toMatchObject({ status: 'failed', error: 'RECOVERY_INTERRUPTED' });
    expect(w.asked).toEqual([]);
  });

  test('a later nonce waits for its turn, and one failing filler does not stop the others', async () => {
    const w = watch();
    await lostJob(w.jobs, 1, '0x7');
    await lostJob(w.jobs, 2, '0x7');
    await lostJob(w.jobs, 3, '0x8');
    const throwing = async (i: TransactionIntent) => {
      w.asked.push(i.transaction_hash);
      if (i.transaction_hash === '0x81') throw new Error('BROKEN');
    };
    await w.pass(0, throwing);
    await w.pass(DROP_CONFIRM_MS, throwing);
    expect(w.asked.sort()).toEqual(['0x81', '0x82']);
    expect(logs.some(({ event }) => event === 'relayer_filler_failed')).toBe(true);
  });

  test('switched off, the pass reads no status, asks for nothing and keeps the lock', async () => {
    const w = watch();
    await lostJob(w.jobs, 1, '0x7');
    let statusReads = 0;
    w.n.state.hooks.before = (method, params) => {
      if (method === 'starknet_getTransactionStatus' && params.transaction_hash === '0x81') statusReads++;
      return undefined;
    };
    const off = nonceFillerFrom({}, () => setup().ctx) ?? null;
    expect(off).toBeNull();
    for (const ms of [0, DROP_CONFIRM_MS, DROP_CONFIRM_MS]) await w.pass(ms, off);
    expect(statusReads).toBe(0);
    expect((await w.jobs.status(jobId(1))).status).toBe('running');
  });
});

const url = process.env.KAMUI_TEST_POSTGRES_URL;
const FEE = 10n ** 18n;
function openPolicy(over: { txPerPeriod?: number } = {}): FundingPolicy {
  const bound = {
    periodSeconds: 3600,
    txPerPeriod: 50,
    perAccountPerPeriod: 50,
    maxFeePerTx: FEE,
    maxFeePerPeriod: 100n * FEE,
    perAccountMaxFeePerPeriod: 100n * FEE,
    ...over,
  };
  const policy = disabledFundingPolicy();
  policy.global = policy.operations.recovery = policy.operations.deployment = bound;
  return policy;
}
async function withDatabase(work: (first: SQL, second: SQL) => Promise<void>) {
  const schema = `kamui_filler_${randomUUID().replaceAll('-', '')}`;
  const admin = new SQL(url!, { max: 1 });
  const open: SQL[] = [];
  try {
    await admin.unsafe(`CREATE SCHEMA "${schema}"`);
    // One connection each, as in production: an RPC or a second query inside a transaction would hang.
    for (let i = 0; i < 2; i++) open.push(new SQL(url!, { max: 1, connection: { search_path: schema } }));
    await initializePostgres(open[0]!);
    await open[0]!`UPDATE funding_control SET paused = false`;
    await work(open[0]!, open[1]!);
  } finally {
    for (const sql of open) await sql.close();
    await admin.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.close();
  }
}
const rows = async (sql: SQL) => ({
  fillers: (await sql`SELECT nonce FROM relayer_nonce_fillers ORDER BY nonce`).map((r: { nonce: string }) => r.nonce),
  debits: (await sql`SELECT kind, account FROM funding_debits ORDER BY created_at, id`).map((r: object) => ({ ...r })),
});
const lastReason = () => fillerLogs().at(-1)?.reason;

describe.skipIf(!url)('the filler ledger in PostgreSQL (explicit disposable database)', () => {
  test('one attempt per nonce survives a restart, with its debit on the relayer', async () => {
    await withDatabase(async (first, second) => {
      const n = node();
      await nonceFiller(contextOf(n, new PostgresFunding(first, openPolicy())))(intent);
      expect(n.hashes).toHaveLength(1);
      const restarted = node();
      await nonceFiller(contextOf(restarted, new PostgresFunding(second, openPolicy())))(intent);
      expect(restarted.hashes).toEqual([]);
      expect(fillerLogs().at(-1)).toMatchObject({
        level: 'error',
        event: 'relayer_filler_lost',
        filler_tx: n.hashes[0],
      });
      expect(await rows(second)).toEqual({ fillers: ['0x7'], debits: [{ kind: 'recovery', account: RELAYER }] });
      // Another relayer address or chain is another key.
      const funding = new PostgresFunding(second, openPolicy());
      expect(await funding.nonceFiller({ chainId: CHAIN_ID, relayer: '0xb', nonce: 7n })).toBeNull();
      expect(await funding.nonceFiller({ chainId: '0x1', relayer: RELAYER, nonce: 7n })).toBeNull();
    });
  });

  test('a crash between the record and the broadcast counts as the attempt', async () => {
    await withDatabase(async (first, second) => {
      const n = node();
      const crashed = contextOf(n, new PostgresFunding(first, openPolicy()));
      crashed.provider.invokeSignedTx = () => new Promise(() => {});
      void nonceFiller(crashed)(intent);
      for (let i = 0; i < 200 && !(await rows(second)).fillers.length; i++) await Bun.sleep(5);
      const restarted = node();
      await nonceFiller(contextOf(restarted, new PostgresFunding(second, openPolicy())))(intent);
      expect(restarted.hashes).toEqual([]);
      expect(fillerLogs().map(({ event }) => event)).toEqual(['relayer_filler_lost']);
    });
  });

  test('two processes racing for the same nonce broadcast once and debit once', async () => {
    await withDatabase(async (first, second) => {
      const processes = [first, second].map((sql) => {
        const n = node();
        const funding = new PostgresFunding(sql, openPolicy());
        // Both pass the early look before either records.
        funding.nonceFiller = async () => null;
        return { n, done: nonceFiller(contextOf(n, funding))(intent) };
      });
      await Promise.all(processes.map(({ done }) => done));
      expect(processes.flatMap(({ n }) => n.hashes)).toHaveLength(1);
      expect(await rows(first)).toEqual({ fillers: ['0x7'], debits: [{ kind: 'recovery', account: RELAYER }] });
      expect(fillerLogs().map(({ reason }) => reason)).toContain('FILLER_ALREADY_ATTEMPTED');
    });
  });

  test('a pause or a spent budget sends nothing and keeps the attempt for later', async () => {
    await withDatabase(async (sql) => {
      const n = node();
      const funding = new PostgresFunding(sql, openPolicy());
      const fill = nonceFiller(contextOf(n, funding));
      await funding.setPaused(true);
      await fill(intent);
      expect(lastReason()).toBe('SPENDING_PAUSED');
      await funding.setPaused(false);

      const spent = new PostgresFunding(sql, openPolicy({ txPerPeriod: 1 }));
      await spent.debit({ kind: 'recovery', account: '0x5', maxFee: 1n, id: '0x55' });
      await nonceFiller(contextOf(n, spent))(intent);
      expect(lastReason()).toBe('FUNDING_CAP');
      expect(n.hashes).toEqual([]);
      expect((await rows(sql)).fillers).toEqual([]);
      expect(await nextRelayerNonce({ getNonce: n.relayer.getNonce.bind(n.relayer) })).toBe(7n);

      await fill(intent);
      expect(n.hashes).toHaveLength(1);
    });
  });

  test('the hourly cap refuses one more nonce without using its attempt', async () => {
    await withDatabase(async (sql) => {
      let now = 10_000_000;
      const funding = new PostgresFunding(sql, openPolicy(), () => now);
      const n = node();
      const fillAt = (nonce: number) => {
        n.state.latest = BigInt(nonce);
        return nonceFiller(contextOf(n, funding))({ ...intent, nonce: `0x${nonce}`, transaction_hash: `0x9${nonce}` });
      };
      for (let i = 0; i <= NONCE_FILLERS_PER_HOUR; i++) await fillAt(i + 1);
      expect(lastReason()).toBe('FILLER_HOURLY_CAP');
      expect(n.hashes).toHaveLength(NONCE_FILLERS_PER_HOUR);
      expect((await rows(sql)).debits).toHaveLength(NONCE_FILLERS_PER_HOUR);
      now += 3_600_000;
      await fillAt(NONCE_FILLERS_PER_HOUR + 1);
      expect(n.hashes).toHaveLength(NONCE_FILLERS_PER_HOUR + 1);
    });
  });

  test('two dropped in a row are freed one after the other; each release keeps the filler debits', async () => {
    await withDatabase(async (sql) => {
      let clock = 10_000_000;
      const now = () => clock;
      const jobs = await PostgresRecoveryJobs.create(sql, { binding: 'chain:class', now });
      const funding = new PostgresFunding(sql, openPolicy(), now);
      const n = node();
      const fill = nonceFiller(contextOf(n, funding));
      const single = endpoint(n);
      for (const [job, nonce] of [
        [1, '0x7'],
        [2, '0x8'],
      ] as const) {
        await funding.debit({ kind: 'recovery', account: `0x${job}`, maxFee: 5n, id: `0x8${job}` });
        await lostJob(jobs, job, nonce);
      }
      const pass = async (ms: number) => {
        clock += ms;
        await jobs.reconcile(single, undefined, single, fill);
      };
      await pass(0);
      await pass(DROP_CONFIRM_MS);
      expect(n.state.sent.map(({ nonce }) => nonce)).toEqual(['0x7']);
      n.state.latest = 8n; // the first filler landed
      await pass(DROP_CHECK_INTERVAL_MS);
      expect((await jobs.status(jobId(1))).status).toBe('running');
      await pass(DROP_CONFIRM_MS);
      expect(n.state.sent.map(({ nonce }) => nonce)).toEqual(['0x7', '0x8']);
      expect((await jobs.status(jobId(1))).status).toBe('failed');
      expect((await jobs.status(jobId(2))).status).toBe('running');
      n.state.latest = 9n;
      await pass(DROP_CHECK_INTERVAL_MS);
      await pass(DROP_CONFIRM_MS);
      expect((await jobs.status(jobId(2))).status).toBe('failed');
      const relayer = { kind: 'recovery', account: RELAYER };
      expect(await rows(sql)).toEqual({ fillers: ['0x7', '0x8'], debits: [relayer, relayer] });
      await jobs.assertAccountAvailable('0x1');
    });
  });

  test('the table is added to an existing version 3 database without a version change', async () => {
    await withDatabase(async (sql) => {
      await sql`DROP TABLE relayer_nonce_fillers`;
      await initializePostgres(sql);
      expect((await rows(sql)).fillers).toEqual([]);
      const [version] = await sql`SELECT value FROM kamui_storage_meta WHERE key = 'schema_version'`;
      expect(version.value).toBe('3');
    });
  });
});
