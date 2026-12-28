// Kamui: the routes together, driven as HTTP requests with fakes behind them: rate limits on
// every route that does work, the error mapping, /metrics, and what the logs hold.
import { describe, expect, test } from 'bun:test';
import { RpcError } from 'starknet';
import { temporaryJobs } from '../recovery/test-jobs';
import { JwksCache } from '../../jwk/verification';
import { HttpError } from '../../http';
import { MemoryLimiter } from '../../limiter';
import { setLogSink } from '../../log';
import { resetMetrics } from '../../metrics';
import { RegistryStore } from '../registry/store';
import { DEFAULT_MAX_FEE_PER_TX, MemoryFunding, type FundingLimit, type FundingPolicy } from '../sponsor/funding';
import { DEFAULT_LIMITS, buildApp, describeError, metricsResponse, parseLimits, type AppDeps, type RouteName } from './app';
import { shortStringFelt } from '../../short-string';
import { outsideExecutionCall } from '../../../../../sdk/src/outside';

const CLASS = '0x13c5e8166199db99e894da9e55ce642267e5258c42eae8851357747b6201fdc';
const ACCOUNT = '0x3ec3b3ead6762ecf0172e0d5e3f9df472e66608e3f483f300a784dc9652d193';
const CHAIN_ID = '0x534e5f5345504f4c4941';
const APP_KEY = 'kamui_app_test_0123456789abcdef';

function app(over: Partial<AppDeps> = {}, limits: Partial<Record<RouteName, { perClient: number; global: number }>> = {}) {
  const seen = { rpc: 0, issuer: 0, sent: 0, estimateFails: false, sendFails: undefined as Error | undefined };
  const provider: any = {
    getClassHashAt: async () => (seen.rpc++, CLASS),
    // The outside nonce is unused for /sponsor; every other read (an owner signature) is refused.
    callContract: async (c: { entrypoint: string }) => (seen.rpc++, [c.entrypoint === 'is_valid_outside_execution_nonce' ? '0x1' : '0x0']),
    getBlockNumber: async () => (seen.rpc++, 1000),
    waitForTransaction: async () => ({}),
  };
  const relayer: any = {
    estimateInvokeFee: async () => {
      if (seen.estimateFails) throw new RpcError({ code: 41, message: 'x', data: 'Kamui: invalid owner signature' } as any, 'starknet_estimateFee', {});
      return { overall_fee: 1000n, resourceBounds: {} };
    },
    execute: async () => { if (seen.sendFails) throw seen.sendFails; return (seen.sent++, { transaction_hash: '0xabc' }); },
  };
  const limiter = new MemoryLimiter();
  const ctx: any = {
    provider,
    relayer,
    classHash: CLASS,
    audiences: { 'https://accounts.google.com': 'aud' },
    deploysPerHour: 30,
    pepper: { mainnet: false },
    jwks: new JwksCache({ send: async () => (seen.issuer++, Response.json({ keys: [] })) }),
    limiter,
  };
  const wide: FundingLimit = { txPerPeriod: 1000, periodSeconds: 3600, perAccountPerPeriod: 1000, maxFeePerTx: DEFAULT_MAX_FEE_PER_TX, maxFeePerPeriod: DEFAULT_MAX_FEE_PER_TX * 1000n, perAccountMaxFeePerPeriod: DEFAULT_MAX_FEE_PER_TX * 1000n };
  const policy: FundingPolicy = {
    global: wide,
    operations: { sponsor: wide, deployment: wide, recovery: wide, wallet: wide },
    apps: { [APP_KEY]: { ...wide, name: 'demo', txPerPeriod: 1, credentialHash: 'a'.repeat(64) } },
    anonymous: wide,
    allowExternalPaymaster: true,
  };
  const funding = new MemoryFunding(policy, { requireCredentials: false });
  const built = buildApp({
    chain: 'SN_SEPOLIA',
    ctx,
    sponsor: { ...ctx, funding, chainId: CHAIN_ID },
    registry: { provider, classHash: CLASS, chainId: CHAIN_ID, store: new RegistryStore(':memory:') },
    limiter,
    limits: { ...DEFAULT_LIMITS, ...limits },
    ...over,
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}, ip = '203.0.113.1') =>
    built.handle(new Request(`http://api.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }), ip);
  const get = (path: string, headers: Record<string, string> = {}) => built.handle(new Request(`http://api.test${path}`, { headers }), '203.0.113.1');
  return { post, get, seen };
}

let sponsorNonces = 0;
/** A session-signed outside execution with a fresh SNIP-9 nonce: /sponsor pays for each nonce once. */
const sponsorBody = () => ({ account: ACCOUNT, calldata: outsideExecutionCall(ACCOUNT, [{ contractAddress: '0x456', entrypoint: 'transfer', calldata: ['0x789', '0x1', '0x0'] }], `0x${(++sponsorNonces).toString(16)}`, { executeBefore: 2_000_000_000 }, ['0x1', '0x2', '0x3', '0x4']).calldata as string[] });

/** A body that passes each route's field check and then fails early in its handler. */
const BODIES: Record<string, unknown> = {
  '/recover/status': { jobId: '0x' + 'a'.repeat(62) },
  '/recover': { jobId: '0x' + 'a'.repeat(62), jwt: 'a.b.c', account: ACCOUNT, newPubkey: '0x1', blinding: '0x2', pepper: '0x3', signature: ['0x1', '0x2'] },
  '/relay': { account: ACCOUNT, newPubkey: '0x1', proof: 'AAAA', signature: ['0x1', '0x2'], proofFacts: [] },
  '/deploy': { aud: 'not-ours', identity: '0x1' },
  get '/sponsor'() { return sponsorBody(); },
  '/wallet/sponsor': { account: ACCOUNT, calldata: ['0x1'] },
  '/wallet/upgrade/execute': { account: ACCOUNT, opId: '0x1', newClass: '0x2' },
  '/registry/sessions': { account: ACCOUNT, timestamp: 1, nonce: '0x1', signature: ['0x1', '0x2'], session: {} },
  '/registry/sessions/list': { account: ACCOUNT, timestamp: 1, nonce: '0x1', signature: ['0x1', '0x2'] },
  '/registry/sessions/remove': { account: ACCOUNT, timestamp: 1, nonce: '0x1', signature: ['0x1', '0x2'], publicKey: '0x1' },
};

async function quietly<T>(work: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const previous = setLogSink((line) => lines.push(line));
  try {
    return { result: await work(), lines };
  } finally {
    setLogSink(previous);
  }
}

describe('rate limits', () => {
  for (const [path, body] of Object.entries(BODIES)) {
    test(`${path}: a client over its limit is refused before any work, others are not`, async () => {
      const tight = { perClient: 2, global: 100 };
      const { post, seen } = app({}, { recover: tight, poll: tight, relay: tight, deploy: tight, sponsor: tight, registry: tight });
      await quietly(async () => {
        await post(path, body);
        await post(path, body);
        const before = { ...seen };
        const refused = await post(path, body);
        expect(refused.status).toBe(429);
        expect(await refused.json()).toEqual({ error: 'RATE_LIMITED' });
        expect(refused.headers.get('retry-after')).toBe('60');
        expect(seen).toEqual(before);
        expect((await post(path, body, {}, '203.0.113.2')).status).not.toBe(429);
      });
    });
  }

  test('the global limit holds across clients', async () => {
    const { post } = app({}, { sponsor: { perClient: 100, global: 3 } });
    await quietly(async () => {
      for (let i = 0; i < 3; i++) expect((await post('/sponsor', BODIES['/sponsor'], {}, `198.51.100.${i}`)).status).toBe(200);
      expect((await post('/sponsor', BODIES['/sponsor'], {}, '198.51.100.9')).status).toBe(429);
      // Another route has its own count.
      expect((await post('/deploy', BODIES['/deploy'], {}, '198.51.100.9')).status).toBe(410);
    });
  });

  test('finding #4: repeated malformed sponsor attempts from one client are throttled before any RPC work', async () => {
    const { post, seen } = app({}, { sponsor: { perClient: 5, global: 1000 } });
    seen.estimateFails = true;
    await quietly(async () => {
      for (let i = 0; i < 5; i++) expect((await post('/sponsor', BODIES['/sponsor'])).status).toBe(400);
      const rpcBefore = seen.rpc;
      for (let i = 0; i < 20; i++) expect((await post('/sponsor', BODIES['/sponsor'])).status).toBe(429);
      expect(seen.rpc).toBe(rpcBefore);
      // The rejected calls spent nothing: another client is sponsored.
      seen.estimateFails = false;
      expect((await post('/sponsor', BODIES['/sponsor'], {}, '203.0.113.50')).status).toBe(200);
    });
  });

  test('behind a trusted proxy the limit follows the forwarded client, not the proxy', async () => {
    const { post } = app({ trustedProxyHops: 1 }, { sponsor: { perClient: 1, global: 100 } });
    await quietly(async () => {
      const from = (client: string) => post('/sponsor', BODIES['/sponsor'], { 'x-forwarded-for': `9.9.9.9, ${client}` }, '10.0.0.1');
      expect((await from('203.0.113.7')).status).toBe(200);
      expect((await from('203.0.113.7')).status).toBe(429);
      expect((await from('203.0.113.8')).status).toBe(200);
    });
  });

  test('RATE_LIMITS is read strictly', () => {
    expect(parseLimits(undefined)).toEqual(DEFAULT_LIMITS);
    expect(parseLimits('recover=3/30, sponsor=60/1200')).toMatchObject({ recover: { perClient: 3, global: 30 }, sponsor: { perClient: 60, global: 1200 }, relay: DEFAULT_LIMITS.relay });
    expect(() => parseLimits('nothing=1/2')).toThrow();
    expect(() => parseLimits('recover=lots')).toThrow();
  });
});

describe('sponsor over HTTP', () => {
  test('the app key header selects the budget', async () => {
    const { post } = app();
    await quietly(async () => {
      const headers = { 'x-kamui-app-key': APP_KEY };
      expect(await (await post('/sponsor', BODIES['/sponsor'], headers)).json()).toEqual({ transaction_hash: '0xabc' });
      const spent = await post('/sponsor', BODIES['/sponsor'], headers);
      expect([spent.status, await spent.json()]).toEqual([429, { error: 'FUNDING_CAP' }]);
      // The budget's window slides: a retry can pass once the one debit in it leaves, about an hour from now.
      const retryAfter = Number(spent.headers.get('retry-after'));
      expect(retryAfter).toBeGreaterThan(3500);
      expect(retryAfter).toBeLessThanOrEqual(3600);
      expect((await post('/sponsor', BODIES['/sponsor'])).status).toBe(200);
      const unknown = await post('/sponsor', BODIES['/sponsor'], { 'x-kamui-app-key': 'kamui_app_nobody_0123456789' });
      expect([unknown.status, await unknown.json()]).toEqual([403, { error: 'UNKNOWN_APP_KEY' }]);
    });
  });
});

describe('answers', () => {
  test('errors are { error } with a status; unknown routes and methods are refused', async () => {
    const { post, get } = app();
    await quietly(async () => {
      const bad = await post('/recover', { jwt: 'x' });
      expect([bad.status, (await bad.json()).error]).toEqual([400, 'BAD_REQUEST']);
      const jwt = await post('/recover', BODIES['/recover']);
      expect([jwt.status, await jwt.json()]).toEqual([410, { error: 'CLIENT_PROVING_REQUIRED' }]);
      const stale = await post('/registry/sessions/list', BODIES['/registry/sessions/list']);
      expect([stale.status, await stale.json()]).toEqual([401, { error: 'STALE_TIMESTAMP' }]);
      expect((await get('/nope')).status).toBe(404);
      expect((await get('/recover')).status).toBe(405);
      expect((await post('/health/api', {})).status).toBe(405);
      expect(await (await get('/health/api')).json()).toMatchObject({ ok: true, chain: 'SN_SEPOLIA', sponsor: true, sponsor_without_credential: true, wallet: true });
    });
  });

  test('a relayer nonce the gateway refused is 503 RELAYER_BUSY with retry-after 1; other 503s keep 60', async () => {
    const { post, seen } = app();
    await quietly(async () => {
      seen.sendFails = new RpcError({ code: 52, message: 'nonce' } as any, 'starknet_addInvokeTransaction', {});
      const busy = await post('/sponsor', BODIES['/sponsor']);
      expect([busy.status, (await busy.json()).error, busy.headers.get('retry-after')]).toEqual([503, 'RELAYER_BUSY', '1']);
      seen.sendFails = new RpcError({ code: 54, message: 'balance' } as any, 'starknet_addInvokeTransaction', {});
      const unfunded = await post('/sponsor', BODIES['/sponsor']);
      expect([unfunded.status, (await unfunded.json()).error, unfunded.headers.get('retry-after')]).toEqual([503, 'RELAYER_UNFUNDED', '60']);
      seen.sendFails = new RpcError({ code: 63, message: 'unexpected' } as any, 'starknet_addInvokeTransaction', {});
      const node = await post('/sponsor', BODIES['/sponsor']);
      expect([node.status, (await node.json()).error, node.headers.get('retry-after')]).toEqual([502, 'RPC_ERROR', null]);
    });
  });

  test('only our own codes reach the client; an RPC or unknown error does not echo its text', () => {
    const rpc = new RpcError({ code: 1, message: 'boom', data: 'calldata 0xdeadbeef' } as any, 'starknet_call', { secret: '0xdeadbeef' });
    expect(describeError(rpc)).toEqual({ status: 502, error: 'RPC_ERROR' });
    // One of our names on a plain Error is a broken invariant: the client is told the name, and that it was not its fault.
    expect(describeError(new Error('FUNDING_DEBIT_INVALID'))).toEqual({ status: 500, error: 'FUNDING_DEBIT_INVALID' });
    expect(describeError(new HttpError(400, 'WRONG_ACCOUNT'))).toEqual({ status: 400, error: 'WRONG_ACCOUNT' });
    expect(describeError(new SyntaxError('Unexpected token eyJhbGciOi'))).toEqual({ status: 500, error: 'INTERNAL' });
    expect(describeError(new Error('The operation timed out'))).toEqual({ status: 502, error: 'UPSTREAM_UNAVAILABLE' });
  });
});

describe('metrics and logs', () => {
  test('/metrics reports requests, rate limits and sponsor decisions, and nothing from a request', async () => {
    resetMetrics();
    const { post } = app({}, { recover: { perClient: 1, global: 10 } });
    const marker = '0xfeedfacefeedface';
    const { lines } = await quietly(async () => {
      await post('/sponsor', BODIES['/sponsor']);
      await post('/recover', { ...(BODIES['/recover'] as object), pepper: marker, jwt: `${marker}.b.c` });
      await post('/recover', BODIES['/recover']);
      await post('/registry/sessions', { ...(BODIES['/registry/sessions'] as object), session: { origin: 'https://secret-site.example' } });
    });
    const response = metricsResponse();
    expect(response.headers.get('content-type')).toContain('text/plain');
    const text = await response.text();
    expect(text).toContain('kamui_http_requests_total{route="/sponsor",outcome="ok"} 1');
    expect(text).toContain('kamui_http_requests_total{route="/recover",outcome="rejected"} 1');
    expect(text).toContain('kamui_http_requests_total{route="/recover",outcome="rate_limited"} 1');
    expect(text).toContain('kamui_rate_limited_total{route="/recover",scope="client"} 1');
    expect(text).toContain('kamui_sponsor_decisions_total{budget="anonymous",decision="sponsored"} 1');
    expect(text).toContain('kamui_registry_requests_total{action="put",result="refused"} 1');
    for (const output of [text, lines.join('\n')]) {
      expect(output).not.toContain(marker);
      expect(output).not.toContain('203.0.113.1');
      expect(output).not.toContain('secret-site');
      expect(output).not.toContain(APP_KEY);
    }
    // The registry's log lines name no account.
    for (const line of lines.map((l) => JSON.parse(l)).filter((l) => String(l.route).startsWith('/registry'))) {
      expect(JSON.stringify(line)).not.toContain(ACCOUNT);
    }
    expect(lines.every((line) => !line.includes('\n') && typeof JSON.parse(line).event === 'string')).toBe(true);
    resetMetrics();
  });

  test('/metrics is not on the public port unless a token is set, and then needs it', async () => {
    expect((await app().get('/metrics')).status).toBe(404);
    expect(await (await app().get('/live')).json()).toEqual({ ok: true });
    const { get } = app({ metricsToken: 'scrape-me' });
    expect((await get('/metrics')).status).toBe(401);
    expect((await get('/metrics', { authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await get('/metrics', { authorization: 'Bearer scrape-me' })).status).toBe(200);
  });
});


test('an unresolved recovery blocks a shaped browser relay before any RPC or paid send, without hiding malformed input', async () => {
  const jobs = temporaryJobs();
  const request = { account: ACCOUNT, operation: 'deployment' as const, payload: ['test-token', '0x1', '0x2', '0x3', ['0x1', '0x2'], undefined, false] };
  jobs.submit('0x' + 'd'.repeat(62), request, () => new Promise(() => {}), () => ({ status: 500, error: 'INTERNAL' }));
  const { post, seen } = app({ recoveryJobs: jobs });
  const relay = { jobId: '0x' + 'e'.repeat(62), account: ACCOUNT, newPubkey: '0x1', signature: ['0x1', '0x2'], proof: Buffer.from('020400098446bd35fd2272efe19bf43aac7037b3b7e25e86d94170d95198245bbb8dc700', 'hex').toString('base64'), proofFacts: [
    shortStringFelt('PROOF2'), shortStringFelt('VIRTUAL_SNOS'), '0x1c7be3225dfb33359b3ba9ffbe1542b7da27879b6d89f47b967e512463fd324',
    shortStringFelt('VIRTUAL_SNOS0'), '0x1', '0x2', '0x57ed4d5e20d617d8cc087a5882eae4f71d005172326be6439b2e1fd8b4dc57', '0x1', '0x4',
  ] };
  const { result } = await quietly(() => post('/relay', relay));
  expect([result.status, await result.json()]).toEqual([409, { error: 'IN_PROGRESS' }]);
  expect(seen.rpc).toBe(0);
  expect(seen.sent).toBe(0);
  const { result: invalid } = await quietly(() => post('/relay', { ...relay, proofFacts: [] }));
  expect([invalid.status, await invalid.json()]).toEqual([400, { error: 'BAD_PROOF_FACTS' }]);
  expect(seen.rpc).toBe(0);
});


test('HTTP sponsorship forwards the approved server credential and never logs it', async () => {
  const credential = 'synthetic-server-fixture-credential';
  const lines: string[] = [];
  let reads = 0, sends = 0, debits = 0;
  const sponsor: any = {
    classHash: CLASS,
    chainId: CHAIN_ID,
    provider: { getClassHashAt: async () => { reads++; return CLASS; }, callContract: async () => ['0x1'] },
    relayer: { estimateInvokeFee: async () => ({ overall_fee: 10n, resourceBounds: { l1_gas: { max_amount: 0n, max_price_per_unit: 1n }, l2_gas: { max_amount: 2n, max_price_per_unit: 5n }, l1_data_gas: { max_amount: 0n, max_price_per_unit: 1n } } }), execute: async () => { sends++; return { transaction_hash: '0xabc' }; } },
    funding: { durable: true, authorizeApp: (key: string, token: string) => { if (key !== APP_KEY || token !== credential) throw new HttpError(403, 'APP_AUTH_REQUIRED'); }, debit: async () => { debits++; } },
  };
  const previous=setLogSink(line=>lines.push(line));
  try {
    const {post}=app({sponsor});
    expect((await post('/sponsor',BODIES['/sponsor'],{'x-kamui-app-key':APP_KEY})).status).toBe(403);
    expect(reads).toBe(0);
    expect((await post('/sponsor',BODIES['/sponsor'],{'x-kamui-app-key':APP_KEY,'x-kamui-sponsor-token':credential})).status).toBe(200);
    expect(reads).toBe(1);expect(debits).toBe(1);expect(sends).toBe(1);
    expect(lines.join('')).not.toContain(credential);
  } finally {setLogSink(previous);}
});


test('wallet maintenance HTTP path uses owner authorization and its separate funding kind without app credentials', async () => {
  const chainId='0x534e5f5345504f4c4941';
  const before='0x'+(Math.floor(Date.now()/1000)+600).toString(16);
  const calldata=[shortStringFelt('ANY_CALLER'),'0x42','0x0',before,'0x1',ACCOUNT,'0x'+BigInt((await import('starknet')).hash.getSelectorFromName('revoke_all_sessions')).toString(16),'0x0','0x2','0x1','0x2'];
  let debits=0,sends=0;
  const sponsor:any={
    classHash:CLASS, funding:{authorizeApp:()=>{throw Error('APP_AUTH_MUST_NOT_BE_USED');},debit:async(request:any)=>{expect(request.kind).toBe('wallet');debits++;}},
    provider:{getChainId:async()=>chainId,getClassHashAt:async()=>CLASS,callContract:async(call:any)=>call.entrypoint==='is_valid_signature'?[shortStringFelt('VALID')]:['0x1']},
    relayer:{estimateInvokeFee:async()=>({overall_fee:30n,resourceBounds:{l1_gas:{max_amount:1n,max_price_per_unit:10n},l2_gas:{max_amount:1n,max_price_per_unit:10n},l1_data_gas:{max_amount:1n,max_price_per_unit:10n}}}),execute:async()=>{sends++;return{transaction_hash:'0xabc'};}},
  };
  const {post}=app({sponsor});
  const response=await post('/wallet/sponsor',{account:ACCOUNT,calldata});
  expect(response.status).toBe(200);expect(debits).toBe(1);expect(sends).toBe(1);
});
