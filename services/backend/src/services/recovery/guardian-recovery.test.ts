import { expect, test } from 'bun:test';
import { RpcError, hash, type Account } from 'starknet';
import { shortStringFelt } from '../../short-string';
import { OWNER_KINDS } from '../../../../../sdk/src/signers';
import { HttpError } from '../../http';
import { MemoryFunding, disabledFundingPolicy, type FundingDebit, type GuardianRelayAttempt } from '../sponsor/funding';
import { parseGuardianRecovery, sponsorGuardianRecovery, type GuardianRecoveryContext, type GuardianRecoveryRequest } from './guardian-recovery';
import { signedTransactionHash, withRelayerLock } from './transaction';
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
  };
  return { funding, debits, attempts };
}

function context() {
  const { funding, debits } = memoryFunding();
  const seen = { rpc: 0, estimated: 0, sent: [] as string[], debits, calls: [] as string[], signed: 0 };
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
      getSignedTransaction: (async () => ({ ...fixture.transaction, nonce: '0x' + (0x1000 + seen.signed++).toString(16) })) as any,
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
  await expect(sponsorGuardianRecovery(initiate(), { ...ctx, chainId: '0x534e5f4d41494e' })).rejects.toThrow('WALLET_CHAIN_MISMATCH');
  await expect(sponsorGuardianRecovery(initiate(), { ...ctx, relayer: { ...ctx.relayer, estimateInvokeFee: async () => ({ overall_fee: 3n } as any) } })).rejects.toThrow();
  expect(seen.debits).toHaveLength(0); expect(seen.sent).toHaveLength(0);
  expect(shortStringFelt('kamui.guardian.v1')).toMatch(/^0x/);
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
