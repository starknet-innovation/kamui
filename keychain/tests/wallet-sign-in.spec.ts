// "Sign in with a Starknet wallet", where browser proving is off (Starknet mainnet): a Starknet
// wallet that already owns the account adds a key for this browser through /wallet/sponsor.
// The wallet is the fake object a wallet extension injects, signing in the test process.
import { expect, test, type Page } from '@playwright/test';
import { ec, typedData as snip12 } from 'starknet';
import { OWNER_ENVELOPE_TAG, OWNER_KINDS } from '../../sdk/src';
import { ACCOUNT, CHAIN_ID, KEYCHAIN, installFakes, newWorld, selectorOf, type World } from './fakes';

const WALLET_ADDRESS = '0x04a3b1e00000000000000000000000000000000000000000000000000000abcd';
const WALLET_KEY = '0x1f2e3d4c5b6a79880706050403020100f1e2d3c4b5a69788796a5b4c3d2e1f';
const WALLET_PUB = ec.starkCurve.getStarkKey(WALLET_KEY);
const STARK_OWNER = '0x1111';

type Options = { walletOwns?: boolean; rejectSignature?: boolean };

async function setup(page: Page, options: Options = {}): Promise<World> {
  const world = newWorld();
  world.deployed = true;
  world.owners = [STARK_OWNER];
  if (options.walletOwns ?? true) world.kindOwners = [{ kind: OWNER_KINDS.STARK_SNIP12, pubkey: [WALLET_PUB, WALLET_ADDRESS] }];
  world.walletContracts.set(BigInt(WALLET_ADDRESS), WALLET_PUB);
  await installFakes(page.context(), world);
  await page.context().route(`${KEYCHAIN}/config.json`, async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    await route.fulfill({ response, json: { ...config, chain: 'SN_MAIN', browserProving: false, proverReady: false, proverExecutor: '', proverRpcUrl: '' } });
  });
  await page.context().route(`${KEYCHAIN}/__fake/stark-sign`, async (route) => {
    if (options.rejectSignature) return route.fulfill({ status: 400, json: { error: 'User rejected the request' } });
    const data = route.request().postDataJSON();
    const { r, s } = ec.starkCurve.sign(snip12.getMessageHash(data, WALLET_ADDRESS), WALLET_KEY);
    await route.fulfill({ json: ['0x' + r.toString(16), '0x' + s.toString(16)] });
  });
  await page.context().addInitScript(
    ({ walletAddress, walletChain }) => {
      const wallet = {
        id: 'fakewallet',
        name: 'Fake Wallet',
        version: '1',
        async request({ type, params }: { type: string; params?: unknown }) {
          if (type === 'wallet_requestAccounts') return [walletAddress];
          if (type === 'wallet_requestChainId') return walletChain;
          if (type === 'wallet_signTypedData') {
            const response = await fetch('/__fake/stark-sign', { method: 'POST', body: JSON.stringify(params) });
            if (!response.ok) throw new Error((await response.json()).error);
            return response.json();
          }
          throw new Error(`unsupported ${type}`);
        },
      };
      window.addEventListener('starknet:requestWallets', () => window.dispatchEvent(new CustomEvent('starknet:announceWallet', { detail: wallet })));
    },
    { walletAddress: WALLET_ADDRESS, walletChain: CHAIN_ID },
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'Sign in with a Starknet wallet' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in with a Starknet wallet' })).toBeVisible();
  return world;
}

async function enterAccount(page: Page, account: string) {
  await page.getByLabel('Your Kamui account address').fill(account);
  await page.getByRole('button', { name: 'Continue with Fake Wallet' }).click();
}

const signed = (world: World) => world.sponsorRequests.length;

test.describe('sign in with a Starknet wallet (no browser proving)', () => {
  test('a wallet owner adds a key for this browser, after the page says what will happen', async ({ page }) => {
    const world = await setup(page);
    await enterAccount(page, ACCOUNT);
    await expect(page.getByRole('heading', { name: 'Add a key for this browser?' })).toBeVisible();
    await expect(page.getByText(`Account: 0x${BigInt(ACCOUNT).toString(16)}`)).toBeVisible();
    await expect(page.getByText('owner in slot 1')).toBeVisible();
    await expect(page.getByText(/^Key to add: 0x/)).toBeVisible();
    await expect(page.getByText('ends every session your apps have')).toBeVisible();
    expect(signed(world)).toBe(0);

    await page.getByRole('button', { name: 'Sign with Fake Wallet' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible();

    expect(world.sponsorRequests).toHaveLength(1);
    const [request] = world.sponsorRequests;
    expect(request!.endpoint).toBe('/api/wallet/sponsor');
    expect(BigInt(request!.account)).toBe(BigInt(ACCOUNT));
    // One call, add_owner_of_kind of a STARK key, signed by the wallet's slot as an owner envelope.
    expect(request!.calls).toHaveLength(1);
    expect(request!.calls[0]!.selector).toBe(selectorOf('add_owner_of_kind'));
    expect(BigInt(request!.calls[0]!.data[0]!)).toBe(BigInt(OWNER_KINDS.STARK));
    expect(request!.signature.slice(0, 3).map(BigInt)).toEqual([BigInt(OWNER_ENVELOPE_TAG), 1n, BigInt(OWNER_KINDS.STARK_SNIP12)]);
    const added = world.kindOwners.find((owner) => BigInt(owner.kind) === BigInt(OWNER_KINDS.STARK));
    expect(added).toBeDefined();
    expect(BigInt(added!.pubkey[0]!)).toBe(BigInt(request!.calls[0]!.data[2]!));
  });

  test('a wallet that is not an owner is refused before any signature', async ({ page }) => {
    const world = await setup(page, { walletOwns: false });
    await enterAccount(page, ACCOUNT);
    await expect(page.locator('.error')).toContainText('Fake Wallet is not an owner of this account');
    await expect(page.getByRole('button', { name: /^Sign with/ })).toHaveCount(0);
    expect(signed(world)).toBe(0);
  });

  test('a wrong account address is refused before any signature', async ({ page }) => {
    const world = await setup(page);
    await enterAccount(page, 'abc');
    await expect(page.locator('.error')).toContainText('Enter your Kamui account address');
    await enterAccount(page, WALLET_ADDRESS);
    await expect(page.locator('.error').last()).toContainText("That is Fake Wallet's own address");
    expect(signed(world)).toBe(0);
  });

  test('when the user rejects the signature nothing is sent or saved', async ({ page }) => {
    const world = await setup(page, { rejectSignature: true });
    await enterAccount(page, ACCOUNT);
    await page.getByRole('button', { name: 'Sign with Fake Wallet' }).click();
    await expect(page.locator('.error')).toContainText('Fake Wallet did not sign. Nothing was changed.');
    expect(signed(world)).toBe(0);
    expect(world.kindOwners).toHaveLength(1);
    await page.goto('/');
    await expect(page.getByRole('button', { name: 'Sign in with a Starknet wallet' })).toBeVisible();
  });

  test('when Kamui refuses to sponsor, nothing is saved', async ({ page }) => {
    const world = await setup(page);
    world.sponsorError = 'WALLET_CALL_NOT_ALLOWED';
    await enterAccount(page, ACCOUNT);
    await page.getByRole('button', { name: 'Sign with Fake Wallet' }).click();
    await expect(page.locator('.error')).toContainText('Kamui did not send the change (WALLET_CALL_NOT_ALLOWED)');
    expect(world.kindOwners).toHaveLength(1);
    await page.goto('/');
    await expect(page.getByRole('button', { name: 'Sign in with a Starknet wallet' })).toBeVisible();
  });
});
