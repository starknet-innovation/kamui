// Wallets as owners, in a real browser: a Starknet wallet extension and an Ethereum wallet, both
// faked as the objects they inject into the page, signing in the test process the way the real
// ones sign in their extension. The chain and the backend are the fakes in tests/fakes.ts.
import { expect, test, type Page } from '@playwright/test';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { ec, typedData as snip12 } from 'starknet';
import { OWNER_KINDS, eip191Digest, evmPubkeyFelts, guardianOpId, hexToBytes } from '../../sdk/src';
import { CHAIN_ID, KEYCHAIN, installFakes, signingIn, newWorld, selectorOf, unfold, type World } from './fakes';

const WALLET_ADDRESS = '0x04a3b1e00000000000000000000000000000000000000000000000000000abcd';
const WALLET_KEY = '0x1f2e3d4c5b6a79880706050403020100f1e2d3c4b5a69788796a5b4c3d2e1f';
const WALLET_PUB = ec.starkCurve.getStarkKey(WALLET_KEY);
const ETH_KEY = hexToBytes('0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318');
const ETH_PUB = secp256k1.getPublicKey(ETH_KEY, false);
const ETH_ADDRESS = '0x' + Buffer.from(keccak_256(ETH_PUB.subarray(1)).subarray(12)).toString('hex');
const ETH_POINT = { x: BigInt('0x' + Buffer.from(ETH_PUB.subarray(1, 33)).toString('hex')), y: BigInt('0x' + Buffer.from(ETH_PUB.subarray(33)).toString('hex')) };

test.describe('wallets as owners', () => {
  async function setup(page: Page, options: { starknet?: boolean; ethereum?: boolean; walletChain?: string; eip191Lookup?: World['eip191Lookup'] } = {}): Promise<World> {
    const world = newWorld();
    world.eip191Lookup = options.eip191Lookup;
    world.walletContracts.set(BigInt(WALLET_ADDRESS), WALLET_PUB);
    await installFakes(page.context(), world);
    // The wallets sign in the test process: the page's fake objects post what to sign.
    await page.context().route(`${KEYCHAIN}/__fake/stark-sign`, async (route) => {
      const data = route.request().postDataJSON();
      const { r, s } = ec.starkCurve.sign(snip12.getMessageHash(data, WALLET_ADDRESS), WALLET_KEY);
      await route.fulfill({ json: ['0x1', '0x0', WALLET_PUB, '0x' + r.toString(16), '0x' + s.toString(16)] });
    });
    await page.context().route(`${KEYCHAIN}/__fake/eth-sign`, async (route) => {
      const [hash32] = route.request().postDataJSON() as [string, string];
      // noble 2 hashes the message itself unless told not to: the digest is already keccak.
      const sig = secp256k1.sign(eip191Digest(hash32), ETH_KEY, { prehash: false, lowS: true, format: 'recovered' });
      const bytes = new Uint8Array(65);
      bytes.set(sig.subarray(1), 0);
      bytes[64] = 27 + sig[0]!;
      await route.fulfill({ json: '0x' + Buffer.from(bytes).toString('hex') });
    });
    await page.context().addInitScript(
      ({ starknet, ethereum, walletAddress, walletChain, ethAddress }) => {
        if (starknet) {
          const wallet = {
            id: 'fakewallet',
            name: 'Fake Wallet',
            version: '1',
            async request({ type, params }: { type: string; params?: unknown }) {
              if (type === 'wallet_requestAccounts') return [walletAddress];
              if (type === 'wallet_requestChainId') return walletChain;
              if (type === 'wallet_signTypedData') return (await fetch('/__fake/stark-sign', { method: 'POST', body: JSON.stringify(params) })).json();
              throw new Error(`unsupported ${type}`);
            },
          };
          // Announced the way wallets do, not only through window.starknet_*: the page must find both.
          window.addEventListener('starknet:requestWallets', () => window.dispatchEvent(new CustomEvent('starknet:announceWallet', { detail: wallet })));
        }
        if (ethereum) {
          (window as any).ethereum = {
            async request({ method, params }: { method: string; params?: unknown[] }) {
              if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [ethAddress];
              if (method === 'personal_sign') return (await fetch('/__fake/eth-sign', { method: 'POST', body: JSON.stringify(params) })).json();
              throw new Error(`unsupported ${method}`);
            },
          };
        }
      },
      { starknet: options.starknet ?? true, ethereum: options.ethereum ?? true, walletAddress: WALLET_ADDRESS, walletChain: options.walletChain ?? CHAIN_ID, ethAddress: ETH_ADDRESS },
    );
    await page.goto('/');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
    return world;
  }

  async function confirm(page: Page, yes = true) {
    const box = page.getByRole('alertdialog');
    await box.getByRole('button', { name: yes ? /^Yes/ : 'Cancel' }).click();
    await expect(box).toHaveCount(0);
  }

  test('a signed-in device adds a Starknet wallet as a co-owner', async ({ page }) => {
    const world = await setup(page, { ethereum: false });
    await expect(page.getByRole('heading', { name: 'Wallets' })).toBeVisible();
    await unfold(page, 'Wallets');
    await page.getByRole('button', { name: 'Add Fake Wallet (Starknet wallet)', exact: true }).click();
    await confirm(page);
    await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible({ timeout: 15_000 });
    expect(world.sponsorRequests).toHaveLength(1);
    expect(world.sponsorRequests[0]!.endpoint).toBe('/api/wallet/sponsor');
    expect(world.sponsorRequests[0]!.calls[0]!.selector).toBe(selectorOf('add_owner_of_kind'));
    const owner = world.kindOwners[0]!;
    expect(BigInt(owner.kind)).toBe(BigInt(OWNER_KINDS.STARK_SNIP12));
    expect(owner.pubkey.map(BigInt)).toEqual([BigInt(WALLET_PUB), BigInt(WALLET_ADDRESS)]);
    await unfold(page, 'Owners');
    await expect(page.getByRole('cell', { name: 'Starknet wallet' })).toBeVisible();
    // Already an owner: refused on the page, nothing sent.
    await page.getByRole('button', { name: 'Add Fake Wallet (Starknet wallet)', exact: true }).click();
    await confirm(page);
    await expect(page.getByText('This wallet is already an owner of your account.')).toBeVisible();
    expect(world.sponsorRequests).toHaveLength(1);
  });

  test('a Starknet wallet on another network is refused before anything is signed or sent', async ({ page }) => {
    const world = await setup(page, { ethereum: false, walletChain: '0x534e5f4d41494e' });
    await unfold(page, 'Wallets');
    await page.getByRole('button', { name: 'Add Fake Wallet (Starknet wallet)', exact: true }).click();
    await confirm(page);
    await expect(page.getByText('Fake Wallet is on another network.', { exact: false })).toBeVisible();
    expect(world.sponsorRequests).toHaveLength(0);
    expect(world.kindOwners).toHaveLength(0);
  });

  test('an account without an EIP-191 verifier offers only Starknet wallets', async ({ page }) => {
    const world = await setup(page, { eip191Lookup: 'unavailable' });
    await unfold(page, 'Wallets');
    await expect(page.getByText(/move to a new Kamui account with EIP-191 support/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add an Ethereum wallet', exact: true })).toHaveCount(0);
    await unfold(page, 'Guardians');
    await expect(page.getByRole('button', { name: 'Add an Ethereum wallet as a guardian', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Add Fake Wallet (Starknet wallet)', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add Fake Wallet (Starknet wallet) as a guardian', exact: true })).toBeVisible();
    expect(world.sponsorRequests).toHaveLength(0);
  });

  test('an EIP-191 lookup failure leaves account management available and can be retried', async ({ page }) => {
    const world = await setup(page, { eip191Lookup: 'failed' });
    await unfold(page, 'Wallets');
    await expect(page.getByText('Could not check Ethereum wallet support. Reload this page to try again.')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Owners (1 of 5)' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Sessions (0)' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add Fake Wallet (Starknet wallet)', exact: true })).toBeVisible();
    await unfold(page, 'Guardians');
    await expect(page.getByRole('button', { name: 'Add Fake Wallet (Starknet wallet) as a guardian', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add an Ethereum wallet', exact: true })).toHaveCount(0);
    await unfold(page, 'Guardians');
    await expect(page.getByRole('button', { name: 'Add an Ethereum wallet as a guardian', exact: true })).toHaveCount(0);
    expect(world.sponsorRequests).toHaveLength(0);

    world.eip191Lookup = undefined;
    await page.reload();
    await unfold(page, 'Wallets');
    await expect(page.getByRole('button', { name: 'Add an Ethereum wallet', exact: true })).toBeVisible();
    await unfold(page, 'Guardians');
    await expect(page.getByRole('button', { name: 'Add an Ethereum wallet as a guardian', exact: true })).toBeVisible();
  });

  test('a signed-in device adds an Ethereum wallet directly as a co-owner', async ({ page }) => {
    const world = await setup(page, { starknet: false });
    await expect(page.getByRole('heading', { name: 'Wallets' })).toBeVisible();
    await unfold(page, 'Wallets');
    await page.getByRole('button', { name: 'Add an Ethereum wallet', exact: true }).click();
    await confirm(page);
    await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible({ timeout: 15_000 });
    expect(world.sponsorRequests).toHaveLength(1);
    expect(world.sponsorRequests[0]!.endpoint).toBe('/api/wallet/sponsor');
    expect(world.sponsorRequests[0]!.calls[0]!.selector).toBe(selectorOf('add_owner_of_kind'));
    const owner = world.kindOwners[0]!;
    expect(BigInt(owner.kind)).toBe(BigInt(OWNER_KINDS.EIP191_SECP256K1));
    expect(owner.pubkey.map(BigInt)).toEqual(evmPubkeyFelts(ETH_POINT).map(BigInt));
    await unfold(page, 'Owners');
    await expect(page.getByRole('cell', { name: 'Ethereum wallet' })).toBeVisible();
  });

  test('an Ethereum wallet proposed as a guardian can still be finished after a reload', async ({ page }) => {
    const world = await setup(page, { starknet: false });
    await unfold(page, 'Guardians');
    await page.getByRole('button', { name: 'Add an Ethereum wallet as a guardian' }).click();
    await confirm(page);
    await expect(page.getByText('Adding Ethereum wallet as a guardian is proposed', { exact: false })).toBeVisible();
    const pubkey = evmPubkeyFelts(ETH_POINT);
    const opId = '0x' + BigInt(guardianOpId({ add: { kind: OWNER_KINDS.EIP191_SECP256K1, pubkey, weight: 1 } }, 0)).toString(16);
    expect(world.pendingOps.has(opId)).toBe(true);

    // 48 hours later, in a fresh page: the wallet is not asked again, the proposal is still there.
    world.pendingOps.get(opId)!.validAfter = Math.floor(Date.now() / 1000) - 1;
    await page.reload();
    await page.getByRole('button', { name: 'Finish: adding Ethereum wallet as a guardian' }).click();
    await expect(page.getByRole('cell', { name: 'Ethereum wallet' })).toBeVisible();
    expect(world.sponsorRequests.at(-1)!.calls[0]!.selector).toBe(selectorOf('execute_add_guardian'));
    expect(world.guardians.map((g) => g?.kind)).toEqual(['0x' + BigInt(OWNER_KINDS.EIP191_SECP256K1).toString(16)]);
    await expect(page.getByRole('button', { name: /^Finish: adding Ethereum wallet/ })).toHaveCount(0);
  });
});
