import { expect, test } from 'bun:test';
import { kamuiAppPages } from '../src/server';

const pages = kamuiAppPages({
  keychainUrl: 'https://sepolia.kamui.page',
  appName: 'My <game>',
  ios: { appId: 'TEAM.example.mygame' },
  android: { packageName: 'example.mygame', sha256CertFingerprints: ['AA:BB'] },
});
const get = (path: string, headers = {}) => pages(new Request(`https://mygame.example${path}`, { headers }));

test('the start page passes on only what the app itself opened', async () => {
  for (const kind of ['connect', 'execute', 'sign']) {
    const refused = get(`/kamui/start/${kind}`)!;
    expect(refused.status).toBe(403);
    expect(await refused.text()).not.toContain('<script');

    const served = get(`/kamui/start/${kind}`, { 'x-kamui-app': '1' })!;
    expect(served.status).toBe(200);
    expect(await served.text()).toContain(`location.replace("https://sepolia.kamui.page/${kind}" + location.hash)`);
  }
});

test('a start page is never cached, framed or run with a foreign script', async () => {
  const response = get('/kamui/start/connect', { 'x-kamui-app': '1' })!;
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('referrer-policy')).toBe('origin');
  const policy = response.headers.get('content-security-policy')!;
  expect(policy).toContain("frame-ancestors 'none'");
  const nonce = /'nonce-([^']+)'/.exec(policy)![1]!;
  expect(await response.text()).toContain(`<script nonce="${nonce}">`);
  const other = get('/kamui/start/connect', { 'x-kamui-app': '1' })!;
  expect(other.headers.get('content-security-policy')).not.toBe(policy);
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
