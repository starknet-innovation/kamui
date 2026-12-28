import { describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { createHash, randomUUID } from 'node:crypto';
import { FUNDING_SCHEMA_SQL, MemoryFunding, capRetryAfterSeconds, PostgresFunding, assertNoLegacySponsorBudgetsEnv, disabledFundingPolicy, parseFundingPolicy, releaseRejectedRecoveryDebit, type FundingLimit, type FundingPolicy } from './funding';
import { sponsorOutsideExecution, type SponsorContext } from '../recovery/sponsor';
import { outsideExecutionCall, ownerOutsideExecution } from '../../../../../sdk/src/outside';
import { beginExecute, callsFromWire, finishExecute, parseExecuteRequest, resultUrl } from '../../../../../sdk/src/keychain';
import { buildApp } from '../api/app';
import { MemoryLimiter } from '../../limiter';
import { journaledTransaction, signedMaxFee, signedTransactionHash } from '../recovery/transaction';
import { sponsorGuardianRecovery } from '../recovery/guardian-recovery';
import { RpcError } from 'starknet';
import { setLogSink } from '../../log';
import { HttpError } from '../../http';
import fixture from '../recovery/fixtures/invoke-v3.json';

const url = process.env.KAMUI_TEST_POSTGRES_URL;
const appKey = 'kamui_approved_test_app';
const credential = 'TEST_ONLY_SERVER_CREDENTIAL_NOT_FOR_DISK';
const credentialHash = createHash('sha256').update(credential).digest('hex');
const bound = (v: Partial<FundingLimit> = {}): FundingLimit => ({ periodSeconds: 3600, txPerPeriod: 10, perAccountPerPeriod: 10, maxFeePerTx: 100n, maxFeePerPeriod: 1000n, perAccountMaxFeePerPeriod: 1000n, ...v });
const policy = (): FundingPolicy => ({ global: bound(), operations: { sponsor: bound(), deployment: bound(), recovery: bound() }, apps: { [appKey]: { ...bound(), credentialHash } }, allowExternalPaymaster: false });
const sponsorDebit = (over: Record<string, unknown> = {}) => ({ kind: 'sponsor' as const, account: '0x1', appKey, credential, maxFee: 10n, ...over });
/** A session-signed outside execution from account 0x1 under the given SNIP-9 nonce. */
const sponsorBody = (nonce = '0x1') => ({ account: '0x1', calldata: outsideExecutionCall('0x1', [{ contractAddress: '0x456', entrypoint: 'transfer', calldata: ['0x789', '0x1', '0x0'] }], nonce, { executeBefore: 2_000_000_000 }, ['0x1', '0x2', '0x3', '0x4']).calldata as string[] });
async function withDatabase(work: (sql: SQL, other: SQL) => Promise<void>, initiallyPaused = false) {
  const schema = `kamui_funding_${randomUUID().replaceAll('-', '')}`;
  const admin = new SQL(url!);
  let sql: SQL | undefined, other: SQL | undefined;
  try {
    await admin.unsafe(`CREATE SCHEMA ${schema}`);
    sql = new SQL(url!, { max: 4, connection: { search_path: schema } });
    other = new SQL(url!, { max: 4, connection: { search_path: schema } });
    await sql.unsafe(FUNDING_SCHEMA_SQL);
    if (!initiallyPaused) await sql`UPDATE funding_control SET paused = false WHERE key = 'global'`;
    await work(sql, other);
  } finally {
    await sql?.close(); await other?.close();
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.close();
  }
}
function sponsorContext(sql: SQL, p: FundingPolicy, execute: () => Promise<{ transaction_hash: string }>): SponsorContext {
  return { funding: new PostgresFunding(sql, p), classHash: '0x99', chainId: fixture.chainId,
    provider: { getClassHashAt: async () => '0x99', callContract: async () => ['0x1'] },
    relayer: { estimateInvokeFee: async () => ({ overall_fee: 10n, resourceBounds: { l1_gas: { max_amount: 0n, max_price_per_unit: 1n }, l2_gas: { max_amount: 2n, max_price_per_unit: 5n }, l1_data_gas: { max_amount: 0n, max_price_per_unit: 1n } } }), execute },
  } as unknown as SponsorContext;
}

test('the wallet route counts as paid for only when the global and wallet bounds are all non-zero', () => {
  const open: FundingPolicy = { ...policy(), operations: { ...policy().operations, wallet: bound() } };
  expect(new MemoryFunding(policy()).hasWalletEnabled()).toBe(false);
  expect(new MemoryFunding(open).hasWalletEnabled()).toBe(true);
  expect(new PostgresFunding({} as SQL, open).hasWalletEnabled()).toBe(true);
  // A pause is not a closed budget: it is reported by the refusal itself.
  expect(new MemoryFunding(open, { paused: true }).hasWalletEnabled()).toBe(true);
  for (const field of ['txPerPeriod', 'perAccountPerPeriod', 'maxFeePerTx', 'maxFeePerPeriod', 'perAccountMaxFeePerPeriod'] as const) {
    const zero = typeof open.global[field] === 'bigint' ? 0n : 0;
    expect(new MemoryFunding({ ...open, operations: { ...open.operations, wallet: { ...open.operations.wallet!, [field]: zero } } }).hasWalletEnabled()).toBe(false);
    expect(new PostgresFunding({} as SQL, { ...open, global: { ...open.global, [field]: zero } }).hasWalletEnabled()).toBe(false);
  }
  const { wallet: _, ...withoutWallet } = open.operations;
  expect(new MemoryFunding({ ...open, operations: withoutWallet }).hasWalletEnabled()).toBe(false);
  expect(new MemoryFunding(disabledFundingPolicy()).hasWalletEnabled()).toBe(false);
});

test('funding policy is explicitly disabled by default and malformed configuration fails closed', () => {
  const off = disabledFundingPolicy();
  expect(off.global.txPerPeriod).toBe(0);
  expect(off.operations.deployment.txPerPeriod).toBe(0);
  expect(off.allowExternalPaymaster).toBe(false);
  const serialized = JSON.parse(JSON.stringify(policy(), (_, value) => typeof value === 'bigint' ? value.toString() : value));
  expect(parseFundingPolicy(serialized).global.maxFeePerPeriod).toBe(1000n);
  serialized.global.periodSeconds = Number.MAX_SAFE_INTEGER;
  expect(() => parseFundingPolicy(serialized)).toThrow('FUNDING_POLICY_INVALID');
  expect(() => parseFundingPolicy({})).toThrow('FUNDING_POLICY_INVALID');
  expect(new PostgresFunding({} as SQL, policy()).sponsorRule(null)).toBeNull();
  expect(new MemoryFunding(policy()).sponsorRule(null)).toBeNull();
  const invalid = JSON.parse(JSON.stringify(policy(), (_, value) => typeof value === 'bigint' ? value.toString() : value));
  invalid.apps[appKey].credentialHash = createHash('sha256').update('').digest('hex');
  expect(() => parseFundingPolicy(invalid)).toThrow('FUNDING_POLICY_INVALID');
  const overlong = 'x'.repeat(4097);
  const p = policy(); p.apps[appKey]!.credentialHash = createHash('sha256').update(overlong).digest('hex');
  expect(() => new PostgresFunding({} as SQL, p).authorizeApp(appKey, overlong)).toThrow('APP_AUTH_REQUIRED');
  expect(() => new MemoryFunding(p).authorizeApp(appKey, overlong)).toThrow('APP_AUTH_REQUIRED');
});

/** The refusal a debit ends in, with its status and retry-after. */
async function refusal(work: Promise<unknown>): Promise<[string, number, number | undefined]> {
  const error = await work.then(() => null, (e: unknown) => e);
  if (!(error instanceof HttpError)) throw new Error(`expected an HttpError, got ${String(error)}`);
  return [error.message, error.status, error.retryAfterSeconds];
}

describe('a spent cap says when a retry can pass', () => {
  test('the seconds until the oldest counted debit leaves the window, rounded up, within the period', () => {
    expect(capRetryAfterSeconds(1_000_000, 3600, 1_900_000)).toBe(2700);
    expect(capRetryAfterSeconds(1_000_000, 3600, 1_000_500)).toBe(3600);
    expect(capRetryAfterSeconds(1_000_000, 3600, 4_599_999)).toBe(1);
    // A clock that went back never sends more than the period, and a debit at the edge never 0.
    expect(capRetryAfterSeconds(1_000_000, 3600, 900_000)).toBe(3600);
    expect(capRetryAfterSeconds(1_000_000, 3600, 4_600_000)).toBe(1);
    // Nothing counted: one call larger than the whole cap.
    expect(capRetryAfterSeconds(null, 3600, 1_000_000)).toBe(3600);
  });

  test('MemoryFunding: FUNDING_CAP counts its own scope, ACCOUNT_FUNDING_CAP the account', async () => {
    let now = 1_000_000;
    const p = policy();
    p.apps[appKey]!.txPerPeriod = 3;
    p.apps[appKey]!.perAccountPerPeriod = 1;
    const funding = new MemoryFunding(p, { now: () => now, paused: false });
    // An older debit outside the app's scope does not count toward the app's cap.
    await funding.debit({ kind: 'deployment', account: '0x9', maxFee: 1n });
    now += 300_000;
    await funding.debit(sponsorDebit({ account: '0x1' }));
    now += 300_000;
    await funding.debit(sponsorDebit({ account: '0x2' }));
    now += 300_000;
    expect(await refusal(funding.debit(sponsorDebit({ account: '0x2' })))).toEqual(['ACCOUNT_FUNDING_CAP', 429, 3600 - 300]);
    await funding.debit(sponsorDebit({ account: '0x3' }));
    expect(await refusal(funding.debit(sponsorDebit({ account: '0x4' })))).toEqual(['FUNDING_CAP', 429, 3600 - 600]);
    now = 1_000_000 + 300_000 + 3_600_000;
    await funding.debit(sponsorDebit({ account: '0x4' }));
  });

  test('a fee cap with nothing counted sends the period', async () => {
    const p = policy();
    p.apps[appKey]!.maxFeePerPeriod = 5n;
    const funding = new MemoryFunding(p, { paused: false });
    expect(await refusal(funding.debit(sponsorDebit({ maxFee: 6n })))).toEqual(['FUNDING_CAP', 429, 3600]);
  });
});

describe('MemoryFunding mirrors PostgresFunding rules in memory', () => {
  test('enforces pause, credentials, fee/count caps, duplicate ids, external paymaster, and guardian attempts', async () => {
    let now = 1_000_000;
    const p = policy();
    p.global.txPerPeriod = 3;
    p.apps[appKey]!.perAccountPerPeriod = 2;
    p.apps[appKey]!.maxFeePerTx = 50n;
    const funding = new MemoryFunding(p, { now: () => now, paused: true });
    expect(await funding.isPaused()).toBe(true);
    await expect(funding.debit(sponsorDebit())).rejects.toThrow('SPENDING_PAUSED');
    await funding.setPaused(false);

    await expect(funding.debit(sponsorDebit({ credential: 'wrong' }))).rejects.toThrow('APP_AUTH_REQUIRED');
    await expect(funding.debit(sponsorDebit({ external: true }))).rejects.toThrow('EXTERNAL_SPENDING_CONTROLS_REQUIRED');
    const lines: string[] = [];
    const previous = setLogSink(line => lines.push(line));
    try {
      await expect(funding.debit(sponsorDebit({ maxFee: 51n }))).rejects.toThrow('FUNDING_FEE_CEILING');
    } finally { setLogSink(previous); }
    const ceilingLog = lines.map(l => JSON.parse(l)).find(e => e.event === 'funding_fee_ceiling');
    expect(ceilingLog).toMatchObject({ level: 'warn', event: 'funding_fee_ceiling', kind: 'sponsor', scope: 'app', max_fee_fri: '51', max_fee_per_tx_fri: '50' });

    await funding.debit(sponsorDebit({ id: '0x10', maxFee: 10n }));
    await expect(funding.debit(sponsorDebit({ id: '0x10', maxFee: 10n }))).rejects.toThrow('FUNDING_ALREADY_DEBITED');
    await funding.debit(sponsorDebit({ id: '0x11', maxFee: 10n }));
    await expect(funding.debit(sponsorDebit({ id: '0x12', maxFee: 10n }))).rejects.toThrow('ACCOUNT_FUNDING_CAP');
    await funding.debit(sponsorDebit({ id: '0x12', account: '0x2', maxFee: 10n }));
    await expect(funding.debit(sponsorDebit({ id: '0x13', account: '0x3', maxFee: 10n }))).rejects.toThrow('FUNDING_CAP');

    // Window expiry frees capacity.
    now += 3_600_000;
    await funding.debit(sponsorDebit({ id: '0x14', maxFee: 10n }));

    // Guardian relay attempts are ordered strictly from 0.
    expect(await funding.lastGuardianRelayAttempt('0xabc')).toBeNull();
    await funding.debitGuardianRelayAttempt(
      { kind: 'recovery', account: '0x1', maxFee: 10n, id: '0x20' },
      { base: '0xabc', attempt: 0, transactionHash: '0x20', expiresAt: 1234 },
    );
    expect(await funding.lastGuardianRelayAttempt('0xabc')).toEqual({ base: '0xabc', attempt: 0, transactionHash: '0x20', expiresAt: 1234 });
    await expect(funding.debitGuardianRelayAttempt(
      { kind: 'recovery', account: '0x1', maxFee: 10n, id: '0x21' },
      { base: '0xabc', attempt: 0, transactionHash: '0x21', expiresAt: 1234 },
    )).rejects.toThrow('FUNDING_ALREADY_DEBITED');
  });

  test('release forgets a sponsor attempt or a wallet nonce reservation, and nothing else', async () => {
    const p = policy();
    p.global.txPerPeriod = 2; p.operations.wallet = bound();
    const funding = new MemoryFunding(p);
    const attempt = '0x' + randomUUID().replaceAll('-', '');
    await funding.debit(sponsorDebit({ id: attempt }));
    await funding.debit({ kind: 'wallet', account: '0x1', maxFee: 10n, id: '0x77' });
    await expect(funding.debit(sponsorDebit())).rejects.toThrow('FUNDING_CAP');
    await funding.release({ kind: 'sponsor', id: attempt });
    expect(funding.used('sponsor', 3_600_000, appKey)).toBe(0);
    expect(funding.used('wallet', 3_600_000)).toBe(1);
    // Released, the attempt no longer counts; a release of something unknown or of another kind changes nothing.
    await funding.release({ kind: 'sponsor', id: attempt });
    await funding.release({ kind: 'sponsor', id: '0x77' });
    expect(funding.used('wallet', 3_600_000)).toBe(1);
    await expect(funding.release({ kind: 'recovery', id: '0x1' })).rejects.toThrow('FUNDING_RELEASE_INVALID');
    await expect(funding.release({ kind: 'wallet' })).rejects.toThrow('FUNDING_DEBIT_ID_INVALID');
    await funding.release({ kind: 'wallet', id: '0x77' });
    await funding.debit({ kind: 'wallet', account: '0x1', maxFee: 10n, id: '0x77' });
    await expect(funding.debit({ kind: 'wallet', account: '0x1', maxFee: 10n, id: '0x77' })).rejects.toThrow('FUNDING_ALREADY_DEBITED');
  });

  test('SPONSOR_BUDGETS_FILE fails fast at startup', () => {
    expect(() => assertNoLegacySponsorBudgetsEnv({})).not.toThrow();
    expect(() => assertNoLegacySponsorBudgetsEnv({ SPONSOR_BUDGETS_FILE: '/etc/kamui/budgets.json' })).toThrow('SPONSOR_BUDGETS_FILE_REMOVED');
  });
});

/** The same rules in memory and in PostgreSQL. */
const eachStore = (name: string, p: () => FundingPolicy, work: (funding: MemoryFunding | PostgresFunding, tick: (ms: number) => void) => Promise<void>) => {
  test(`${name} (memory)`, async () => {
    let now = 1_000_000;
    await work(new MemoryFunding(p(), { now: () => now }), (ms) => { now += ms; });
  });
  test.skipIf(!url)(`${name} (PostgreSQL)`, async () => {
    let now = 1_000_000;
    await withDatabase((sql) => work(new PostgresFunding(sql, p(), () => now), (ms) => { now += ms; }));
  });
};
/** A policy whose wallet bound is open. */
const open = (over: Partial<FundingPolicy['operations']> = {}): FundingPolicy => ({ ...policy(), operations: { ...policy().operations, wallet: bound(), ...over } });
const device = (account: string) => ({ kind: 'wallet' as const, account, maxFee: 10n });

/** NFT transfers have their own budget. */
describe('the NFT budget', () => {
  const nft = (account: string, over: Record<string, unknown> = {}) => ({ kind: 'wallet' as const, budget: 'nft' as const, account, maxFee: 10n, ...over });

  eachStore('a spent NFT budget stops NFTs alone, for the account and then for everyone', () => open({ nft: bound({ txPerPeriod: 3, perAccountPerPeriod: 2 }) }), async (funding, tick) => {
    await funding.debit(nft('0x1'));
    tick(60_000);
    await funding.debit(nft('0x1'));
    expect(await refusal(funding.debit(nft('0x1')))).toEqual(['ACCOUNT_NFT_FUNDING_CAP', 429, 3600 - 60]);
    await funding.debit(nft('0x2'));
    expect(await refusal(funding.debit(nft('0x3')))).toEqual(['NFT_FUNDING_CAP', 429, 3600 - 60]);
    // The same account still changes its devices, and signs in.
    await funding.debit(device('0x1'));
    await funding.debit({ kind: 'recovery', account: '0x1', maxFee: 10n });
    tick(3_600_000);
    await funding.debit(nft('0x1'));
  });

  eachStore('NFT transfers use up no shared count or fee sum, and the shared ones none of theirs', () => {
    const one = { txPerPeriod: 2, perAccountPerPeriod: 2, maxFeePerPeriod: 20n, perAccountMaxFeePerPeriod: 20n };
    return { ...open({ wallet: bound(one), nft: bound(one) }), global: bound(one) };
  }, async (funding) => {
    for (let i = 0; i < 2; i++) await funding.debit(nft('0x1'));
    for (let i = 0; i < 2; i++) await funding.debit(device('0x1'));
    await expect(funding.debit(device('0x1'))).rejects.toThrow('FUNDING_CAP');
    expect((await refusal(funding.debit(nft('0x1'))))[0]).toBe('NFT_FUNDING_CAP');
  });

  eachStore('the other way round: spent shared budgets leave the NFT budget', () => ({ ...open(), global: bound({ txPerPeriod: 1 }) }), async (funding) => {
    await funding.debit(device('0x1'));
    await expect(funding.debit(device('0x2'))).rejects.toThrow('FUNDING_CAP');
    await funding.debit(nft('0x2'));
  });

  eachStore('without a setting the defaults hold: 3 a day for one account, 10 in all', open, async (funding, tick) => {
    for (const account of ['0x1', '0x2', '0x3']) for (let i = 0; i < 3; i++) await funding.debit(nft(account));
    expect(await refusal(funding.debit(nft('0x1')))).toEqual(['ACCOUNT_NFT_FUNDING_CAP', 429, 86_400]);
    await funding.debit(nft('0x4'));
    expect(await refusal(funding.debit(nft('0x5')))).toEqual(['NFT_FUNDING_CAP', 429, 86_400]);
    tick(86_400_000);
    await funding.debit(nft('0x5'));
  });

  eachStore('one nonce is paid once whatever it paid for, and a release frees it', open, async (funding) => {
    await funding.debit(nft('0x1', { id: '0x77' }));
    await expect(funding.debit({ ...device('0x1'), id: '0x77' })).rejects.toThrow('FUNDING_ALREADY_DEBITED');
    await funding.release({ kind: 'wallet', id: '0x77' });
    await funding.debit({ ...device('0x1'), id: '0x77' });
  });

  eachStore('the NFT setting alone can be closed, and never opens what the wallet bounds close', () => open({ nft: bound({ txPerPeriod: 0 }) }), async (funding) => {
    await expect(funding.debit(nft('0x1'))).rejects.toThrow('FUNDING_DISABLED');
    await funding.debit(device('0x1'));
    await expect(new MemoryFunding(policy()).debit(nft('0x1'))).rejects.toThrow('FUNDING_DISABLED');
    await expect(funding.debit({ kind: 'recovery', budget: 'nft', account: '0x1', maxFee: 1n })).rejects.toThrow('FUNDING_DEBIT_INVALID');
  });

  eachStore('the wallet fee ceiling holds for an NFT transfer too', () => open({ wallet: bound({ maxFeePerTx: 5n }), nft: bound() }), async (funding) => {
    const previous = setLogSink(() => {});
    try { await expect(funding.debit(nft('0x1', { maxFee: 6n }))).rejects.toThrow('FUNDING_FEE_CEILING'); }
    finally { setLogSink(previous); }
    await funding.debit(nft('0x1', { maxFee: 5n }));
  });

  test('the policy file: absent means the defaults, present is read, malformed is refused', () => {
    const json = (nftLimit?: unknown) => JSON.parse(JSON.stringify({ ...open(), apps: {}, operations: { ...open().operations, nft: nftLimit } }, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
    expect(parseFundingPolicy(json()).operations.nft).toBeUndefined();
    expect(parseFundingPolicy(json(bound({ txPerPeriod: 7 }))).operations.nft).toEqual(bound({ txPerPeriod: 7 }));
    expect(() => parseFundingPolicy(json({ txPerPeriod: 7 }))).toThrow('FUNDING_POLICY_INVALID');
    expect(() => parseFundingPolicy(json(null))).toThrow('FUNDING_POLICY_INVALID');
  });
});

describe('the budgets of removals and revocations', () => {
  const protect = (budget: 'removal' | 'revocation', account = '0x1', maxFee = 10n) => ({ kind: 'wallet' as const, budget, account, maxFee });
  const STRK = 10n ** 18n;

  eachStore('spent shared budgets leave them, and they use up nothing shared', () => ({ ...open({ wallet: bound({ perAccountPerPeriod: 1 }) }), global: bound({ txPerPeriod: 2 }) }), async (funding) => {
    await funding.debit(protect('removal'));
    await funding.debit(protect('revocation'));
    await funding.debit(device('0x1'));
    expect((await refusal(funding.debit(device('0x1'))))[0]).toBe('ACCOUNT_FUNDING_CAP');
    await funding.debit({ kind: 'recovery', account: '0x1', maxFee: 10n });
    expect((await refusal(funding.debit(device('0x2'))))[0]).toBe('FUNDING_CAP');
    await funding.debit(protect('removal'));
    await funding.debit(protect('revocation'));
  });

  eachStore('by default 10 a day for one account, and spent revocations leave the removals', open, async (funding, tick) => {
    for (let i = 0; i < 10; i++) await funding.debit(protect('revocation'));
    expect(await refusal(funding.debit(protect('revocation')))).toEqual(['ACCOUNT_FUNDING_CAP', 429, 86_400]);
    await funding.debit(protect('revocation', '0x2'));
    await funding.debit(protect('removal'));
    tick(86_400_000);
    await funding.debit(protect('revocation'));
  });

  eachStore('by default no more than 80 a day and 40 STRK a day are paid for, whatever the number of accounts', () => {
    const large = bound({ maxFeePerTx: 100n * STRK });
    return { ...open({ wallet: large }), global: large };
  }, async (funding) => {
    for (let i = 0; i < 80; i++) await funding.debit(protect('removal', `0x${(1 + (i % 8)).toString(16)}`));
    expect((await refusal(funding.debit(protect('removal', '0x99'))))[0]).toBe('FUNDING_CAP');
    for (let i = 0; i < 8; i++) await funding.debit(protect('revocation', `0x${(1 + (i >> 1)).toString(16)}`, 5n * STRK));
    expect((await refusal(funding.debit(protect('revocation', '0x99', 1n))))[0]).toBe('FUNDING_CAP');
    const previous = setLogSink(() => {});
    try { await expect(funding.debit(protect('removal', '0x99', 5n * STRK + 1n))).rejects.toThrow('FUNDING_FEE_CEILING'); }
    finally { setLogSink(previous); }
  });

  eachStore('each can be set or closed alone, and a closed wallet budget closes both', () => open({ removal: bound({ perAccountPerPeriod: 1 }), revocation: bound({ txPerPeriod: 0 }) }), async (funding) => {
    await funding.debit(protect('removal'));
    expect((await refusal(funding.debit(protect('removal'))))[0]).toBe('ACCOUNT_FUNDING_CAP');
    await expect(funding.debit(protect('revocation'))).rejects.toThrow('FUNDING_DISABLED');
    await expect(new MemoryFunding(policy()).debit(protect('removal'))).rejects.toThrow('FUNDING_DISABLED');
  });

  test('the policy file reads both, and refuses a malformed one', () => {
    const json = (over: Record<string, unknown>) => JSON.parse(JSON.stringify({ ...open(), apps: {}, operations: { ...open().operations, ...over } }, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
    const parsed = parseFundingPolicy(json({ removal: bound({ txPerPeriod: 7 }) })).operations;
    expect(parsed.removal).toEqual(bound({ txPerPeriod: 7 }));
    expect(parsed.revocation).toBeUndefined();
    expect(() => parseFundingPolicy(json({ revocation: { txPerPeriod: 7 } }))).toThrow('FUNDING_POLICY_INVALID');
  });
});

describe.skipIf(!url)('PostgreSQL spending controls (explicit disposable database)', () => {
  test('new database starts paused and schema reinitialization preserves the operator decision', async () => {
    await withDatabase(async sql => {
      const funding = new PostgresFunding(sql, policy());
      expect(await funding.isPaused()).toBe(true);
      await expect(funding.debit(sponsorDebit())).rejects.toThrow('SPENDING_PAUSED');
      await funding.setPaused(false);
      await sql.unsafe(FUNDING_SCHEMA_SQL);
      expect(await funding.isPaused()).toBe(false);
    }, true);
  });
  test('a definitive recovery refusal releases only the matching non-guardian debit', async () => {
    await withDatabase(async sql => {
      const funding = new PostgresFunding(sql, policy());
      const rejected = { kind: 'recovery' as const, account: '0x1', maxFee: 10n, id: '0x10' };
      const guardian = { ...rejected, id: '0x20' };
      await funding.debit(rejected);
      await funding.debitGuardianRelayAttempt(guardian, { base: '0x1', attempt: 0, transactionHash: '0x20', expiresAt: null });
      await sql.begin(tx => releaseRejectedRecoveryDebit(tx, '0x2', rejected.id));
      await sql.begin(tx => releaseRejectedRecoveryDebit(tx, guardian.account, guardian.id));
      await expect(funding.debit(rejected)).rejects.toThrow('FUNDING_ALREADY_DEBITED');
      await expect(funding.debit(guardian)).rejects.toThrow('FUNDING_ALREADY_DEBITED');
      await sql.begin(tx => releaseRejectedRecoveryDebit(tx, rejected.account, rejected.id));
      await funding.debit(rejected);
    });
  });
  test('release deletes only the named sponsor attempt or wallet reservation; recovery and guardian debits stay', async () => {
    await withDatabase(async (sql) => {
      const p = policy(); p.operations.wallet = bound();
      const funding = new PostgresFunding(sql, p);
      const attempt = '0x' + randomUUID().replaceAll('-', '');
      await funding.debit(sponsorDebit({ id: attempt }));
      await funding.debit({ kind: 'wallet', account: '0x1', maxFee: 10n, id: '0x77' });
      await funding.debit({ kind: 'recovery', account: '0x1', maxFee: 10n, id: '0x77' });
      await funding.debitGuardianRelayAttempt({ kind: 'recovery', account: '0x2', maxFee: 10n, id: '0x78', external: false }, { base: '0x9', attempt: 0, transactionHash: '0x78', expiresAt: null });
      await funding.release({ kind: 'sponsor', id: attempt });
      await funding.release({ kind: 'wallet', id: '0x78' });
      expect((await sql`SELECT id FROM funding_debits ORDER BY id`).map((r: { id: string }) => r.id)).toEqual(['tx:77', 'tx:78', 'wallet:77']);
      await funding.release({ kind: 'wallet', id: '0x77' });
      expect((await sql`SELECT id FROM funding_debits ORDER BY id`).map((r: { id: string }) => r.id)).toEqual(['tx:77', 'tx:78']);
      await funding.debit({ kind: 'wallet', account: '0x1', maxFee: 10n, id: '0x77' });
    });
  });

  test('a spent cap sends the seconds until its oldest counted debit leaves the window', async () => {
    await withDatabase(async (sql) => {
      const p = policy(); p.apps[appKey]!.txPerPeriod = 3; p.apps[appKey]!.perAccountPerPeriod = 1;
      let now = 1_000_000;
      const funding = new PostgresFunding(sql, p, () => now);
      await funding.debit({ kind: 'deployment', account: '0x9', maxFee: 1n });
      now += 300_000;
      await funding.debit(sponsorDebit({ account: '0x1' }));
      now += 300_000;
      await funding.debit(sponsorDebit({ account: '0x2' }));
      now += 300_000;
      expect(await refusal(funding.debit(sponsorDebit({ account: '0x2' })))).toEqual(['ACCOUNT_FUNDING_CAP', 429, 3600 - 300]);
      await funding.debit(sponsorDebit({ account: '0x3' }));
      expect(await refusal(funding.debit(sponsorDebit({ account: '0x4' })))).toEqual(['FUNDING_CAP', 429, 3600 - 600]);
    });
  });
  test('concurrent cross-connection debits enforce the combined global count atomically', async () => {
    await withDatabase(async (sql, other) => {
      const p = policy(); p.global.txPerPeriod = 3;
      const first = new PostgresFunding(sql, p), second = new PostgresFunding(other, p);
      const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => (i % 2 ? first : second).debit(sponsorDebit({ account: `0x${i + 1}` }))));
      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(3);
      expect(Number((await sql`SELECT COUNT(*) AS n FROM funding_debits`)[0].n)).toBe(3);
    });
  });
  test('canonical account caps and per-app fee caps survive a new instance', async () => {
    await withDatabase(async (sql, other) => {
      const p = policy(); p.apps[appKey]!.perAccountPerPeriod = 1; p.apps[appKey]!.maxFeePerPeriod = 15n;
      const funding = new PostgresFunding(sql, p);
      await funding.debit(sponsorDebit());
      const reopened = new PostgresFunding(other, p);
      await expect(reopened.debit(sponsorDebit({ account: '0x0001', maxFee: 1n }))).rejects.toThrow('ACCOUNT_FUNDING_CAP');
      await expect(reopened.debit(sponsorDebit({ account: '0x2' }))).rejects.toThrow('FUNDING_CAP');
      expect(Number((await sql`SELECT COUNT(*) AS n FROM funding_debits`)[0].n)).toBe(1);
    });
  });
  test('deployment and recovery have separate fee/count limits and share the overall cap', async () => {
    await withDatabase(async (sql) => {
      const p = policy(); p.operations.deployment.txPerPeriod = 1; p.operations.recovery.maxFeePerTx = 5n; p.global.maxFeePerPeriod = 20n;
      const funding = new PostgresFunding(sql, p);
      await funding.debit({ kind: 'deployment', account: '0x1', maxFee: 10n });
      await expect(funding.debit({ kind: 'deployment', account: '0x2', maxFee: 1n })).rejects.toThrow('FUNDING_CAP');
      const logs: string[] = [];
      const previous = setLogSink((line) => logs.push(line));
      try { await expect(funding.debit({ kind: 'recovery', account: '0x2', maxFee: 6n })).rejects.toThrow('FUNDING_FEE_CEILING'); }
      finally { setLogSink(previous); }
      const refused = logs.map((line) => JSON.parse(line)).filter((entry) => entry.event === 'funding_fee_ceiling');
      expect(refused).toEqual([expect.objectContaining({ kind: 'recovery', scope: 'operation', max_fee_fri: '6', max_fee_per_tx_fri: '5' })]);
      expect(logs.join('')).not.toContain('0x2');
      await funding.debit({ kind: 'recovery', account: '0x2', maxFee: 5n });
      await expect(funding.debit(sponsorDebit({ account: '0x3', maxFee: 6n }))).rejects.toThrow('FUNDING_CAP');
    });
  });
  test('operator pause persists across restart; resume preserves prior debits', async () => {
    await withDatabase(async (sql, other) => {
      const p = policy(); p.global.txPerPeriod = 1;
      const funding = new PostgresFunding(sql, p);
      await funding.setPaused(true);
      const reopened = new PostgresFunding(other, p);
      expect(await reopened.isPaused()).toBe(true);
      await expect(reopened.debit(sponsorDebit())).rejects.toThrow('SPENDING_PAUSED');
      await reopened.setPaused(false);
      await reopened.debit(sponsorDebit());
      await funding.setPaused(true); await funding.setPaused(false);
      await expect(reopened.debit(sponsorDebit())).rejects.toThrow('FUNDING_CAP');
    });
  });
  test('only natural period expiry replenishes caps; duplicate signed hashes never resubmit', async () => {
    await withDatabase(async (sql, other) => {
      const p = policy(); p.global.txPerPeriod = 1; p.global.periodSeconds = 1;
      let now = 1000;
      const funding = new PostgresFunding(sql, p, () => now);
      await funding.debit({ kind: 'deployment', account: '0x1', maxFee: 1n, id: '0x001' });
      const reopened = new PostgresFunding(other, p, () => now);
      await expect(reopened.debit({ kind: 'deployment', account: '0x1', maxFee: 1n, id: '0x1' })).rejects.toThrow('FUNDING_ALREADY_DEBITED');
      await expect(reopened.debit({ kind: 'deployment', account: '0x2', maxFee: 1n })).rejects.toThrow('FUNDING_CAP');
      now = 2000;
      await reopened.debit({ kind: 'recovery', account: '0x2', maxFee: 1n });
      expect(Number((await sql`SELECT COUNT(*) AS n FROM funding_debits`)[0].n)).toBe(2);
      await expect(reopened.debit({ kind: 'deployment', account: '0x1', maxFee: 1n, id: '0x1' })).rejects.toThrow('FUNDING_ALREADY_DEBITED');
    });
  });
  test('public app identifiers and anonymous callers are refused before RPC; credentials never enter rows', async () => {
    await withDatabase(async sql => {
      let sends = 0;
      const ctx = sponsorContext(sql, policy(), async () => { sends++; return { transaction_hash: '0x5' }; });
      ctx.provider.getClassHashAt = async () => { throw Error('AUTH_MUST_PRECEDE_RPC'); };
      for (const [key, token] of [[null, null], [appKey, null], [appKey, 'wrong'], ['other_public_app_123', credential]]) {
        await expect(sponsorOutsideExecution(sponsorBody(), key!, ctx, token)).rejects.toThrow('APP_AUTH_REQUIRED');
      }
      ctx.provider.getClassHashAt = async () => '0x99';
      await sponsorOutsideExecution(sponsorBody(), appKey, ctx, credential);
      expect(sends).toBe(1);
      const bytes = JSON.stringify(await sql`SELECT * FROM funding_debits`, (_, v) => typeof v === 'bigint' ? v.toString() : v);
      expect(bytes).not.toContain(credential); expect(bytes).not.toContain(credentialHash); expect(bytes).not.toContain(appKey);
    });
  });
  test('a one-off transaction the keychain handed back to its site is paid by that app, through the API', async () => {
    await withDatabase(async (sql) => {
      const account = '0x1';
      const calls = [{ contractAddress: '0x456', entrypoint: 'mint', calldata: ['0x7'] }];
      // The site asks, the keychain signs with an owner's key and answers, the site reads it.
      const kept = new Map<string, string>();
      const store = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) };
      const site = 'https://game.example/';
      const asked = parseExecuteRequest(new URL(beginExecute({ keychainUrl: 'https://keychain.example', redirectUri: site, calls, send: 'app' }, store)).hash, site)!;
      const call = ownerOutsideExecution({
        account, calls: callsFromWire(asked.calls), ownerPrivateKey: '0x1234', chainId: fixture.chainId,
        window: { executeBefore: Math.floor(Date.now() / 1000) + 600 },
      });
      const answer = resultUrl(asked, { v: 1, id: asked.id, ok: true, account, calldata: call.calldata as string[] });
      const approved = finishExecute(new URL(answer).hash, store)!;

      let sends = 0;
      const sponsor = sponsorContext(sql, policy(), async () => { sends++; return { transaction_hash: '0x5' }; });
      const ctx = { ...sponsor, deploysPerHour: 0, pepper: { mainnet: false } } as any;
      const api = buildApp({ chain: 'SN_SEPOLIA', ctx, sponsor, registry: {} as any, limiter: new MemoryLimiter(), recoveryJobs: {} as any });
      const post = async (headers: Record<string, string>) => {
        const body = JSON.stringify({ account: approved.account, calldata: approved.call!.calldata });
        const response = await api.handle(new Request('http://api.test/sponsor', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body }), '203.0.113.1');
        return [response.status, await response.json()];
      };
      // As the keychain would send it, with no credential: nobody pays, and the health answer says so.
      expect(await post({})).toEqual([403, { error: 'APP_AUTH_REQUIRED' }]);
      expect(sends).toBe(0);
      expect(await (await api.handle(new Request('http://api.test/health/api'))).json()).toMatchObject({ sponsor: true, sponsor_without_credential: false });
      // As the site's own route sends it.
      expect(await post({ 'x-kamui-app-key': appKey, 'x-kamui-sponsor-token': credential })).toEqual([200, { transaction_hash: '0x5' }]);
      expect(sends).toBe(1);
      expect((await sql`SELECT kind, account FROM funding_debits`).map((r: any) => [r.kind, r.account])).toEqual([['sponsor', '0x1']]);
    });
  });
  test('uncertain local submissions stay debited even with a fresh in-memory ledger', async () => {
    await withDatabase(async (sql, other) => {
      const p = policy(); p.global.txPerPeriod = 1;
      let sends = 0;
      const execute = async () => { sends++; throw Error('local socket lost after acceptance'); };
      await expect(sponsorOutsideExecution(sponsorBody('0x1'), appKey, sponsorContext(sql, p, execute), credential)).rejects.toThrow('local socket lost');
      // The same signed request is its nonce's attempt, already paid; another nonce meets the spent cap.
      await expect(sponsorOutsideExecution(sponsorBody('0x1'), appKey, sponsorContext(other, p, execute), credential)).rejects.toThrow('SPONSOR_NONCE_IN_FLIGHT');
      await expect(sponsorOutsideExecution(sponsorBody('0x2'), appKey, sponsorContext(other, p, execute), credential)).rejects.toThrow('FUNDING_CAP');
      expect(sends).toBe(1);
    });
  });
  test('AVNU requires explicit external-control review and uncertain sends retain preflight debit', async () => {
    await withDatabase(async (sql, other) => {
      const p = policy(); p.global.txPerPeriod = 1;
      let sends = 0;
      const ctx = sponsorContext(sql, p, async () => { throw Error('LOCAL_FALLBACK_FORBIDDEN'); });
      ctx.paymaster = { prepare: () => ({} as any), execute: async () => { sends++; throw Error('PAYMASTER_SUBMISSION_UNCERTAIN'); } };
      await expect(sponsorOutsideExecution(sponsorBody('0x1'), appKey, ctx, credential)).rejects.toThrow('EXTERNAL_SPENDING_CONTROLS_REQUIRED');
      expect(sends).toBe(0);
      p.allowExternalPaymaster = true;
      await expect(sponsorOutsideExecution(sponsorBody('0x1'), appKey, ctx, credential)).rejects.toThrow('PAYMASTER_SUBMISSION_UNCERTAIN');
      ctx.funding = new PostgresFunding(other, p);
      await expect(sponsorOutsideExecution(sponsorBody('0x1'), appKey, ctx, credential)).rejects.toThrow('SPONSOR_NONCE_IN_FLIGHT');
      await expect(sponsorOutsideExecution(sponsorBody('0x2'), appKey, ctx, credential)).rejects.toThrow('FUNDING_CAP');
      expect(sends).toBe(1);
      expect((await sql`SELECT external FROM funding_debits`)[0].external).toBe(true);
    });
  });
  test('signed recovery is debited and journaled before broadcast; disabled funds never strand an intent', async () => {
    await withDatabase(async sql => {
      const p = policy(); const fee = signedMaxFee(fixture.transaction as any);
      p.global = bound({ maxFeePerTx: fee, maxFeePerPeriod: fee, perAccountMaxFeePerPeriod: fee });
      p.operations.recovery = { ...p.global };
      const order: string[] = [];
      const ctx: any = { funding: new PostgresFunding(sql, p), relayer: { estimateInvokeFee: async () => ({ overall_fee: 6n, resourceBounds: { l1_gas: { max_amount: 1n, max_price_per_unit: 1n }, l2_gas: { max_amount: 2n, max_price_per_unit: 2n }, l1_data_gas: { max_amount: 1n, max_price_per_unit: 1n } } }), getSignedTransaction: async () => fixture.transaction }, provider: { getChainId: async () => fixture.chainId,
        invokeSignedTx: async () => { order.push('send'); return { transaction_hash: fixture.transaction_hash }; } } };
      const journal = { beforeSend: async () => { expect(Number((await sql`SELECT COUNT(*) AS n FROM funding_debits`)[0].n)).toBe(1); order.push('journal'); } };
      await journaledTransaction(ctx, {} as any, {}, journal, 'recover', { address: '0x1', identity: '0x2' });
      expect(order).toEqual(['journal', 'send']);
      ctx.funding = new PostgresFunding(sql, disabledFundingPolicy()); order.length = 0;
      ctx.relayer.getSignedTransaction = async () => ({ ...fixture.transaction, nonce: '0x999' });
      await expect(journaledTransaction(ctx, {} as any, {}, journal, 'prepare', { address: '0x3', identity: '0x2' })).rejects.toThrow('FUNDING_DISABLED');
      expect(order).toEqual([]);
    });
  });
  test('a guardian initiation that reverted on chain is paid again under another id; one still in flight is not', async () => {
    await withDatabase(async sql => {
      const p = policy(); const fee = signedMaxFee(fixture.transaction as any);
      p.global = bound({ maxFeePerTx: fee, maxFeePerPeriod: 10n * fee, perAccountMaxFeePerPeriod: 10n * fee }); p.operations.recovery = { ...p.global };
      const now = 1_800_000_000, account = '0x123';
      const receipts = new Map<string, unknown>();
      let signed = 0; const sent: string[] = [];
      const sign = () => ({ ...fixture.transaction, nonce: '0x' + (0x2000 + signed++).toString(16) });
      const ctx: any = {
        classHash: '0x456', chainId: fixture.chainId, now: () => now, funding: new PostgresFunding(sql, p),
        provider: {
          getChainId: async () => fixture.chainId, getClassHashAt: async () => '0x456', callContract: async () => ['0x5'],
          getTransactionReceipt: async (h: string) => { const r = receipts.get(BigInt(h).toString()); if (!r) throw new RpcError({ code: 29, message: 'Transaction hash not found' } as any, 'starknet_getTransactionReceipt', {}); return r; },
          getBlock: async () => ({ timestamp: now }),
          invokeSignedTx: async (tx: any) => { const h = signedTransactionHash(tx, fixture.chainId); sent.push(h); return { transaction_hash: h }; },
        },
        relayer: {
          estimateInvokeFee: async () => ({ overall_fee: 6n, resourceBounds: fixture.transaction.resource_bounds }),
          getSignedTransaction: async () => sign(),
          // The relay before attempts were numbered broadcast through execute.
          execute: async () => { const h = signedTransactionHash(sign() as any, fixture.chainId); sent.push(h); return { transaction_hash: h }; },
        },
      };
      const initiate = (expiresAt: number) => ({ account, action: 'initiate' as const, newKind: '0x1', newPubkey: ['0xabc'], expiresAt, approvals: [{ guardianId: 0, signature: ['0x1', '0x2'] }] });
      const first = (await sponsorGuardianRecovery(initiate(now + 3600), ctx)).transaction_hash;
      // While the first is not known to have failed, nothing more is paid.
      await expect(sponsorGuardianRecovery(initiate(now + 1800), ctx)).rejects.toThrow();
      expect(Number((await sql`SELECT COUNT(*) AS n FROM funding_debits`)[0].n)).toBe(1);
      // It reverted on inclusion (its approvals expired): the recovery nonce stayed, and fresh
      // approvals are relayed and debited again.
      receipts.set(BigInt(first).toString(), { finality_status: 'ACCEPTED_ON_L2', execution_status: 'REVERTED' });
      const second = (await sponsorGuardianRecovery(initiate(now + 1800), ctx)).transaction_hash;
      expect(second).not.toBe(first);
      expect(sent).toEqual([first, second]);
      expect(Number((await sql`SELECT COUNT(*) AS n FROM funding_debits WHERE kind = 'recovery'`)[0].n)).toBe(2);
      // The ledger itself takes attempts of a step only in order, so two requests that resolved
      // the same failed attempt cannot both be paid.
      const [row] = await sql`SELECT base, attempt, transaction_hash FROM guardian_relay_attempts ORDER BY attempt DESC LIMIT 1`;
      expect(Number(row.attempt)).toBe(1);
      expect(BigInt(row.transaction_hash)).toBe(BigInt(second));
      const base = '0x' + String(row.base).slice('guardian:'.length);
      await expect(ctx.funding.debitGuardianRelayAttempt({ kind: 'recovery', account, maxFee: 1n, id: '0x77' }, { base, attempt: 1, transactionHash: '0x1', expiresAt: null })).rejects.toThrow('FUNDING_ALREADY_DEBITED');
      expect(Number((await sql`SELECT COUNT(*) AS n FROM funding_debits`)[0].n)).toBe(2);
    });
  });
  test('a restore guard appearing after journaling prevents the prepared paid send', async () => {
    await withDatabase(async sql => {
      const p = policy(); const fee = signedMaxFee(fixture.transaction as any);
      p.global = bound({ maxFeePerTx: fee, maxFeePerPeriod: fee, perAccountMaxFeePerPeriod: fee }); p.operations.recovery = { ...p.global };
      let restored = false, sends = 0;
      const ctx: any = { funding: new PostgresFunding(sql, p), assertPaidAvailable: () => { if (restored) throw Error('RESTORE_RECONCILIATION_REQUIRED'); }, relayer: { estimateInvokeFee: async () => ({ overall_fee: 6n, resourceBounds: { l1_gas: { max_amount: 1n, max_price_per_unit: 1n }, l2_gas: { max_amount: 2n, max_price_per_unit: 2n }, l1_data_gas: { max_amount: 1n, max_price_per_unit: 1n } } }), getSignedTransaction: async () => fixture.transaction }, provider: { getChainId: async () => fixture.chainId, invokeSignedTx: async () => { sends++; return { transaction_hash: fixture.transaction_hash }; } } };
      await expect(journaledTransaction(ctx, {} as any, {}, { beforeSend() { restored = true; } }, 'recover', { address: '0x1', identity: '0x2' })).rejects.toThrow('RESTORE_RECONCILIATION_REQUIRED');
      expect(sends).toBe(0); expect(Number((await sql`SELECT COUNT(*) AS n FROM funding_debits`)[0].n)).toBe(1);
    });
  });
});
