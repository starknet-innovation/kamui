// A prover release with threads (KEYCHAIN_PROVER=v2.3.1): the page that proves is isolated, in
// Chromium without losing its opener, proves with the threaded module where it can and with the standard one elsewhere, and is
// offered on a phone with enough memory. The popup itself is tested by popup.spec.ts, which passes
// on this release too.
//   KEYCHAIN_PROVER=v2.3.1 playwright test threads.spec.ts popup.spec.ts
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { hasThreads } from '../server-config';
import { PROVER_PROFILES } from '../src/proving';
import { installFakes, KEYCHAIN, newWorld, signingIn, type World } from './fakes';
import { PROVER, PROVER_PATH } from './prover-fake';

test.beforeEach(() => {
  test.skip(!hasThreads(PROVER), 'Needs a release with threads.');
});
/** For what only Chromium has: client hints, the memory a phone reports, Document-Isolation-Policy. */
const chromiumOnly = () => test.skip(test.info().project.name !== 'chrome', 'Needs Chromium.');

const WASM = PROVER_PROFILES[PROVER];

/** The client hints and memory of a phone, and a wake lock that counts. */
const phone = (context: BrowserContext, deviceMemory = 8) =>
  context.addInitScript((memory) => {
    const define = (name: string, value: unknown) =>
      Object.defineProperty(navigator, name, { value, configurable: true });
    define('userAgentData', { mobile: true, brands: [], platform: 'Android' });
    define('deviceMemory', memory);
    const locks = { taken: 0, released: 0 };
    Object.assign(window, { locks });
    define('wakeLock', {
      request: async () => {
        locks.taken++;
        return {
          release: async () => {
            locks.released++;
          },
        };
      },
    });
  }, deviceMemory);

/** The controller of the release, replaced by one that keeps its start options and then does `body`. */
const controller = (context: BrowserContext, body: string) =>
  context.route(`${KEYCHAIN}${PROVER_PATH}public-run-controller.mjs`, (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: `export class PublicRunController { constructor(h){this.h=h} start(q,s,o){window.started=o;${body}} cancel(){} }`,
    }),
  );
const started = (page: Page) => page.evaluate(() => (window as unknown as { started?: unknown }).started);
const mark = (page: Page) => page.evaluate(() => sessionStorage.getItem('kamui.keychain.proving'));
const PROVING = `this.h.onStatus({kind:'phase',phase:'recursive proving'})`;

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue with Google' }).click();
}

async function world(context: BrowserContext): Promise<World> {
  const made = newWorld();
  await installFakes(context, made);
  return made;
}

test('the page is isolated and proves with the pinned threaded module', async ({ page, context }) => {
  await world(context);
  await controller(context, PROVING);
  await signIn(page);
  await expect(page.locator('#status')).toHaveText(/Verifying your sign-in in this browser/, signingIn);
  expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
  const threads = await page.evaluate(() => Math.min(8, Math.max(2, navigator.hardwareConcurrency)));
  expect(await started(page)).toEqual({ build: 'threads', expectedWasm: WASM.threads, threads });
});

test('in Firefox and Safari only the page that proves is isolated', async ({ page, context }) => {
  test.skip(test.info().project.name === 'chrome', 'Chromium isolates every page.');
  await world(context);
  await controller(context, PROVING);
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
  expect(await page.evaluate(() => crossOriginIsolated)).toBe(false);
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await expect(page.locator('#status')).toHaveText(/Verifying your sign-in in this browser/, signingIn);
  expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
});

test('a browser that was to get threads and got neither those nor memory64 says so', async ({ page, context }) => {
  chromiumOnly();
  const made = await world(context);
  await context.addInitScript(() => {
    const validate = WebAssembly.validate.bind(WebAssembly);
    WebAssembly.validate = (module) => (module as Uint8Array).at(-2) !== 4 && validate(module);
    Object.defineProperty(navigator, 'userAgentData', { value: undefined, configurable: true });
    if (location.pathname === '/callback') Object.defineProperty(window, 'crossOriginIsolated', { value: false });
  });
  await signIn(page);
  await expect(page.getByRole('alert')).toContainText('computer', signingIn);
  // Said before anything is paid for: the account was not created.
  expect(made.deployed).toBe(false);
  expect(made.recoverRequests).toHaveLength(0);
});

test('a popup of a site that is not isolated keeps its opener and is isolated itself', async ({ page, context }) => {
  chromiumOnly();
  await world(context);
  const app = 'http://127.0.0.1:5199/';
  await context.route(app, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<button onclick="window.w = open('${KEYCHAIN}/', 'k', 'popup')">open</button>`,
    }),
  );
  await page.goto(app);
  const opening = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'open' }).click();
  const popup = await opening;
  await expect(popup.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
  expect(await popup.evaluate(() => [crossOriginIsolated, window.opener !== null])).toEqual([true, true]);
  expect(await page.evaluate(() => [crossOriginIsolated, (window as unknown as { w: Window }).w.closed])).toEqual([
    false,
    false,
  ]);
});

test('without isolation it proves with the standard module, as every release does', async ({ page, context }) => {
  await world(context);
  await controller(context, PROVING);
  await context.route(
    (url) => url.origin === KEYCHAIN && ['/', '/callback'].includes(url.pathname),
    async (route) => {
      const response = await route.fetch();
      const headers = response.headers();
      delete headers['document-isolation-policy'];
      delete headers['cross-origin-opener-policy'];
      await route.fulfill({ response, headers });
    },
  );
  await signIn(page);
  await expect(page.locator('#status')).toHaveText(/Verifying your sign-in in this browser/, signingIn);
  expect(await page.evaluate(() => crossOriginIsolated)).toBe(false);
  expect(await started(page)).toEqual({ build: 'standard', expectedWasm: WASM.wasm });
});

test('a phone with 8 GB signs in, without memory64, and is told what to expect', async ({ page, context }) => {
  chromiumOnly();
  const made = await world(context);
  await phone(context);
  await context.addInitScript(() => {
    const validate = WebAssembly.validate.bind(WebAssembly);
    WebAssembly.validate = (module) => (module as Uint8Array).at(-2) !== 4 && validate(module);
  });
  await page.goto('/');
  await expect(page.getByText('for about one to three minutes: close other tabs and apps first')).toBeVisible();
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
  expect(made.recoverRequests.length).toBeGreaterThan(0);
  expect(await page.evaluate(() => (window as unknown as { locks: unknown }).locks)).toEqual({ taken: 1, released: 1 });
  expect(await mark(page)).toBeNull();
});

test('while a phone proves, the page asks to keep the screen on, and cancelling lets it go', async ({
  page,
  context,
}) => {
  chromiumOnly();
  await world(context);
  await phone(context);
  await controller(context, PROVING);
  await signIn(page);
  await expect(page.getByText('Keep this page open and the screen on')).toBeVisible(signingIn);
  await expect(page.getByText('usually about one to three minutes on a phone')).toBeVisible();
  expect(await mark(page)).toBe('1');
  await page.getByRole('button', { name: 'Cancel the sign-in' }).click();
  await expect(page.getByRole('alert')).toContainText('You stopped the sign-in before it finished');
  expect(await mark(page)).toBeNull();
  expect(await page.evaluate(() => (window as unknown as { locks: unknown }).locks)).toEqual({ taken: 1, released: 1 });
});

test('a phone in Spanish reads all of it in Spanish', async ({ page, context }) => {
  chromiumOnly();
  await world(context);
  await phone(context);
  await context.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'languages', { get: () => ['es-MX'], configurable: true });
  });
  await controller(context, `this.h.onStatus({ kind: 'error', code: 'out_of_memory' })`);
  await page.goto('/');
  await expect(page.getByText('cierra antes otras pestañas y aplicaciones')).toBeVisible();
  await page.getByRole('button', { name: 'Continuar con Google' }).click();
  await expect(page.getByRole('alert')).toContainText('Este dispositivo se quedó sin memoria', signingIn);
  await expect(page.getByRole('alert')).toContainText('Este dispositivo no se agregó a tu cuenta.');
});

/** An iPad as its browsers show it: a Mac with a touch screen, no client hints and no memory size. */
const ipad = (context: BrowserContext, cores = 8) =>
  context.addInitScript((hardwareConcurrency) => {
    const values = {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/26.5 Safari/605.1.15',
      maxTouchPoints: 5,
      hardwareConcurrency,
      userAgentData: undefined,
      deviceMemory: undefined,
    };
    for (const [name, value] of Object.entries(values))
      Object.defineProperty(navigator, name, { value, configurable: true });
  }, cores);

test('an iPad with 8 cores is warned about memory before Google, and signs in', async ({ page, context }) => {
  const made = await world(context);
  await ipad(context);
  await page.goto('/');
  await expect(
    page.getByText('close other tabs and apps first. If it runs short of memory, the page closes'),
  ).toBeVisible();
  expect(made.issuerVisits).toBe(0);
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
  expect(made.recoverRequests.length).toBeGreaterThan(0);
});

test('an iPad proves with 8 threads; if the page is closed, it says so and offers the sign-in again', async ({
  page,
  context,
}) => {
  await world(context);
  await ipad(context);
  await controller(context, PROVING);
  await signIn(page);
  await expect(page.getByText('usually about one to three minutes on a phone or tablet')).toBeVisible(signingIn);
  await expect.poll(() => started(page)).toEqual({ build: 'threads', expectedWasm: WASM.threads, threads: 8 });
  // The system closes a page without an event, so its mark stays (src/proving-session.ts).
  page.on('dialog', (dialog) => void dialog.accept());
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
  await page.evaluate(() => sessionStorage.setItem('kamui.keychain.proving', '1'));
  await page.reload();
  await expect(page.getByText('This page was closed while it was verifying your sign-in')).toBeVisible(signingIn);
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await expect(page.getByText('usually about one to three minutes on a phone or tablet')).toBeVisible(signingIn);
});

test('an iPad with fewer cores is offered no Google sign-in', async ({ page, context }) => {
  const made = await world(context);
  await ipad(context, 4);
  await page.goto('/');
  await expect(page.locator('#browser-cannot-prove')).toContainText(
    'Firefox or Safari on a computer, and on some phones and tablets',
  );
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toHaveCount(0);
  expect(made.issuerVisits).toBe(0);
});

test('a phone with less memory is offered no Google sign-in', async ({ page, context }) => {
  chromiumOnly();
  const made = await world(context);
  await phone(context, 4);
  await page.goto('/');
  await expect(page.locator('#browser-cannot-prove')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toHaveCount(0);
  expect(made.issuerVisits).toBe(0);
});

for (const [name, status] of [
  ['the release says so', { kind: 'error', error: 'private-witness-marker', code: 'out_of_memory' }],
  [
    'the prover panics first',
    { kind: 'panic', message: 'memory allocation of 1048576 bytes failed private-witness-marker' },
  ],
] as const) {
  test(`running out of memory is said in plain words: ${name}`, async ({ page, context }) => {
    const made = await world(context);
    await controller(context, `this.h.onStatus(${JSON.stringify(status)})`);
    await signIn(page);
    await expect(page.getByRole('alert')).toContainText(
      'This device ran out of memory while verifying your sign-in',
      signingIn,
    );
    await expect(page.getByRole('alert')).toContainText('Close other tabs and apps');
    await expect(page.locator('body')).not.toContainText('private-witness-marker');
    expect(made.recoverRequests).toHaveLength(0);
  });
}

test('a page that died while proving says so once when it comes back; one the user left does not', async ({
  page,
  context,
}) => {
  await world(context);
  await controller(context, PROVING);
  await signIn(page);
  await expect(page.locator('#status')).toHaveText(/Verifying your sign-in in this browser/, signingIn);
  page.on('dialog', (dialog) => void dialog.accept());
  await page.reload();
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
  await expect(page.getByText('This page was closed while it was verifying')).toHaveCount(0);
  // A page the system closes runs no event, so its mark stays.
  await page.evaluate(() => sessionStorage.setItem('kamui.keychain.proving', '1'));
  await page.reload();
  await expect(
    page.getByText(
      'most likely because the device ran out of memory. This device was not added to your account. Close other tabs',
    ),
  ).toBeVisible();
  // Coming back from another page of the keychain does not repeat it.
  await page.getByText('More ways to sign in').click();
  await page.getByRole('button', { name: 'Recover with a guardian' }).click();
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
  await expect(page.getByText('This page was closed while it was verifying')).toHaveCount(0);
  // With the chain unreachable, the page does not claim to know the account's owners.
  await page.evaluate(() => sessionStorage.setItem('kamui.keychain.proving', '1'));
  await context.route('http://localhost:5184/**', (route) => route.abort());
  await page.reload();
  await expect(page.getByText('This page was closed while it was verifying')).toBeVisible(signingIn);
  await expect(page.getByText('This device was not added')).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
  await expect(page.getByText('This page was closed while it was verifying')).toHaveCount(0);
});

test('a copy of the tab that proves says that the sign-in runs elsewhere, not that the page died', async ({
  page,
  context,
}) => {
  await world(context);
  await controller(context, PROVING);
  await signIn(page);
  await expect(page.locator('#status')).toHaveText(/Verifying your sign-in in this browser/, signingIn);
  // A duplicated tab starts with a copy of the first one's sessionStorage.
  const copy = await context.newPage();
  await copy.addInitScript(() => {
    if (sessionStorage.getItem('copied')) return;
    sessionStorage.setItem('copied', '1');
    sessionStorage.setItem('kamui.keychain.proving', '1');
  });
  await copy.goto('/');
  await expect(copy.getByText('A sign-in is running in another tab of this browser')).toBeVisible();
  await expect(copy.getByText('This page was closed while it was verifying')).toHaveCount(0);
  expect(await mark(copy)).toBeNull();
  expect(await mark(page)).toBe('1');
});

// The real module, Workers and headers. The input is not a proof request, so the prover starts all
// its threads, says that it begins to prove, and fails: seconds, not minutes.
for (const early of [true, false])
  test(`the threaded module starts its Workers under the keychain's own headers, ${early ? 'before the input' : 'in the pinned Worker'}`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.goto('/callback'); // The one page that is isolated in every browser.
    expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
    const seen = await page.evaluate(
      ({ path, expectedWasm, early }) =>
        new Promise<string[]>((resolve) => {
          const events: string[] = [];
          const worker = new Worker(
            new URL(early ? '/prover-worker.js' : `${path}public-prover-worker.mjs`, location.origin),
            { type: 'module' },
          );
          worker.onerror = (event) => resolve([...events, `failed to start: ${event.message}`]);
          worker.onmessage = ({ data }) => {
            events.push(data.kind === 'phase' ? data.phase : data.kind);
            if (data.kind === 'error') {
              worker.terminate();
              resolve([...events, String(data.error)]);
            }
          };
          if (early) worker.postMessage({ load: path, expectedWasm, threads: 2 });
          const pie = new Uint8Array(64).buffer;
          worker.postMessage({ id: 'test', pie, build: 'threads', expectedWasm }, [pie]);
        }),
      { path: PROVER_PATH, expectedWasm: WASM.threads!, early },
    );
    expect(seen).toContain('recursive proving');
    expect(seen.at(-1)).not.toMatch(/fetch|Worker|isolated|identity|memory/i);
    console.log('Threaded module on an invalid input:', seen.at(-1)!.slice(0, 160));
  });
