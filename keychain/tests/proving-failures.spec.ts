import { test, expect } from '@playwright/test';
import { installFakes, newWorld, KEYCHAIN, PEPPER_SERVICE } from './fakes';
import { PROVER_PATH } from './prover-fake';

test('a browser that cannot make the proof is offered no Google sign-in, says why, and sends nothing', async ({ page, context }) => {
  const world = newWorld();
  await installFakes(context, world);
  await context.addInitScript(() => { WebAssembly.validate = () => false; Object.defineProperty(window, 'crossOriginIsolated', { value: false, configurable: true }); });
  const sends: string[] = [];
  page.on('request', r => { if (r.url().includes('/api/')) sends.push(r.url()); });
  await page.goto('/');
  await expect(page.locator('#browser-cannot-prove')).toContainText('works in a recent Chrome, Edge, Firefox or Safari on a computer');
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toHaveCount(0);
  await expect(page.locator('#recovery-file')).toHaveCount(0);
  await expect(page.locator('#no-browser-proving')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Use a passkey' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Recover with a guardian' })).toBeVisible();
  expect(world.deployed).toBe(false);
  expect(world.recoverRequests).toHaveLength(0);
  expect(world.issuerVisits).toBe(0);
  expect(sends).toEqual([]);
});

test('Chrome on a phone, which passes the memory64 test, is ruled out by its mobile client hint', async ({ page, context }) => {
  const world = newWorld();
  await installFakes(context, world);
  await context.addInitScript(() => {
    // Too little for the release that proves on phones.
    Object.defineProperty(navigator, 'deviceMemory', { value: 4, configurable: true });
    Object.defineProperty(navigator, 'userAgentData', { value: { mobile: true, brands: [], platform: 'Android' }, configurable: true });
  });
  await page.goto('/');
  await expect(page.locator('#browser-cannot-prove')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toHaveCount(0);
  expect(world.issuerVisits).toBe(0);
});

test('the prover still refuses to start in a browser that cannot make the proof, if a sign-in reaches it', async ({ page, context }) => {
  const world = newWorld();
  await installFakes(context, world);
  await page.goto('/');
  // The page offered the button; the browser then turns out not to support memory64.
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
  await page.evaluate(() => { WebAssembly.validate = () => false; Object.defineProperty(window, 'crossOriginIsolated', { value: false, configurable: true }); });
  const sends: string[] = [];
  page.on('request', r => { if (r.url().includes('/api/')) sends.push(r.url()); });
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await expect(page.getByRole('alert')).toContainText('works in a recent Chrome, Edge, Firefox or Safari on a computer');
  expect(world.deployed).toBe(false);
  expect(world.recoverRequests).toHaveLength(0);
  expect(sends).toEqual([]);
});

test('while the prover loads, the page says how much it downloads', async ({ page, context }) => {
  const world = newWorld();
  await installFakes(context, world);
  await context.route(`${KEYCHAIN}${PROVER_PATH}public-run-controller.mjs`, (route) =>
    route.fulfill({ contentType: 'text/javascript', body: 'export class PublicRunController { start(){} cancel(){} }' }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await expect(page.locator('#status')).toHaveText('Loading the verifier (about 100 MB on first use)…');
  expect(world.recoverRequests).toHaveLength(0);
});

test('the proof loads while the pepper is asked for, and a sign-in that ends without one leaves nothing running', async ({ page, context }) => {
  const world = newWorld();
  await installFakes(context, world);
  world.pepperDown = true;
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  await context.route(`${PEPPER_SERVICE}/**`, async (route) => {
    await held;
    await route.fallback();
  });
  await page.goto('/');
  const loading = page.waitForRequest((request) => request.url().endsWith('/execution-worker.js'));
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await loading;
  await expect.poll(() => page.workers().length).toBeGreaterThan(0);
  answer();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect.poll(() => page.workers().length).toBe(0);
  expect(world.recoverRequests).toHaveLength(0);
});

test('cancelling a running prover never submits a proof or starts server proving', async ({ page, context }) => {
  const world = newWorld();
  await installFakes(context, world);
  await context.route(`${KEYCHAIN}${PROVER_PATH}public-run-controller.mjs`, route => route.fulfill({ contentType: 'text/javascript', body: `export class PublicRunController { constructor(h){this.h=h} start(){this.h.onStatus({kind:'phase',phase:'recursive proving'})} cancel(){} }` }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await expect(page.locator('#status')).toHaveText(/Verifying your sign-in in this browser/);
  await page.getByRole('button', { name: 'Cancel the sign-in' }).click();
  await expect(page.getByRole('alert')).toContainText('You stopped the sign-in before it finished');
  expect(world.recoverRequests).toHaveLength(0);
});

test('private worker errors are sanitized and cannot reach a relay', async ({ page, context }) => {
  const world = newWorld();
  await installFakes(context, world);
  await context.route(`${KEYCHAIN}${PROVER_PATH}public-run-controller.mjs`, route => route.fulfill({ contentType: 'text/javascript', body: `export class PublicRunController { constructor(h){this.h=h} start(){this.h.onStatus({kind:'error',error:'private-witness-marker JWT pepper calldata'})} cancel(){} }` }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await expect(page.getByRole('alert')).toContainText('Kamui could not verify your sign-in in this browser');
  await expect(page.locator('body')).not.toContainText('private-witness-marker');
  expect(world.recoverRequests).toHaveLength(0);
});

test('only pinned public prover files are served with Wasm MIME and immutable caching', async ({ request }) => {
  const profile = await request.get(`${PROVER_PATH}prover-profile.mjs`);
  expect(profile.ok()).toBe(true);
  expect(profile.headers()['cache-control']).toContain('immutable');
  expect(await profile.text()).toContain('0x50524f4f4632');
  expect((await request.get(`${PROVER_PATH}manifest.json`)).status()).toBe(404);
  expect((await request.get(`${PROVER_PATH}not-present.wasm`)).status()).toBe(404);
  const wasm = await request.get(`${PROVER_PATH}auth/browser_virtual_os_bg.wasm`);
  expect(wasm.headers()['content-type']).toBe('application/wasm');
  expect((await wasm.body()).length).toBe(25711899);
});

test('cancellation also interrupts preparation RPC before any Worker or relay', async ({ page, context }) => {
  const world = newWorld();
  await installFakes(context, world);
  await context.route('https://sepolia.nodes.starknet.org/rpc/v0_10', async route => {
    // Hold the acquisition request; AbortSignal must break the client's await independently.
    await new Promise<void>(resolve => page.once('close', () => resolve()));
    await route.abort().catch(() => {});
  });
  await page.goto('/');
  const preparing = page.waitForRequest('https://sepolia.nodes.starknet.org/rpc/v0_10');
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await preparing;
  await page.getByRole('button', { name: 'Cancel the sign-in' }).click();
  await expect(page.getByRole('alert')).toContainText('You stopped the sign-in before it finished');
  expect(world.recoverRequests).toHaveLength(0);
});

test('the deadline bounds hung preparation rather than only running Workers', async ({ page, context }) => {
  const world = newWorld();
  await installFakes(context, world);
  await page.clock.install();
  await context.route('https://sepolia.nodes.starknet.org/rpc/v0_10', async route => {
    await new Promise<void>(resolve => page.once('close', () => resolve()));
    await route.abort().catch(() => {});
  });
  await page.goto('/');
  const preparing = page.waitForRequest('https://sepolia.nodes.starknet.org/rpc/v0_10');
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await preparing;
  await page.clock.fastForward(20 * 60_000 + 1);
  await expect(page.getByRole('alert')).toContainText('took too long and was stopped');
  expect(world.recoverRequests).toHaveLength(0);
});

test('missing verified assets fail before paying for a deployment', async ({ page, context }) => {
  const world = newWorld();
  await installFakes(context, world);
  await context.route(`${KEYCHAIN}/config.json`, async route => {
    const response = await route.fetch();
    return route.fulfill({ response, json: { ...await response.json(), proverReady: false } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await expect(page.getByRole('alert')).toContainText('This site cannot add new devices right now');
  expect(world.deployed).toBe(false);
  expect(world.recoverRequests).toHaveLength(0);
});

test('while a sign-in runs, the page says which step is on, for how long, and what is normal', async ({ page, context }) => {
  const world = newWorld();
  await installFakes(context, world);
  await page.clock.install();
  await context.route(`${KEYCHAIN}${PROVER_PATH}public-run-controller.mjs`, route => route.fulfill({ contentType: 'text/javascript', body: `export class PublicRunController { constructor(h){this.h=h} start(){this.h.onStatus({kind:'phase',phase:'recursive proving'})} cancel(){} }` }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await expect(page.getByRole('heading', { name: 'Signing in (step 3 of 4)' })).toBeVisible();
  const steps = page.getByRole('list', { name: 'Sign-in steps' }).getByRole('listitem');
  await expect(steps).toHaveCount(4);
  await expect(steps.nth(0)).toHaveText('Finding your account: done.');
  await expect(steps.nth(1)).toHaveText('Creating your account on Starknet: done.');
  await expect(steps.nth(2)).toHaveAttribute('aria-current', 'step');
  await expect(steps.nth(2)).toContainText(/^Verifying your sign-in in this browser: \d+ s so far; usually a few minutes on a desktop computer, never more than 20\.$/);
  await expect(steps.nth(3)).toHaveText('Adding this device to your account');
  // The finer detail of the step stays on the status line, and the tab says where things stand.
  await expect(page.locator('#status')).toHaveText(/Verifying your sign-in in this browser/);
  await expect(page).toHaveTitle('Kamui: signing in, step 3 of 4');
  await page.clock.fastForward(90_000);
  await expect(steps.nth(2)).toContainText(/1 min 3\d s so far/);
  // Stopping the sign-in stops the clock and gives the tab its name back.
  await page.getByRole('button', { name: 'Cancel the sign-in' }).click();
  await expect(page.getByRole('alert')).toContainText('You stopped the sign-in before it finished');
  await expect(page).toHaveTitle('Kamui');
  expect(world.recoverRequests).toHaveLength(0);
});

test('a step that was not needed says so: an existing account is not created again', async ({ page, context }) => {
  const world = newWorld();
  world.deployed = true;
  world.owners = ['0x5151'];
  await installFakes(context, world);
  await context.route(`${KEYCHAIN}${PROVER_PATH}public-run-controller.mjs`, route => route.fulfill({ contentType: 'text/javascript', body: `export class PublicRunController { constructor(h){this.h=h} start(){this.h.onStatus({kind:'phase',phase:'recursive proving'})} cancel(){} }` }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  const steps = page.getByRole('list', { name: 'Sign-in steps' }).getByRole('listitem');
  await expect(steps.nth(2)).toHaveAttribute('aria-current', 'step');
  await expect(steps.nth(1)).toHaveText('Creating your account on Starknet: not needed, your account already exists.');
  expect(world.deployed).toBe(true);
});
