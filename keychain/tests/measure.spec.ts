// The measure-only sign-in of issue #44 (KAMUI_MEASURE_PROOF=1, Sepolia only): it makes the login
// proof, shows how long it took and stops. Nothing is deployed, relayed or stored as a login.
import { readFile } from 'node:fs/promises';
import { expect, test, type BrowserContext, type Download, type Page } from '@playwright/test';
import { KEYCHAIN, installFakes, newWorld, signingIn, type World } from './fakes';
import { PROVER_HEADER, PROVER_PATH } from './prover-fake';

async function measuring(context: BrowserContext, world: World, { phone = true, on = true, exportPie = false } = {}) {
  await installFakes(context, world);
  await context.route(`${KEYCHAIN}/config.json`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), measureProof: on, exportPie } });
  });
  if (phone) {
    await context.addInitScript(() => {
      // Too little for the release that proves on phones.
      Object.defineProperty(navigator, 'deviceMemory', { value: 4, configurable: true });
      Object.defineProperty(navigator, 'userAgentData', {
        value: { mobile: true, brands: [], platform: 'Android' },
        configurable: true,
      });
    });
  }
}

/** Requests that would change anything: a deployment, a relay or a sponsored call. */
function writes(page: Page): string[] {
  const seen: string[] = [];
  page.on('request', (r) => {
    if (/\/api\/(deploy|relay|sponsor|wallet\/sponsor)/.test(r.url())) seen.push(r.url());
  });
  return seen;
}

async function vaultKeys(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const db: IDBDatabase = await new Promise((resolve, reject) => {
      const request = indexedDB.open('kamui-keychain');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise<string[]>((resolve, reject) => {
        const request = db.transaction('vault').objectStore('vault').getAllKeys();
        request.onsuccess = () => resolve(request.result.map(String));
        request.onerror = () => reject(request.error);
      });
    } finally {
      db.close();
    }
  });
}

test('on a phone, a measure-only sign-in proves for an existing account, shows the timings and sends nothing', async ({
  page,
  context,
}) => {
  const world = newWorld();
  world.deployed = true;
  world.owners = ['0x123'];
  await measuring(context, world);
  const sent = writes(page);
  const downloads: Download[] = [];
  page.on('download', (d) => downloads.push(d));
  await page.goto('/');
  // The phone gets no ordinary Google sign-in (#174), only the measuring one.
  await expect(page.locator('#browser-cannot-prove')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toHaveCount(0);
  await expect(page.locator('#measure-proof')).toContainText(
    'Nothing is sent to Starknet and this device is not added to the account.',
  );
  await page.getByRole('button', { name: 'Measure with Google' }).click();

  await expect(page.getByRole('heading', { name: 'Proof measured' })).toBeVisible(signingIn);
  const result = JSON.parse((await page.locator('#proof-measurement').textContent()) ?? '{}');
  expect(result.wall_ms).toBeGreaterThan(0);
  expect(result.mobile).toBe(true);
  expect(Object.keys(result).join(' ')).not.toMatch(/sha|pepper|jwt|token|request/i);
  await expect(
    page.getByText('Nothing was sent to Starknet, and this device was not added to your account.'),
  ).toBeVisible();
  expect(sent).toEqual([]);
  expect(world.recoverRequests).toEqual([]);
  expect(world.owners).toEqual(['0x123']);
  expect(await vaultKeys(page)).not.toContain('account');
  // Without KAMUI_EXPORT_PIE nothing leaves the page, not even as a download.
  expect(downloads).toEqual([]);
});

/** The fake world of the three tests below: an existing account, a computer, KAMUI_EXPORT_PIE on. */
async function exporting(page: Page, context: BrowserContext) {
  const world = newWorld();
  world.deployed = true;
  world.owners = ['0x123'];
  await measuring(context, world, { phone: false, exportPie: true });
  const sent = writes(page);
  const downloads: Download[] = [];
  page.on('download', (d) => downloads.push(d));
  return { world, sent, downloads };
}

test('with KAMUI_EXPORT_PIE and the box ticked, the result offers the execution (PIE) and the proof, each saved by its own click', async ({
  page,
  context,
}) => {
  const { world, sent, downloads } = await exporting(page, context);
  await page.goto('/');
  // The page says what the files hold before the sign-in starts, and the box is off.
  await expect(page.locator('#measure-proof')).toContainText('The execution contains your sign-in token');
  const box = page.getByLabel('Keep the execution and the proof in this page, so I can save them');
  await expect(box).not.toBeChecked();
  await box.check();
  await page.getByRole('button', { name: 'Measure with Google' }).click();

  await expect(page.getByRole('heading', { name: 'Proof measured' })).toBeVisible(signingIn);
  await expect(page.locator('#measure-files')).toContainText('The proof is what any sign-in sends to Kamui.');
  // Nothing is saved until a button is pressed.
  expect(downloads).toEqual([]);
  await page.getByRole('button', { name: 'Save the execution (PIE)' }).click();
  await expect.poll(() => downloads.length).toBe(1);
  await page.getByRole('button', { name: 'Save the proof' }).click();
  await expect.poll(() => downloads.length).toBe(2);
  const [pie, proof] = downloads;
  expect(pie.suggestedFilename()).toMatch(/^kamui-login-\d{4}-\d{2}-\d{2}T[\d-]+Z\.pie\.zip$/);
  expect(proof.suggestedFilename()).toMatch(/^kamui-login-\d{4}-\d{2}-\d{2}T[\d-]+Z\.proof\.bin$/);
  expect(pie.suggestedFilename().replace(/\.pie\.zip$/, '')).toBe(
    proof.suggestedFilename().replace(/\.proof\.bin$/, ''),
  );
  // The bytes are the receipts' own: the fake execution's PIE and the fake proof, header first.
  expect((await readFile((await pie.path())!)).toString()).toBe('PK fake pie');
  expect((await readFile((await proof.path())!)).toString('hex')).toBe(PROVER_HEADER + '00');
  const result = JSON.parse((await page.locator('#proof-measurement').textContent()) ?? '{}');
  expect(Object.keys(result).join(' ')).not.toMatch(/sha|pepper|jwt|token|request/i);
  expect(sent).toEqual([]);
  expect(world.recoverRequests).toEqual([]);
  expect(world.owners).toEqual(['0x123']);
  expect(await vaultKeys(page)).not.toContain('account');
});

test('with KAMUI_EXPORT_PIE and the box left alone, the measuring sign-in keeps and offers no file', async ({
  page,
  context,
}) => {
  const { sent, downloads } = await exporting(page, context);
  await page.goto('/');
  await page.getByRole('button', { name: 'Measure with Google' }).click();

  await expect(page.getByRole('heading', { name: 'Proof measured' })).toBeVisible(signingIn);
  await expect(page.locator('#measure-files')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Save the/ })).toHaveCount(0);
  expect(downloads).toEqual([]);
  expect(sent).toEqual([]);
});

test('when proving fails after the execution, no file is saved or offered, though the box was ticked', async ({
  page,
  context,
}) => {
  const { world, sent, downloads } = await exporting(page, context);
  // The execution's receipt, with its PIE, is handed over; then the prover fails.
  await context.route(`${KEYCHAIN}${PROVER_PATH}public-run-controller.mjs`, (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: `export class PublicRunController {
        constructor(h) { this.h = h }
        async start() {
          await this.h.save({ kind: 'execution', pie: Array.from(new TextEncoder().encode('PK fake pie')) });
          this.h.onStatus({ kind: 'error', error: 'out of memory' });
        }
        cancel() {}
      }`,
    }),
  );
  await page.goto('/');
  await page.getByLabel('Keep the execution and the proof in this page, so I can save them').check();
  await page.getByRole('button', { name: 'Measure with Google' }).click();

  await expect(page.getByRole('alert')).toBeVisible(signingIn);
  await expect(page.getByRole('heading', { name: 'Proof measured' })).toHaveCount(0);
  await expect(page.locator('#measure-files')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Save the/ })).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('kamui-login-');
  expect(downloads).toEqual([]);
  expect(sent).toEqual([]);
  expect(world.recoverRequests).toEqual([]);
});
