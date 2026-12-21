import { expect, test } from 'bun:test';
import { RpcError, hash, type Account } from 'starknet';
import { shortStringFelt } from '../../short-string';
import { OWNER_KINDS } from '../../../../../sdk/src/signers';
import { HttpError } from '../../http';
import { setLogSink } from '../../log';
import { MemoryFunding, disabledFundingPolicy, type FundingDebit, type GuardianRelayAttempt } from '../sponsor/funding';
import { parseGuardianRecovery, sponsorGuardianRecovery, type GuardianRecoveryContext, type GuardianRecoveryRequest } from './guardian-recovery';
import { forgetRelayerNonce, signedTransactionHash, withRelayerLock } from './transaction';
import { sponsorOutsideExecution } from './sponsor';
import { outsideExecutionCall } from '../../../../../sdk/src/outside';
import fixture from './fixtures/invoke-v3.json';

const now = 1_800_000_000, chainId = fixture.chainId, account = '0x123', classHash = '0x456';
const bounds = { l1_gas: { max_amount: 1n, max_price_per_unit: 1n }, l2_gas: { max_amount: 1n, max_price_per_unit: 1n }, l1_data_gas: { max_amount: 1n, max_price_per_unit: 1n } };
const initiate = (over: Partial<GuardianRecoveryRequest> = {}): GuardianRecoveryRequest => ({
  account, action: 'initiate', newKind: OWNER_KINDS.STARK, newPubkey: ['0xabc'], expiresAt: now + 3600,
  approvals: [{ guardianId: 0, signature: ['0x1', '0x2'] }, { guardianId: 1, signature: Array(40).fill('0x7') }],
  ...over,
});
type Receipt = { finality_status: string; execution_status: string } | null;

/** The ledger's guardian attempt rules, in memory; funding.test.ts runs the same flow on PostgreSQL. */
function memoryFunding() {
  const debits: { kind: string; id: string; maxFee: bigint }[] = [];
  const attempts = new Map<string, GuardianRelayAttempt[]>();
  const funding = {
    authorizeApp() {},
    async debit() { throw new Error('guardian relays debit with their attempt'); },
    async lastGuardianRelayAttempt(base: string) { return attempts.get(BigInt(base).toString())?.at(-1) ?? null; },
    async debitGuardianRelayAttempt(debit: FundingDebit, attempt: GuardianRelayAttempt) {
      const list = attempts.get(BigInt(attempt.base).toString()) ?? [];
      if (attempt.attempt !== list.length || debits.some((d) => BigInt(d.id) === BigInt(debit.id!))) throw new HttpError(409, 'FUNDING_ALREADY_DEBITED');
      debits.push({ kind: debit.kind, id: debit.id!, maxFee: debit.maxFee });
      attempts.set(BigInt(attempt.base).toString(), [...list, attempt]);
    },
    async forgetGuardianRelayAttempt(attempt: GuardianRelayAttempt, debitId: string) {
      const list = attempts.get(BigInt(attempt.base).toString()) ?? [];
      if (list.at(-1)?.attempt !== attempt.attempt) return;
      attempts.set(BigInt(attempt.base).toString(), list.slice(0, -1));
      const index = debits.findIndex((d) => BigInt(d.id) === BigInt(debitId));
      if (index >= 0) debits.splice(index, 1);
    },
  };
  return { funding, debits, attempts };
}

function context() {
  const { funding, debits } = memoryFunding();
  const seen = { rpc: 0, estimated: 0, sent: [] as string[], debits, calls: [] as string[], signed: 0, signedNonces: [] as (bigint | undefined)[] };
  const chain = { receipts: new Map<string, Receipt>(), timestamp: now, nonce: '0x5' };
  const ctx: GuardianRecoveryContext = {
    classHash, chainId, now: () => now,
    provider: {
      getChainId: async () => { seen.rpc++; return chainId as any; },
      getClassHashAt: async () => { seen.rpc++; return classHash; },
      callContract: async (call) => { seen.rpc++; seen.calls.push(call.entrypoint); return [chain.nonce]; },
      getTransactionReceipt: (async (hash: string) => {
        const receipt = chain.receipts.get(BigInt(hash).toString());
        if (!receipt) throw new RpcError({ code: 29, message: 'Transaction hash not found' } as any, 'starknet_getTransactionReceipt', {});
        return receipt;
      }) as any,
      getBlock: (async () => ({ timestamp: chain.timestamp })) as any,
      invokeSignedTx: (async (tx: any) => { const h = signedTransactionHash(tx, chainId); seen.sent.push(h); return { transaction_hash: h }; }) as any,
    },
    relayer: {
      estimateInvokeFee: async () => { seen.estimated++; return { overall_fee: 3n, resourceBounds: bounds } as any; },
      // Each signature is another transaction: the relayer's nonce moves.
      getSignedTransaction: (async (_call: unknown, details: { nonce?: bigint }) => { seen.signedNonces.push(details.nonce); return { ...fixture.transaction, nonce: '0x' + (0x1000 + seen.signed++).toString(16) }; }) as any,
    },
    funding: funding as any,
  };
  return { ctx, seen, chain };
}

test('a restore blocked while waiting for the relayer lock stops guardian work before RPC', async () => {
  const { ctx, seen } = context();
  let blocked = false;
  ctx.assertPaidAvailable = async () => {
    if (blocked) throw new HttpError(503, 'RESTORE_RECONCILIATION_REQUIRED');
  };
  await ctx.assertPaidAvailable();
  let pending!: Promise<unknown>;
  await withRelayerLock(ctx.relayer as Account, async () => {
    pending = sponsorGuardianRecovery({ account, action: 'clear' }, ctx);
    blocked = true;
  });
  await expect(pending).rejects.toThrow('RESTORE_RECONCILIATION_REQUIRED');
  expect(seen.rpc).toBe(0);
  expect(seen.signed).toBe(0);
  expect(seen.debits).toHaveLength(0);
  expect(seen.sent).toHaveLength(0);
});

test('a restore blocked during guardian signing records no attempt and sends nothing', async () => {
  const requests: GuardianRecoveryRequest[] = [
    { account, action: 'finalize', newKind: OWNER_KINDS.STARK, newPubkey: ['0xabc'] },
    { account, action: 'clear' },
  ];
  for (const request of requests) {
    const { ctx, seen } = context();
    ctx.assertPaidAvailable = async () => {
      if (seen.signed) throw new HttpError(503, 'RESTORE_RECONCILIATION_REQUIRED');
    };
    await expect(sponsorGuardianRecovery(request, ctx)).rejects.toThrow('RESTORE_RECONCILIATION_REQUIRED');
    expect(seen.signed).toBe(1);
    expect(seen.debits).toHaveLength(0);
    expect(seen.sent).toHaveLength(0);
  }
});

test('initiation, finalization and clearing build the account calls and pay one attempt per account, action and recovery nonce', async () => {
  const parsed = parseGuardianRecovery(initiate(), now);
  expect(parsed.call.entrypoint).toBe('initiate_guardian_recovery');
  expect(parsed.call.calldata).toEqual([OWNER_KINDS.STARK, '0x1', '0xabc', '0x' + (now + 3600).toString(16), '0x2', '0x0', '0x2', '0x1', '0x2', '0x1', '0x28', ...Array(40).fill('0x7')]);
  expect(parseGuardianRecovery({ account, action: 'finalize', newKind: OWNER_KINDS.STARK, newPubkey: ['0xabc'] }, now).call.calldata).toEqual([OWNER_KINDS.STARK, '0x1', '0xabc']);
  expect(parseGuardianRecovery({ account, action: 'clear' }, now).call).toEqual({ contractAddress: account, entrypoint: 'clear_expired_guardian_recovery', calldata: [] });

  const { ctx, seen } = context();
  const first = await sponsorGuardianRecovery(initiate(), ctx);
  expect(first.transaction_hash).toBe(seen.sent[0]!);
  expect(seen.calls).toEqual(['get_recovery_nonce']);
  expect(seen.estimated).toBe(1); expect(seen.sent).toHaveLength(1); expect(seen.debits).toHaveLength(1);
  expect(seen.debits[0]!.kind).toBe('recovery');
  // The id of a first attempt is the one debits had before attempts were numbered.
  expect(BigInt(seen.debits[0]!.id)).toBe(BigInt(hash.computePoseidonHashOnElements([shortStringFelt('kamui.guardian.v1'), chainId, account, shortStringFelt('initiate'), '0x5'])));
  // The same step again, while the first attempt is not known to have failed: refused, nothing paid.
  await expect(sponsorGuardianRecovery(initiate(), ctx)).rejects.toThrow('GUARDIAN_RELAY_PENDING');
  expect(seen.debits).toHaveLength(1); expect(seen.sent).toHaveLength(1);
  // Another action is another step.
  await sponsorGuardianRecovery({ account, action: 'finalize', newKind: OWNER_KINDS.STARK, newPubkey: ['0xabc'] }, ctx);
  expect(seen.debits[1]!.id).not.toBe(seen.debits[0]!.id);
});

test('an initiation that reverted on chain, or whose approvals expired unseen, gets another separately debited attempt; nothing else does', async () => {
  const { ctx, seen, chain } = context();
  const first = (await sponsorGuardianRecovery(initiate(), ctx)).transaction_hash;
  // Included but not accepted yet, or accepted and succeeded: still paid, no second attempt.
  chain.receipts.set(BigInt(first).toString(), { finality_status: 'PRE_CONFIRMED', execution_status: 'REVERTED' });
  await expect(sponsorGuardianRecovery(initiate({ expiresAt: now + 1800 }), ctx)).rejects.toThrow('GUARDIAN_RELAY_PENDING');
  chain.receipts.set(BigInt(first).toString(), { finality_status: 'ACCEPTED_ON_L2', execution_status: 'SUCCEEDED' });
  await expect(sponsorGuardianRecovery(initiate({ expiresAt: now + 1800 }), ctx)).rejects.toThrow('GUARDIAN_RELAY_PENDING');
  expect(seen.debits).toHaveLength(1);

  // Accepted and reverted (the approvals expired before inclusion): the recovery nonce did not
  // move, and fresh approvals are paid for again under another id.
  chain.receipts.set(BigInt(first).toString(), { finality_status: 'ACCEPTED_ON_L2', execution_status: 'REVERTED' });
  const second = (await sponsorGuardianRecovery(initiate({ expiresAt: now + 1800 }), ctx)).transaction_hash;
  expect(second).not.toBe(first);
  expect(seen.debits).toHaveLength(2);
  expect(seen.debits[1]!.id).not.toBe(seen.debits[0]!.id);

  // The second answer was lost and the chain never saw it: before its approvals expire it may
  // still land, so no third attempt; once the latest block is at or past the expiry it cannot.
  await expect(sponsorGuardianRecovery(initiate(), ctx)).rejects.toThrow('GUARDIAN_RELAY_PENDING');
  chain.timestamp = now + 1799;
  await expect(sponsorGuardianRecovery(initiate(), ctx)).rejects.toThrow('GUARDIAN_RELAY_PENDING');
  chain.timestamp = now + 1800;
  const later = { ...ctx, now: () => now + 1800 };
  await sponsorGuardianRecovery(initiate({ expiresAt: now + 5400 }), later);
  expect(seen.debits).toHaveLength(3);
  expect(new Set(seen.debits.map((d) => BigInt(d.id))).size).toBe(3);
});

test('a finalization the chain never saw waits for the operator: it has no expiry to prove it cannot land', async () => {
  const { ctx, seen, chain } = context();
  const finalize: GuardianRecoveryRequest = { account, action: 'finalize', newKind: OWNER_KINDS.STARK, newPubkey: ['0xabc'] };
  const first = (await sponsorGuardianRecovery(finalize, ctx)).transaction_hash;
  chain.timestamp = now + 10 * 86_400;
  await expect(sponsorGuardianRecovery(finalize, ctx)).rejects.toThrow('GUARDIAN_RELAY_PENDING');
  // A reverted one is retried like an initiation.
  chain.receipts.set(BigInt(first).toString(), { finality_status: 'ACCEPTED_ON_L1', execution_status: 'REVERTED' });
  await sponsorGuardianRecovery(finalize, ctx);
  expect(seen.debits).toHaveLength(2);
});

test('an unreadable receipt is not a failure: nothing is paid', async () => {
  const { ctx, seen } = context();
  await sponsorGuardianRecovery(initiate(), ctx);
  const flaky = { ...ctx, provider: { ...ctx.provider, getTransactionReceipt: (async () => { throw new Error('socket hang up'); }) as any } };
  await expect(sponsorGuardianRecovery(initiate(), flaky)).rejects.toThrow('GUARDIAN_STATE_UNREADABLE');
  expect(seen.debits).toHaveLength(1); expect(seen.sent).toHaveLength(1);
});

test('shapes are refused before any RPC: action, kind, key, expiry, approvals', async () => {
  const bad: GuardianRecoveryRequest[] = [
    { ...initiate(), action: 'veto' as any },
    initiate({ newKind: '0x0' }), initiate({ newKind: undefined }), initiate({ newPubkey: [] }), initiate({ newPubkey: Array(9).fill('0x1') }), initiate({ newPubkey: ['0x0'] }), initiate({ newPubkey: ['zz'] as any }),
    initiate({ expiresAt: now }), initiate({ expiresAt: now + 86_401 }), initiate({ expiresAt: 1.5 }), initiate({ expiresAt: undefined }),
    initiate({ approvals: [] }), initiate({ approvals: Array(9).fill({ guardianId: 0, signature: ['0x1'] }) }), initiate({ approvals: [{ guardianId: 0, signature: ['0x1'] }, { guardianId: 0, signature: ['0x2'] }] }),
    initiate({ approvals: [{ guardianId: 8, signature: ['0x1'] }] }), initiate({ approvals: [{ guardianId: 0, signature: [] }] }), initiate({ approvals: [{ guardianId: 0, signature: Array(129).fill('0x1') }] }), initiate({ approvals: [{ guardianId: 0, signature: ['nope'] }] }),
    { account, action: 'finalize', newKind: OWNER_KINDS.STARK } as any,
  ];
  const { ctx, seen } = context();
  for (const body of bad) await expect(sponsorGuardianRecovery(body, ctx)).rejects.toThrow('GUARDIAN_BAD_REQUEST');
  await expect(sponsorGuardianRecovery({ ...initiate(), account: '0x0' }, ctx)).rejects.toThrow('BAD_ACCOUNT');
  await expect(sponsorGuardianRecovery({ ...initiate(), account: '0x' + (1n << 251n).toString(16) }, ctx)).rejects.toThrow('BAD_ACCOUNT');
  expect(seen.rpc).toBe(0); expect(seen.debits).toHaveLength(0);
});

test('durable funding, the right chain and class, and a passing estimate are required; nothing is paid otherwise', async () => {
  const { ctx, seen } = context();
  await expect(sponsorGuardianRecovery(initiate(), { ...ctx, funding: undefined })).rejects.toThrow('DURABLE_FUNDING_REQUIRED');
  await expect(sponsorGuardianRecovery(initiate(), { ...ctx, funding: new MemoryFunding(disabledFundingPolicy()) })).rejects.toThrow('DURABLE_FUNDING_REQUIRED');
  await expect(sponsorGuardianRecovery(initiate(), { ...ctx, provider: { ...ctx.provider, getClassHashAt: async () => '0x999' } })).rejects.toThrow('WRONG_CLASS');
  // A legacy class passes the class check; the rest of this context then refuses it at the estimate.
  await expect(sponsorGuardianRecovery(initiate(), { ...ctx, knownClassHashes: [classHash, '0x999'], provider: { ...ctx.provider, getClassHashAt: async () => '0x999' }, relayer: { ...ctx.relayer, estimateInvokeFee: async () => ({ overall_fee: 3n } as any) } })).rejects.toThrow('SIGNED_FEE_BOUNDS_REQUIRED');
  await expect(sponsorGuardianRecovery(initiate(), { ...ctx, chainId: '0x534e5f4d41494e' })).rejects.toThrow('WALLET_CHAIN_MISMATCH');
  await expect(sponsorGuardianRecovery(initiate(), { ...ctx, relayer: { ...ctx.relayer, estimateInvokeFee: async () => ({ overall_fee: 3n } as any) } })).rejects.toThrow();
  expect(seen.debits).toHaveLength(0); expect(seen.sent).toHaveLength(0);
  expect(shortStringFelt('kamui.guardian.v1')).toMatch(/^0x/);
});

/** The node's answer to an estimate or a send, by Starknet JSON-RPC error code. */
const rpc = (code: number, data?: unknown) => new RpcError({ code, message: 'node', ...(data === undefined ? {} : { data }) } as any, 'starknet_estimateFee', {});
const CONTRACT_ERROR = 40, EXECUTION_ERROR = 41, NONCE_REFUSED = 52, INSUFFICIENT_RESOURCES = 53, UNFUNDED = 54, VALIDATION_FAILED = 55, DUPLICATE = 59, UNEXPECTED = 63;
const status = (p: Promise<unknown>) => p.then(() => 'ok', (e: HttpError) => `${e.status} ${e.message}`);
async function logged<T>(work: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const previous = setLogSink((line) => lines.push(line));
  try { return { result: await work(), lines }; } finally { setLogSink(previous); }
}

test('the estimate distinguishes guardian reverts, relayer failures, and node failures before debit', async () => {
  const { ctx, seen } = context();
  const estimating = (error: unknown) => ({ ...ctx, relayer: { ...ctx.relayer, estimateInvokeFee: async () => { seen.estimated++; throw error; } } });
  const reverts = [
    rpc(CONTRACT_ERROR, { revert_error: "Guardians: not ready" }),
    rpc(EXECUTION_ERROR, { execution_error: "Transaction execution error: 0xdead ('Guardians: threshold not met')" }),
    rpc(EXECUTION_ERROR),
  ];
  for (const error of reverts) expect(await status(sponsorGuardianRecovery(initiate(), estimating(error)))).toBe('400 GUARDIAN_REFUSED');
  // The relayer's own trouble is not the account's refusal: the keychain must not tell the user
  // the guardians refused, nor that the node failed.
  const busy = await sponsorGuardianRecovery(initiate(), estimating(rpc(NONCE_REFUSED))).catch((e: HttpError) => e);
  expect(busy).toMatchObject({ status: 503, message: 'RELAYER_BUSY', retryAfterSeconds: 1 });
  const { result: unfunded, lines } = await logged(async () => [await status(sponsorGuardianRecovery(initiate(), estimating(rpc(UNFUNDED)))), await status(sponsorGuardianRecovery(initiate(), estimating(rpc(INSUFFICIENT_RESOURCES))))]);
  expect(unfunded).toEqual(['503 RELAYER_UNFUNDED', '503 RELAYER_UNFUNDED']);
  expect(lines.filter((l) => l.includes('relayer_unfunded')).map((l) => JSON.parse(l))).toMatchObject([{ level: 'error', event: 'relayer_unfunded', kind: 'recovery', rpc_code: 54 }, { kind: 'recovery', rpc_code: 53 }]);
  // Anything else is the node's failure, answered RPC_ERROR by the route wrapper.
  for (const error of [rpc(DUPLICATE), rpc(UNEXPECTED), rpc(29), new Error('socket hang up')]) await expect(sponsorGuardianRecovery(initiate(), estimating(error))).rejects.toBe(error);
  expect(await status(sponsorGuardianRecovery(initiate(), estimating(rpc(VALIDATION_FAILED))))).toBe('503 RELAYER_VALIDATION_FAILED');
  expect(seen.estimated).toBe(reverts.length + 4 + 4);
  expect(seen.debits).toHaveLength(0); expect(seen.sent).toHaveLength(0); expect(seen.signed).toBe(0);
});

test('a send the gateway refused at admission is forgotten and can be sent again at once', async () => {
  const answers: [RpcError, string][] = [
    [rpc(VALIDATION_FAILED, "('Guardians: approval expired')"), '503 RELAYER_VALIDATION_FAILED'],
    [rpc(NONCE_REFUSED), '503 RELAYER_BUSY'],
    [rpc(UNFUNDED), '503 RELAYER_UNFUNDED'],
  ];
  for (const [error, expected] of answers) {
    // Finalization carries no expiry: before, a refused send locked it until an operator stepped in.
    const { ctx, seen } = context();
    const finalize: GuardianRecoveryRequest = { account, action: 'finalize', newKind: OWNER_KINDS.STARK, newPubkey: ['0xabc'] };
    const sending = { ...ctx, provider: { ...ctx.provider, invokeSignedTx: (async () => { throw error; }) as any } };
    const { result } = await logged(() => status(sponsorGuardianRecovery(finalize, sending)));
    expect(result).toBe(expected);
    expect(seen.debits).toHaveLength(0);
    await sponsorGuardianRecovery(finalize, ctx);
    expect(seen.debits).toHaveLength(1); expect(seen.sent).toHaveLength(1);
  }
});

test('any other refused send answers the same codes but stays paid and pending: the step is judged by its receipt alone', async () => {
  const answers: [RpcError, string][] = [
    [rpc(CONTRACT_ERROR), '400 GUARDIAN_REFUSED'],
    [rpc(EXECUTION_ERROR), '400 GUARDIAN_REFUSED'],
  ];
  let expiresAt = now + 3600;
  for (const [error, expected] of answers) {
    // Another expiry is another initiation with its own step and attempt.
    const body = initiate({ expiresAt: expiresAt++ });
    const { ctx, seen } = context();
    const sending = { ...ctx, provider: { ...ctx.provider, invokeSignedTx: (async () => { throw error; }) as any } };
    const { result } = await logged(() => status(sponsorGuardianRecovery(body, sending)));
    expect(result).toBe(expected);
    expect(seen.debits).toHaveLength(1);
    // Nothing is released: the recorded attempt holds the step until the chain shows it failed.
    await expect(sponsorGuardianRecovery(body, ctx)).rejects.toThrow('GUARDIAN_RELAY_PENDING');
    expect(seen.debits).toHaveLength(1); expect(seen.sent).toHaveLength(0);
  }
  // A node failure at the send is rethrown (RPC_ERROR) and stays paid too: the transaction may be in the pool.
  const { ctx, seen } = context();
  const failing = rpc(UNEXPECTED);
  await expect(sponsorGuardianRecovery(initiate(), { ...ctx, provider: { ...ctx.provider, invokeSignedTx: (async () => { throw failing; }) as any } })).rejects.toBe(failing);
  expect(seen.debits).toHaveLength(1);
  await expect(sponsorGuardianRecovery(initiate(), ctx)).rejects.toThrow('GUARDIAN_RELAY_PENDING');
});

test('the backend builds the same guardian recovery calls as the SDK', async () => {
  const sdk = await import('../../../../../sdk/src/guardians');
  const local = await import('./guardian-calls');
  const account = '0x123';
  const approvals = [{ guardianId: 0, signature: ['0x1', '0x2'] }, { guardianId: 3, signature: ['0xa', '0xb', '0xc'] }];
  expect(local.initiateGuardianRecoveryCall(account, OWNER_KINDS.STARK, ['0x777'], 1_700_000_000, approvals))
    .toEqual(sdk.initiateGuardianRecoveryCall(account, OWNER_KINDS.STARK, ['0x777'], 1_700_000_000, approvals));
  expect(local.finalizeGuardianRecoveryCall(account, OWNER_KINDS.WEBAUTHN_P256, ['0x1', '0x2', '0x3']))
    .toEqual(sdk.finalizeGuardianRecoveryCall(account, OWNER_KINDS.WEBAUTHN_P256, ['0x1', '0x2', '0x3']));
  expect(local.clearExpiredGuardianRecoveryCall(account)).toEqual(sdk.clearExpiredGuardianRecoveryCall(account));
});

test('the API image needs nothing outside its copied workspace sources (services/backend, packages/shared, sdk/src)', async () => {
  // services/api/Dockerfile copies services/backend, packages/shared/src, sdk/src (and presets/ as data).
  // Relative imports escaping services/backend may only target sdk/src; shared code uses @kamui/shared/*.
  const glob = new Bun.Glob('**/*.ts');
  const offenders: string[] = [];
  for await (const file of glob.scan({ cwd: `${import.meta.dir}/../..` })) {
    if (file.endsWith('.test.ts') || file.startsWith('scripts/')) continue;
    const text = await Bun.file(`${import.meta.dir}/../../${file}`).text();
    for (const [, spec] of text.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
      const depth = file.split('/').length - 1; // directories below src/
      const ups = spec!.split('/').filter((part) => part === '..').length;
      if (ups > depth + 1 && !spec!.includes('/sdk/src/')) offenders.push(`${file}: ${spec}`);
    }
  }
  expect(offenders).toEqual([]);
});

test('a recovery that follows a sponsored send on the same relayer takes the next nonce, not the chain\'s', async () => {
  const { ctx, seen } = context();
  // One relayer object for every route. The chain still answers 7 while the sponsored send sits in the pool.
  const relayer = ctx.relayer as any;
  relayer.getNonce = async () => 7n;
  const sent: any[] = [];
  relayer.execute = async (_call: unknown, details: unknown) => { sent.push(details); return { transaction_hash: '0xabc' }; };
  const wide = { txPerPeriod: 1000, periodSeconds: 3600, perAccountPerPeriod: 1000, maxFeePerTx: 10n ** 18n, maxFeePerPeriod: 10n ** 21n, perAccountMaxFeePerPeriod: 10n ** 21n };
  const sponsorCtx = {
    classHash, relayer, chainId: fixture.chainId,
    provider: { getClassHashAt: async () => classHash, callContract: async () => ['0x1'] },
    funding: new MemoryFunding({ global: wide, operations: { sponsor: wide, deployment: wide, recovery: wide, wallet: wide }, apps: {}, anonymous: wide, allowExternalPaymaster: false }, { now: () => now, requireCredentials: false }),
  } as any;
  const sponsored = outsideExecutionCall(account, [{ contractAddress: '0x456', entrypoint: 'transfer', calldata: ['0x789', '0x1', '0x0'] }], '0x1', { executeBefore: 2_000_000_000 }, ['0x1', '0x2', '0x3', '0x4']);
  await sponsorOutsideExecution({ account, calldata: sponsored.calldata as string[] }, null, sponsorCtx);
  expect(sent[0].nonce).toBe(7n);
  const result = await sponsorGuardianRecovery(initiate(), ctx);
  expect(result.transaction_hash).toBe(seen.sent[0]!);
  expect(seen.signedNonces).toEqual([8n]);
  // A debit refused after the reservation hands the nonce back: the next signer gets 9 again.
  const debit = ctx.funding!.debitGuardianRelayAttempt!;
  ctx.funding!.debitGuardianRelayAttempt = async () => { throw new HttpError(409, 'FUNDING_ALREADY_DEBITED'); };
  await expect(sponsorGuardianRecovery({ account, action: 'clear' }, ctx)).rejects.toThrow('FUNDING_ALREADY_DEBITED');
  ctx.funding!.debitGuardianRelayAttempt = debit;
  await sponsorGuardianRecovery({ account, action: 'clear' }, ctx);
  expect(seen.signedNonces).toEqual([8n, 9n, 9n]);
  forgetRelayerNonce(relayer);
});
