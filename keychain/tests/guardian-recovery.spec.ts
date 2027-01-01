// Guardian recovery from a device that lost every owner: a Starknet wallet extension that is the
// account's only guardian approves a recovery onto a key made here, the backend relays it, and
// after the delay this device completes it and is signed in with the new key.
import { expect, test, type Page } from '@playwright/test';
import { ec, typedData as snip12 } from 'starknet';
import { GUARDIAN_FINALIZE_WINDOW_SECONDS, GUARDIAN_RECOVERY_DELAY_SECONDS, OWNER_KINDS } from '../../sdk/src';
import { ACCOUNT, CHAIN_ID, KEYCHAIN, RPC, installFakes, signingIn, landHeldInitiation, moreWaysToSignIn, newWorld, unfold, type World } from './fakes';

const WALLET_ADDRESS = '0x04a3b1e00000000000000000000000000000000000000000000000000000abcd';
const WALLET_KEY = '0x1f2e3d4c5b6a79880706050403020100f1e2d3c4b5a69788796a5b4c3d2e1f';
const WALLET_PUB = ec.starkCurve.getStarkKey(WALLET_KEY);

test.describe('guardian recovery', () => {
  async function setup(page: Page): Promise<World> {
    const world = newWorld();
    // The account exists, owned by a key this browser never had; the wallet is its one guardian.
    world.deployed = true;
    world.owners = ['0x5151'];
    world.guardians = [{ kind: '0x' + BigInt(OWNER_KINDS.STARK_SNIP12).toString(16), pubkey: ['0x' + BigInt(WALLET_PUB).toString(16), '0x' + BigInt(WALLET_ADDRESS).toString(16)], weight: 1 }];
    world.guardianThreshold = 1;
    world.walletContracts.set(BigInt(WALLET_ADDRESS), WALLET_PUB);
    await installFakes(page.context(), world);
    await page.context().route(`${KEYCHAIN}/__fake/stark-sign`, async (route) => {
      const data = route.request().postDataJSON();
      const { r, s } = ec.starkCurve.sign(snip12.getMessageHash(data, WALLET_ADDRESS), WALLET_KEY);
      await route.fulfill({ json: ['0x1', '0x0', WALLET_PUB, '0x' + r.toString(16), '0x' + s.toString(16)] });
    });
    await page.context().addInitScript(
      ({ walletAddress, walletChain }) => {
        (window as any).starknet_fakewallet = {
          id: 'fakewallet', name: 'Fake Wallet', version: '1',
          async request({ type, params }: { type: string; params?: unknown }) {
            if (type === 'wallet_requestAccounts') return [walletAddress];
            if (type === 'wallet_requestChainId') return walletChain;
            if (type === 'wallet_signTypedData') return (await fetch('/__fake/stark-sign', { method: 'POST', body: JSON.stringify(params) })).json();
            throw new Error(`unsupported ${type}`);
          },
        };
      },
      { walletAddress: WALLET_ADDRESS, walletChain: CHAIN_ID },
    );
    await page.goto('/');
    return world;
  }

  test('the guardian in this browser approves, the backend relays, and after the delay the device signs in with its new key', async ({ page }) => {
    const world = await setup(page);
    await moreWaysToSignIn(page);
    await page.getByRole('button', { name: 'Recover with a guardian' }).click();
    await page.getByLabel('Account address').fill(ACCOUNT);
    await page.getByRole('button', { name: 'Find the guardians' }).click();
    await expect(page.getByText('1 guardian; 1 must approve.')).toBeVisible();
    await expect(page.getByText('Guardian 1: Starknet wallet (Fake Wallet (Starknet wallet), in this browser)')).toBeVisible();
    await page.getByRole('button', { name: 'Approve and start the recovery' }).click();
    await expect(page.getByRole('heading', { name: 'Recovery in progress' })).toBeVisible();
    // The three steps, the first done, and why the button does not work yet.
    await expect(page.locator('.checklist .checked')).toHaveText(['Done: Your guardians approved']);
    await expect(page.getByRole('listitem').filter({ hasText: 'Seven days of waiting, until ' })).toBeVisible();
    await expect(page.getByRole('listitem').filter({ hasText: 'Complete it here before ' })).toBeVisible();
    await expect(page.getByText('This button works when the wait ends.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Complete the recovery' })).toBeDisabled();
    const started = world.guardianRecoveryRequests[0]!;
    expect(started.action).toBe('initiate');
    expect(BigInt(started.newKind)).toBe(BigInt(OWNER_KINDS.STARK));
    expect(started.approvals).toHaveLength(1);
    expect(started.approvals[0].guardianId).toBe(0);
    expect(started.approvals[0].signature).toHaveLength(2);
    expect(started.expiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000));
    const newKey = started.newPubkey[0] as string;
    // The wallet signed the recovery hash wrapped in Kamui's Approval typed data; its key is a Stark key.
    expect(BigInt(newKey)).not.toBe(BigInt(WALLET_PUB));

    // Nothing to complete yet; the sign-in page remembers the recovery.
    await page.reload();
    await expect(page.getByText(`A guardian recovery of the account`, { exact: false })).toBeVisible();
    await page.getByRole('button', { name: 'Continue the guardian recovery' }).click();
    await expect(page.getByRole('button', { name: 'Check again' })).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Complete the recovery' })).toBeDisabled();

    // Seven days later. The page that can complete it can also look again first.
    world.pendingRecovery!.readyAt = Math.floor(Date.now() / 1000) - 1;
    await page.getByRole('button', { name: 'Check again' }).click();
    await expect(page.locator('.checklist .checked')).toHaveCount(2);
    await expect(page.getByRole('button', { name: 'Complete the recovery' })).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Check again' })).toBeVisible();
    await page.getByRole('button', { name: 'Complete the recovery' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
    expect(world.guardianRecoveryRequests[1]!.action).toBe('finalize');
    expect(world.owners.map(BigInt)).toContain(BigInt(newKey));
    await unfold(page, 'Owners');
    await expect(page.getByRole('cell', { name: 'this device' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible();

    // The recovery added a key and removed none: the owner from before is pointed at, with its Remove.
    await expect(page.getByText('Recovery complete: this device\'s key is now an owner of your account', { exact: false })).toBeVisible();
    const note = page.locator('.warn', { hasText: 'This device got into your account through a guardian recovery' });
    await expect(note).toContainText('The owner from before is still listed and can still sign for your account: remove the ones you no longer hold.');
    await expect(note.getByRole('button', { name: 'Remove' })).toHaveCount(1);
    await note.getByRole('button', { name: 'Remove' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Yes, remove it' }).click();
    await expect(page.getByRole('heading', { name: 'Owners (1 of 5)' })).toBeVisible();
    await expect(page.getByText('Owner removed. Every session on your account has ended.', { exact: false })).toBeVisible();
    expect(world.owners.map(BigInt)).toEqual([BigInt(newKey)]);
    await expect(page.getByText('This device got into your account through a guardian recovery', { exact: false })).toHaveCount(0);
  });

  test('after a cancel in this browser, a guardian recovery completed here is not announced as somebody else\'s', async ({ page }) => {
    const world = await setup(page);
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
    world.pendingOverride = { readyAt: Math.floor(Date.now() / 1000) + 6 * 86_400, newKey: '0x777', count: 0 };
    await page.goto('/');
    await page.getByRole('button', { name: 'Cancel this recovery' }).click();
    await expect(page.getByText('Recovery cancelled.')).toBeVisible();
    await unfold(page, 'Sign out');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: /^Yes/ }).click();

    world.recoveryDelayElapsed = true;
    await moreWaysToSignIn(page);
    await page.getByRole('button', { name: 'Recover with a guardian' }).click();
    await page.getByLabel('Account address').fill(ACCOUNT);
    await page.getByRole('button', { name: 'Find the guardians' }).click();
    await page.getByRole('button', { name: 'Approve and start the recovery' }).click();
    await page.getByRole('button', { name: 'Complete the recovery' }).click();
    await expect(page.getByText('Recovery complete:', { exact: false })).toBeVisible(signingIn);
    await expect(page.locator('.recovery-notice')).toBeEmpty();
  });

  test('the note about the owners from before can be dismissed, and stays dismissed', async ({ page }) => {
    const world = await setup(page);
    world.recoveryDelayElapsed = true;
    await moreWaysToSignIn(page);
    await page.getByRole('button', { name: 'Recover with a guardian' }).click();
    await page.getByLabel('Account address').fill(ACCOUNT);
    await page.getByRole('button', { name: 'Find the guardians' }).click();
    await page.getByRole('button', { name: 'Approve and start the recovery' }).click();
    await page.getByRole('button', { name: 'Complete the recovery' }).click();
    await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible();
    await expect(page.getByText('This device got into your account through a guardian recovery', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: 'Dismiss, I still hold them' }).click();
    await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible();
    await expect(page.getByText('This device got into your account through a guardian recovery', { exact: false })).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible();
    await expect(page.getByText('This device got into your account through a guardian recovery', { exact: false })).toHaveCount(0);
    // The owners table itself still offers the removal.
    await unfold(page, 'Owners');
    await expect(page.getByRole('row').filter({ hasText: 'Device key' }).getByRole('button', { name: 'Remove' })).toHaveCount(1);
  });

  test('when Starknet cannot be read, the recovery page still says when the recovery can be completed, from what this device kept', async ({ page }) => {
    const world = await setup(page);
    await moreWaysToSignIn(page);
    await page.getByRole('button', { name: 'Recover with a guardian' }).click();
    await page.getByLabel('Account address').fill(ACCOUNT);
    await page.getByRole('button', { name: 'Find the guardians' }).click();
    await page.getByRole('button', { name: 'Approve and start the recovery' }).click();
    await expect(page.getByText('Your guardians approved')).toBeVisible();

    // The node stops answering.
    const down = (route: import('@playwright/test').Route) => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"down"}' });
    await page.context().route(`${RPC}/**`, down);
    await page.reload();
    await page.getByRole('button', { name: 'Continue the guardian recovery' }).click();
    await expect(page.getByRole('heading', { name: 'Recovery in progress' })).toBeVisible();
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.getByText('The guardians approved. The recovery can be completed in 7 days (', { exact: false })).toBeVisible();
    await expect(page.getByText('once Starknet can be read again', { exact: false })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Complete the recovery' })).toHaveCount(0);

    // It answers again: checking again reads the account.
    await page.context().unroute(`${RPC}/**`, down);
    await page.getByRole('button', { name: 'Check again' }).click();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByText('An owner who still has access can cancel.', { exact: false })).toBeVisible();
    expect(world.guardianRecoveryRequests).toHaveLength(1);
  });

  test('a recovery started less than 12 hours ago is said before the guardians are asked to sign', async ({ page }) => {
    const world = await setup(page);
    // The last one was cancelled by an owner an hour ago; the account refuses another for 11 hours.
    world.lastInitiatedAt = Math.floor(Date.now() / 1000) - 3600;
    await moreWaysToSignIn(page);
    await page.getByRole('button', { name: 'Recover with a guardian' }).click();
    await page.getByLabel('Account address').fill(ACCOUNT);
    await page.getByRole('button', { name: 'Find the guardians' }).click();
    await expect(page.getByText('A recovery of this account was started less than 12 hours ago, and the account refuses another until then. Your guardians can approve one in 11 hours (', { exact: false })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve and start the recovery' })).toHaveCount(0);
    expect(world.guardianRecoveryRequests).toHaveLength(0);
  });

  test('once the key made here is an owner, it is never deleted: giving up is refused and then not offered', async ({ page }) => {
    const world = await setup(page);
    await moreWaysToSignIn(page);
    await page.getByRole('button', { name: 'Recover with a guardian' }).click();
    await page.getByLabel('Account address').fill(ACCOUNT);
    await page.getByRole('button', { name: 'Find the guardians' }).click();
    await page.getByRole('button', { name: 'Approve and start the recovery' }).click();
    await expect(page.getByText('Your guardians approved')).toBeVisible();
    const newKey = world.guardianRecoveryRequests[0]!.newPubkey[0] as string;

    // Completed from another tab while this page still shows it in flight: the key made here is
    // now the account's only owner.
    world.pendingRecovery!.active = false;
    world.recoveryNonce += 1;
    world.owners = ['0x' + BigInt(newKey).toString(16)];
    await page.getByRole('button', { name: 'Give up this recovery' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Yes, give it up' }).click();
    await expect(page.getByText('The recovery is complete: the key made here is now an owner of the account, so it is kept.', { exact: false })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Give up this recovery' })).toHaveCount(0);

    // The key is still here, and a completed recovery offers only opening the account.
    await page.reload();
    await page.getByRole('button', { name: 'Continue the guardian recovery' }).click();
    await expect(page.getByText('The recovery is complete: this device\'s key is an owner of the account. The keys of lost devices are still owners too: open the account and remove them.', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Give up this recovery' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Open the account' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible();
    await unfold(page, 'Owners');
    await expect(page.getByRole('cell', { name: 'this device' })).toBeVisible();
  });

  test('an account without guardians is told so and nothing is sent', async ({ page }) => {
    const world = await setup(page);
    world.guardians = [];
    await moreWaysToSignIn(page);
    await page.getByRole('button', { name: 'Recover with a guardian' }).click();
    await page.getByLabel('Account address').fill(ACCOUNT);
    await page.getByRole('button', { name: 'Find the guardians' }).click();
    await expect(page.getByText('This account has no guardians', { exact: false })).toBeVisible();
    expect(world.guardianRecoveryRequests).toHaveLength(0);
  });

  test('the new key is kept before the initiation is sent, so a lost answer does not lose it', async ({ page }) => {
    const world = await setup(page);
    world.initiationAnswerLost = true;
    await moreWaysToSignIn(page);
    await page.getByRole('button', { name: 'Recover with a guardian' }).click();
    await page.getByLabel('Account address').fill(ACCOUNT);
    await page.getByRole('button', { name: 'Find the guardians' }).click();
    await page.getByRole('button', { name: 'Approve and start the recovery' }).click();
    // The relay's answer never came, but the recovery is on chain: the page reads it back.
    await expect(page.getByRole('heading', { name: 'Recovery in progress' })).toBeVisible();
    await expect(page.getByRole('alert')).toContainText('The recovery request may still be on its way');
    await expect(page.getByRole('button', { name: 'Check again' })).toBeVisible();
    const newKey = world.guardianRecoveryRequests[0]!.newPubkey[0] as string;

    await page.reload();
    await page.getByRole('button', { name: 'Continue the guardian recovery' }).click();
    await expect(page.getByRole('button', { name: 'Check again' })).toBeVisible();
    world.pendingRecovery!.readyAt = Math.floor(Date.now() / 1000) - 1;
    await page.getByRole('button', { name: 'Check again' }).click();
    await page.getByRole('button', { name: 'Complete the recovery' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
    expect(world.owners.map(BigInt)).toContain(BigInt(newKey));
  });

  test('two wallet extensions that expose the same guardian count it once and send one approval', async ({ page }) => {
    const world = await setup(page);
    // A second extension (another id) on the same Starknet account, and a threshold of two that
    // the one guardian present cannot reach by being found twice.
    await page.context().addInitScript(() => {
      const first = (window as any).starknet_fakewallet;
      (window as any).starknet_otherwallet = { ...first, id: 'otherwallet', name: 'Other Wallet', request: (args: any) => first.request(args) };
    });
    await page.reload();
    world.guardians.push({ kind: '0x' + BigInt(OWNER_KINDS.STARK_SNIP12).toString(16), pubkey: ['0x9999', '0x8888'], weight: 1 });
    world.guardianThreshold = 2;
    await moreWaysToSignIn(page);
    await page.getByRole('button', { name: 'Recover with a guardian' }).click();
    await page.getByLabel('Account address').fill(ACCOUNT);
    await page.getByRole('button', { name: 'Find the guardians' }).click();
    await expect(page.getByRole('heading', { name: 'Ask your guardians' })).toBeVisible();
    await page.getByRole('button', { name: 'Approve with a wallet on this device' }).click();
    await expect(page.getByRole('heading', { name: '1 of 2 approvals' })).toBeVisible();
    expect(world.guardianRecoveryRequests).toHaveLength(0);

    // At a threshold the guardian reaches alone, it approves once.
    world.guardianThreshold = 1;
    await page.getByRole('button', { name: 'Stop asking' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Yes, stop asking' }).click();
    await moreWaysToSignIn(page);
    await page.getByRole('button', { name: 'Recover with a guardian' }).click();
    await page.getByLabel('Account address').fill(ACCOUNT);
    await page.getByRole('button', { name: 'Find the guardians' }).click();
    await page.getByRole('button', { name: 'Approve and start the recovery' }).click();
    await expect(page.getByText('Your guardians approved')).toBeVisible();
    expect(world.guardianRecoveryRequests).toHaveLength(1);
    expect(world.guardianRecoveryRequests[0]!.approvals.map((a: { guardianId: number }) => a.guardianId)).toEqual([0]);
  });

  test('an initiation whose answer was lost before it landed keeps the key until the chain settles it', async ({ page }) => {
    const world = await setup(page);
    world.initiationHeld = true;
    await moreWaysToSignIn(page);
    await page.getByRole('button', { name: 'Recover with a guardian' }).click();
    await page.getByLabel('Account address').fill(ACCOUNT);
    await page.getByRole('button', { name: 'Find the guardians' }).click();
    await page.getByRole('button', { name: 'Approve and start the recovery' }).click();
    await expect(page.getByRole('alert')).toContainText('The recovery request may still be on its way');
    // Nothing on chain yet, but the initiation may still land: no "Start over", only checking again.
    await expect(page.getByText('The account does not show this recovery yet', { exact: false })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Start over' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Check again' })).toBeVisible();
    // Giving up asks first, and saying no keeps the key.
    await page.getByRole('button', { name: 'Give up this recovery' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
    await page.reload();
    // The initiation can land between the pending and nonce reads. The nonce
    // at a newer tip must not settle an empty pending slot from block 0x1.
    const blocks: unknown[] = [];
    await page.route(`${RPC}/**`, async (route) => {
      if (route.request().method() === 'POST') {
        const body = route.request().postDataJSON();
        for (const call of Array.isArray(body) ? body : [body]) {
          if (call.method === 'starknet_call') blocks.push(call.params.block_id ?? call.params[1]);
        }
      }
      await route.fallback();
    });
    await page.getByRole('button', { name: 'Continue the guardian recovery' }).click();
    await expect(page.getByText('The account does not show this recovery yet', { exact: false })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Start over' })).toHaveCount(0);

    expect(blocks).toEqual(Array(3).fill({ block_hash: '0x1' }));

    // It lands after all: the key kept here completes it.
    const newKey = world.heldInitiation.newPubkey[0] as string;
    landHeldInitiation(world);
    await page.getByRole('button', { name: 'Check again' }).click();
    await expect(page.getByText('Your guardians approved')).toBeVisible();
    world.pendingRecovery!.readyAt = Math.floor(Date.now() / 1000) - 1;
    await page.getByRole('button', { name: 'Check again' }).click();
    await page.getByRole('button', { name: 'Complete the recovery' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
    expect(world.owners.map(BigInt)).toContain(BigInt(newKey));
  });

  test('an initiation that never landed is let go once its approvals expired on chain', async ({ page }) => {
    const world = await setup(page);
    world.initiationHeld = true;
    await moreWaysToSignIn(page);
    await page.getByRole('button', { name: 'Recover with a guardian' }).click();
    await page.getByLabel('Account address').fill(ACCOUNT);
    await page.getByRole('button', { name: 'Find the guardians' }).click();
    await page.getByRole('button', { name: 'Approve and start the recovery' }).click();
    await expect(page.getByRole('button', { name: 'Check again' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Start over' })).toHaveCount(0);
    // An hour later on chain: the approvals expired, the account would refuse it in any block.
    world.chainTimeOffset = 3600;
    await page.getByRole('button', { name: 'Check again' }).click();
    await expect(page.getByText('This recovery is not in flight', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: 'Start over' }).click();
    await expect(page.getByRole('heading', { name: 'Recover with a guardian' })).toBeVisible();
    landHeldInitiation(world);
    expect(world.pendingRecovery?.active ?? false).toBe(false);
  });

  test('a relay the backend refused sends nothing, so the key is dropped and the page stays', async ({ page }) => {
    const world = await setup(page);
    world.guardianThreshold = 1;
    // The fake account refuses approvals shorter than two felts: make the backend refuse.
    await page.context().route(`${KEYCHAIN}/api/recovery/guardian`, (route) => route.fulfill({ status: 400, json: { error: 'GUARDIAN_REFUSED' } }));
    await moreWaysToSignIn(page);
    await page.getByRole('button', { name: 'Recover with a guardian' }).click();
    await page.getByLabel('Account address').fill(ACCOUNT);
    await page.getByRole('button', { name: 'Find the guardians' }).click();
    await page.getByRole('button', { name: 'Approve and start the recovery' }).click();
    await expect(page.getByRole('alert')).toContainText('The recovery was not sent. Your account refused this recovery step');
    await expect(page.getByRole('heading', { name: 'Recover with a guardian' })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('button', { name: 'Continue the guardian recovery' })).toHaveCount(0);
    expect(world.pendingRecovery).toBeUndefined();
  });

  test('a recovery whose finalization window closed is cleared through the backend before a new one starts', async ({ page }) => {
    const world = await setup(page);
    await moreWaysToSignIn(page);
    await page.getByRole('button', { name: 'Recover with a guardian' }).click();
    await page.getByLabel('Account address').fill(ACCOUNT);
    await page.getByRole('button', { name: 'Find the guardians' }).click();
    await page.getByRole('button', { name: 'Approve and start the recovery' }).click();
    await expect(page.getByRole('button', { name: 'Check again' })).toBeVisible();

    // Fourteen days and a second later: the seven-day delay and the seven-day window are both over.
    world.pendingRecovery!.readyAt = Math.floor(Date.now() / 1000) - GUARDIAN_FINALIZE_WINDOW_SECONDS - 1;
    await page.getByRole('button', { name: 'Check again' }).click();
    await expect(page.getByText('The time to complete this recovery has run out', { exact: false })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Complete the recovery' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Clear it and start over' }).click();
    await expect(page.getByRole('heading', { name: 'Recover with a guardian' })).toBeVisible();
    expect(world.guardianRecoveryRequests.map((r) => r.action)).toEqual(['initiate', 'clear']);
    expect(world.pendingRecovery!.active).toBe(false);

    // An expired recovery another device started is offered for clearing too.
    world.pendingRecovery = { ...world.pendingRecovery!, readyAt: Math.floor(Date.now() / 1000) - GUARDIAN_RECOVERY_DELAY_SECONDS - GUARDIAN_FINALIZE_WINDOW_SECONDS, active: true };
    await page.getByLabel('Account address').fill(ACCOUNT);
    await page.getByRole('button', { name: 'Find the guardians' }).click();
    await page.getByRole('button', { name: 'Clear it' }).click();
    await expect(page.getByRole('button', { name: 'Find the guardians' })).toBeVisible();
    expect(world.guardianRecoveryRequests.map((r) => r.action)).toEqual(['initiate', 'clear', 'clear']);
  });

  test('dismissing the recovery notice in a stale tab preserves sign-out', async ({ page, context }) => {
    const world = await setup(page);
    world.recoveryDelayElapsed = true;
    await moreWaysToSignIn(page);
    await page.getByRole('button', { name: 'Recover with a guardian' }).click();
    await page.getByLabel('Account address').fill(ACCOUNT);
    await page.getByRole('button', { name: 'Find the guardians' }).click();
    await page.getByRole('button', { name: 'Approve and start the recovery' }).click();
    await page.getByRole('button', { name: 'Complete the recovery' }).click();
    await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible();
    await expect(page.getByText('This device got into your account through a guardian recovery', { exact: false })).toBeVisible();
    const other = await context.newPage();
    await other.goto('/');
    await unfold(other, 'Sign out');
    await other.getByRole('button', { name: 'Sign out', exact: true }).click();
    await other.getByRole('button', { name: 'Yes, sign out' }).click();
    await expect(other.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Dismiss, I still hold them' }).click();
    await expect(page.getByRole('button', { name: 'Dismiss, I still hold them' })).toHaveCount(0);
    await other.reload();
    await expect(other.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible({ timeout: 1500 });
  });

  test('keeps the readiness time observed after a delayed initiation', async ({ page }) => {
    const world = await setup(page);
    world.initiationHeld = true;
    await moreWaysToSignIn(page);
    await page.getByRole('button', { name: 'Recover with a guardian' }).click();
    await page.getByLabel('Account address').fill(ACCOUNT);
    await page.getByRole('button', { name: 'Find the guardians' }).click();
    await page.getByRole('button', { name: 'Approve and start the recovery' }).click();
    await expect(page.getByRole('alert')).toContainText('The recovery request may still be on its way');
    // Nothing on chain yet, but the initiation may still land: no "Start over", only checking again.
    await expect(page.getByText('The account does not show this recovery yet', { exact: false })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Start over' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Check again' })).toBeVisible();
    landHeldInitiation(world);
    await page.getByRole('button', { name: 'Check again' }).click();
    await expect(page.getByText('Your guardians approved')).toBeVisible();

    await page.context().route(`${RPC}/**`, route => route.fulfill({ status: 503, json: { error: 'down' } }));
    await page.getByRole('button', { name: 'Check again' }).click();
    await expect(page.getByText('once Starknet can be read again', { exact: false })).toBeVisible({ timeout: 1500 });
  });
});
