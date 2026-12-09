// Wallets as owners, in a real browser: a Starknet wallet extension and an Ethereum wallet, both
// faked as the objects they inject into the page, signing in the test process the way the real
// ones sign in their extension. The chain and the backend are the fakes in tests/fakes.ts.
import { expect, test, type Page } from '@playwright/test';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { ec, typedData as snip12 } from 'starknet';
import { OWNER_KINDS, eip191Digest, evmPubkeyFelts, guardianOpId, hexToBytes, verifierOpId } from '../../sdk/src';
import { ACCOUNT, CHAIN_ID, KEYCHAIN, installFakes, newWorld, selectorOf, type World } from './fakes';

const WALLET_ADDRESS = '0x04a3b1e00000000000000000000000000000000000000000000000000000abcd';
const WALLET_KEY = '0x1f2e3d4c5b6a79880706050403020100f1e2d3c4b5a69788796a5b4c3d2e1f';
const WALLET_PUB = ec.starkCurve.getStarkKey(WALLET_KEY);
const ETH_KEY = hexToBytes('0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318');
const ETH_PUB = secp256k1.getPublicKey(ETH_KEY, false);
const ETH_ADDRESS = '0x' + Buffer.from(keccak_256(ETH_PUB.subarray(1)).subarray(12)).toString('hex');
const ETH_POINT = { x: BigInt('0x' + Buffer.from(ETH_PUB.subarray(1, 33)).toString('hex')), y: BigInt('0x' + Buffer.from(ETH_PUB.subarray(33)).toString('hex')) };
const EIP191_CLASS = '0x1919';

test.describe('wallets as owners', () => {
  async function setup(page: Page, options: { starknet?: boolean; ethereum?: boolean; walletChain?: string } = {}): Promise<World> {
    const world = newWorld();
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
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible();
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
    await page.getByRole('button', { name: 'Add Fake Wallet (Starknet wallet)', exact: true }).click();
    await confirm(page);
    await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible({ timeout: 15_000 });
    expect(world.sponsorRequests).toHaveLength(1);
    expect(world.sponsorRequests[0]!.endpoint).toBe('/api/wallet/sponsor');
    expect(world.sponsorRequests[0]!.calls[0]!.selector).toBe(selectorOf('add_owner_of_kind'));
    const owner = world.kindOwners[0]!;
    expect(BigInt(owner.kind)).toBe(BigInt(OWNER_KINDS.STARK_SNIP12));
    expect(owner.pubkey.map(BigInt)).toEqual([BigInt(WALLET_PUB), BigInt(WALLET_ADDRESS)]);
    await expect(page.getByRole('cell', { name: 'Starknet wallet' })).toBeVisible();
    // Already an owner: refused on the page, nothing sent.
    await page.getByRole('button', { name: 'Add Fake Wallet (Starknet wallet)', exact: true }).click();
    await confirm(page);
    await expect(page.getByText('This wallet is already an owner of your account.')).toBeVisible();
    expect(world.sponsorRequests).toHaveLength(1);
  });

  test('a Starknet wallet on another network is refused before anything is signed or sent', async ({ page }) => {
    const world = await setup(page, { ethereum: false, walletChain: '0x534e5f4d41494e' });
    await page.getByRole('button', { name: 'Add Fake Wallet (Starknet wallet)', exact: true }).click();
    await confirm(page);
    await expect(page.getByText('Fake Wallet is on another network.', { exact: false })).toBeVisible();
    expect(world.sponsorRequests).toHaveLength(0);
    expect(world.kindOwners).toHaveLength(0);
  });

  test('an Ethereum wallet: the account enables the EIP-191 verifier, waits out the timelock, then adds the wallet', async ({ page }) => {
    const world = await setup(page, { starknet: false });
    await expect(page.getByRole('heading', { name: 'Wallets' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add an Ethereum wallet', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Enable Ethereum wallets (48 hours)' }).click();
    await confirm(page);
    await expect(page.getByText('Ethereum wallets are being enabled on your account; the change can be completed in 48 hours.')).toBeVisible({ timeout: 15_000 });
    expect(world.sponsorRequests[0]!.endpoint).toBe('/api/wallet/sponsor');
    expect(world.sponsorRequests[0]!.calls[0]!.selector).toBe(selectorOf('propose_verifier_class'));
    expect(world.sponsorRequests[0]!.calls[0]!.data.map(BigInt)).toEqual([BigInt(OWNER_KINDS.EIP191_SECP256K1), BigInt(EIP191_CLASS)]);
    const opId = verifierOpId(OWNER_KINDS.EIP191_SECP256K1, EIP191_CLASS, 0);
    expect(world.pendingOps.has('0x' + BigInt(opId).toString(16))).toBe(true);
    // Still waiting: nothing to execute yet.
    await expect(page.getByRole('button', { name: 'Finish enabling Ethereum wallets' })).toHaveCount(0);

    // 48 hours later.
    world.pendingOps.get('0x' + BigInt(opId).toString(16))!.validAfter = Math.floor(Date.now() / 1000) - 1;
    await page.reload();
    await page.getByRole('button', { name: 'Finish enabling Ethereum wallets' }).click();
    await expect(page.getByRole('button', { name: 'Add an Ethereum wallet', exact: true })).toBeVisible({ timeout: 15_000 });
    expect(world.sponsorRequests[1]!.calls[0]!.selector).toBe(selectorOf('execute_verifier_class'));
    expect(world.sponsorRequests[1]!.calls[0]!.data.map(BigInt)).toEqual([BigInt(opId), BigInt(OWNER_KINDS.EIP191_SECP256K1), BigInt(EIP191_CLASS)]);
    expect(world.verifierClasses.get('0x' + BigInt(OWNER_KINDS.EIP191_SECP256K1).toString(16))).toBe(EIP191_CLASS);

    await page.getByRole('button', { name: 'Add an Ethereum wallet', exact: true }).click();
    await confirm(page);
    await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible({ timeout: 15_000 });
    expect(world.sponsorRequests[2]!.calls[0]!.selector).toBe(selectorOf('add_owner_of_kind'));
    const owner = world.kindOwners[0]!;
    expect(BigInt(owner.kind)).toBe(BigInt(OWNER_KINDS.EIP191_SECP256K1));
    expect(owner.pubkey.map(BigInt)).toEqual(evmPubkeyFelts(ETH_POINT).map(BigInt));
    await expect(page.getByRole('cell', { name: 'Ethereum wallet' })).toBeVisible();
  });

  test('an Ethereum wallet proposed as a guardian can still be finished after a reload', async ({ page }) => {
    const world = await setup(page, { starknet: false });
    world.verifierClasses.set('0x' + BigInt(OWNER_KINDS.EIP191_SECP256K1).toString(16), EIP191_CLASS);
    await page.reload();
    await page.getByRole('button', { name: 'Add an Ethereum wallet as a guardian' }).click();
    await confirm(page);
    await expect(page.getByText('Adding Ethereum wallet as a guardian is proposed', { exact: false })).toBeVisible();
    const pubkey = evmPubkeyFelts(ETH_POINT);
    const opId = '0x' + BigInt(guardianOpId({ add: { kind: OWNER_KINDS.EIP191_SECP256K1, pubkey, weight: 1 } }, 0)).toString(16);
    expect(world.pendingOps.has(opId)).toBe(true);

    // 48 hours later, in a fresh page: the wallet is not asked again, the proposal is still there.
    world.pendingOps.get(opId)!.validAfter = Math.floor(Date.now() / 1000) - 1;
    await page.reload();
    await page.getByRole('button', { name: 'Finish: adding ethereum wallet as a guardian' }).click();
    await expect(page.getByRole('cell', { name: 'Ethereum wallet' })).toBeVisible();
    expect(world.sponsorRequests.at(-1)!.calls[0]!.selector).toBe(selectorOf('execute_add_guardian'));
    expect(world.guardians.map((g) => g?.kind)).toEqual(['0x' + BigInt(OWNER_KINDS.EIP191_SECP256K1).toString(16)]);
    await expect(page.getByRole('button', { name: /^Finish: adding ethereum wallet/ })).toHaveCount(0);
  });
});
