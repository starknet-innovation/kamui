// Reviewed session presets on the approval screen and the account page (presets/README.md).
// The server runs with PRESETS_DIR=tests/presets (playwright.config.ts): example-game for the
// test app, paid-game (with a spending limit) for the other site, nft-game (a call no limit covers), mainnet-only for a network
// the fakes do not run.
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { beginConnect, finishConnect, type ConnectOptions, type KeyValueStore } from '../../sdk/src';
import { KEYCHAIN, installApp, installFakes, signingIn, newWorld, unfold, type World } from './fakes';

const APP = 'http://localhost:5196';
const OTHER_SITE = 'http://localhost:5195';
const NFT_SITE = 'http://localhost:5194';
const GAME = '0x2f8ce9fcc5f6e165ab5dcccf865c4c08e7d752d6b930938195683eef9f43dfc';

function memoryStore(): KeyValueStore {
  const data = new Map<string, string>();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

async function setup(context: BrowserContext): Promise<World> {
  const world = newWorld();
  await installFakes(context, world);
  await installApp(context, APP);
  await installApp(context, OTHER_SITE);
  await installApp(context, NFT_SITE);
  return world;
}

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
}

/** An app on `from` sends the user to the keychain with a connect request. */
async function requestFrom(page: Page, from: string, options: Partial<ConnectOptions>) {
  const store = memoryStore();
  const url = beginConnect(
    { keychainUrl: KEYCHAIN, redirectUri: `${from}/`, appName: 'Example Game', validUntil: Math.floor(Date.now() / 1000) + 3600, maxCalls: 20, ...options },
    store,
  );
  await page.goto(`${from}/`);
  await page.evaluate((target) => location.assign(target), url);
  await page.waitForURL(`${KEYCHAIN}/connect`);
  return store;
}

async function answerAt(page: Page, from: string, store: KeyValueStore) {
  await page.waitForURL(`${from}/**`);
  try {
    return { ok: true as const, connection: finishConnect(new URL(page.url()).hash, store)! };
  } catch (error) {
    return { ok: false as const, error: (error as Error).message };
  }
}

test.describe('reviewed presets', () => {
  test('a request naming its preset is shown by the reviewed names, and the session covers the preset scope', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await requestFrom(page, APP, { preset: 'example-game' });

    await expect(page.getByRole('heading', { name: 'Connection request' })).toBeVisible();
    await expect(page.locator('.origin')).toHaveText(APP);
    await expect(page.locator('.reviewed')).toContainText('checked what "Example Game" may call');
    // The name and what it does are in sight; the contract, its address and the entry point open.
    const move = page.locator('.scope > .fold');
    await expect(move.getByText('Move', { exact: true })).toBeVisible();
    await expect(move.getByText('Moves your piece one square.')).toBeVisible();
    await expect(move.getByText('0x2f8ce9fc…f43dfc')).toBeHidden();
    await unfold(page, 'Moves your piece');
    await expect(move.getByText('Where moves are recorded.')).toBeVisible();
    await expect(move.getByRole('row', { name: 'Game board 0x2f8ce9fc…f43dfc' })).toBeVisible();
    await expect(move.getByRole('row', { name: 'Function move' })).toBeVisible();
    await expect(page.getByText('at most 20, all paid by Kamui')).toBeVisible();

    await page.getByRole('button', { name: 'Approve' }).click();
    const answer = await answerAt(page, APP, store);
    if (!answer.ok) throw new Error(answer.error);
    expect(answer.connection.session.calls).toEqual([{ to: GAME, entrypoint: 'move' }]);
    expect(world.sponsorRequests).toHaveLength(1);

    // The account page uses the same names.
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Sessions (1)' })).toBeVisible();
    const session = page.locator('.session');
    await unfold(page, 'Sessions');
    await expect(session.getByText('Reviewed by Kamui: Example Game.')).toBeVisible();
    await expect(session.getByText('Moves your piece one square.')).toBeVisible();
    await unfold(session, 'Moves your piece');
    await expect(session.getByRole('row', { name: 'Function move' })).toBeVisible();
  });

  test('a preset with a spending limit shows the limit as its own section', async ({ page, context }) => {
    await setup(context);
    await signIn(page);
    const store = await requestFrom(page, OTHER_SITE, { preset: 'paid-game' });

    await expect(page.locator('.reviewed')).toContainText('"Paid Game"');
    await expect(page.getByText('Pay an entry fee', { exact: true })).toBeVisible();
    await unfold(page, 'Pay an entry fee');
    await expect(page.getByRole('row', { name: 'Function transfer' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Spending limits' })).toBeVisible();
    await expect(page.getByRole('cell', { name: '1 STRK', exact: true })).toBeVisible();
    await expect(page.getByText('1.5 STRK every hour')).toBeVisible();

    await page.getByRole('button', { name: 'Approve' }).click();
    const answer = await answerAt(page, OTHER_SITE, store);
    if (!answer.ok) throw new Error(answer.error);
    expect(answer.connection.session.calls).toHaveLength(2);
  });

  test('a preset with a token call no limit covers can be approved, with a warning', async ({ page, context }) => {
    await setup(context);
    await signIn(page);
    const store = await requestFrom(page, NFT_SITE, { preset: 'nft-game' });

    await expect(page.locator('.reviewed')).toContainText('"NFT Game"');
    await expect(page.locator('.warn', { hasText: "with 'transfer_from' without asking you again, and no spending limit applies to it." })).toBeVisible();
    await page.getByRole('button', { name: 'Approve' }).click();
    expect((await answerAt(page, NFT_SITE, store)).ok).toBe(true);
  });

  test('a site that overrides its preset cannot add a token call no limit covers', async ({ page, context }) => {
    await setup(context);
    await signIn(page);
    await requestFrom(page, NFT_SITE, { preset: 'nft-game', override: true, calls: [{ to: GAME, entrypoint: 'transfer_from' }] });
    await expect(page.getByText("The site asked to call 'transfer_from'")).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
  });

  test('a preset from an origin it does not list is refused', async ({ page, context }) => {
    await setup(context);
    await signIn(page);
    const store = await requestFrom(page, OTHER_SITE, { preset: 'example-game' });

    await expect(page.getByText('Kamui will not approve this request:')).toBeVisible();
    await expect(page.getByText(`The reviewed description "example-game" the site asked for was not made for ${OTHER_SITE}`)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
    await page.getByRole('link', { name: /^Back to / }).click();
    const answer = await answerAt(page, OTHER_SITE, store);
    expect(answer.ok).toBe(false);
    expect(answer.ok || answer.error).toContain('is not for');
  });

  test('a preset the keychain does not have is refused', async ({ page, context }) => {
    await setup(context);
    await signIn(page);
    await requestFrom(page, APP, { preset: 'nope' });
    await expect(page.getByText('The site asked for a description reviewed by Kamui ("nope") that this site does not have')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
  });

  test('a preset with no scope for this network falls back to the request, shown as unverified', async ({ page, context }) => {
    await setup(context);
    await signIn(page);
    const store = await requestFrom(page, APP, { preset: 'mainnet-only', calls: [{ to: GAME, entrypoint: 'move' }] });

    await expect(page.getByText('Kamui\'s review of "mainnet-only" does not cover this Starknet network.')).toBeVisible();
    await expect(page.locator('.reviewed')).toHaveCount(0);
    await expect(page.getByRole('cell', { name: 'move', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Approve' }).click();
    const answer = await answerAt(page, APP, store);
    if (!answer.ok) throw new Error(answer.error);
    expect(answer.connection.session.calls).toEqual([{ to: GAME, entrypoint: 'move' }]);
  });

  test('a site that overrides its preset gets its own scope, shown as unverified', async ({ page, context }) => {
    await setup(context);
    await signIn(page);
    const store = await requestFrom(page, APP, { preset: 'example-game', override: true, calls: [{ to: GAME, entrypoint: 'rest' }] });

    await expect(page.getByText('This site asked for more than Kamui reviewed for it.')).toBeVisible();
    await expect(page.locator('.reviewed')).toHaveCount(0);
    await expect(page.getByRole('cell', { name: 'rest', exact: true })).toBeVisible();
    await expect(page.getByText('Game board')).toHaveCount(0);
    await page.getByRole('button', { name: 'Approve' }).click();
    const answer = await answerAt(page, APP, store);
    if (!answer.ok) throw new Error(answer.error);
    expect(answer.connection.session.calls).toEqual([{ to: GAME, entrypoint: 'rest' }]);
  });

  test('a request naming no preset keeps the plain screen', async ({ page, context }) => {
    await setup(context);
    await signIn(page);
    await requestFrom(page, APP, { calls: [{ to: GAME, entrypoint: 'move' }] });
    await expect(page.locator('.reviewed')).toHaveCount(0);
    await expect(page.getByText('reviewed scope')).toHaveCount(0);
    await expect(page.getByText('reviewed preset')).toHaveCount(0);
    await expect(page.getByRole('cell', { name: 'move', exact: true })).toBeVisible();
    await expect(page.getByText('Game board')).toHaveCount(0);
  });
});
