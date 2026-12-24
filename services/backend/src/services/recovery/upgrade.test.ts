// Sponsored account upgrades: an owner's proposal or cancellation, and the execution anyone may send.
import { expect, test } from 'bun:test';
import { RpcError, type Call } from 'starknet';
import { CLASS_LIST_ADDRESSES } from '../../../../../sdk/src/constants';
import { outsideExecutionCall } from '../../../../../sdk/src/outside';
import { revokeAllSessionsCall } from '../../../../../sdk/src/sessions';
import {
  cancelUpgradeCall,
  executeUpgradeCall as sdkExecuteUpgradeCall,
  proposeUpgradeCall,
} from '../../../../../sdk/src/upgrades';
import { setLogSink } from '../../log';
import { shortStringFelt } from '../../short-string';
import { accountAddress } from '../../social-account';
import { MemoryFunding, disabledFundingPolicy, type FundingDebit } from '../sponsor/funding';
import { executeUpgradeCall, type UpgradeRequest } from './upgrade';
import {
  UPGRADE_ATTEMPT_SECONDS,
  sponsorUpgradeExecution,
  sponsorWalletManagement,
  type WalletSponsorContext,
} from './wallet-sponsor';

const now = 1_800_000_000;
const chainId = shortStringFelt('SN_SEPOLIA');
const birth = '0x999';
const running = '0x998';
const target = '0x456';
const identity = '0x77';
const aud = 'kamui-test-aud';
const account = accountAddress(aud, identity, birth);
const opId = '0x5';
const unit = { max_amount: 1n, max_price_per_unit: 1n };

const signed = (calls: Call[], nonce = '0x1', to = account) => ({
  account: to,
  calldata: outsideExecutionCall(to, calls, nonce, { executeBefore: now + 600 }, ['0x2', '0x3']).calldata as string[],
});
const execution = (over: Partial<UpgradeRequest> = {}): UpgradeRequest => ({
  account,
  opId,
  newClass: target,
  ...over,
});
const outcome = (work: Promise<unknown>) =>
  work.then(
    () => 'ok',
    (e: { status?: number; message: string }) => `${e.status} ${e.message}`,
  );

/** An account born with `birth`, upgraded once to `running`, with a ready proposal to `target`. */
function context() {
  const chain = {
    classNow: running,
    identity,
    listReadyAt: now - 1,
    op: { kind: 'UPGRADE', validAfter: now - 1, expiresAt: now + 100, executed: false, cancelled: false },
    listCalls: [] as Call[],
  };
  const seen = { rpc: 0, estimated: 0, sent: [] as Call[], debits: [] as FundingDebit[], released: 0 };
  const limit = {
    periodSeconds: 3600,
    txPerPeriod: 10,
    perAccountPerPeriod: 10,
    maxFeePerTx: 1000n,
    maxFeePerPeriod: 10_000n,
    perAccountMaxFeePerPeriod: 10_000n,
  };
  const policy = { ...disabledFundingPolicy(), global: limit };
  policy.operations.wallet = limit;
  const memory = new MemoryFunding(policy);
  const views: Record<string, (call: Call) => string[]> = {
    identity: () => [chain.identity],
    ready_at: (call) => {
      chain.listCalls.push(call);
      return ['0x' + chain.listReadyAt.toString(16)];
    },
    get_pending_op: () => {
      const { kind, validAfter, expiresAt, executed, cancelled } = chain.op;
      const felts = [
        BigInt(shortStringFelt(kind)),
        1,
        1,
        validAfter,
        expiresAt,
        Number(executed),
        Number(cancelled),
        0,
      ];
      return felts.map((felt) => '0x' + BigInt(felt).toString(16));
    },
    is_valid_signature: () => [shortStringFelt('VALID')],
    is_valid_outside_execution_nonce: () => ['0x1'],
  };
  const ctx: WalletSponsorContext = {
    classHash: target,
    knownClassHashes: [target, running, birth],
    audiences: { 'https://accounts.google.com': aud },
    upgradeTargets: [target],
    chainId,
    now: () => now,
    provider: {
      getChainId: async () => chainId as never,
      getClassHashAt: async () => {
        seen.rpc++;
        return chain.classNow;
      },
      callContract: async (call) => {
        seen.rpc++;
        return views[call.entrypoint]!(call as Call);
      },
    },
    relayer: {
      estimateInvokeFee: async () => {
        seen.estimated++;
        return { overall_fee: 3n, resourceBounds: { l1_gas: unit, l2_gas: unit, l1_data_gas: unit } } as never;
      },
      execute: async (call) => {
        seen.sent.push(call as Call);
        return { transaction_hash: '0xabc' };
      },
    },
    funding: {
      durable: true,
      authorizeApp() {},
      debit: async (request) => {
        await memory.debit(request);
        seen.debits.push(request);
      },
      release: async (request) => {
        seen.released++;
        await memory.release(request);
      },
    },
  };
  return { ctx, chain, seen };
}

/** The request is refused with `code`, before an estimate, a debit or a send. */
async function refused(work: Promise<unknown>, code: string, seen: ReturnType<typeof context>['seen']) {
  expect(await outcome(work)).toBe(code);
  expect([seen.estimated, seen.debits.length, seen.sent.length]).toEqual([0, 0, 0]);
}

test('an owner proposal and an owner cancellation are paid like any management call', async () => {
  const { ctx, chain, seen } = context();
  // The list's own delay may still run when the account proposes.
  chain.listReadyAt = now + 1000;
  const propose = signed([proposeUpgradeCall(account, target, ['0x1', '0x2'])]);
  expect(await sponsorWalletManagement(propose, ctx)).toEqual({ transaction_hash: '0xabc' });
  expect(chain.listCalls).toEqual([
    { contractAddress: CLASS_LIST_ADDRESSES.SN_SEPOLIA, entrypoint: 'ready_at', calldata: [running, target] },
  ]);
  chain.listReadyAt = 0;
  // A cancellation asks nothing of the class list: the move may have been withdrawn.
  expect(await outcome(sponsorWalletManagement(signed([cancelUpgradeCall(account, opId)], '0x2'), ctx))).toBe('ok');
  expect(seen.sent.map((call) => call.entrypoint)).toEqual(['execute_from_outside_v2', 'execute_from_outside_v2']);
  expect(seen.debits.map((debit) => debit.kind)).toEqual(['wallet', 'wallet']);
});

test('without a target class a proposal and an execution are refused before any read', async () => {
  for (const upgradeTargets of [undefined, []]) {
    const { ctx, seen } = context();
    ctx.upgradeTargets = upgradeTargets;
    const propose = signed([proposeUpgradeCall(account, target)]);
    await refused(sponsorWalletManagement(propose, ctx), '403 UPGRADES_DISABLED', seen);
    await refused(sponsorUpgradeExecution(execution(), ctx), '403 UPGRADES_DISABLED', seen);
    expect(seen.rpc).toBe(0);
  }
});

test('without a target class a cancellation is still paid for, with its other checks', async () => {
  for (const upgradeTargets of [undefined, []]) {
    const { ctx, chain, seen } = context();
    ctx.upgradeTargets = upgradeTargets;
    const cancel = cancelUpgradeCall(account, opId);
    const mixed = signed([cancel, revokeAllSessionsCall(account)]);
    await refused(sponsorWalletManagement(mixed, ctx), '400 WALLET_CALL_NOT_ALLOWED', seen);
    chain.classNow = '0x111';
    await refused(sponsorWalletManagement(signed([cancel]), ctx), '400 WRONG_CLASS', seen);
    chain.classNow = running;
    chain.identity = '0x78';
    await refused(sponsorWalletManagement(signed([cancel]), ctx), '400 WRONG_CLASS', seen);
    chain.identity = identity;
    expect(await sponsorWalletManagement(signed([cancel]), ctx)).toEqual({ transaction_hash: '0xabc' });
    expect(seen.debits.map((debit) => debit.kind)).toEqual(['wallet']);
    // The same limits: one paid attempt per signed nonce.
    expect(await outcome(sponsorWalletManagement(signed([cancel]), ctx))).toBe('409 FUNDING_ALREADY_DEBITED');
  }
});

test('only a single, well formed call on the account itself passes, and only to a listed target', async () => {
  const { ctx, seen } = context();
  const propose = proposeUpgradeCall(account, target);
  const raw = (entrypoint: string, calldata: string[]): Call => ({ contractAddress: account, entrypoint, calldata });
  for (const calls of [
    [propose, revokeAllSessionsCall(account)],
    [revokeAllSessionsCall(account), cancelUpgradeCall(account, opId)],
    [propose, propose],
    [proposeUpgradeCall('0x321', target)],
    [raw('propose_upgrade', [target])],
    [raw('propose_upgrade', [target, '0x1'])],
    [raw('propose_upgrade', [target, '0x0', '0x1'])],
    [raw('propose_upgrade', ['0x0', '0x0'])],
    [raw('cancel_upgrade', [])],
    [raw('cancel_upgrade', ['0x0'])],
    [sdkExecuteUpgradeCall(account, opId, target)],
    [raw('migrate_account', ['0x0'])],
    [raw('upgrade', [target])],
  ])
    await refused(sponsorWalletManagement(signed(calls), ctx), '400 WALLET_CALL_NOT_ALLOWED', seen);
  const elsewhere = signed([proposeUpgradeCall(account, '0x457')]);
  await refused(sponsorWalletManagement(elsewhere, ctx), '400 UPGRADE_CLASS_NOT_ALLOWED', seen);
  await refused(sponsorUpgradeExecution(execution({ newClass: '0x457' }), ctx), '400 UPGRADE_CLASS_NOT_ALLOWED', seen);
  for (const body of [{ opId: '0x0' }, { opId: 'id' }, { newClass: '0x0' }, { data: 'x' as never }, { data: ['7'] }])
    await refused(sponsorUpgradeExecution(execution(body), ctx), '400 UPGRADE_BAD_REQUEST', seen);
  const long = execution({ data: Array(501).fill('0x1') });
  await refused(sponsorUpgradeExecution(long, ctx), '400 UPGRADE_BAD_REQUEST', seen);
  await refused(sponsorUpgradeExecution(execution({ account: '0x0' }), ctx), '400 BAD_ACCOUNT', seen);
  expect(seen.rpc).toBe(0);
});

test('an account of another origin and a move that is not listed are refused, on both routes', async () => {
  const cases: [(c: ReturnType<typeof context>) => void, string][] = [
    [({ chain }) => (chain.identity = '0x78'), '400 WRONG_CLASS'],
    [({ ctx }) => (ctx.knownClassHashes = [target, running]), '400 WRONG_CLASS'],
    [({ chain }) => (chain.classNow = '0x111'), '400 WRONG_CLASS'],
    [({ chain }) => (chain.listReadyAt = 0), '400 UPGRADE_NOT_LISTED'],
    [({ chain }) => (chain.identity = 'nonsense'), '503 UPGRADE_STATE_UNREADABLE'],
  ];
  for (const [change, code] of cases) {
    const made = context();
    change(made);
    await refused(sponsorWalletManagement(signed([proposeUpgradeCall(account, target)]), made.ctx), code, made.seen);
    await refused(sponsorUpgradeExecution(execution(), made.ctx), code, made.seen);
  }
});

test('a ready upgrade is executed by the relayer itself, with the call the SDK builds', async () => {
  const { ctx, seen } = context();
  // An external paymaster only sends outside executions: it is not asked.
  const external = async () => {
    throw new Error('NOT_FOR_THE_PAYMASTER');
  };
  ctx.paymaster = { prepare: () => ({}) as never, execute: external };
  expect(await sponsorUpgradeExecution(execution({ data: ['0x1', '0x2'] }), ctx)).toEqual({
    transaction_hash: '0xabc',
  });
  const call = sdkExecuteUpgradeCall(account, opId, target, ['0x1', '0x2']);
  expect(seen.sent).toEqual([call]);
  expect(executeUpgradeCall(account, opId, target, ['0x1', '0x2'])).toEqual(call);
  expect(seen.debits[0]).toMatchObject({ kind: 'wallet', account, external: false });
});

test('an upgrade that is not pending or not ready is not executed', async () => {
  const cases: [Partial<ReturnType<typeof context>['chain']['op']>, string][] = [
    [{ kind: 'ADD_GUARDIAN' }, '409 UPGRADE_NOT_PENDING'],
    [{ executed: true }, '409 UPGRADE_NOT_PENDING'],
    [{ cancelled: true }, '409 UPGRADE_NOT_PENDING'],
    [{ expiresAt: now - 1 }, '409 UPGRADE_NOT_PENDING'],
    [{ validAfter: now + 1 }, '409 UPGRADE_NOT_READY'],
  ];
  for (const [op, code] of cases) {
    const { ctx, chain, seen } = context();
    Object.assign(chain.op, op);
    await refused(sponsorUpgradeExecution(execution(), ctx), code, seen);
  }
  const { ctx, chain, seen } = context();
  chain.listReadyAt = now + 1;
  await refused(sponsorUpgradeExecution(execution(), ctx), '409 UPGRADE_NOT_READY', seen);
});

test('one execution of a proposal is paid per clock hour, and what the account refuses is not paid', async () => {
  const { ctx, seen } = context();
  const estimate = ctx.relayer.estimateInvokeFee;
  const revert = { code: 41, message: 'node', data: { execution_error: "0x4f ('Ops: owners changed')" } };
  ctx.relayer.estimateInvokeFee = async () => {
    throw new RpcError(revert as never, 'starknet_estimateFee' as never, {} as never);
  };
  expect(await outcome(sponsorUpgradeExecution(execution(), ctx))).toBe('400 REVERTED: Ops: owners changed');
  revert.data.execution_error = "0x55 ('Upgrade: state lost')";
  expect(await outcome(sponsorUpgradeExecution(execution(), ctx))).toBe('400 REVERTED: Upgrade: state lost');
  expect(seen.debits).toHaveLength(0);
  ctx.relayer.estimateInvokeFee = estimate;
  expect(await outcome(sponsorUpgradeExecution(execution(), ctx))).toBe('ok');
  // Another spelling of the same proposal is the same attempt.
  expect(await outcome(sponsorUpgradeExecution(execution({ opId: '0x005' }), ctx))).toBe('409 FUNDING_ALREADY_DEBITED');
  expect(seen.sent).toHaveLength(1);
  const { ctx: later, chain } = context();
  chain.op.expiresAt = now + 2 * UPGRADE_ATTEMPT_SECONDS;
  const next = { ...later, funding: ctx.funding, now: () => now + UPGRADE_ATTEMPT_SECONDS };
  expect(await outcome(sponsorUpgradeExecution(execution(), next))).toBe('ok');
});

test('an execution needs durable funding, and a refused relayer nonce gives its debit back', async () => {
  const { ctx, seen } = context();
  await refused(
    sponsorUpgradeExecution(execution(), { ...ctx, funding: undefined }),
    '503 DURABLE_FUNDING_REQUIRED',
    seen,
  );
  const send = ctx.relayer.execute;
  ctx.relayer.execute = async () => {
    throw new RpcError({ code: 52, message: 'nonce' } as never, 'starknet_addInvokeTransaction' as never, {} as never);
  };
  const previous = setLogSink(() => {});
  try {
    expect(await outcome(sponsorUpgradeExecution(execution(), ctx))).toBe('503 RELAYER_BUSY');
  } finally {
    setLogSink(previous);
  }
  expect(seen.released).toBe(1);
  ctx.relayer.execute = send;
  expect(await outcome(sponsorUpgradeExecution(execution(), ctx))).toBe('ok');
});
