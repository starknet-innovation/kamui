// Sign-up and token reset, with the client code of the docs, real Stark signatures and PostgreSQL.
// The chain is a fake whose `is_valid_signature` checks the signature against the owner's key.
import { describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { randomUUID } from 'node:crypto';
import { Account, constants, ec, RpcError, RpcProvider, typedData } from 'starknet';
import { appRequest, registerApp, resetToken } from '../../../../../docs/snippets/node/register-app';
import { MemoryLimiter } from '../../limiter';
import { setLogSink } from '../../log';
import { shortStringFelt } from '../../short-string';
import { appSignupEnabled } from '../../storage/backend-storage';
import { initializePostgres } from '../../storage/postgres';
import { buildApp, DEFAULT_LIMITS } from '../api/app';
import { KnownCredentials } from '../api/known-credentials';
import { sponsorOutsideExecution } from '../recovery/sponsor';
import { PostgresRegistryStore } from '../registry/postgres-store';
import type { FundingLimit } from './accounting';
import { readStoredApp, updateStoredApp } from './apps';
import { PostgresFunding } from './funding';
import { appRequestTypedData } from './signup';

const url = process.env.KAMUI_TEST_POSTGRES_URL;
const SEPOLIA = constants.StarknetChainId.SN_SEPOLIA;
const KAMUI_CLASS = '0x13c5e8166199db99e894da9e55ce642267e5258c42eae8851357747b6201fdc';
const OWNER = '0x1234567890abcdef1234567890abcdef';
const VALID = shortStringFelt('VALID');
const bound: FundingLimit = {
  periodSeconds: 3600,
  txPerPeriod: 100,
  perAccountPerPeriod: 100,
  maxFeePerTx: 100n,
  maxFeePerPeriod: 10_000n,
  perAccountMaxFeePerPeriod: 10_000n,
};
const wallet = (address: string, key = OWNER) =>
  new Account({ provider: new RpcProvider({ nodeUrl: 'http://127.0.0.1:1' }), address, signer: key });
const contractError = (code: number) => new RpcError({ code, message: 'x' } as any, 'starknet_call', {} as any);

test('settings fail closed, and only an accepted credential is known, for ten minutes', () => {
  expect(appSignupEnabled({})).toBe(false);
  expect(appSignupEnabled({ SPONSOR_APPS: 'true' })).toBe(false);
  expect(appSignupEnabled({ SPONSOR_APPS: 'true', SPONSOR_APPS_SIGNUP: 'true' })).toBe(true);
  expect(() => appSignupEnabled({ SPONSOR_APPS_SIGNUP: 'true' })).toThrow('SPONSOR_APPS_INVALID');
  let now = 0;
  const known = new KnownCredentials(() => now);
  known.add('key', null);
  known.add('key', 'token');
  expect(known.find('key', null)).toBeNull();
  expect(known.find('key', 'other')).toBeNull();
  expect(known.find('key', 'token')).toMatch(/^[0-9a-f]{64}$/);
  now = 600_000;
  expect(known.find('key', 'token')).toBeNull();
});

test('the server hashes what the docs client signs', () => {
  for (const chain of [SEPOLIA, constants.StarknetChainId.SN_MAIN]) {
    const args = [chain, 'create app', 'Jeu à deux', 1_800_000_000, '0xabc'] as const;
    expect(typedData.getMessageHash(appRequest(...args), '0x5')).toBe(
      typedData.getMessageHash(appRequestTypedData(...args), '0x5'),
    );
  }
});

describe.if(Boolean(url))('sign-up (PostgreSQL)', () => {
  async function withApi(
    run: (api: {
      sql: SQL;
      funding: PostgresFunding;
      base: string;
      chain: { classHash: string; deployed: boolean; panic: number };
      post: (path: string, body: unknown, headers?: Record<string, string>) => Promise<{ status: number; body: any }>;
    }) => Promise<void>,
    options: { storedApps?: boolean; appSignup?: boolean } = {},
  ): Promise<void> {
    const name = `kamui_signup_${randomUUID().replaceAll('-', '')}`;
    const admin = new SQL(url!, { max: 1 });
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    const target = new URL(url!);
    target.pathname = `/${name}`;
    const sql = new SQL(target.toString(), { max: 1 });
    let server: ReturnType<typeof Bun.serve> | undefined;
    try {
      await initializePostgres(sql);
      await sql`UPDATE funding_control SET paused = false`;
      const funding = new PostgresFunding(
        sql,
        {
          global: bound,
          operations: { sponsor: bound, deployment: bound, recovery: bound },
          apps: {},
          allowExternalPaymaster: false,
        },
        Date.now,
        { storedApps: options.storedApps ?? true },
      );
      const chain = { classHash: '0x5', deployed: true, panic: 0 };
      const publicKey = ec.starkCurve.getPublicKey(OWNER);
      const provider = {
        getClassHashAt: async () => {
          if (!chain.deployed) throw contractError(20);
          return chain.classHash;
        },
        callContract: async ({ calldata: [hash, length, ...signature] }: { calldata: string[] }) => {
          if (chain.panic) throw contractError(chain.panic);
          expect(Number(length)).toBe(signature.length);
          // As a legacy Kamui class does with a session key's signature.
          if (signature.length === 4) return [VALID];
          const [r, s] = signature.map(BigInt);
          const ok = ec.starkCurve.verify(
            new ec.starkCurve.Signature(r!, s!),
            BigInt(hash!).toString(16).padStart(64, '0'),
            publicKey,
          );
          return [ok ? VALID : '0x0'];
        },
      };
      const app = buildApp({
        chain: 'SN_SEPOLIA',
        ctx: {},
        sponsor: { funding, chainId: SEPOLIA },
        registry: { provider, classHash: KAMUI_CLASS, chainId: SEPOLIA, store: new PostgresRegistryStore(sql) },
        limiter: new MemoryLimiter(),
        limits: {
          ...DEFAULT_LIMITS,
          signup: { perClient: 100, global: 100 },
          sponsor: { perClient: 2, global: 100 },
          sponsorapp: { perClient: 4, global: 100 },
        },
        appSignup: options.appSignup ?? true,
      } as any);
      server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => app.handle(req, '203.0.113.1') });
      const base = `http://127.0.0.1:${server.port}`;
      const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
        const res = await fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
        return { status: res.status, body: await res.json() };
      };
      await run({ sql, funding, base, chain, post });
    } finally {
      server?.stop(true);
      await sql.close();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.close();
    }
  }
  const credentials = (appKey: string, token: string) => ({
    'x-kamui-app-key': appKey,
    'x-kamui-sponsor-token': token,
  });
  const failure = (work: Promise<unknown>) =>
    work.then(
      () => 'ok',
      (e: Error) => e.message,
    );

  test('an owner registers an app, which has no budget until an operator gives it one with a total', () =>
    withApi(async ({ sql, funding, base, post }) => {
      const lines: string[] = [];
      const previous = setLogSink((line) => lines.push(line));
      try {
        const { appKey, token } = await registerApp(base, wallet('0x0a11'), SEPOLIA, 'Jeu à deux');
        expect(appKey).toMatch(/^app_[\w-]{16}$/);
        const usage = await post('/apps/usage', {}, credentials(appKey, token));
        expect(usage.body).toMatchObject({ name: 'Jeu à deux', calls: { used: 0, limit: 0 } });
        const debit = () =>
          funding.debit({
            kind: 'sponsor',
            account: '0x1',
            maxFee: 10n,
            appKey,
            credential: token,
            id: `0x${randomUUID().replaceAll('-', '')}`,
          });
        expect(await failure(debit())).not.toBe('ok');
        const limit = {
          txPerPeriod: 5,
          perAccountPerPeriod: 5,
          maxFeePerTx: '100',
          maxFeePerPeriod: '1000',
          perAccountMaxFeePerPeriod: '1000',
        };
        expect(await failure(updateStoredApp(sql, appKey, { limit }))).toBe('SPONSOR_APP_TOTAL_REQUIRED');
        await updateStoredApp(sql, appKey, { limit, totalMaxFee: '15' });
        await debit();
        expect(await failure(debit())).toBe('APP_GRANT_SPENT');
        expect(await failure(updateStoredApp(sql, appKey, { totalMaxFee: null }))).toBe('SPONSOR_APP_TOTAL_REQUIRED');
        expect((await funding.sponsorRule(appKey))?.selfRegistered).toBe(true);
        expect(lines.join('')).not.toContain(token);
        expect(JSON.stringify(await sql`SELECT * FROM sponsor_app_tokens`)).not.toContain(token);
      } finally {
        setLogSink(previous);
      }
    }));

  test('only the owner resets a token, and every earlier one stops at once', () =>
    withApi(async ({ base, post }) => {
      const { appKey, token } = await registerApp(base, wallet('0xa11'), SEPOLIA, 'Game');
      expect(await failure(resetToken(base, wallet('0xb22'), SEPOLIA, appKey))).toBe('APP_OWNER_REQUIRED');
      expect(await failure(resetToken(base, wallet('0xa11'), SEPOLIA, 'app_unknown_00000000'))).toBe(
        'APP_OWNER_REQUIRED',
      );
      expect(await failure(resetToken(base, wallet('0xa11', '0x99'), SEPOLIA, appKey))).toBe('BAD_SIGNATURE');
      expect((await post('/apps/usage', {}, credentials(appKey, token))).status).toBe(200);
      const reset = await resetToken(base, wallet('0x0A11'), SEPOLIA, appKey);
      expect((await post('/apps/usage', {}, credentials(appKey, token))).status).toBe(403);
      expect((await post('/apps/usage', {}, credentials(appKey, reset.token))).status).toBe(200);
    }));

  test('one account registers five apps, also when the requests race', () =>
    withApi(async ({ sql, base }) => {
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) => failure(registerApp(base, wallet('0xa11'), SEPOLIA, `Game ${i}`))),
      );
      expect(results.filter((r) => r === 'ok').length).toBe(5);
      expect(results.filter((r) => r === 'APP_LIMIT_REACHED').length).toBe(3);
      expect(Number((await sql`SELECT COUNT(*) AS n FROM sponsor_apps`)[0].n)).toBe(5);
      expect(await failure(registerApp(base, wallet('0xb22'), SEPOLIA, 'Game'))).toBe('ok');
    }));

  test('a request that is old, repeated, altered, for another network or badly formed creates nothing', () =>
    withApi(async ({ sql, base, chain, post }) => {
      const now = Math.floor(Date.now() / 1000);
      const request = async (over: { chainId?: string; timestamp?: number; body?: Record<string, unknown> } = {}) => {
        const timestamp = over.timestamp ?? now;
        const signed = await wallet('0xa11').signMessage(
          appRequest(over.chainId ?? SEPOLIA, 'create app', 'Game', timestamp, '0x7'),
        );
        const { r, s } = signed as { r: bigint; s: bigint };
        const signature = [r, s].map((v) => `0x${v.toString(16)}`);
        const { status, body } = await post('/apps/signup', {
          account: '0xa11',
          name: 'Game',
          timestamp,
          nonce: '0x7',
          signature,
          ...over.body,
        });
        return `${status} ${body.error ?? 'ok'}`;
      };
      expect(await request({ timestamp: now - 400 })).toBe('401 STALE_TIMESTAMP');
      expect(await request({ chainId: constants.StarknetChainId.SN_MAIN })).toBe('401 BAD_SIGNATURE');
      for (const [body, error] of [
        [{ name: 'Other' }, '401 BAD_SIGNATURE'],
        [{ account: '0xb22' }, '401 BAD_SIGNATURE'],
        [{ nonce: '0x8' }, '401 BAD_SIGNATURE'],
        [{ name: 'a\u202eb' }, '400 BAD_APP_NAME'],
        [{ name: 'x'.repeat(61) }, '400 BAD_APP_NAME'],
        [{ account: '0x0' }, '400 BAD_ACCOUNT'],
        [{ timestamp: 'now' }, '400 BAD_TIMESTAMP'],
        [{ nonce: `0x${constants.PRIME.toString(16)}` }, '400 BAD_NONCE'],
        [{ signature: [] }, '400 BAD_SIGNATURE_FORMAT'],
        [{ signature: Array(301).fill('0x1') }, '400 BAD_SIGNATURE_FORMAT'],
        [{ signature: ['zz', '0x1'] }, '400 BAD_SIGNATURE_FORMAT'],
      ] as const)
        expect(await request({ body })).toBe(error);
      // The account panics; the address is no account.
      for (const code of [40, 21]) {
        chain.panic = code;
        expect(await request()).toBe('401 BAD_SIGNATURE');
      }
      chain.panic = 0;
      chain.deployed = false;
      expect(await request()).toBe('400 ACCOUNT_NOT_DEPLOYED');
      chain.deployed = true;
      // A session key of a Kamui account signs with four felts and must never own an app.
      chain.classHash = KAMUI_CLASS;
      expect(await request({ body: { signature: ['0x1', '0x2', '0x3', '0x4'] } })).toBe('400 BAD_SIGNATURE_FORMAT');
      expect(Number((await sql`SELECT COUNT(*) AS n FROM sponsor_apps`)[0].n)).toBe(0);
      expect(await request()).toBe('200 ok');
      expect(await request()).toBe('401 REPLAYED');
    }));

  test('off unless both settings are on', async () => {
    for (const options of [{ appSignup: false }, { storedApps: false }])
      await withApi(async ({ base }) => {
        expect(await failure(registerApp(base, wallet('0xa11'), SEPOLIA, 'Game'))).toBe('APPS_NOT_AVAILABLE');
      }, options);
  });

  test('/sponsor counts an app with a budget by app, and everything else by address', () =>
    withApi(async ({ sql, base, post }) => {
      const { appKey, token } = await registerApp(base, wallet('0xa11'), SEPOLIA, 'Game');
      // A valid outside execution with one call; without a preset registry it stops after the credential.
      const calldata = [
        '0x414e595f43414c4c4552',
        '0x1',
        '0x0',
        '0xffffffffff',
        '0x1',
        '0x2',
        '0x3',
        '0x0',
        '0x2',
        '0x1',
        '0x2',
      ];
      const sponsor = (secret = token) =>
        post('/sponsor', { account: '0x1', calldata }, credentials(appKey, secret)).then((r) => r.body.error);
      // No budget yet: the address limit (2) applies.
      expect([await sponsor(), await sponsor(), await sponsor()]).toEqual([
        'SPONSOR_DISABLED',
        'SPONSOR_DISABLED',
        'RATE_LIMITED',
      ]);
      expect((await readStoredApp(sql, appKey))?.owner).toBe('0xa11');
    }));

  test('an app that was accepted once has its own limit, and a wrong token does not use it', () =>
    withApi(async ({ sql, funding, base, post }) => {
      const { appKey, token } = await registerApp(base, wallet('0xa11'), SEPOLIA, 'Game');
      await updateStoredApp(sql, appKey, { limit: { txPerPeriod: 5 }, totalMaxFee: '1000', preset: 'none-such' });
      const calldata = [
        '0x414e595f43414c4c4552',
        '0x1',
        '0x0',
        '0xffffffffff',
        '0x1',
        '0x2',
        '0x3',
        '0x0',
        '0x2',
        '0x1',
        '0x2',
      ];
      const sponsor = (secret: string) =>
        post('/sponsor', { account: '0x1', calldata }, credentials(appKey, secret)).then((r) => r.body.error);
      const results = [];
      for (let i = 0; i < 6; i += 1) results.push(await sponsor(token));
      expect(results).toEqual([...Array(5).fill('PRESETS_UNAVAILABLE'), 'RATE_LIMITED']);
      // On mainnet a self-registered app without a preset is paid for nothing.
      await updateStoredApp(sql, appKey, { preset: null });
      const { SN_MAIN } = constants.StarknetChainId;
      const onMainnet = sponsorOutsideExecution(
        { account: '0x1', calldata },
        appKey,
        { funding, chainId: SN_MAIN } as any,
        token,
      );
      expect(await failure(onMainnet)).toBe('CALL_NOT_SPONSORED');
      // One place of the address's two is left.
      expect([await sponsor('wrong'), await sponsor('wrong')]).toEqual(['APP_AUTH_REQUIRED', 'RATE_LIMITED']);
    }));
});
