import { describe, expect, test } from 'bun:test';
import { RpcError, hash, type Account } from 'starknet';
import { outsideExecutionCall } from '../../../../../sdk/src/outside';
import { HttpError } from '../../http';
import { metrics, resetMetrics } from '../../metrics';
import {
  DEFAULT_MAX_FEE_PER_TX,
  MemoryFunding,
  defaultDevFundingPolicy,
  type FundingApp,
  type FundingLimit,
  type FundingPolicy,
} from '../sponsor/funding';
import { setLogSink } from '../../log';
import { maxFee, requireSignedFeeBounds } from './fees';
import { MAX_SPONSORED_CALLDATA, relayerRefusal, revertReason, parseSponsorRequest, sponsorDebitId, sponsorNonce, sponsorOutsideExecution, type SponsorContext } from './sponsor';
import { shortStringFelt } from '../../short-string';
import { RELAYER_NONCE_MEMORY_MS, forgetRelayerNonce, nextRelayerNonce, relayerSendOutcome, signedTransactionHash } from './transaction';
import fixture from './fixtures/invoke-v3.json';

const ACCOUNT = '0x3ec3b3ead6762ecf0172e0d5e3f9df472e66608e3f483f300a784dc9652d193';
const OTHER_ACCOUNT = '0x4ec3b3ead6762ecf0172e0d5e3f9df472e66608e3f483f300a784dc9652d193';
const CLASS = '0x13c5e8166199db99e894da9e55ce642267e5258c42eae8851357747b6201fdc';
const CHAIN_ID = '0x534e5f5345504f4c4941';
const APP_KEY = 'kamui_app_test_0123456789abcdef';
const DUMMY_HASH = 'a'.repeat(64);
const code = (work: () => unknown) => {
  try {
    work();
    return 'ok';
  } catch (e) {
    return `${(e as HttpError).status} ${(e as Error).message}`;
  }
};
const status = (p: Promise<unknown>) => p.then(() => 'ok', (e: HttpError) => `${e.status} ${e.message}`);
const reverted = () => new RpcError({ code: 41, message: 'Transaction execution error', data: { execution_error: 'Kamui: invalid owner signature' } } as any, 'starknet_estimateFee', {});
/** The gateway's answers to a send, by Starknet JSON-RPC error code. */
const rpc = (code: number, data?: unknown) => new RpcError({ code, message: 'gateway', ...(data === undefined ? {} : { data }) } as any, 'starknet_addInvokeTransaction', {});
const NONCE_REFUSED = 52, INSUFFICIENT_RESOURCES = 53, UNFUNDED = 54, VALIDATION_FAILED = 55, DUPLICATE = 59, UNEXPECTED = 63;
async function logged<T>(work: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const previous = setLogSink((line) => lines.push(line));
  try { return { result: await work(), lines }; } finally { setLogSink(previous); }
}

const limit = (over: Partial<FundingLimit> = {}): FundingLimit => {
  const txPerPeriod = over.txPerPeriod ?? 1000;
  const maxFeePerTx = over.maxFeePerTx ?? DEFAULT_MAX_FEE_PER_TX;
  const maxFeePerPeriod = over.maxFeePerPeriod ?? maxFeePerTx * BigInt(Math.max(txPerPeriod, 1));
  return {
    txPerPeriod,
    periodSeconds: over.periodSeconds ?? 3600,
    perAccountPerPeriod: over.perAccountPerPeriod ?? txPerPeriod,
    maxFeePerTx,
    maxFeePerPeriod,
    perAccountMaxFeePerPeriod: over.perAccountMaxFeePerPeriod ?? maxFeePerPeriod,
  };
};

/** A context whose relayer records what it was asked to send. `refuse` makes the fee estimate fail, as an invalid signature does. */
function context(over: { classHash?: string; anonymous?: Partial<FundingLimit>; apps?: Record<string, Partial<FundingApp>>; fee?: bigint } = {}) {
  const sent: any[] = [];
  const state = { refuse: false, estimates: 0, classReads: 0, nonceReads: [] as string[], usedNonces: new Set<string>(), estimateDetails: undefined as unknown, now: 1_000_000 };
  const bounds = { l2_gas: { max_amount: 1000n, max_price_per_unit: (over.fee ?? 1_000_000n) / 1000n } };
  const wide = limit({ txPerPeriod: 10_000, perAccountPerPeriod: 10_000 });
  const apps: Record<string, FundingApp> = {};
  for (const [key, entry] of Object.entries(over.apps ?? {})) {
    apps[key] = { ...limit(entry), credentialHash: entry.credentialHash ?? DUMMY_HASH, name: entry.name, preset: entry.preset };
  }
  const policy: FundingPolicy = {
    global: wide,
    operations: { sponsor: wide, deployment: wide, recovery: wide, wallet: wide },
    apps,
    anonymous: limit(over.anonymous),
    allowExternalPaymaster: true,
  };
  const funding = new MemoryFunding(policy, { now: () => state.now, requireCredentials: false });
  const ctx = {
    classHash: CLASS,
    chainId: CHAIN_ID,
    funding,
    provider: {
      getClassHashAt: async () => (state.classReads++, over.classHash ?? CLASS),
      // The account's `is_valid_outside_execution_nonce`: true unless the test marked the nonce used.
      callContract: async (c: { entrypoint: string; calldata: string[] }) => {
        expect(c.entrypoint).toBe('is_valid_outside_execution_nonce');
        state.nonceReads.push(c.calldata[0]!);
        return [state.usedNonces.has(c.calldata[0]!) ? '0x0' : '0x1'];
      },
    },
    relayer: {
      estimateInvokeFee: async (_call: unknown, details: unknown) => {
        state.estimateDetails = details;
        state.estimates += 1;
        if (state.refuse) throw reverted();
        return { overall_fee: over.fee ?? 1_000_000n, resourceBounds: bounds, unit: 'FRI' };
      },
      execute: async (call: unknown, details: unknown) => (sent.push({ call, details }), { transaction_hash: '0xabc' }),
    },
  } as unknown as SponsorContext;
  return { ctx, funding, sent, state, bounds };
}
let nonces = 0;
/** A session-signed outside execution from the account, each with a fresh SNIP-9 nonce unless one is given. */
const call = (account = ACCOUNT, nonce = `0x${(++nonces).toString(16)}`) => ({
  account,
  calldata: outsideExecutionCall(account, [{ contractAddress: '0x456', entrypoint: 'transfer', calldata: ['0x789', '0x1', '0x0'] }], nonce, { executeBefore: 2_000_000_000 }, ['0x1', '0x2', '0x3', '0x4']).calldata as string[],
});

describe('sponsor request', () => {
  test('accepts an account and hex calldata', () => {
    expect(parseSponsorRequest({ account: ACCOUNT, calldata: ['0x1', '0x2'] })).toEqual({ account: ACCOUNT, calldata: ['0x1', '0x2'] });
  });

  test('refuses malformed requests', () => {
    expect(code(() => parseSponsorRequest({ account: 'x', calldata: ['0x1'] }))).toBe('400 BAD_ACCOUNT');
    expect(code(() => parseSponsorRequest({ account: ACCOUNT, calldata: [] }))).toBe('400 BAD_CALLDATA');
    expect(code(() => parseSponsorRequest({ account: ACCOUNT, calldata: ['1'] }))).toBe('400 BAD_CALLDATA');
    expect(code(() => parseSponsorRequest({ account: ACCOUNT, calldata: 'nope' as any }))).toBe('400 BAD_CALLDATA');
    const tooLong = Array.from({ length: MAX_SPONSORED_CALLDATA + 1 }, () => '0x1');
    expect(code(() => parseSponsorRequest({ account: ACCOUNT, calldata: tooLong }))).toBe('400 BAD_CALLDATA');
  });
});

describe('sponsoring', () => {
  test('sends exactly one entry point, to the account, with the calldata given and the bounds that were checked', async () => {
    const { ctx, sent, bounds, state } = context();
    const request = call(ACCOUNT, '0x77');
    const result = await sponsorOutsideExecution(request, null, ctx);
    expect(result).toEqual({ transaction_hash: '0xabc' });
    expect(state.estimateDetails).toEqual({ skipValidate: false, tip: 0n });
    expect(state.nonceReads).toEqual(['0x77']);
    expect(sent).toEqual([{ call: { contractAddress: ACCOUNT, entrypoint: 'execute_from_outside_v2', calldata: request.calldata }, details: { resourceBounds: bounds, tip: 0n } }]);
  });

  test('a payload that is not an outside execution is refused before any RPC', async () => {
    const { ctx, sent, state } = context();
    expect(await status(sponsorOutsideExecution({ account: ACCOUNT, calldata: ['0x1', '0x2'] }, null, ctx))).toBe('400 BAD_CALLDATA');
    const [caller, nonce, after, , ...rest] = call().calldata;
    expect(await status(sponsorOutsideExecution({ account: ACCOUNT, calldata: [caller!, nonce!, after!, after!, ...rest] }, null, ctx))).toBe('400 BAD_OUTSIDE_WINDOW');
    expect(sent).toHaveLength(0);
    expect(state.classReads + state.nonceReads.length + state.estimates).toBe(0);
  });

  test('rechecks availability before reserving a nonce and after debiting, before broadcast', async () => {
    const { ctx, funding, sent, state } = context();
    const events: string[] = [];
    ctx.assertPaidAvailable = async () => {
      events.push('gate');
      if (funding.used('sponsor', 3_600_000, null)) throw new HttpError(503, 'RESTORE_RECONCILIATION_REQUIRED');
    };
    ctx.relayer.getNonce = async (block) => {
      // The estimate reads the latest block's nonce and reserves nothing; the reservation follows it.
      if (block !== 'pre_confirmed') return '0x7';
      expect(state.estimates).toBe(1);
      events.push('nonce');
      return '0x7';
    };
    const debit = funding.debit.bind(funding);
    funding.debit = async request => {
      events.push('debit');
      await debit(request);
    };
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('503 RESTORE_RECONCILIATION_REQUIRED');
    expect(events).toEqual(['gate', 'gate', 'nonce', 'debit', 'gate']);
    expect(sent).toHaveLength(0);
    expect(funding.used('sponsor', 3_600_000, null)).toBe(1);

    // The failed check returns the unsent nonce even though the debit stands.
    ctx.assertPaidAvailable = undefined;
    ctx.relayer.getNonce = async () => '0x7';
    await sponsorOutsideExecution(call(), null, ctx);
    expect(sent[0].details.nonce).toBe(7n);
  });

  test('refuses a contract that is not a Kamui account', async () => {
    const { ctx, sent, state } = context({ classHash: '0x1' });
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('400 WRONG_CLASS');
    expect(sent).toHaveLength(0);
    expect(state.estimates).toBe(0);
  });

  test('pays for an account of a legacy class, and still refuses one outside the served list', async () => {
    const legacy = context({ classHash: '0x1' });
    legacy.ctx.knownClassHashes = [CLASS, '0x0001'];
    expect(await status(sponsorOutsideExecution(call(), null, legacy.ctx))).toBe('ok');
    expect(legacy.sent).toHaveLength(1);
    const other = context({ classHash: '0x2' });
    other.ctx.knownClassHashes = [CLASS, '0x1'];
    expect(await status(sponsorOutsideExecution(call(), null, other.ctx))).toBe('400 WRONG_CLASS');
    expect(other.sent).toHaveLength(0);
  });

  test('is off when the budget is 0', async () => {
    const { ctx, sent, state } = context({ anonymous: { txPerPeriod: 0 } });
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('403 SPONSOR_DISABLED');
    expect(sent).toHaveLength(0);
    expect(state.classReads).toBe(0);
  });
});

describe('preflight refusals are free; possible paid sends consume the budget', () => {
  test('rejected calls do not use the budget', async () => {
    resetMetrics();
    const { ctx, funding, sent, state } = context({ anonymous: { txPerPeriod: 3 } });
    state.refuse = true;
    // The audit's reproduction: far more refused calls than the cap, from several accounts.
    for (let i = 0; i < 120; i++) {
      expect(await status(sponsorOutsideExecution(call(i % 2 ? ACCOUNT : OTHER_ACCOUNT), null, ctx))).toBe('400 REVERTED: Kamui: invalid owner signature');
    }
    expect(funding.used('sponsor', 3_600_000, null)).toBe(0);
    state.refuse = false;
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('ok');
    expect(sent).toHaveLength(1);
    expect(metrics.sponsor.get({ budget: 'anonymous', decision: 'reverted' })).toBe(120);
    expect(metrics.sponsor.get({ budget: 'anonymous', decision: 'sponsored' })).toBe(1);
  });

  test('relayer sends in one block carry consecutive nonces; a refused send hands back only its own', async () => {
    const { ctx, sent } = context({ anonymous: { txPerPeriod: 10 } });
    // The chain still answers 7 while the first sends sit in the pool.
    (ctx.relayer as any).getNonce = async () => 7n;
    for (let i = 0; i < 3; i++) expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('ok');
    expect(sent.map((s) => s.details.nonce)).toEqual([7n, 8n, 9n]);
    // The pool caught up past what was remembered: the chain wins.
    (ctx.relayer as any).getNonce = async () => 20n;
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('ok');
    expect(sent[3].details.nonce).toBe(20n);
    // A send the gateway refused at validation never entered the pool: its nonce (21) is handed back, while 20 stays in the pool.
    const execute = ctx.relayer.execute;
    (ctx.relayer as any).execute = async () => { throw rpc(VALIDATION_FAILED, 'private relayer validation details'); };
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('503 RELAYER_VALIDATION_FAILED');
    (ctx.relayer as any).execute = execute;
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('ok');
    expect(sent[4].details.nonce).toBe(21n);
    // The gateway refused the nonce itself: the client is told the relayer is busy (nothing was sent, the debit is released), what was remembered is wrong and the chain is read again.
    (ctx.relayer as any).execute = async () => { throw new RpcError({ code: 52, message: 'Invalid transaction nonce' } as any, 'starknet_addInvokeTransaction', {}); };
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('503 RELAYER_BUSY');
    (ctx.relayer as any).getNonce = async () => 30n;
    (ctx.relayer as any).execute = execute;
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('ok');
    expect(sent[5].details.nonce).toBe(30n);
    // No answer at all: the transaction may be in the pool, so the nonce stays taken.
    (ctx.relayer as any).execute = async () => { throw new Error('socket hang up'); };
    await expect(sponsorOutsideExecution(call(), null, ctx)).rejects.toThrow('socket hang up');
    (ctx.relayer as any).execute = execute;
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('ok');
    expect(sent[6].details.nonce).toBe(32n);
    forgetRelayerNonce(ctx.relayer);
  });

  test('a broadcast answer that is neither acceptance nor a refusal is settled by asking the chain for the transaction', async () => {
    resetMetrics();
    const { ctx, funding } = context({ anonymous: { txPerPeriod: 10 } });
    ctx.chainId = fixture.chainId;
    ctx.poolProbe = { attempts: 3, intervalMs: 0, sleep: async () => {} };
    (ctx.relayer as any).getNonce = async () => 7n;
    const signedNonces: unknown[] = [];
    (ctx.relayer as any).getSignedTransaction = async (_call: unknown, details: { nonce?: bigint }) => { signedNonces.push(details.nonce); return { ...fixture.transaction }; };
    let broadcastError: Error | null = null;
    let chain: 'missing' | 'received' | 'down' = 'received';
    const asked: string[] = [];
    (ctx.provider as any).invokeSignedTx = async (tx: any) => { if (broadcastError) throw broadcastError; return { transaction_hash: signedTransactionHash(tx, fixture.chainId) }; };
    (ctx.provider as any).getTransactionStatus = async (transactionHash: string) => {
      asked.push(transactionHash);
      if (chain === 'missing') throw rpc(29);
      if (chain === 'down') throw new Error('socket hang up');
      return { finality_status: 'RECEIVED' };
    };
    // A gateway that wraps its refusal in UNEXPECTED_ERROR (63): the chain has no such transaction, so the nonce (7) is handed back and the next send carries it.
    broadcastError = rpc(63, 'upstream_write_rejected'); chain = 'missing';
    const { result, lines } = await logged(() => status(sponsorOutsideExecution(call(), null, ctx)));
    expect(result).toBe('503 RELAYER_BUSY');
    expect(asked).toEqual([fixture.transaction_hash, fixture.transaction_hash, fixture.transaction_hash]);
    const unsettled = lines.map((line) => JSON.parse(line)).find((entry) => entry.event === 'relayer_send_unsettled');
    expect(unsettled).toMatchObject({ settled: 'absent', rpc_code: 63, rpc_data: 'upstream_write_rejected' });
    expect(metrics.sponsor.get({ budget: 'anonymous', decision: 'relayer_busy' })).toBe(1);
    // Nothing was sent, so the attempt's debit is released.
    expect(funding.used('sponsor', 3_600_000, null)).toBe(0);
    broadcastError = null;
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('ok');
    expect(signedNonces).toEqual([7n, 7n]);
    // The same answer while the chain already knows the transaction: it is in the pool, the nonce (8) stays taken.
    broadcastError = rpc(63); chain = 'received';
    await expect(sponsorOutsideExecution(call(), null, ctx)).rejects.toBeInstanceOf(RpcError);
    broadcastError = null;
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('ok');
    expect(signedNonces.slice(2)).toEqual([8n, 9n]);
    // No answer from the chain either: the reservation (10) stands.
    broadcastError = new Error('socket hang up'); chain = 'down';
    await expect(sponsorOutsideExecution(call(), null, ctx)).rejects.toThrow('socket hang up');
    broadcastError = null;
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('ok');
    expect(signedNonces.slice(4)).toEqual([10n, 11n]);
    forgetRelayerNonce(ctx.relayer);
  });

  test('a refused debit while sends are pending keeps their reservations, and a failed nonce read debits nothing', async () => {
    const { ctx, sent, funding } = context({ anonymous: { txPerPeriod: 10 } });
    (ctx.relayer as any).getNonce = async () => 7n;
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('ok');
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('ok');
    // The third request is refused by the ledger before anything is sent. Nonces 7 and 8 are in the pool.
    const debit = funding.debit.bind(funding);
    (funding as any).debit = async () => { throw new HttpError(429, 'FUNDING_CAP'); };
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('429 FUNDING_CAP');
    (funding as any).debit = debit;
    // The next send continues the sequence instead of reusing a nonce that is still pending.
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('ok');
    expect(sent.map((s) => s.details.nonce)).toEqual([7n, 8n, 9n]);
    // Both nonce reads fail: the request fails before the debit, so the budget is untouched and a retry is paid once.
    const used = funding.used('sponsor', 3_600_000, null);
    (ctx.relayer as any).getNonce = async () => { throw new Error('nonce unavailable'); };
    await expect(sponsorOutsideExecution(call(), null, ctx)).rejects.toThrow('nonce unavailable');
    expect(funding.used('sponsor', 3_600_000, null)).toBe(used);
    expect(sent).toHaveLength(3);
    (ctx.relayer as any).getNonce = async () => 7n;
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('ok');
    expect(sent[3].details.nonce).toBe(10n);
    forgetRelayerNonce(ctx.relayer);
  });

  test('a remembered relayer nonce expires, and a relayer without getNonce is left alone', async () => {
    const relayer = { getNonce: async () => "0x3" } as unknown as Pick<Account, 'getNonce'>;
    expect(await nextRelayerNonce(relayer, 1_000)).toBe(3n);
    expect(await nextRelayerNonce(relayer, 2_000)).toBe(4n);
    expect(await nextRelayerNonce(relayer, 2_000 + RELAYER_NONCE_MEMORY_MS)).toBe(3n);
    expect(await nextRelayerNonce({} as Partial<Pick<Account, 'getNonce'>>, 0)).toBeUndefined();
    // Under steady traffic the memory still expires: `at` is when it first got ahead of the chain, not the last reservation.
    const busy = { getNonce: async () => 3n } as unknown as Pick<Account, 'getNonce'>;
    const got: bigint[] = [];
    for (let t = 0; t <= RELAYER_NONCE_MEMORY_MS; t += 1_000) got.push((await nextRelayerNonce(busy, t))!);
    expect(got[0]).toBe(3n);
    expect(got[1]).toBe(4n);
    expect(got[RELAYER_NONCE_MEMORY_MS / 1_000]).toBe(3n);
    forgetRelayerNonce(busy);
  });

  test('only a definite admission refusal hands a nonce back; a bad nonce drops the memory; anything else may be in the pool', () => {
    const rpc = (code: number) => new RpcError({ code, message: 'x' } as any, 'starknet_addInvokeTransaction', {});
    for (const code of [55, 53, 54, 58, 61, 64, 65]) expect(relayerSendOutcome(rpc(code))).toBe('rejected');
    expect(relayerSendOutcome(rpc(52))).toBe('stale');
    for (const code of [59, 63, 40, 41, 29]) expect(relayerSendOutcome(rpc(code))).toBe('unknown');
    expect(relayerSendOutcome(new Error('socket hang up'))).toBe('unknown');
  });

  test('an uncertain local submission consumes budget and cannot be retried as free', async () => {
    const { ctx, funding } = context({ anonymous: { txPerPeriod: 1 } });
    const execute = ctx.relayer.execute;
    (ctx.relayer as any).execute = async () => { throw new Error('socket hang up'); };
    await expect(sponsorOutsideExecution(call(), null, ctx)).rejects.toThrow('socket hang up');
    (ctx.relayer as any).execute = execute;
    expect(funding.used('sponsor', 3_600_000, null)).toBe(1);
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('429 FUNDING_CAP');
  });

  test('submitted transactions count, the cap holds, and it frees up after the period', async () => {
    const { ctx, sent, state } = context({ anonymous: { txPerPeriod: 3 } });
    for (let i = 0; i < 3; i++) expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('ok');
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('429 FUNDING_CAP');
    expect(await status(sponsorOutsideExecution(call(OTHER_ACCOUNT), null, ctx))).toBe('429 FUNDING_CAP');
    expect(sent).toHaveLength(3);
    state.now += 3_600_000;
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('ok');
  });

  test('concurrent requests cannot overspend the budget', async () => {
    const { ctx, sent } = context({ anonymous: { txPerPeriod: 5 } });
    const results = await Promise.all(Array.from({ length: 20 }, () => status(sponsorOutsideExecution(call(), null, ctx))));
    expect(results.filter((r) => r === 'ok')).toHaveLength(5);
    expect(results.filter((r) => r === '429 FUNDING_CAP')).toHaveLength(15);
    expect(sent).toHaveLength(5);
  });
});

describe('funding rules', () => {
  const app = { name: 'demo', txPerPeriod: 2, perAccountPerPeriod: 2 };

  test('an app key selects its rule; without one the request uses the anonymous rule', async () => {
    const { ctx } = context({ anonymous: { txPerPeriod: 1 }, apps: { [APP_KEY]: app } });
    expect(await status(sponsorOutsideExecution(call(), APP_KEY, ctx))).toBe('ok');
    expect(await status(sponsorOutsideExecution(call(), APP_KEY, ctx))).toBe('ok');
    expect(await status(sponsorOutsideExecution(call(OTHER_ACCOUNT), APP_KEY, ctx))).toBe('429 FUNDING_CAP');
    // The app's budget being spent does not touch the anonymous one, and the reverse.
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('ok');
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('429 FUNDING_CAP');
  });

  test('an unknown app key is refused, not treated as anonymous', async () => {
    const { ctx, sent, state } = context();
    expect(await status(sponsorOutsideExecution(call(), 'kamui_app_nobody_0123456789', ctx))).toBe('403 UNKNOWN_APP_KEY');
    expect(await status(sponsorOutsideExecution(call(), 'short', ctx))).toBe('403 UNKNOWN_APP_KEY');
    expect(sent).toHaveLength(0);
    expect(state.classReads).toBe(0);
  });

  test('one account cannot take more than its share of a budget', async () => {
    const { ctx } = context({ anonymous: { txPerPeriod: 10, perAccountPerPeriod: 2 } });
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('ok');
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('ok');
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('429 ACCOUNT_FUNDING_CAP');
    expect(await status(sponsorOutsideExecution(call(OTHER_ACCOUNT), null, ctx))).toBe('ok');
  });

  test('the relayer does not pay above the fee ceiling, and the refusal costs no budget', async () => {
    const { ctx, funding, sent } = context({ anonymous: { maxFeePerTx: 999_999n, txPerPeriod: 1 }, fee: 1_000_000n });
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('402 FEE_ABOVE_CEILING');
    expect(sent).toHaveLength(0);
    expect(funding.used('sponsor', 3_600_000, null)).toBe(0);
  });

  test('the ceiling is compared with the most the bounds allow, not only the estimate', () => {
    const bounds = { l1_gas: { max_amount: 10n, max_price_per_unit: 5n }, l2_gas: { max_amount: '0x64', max_price_per_unit: 3 }, l1_data_gas: { max_amount: 0n, max_price_per_unit: 9n } };
    expect(maxFee({ overall_fee: 200n, resourceBounds: bounds })).toBe(350n);
    expect(maxFee({ overall_fee: 500n, resourceBounds: bounds })).toBe(500n);
    expect(maxFee({ overall_fee: 7n })).toBe(7n);
  });

  test('anonymous default dev policy: off on mainnet, on elsewhere, and settable', () => {
    expect(defaultDevFundingPolicy('SN_MAIN', undefined).anonymous!.txPerPeriod).toBe(0);
    expect(defaultDevFundingPolicy('SN_SEPOLIA', undefined).anonymous!.txPerPeriod).toBe(120);
    expect(defaultDevFundingPolicy('SN_MAIN', '50').anonymous!.txPerPeriod).toBe(50);
    expect(defaultDevFundingPolicy('SN_SEPOLIA', '0').anonymous!.txPerPeriod).toBe(0);
    expect(() => defaultDevFundingPolicy('SN_SEPOLIA', 'lots')).toThrow();
  });
});

test('durable local sponsorship refuses partial/malformed bounds before debit or send', async () => {
  const complete = { l1_gas: { max_amount: 0n, max_price_per_unit: 1n }, l2_gas: { max_amount: 2n, max_price_per_unit: 5n }, l1_data_gas: { max_amount: 0n, max_price_per_unit: 1n } };
  expect(() => requireSignedFeeBounds({ overall_fee: 10n, resourceBounds: complete })).not.toThrow();
  for (const resourceBounds of [undefined, {}, { l2_gas: complete.l2_gas }, { ...complete, l1_gas: { max_amount: 2n ** 64n, max_price_per_unit: 1n } }, { ...complete, l1_data_gas: { max_amount: 1n, max_price_per_unit: -1n } }, { ...complete, l2_gas: { max_amount: 1n, max_price_per_unit: 'private-malformed-fixture' } }, { ...complete, unexpected: complete.l1_gas }] as any[]) {
    const { ctx, sent } = context();
    let debits = 0;
    ctx.funding = { durable: true, authorizeApp() {}, debit: async () => { debits++; } };
    (ctx.relayer as any).estimateInvokeFee = async () => ({ overall_fee: 10n, resourceBounds });
    await expect(sponsorOutsideExecution(call(), null, ctx)).rejects.toThrow('SIGNED_FEE_BOUNDS_REQUIRED');
    expect(debits).toBe(0);
    expect(sent).toHaveLength(0);
  }
});

describe('the relayer\'s failures keep their causes apart', () => {
  test('a contract reason is kept for every prefix the contracts use, nothing else of the node\'s text is', () => {
    for (const reason of ['Kamui: invalid session', 'Kamui: now <= execute_after', 'Spending: over per-call limit', 'Owners: already an owner', 'Guardians: not ready', 'Ops: timelock not met', 'Session: zero key', 'Account: unauthorized']) {
      const error = rpc(VALIDATION_FAILED, `Transaction validation error: 0xdead ('${reason}') at 0x3ec3b3ead6762ecf0172e0d5e3f9df472e66608e3f483f300a784dc9652d193`);
      expect(revertReason(error)).toBe(reason);
    }
    expect(revertReason(rpc(VALIDATION_FAILED, "Error in contract: 0x1 ('ERC20: insufficient balance')"))).toBe('the account refused the call');
    expect(revertReason(rpc(VALIDATION_FAILED))).toBe('the account refused the call');
  });

  test('refusals, a busy relayer, an unfunded relayer and a node failure are told apart', async () => {
    expect(relayerRefusal(rpc(VALIDATION_FAILED, "('Kamui: invalid session')"), 'sponsor')).toMatchObject({ decision: 'relayer_validation_failed', error: { status: 503, message: 'RELAYER_VALIDATION_FAILED' } });
    expect(relayerRefusal(reverted(), 'sponsor')).toMatchObject({ decision: 'reverted', error: { status: 400, message: 'REVERTED: Kamui: invalid owner signature' } });
    expect(relayerRefusal(rpc(NONCE_REFUSED), 'sponsor')).toMatchObject({ decision: 'relayer_busy', error: { status: 503, message: 'RELAYER_BUSY', retryAfterSeconds: 1 } });
    const { result: unfunded, lines } = await logged(async () => [relayerRefusal(rpc(UNFUNDED), 'sponsor'), relayerRefusal(rpc(INSUFFICIENT_RESOURCES), 'wallet')]);
    expect(unfunded.map((r) => `${r!.decision} ${r!.error.status} ${r!.error.message}`)).toEqual(['relayer_unfunded 503 RELAYER_UNFUNDED', 'relayer_unfunded 503 RELAYER_UNFUNDED']);
    expect(lines.map((l) => JSON.parse(l))).toMatchObject([{ level: 'error', event: 'relayer_unfunded', kind: 'sponsor', rpc_code: 54 }, { level: 'error', event: 'relayer_unfunded', kind: 'wallet', rpc_code: 53 }]);
    for (const node of [rpc(DUPLICATE), rpc(UNEXPECTED), rpc(29)]) expect(relayerRefusal(node, 'sponsor')).toBeNull();
  });

  test('at the estimate nothing is debited: a busy or unfunded relayer answers 503, a node failure stays an RPC error', async () => {
    resetMetrics();
    const { ctx, funding, sent, state } = context({ anonymous: { txPerPeriod: 3 } });
    const estimate = ctx.relayer.estimateInvokeFee;
    const failWith = (error: Error) => { (ctx.relayer as any).estimateInvokeFee = async () => { state.estimates += 1; throw error; }; };
    failWith(rpc(NONCE_REFUSED));
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('503 RELAYER_BUSY');
    failWith(rpc(UNFUNDED));
    const { result, lines } = await logged(() => status(sponsorOutsideExecution(call(), null, ctx)));
    expect(result).toBe('503 RELAYER_UNFUNDED');
    expect(lines.some((l) => l.includes('"relayer_unfunded"'))).toBe(true);
    failWith(rpc(UNEXPECTED));
    await expect(sponsorOutsideExecution(call(), null, ctx)).rejects.toBeInstanceOf(RpcError);
    (ctx.relayer as any).estimateInvokeFee = estimate;
    expect(funding.used('sponsor', 3_600_000, null)).toBe(0);
    expect(sent).toHaveLength(0);
    expect(metrics.sponsor.get({ budget: 'anonymous', decision: 'relayer_busy' })).toBe(1);
    expect(metrics.sponsor.get({ budget: 'anonymous', decision: 'relayer_unfunded' })).toBe(1);
    expect(metrics.sponsor.get({ budget: 'anonymous', decision: 'failed' })).toBe(1);
    expect(metrics.sponsor.get({ budget: 'anonymous', decision: 'reverted' })).toBe(0);
  });

  test('a send the gateway certainly refused releases the attempt\'s debit; one that may be in the pool stays debited', async () => {
    resetMetrics();
    const { ctx, funding, sent } = context({ anonymous: { txPerPeriod: 3 } });
    const execute = ctx.relayer.execute;
    const sendFails = (error: Error) => { (ctx.relayer as any).execute = async () => { throw error; }; };
    sendFails(rpc(NONCE_REFUSED));
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('503 RELAYER_BUSY');
    expect(funding.used('sponsor', 3_600_000, null)).toBe(0);
    expect(metrics.sponsor.get({ budget: 'anonymous', decision: 'relayer_busy' })).toBe(1);
    // Sender validation failed: the gateway refused it, nothing is in the pool, released.
    sendFails(rpc(VALIDATION_FAILED, "('Kamui: invalid session')"));
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('503 RELAYER_VALIDATION_FAILED');
    expect(funding.used('sponsor', 3_600_000, null)).toBe(0);
    // An unfunded relayer is a definite refusal too: released.
    sendFails(rpc(UNFUNDED));
    const { result } = await logged(() => status(sponsorOutsideExecution(call(), null, ctx)));
    expect(result).toBe('503 RELAYER_UNFUNDED');
    expect(funding.used('sponsor', 3_600_000, null)).toBe(0);
    // A duplicate means the pool already holds it; an unexpected error may conceal acceptance: both stay debited and are the node's.
    sendFails(rpc(DUPLICATE));
    await expect(sponsorOutsideExecution(call(), null, ctx)).rejects.toBeInstanceOf(RpcError);
    expect(funding.used('sponsor', 3_600_000, null)).toBe(1);
    expect(metrics.sponsor.get({ budget: 'anonymous', decision: 'relayer_validation_failed' })).toBe(1);
    expect(metrics.sponsor.get({ budget: 'anonymous', decision: 'failed' })).toBe(1);
    expect(metrics.sponsor.get({ budget: 'anonymous', decision: 'relayer_unfunded' })).toBe(1);
    // The budget of 3 holds only the attempt that may be in the pool.
    (ctx.relayer as any).execute = execute;
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('ok');
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('ok');
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('429 FUNDING_CAP');
    expect(sent).toHaveLength(2);
  });

  test('a signed request whose send the gateway refused can be paid for again: no SPONSOR_NONCE_IN_FLIGHT', async () => {
    const { ctx, sent } = context({ anonymous: { txPerPeriod: 5 } });
    const request = call();
    const execute = ctx.relayer.execute;
    (ctx.relayer as any).execute = async () => { throw rpc(UNFUNDED); };
    await logged(async () => expect(await status(sponsorOutsideExecution(request, null, ctx))).toBe('503 RELAYER_UNFUNDED'));
    (ctx.relayer as any).execute = execute;
    expect(await status(sponsorOutsideExecution(request, null, ctx))).toBe('ok');
    expect(sent).toHaveLength(1);
  });

  test('a released attempt leaves room for the retry, with the same signed request', async () => {
    const { ctx, sent } = context({ anonymous: { txPerPeriod: 1 } });
    const request = call();
    const execute = ctx.relayer.execute;
    (ctx.relayer as any).execute = async () => { throw rpc(NONCE_REFUSED); };
    expect(await status(sponsorOutsideExecution(request, null, ctx))).toBe('503 RELAYER_BUSY');
    (ctx.relayer as any).execute = execute;
    expect(await status(sponsorOutsideExecution(request, null, ctx))).toBe('ok');
    expect(sent).toHaveLength(1);
  });

  test('failed release keeps the debit and reports the original nonce refusal', async () => {
    const { ctx, funding } = context();
    ctx.relayer.execute = async () => { throw rpc(NONCE_REFUSED); };
    funding.release = async () => { throw new Error('ledger offline'); };
    const { result, lines } = await logged(() => status(sponsorOutsideExecution(call(), null, ctx)));
    expect(result).toBe('503 RELAYER_BUSY');
    expect(funding.used('sponsor', 3_600_000, null)).toBe(1);
    expect(lines.map(line => JSON.parse(line).event)).toContain('funding_release_failed');
  });

  test('a funding controller without release keeps the attempt debited', async () => {
    const { ctx } = context();
    let debits = 0;
    ctx.funding = { authorizeApp() {}, debit: async () => { debits++; } };
    (ctx.relayer as any).execute = async () => { throw rpc(NONCE_REFUSED); };
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('503 RELAYER_BUSY');
    expect(debits).toBe(1);
  });
});

describe('one paid attempt per signed outside execution', () => {
  test('the same request sent again is 409 SPONSOR_NONCE_IN_FLIGHT: debited once, broadcast once', async () => {
    resetMetrics();
    const { ctx, funding, sent, state } = context({ anonymous: { txPerPeriod: 10 } });
    const request = call();
    expect(await status(sponsorOutsideExecution(request, null, ctx))).toBe('ok');
    // The chain has not consumed the nonce yet (the first send is in the pool), so only the ledger can know.
    expect(await status(sponsorOutsideExecution(request, null, ctx))).toBe('409 SPONSOR_NONCE_IN_FLIGHT');
    expect(await status(sponsorOutsideExecution(request, null, ctx))).toBe('409 SPONSOR_NONCE_IN_FLIGHT');
    expect(sent).toHaveLength(1);
    expect(funding.used('sponsor', 3_600_000, null)).toBe(1);
    expect(state.estimates).toBe(3);
    expect(metrics.sponsor.get({ budget: 'anonymous', decision: 'sponsored' })).toBe(1);
    expect(metrics.sponsor.get({ budget: 'anonymous', decision: 'refused_nonce_in_flight' })).toBe(2);
    // Another nonce from the same account, and the same nonce from another account, are their own attempts.
    expect(await status(sponsorOutsideExecution(call(), null, ctx))).toBe('ok');
    expect(await status(sponsorOutsideExecution(call(OTHER_ACCOUNT, sponsorNonce(request.calldata)), null, ctx))).toBe('ok');
    expect(sent).toHaveLength(3);
    expect(funding.used('sponsor', 3_600_000, null)).toBe(3);
  });

  test('a nonce the account reports consumed is 409 SPONSOR_NONCE_USED before the estimate, and nothing is debited', async () => {
    resetMetrics();
    const { ctx, funding, sent, state } = context();
    const request = call(ACCOUNT, '0x55');
    state.usedNonces.add('0x55');
    expect(await status(sponsorOutsideExecution(request, null, ctx))).toBe('409 SPONSOR_NONCE_USED');
    expect(state.nonceReads).toEqual(['0x55']);
    expect(state.estimates).toBe(0);
    expect(sent).toHaveLength(0);
    expect(funding.used('sponsor', 3_600_000, null)).toBe(0);
    expect(metrics.sponsor.get({ budget: 'anonymous', decision: 'refused_nonce_used' })).toBe(1);
    // The account's next nonce goes through.
    expect(await status(sponsorOutsideExecution(call(ACCOUNT, '0x56'), null, ctx))).toBe('ok');
    expect(sent).toHaveLength(1);
  });

  test('a changed signature or call does not buy a second attempt for the same nonce; an uncertain send keeps it taken', async () => {
    const { ctx, funding, sent } = context();
    const execute = ctx.relayer.execute;
    (ctx.relayer as any).execute = async () => { throw new Error('socket hang up'); };
    await expect(sponsorOutsideExecution(call(ACCOUNT, '0x99'), null, ctx)).rejects.toThrow('socket hang up');
    (ctx.relayer as any).execute = execute;
    const changed = { account: ACCOUNT, calldata: outsideExecutionCall(ACCOUNT, [{ contractAddress: '0x456', entrypoint: 'approve', calldata: ['0x789', '0x2', '0x0'] }], '0x99', { executeBefore: 2_000_000_001 }, ['0x9', '0x8', '0x7', '0x6']).calldata as string[] };
    expect(await status(sponsorOutsideExecution(changed, null, ctx))).toBe('409 SPONSOR_NONCE_IN_FLIGHT');
    expect(sent).toHaveLength(0);
    expect(funding.used('sponsor', 3_600_000, null)).toBe(1);
  });

  test('the debit id binds the chain, the account and the nonce under this route\'s own tag', () => {
    const id = sponsorDebitId(CHAIN_ID, ACCOUNT, '0x41');
    expect(id).toBe(hash.computePoseidonHashOnElements([shortStringFelt('kamui.sponsor.v1'), CHAIN_ID, ACCOUNT, '0x41']));
    expect(sponsorDebitId(CHAIN_ID, ACCOUNT, '0x0041')).toBe(id);
    expect(sponsorDebitId(CHAIN_ID, ACCOUNT, '0x42')).not.toBe(id);
    expect(sponsorDebitId(CHAIN_ID, OTHER_ACCOUNT, '0x41')).not.toBe(id);
    expect(sponsorDebitId('0x534e5f4d41494e', ACCOUNT, '0x41')).not.toBe(id);
    // Never the wallet route's reservation for the same nonce.
    expect(hash.computePoseidonHashOnElements([shortStringFelt('kamui.wallet.v1'), CHAIN_ID, ACCOUNT, '0x41'])).not.toBe(id);
    expect(sponsorNonce(call(ACCOUNT, '0x41').calldata)).toBe('0x41');
  });
});
