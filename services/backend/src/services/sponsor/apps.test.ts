import { describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { HttpError } from '../../http';
import { MemoryLimiter } from '../../limiter';
import { setLogSink } from '../../log';
import { storedAppsEnabled } from '../../storage/backend-storage';
import { acquirePostgresWriterLock, initializePostgres } from '../../storage/postgres';
import { parseChange } from '../../scripts/sponsor-apps';
import { buildApp } from '../api/app';
import { accountingLock, digest, type FundingLimit } from './accounting';
import { createStoredApp, parseGraceSeconds, replaceStoredTokens, updateStoredApp } from './apps';
import { type FundingPolicy, PostgresFunding } from './funding';

const url = process.env.KAMUI_TEST_POSTGRES_URL;
const KEY = 'stored_app_test_0001';
const FILE_KEY = 'file_app_test_000001';
const TOKEN = 'TEST_ONLY_STORED_APP_TOKEN';
const FILE_TOKEN = 'TEST_ONLY_FILE_APP_TOKEN';
const bound = (v: Partial<FundingLimit> = {}): FundingLimit => ({
  periodSeconds: 3600,
  txPerPeriod: 100,
  perAccountPerPeriod: 100,
  maxFeePerTx: 100n,
  maxFeePerPeriod: 10_000n,
  perAccountMaxFeePerPeriod: 10_000n,
  ...v,
});
const limits = {
  periodSeconds: 3600,
  txPerPeriod: 3,
  perAccountPerPeriod: 3,
  maxFeePerTx: '100',
  maxFeePerPeriod: '1000',
  perAccountMaxFeePerPeriod: '1000',
};
const policy = (): FundingPolicy => ({
  global: bound(),
  operations: { sponsor: bound(), deployment: bound(), recovery: bound() },
  apps: { [FILE_KEY]: { ...bound(), credentialHash: digest(FILE_TOKEN) } },
  allowExternalPaymaster: false,
});
const codeOf = (work: () => unknown) =>
  Promise.resolve()
    .then(work)
    .then(
      () => 'ok',
      (e: unknown) => (e instanceof HttpError ? `${e.status} ${e.message}` : String((e as Error).message)),
    );

test('settings and arguments fail closed', () => {
  expect([undefined, '', 'false', 'true'].map(storedAppsEnabled)).toEqual([false, false, false, true]);
  expect(() => storedAppsEnabled('yes')).toThrow('SPONSOR_APPS_INVALID');
  expect(parseGraceSeconds(undefined)).toBe(3600);
  expect(parseGraceSeconds(0)).toBe(0);
  for (const bad of [-1, 1.5, 86_401, '60', null]) expect(() => parseGraceSeconds(bad)).toThrow('BAD_GRACE_SECONDS');
  expect(parseChange(['txPerPeriod=5', 'maxFeePerTx=0x10', 'suspended=true', 'preset=none', 'name=A = B'])).toEqual({
    limit: { txPerPeriod: 5, maxFeePerTx: '0x10' },
    suspended: true,
    preset: null,
    name: 'A = B',
  });
  for (const bad of [
    ['txPerPeriod'],
    ['txPerPeriod=-1'],
    ['typo=1'],
    ['name='],
    ['suspended=yes'],
    ['name=a', 'name=b'],
    ['endsAt=1798000000000'],
    ['endsAt=2027-13-01T00:00:00Z'],
  ])
    expect(() => parseChange(bad)).toThrow('SPONSOR_APP_ARGUMENTS_INVALID');
});

test('with stored apps off, nothing reads the tables and the routes are closed', async () => {
  const off = new PostgresFunding({} as SQL, policy());
  expect(await codeOf(() => off.authorizeApp(KEY, TOKEN))).toBe('403 APP_AUTH_REQUIRED');
  expect(off.sponsorRule(KEY)).toBeNull();
  // Health: open only when the global and sponsor bounds are, whatever the apps' own limits say.
  const closed = { ...policy(), global: bound({ txPerPeriod: 0 }) };
  for (const storedApps of [false, true]) {
    expect(new PostgresFunding({} as SQL, policy(), Date.now, { storedApps }).hasSponsorEnabled()).toBe(true);
    expect(new PostgresFunding({} as SQL, closed, Date.now, { storedApps }).hasSponsorEnabled()).toBe(false);
  }
  expect(await codeOf(() => off.appUsage(FILE_KEY, FILE_TOKEN))).toBe('404 APPS_NOT_AVAILABLE');
  expect(await codeOf(() => off.rotateAppToken(FILE_KEY, FILE_TOKEN, 0))).toBe('404 APPS_NOT_AVAILABLE');
});

async function withDatabase(work: (sql: SQL, second: SQL, target: URL) => Promise<void>) {
  const admin = new SQL(url!);
  const database = `kamui_apps_${randomUUID().replaceAll('-', '')}`;
  const target = new URL(url!);
  target.pathname = `/${database}`;
  await admin.unsafe(`CREATE DATABASE ${database}`);
  const sql = new SQL(target.toString(), { max: 1 });
  const second = new SQL(target.toString(), { max: 1 });
  try {
    await initializePostgres(sql);
    await sql`UPDATE funding_control SET paused = false`;
    await work(sql, second, target);
  } finally {
    await sql.close();
    await second.close();
    await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`);
    await admin.close();
  }
}

describe.skipIf(!url)('stored apps on PostgreSQL', () => {
  const setup = async (sql: SQL, now?: () => number) => {
    await createStoredApp(sql, KEY, { name: 'Test game', limit: limits }, digest(TOKEN));
    return new PostgresFunding(sql, policy(), now, { storedApps: true });
  };
  const debit = (funding: PostgresFunding, over: Record<string, unknown> = {}) =>
    codeOf(() =>
      funding.debit({ kind: 'sponsor', account: '0x1', appKey: KEY, credential: TOKEN, maxFee: 10n, ...over }),
    );

  test('an operator changes a budget from another connection while the API runs', () =>
    withDatabase(async (sql, second) => {
      const funding = await setup(sql);
      expect(funding.hasSponsorEnabled()).toBe(true);
      expect(await debit(funding, { credential: 'wrong' })).toBe('403 APP_AUTH_REQUIRED');
      expect(await debit(funding, { appKey: 'unknown_app_test_001' })).toBe('403 APP_AUTH_REQUIRED');
      for (let i = 0; i < 3; i++) expect(await debit(funding)).toBe('ok');
      expect(await debit(funding)).toBe('429 FUNDING_CAP');
      await updateStoredApp(second, KEY, { limit: { txPerPeriod: 4 } });
      // The account has used its own three; another player gets the call that was added.
      expect(await debit(funding)).toBe('429 ACCOUNT_FUNDING_CAP');
      expect(await debit(funding, { account: '0x2' })).toBe('ok');
      expect(await debit(funding, { account: '0x3' })).toBe('429 FUNDING_CAP');
      await updateStoredApp(second, KEY, { suspended: true });
      expect(await debit(funding)).toBe('403 FUNDING_DISABLED');
      expect((await funding.sponsorRule(KEY))?.limit.txPerPeriod).toBe(0);
      await updateStoredApp(second, KEY, { suspended: false, limit: { txPerPeriod: 1000 } });
      expect((await funding.sponsorRule(KEY))?.limit.txPerPeriod).toBe(1000);
      // The policy file stays the ceiling, whatever the app's own limit says.
      await updateStoredApp(second, KEY, { limit: { maxFeePerTx: '5000', maxFeePerPeriod: '50000' } });
      expect(await debit(funding, { maxFee: 101n })).toBe('402 FUNDING_FEE_CEILING');
      // The file's own app is untouched.
      expect(await debit(funding, { appKey: FILE_KEY, credential: FILE_TOKEN })).toBe('ok');
    }));

  test('a grant stops at its total and at its end, and counts what was spent before it was set', () =>
    withDatabase(async (sql, second) => {
      let now = Date.UTC(2027, 0, 15);
      const funding = await setup(sql, () => now);
      expect((await funding.appUsage(KEY, TOKEN)).grant).toBeNull();
      expect(await debit(funding)).toBe('ok');
      const { endsAt } = parseChange(['endsAt=2027-02-01T00:00:00Z']);
      await updateStoredApp(second, KEY, { totalMaxFee: '25', endsAt });
      // A later period: the hourly count is free again, the grant is not.
      now += 3_600_000;
      expect(await debit(funding, { maxFee: 16n })).toBe('403 APP_GRANT_SPENT');
      expect(await debit(funding, { maxFee: 15n })).toBe('ok');
      expect((await funding.appUsage(KEY, TOKEN)).grant).toEqual({ used: '25', total: '25', endsAt: endsAt! });
      await updateStoredApp(second, KEY, { totalMaxFee: '1000' });
      now = endsAt! - 1;
      expect(await debit(funding)).toBe('ok');
      now = endsAt!;
      expect(await debit(funding)).toBe('403 APP_GRANT_ENDED');
      // Another field's change keeps the grant; `none` removes it.
      await updateStoredApp(second, KEY, { name: 'Renamed' });
      expect(await debit(funding)).toBe('403 APP_GRANT_ENDED');
      await updateStoredApp(second, KEY, parseChange(['totalMaxFee=none', 'endsAt=none']));
      expect(await debit(funding)).toBe('ok');
    }));

  test('concurrent debits and a budget cut never pass the limit', () =>
    withDatabase(async (sql, second) => {
      const funding = await setup(sql);
      const results = await Promise.all([
        ...Array.from({ length: 10 }, () => debit(funding)),
        updateStoredApp(second, KEY, { limit: { txPerPeriod: 2 } }).then(() => 'changed'),
      ]);
      const paid = results.filter((r) => r === 'ok').length;
      expect(paid).toBeGreaterThanOrEqual(2);
      expect(paid).toBeLessThanOrEqual(3);
      expect(results.filter((r) => r === '429 FUNDING_CAP').length).toBe(10 - paid);
    }));

  test('a rotated token works at once, the earlier one until the grace ends', () =>
    withDatabase(async (sql) => {
      let now = 1_800_000_000_000;
      const funding = await setup(sql, () => now);
      const first = await funding.rotateAppToken(KEY, TOKEN, 60);
      expect(first.previousExpiresAt).toBe(now + 60_000);
      expect(await codeOf(() => funding.authorizeApp(KEY, first.token))).toBe('ok');
      expect(await codeOf(() => funding.authorizeApp(KEY, TOKEN))).toBe('ok');
      // A second rotation with the old token cannot lengthen the old token's life.
      now += 30_000;
      const second = await funding.rotateAppToken(KEY, TOKEN, 3600);
      now += 30_000;
      expect(await codeOf(() => funding.authorizeApp(KEY, TOKEN))).toBe('403 APP_AUTH_REQUIRED');
      expect(await codeOf(() => funding.rotateAppToken(KEY, TOKEN, 0))).toBe('403 APP_AUTH_REQUIRED');
      expect(await codeOf(() => funding.authorizeApp(KEY, first.token))).toBe('ok');
      const third = await funding.rotateAppToken(KEY, second.token, 0);
      for (const old of [first.token, second.token])
        expect(await codeOf(() => funding.authorizeApp(KEY, old))).toBe('403 APP_AUTH_REQUIRED');
      expect(await codeOf(() => funding.authorizeApp(KEY, third.token))).toBe('ok');
      // Only digests are stored.
      const stored = JSON.stringify(await sql`SELECT * FROM sponsor_app_tokens`);
      for (const { token } of [first, second, third]) expect(stored).not.toContain(token);
      // A lost token: the operator replaces them all.
      await replaceStoredTokens(sql, KEY, digest('TEST_ONLY_REPLACEMENT'));
      expect(await codeOf(() => funding.authorizeApp(KEY, third.token))).toBe('403 APP_AUTH_REQUIRED');
      expect(await codeOf(() => funding.authorizeApp(KEY, 'TEST_ONLY_REPLACEMENT'))).toBe('ok');
    }));

  test('a debit or a rotation that waited for the lock is judged by the time it gets it', () =>
    withDatabase(async (sql, second) => {
      let now = 1_800_000_000_000;
      const funding = await setup(sql, () => now);
      // Another connection holds the lock while the clock passes the end.
      const whileLocked = async (work: () => Promise<string>, end: number) => {
        const [held, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
        const holder = second.begin(async (tx) => {
          await accountingLock(tx);
          held.resolve();
          await release.promise;
        });
        await held.promise;
        const waiting = work();
        await Bun.sleep(100);
        now = end;
        release.resolve();
        await holder;
        return waiting;
      };
      await updateStoredApp(sql, KEY, { endsAt: now + 1000 });
      expect(await whileLocked(() => debit(funding), now + 1000)).toBe('403 APP_GRANT_ENDED');
      await updateStoredApp(sql, KEY, { endsAt: null });
      await funding.rotateAppToken(KEY, TOKEN, 60);
      expect(await whileLocked(() => codeOf(() => funding.rotateAppToken(KEY, TOKEN, 60)), now + 60_000)).toBe(
        '403 APP_AUTH_REQUIRED',
      );
    }));

  test('a debit is refused when the preset its calls were checked against has changed', () =>
    withDatabase(async (sql) => {
      const funding = await setup(sql);
      await updateStoredApp(sql, KEY, { preset: 'strict' });
      expect(await debit(funding, { preset: null })).toBe('503 RELAYER_BUSY');
      expect(await debit(funding, { preset: 'strict' })).toBe('ok');
      expect((await funding.appUsage(KEY, TOKEN)).calls.used).toBe(1);
    }));

  test('two rotations at once with one token and no grace: one passes', () =>
    withDatabase(async (sql) => {
      const funding = await setup(sql);
      const results = await Promise.all([1, 2].map(() => codeOf(() => funding.rotateAppToken(KEY, TOKEN, 0))));
      expect(results.sort()).toEqual(['403 APP_AUTH_REQUIRED', 'ok']);
    }));

  test('the HTTP routes answer the app about itself only, and log no token', () =>
    withDatabase(async (sql) => {
      const funding = await setup(sql);
      await debit(funding);
      await debit(funding, { account: '0x2', maxFee: 25n });
      const limiter = new MemoryLimiter();
      const app = buildApp({ chain: 'SN_SEPOLIA', ctx: {}, sponsor: { funding }, registry: {}, limiter } as any);
      const post = (path: string, token: string, body: unknown = {}, key = KEY) =>
        app.handle(
          new Request(`http://api.test${path}`, {
            method: 'POST',
            headers: { 'x-kamui-app-key': key, 'x-kamui-sponsor-token': token },
            body: JSON.stringify(body),
          }),
          '203.0.113.1',
        );
      const lines: string[] = [];
      const previous = setLogSink((line) => lines.push(line));
      try {
        expect((await post('/apps/usage', 'wrong')).status).toBe(403);
        const usage = await post('/apps/usage', TOKEN);
        expect(usage.headers.get('cache-control')).toBe('no-store');
        expect(await usage.json()).toMatchObject({
          name: 'Test game',
          suspended: false,
          calls: { used: 2, limit: 3 },
          maxFees: { used: '35', limit: '1000' },
          last30Days: { calls: 2, maxFees: '35' },
          tokens: [{ expiresAt: null }],
        });
        expect(await (await post('/apps/usage', FILE_TOKEN, {}, FILE_KEY)).json()).toMatchObject({
          calls: { used: 0, limit: 100 },
          tokens: [],
        });
        expect((await post('/apps/token/rotate', TOKEN, { graceSeconds: 'x' })).status).toBe(400);
        const managed = await post('/apps/token/rotate', FILE_TOKEN, {}, FILE_KEY);
        expect([managed.status, await managed.json()]).toEqual([409, { error: 'APP_MANAGED_BY_OPERATOR' }]);
        const rotated = await post('/apps/token/rotate', TOKEN);
        const { token } = (await rotated.json()) as { token: string };
        expect(rotated.headers.get('cache-control')).toBe('no-store');
        expect((await post('/apps/usage', token)).status).toBe(200);
        expect(lines.join('')).not.toContain(token);
        expect(lines.join('')).not.toContain(TOKEN);
      } finally {
        setLogSink(previous);
      }
    }));

  test(
    'the operator script works while the API holds the writer lease, and stops at a closed restore gate',
    () =>
      withDatabase(async (sql, _second, target) => {
        const script = resolve(import.meta.dir, '../../scripts/sponsor-apps.ts');
        const run = async (args: string[], env: Record<string, string> = {}) => {
          const child = Bun.spawn([process.execPath, script, ...args], {
            cwd: tmpdir(),
            env: { DATABASE_URL: target.toString(), STORAGE_BACKEND: 'postgres', PATH: process.env.PATH!, ...env },
            stdout: 'pipe',
            stderr: 'pipe',
          });
          const [exit, out, err] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
          ]);
          expect(out + err).not.toContain(target.toString());
          return { exit, body: exit === 0 ? JSON.parse(out) : err };
        };
        const lease = await acquirePostgresWriterLock(target.toString());
        try {
          const all = Object.entries(limits).map(([k, v]) => `${k}=${v}`);
          const created = await run(['create', KEY, 'name=Test game', `credentialHash=${digest(TOKEN)}`, ...all]);
          expect(created.body.apps[0]).toMatchObject({ appKey: KEY, limit: { txPerPeriod: 3, maxFeePerTx: '100' } });
          const blocked = { RESTORE_GATE_FILE: '/nonexistent/gate.json' };
          expect((await run(['--api-stopped', 'list'], blocked)).body).toContain('POSTGRES_WRITER_ALREADY_RUNNING');
          const [again, noLimits, noGate, changed] = await Promise.all([
            run(['create', KEY, 'name=x', `credentialHash=${digest('other')}`, ...all]),
            run(['create', 'another_app_test_001', 'name=x', `credentialHash=${digest('other')}`]),
            run(['list'], { RESTORE_GATE_FILE: '/nonexistent/gate.json' }),
            run(['set', KEY, 'txPerPeriod=7']),
          ]);
          expect(again.body).toContain('SPONSOR_APP_EXISTS');
          expect(noLimits.body).toContain('FUNDING_POLICY_INVALID');
          expect(noGate.exit).toBe(1);
          expect(noGate.body).toContain('RESTORE_');
          expect(changed.body.apps[0].limit).toMatchObject({ txPerPeriod: 7, maxFeePerPeriod: '1000' });
          const funding = new PostgresFunding(sql, policy(), Date.now, { storedApps: true });
          expect((await funding.appUsage(KEY, TOKEN)).calls.limit).toBe(7);
          // After a restore: the gate is blocked and the API stopped.
          await lease.close();
          const replaced = ['--api-stopped', 'token', KEY, `credentialHash=${digest('TEST_ONLY_AFTER_RESTORE')}`];
          expect((await run(replaced, blocked)).exit).toBe(0);
          expect(await codeOf(() => funding.authorizeApp(KEY, TOKEN))).toBe('403 APP_AUTH_REQUIRED');
        } finally {
          await lease.close();
        }
      }),
    30_000,
  );
});
