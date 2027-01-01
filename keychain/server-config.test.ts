import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { budgetWait, chunked, chainIdFelt, chainProfile, forwardedFor, hstsHeader, rpcChainCheck, keychainLocales, keychainOrigin, MAINNET_PROVER_RPC, MAINNET_PROVER_RPC_FALLBACK, PROVERS, proverSetting, SEPOLIA_PROVER_RPC, SEPOLIA_PROVER_RPC_FALLBACK, trustProxySetting, encoded } from './server-config';
import { ETH_TOKEN, STRK_TOKEN } from '@kamui/shared/account-classes';

test('local dev uses its listening port and public mode uses only the explicit HTTPS origin', () => {
  expect(keychainOrigin({ port: 5173 })).toEqual({ origin: 'http://localhost:5173', redirectUri: 'http://localhost:5173/callback' });
  expect(keychainOrigin({ port: 5183 })).toEqual({ origin: 'http://localhost:5183', redirectUri: 'http://localhost:5183/callback' });
  expect(keychainOrigin({ port: 5173, publicOrigin: 'https://sepolia.kamui.page' })).toEqual({
    origin: 'https://sepolia.kamui.page', redirectUri: 'https://sepolia.kamui.page/callback',
  });
  expect(keychainOrigin({ port: 5173, publicOrigin: 'https://sepolia.kamui.page/' }).redirectUri).toBe('https://sepolia.kamui.page/callback');
});

test('refuses callback injection, non-HTTPS URLs, credentials, IPs and paths', () => {
  for (const publicOrigin of [
    '', 'sepolia.kamui.page', 'http://sepolia.kamui.page', 'javascript:alert(1)',
    'https://localhost', 'https://app.localhost', 'https://127.0.0.1', 'https://[::1]', 'https://2130706433',
    'https://user:password@sepolia.kamui.page', 'https://sepolia.kamui.page/callback',
    'https://sepolia.kamui.page/another/path', 'https://sepolia.kamui.page/a/..', 'https://sepolia.kamui.page/..', 'https://sepolia.kamui.page?next=evil',
    'https://sepolia.kamui.page#evil', 'https://sepolia.kamui.page?', 'https://sepolia.kamui.page#',
    ' https://sepolia.kamui.page', 'https://sepolia.kamui.page\n', 'https://bad_host.kamui.page', 'https://sepolia.ka\nmui.page',
  ]) expect(() => keychainOrigin({ port: 5173, publicOrigin })).toThrow('KEYCHAIN_PUBLIC_ORIGIN');
});

test('rejects invalid listening ports before making a callback', () => {
  for (const port of [0, -1, 1.5, 65536, NaN, Infinity]) expect(() => keychainOrigin({ port })).toThrow('PORT');
});

test('served callback stays pinned when Host and forwarding headers are spoofed', async () => {
  // Reserve an unused local port, then let the separate server process bind it.
  const reservation = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('reserved') });
  const port = reservation.port!;
  reservation.stop(true);
  const child = Bun.spawn([process.execPath, 'server.ts'], {
    cwd: import.meta.dir,
    env: { ...process.env, PORT: String(port), KEYCHAIN_PUBLIC_ORIGIN: 'https://sepolia.kamui.page',
      GOOGLE_CLIENT_ID: 'test-google-client', APPLE_CLIENT_ID: 'test-apple-client',
      RPC_URL: 'https://rpc.example.test', PEPPER_URL: 'https://pepper.example.test',
      KAMUI_ACCOUNT_CLASS_HASH: '0x1', API_URL: 'http://127.0.0.1:5195' },
    stdout: 'ignore', stderr: 'ignore',
  });
  try {
    let response: Response | undefined;
    for (let i = 0; i < 100; i++) {
      try {
        response = await fetch(`http://127.0.0.1:${port}/config.json`, {
          headers: { host: 'attacker.invalid', 'x-forwarded-host': 'attacker.invalid', 'x-forwarded-proto': 'http' },
        });
        break;
      } catch { await Bun.sleep(20); }
    }
    if (!response) throw new Error('Test keychain server did not become ready');
    expect(response.status).toBe(200);
    const config = await response.json();
    expect(config.redirectUri).toBe('https://sepolia.kamui.page/callback');
    expect(config.googleClientId).toBe('test-google-client');
    expect(config.appleClientId).toBe('test-apple-client');
    const frameResponse = await fetch(`http://127.0.0.1:${port}/frame`);
    expect(frameResponse.status).toBe(404);
    // An unknown path is answered with the same security headers as a page, and no HSTS unless asked.
    for (const unknown of [frameResponse, await fetch(`http://127.0.0.1:${port}${PROVERS['v1.1.2'].assets}nope.wasm`)]) {
      expect([404, 503]).toContain(unknown.status);
      expect(unknown.headers.get('content-security-policy')).toBe(response.headers.get('content-security-policy'));
      expect(unknown.headers.get('x-content-type-options')).toBe('nosniff');
      expect(unknown.headers.get('referrer-policy')).toBe('no-referrer');
      expect(unknown.headers.get('cache-control')).toBe('no-store');
      expect(unknown.headers.get('strict-transport-security')).toBeNull();
    }
    expect(response.headers.get('strict-transport-security')).toBeNull();
  } finally {
    child.kill();
    await child.exited;
  }
}, 10_000);

test('KEYCHAIN_HSTS: off unless true, one year with subdomains and no preload when on', () => {
  expect(hstsHeader(undefined)).toBeNull();
  expect(hstsHeader('')).toBeNull();
  expect(hstsHeader('false')).toBeNull();
  expect(hstsHeader('true')).toBe('max-age=31536000; includeSubDomains');
  for (const bad of ['yes', '1', 'TRUE', ' true']) expect(() => hstsHeader(bad)).toThrow(/KEYCHAIN_HSTS/);
});

test('KEYCHAIN_HSTS=true puts Strict-Transport-Security on every response, 404s included', async () => {
  const reservation = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('reserved') });
  const port = reservation.port!;
  reservation.stop(true);
  const child = Bun.spawn([process.execPath, 'server.ts'], {
    cwd: import.meta.dir,
    env: { ...process.env, PORT: String(port), KEYCHAIN_PUBLIC_ORIGIN: 'https://sepolia.kamui.page', KEYCHAIN_HSTS: 'true',
      GOOGLE_CLIENT_ID: 'test-google-client', RPC_URL: 'https://rpc.example.test', PEPPER_URL: 'https://pepper.example.test',
      KAMUI_ACCOUNT_CLASS_HASH: '0x1', API_URL: 'http://127.0.0.1:5195' },
    stdout: 'ignore', stderr: 'ignore',
  });
  try {
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) {
      try { ready = (await fetch(`http://127.0.0.1:${port}/live`)).ok; } catch { await Bun.sleep(20); }
    }
    if (!ready) throw new Error('Test keychain server did not become ready');
    const hsts = 'max-age=31536000; includeSubDomains';
    for (const [path, statuses] of [['/', [200]], ['/config.json', [200]], ['/main.js', [200]], ['/live', [200]], ['/nope', [404]], ['/api/metrics', [404]], [`${PROVERS['v1.1.2'].assets}nope.wasm`, [404, 503]]] as const) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`);
      expect(statuses).toContain(response.status);
      expect(response.headers.get('strict-transport-security')).toBe(hsts);
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    }
  } finally {
    child.kill();
    await child.exited;
  }
}, 10_000);

// The page, its Workers and everything a Worker loads: one response without the headers and threads fail.
// Cross-Origin-Opener-Policy cuts the opener of popup mode, so only the page that proves has it, and
// only in a browser without Document-Isolation-Policy.
test.each([['v2.3.1', 'isolate-and-require-corp'], ['v2.3.0', 'isolate-and-require-corp'], ['v2.2.0', 'isolate-and-require-corp'], ['v2.1.0', 'isolate-and-require-corp'], ['v2.0.1', null], ['', null]])('KEYCHAIN_PROVER=%s: isolation headers on every response are %s', async (prover, policy) => {
  const reservation = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('reserved') });
  const port = reservation.port!;
  reservation.stop(true);
  const child = Bun.spawn([process.execPath, 'server.ts'], {
    cwd: import.meta.dir,
    env: { ...process.env, PORT: String(port), KEYCHAIN_PUBLIC_ORIGIN: 'https://sepolia.kamui.page', KEYCHAIN_PROVER: prover,
      GOOGLE_CLIENT_ID: 'test-google-client', RPC_URL: 'https://rpc.example.test', PEPPER_URL: 'https://pepper.example.test',
      KAMUI_ACCOUNT_CLASS_HASH: '0x1', API_URL: 'http://127.0.0.1:5195' },
    stdout: 'ignore', stderr: 'ignore',
  });
  try {
    let ready = false;
    for (let i = 0; i < 400 && !ready; i++) {
      try { ready = (await fetch(`http://127.0.0.1:${port}/live`)).ok; } catch { await Bun.sleep(20); }
    }
    if (!ready) throw new Error('Test keychain server did not become ready');
    const assets = PROVERS[proverSetting(prover)].assets;
    for (const path of ['/', '/connect', '/callback', '/config.json', '/main.js', '/execution-worker.js', '/prover-worker.js', '/style.css', '/live', '/nope', '/api/metrics', '/api/live', `${assets}public-prover-worker.mjs`, `${assets}prover-thread-worker.mjs`, `${assets}sequencer-prover.wasm`, `${assets}nope.wasm`]) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`);
      await response.body?.cancel();
      expect(response.headers.get('document-isolation-policy')).toBe(policy);
      expect(response.headers.get('cross-origin-embedder-policy')).toBe(policy && 'require-corp');
      expect(response.headers.get('cross-origin-opener-policy')).toBe(policy && path === '/callback' ? 'same-origin' : null);
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    }
    // The page's script is compressed at start, the prover's Wasm when the image is built.
    for (const acceptEncoding of ['gzip, br', 'gzip', 'br;q=0']) {
      const script = await fetch(`http://127.0.0.1:${port}/main.js`, { headers: { 'accept-encoding': acceptEncoding } });
      expect((await script.text()).length).toBeGreaterThan(1_000_000);
      expect(script.headers.get('vary')).toBe('accept-encoding');
      expect(script.headers.get('content-encoding')).toBe(acceptEncoding === 'gzip, br' ? 'br' : null);
    }
    const chromium = await fetch(`http://127.0.0.1:${port}/callback`, { headers: { 'sec-ch-ua': '"Chromium";v="159"' } });
    await chromium.body?.cancel();
    expect(chromium.headers.get('document-isolation-policy')).toBe(policy);
    expect(chromium.headers.get('cross-origin-opener-policy')).toBeNull();
  } finally {
    child.kill();
    await child.exited;
  }
}, 10_000);

test('a compressed copy goes only to a browser that takes Brotli', () => {
  const raw = new Uint8Array([1]), br = new Uint8Array([2]);
  const asking = (value?: string) => new Headers(value === undefined ? {} : { 'accept-encoding': value });
  for (const value of ['br', 'gzip, deflate, br, zstd', 'gzip;q=0.5, br;q=0.9']) {
    expect(encoded({ raw, br }, asking(value))).toEqual({ bytes: br, headers: { 'content-encoding': 'br', vary: 'accept-encoding' } });
  }
  for (const value of [undefined, '', 'gzip', 'br;q=0', 'br; q=0.0', 'brotli']) {
    expect(encoded({ raw, br }, asking(value))).toEqual({ bytes: raw, headers: { vary: 'accept-encoding' } });
  }
  expect(encoded({ raw }, asking('br'))).toEqual({ bytes: raw, headers: {} });
});

test('public proxy admits only reviewed API methods and exact paths', async () => {
  const { apiProxyAllowed, publicHttpsUrl } = await import('./server-config');
  expect(apiProxyAllowed('/relay', 'POST')).toBe(true);
  expect(apiProxyAllowed('/wallet/sponsor', 'POST')).toBe(true);
  expect(apiProxyAllowed('/wallet/sponsor', 'GET')).toBe(false);
  for (const path of ['/sponsor', '/apps/usage', '/apps/token/rotate', '/apps/pass', '/apps/signup', '/apps/token/reset']) {
    expect(apiProxyAllowed(path, 'POST')).toBe(true);
    expect(apiProxyAllowed(path, 'GET')).toBe(false);
  }
  expect(apiProxyAllowed('/wallet/upgrade/execute', 'POST')).toBe(true);
  expect(apiProxyAllowed('/recover/status', 'POST')).toBe(true);
  // Guardian recovery (initiate, finalize, clear) from recover-guardian.ts goes through this proxy.
  expect(apiProxyAllowed('/recovery/guardian', 'POST')).toBe(true);
  expect(apiProxyAllowed('/recovery/guardian', 'GET')).toBe(false);
  // A sign-in that waited is finished from login-waiting.ts through it too.
  expect(apiProxyAllowed('/recovery/login', 'POST')).toBe(true);
  expect(apiProxyAllowed('/recovery/login', 'GET')).toBe(false);
  expect(apiProxyAllowed('/health/api', 'GET')).toBe(true);
  for (const path of ['/metrics', '/metrics/', '/recover', '/deploy', '/registry/sessions/../metrics', '/relay?next=x', '//relay']) {
    expect(apiProxyAllowed(path, 'POST')).toBe(false);
  }
  expect(apiProxyAllowed('/relay', 'GET')).toBe(false);
  expect(apiProxyAllowed('/relay', 'PUT')).toBe(false);
  for (const value of [undefined, 'http://rpc.example', 'https://user:pass@rpc.example', 'https://rpc.example?api_key=example']) {
    expect(() => publicHttpsUrl(value, 'PUBLIC_RPC_URL')).toThrow('PUBLIC_RPC_URL_INVALID');
  }
});

test('proxy forwards a caller sponsor credential only to the routes of the app itself and strips upstream secret headers', async () => {
  const seen: (string | null)[] = [];
  const backend = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    if (request.url.endsWith('/relay')) return Response.json({ error: 'ACCOUNT_FUNDING_CAP' }, { status: 429, headers: { 'retry-after': '68400', 'set-cookie': 'must-not-forward' } });
    seen.push(request.headers.get('x-kamui-sponsor-token'));
    return Response.json({ ok: true }, { headers: { 'x-kamui-sponsor-token': 'must-not-reflect', 'set-cookie': 'must-not-forward' } });
  } });
  const reservation = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const port = reservation.port!; reservation.stop(true);
  const child = Bun.spawn([process.execPath, 'server.ts'], { cwd: import.meta.dir,
    env: { ...process.env, PORT: String(port), GOOGLE_CLIENT_ID:'fixture-google', KAMUI_ACCOUNT_CLASS_HASH:'0x1', API_URL:`http://127.0.0.1:${backend.port}` },
    stdout:'ignore', stderr:'ignore' });
  try {
    let ready = false;
    for (let i=0;i<100;i++) {
      try { const r=await fetch(`http://127.0.0.1:${port}/live`); if(r.ok){ready=true;break;} } catch {}
      await Bun.sleep(20);
    }
    if(!ready) throw Error('TEST_KEYCHAIN_UNAVAILABLE');
    for (const path of ['/api/sponsor','/api/apps/usage','/api/apps/token/rotate','/api/apps/pass','/api/wallet/sponsor','/api/registry/sessions/list']) {
      const response=await fetch(`http://127.0.0.1:${port}${path}`, { method:'POST', headers:{'x-kamui-sponsor-token':'fixture-server-token'},body:'{}' });
      expect(response.status).toBe(200);
      expect(response.headers.get('x-kamui-sponsor-token')).toBeNull();
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(await response.json()).toEqual({ok:true});
    }
    expect(seen).toEqual(['fixture-server-token','fixture-server-token','fixture-server-token','fixture-server-token',null,null]);
    // How long a spent budget lasts is the one upstream header that passes.
    const spent=await fetch(`http://127.0.0.1:${port}/api/relay`, { method:'POST', body:'{}' });
    expect(spent.status).toBe(429);
    expect(spent.headers.get('retry-after')).toBe('68400');
    expect(spent.headers.get('set-cookie')).toBeNull();
    expect((await fetch(`http://127.0.0.1:${port}/api/metrics`)).status).toBe(404);
  } finally { child.kill(); await child.exited; backend.stop(true); }
},10_000);

test('the wait of a 429 passes the proxy as digits only, and that of any other answer does not', () => {
  const wait = (status: number, value?: string) => budgetWait(new Response(null, { status, headers: value === undefined ? {} : { 'retry-after': value } }));
  expect(wait(429, '68400')).toEqual({ 'retry-after': '68400' });
  for (const [status, value] of [[429, undefined], [429, 'Mon, 28 Dec 2026 01:38:00 GMT'], [429, '-1'], [503, '60'], [200, '60']] as const) expect(wait(status, value)).toEqual({});
});

test('KEYCHAIN_TRUST_PROXY: production ignores X-Forwarded-For unless told, true appends, a number picks one hop', () => {
  expect(trustProxySetting(undefined, true)).toEqual({ mode: 'none' });
  expect(trustProxySetting('false', true)).toEqual({ mode: 'none' });
  expect(trustProxySetting('true', true)).toEqual({ mode: 'append' });
  expect(trustProxySetting('2', true)).toEqual({ mode: 'hops', hops: 2 });
  expect(trustProxySetting(undefined, false)).toEqual({ mode: 'append' });
  for (const bad of ['yes', '0', '10', '-1', ' 2']) expect(() => trustProxySetting(bad, true)).toThrow(/KEYCHAIN_TRUST_PROXY/);
});

test('forwarded address: lean host (Caddy, append) is unchanged', () => {
  expect(forwardedFor('203.0.113.7', '172.18.0.2', { mode: 'append' })).toBe('203.0.113.7, 172.18.0.2');
  expect(forwardedFor('6.6.6.6', '172.18.0.2', { mode: 'none' })).toBe('172.18.0.2');
  expect(forwardedFor(null, undefined, { mode: 'none' })).toBeUndefined();
});

test('forwarded address behind a Google load balancer (2): only the client, never a spoofed entry or the LB', () => {
  const lb = { mode: 'hops', hops: 2 } as const;
  expect(forwardedFor('203.0.113.7,34.111.1.1', '169.254.1.1', lb)).toBe('203.0.113.7');
  expect(forwardedFor('6.6.6.6, 203.0.113.7, 34.111.1.1', '169.254.1.1', lb)).toBe('203.0.113.7');
  expect(forwardedFor('34.111.1.1', '169.254.1.1', lb)).toBeUndefined();
  expect(forwardedFor(null, '169.254.1.1', lb)).toBeUndefined();
});

describe('chain profile', () => {
  const deployments = {
    PROVER_EXECUTOR_ADDRESS: '0xe1',
    SN_SEPOLIA_REGISTRY_ADDRESS: '0x5e',
    SN_SEPOLIA_KAMUI_ACCOUNT_CLASS_HASH: '0xc5',
    SN_MAIN_KAMUI_ACCOUNT_CLASS_HASH: '0xc1',
  };

  test('unset or SN_SEPOLIA is the Sepolia keychain, unchanged', () => {
    for (const env of [{}, { CHAIN_ID: 'SN_SEPOLIA' }, { CHAIN_ID: '' }]) {
      expect(chainProfile(env, deployments)).toEqual({
        chain: 'SN_SEPOLIA', browserProving: true,
        proverRpcUrl: SEPOLIA_PROVER_RPC, proverRpcFallbackUrl: SEPOLIA_PROVER_RPC_FALLBACK,
        proverExecutor: '0xe1', jwkRegistry: '0x5e', classHash: '0xc5', legacyClasses: [], sweepTokens: [STRK_TOKEN, ETH_TOKEN], nftCollections: [],
        defaultRpcUrl: 'https://sepolia.nodes.starknet.org/rpc/v0_10', ignored: [],
      });
    }
    expect(chainProfile({ PROVER_EXECUTOR_ADDRESS: '0x123', JWK_REGISTRY_ADDRESS: '0x456', KAMUI_ACCOUNT_CLASS_HASH: '0x789' }, deployments))
      .toMatchObject({ proverExecutor: '0x123', jwkRegistry: '0x456', classHash: '0x789' });
  });

  test('SN_MAIN without an executor turns browser proving off and reads the mainnet values', () => {
    const profile = chainProfile({ CHAIN_ID: 'SN_MAIN' }, deployments);
    expect(profile).toEqual({
      chain: 'SN_MAIN', browserProving: false, proverRpcUrl: '', proverRpcFallbackUrl: '',
      proverExecutor: '', jwkRegistry: '', classHash: '0xc1', legacyClasses: [], sweepTokens: [STRK_TOKEN, ETH_TOKEN], nftCollections: [], defaultRpcUrl: undefined, ignored: [],
    });
  });

  test('legacy classes are served next to the current one: on Sepolia they prove as it does, on mainnet only a production entry proves', () => {
    const registries = {
      '0xc1': { registry: '0xabc', production: true, executor: '0x123', note: 'current' },
      '0xc0': { registry: '0xaaa', production: true, executor: '0x122', note: 'the class before' },
      '0xc2': { registry: '0xdef', production: false, note: 'proof class' },
    };
    const sepolia = chainProfile({}, { ...deployments, SN_SEPOLIA_KAMUI_LEGACY_ACCOUNT_CLASS_HASHES: '0xc4, 0x00c5' });
    // The current class is never listed as legacy, however the file spells it.
    expect(sepolia.legacyClasses).toEqual([{ classHash: '0xc4', jwkRegistry: '0x5e', proverExecutor: '0xe1' }]);
    expect(chainProfile({ KAMUI_LEGACY_ACCOUNT_CLASS_HASHES: '' }, { ...deployments, SN_SEPOLIA_KAMUI_LEGACY_ACCOUNT_CLASS_HASHES: '0xc4' }).legacyClasses).toEqual([]);
    const mainnet = chainProfile({ CHAIN_ID: 'SN_MAIN', SN_MAIN_KAMUI_LEGACY_ACCOUNT_CLASS_HASHES: '0xc0,0xc2,0xc9', SN_MAIN_SWEEP_TOKENS: '0x77', SN_MAIN_NFT_COLLECTIONS: 'erc721:0x78' }, deployments, false, registries);
    expect(mainnet.legacyClasses).toEqual([
      { classHash: '0xc0', jwkRegistry: '0xaaa', proverExecutor: '0x122' },
      { classHash: '0xc2', jwkRegistry: '', proverExecutor: '' },
      { classHash: '0xc9', jwkRegistry: '', proverExecutor: '' },
    ]);
    expect(mainnet.sweepTokens).toEqual([STRK_TOKEN, ETH_TOKEN, '0x77']);
    expect(mainnet.nftCollections).toEqual([{ address: '0x78', standard: 'erc721' }]);
    expect(() => chainProfile({ CHAIN_ID: 'SN_MAIN', KAMUI_LEGACY_ACCOUNT_CLASS_HASHES: 'class' }, deployments, false, registries)).toThrow('KAMUI_LEGACY_ACCOUNT_CLASS_HASHES holds a value that is not a class hash');
  });

  // A production entry for the tests: the real table has none until the Foundation's class exists.
  const registries = {
    '0xc1': { registry: '0xabc', production: true, executor: '0x123', note: 'test production class' },
    '0xc2': { registry: '0xdef', production: false, note: 'test proof class' },
  };

  test('SN_MAIN never uses the Sepolia executor, registry or class, and names what it ignores', () => {
    const profile = chainProfile({ CHAIN_ID: 'SN_MAIN', PROVER_EXECUTOR_ADDRESS: '0x123' }, { ...deployments, SN_MAIN_KAMUI_ACCOUNT_CLASS_HASH: undefined, SN_MAIN_REGISTRY_ADDRESS: '0x77' }, false, registries);
    expect(profile).toMatchObject({ browserProving: false, proverExecutor: '', jwkRegistry: '', classHash: undefined, ignored: ['PROVER_EXECUTOR_ADDRESS'] });
    // A class not in the table never proves, and its registry setting cannot be checked: ignored.
    expect(chainProfile({ CHAIN_ID: 'SN_MAIN', PROVER_EXECUTOR_ADDRESS: '0x123', JWK_REGISTRY_ADDRESS: '0xabc', KAMUI_ACCOUNT_CLASS_HASH: '0xc9' }, deployments, false, registries))
      .toMatchObject({ browserProving: false, jwkRegistry: '', classHash: '0xc9', ignored: ['PROVER_EXECUTOR_ADDRESS', 'JWK_REGISTRY_ADDRESS'] });
  });

  test('SN_MAIN proves in the browser only for a production class, against the registry and executor the class pins', () => {
    const on = { CHAIN_ID: 'SN_MAIN' };
    const full = {
      chain: 'SN_MAIN', browserProving: true,
      proverRpcUrl: MAINNET_PROVER_RPC, proverRpcFallbackUrl: MAINNET_PROVER_RPC_FALLBACK,
      proverExecutor: '0x123', jwkRegistry: '0xabc', classHash: '0xc1', legacyClasses: [], sweepTokens: [STRK_TOKEN, ETH_TOKEN], nftCollections: [], defaultRpcUrl: undefined, ignored: [],
    };
    // Unset executor and registry take the table's values; the same values written another way are accepted.
    expect(chainProfile(on, deployments, false, registries)).toEqual(full);
    expect(chainProfile({ ...on, PROVER_EXECUTOR_ADDRESS: '0x0123', JWK_REGISTRY_ADDRESS: '0x0ABC' }, deployments, false, registries)).toEqual(full);
    // A non-production class (Carlos's proof class) never proves.
    expect(chainProfile({ ...on, PROVER_EXECUTOR_ADDRESS: '0x123', KAMUI_ACCOUNT_CLASS_HASH: '0xc2' }, deployments, false, registries).browserProving).toBe(false);
  });

  test('SN_MAIN refuses to start when PROVER_EXECUTOR_ADDRESS names another executor than the class pins', () => {
    for (const PROVER_EXECUTOR_ADDRESS of ['0x124', '0x0', '123']) {
      expect(() => chainProfile({ CHAIN_ID: 'SN_MAIN', PROVER_EXECUTOR_ADDRESS }, deployments, false, registries)).toThrow('CLASS_EXECUTOR_MISMATCH');
    }
    // A production entry without an executor never proves.
    const noExecutor = { '0xc1': { registry: '0xabc', production: true, note: 'no executor yet' } };
    expect(chainProfile({ CHAIN_ID: 'SN_MAIN' }, deployments, false, noExecutor).browserProving).toBe(false);
  });

  test('SN_MAIN refuses to start when JWK_REGISTRY_ADDRESS names another registry than the class trusts', () => {
    expect(() => chainProfile({ CHAIN_ID: 'SN_MAIN', PROVER_EXECUTOR_ADDRESS: '0x123', JWK_REGISTRY_ADDRESS: '0x77' }, deployments, false, registries)).toThrow('CLASS_REGISTRY_MISMATCH JWK_REGISTRY_ADDRESS');
    expect(() => chainProfile({ CHAIN_ID: 'SN_MAIN', JWK_REGISTRY_ADDRESS: '0xabc', KAMUI_ACCOUNT_CLASS_HASH: '0xc2' }, deployments, false, registries)).toThrow('CLASS_REGISTRY_MISMATCH');
    // The real table: the proof class 0x10af… trusts only the test registry, and never proves.
    const proofClass = '0x10af11fa59a86e922eb295d89e70b49f98ef23a5afdab11ba0fa25b0e6152d0';
    expect(() => chainProfile({ CHAIN_ID: 'SN_MAIN', KAMUI_ACCOUNT_CLASS_HASH: proofClass, JWK_REGISTRY_ADDRESS: '0x1234' }, deployments)).toThrow('CLASS_REGISTRY_MISMATCH');
    expect(chainProfile({ CHAIN_ID: 'SN_MAIN', KAMUI_ACCOUNT_CLASS_HASH: proofClass, PROVER_EXECUTOR_ADDRESS: '0x123' }, deployments).browserProving).toBe(false);
  });

  test('the class table is shared between the keychain and the API via @kamui/shared', async () => {
    const shared = await import('@kamui/shared/class-registry');
    expect(shared.SN_MAIN_CLASS_REGISTRIES).toBeDefined();
  });

  test('the mainnet prover endpoints are the pinned transport\'s mainnet allow-list', async () => {
    const { RPC_NETWORKS } = await import('./prover/anchored-rpc.mjs');
    expect(RPC_NETWORKS.mainnet.chainId).toBe('0x534e5f4d41494e');
    expect([...RPC_NETWORKS.mainnet.endpoints]).toEqual([MAINNET_PROVER_RPC, MAINNET_PROVER_RPC_FALLBACK]);
    expect([...RPC_NETWORKS.sepolia.endpoints]).toEqual([SEPOLIA_PROVER_RPC, SEPOLIA_PROVER_RPC_FALLBACK]);
  });

  test('chain-prefixed values are read from the environment before deployments.env, after the generic names', () => {
    const env = { CHAIN_ID: 'SN_MAIN', SN_MAIN_KAMUI_ACCOUNT_CLASS_HASH: '0xe1', SN_MAIN_REGISTRY_ADDRESS: '0xe2' };
    // The production image has no deployments.env: the prefixed environment names alone are enough.
    // On mainnet the registry comes from the class (class-registry.ts), never from these settings.
    expect(chainProfile(env, {})).toMatchObject({ classHash: '0xe1', jwkRegistry: '' });
    expect(chainProfile(env, deployments)).toMatchObject({ classHash: '0xe1', jwkRegistry: '' });
    expect(chainProfile({ ...env, KAMUI_ACCOUNT_CLASS_HASH: '0xf1' }, deployments))
      .toMatchObject({ classHash: '0xf1' });
    expect(chainProfile({ CHAIN_ID: 'SN_SEPOLIA', SN_SEPOLIA_REGISTRY_ADDRESS: '0xe6' }, deployments).jwkRegistry).toBe('0xe6');
    // A prefixed class in the table is bound like the generic one.
    expect(chainProfile({ CHAIN_ID: 'SN_MAIN', SN_MAIN_KAMUI_ACCOUNT_CLASS_HASH: '0xc1' }, {}, false, registries))
      .toMatchObject({ browserProving: true, jwkRegistry: '0xabc' });
    expect(chainProfile({ CHAIN_ID: 'SN_SEPOLIA', SN_SEPOLIA_KAMUI_ACCOUNT_CLASS_HASH: '0xe5' }, deployments).classHash).toBe('0xe5');
    // Another chain's prefixed names are never read.
    expect(chainProfile({ CHAIN_ID: 'SN_MAIN', SN_SEPOLIA_KAMUI_ACCOUNT_CLASS_HASH: '0xe5' }, {}).classHash).toBeUndefined();
  });

  test('any other chain is refused', () => {
    for (const CHAIN_ID of ['SN_GOERLI', 'sn_main', '0x534e5f4d41494e']) expect(() => chainProfile({ CHAIN_ID }, deployments)).toThrow('CHAIN_ID must be SN_SEPOLIA or SN_MAIN');
  });

  test('production requires CHAIN_ID: a container that lost it does not start as Sepolia', () => {
    for (const CHAIN_ID of [undefined, '']) expect(() => chainProfile({ CHAIN_ID }, deployments, true)).toThrow('CHAIN_ID is required in production');
    expect(chainProfile({ CHAIN_ID: 'SN_SEPOLIA' }, deployments, true).chain).toBe('SN_SEPOLIA');
    expect(chainProfile({ CHAIN_ID: 'SN_MAIN' }, deployments, true).chain).toBe('SN_MAIN');
    expect(chainProfile({}, deployments, false).chain).toBe('SN_SEPOLIA');
  });
});

describe('public RPC chain check', () => {
  const node = (result: unknown, status = 200) => (async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), { status })) as unknown as typeof fetch;
  test('chain names as felts', () => {
    expect(chainIdFelt('SN_MAIN')).toBe('0x534e5f4d41494e');
    expect(chainIdFelt('SN_SEPOLIA')).toBe('0x534e5f5345504f4c4941');
  });
  test('the node on the configured chain matches, another chain is a mismatch', async () => {
    expect(await rpcChainCheck('https://rpc.test', 'SN_MAIN', node('0x534e5f4d41494e'))).toBe('match');
    expect(await rpcChainCheck('https://rpc.test', 'SN_MAIN', node('0x534e5f5345504f4c4941'))).toBe('mismatch');
    expect(await rpcChainCheck('https://rpc.test', 'SN_SEPOLIA', node('0x534e5f4d41494e'))).toBe('mismatch');
  });
  test('an unreachable node or a malformed answer is unavailable, not a verdict', async () => {
    expect(await rpcChainCheck('https://rpc.test', 'SN_MAIN', (async () => { throw Error('down'); }) as unknown as typeof fetch)).toBe('unavailable');
    for (const result of [undefined, null, 'SN_MAIN', 42, '0x']) expect(await rpcChainCheck('https://rpc.test', 'SN_MAIN', node(result))).toBe('unavailable');
    expect(await rpcChainCheck('https://rpc.test', 'SN_MAIN', (async () => new Response('not json')) as unknown as typeof fetch)).toBe('unavailable');
  });
  test('only starknet_chainId is sent, to the given URL', async () => {
    const seen: { url: string; body: unknown }[] = [];
    await rpcChainCheck('https://rpc.test/v0_10', 'SN_MAIN', (async (url: string, init: RequestInit) => { seen.push({ url, body: JSON.parse(String(init.body)) }); return new Response(JSON.stringify({ result: '0x534e5f4d41494e' })); }) as unknown as typeof fetch);
    expect(seen).toEqual([{ url: 'https://rpc.test/v0_10', body: { jsonrpc: '2.0', id: 1, method: 'starknet_chainId', params: [] } }]);
  });
});

test('prover assets stream without a Content-Length, so Cloud Run serves files over 32 MiB', async () => {
  // Larger than Cloud Run's 32 MiB cap on fixed-length responses, and not a multiple of 1 MiB.
  const bytes = new Uint8Array(33 * 1024 * 1024 + 12_345);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + (i >> 11)) & 0xff;
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(chunked(bytes)) });
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBeNull();
    expect(response.headers.get('transfer-encoding')).toBe('chunked');
    const received = new Uint8Array(await response.arrayBuffer());
    expect(received.byteLength).toBe(bytes.byteLength);
    expect(createHash('sha256').update(received).digest('hex')).toBe(createHash('sha256').update(bytes).digest('hex'));
  } finally { server.stop(true); }
});

test('chunked yields every byte once, in views of the given size, and closes on an empty input', async () => {
  const read = async (stream: ReadableStream<Uint8Array>) => { const parts: number[] = []; for await (const part of stream) parts.push(part.byteLength); return parts; };
  expect(await read(chunked(new Uint8Array(10), 4))).toEqual([4, 4, 2]);
  expect(await read(chunked(new Uint8Array(8), 4))).toEqual([4, 4]);
  expect(await read(chunked(new Uint8Array(0), 4))).toEqual([]);
});

test('/config.json lists the reviewed languages, English first, and an unreviewed one only where the operator turned it on', async () => {
  const { availableLocales, setLocale, currentLocale } = await import('./src/i18n');
  const locales = keychainLocales(undefined);
  expect(locales[0]).toBe('en');
  expect(locales).toEqual(['en', 'es']);
  expect(locales).toEqual(availableLocales());
  expect(keychainLocales('')).toEqual(['en', 'es']);
  // The Arabic table awaits its native review: served only with KAMUI_UNREVIEWED_LOCALES=ar.
  expect(keychainLocales('ar')).toEqual(['en', 'es', 'ar']);
  expect(keychainLocales(' ar, ')).toEqual(['en', 'es', 'ar']);
  expect(() => keychainLocales('he')).toThrow(/KAMUI_UNREVIEWED_LOCALES names a language with no unreviewed table: he/);
  expect(() => keychainLocales('es')).toThrow(/no unreviewed table: es/);
  for (const locale of keychainLocales('ar')) {
    setLocale(locale);
    expect(currentLocale()).toBe(locale);
  }
  setLocale('en');
});
