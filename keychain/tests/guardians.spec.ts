// Guardians from the account page, in a real browser: a Starknet wallet extension becomes a
// guardian through the 48-hour proposal, the threshold is shown, a recovery in flight can be
// vetoed. The wallet is the same fake object the wallets test uses; it never signs here, since a
// guardian is proposed by the owner and only reveals its key.
import { expect, test, type Page } from '@playwright/test';
import { ec } from 'starknet';
import { OWNER_KINDS, guardianOpId, ownerCommitment } from '../../sdk/src';
import { CHAIN_ID, installFakes, newWorld, selectorOf, type World } from './fakes';

const WALLET_ADDRESS = '0x04a3b1e00000000000000000000000000000000000000000000000000000abcd';
const WALLET_KEY = '0x1f2e3d4c5b6a79880706050403020100f1e2d3c4b5a69788796a5b4c3d2e1f';
const WALLET_PUB = ec.starkCurve.getStarkKey(WALLET_KEY);

test.describe('guardians', () => {
  /** `locked`: the wallet holds `wallet_requestAccounts` open until `window.unlockWallet()`, as a locked extension's prompt does. */
  async function setup(page: Page, { locked = false } = {}): Promise<World> {
    const world = newWorld();
    world.walletContracts.set(BigInt(WALLET_ADDRESS), WALLET_PUB);
    await installFakes(page.context(), world);
    await page.context().addInitScript(
      ({ walletAddress, walletChain, locked }) => {
        let unlock: () => void = () => {};
        const unlocked = locked ? new Promise<void>((resolve) => { unlock = resolve; }) : Promise.resolve();
        (window as any).unlockWallet = () => unlock();
        (window as any).walletAccountRequests = 0;
        const wallet = {
          id: 'fakewallet', name: 'Fake Wallet', version: '1',
          async request({ type }: { type: string; params?: unknown }) {
            if (type === 'wallet_requestAccounts') {
              (window as any).walletAccountRequests++;
              await unlocked;
              return [walletAddress];
            }
            if (type === 'wallet_requestChainId') return walletChain;
            throw new Error(`unsupported ${type}`);
          },
        };
        (window as any).starknet_fakewallet = wallet;
      },
      { walletAddress: WALLET_ADDRESS, walletChain: CHAIN_ID, locked },
    );
    await page.goto('/');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible();
    return world;
  }
  async function confirm(page: Page) {
    const box = page.getByRole('alertdialog');
    await box.getByRole('button', { name: /^Yes/ }).click();
    await expect(box).toHaveCount(0);
  }
  const opIdHex = (id: string) => '0x' + BigInt(id).toString(16);

  test('a locked wallet extension does not hold up the account page: it is asked only when added', async ({ page }) => {
    const world = await setup(page, { locked: true });
    // The whole page is drawn, the wallet is offered, and it was not asked for anything.
    await expect(page.getByRole('heading', { name: 'Guardians' })).toBeVisible();
    await expect(page.getByText('Your account has no guardians.')).toBeVisible();
    const add = page.getByRole('button', { name: 'Add Fake Wallet (Starknet wallet) as a guardian' });
    await expect(add).toBeVisible();
    expect(await page.evaluate(() => (window as any).walletAccountRequests)).toBe(0);

    // Choosing it asks the wallet; once it answers, the guardian is proposed.
    await add.click();
    await confirm(page);
    await expect.poll(() => page.evaluate(() => (window as any).walletAccountRequests)).toBe(1);
    await expect(page.getByText('Fake Wallet shares its account…')).toBeVisible();
    await page.evaluate(() => (window as any).unlockWallet());
    await expect(page.getByText('Adding Fake Wallet (Starknet wallet) as a guardian is proposed; it can be completed in 48 hours.')).toBeVisible();
    expect(world.sponsorRequests[0]!.calls[0]!.selector).toBe(selectorOf('propose_add_guardian'));

    // After a reload the proposal is still shown, again without asking the wallet.
    await page.reload();
    await expect(page.getByText('Adding Fake Wallet (Starknet wallet) as a guardian is proposed; it can be completed in 48 hours.')).toBeVisible();
    await expect(add).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).walletAccountRequests)).toBe(0);
  });

  test('a Starknet wallet becomes a guardian after the timelock, the threshold is shown, and the owner vetoes a recovery', async ({ page }) => {
    const world = await setup(page);
    await expect(page.getByRole('heading', { name: 'Guardians' })).toBeVisible();
    await expect(page.getByText('Your account has no guardians.')).toBeVisible();

    await page.getByRole('button', { name: 'Add Fake Wallet (Starknet wallet) as a guardian' }).click();
    await confirm(page);
    await expect(page.getByText('Adding Fake Wallet (Starknet wallet) as a guardian is proposed; it can be completed in 48 hours.')).toBeVisible();
    const proposal = world.sponsorRequests[0]!;
    expect(proposal.endpoint).toBe('/api/wallet/sponsor');
    expect(proposal.calls[0]!.selector).toBe(selectorOf('propose_add_guardian'));
    expect(proposal.calls[0]!.data.map(BigInt)).toEqual([BigInt(OWNER_KINDS.STARK_SNIP12), 2n, BigInt(WALLET_PUB), BigInt(WALLET_ADDRESS), 1n]);
    // The wallet revealed its key without signing anything.
    expect(world.signatureChecks).toHaveLength(0);
    await expect(page.getByRole('button', { name: 'Add Fake Wallet (Starknet wallet) as a guardian' })).toHaveCount(0);

    // 48 hours later.
    const opId = opIdHex(guardianOpId({ add: { kind: OWNER_KINDS.STARK_SNIP12, pubkey: [WALLET_PUB, WALLET_ADDRESS], weight: 1 } }, 0));
    world.pendingOps.get(opId)!.validAfter = Math.floor(Date.now() / 1000) - 1;
    await page.reload();
    await page.getByRole('button', { name: 'Finish: adding fake wallet (starknet wallet) as a guardian' }).click();
    await expect(page.getByRole('cell', { name: 'Starknet wallet' })).toBeVisible();
    await expect(page.getByText('1 of 1 guardian must approve a recovery.')).toBeVisible();
    expect(world.sponsorRequests[1]!.calls[0]!.selector).toBe(selectorOf('execute_add_guardian'));
    expect(world.guardians).toEqual([{ kind: OWNER_KINDS.STARK_SNIP12.replace(/^0x0*/, '0x'), pubkey: [WALLET_PUB, WALLET_ADDRESS].map((f) => '0x' + BigInt(f).toString(16)), weight: 1 }]);
    await expect(page.getByRole('button', { name: 'Add Fake Wallet (Starknet wallet) as a guardian' })).toHaveCount(0);

    // A recovery the guardian started shows a banner; the owner cancels it.
    world.pendingRecovery = { readyAt: Math.floor(Date.now() / 1000) + 7 * 86400, newKind: OWNER_KINDS.STARK, newCommitment: ownerCommitment(OWNER_KINDS.STARK, ['0x777']), active: true };
    await page.reload();
    await expect(page.getByText('Your guardians started a recovery of this account onto a new device key.', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: 'Cancel this recovery' }).click();
    await confirm(page);
    await expect(page.getByRole('button', { name: 'Cancel this recovery' })).toHaveCount(0);
    expect(world.sponsorRequests[2]!.calls[0]!.selector).toBe(selectorOf('cancel_guardian_recovery'));
    expect(world.pendingRecovery.active).toBe(false);

    // Removing the guardian is a 24-hour proposal.
    await page.getByRole('button', { name: 'Remove' }).last().click();
    await confirm(page);
    await expect(page.getByText('Removing Starknet wallet (guardian 1) is proposed; it can be completed in 48 hours.')).toBeVisible();
    expect(world.sponsorRequests[3]!.calls[0]!.selector).toBe(selectorOf('propose_remove_guardian'));
  });

  test('a proposal is found whatever the proposal count, and dies with an owner change', async ({ page }) => {
    const world = await setup(page);
    // The account has made 40 proposals before this one: far past any fixed range of counts.
    world.proposalCount = 40;
    await page.getByRole('button', { name: 'Add Fake Wallet (Starknet wallet) as a guardian' }).click();
    await confirm(page);
    await expect(page.getByText('Adding Fake Wallet (Starknet wallet) as a guardian is proposed; it can be completed in 48 hours.')).toBeVisible();
    const opId = opIdHex(guardianOpId({ add: { kind: OWNER_KINDS.STARK_SNIP12, pubkey: [WALLET_PUB, WALLET_ADDRESS], weight: 1 } }, 40));
    expect(world.pendingOps.has(opId)).toBe(true);
    world.pendingOps.get(opId)!.validAfter = Math.floor(Date.now() / 1000) - 1;
    await page.reload();
    await expect(page.getByRole('button', { name: 'Finish: adding fake wallet (starknet wallet) as a guardian' })).toBeVisible();

    // The owner set changes: the proposal can no longer execute, so it is not offered.
    world.generation += 1;
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Guardians' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Finish: adding fake wallet (starknet wallet) as a guardian' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Add Fake Wallet (Starknet wallet) as a guardian' })).toBeVisible();
  });

  test('the threshold is offered as a number of guardians only when every guardian weighs 1', async ({ page }) => {
    const world = await setup(page);
    const guardian = (pubkey: string, weight: number) => ({ kind: '0x' + BigInt(OWNER_KINDS.STARK).toString(16), pubkey: [pubkey], weight });
    // Weights 2, 1, 1 with a threshold of 3: "2 of 3" would let the weight-2 guardian recover alone.
    world.guardians = [guardian('0x111', 2), guardian('0x222', 1), guardian('0x333', 1)];
    world.guardianThreshold = 3;
    await page.reload();
    await expect(page.getByText('a recovery needs approvals whose weights add up to 3, out of 4 for all of them', { exact: false })).toBeVisible();
    await expect(page.getByRole('columnheader', { name: 'Weight' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Require / })).toHaveCount(0);
    await expect(page.getByText('of 3 guardians must approve', { exact: false })).toHaveCount(0);

    // Every guardian at weight 1: the threshold is a count, and can be changed from here.
    world.guardians = [guardian('0x111', 1), guardian('0x222', 1), guardian('0x333', 1)];
    world.guardianThreshold = 2;
    await page.reload();
    await expect(page.getByText('2 of 3 guardians must approve a recovery.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Require 1 of 3' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Require 3 of 3' })).toBeVisible();
    await expect(page.getByRole('columnheader', { name: 'Weight' })).toHaveCount(0);
  });

  test('guardians after a removed one are still listed', async ({ page }) => {
    const world = await setup(page);
    // Slot 0 was removed on chain; the guardian in slot 1 stays in slot 1.
    world.guardians = [undefined, { kind: '0x' + BigInt(OWNER_KINDS.STARK_SNIP12).toString(16), pubkey: ['0x' + BigInt(WALLET_PUB).toString(16), '0x' + BigInt(WALLET_ADDRESS).toString(16)], weight: 1 }];
    world.guardianThreshold = 1;
    await page.reload();
    await expect(page.getByRole('cell', { name: 'Starknet wallet' })).toBeVisible();
    await expect(page.getByText('1 of 1 guardian must approve a recovery.')).toBeVisible();
  });
});
