// Passkeys as owners, in a real browser. In Chrome the authenticator is the virtual one of Chrome
// DevTools, so the browser's own WebAuthn stack runs; in Firefox and WebKit, which have no such
// feature, it is the software authenticator in tests/software-authenticator.ts behind the same
// `navigator.credentials` calls. The chain, the backend and the issuer are the fakes in
// tests/fakes.ts; the fake account verifies the passkey's P-256 signatures the way the verifier
// class does.
import { expect, test, type Page } from '@playwright/test';
import { OWNER_ENVELOPE_TAG, OWNER_KINDS, beginExecute, beginSignMessage, finishExecute, finishSignMessage, typedDataHash, type KeyValueStore } from '../../sdk/src';
import { ACCOUNT, APPLE_ACCOUNT, CHAIN_ID, KEYCHAIN, installApp, installFakes, signingIn, newWorld, readToTheEnd, selectorOf, unfold, type World } from './fakes';
import { installSoftwareAuthenticator } from './software-authenticator';

const APP = 'http://localhost:5199';

test.describe('passkeys', () => {
  /** A platform authenticator with resident keys. `verified` is whether it reports user verification. */
  async function authenticator(page: Page, verified = true): Promise<void> {
    if (page.context().browser()?.browserType().name() !== 'chromium') return installSoftwareAuthenticator(page.context(), { verified });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: verified, automaticPresenceSimulation: true },
    });
  }

  async function signInWithGoogle(page: Page) {
    await page.goto('/');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
  }

  /** Answers the page's own confirmation. */
  async function confirm(page: Page, yes: boolean) {
    const box = page.getByRole('alertdialog');
    await box.getByRole('button', { name: yes ? /^Yes/ : 'Cancel' }).click();
    await expect(box).toHaveCount(0);
  }

  function memoryStore(): KeyValueStore {
    const data = new Map<string, string>();
    return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
  }

  const signInMessage = () => ({
    types: {
      StarknetDomain: [
        { name: 'name', type: 'shortstring' },
        { name: 'version', type: 'shortstring' },
        { name: 'chainId', type: 'shortstring' },
        { name: 'revision', type: 'shortstring' },
      ],
      SignIn: [{ name: 'statement', type: 'string' }, { name: 'nonce', type: 'felt' }],
    },
    primaryType: 'SignIn',
    domain: { name: 'Example Game', version: '1', chainId: CHAIN_ID, revision: '1' },
    message: { statement: 'Sign in to Example Game', nonce: '0x1234' },
  });

  async function setup(page: Page, verified = true): Promise<World> {
    const world = newWorld();
    await installFakes(page.context(), world);
    await installApp(page.context(), APP);
    await authenticator(page, verified);
    return world;
  }

  test('a phone, which cannot make the login proof, is offered no Google sign-in and signs in with a passkey added on a computer', async ({ page }) => {
    const world = await setup(page);
    await signInWithGoogle(page);
    await expect(page.getByRole('listitem').filter({ hasText: 'also signs you in on your phone' })).toBeVisible();
    await unfold(page, 'Protect this account with a passkey');
    await page.getByRole('button', { name: 'Add a passkey and keep this device\'s key' }).click();
    await confirm(page, true);
    await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible();
    await unfold(page, 'Sign out');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await confirm(page, true);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();

    // The same passkey, now in Chrome on a phone: the mobile client hint rules the prover out.
    await page.context().addInitScript(() => {
      // Too little for the release that proves on phones.
      Object.defineProperty(navigator, 'deviceMemory', { value: 4, configurable: true });
      Object.defineProperty(navigator, 'userAgentData', { value: { mobile: true, brands: [], platform: 'Android' }, configurable: true });
    });
    await page.reload();
    await expect(page.locator('#browser-cannot-prove')).toContainText('This browser cannot create a Kamui account');
    await expect(page.locator('#browser-cannot-prove')).toContainText('on your phone too');
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toHaveCount(0);
    await expect(page.locator('#recovery-file')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Recover with a guardian' })).toBeVisible();
    const visits = world.issuerVisits;
    const recoveries = world.recoverRequests.length;
    await page.getByRole('button', { name: 'Use a passkey' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
    await unfold(page, 'Owners');
    await expect(page.getByText('this passkey', { exact: true })).toBeVisible();
    expect(world.issuerVisits).toBe(visits);
    expect(world.recoverRequests).toHaveLength(recoveries);
  });

  test('a signed-in device adds a passkey as an owner; the passkey then signs in on a forgotten device and signs for the account', async ({ page }) => {
    const world = await setup(page);
    await signInWithGoogle(page);
    await expect(page.getByRole('heading', { name: 'Owners (1 of 5)' })).toBeVisible();
    await expect(page.getByRole('listitem').filter({ hasText: 'Add a passkey, so a cleared or lost browser does not lock you out. A passkey your password manager syncs' })).toBeVisible();

    // Add the passkey. The current device key sends add_owner_of_kind through wallet sponsorship.
    await unfold(page, 'Protect this account with a passkey');
    await page.getByRole('button', { name: 'Add a passkey and keep this device\'s key' }).click();
    await confirm(page, true);
    await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible();
    // The checklist ticks the passkey off.
    await expect(page.getByRole('listitem').filter({ hasText: 'A passkey is an owner of this account' })).toBeVisible();
    await unfold(page, 'Owners');
    await expect(page.getByText('passkey', { exact: true })).toBeVisible();
    expect(world.kindOwners).toHaveLength(1);
    expect(BigInt(world.kindOwners[0]!.kind)).toBe(BigInt(OWNER_KINDS.WEBAUTHN_P256));
    expect(world.kindOwners[0]!.pubkey).toHaveLength(4);
    expect(world.sponsorRequests).toHaveLength(1);
    expect(world.sponsorRequests[0]!.endpoint).toBe('/api/wallet/sponsor');
    expect(world.sponsorRequests[0]!.calls[0]!.selector).toBe(selectorOf('add_owner_of_kind'));
    const deviceKeys = world.owners.length;

    // A second registration from the same authenticator is excluded: nothing is added twice.
    await page.getByRole('button', { name: 'Add a passkey' }).click();
    await confirm(page, true);
    await expect(page.getByRole('alert')).toBeVisible();
    expect(world.kindOwners).toHaveLength(1);

    // Sign out: the passkey stays an owner, and signs the user back in without a login.
    await unfold(page, 'Sign out');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await confirm(page, true);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    const visits = world.issuerVisits;
    const recoveries = world.recoverRequests.length;
    await page.getByRole('button', { name: 'Use a passkey' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
    await expect(page.getByText('this passkey', { exact: true })).toBeVisible();
    await unfold(page, 'Recovery file');
    await expect(page.getByText('You signed in with a passkey, so this device holds no recovery file.')).toBeVisible();
    expect(world.issuerVisits).toBe(visits);
    expect(world.recoverRequests).toHaveLength(recoveries);
    expect(world.owners).toHaveLength(deviceKeys);

    // Signed in with the passkey, the keychain signs a message as the account with the envelope,
    // and the account (which verifies the P-256 signature) accepts it.
    const store = memoryStore();
    const url = beginSignMessage({ keychainUrl: KEYCHAIN, redirectUri: `${APP}/`, appName: 'Example Game', typedData: signInMessage() }, store);
    await page.goto(`${APP}/`);
    await page.evaluate((target) => location.assign(target), url);
    await page.waitForURL(`${KEYCHAIN}/sign`);
    await readToTheEnd(page);
    await page.getByRole('button', { name: 'Sign', exact: true }).click();
    await page.waitForURL(`${APP}/**`);
    const answer = finishSignMessage(new URL(page.url()).hash, store)!;
    expect(answer.account).toBe(ACCOUNT);
    expect(BigInt(answer.signature[0]!)).toBe(BigInt(OWNER_ENVELOPE_TAG));
    expect(BigInt(answer.signature[1]!)).toBe(BigInt(deviceKeys)); // the passkey's slot: after the device keys
    expect(BigInt(answer.signature[2]!)).toBe(BigInt(OWNER_KINDS.WEBAUTHN_P256));
    expect(answer.signature.length).toBeGreaterThan(5);
    const check = world.signatureChecks.at(-1)!;
    expect(BigInt(check.hash)).toBe(BigInt(typedDataHash(signInMessage(), ACCOUNT)));
    expect(check.signature).toEqual(answer.signature);

    // A one-off transaction handed back to the site (send: 'app') carries the passkey's whole
    // envelope, and the site reads it: far longer than a device key's [r, s].
    const executeStore = memoryStore();
    const transfer = { contractAddress: '0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d', entrypoint: 'transfer', calldata: ['0x1', '0x1', '0x0'] };
    await page.goto(`${APP}/`);
    await page.evaluate((target) => location.assign(target), beginExecute({ keychainUrl: KEYCHAIN, redirectUri: `${APP}/`, calls: [transfer], send: 'app' }, executeStore));
    await page.waitForURL(`${KEYCHAIN}/execute`);
    await readToTheEnd(page);
    await page.getByRole('button', { name: 'Approve' }).click();
    await page.waitForURL(`${APP}/**`);
    const handedBack = finishExecute(new URL(page.url()).hash, executeStore)!;
    if (!handedBack.call) throw new Error('expected a handed-back call');
    const calldata = handedBack.call.calldata as string[];
    // The window (5), one call with 3 arguments (6), then the signature's length and the envelope.
    const signature = calldata.slice(12);
    expect(BigInt(calldata[11]!)).toBe(BigInt(signature.length));
    expect(BigInt(signature[0]!)).toBe(BigInt(OWNER_ENVELOPE_TAG));
    expect(BigInt(signature[2]!)).toBe(BigInt(OWNER_KINDS.WEBAUTHN_P256));
    expect(signature.length).toBeGreaterThan(5);

    // And revokes every session with a sponsored call signed by the passkey.
    await page.goto('/');
    const sent = world.sponsorRequests.length;
    await unfold(page, 'Sessions');
    await page.getByRole('button', { name: 'Revoke all sessions' }).click();
    await confirm(page, true);
    await expect.poll(() => world.sponsorRequests.length).toBe(sent + 1);
    expect(world.sponsorRequests.at(-1)!.calls[0]!.selector).toBe(selectorOf('revoke_all_sessions'));
    await expect(page.getByRole('button', { name: 'Revoke all sessions' })).toBeEnabled();
  });

  test('an authenticator that does not verify the user is refused before anything is sent', async ({ page }) => {
    const world = await setup(page, false);
    await signInWithGoogle(page);
    await unfold(page, 'Protect this account with a passkey');
    await page.getByRole('button', { name: 'Add a passkey and keep this device\'s key' }).click();
    await confirm(page, true);
    // Chrome refuses the request itself when `userVerification: 'required'` cannot be met; an
    // authenticator that answered anyway would be refused by the keychain's own flag check.
    await expect(page.getByRole('alert')).toContainText(/did not confirm it was you|cancelled, or the passkey prompt timed out/);
    expect(world.kindOwners).toHaveLength(0);
    expect(world.sponsorRequests).toHaveLength(0);
    await expect(page.getByRole('button', { name: 'Add a passkey and keep this device\'s key' })).toBeEnabled();
  });

  test('a passkey that was removed from the account cannot sign in, and the page says so', async ({ page }) => {
    const world = await setup(page);
    await signInWithGoogle(page);
    await unfold(page, 'Protect this account with a passkey');
    await page.getByRole('button', { name: 'Add a passkey and keep this device\'s key' }).click();
    await confirm(page, true);
    await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible();
    await unfold(page, 'Sign out');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await confirm(page, true);
    // Another device removed the passkey meanwhile.
    world.kindOwners = [];
    world.anchor += 1n;
    await page.getByRole('button', { name: 'Use a passkey' }).click();
    await expect(page.getByRole('alert')).toContainText('not an owner of the account it names');
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeEnabled();
  });

  test('a stale sign-in tab does not store a passkey login over a device that signed in meanwhile', async ({ page, context }) => {
    const world = await setup(page);
    await signInWithGoogle(page);
    await unfold(page, 'Protect this account with a passkey');
    await page.getByRole('button', { name: 'Add a passkey and keep this device\'s key' }).click();
    await confirm(page, true);
    await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible();
    await unfold(page, 'Sign out');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await confirm(page, true);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();

    // Another tab signs this device in with Google while the first still offers "Use a passkey".
    const fresh = await context.newPage();
    await fresh.goto('/');
    await fresh.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(fresh.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
    expect(world.owners).toHaveLength(2); // the forgotten key stays an owner on chain, and the new one joins it

    // The passkey ceremony runs, but the device key is kept: it is what this device signs with.
    await page.getByRole('button', { name: 'Use a passkey' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
    await expect(page.getByText('This device was already signed in from another tab. Nothing was changed.')).toBeVisible();
    await unfold(page, 'Owners');
    await expect(page.getByText('this device', { exact: true })).toBeVisible();
    await expect(page.getByText('this passkey', { exact: true })).toHaveCount(0);
    const keys = await vaultKeys(page);
    expect(keys).toContain('device');
    expect(keys).not.toContain('owner');
  });

  /** The keys in the vault's object store, so a test can see what the device keeps. */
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

  /** Removes one record from the vault, as a browser that never held it would be. */
  async function dropVaultKey(page: Page, key: string): Promise<void> {
    await page.evaluate(async (key) => {
      const db: IDBDatabase = await new Promise((resolve, reject) => {
        const request = indexedDB.open('kamui-keychain');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const request = db.transaction('vault', 'readwrite').objectStore('vault').delete(key);
          request.onsuccess = () => resolve();
          request.onerror = () => reject(request.error);
        });
      } finally {
        db.close();
      }
    }, key);
  }

  test('a browser without a platform authenticator adds a passkey on a security key and signs in with it', async ({ page }) => {
    const world = newWorld();
    await installFakes(page.context(), world);
    await installApp(page.context(), APP);
    if (page.context().browser()?.browserType().name() === 'chromium') {
      // A roaming authenticator only: a USB security key with resident keys and user verification.
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('WebAuthn.enable');
      await cdp.send('WebAuthn.addVirtualAuthenticator', {
        options: { protocol: 'ctap2', transport: 'usb', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
      });
    } else {
      await installSoftwareAuthenticator(page.context(), { verified: true });
    }
    // And no user-verifying platform authenticator, whatever the browser would say.
    await page.context().addInitScript(() => {
      Object.defineProperty(PublicKeyCredential, 'isUserVerifyingPlatformAuthenticatorAvailable', { value: () => Promise.resolve(false), configurable: true });
    });
    await signInWithGoogle(page);
    expect(await page.evaluate(() => PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable())).toBe(false);

    await unfold(page, 'Protect this account with a passkey');
    await page.getByRole('button', { name: 'Add a passkey and keep this device\'s key' }).click();
    await confirm(page, true);
    await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible();
    expect(world.kindOwners).toHaveLength(1);
    expect(BigInt(world.kindOwners[0]!.kind)).toBe(BigInt(OWNER_KINDS.WEBAUTHN_P256));

    await unfold(page, 'Sign out');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await confirm(page, true);
    await page.getByRole('button', { name: 'Use a passkey' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
    await unfold(page, 'Owners');
    await expect(page.getByText('this passkey', { exact: true })).toBeVisible();
  });

  test('a device signed in with a synced passkey it never added still excludes that passkey from a new registration', async ({ page }) => {
    const world = await setup(page);
    await signInWithGoogle(page);
    await unfold(page, 'Protect this account with a passkey');
    await page.getByRole('button', { name: 'Add a passkey and keep this device\'s key' }).click();
    await confirm(page, true);
    await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible();
    await unfold(page, 'Sign out');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await confirm(page, true);
    // A browser that never added the passkey: it has no record of it, only the synced credential.
    await dropVaultKey(page, 'passkeys');
    await page.getByRole('button', { name: 'Use a passkey' }).click();
    await unfold(page, 'Owners');
    await expect(page.getByText('this passkey', { exact: true })).toBeVisible();

    // The passkey this device signs as is excluded, so the authenticator refuses to make another
    // over it, and nothing is sent.
    const sent = world.sponsorRequests.length;
    await page.getByRole('button', { name: 'Add a passkey', exact: true }).click();
    await confirm(page, true);
    await expect(page.getByRole('alert')).toContainText(/already registered|already an owner/i);
    expect(world.kindOwners).toHaveLength(1);
    expect(world.sponsorRequests).toHaveLength(sent);

    // The passkey this device signs as is untouched: it still signs for the account.
    await unfold(page, 'Sessions');
    await page.getByRole('button', { name: 'Revoke all sessions' }).click();
    await confirm(page, true);
    await expect.poll(() => world.sponsorRequests.length).toBe(sent + 1);
    expect(world.sponsorRequests.at(-1)!.calls[0]!.selector).toBe(selectorOf('revoke_all_sessions'));
  });

  test('a passkey this device added to another account does not block a registration for this one', async ({ page }) => {
    const world = await setup(page);
    await signInWithGoogle(page);
    await unfold(page, 'Protect this account with a passkey');
    await page.getByRole('button', { name: 'Add a passkey and keep this device\'s key' }).click();
    await confirm(page, true);
    await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible();
    const first = world.kindOwners[0]!;
    await unfold(page, 'Sign out');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await confirm(page, true);

    // Another account (the fake chain serves one state at both addresses, so its owners are reset
    // to what a different account would have).
    world.kindOwners = [];
    world.anchor += 1n;
    await page.getByRole('button', { name: 'Continue with Apple' }).click();
    await expect(page.getByText(APPLE_ACCOUNT)).toBeVisible(signingIn);
    await unfold(page, 'Protect this account with a passkey');
    await page.getByRole('button', { name: 'Add a passkey and keep this device\'s key' }).click();
    await confirm(page, true);
    await unfold(page, 'Owners');
    await expect(page.getByText('passkey', { exact: true })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(world.kindOwners).toHaveLength(1);
    expect(world.kindOwners[0]!.pubkey).not.toEqual(first.pubkey);
  });

  test('a passkey owner that takes a while to approve the registry request still gets the session list', async ({ page }) => {
    const world = await setup(page);
    await signInWithGoogle(page);
    await unfold(page, 'Protect this account with a passkey');
    await page.getByRole('button', { name: 'Replace this device\'s key with a passkey' }).click();
    await confirm(page, true);
    // The row is there once the page was drawn again; a section opened before that is closed by it.
    await expect(page.getByText('this passkey', { exact: true })).toBeAttached(signingIn);
    await unfold(page, 'Owners');
    await expect(page.getByText('this passkey', { exact: true })).toBeVisible();

    // The user takes longer than the registry's timeout to approve each assertion.
    await page.context().addInitScript(() => {
      const container = navigator.credentials;
      const get = container.get.bind(container);
      Object.defineProperty(container, 'get', {
        configurable: true,
        value: async (options: CredentialRequestOptions) => {
          await new Promise((resolve) => setTimeout(resolve, 6_000));
          return get(options);
        },
      });
    });
    const asked = world.registryRequests.length;
    await page.reload();
    await unfold(page, 'Sessions');
    await expect(page.getByText('No site has a session on your account.')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Kamui could not load its list of your sessions', { exact: false })).toHaveCount(0);
    expect(world.registryRequests.slice(asked).some((request) => request.action === 'list')).toBe(true);
  });

  test('with Kamui paying no fees for account changes, the page says so before a change is refused', async ({ page }) => {
    const unpaid = 'Kamui is not paying the fees of changes to your account on this network for now, so adding a passkey, a wallet or a guardian, removing an owner and revoking a session are refused. Your account and its sessions keep working.';
    const world = await setup(page);
    await signInWithGoogle(page);
    await expect(page.getByRole('heading', { name: 'Owners (1 of 5)' })).toBeVisible();
    await expect(page.getByText(unpaid)).toHaveCount(0);

    world.walletChangesPaid = false;
    await page.reload();
    await expect(page.getByText(unpaid)).toBeVisible({ timeout: 15_000 });
    world.sponsorError = 'FUNDING_DISABLED';
    await unfold(page, 'Protect this account with a passkey');
    await page.getByRole('button', { name: 'Replace this device\'s key with a passkey' }).click();
    await confirm(page, true);
    await expect(page.getByRole('alert')).toContainText('Kamui has paused paying for transactions.');
    expect(world.kindOwners).toHaveLength(0);
    expect(await vaultKeys(page)).toContain('device');
  });

  test('a new account replaces its browser key with a passkey in one sponsored transaction, keeps its recovery file, and signs as the passkey', async ({ page }) => {
    const world = await setup(page);
    await signInWithGoogle(page);
    await expect(page.getByRole('heading', { name: 'Owners (1 of 5)' })).toBeVisible();
    await unfold(page, 'Owners');
    await expect(page.getByText('this device', { exact: true })).toBeVisible();
    const deviceKey = world.recoverRequests[0]!.newPubkey as string;
    expect(await vaultKeys(page)).toContain('device');

    await unfold(page, 'Protect this account with a passkey');
    await page.getByRole('button', { name: 'Replace this device\'s key with a passkey' }).click();
    await confirm(page, true);
    await expect(page.getByText('this passkey', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Owners (1 of 5)' })).toBeVisible();
    await expect(page.getByText('this device', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Protect this account with a passkey' })).toHaveCount(0);

    // One outside execution, signed by the device key, adding the passkey and removing that key.
    expect(world.sponsorRequests).toHaveLength(1);
    expect(world.sponsorRequests[0]!.endpoint).toBe('/api/wallet/sponsor');
    expect(world.sponsorRequests[0]!.calls.map((call) => call.selector)).toEqual([selectorOf('add_owner_of_kind'), selectorOf('remove_owner')]);
    expect(BigInt(world.sponsorRequests[0]!.calls[1]!.data[0]!)).toBe(BigInt(deviceKey));
    expect(world.owners).toEqual([]);
    expect(world.kindOwners).toHaveLength(1);
    expect(BigInt(world.kindOwners[0]!.kind)).toBe(BigInt(OWNER_KINDS.WEBAUTHN_P256));

    // The vault holds the passkey's record and the account, and no private key any more.
    const keys = await vaultKeys(page);
    expect(keys).toContain('owner');
    expect(keys).toContain('account');
    expect(keys).not.toContain('device');
    expect(keys).not.toContain('pending-device');

    // The account page comes back as the passkey's, with the recovery file made at sign-in.
    await page.reload();
    await unfold(page, 'Owners');
    await expect(page.getByText('this passkey', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Download recovery file' })).toBeVisible();

    // The passkey signs for the account: a sponsored call carries the owner envelope.
    await unfold(page, 'Sessions');
    await page.getByRole('button', { name: 'Revoke all sessions' }).click();
    await confirm(page, true);
    await expect.poll(() => world.sponsorRequests.length).toBe(2);
    expect(world.sponsorRequests[1]!.calls[0]!.selector).toBe(selectorOf('revoke_all_sessions'));
    const signature = world.sponsorRequests[1]!.signature;
    expect(signature.length).toBeGreaterThan(5);
    expect(BigInt(signature[0]!)).toBe(BigInt(OWNER_ENVELOPE_TAG));
    expect(BigInt(signature[1]!)).toBe(0n); // the passkey took the only slot
    expect(BigInt(signature[2]!)).toBe(BigInt(OWNER_KINDS.WEBAUTHN_P256));
  });

  test('if the sponsorship is refused, the device key stays the owner and the page says why', async ({ page }) => {
    const world = await setup(page);
    await signInWithGoogle(page);
    world.sponsorError = 'SPONSOR_CAP';
    await unfold(page, 'Protect this account with a passkey');
    await page.getByRole('button', { name: 'Replace this device\'s key with a passkey' }).click();
    await confirm(page, true);
    await expect(page.getByRole('alert')).toContainText('Kamui has paid for as many transactions as it can for now');
    await expect(page.getByRole('alert')).toContainText('sponsor: SPONSOR_CAP');
    await unfold(page, 'Owners');
    await expect(page.getByText('this device', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Replace this device\'s key with a passkey' })).toBeEnabled();
    expect(world.owners).toHaveLength(1);
    expect(world.kindOwners).toHaveLength(0);
    expect(world.sponsorRequests).toHaveLength(0);
    expect(await vaultKeys(page)).toContain('device');
    expect(await vaultKeys(page)).not.toContain('owner');
  });

  test('passkey sign-in preserves a pending device while the other tab submits', async ({ page, context }) => {
    const world = await setup(page);
    await signInWithGoogle(page);
    await unfold(page, 'Protect this account with a passkey');
    await page.getByRole('button', { name: 'Add a passkey and keep this device\'s key' }).click();
    await confirm(page, true);
    await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible();
    await unfold(page, 'Sign out');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await confirm(page, true);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();

    const before = world.recoverRequests.length;
    await context.route(`${KEYCHAIN}/api/recover/status`, route => route.fulfill({
      json: world.recoverRequests.length > before ? {status: 'running'} : {status: 'succeeded', result: { transaction_hash: '0xaaa' } },
    }));
    const oauth = await context.newPage();
    await oauth.goto('/');
    await oauth.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(oauth.locator('#status')).toHaveText(/Submitting your proof/);
    await expect.poll(() => world.recoverRequests.length).toBe(before + 1);
    expect(await vaultKeys(page)).toEqual(expect.arrayContaining(['pending-device', 'pending-account']));

    await page.getByRole('button', { name: 'Use a passkey' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' }).or(page.getByRole('alert'))).toBeVisible();
    expect(await vaultKeys(page)).toEqual(expect.arrayContaining(['pending-device', 'pending-account']));
  });
});
