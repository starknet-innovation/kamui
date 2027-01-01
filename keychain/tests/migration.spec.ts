// Moving to a new Kamui account, in a real browser against the fakes in tests/fakes.ts. The test
// server serves two classes: the current one (CLASS_HASH) and a legacy one it no longer creates
// (LEGACY_CLASS_HASH, KAMUI_LEGACY_ACCOUNT_CLASS_HASHES in playwright.config.ts).
import { expect, test, type Page } from '@playwright/test';
import {
  ACCOUNT,
  ETH,
  KEYCHAIN,
  LEGACY_ACCOUNT,
  STRK,
  installFakes,
  newWorld,
  selectorOf,
  signingIn,
  unfold,
  type World,
} from './fakes';

const MOVE_HEADING = 'Move to your new Kamui account';
/** 1.5 STRK, 18 decimals. */
const ONE_AND_A_HALF = 1_500_000_000_000_000_000n;

/** A Google user whose account exists only on the legacy class, holding some STRK and no ETH. */
function legacyWorld(): World {
  const world = newWorld();
  world.legacyDeployed = true;
  world.tokens.set(BigInt(STRK), { symbol: 'STRK', decimals: 18 });
  world.tokens.set(BigInt(ETH), { symbol: 'ETH', decimals: 18 });
  world.balances.set(BigInt(STRK), new Map([[BigInt(LEGACY_ACCOUNT), ONE_AND_A_HALF]]));
  return world;
}

async function signInWithGoogle(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
}

/** Answers the page's own confirmation. */
async function confirm(page: Page) {
  const box = page.getByRole('alertdialog');
  await box.getByRole('button', { name: /^Yes/ }).click();
  await expect(box).toHaveCount(0);
}

/** The address the "Your account" table shows. */
const shownAddress = (page: Page) =>
  page
    .getByRole('heading', { name: 'Your account' })
    .locator('xpath=following-sibling::table[1]')
    .locator('code')
    .first();

test.describe('moving to a new account', () => {
  test('a new user gets the current class and sees no move', async ({ page, context }) => {
    const world = newWorld();
    await installFakes(context, world);
    await signInWithGoogle(page);
    expect(world.recoverRequests.map((request) => request.account)).toEqual([ACCOUNT]);
    expect(world.deployed).toBe(true);
    expect(world.legacyDeployed).toBe(false);
    await expect(page.getByRole('heading', { name: MOVE_HEADING })).toHaveCount(0);
  });

  test('a user whose account is on the legacy class signs in to it, and is offered the move', async ({
    page,
    context,
  }) => {
    const world = legacyWorld();
    await installFakes(context, world);
    await signInWithGoogle(page);
    // The sign-in found the legacy account deployed and added this device to it; nothing was created on the current class.
    expect(world.recoverRequests.map((request) => request.account)).toEqual([LEGACY_ACCOUNT]);
    expect(world.deployed).toBe(false);
    await expect(shownAddress(page)).toHaveText(LEGACY_ACCOUNT);
    await expect(page.getByRole('heading', { name: MOVE_HEADING })).toBeVisible();
    await expect(page.getByText('Create your new account', { exact: false })).toBeVisible();
    // The old account's own sections still work: owners are listed.
    await expect(page.getByRole('heading', { name: /^Owners \(1 of/ })).toBeVisible();
  });

  test('an account upgraded in place keeps its address: sign-in opens it, proves for it, and no move is offered', async ({
    page,
    context,
  }) => {
    const world = legacyWorld();
    world.legacyUpgraded = true;
    await installFakes(context, world);
    await signInWithGoogle(page);
    expect(world.recoverRequests.map((request) => request.account)).toEqual([LEGACY_ACCOUNT]);
    expect(world.deployed).toBe(false);
    await expect(shownAddress(page)).toHaveText(LEGACY_ACCOUNT);
    await expect(page.getByRole('heading', { name: MOVE_HEADING })).toHaveCount(0);
  });

  test('a signed-in device notices that its account was upgraded since the last visit', async ({ page, context }) => {
    const world = legacyWorld();
    await installFakes(context, world);
    await signInWithGoogle(page);
    await expect(page.getByRole('heading', { name: MOVE_HEADING })).toBeVisible();
    world.legacyUpgraded = true;
    await page.reload();
    await expect(shownAddress(page)).toHaveText(LEGACY_ACCOUNT);
    await expect(page.getByRole('heading', { name: MOVE_HEADING })).toHaveCount(0);
  });

  test('the three steps: the same key owns the new account, one sponsored transaction moves the funds, finishing leaves the new account', async ({
    page,
    context,
  }) => {
    const world = legacyWorld();
    await installFakes(context, world);
    await signInWithGoogle(page);
    const deviceKey = world.recoverRequests[0].newPubkey as string;

    // Step 1: the sign-in pinned to the current class creates the new account, owned by the same device key.
    await page.locator('#move-account ~ ul').getByRole('button', { name: 'Continue with Google' }).click();
    await expect(
      page.getByText('Your new account is ready, and this device is its owner.', { exact: false }),
    ).toBeVisible(signingIn);
    expect(world.deployed).toBe(true);
    expect(world.recoverRequests.map((request) => request.account)).toEqual([LEGACY_ACCOUNT, ACCOUNT]);
    expect(BigInt(world.recoverRequests[1].newPubkey)).toBe(BigInt(deviceKey));
    expect(world.owners).toHaveLength(1);
    await expect(shownAddress(page)).toHaveText(ACCOUNT);
    await expect(page.getByText('Your new account exists, and this device is one of its owners.')).toBeVisible();
    await expect(page.getByText('1.5 STRK are still in the previous account', { exact: false })).toBeVisible();
    await expect(page.getByRole('cell', { name: '1.5 STRK' })).toBeVisible();
    await expect(page.getByRole('cell', { name: '0 ETH' })).toBeVisible();

    // Step 2: one /wallet/sponsor request from the old account, a transfer per token with a balance, to the new address.
    await page.getByRole('button', { name: 'Move everything to the new account' }).click();
    await confirm(page);
    await expect(page.getByText('Moved 1.5 STRK to this account.', { exact: false })).toBeVisible(signingIn);
    expect(world.sponsorRequests).toHaveLength(1);
    const sweep = world.sponsorRequests[0]!;
    expect(sweep.endpoint).toBe('/api/wallet/sponsor');
    expect(BigInt(sweep.account)).toBe(BigInt(LEGACY_ACCOUNT));
    expect(sweep.calls).toHaveLength(1);
    expect(BigInt(sweep.calls[0]!.to)).toBe(BigInt(STRK));
    expect(sweep.calls[0]!.selector).toBe(selectorOf('transfer'));
    expect(sweep.calls[0]!.data.map(BigInt)).toEqual([BigInt(ACCOUNT), ONE_AND_A_HALF, 0n]);
    expect(world.balances.get(BigInt(STRK))!.get(BigInt(ACCOUNT))).toBe(ONE_AND_A_HALF);
    expect(world.balances.get(BigInt(STRK))!.get(BigInt(LEGACY_ACCOUNT))).toBe(0n);
    await expect(page.getByText('Your funds were moved to this account.')).toBeVisible();

    // Step 3 is the "Protect this account" list of the new account, still to do.
    await expect(page.getByRole('heading', { name: 'Protect this account', exact: true })).toBeVisible();

    // Finishing: the page shows the new account alone, and a reload keeps it.
    await page.getByRole('button', { name: 'Finish moving' }).click();
    await confirm(page);
    await expect(page.getByRole('heading', { name: MOVE_HEADING })).toHaveCount(0);
    await expect(shownAddress(page)).toHaveText(ACCOUNT);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible();
    await expect(shownAddress(page)).toHaveText(ACCOUNT);
    await expect(page.getByRole('heading', { name: MOVE_HEADING })).toHaveCount(0);
  });

  test('a balance that cannot be read keeps the move open: no "Nothing to move", no finishing', async ({
    page,
    context,
  }) => {
    const world = legacyWorld();
    world.balances.delete(BigInt(STRK));
    world.balancesUnreadable = new Set([BigInt(ETH)]);
    await installFakes(context, world);
    await signInWithGoogle(page);
    await page.locator('#move-account ~ ul').getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByText('Your new account exists, and this device is one of its owners.')).toBeVisible(
      signingIn,
    );
    await expect(
      page.getByText('Move your funds: some balances of the previous account could not be read yet.'),
    ).toBeVisible();
    await expect(page.getByRole('cell', { name: 'could not be read' })).toBeVisible();
    await expect(page.getByText('Nothing to move', { exact: false })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^Finish/ })).toHaveCount(0);
    // Once the read works, the page offers to finish.
    world.balancesUnreadable.clear();
    await page.reload();
    await expect(
      page.getByText('Nothing to move: the previous account holds none of the tokens Kamui moves.'),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Finish moving' })).toBeVisible();
  });

  test('a move interrupted while its submission was in flight is finished on the next visit, with the same key', async ({
    page,
    context,
  }) => {
    const world = legacyWorld();
    await installFakes(context, world);
    await signInWithGoogle(page);
    // The deploy goes through; the relay lands (the fake lists the key at once) but its status
    // never comes back, and the page is reloaded while it still says "Submitting your proof".
    await context.route(`${KEYCHAIN}/api/recover/status`, (route) =>
      route.fulfill({
        json:
          world.recoverRequests.length > 1
            ? { status: 'running' }
            : { status: 'succeeded', result: { transaction_hash: '0xaaa' } },
      }),
    );
    page.on('dialog', (dialog) => void dialog.accept()); // the leave warning, if the browser shows it
    await page.locator('#move-account ~ ul').getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.locator('#status')).toHaveText(/Submitting your proof/, signingIn);
    expect(world.deployed).toBe(true);
    expect(world.recoverRequests).toHaveLength(2);
    await page.reload();

    // The next visit finds the key an owner of the new account: the move's first step is done,
    // the previous login is kept, and no second trip to Google or second key was needed.
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible();
    await expect(
      page.getByText('An earlier sign-in on this device had finished after all: your new account exists', {
        exact: false,
      }),
    ).toBeVisible();
    await expect(shownAddress(page)).toHaveText(ACCOUNT);
    await expect(page.getByText('1.5 STRK are still in the previous account', { exact: false })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Move everything to the new account' })).toBeVisible();
    expect(world.recoverRequests.map((request) => request.account)).toEqual([LEGACY_ACCOUNT, ACCOUNT]);
    expect(BigInt(world.recoverRequests[1].newPubkey)).toBe(BigInt(world.recoverRequests[0].newPubkey));
    expect(world.issuerVisits).toBe(2);
  });

  test('from another browser, the sign-in opens the new account and signs in to the previous one from there to move the funds', async ({
    page,
    context,
  }) => {
    // Step 1 was done elsewhere: the new account exists, owned by a key this browser does not hold.
    const world = legacyWorld();
    world.deployed = true;
    await installFakes(context, world);
    await signInWithGoogle(page);
    // The sign-in found accounts on both classes: it opened the current one, added this device
    // to it, and remembered the legacy one; nothing asked, nothing created.
    expect(world.recoverRequests.map((request) => request.account)).toEqual([ACCOUNT]);
    await expect(shownAddress(page)).toHaveText(ACCOUNT);
    await expect(page.getByRole('heading', { name: MOVE_HEADING })).toBeVisible();
    await expect(page.getByText('this device is not signed in to that account', { exact: false })).toBeVisible();
    await expect(page.getByRole('cell', { name: '1.5 STRK' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Move everything to the new account' })).toHaveCount(0);

    // Signing in to the previous account adds this device's key to it; the new account stays signed in.
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByText('Signed in to your previous account too', { exact: false })).toBeVisible(signingIn);
    expect(world.recoverRequests.map((request) => request.account)).toEqual([ACCOUNT, LEGACY_ACCOUNT]);
    expect(BigInt(world.recoverRequests[1].newPubkey)).toBe(BigInt(world.recoverRequests[0].newPubkey));
    await expect(shownAddress(page)).toHaveText(ACCOUNT);
    await expect(page.getByText('1.5 STRK are still in the previous account', { exact: false })).toBeVisible();

    // The move itself is the same one transaction.
    await page.getByRole('button', { name: 'Move everything to the new account' }).click();
    await confirm(page);
    await expect(page.getByText('Moved 1.5 STRK to this account.', { exact: false })).toBeVisible(signingIn);
    expect(world.sponsorRequests).toHaveLength(1);
    expect(BigInt(world.sponsorRequests[0]!.account)).toBe(BigInt(LEGACY_ACCOUNT));
    expect(world.balances.get(BigInt(STRK))!.get(BigInt(ACCOUNT))).toBe(ONE_AND_A_HALF);
    expect(world.issuerVisits).toBe(2);

    // A reload keeps the new account, with the funds shown as moved; signing out is warned about the previous key.
    await page.reload();
    await expect(page.getByText('Your funds were moved to this account.')).toBeVisible();
    await unfold(page, 'Sign out');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByRole('alertdialog')).toContainText('also signed in to the account this one replaces');
    await page
      .getByRole('alertdialog')
      .getByRole('button', { name: /^No|Cancel|Keep/ })
      .click()
      .catch(() => {});
  });

  test('a move the backend refuses is explained, and nothing is marked moved', async ({ page, context }) => {
    const world = legacyWorld();
    await installFakes(context, world);
    await signInWithGoogle(page);
    await page.locator('#move-account ~ ul').getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByText('1.5 STRK are still in the previous account', { exact: false })).toBeVisible(signingIn);
    world.sponsorError = 'SWEEP_RECIPIENT_NOT_DEPLOYED';
    await page.getByRole('button', { name: 'Move everything to the new account' }).click();
    await confirm(page);
    await expect(page.getByText('Your new account does not exist on Starknet yet', { exact: false })).toBeVisible();
    expect(world.balances.get(BigInt(STRK))!.get(BigInt(LEGACY_ACCOUNT))).toBe(ONE_AND_A_HALF);
    await page.reload();
    await expect(page.getByText('1.5 STRK are still in the previous account', { exact: false })).toBeVisible();
  });
});
