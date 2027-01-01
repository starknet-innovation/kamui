// The keychain's language: the app's `lang` when the browser lists that language, then the
// browser's languages, then English; the page says it in `lang` and `dir`, and machine values stay
// left to right inside a right-to-left page.
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { beginConnect, beginExecute, finishExecute, type ConnectOptions, type KeyValueStore } from '../../sdk/src';
import {
  ACCOUNT,
  KEYCHAIN,
  LEGACY_CLASS_HASH,
  installApp,
  installFakes,
  newWorld,
  proposeUpgrade,
  signingIn,
  type World,
} from './fakes';

const APP = 'http://localhost:5199';
const GAME = '0x2f8ce9fcc5f6e165ab5dcccf865c4c08e7d752d6b930938195683eef9f43dfc';

function memoryStore(): KeyValueStore {
  const data = new Map<string, string>();
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

async function setup(context: BrowserContext) {
  const world = newWorld();
  await installFakes(context, world);
  await installApp(context, APP);
  return world;
}

/** A recovery by a sign-in in another app, with six days and some hours left. */
const sixDaysLeft = (world: World) => ({
  readyAt: Math.floor(Date.now() / 1000) + 6 * 86_400 + 3600,
  newKey: '0x777',
  count: world.revocationCount,
});

/** An account of a class that can be upgraded, as tests/upgrade.spec.ts has it. */
async function upgradeableSetup(context: BrowserContext) {
  const world = newWorld();
  world.legacyDeployed = true;
  world.classVersion = 1;
  world.upgradeListedAt = Math.floor(Date.now() / 1000) - 60;
  await installFakes(context, world);
  await context.route(`${KEYCHAIN}/config.json`, async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    const upgrades = [{ from: LEGACY_CLASS_HASH, to: config.classHash, changes: 'What is new, in English.' }];
    await route.fulfill({ response, json: { ...config, upgrades } });
  });
  return world;
}

/** The browser lists these languages, in order. Playwright's `locale` sets a single one. */
const speaks = (context: BrowserContext, languages: string[]) =>
  context.addInitScript((list) => {
    Object.defineProperty(Navigator.prototype, 'languages', { get: () => list, configurable: true });
  }, languages);

/** An app sends the user to the keychain with a connect request, in `lang` when given. */
async function connectFrom(page: Page, options: Partial<ConnectOptions> = {}) {
  const url = beginConnect(
    {
      keychainUrl: KEYCHAIN,
      redirectUri: `${APP}/`,
      appName: 'Example Game',
      validUntil: Math.floor(Date.now() / 1000) + 3600,
      maxCalls: 20,
      calls: [{ to: GAME, entrypoint: 'move' }],
      ...options,
    },
    memoryStore(),
  );
  await page.goto(`${APP}/`);
  await page.evaluate((target) => location.assign(target), url);
  await page.waitForURL(`${KEYCHAIN}/connect`);
}

test.describe('an English browser', () => {
  test.use({ locale: 'en-US' });

  test('the app asking for Spanish wins over the browser when the player reads Spanish too', async ({
    page,
    context,
  }) => {
    await setup(context);
    await speaks(context, ['en-US', 'es']);
    await connectFrom(page, { lang: 'es' });
    await expect(page.getByRole('heading', { name: 'Iniciar sesión' })).toBeVisible();
    await expect(page.locator('p.origin')).toHaveText(`${APP} quiere conectarse. Primero inicia sesión.`);
    await expect(page.getByRole('button', { name: 'Continuar con Google' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cancelar' })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'es');
    await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
  });

  test('the app asking for a language the player does not read is ignored', async ({ page, context }) => {
    await setup(context);
    await connectFrom(page, { lang: 'ar' });
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expect(page.getByText(`${APP} wants to connect. Sign in first.`)).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
  });

  test('a language the keychain does not have falls back to English', async ({ page, context }) => {
    await setup(context);
    await connectFrom(page, { lang: 'xx' });
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expect(page.getByText(`${APP} wants to connect. Sign in first.`)).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
  });

  test('an app in Hebrew, with no Hebrew table, gets English laid out left to right', async ({ page, context }) => {
    await setup(context);
    await speaks(context, ['he-IL', 'en-US']);
    await connectFrom(page, { lang: 'he' });
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
    expect(await page.locator('main').evaluate((node) => getComputedStyle(node).direction)).toBe('ltr');
  });

  test('a refused transaction says why in the language the app asked for, and tells the site in English', async ({
    page,
    context,
  }) => {
    const world = await setup(context);
    await speaks(context, ['en-US', 'es']);
    await page.goto('/');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);

    const store = memoryStore();
    const calls = [{ contractAddress: ACCOUNT, entrypoint: 'add_owner', calldata: ['0x666', '0x2', '0x1', '0x2'] }];
    const url = beginExecute(
      { keychainUrl: KEYCHAIN, redirectUri: `${APP}/`, appName: 'Example Game', lang: 'es', calls },
      store,
    );
    await page.goto(`${APP}/`);
    await page.evaluate((target) => location.assign(target), url);
    await page.waitForURL(`${KEYCHAIN}/execute`);

    await expect(page.getByText('Kamui no aprobará esta solicitud.', { exact: false })).toBeVisible();
    const reason = page.locator('.error li');
    await expect(reason).toHaveText("'add_owner' actúa sobre tu propia cuenta");
    await expect(reason.locator('bdi[dir="ltr"]')).toHaveText('add_owner');
    await expect(page.getByRole('button', { name: 'Aprobar' })).toHaveCount(0);
    await page.getByRole('link', { name: /^Volver a / }).click();
    await page.waitForURL(`${APP}/**`);
    // Apps switch on the reason, so it stays the SDK's English whatever the page's language.
    expect(() => finishExecute(new URL(page.url()).hash, store)).toThrow(
      "keychain: refused by the keychain: 'add_owner' targets your account itself",
    );
    expect(world.sponsorRequests).toHaveLength(0);
  });

  test('an app asking for Arabic, which the player reads, gets the Arabic table, right to left, and the origin stays left to right', async ({
    page,
    context,
  }) => {
    await setup(context);
    await speaks(context, ['en-US', 'ar']);
    await connectFrom(page, { lang: 'ar' });
    await expect(page.getByRole('heading', { name: 'تسجيل الدخول' })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.locator('html')).toHaveAttribute('lang', 'ar');
    const origin = page.locator('p.origin bdi[dir="ltr"]');
    await expect(origin).toHaveText(APP);
    await expect(page.locator('p.origin')).toHaveText(`يريد ${APP} الاتصال. سجّل الدخول أولًا.`);
    expect(await origin.evaluate((node) => getComputedStyle(node).direction)).toBe('ltr');
    expect(await page.locator('main').evaluate((node) => getComputedStyle(node).direction)).toBe('rtl');
  });
});

test.describe('a browser in Mexican Spanish', () => {
  test.use({ locale: 'es-MX' });

  test('the account page and the connect screen are in Spanish', async ({ page, context }) => {
    await setup(context);
    await page.goto('/');
    await expect(page.locator('html')).toHaveAttribute('lang', 'es');
    await expect(page.getByRole('heading', { name: 'Iniciar sesión' })).toBeVisible();
    await page.getByRole('button', { name: 'Continuar con Google' }).click();
    await expect(page.getByRole('heading', { name: 'Tu cuenta' })).toBeVisible(signingIn);
    await expect(page.getByRole('heading', { name: 'Protege esta cuenta', exact: true })).toBeVisible();

    await connectFrom(page);
    await expect(page.getByRole('heading', { name: 'Solicitud de conexión' })).toBeVisible();
    await expect(
      page.getByText('Se presenta como "Example Game". Confía en la dirección de arriba, no en el nombre.'),
    ).toBeVisible();
    await expect(
      page.getByText(
        'Pide un permiso de sesión: permiso para actuar por tu cuenta sin preguntarte cada vez, dentro de estos límites.',
      ),
    ).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Qué puede llamar' })).toBeVisible();
    await expect(page.getByText('hasta 20, todas pagadas por Kamui')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Aprobar' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Rechazar' })).toBeVisible();
    // The address stays left to right, in its own element, inside the Spanish table.
    await expect(page.locator('code[dir="ltr"]').first()).toBeVisible();
    // Dates are Mexican Spanish ("dom 21 dic, 14:05"), counted words agree ("en 60 minutos").
    await expect(page.getByText(/\(en (\d+ minutos|1 hora)\)/)).toBeVisible();
  });

  test('a pending recovery is explained and cancelled in Spanish', async ({ page, context }) => {
    const world = await setup(context);
    await page.goto('/');
    await page.getByRole('button', { name: 'Continuar con Google' }).click();
    await expect(page.getByRole('heading', { name: 'Tu cuenta' })).toBeVisible(signingIn);
    world.pendingOverride = sixDaysLeft(world);

    const box = page.getByRole('alert').filter({ hasText: 'Alguien está intentando recuperar esta cuenta' });
    await page.goto('/');
    await expect(box).toContainText(
      /El \d+ .+ a las? \d.+ se usó un inicio de sesión con tu cuenta de Google en otra aplicación para agregar un dispositivo nuevo a esta cuenta\. Obtiene el control en 6 días \(.+\), a menos que canceles\./,
    );
    await box.getByText('Detalles').click();
    await expect(box.getByRole('row').first()).toHaveText('Clave nueva0x777');

    // Above a site's request, in short.
    await connectFrom(page);
    await expect(box).toContainText('Tiempo que falta para que obtenga el control: 6 días.');
    await expect(box.getByRole('link', { name: 'Ver detalles' })).toBeVisible();

    await box.getByRole('button', { name: 'Cancelar esta recuperación' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Recuperación cancelada.' })).toContainText(
      'El dispositivo nuevo no se agregó. Tus aplicaciones siguen conectadas.',
    );
  });

  test('an upgrade is offered, started and finished in Spanish', async ({ page, context }) => {
    const world = await upgradeableSetup(context);
    await page.goto('/');
    await page.getByRole('button', { name: 'Continuar con Google' }).click();
    await expect(page.getByRole('heading', { name: 'Hay una versión nueva de Kamui' })).toBeVisible(signingIn);
    // The class table's own sentence is English, and says so to a screen reader.
    await expect(page.getByText('What is new, in English.')).toHaveAttribute('lang', 'en');
    await page.getByRole('button', { name: 'Iniciar la actualización' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Sí, iniciarla' }).click();
    await expect(page.getByRole('heading', { name: 'Tu actualización está en espera' })).toBeVisible();
    await expect(page.getByText(/Se puede terminar en 48 horas \(/)).toBeVisible();

    [...world.pendingOps.values()].at(-1)!.validAfter = Math.floor(Date.now() / 1000) - 60;
    await page.reload();
    await page.getByRole('button', { name: 'Terminar la actualización' }).click();
    await expect(page.getByText('Actualización terminada. Tu cuenta usa la versión nueva de Kamui.')).toBeVisible();
  });
});

test.describe('a browser in Arabic', () => {
  test.use({ locale: 'ar' });

  test('with no language from the app, the connect screen is in Arabic, right to left, values left to right', async ({
    page,
    context,
  }) => {
    await setup(context);
    await page.goto('/');
    await expect(page.locator('html')).toHaveAttribute('lang', 'ar');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await page.getByRole('button', { name: 'المتابعة عبر Google' }).click();
    await expect(page.getByRole('heading', { name: 'حسابك' })).toBeVisible(signingIn);

    await connectFrom(page);
    await expect(page.locator('html')).toHaveAttribute('lang', 'ar');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.getByRole('heading', { name: 'طلب اتصال' })).toBeVisible();
    await expect(page.getByText('يقدّم نفسه باسم "Example Game". ثق بالعنوان أعلاه، لا بالاسم.')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'ما يمكنه استدعاؤه' })).toBeVisible();
    expect(await page.locator('main').evaluate((node) => getComputedStyle(node).direction)).toBe('rtl');

    // The origin and the account address are machine values: ASCII, unchanged, left to right.
    const origin = page.locator('p.origin bdi[dir="ltr"]');
    await expect(origin).toHaveText(APP);
    expect(await origin.evaluate((node) => getComputedStyle(node).direction)).toBe('ltr');
    const address = page.locator(`code[dir="ltr"][title="${ACCOUNT}"]`).first();
    await expect(address).toHaveText(/^0x[0-9a-f]+…[0-9a-f]+$/);
    expect(await address.evaluate((node) => getComputedStyle(node).direction)).toBe('ltr');
    expect(await address.evaluate((node) => getComputedStyle(node).fontFamily)).toMatch(/^"?JetBrains Mono/);

    // Counts are written by Intl for the page's language: Chrome writes "ar" with Western digits.
    expect(await page.evaluate(() => new Intl.NumberFormat('ar', { useGrouping: false }).format(20))).toBe('20');
    await expect(page.getByText('بحد أقصى 20، يدفعها Kamui كلها')).toBeVisible();

    // Deny is still first in the DOM: the mirroring is the stylesheet's, not the markup's.
    const approve = page.getByRole('button', { name: 'موافقة' });
    const deny = page.getByRole('button', { name: 'رفض' });
    await expect(approve).toBeVisible();
    await expect(deny).toBeVisible();
    const order = await page
      .locator('button')
      .evaluateAll((buttons) =>
        buttons.map((button) => button.textContent?.trim()).filter((text) => text === 'موافقة' || text === 'رفض'),
      );
    expect(order).toEqual(['رفض', 'موافقة']);

    // Arabic letters fit their lines: no heading or button clips its text.
    const clipped = await page
      .locator('main h1, main h2, main button, main p')
      .evaluateAll((nodes) =>
        nodes.filter((node) => node.scrollHeight > node.clientHeight + 1).map((node) => node.textContent),
      );
    expect(clipped).toEqual([]);
  });

  test('the recovery and upgrade warnings are in Arabic, values left to right', async ({ page, context }) => {
    const world = await upgradeableSetup(context);
    await page.goto('/');
    await page.getByRole('button', { name: 'المتابعة عبر Google' }).click();
    await expect(page.getByRole('heading', { name: 'حسابك' })).toBeVisible(signingIn);
    world.legacyPendingOverride = sixDaysLeft(world);
    proposeUpgrade(world);
    await page.reload();

    const recovery = page.getByRole('alert').filter({ hasText: 'هناك من يحاول استعادة هذا الحساب' });
    await expect(recovery).toContainText('الوقت المتبقي: 6 أيام (');
    await recovery.getByText('التفاصيل').click();
    const key = recovery.locator('code').first();
    await expect(key).toHaveText('0x777');
    expect(await key.evaluate((node) => getComputedStyle(node).direction)).toBe('ltr');
    await expect(recovery.getByRole('button', { name: 'إلغاء هذه الاستعادة' })).toBeVisible();

    const upgrade = page.getByRole('alert').filter({ hasText: 'هناك ترقية لحسابك قيد الانتظار' });
    await expect(upgrade).toContainText('يمكن إكمالها بعد 48 ساعة (');
    await expect(upgrade.getByRole('button', { name: 'إلغاء الترقية' })).toBeVisible();
  });
});
