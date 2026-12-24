// The measure-only sign-in of issue #44 (KAMUI_MEASURE_PROOF=1, Sepolia only): it makes the login
// proof, shows how long it took and stops. Nothing is deployed, relayed or stored as a login.
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { KEYCHAIN, installFakes, newWorld, signingIn, type World } from './fakes';

async function measuring(context: BrowserContext, world: World, { phone = true, on = true } = {}) {
  await installFakes(context, world);
  await context.route(`${KEYCHAIN}/config.json`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), measureProof: on } });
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
});

test('a measure-only sign-in refuses an account that does not exist yet, and deploys nothing', async ({
  page,
  context,
}) => {
  const world = newWorld();
  await measuring(context, world);
  const sent = writes(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Measure with Google' }).click();
  await expect(page.getByRole('alert')).toContainText(
    'Measuring needs an account that already exists on Sepolia',
    signingIn,
  );
  expect(sent).toEqual([]);
  expect(world.deployed).toBe(false);
  expect(world.recoverRequests).toEqual([]);
});

test('without the setting there is no measuring sign-in, on a computer or a phone', async ({ page, context }) => {
  const world = newWorld();
  await measuring(context, world, { on: false, phone: false });
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
  await expect(page.locator('#measure-proof')).toHaveCount(0);
});
