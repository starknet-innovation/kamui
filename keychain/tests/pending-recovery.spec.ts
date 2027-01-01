// Show and cancel a pending recovery, in a real browser against the fakes in tests/fakes.ts.
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import {
  OWNER_KINDS,
  beginConnect,
  beginExecute,
  beginSignMessage,
  finishConnect,
  finishExecute,
  finishSignMessage,
  ownerCommitment,
  type KeyValueStore,
} from '../../sdk/src';
import {
  CHAIN_ID,
  KEYCHAIN,
  LEGACY_ACCOUNT,
  installApp,
  installFakes,
  landPending,
  newWorld,
  readToTheEnd,
  ownersChanged,
  selectorOf,
  snapshot,
  signingIn,
  unfold,
  type World,
} from './fakes';
import { short } from '../src/explain';
import { installSoftwareAuthenticator } from './software-authenticator';

const APP = 'http://localhost:5199';
const GAME = '0x2f8ce9fcc5f6e165ab5dcccf865c4c08e7d752d6b930938195683eef9f43dfc';
const DAY = 86_400;
const NEW_KEY = '0x777';
const now = () => Math.floor(Date.now() / 1000);

const OVERRIDE = 'Someone is trying to recover this account';
const GUARDIANS = 'Your guardians are recovering this account';
const CHANGED = 'The owners of this account changed';
const UNKNOWN = 'Kamui could not check whether someone is recovering this account.';
const AGAIN = 'You cancelled one before.';
const againWith = (service: string) =>
  `${AGAIN} If you did not start this one either, stop using any app where you recently signed in with ${service}, and check your ${service} account for sign-ins you do not know.`;
const FINISHED = 'The recovery finished before it could be cancelled, and an owner was added.';

/** The times as the page writes them: Playwright's browsers run in en-US and this computer's time zone. */
const day = (at: number) =>
  new Date(at * 1000).toLocaleDateString('en-US', { day: 'numeric', month: 'short', ...year(at) });
const year = (at: number) =>
  new Date(at * 1000).getFullYear() === new Date().getFullYear() ? {} : ({ year: 'numeric' } as const);
const clock = { hour: '2-digit', minute: '2-digit' } as const;
const dayAndTime = (at: number) => `${day(at)} at ${new Date(at * 1000).toLocaleTimeString('en-US', clock)}`;
const fullTime = (at: number) =>
  new Date(at * 1000).toLocaleString('en-US', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    ...year(at),
    ...clock,
  });

/** Six days and some hours left, so the count does not move while a test runs. */
const inSixDays = () => now() + 6 * DAY + 3600;
const startOverride = (world: World, readyAt = inSixDays()) => {
  world.pendingOverride = { readyAt, newKey: NEW_KEY, count: world.revocationCount };
  return readyAt;
};
const startGuardians = (world: World, readyAt = inSixDays()) => {
  const newCommitment = ownerCommitment(OWNER_KINDS.STARK, [NEW_KEY]);
  world.pendingRecovery = { readyAt, newKind: OWNER_KINDS.STARK, newCommitment, active: true };
  return readyAt;
};
/** Somebody else's key joins the owners: a recovery completed, or a change from another device. */
const foreignOwner = (world: World) => {
  world.owners.push('0x666');
  ownersChanged(world);
};

/** The pending recovery is completed: its key joins the owners. */
const completeOverride = (world: World) => {
  world.owners.push(NEW_KEY);
  ownersChanged(world, { what: 'added', key: NEW_KEY });
};

/** The names of what the vault holds. */
const vaultKeys = (page: Page) =>
  page.evaluate(async () => {
    const db: IDBDatabase = await new Promise((resolve, reject) => {
      const request = indexedDB.open('kamui-keychain');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const keys = await new Promise<string[]>((resolve, reject) => {
      const request = db.transaction('vault').objectStore('vault').getAllKeys();
      request.onsuccess = () => resolve(request.result.map(String));
      request.onerror = () => reject(request.error);
    });
    db.close();
    return keys;
  });

/** The IV of each cancelled-recovery record in the vault: a new one every time a record is stored. */
const cancelledRecords = (page: Page) =>
  page.evaluate(async () => {
    const db: IDBDatabase = await new Promise((resolve, reject) => {
      const request = indexedDB.open('kamui-keychain');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const range = IDBKeyRange.bound('cancelled-recovery:', 'cancelled-recovery;');
    const records = await new Promise<{ iv: Uint8Array }[]>((resolve, reject) => {
      const request = db.transaction('vault').objectStore('vault').getAll(range);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return records.map(({ iv }) => String(iv)).join(' ');
  });

async function setup(context: BrowserContext): Promise<World> {
  const world = newWorld();
  await installFakes(context, world);
  await installApp(context, APP);
  return world;
}

const accountPage = (page: Page) => expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);

async function signedIn(page: Page): Promise<World> {
  const world = await setup(page.context());
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await accountPage(page);
  return world;
}

async function open(page: Page) {
  await page.goto('/');
  await accountPage(page);
}

const box = (page: Page, title: string) => page.getByRole('alert').filter({ hasText: title });
const cancelIn = (where: Locator) => where.getByRole('button', { name: 'Cancel this recovery' });
const cancelled = (page: Page) => page.getByRole('status').filter({ hasText: 'Recovery cancelled.' });
/** The box's sentences, one per paragraph. */
const sentences = (where: Locator) => where.locator(':scope > p');

/** Cancels the one recovery shown, and waits for the page to say so. */
async function cancelOne(page: Page) {
  await cancelIn(page.locator('.recovery')).click();
  await expect(cancelled(page)).toBeVisible();
}

const memoryStore = (): KeyValueStore => {
  const data = new Map<string, string>();
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
};

async function arrive(page: Page, url: string) {
  await page.goto(`${APP}/`);
  await page.evaluate((target) => location.assign(target), url);
}

test.describe('show and cancel a pending recovery: the account page', () => {
  test('one that waits is shown first, with its details, and one click cancels it', async ({ page }) => {
    const world = await signedIn(page);
    const readyAt = startOverride(world);
    await open(page);
    const waiting = box(page, OVERRIDE);
    await expect(sentences(waiting)).toHaveText([
      OVERRIDE,
      `On ${dayAndTime(readyAt - 7 * DAY)}, a sign-in with your Google account in another app was used to add a new device to this account. It gets control in 6 days (${fullTime(readyAt)}) unless you cancel.`,
      'If this is not you, cancel it now. If you started one yourself, check that this time matches.',
    ]);
    // Above everything else on the page.
    await expect(page.locator('#view > :first-child > :first-child')).toHaveClass('recovery');

    // No key until Details is opened.
    await expect(waiting.getByText(NEW_KEY)).toBeHidden();
    await waiting.getByText('Details').click();
    await expect(waiting.getByRole('row')).toHaveText([
      `New key${NEW_KEY}`,
      `Started${fullTime(readyAt - 7 * DAY)}`,
      `Gets control${fullTime(readyAt)}`,
      'TransactionTransaction 0xf00d',
    ]);
    await expect(waiting.getByRole('link')).toHaveAttribute('href', 'https://sepolia.voyager.online/tx/0xf00d');

    await cancelIn(waiting).click();
    await expect(sentences(cancelled(page))).toHaveText([
      'Recovery cancelled. The new device was not added. Your apps stay connected.',
      'Open this page again within seven days. It may be started again, and a new one also waits seven days.',
      'If you did not start it, stop using any app where you recently signed in with Google, and check your Google account for sign-ins you do not know.',
    ]);
    await expect(cancelled(page)).toBeFocused();
    await expect(waiting).toHaveCount(0);
    expect(world.sponsorRequests).toHaveLength(1);
    expect(world.sponsorRequests[0]!.endpoint).toBe('/api/wallet/sponsor');
    expect(world.sponsorRequests[0]!.calls).toEqual([
      { to: expect.any(String), selector: selectorOf('cancel_override_recovery'), data: [] },
    ]);

    // "Nothing is waiting" is never announced.
    await open(page);
    await expect(page.locator('.recovery-notice')).toBeEmpty();
  });

  test('one that is ready says so, with the end of its window', async ({ page }) => {
    const world = await signedIn(page);
    const readyAt = startOverride(world, now() - DAY);
    await open(page);
    await expect(sentences(box(page, OVERRIDE)).nth(1)).toContainText(
      `It can get control at any moment, until ${fullTime(readyAt + 7 * DAY)}.`,
    );
    await cancelOne(page);
  });

  test('one that can no longer be completed is not shown', async ({ page }) => {
    const world = await signedIn(page);
    startOverride(world, now() - 7 * DAY - 60);
    startGuardians(world, now() - 7 * DAY - 60);
    await open(page);
    await expect(page.locator('.recovery-notice')).toBeEmpty();
    // A key or an app was revoked since it started.
    startOverride(world);
    world.revocationCount += 1;
    await open(page);
    await expect(page.locator('.recovery-notice')).toBeEmpty();
    await expect(page.getByRole('button', { name: 'Cancel this recovery' })).toHaveCount(0);
  });

  test('one started again after a cancel says what to do next', async ({ page }) => {
    const world = await signedIn(page);
    startOverride(world);
    await open(page);
    await expect(page.getByText(AGAIN)).toHaveCount(0);
    await cancelOne(page);
    startOverride(world, inSixDays() + 60);
    await open(page);
    const again = box(page, OVERRIDE);
    await expect(sentences(again)).toHaveCount(4);
    await expect(again.locator('button + p')).toHaveText(againWith('Google'));
  });

  test('a recovery by the guardians has its own words, and both kinds can wait at once', async ({ page }) => {
    const world = await signedIn(page);
    const later = startOverride(world, inSixDays() + 120);
    const readyAt = startGuardians(world);
    await open(page);
    await expect(page.locator('.recovery-title')).toHaveText([GUARDIANS, OVERRIDE]);
    const guardians = box(page, GUARDIANS);
    await expect(sentences(guardians)).toHaveText([
      GUARDIANS,
      `On ${dayAndTime(readyAt - 7 * DAY)} they approved a new owner. It gets control in 6 days (${fullTime(readyAt)}) unless you cancel.`,
      'If you did not ask for this, cancel it now.',
    ]);
    await guardians.getByText('Details').click();
    await expect(guardians.getByRole('row').first()).toHaveText('New ownerdevice key');
    await expect(guardians.getByRole('link', { name: 'Transaction 0xbeef' })).toBeVisible();
    // The Guardians section no longer says it a second time.
    await expect(page.getByRole('button', { name: 'Cancel this recovery' })).toHaveCount(2);

    await cancelIn(guardians).click();
    await expect(sentences(cancelled(page))).toHaveText([
      'Recovery cancelled. The new device was not added. Your apps stay connected.',
      'They may be able to start another one right away. Remove a guardian you no longer trust: it takes 24 hours.',
    ]);
    expect(world.sponsorRequests[0]!.calls[0]!.selector).toBe(selectorOf('cancel_guardian_recovery'));
    await expect(guardians).toHaveCount(0);
    await expect(sentences(box(page, OVERRIDE)).nth(1)).toContainText(fullTime(later));
    // A guardian recovery was cancelled, not one of this kind.
    await expect(page.getByText(AGAIN)).toHaveCount(0);
  });

  test('one that waits on the previous account is shown too', async ({ page }) => {
    const world = await setup(page.context());
    world.legacyDeployed = true;
    await page.goto('/');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await accountPage(page);
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByText('This account replaces')).toBeVisible(signingIn);
    world.legacyPendingOverride = { readyAt: inSixDays(), newKey: NEW_KEY, count: 0 };
    await open(page);
    await expect(sentences(box(page, OVERRIDE)).nth(1)).toHaveText(
      `This is your previous account, ${short(LEGACY_ACCOUNT)}.`,
    );
    world.beforeSponsored = () => {
      world.legacyPendingOverride = undefined;
    };
    await cancelOne(page);
    expect(BigInt(world.sponsorRequests[0]!.account)).toBe(BigInt(LEGACY_ACCOUNT));
    // A change of its owners is said once too.
    const before = await cancelledRecords(page);
    expect(before).not.toBe('');
    world.legacyAnchor += 1n;
    await open(page);
    await expect(sentences(box(page, CHANGED)).nth(1)).toHaveText(
      `This is your previous account, ${short(LEGACY_ACCOUNT)}.`,
    );
    // It is stored as said right after the page is drawn: leaving before that would say it again.
    await expect.poll(() => cancelledRecords(page)).not.toBe(before);
    await open(page);
    await expect(page.locator('.recovery-notice')).toHaveText(['', '']);
  });
});

test.describe('show and cancel a pending recovery: when it cannot be checked', () => {
  test('a failed read says so, and can be tried again', async ({ page }) => {
    const world = await signedIn(page);
    startOverride(world);
    world.recoveryUnreadable = true;
    await open(page);
    const unknown = page.locator('.recovery-notice .warn');
    await expect(unknown.locator('p')).toHaveText(UNKNOWN);
    await unknown.getByRole('button', { name: 'Check again' }).click();
    await expect(page.locator('#status')).toBeEmpty();
    await expect(unknown).toBeVisible();
    world.recoveryUnreadable = false;
    await unknown.getByRole('button', { name: 'Check again' }).click();
    await expect(box(page, OVERRIDE)).toBeVisible();
    await expect(unknown).toHaveCount(0);
  });

  test('a class Kamui does not know says so', async ({ page }) => {
    const world = await signedIn(page);
    world.reportedClass = '0xbad';
    await open(page);
    await expect(page.getByText(UNKNOWN)).toBeVisible();
  });

  test('a slow read holds the page for its own limit only', async ({ page }) => {
    const world = await signedIn(page);
    world.recoveryDelayMs = 20_000;
    await page.goto('/');
    await expect(page.getByText(UNKNOWN)).toBeVisible({ timeout: 10_000 });
    await accountPage(page);
  });
});

test.describe('show and cancel a pending recovery: above a request', () => {
  const connectUrl = (store: KeyValueStore) =>
    beginConnect(
      {
        keychainUrl: KEYCHAIN,
        redirectUri: `${APP}/`,
        appName: 'Example Game',
        validUntil: now() + 3600,
        maxCalls: 20,
        calls: [{ to: GAME, entrypoint: 'move' }],
      },
      store,
    );
  const executeUrl = (store: KeyValueStore) =>
    beginExecute(
      {
        keychainUrl: KEYCHAIN,
        redirectUri: `${APP}/`,
        calls: [{ contractAddress: GAME, entrypoint: 'move', calldata: ['0x2a'] }],
      },
      store,
    );
  const signUrl = (store: KeyValueStore) =>
    beginSignMessage(
      {
        keychainUrl: KEYCHAIN,
        redirectUri: `${APP}/`,
        typedData: {
          types: {
            StarknetDomain: ['name', 'version', 'chainId', 'revision'].map((name) => ({ name, type: 'shortstring' })),
            SignIn: [{ name: 'nonce', type: 'felt' }],
          },
          primaryType: 'SignIn',
          domain: { name: 'Example Game', version: '1', chainId: CHAIN_ID, revision: '1' },
          message: { nonce: '0x1234' },
        },
      },
      store,
    );
  const windows = [
    { name: 'a connection', url: connectUrl, heading: 'Connection request', approve: 'Approve', finish: finishConnect },
    {
      name: 'a transaction',
      url: executeUrl,
      heading: 'Transaction request',
      approve: 'Approve',
      finish: finishExecute,
    },
    { name: 'a message', url: signUrl, heading: 'Signature request', approve: 'Sign', finish: finishSignMessage },
  ];

  for (const { name, url, heading, approve, finish } of windows) {
    test(`${name}: a cancel leaves the request as it was, and it can then be approved`, async ({ page }) => {
      const world = await signedIn(page);
      startOverride(world);
      const store = memoryStore();
      await arrive(page, url(store));
      await expect(page.getByRole('heading', { name: heading })).toBeVisible();
      const notice = box(page, OVERRIDE);
      await expect(sentences(notice)).toHaveText([OVERRIDE, 'It gets control in 6 days.']);
      await expect(page.locator('#view > :first-child')).toHaveClass('recovery-notice');
      const request = page.locator('#view > :not(.recovery-notice)');
      const before = await request.allInnerTexts();

      await cancelOne(page);
      expect(await request.allInnerTexts()).toEqual(before);
      expect(world.sponsorRequests).toHaveLength(1);
      await readToTheEnd(page);
      await page.getByRole('button', { name: approve, exact: true }).click();
      await page.waitForURL(`${APP}/**`);
      expect(finish(new URL(page.url()).hash, store)).toBeTruthy();
    });

    test(`${name}: approval works without a cancel`, async ({ page }) => {
      const world = await signedIn(page);
      startOverride(world, now() - 60);
      const store = memoryStore();
      await arrive(page, url(store));
      await expect(sentences(box(page, OVERRIDE)).nth(1)).toHaveText('It can get control at any moment.');
      await readToTheEnd(page);
      await page.getByRole('button', { name: approve, exact: true }).click();
      await page.waitForURL(`${APP}/**`);
      expect(finish(new URL(page.url()).hash, store)).toBeTruthy();
      expect(world.pendingOverride).toBeDefined();
    });
  }

  test('"See details" opens the account page beside the request', async ({ page }) => {
    const world = await signedIn(page);
    startOverride(world);
    await arrive(page, executeUrl(memoryStore()));
    const opened = page.context().waitForEvent('page');
    await box(page, OVERRIDE).getByRole('link', { name: 'See details' }).click();
    await accountPage(await opened);
    await expect(page.getByRole('heading', { name: 'Transaction request' })).toBeVisible();
  });

  test('a refused request shows it too', async ({ page }) => {
    const world = await signedIn(page);
    startOverride(world);
    const account = world.recoverRequests[0].account as string;
    await arrive(
      page,
      beginExecute(
        {
          keychainUrl: KEYCHAIN,
          redirectUri: `${APP}/`,
          calls: [{ contractAddress: account, entrypoint: 'remove_owner', calldata: ['0x1'] }],
        },
        memoryStore(),
      ),
    );
    await expect(page.getByText('Kamui will not approve this request.')).toBeVisible();
    await expect(box(page, OVERRIDE)).toBeVisible();
  });

  test('a check that failed is one line, and blocks nothing', async ({ page }) => {
    const world = await signedIn(page);
    world.recoveryUnreadable = true;
    const store = memoryStore();
    await arrive(page, executeUrl(store));
    await expect(page.locator('.recovery-notice')).toHaveText(UNKNOWN);
    await expect(page.locator('.recovery-notice button')).toHaveCount(0);
    await page.getByRole('button', { name: 'Approve' }).click();
    await page.waitForURL(`${APP}/**`);
    expect(finishExecute(new URL(page.url()).hash, store)).toBeTruthy();
  });

  test('the owners changed just before the cancel: the window says so', async ({ page }) => {
    const world = await signedIn(page);
    startOverride(world);
    await arrive(page, executeUrl(memoryStore()));
    world.beforeSponsored = () => foreignOwner(world);
    await cancelIn(box(page, OVERRIDE)).click();
    await expect(sentences(box(page, CHANGED))).toHaveText([
      CHANGED,
      `Since ${day(now())}, an owner was added or removed.`,
    ]);
    await expect(cancelled(page)).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Transaction request' })).toBeVisible();
  });
});

async function passkeys(page: Page) {
  if (page.context().browser()?.browserType().name() !== 'chromium')
    return installSoftwareAuthenticator(page.context(), { verified: true });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
}

test.describe('show and cancel a pending recovery: a cancel that does not go as planned', () => {
  test('completed just before the cancel: the owners changed, and nothing says it was cancelled', async ({ page }) => {
    const world = await signedIn(page);
    startOverride(world);
    await open(page);
    world.beforeSponsored = () => completeOverride(world);
    await cancelIn(box(page, OVERRIDE)).click();
    await expect(sentences(box(page, CHANGED))).toHaveText([
      CHANGED,
      `${FINISHED} Check the list below and remove any you do not know.`,
    ]);
    await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible();
    await expect(cancelled(page)).toHaveCount(0);
    // The next change is another one, and nothing was cancelled.
    foreignOwner(world);
    await open(page);
    await expect(sentences(box(page, CHANGED)).nth(1)).toHaveText(
      `Since ${day(now())}, an owner was added or removed. Check the list below and remove any you do not know.`,
    );
  });

  test('completed by the guardians just before the cancel says so too', async ({ page }) => {
    const world = await signedIn(page);
    startGuardians(world);
    await open(page);
    world.beforeSponsored = () => completeOverride(world);
    await cancelIn(box(page, GUARDIANS)).click();
    await expect(sentences(box(page, CHANGED)).nth(1)).toContainText(FINISHED);
  });

  test('another change of the owners just before the cancel is not taken for the recovery', async ({ page }) => {
    const world = await signedIn(page);
    startOverride(world);
    await open(page);
    world.beforeSponsored = () => foreignOwner(world);
    await cancelIn(box(page, OVERRIDE)).click();
    await expect(sentences(box(page, CHANGED)).nth(1)).toHaveText(
      `Since ${day(now())}, an owner was added or removed. Check the list below and remove any you do not know.`,
    );
  });

  test('a node that is behind does not make it look cancelled', async ({ page }) => {
    const world = await signedIn(page);
    const before = snapshot(world);
    world.block += 1;
    startOverride(world);
    await open(page);
    world.behind = before;
    world.beforeSponsored = () => {
      world.behind = undefined;
    };
    await cancelOne(page);
    expect(world.sponsorRequests).toHaveLength(1);
    expect(world.pendingOverride).toBeUndefined();
  });

  test('a cancel that landed is remembered though the account could not be read after it', async ({ page }) => {
    const world = await signedIn(page);
    startOverride(world);
    await open(page);
    world.behind = snapshot(world);
    await cancelIn(box(page, OVERRIDE)).click();
    await expect(box(page, OVERRIDE).locator('.error')).toContainText('The cancellation went through', signingIn);
    world.behind = undefined;
    startOverride(world, inSixDays() + 60);
    await open(page);
    await expect(box(page, OVERRIDE).locator('button + p')).toHaveText(againWith('Google'));
  });

  test('a cancel that may not have landed: a later change is said, not that it was cancelled', async ({ page }) => {
    const world = await signedIn(page);
    startOverride(world);
    await open(page);
    world.sponsorUncertain = 'dropped';
    await cancelIn(box(page, OVERRIDE)).click();
    await expect(box(page, OVERRIDE).locator('.error')).toContainText('it may or may not have gone through');
    await open(page);
    await expect(page.getByText(AGAIN)).toHaveCount(0);
    foreignOwner(world);
    await open(page);
    await expect(sentences(box(page, CHANGED)).nth(1)).toHaveText(
      `Since ${day(now())}, an owner was added or removed. Check the list below and remove any you do not know.`,
    );
  });

  test('after a lost answer, another recovery started since can be cancelled', async ({ page }) => {
    const world = await signedIn(page);
    startOverride(world);
    await open(page);
    world.behind = snapshot(world);
    world.sponsorUncertain = 'applied';
    await cancelIn(box(page, OVERRIDE)).click();
    await expect(box(page, OVERRIDE).locator('.error')).toContainText('it may or may not have gone through');
    world.behind = undefined;
    const readyAt = startOverride(world, inSixDays() + DAY - 7200);
    await cancelIn(box(page, OVERRIDE)).click();
    await expect(sentences(box(page, OVERRIDE)).nth(1)).toContainText(fullTime(readyAt));
    await expect(box(page, OVERRIDE).locator('.error')).toHaveCount(0);
    await cancelOne(page);
    expect(new Set(world.sponsorRequests.map(({ nonce }) => nonce)).size).toBe(2);
  });

  test('a refused payment leaves the box, and says to try again', async ({ page }) => {
    const world = await signedIn(page);
    startOverride(world);
    await open(page);
    world.sponsorError = 'SPONSOR_CAP';
    await cancelIn(box(page, OVERRIDE)).click();
    await expect(box(page, OVERRIDE).locator('.error')).toContainText(
      'Kamui has paid for as many transactions as it can for now. Try again later.',
    );
    await cancelOne(page);
  });

  test('a lost answer: what the account shows decides', async ({ page }) => {
    const world = await signedIn(page);
    startOverride(world);
    await open(page);
    world.sponsorUncertain = 'applied';
    await cancelOne(page);
    expect(world.sponsorRequests).toHaveLength(1);
  });

  test('a send that is still on its way is not sent as a second transaction', async ({ page }) => {
    const world = await signedIn(page);
    startOverride(world);
    await open(page);
    world.sponsorUncertain = 'pending';
    await cancelIn(box(page, OVERRIDE)).click();
    const uncertain = box(page, OVERRIDE).locator('.error');
    await expect(uncertain).toContainText(
      'Kamui could not confirm the cancellation, so it may or may not have gone through.',
    );
    await cancelIn(box(page, OVERRIDE)).click();
    await expect(page.locator('#status')).toBeEmpty();
    await expect(uncertain.locator('> p')).toHaveText(
      'Kamui could not confirm the cancellation, so it may or may not have gone through. Wait a minute, then press "Cancel this recovery" again: Kamui checks first.',
    );
    expect(new Set(world.sponsorRequests.map(({ nonce }) => nonce)).size).toBe(1);
    landPending(world);
    const sent = world.sponsorRequests.length;
    await cancelOne(page);
    expect(world.sponsorRequests).toHaveLength(sent);
  });

  test('two clicks, and two tabs, send one cancel', async ({ page, context }) => {
    const world = await signedIn(page);
    startOverride(world);
    await open(page);
    const other = await context.newPage();
    await open(other);
    world.sponsorDelayMs = 300;
    await cancelIn(box(page, OVERRIDE)).dblclick();
    await expect(cancelled(page)).toBeVisible();
    await cancelOne(other);
    expect(world.sponsorRequests).toHaveLength(1);
  });

  test('a passkey cancels, and a dismissed prompt leaves the box', async ({ page }) => {
    await passkeys(page);
    const world = await signedIn(page);
    await unfold(page, 'Protect this account with a passkey');
    await page.getByRole('button', { name: "Replace this device's key with a passkey" }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: /^Yes/ }).click();
    await unfold(page, 'Owners');
    await expect(page.getByText('this passkey', { exact: true })).toBeVisible();
    startOverride(world);
    await open(page);
    const sent = world.sponsorRequests.length;
    await page.evaluate(() => {
      const get = navigator.credentials.get.bind(navigator.credentials);
      let first = true;
      navigator.credentials.get = async (options) => {
        if (!first) return get(options);
        first = false;
        throw new DOMException('dismissed', 'NotAllowedError');
      };
    });
    await cancelIn(box(page, OVERRIDE)).click();
    await expect(box(page, OVERRIDE).locator('.error')).toContainText(
      'You cancelled, or the passkey prompt timed out.',
    );
    expect(world.sponsorRequests).toHaveLength(sent);
    await cancelOne(page);
    expect(world.sponsorRequests).toHaveLength(sent + 1);
    expect(world.sponsorRequests.at(-1)!.signature.length).toBeGreaterThan(2);

    // A device that signed in with the passkey does not know which service the account is from.
    await unfold(page, 'Sign out');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: /^Yes/ }).click();
    await page.getByRole('button', { name: 'Use a passkey' }).click();
    await accountPage(page);
    startOverride(world, inSixDays() + 60);
    await open(page);
    await expect(box(page, OVERRIDE).locator('button + p')).toHaveText(againWith('Google or Apple'));
  });
});

test.describe('show and cancel a pending recovery: the owners afterwards', () => {
  async function afterCancel(page: Page): Promise<World> {
    const world = await signedIn(page);
    startOverride(world);
    await open(page);
    await cancelOne(page);
    return world;
  }

  test('a change from elsewhere is said once', async ({ page }) => {
    const world = await afterCancel(page);
    foreignOwner(world);
    await open(page);
    await expect(box(page, CHANGED)).toBeVisible();
    await open(page);
    await expect(page.locator('.recovery-notice')).toBeEmpty();
  });

  test('a change made in this browser is not', async ({ page }) => {
    const world = await afterCancel(page);
    world.owners.push('0x666');
    await open(page);
    await unfold(page, 'Owners');
    await page.getByRole('row').filter({ hasText: '0x666' }).getByRole('button', { name: 'Remove' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: /^Yes/ }).click();
    await expect(page.getByText('Owner removed.')).toBeVisible();
    await expect(page.locator('.recovery-notice')).toBeEmpty();
    // One from elsewhere after it still is.
    foreignOwner(world);
    await open(page);
    await expect(box(page, CHANGED)).toBeVisible();
  });

  test('a change from elsewhere before one made here is still said', async ({ page }) => {
    const world = await afterCancel(page);
    world.owners.push('0x666');
    await open(page);
    world.beforeSponsored = () => foreignOwner(world);
    await unfold(page, 'Owners');
    await page.getByRole('row').filter({ hasText: '0x666' }).getByRole('button', { name: 'Remove' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: /^Yes/ }).click();
    await expect(box(page, CHANGED)).toBeVisible();
  });

  test('one in the same block as a change made here is said', async ({ page }) => {
    const world = await afterCancel(page);
    world.owners.push('0x888');
    await open(page);
    world.inSameBlock = () => foreignOwner(world);
    await unfold(page, 'Owners');
    await page.getByRole('row').filter({ hasText: '0x888' }).getByRole('button', { name: 'Remove' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: /^Yes/ }).click();
    await expect(box(page, CHANGED)).toBeVisible();
  });

  test('a node that is behind does not make a change made here look like another', async ({ page }) => {
    const world = await afterCancel(page);
    world.owners.push('0x888');
    await open(page);
    const before = snapshot(world);
    world.beforeSponsored = () => {
      world.behind = before;
      world.missingBlockReads = 3;
    };
    await unfold(page, 'Owners');
    await page.getByRole('row').filter({ hasText: '0x888' }).getByRole('button', { name: 'Remove' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: /^Yes/ }).click();
    await expect(page.getByText('Owner removed.')).toBeVisible();
    await expect(page.locator('.recovery-notice')).toBeEmpty();
    world.behind = undefined;
    await open(page);
    await expect(page.locator('.recovery-notice')).toBeEmpty();
  });

  test('signing out keeps the record', async ({ page }) => {
    const world = await afterCancel(page);
    await unfold(page, 'Sign out');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: /^Yes/ }).click();
    foreignOwner(world);
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await accountPage(page);
    await expect(box(page, CHANGED)).toBeVisible(signingIn);
  });

  test('a passkey in place of the device key is stored before the change is followed, and not announced', async ({
    page,
  }) => {
    await passkeys(page);
    const world = await afterCancel(page);
    expect(await vaultKeys(page)).toContain('device');
    world.blockReadsHeld = true;
    await unfold(page, 'Protect this account with a passkey');
    await page.getByRole('button', { name: "Replace this device's key with a passkey" }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: /^Yes/ }).click();
    await expect.poll(() => vaultKeys(page), { timeout: 8_000 }).not.toContain('device');
    expect(await vaultKeys(page)).toContain('owner');
    await expect(page.getByText('Done: this device now signs with the passkey')).toHaveCount(0);
    await expect(page.getByText('Done: this device now signs with the passkey')).toBeVisible(signingIn);
  });

  test('two changes made here in one transaction are not announced', async ({ page }) => {
    await passkeys(page);
    await afterCancel(page);
    await unfold(page, 'Protect this account with a passkey');
    await page.getByRole('button', { name: "Replace this device's key with a passkey" }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: /^Yes/ }).click();
    await expect(page.getByText('Done: this device now signs with the passkey')).toBeVisible();
    await expect(page.locator('.recovery-notice')).toBeEmpty();
  });

  test('a new sign-in is stored before the change is followed', async ({ page }) => {
    const world = await afterCancel(page);
    await unfold(page, 'Sign out');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: /^Yes/ }).click();
    world.blockReadsHeld = true;
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect.poll(() => world.recoverRequests.length, signingIn).toBe(2);
    await expect.poll(() => vaultKeys(page), { timeout: 8_000 }).toContain('account');
    expect(await vaultKeys(page)).not.toContain('pending-device');
    await expect(page.getByRole('heading', { name: 'Your account' })).toHaveCount(0);
  });

  test('a new sign-in here, whole or interrupted, is not announced', async ({ page }) => {
    // Three sign-ins: about 20 s in WebKit on CI, and over the usual 30 s when it is the first test to run.
    test.setTimeout(60_000);
    const world = await afterCancel(page);
    const signInAgain = async () => {
      await unfold(page, 'Sign out');
      await page.getByRole('button', { name: 'Sign out' }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: /^Yes/ }).click();
      await page.getByRole('button', { name: 'Continue with Google' }).click();
    };
    await signInAgain();
    await accountPage(page);
    await expect(page.locator('.recovery-notice')).toBeEmpty();
    // The tab is left while the backend still says the submission is running; it lands meanwhile.
    await page
      .context()
      .route(`${KEYCHAIN}/api/recover/status`, (route) => route.fulfill({ json: { status: 'running' } }));
    const relayed = world.recoverRequests.length;
    await signInAgain();
    await expect.poll(() => world.recoverRequests.length, signingIn).toBe(relayed + 1);
    page.on('dialog', (dialog) => void dialog.accept());
    await page.goto('/');
    await expect(page.getByText('An earlier sign-in on this device had finished after all')).toBeVisible(signingIn);
    await expect(page.locator('.recovery-notice')).toBeEmpty();
  });

  test('a device that is no longer an owner reads it on the sign-in page', async ({ page }) => {
    const world = await afterCancel(page);
    world.owners = [];
    foreignOwner(world);
    await page.goto('/');
    await expect(
      page.getByText(
        `Since you cancelled a recovery on ${day(now())}, an owner was added or removed. This device no longer has access to your account. Sign in again to add it back.`,
      ),
    ).toBeVisible();
    // Signing in again shows the owners, with the notice this device could not show.
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await accountPage(page);
    await expect(box(page, CHANGED)).toBeVisible(signingIn);
  });

  test('a record that cannot be read does not break the page', async ({ page }) => {
    const world = await afterCancel(page);
    foreignOwner(world);
    const spoiled = await page.evaluate(async () => {
      const db: IDBDatabase = await new Promise((resolve, reject) => {
        const request = indexedDB.open('kamui-keychain');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      return new Promise<number>((resolve, reject) => {
        const tx = db.transaction('vault', 'readwrite');
        const store = tx.objectStore('vault');
        const keys = store.getAllKeys();
        let count = 0;
        keys.onsuccess = () => {
          for (const key of keys.result.filter((k) => String(k).startsWith('cancelled-recovery:'))) {
            store.put({ iv: new Uint8Array(12), data: new ArrayBuffer(8) }, key);
            count++;
          }
        };
        tx.oncomplete = () => resolve(count);
        tx.onerror = () => reject(tx.error);
      });
    });
    expect(spoiled).toBe(1);
    await open(page);
    await expect(page.locator('.recovery-notice')).toBeEmpty();
  });
});

for (const colorScheme of ['light', 'dark'] as const) {
  test(`show and cancel a pending recovery: the boxes fit 480 px, ${colorScheme}`, async ({ page }) => {
    await page.setViewportSize({ width: 480, height: 900 });
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
    const world = await signedIn(page);
    startOverride(world);
    startGuardians(world);
    await open(page);
    await page.locator('.recovery summary').first().click();
    await page.locator('.recovery summary').last().click();
    for (const node of await page.locator('.recovery-notice *').all()) {
      const edges = await node.boundingBox();
      if (edges) expect(edges.x + edges.width).toBeLessThanOrEqual(480);
    }
    for (const button of await page.locator('.recovery button').all())
      expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  });
}
