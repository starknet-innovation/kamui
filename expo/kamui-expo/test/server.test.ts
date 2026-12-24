import { expect, test } from 'bun:test';
import { kamuiAppPages } from '../src/server';

const pages = kamuiAppPages({
  keychainUrl: 'https://sepolia.kamui.page',
  appName: 'My <game>',
  ios: { appId: 'TEAM.example.mygame' },
  android: { packageName: 'example.mygame', sha256CertFingerprints: ['AA:BB'] },
});
const ANDROID = { 'x-kamui-app': '1', 'sec-ch-ua-platform': '"Android"' };
const get = (path: string, headers = {}) => pages(new Request(`https://mygame.example${path}`, { headers }));

test('the start page passes on only what the app itself opened', async () => {
  for (const kind of ['connect', 'execute', 'sign']) {
    const refused = get(`/kamui/start/${kind}`)!;
    expect(refused.status).toBe(403);
    expect(await refused.text()).not.toContain('<script');

    const served = get(`/kamui/start/${kind}`, ANDROID)!;
    expect(served.status).toBe(200);
    expect(await served.text()).toContain(`location.replace("https://sepolia.kamui.page/${kind}" + location.hash)`);
  }
});

test('a start page is never cached, framed or run with a foreign script', async () => {
  const response = get('/kamui/start/connect', ANDROID)!;
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('referrer-policy')).toBe('origin');
  const policy = response.headers.get('content-security-policy')!;
  expect(policy).toContain("frame-ancestors 'none'");
  const nonce = /'nonce-([^']+)'/.exec(policy)![1]!;
  expect(await response.text()).toContain(`<script nonce="${nonce}">`);
  const other = get('/kamui/start/connect', ANDROID)!;
  expect(other.headers.get('content-security-policy')).not.toBe(policy);
});

test('iOS: serves only the app that received the proof of this very browser', async () => {
  for (const kind of ['connect', 'execute', 'sign']) {
    const path = `/kamui/start/${kind}`;
    const paired = get(path, { 'x-kamui-app': '1' })!;
    expect(paired.status).toBe(302);
    expect(await paired.text()).toBe('');
    const [address, proof] = paired.headers.get('location')!.split('#kamui-app=');
    expect(address).toBe('/kamui/return');
    expect(proof).toMatch(/^[0-9a-f]{64}$/);
    const cookie = `__Host-kamui-app=${proof}`;
    expect(paired.headers.get('set-cookie')).toBe(
      `${cookie}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=34560000`,
    );
    expect(get(path, { 'x-kamui-app': proof, cookie: `a=b; ${cookie}` })!.status).toBe(200);

    // A malicious app: no proof, a guess, or one an attacker's own phone was given.
    const foreign = 'cd'.repeat(32);
    for (const headers of [
      { 'x-kamui-app': '1', cookie },
      { 'x-kamui-app': foreign, cookie },
      { 'x-kamui-app': proof },
      { 'x-kamui-app': '', cookie: '__Host-kamui-app=' },
    ]) {
      expect(get(path, headers)!.status).toBe(302);
    }
    // The browser keeps its proof, so a malicious app cannot undo the pairing of the real one.
    expect(get(path, { 'x-kamui-app': '1', cookie })!.headers.get('location')).toBe(`/kamui/return#kamui-app=${proof}`);
    // A plain link, even in a paired browser.
    expect(get(path, { cookie })!.status).toBe(403);
  }
});

test('Android: recognises Chrome set to desktop sites, and no other system', () => {
  const ask = (platform: string) =>
    get('/kamui/start/connect', { 'x-kamui-app': '1', 'sec-ch-ua-platform': platform })!.status;
  expect(ask('"Linux"')).toBe(200);
  for (const platform of ['"macOS"', '"iOS"', '"Windows"', 'Android', '']) expect(ask(platform)).toBe(302);
});

test('an app for one platform has no way in through the other', () => {
  const base = { keychainUrl: 'https://sepolia.kamui.page', appName: 'x' };
  const ask = (serve: ReturnType<typeof kamuiAppPages>, headers: Record<string, string>) =>
    serve(new Request('https://mygame.example/kamui/start/connect', { headers }))!.status;
  const iosOnly = kamuiAppPages({ ...base, ios: { appId: 'TEAM.example.mygame' } });
  const androidOnly = kamuiAppPages({
    ...base,
    android: { packageName: 'example.mygame', sha256CertFingerprints: ['AA:BB'] },
  });
  expect(ask(iosOnly, ANDROID)).toBe(302);
  expect(ask(androidOnly, { 'x-kamui-app': '1' })).toBe(403);
});

test('the return page names the one app that may take the answer', async () => {
  const html = await get('/kamui/return?kamui_popup=1')!.text();
  expect(html).toContain('package=example.mygame;end');
  expect(html).toContain('My &#60;game&#62;');
  expect(html).not.toContain('My <game>');
});

test('the association files allow the return and nothing else', async () => {
  expect(await get('/.well-known/apple-app-site-association')!.json()).toEqual({
    webcredentials: { apps: ['TEAM.example.mygame'] },
  });
  const [statement] = await get('/.well-known/assetlinks.json')!.json();
  expect(statement.relation).toEqual([
    'delegate_permission/common.handle_all_urls',
    'delegate_permission/common.use_as_origin',
  ]);
  expect(statement.target).toEqual({
    namespace: 'android_app',
    package_name: 'example.mygame',
    sha256_cert_fingerprints: ['AA:BB'],
  });
});

test('leaves every other request to the app, and wants an https keychain', () => {
  for (const path of ['/', '/kamui/start/other', '/kamui/start', '/kamui/return/x']) expect(get(path)).toBeNull();
  expect(pages(new Request('https://mygame.example/kamui/return', { method: 'POST' }))).toBeNull();
  expect(() => kamuiAppPages({ keychainUrl: 'http://sepolia.kamui.page', appName: 'x' })).toThrow('https');
});
