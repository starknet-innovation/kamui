// Version 2 of the account class: the waiting period for sign-ins on a new device, and keeping the
// sessions when an owner is added. In a real browser against the fakes in tests/fakes.ts.
import { expect, test, type Page } from '@playwright/test';
import { installApp, installFakes, newWorld, runVersion2, selectorOf, signingIn, unfold, type World } from './fakes';
import { installSoftwareAuthenticator } from './software-authenticator';

const DAY = 86_400;
const HOUR = 3600;
const now = () => Math.floor(Date.now() / 1000);
const OTHER_DEVICE = '0x777';

const WAITING = 'This device is waiting to join your account';
const NOTICE = 'A new device is waiting to join this account';

async function setup(page: Page): Promise<World> {
  const world = newWorld();
  await installFakes(page.context(), world);
  await installApp(page.context(), 'http://localhost:5199');
  return world;
}

const accountPage = (page: Page) => expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
const heading = (page: Page, name: string) => page.getByRole('heading', { name });
const signIn = (page: Page) => page.getByRole('button', { name: 'Continue with Google' }).click();

/** Signed in on this device, on an account that runs version 2 of the class. */
async function signedIn(page: Page, delay = 0): Promise<World> {
  const world = await setup(page);
  await page.goto('/');
  await signIn(page);
  await accountPage(page);
  runVersion2(world, delay);
  await page.goto('/');
  await accountPage(page);
  return world;
}

/** This device signs in to an account another device owns, which makes a new one wait. */
async function signsInAndWaits(page: Page, delay = 3 * DAY): Promise<World> {
  const world = await setup(page);
  world.deployed = true;
  world.owners = [OTHER_DEVICE];
  runVersion2(world, delay);
  await page.goto('/');
  await signIn(page);
  await expect(heading(page, WAITING)).toBeVisible(signingIn);
  return world;
}

const lastCall = (world: World) => world.sponsorRequests.at(-1)!.calls[0]!;
const addSession = (world: World) =>
  world.sessions.set('0x5e55', {
    validUntil: BigInt(now() + DAY),
    maxCalls: 5n,
    maxFee: 1n,
    scope: [],
    policies: new Map(),
  });

test.describe('the waiting period on the account page', () => {
  test('an account of an earlier class is offered neither the waiting period nor the choice to keep sessions', async ({
    page,
  }) => {
    await installSoftwareAuthenticator(page.context());
    await setup(page);
    await page.goto('/');
    await signIn(page);
    await accountPage(page);
    await expect(heading(page, 'Waiting period for new devices')).toHaveCount(0);
    await unfold(page, 'Protect this account with a passkey');
    await page.getByRole('button', { name: "Add a passkey and keep this device's key" }).click();
    await expect(page.getByRole('alertdialog').getByRole('button')).toHaveText(['Yes, add a passkey', 'Cancel']);
  });

  test('it is off until an owner asks for one, and the request can be dropped', async ({ page }) => {
    const world = await signedIn(page);
    await unfold(page, 'Waiting period for new devices');
    await expect(page.getByText('There is no waiting period: a new device joins at once.')).toBeVisible();
    await page.getByRole('button', { name: 'Wait 3 days' }).click();
    await expect(page.getByRole('alertdialog')).toContainText('The change itself takes effect after 2 days.');
    await page.getByRole('button', { name: 'Yes, change it' }).click();
    await expect(page.getByText(/This changes to 3 days in 48 hours/)).toBeVisible();
    expect(lastCall(world)).toMatchObject({ selector: selectorOf('set_login_delay'), data: ['0x3f480'] });
    // One request at a time on the page.
    await expect(page.getByRole('button', { name: /^Wait / })).toHaveCount(0);

    await page.getByRole('button', { name: 'Drop this change' }).click();
    await expect(page.getByText('The change of the waiting period was dropped.')).toBeVisible();
    expect(lastCall(world).data).toEqual(['0x0']);
    await expect(page.getByRole('button', { name: 'Wait 3 days' })).toBeVisible();
  });

  test('turning a period of 7 days off waits 7 days', async ({ page }) => {
    await signedIn(page, 7 * DAY);
    await unfold(page, 'Waiting period for new devices');
    await expect(page.getByText('A new device waits 7 days.')).toBeVisible();
    await page.getByRole('button', { name: 'No waiting period' }).click();
    await expect(page.getByRole('alertdialog')).toContainText('takes effect after 7 days');
    await page.getByRole('button', { name: 'Yes, change it' }).click();
    await expect(page.getByText(/The waiting period is removed in 7 days/)).toBeVisible();
  });
});

test.describe('a sign-in that waits', () => {
  test('says when it can finish, survives a reload, and finishes once the period is over', async ({ page }) => {
    const world = await signsInAndWaits(page);
    await expect(page.getByText(/This device can join in (3 days|72 hours)/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Finish signing in' })).toHaveCount(0);
    expect(world.owners).toEqual([OTHER_DEVICE]);
    await page.reload();
    await expect(page.getByText(/This device can join in (3 days|72 hours)/)).toBeVisible();

    world.pendingOverride!.readyAt = now() - 1;
    await page.getByRole('button', { name: 'Check again' }).click();
    await page.getByRole('button', { name: 'Finish signing in' }).click();
    await accountPage(page);
    await expect(page.getByText('This device was added to your account')).toBeVisible();
    expect(world.finishLoginRequests).toHaveLength(1);
    expect(world.owners).toHaveLength(2);
    // One proof for the whole sign-in, and the device stays signed in.
    expect(world.recoverRequests).toHaveLength(1);
    await page.reload();
    await accountPage(page);
  });

  test('signing in again on the same device neither restarts the wait nor makes a second proof', async ({ page }) => {
    const world = await signsInAndWaits(page);
    const { readyAt } = world.pendingOverride!;
    await page.getByRole('button', { name: 'Sign in another way' }).click();
    await signIn(page);
    await expect(heading(page, WAITING)).toBeVisible(signingIn);
    expect(world.pendingOverride!.readyAt).toBe(readyAt);
    expect(world.recoverRequests).toHaveLength(1);
  });

  test('that an owner cancelled is said to be over, and nothing was added', async ({ page }) => {
    const world = await signsInAndWaits(page);
    world.pendingOverride = undefined;
    await page.reload();
    await expect(page.getByText(/The sign-in that was waiting on this device ended before it finished/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
  });

  test('finished by somebody else signs this device in', async ({ page }) => {
    const world = await signsInAndWaits(page);
    world.owners.push(world.pendingOverride!.newKey);
    world.pendingOverride = undefined;
    await page.reload();
    await accountPage(page);
  });

  test('is still shown when Starknet cannot be read', async ({ page }) => {
    const world = await signsInAndWaits(page);
    world.unreadableAccount = true;
    await page.reload();
    await expect(heading(page, WAITING)).toBeVisible();
  });

  test('waits on a device whose earlier key was removed', async ({ page }) => {
    const world = await signedIn(page, 3 * DAY);
    world.owners = [OTHER_DEVICE];
    await page.reload();
    await signIn(page);
    await expect(heading(page, WAITING)).toBeVisible(signingIn);
    world.pendingOverride!.readyAt = now() - 1;
    await page.reload();
    await page.getByRole('button', { name: 'Finish signing in' }).click();
    await accountPage(page);
  });

  test('finished by somebody else signs in a device whose earlier key was removed', async ({ page }) => {
    const world = await signedIn(page, 3 * DAY);
    world.owners = [OTHER_DEVICE];
    await page.reload();
    await signIn(page);
    await expect(heading(page, WAITING)).toBeVisible(signingIn);
    world.owners.push(world.pendingOverride!.newKey);
    world.pendingOverride = undefined;
    await page.reload();
    await accountPage(page);
    // The first sign-in and the one that waited: no third proof.
    expect(world.recoverRequests).toHaveLength(2);
  });

  test('is shown to a signed-in device, which cancels it', async ({ page }) => {
    const world = await signedIn(page, 3 * DAY);
    world.pendingOverride = { readyAt: now() + 3 * DAY + HOUR, newKey: OTHER_DEVICE, count: 0, isLogin: true };
    await page.reload();
    await accountPage(page);
    const notice = page.getByRole('alert').filter({ hasText: NOTICE });
    await expect(notice).toContainText(
      'Somebody signed in with your Google account on a new device. It gets control in 3 days',
    );
    await notice.getByText('Details').click();
    // The account does not store when it started.
    await expect(notice.getByRole('row')).toHaveCount(3);
    await notice.getByRole('button', { name: 'Cancel this sign-in' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Sign-in cancelled.' })).toContainText(
      'The new device was not added. Your apps stay connected.',
    );
    expect(lastCall(world).selector).toBe(selectorOf('cancel_override_recovery'));
    expect(world.pendingOverride).toBeUndefined();
  });
});

test.describe('sessions when a passkey is added', () => {
  for (const [choice, kept] of [
    ['Add it and keep the sessions', true],
    ['Add it and end every session', false],
  ] as const) {
    test(`"${choice}" does that`, async ({ page }) => {
      await installSoftwareAuthenticator(page.context());
      const world = await signedIn(page);
      addSession(world);
      await unfold(page, 'Protect this account with a passkey');
      await page.getByRole('button', { name: "Add a passkey and keep this device's key" }).click();
      const dialog = page.getByRole('alertdialog');
      await expect(dialog.getByRole('button')).toHaveText([
        'Add it and end every session',
        'Add it and keep the sessions',
        'Cancel',
      ]);
      await dialog.getByRole('button', { name: choice }).click();
      await expect(heading(page, 'Owners (2 of 5)')).toBeVisible();
      expect(world.sessions.size).toBe(kept ? 1 : 0);
      expect(lastCall(world).selector).toBe(selectorOf(kept ? 'add_owner_keep_sessions' : 'add_owner_of_kind'));
    });
  }

  test('it is said that an addition also drops a change of the waiting period', async ({ page }) => {
    await installSoftwareAuthenticator(page.context());
    const world = await signedIn(page);
    world.loginDelay!.next = { delay: DAY, at: now() + DAY };
    await page.reload();
    await accountPage(page);
    await unfold(page, 'Protect this account with a passkey');
    await page.getByRole('button', { name: "Add a passkey and keep this device's key" }).click();
    await expect(page.getByRole('alertdialog')).toContainText(
      'It also drops the change of the waiting period you asked for.',
    );
  });
});
