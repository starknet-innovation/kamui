// Kamui's budget is spent: the account may pay the network fee of its own changes. In a real
// browser, with the fakes of tests/fakes.ts.
import { expect, test, type Page } from '@playwright/test';
import { OWNER_ENVELOPE_TAG, beginConnect, finishConnect, type KeyValueStore } from '../../sdk/src';
import {
  ACCOUNT,
  KEYCHAIN,
  STRK,
  installApp,
  installFakes,
  newWorld,
  ownersChanged,
  selectorOf,
  signingIn,
  unfold,
  type World,
} from './fakes';
import { installSoftwareAuthenticator } from './software-authenticator';

const APP = 'http://localhost:5199';
const GAME = '0x6a3e';
const OTHER_KEY = '0x777';
const ONE = 10n ** 18n;
const REFUSED =
  'Kamui has paid for as many transactions from your account as it allows for now. Try again in 19 hours.';
/** The fake node's estimate is 0.4 STRK, and starknet.js signs half as much again of both gas and price. */
const OFFER = `${REFUSED} Or pay the network fee yourself now, from your account: about 0.4 STRK, and never more than 0.9 STRK.`;

const hold = (world: World, amount: bigint) => {
  world.tokens.set(BigInt(STRK), { symbol: 'STRK', decimals: 18 });
  world.balances.set(BigInt(STRK), new Map([[BigInt(ACCOUNT), amount]]));
};
const spend = (world: World, code = 'ACCOUNT_FUNDING_CAP') => {
  world.budgetSpent = { code, retryAfter: 19 * 3600 };
};
const offer = (page: Page) => page.getByRole('alertdialog').filter({ hasText: 'pay the network fee yourself' });
const pay = (page: Page) => offer(page).getByRole('button', { name: /^Pay up to/ });

async function signedIn(page: Page): Promise<World> {
  const world = newWorld();
  await installFakes(page.context(), world);
  await installApp(page.context(), APP);
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
  return world;
}

/** Signs in, adds another device to the account and draws the page again. */
async function withOtherDevice(page: Page): Promise<World> {
  const world = await signedIn(page);
  world.owners.push(OTHER_KEY);
  ownersChanged(world);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible(signingIn);
  return world;
}

async function removeOther(page: Page) {
  await unfold(page, 'Owners');
  await page.getByRole('button', { name: 'Remove', exact: true }).first().click();
  await page.getByRole('button', { name: /^Yes/ }).click();
}

/** Opens a site's connection request, and returns what the site needs to read the answer. */
async function requested(page: Page): Promise<KeyValueStore> {
  const data = new Map<string, string>();
  const store: KeyValueStore = {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
  const url = beginConnect(
    {
      keychainUrl: KEYCHAIN,
      redirectUri: `${APP}/`,
      appName: 'Example Game',
      validUntil: Math.floor(Date.now() / 1000) + 3600,
      maxCalls: 20,
      calls: [{ to: GAME, entrypoint: 'move' }],
    },
    store,
  );
  await page.goto(`${APP}/`);
  await page.evaluate((target) => location.assign(target), url);
  return store;
}

test.describe('the account pays when the budget is spent', () => {
  test('the page says what it costs, and removes the device once the user agrees', async ({ page }) => {
    const world = await withOtherDevice(page);
    hold(world, 5n * ONE);
    spend(world);
    await removeOther(page);
    await expect(offer(page).locator('p')).toHaveText(OFFER);
    expect(world.ownTransactions).toHaveLength(0);
    await expect(pay(page)).toHaveText('Pay up to 0.9 STRK');
    await pay(page).click();
    await expect(page.getByRole('heading', { name: 'Owners (1 of 5)' })).toBeVisible();
    await expect(page.locator('.done')).toContainText('Transaction 0xccc');

    expect(world.sponsorRequests).toHaveLength(0);
    expect(world.ownTransactions).toHaveLength(1);
    const [sent] = world.ownTransactions;
    expect(BigInt(sent!.sender)).toBe(BigInt(ACCOUNT));
    expect(sent!.calls.map((call) => call.selector)).toEqual([selectorOf('remove_owner')]);
    // What was signed is what the page said.
    expect(sent!.maxFee).toBe((9n * ONE) / 10n);
    expect(sent!.tip).toBe(0n);
    // The plain call, not one inside another: one signature for the account to check.
    expect(sent!.nonce).toBeUndefined();
  });

  test('a no sends nothing, and leaves the refusal with its wait', async ({ page }) => {
    const world = await withOtherDevice(page);
    hold(world, 5n * ONE);
    spend(world);
    await removeOther(page);
    await offer(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(page.locator('.error > p')).toHaveText(REFUSED);
    await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Remove', exact: true }).first()).toBeEnabled();
    expect(world.ownTransactions).toHaveLength(0);
  });

  for (const [title, amount] of [
    ['no STRK', 0n],
    ['less STRK than the fee can cost', ONE / 2n],
  ] as const) {
    test(`an account with ${title} is told when to try again, and offered nothing`, async ({ page }) => {
      const world = await withOtherDevice(page);
      hold(world, amount);
      spend(world);
      await removeOther(page);
      await expect(page.locator('.error > p')).toHaveText(REFUSED);
      await expect(offer(page)).toHaveCount(0);
      expect(world.ownTransactions).toHaveLength(0);
    });
  }

  test('any other refusal is not an offer to pay', async ({ page }) => {
    const world = await withOtherDevice(page);
    hold(world, 5n * ONE);
    spend(world, 'FUNDING_DISABLED');
    await removeOther(page);
    await expect(page.locator('.error > p')).toHaveText('Kamui has paused paying for transactions. Try again later.');
    await expect(offer(page)).toHaveCount(0);
    expect(world.feeEstimates).toBe(0);
  });

  test('a site is connected with the fee paid by the account, and a lost answer never sends it twice', async ({
    page,
  }) => {
    const world = await signedIn(page);
    hold(world, 5n * ONE);
    spend(world, 'FUNDING_CAP');
    world.ownTransactionUncertain = true;
    const store = await requested(page);
    await page.getByRole('button', { name: 'Approve' }).click();
    await pay(page).click();
    await expect(page.locator('.error')).toContainText('Approve again');
    expect(world.ownTransactions).toHaveLength(1);
    expect(world.ownTransactions[0]!.nonce).toBeDefined();

    // The account already took the call's nonce: the second click finds that out and answers the site.
    await page.getByRole('button', { name: 'Approve' }).click();
    await page.waitForURL(`${APP}/**`);
    expect(BigInt(finishConnect(new URL(page.url()).hash, store)!.account)).toBe(BigInt(ACCOUNT));
    expect(world.ownTransactions).toHaveLength(1);
    expect(world.sessions.size).toBe(1);
  });

  test('a passkey prompt answered after the call has ended sends nothing, so nothing is paid for a refusal', async ({
    page,
  }) => {
    await installSoftwareAuthenticator(page.context(), { verified: true });
    const world = await signedIn(page);
    await unfold(page, 'Protect this account with a passkey');
    await page.getByRole('button', { name: "Replace this device's key with a passkey" }).click();
    await page.getByRole('button', { name: /^Yes/ }).click();
    // The row is there once the page was drawn again; a section opened before that is closed by it.
    await expect(page.getByText('this passkey', { exact: true })).toBeAttached(signingIn);
    await unfold(page, 'Owners');
    await expect(page.getByText('this passkey', { exact: true })).toBeVisible(signingIn);
    hold(world, 5n * ONE);
    spend(world);
    await requested(page);
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(pay(page)).toBeVisible();
    // The next prompt is answered nine and a half minutes into the ten the call has.
    await page.evaluate(() => {
      const get = navigator.credentials.get.bind(navigator.credentials);
      navigator.credentials.get = async (options) => {
        const answer = await get(options);
        const now = Date.now;
        Date.now = () => now() + 570_000;
        return answer;
      };
    });
    await pay(page).click();
    await expect(page.locator('.error > p')).toHaveText(
      'This waited too long for an answer. Nothing was sent and you paid nothing. Try again.',
    );
    expect(world.ownTransactions).toHaveLength(0);
    expect(world.sessions.size).toBe(0);
  });

  test('a passkey signs the transaction it pays for', async ({ page }) => {
    await installSoftwareAuthenticator(page.context(), { verified: true });
    const world = await signedIn(page);
    await unfold(page, 'Protect this account with a passkey');
    await page.getByRole('button', { name: "Replace this device's key with a passkey" }).click();
    await page.getByRole('button', { name: /^Yes/ }).click();
    // The row is there once the page was drawn again; a section opened before that is closed by it.
    await expect(page.getByText('this passkey', { exact: true })).toBeAttached(signingIn);
    await unfold(page, 'Owners');
    await expect(page.getByText('this passkey', { exact: true })).toBeVisible(signingIn);
    hold(world, 5n * ONE);
    spend(world);
    await unfold(page, 'Sessions');
    await page.getByRole('button', { name: 'Revoke all sessions' }).click();
    await page.getByRole('button', { name: /^Yes/ }).click();
    await pay(page).click();
    await expect.poll(() => world.ownTransactions.length).toBe(1);
    const [sent] = world.ownTransactions;
    expect(sent!.calls.map((call) => call.selector)).toEqual([selectorOf('revoke_all_sessions')]);
    expect(BigInt(sent!.signature[0]!)).toBe(BigInt(OWNER_ENVELOPE_TAG));
  });
});
