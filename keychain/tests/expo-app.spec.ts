// A phone app's trip (expo/kamui-expo), in a real browser: the app's start page, this keychain, and
// the way back. The browser says it is a phone and holds a passkey added on a computer. What stands
// in for the phone is the test: it opens the start page with the header the app sends, and reads
// the address the app would take over.
import { createServer } from 'node:http';
import { expect, test, type Page } from '@playwright/test';
import { popupRedirectUri, beginConnect, finishConnect, type KeyValueStore } from '../../sdk/src';
import { kamuiAppPages } from '../../expo/kamui-expo/src/server';
import { ACCOUNT, KEYCHAIN, installFakes, newWorld, signingIn, unfold } from './fakes';

const APP = 'http://localhost:5199';
const GAME = '0x2f8ce9fcc5f6e165ab5dcccf865c4c08e7d752d6b930938195683eef9f43dfc';

const pages = kamuiAppPages({
  keychainUrl: KEYCHAIN,
  appName: 'Example Game',
  ios: { appId: 'TEAM.example.game' },
  android: { packageName: 'example.game', sha256CertFingerprints: ['AA'] },
});

function memoryStore(): KeyValueStore {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

/** The app's request, addressed to its own start page as KamuiExpoWallet does. */
const startUrl = (store: KeyValueStore) =>
  beginConnect(
    {
      keychainUrl: `${APP}/kamui/start`,
      redirectUri: popupRedirectUri(`${APP}/kamui/return`),
      appName: 'Example Game',
      validUntil: Math.floor(Date.now() / 1000) + 3600,
      maxCalls: 20,
      calls: [{ to: GAME, entrypoint: 'move' }],
    },
    store,
  );

/** What the app's domain answers. `added` is what the phone's system adds to the request. */
const answer = (url: string, added: Record<string, string>, cookie = '') =>
  // Not the browser's other headers: the computer's own `sec-ch-ua-platform` would say it is no phone.
  pages(new Request(url, { headers: { cookie, ...added } }))!;

async function serveApp(page: Page, added: Record<string, string>) {
  await page.context().route(`${APP}/**`, async (route) => {
    const response = answer(route.request().url(), added);
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: await response.text(),
    });
  });
}

/** The same from a real server, for cookies and redirects, while `run` runs. */
async function withAppServer(added: Record<string, string>, run: () => Promise<void>) {
  const server = createServer(async (request, reply) => {
    const { pathname } = new URL(request.url!, APP);
    if (!pathname.startsWith('/kamui/')) return void reply.writeHead(404).end();
    const response = answer(`${APP}${request.url}`, added, request.headers.cookie);
    reply.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text());
  });
  await new Promise<void>((resolve) => server.listen(Number(new URL(APP).port), 'localhost', resolve));
  try {
    await run();
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test.describe('a phone app', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'uses the virtual authenticator of Chrome DevTools');

  test('connects with a passkey, without a login proof, and gets its answer at the return address', async ({
    page,
  }) => {
    const world = newWorld();
    await installFakes(page.context(), world);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });

    // On a computer: an account, and a passkey on it.
    await page.goto('/');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
    await unfold(page, 'Protect this account with a passkey');
    await page.getByRole('button', { name: "Add a passkey and keep this device's key" }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: /^Yes/ }).click();
    await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible();
    await unfold(page, 'Sign out');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: /^Yes/ }).click();
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    const visits = world.issuerVisits;

    // On the phone, from the app.
    await page.context().addInitScript(() => {
      Object.defineProperty(navigator, 'userAgentData', {
        value: { mobile: true, brands: [], platform: 'Android' },
        configurable: true,
      });
    });
    await serveApp(page, { 'x-kamui-app': '1', 'sec-ch-ua-platform': '"Android"' });
    const store = memoryStore();
    await page.goto(startUrl(store));
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Use a passkey' }).click();
    await expect(page.getByRole('heading', { name: 'Connection request' })).toBeVisible(signingIn);
    await expect(page.locator('.origin')).toHaveText(APP);
    await page.getByRole('button', { name: 'Approve' }).click();

    await page.waitForURL(/\/kamui\/return\?kamui_popup=1#kamui=/, signingIn);
    const back = page.url();
    expect(world.issuerVisits).toBe(visits);
    expect(world.sessions.size).toBe(1);
    // Where the phone did not take the address over, a tap hands the same answer to this app only.
    await expect(
      page.getByText('Kamui has finished. Example Game gets your answer when you go back to it.'),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: 'Tap to go back to Example Game' })).toHaveAttribute(
      'href',
      `${back.replace('http:', 'intent:')}#Intent;scheme=https;package=example.game;end`,
    );
    expect(finishConnect(new URL(back).hash, store)?.account).toBe(ACCOUNT);
  });

  test('a link to the start page from anywhere else goes no further', async ({ page }) => {
    await installFakes(page.context(), newWorld());
    await serveApp(page, {});
    await page.goto(startUrl(memoryStore()));
    await expect(page.getByText('This page opens from the Example Game app.')).toBeVisible();
    expect(new URL(page.url()).origin).toBe(APP);
  });

  test('iOS: only the app that receives the return address gets to the keychain', async ({ page }) => {
    await installFakes(page.context(), newWorld());
    const added = { 'x-kamui-app': '1' };
    const url = startUrl(memoryStore());
    const open = async () => {
      await page.goto('about:blank');
      await page.goto(url);
    };
    await withAppServer(added, async () => {
      // Any app can come this far. The request is dropped, and the proof is in the address.
      await open();
      await expect(page.getByText('Almost done.')).toBeVisible();
      expect(new URL(page.url()).origin).toBe(APP);
      const proof = new URL(page.url()).hash.replace('#kamui-app=', '');
      expect(proof).toMatch(/^[0-9a-f]{64}$/);

      // An app that was not handed the address, with a proof from another phone.
      added['x-kamui-app'] = 'cd'.repeat(32);
      await open();
      await expect(page.getByText('Almost done.')).toBeVisible();

      added['x-kamui-app'] = proof;
      await open();
      await page.waitForURL(`${KEYCHAIN}/**`);
      await expect(page.getByRole('button', { name: 'Use a passkey' })).toBeVisible();
    });
  });
});
