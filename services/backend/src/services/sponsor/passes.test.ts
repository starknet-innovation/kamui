import { describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { randomUUID } from 'node:crypto';
import type { Call } from 'starknet';
import { HttpError } from '../../http';
import { MemoryLimiter } from '../../limiter';
import { setLogSink } from '../../log';
import { parseChange } from '../../scripts/sponsor-apps';
import { initializePostgres } from '../../storage/postgres';
import { buildApp } from '../api/app';
import { journaledTransaction, signedTransactionHash } from '../recovery/transaction';
import fixture from '../recovery/fixtures/invoke-v3.json';
import { digest, type FundingLimit } from './accounting';
import { createStoredApp, registerOwnedApp, updateStoredApp } from './apps';
import { type FundingPolicy, parseFundingPolicy, PostgresFunding, releaseRejectedRecoveryDebit } from './funding';
import { readPass, SIGNUP_PASS_LIFETIME_MS } from './passes';

const url = process.env.KAMUI_TEST_POSTGRES_URL;
const KEY = 'signup_pass_test_0001';
const OTHER = 'signup_pass_test_0002';
const FILE_KEY = 'file_app_test_000001';
const TOKEN = 'TEST_ONLY_SIGNUP_APP_TOKEN';
const bound = (v: Partial<FundingLimit> = {}): FundingLimit => ({
  periodSeconds: 3600,
  txPerPeriod: 100,
  perAccountPerPeriod: 100,
  maxFeePerTx: 1000n,
  maxFeePerPeriod: 100_000n,
  perAccountMaxFeePerPeriod: 100_000n,
  ...v,
});
const limits = {
  periodSeconds: 3600,
  txPerPeriod: 4,
  perAccountPerPeriod: 2,
  maxFeePerTx: '500',
  maxFeePerPeriod: '100000',
  perAccountMaxFeePerPeriod: '100000',
};
/** One new account and one sign-in an hour for everyone; passes have to do better than that. */
const policy = (signup: FundingLimit | undefined = bound()): FundingPolicy => ({
  global: bound({ txPerPeriod: 2 }),
  operations: {
    sponsor: bound(),
    deployment: bound({ txPerPeriod: 1 }),
    recovery: bound({ txPerPeriod: 1 }),
    ...(signup ? { signup } : {}),
  },
  apps: { [FILE_KEY]: { ...bound(), credentialHash: digest(TOKEN) } },
  allowExternalPaymaster: false,
});
const codeOf = (work: () => unknown) =>
  Promise.resolve()
    .then(work)
    .then(
      (v) => v ?? 'ok',
      (e: unknown) => (e instanceof HttpError ? `${e.status} ${e.message}` : String((e as Error).message)),
    );

test('policy, arguments and passes are read strictly', () => {
  const text = (l: FundingLimit) => JSON.parse(JSON.stringify(l, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
  const off = { sponsor: text(bound()), deployment: text(bound()), recovery: text(bound()) };
  const parse = (operations: object) =>
    parseFundingPolicy({ global: text(bound()), operations, apps: {}, allowExternalPaymaster: false }).operations;
  expect(parse(off).signup).toBeUndefined();
  expect(parse({ ...off, signup: text(bound({ txPerPeriod: 7 })) }).signup?.txPerPeriod).toBe(7);
  expect(() => parse({ ...off, signup: {} })).toThrow('FUNDING_POLICY_INVALID');

  expect(parseChange(['signup.txPerPeriod=5', 'signup.maxFeePerTx=0x10', 'txPerPeriod=2'])).toEqual({
    signupLimit: { txPerPeriod: 5, maxFeePerTx: '0x10' },
    limit: { txPerPeriod: 2 },
  });
  expect(parseChange(['signup=none'])).toEqual({ signupLimit: null });
  for (const bad of ['signup=5', 'signup.typo=1', 'signup.name=x', 'signup.txPerPeriod=-1', 'signup.signup=none']) {
    expect(() => parseChange([bad])).toThrow('SPONSOR_APP_ARGUMENTS_INVALID');
  }

  const good = `kamui_pass_${'a'.repeat(43)}`;
  expect(readPass(good)).toBe(good);
  for (const bad of [undefined, null, 1, '', 'x', `${good}a`, good.slice(1), { pass: good }]) {
    expect(readPass(bad)).toBeNull();
  }
});

test('with stored apps off, no pass is made, covers anything or pays', async () => {
  const off = new PostgresFunding({} as SQL, policy());
  const pass = `kamui_pass_${'a'.repeat(43)}`;
  expect(await codeOf(() => off.createSignupPass(KEY, TOKEN))).toBe('404 APPS_NOT_AVAILABLE');
  expect(await off.passCovers(pass, '0x1', 'deployment')).toBe(false);
  expect(await off.debitPass({ kind: 'deployment', account: '0x1', maxFee: 1n, id: '0x1' }, pass)).toBe(false);
});

async function withDatabase(work: (sql: SQL) => Promise<void>) {
  const admin = new SQL(url!);
  const database = `kamui_passes_${randomUUID().replaceAll('-', '')}`;
  const target = new URL(url!);
  target.pathname = `/${database}`;
  await admin.unsafe(`CREATE DATABASE ${database}`);
  const sql = new SQL(target.toString(), { max: 1 });
  try {
    await initializePostgres(sql);
    await initializePostgres(sql);
    await sql`UPDATE funding_control SET paused = false`;
    await work(sql);
  } finally {
    await sql.close();
    await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`);
    await admin.close();
  }
}

describe.skipIf(!url)('sign-up passes on PostgreSQL', () => {
  const setup = async (sql: SQL, options: { now?: () => number; policy?: FundingPolicy } = {}) => {
    for (const key of [KEY, OTHER]) {
      await createStoredApp(sql, key, { name: 'Test game', limit: limits, signupLimit: limits }, digest(TOKEN + key));
    }
    const funding = new PostgresFunding(sql, options.policy ?? policy(), options.now, { storedApps: true });
    const pass = async (key = KEY) => (await funding.createSignupPass(key, TOKEN + key)).pass;
    let id = 0;
    const pay = (kind: 'deployment' | 'recovery', account: string, with_: string, maxFee = 10n) =>
      funding.debitPass({ kind, account, maxFee, id: `0x${(++id).toString(16)}` }, with_);
    const shared = (kind: 'deployment' | 'recovery', account: string) =>
      codeOf(() => funding.debit({ kind, account, maxFee: 10n, id: `0x${(++id).toString(16)}` }));
    return { funding, pass, pay, shared };
  };

  test('a pass pays for one creation and one sign-in of one account, apart from the budget everyone shares', () =>
    withDatabase(async (sql) => {
      const { funding, pass, pay, shared } = await setup(sql);
      const first = await pass();
      expect(await funding.passCovers(first, '0x0a', 'deployment')).toBe(true);
      expect(await pay('deployment', '0x0a', first)).toBe(true);
      // It belongs to that account now, however its address is written.
      expect(await funding.passCovers(first, '0xb', 'recovery')).toBe(false);
      expect(await pay('recovery', '0xb', first)).toBe(false);
      expect(await pay('recovery', '0xA', first)).toBe(true);
      expect(await pay('deployment', '0xa', first)).toBe(false);
      expect(await pay('recovery', '0xa', first)).toBe(false);
      // Neither used up anything of the shared bounds (one each, two in all), and the reverse.
      expect(await shared('deployment', '0xc')).toBe('ok');
      expect(await shared('recovery', '0xc')).toBe('ok');
      expect(await shared('recovery', '0xd')).toBe('429 FUNDING_CAP');
      const second = await pass();
      expect(await pay('deployment', '0xe', second)).toBe(true);
      const { signups, calls } = await funding.appUsage(KEY, TOKEN + KEY);
      expect(signups).toMatchObject({ used: 3, limit: 4, perAccount: 2, maxFees: { used: '30' } });
      expect(calls.used).toBe(0);
      expect((await funding.appUsage(OTHER, TOKEN + OTHER)).signups?.used).toBe(0);
      // Only the digest is stored.
      expect(JSON.stringify(await sql`SELECT * FROM sponsor_signup_passes`)).not.toContain(first);
    }));

  test('the limits of the app, of all apps, and of one fee end a pass without refusing the sign-in', () =>
    withDatabase(async (sql) => {
      const { funding, pass, pay } = await setup(sql, { policy: policy(bound({ txPerPeriod: 5, maxFeePerTx: 400n })) });
      const passes = await Promise.all(Array.from({ length: 6 }, () => pass()));
      // Over the bound of all apps together, then over the app's own account limit.
      expect(await pay('deployment', '0x1', passes[0]!, 401n)).toBe(false);
      const paid = await Promise.all(passes.map((p, i) => pay('deployment', `0x${i + 1}`, p)));
      expect(paid.filter(Boolean)).toHaveLength(4);
      expect(await funding.passCovers(passes[5]!, '0x99', 'deployment')).toBe(false);
      // Another app has room of its own, until all apps together have used five.
      const other = await pass(OTHER);
      expect(await pay('deployment', '0x21', other)).toBe(true);
      expect(await pay('recovery', '0x21', other)).toBe(false);
    }));

  test('a suspended app, a spent or ended grant and a cut allowance stop its passes at once', () =>
    withDatabase(async (sql) => {
      let now = 1_800_000_000_000;
      const { funding, pass, pay } = await setup(sql, { now: () => now });
      const held = await pass();
      const create = () => codeOf(async () => void (await pass()));
      await updateStoredApp(sql, KEY, { suspended: true });
      expect([await create(), await pay('deployment', '0x1', held)]).toEqual(['403 APP_SIGNUPS_DISABLED', false]);
      await updateStoredApp(sql, KEY, { suspended: false, signupLimit: null });
      expect([await create(), await pay('deployment', '0x1', held)]).toEqual(['403 APP_SIGNUPS_DISABLED', false]);
      // Given back in full; one field alone is no allowance.
      expect(await codeOf(() => updateStoredApp(sql, KEY, { signupLimit: { txPerPeriod: 1 } }))).toBe(
        'FUNDING_POLICY_INVALID',
      );
      await updateStoredApp(sql, KEY, { signupLimit: limits, totalMaxFee: '15' });
      expect(await pay('deployment', '0x1', held, 16n)).toBe(false);
      expect(await pay('deployment', '0x1', held, 10n)).toBe(true);
      // One total for sponsored calls and sign-ups together.
      expect((await funding.appUsage(KEY, TOKEN + KEY)).grant?.used).toBe('10');
      const call = { kind: 'sponsor' as const, account: '0x1', appKey: KEY, credential: TOKEN + KEY };
      expect(await codeOf(() => funding.debit({ ...call, maxFee: 6n }))).toBe('403 APP_GRANT_SPENT');
      await updateStoredApp(sql, KEY, { totalMaxFee: '1000', endsAt: now + 10 });
      now += 10;
      expect(await pay('recovery', '0x1', held)).toBe(false);
      await updateStoredApp(sql, KEY, { endsAt: null });
      expect(await pay('recovery', '0x1', held)).toBe(true);
    }));

  test('a pass ends after an hour, and a released debit gives its step back', () =>
    withDatabase(async (sql) => {
      let now = 1_800_000_000_000;
      const { funding, pass } = await setup(sql, { now: () => now });
      const held = await pass();
      const debit = (id: string) => funding.debitPass({ kind: 'recovery', account: '0x1', maxFee: 1n, id }, held);
      expect(await debit('0xaa')).toBe(true);
      expect(await debit('0xbb')).toBe(false);
      await sql.begin((tx) => releaseRejectedRecoveryDebit(tx, '0x1', '0xaa'));
      expect(await debit('0xbb')).toBe(true);
      await sql.begin((tx) => releaseRejectedRecoveryDebit(tx, '0x1', '0xbb'));
      now += SIGNUP_PASS_LIFETIME_MS;
      expect(await debit('0xcc')).toBe(false);
      await pass();
      expect((await sql`SELECT hash FROM sponsor_signup_passes`).length).toBe(1);
    }));

  test('a pause stops passes too, and one transaction is never debited twice', () =>
    withDatabase(async (sql) => {
      const { funding, pass } = await setup(sql);
      const [a, b] = [await pass(), await pass()];
      const debit = (p: string) =>
        codeOf(() => funding.debitPass({ kind: 'deployment', account: '0x1', maxFee: 1n, id: '0xaa' }, p));
      await funding.setPaused(true);
      expect(await debit(a)).toBe('503 SPENDING_PAUSED');
      await funding.setPaused(false);
      expect(await debit(a)).toBe(true);
      expect(await debit(b)).toBe('409 FUNDING_ALREADY_DEBITED');
    }));

  test('no allowance without the policy, and none for an app that registered itself and has no total', () =>
    withDatabase(async (sql) => {
      const { pass } = await setup(sql, {
        policy: { ...policy(), operations: { ...policy().operations, signup: undefined } },
      });
      expect(await codeOf(pass)).toBe('403 APP_SIGNUPS_DISABLED');
      const { appKey } = await registerOwnedApp(sql, '0x1', 'Own', Date.now());
      const give = (more: object) => codeOf(() => updateStoredApp(sql, appKey, { signupLimit: limits, ...more }));
      expect(await give({})).toBe('SPONSOR_APP_TOTAL_REQUIRED');
      expect(await give({ totalMaxFee: '1000' })).toBe('ok');
    }));

  test('the route makes a pass for the credential of a stored app only, and logs neither', () =>
    withDatabase(async (sql) => {
      const { funding } = await setup(sql);
      const app = buildApp({
        chain: 'SN_SEPOLIA',
        ctx: {},
        sponsor: { funding },
        registry: {},
        limiter: new MemoryLimiter(),
      } as any);
      const post = (key: string, token: string) =>
        app.handle(
          new Request('http://api.test/apps/pass', {
            method: 'POST',
            headers: { 'x-kamui-app-key': key, 'x-kamui-sponsor-token': token },
            body: '{}',
          }),
          '203.0.113.1',
        );
      const lines: string[] = [];
      const previous = setLogSink((line) => lines.push(line));
      try {
        const made = await post(KEY, TOKEN + KEY);
        const body = (await made.json()) as { pass: string; expiresAt: number };
        expect([made.status, made.headers.get('cache-control')]).toEqual([200, 'no-store']);
        expect(readPass(body.pass)).toBe(body.pass);
        expect(body.expiresAt).toBeGreaterThan(Date.now());
        expect((await post(KEY, TOKEN)).status).toBe(403);
        expect((await post(FILE_KEY, TOKEN)).status).toBe(409);
        expect(await funding.debitPass({ kind: 'recovery', account: '0x1', maxFee: 501n, id: '0x1' }, body.pass)).toBe(
          false,
        );
        expect(lines.join('')).toContain('FUNDING_FEE_CEILING');
        expect(lines.join('')).not.toContain(body.pass);
      } finally {
        setLogSink(previous);
      }
    }));

  test('a paid transaction takes the pass first and the shared budget when the pass does not pay', () =>
    withDatabase(async (sql) => {
      const { funding, pass } = await setup(sql);
      let nonce = 0;
      const relayer = {
        estimateInvokeFee: async () => ({ overall_fee: 6n, resourceBounds: fixtureBounds }),
        getSignedTransaction: async () => ({
          ...fixture.transaction,
          resource_bounds: fixtureBounds,
          tip: '0x0',
          nonce: `0x${(++nonce).toString(16)}`,
        }),
      };
      const provider = {
        getChainId: async () => fixture.chainId,
        invokeSignedTx: async (tx: any) => ({ transaction_hash: signedTransactionHash(tx, fixture.chainId) }),
      };
      const events: string[] = [];
      const send = (with_: string, address: string) =>
        journaledTransaction(
          { relayer, provider, funding } as any,
          {} as Call,
          {},
          { beforeSend: async () => void events.push('journal') },
          'prepare',
          { address, identity: '0x1' },
          { pass: with_, beforeShared: async () => void events.push('shared') },
        );
      const held = await pass();
      await send(held, '0x1');
      expect(events.splice(0)).toEqual(['journal']);
      await send(held, '0x2');
      expect(events.splice(0)).toEqual(['shared', 'journal']);
      const rows = await sql`SELECT account, app FROM funding_debits ORDER BY account`;
      expect(rows.map((r: any) => [r.account, r.app])).toEqual([
        ['0x1', `signup:${digest(KEY)}`],
        ['0x2', null],
      ]);
      // The shared budget for new accounts is spent now: refused, as without a pass.
      expect(await codeOf(() => send(held, '0x3'))).toBe('429 FUNDING_CAP');
    }));
});

const one = { max_amount: '0x1', max_price_per_unit: '0x1' };
const fixtureBounds = { l1_gas: one, l2_gas: one, l1_data_gas: one };
