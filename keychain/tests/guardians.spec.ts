// Guardians from the account page, in a real browser: a Starknet wallet extension becomes a
// guardian through the 48-hour proposal, the threshold is shown, a recovery in flight can be
// vetoed. The wallet is the same fake object the wallets test uses. It signs one probe message
// before it is proposed, checked here against its key, so a wallet whose approval a recovery would
// refuse (several signers) is never proposed; the account itself is not asked to check anything.
import { expect, test, type Page } from '@playwright/test';
import { ec, typedData as snip12 } from 'starknet';
import { OWNER_KINDS, guardianOpId, ownerCommitment } from '../../sdk/src';
import { CHAIN_ID, KEYCHAIN, installFakes, signingIn, newWorld, selectorOf, unfold, type World } from './fakes';

const WALLET_ADDRESS = '0x04a3b1e00000000000000000000000000000000000000000000000000000abcd';
const WALLET_KEY = '0x1f2e3d4c5b6a79880706050403020100f1e2d3c4b5a69788796a5b4c3d2e1f';
const WALLET_PUB = ec.starkCurve.getStarkKey(WALLET_KEY);
// The second signer of a multi-signer wallet (an Argent Shield guardian, a hardware signer).
const SHIELD_KEY = '0x02a2b2c2d2e2f303132333435363738393a3b3c3d3e3f4041424344454647';
const SHIELD_PUB = ec.starkCurve.getStarkKey(SHIELD_KEY);

test.describe('guardians', () => {
  /**
   * `locked`: the wallet holds `wallet_requestAccounts` open until `window.unlockWallet()`, as a
   * locked extension's prompt does. `multiSigner`: it signs with its owner key and a second signer,
   * as Argent with Shield does (`get_owner` still answers the owner key alone).
   */
  async function setup(page: Page, { locked = false, multiSigner = false } = {}): Promise<World> {
    const world = newWorld();
    world.walletContracts.set(BigInt(WALLET_ADDRESS), WALLET_PUB);
    await installFakes(page.context(), world);
    await page.context().route(`${KEYCHAIN}/__fake/stark-sign`, async (route) => {
      const hash = snip12.getMessageHash(route.request().postDataJSON(), WALLET_ADDRESS);
      const own = ec.starkCurve.sign(hash, WALLET_KEY);
      const felt = (n: bigint) => '0x' + n.toString(16);
      if (!multiSigner) return route.fulfill({ json: ['0x1', '0x0', WALLET_PUB, felt(own.r), felt(own.s)] });
      const shield = ec.starkCurve.sign(hash, SHIELD_KEY);
      await route.fulfill({ json: ['0x2', '0x0', WALLET_PUB, felt(own.r), felt(own.s), '0x0', SHIELD_PUB, felt(shield.r), felt(shield.s)] });
    });
    await page.context().addInitScript(
      ({ walletAddress, walletChain, locked }) => {
        let unlock: () => void = () => {};
        const unlocked = locked ? new Promise<void>((resolve) => { unlock = resolve; }) : Promise.resolve();
        (window as any).unlockWallet = () => unlock();
        (window as any).walletAccountRequests = 0;
        const wallet = {
          id: 'fakewallet', name: 'Fake Wallet', version: '1',
          async request({ type, params }: { type: string; params?: unknown }) {
            if (type === 'wallet_requestAccounts') {
              (window as any).walletAccountRequests++;
              await unlocked;
              return [walletAddress];
            }
            if (type === 'wallet_requestChainId') return walletChain;
            if (type === 'wallet_signTypedData') {
              (window as any).walletSignRequests = ((window as any).walletSignRequests ?? 0) + 1;
              return (await fetch('/__fake/stark-sign', { method: 'POST', body: JSON.stringify(params) })).json();
            }
            throw new Error(`unsupported ${type}`);
          },
        };
        (window as any).starknet_fakewallet = wallet;
      },
      { walletAddress: WALLET_ADDRESS, walletChain: CHAIN_ID, locked },
    );
    await page.goto('/');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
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
    await unfold(page, 'Guardians');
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
    await expect(page.getByText('Adding Fake Wallet (Starknet wallet) as a guardian is proposed; it can be completed in 48 hours (')).toBeVisible();
    expect(world.sponsorRequests[0]!.calls[0]!.selector).toBe(selectorOf('propose_add_guardian'));

    // After a reload the proposal is still shown, again without asking the wallet.
    await page.reload();
    await expect(page.getByText('Adding Fake Wallet (Starknet wallet) as a guardian is proposed; it can be completed in 48 hours (')).toBeVisible();
    await expect(add).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).walletAccountRequests)).toBe(0);
  });

  test('a wallet that signs with several keys is not proposed: its recovery approval would be refused', async ({ page }) => {
    const world = await setup(page, { multiSigner: true });
    const add = page.getByRole('button', { name: 'Add Fake Wallet (Starknet wallet) as a guardian' });
    await unfold(page, 'Guardians');
    await expect(add).toBeVisible();
    // Drawing the page did not ask the wallet to sign.
    expect(await page.evaluate(() => (window as any).walletSignRequests ?? 0)).toBe(0);
    await add.click();
    await confirm(page);
    await expect(page.getByText('Fake Wallet did not sign with its account\'s one signing key, so it could not approve a recovery and cannot be a guardian.', { exact: false })).toBeVisible();
    expect(await page.evaluate(() => (window as any).walletSignRequests)).toBe(1);
    expect(world.sponsorRequests).toHaveLength(0);
    await expect(page.getByText('Adding Fake Wallet (Starknet wallet) as a guardian is proposed', { exact: false })).toHaveCount(0);
  });

  test('a Starknet wallet becomes a guardian after the timelock, the threshold is shown, and the owner vetoes a recovery', async ({ page }) => {
    test.setTimeout(60_000); // About 7 seconds alone, and over 30 in WebKit on CI beside other tests.
    const world = await setup(page);
    await expect(page.getByRole('heading', { name: 'Guardians' })).toBeVisible();
    await unfold(page, 'Guardians');
    await expect(page.getByText('Your account has no guardians.')).toBeVisible();

    await page.getByRole('button', { name: 'Add Fake Wallet (Starknet wallet) as a guardian' }).click();
    await confirm(page);
    await expect(page.getByText('Adding Fake Wallet (Starknet wallet) as a guardian is proposed; it can be completed in 48 hours (')).toBeVisible();
    const proposal = world.sponsorRequests[0]!;
    expect(proposal.endpoint).toBe('/api/wallet/sponsor');
    expect(proposal.calls[0]!.selector).toBe(selectorOf('propose_add_guardian'));
    expect(proposal.calls[0]!.data.map(BigInt)).toEqual([BigInt(OWNER_KINDS.STARK_SNIP12), 2n, BigInt(WALLET_PUB), BigInt(WALLET_ADDRESS), 1n]);
    // The wallet signed its probe in the page, checked against its key; the account checked nothing.
    expect(await page.evaluate(() => (window as any).walletSignRequests)).toBe(1);
    expect(world.signatureChecks).toHaveLength(0);
    await expect(page.getByRole('button', { name: 'Add Fake Wallet (Starknet wallet) as a guardian' })).toHaveCount(0);

    // 48 hours later.
    const opId = opIdHex(guardianOpId({ add: { kind: OWNER_KINDS.STARK_SNIP12, pubkey: [WALLET_PUB, WALLET_ADDRESS], weight: 1 } }, 0));
    world.pendingOps.get(opId)!.validAfter = Math.floor(Date.now() / 1000) - 1;
    await page.reload();
    await page.getByRole('button', { name: 'Finish: adding Fake Wallet (Starknet wallet) as a guardian' }).click();
    await expect(page.getByRole('cell', { name: 'Starknet wallet' })).toBeVisible();
    await expect(page.getByText('1 of 1 guardian must approve a recovery.')).toBeVisible();
    expect(world.sponsorRequests[1]!.calls[0]!.selector).toBe(selectorOf('execute_add_guardian'));
    expect(world.guardians).toEqual([{ kind: OWNER_KINDS.STARK_SNIP12.replace(/^0x0*/, '0x'), pubkey: [WALLET_PUB, WALLET_ADDRESS].map((f) => '0x' + BigInt(f).toString(16)), weight: 1 }]);
    await expect(page.getByRole('button', { name: 'Add Fake Wallet (Starknet wallet) as a guardian' })).toHaveCount(0);

    // A recovery the guardian started is shown above the page; one click cancels it.
    world.pendingRecovery = { readyAt: Math.floor(Date.now() / 1000) + 7 * 86400, newKind: OWNER_KINDS.STARK, newCommitment: ownerCommitment(OWNER_KINDS.STARK, ['0x777']), active: true };
    await page.reload();
    await expect(page.getByRole('alert').filter({ hasText: 'Your guardians are recovering this account' })).toBeVisible();
    await page.getByRole('button', { name: 'Cancel this recovery' }).click();
    await expect(page.getByText('Recovery cancelled.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cancel this recovery' })).toHaveCount(0);
    expect(world.sponsorRequests[2]!.calls[0]!.selector).toBe(selectorOf('cancel_guardian_recovery'));
    expect(world.pendingRecovery.active).toBe(false);

    // It is the only guardian, so removing it is a 48-hour proposal.
    await unfold(page, 'Guardians');
    await page.getByRole('button', { name: 'Remove' }).last().click();
    await expect(page.getByRole('alertdialog').getByText('Remove this Starknet wallet as a guardian? It is your last one, so the removal takes 48 hours. After that no guardian can recover your account.', { exact: true })).toBeVisible();
    await confirm(page);
    await expect(page.getByText('Removing Starknet wallet (guardian 1) is proposed; it can be completed in 48 hours (')).toBeVisible();
    expect(world.sponsorRequests[3]!.calls[0]!.selector).toBe(selectorOf('propose_remove_guardian'));
  });

  test('a proposal is found whatever the proposal count, and dies with an owner change', async ({ page }) => {
    const world = await setup(page);
    // The account has made 40 proposals before this one: far past any fixed range of counts.
    world.proposalCount = 40;
    await unfold(page, 'Guardians');
    await page.getByRole('button', { name: 'Add Fake Wallet (Starknet wallet) as a guardian' }).click();
    await confirm(page);
    await expect(page.getByText('Adding Fake Wallet (Starknet wallet) as a guardian is proposed; it can be completed in 48 hours (')).toBeVisible();
    const opId = opIdHex(guardianOpId({ add: { kind: OWNER_KINDS.STARK_SNIP12, pubkey: [WALLET_PUB, WALLET_ADDRESS], weight: 1 } }, 40));
    expect(world.pendingOps.has(opId)).toBe(true);
    world.pendingOps.get(opId)!.validAfter = Math.floor(Date.now() / 1000) - 1;
    await page.reload();
    await expect(page.getByRole('button', { name: 'Finish: adding Fake Wallet (Starknet wallet) as a guardian' })).toBeVisible();

    // The owner set changes: the proposal can no longer execute, so it is not offered.
    world.generation += 1;
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Guardians' })).toBeVisible();
    await unfold(page, 'Guardians');
    await expect(page.getByRole('button', { name: 'Finish: adding Fake Wallet (Starknet wallet) as a guardian' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Add Fake Wallet (Starknet wallet) as a guardian' })).toBeVisible();
  });

  test('the threshold is offered as a number of guardians only when every guardian weighs 1', async ({ page }) => {
    const world = await setup(page);
    const guardian = (pubkey: string, weight: number) => ({ kind: '0x' + BigInt(OWNER_KINDS.STARK).toString(16), pubkey: [pubkey], weight });
    // Weights 2, 1, 1 with a threshold of 3: "2 of 3" would let the weight-2 guardian recover alone.
    world.guardians = [guardian('0x111', 2), guardian('0x222', 1), guardian('0x333', 1)];
    world.guardianThreshold = 3;
    await page.reload();
    await unfold(page, 'Guardians');
    await expect(page.getByText('a recovery needs approvals whose weights add up to 3, out of 4 for all of them', { exact: false })).toBeVisible();
    await expect(page.getByRole('columnheader', { name: 'Weight' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Require / })).toHaveCount(0);
    await expect(page.getByText('of 3 guardians must approve', { exact: false })).toHaveCount(0);

    // Every guardian at weight 1: the threshold is a count, and can be changed from here.
    world.guardians = [guardian('0x111', 1), guardian('0x222', 1), guardian('0x333', 1)];
    world.guardianThreshold = 2;
    await page.reload();
    await unfold(page, 'Guardians');
    await expect(page.getByText('2 of 3 guardians must approve a recovery.')).toBeVisible();
    // The checklist counts them.
    await expect(page.getByRole('listitem').filter({ hasText: '3 guardians can recover this account' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Require 1 of 3' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Require 3 of 3' })).toBeVisible();
    await expect(page.getByRole('columnheader', { name: 'Weight' })).toHaveCount(0);
  });

  test('removing a guardian the threshold needs lowers the threshold with it, and in that order', async ({ page }) => {
    const world = await setup(page);
    const guardian = (pubkey: string) => ({ kind: '0x' + BigInt(OWNER_KINDS.STARK).toString(16), pubkey: [pubkey], weight: 1 });
    world.guardians = [guardian('0x111'), guardian('0x222')];
    world.guardianThreshold = 2;
    await page.reload();
    await unfold(page, 'Guardians');
    await page.getByRole('row').filter({ hasText: '0x222' }).getByRole('button', { name: 'Remove' }).click();
    await expect(page.getByRole('alertdialog')).toContainText('Remove this device key as a guardian? Without it your other guardians could not reach the number who must approve, so this also proposes to require 1 of the 1 left, which takes 48 hours. Come back then and finish both together: with only the first one done, this guardian could start a recovery with fewer approvals.');
    await confirm(page);
    await expect(page.getByText('Removing device key (guardian 2) is proposed; it can be completed in 48 hours (')).toBeVisible();
    expect(world.sponsorRequests[0]!.calls.map((c) => c.selector)).toEqual(['propose_guardian_threshold', 'propose_remove_guardian'].map(selectorOf));

    // The removal's wait is over, the threshold's is not.
    const [lower, removal] = [...world.pendingOps.values()];
    removal!.validAfter = Math.floor(Date.now() / 1000) - 1;
    await page.reload();
    await expect(page.getByText('It can be completed once a recovery needs no more than 1 guardian: change that first.', { exact: false })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Finish: removing/ })).toHaveCount(0);

    // Both are over: one button completes both, the threshold first.
    lower!.validAfter = Math.floor(Date.now() / 1000) - 1;
    await page.reload();
    await expect(page.getByRole('button', { name: /^Finish: requiring/ })).toHaveCount(0);
    await page.getByRole('button', { name: 'Finish: removing device key (guardian 2) and requiring 1 to recover' }).click();
    await expect(page.getByText('1 of 1 guardian must approve a recovery.')).toBeVisible();
    expect(world.sponsorRequests[1]!.calls.map((c) => c.selector)).toEqual(['execute_guardian_threshold', 'execute_remove_guardian'].map(selectorOf));
  });

  test('with weighted guardians, the lower threshold a removal proposes is found again and finished', async ({ page }) => {
    const world = await setup(page);
    const guardian = (pubkey: string) => ({ kind: '0x' + BigInt(OWNER_KINDS.STARK).toString(16), pubkey: [pubkey], weight: 10 });
    world.guardians = [guardian('0x111'), guardian('0x222')];
    world.guardianThreshold = 20;
    await page.reload();
    await unfold(page, 'Guardians');
    await page.getByRole('row').filter({ hasText: '0x222' }).getByRole('button', { name: 'Remove' }).click();
    await expect(page.getByRole('alertdialog')).toContainText('this also proposes to require a total weight of 10');
    await confirm(page);
    await expect(page.getByText('Requiring a total weight of 10 of 20 to recover is proposed', { exact: false })).toBeVisible();
    for (const op of world.pendingOps.values()) op.validAfter = Math.floor(Date.now() / 1000) - 1;
    await page.reload();
    await page.getByRole('button', { name: 'Finish: removing device key (guardian 2) and requiring 10 to recover' }).click();
    await expect(page.getByText('Both changes completed.', { exact: false })).toBeVisible();
    expect(world.sponsorRequests[1]!.calls.map((c) => c.selector)).toEqual(['execute_guardian_threshold', 'execute_remove_guardian'].map(selectorOf));
    expect(BigInt(world.sponsorRequests[1]!.calls[0]!.data[1]!)).toBe(10n);
  });

  test('a removal that needs a lower threshold than the one proposed with it can still be finished', async ({ page }) => {
    test.setTimeout(60_000); // About 10 seconds alone, and up to 26 on CI beside other tests.
    const world = await setup(page);
    const guardian = (pubkey: string) => ({ kind: '0x' + BigInt(OWNER_KINDS.STARK).toString(16), pubkey: [pubkey], weight: 10 });
    world.guardians = [guardian('0x111'), guardian('0x222'), guardian('0x333')];
    world.guardianThreshold = 30;
    await page.reload();
    const remove = (key: string) => page.getByRole('row').filter({ hasText: key }).getByRole('button', { name: 'Remove' });
    const elapse = () => { for (const op of world.pendingOps.values()) op.validAfter = Math.floor(Date.now() / 1000) - 1; };
    // Two removals, which share the proposal of threshold 20.
    await unfold(page, 'Guardians');
    await remove('0x222').click();
    await confirm(page);
    await expect(page.getByText('Removing device key (guardian 2) is proposed', { exact: false })).toBeVisible();
    await expect(remove('0x222')).toHaveCount(0);
    await remove('0x333').click();
    await confirm(page);
    await expect(page.getByText('Removing device key (guardian 3) is proposed', { exact: false })).toBeVisible();
    expect(world.sponsorRequests[1]!.calls.map((c) => c.selector)).toEqual(['propose_remove_guardian'].map(selectorOf));
    elapse();
    await page.reload();
    await page.getByRole('button', { name: 'Finish: removing device key (guardian 2) and requiring 20 to recover' }).click();
    await expect(page.getByText('It can be completed once a recovery needs no more than 10 in total weight: change that first.', { exact: false })).toBeVisible();

    // The second one now needs threshold 10. Only that is proposed: the removal already is.
    await remove('0x333').click();
    await expect(page.getByRole('alertdialog')).toContainText('The removal of this device key is already proposed. Without it your other guardians could not reach the number who must approve, so this also proposes to require a total weight of 10, which takes 48 hours.');
    await confirm(page);
    await expect(page.getByText('Requiring a total weight of 10 of 20 to recover is proposed', { exact: false })).toBeVisible();
    expect(world.sponsorRequests[3]!.calls.map((c) => c.selector)).toEqual(['propose_guardian_threshold'].map(selectorOf));
    elapse();
    await page.reload();
    await page.getByRole('button', { name: 'Finish: removing device key (guardian 3) and requiring 10 to recover' }).click();
    await expect(page.getByText('Both changes completed.', { exact: false })).toBeVisible();
    expect(world.guardians.filter(Boolean)).toHaveLength(1);
  });

  test('a guardian who became the last one goes 48 hours after the proposal, not 24', async ({ page }) => {
    const world = await setup(page);
    const guardian = (pubkey: string) => ({ kind: '0x' + BigInt(OWNER_KINDS.STARK).toString(16), pubkey: [pubkey], weight: 1 });
    world.guardians = [guardian('0x111'), guardian('0x222')];
    world.guardianThreshold = 1;
    await page.reload();
    await unfold(page, 'Guardians');
    await page.getByRole('row').filter({ hasText: '0x222' }).getByRole('button', { name: 'Remove' }).click();
    await expect(page.getByRole('alertdialog').getByText('Remove this device key as a guardian? The removal takes 24 hours.', { exact: true })).toBeVisible();
    await confirm(page);
    await expect(page.getByText('Removing device key (guardian 2) is proposed', { exact: false })).toBeVisible();
    const op = [...world.pendingOps.values()][0]!;
    op.proposedAt = Math.floor(Date.now() / 1000) - 25 * 3600;
    op.validAfter = op.proposedAt + 24 * 3600;
    await page.reload();
    await expect(page.getByRole('button', { name: 'Finish: removing device key (guardian 2)' })).toBeVisible();
    world.guardians[0] = undefined;
    await page.reload();
    await expect(page.getByText('Removing device key (guardian 2) is proposed; it can be completed in 23 hours (')).toBeVisible();
  });

  test('guardians after a removed one are still listed', async ({ page }) => {
    const world = await setup(page);
    // Slot 0 was removed on chain; the guardian in slot 1 stays in slot 1.
    world.guardians = [undefined, { kind: '0x' + BigInt(OWNER_KINDS.STARK_SNIP12).toString(16), pubkey: ['0x' + BigInt(WALLET_PUB).toString(16), '0x' + BigInt(WALLET_ADDRESS).toString(16)], weight: 1 }];
    world.guardianThreshold = 1;
    await page.reload();
    await unfold(page, 'Guardians');
    await expect(page.getByRole('cell', { name: 'Starknet wallet' })).toBeVisible();
    await expect(page.getByText('1 of 1 guardian must approve a recovery.')).toBeVisible();
  });
});
