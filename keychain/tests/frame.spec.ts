// Frame mode (sdk/src/frame.ts, src/frame.ts) in Chrome: an app page that runs the SDK embeds the
// keychain in a hidden iframe, posts its requests into it and gets the answers back, with no
// reload and no popup. The app is on another site than the keychain (127.0.0.1 against
// localhost). A browser gives such a frame storage of its own, so the keychain signs in inside it
// with a passkey, or borrows the page's storage through the Storage Access API; Playwright's
// Chrome, though, runs with third-party storage partitioning turned off, so here the frame sees
// the storage of the keychain's own pages, as a browser granting storage access would show it.
// The partitioned paths are exercised on a device that has forgotten its key. Everything outside
// the keychain is faked as in the other tests.
//
// The app is a real server here, not a route: Chrome counts a page answered by a route as public
// and refuses to let it embed a loopback server (its local network access check).
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { toFragment } from '../../sdk/src';
import { ACCOUNT, KEYCHAIN, RPC, installFakes, newWorld, selectorOf, type World } from './fakes';

const APP_PORT = 5197;
const APP = `http://127.0.0.1:${APP_PORT}`;
const GAME = '0x2f8ce9fcc5f6e165ab5dcccf865c4c08e7d752d6b930938195683eef9f43dfc';
const FRAME = 'iframe[title="Kamui"]';

test.skip(({ browserName }) => browserName !== 'chromium', 'frame mode is exercised in Chrome: the virtual authenticator and the Storage Access API handle are Chrome features');

let bundle = '';
let appServer: Server;
test.beforeAll(async () => {
  const out = mkdtempSync(join(tmpdir(), 'kamui-frame-app-'));
  try {
    execFileSync(process.env.BUN ?? 'bun', ['build', fileURLToPath(new URL('./frame-app.ts', import.meta.url)), '--target=browser', '--outfile', join(out, 'app.js')], { stdio: 'pipe' });
    bundle = readFileSync(join(out, 'app.js'), 'utf8');
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
  appServer = createServer((request, response) => {
    if (request.url === '/app.js') {
      response.writeHead(200, { 'content-type': 'text/javascript' });
      return response.end(bundle);
    }
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<!doctype html><title>app</title><p>app</p><script type="module" src="/app.js"></script>');
  });
  await new Promise<void>((resolve) => appServer.listen(APP_PORT, '127.0.0.1', resolve));
});
// On the browsers the suite skips, beforeAll never ran and there is no server to close.
test.afterAll(() => new Promise<void>((resolve) => (appServer ? appServer.close(() => resolve()) : resolve())));

/** A platform authenticator with resident keys, for the whole tab, frames included. */
async function authenticator(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
}

async function confirm(page: Page) {
  const box = page.getByRole('alertdialog');
  await box.getByRole('button', { name: /^Yes/ }).click();
  await expect(box).toHaveCount(0);
}

/**
 * The fakes, a sign-in at the keychain as a page (with a passkey added when asked), and the app's
 * page, which runs the SDK and is marked so that a reload would show.
 */
async function setup(context: BrowserContext, page: Page, { passkey = false, forget = false } = {}): Promise<World> {
  const world = newWorld();
  await installFakes(context, world);
  await authenticator(page);
  await page.goto(`${KEYCHAIN}/`);
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible();
  if (passkey) {
    await page.getByRole('button', { name: 'Add a passkey and keep this device key' }).click();
    await confirm(page);
    await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible();
  }
  if (forget) {
    // The device key leaves this browser; the passkey, if any, stays an owner of the account.
    await page.getByRole('button', { name: 'Forget this device' }).click();
    await confirm(page);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  }
  await page.goto(`${APP}/`);
  await page.waitForFunction(() => 'kamui' in window);
  await page.evaluate(() => void ((window as any).neverReloaded = true));
  return world;
}

/** The app starts a request in the frame and keeps the outcome in `window.outcome`. */
async function start(page: Page, call: 'connect' | 'execute', frameOptions: Record<string, unknown> = {}) {
  await page.evaluate(
    ({ call, keychainUrl, redirectUri, game, frameOptions }) => {
      const kamui = (window as any).kamui;
      const controller = new AbortController();
      (window as any).controller = controller;
      const options = { ...frameOptions, signal: controller.signal };
      delete (window as any).outcome;
      const request =
        call === 'connect'
          ? kamui.connectWithFrame(
              { keychainUrl, redirectUri, appName: 'Example Game', validUntil: Math.floor(Date.now() / 1000) + 3600, maxCalls: 20, calls: [{ to: game, entrypoint: 'move' }] },
              sessionStorage,
              options,
            )
          : kamui.executeWithFrame({ keychainUrl, redirectUri, appName: 'Example Game', calls: [{ contractAddress: game, entrypoint: 'move', calldata: ['0x1'] }] }, options);
      request.then(
        (value: unknown) => ((window as any).outcome = { ok: true, value }),
        (error: Error & { code?: string }) => ((window as any).outcome = { ok: false, message: error.message, code: error.code }),
      );
    },
    { call, keychainUrl: KEYCHAIN, redirectUri: `${APP}/`, game: GAME, frameOptions },
  );
}

async function outcome(page: Page) {
  await page.waitForFunction(() => 'outcome' in window, null, { polling: 50 });
  return page.evaluate(() => (window as any).outcome);
}

/**
 * Chrome drops clicks into a cross-origin frame for about half a second after the frame appears
 * (as measured here: a click within ~300 ms of the request showing is lost, with no pointer event
 * reaching the frame and no error anywhere; one after ~450 ms lands). This looks like Chromium
 * discarding input to a cross-origin frame that has just appeared or moved, a clickjacking guard.
 * A person does not click that fast; a test that clicks a button that is not held (Deny, Cancel,
 * the sign-in ones) right after the frame shows waits it out first. Consent buttons are held
 * longer than this anyway.
 */
async function afterFrameAppears(page: Page) {
  await page.waitForTimeout(600);
}

/**
 * Holds the requests to `url` that `match` picks, until `release` is called; the fakes then answer
 * them. `reached` settles when the first one arrives.
 */
async function hold(context: BrowserContext, url: string | RegExp | ((url: URL) => boolean), match: (body: any) => boolean = () => true) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let arrived!: () => void;
  const reached = new Promise<void>((resolve) => (arrived = resolve));
  await context.route(url, async (route) => {
    let body: unknown = null;
    try {
      body = route.request().postDataJSON();
    } catch { /* no JSON body */ }
    if (route.request().method() !== 'OPTIONS' && match(body)) {
      arrived();
      await released;
    }
    await route.fallback();
  });
  return { reached, release };
}

const rpcUrl = (url: URL) => url.href.startsWith(`${RPC}/`) || url.href === 'https://sepolia.nodes.starknet.org/rpc/v0_10';

/** Whether a JSON-RPC body (one call or a batch) reads `entrypoint` from a contract. */
const readsEntrypoint = (entrypoint: string) => (body: any) =>
  (Array.isArray(body) ? body : [body]).some((call: any) => {
    if (call?.method !== 'starknet_call') return false;
    const request = call.params?.request ?? call.params?.[0];
    return request && BigInt(request.entry_point_selector) === selectorOf(entrypoint);
  });

/** Clicks a consent button: held while it appears and until it is wholly in view, then live. */
async function consent(page: Page, name: string) {
  const button = page.frameLocator(FRAME).getByRole('button', { name, exact: true });
  await expect(button).toBeVisible();
  await expect(button).toBeDisabled();
  await button.scrollIntoViewIfNeeded();
  await expect(button).toBeEnabled({ timeout: 3000 });
  await button.click();
}

test.describe('frame mode', () => {
  test('the frame page is embeddable by the one app its address names, and by no one else', async ({ page }) => {
    const good = await page.request.get(`${KEYCHAIN}/frame?app=${encodeURIComponent(APP)}`);
    expect(good.status()).toBe(200);
    expect(good.headers()['content-security-policy']).toContain(`frame-ancestors ${APP}`);
    expect(good.headers()['content-security-policy']).not.toContain("frame-ancestors 'none'");
    for (const path of ['/frame', '/frame?app=', '/frame?app=junk', '/frame?app=http://evil.example', `/frame?app=${encodeURIComponent('https://game.example/play')}`, `/frame?app=${encodeURIComponent("https://game.example; script-src 'unsafe-inline'")}`]) {
      const bad = await page.request.get(`${KEYCHAIN}${path}`);
      expect(bad.status(), path).toBe(400);
    }
    const plain = await page.request.get(`${KEYCHAIN}/connect`);
    expect(plain.headers()['content-security-policy']).toContain("frame-ancestors 'none'");
  });

  test('signed in at the keychain, the app connects in the frame and then approves a transaction, and the page is never reloaded', async ({ page, context }) => {
    const world = await setup(context, page);
    await start(page, 'connect');
    const frame = page.frameLocator(FRAME);

    // The frame finds the key this browser holds for Kamui, and shows the request at once.
    await expect(page.locator(FRAME)).toBeVisible();
    await expect(frame.getByRole('heading', { name: 'Connection request' })).toBeVisible();
    await expect(frame.locator('.origin')).toHaveText(APP);
    const visits = world.issuerVisits;
    await consent(page, 'Approve');

    const connected = await outcome(page);
    expect(connected.ok).toBe(true);
    expect(connected.value.account).toBe(ACCOUNT);
    expect(world.issuerVisits).toBe(visits);
    expect(world.sponsorRequests).toHaveLength(1);
    await expect(page.locator(FRAME)).toBeHidden();
    expect(await page.evaluate(() => (window as any).neverReloaded)).toBe(true);
    expect(page.url()).toBe(`${APP}/`);
    expect(JSON.parse((await page.evaluate(() => sessionStorage.getItem('kamui.connection')))!).account).toBe(ACCOUNT);

    // The next request goes through the same frame.
    await start(page, 'execute');
    await expect(page.locator(FRAME)).toBeVisible();
    await expect(frame.getByRole('heading', { name: 'Transaction request' })).toBeVisible();
    await expect(frame.locator('.origin')).toHaveText(APP);
    await consent(page, 'Approve');
    const approved = await outcome(page);
    expect(approved.ok).toBe(true);
    expect(approved.value.transactionHash).toMatch(/^0x[0-9a-f]+$/);
    expect(world.sponsorRequests).toHaveLength(2);
    await expect(page.locator(FRAME)).toBeHidden();
    expect(await page.evaluate(() => (window as any).neverReloaded)).toBe(true);
    expect(await page.evaluate(() => document.querySelectorAll('iframe').length)).toBe(1);
  });

  test('a device without a key signs in inside the frame with a passkey, and no issuer is visited', async ({ page, context }) => {
    const world = await setup(context, page, { passkey: true, forget: true });
    await start(page, 'connect');
    const frame = page.frameLocator(FRAME);
    await expect(page.locator(FRAME)).toBeVisible();
    await expect(frame.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expect(frame.getByText(`${APP} wants to connect. Sign in first.`)).toBeVisible();
    await expect(frame.getByRole('button', { name: 'Continue with Google' })).toHaveCount(0);
    await expect(frame.getByRole('button', { name: 'Open Kamui in a new window' })).toBeVisible();
    const visits = world.issuerVisits;
    const recoveries = world.recoverRequests.length;
    await frame.getByRole('button', { name: 'Use a passkey' }).click();

    await expect(frame.getByRole('heading', { name: 'Connection request' })).toBeVisible();
    await consent(page, 'Approve');
    const connected = await outcome(page);
    expect(connected.ok).toBe(true);
    expect(connected.value.account).toBe(ACCOUNT);
    expect(world.issuerVisits).toBe(visits);
    expect(world.recoverRequests).toHaveLength(recoveries);
    expect(world.sponsorRequests).toHaveLength(2); // adding the passkey, then the session
    await expect(page.locator(FRAME)).toBeHidden();
    expect(await page.evaluate(() => (window as any).neverReloaded)).toBe(true);
  });

  test('the frame can ask the browser for the storage of the keychain\'s own pages, and says when no key is there', async ({ page, context }) => {
    await setup(context, page, { forget: true });
    await context.grantPermissions(['storage-access']);
    await start(page, 'connect');
    const frame = page.frameLocator(FRAME);
    await expect(frame.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await frame.getByRole('button', { name: "Use this browser's Kamui key" }).click();
    await expect(frame.locator('p.error')).toContainText('No Kamui key was found in this browser');
    await expect(page.locator(FRAME)).toBeVisible();
  });

  test('a refusal in the frame rejects with the keychain\'s reason', async ({ page, context }) => {
    await setup(context, page);
    await start(page, 'connect');
    const frame = page.frameLocator(FRAME);
    await expect(frame.getByRole('heading', { name: 'Connection request' })).toBeVisible();
    await afterFrameAppears(page);
    await frame.getByRole('button', { name: 'Deny' }).click();
    const result = await outcome(page);
    expect(result.ok).toBe(false);
    expect(result.message).toBe('keychain: denied by the user');
    await expect(page.locator(FRAME)).toBeHidden();
    expect(await page.evaluate(() => sessionStorage.getItem('kamui.connection'))).toBeNull();
  });

  test('an approval being sent stays disabled when the frame is resized, and is sent once', async ({ page, context }) => {
    const world = await setup(context, page);
    const sending = await hold(context, new RegExp(`^${KEYCHAIN}/api/(wallet/)?sponsor$`));
    await start(page, 'connect');
    const frame = page.frameLocator(FRAME);
    const approve = frame.getByRole('button', { name: 'Approve', exact: true });
    await consent(page, 'Approve');
    await sending.reached;
    // A resize makes the consent guard look at the button again, while its approval is in flight.
    await page.setViewportSize({ width: 1200, height: 700 });
    await page.waitForTimeout(300);
    await expect(approve).toBeDisabled();
    expect(await approve.getAttribute('data-running')).toBe('true');
    sending.release();
    const connected = await outcome(page);
    expect(connected.ok).toBe(true);
    expect(world.sponsorRequests).toHaveLength(1);
  });

  test('an approval that fails after a resize during it can be tried again', async ({ page, context }) => {
    await setup(context, page);
    let fail!: () => void;
    const failed = new Promise<void>((resolve) => (fail = resolve));
    let arrived!: () => void;
    const reached = new Promise<void>((resolve) => (arrived = resolve));
    await context.route(new RegExp(`^${KEYCHAIN}/api/(wallet/)?sponsor$`), async (route) => {
      if (route.request().method() === 'OPTIONS') return route.fallback();
      arrived();
      await failed;
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'RELAYER_UNAVAILABLE' }) });
    });
    await start(page, 'connect');
    const frame = page.frameLocator(FRAME);
    const approve = frame.getByRole('button', { name: 'Approve', exact: true });
    await consent(page, 'Approve');
    await reached;
    // The guard looks at the button while its approval runs, and holds it. Tall enough that the button
    // stays fully in view afterwards on every platform's fonts (at 700 it is cut off on macOS).
    await page.setViewportSize({ width: 1200, height: 900 });
    await page.waitForTimeout(300);
    await expect(approve).toBeDisabled();
    fail();
    // The approval failed: the button, still fully in view, is offered again without another resize.
    await expect(approve).toBeEnabled({ timeout: 3000 });
    expect(await approve.getAttribute('data-running')).toBeNull();
  });

  test('an app that cancels after the user approved, while the transaction is being sent, gets the real answer and nothing is sent twice', async ({ page, context }) => {
    const world = await setup(context, page);
    const sending = await hold(context, new RegExp(`^${KEYCHAIN}/api/(wallet/)?sponsor$`));
    await start(page, 'execute');
    await consent(page, 'Approve');
    await sending.reached;
    // The app gives up (a user's click elsewhere, its own timeout) after the relayer has the transaction.
    await page.evaluate(() => (window as any).controller.abort());
    await expect(page.locator(FRAME)).toBeHidden();
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => 'outcome' in window)).toBe(false);
    sending.release();
    const result = await outcome(page);
    expect(result.ok).toBe(true);
    expect(result.value.transactionHash).toMatch(/^0x[0-9a-f]+$/);
    expect(world.sponsorRequests).toHaveLength(1);

    // The frame is free again, and the next request is its own.
    await start(page, 'execute');
    const frame = page.frameLocator(FRAME);
    await expect(frame.getByRole('heading', { name: 'Transaction request' })).toBeVisible();
    await afterFrameAppears(page);
    await frame.getByRole('button', { name: 'Deny' }).click();
    expect(await outcome(page)).toMatchObject({ ok: false, message: 'keychain: denied by the user' });
    expect(world.sponsorRequests).toHaveLength(1);
  });

  test('an app that cancels after the user approved learns when the keychain could not finish', async ({ page, context }) => {
    const world = await setup(context, page);
    let fail!: () => void;
    const failed = new Promise<void>((resolve) => (fail = resolve));
    let arrived!: () => void;
    const reached = new Promise<void>((resolve) => (arrived = resolve));
    await context.route(new RegExp(`^${KEYCHAIN}/api/(wallet/)?sponsor$`), async (route) => {
      if (route.request().method() === 'OPTIONS') return route.fallback();
      arrived();
      await failed;
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'RELAYER_UNAVAILABLE' }) });
    });
    await start(page, 'execute');
    await consent(page, 'Approve');
    await reached;
    await page.evaluate(() => (window as any).controller.abort());
    fail();
    const result = await outcome(page);
    expect(result).toMatchObject({ ok: false, code: 'outcome-unknown' });
    expect(world.sponsorRequests).toHaveLength(0);
    // The keychain put the request away: the next one is taken, not refused as busy.
    await start(page, 'execute');
    await expect(page.frameLocator(FRAME).getByRole('heading', { name: 'Transaction request' })).toBeVisible();
  });

  test('a request withdrawn while its page is loading never draws over the next one, and the next one is answered', async ({ page, context }) => {
    const world = await setup(context, page);
    // The connect page reads the session from the account before it draws; that read waits here.
    const sessionRead = await hold(context, rpcUrl, readsEntrypoint('get_session_data'));
    await start(page, 'connect');
    await sessionRead.reached;
    await page.evaluate(() => (window as any).controller.abort());
    expect(await outcome(page)).toMatchObject({ ok: false, code: 'aborted' });

    await start(page, 'execute');
    const frame = page.frameLocator(FRAME);
    await expect(frame.getByRole('heading', { name: 'Transaction request' })).toBeVisible();
    // The withdrawn request's page may now finish loading: it must not be drawn.
    sessionRead.release();
    await page.waitForTimeout(800);
    await expect(frame.getByRole('heading', { name: 'Connection request' })).toHaveCount(0);
    await expect(frame.getByRole('heading', { name: 'Transaction request' })).toBeVisible();

    await frame.getByRole('button', { name: 'Deny' }).click();
    const result = await outcome(page);
    expect(result.ok).toBe(false);
    expect(result.message).toBe('keychain: denied by the user');
    expect(world.sponsorRequests).toHaveLength(0);
    await expect(page.locator(FRAME)).toBeHidden();
  });

  test('opening Kamui in a window from the frame leaves the frame\'s buttons working', async ({ page, context }) => {
    await setup(context, page, { forget: true });
    await start(page, 'connect');
    const frame = page.frameLocator(FRAME);
    await expect(frame.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await afterFrameAppears(page);
    const opened = context.waitForEvent('page');
    await frame.getByRole('button', { name: 'Open Kamui in a new window' }).click();
    await (await opened).close();
    for (const name of ['Use a passkey', 'Open Kamui in a new window', 'Cancel']) {
      await expect(frame.getByRole('button', { name, exact: true })).toBeEnabled();
    }
  });

  test('cancelling from the app hides the frame and the keychain puts the request away', async ({ page, context }) => {
    await setup(context, page, { forget: true });
    await start(page, 'connect');
    const frame = page.frameLocator(FRAME);
    await expect(frame.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await page.evaluate(() => (window as any).controller.abort());
    expect(await outcome(page)).toMatchObject({ ok: false, code: 'aborted' });
    await expect(page.locator(FRAME)).toBeHidden();
    await expect(frame.getByRole('heading')).toHaveCount(0);
    // The next request is shown for what it is, not as the cancelled one.
    await start(page, 'execute');
    await expect(frame.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expect(frame.getByText(`${APP} asks you to approve a transaction. Sign in first.`)).toBeVisible();
  });

  test('embedded approval requires browser visibility support', async ({ page, context }) => {
    await context.addInitScript(() => {
      if (typeof IntersectionObserverEntry !== 'undefined') {
        Reflect.deleteProperty(IntersectionObserverEntry.prototype, 'isVisible');
      }
    });
    await setup(context, page);
    await start(page, 'connect');
    const frame = page.frameLocator(FRAME);
    await expect(frame.getByText('This browser cannot verify that an embedded Kamui request is visible.', { exact: false })).toBeVisible();
    await afterFrameAppears(page);
    await expect(frame.getByRole('button', { name: 'Approve', exact: true })).toBeDisabled();
    await frame.getByRole('button', { name: 'Deny', exact: true }).click();
    expect(await outcome(page)).toMatchObject({ ok: false, message: 'keychain: denied by the user' });
  });

  test('the consent button stays held while the frame is too small to show the request', async ({ page, context }) => {
    await setup(context, page);
    await start(page, 'connect');
    const frame = page.frameLocator(FRAME);
    const approve = frame.getByRole('button', { name: 'Approve', exact: true });
    await expect(approve).toBeVisible();
    await page.setViewportSize({ width: 300, height: 380 });
    await approve.scrollIntoViewIfNeeded();
    await page.waitForTimeout(800);
    await expect(approve).toBeDisabled();
    await expect(frame.getByText('Kamui needs more room to show this request.')).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 720 });
    await approve.scrollIntoViewIfNeeded();
    await expect(approve).toBeEnabled({ timeout: 3000 });
    await expect(frame.getByText('Kamui needs more room')).toHaveCount(0);
  });

  test('a consent button that leaves the view and comes back is held again for the whole delay', async ({ page, context }) => {
    await setup(context, page);
    await start(page, 'connect');
    const frame = page.frameLocator(FRAME);
    const approve = frame.getByRole('button', { name: 'Approve', exact: true });
    await approve.scrollIntoViewIfNeeded();
    await expect(approve).toBeEnabled({ timeout: 3000 });
    const keychain = page.frames().find((f) => f.url().startsWith(`${KEYCHAIN}/frame`))!;
    // Every time the button turns ready, by the keychain's clock (the same wall clock as the page's).
    await keychain.evaluate(() => {
      const button = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Approve')!;
      const readyAt: number[] = ((window as any).readyAt = []);
      new MutationObserver(() => button.dataset.consent === 'ready' && readyAt.push(Date.now())).observe(button, { attributes: true, attributeFilter: ['data-consent'] });
    });

    const away = [
      // Moved off-screen, then back under the cursor.
      { hide: 'top:200vh;bottom:auto', show: 'top:0;bottom:0' },
      // Shrunk below the size that can show the request, then grown again.
      { hide: 'width:200px;height:200px', show: 'width:100%;height:100%' },
    ];
    for (const { hide, show } of away) {
      await page.evaluate((css) => (document.querySelector('iframe')!.style.cssText += css), hide);
      await expect(approve).toBeDisabled();
      // Longer than the delay, so a delay counted from when the button was built would be over.
      await page.waitForTimeout(1000);
      const back = await page.evaluate((css) => {
        document.querySelector('iframe')!.style.cssText += css;
        return Date.now();
      }, show);
      await expect(approve).toBeEnabled({ timeout: 3000 });
      const readyAt = await keychain.evaluate(() => (window as any).readyAt.at(-1) as number);
      expect(readyAt - back).toBeGreaterThanOrEqual(550);
    }
  });

  test('the consent button is held while the request it approves is not wholly in view or is covered', async ({ page, context }) => {
    await setup(context, page);
    await start(page, 'connect');
    const frame = page.frameLocator(FRAME);
    const approve = frame.getByRole('button', { name: 'Approve', exact: true });
    await approve.scrollIntoViewIfNeeded();
    await expect(approve).toBeEnabled({ timeout: 3000 });

    // The page shifts the frame up: the button is still in view, the top of the request is not.
    await page.evaluate(() => (document.querySelector('iframe')!.style.cssText += 'top:-160px;bottom:auto;'));
    // (Measured by hand: Playwright's own in-viewport check does not see through the moved frame.)
    const button = await approve.evaluate((node) => node.getBoundingClientRect().toJSON());
    const placed = await page.evaluate(() => ({ frameTop: document.querySelector('iframe')!.getBoundingClientRect().top, height: innerHeight }));
    expect(placed.frameTop + button.top).toBeGreaterThanOrEqual(0);
    expect(placed.frameTop + button.bottom).toBeLessThanOrEqual(placed.height);
    await page.waitForTimeout(1000);
    await expect(approve).toBeDisabled();
    await expect(frame.getByText('The whole request is not in view')).toBeVisible();
    await page.evaluate(() => (document.querySelector('iframe')!.style.cssText += 'top:0;bottom:0;'));
    await expect(approve).toBeEnabled({ timeout: 3000 });

    // The page paints its own text over the request's details, leaving Approve uncovered.
    const tracks = await page.frames().find((f) => f.url().startsWith(`${KEYCHAIN}/frame`))!.evaluate(() => 'isVisible' in IntersectionObserverEntry.prototype);
    test.skip(!tracks, 'covering is seen only where the browser reports visibility (IntersectionObserver v2)');
    const top = await approve.evaluate((button) => button.getBoundingClientRect().top);
    await page.evaluate((height) => {
      const cover = document.createElement('div');
      cover.id = 'cover';
      cover.textContent = 'Connection request from a trusted site: 1 call, no spending';
      cover.style.cssText = `position:fixed;left:0;top:0;width:100%;height:${height}px;background:#fafafa;z-index:2147483647;pointer-events:none;`;
      document.body.append(cover);
    }, Math.max(top - 40, 100));
    await page.waitForTimeout(1000);
    await expect(approve).toBeDisabled();
    await expect(frame.getByText('Something on the page may be covering this request')).toBeVisible();
    await page.evaluate(() => document.getElementById('cover')!.remove());
    await expect(approve).toBeEnabled({ timeout: 3000 });
  });

  test('a request posted by the page for another app\'s address is refused without drawing anything', async ({ page, context }) => {
    await setup(context, page);
    await page.evaluate(({ keychainUrl }) => (window as any).kamui.prepareFrame(keychainUrl), { keychainUrl: KEYCHAIN });
    await page.waitForFunction(() => document.querySelector('iframe') !== null);
    // Let the keychain in the frame load and say it is ready.
    await page.waitForTimeout(500);
    const forged = toFragment({
      v: 1, kind: 'connect', id: '0xf0', redirectUri: 'https://evil.example/', appName: 'Evil',
      session: { publicKey: '0x1', validUntil: Math.floor(Date.now() / 1000) + 3600, maxCalls: 1, maxFeePerTx: '0x0', calls: [{ to: GAME, entrypoint: 'move' }] },
    } as any);
    const answer = await page.evaluate(
      ({ fragment, keychainUrl }) =>
        new Promise((resolve) => {
          window.addEventListener('message', (event) => {
            if (event.origin === keychainUrl && event.data?.kamui === 'frame-result') resolve(event.data.fragment);
          });
          document.querySelector('iframe')!.contentWindow!.postMessage({ kamui: 'frame-request', kind: 'connect', fragment }, keychainUrl);
          setTimeout(() => resolve(null), 2000);
        }),
      { fragment: forged, keychainUrl: KEYCHAIN },
    );
    // The keychain answers that request's id with a refusal, to the page, and shows nothing.
    expect(typeof answer).toBe('string');
    expect(JSON.parse(atob((answer as string).replace(/^#kamui=/, '').replace(/-/g, '+').replace(/_/g, '/')))).toMatchObject({ id: '0xf0', ok: false });
    await expect(page.frameLocator(FRAME).getByRole('heading')).toHaveCount(0);
    await expect(page.locator(FRAME)).toBeHidden();
  });
});
