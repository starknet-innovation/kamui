// The keychain's pages and key storage, in a real browser, against fakes of everything outside
// the keychain (tests/fakes.ts).
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { outsideExecution, OutsideExecutionVersion, type TypedData } from 'starknet';
import {
  OWNER_KINDS,
  accountAddressFromLogin,
  beginConnect,
  beginExecute,
  beginExtend,
  beginSignMessage,
  finishSignMessage,
  typedDataHash,
  exportPepper,
  approvedSession,
  finishConnect,
  finishConnectApproval,
  finishExecute,
  ownerKey,
  parseOutsideExecution,
  parsePepperFile,
  pepperFileMatchesLogin,
  serializePepperFile,
  type ConnectOptions,
  type KeyValueStore,
} from '../../sdk/src';
import { short } from '../src/explain';
import { ACCOUNT, APPLE_ACCOUNT, APPLE_CLAIMS, CHAIN_ID, CLAIMS, CLASS_HASH, KEYCHAIN, PEPPER, installApp, installFakes, signingIn, landPending, newWorld, readToTheEnd, selectorOf, signedBy, unfold, type World } from './fakes';

const APP = 'http://localhost:5199';
const OTHER_SITE = 'http://localhost:5198';
const GAME = '0x2f8ce9fcc5f6e165ab5dcccf865c4c08e7d752d6b930938195683eef9f43dfc';
const TOKEN = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d'; // STRK
/** A token contract other than STRK. */
const OTHER_TOKEN = '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
/** 1.5 tokens of 18 decimals, as the low half of a u256. */
const ONE_AND_A_HALF = '0x14d1120d7b160000';

function memoryStore(): KeyValueStore {
  const data = new Map<string, string>();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

async function setup(context: BrowserContext): Promise<World> {
  const world = newWorld();
  await installFakes(context, world);
  await installApp(context, APP);
  await installApp(context, OTHER_SITE);
  return world;
}

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
}

/** An app on `from` sends the user to the keychain with a connect request. */
async function requestFrom(page: Page, from: string, options: Partial<ConnectOptions> = {}) {
  const store = memoryStore();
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
    store,
  );
  await page.goto(`${from}/`);
  await page.evaluate((target) => location.assign(target), url);
  // The keychain removes the request from the address bar as soon as it has read it.
  await page.waitForURL(`${KEYCHAIN}/connect`);
  return store;
}

/** The app's reading of the answer the keychain sent it back with. */
async function answerAt(page: Page, store: KeyValueStore) {
  await page.waitForURL(`${APP}/**`);
  const fragment = new URL(page.url()).hash;
  try {
    return { ok: true as const, connection: finishConnect(fragment, store)! };
  } catch (error) {
    return { ok: false as const, error: (error as Error).message };
  }
}

/** The keys of what the keychain has stored on this device. */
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

/** Answers the page's own confirmation. The keychain does not use native dialogs. */
async function answer(page: Page, yes: boolean) {
  const box = page.getByRole('alertdialog');
  await box.getByRole('button', { name: yes ? /^Yes/ : 'Cancel' }).click();
  await expect(box).toHaveCount(0);
}

test.describe('signing in', () => {
  test('a new device signs in and lands on its account', async ({ page, context }) => {
    const world = await setup(context);
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expect(page.getByText('ends every session your sites have')).toBeVisible();

    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
    await expect(page.getByText(ACCOUNT)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Owners (1 of 5)' })).toBeVisible();
    await unfold(page, 'Owners');
    await expect(page.getByText('this device', { exact: true })).toBeVisible();

    // What the keychain sent out: a key proof to the pepper service, and one relay request
    // carrying only the completed proof and ownership authorization.
    expect(world.pepperRequests).toHaveLength(1);
    expect(world.recoverRequests).toHaveLength(1);
    const [pepperRequest] = world.pepperRequests;
    const [recover] = world.recoverRequests;
    expect(recover).toMatchObject({ account: ACCOUNT, override: false });
    expect(recover.newPubkey).toBe(pepperRequest.public_key);
    expect(recover).not.toHaveProperty('jwt');
    expect(recover).not.toHaveProperty('pepper');
    expect(recover).not.toHaveProperty('keyProof');
    expect(world.owners).toEqual([recover.newPubkey]);
    // The token and the fragment are gone from the address bar.
    expect(page.url()).toBe(`${KEYCHAIN}/`);
  });

  test('sign-in waits for a node that does not have the newest block yet', async ({ page, context }) => {
    const world = await setup(context);
    world.laggingBlocks = { nonce: 2, key: 1 };
    await page.goto('/');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
    expect(world.laggingBlocks).toEqual({ nonce: 0, key: 0 });
    expect(world.recoverRequests).toHaveLength(1);
  });

  test('sign-in polls a slow recovery and survives a dropped status connection', async ({ page, context }) => {
    const world = await setup(context);
    const polls: { jobId: string }[] = [];
    await context.route(`${KEYCHAIN}/api/recover/status`, async (route) => {
      polls.push(route.request().postDataJSON());
      if (polls.length === 1) return route.fulfill({ json: { status: 'running' } });
      if (polls.length === 2) return route.abort('connectionfailed');
      return route.fulfill({ json: { status: 'succeeded', result: { transaction_hash: '0xaaa' } } });
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
    expect(world.recoverRequests).toHaveLength(1);
    expect(polls.length).toBeGreaterThanOrEqual(3);
    expect(polls.at(-1)).toEqual({ jobId: world.recoverRequests[0].jobId });
    expect(page.url()).not.toContain(world.recoverRequests[0].jobId);
  });

  test('the device is remembered: a later visit needs no sign-in', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible();
    expect(world.issuerVisits).toBe(1);
    expect(world.recoverRequests).toHaveLength(1);
  });

  test('a stale sign-in page does not sign in twice', async ({ page, context }) => {
    const world = await setup(context);
    // A second tab drawn before the sign-in still offers "Continue with Google".
    const stale = await context.newPage();
    await stale.goto('/');
    await expect(stale.getByRole('button', { name: 'Continue with Google' })).toBeVisible();

    await signIn(page);
    await stale.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(stale.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
    expect(world.issuerVisits).toBe(1);
    expect(world.owners).toHaveLength(1);
  });

  test('a sign-in interrupted while its submission was in flight is finished on the next visit, with no second key', async ({ page, context }) => {
    const world = await setup(context);
    // The relay lands (the fake account lists the key at once) but its status never comes back,
    // and the user reloads the page while it still says "Submitting your proof".
    await context.route(`${KEYCHAIN}/api/recover/status`, (route) => route.fulfill({ json: world.recoverRequests.length ? { status: 'running' } : { status: 'succeeded', result: { transaction_hash: '0xaaa' } } }));
    page.on('dialog', (dialog) => void dialog.accept()); // the leave warning, if the browser shows it
    await page.goto('/');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.locator('#status')).toHaveText(/Submitting your proof/);
    expect(world.owners).toHaveLength(1);
    await page.reload();

    // The next visit finds the key already an owner: signed in, with the recovery file, without
    // another trip to Google, another proof or another key.
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible();
    await expect(page.getByText('An earlier sign-in on this device had finished after all', { exact: false })).toBeVisible();
    await unfold(page, 'Owners');
    await expect(page.getByText('this device', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Download recovery file' })).toBeVisible();
    expect(world.issuerVisits).toBe(1);
    expect(world.recoverRequests).toHaveLength(1);
    expect(world.owners).toEqual([world.recoverRequests[0].newPubkey]);
    const keys = await vaultKeys(page);
    expect(keys).toContain('device');
    expect(keys).not.toContain('pending-device');
    expect(keys).not.toContain('pending-account');
  });

  test('a sign-in interrupted before its submission landed says so, and the next one uses the same key', async ({ page, context }) => {
    const world = await setup(context);
    // The relay request never arrives anywhere: the user reloads while it is in flight.
    const held = async (route: import('@playwright/test').Route) => {
      await new Promise<void>((resolve) => page.once('close', () => resolve()));
      await route.abort().catch(() => {});
    };
    await context.route(`${KEYCHAIN}/api/relay`, held);
    page.on('dialog', (dialog) => void dialog.accept());
    await page.goto('/');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.locator('#status')).toHaveText(/Submitting your proof/);
    expect(world.owners).toHaveLength(0);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expect(page.getByText('A sign-in on this device was interrupted before it finished. Nothing was added to your account; continue with Google or Apple to finish it.')).toBeVisible();
    expect(await vaultKeys(page)).toContain('pending-device');

    // The key waiting here is used again, so a submission that lands late adds no second owner.
    await context.unroute(`${KEYCHAIN}/api/relay`, held);
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
    expect(world.issuerVisits).toBe(2);
    expect(world.pepperRequests).toHaveLength(2);
    expect(world.pepperRequests[1].public_key).toBe(world.pepperRequests[0].public_key);
    expect(world.owners).toEqual([world.pepperRequests[0].public_key]);
  });

  // These replace the methods on the prototype: WebKit can drop the page's `navigator.storage` object
  // and make a new one, without what a test put on the old one.
  test('after a sign-in the browser is asked once to keep the site\'s storage, and a refusal is said in one line', async ({ page, context }) => {
    await setup(context);
    await context.addInitScript(() => {
      (window as any).persistAsked = 0;
      StorageManager.prototype.persisted = async () => false;
      StorageManager.prototype.persist = async () => {
        (window as any).persistAsked += 1;
        return false;
      };
    });
    await signIn(page);
    await expect(page.getByText('Your account is ready, and this device is signed in.')).toBeVisible();
    await expect(page.getByText('This browser has not promised to keep Kamui\'s data for this site.', { exact: false })).toBeVisible();
    expect(await page.evaluate(() => (window as any).persistAsked)).toBe(1);
    // A later visit does not ask again, and does not repeat the hint.
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible();
    await expect(page.getByText('This browser has not promised to keep', { exact: false })).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).persistAsked)).toBe(0);
  });

  test('a browser that promises to keep the storage gets no hint', async ({ page, context }) => {
    await setup(context);
    await context.addInitScript(() => {
      StorageManager.prototype.persisted = async () => false;
      StorageManager.prototype.persist = async () => true;
    });
    await signIn(page);
    await expect(page.getByText('Your account is ready, and this device is signed in.')).toBeVisible();
    await expect(page.getByText('This browser has not promised to keep', { exact: false })).toHaveCount(0);
  });

  test('a browser that asks the user whether to keep the storage does not hold up the sign-in', async ({ page, context }) => {
    await setup(context);
    // Firefox answers only when the user presses Allow or Block in its own prompt.
    await context.addInitScript(() => {
      StorageManager.prototype.persisted = async () => false;
      StorageManager.prototype.persist = () => new Promise((resolve) => { (window as any).answerPersist = resolve; });
    });
    await signIn(page);
    await expect(page.getByText('Your account is ready, and this device is signed in.')).toBeVisible();
    await expect(page.getByText('This browser has not promised to keep', { exact: false })).toHaveCount(0);
    // A refusal, whenever it comes, is still said on the page.
    await page.evaluate(() => (window as any).answerPersist(false));
    await expect(page.getByText('This browser has not promised to keep', { exact: false })).toBeVisible();
  });

  test('a device whose key was removed elsewhere is asked to sign in again', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    world.owners = ['0x999'];
    await page.goto('/');
    await expect(page.getByText('This device no longer has access')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
  });
});

test.describe('key storage', () => {
  test('the device key is stored encrypted, under a key the browser will not export', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);

    const stored = await page.evaluate(async () => {
      const db: IDBDatabase = await new Promise((resolve, reject) => {
        const request = indexedDB.open('kamui-keychain');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const read = (key: string) =>
        new Promise<any>((resolve, reject) => {
          const request = db.transaction('vault').objectStore('vault').get(key);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
      const wrapping: CryptoKey = await read('wrapping-key');
      const device = await read('device');
      const account = await read('account');
      let exported = 'exported';
      try {
        await crypto.subtle.exportKey('raw', wrapping);
      } catch {
        exported = 'refused';
      }
      const text = (sealed: any) => new TextDecoder().decode(new Uint8Array(sealed.data));
      return {
        wrappingExtractable: wrapping.extractable,
        wrappingAlgorithm: (wrapping.algorithm as any).name,
        exported,
        deviceFields: Object.keys(device).sort(),
        deviceText: text(device),
        accountText: text(account),
        pending: await read('pending-device'),
        // Nothing sensitive in web storage either.
        localStorageKeys: Object.keys(localStorage),
        sessionStorageKeys: Object.keys(sessionStorage),
      };
    });

    expect(stored.wrappingExtractable).toBe(false);
    expect(stored.wrappingAlgorithm).toBe('AES-GCM');
    expect(stored.exported).toBe('refused');
    expect(stored.deviceFields).toEqual(['data', 'iv']);
    // The stored bytes are ciphertext: no key, address or pepper is readable in them.
    expect(stored.deviceText).not.toContain('privateKey');
    expect(stored.deviceText).not.toContain(world.owners[0]!.slice(2, 20));
    expect(stored.accountText).not.toContain(ACCOUNT.slice(2, 20));
    expect(stored.accountText).not.toContain('pepper');
    // The key waiting for a sign-in is cleared once the sign-in is done.
    expect(stored.pending).toBeUndefined();
    expect(stored.localStorageKeys).toEqual([]);
    expect(stored.sessionStorageKeys).toEqual([]);
  });

  test('without browser proving (mainnet), the home page says how to get back in without this key before forgetting it', async ({ page, context }) => {
    await setup(context);
    await signIn(page);
    await context.route(`${KEYCHAIN}/config.json`, async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      await route.fulfill({ response, json: { ...config, chain: 'SN_MAIN', browserProving: false, proverReady: false, proverExecutor: '', proverRpcUrl: '' } });
    });
    await page.reload();
    await unfold(page, 'Protect this account with a passkey');
    await expect(page.getByText('Clearing site data loses it, and getting back in needs a passkey added to the account')).toBeVisible();
    await expect(page.getByText('signing in again means verifying your sign-in again')).toHaveCount(0);
    await unfold(page, 'Sign out');
    await page.getByRole('button', { name: 'Sign out' }).click();
    // This device's key is the account's only owner here.
    await expect(page.getByRole('alertdialog')).toContainText('only guardian recovery gets you back in');
    await answer(page, false);
  });

  test('forgetting the device clears its key and account', async ({ page, context }) => {
    await setup(context);
    await signIn(page);
    // Embedded browsers answer native dialogs with "cancel" unseen; the keychain must not use them.
    const nativeDialogs: string[] = [];
    page.on('dialog', (dialog) => {
      nativeDialogs.push(dialog.type());
      void dialog.dismiss();
    });
    await unfold(page, 'Sign out');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await answer(page, true);
    expect(nativeDialogs).toEqual([]);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();

    const left = await page.evaluate(async () => {
      const db: IDBDatabase = await new Promise((resolve) => {
        const request = indexedDB.open('kamui-keychain');
        request.onsuccess = () => resolve(request.result);
      });
      return new Promise<string[]>((resolve) => {
        const request = db.transaction('vault').objectStore('vault').getAllKeys();
        request.onsuccess = () => resolve(request.result.map(String));
      });
    });
    expect(left).not.toContain('device');
    expect(left).not.toContain('account');
  });
});

test.describe('a returning sign-in that leads to another address', () => {
  test('after sign-out, a sign-in whose pepper changed asks before creating a new account, and creates nothing when refused', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    await unfold(page, 'Sign out');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await answer(page, true);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();

    // The pepper service now answers another pepper (a new key): the same Google account leads elsewhere.
    world.pepper = '0x5678';
    world.onlyDeployed = ACCOUNT;
    const elsewhere = accountAddressFromLogin(CLASS_HASH, CLAIMS, '0x5678');
    const deploys: string[] = [];
    page.on('request', (request) => { if (request.url().includes('/api/deploy/authenticated')) deploys.push(request.url()); });
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    const box = page.getByRole('alertdialog');
    await expect(box).toContainText(`The last time you signed in here with this Google account, it opened your Kamui account ${short(ACCOUNT)}. This time the sign-in leads to ${short(elsewhere)}, where there is no account yet. Continuing creates a new, empty account; nothing moves from ${short(ACCOUNT)}.`, signingIn);
    await box.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('alert')).toContainText(`Nothing was created. To get back to ${short(ACCOUNT)}, sign in with a passkey of that account, or start again and choose its recovery file.`);
    expect(deploys).toEqual([]);
  });

  test('a sign-in finished on the next visit after an interruption is remembered too', async ({ page, context }) => {
    const world = await setup(context);
    await context.route(`${KEYCHAIN}/api/recover/status`, (route) => route.fulfill({ json: world.recoverRequests.length ? { status: 'running' } : { status: 'succeeded', result: { transaction_hash: '0xaaa' } } }));
    page.on('dialog', (dialog) => void dialog.accept()); // the leave warning, if the browser shows it
    await page.goto('/');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.locator('#status')).toHaveText(/Submitting your proof/);
    await page.reload();
    await expect(page.getByText('An earlier sign-in on this device had finished after all', { exact: false })).toBeVisible();
    await unfold(page, 'Sign out');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await answer(page, true);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();

    world.pepper = '0x5678';
    world.onlyDeployed = ACCOUNT;
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('alertdialog')).toContainText(`it opened your Kamui account ${short(ACCOUNT)}`, signingIn);
  });

  test('when Starknet cannot be read, the silence is not taken for "no account": the sign-in asks to try again, then asks the usual question', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    await unfold(page, 'Sign out');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await answer(page, true);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();

    world.pepper = '0x5678';
    world.classHashUnreadable = true;
    const elsewhere = accountAddressFromLogin(CLASS_HASH, CLAIMS, '0x5678');
    const deploys: string[] = [];
    page.on('request', (request) => { if (request.url().includes('/api/deploy/authenticated')) deploys.push(request.url()); });
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    const box = page.getByRole('alertdialog');
    await expect(box).toContainText(`Kamui could not check on Starknet whether this sign-in opens your account ${short(ACCOUNT)}, the one it opened here last time, or creates a new one. Nothing was created.`, signingIn);
    // Still down: the same question again, and still nothing created.
    await box.getByRole('button', { name: 'Try again' }).click();
    await expect(box).toContainText('Kamui could not check on Starknet', signingIn);
    // The node answers again: the retry finds the account left behind and asks as before.
    world.classHashUnreadable = false;
    world.onlyDeployed = ACCOUNT;
    await box.getByRole('button', { name: 'Try again' }).click();
    await expect(box).toContainText(`it opened your Kamui account ${short(ACCOUNT)}. This time the sign-in leads to ${short(elsewhere)}, where there is no account yet.`, signingIn);
    await box.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('alert')).toContainText(`Nothing was created. To get back to ${short(ACCOUNT)}`);
    expect(deploys).toEqual([]);
  });

  test('giving up while Starknet cannot be read creates nothing and says how to get back', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    await unfold(page, 'Sign out');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await answer(page, true);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();

    world.pepper = '0x5678';
    world.classHashUnreadable = true;
    const deploys: string[] = [];
    page.on('request', (request) => { if (request.url().includes('/api/deploy/authenticated')) deploys.push(request.url()); });
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    const box = page.getByRole('alertdialog');
    await expect(box).toContainText('Kamui could not check on Starknet', signingIn);
    await box.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('heading', { name: 'Sign-in cancelled' })).toBeVisible();
    await expect(page.getByRole('alert')).toContainText(`Nothing was created. To get back to ${short(ACCOUNT)}, sign in with a passkey of that account, or start again and choose its recovery file.`);
    expect(deploys).toEqual([]);
    expect(world.recoverRequests).toHaveLength(1); // the first sign-in's, and no other
  });
});

test.describe('a sign-in on an account that already has five owners', () => {
  const passkey = { kind: OWNER_KINDS.WEBAUTHN_P256, pubkey: ['0x1', '0x2', '0x3', '0x4'] };
  const wallet = (key: string) => ({ kind: OWNER_KINDS.STARK_SNIP12, pubkey: [key] });

  test('names the owner that would go and, when refused, adds nothing and removes nothing', async ({ page, context }) => {
    const world = newWorld();
    world.deployed = true;
    // The passkey was added first: it is the one a sixth owner would replace.
    world.kindOwners = [passkey, wallet('0xb1'), wallet('0xb2'), wallet('0xb3'), wallet('0xb4')];
    const before = structuredClone(world.kindOwners);
    await installFakes(context, world);
    await page.goto('/');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    const box = page.getByRole('alertdialog');
    await expect(box).toContainText(`Your account already has 5 owners, the most it can hold. Signing in here removes the oldest one, the passkey ${short(ownerKey(passkey.kind, passkey.pubkey))}, and ends every session on your account. Continue?`, signingIn);
    await expect(box.getByRole('button', { name: 'Yes, sign in here' })).toBeVisible();
    await box.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('heading', { name: 'Sign-in cancelled' })).toBeVisible();
    await expect(page.getByRole('alert')).toContainText('Nothing was changed: this device was not added and no owner was removed. To make room, open Kamui on a device that is signed in, remove an owner you no longer use, then sign in here again.');
    expect(world.recoverRequests).toEqual([]);
    expect(world.owners).toEqual([]);
    expect(world.kindOwners).toEqual(before);
    // Back to the sign-in page, not signed in.
    await page.getByRole('button', { name: 'Start again' }).click();
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
    expect(await vaultKeys(page)).not.toContain('account');
  });

  test('when accepted, the oldest owner is replaced and the account still has five', async ({ page, context }) => {
    const world = newWorld();
    world.deployed = true;
    world.owners = ['0xa1', '0xa2', '0xa3', '0xa4'];
    world.kindOwners = [passkey];
    await installFakes(context, world);
    await page.goto('/');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    const box = page.getByRole('alertdialog');
    await expect(box).toContainText('Signing in here removes the oldest one, the key of another device 0xa1, and ends every session on your account.', signingIn);
    await box.getByRole('button', { name: 'Yes, sign in here' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
    await expect(page.getByRole('heading', { name: 'Owners (5 of 5)' })).toBeVisible();
    await expect(page.getByText('Signed in. This device was added to your account; every session on it has ended.')).toBeVisible();
    expect(world.recoverRequests).toHaveLength(1);
    expect(world.owners.map((key) => BigInt(key))).not.toContain(BigInt('0xa1'));
    expect(world.owners).toHaveLength(4);
    expect(world.kindOwners).toEqual([passkey]);
  });

  test('when the owners cannot be read, nothing is guessed: the sign-in waits for a retry', async ({ page, context }) => {
    const world = newWorld();
    world.deployed = true;
    world.owners = ['0xa1', '0xa2', '0xa3', '0xa4', '0xa5'];
    world.ownersUnreadable = true;
    await installFakes(context, world);
    await page.goto('/');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    const box = page.getByRole('alertdialog');
    await expect(box).toContainText('Kamui could not read the owners of your account on Starknet, so it cannot tell whether signing in here would remove one of them. Nothing was changed.', signingIn);
    await box.getByRole('button', { name: 'Try again' }).click();
    await expect(box).toContainText('Kamui could not read the owners of your account', signingIn);
    world.ownersUnreadable = false;
    await box.getByRole('button', { name: 'Try again' }).click();
    await expect(box).toContainText('Signing in here removes the oldest one, the key of another device 0xa1,', signingIn);
    await box.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('alert')).toContainText('Nothing was changed: this device was not added and no owner was removed.');
    expect(world.recoverRequests).toEqual([]);
    expect(world.owners).toEqual(['0xa1', '0xa2', '0xa3', '0xa4', '0xa5']);
  });

  test('giving up while the owners cannot be read stops the sign-in with nothing changed', async ({ page, context }) => {
    const world = newWorld();
    world.deployed = true;
    world.owners = ['0xa1'];
    world.ownersUnreadable = true;
    await installFakes(context, world);
    await page.goto('/');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    const box = page.getByRole('alertdialog');
    await expect(box).toContainText('Kamui could not read the owners of your account', signingIn);
    await box.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('heading', { name: 'Sign-in cancelled' })).toBeVisible();
    await expect(page.getByRole('alert')).toContainText('Nothing was changed: this device was not added. Sign in again when Starknet can be reached.');
    expect(world.recoverRequests).toEqual([]);
    expect(world.owners).toEqual(['0xa1']);
  });
});

test.describe('when the page cannot start', () => {
  test('a browser without IndexedDB gets a sentence, not a blank page', async ({ page, context }) => {
    await setup(context);
    await context.addInitScript(() => {
      Object.defineProperty(window, 'indexedDB', { value: undefined, configurable: true });
    });
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Something went wrong' })).toBeVisible();
    await expect(page.getByRole('alert')).toContainText('This browser does not let Kamui keep anything for this site, so it cannot sign you in here. Allow site data for this site, or open Kamui outside a private window, then reload the page.');
    await expect(page.getByRole('alert')).toContainText('storage: indexedDB is unavailable');
    await expect(page.getByRole('button', { name: 'Start again' })).toBeVisible();
  });

  test('a site whose settings cannot be loaded gets a sentence, not a blank page', async ({ page, context }) => {
    await setup(context);
    await context.route(`${KEYCHAIN}/config.json`, (route) => route.fulfill({ status: 503, contentType: 'text/plain', body: 'down' }));
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Something went wrong' })).toBeVisible();
    await expect(page.getByRole('alert')).toContainText('Kamui could not load this site\'s settings, so nothing can be shown. Reload the page; if it keeps happening, the site is down.');
    await expect(page.getByRole('alert')).toContainText('config: 503');
    await expect(page.getByRole('button', { name: 'Reload' })).toBeVisible();
  });
});

test.describe('connection requests', () => {
  test('an approved request registers the session and returns the account to the app', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await requestFrom(page, APP);

    await expect(page.getByRole('heading', { name: 'Connection request' })).toBeVisible();
    await expect(page.locator('.origin')).toHaveText(APP);
    await expect(page.getByText('It calls itself "Example Game"')).toBeVisible();
    // Which account answers, on which network: the address short, with the whole of it as its title.
    await unfold(page, 'Details');
    const account = page.getByRole('row', { name: /^Your account / }).locator('code');
    await expect(account).toHaveText(`${ACCOUNT.slice(0, 10)}…${ACCOUNT.slice(-6)}`);
    await expect(account).toHaveAttribute('title', ACCOUNT);
    await expect(page.getByRole('row', { name: 'Network Starknet Sepolia (testnet)' })).toBeVisible();
    await expect(page.getByRole('cell', { name: 'move', exact: true })).toBeVisible();
    await expect(page.getByText('at most 20, all paid by Kamui')).toBeVisible();
    await expect(page.getByText('none: every transaction is paid by Kamui')).toBeVisible();
    await expect(page.getByText('can also sign messages as your account')).toBeVisible();
    // No session for this site yet, so nothing is said of one.
    await expect(page.getByText('This site already has')).toHaveCount(0);
    // The request left the address bar as soon as it was read.
    expect(page.url()).toBe(`${KEYCHAIN}/connect`);

    await page.getByRole('button', { name: 'Approve' }).click();
    const answer = await answerAt(page, store);
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(answer.connection).toMatchObject({ account: ACCOUNT, chainId: CHAIN_ID, classHash: CLASS_HASH });

    // One sponsored call, to the account, registering exactly the session the app asked for.
    expect(world.sponsorRequests).toHaveLength(1);
    const [sent] = world.sponsorRequests;
    expect(sent!.endpoint).toBe('/api/wallet/sponsor');
    expect(BigInt(sent!.account)).toBe(BigInt(ACCOUNT));
    expect(sent!.calls).toHaveLength(1);
    expect(sent!.calls[0]!.selector).toBe(selectorOf('add_or_update_scoped_session_key'));
    expect(BigInt(sent!.calls[0]!.data[0]!)).toBe(BigInt(answer.connection.session.publicKey));
    expect(BigInt(sent!.calls[0]!.data[3]!)).toBe(0n); // sponsored only
    expect(BigInt(sent!.calls[0]!.data[5]!)).toBe(BigInt(GAME));
    // The device key did not sign in again for this.
    expect(world.issuerVisits).toBe(1);
  });

  test('a session with a spending limit sends the session and its policy together', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await requestFrom(page, APP, {
      calls: [{ to: GAME, entrypoint: 'move' }, { to: TOKEN, entrypoint: 'transfer' }],
      limits: [{ token: TOKEN, maxPerCall: 10n ** 18n, maxPerWindow: 15n * 10n ** 17n, windowSeconds: 3600 }],
    });
    await expect(page.getByRole('heading', { name: 'Spending limits' })).toBeVisible();
    // Amounts read in whole units, with the token's name.
    await expect(page.getByRole('cell', { name: '1 STRK', exact: true })).toBeVisible();
    await expect(page.getByText('1.5 STRK every hour')).toBeVisible();
    await page.getByRole('button', { name: 'Approve' }).click();
    expect((await answerAt(page, store)).ok).toBe(true);
    expect(world.sponsorRequests[0]!.calls.map((call) => call.selector)).toEqual([
      selectorOf('add_or_update_scoped_session_key'),
      selectorOf('set_spending_policy'),
    ]);
  });

  test('a spending limit on a token Kamui cannot identify says so', async ({ page, context }) => {
    const world = await setup(context);
    // It counts in decimals, so the limit works on it, but its symbol is not one Kamui shows.
    world.tokens.set(BigInt(OTHER_TOKEN), { symbol: 'not a symbol', decimals: 6 });
    await signIn(page);
    await requestFrom(page, APP, {
      calls: [{ to: OTHER_TOKEN, entrypoint: 'transfer' }],
      limits: [{ token: OTHER_TOKEN, maxPerCall: 100n, maxPerWindow: 150n, windowSeconds: 3600 }],
    });
    await expect(page.getByRole('cell', { name: '100 units', exact: true })).toBeVisible();
    await expect(page.getByText('150 units every hour')).toBeVisible();
    await expect(page.getByText('Kamui could not identify this token')).toBeVisible();
    // It can still be approved: the limit is enforced on chain in raw units either way.
    await expect(page.getByRole('button', { name: 'Approve' })).toBeVisible();
  });

  test('a denied request tells the app and sends nothing', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await requestFrom(page, APP);
    await page.getByRole('button', { name: 'Deny' }).click();
    const answer = await answerAt(page, store);
    expect(answer).toEqual({ ok: false, error: 'keychain: denied by the user' });
    expect(world.sponsorRequests).toHaveLength(0);
  });

  test('token calls without a spending limit cannot be approved', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await requestFrom(page, APP, { calls: [{ to: TOKEN, entrypoint: 'transfer' }] });
    await expect(page.getByText('Kamui will not approve this request')).toBeVisible();
    await expect(page.getByText('no spending limit for transfer')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
    // The refusal comes right under who asks, and the way back is the page's one action; the
    // terms that will never apply are below the refusal, for the record.
    await expect(page.locator('#view > .checks + .error')).toBeVisible();
    await expect(page.locator('#view > .actions > a.back')).toHaveText(`Back to ${new URL(APP).host}`);
    await expect(page.locator('#view > .error ~ h2', { hasText: 'What it may call' })).toBeVisible();
    await expect(page.getByText('Below is what the site asked for. None of it was approved.')).toBeVisible();
    await page.getByRole('link', { name: /^Back to / }).click();
    const answer = await answerAt(page, store);
    expect(answer).toEqual({ ok: false, error: 'keychain: refused by the keychain: no spending limit for transfer on 0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d' });
    expect(world.sponsorRequests).toHaveLength(0);
  });

  test('a token call no spending limit covers cannot be approved in a session', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await requestFrom(page, APP, { calls: [{ to: GAME, entrypoint: 'move' }, { to: OTHER_TOKEN, entrypoint: 'set_approval_for_all' }] });
    await expect(page.getByText('Kamui will not approve this request')).toBeVisible();
    // short() drops the leading zeros of an address, so one value has one short form.
    await expect(page.getByText("The site asked to call 'set_approval_for_all' on 0x12345678…abcdef, without asking you each time.")).toBeVisible();
    await expect(page.getByText('approve it one transaction at a time instead')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
    await page.getByRole('link', { name: /^Back to / }).click();
    expect(await answerAt(page, store)).toEqual({ ok: false, error: `keychain: refused by the keychain: no spending limit covers set_approval_for_all on ${OTHER_TOKEN}: ask for it as a one-off approval` });
    expect(world.sponsorRequests).toHaveLength(0);
  });

  test('approve on an NFT contract cannot be approved in a session, even with a limit', async ({ page, context }) => {
    const world = await setup(context);
    world.nfts = new Set([BigInt(OTHER_TOKEN)]);
    await signIn(page);
    await requestFrom(page, APP, {
      calls: [{ to: OTHER_TOKEN, entrypoint: 'approve' }],
      limits: [{ token: OTHER_TOKEN, maxPerCall: 100n, maxPerWindow: 150n, windowSeconds: 3600 }],
    });
    await expect(page.getByText('which is not a token Kamui can set a limit for')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
  });

  test('approve on a token cannot be approved in a session, even with a limit', async ({ page, context }) => {
    const world = await setup(context);
    world.tokens.set(BigInt(OTHER_TOKEN), { symbol: 'GOLD', decimals: 6 });
    await signIn(page);
    await requestFrom(page, APP, {
      calls: [{ to: OTHER_TOKEN, entrypoint: 'approve' }],
      limits: [{ token: OTHER_TOKEN, maxPerCall: 100n, maxPerWindow: 150n, windowSeconds: 3600 }],
    });
    await expect(page.getByText('stays allowed after the session ends')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
    expect(world.sponsorRequests).toHaveLength(0);
  });

  test('a token that cannot be read is refused, and can be approved once it answers', async ({ page, context }) => {
    const world = await setup(context);
    world.tokens.set(BigInt(OTHER_TOKEN), { symbol: 'GOLD', decimals: 6 });
    world.unreadableContracts = new Set([BigInt(OTHER_TOKEN)]);
    await signIn(page);
    await requestFrom(page, APP, {
      calls: [{ to: OTHER_TOKEN, entrypoint: 'transfer' }],
      limits: [{ token: OTHER_TOKEN, maxPerCall: 100n, maxPerWindow: 150n, windowSeconds: 3600 }],
    });
    await expect(page.getByText('Reload this page to try again.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
    world.unreadableContracts.clear();
    await page.reload();
    await expect(page.getByRole('button', { name: 'Approve' })).toBeVisible();
  });

  test('the token check goes to the fallback node when the first one is down', async ({ page, context }) => {
    const world = await setup(context);
    const nft = `0x${'9'.repeat(60)}`;
    world.tokens.set(BigInt(OTHER_TOKEN), { symbol: 'GOLD', decimals: 6 });
    world.nfts = new Set([BigInt(nft)]);
    let first = '';
    let refused = 0;
    await context.route(`${KEYCHAIN}/config.json`, async (route) => {
      const config = await (await route.fetch()).json();
      first = new URL(config.rpcUrl).href;
      await route.fulfill({ json: { ...config, rpcFallbackUrl: `${new URL(first).origin}/fallback` } });
    });
    await context.route((url) => url.href === first, (route) => (refused++, route.fulfill({ status: 503, body: 'down', headers: { 'access-control-allow-origin': '*' } })));
    await signIn(page);
    const limit = { maxPerCall: 100n, maxPerWindow: 150n, windowSeconds: 3600 };
    await requestFrom(page, APP, { calls: [{ to: OTHER_TOKEN, entrypoint: 'transfer' }], limits: [{ token: OTHER_TOKEN, ...limit }] });
    await expect(page.getByRole('button', { name: 'Approve' })).toBeVisible();
    await requestFrom(page, APP, { calls: [{ to: nft, entrypoint: 'approve' }], limits: [{ token: nft, ...limit }] });
    await expect(page.getByText('which is not a token Kamui can set a limit for')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
    expect(refused).toBeGreaterThan(0);
  });

  test('a request sent by another site in the app\'s name is refused', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    // The request names APP as the place to answer, but comes from OTHER_SITE.
    await requestFrom(page, OTHER_SITE);
    await expect(page.getByRole('alert')).toContainText('This request was not sent by the site it names');
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
    // Refused or not, the request does not linger in the address bar.
    expect(page.url()).toBe(`${KEYCHAIN}/connect`);
    expect(world.sponsorRequests).toHaveLength(0);
  });

  test('a request opened with no referring site is refused', async ({ page, context }) => {
    await setup(context);
    await signIn(page);
    const url = beginConnect(
      { keychainUrl: KEYCHAIN, redirectUri: `${APP}/`, validUntil: Math.floor(Date.now() / 1000) + 3600, maxCalls: 5, calls: [{ to: GAME, entrypoint: 'move' }] },
      memoryStore(),
    );
    // Typed or pasted into the address bar: there is no referrer.
    await page.goto(url);
    await expect(page.getByRole('alert')).toContainText('cannot tell which site sent this request');
    await expect(page.getByRole('alert')).toContainText('a privacy extension or a browser setting may be hiding the site');
    expect(page.url()).toBe(`${KEYCHAIN}/connect`);
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
  });

  test('an app name is shown as text, never run as markup', async ({ page, context }) => {
    await setup(context);
    await signIn(page);
    await requestFrom(page, APP, { appName: '<img src=x onerror="window.pwned=1">' });
    await expect(page.getByText('<img src=x onerror=')).toBeVisible();
    expect(await page.locator('#view img').count()).toBe(0);
    expect(await page.evaluate(() => (window as any).pwned)).toBeUndefined();
  });

  test('a request before any sign-in goes through sign-in, then to approval', async ({ page, context }) => {
    const world = await setup(context);
    const store = await requestFrom(page, APP);
    await expect(page.getByText(`${APP} wants to connect. Sign in first.`)).toBeVisible();
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    // The request survived the trip to the issuer.
    await expect(page.getByRole('heading', { name: 'Connection request' })).toBeVisible(signingIn);
    await expect(page.locator('.origin')).toHaveText(APP);
    await page.getByRole('button', { name: 'Approve' }).click();
    expect((await answerAt(page, store)).ok).toBe(true);
    expect(world.recoverRequests).toHaveLength(1);
    expect(world.sponsorRequests).toHaveLength(1);
  });

  test('if the relayer refuses, the user sees why and stays on the request', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await requestFrom(page, APP);
    world.sponsorError = 'SPONSOR_CAP';
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByRole('alert')).toContainText('Kamui has paid for as many transactions as it can for now');
    await expect(page.getByRole('button', { name: 'Approve' })).toBeEnabled();
    expect(page.url()).toBe(`${KEYCHAIN}/connect`);
    // A refusal before anything was sent: approving again simply sends.
    await page.getByRole('button', { name: 'Approve' }).click();
    expect((await answerAt(page, store)).ok).toBe(true);
    expect(world.sponsorRequests).toHaveLength(1);
  });

  test('after an uncertain answer from the relayer, approving again asks the account first and does not send the session twice', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await requestFrom(page, APP);
    // The relayer sent the transaction but its answer was lost: the service says it cannot tell.
    world.sponsorUncertain = 'applied';
    await page.getByRole('button', { name: 'Approve' }).click();
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('did not confirm that the session was sent, so it may or may not have gone through');
    await expect(alert).toContainText('press Approve again: Kamui first checks whether it went through, and never sends it twice');
    await alert.getByText('Details').click();
    await expect(alert.locator('code')).toHaveText('sponsor: WALLET_SUBMISSION_UNCERTAIN');
    await expect(page.getByRole('button', { name: 'Approve' })).toBeEnabled();

    await page.getByRole('button', { name: 'Approve' }).click();
    const answer = await answerAt(page, store);
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(answer.connection.account).toBe(ACCOUNT);
    // The first attempt had landed, which the account's used nonce told: nothing went out again.
    expect(world.sponsorRequests).toHaveLength(1);
    expect(world.sessions.size).toBe(1);
  });

  test('a receipt from a node that is behind is read again, not reported as unconfirmed', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await requestFrom(page, APP);
    // The status says accepted, and the next reads of the receipt still say PRE_CONFIRMED.
    world.laggingReceipts = 3;
    await page.getByRole('button', { name: 'Approve' }).click();
    expect((await answerAt(page, store)).ok).toBe(true);
    expect(world.laggingReceipts).toBe(0);
    expect(world.sponsorRequests).toHaveLength(1);
  });

  test('a receipt that never shows acceptance is reported as unconfirmed, and approving again sends nothing new', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await requestFrom(page, APP);
    world.laggingReceipts = Infinity;
    await page.getByRole('button', { name: 'Approve' }).click();
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Starknet has not confirmed the session yet, so it may or may not have gone through');
    await alert.getByText('Details').click();
    await expect(alert.locator('code')).toHaveText('The receipt does not yet show a successful accepted transaction.');

    world.laggingReceipts = 0;
    await page.getByRole('button', { name: 'Approve' }).click();
    expect((await answerAt(page, store)).ok).toBe(true);
    expect(world.sponsorRequests).toHaveLength(1);
  });

  test('when the uncertain attempt did not land, approving again sends the same signed call, which the account can take only once', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await requestFrom(page, APP);
    world.sponsorUncertain = 'dropped';
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByRole('alert')).toContainText('may or may not have gone through');

    await page.getByRole('button', { name: 'Approve' }).click();
    expect((await answerAt(page, store)).ok).toBe(true);
    // Sent twice, signed once: the same nonce and signature, so the chain can only take one.
    expect(world.sponsorRequests).toHaveLength(2);
    const [first, second] = world.sponsorRequests;
    expect(second!.nonce).toBe(first!.nonce);
    expect(second!.signature).toEqual(first!.signature);
    expect(world.sessions.size).toBe(1);
  });

  test('a second press while the first copy is still on its way is told it may have gone through, not refused', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await requestFrom(page, APP);
    // The relayer took it but the network has not: the nonce is spoken for, not yet used.
    world.sponsorUncertain = 'pending';
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByRole('alert')).toContainText('may or may not have gone through');

    // The second copy is refused at preflight for the nonce the first one holds: that is no refusal of the first.
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect.poll(() => world.sponsorRequests.length).toBe(2);
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('did not confirm that the session was sent, so it may or may not have gone through');
    await alert.getByText('Details').click();
    await expect(alert.locator('code')).toContainText('duplicated nonce');
    await expect(page.getByRole('button', { name: 'Approve' })).toBeEnabled();

    // The first copy lands; the next press finds it and sends nothing.
    landPending(world);
    await page.getByRole('button', { name: 'Approve' }).click();
    expect((await answerAt(page, store)).ok).toBe(true);
    expect(world.sponsorRequests).toHaveLength(2);
    expect(world.sessions.size).toBe(1);
  });
});

test.describe('transaction requests', () => {
  /** An app on `from` asks the keychain to approve one transaction. */
  async function transactionFrom(page: Page, from: string, calls = [{ contractAddress: TOKEN, entrypoint: 'transfer', calldata: [GAME, ONE_AND_A_HALF, '0x0'] }]) {
    const store = memoryStore();
    const url = beginExecute({ keychainUrl: KEYCHAIN, redirectUri: `${APP}/`, appName: 'Example Game', calls }, store);
    await page.goto(`${from}/`);
    await page.evaluate((target) => location.assign(target), url);
    await page.waitForURL(`${KEYCHAIN}/execute`);
    return store;
  }

  async function transactionAnswer(page: Page, store: KeyValueStore) {
    await page.waitForURL(`${APP}/**`);
    try {
      return { ok: true as const, ...finishExecute(new URL(page.url()).hash, store)! };
    } catch (error) {
      return { ok: false as const, error: (error as Error).message };
    }
  }

  test('an approved transaction is sent as asked and its hash returned', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await transactionFrom(page, APP);

    await expect(page.getByRole('heading', { name: 'Transaction request' })).toBeVisible();
    await expect(page.locator('.origin')).toHaveText(APP);
    await expect(page.getByText('This uses your full authority')).toBeVisible();
    await expect(page.getByText('Sends 1.5 STRK out of your account.')).toBeVisible();
    await expect(page.getByText('1.5 STRK (1500000000000000000 in the smallest unit)')).toBeVisible();
    await expect(page.getByRole('cell', { name: TOKEN })).toBeVisible();
    await expect(page.getByRole('cell', { name: GAME })).toBeVisible();

    await page.getByRole('button', { name: 'Approve' }).click();
    const answer = await transactionAnswer(page, store);
    expect(answer).toEqual({ ok: true, transactionHash: '0xbbb' });

    expect(world.sponsorRequests).toHaveLength(1);
    const [call] = world.sponsorRequests[0]!.calls;
    expect(world.sponsorRequests[0]!.calls).toHaveLength(1);
    expect(BigInt(call!.to)).toBe(BigInt(TOKEN));
    expect(call!.selector).toBe(selectorOf('transfer'));
    expect(call!.data.map(BigInt)).toEqual([BigInt(GAME), 1_500_000_000_000_000_000n, 0n]);
  });

  test('where nobody pays for it, a transaction the site does not send itself is refused before approval', async ({ page, context }) => {
    const world = await setup(context);
    world.oneOffsPaid = false;
    await signIn(page);
    const store = await transactionFrom(page, APP);

    await expect(page.getByRole('alert').or(page.locator('.error'))).toContainText('This site has not been set up to have Kamui pay for its transactions.');
    await expect(page.getByText('Sends 1.5 STRK out of your account.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
    await page.locator('#view a, #view button').filter({ hasText: /back/i }).first().click();
    expect(await transactionAnswer(page, store)).toEqual({
      ok: false,
      error: "keychain: refused by the keychain: Kamui does not pay for this transaction, ask with send: 'app' and send it through your own sponsor route",
    });
    expect(world.sponsorRequests).toHaveLength(0);

    // The same transaction, sent by the site itself, is approved as usual.
    const own = memoryStore();
    const calls = [{ contractAddress: TOKEN, entrypoint: 'transfer', calldata: [GAME, ONE_AND_A_HALF, '0x0'] }];
    await page.goto(`${APP}/`);
    await page.evaluate((target) => location.assign(target), beginExecute({ keychainUrl: KEYCHAIN, redirectUri: `${APP}/`, calls, send: 'app' }, own));
    await page.waitForURL(`${KEYCHAIN}/execute`);
    await page.getByRole('button', { name: 'Approve' }).click();
    expect((await transactionAnswer(page, own)).ok).toBe(true);
  });

  test('with send: app, the signed transaction comes back unsent, and the same request gets the same call', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = memoryStore();
    const calls = [{ contractAddress: TOKEN, entrypoint: 'transfer', calldata: [GAME, ONE_AND_A_HALF, '0x0'] }];
    const url = beginExecute({ keychainUrl: KEYCHAIN, redirectUri: `${APP}/`, appName: 'Example Game', calls, send: 'app' }, store);
    const pending = store.getItem('kamui.pending.execute')!;
    const ask = async () => {
      await page.goto(`${APP}/`);
      await page.evaluate((target) => location.assign(target), url);
      await page.waitForURL(`${KEYCHAIN}/execute`);
    };

    await ask();
    await expect(page.getByText(`If you approve, Kamui signs this transaction and gives it back to ${APP}, which sends it and pays the network fee. It can go through once, exactly as shown, within 10 minutes.`)).toBeVisible();
    await page.getByRole('button', { name: 'Approve' }).click();
    const first = await transactionAnswer(page, store);
    expect(first.ok).toBe(true);
    if (!first.ok || !first.call) throw new Error('expected a handed-back call');
    expect(BigInt(first.account)).toBe(BigInt(ACCOUNT));
    const calldata = first.call.calldata as string[];
    expect(first.call.entrypoint).toBe('execute_from_outside_v2');
    // One call, the transfer as shown, signed by an owner; nothing went to Kamui's relayer.
    expect(BigInt(calldata[4]!)).toBe(1n);
    expect(BigInt(calldata[5]!)).toBe(BigInt(TOKEN));
    expect(BigInt(calldata[6]!)).toBe(selectorOf('transfer'));
    expect(world.sponsorRequests).toHaveLength(0);

    // The same request again, before the site sends it: the same signed call, the same nonce.
    store.setItem('kamui.pending.execute', pending);
    await ask();
    await page.getByRole('button', { name: 'Approve' }).click();
    const again = await transactionAnswer(page, store);
    expect(again).toEqual(first);
    expect(world.sponsorRequests).toHaveLength(0);
    // The site sends it, and it lands: the same request again has nothing left to hand back.
    world.usedNonces.add(`0x${BigInt(calldata[1]!).toString(16)}`);
    store.setItem('kamui.pending.execute', pending);
    await ask();
    await page.getByRole('button', { name: 'Approve' }).click();
    expect(await transactionAnswer(page, store)).toEqual({ ok: false, error: 'keychain: the approved transaction already went through' });
    expect(world.sponsorRequests).toHaveLength(0);
  });

  test('a transaction handed back to the site is not reported to it later as lost', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = memoryStore();
    const calls = [{ contractAddress: TOKEN, entrypoint: 'transfer', calldata: [GAME, ONE_AND_A_HALF, '0x0'] }];
    await page.goto(`${APP}/`);
    await page.evaluate((target) => location.assign(target), beginExecute({ keychainUrl: KEYCHAIN, redirectUri: `${APP}/`, calls, send: 'app' }, store));
    await page.waitForURL(`${KEYCHAIN}/execute`);
    await page.getByRole('button', { name: 'Approve' }).click();
    const handed = await transactionAnswer(page, store);
    if (!handed.ok || !handed.call) throw new Error('expected a handed-back call');

    // The site has not sent it yet: its next request is warned that it may still go through.
    await transactionFrom(page, APP);
    await expect(page.getByText('was signed and given back to the site, which may still send it until')).toBeVisible();
    await expect(page.getByText("may never have received Kamui's answer")).toHaveCount(0);

    // The site sent it and it landed: the site had its answer, so nothing more is said.
    world.usedNonces.add(`0x${BigInt((handed.call.calldata as string[])[1]!).toString(16)}`);
    await transactionFrom(page, APP);
    await expect(page.getByRole('heading', { name: 'Transaction request' })).toBeVisible();
    await expect(page.getByText('was signed and given back to the site')).toHaveCount(0);
    await expect(page.getByText("may never have received Kamui's answer")).toHaveCount(0);
  });

  test('with send: app, a session approval comes back unsent, and the session counts once the site has sent it', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await requestFrom(page, APP, { send: 'app' });
    await expect(page.getByText(`If you approve, Kamui signs this approval and gives it back to ${APP}, which sends it and pays the network fee.`)).toBeVisible();
    await page.getByRole('button', { name: 'Approve' }).click();
    await page.waitForURL(`${APP}/**`);
    const answered = finishConnectApproval(new URL(page.url()).hash, store)!;
    if (!answered.call) throw new Error('expected a handed-back approval');
    const signed = parseOutsideExecution(answered.call.calldata as string[]);
    expect(approvedSession({ account: ACCOUNT, calls: signed.calls })).toMatchObject({
      publicKey: answered.connection.session.publicKey,
      scope: [{ contractAddress: GAME }],
    });
    // Nothing went to Kamui's relayer, and the account has no session yet.
    expect(world.sponsorRequests).toHaveLength(0);
    expect(world.sessions.size).toBe(0);

    // The site's next request is told that the first may still go through.
    await requestFrom(page, APP);
    await expect(page.getByText('Your earlier session approval for this site')).toContainText('was signed and given back to the site, which may still send it until');

    // It lands: the account page lists the session under the site it was approved for.
    world.usedNonces.add(`0x${BigInt(signed.nonce).toString(16)}`);
    const { publicKey, validUntil, maxCalls } = answered.connection.session;
    world.sessions.set(`0x${BigInt(publicKey).toString(16)}`, { validUntil: BigInt(validUntil), maxCalls: BigInt(maxCalls), maxFee: 0n, scope: [{ to: BigInt(GAME), selector: selectorOf('move') }], policies: new Map() });
    await page.goto(`${KEYCHAIN}/`);
    await expect(page.getByText(APP).first()).toBeVisible();
  });

  test('an allowance is described as letting someone else spend', async ({ page, context }) => {
    await setup(context);
    await signIn(page);
    await transactionFrom(page, APP, [{ contractAddress: TOKEN, entrypoint: 'approve', calldata: [GAME, ONE_AND_A_HALF, '0x0'] }]);
    await expect(page.getByText('Lets another address spend up to 1.5 STRK from your account.')).toBeVisible();
  });

  test('an unlimited allowance is called unlimited', async ({ page, context }) => {
    await setup(context);
    await signIn(page);
    const max = '0xffffffffffffffffffffffffffffffff';
    await transactionFrom(page, APP, [{ contractAddress: TOKEN, entrypoint: 'approve', calldata: [GAME, max, max] }]);
    await expect(page.getByText('Lets another address spend up to an unlimited amount of STRK from your account.')).toBeVisible();
  });

  test('a token is shown by the name and decimals its contract gives, with its address', async ({ page, context }) => {
    const world = await setup(context);
    world.tokens.set(BigInt(OTHER_TOKEN), { symbol: 'GOLD', decimals: 6 });
    await signIn(page);
    await transactionFrom(page, APP, [{ contractAddress: OTHER_TOKEN, entrypoint: 'transfer', calldata: [GAME, '0x2625a0', '0x0'] }]);
    await expect(page.getByText('Sends 2.5 GOLD out of your account.')).toBeVisible();
    await expect(page.getByRole('cell', { name: OTHER_TOKEN })).toBeVisible();
    // Kamui keeps no token list, so there is nothing to warn about for a contract that answers like a token.
    await expect(page.getByText('could not identify')).toHaveCount(0);
  });

  test('a contract that is not a token gets raw amounts and a caution', async ({ page, context }) => {
    await setup(context);
    await signIn(page);
    await transactionFrom(page, APP, [{ contractAddress: OTHER_TOKEN, entrypoint: 'transfer', calldata: [GAME, '0x64', '0x0'] }]);
    await expect(page.getByText('Sends 100 units of an unidentified token out of your account.')).toBeVisible();
    await expect(page.getByText('Kamui could not identify this token')).toBeVisible();
  });

  test('an unrecognised call is shown with its raw arguments, and several calls are all shown', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await transactionFrom(page, APP, [
      { contractAddress: GAME, entrypoint: 'move', calldata: ['0x7', '0x9'] },
      { contractAddress: GAME, entrypoint: 'end_turn', calldata: [] },
    ]);
    await expect(page.getByRole('heading', { name: 'Call 1 of 2' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Call 2 of 2' })).toBeVisible();
    await expect(page.getByRole('cell', { name: '0x7, 0x9' })).toBeVisible();
    await expect(page.getByRole('cell', { name: 'end_turn' })).toBeVisible();
    await readToTheEnd(page);
    await page.getByRole('button', { name: 'Approve' }).click();
    expect((await transactionAnswer(page, store)).ok).toBe(true);
    expect(world.sponsorRequests[0]!.endpoint).toBe('/api/sponsor');
    expect(world.sponsorRequests[0]!.calls.map((call) => call.selector)).toEqual([selectorOf('move'), selectorOf('end_turn')]);
  });

  test('a transaction that landed while the relayer\'s answer was lost is not sent twice, and the site is told it was sent', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await transactionFrom(page, APP, [{ contractAddress: GAME, entrypoint: 'move', calldata: ['0x1'] }]);
    world.sponsorUncertain = 'applied';
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByRole('alert')).toContainText('did not confirm that the transaction was sent');

    await page.getByRole('button', { name: 'Approve' }).click();
    // It had gone through, but the service never gave its hash: the site is sent back without one.
    await expect(page.getByRole('heading', { name: 'Transaction sent' })).toBeVisible();
    await expect(page.getByText(`Kamui cannot pass it to ${APP}`)).toBeVisible();
    await page.getByRole('link', { name: /^Back to / }).click();
    expect(await transactionAnswer(page, store)).toEqual({ ok: false, error: 'keychain: the transaction was sent but the keychain could not get its hash' });
    expect(world.sponsorRequests).toHaveLength(1);
  });

  test('a lost relayer answer survives reload without sending a second transaction', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await transactionFrom(page, APP, [{ contractAddress: GAME, entrypoint: 'move', calldata: ['0x1'] }]);
    world.sponsorUncertain = 'applied';
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByRole('alert')).toContainText('may or may not have gone through');
    await page.reload();
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByRole('heading', { name: 'Transaction sent' })).toBeVisible();
    await page.getByRole('link', { name: /^Back to / }).click();
    expect((await transactionAnswer(page, store)).ok).toBe(false);
    expect(world.sponsorRequests).toHaveLength(1);
  });

  test('denying after an uncertain answer tells the site the transaction may still go through', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await transactionFrom(page, APP, [{ contractAddress: GAME, entrypoint: 'move', calldata: ['0x1'] }]);
    world.sponsorUncertain = 'dropped';
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByRole('alert')).toContainText('may or may not have gone through');
    await page.getByRole('button', { name: 'Deny' }).click();
    expect(await transactionAnswer(page, store)).toEqual({ ok: false, error: 'keychain: denied by the user, but the request may still go through' });
  });

  test('denying after a lost answer for a transaction that landed tells the site it was sent', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await transactionFrom(page, APP, [{ contractAddress: GAME, entrypoint: 'move', calldata: ['0x1'] }]);
    world.sponsorUncertain = 'applied';
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByRole('alert')).toContainText('may or may not have gone through');
    await page.getByRole('button', { name: 'Deny' }).click();
    expect(await transactionAnswer(page, store)).toEqual({ ok: false, error: 'keychain: denied by the user, but the request had already been sent' });
    expect(world.sponsorRequests).toHaveLength(1);
  });

  test('denying in another tab preserves an approval already with the relayer', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await transactionFrom(page, APP, [{ contractAddress: GAME, entrypoint: 'move', calldata: ['0x1'] }]);
    const opened = context.waitForEvent('page');
    await page.evaluate(() => window.open('/execute', '_blank'));
    const twin = await opened;
    await expect(twin.getByRole('heading', { name: 'Transaction request' })).toBeVisible();

    // Long enough for the other tab to be answered and denied first, on a slow runner too.
    world.sponsorDelayMs = 5000;
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect.poll(() => world.sponsorRequests.length).toBe(1);
    await twin.route('**/api/sponsor', (route) => route.fulfill({
      status: 400,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'REVERTED: Kamui: duplicated nonce' }),
    }));
    await twin.getByRole('button', { name: 'Approve' }).click();
    await expect(twin.getByRole('alert')).toContainText('may or may not have gone through');
    await twin.getByRole('button', { name: 'Deny' }).click();
    expect(await transactionAnswer(twin, store)).toEqual({ ok: false, error: 'keychain: denied by the user, but the request may still go through' });
    await expect.poll(() => world.usedNonces.size, { timeout: 10_000 }).toBe(1);
    expect(world.sponsorRequests).toHaveLength(1);
  });

  test('denying after a definite relayer refusal reports a plain denial', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await transactionFrom(page, APP);
    world.sponsorError = 'SPONSOR_CAP';
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByRole('alert')).toContainText('Kamui has paid for as many transactions');
    await page.getByRole('button', { name: 'Deny' }).click();
    expect(await transactionAnswer(page, store)).toEqual({ ok: false, error: 'keychain: denied by the user' });
  });

  test('a denied transaction tells the app and sends nothing', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await transactionFrom(page, APP);
    await page.getByRole('button', { name: 'Deny' }).click();
    expect(await transactionAnswer(page, store)).toEqual({ ok: false, error: 'keychain: denied by the user' });
    expect(world.sponsorRequests).toHaveLength(0);
  });

  test('denying in another tab prevents a later approval of the same request', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await transactionFrom(page, APP);
    const opened = context.waitForEvent('page');
    await page.evaluate(() => window.open('/execute', '_blank'));
    const twin = await opened;
    await expect(twin.getByRole('heading', { name: 'Transaction request' })).toBeVisible();

    await twin.getByRole('button', { name: 'Deny' }).click();
    expect(await transactionAnswer(twin, store)).toEqual({ ok: false, error: 'keychain: denied by the user' });
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByRole('alert')).toContainText('already denied');
    expect(world.sponsorRequests).toHaveLength(0);
  });

  test('a site cannot ask for a new device key, or any call to the account itself', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await transactionFrom(page, APP, [{ contractAddress: ACCOUNT, entrypoint: 'add_owner', calldata: ['0x666', '0x2', '0x1', '0x2'] }]);
    await expect(page.getByText('Kamui will not approve this request')).toBeVisible();
    await expect(page.getByText("'add_owner' targets your account itself")).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
    await page.getByRole('link', { name: /^Back to / }).click();
    expect((await transactionAnswer(page, store)).ok).toBe(false);
    expect(world.sponsorRequests).toHaveLength(0);
    expect(world.owners).toHaveLength(1);
  });

  test('one bad call among good ones refuses the whole request', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    await transactionFrom(page, APP, [
      { contractAddress: GAME, entrypoint: 'move', calldata: [] },
      { contractAddress: ACCOUNT, entrypoint: 'remove_owner', calldata: ['0x1'] },
    ]);
    await expect(page.getByText('Kamui will not approve this request')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
    expect(world.sponsorRequests).toHaveLength(0);
  });

  test('a transaction request from another site in the app\'s name is refused', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    await transactionFrom(page, OTHER_SITE);
    await expect(page.getByRole('alert')).toContainText('This request was not sent by the site it names');
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
    expect(page.url()).toBe(`${KEYCHAIN}/execute`);
    expect(world.sponsorRequests).toHaveLength(0);
  });

  test('a transaction request before any sign-in goes through sign-in, then to approval', async ({ page, context }) => {
    const world = await setup(context);
    const store = await transactionFrom(page, APP);
    await expect(page.getByText(`${APP} asks you to approve a transaction. Sign in first.`)).toBeVisible();
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('heading', { name: 'Transaction request' })).toBeVisible(signingIn);
    await page.getByRole('button', { name: 'Approve' }).click();
    expect((await transactionAnswer(page, store)).ok).toBe(true);
    expect(world.sponsorRequests).toHaveLength(1);
  });
});

test.describe('the account page', () => {
  test('removing another device key sends remove_owner and updates the list', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const other = '0x5f513650a95ebc650404cfb1da39de4eba808aab4273f0c9a0d6d3bb09d3966';
    world.owners.unshift(other);
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible();
    // Only the other key can be removed from here.
    await unfold(page, 'Owners');
    await expect(page.getByRole('button', { name: 'Remove' })).toHaveCount(1);

    await page.getByRole('button', { name: 'Remove' }).click();
    await answer(page, true);
    await expect(page.getByRole('heading', { name: 'Owners (1 of 5)' })).toBeVisible();

    expect(world.sponsorRequests).toHaveLength(1);
    const [call] = world.sponsorRequests[0]!.calls;
    expect(call!.selector).toBe(selectorOf('remove_owner'));
    expect(BigInt(call!.data[0]!)).toBe(BigInt(other));
    expect(world.owners).toHaveLength(1);
  });

  test('declining the confirmation removes nothing', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    world.owners.unshift('0x123');
    await page.goto('/');
    await unfold(page, 'Owners');
    await page.getByRole('button', { name: 'Remove' }).click();
    await answer(page, false);
    await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible();
    expect(world.sponsorRequests).toHaveLength(0);
    // The page is still usable.
    await expect(page.getByRole('button', { name: 'Remove' })).toBeEnabled();
  });

  test('the recovery file downloads, belongs to this login, and holds no user id', async ({ page, context }) => {
    await setup(context);
    await signIn(page);
    // A fresh account: the checklist has nothing done, and the file row points at the section below.
    await expect(page.getByRole('heading', { name: 'Protect this account', exact: true })).toBeVisible();
    await expect(page.getByText('0 of 3 done.')).toBeVisible();
    const fileRow = page.getByRole('listitem').filter({ hasText: 'Download the recovery file' });
    await expect(fileRow.getByRole('link', { name: 'Download recovery file' })).toHaveAttribute('href', '#recovery-file-section');
    await expect(page.getByRole('listitem').filter({ hasText: 'Add a passkey' }).getByRole('link')).toHaveAttribute('href', '#add-passkey');
    await expect(page.getByRole('listitem').filter({ hasText: 'Name a guardian' }).getByRole('link')).toHaveAttribute('href', '#guardians');
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download recovery file' }).click()]);
    expect(download.suggestedFilename()).toBe('kamui-recovery.json');
    const text = await readFile((await download.path())!, 'utf8');
    const file = parsePepperFile(text);
    expect(file.account).toBe(ACCOUNT);
    expect(BigInt(file.pepper)).toBe(BigInt(PEPPER));
    expect(pepperFileMatchesLogin(file, CLAIMS, CHAIN_ID)).toBe(true);
    expect(text).not.toContain(CLAIMS.sub);
    // The page is still usable after the download.
    await unfold(page, 'Sign out');
    await expect(page.getByRole('button', { name: 'Sign out' })).toBeEnabled();
    // The checklist waits for the user's confirmation and remembers it on this device.
    await expect(page.getByText('0 of 3 done.')).toBeVisible();
    await page.getByRole('button', { name: 'I saved a copy outside the browser' }).click();
    await expect(page.getByText('1 of 3 done.')).toBeVisible();
    const saved = page.getByRole('listitem').filter({ hasText: 'Recovery file marked as saved on' });
    await expect(saved).toBeVisible();
    await page.goto('/');
    await expect(saved).toBeVisible();
    await expect(page.getByText('1 of 3 done.')).toBeVisible();
  });

  test.describe('with downloads disabled', () => {
    test.use({ acceptDownloads: false });

    test('a discarded download keeps the recovery file step incomplete after reload', async ({ context, page }) => {
      await setup(context);
      await signIn(page);
      const downloadButton = page.getByRole('button', { name: 'Download recovery file' });
      const [download] = await Promise.all([page.waitForEvent('download'), downloadButton.click()]);
      await expect(download.path()).rejects.toThrow('acceptDownloads');
      await expect(downloadButton).toBeEnabled();
      await expect(page.getByText('0 of 3 done.')).toBeVisible();
      await page.reload();
      await expect(page.getByText('0 of 3 done.')).toBeVisible();
    });
  });

  test('an old tab cannot confirm a recovery file for a later login to the same account', async ({ context, page }) => {
    await setup(context);
    await signIn(page);
    const oldTab = await context.newPage();
    await oldTab.goto('/');
    const oldConfirmation = oldTab.getByRole('button', { name: 'I saved a copy outside the browser' });
    await expect(oldConfirmation).toBeVisible();

    await unfold(page, 'Sign out');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await answer(page, true);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await signIn(page);
    await expect(page.getByText('0 of 3 done.')).toBeVisible();

    await oldConfirmation.click();
    await expect(oldTab.getByText('The account changed in another tab.')).toBeVisible();
    await expect(oldTab.getByText('0 of 3 done.')).toBeVisible();
    await page.reload();
    await expect(page.getByText('0 of 3 done.')).toBeVisible();

    await page.getByRole('button', { name: 'I saved a copy outside the browser' }).click();
    await expect(page.getByText('1 of 3 done.')).toBeVisible();
  });
});

test.describe('sessions', () => {
  const SESSION_KEY = '0x5f513650a95ebc650404cfb1da39de4eba808aab4273f0c9a0d6d3bb09d3966';
  const felt = (value: string) => `0x${BigInt(value).toString(16)}`;
  const later = () => Math.floor(Date.now() / 1000) + 3600;

  /** Puts a session on the fake account, as if it had been approved earlier. */
  function sessionOnChain(world: World, publicKey: string, scope = [{ to: GAME, entrypoint: 'move' }], validUntil = later()) {
    world.sessions.set(felt(publicKey), {
      validUntil: BigInt(validUntil),
      maxCalls: 20n,
      maxFee: 0n,
      scope: scope.map((call) => ({ to: BigInt(call.to), selector: selectorOf(call.entrypoint) })),
      policies: new Map(),
    });
  }

  /** Puts a record in the fake registry, whatever it says. */
  function recorded(world: World, publicKey: string, over: Record<string, unknown> = {}) {
    world.registry.set(felt(publicKey), {
      publicKey,
      origin: APP,
      appName: 'Example Game',
      validUntil: later(),
      maxCalls: 20,
      maxFeePerTx: '0x0',
      calls: [{ to: GAME, entrypoint: 'move' }],
      limits: [],
      createdAt: Math.floor(Date.now() / 1000) - 60,
      ...over,
    });
  }

  const requestsOf = (world: World, action: string) => world.registryRequests.filter((request) => request.action === action);

  /** Connects from APP and comes back to the keychain's account page. */
  async function connectAndReturn(page: Page, options: Partial<ConnectOptions> = {}) {
    const store = await requestFrom(page, APP, options);
    await page.getByRole('button', { name: 'Approve' }).click();
    const answer = await answerAt(page, store);
    if (!answer.ok) throw new Error(answer.error);
    await page.goto(`${KEYCHAIN}/`);
    return answer.connection.session.publicKey;
  }

  test('the sign-up pass of a site goes with the new account and its sign-in, not with the approval or a later sign-in', async ({ page, context }) => {
    await setup(context);
    const passes: [string, unknown][] = [];
    page.on('request', (request) => {
      const { pathname } = new URL(request.url());
      if (request.method() === 'POST' && pathname.startsWith('/api/')) passes.push([pathname, request.postDataJSON()?.pass]);
    });
    const pass = `kamui_pass_${'a'.repeat(43)}`;
    const store = await requestFrom(page, APP, { pass });
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await page.getByRole('button', { name: 'Approve' }).click(signingIn);
    expect((await answerAt(page, store)).ok).toBe(true);
    expect(passes).toContainEqual(['/api/deploy/authenticated', pass]);
    expect(passes).toContainEqual(['/api/relay', pass]);
    expect(passes.filter(([path, value]) => value !== undefined && !['/api/deploy/authenticated', '/api/relay'].includes(path))).toEqual([]);

    // Signing in again with no request from a site: the pass is gone with the request it came in.
    await page.goto(`${KEYCHAIN}/`);
    await unfold(page, 'Sign out');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await answer(page, true);
    passes.length = 0;
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('heading', { name: /^Sessions/ })).toBeVisible(signingIn);
    expect(passes.filter(([path]) => path === '/api/relay')).toEqual([['/api/relay', undefined]]);
  });

  test('an approved session is recorded, and listed with what the account says it may do', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    await expect(page.getByRole('heading', { name: 'Sessions (0)' })).toBeVisible();
    await unfold(page, 'Sessions');
    await expect(page.getByText('No site has a session on your account.')).toBeVisible();

    const publicKey = await connectAndReturn(page, {
      calls: [{ to: GAME, entrypoint: 'move' }, { to: TOKEN, entrypoint: 'transfer' }],
      limits: [{ token: TOKEN, maxPerCall: 10n ** 18n, maxPerWindow: 15n * 10n ** 17n, windowSeconds: 3600 }],
    });

    // The registry got one record, signed by the device key (the fake checks the signature),
    // naming the site the session was approved for.
    const puts = requestsOf(world, 'put');
    expect(puts).toHaveLength(1);
    expect(BigInt(puts[0]!.body.account)).toBe(BigInt(ACCOUNT));
    expect(puts[0]!.body.signature).toHaveLength(2);
    expect(puts[0]!.body.session).toMatchObject({
      publicKey,
      origin: APP,
      appName: 'Example Game',
      maxCalls: 20,
      maxFeePerTx: '0x0',
      calls: [{ to: GAME, entrypoint: 'move' }, { to: TOKEN, entrypoint: 'transfer' }],
      limits: [{ token: TOKEN, maxPerCall: '0xde0b6b3a7640000', maxPerWindow: '0x14d1120d7b160000', windowSeconds: 3600 }],
    });
    expect(world.registry.size).toBe(1);

    await expect(page.getByRole('heading', { name: 'Sessions (1)' })).toBeVisible();
    const session = page.locator('.session');
    await expect(session).toHaveCount(1);
    await expect(session.locator('.origin')).toHaveText(APP);
    await unfold(page, 'Sessions');
    await expect(session.getByText('It called itself "Example Game".')).toBeVisible();
    await expect(session.getByRole('cell', { name: 'move', exact: true })).toBeVisible();
    await expect(session.getByRole('cell', { name: 'transfer', exact: true })).toBeVisible();
    await expect(session.getByText('at most 20, all paid by Kamui')).toBeVisible();
    await expect(session.getByText('none: every transaction is paid by Kamui')).toBeVisible();
    await expect(session.getByRole('cell', { name: '1 STRK', exact: true })).toBeVisible();
    await expect(session.getByText('1.5 STRK every hour')).toBeVisible();
    await expect(session.getByRole('button', { name: 'Revoke' })).toBeVisible();
    // Nothing waits on this device once the registry has the record.
    expect(await vaultKeys(page)).not.toContain('unrecorded-sessions');
  });

  test('revoking a session sends exactly that revocation and removes its record', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const first = await connectAndReturn(page);
    const second = await connectAndReturn(page, { appName: 'Second' });
    await expect(page.getByRole('heading', { name: 'Sessions (2)' })).toBeVisible();
    world.sponsorRequests.length = 0;

    await unfold(page, 'Sessions');
    await page.locator('.session').filter({ hasText: 'It called itself "Second".' }).getByRole('button', { name: 'Revoke' }).click();
    await answer(page, true);
    await expect(page.getByRole('heading', { name: 'Sessions (1)' })).toBeVisible();
    await expect(page.getByText('It called itself "Example Game".')).toBeVisible();

    // One sponsored transaction, with one call: the account revoking that session key.
    expect(world.sponsorRequests).toHaveLength(1);
    expect(BigInt(world.sponsorRequests[0]!.account)).toBe(BigInt(ACCOUNT));
    expect(world.sponsorRequests[0]!.calls).toHaveLength(1);
    const [call] = world.sponsorRequests[0]!.calls;
    expect(BigInt(call!.to)).toBe(BigInt(ACCOUNT));
    expect(call!.selector).toBe(selectorOf('revoke_session_key'));
    expect(call!.data.map(BigInt)).toEqual([BigInt(second)]);

    // The other session is untouched, on chain and in the registry.
    expect([...world.sessions.keys()]).toEqual([felt(first)]);
    expect([...world.registry.keys()]).toEqual([felt(first)]);
    const removes = requestsOf(world, 'remove');
    expect(removes).toHaveLength(1);
    expect(BigInt(removes[0]!.body.publicKey)).toBe(BigInt(second));
  });

  test('if the relayer refuses a revocation, the session stays listed and recorded', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    await connectAndReturn(page);
    world.sponsorError = 'SPONSOR_CAP';
    await unfold(page, 'Sessions');
    await page.getByRole('button', { name: 'Revoke', exact: true }).click();
    await answer(page, true);
    await expect(page.getByRole('alert')).toContainText('Kamui has paid for as many transactions as it can for now');
    await expect(page.getByRole('button', { name: 'Revoke', exact: true })).toBeEnabled();
    expect(world.sessions.size).toBe(1);
    expect(world.registry.size).toBe(1);
  });

  test('a registry that is down does not keep the user from the app, and the session is not lost', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    world.registryDown = true;
    // The approval still succeeds and the user is back at the app.
    await connectAndReturn(page);
    expect(world.sessions.size).toBe(1);
    expect(world.registry.size).toBe(0);

    // The account page says the list could not be loaded, and shows the session from this
    // device's own storage.
    await expect(page.getByText('Kamui could not load its list of your sessions')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Sessions (1)' })).toBeVisible();
    await expect(page.locator('.session .origin')).toHaveText(APP);
    expect(await vaultKeys(page)).toContain('unrecorded-sessions');

    // Once the registry answers again, the next visit records the session.
    world.registryDown = false;
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Sessions (1)' })).toBeVisible();
    await expect(page.getByText('Kamui could not load its list of your sessions')).toHaveCount(0);
    await expect.poll(() => world.registry.size).toBe(1);
    await expect.poll(() => vaultKeys(page)).not.toContain('unrecorded-sessions');
    expect([...world.registry.values()][0]).toMatchObject({ origin: APP, appName: 'Example Game' });
  });

  test('a full registry does not keep the user from the app, and the page says the list is full', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    world.registryFull = true;
    await connectAndReturn(page);
    expect(world.registry.size).toBe(0);
    await expect(page.getByRole('heading', { name: 'Sessions (1)' })).toBeVisible();
    await expect(page.locator('.session .origin')).toHaveText(APP);
    await expect(page.getByText("Kamui's list of your sessions is full.")).toBeVisible();
    await expect(page.getByText('Kamui could not load its list of your sessions')).toHaveCount(0);

    // With room again, the next visit records it and the notice is gone.
    world.registryFull = false;
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Sessions (1)' })).toBeVisible();
    await expect.poll(() => world.registry.size).toBe(1);
    await expect(page.getByText("Kamui's list of your sessions is full.")).toHaveCount(0);
  });

  test('records are matched to the account by value, whatever the formatting of their keys', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    sessionOnChain(world, SESSION_KEY);
    // Upper case and leading zeros where the account answers lower case and none.
    recorded(world, SESSION_KEY, { publicKey: `0x0${SESSION_KEY.slice(2).toUpperCase()}`, calls: [{ to: `0x0${GAME.slice(2).toUpperCase()}`, entrypoint: 'move' }] });
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Sessions (1)' })).toBeVisible();
    await unfold(page, 'Sessions');
    await expect(page.locator('.session').getByRole('cell', { name: 'move', exact: true })).toBeVisible();
    world.sponsorRequests.length = 0;
    await page.getByRole('button', { name: 'Revoke', exact: true }).click();
    await answer(page, true);
    await expect(page.getByRole('heading', { name: 'Sessions (0)' })).toBeVisible();
    expect(world.sponsorRequests[0]!.calls[0]!.data.map(BigInt)).toEqual([BigInt(SESSION_KEY)]);
    expect(world.registry.size).toBe(0);
  });

  test('a session approved while the registry was down can be revoked while it is still down', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    world.registryDown = true;
    await connectAndReturn(page);
    await page.getByRole('button', { name: 'Revoke', exact: true }).click();
    await answer(page, true);
    await expect(page.getByRole('heading', { name: 'Sessions (0)' })).toBeVisible();
    expect(world.sessions.size).toBe(0);
    expect(await vaultKeys(page)).not.toContain('unrecorded-sessions');
  });

  test('"Revoke all sessions" works when the registry is down', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    sessionOnChain(world, SESSION_KEY);
    recorded(world, SESSION_KEY);
    world.registryDown = true;
    await page.goto('/');
    // The registry cannot say which sessions exist, so none is listed.
    await expect(page.getByRole('heading', { name: 'Sessions (0)' })).toBeVisible();
    await expect(page.getByText('Kamui could not load its list of your sessions')).toBeVisible();

    await page.getByRole('button', { name: 'Revoke all sessions' }).click();
    await expect(page.getByRole('alertdialog')).toHaveText(/^Revoke every session on your account\? Each site will have to ask you again\./);
    await answer(page, true);
    await expect.poll(() => world.sponsorRequests.length).toBe(1);
    await expect(page.getByRole('button', { name: 'Revoke all sessions' })).toBeEnabled();

    // One call to the account, with no arguments.
    expect(world.sponsorRequests[0]!.calls).toHaveLength(1);
    const [call] = world.sponsorRequests[0]!.calls;
    expect(BigInt(call!.to)).toBe(BigInt(ACCOUNT));
    expect(call!.selector).toBe(selectorOf('revoke_all_sessions'));
    expect(call!.data).toEqual([]);
    expect(world.sessions.size).toBe(0);
  });

  test('"Revoke all sessions" works with an empty registry, and removes the records of what it ended', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    // A session the registry never heard of.
    sessionOnChain(world, SESSION_KEY);
    await connectAndReturn(page);
    await expect(page.getByRole('heading', { name: 'Sessions (1)' })).toBeVisible();
    world.sponsorRequests.length = 0;

    await unfold(page, 'Sessions');
    await page.getByRole('button', { name: 'Revoke all sessions' }).click();
    await answer(page, true);
    await expect(page.getByRole('heading', { name: 'Sessions (0)' })).toBeVisible();
    expect(world.sponsorRequests).toHaveLength(1);
    expect(world.sponsorRequests[0]!.endpoint).toBe('/api/wallet/sponsor');
    expect(world.sponsorRequests[0]!.calls.map((call) => call.selector)).toEqual([selectorOf('revoke_all_sessions')]);
    expect(world.sessions.size).toBe(0);
    await expect.poll(() => world.registry.size).toBe(0);
  });

  test('declining the confirmation revokes nothing and leaves the page usable', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    await connectAndReturn(page);
    world.sponsorRequests.length = 0;
    await unfold(page, 'Sessions');
    await page.getByRole('button', { name: 'Revoke all sessions' }).click();
    await answer(page, false);
    await expect(page.getByRole('button', { name: 'Revoke all sessions' })).toBeEnabled();
    await expect(page.getByRole('heading', { name: 'Sessions (1)' })).toBeVisible();
    expect(world.sponsorRequests).toHaveLength(0);
    expect(world.sessions.size).toBe(1);
  });

  test('a recorded session that does not exist on the account is not shown, and its record is removed', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const expired = '0x777';
    sessionOnChain(world, SESSION_KEY);
    sessionOnChain(world, expired, undefined, Math.floor(Date.now() / 1000) - 10);
    recorded(world, SESSION_KEY);
    recorded(world, '0x666', { origin: 'https://never-approved.example', appName: 'Ghost' });
    recorded(world, expired, { origin: 'https://expired.example', appName: 'Expired' });
    await page.goto('/');

    await expect(page.getByRole('heading', { name: 'Sessions (1)' })).toBeVisible();
    await expect(page.locator('.session .origin')).toHaveText(APP);
    await expect(page.getByText('never-approved.example')).toHaveCount(0);
    await expect(page.getByText('expired.example')).toHaveCount(0);

    await expect.poll(() => [...world.registry.keys()]).toEqual([felt(SESSION_KEY)]);
    expect(requestsOf(world, 'remove').map((request) => BigInt(request.body.publicKey)).sort()).toEqual([0x666n, 0x777n]);
    // Looking at the list sends nothing to the chain.
    expect(world.sponsorRequests).toHaveLength(0);
  });

  test('markup in a recorded origin or app name is shown as text', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    sessionOnChain(world, SESSION_KEY);
    recorded(world, SESSION_KEY, {
      origin: '<img src=x onerror="window.pwned=1"><script>window.pwned=2</script>',
      appName: '<img src=x onerror="window.pwned=3"><b>Game</b>',
    });
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Sessions (1)' })).toBeVisible();
    await expect(page.locator('.session .origin')).toHaveText('<img src=x onerror="window.pwned=1"><script>window.pwned=2</script>');
    await unfold(page, 'Sessions');
    await expect(page.getByText('It called itself "<img src=x onerror="window.pwned=3"><b>Game</b>".')).toBeVisible();
    expect(await page.locator('#view img, #view b, #view script').count()).toBe(0);
    expect(await page.evaluate(() => (window as any).pwned)).toBeUndefined();
  });

  test('records the registry cannot have been given honestly are dropped', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    sessionOnChain(world, SESSION_KEY);
    sessionOnChain(world, '0x888');
    recorded(world, SESSION_KEY);
    recorded(world, '0x888', { calls: [{ to: GAME, entrypoint: '<img src=x onerror="window.pwned=1">' }] });
    world.registry.set('junk', 'not a session');
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Sessions (1)' })).toBeVisible();
    expect(await page.locator('#view img').count()).toBe(0);
  });

  test('what a session may do is read from the account, not from its record', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    // On chain: two permissions, a limit of 5 STRK per call, valid for an hour.
    sessionOnChain(world, SESSION_KEY, [{ to: GAME, entrypoint: 'move' }, { to: TOKEN, entrypoint: 'transfer' }]);
    world.sessions.get(felt(SESSION_KEY))!.policies.set(BigInt(TOKEN), { maxPerCall: 5n * 10n ** 18n, maxPerWindow: 50n * 10n ** 18n, windowSeconds: 7200n });
    // The record claims one harmless call, another call the account does not allow, a smaller
    // limit and other counts.
    recorded(world, SESSION_KEY, {
      maxCalls: 1,
      calls: [{ to: GAME, entrypoint: 'move' }, { to: GAME, entrypoint: 'end_turn' }],
      limits: [{ token: TOKEN, maxPerCall: '0x1', maxPerWindow: '0x1', windowSeconds: 60 }],
    });
    await page.goto('/');
    const session = page.locator('.session');
    await expect(session.getByRole('cell', { name: 'move', exact: true })).toBeVisible();
    await expect(session.getByRole('cell', { name: 'end_turn', exact: true })).toHaveCount(0);
    await expect(session.getByText('Your account holds 2 permissions for this session, and Kamui knows 1 of them.')).toBeVisible();
    await expect(session.getByText('at most 20, all paid by Kamui')).toBeVisible();
    await expect(session.getByRole('cell', { name: '5 STRK', exact: true })).toBeVisible();
    await expect(session.getByText('50 STRK every 2 hours')).toBeVisible();
  });

  test('a session that may spend a token with no limit is flagged', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    sessionOnChain(world, SESSION_KEY, [{ to: TOKEN, entrypoint: 'transfer' }]);
    recorded(world, SESSION_KEY, { calls: [{ to: TOKEN, entrypoint: 'transfer' }], limits: [{ token: TOKEN, maxPerCall: '0x1', maxPerWindow: '0x1', windowSeconds: 60 }] });
    await page.goto('/');
    await expect(page.locator('.session').getByText('This session can spend any amount of this token: STRK')).toBeVisible();
  });

  test('removing a device ends every session, and their records are removed', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    await connectAndReturn(page);
    world.owners.unshift('0x5f513650a95ebc650404cfb1da39de4eba808aab4273f0c9a0d6d3bb09d3966');
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Sessions (1)' })).toBeVisible();
    await unfold(page, 'Owners');
    await page.getByRole('button', { name: 'Remove' }).click();
    await answer(page, true);
    await expect(page.getByRole('heading', { name: 'Sessions (0)' })).toBeVisible();
    await expect.poll(() => world.registry.size).toBe(0);
  });

  /** A site on `from` asks to renew the session of `publicKey`, as `beginExtend` does. */
  async function renewalFrom(page: Page, from: string, publicKey: string, store = memoryStore(), privateKey = '0x1', calls = [{ to: GAME, entrypoint: 'move' }]) {
    const connection = { account: ACCOUNT, chainId: CHAIN_ID, classHash: CLASS_HASH, session: { privateKey, publicKey, validUntil: later(), maxCalls: 20 } };
    const url = beginExtend(
      connection,
      { keychainUrl: KEYCHAIN, redirectUri: `${from}/`, appName: 'Example Game', validUntil: later() + 3600, maxCalls: 500, calls },
      store,
    );
    await page.goto(`${from}/`);
    await page.evaluate((target) => location.assign(target), url);
    await page.waitForURL(`${KEYCHAIN}/connect`);
    return store;
  }

  test('an earlier registry acknowledgement cannot discard a renewal queued in another tab', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await requestFrom(page, APP);
    const put = `${KEYCHAIN}/api/registry/sessions`;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route(put, async (route) => {
      await held;
      await route.fallback();
    });
    const sending = page.waitForRequest(put);
    await page.getByRole('button', { name: 'Approve' }).click();
    const publicKey = (await sending).postDataJSON().session.publicKey;
    const other = await context.newPage();
    try {
      const renewal = await renewalFrom(other, APP, publicKey);
      await other.getByRole('button', { name: 'Approve' }).click();
      expect((await answerAt(other, renewal)).ok).toBe(true);
      // The new revision is durable, without waiting behind the first upload.
      expect(requestsOf(world, 'put')).toHaveLength(0);
    } finally {
      release();
    }
    expect((await answerAt(page, store)).ok).toBe(true);
    expect(world.registry.get(felt(publicKey))).toMatchObject({ maxCalls: 20 });
    await other.goto('/');
    await expect.poll(() => world.registry.get(felt(publicKey))).toMatchObject({ maxCalls: 500 });
    await expect.poll(() => vaultKeys(other)).not.toContain('unrecorded-sessions');
  });

  test('closing the uploading tab leaves its revision available for retry', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    await requestFrom(page, APP);
    const put = `${KEYCHAIN}/api/registry/sessions`;
    await page.route(put, () => { /* Keep the upload in flight until the page closes. */ });
    const sending = page.waitForRequest(put);
    await page.getByRole('button', { name: 'Approve' }).click();
    const publicKey = (await sending).postDataJSON().session.publicKey;
    await page.close();
    const other = await context.newPage();
    await other.goto('/');
    await expect.poll(() => world.registry.get(felt(publicKey))).toMatchObject({ maxCalls: 20 });
    await expect.poll(() => vaultKeys(other)).not.toContain('unrecorded-sessions');
  });

  test('without Web Locks the page can still list and forget pending sessions', async ({ page, context }) => {
    const world = await setup(context);
    await page.addInitScript(() => Object.defineProperty(navigator, 'locks', { value: undefined }));
    await signIn(page);
    world.registryDown = true;
    await connectAndReturn(page);
    await expect(page.getByRole('heading', { name: 'Sessions (1)' })).toBeVisible();
    expect(await vaultKeys(page)).toContain('unrecorded-sessions');
    await unfold(page, 'Sign out');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await answer(page, true);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    expect(await vaultKeys(page)).not.toContain('unrecorded-sessions');
  });

  test('pending sessions saved before revisions are retried after a reload', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    sessionOnChain(world, SESSION_KEY);
    recorded(world, SESSION_KEY);
    const { createdAt, ...session } = world.registry.get(felt(SESSION_KEY))!;
    world.registry.clear();
    await page.evaluate(async (legacy) => {
      function read<T>(request: IDBRequest<T>): Promise<T> {
        return new Promise((resolve, reject) => {
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
      }
      const db = await read(indexedDB.open('kamui-keychain'));
      try {
        const key = await read(db.transaction('vault').objectStore('vault').get('wrapping-key'));
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify([legacy])));
        await read(db.transaction('vault', 'readwrite').objectStore('vault').put({ iv, data }, 'unrecorded-sessions'));
      } finally {
        db.close();
      }
    }, session);
    await page.reload();
    await expect.poll(() => world.registry.get(felt(SESSION_KEY))).toMatchObject(session);
    await expect.poll(() => vaultKeys(page)).not.toContain('unrecorded-sessions');
  });

  test('a renewal keeps the session key, is shown as a renewal, and replaces the session and its record', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await requestFrom(page, APP);
    await expect(page.getByRole('heading', { name: 'Connection request' })).toBeVisible();
    await page.getByRole('button', { name: 'Approve' }).click();
    const first = await answerAt(page, store);
    if (!first.ok) throw new Error(first.error);
    const { publicKey, privateKey } = first.connection.session;

    await renewalFrom(page, APP, publicKey, store, privateKey);
    await expect(page.getByRole('heading', { name: 'Session renewal' })).toBeVisible();
    await expect(page.locator('.origin')).toHaveText(APP);
    await expect(page.getByText('Approving replaces that session with the limits below')).toBeVisible();
    await expect(page.getByText('at most 500')).toBeVisible();
    await expect(page.getByText('Kamui could not check which site')).toHaveCount(0);

    await page.getByRole('button', { name: 'Approve' }).click();
    const renewed = await answerAt(page, store);
    if (!renewed.ok) throw new Error(renewed.error);
    expect(renewed.connection.session).toMatchObject({ publicKey, privateKey, maxCalls: 500 });

    // One more sponsored call, for the same key with the new limits; still one record.
    expect(world.sponsorRequests).toHaveLength(2);
    const call = world.sponsorRequests[1]!.calls[0]!;
    expect(call.selector).toBe(selectorOf('add_or_update_scoped_session_key'));
    expect(BigInt(call.data[0]!)).toBe(BigInt(publicKey));
    expect(BigInt(call.data[2]!)).toBe(500n);
    expect(world.registry.size).toBe(1);
    expect(world.registry.get(felt(publicKey))).toMatchObject({ origin: APP, maxCalls: 500 });
  });

  test('a renewal cannot add a token call no spending limit covers', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    sessionOnChain(world, SESSION_KEY);
    recorded(world, SESSION_KEY);
    await renewalFrom(page, APP, SESSION_KEY, memoryStore(), '0x1', [{ to: OTHER_TOKEN, entrypoint: 'transfer_from' }]);
    await expect(page.getByRole('heading', { name: 'Session renewal' })).toBeVisible();
    await expect(page.getByText("The site asked to call 'transfer_from'")).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
  });

  test('a live session that holds a token call no spending limit covers is flagged', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    sessionOnChain(world, SESSION_KEY, [{ to: OTHER_TOKEN, entrypoint: 'transfer_from' }]);
    recorded(world, SESSION_KEY, { calls: [{ to: OTHER_TOKEN, entrypoint: 'transfer_from' }] });
    await page.goto('/');
    await expect(page.locator('.session').getByText("This site can move or hand over your tokens or NFTs with 'transfer_from'")).toBeVisible();
  });

  test('a site that already has a session is told so, and that approving adds a second one', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    sessionOnChain(world, SESSION_KEY);
    recorded(world, SESSION_KEY);

    // A new key from the same site: a first connection as far as the protocol goes.
    const listedBefore = requestsOf(world, 'list').length;
    const store = await requestFrom(page, APP);
    await expect(page.getByRole('heading', { name: 'Connection request' })).toBeVisible();
    const note = page.getByText(/^This site already has a session on your account until /);
    await expect(note).toContainText('and it already allows everything asked for here. Approving creates a second one; the first keeps working until it expires or you revoke it from your account page.');
    // The registry was asked once more, by the device key, before the request was drawn.
    expect(requestsOf(world, 'list')).toHaveLength(listedBefore + 1);

    await page.getByRole('button', { name: 'Approve' }).click();
    expect((await answerAt(page, store)).ok).toBe(true);
    expect(world.sessions.size).toBe(2);
  });

  test('an existing session that does not allow what is asked is named as such, and several are counted', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    sessionOnChain(world, SESSION_KEY);
    recorded(world, SESSION_KEY);
    await requestFrom(page, APP, { calls: [{ to: GAME, entrypoint: 'rest' }] });
    await expect(page.getByText(/^This site already has a session on your account until .*, which does not allow everything asked for here\./)).toBeVisible();

    const second = '0x6a513650a95ebc650404cfb1da39de4eba808aab4273f0c9a0d6d3bb09d3977';
    sessionOnChain(world, second, [{ to: GAME, entrypoint: 'rest' }], later() + 7200);
    recorded(world, second);
    await requestFrom(page, APP);
    await expect(page.getByText(/^This site already has 2 sessions on your account, the latest until .*\. Approving creates another; they keep working until they expire or you revoke them from your account page\./)).toBeVisible();
  });

  test('a session approved in a window closed before the site got the answer is found, told and listed on the next request from that site', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    await requestFrom(page, APP);
    // The relayer is slow; the user closes the window while Kamui waits for it. The grant lands all the same.
    world.sponsorDelayMs = 1500;
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect.poll(() => world.sponsorRequests.length).toBe(1);
    await expect(page.locator('#status')).toHaveText('Approving the session…');
    await expect.poll(() => world.sponsorRequests.length).toBe(1);
    await page.close();
    await expect.poll(() => world.sessions.size, { timeout: 10_000 }).toBe(1);
    expect(world.registry.size).toBe(0);

    // The site asks again, with a new key: the earlier grant is named, once, and is not counted twice.
    const again = await context.newPage();
    const store = await requestFrom(again, APP);
    await expect(again.getByRole('heading', { name: 'Connection request' })).toBeVisible();
    const note = again.getByText(/^Your earlier approval for this site \(.*\) went through, but the site may never have received Kamui's answer: the window was closed before it could be sent back\./);
    await expect(note).toContainText('That session is on your account until');
    await expect(note).toContainText('Approving this request creates a second one.');
    await expect(again.getByText('This site already has')).toHaveCount(0);
    await again.getByRole('button', { name: 'Deny' }).click();
    expect((await answerAt(again, store)).ok).toBe(false);

    // The grant is now in this device's records: the account page lists it and the registry gets it.
    await again.goto(`${KEYCHAIN}/`);
    await expect(again.getByRole('heading', { name: 'Sessions (1)' })).toBeVisible();
    await expect(again.locator('.session .origin')).toHaveText(APP);
    await expect.poll(() => world.registry.size).toBe(1);

    // Said once: the next request from the site sees an ordinary existing session.
    await requestFrom(again, APP);
    await expect(again.getByText('Your earlier approval')).toHaveCount(0);
    await expect(again.getByText(/^This site already has a session on your account/)).toBeVisible();
  });

  test('a session approval still on its way when its window was closed is named on the next request, so it is not approved twice blindly', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    await requestFrom(page, APP);
    // The relayer accepted the grant, but the chain still has not applied it.
    world.sponsorUncertain = 'pending';
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByRole('alert')).toContainText('may or may not have gone through');
    await page.close();

    const again = await context.newPage();
    const store = await requestFrom(again, APP);
    await expect(again.getByRole('heading', { name: 'Connection request' })).toBeVisible();
    expect(world.sessions.size).toBe(0);
    await expect(again.getByText(/^Your earlier session approval for this site \(.*\) was sent, but the window was closed before Starknet confirmed it, and it may still go through until /)).toContainText('approving now could do it twice');
    await again.getByRole('button', { name: 'Deny' }).click();
    expect((await answerAt(again, store)).ok).toBe(false);
  });

  test('a grant interrupted by closing the page appears when the account page opens directly', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    await requestFrom(page, APP);
    world.sponsorDelayMs = 1500;
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.locator('#status')).toHaveText('Approving the session…');
    await expect.poll(() => world.sponsorRequests.length).toBe(1);
    await page.close();
    await expect.poll(() => world.sessions.size, { timeout: 10_000 }).toBe(1);
    const accountPage = await context.newPage();
    await accountPage.goto(KEYCHAIN);
    await expect(accountPage.getByRole('heading', { name: 'Sessions (1)' })).toBeVisible();
    await expect(accountPage.locator('.session .origin')).toHaveText(APP);
    await expect.poll(() => requestsOf(world, 'put').length).toBe(1);
  });

  test('an unannounced grant is still listed after 30 days while the session is live', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    await requestFrom(page, APP, { validUntil: Math.floor(Date.now() / 1000) + 60 * 86400 });
    world.sponsorDelayMs = 1500;
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect.poll(() => world.sponsorRequests.length).toBe(1);
    await page.close();
    await expect.poll(() => world.sessions.size, { timeout: 10_000 }).toBe(1);

    const accountPage = await context.newPage();
    await accountPage.clock.install({ time: new Date(Date.now() + 31 * 86400_000) });
    await accountPage.goto(KEYCHAIN);
    await expect(accountPage.getByRole('heading', { name: 'Sessions (1)' })).toBeVisible();
    await expect(accountPage.locator('.session .origin')).toHaveText(APP);
    await expect.poll(() => vaultKeys(accountPage)).toContain('unrecorded-sessions');
  });

  test('a site cannot renew a session that was approved for another site', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    sessionOnChain(world, SESSION_KEY);
    recorded(world, SESSION_KEY);

    const store = await renewalFrom(page, OTHER_SITE, SESSION_KEY);
    await expect(page.getByRole('heading', { name: 'Session renewal' })).toBeVisible();
    await expect(page.getByText(`This session was first approved for ${APP}, so only that site may renew it.`)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
    await page.getByRole('link', { name: /^Back to / }).click();
    await page.waitForURL(`${OTHER_SITE}/**`);
    expect(() => finishConnect(new URL(page.url()).hash, store)).toThrow(/refused by the keychain/);
    expect(world.sponsorRequests).toHaveLength(0);
  });

  test('a renewal of a session Kamui has no record of says so, and can still be approved', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    sessionOnChain(world, SESSION_KEY);

    await renewalFrom(page, APP, SESSION_KEY);
    await expect(page.getByRole('heading', { name: 'Session renewal' })).toBeVisible();
    await expect(page.getByText('Kamui could not check which site this session was first approved for')).toBeVisible();
    await page.getByRole('button', { name: 'Approve' }).click();
    await page.waitForURL(`${APP}/**`);
    expect(world.sponsorRequests).toHaveLength(1);
  });
});

test.describe('signing in with a recovery file', () => {
  const fileFor = (over: Partial<Parameters<typeof exportPepper>[0]> = {}) =>
    serializePepperFile(exportPepper({ chainId: CHAIN_ID, classHash: CLASS_HASH, claims: CLAIMS, pepper: PEPPER, keyVersion: 1, ...over }));

  async function choose(page: Page, text: string | Buffer) {
    await page.locator('#recovery-file').setInputFiles({ name: 'kamui-recovery.json', mimeType: 'application/json', buffer: Buffer.isBuffer(text) ? text : Buffer.from(text) });
  }

  test('the file\'s pepper is used and the pepper service is never contacted', async ({ page, context }) => {
    const world = await setup(context);
    // The service the file stands in for is gone.
    world.pepperDown = true;
    await page.goto('/');
    await choose(page, fileFor());
    await expect(page.locator('#recovery-file-note')).toContainText("Kamui's account lookup will not be asked");
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
    await expect(page.getByText(ACCOUNT)).toBeVisible();

    expect(world.pepperRequests).toHaveLength(0);
    expect(world.recoverRequests).toHaveLength(1);
    expect(world.recoverRequests[0]).toMatchObject({ account: ACCOUNT, override: false });
    // The file is not kept anywhere once the sign-in is over.
    expect(await vaultKeys(page)).not.toContain('pending-pepper-file');
    expect(await page.evaluate(() => Object.keys(sessionStorage))).toEqual([]);
    expect(await page.evaluate(() => Object.keys(localStorage))).toEqual([]);
  });

  test('the file a signed-in device downloads signs a new device in', async ({ page, context, browser }) => {
    const world = await setup(context);
    await signIn(page);
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download recovery file' }).click()]);
    const text = await readFile((await download.path())!, 'utf8');

    const other = await browser.newContext();
    await installFakes(other, world);
    const second = await other.newPage();
    world.pepperRequests.length = 0;
    await second.goto(`${KEYCHAIN}/`);
    await choose(second, text);
    await second.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(second.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible(signingIn);
    expect(world.pepperRequests).toHaveLength(0);
    await other.close();
  });

  test('while the user is at the issuer, the file is stored encrypted and not in web storage', async ({ page, context }) => {
    await setup(context);
    await page.goto('/');
    await choose(page, fileFor());
    await expect(page.locator('#recovery-file-note')).toContainText('Recovery file for the account');
    // Hold the user at the issuer.
    await context.route('https://accounts.google.com/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>issuer</title><p>issuer</p>' }));
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await page.waitForURL('https://accounts.google.com/**');
    await page.goto(`${KEYCHAIN}/nothing-here`);
    const stored = await page.evaluate(async () => {
      const db: IDBDatabase = await new Promise((resolve, reject) => {
        const request = indexedDB.open('kamui-keychain');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const sealed: any = await new Promise((resolve, reject) => {
        const request = db.transaction('vault').objectStore('vault').get('pending-pepper-file');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      return { fields: Object.keys(sealed).sort(), text: new TextDecoder().decode(new Uint8Array(sealed.data)), session: JSON.stringify({ ...sessionStorage }), local: Object.keys(localStorage) };
    });
    expect(stored.fields).toEqual(['data', 'iv']);
    expect(stored.text).not.toContain('pepper');
    expect(stored.text).not.toContain(ACCOUNT.slice(2, 20));
    // The tab keeps the sign-in attempt, not the file.
    expect(stored.session).not.toContain('pepper');
    expect(stored.session).not.toContain(ACCOUNT.slice(2));
    expect(stored.local).toEqual([]);
  });

  test('a file for another user is refused after the sign-in, and nothing is sent', async ({ page, context }) => {
    const world = await setup(context);
    await page.goto('/');
    await choose(page, fileFor({ claims: { ...CLAIMS, sub: 'someone-else' } }));
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByText('This recovery file does not belong to the account you signed in with. Nothing was changed.')).toBeVisible();
    // No fallback to the pepper service, and no device added.
    expect(world.pepperRequests).toHaveLength(0);
    expect(world.recoverRequests).toHaveLength(0);
    expect(world.owners).toEqual([]);
    expect(await vaultKeys(page)).not.toContain('pending-pepper-file');
    expect(await vaultKeys(page)).not.toContain('device');
    expect(page.url()).toBe(`${KEYCHAIN}/`);

    // Starting again without a file works as usual.
    await page.getByRole('button', { name: 'Start again' }).click();
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
    expect(world.pepperRequests).toHaveLength(1);
  });

  test('a file for another network or another account class is refused when it is chosen', async ({ page, context }) => {
    const world = await setup(context);
    await page.goto('/');
    await choose(page, fileFor({ chainId: '0x534e5f4d41494e' }));
    await expect(page.locator('#recovery-file-note')).toHaveText('This recovery file is for another network and cannot be used here.');
    expect(await page.locator('#recovery-file').evaluate((input: HTMLInputElement) => input.files!.length)).toBe(0);

    await choose(page, fileFor({ classHash: '0x999' }));
    await expect(page.locator('#recovery-file-note')).toHaveText('This recovery file is for another version of the Kamui account and cannot be used here.');
    expect(await page.locator('#recovery-file').evaluate((input: HTMLInputElement) => input.files!.length)).toBe(0);

    // A refused file is not used: the sign-in that follows asks the pepper service.
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
    expect(world.pepperRequests).toHaveLength(1);
  });

  test('a file for another application or another issuer is refused before leaving for the issuer', async ({ page, context }) => {
    const world = await setup(context);
    await page.goto('/');
    await choose(page, fileFor({ claims: { ...CLAIMS, aud: 'another-app' } }));
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByText('This recovery file was made for another application and cannot be used here.')).toBeVisible();

    await choose(page, fileFor());
    await page.getByRole('button', { name: 'Continue with Apple' }).click();
    await expect(page.getByText('This recovery file is for a sign-in with Google, not with Apple.')).toBeVisible();

    expect(world.issuerVisits).toBe(0);
    expect(world.appleVisits).toHaveLength(0);
    expect(await vaultKeys(page)).not.toContain('pending-pepper-file');
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeEnabled();
  });

  test('a file that is not a recovery file is refused when it is chosen', async ({ page, context }) => {
    const world = await setup(context);
    await page.goto('/');
    const note = page.locator('#recovery-file-note');

    await choose(page, 'not json at all <img src=x onerror="window.pwned=1">');
    await expect(note).toHaveText('This is not a Kamui recovery file (not valid JSON).');
    await choose(page, JSON.stringify({ kind: 'something-else', pepper: PEPPER }));
    await expect(note).toHaveText('This is not a Kamui recovery file (not a Kamui pepper file).');
    await choose(page, fileFor().replace(/"pepper": "0x[0-9a-f]+"/, '"pepper": "0x0"'));
    await expect(note).toHaveText('This is not a Kamui recovery file (pepper out of range).');
    await choose(page, fileFor().replace(/"account": "0x[0-9a-f]+"/, '"account": "<img src=x onerror=window.pwned=1>"'));
    await expect(note).toHaveText('This is not a Kamui recovery file (bad account).');
    await choose(page, Buffer.alloc(20_000, 0x20));
    await expect(note).toHaveText('This is not a Kamui recovery file: it is too large.');
    expect(await page.locator('#recovery-file').evaluate((input: HTMLInputElement) => input.files!.length)).toBe(0);
    expect(await page.evaluate(() => (window as any).pwned)).toBeUndefined();

    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
    expect(world.pepperRequests).toHaveLength(1);
  });

  test('a file whose account does not match its own pepper is refused after the sign-in', async ({ page, context }) => {
    const world = await setup(context);
    await page.goto('/');
    // Edited by hand: someone else's pepper under this user's account address.
    await choose(page, fileFor().replace(/"pepper": "0x[0-9a-f]+"/, '"pepper": "0x9999"'));
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByText('This recovery file does not belong to the account you signed in with.')).toBeVisible();
    expect(world.recoverRequests).toHaveLength(0);
  });
});

test.describe('signing in with Apple', () => {
  test('a new device signs in with Apple and lands on its account', async ({ page, context }) => {
    const world = await setup(context);
    await page.goto('/');
    await page.getByRole('button', { name: 'Continue with Apple' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
    await expect(page.getByText(APPLE_ACCOUNT)).toBeVisible();

    // What Apple was asked: the token in the fragment, no scope, and the nonce that binds the
    // device key.
    expect(world.appleVisits).toHaveLength(1);
    expect(world.issuerVisits).toBe(0);
    const [asked] = world.appleVisits;
    expect(asked).toMatchObject({ client_id: 'test-apple-client', redirect_uri: `${KEYCHAIN}/callback`, response_type: 'code id_token', response_mode: 'fragment' });
    expect(asked!.scope).toBeUndefined();
    expect(asked!.nonce).toMatch(/^0x[0-9a-f]+$/);
    expect(asked!.state).toMatch(/^0x[0-9a-f]+$/);

    expect(world.pepperRequests).toHaveLength(1);
    expect(world.recoverRequests).toHaveLength(1);
    expect(world.recoverRequests[0]).toMatchObject({ account: APPLE_ACCOUNT });
    expect(world.recoverRequests[0].newPubkey).toBe(world.pepperRequests[0].public_key);
    // The token and the code are gone from the address bar.
    expect(page.url()).toBe(`${KEYCHAIN}/`);
  });

  test('the Apple button is black or white, no smaller than the Google one', async ({ page, context }) => {
    await setup(context);
    for (const [theme, background, color] of [['light', 'rgb(0, 0, 0)', 'rgb(255, 255, 255)'], ['dark', 'rgb(255, 255, 255)', 'rgb(0, 0, 0)']] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await page.goto('/');
      const apple = page.getByRole('button', { name: 'Continue with Apple' });
      await expect(apple).toHaveCSS('background-color', background);
      await expect(apple).toHaveCSS('background-image', 'none');
      await expect(apple).toHaveCSS('color', color);
      const [a, g] = await Promise.all([apple.boundingBox(), page.getByRole('button', { name: 'Continue with Google' }).boundingBox()]);
      // Firefox lays out in fractions of a pixel.
      expect(a!.width).toBeCloseTo(g!.width, 1);
      expect(a!.height).toBeCloseTo(g!.height, 1);
    }
  });

  test('the recovery file of an Apple account holds Apple as its issuer, and signs in with Apple', async ({ page, context }) => {
    const world = await setup(context);
    await page.goto('/');
    await page.getByRole('button', { name: 'Continue with Apple' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download recovery file' }).click()]);
    const text = await readFile((await download.path())!, 'utf8');
    const file = parsePepperFile(text);
    expect(file.account).toBe(APPLE_ACCOUNT);
    expect(pepperFileMatchesLogin(file, APPLE_CLAIMS, CHAIN_ID)).toBe(true);
    expect(text).not.toContain(APPLE_CLAIMS.sub);

    await unfold(page, 'Sign out');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await answer(page, true);
    world.pepperRequests.length = 0;
    await page.locator('#recovery-file').setInputFiles({ name: 'kamui-recovery.json', mimeType: 'application/json', buffer: Buffer.from(text) });
    await expect(page.locator('#recovery-file-note')).toContainText('Recovery file for the account');
    await page.getByRole('button', { name: 'Continue with Apple' }).click();
    await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible(signingIn);
    expect(world.pepperRequests).toHaveLength(0);
  });

  test('a connection request survives a sign-in with Apple', async ({ page, context }) => {
    const world = await setup(context);
    const store = await requestFrom(page, APP);
    await page.getByRole('button', { name: 'Continue with Apple' }).click();
    await expect(page.getByRole('heading', { name: 'Connection request' })).toBeVisible(signingIn);
    await page.getByRole('button', { name: 'Approve' }).click();
    const answer = await answerAt(page, store);
    expect(answer.ok && answer.connection.account).toBe(APPLE_ACCOUNT);
    expect(world.sponsorRequests).toHaveLength(1);
  });

  test('an error from Apple is shown and adds no device', async ({ page, context }) => {
    const world = await setup(context);
    world.appleError = 'user_cancelled_authorize';
    await page.goto('/');
    await page.getByRole('button', { name: 'Continue with Apple' }).click();
    await expect(page.getByRole('heading', { name: 'Sign-in cancelled' })).toBeVisible();
    await expect(page.getByRole('alert')).toContainText('You cancelled the sign-in at Apple');
    expect(world.recoverRequests).toHaveLength(0);
    expect(page.url()).toBe(`${KEYCHAIN}/`);
  });

  test('the Apple button is not offered when the server has no Apple client id', async ({ page, context }) => {
    await setup(context);
    await context.route(`${KEYCHAIN}/config.json`, async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      await route.fulfill({ response, json: { ...config, appleClientId: '' } });
    });
    await page.goto('/');
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Continue with Apple' })).toHaveCount(0);
  });

  test('without browser proving (mainnet) the page offers no Google or Apple sign-in and says why', async ({ page, context }) => {
    await setup(context);
    await context.route(`${KEYCHAIN}/config.json`, async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      await route.fulfill({ response, json: { ...config, chain: 'SN_MAIN', browserProving: false, proverReady: false, proverExecutor: '', proverRpcUrl: '' } });
    });
    await page.goto('/');
    await expect(page.locator('#no-browser-proving')).toContainText('Accounts cannot be created on this site yet');
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Continue with Apple' })).toHaveCount(0);
    await expect(page.locator('#recovery-file')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Use a passkey' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Recover with a guardian' })).toBeVisible();
  });
});

test('on mainnet with browser proving on, Google sign-in is offered and the no-proving note is not shown', async ({ page, context }) => {
  await setup(context);
  await context.route(`${KEYCHAIN}/config.json`, async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    await route.fulfill({ response, json: { ...config, chain: 'SN_MAIN', browserProving: true } });
  });
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
  await expect(page.locator('#no-browser-proving')).toHaveCount(0);
});

test.describe('message requests', () => {
  const signInMessage = (change: (data: any) => void = () => {}): TypedData => {
    const data = {
      types: {
        StarknetDomain: [
          { name: 'name', type: 'shortstring' },
          { name: 'version', type: 'shortstring' },
          { name: 'chainId', type: 'shortstring' },
          { name: 'revision', type: 'shortstring' },
        ],
        SignIn: [
          { name: 'statement', type: 'string' },
          { name: 'nonce', type: 'felt' },
          { name: 'scopes', type: 'shortstring*' },
        ],
      },
      primaryType: 'SignIn',
      domain: { name: 'Example Game', version: '1', chainId: CHAIN_ID, revision: '1' },
      message: { statement: 'Sign in to Example Game', nonce: '0x1234', scopes: ['profile', 'scores'] },
    };
    change(data);
    return data;
  };

  /** An app on `from` asks the keychain to sign one message. */
  async function messageFrom(page: Page, from: string, typedData = signInMessage()) {
    const store = memoryStore();
    const url = beginSignMessage({ keychainUrl: KEYCHAIN, redirectUri: `${APP}/`, appName: 'Example Game', typedData }, store);
    await page.goto(`${from}/`);
    await page.evaluate((target) => location.assign(target), url);
    await page.waitForURL(`${KEYCHAIN}/sign`);
    return store;
  }

  async function messageAnswer(page: Page, store: KeyValueStore) {
    await page.waitForURL(`${APP}/**`);
    try {
      return { ok: true as const, ...finishSignMessage(new URL(page.url()).hash, store)! };
    } catch (error) {
      return { ok: false as const, error: (error as Error).message };
    }
  }

  test('a signed message shows who asks and all of the message, and returns an owner signature the account accepts', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await messageFrom(page, APP);

    await expect(page.getByRole('heading', { name: 'Signature request' })).toBeVisible();
    await expect(page.locator('.origin')).toHaveText(APP);
    await unfold(page, 'Details');
    await expect(page.getByRole('row', { name: /^Your account / }).locator('code')).toHaveAttribute('title', ACCOUNT);
    await expect(page.getByRole('row', { name: 'Network Starknet Sepolia (testnet)' })).toBeVisible();
    await expect(page.getByText('Nothing is sent to Starknet')).toBeVisible();
    // The domain, with the network spelled out, and every value of the message with its type.
    await expect(page.getByRole('row', { name: 'name Example Game' })).toBeVisible();
    await expect(page.getByRole('row', { name: `chainId SN_SEPOLIA (${CHAIN_ID})` })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Message (SignIn)' })).toBeVisible();
    await expect(page.getByRole('row', { name: 'statement string Sign in to Example Game' })).toBeVisible();
    await expect(page.getByRole('row', { name: 'nonce felt 0x1234' })).toBeVisible();
    await expect(page.getByRole('row', { name: 'scopes[1] shortstring scores' })).toBeVisible();
    const messageHash = typedDataHash(signInMessage(), ACCOUNT);
    await expect(page.getByRole('cell', { name: messageHash })).toBeVisible();
    await page.getByText('Full typed data').click();
    await expect(page.locator('pre')).toContainText('"primaryType": "SignIn"');

    await page.getByRole('button', { name: 'Sign', exact: true }).click();
    const answer = await messageAnswer(page, store);
    expect(answer).toMatchObject({ ok: true, account: ACCOUNT, chainId: CHAIN_ID });
    if (!answer.ok) throw new Error(answer.error);
    // The device key, an owner, signed the hash of this message for this account.
    expect(answer.signature).toHaveLength(2);
    expect(world.owners).toHaveLength(1);
    expect(signedBy(messageHash, answer.signature[0]!, answer.signature[1]!, world.owners[0]!)).toBe(true);
    // The keychain asked the account before answering, and nothing was sent to the network.
    expect(world.signatureChecks.map((check) => BigInt(check.hash))).toEqual([BigInt(messageHash)]);
    expect(world.sponsorRequests).toHaveLength(0);
  });

  test('a denied message returns a refusal and signs nothing', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const store = await messageFrom(page, APP);
    await page.getByRole('button', { name: 'Deny' }).click();
    expect(await messageAnswer(page, store)).toEqual({ ok: false, error: 'keychain: denied by the user' });
    expect(world.signatureChecks).toHaveLength(0);
  });

  test('what the site wrote is shown as text, never as markup', async ({ page, context }) => {
    await setup(context);
    await signIn(page);
    const markup = '<img src=x onerror="document.title=\'pwned\'"><b>bold</b>';
    await messageFrom(page, APP, signInMessage((data) => {
      data.message.statement = markup;
      data.domain.name = '<i>Game</i>';
    }));
    await expect(page.getByRole('row', { name: `statement string ${markup}` })).toBeVisible();
    await expect(page.getByRole('row', { name: 'name <i>Game</i>' })).toBeVisible();
    expect(await page.locator('#view img, #view b, #view i').count()).toBe(0);
    expect(await page.title()).not.toBe('pwned');
  });

  test('a transaction written as a message is refused', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    const calls = [{ contractAddress: TOKEN, entrypoint: 'transfer', calldata: [GAME, ONE_AND_A_HALF, '0x0'] }];
    const execution = outsideExecution.getTypedData(CHAIN_ID as any, { caller: '0x414e595f43414c4c4552', execute_after: 0, execute_before: Math.floor(Date.now() / 1000) + 600 }, '0x1', calls, OutsideExecutionVersion.V2);
    const store = await messageFrom(page, APP, execution);
    await expect(page.getByText('Kamui will not sign this message')).toBeVisible();
    await expect(page.getByText('it is a transaction written as a message')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign', exact: true })).toHaveCount(0);
    await page.getByRole('link', { name: /^Back to / }).click();
    expect(await messageAnswer(page, store)).toMatchObject({ ok: false, error: expect.stringContaining('refused by the keychain') });
    expect(world.signatureChecks).toHaveLength(0);
  });

  test('a message for another network is refused', async ({ page, context }) => {
    await setup(context);
    await signIn(page);
    await messageFrom(page, APP, signInMessage((data) => (data.domain.chainId = 'SN_MAIN')));
    await expect(page.getByText("it is for another network than your account's")).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign', exact: true })).toHaveCount(0);
  });

  test('a message request from another site in the app\'s name is refused', async ({ page, context }) => {
    const world = await setup(context);
    await signIn(page);
    await messageFrom(page, OTHER_SITE);
    await expect(page.getByRole('alert')).toContainText('This request was not sent by the site it names');
    await expect(page.getByRole('button', { name: 'Sign', exact: true })).toHaveCount(0);
    expect(page.url()).toBe(`${KEYCHAIN}/sign`);
    expect(world.signatureChecks).toHaveLength(0);
  });

  test('a message request before any sign-in goes through sign-in, then to approval', async ({ page, context }) => {
    await setup(context);
    const store = await messageFrom(page, APP);
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('heading', { name: 'Signature request' })).toBeVisible(signingIn);
    await readToTheEnd(page);
    await page.getByRole('button', { name: 'Sign', exact: true }).click();
    expect(await messageAnswer(page, store)).toMatchObject({ ok: true, account: ACCOUNT });
  });
});

test.describe('page security', () => {
  test('pages are served with a strict content security policy and cannot be framed', async ({ request }) => {
    for (const path of ['/', '/connect', '/execute', '/sign', '/callback', '/main.js', '/execution-worker.js', '/prover-worker.js']) {
      const response = await request.get(path);
      const policy = response.headers()['content-security-policy']!;
      expect(policy).toContain("default-src 'none'");
      expect(policy).toContain("script-src 'self'");
      expect(policy).toContain("frame-ancestors 'none'");
      expect(policy).not.toContain('unsafe-inline');
      expect(policy).toContain("'wasm-unsafe-eval'");
      expect(policy).toContain("worker-src 'self'");
      expect(policy).not.toContain("'unsafe-eval'");
      expect(response.headers()['referrer-policy']).toBe('no-referrer');
    }
    const frame = await request.get('/frame');
    expect(frame.status()).toBe(404);
  });

  test('the policy blocks an injected inline script', async ({ page, context }) => {
    await setup(context);
    await page.goto('/');
    await page.evaluate(() => {
      const script = document.createElement('script');
      script.textContent = 'window.injected = 1';
      document.body.append(script);
    });
    expect(await page.evaluate(() => (window as any).injected)).toBeUndefined();
  });

  test('the page loads nothing from outside its own origin', async ({ page, context }) => {
    await setup(context);
    const origins = new Set<string>();
    page.on('request', (request) => origins.add(new URL(request.url()).origin));
    await signIn(page);
    // Its own origin (which includes the session registry, behind /api), the chain, the pepper
    // service and the issuer's sign-in page. No CDN.
    expect([...origins].sort()).toEqual(['http://localhost:5183', 'http://localhost:5184', 'http://localhost:5185', 'https://accounts.google.com', 'https://sepolia.nodes.starknet.org'].sort());
  });
});
