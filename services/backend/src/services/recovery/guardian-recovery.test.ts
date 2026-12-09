import { expect, test } from 'bun:test';
import { shortStringFelt } from '../../short-string';
import { OWNER_KINDS } from '../../../../../sdk/src/signers';
import { parseGuardianRecovery, sponsorGuardianRecovery, type GuardianRecoveryRequest } from './guardian-recovery';
import type { WalletSponsorContext } from './wallet-sponsor';

const now = 1_800_000_000, chainId = '0x534e5f5345504f4c4941' as const, account = '0x123', classHash = '0x456';
const bounds = { l1_gas: { max_amount: 1n, max_price_per_unit: 1n }, l2_gas: { max_amount: 1n, max_price_per_unit: 1n }, l1_data_gas: { max_amount: 1n, max_price_per_unit: 1n } };
const initiate = (over: Partial<GuardianRecoveryRequest> = {}): GuardianRecoveryRequest => ({
  account, action: 'initiate', newKind: OWNER_KINDS.STARK, newPubkey: ['0xabc'], expiresAt: now + 3600,
  approvals: [{ guardianId: 0, signature: ['0x1', '0x2'] }, { guardianId: 1, signature: Array(40).fill('0x7') }],
  ...over,
});

function context() {
  const seen = { rpc: 0, estimated: 0, sent: 0, debits: [] as { kind: string; id: string }[], calls: [] as string[] };
  const ctx: WalletSponsorContext = {
    classHash, chainId, now: () => now,
    provider: {
      getChainId: async () => { seen.rpc++; return chainId; },
      getClassHashAt: async () => { seen.rpc++; return classHash; },
      callContract: async (call) => { seen.rpc++; seen.calls.push(call.entrypoint); return ['0x5']; },
    },
    relayer: {
      estimateInvokeFee: async () => { seen.estimated++; return { overall_fee: 3n, resourceBounds: bounds } as any; },
      execute: async () => { seen.sent++; return { transaction_hash: '0xabc' }; },
    },
    funding: { debit: async (d: any) => { seen.debits.push({ kind: d.kind, id: d.id }); } } as any,
  };
  return { ctx, seen };
}

test('initiation, finalization and clearing build the account calls and pay once per account, action and recovery nonce', async () => {
  const parsed = parseGuardianRecovery(initiate(), now);
  expect(parsed.call.entrypoint).toBe('initiate_guardian_recovery');
  expect(parsed.call.calldata).toEqual([OWNER_KINDS.STARK, '0x1', '0xabc', '0x' + (now + 3600).toString(16), '0x2', '0x0', '0x2', '0x1', '0x2', '0x1', '0x28', ...Array(40).fill('0x7')]);
  expect(parseGuardianRecovery({ account, action: 'finalize', newKind: OWNER_KINDS.STARK, newPubkey: ['0xabc'] }, now).call.calldata).toEqual([OWNER_KINDS.STARK, '0x1', '0xabc']);
  expect(parseGuardianRecovery({ account, action: 'clear' }, now).call).toEqual({ contractAddress: account, entrypoint: 'clear_expired_guardian_recovery', calldata: [] });

  const { ctx, seen } = context();
  expect(await sponsorGuardianRecovery(initiate(), ctx)).toEqual({ transaction_hash: '0xabc' });
  expect(seen.calls).toEqual(['get_recovery_nonce']);
  expect(seen.estimated).toBe(1); expect(seen.sent).toBe(1); expect(seen.debits).toHaveLength(1);
  expect(seen.debits[0]!.kind).toBe('recovery');
  // The same step again debits under the same id (the ledger keeps one attempt); another action gets another id.
  await sponsorGuardianRecovery(initiate(), ctx);
  expect(seen.debits[1]!.id).toBe(seen.debits[0]!.id);
  await sponsorGuardianRecovery({ account, action: 'finalize', newKind: OWNER_KINDS.STARK, newPubkey: ['0xabc'] }, ctx);
  expect(seen.debits[2]!.id).not.toBe(seen.debits[0]!.id);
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
  await expect(sponsorGuardianRecovery(initiate(), { ...ctx, provider: { ...ctx.provider, getClassHashAt: async () => '0x999' } })).rejects.toThrow('WRONG_CLASS');
  await expect(sponsorGuardianRecovery(initiate(), { ...ctx, chainId: '0x534e5f4d41494e' })).rejects.toThrow('WALLET_CHAIN_MISMATCH');
  await expect(sponsorGuardianRecovery(initiate(), { ...ctx, relayer: { ...ctx.relayer, estimateInvokeFee: async () => ({ overall_fee: 3n } as any) } })).rejects.toThrow();
  expect(seen.debits).toHaveLength(0); expect(seen.sent).toBe(0);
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

test('the API image needs nothing outside services/backend: no source file imports past it', async () => {
  // services/api/Dockerfile copies only this package; tests may reach the SDK, the server may not.
  const glob = new Bun.Glob('**/*.ts');
  const offenders: string[] = [];
  for await (const file of glob.scan({ cwd: `${import.meta.dir}/../..` })) {
    if (file.endsWith('.test.ts') || file.startsWith('scripts/')) continue;
    const text = await Bun.file(`${import.meta.dir}/../../${file}`).text();
    for (const [, spec] of text.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
      const depth = file.split('/').length - 1; // directories below src/
      const ups = spec!.split('/').filter((part) => part === '..').length;
      if (ups > depth + 1) offenders.push(`${file}: ${spec}`);
    }
  }
  expect(offenders).toEqual([]);
});
