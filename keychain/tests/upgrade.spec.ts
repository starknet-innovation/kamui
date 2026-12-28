// Upgrading an account in place, in a real browser against the fakes in tests/fakes.ts. The account
// runs the test server's legacy class, here one that can be upgraded, and the class table offers
// the current one. Every state is read from the fake chain: the tests change it there and reload.
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import {
  ACCOUNT,
  CLASS_HASH,
  KEYCHAIN,
  LEGACY_ACCOUNT,
  LEGACY_CLASS_HASH,
  RPC,
  STRK,
  installFakes,
  newWorld,
  proposeUpgrade,
  selectorOf,
  signingIn,
  type World,
} from './fakes';

const OFFER = 'A new version of Kamui is available';
const CHANGES = 'Sign in with Discord, and approve several transactions at once.';
const SAME_ACCOUNT = 'Your address, tokens and NFTs stay the same. There is nothing to move.';
const now = () => Math.floor(Date.now() / 1000);

function upgradeableWorld(): World {
  const world = newWorld();
  world.legacyDeployed = true;
  world.classVersion = 1;
  world.upgradeListedAt = now() - 60;
  return world;
}

/** Signs in with Google, with the class table offering `CLASS_HASH` unless `offered` is false. */
async function open(page: Page, context: BrowserContext, world: World, offered = true) {
  await installFakes(context, world);
  if (offered) {
    await context.route(`${KEYCHAIN}/config.json`, async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: { ...(await response.json()), upgrades: [{ from: LEGACY_CLASS_HASH, to: CLASS_HASH, changes: CHANGES }] },
      });
    });
  }
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
}

async function reload(page: Page) {
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible();
}

async function confirm(page: Page) {
  const box = page.getByRole('alertdialog');
  await box.getByRole('button', { name: /^Yes/ }).click();
  await expect(box).toHaveCount(0);
}

const shot = async (page: Page, name: string) => {
  if (test.info().project.name === 'chrome') await page.screenshot({ path: `test-results/upgrade-${name}.png` });
};

async function expectNothing(page: Page) {
  await expect(page.locator('#view')).not.toContainText(/upgrade|new version/i);
}

test.describe('upgrading an account in place', () => {
  test('nothing is shown when no newer version is offered, whether or not the account could be upgraded', async ({
    page,
    context,
  }) => {
    const world = newWorld();
    await open(page, context, world, false);
    await expectNothing(page);
    world.classVersion = 1;
    await reload(page);
    await expectNothing(page);
    await shot(page, 'nothing');
  });

  test('nothing is shown when the class table offers a version the chain does not list', async ({ page, context }) => {
    const world = upgradeableWorld();
    world.upgradeListedAt = undefined;
    await open(page, context, world);
    await expectNothing(page);
    await expect(page.getByRole('heading', { name: 'Move to your new Kamui account' })).toHaveCount(0);
  });

  test('an account that cannot be upgraded is still offered the move to a new account', async ({ page, context }) => {
    const world = upgradeableWorld();
    world.classVersion = undefined;
    await open(page, context, world);
    await expect(page.getByRole('heading', { name: 'Move to your new Kamui account' })).toBeVisible();
    await expect(page.getByRole('heading', { name: OFFER })).toHaveCount(0);
  });

  test('an upgrade started with the fee paid by the account is still known to come from this device', async ({
    page,
    context,
  }) => {
    const world = upgradeableWorld();
    world.tokens.set(BigInt(STRK), { symbol: 'STRK', decimals: 18 });
    world.balances.set(BigInt(STRK), new Map([[BigInt(LEGACY_ACCOUNT), 5n * 10n ** 18n]]));
    await open(page, context, world);
    world.budgetSpent = { code: 'ACCOUNT_FUNDING_CAP', retryAfter: 3600 };
    await page.getByRole('button', { name: 'Start the upgrade' }).click();
    await page.getByRole('button', { name: /^Yes/ }).click();
    await page.getByRole('button', { name: /^Pay up to/ }).click();
    await expect(page.getByText('Upgrade started. Come back in 48 hours to finish it.')).toBeVisible();
    expect(world.ownTransactions).toHaveLength(1);
    await reload(page);
    await expect(
      page.getByText('You started an upgrade to the new version of Kamui from this device.', { exact: false }),
    ).toBeVisible();
  });

  test('a device starts the upgrade, sees it waiting after a reload, and finishes it after 48 hours', async ({
    page,
    context,
  }) => {
    const world = upgradeableWorld();
    await open(page, context, world);
    await expect(page.getByRole('heading', { name: OFFER })).toBeVisible();
    await expect(page.getByText(CHANGES)).toBeVisible();
    await expect(page.getByText(SAME_ACCOUNT, { exact: true })).toBeVisible();
    await expect(
      page.getByText(
        'The upgrade takes 48 hours. Until it is finished your account works as before, and any device signed in to it can cancel. Signing in on a new device, or adding or removing an owner, cancels it too.',
        { exact: true },
      ),
    ).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Move to your new Kamui account' })).toHaveCount(0);
    await shot(page, 'offered');

    await page.getByRole('button', { name: 'Start the upgrade' }).click();
    await expect(
      page
        .getByRole('alertdialog')
        .getByText(
          'Start the upgrade to the new version? You can finish it in 48 hours, and any of your devices can cancel it until then.',
          { exact: true },
        ),
    ).toBeVisible();
    await confirm(page);
    await expect(page.getByText('Upgrade started. Come back in 48 hours to finish it.')).toBeVisible();
    expect(world.sponsorRequests).toHaveLength(1);
    expect(world.sponsorRequests[0]!.endpoint).toBe('/api/wallet/sponsor');
    expect(world.sponsorRequests[0]!.calls).toHaveLength(1);
    expect(world.sponsorRequests[0]!.calls[0]!.selector).toBe(selectorOf('propose_upgrade'));
    expect(world.sponsorRequests[0]!.calls[0]!.data.map(BigInt)).toEqual([BigInt(CLASS_HASH), 0n]);

    await reload(page);
    await expect(page.getByRole('heading', { name: 'Your upgrade is waiting' })).toBeVisible();
    await expect(
      page.getByText(
        'You started an upgrade to the new version of Kamui from this device. It can be finished in 48 hours (',
        { exact: false },
      ),
    ).toBeVisible();
    await expect(page.getByText(SAME_ACCOUNT, { exact: true })).toBeVisible();
    await expect(
      page.getByText(
        'Your account works as before until the upgrade is finished. Any device signed in to it can cancel. Signing in on a new device, or adding or removing an owner, cancels it too.',
        { exact: true },
      ),
    ).toBeVisible();
    await expect(page.getByRole('heading', { name: OFFER })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Finish the upgrade' })).toHaveCount(0);
    await expect(page.getByText('this device did not start it', { exact: false })).toHaveCount(0);
    await shot(page, 'waiting');

    const op = [...world.pendingOps.values()][0]!;
    op.validAfter = now() - 60;
    await reload(page);
    await expect(page.getByRole('heading', { name: 'Your upgrade is ready' })).toBeVisible();
    await expect(page.getByText('It can be finished now, until ', { exact: false })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cancel the upgrade' })).toBeVisible();
    await shot(page, 'ready');
    await page.getByRole('button', { name: 'Finish the upgrade' }).click();
    await expect(page.getByText('Upgrade finished. Your account runs the new version of Kamui.')).toBeVisible();
    expect(world.upgradeExecutions).toEqual([
      { account: LEGACY_ACCOUNT, opId: world.upgradeEvents[0]!.opId, newClass: expect.any(String), data: [] },
    ]);
    expect(BigInt(world.upgradeExecutions[0].newClass)).toBe(BigInt(CLASS_HASH));
    await shot(page, 'finished');
    await reload(page);
    await expectNothing(page);
    await expect(page.getByText(LEGACY_ACCOUNT)).toBeVisible();
    await expect(page.getByText(ACCOUNT)).toHaveCount(0);
  });

  test('after an upgrade from another device, a pending recovery is still shown on the first visit', async ({
    page,
    context,
  }) => {
    const world = upgradeableWorld();
    await open(page, context, world);
    world.legacyUpgraded = true;
    world.legacyPendingOverride = { readyAt: now() + 6 * 86_400, newKey: '0x777', count: world.revocationCount };
    await reload(page);
    await expect(
      page.getByRole('alert').filter({ hasText: 'Someone is trying to recover this account' }),
    ).toBeVisible();
    await expect(page.getByText('Kamui could not check whether someone is recovering', { exact: false })).toHaveCount(
      0,
    );
  });

  test('the device that started an upgrade cancels it, and can start again', async ({ page, context }) => {
    const world = upgradeableWorld();
    await open(page, context, world);
    await page.getByRole('button', { name: 'Start the upgrade' }).click();
    await confirm(page);
    await page.getByRole('button', { name: 'Cancel the upgrade' }).click();
    await confirm(page);
    await expect(page.getByText('Upgrade cancelled. Your account stays on the version it runs now.')).toBeVisible();
    expect(world.sponsorRequests[1]!.calls[0]!.selector).toBe(selectorOf('cancel_upgrade'));
    expect(world.sponsorRequests[1]!.calls[0]!.data).toHaveLength(1);
    await expect(page.getByRole('button', { name: 'Start the upgrade' })).toBeVisible();
    await shot(page, 'cancelled');
  });

  test('an upgrade this device did not start is a warning with the cancel button first, even with nothing offered', async ({
    page,
    context,
  }) => {
    const world = upgradeableWorld();
    await open(page, context, world, false);
    const op = proposeUpgrade(world);
    await reload(page);
    const warning = page.getByRole('alert');
    await expect(warning).toContainText(
      'An upgrade of your account is waiting, and as far as Kamui can tell this device did not start it. It can be finished in 48 hours (',
    );
    await expect(warning).toContainText(
      'If you did not start it on another device, cancel it now, then remove every owner you do not recognise.',
    );
    await expect(warning.getByRole('button')).toHaveText(['Cancel the upgrade']);
    // Above everything else on the page.
    const above = await warning.evaluate((node) => {
      const siblings = [...node.parentElement!.children];
      return siblings
        .slice(0, siblings.indexOf(node))
        .map((sibling) => sibling.textContent)
        .join('');
    });
    expect(above).toBe('');
    await shot(page, 'other-device-waiting');

    op.validAfter = now() - 60;
    await reload(page);
    await expect(warning.getByRole('button')).toHaveText(['Cancel the upgrade', 'Finish the upgrade']);
    await shot(page, 'other-device-ready');

    await warning.getByRole('button', { name: 'Cancel the upgrade' }).click();
    await confirm(page);
    await expect(page.getByText('Upgrade cancelled.', { exact: false })).toBeVisible();
    expect(op.cancelled).toBe(true);
    await expect(warning).toHaveCount(0);
  });

  test('a waiting upgrade is not hidden by a later one that was cancelled, and one to an unknown version cannot be finished here', async ({
    page,
    context,
  }) => {
    const world = upgradeableWorld();
    await open(page, context, world);
    proposeUpgrade(world, { newClass: '0xbad' }).validAfter = now() - 60;
    proposeUpgrade(world, { data: ['0x1'] }).cancelled = true;
    await reload(page);
    const warning = page.getByRole('alert');
    await expect(warning).toHaveCount(1);
    await expect(warning).toContainText('It is to a version this site does not know.');
    await expect(warning.getByRole('button')).toHaveText(['Cancel the upgrade']);
    await shot(page, 'unknown-version');
  });

  test('an expired upgrade, and one ended by a change of owners, are explained and can be started again', async ({
    page,
    context,
  }) => {
    const world = upgradeableWorld();
    await open(page, context, world);
    const op = proposeUpgrade(world);
    op.validAfter = now() - 15 * 86_400;
    op.expiresAt = now() - 86_400;
    await reload(page);
    await expect(
      page.getByText('Your last upgrade was not finished in time and has expired. You can start it again.'),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Start the upgrade' })).toBeVisible();
    await shot(page, 'expired');

    proposeUpgrade(world);
    world.generation += 1;
    await reload(page);
    await expect(
      page.getByText(
        'Your last upgrade was cancelled because the owners of your account changed. You can start it again.',
      ),
    ).toBeVisible();
    await shot(page, 'owners-changed');
    await page.getByRole('button', { name: 'Start the upgrade' }).click();
    await confirm(page);
    await expect(page.getByRole('heading', { name: 'Your upgrade is waiting' })).toBeVisible();
  });

  test('when the waiting upgrades cannot be read, the page says so', async ({ page, context }) => {
    const world = upgradeableWorld();
    await open(page, context, world);
    proposeUpgrade(world);
    await context.route(`${RPC}/**`, async (route) => {
      const { id, method } = route.request().postDataJSON() ?? {};
      if (method !== 'starknet_getEvents') return route.fallback();
      await route.fulfill({
        headers: { 'access-control-allow-origin': '*' },
        json: { jsonrpc: '2.0', id, error: { code: -32000, message: 'fake chain: the node is unavailable' } },
      });
    });
    await reload(page);
    await expect(
      page.getByText(
        'Kamui could not check whether an upgrade of your account is waiting. Reload the page to try again.',
        { exact: true },
      ),
    ).toBeVisible();
    await expect(page.getByRole('heading', { name: OFFER })).toHaveCount(0);
  });

  test('a version withdrawn from the list can only be cancelled', async ({ page, context }) => {
    const world = upgradeableWorld();
    await open(page, context, world);
    proposeUpgrade(world).validAfter = now() - 60;
    world.upgradeListedAt = undefined;
    await reload(page);
    await expect(page.getByRole('alert')).toContainText(
      'Kamui has withdrawn this version, so it cannot be finished now.',
    );
    await expect(page.getByRole('alert').getByRole('button')).toHaveText(['Cancel the upgrade']);
    await shot(page, 'withdrawn');
  });
});
