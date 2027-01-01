// Guardians on their own devices: each person here is a browser context of their own, over one
// fake chain. The device that lost every owner shares a request, two guardians approve it with
// their wallets, and their answers start the recovery. Before that, an owner invites them.
import { keccak_256 } from '@noble/hashes/sha3.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { ec, typedData as snip12 } from 'starknet';
import { eip191Digest, evmPubkeyFelts, OWNER_KINDS } from '../../sdk/src';
import { guardianLink, readGuardianLinks } from '../src/guardian-links';
import {
  ACCOUNT,
  CHAIN_ID,
  installFakes,
  KEYCHAIN,
  moreWaysToSignIn,
  newWorld,
  selectorOf,
  signingIn,
  unfold,
  type World,
} from './fakes';

const hex = (value: string | bigint) => `0x${BigInt(value).toString(16)}`;
const STARK_KEY = '0x1f2e3d4c5b6a79880706050403020100f1e2d3c4b5a69788796a5b4c3d2e1f';
const STARK_ADDRESS = '0x4a3b1e00000000000000000000000000000000000000000000000000000abcd';
const STARK_PUB = ec.starkCurve.getStarkKey(STARK_KEY);
const ETH_KEY = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const point = secp256k1.Point.fromBytes(secp256k1.getPublicKey(ETH_KEY)).toAffine();
const ETH_ADDRESS = `0x${Buffer.from(keccak_256(secp256k1.getPublicKey(ETH_KEY, false).slice(1)).slice(-20)).toString('hex')}`;
const guardian = (kind: string, pubkey: string[], weight = 1) => ({ kind: hex(kind), pubkey: pubkey.map(hex), weight });
const GUARDIANS = [
  guardian(OWNER_KINDS.STARK_SNIP12, [STARK_PUB, STARK_ADDRESS]),
  guardian(OWNER_KINDS.EIP191_SECP256K1, evmPubkeyFelts(point)),
  guardian(OWNER_KINDS.STARK_SNIP12, ['0x9999', '0x8888']),
];

// Several people in one test, each with pages to load, take over 30 seconds in WebKit on CI.
test.describe.configure({ timeout: 60_000 });

/** An account whose owners are lost, with three guardians of whom two must approve. */
function lostAccount(): World {
  const world = newWorld();
  world.deployed = true;
  world.owners = ['0x5151'];
  world.guardians = [...GUARDIANS];
  world.guardianThreshold = 2;
  world.walletContracts.set(BigInt(STARK_ADDRESS), STARK_PUB);
  return world;
}

type Has = { starknet?: boolean; ethereum?: boolean; address?: string; share?: 'closed' | 'none'; declines?: boolean };

/** One person's browser: its wallets, and a share menu that keeps what was shared. */
async function person(browser: Browser, world: World, has: Has = {}, locale = 'en-US'): Promise<Page> {
  const context = await browser.newContext({ locale, reducedMotion: 'reduce' });
  await installPerson(context, world, has);
  return context.newPage();
}

async function installPerson(context: BrowserContext, world: World, has: Has): Promise<void> {
  await installFakes(context, world);
  await context.route(`${KEYCHAIN}/__fake/stark-sign`, async (route) => {
    const { r, s } = ec.starkCurve.sign(
      snip12.getMessageHash(route.request().postDataJSON(), STARK_ADDRESS),
      STARK_KEY,
    );
    await route.fulfill({ json: [hex(r), hex(s)] });
  });
  await context.route(`${KEYCHAIN}/__fake/eth-sign`, async (route) => {
    const [hash32] = route.request().postDataJSON() as [string];
    const sig = secp256k1.sign(eip191Digest(hash32), ETH_KEY, { prehash: false, lowS: true, format: 'recovered' });
    await route.fulfill({ json: `0x${Buffer.from([...sig.subarray(1), 27 + sig[0]!]).toString('hex')}` });
  });
  await context.addInitScript(
    ({ has, address, chain, ethAddress }) => {
      const page = window as any;
      page.asked = { sign: 0 };
      const sign = async (path: string, params: unknown) => {
        page.asked.sign++;
        if (has.declines) throw Object.assign(new Error('User abort'), { code: 113 });
        return (await fetch(path, { method: 'POST', body: JSON.stringify(params) })).json();
      };
      if (has.starknet) {
        page.starknet_ready = {
          id: 'ready',
          name: 'Ready',
          async request({ type, params }: { type: string; params?: unknown }) {
            if (type === 'wallet_requestAccounts') return [has.address ?? address];
            if (type === 'wallet_requestChainId') return chain;
            return sign('/__fake/stark-sign', params);
          },
        };
      }
      if (has.ethereum) {
        page.ethereum = {
          request: ({ method, params }: { method: string; params?: unknown }) =>
            method === 'personal_sign' ? sign('/__fake/eth-sign', params) : Promise.resolve([ethAddress]),
        };
      }
      const share = async ({ text }: { text: string }) => {
        if (has.share === 'closed') throw new DOMException('closed', 'AbortError');
        page.shared = text;
      };
      Object.defineProperty(Navigator.prototype, 'share', {
        configurable: true,
        value: has.share === 'none' ? undefined : share,
      });
      Object.defineProperty(Navigator.prototype, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            page.copied = text;
          },
        },
      });
    },
    { has, address: STARK_ADDRESS, chain: CHAIN_ID, ethAddress: ETH_ADDRESS },
  );
}

const shared = (page: Page): Promise<string> => page.evaluate(() => (window as any).shared);
const linkIn = (message: string) => message.match(/https?:\/\/\S+/)![0];
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const digits = (page: Page) => page.locator('.digits').first().textContent();

/** From the sign-in page to the request, which is shared. Returns its link. */
async function askFor(page: Page): Promise<string> {
  await page.goto('/');
  await moreWaysToSignIn(page);
  await button(page, 'Recover with a guardian').click();
  await expect(button(page, 'Find the guardians')).toBeDisabled();
  await expect(page.getByText('Type or paste the address first.')).toBeVisible();
  await page.getByLabel('Account address').fill(ACCOUNT);
  await expect(page.getByText('Type or paste the address first.')).toBeHidden();
  await button(page, 'Find the guardians').click();
  await expect(page.getByRole('heading', { name: 'Ask your guardians' })).toBeVisible();
  await button(page, 'Share the request').click();
  await expect(button(page, 'Share it again')).toBeVisible();
  return linkIn(await shared(page));
}

/** A guardian opens the request, compares the code and approves. Returns the message they send back. */
async function approve(page: Page, link: string, wallet: string): Promise<string> {
  await page.goto(link);
  await page.getByLabel('We talked and the code is the same').check();
  await button(page, wallet).click();
  await expect(page.getByRole('heading', { name: 'Now send your answer' })).toBeVisible();
  await button(page, 'Send the answer').click();
  await expect(page.getByText('Answer shared.', { exact: false })).toBeVisible();
  await expect(button(page, 'Send it again')).toBeVisible();
  return shared(page);
}

/** The same from a browser that is closed afterwards: open ones slow every test beside this one down. */
async function answerFrom(browser: Browser, world: World, has: Has, link: string, wallet: string): Promise<string> {
  const page = await person(browser, world, has);
  const message = await approve(page, link, wallet);
  await page.context().close();
  return message;
}

async function paste(page: Page, text: string): Promise<void> {
  if (!(await page.locator('#guardian-answer').isVisible()))
    await page.locator('summary').filter({ hasText: 'Paste an answer' }).click();
  await page.locator('#guardian-answer').fill(text);
  await button(page, 'Add the answer').click();
}

test('two guardians approve on their own devices, and the last answer starts the recovery', async ({ browser }) => {
  const world = lostAccount();
  const asker = await person(browser, world);
  const link = await askFor(asker);
  await expect(asker.getByRole('heading', { name: '0 of 2 approvals' })).toBeVisible();
  await expect(asker.getByText('All approvals must be here within 23 hours', { exact: false })).toBeVisible();
  // No wallet in this browser: nothing to approve with here.
  await expect(button(asker, 'Approve with a wallet on this device')).toHaveCount(0);
  expect(await shared(asker)).toMatch(/^I lost access to my Kamui account .* The link works until .*:\nhttp/);
  // Nothing in the link is secret, and nobody was told yet.
  expect(world.guardianRecoveryRequests).toHaveLength(0);

  const first = await person(browser, world, { starknet: true });
  await first.goto(link);
  await expect(first.getByRole('heading', { name: 'Someone asks you to recover their account' })).toBeVisible();
  // The data leaves the address bar at once, and both people see the same code.
  expect(first.url()).toBe(`${KEYCHAIN}/guardian`);
  expect(await digits(first)).toMatch(/^\d{4} \d{4} \d{4} \d{4}$/);
  expect(await digits(first)).toBe(await digits(asker));
  await expect(button(first, 'Approve with Ready')).toBeDisabled();
  await expect(first.getByText('Call, compare the code and tick the box.')).toBeVisible();
  const answer = await approve(first, link, 'Approve with Ready');
  // A phone that dropped the page while the chat was open shows the answer again, without signing again.
  await first.reload();
  await expect(button(first, 'Send the answer')).toBeVisible();
  await first.context().close();

  const second = await person(browser, world, { ethereum: true });
  const other = await approve(second, link, 'Approve with an Ethereum wallet');
  // The approval itself says which key it is from, so the wallet asks once.
  expect(await second.evaluate(() => (window as any).asked.sign)).toBe(1);
  await second.context().close();

  // The first answer is opened as a link, in another tab of the browser that asked.
  const tab = await asker.context().newPage();
  await tab.goto(linkIn(answer));
  await expect(tab.getByText('Approval added.')).toBeVisible();
  await expect(tab.getByRole('heading', { name: '1 of 2 approvals' })).toBeVisible();
  await expect(tab.locator('.checklist .checked')).toHaveText(['Done: Guardian 1: Starknet wallet, approved']);
  await expect(tab.getByText('The recovery starts by itself with the last approval.')).toBeVisible();
  await tab.close();

  // The second is pasted, the whole message, in the tab that never saw the first one.
  await paste(asker, other);
  await expect(asker.getByRole('heading', { name: 'Recovery in progress' })).toBeVisible();
  expect(world.guardianRecoveryRequests).toHaveLength(1);
  const sent = world.guardianRecoveryRequests[0]!;
  expect(sent.approvals.map((a: { guardianId: number }) => a.guardianId)).toEqual([0, 1]);
  expect(sent.approvals.map((a: { signature: string[] }) => a.signature.length)).toEqual([2, 5]);

  // A guardian who opens the request now is told, and signs nothing.
  const late = await person(browser, world, { starknet: true });
  await late.goto(link);
  await expect(late.getByText('A recovery of this account is already in flight', { exact: false })).toBeVisible();
  await expect(late.getByRole('checkbox')).toHaveCount(0);
  await late.context().close();

  // Seven days later the page completes it, and the device is back in.
  world.pendingRecovery!.readyAt = Math.floor(Date.now() / 1000) - 1;
  await button(asker, 'Check again').click();
  await button(asker, 'Complete the recovery').click();
  await expect(asker.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
  expect(world.owners.map(BigInt)).toContain(BigInt(sent.newPubkey[0]));
});

test('the request survives a reload, and both answers can come in one paste', async ({ browser }) => {
  const world = lostAccount();
  const asker = await person(browser, world);
  const link = await askFor(asker);
  const code = await digits(asker);
  await asker.reload();
  await button(asker, 'Continue the guardian recovery').click();
  expect(await digits(asker)).toBe(code);
  const one = await answerFrom(browser, world, { starknet: true }, link, 'Approve with Ready');
  const two = await answerFrom(browser, world, { ethereum: true }, link, 'Approve with an Ethereum wallet');
  // A copied chat, the request itself in it.
  await paste(asker, `[10:01] Me: ${link}\n[10:20] Ana: ${one}\n[10:42] Luis: ${two}`);
  await expect(asker.getByRole('heading', { name: 'Recovery in progress' })).toBeVisible();
  expect(world.guardianRecoveryRequests).toHaveLength(1);
});

test('what is not a good answer is said, and the approvals so far stay', async ({ browser }) => {
  const world = lostAccount();
  const asker = await person(browser, world);
  const link = await askFor(asker);
  const answer = await answerFrom(browser, world, { starknet: true }, link, 'Approve with Ready');
  const good = readGuardianLinks(answer)[0]!;
  if (good.kind !== 'approval') throw new Error(good.kind);
  await expect(button(asker, 'Add the answer')).toBeHidden();
  await asker.locator('summary').filter({ hasText: 'Paste an answer' }).click();
  await expect(button(asker, 'Add the answer')).toBeDisabled();
  const wrong: [string, string][] = [
    [answer.slice(0, -5), 'This is not a whole Kamui link.'],
    ['hello', 'This is not a whole Kamui link.'],
    [link, 'This is not an answer to your request.'],
    [guardianLink(KEYCHAIN, { ...good, code: '1111 2222 3333 4444' }), 'This answer is for another request.'],
    [guardianLink(KEYCHAIN, { ...good, account: '0x123' }), 'This answer is for another request.'],
    [guardianLink(KEYCHAIN, { ...good, chainId: '0x534e5f4d41494e' }), 'This link is for Starknet mainnet.'],
    [guardianLink(KEYCHAIN, { ...good, signature: ['0x0', '0x5'] }), 'The account does not accept this approval.'],
    [guardianLink(KEYCHAIN, { ...good, guardianId: 7 }), 'The account does not accept this approval.'],
    [`${KEYCHAIN}/guardian#later.AAAA`, 'This link was made by a newer version of this page.'],
  ];
  for (const [text, words] of wrong) {
    await paste(asker, text);
    await expect(asker.getByRole('alert')).toContainText(words);
    await expect(asker.getByRole('alert')).toHaveCount(1);
    await expect(asker.locator('#guardian-answer')).toHaveValue(text);
  }
  await paste(asker, answer);
  await expect(asker.getByRole('heading', { name: '1 of 2 approvals' })).toBeVisible();
  await paste(asker, answer);
  await expect(asker.getByText('This guardian already approved.')).toBeVisible();
  // A node that does not answer is not a bad approval.
  await expect(asker.getByRole('heading', { name: '1 of 2 approvals' })).toBeVisible();
  expect(world.guardianRecoveryRequests).toHaveLength(0);
});

test('Kamui cannot pay yet: the approvals are kept, and the button works when it can', async ({ browser }) => {
  const world = lostAccount();
  const asker = await person(browser, world);
  await asker.clock.install();
  const link = await askFor(asker);
  const one = await answerFrom(browser, world, { starknet: true }, link, 'Approve with Ready');
  const two = await answerFrom(browser, world, { ethereum: true }, link, 'Approve with an Ethereum wallet');
  let refusals = 0;
  const refuse = (route: import('@playwright/test').Route) => {
    refusals++;
    return route.fulfill({ status: 429, headers: { 'retry-after': '1800' }, json: { error: 'ACCOUNT_FUNDING_CAP' } });
  };
  await asker.context().route(`${KEYCHAIN}/api/recovery/guardian`, refuse);
  await paste(asker, `${one}\n${two}`);
  await expect(asker.getByRole('alert')).toContainText(
    'Kamui has paid for as many transactions from your account as it allows for now. Try again in 30 minutes.',
  );
  await expect(asker.getByRole('alert')).toContainText('Your approvals are saved on this device.');
  await expect(asker.getByRole('heading', { name: '2 of 2 approvals' })).toBeVisible();
  await expect(asker.getByText('This button works in 30 minutes.')).toBeVisible();
  await expect(button(asker, 'Try again')).toBeDisabled();
  expect(refusals).toBe(1);
  await asker.context().unroute(`${KEYCHAIN}/api/recovery/guardian`, refuse);
  await asker.clock.fastForward(1801_000);
  await expect(button(asker, 'Try again')).toBeEnabled();

  // Closed and opened again, the approvals are still here.
  await asker.reload();
  await button(asker, 'Continue the guardian recovery').click();
  await button(asker, 'Start the recovery').click();
  await expect(asker.getByRole('heading', { name: 'Recovery in progress' })).toBeVisible();
  expect(world.guardianRecoveryRequests[0]!.approvals).toHaveLength(2);
});

test('a wait longer than the approvals live offers no button that would fail', async ({ browser }) => {
  const world = lostAccount();
  world.guardianThreshold = 1;
  const asker = await person(browser, world);
  const link = await askFor(asker);
  const answer = await answerFrom(browser, world, { starknet: true }, link, 'Approve with Ready');
  await asker
    .context()
    .route(`${KEYCHAIN}/api/recovery/guardian`, (route) =>
      route.fulfill({ status: 429, headers: { 'retry-after': '90000' }, json: { error: 'FUNDING_CAP' } }),
    );
  await paste(asker, answer);
  await expect(
    asker.getByText('after these approvals end. Ask your guardians again then.', { exact: false }),
  ).toBeVisible();
  await expect(button(asker, 'Try again')).toHaveCount(0);
  await expect(button(asker, 'Stop asking')).toBeEnabled();
});

test('an answer from Kamui that was lost does not lose the approvals', async ({ browser }) => {
  const world = lostAccount();
  world.guardianThreshold = 1;
  const asker = await person(browser, world);
  const link = await askFor(asker);
  const answer = await answerFrom(browser, world, { starknet: true }, link, 'Approve with Ready');
  const lost = (route: import('@playwright/test').Route) =>
    route.fulfill({ status: 502, json: { error: 'BAD_GATEWAY' } });
  await asker.context().route(`${KEYCHAIN}/api/recovery/guardian`, lost);
  await paste(asker, answer);
  await expect(asker.getByText('The account does not show this recovery yet', { exact: false })).toBeVisible();
  await expect(asker.getByRole('alert')).toContainText('The recovery request may still be on its way');
  await asker.context().unroute(`${KEYCHAIN}/api/recovery/guardian`, lost);
  await asker.reload();
  await button(asker, 'Continue the guardian recovery').click();
  await button(asker, 'Send it again').click();
  await expect(asker.getByText('Your guardians approved')).toBeVisible();
  expect(world.guardianRecoveryRequests).toHaveLength(1);
});

test('time runs out or the account changes: the same device asks again, with another code', async ({ browser }) => {
  const world = lostAccount();
  const asker = await person(browser, world);
  const link = await askFor(asker);
  const code = await digits(asker);
  const answer = await answerFrom(browser, world, { starknet: true }, link, 'Approve with Ready');
  await paste(asker, answer);
  await expect(asker.getByRole('heading', { name: '1 of 2 approvals' })).toBeVisible();

  world.chainTimeOffset = 86_400 - 600 - 299;
  const guardianPage = await person(browser, world, { starknet: true });
  await guardianPage.goto(link);
  await expect(guardianPage.getByText('This request ended at', { exact: false })).toBeVisible();
  await expect(guardianPage.getByRole('checkbox')).toHaveCount(0);
  await asker.reload();
  await button(asker, 'Continue the guardian recovery').click();
  await expect(asker.getByText('Time ran out before enough approvals arrived.', { exact: false })).toBeVisible();
  await button(asker, 'Ask again').click();
  await expect(asker.getByRole('heading', { name: '0 of 2 approvals' })).toBeVisible();
  const next = await digits(asker);
  expect(next).not.toBe(code);

  // An owner or a guardian changed: every approval is worth nothing.
  await button(asker, 'Share the request').click();
  const current = linkIn(await shared(asker));
  world.anchor += 1n;
  await guardianPage.goto(current);
  await expect(
    guardianPage.getByText('The account changed after this request was made', { exact: false }),
  ).toBeVisible();
  // Coming back to the tab is enough to be told.
  await asker.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(asker.getByText('The owners or guardians of the account changed', { exact: false })).toBeVisible();
  await button(asker, 'Ask again').click();
  expect(await digits(asker)).not.toBe(next);
});

test('the guardian is told when their wallet cannot approve, and signs only as the guardian', async ({ browser }) => {
  const world = lostAccount();
  const asker = await person(browser, world);
  const link = await askFor(asker);

  const none = await person(browser, world);
  await none.goto(link);
  await expect(none.getByText('This browser has no wallet.', { exact: false })).toBeVisible();
  await button(none, 'Copy the link').click();
  await expect(none.getByText('Link copied.')).toBeVisible();
  expect(await none.evaluate(() => (window as any).copied)).toBe(link);
  await none.context().close();

  world.walletContracts.set(0x777n, STARK_PUB);
  const stranger = await person(browser, world, { starknet: true, address: '0x777' });
  await stranger.goto(link);
  await stranger.getByRole('checkbox').check();
  await button(stranger, 'Approve with Ready').click();
  await expect(stranger.getByRole('alert')).toContainText('This wallet is not a guardian of that account');
  expect(await stranger.evaluate(() => (window as any).asked.sign)).toBe(0);
  await stranger.context().close();

  const declines = await person(browser, world, { starknet: true, declines: true });
  await declines.goto(link);
  await declines.getByRole('checkbox').check();
  await button(declines, 'Approve with Ready').click();
  await expect(declines.getByRole('alert')).toContainText('You cancelled in your wallet.');
  // The tick stays, and so does the button. Without the tick it stops working again.
  await expect(button(declines, 'Approve with Ready')).toBeEnabled();
  await declines.getByRole('checkbox').uncheck();
  await expect(button(declines, 'Approve with Ready')).toBeDisabled();
});

test('a link is believed only for the account, the key and the time', async ({ browser }) => {
  const world = lostAccount();
  const asker = await person(browser, world);
  const request = readGuardianLinks(await askFor(asker))[0]!;
  if (request.kind !== 'request') throw new Error(request.kind);
  const page = await person(browser, world, { starknet: true });
  // Each in the same tab, where only the fragment changes.
  const open = (link: string) => page.goto(link);
  // Another key with the code of this one, and a time the account would refuse.
  await open(guardianLink(KEYCHAIN, { ...request, newKey: '0x666' }));
  await expect(page.getByText('it can no longer be approved', { exact: false })).toBeVisible();
  await open(guardianLink(KEYCHAIN, { ...request, expiresAt: request.expiresAt + 30 * 86_400 }));
  await expect(page.getByText('This is not a whole Kamui link.', { exact: false })).toBeVisible();
  await open(guardianLink(KEYCHAIN, { ...request, chainId: '0x534e5f4d41494e' }));
  await expect(page.getByText('This link is for Starknet mainnet.', { exact: false })).toBeVisible();
  // A contract that is not a Kamui account could answer with somebody else's hash.
  world.reportedClass = '0xbad';
  await open(guardianLink(KEYCHAIN, request));
  await expect(page.getByText('That account runs another version of Kamui', { exact: false })).toBeVisible();
  await expect(page.getByRole('checkbox')).toHaveCount(0);
});

test('an answer opened in another browser is passed on, and does not touch the account there', async ({ browser }) => {
  const world = lostAccount();
  const link = await askFor(await person(browser, world));
  const guardianPage = await person(browser, world, { starknet: true, share: 'none' });
  await guardianPage.goto(link);
  await guardianPage.getByRole('checkbox').check();
  await button(guardianPage, 'Approve with Ready').click();
  // No share menu: the answer is copied.
  await expect(button(guardianPage, 'Send the answer')).toHaveCount(0);
  await button(guardianPage, 'Copy the answer').click();
  const answer: string = await guardianPage.evaluate(() => (window as any).copied);
  const elsewhere = await person(browser, world);
  await elsewhere.goto(linkIn(answer));
  await expect(
    elsewhere.getByText('This answer belongs in the browser that asked for the recovery.', { exact: false }),
  ).toBeVisible();
  await button(elsewhere, 'Copy the answer').click();
  await expect(elsewhere.getByText('Link copied.')).toBeVisible();
  expect(await elsewhere.evaluate(() => (window as any).copied)).toBe(linkIn(answer));
  await button(elsewhere, 'Back').click();
  await expect(elsewhere.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  expect(elsewhere.url()).toBe(`${KEYCHAIN}/`);
});

test('stopping asks first, and a share menu closed without sending changes nothing', async ({ browser }) => {
  const world = lostAccount();
  const asker = await person(browser, world, { share: 'closed' });
  await asker.goto('/');
  await moreWaysToSignIn(asker);
  await button(asker, 'Recover with a guardian').click();
  await asker.getByLabel('Account address').fill(ACCOUNT);
  await button(asker, 'Find the guardians').click();
  await button(asker, 'Share the request').click();
  await expect(button(asker, 'Share the request')).toBeEnabled();
  await expect(asker.getByRole('alert')).toHaveCount(0);
  await button(asker, 'Stop asking').click();
  await asker.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
  await expect(asker.getByRole('heading', { name: 'Ask your guardians' })).toBeVisible();
  await button(asker, 'Stop asking').click();
  await asker.getByRole('alertdialog').getByRole('button', { name: 'Yes, stop asking' }).click();
  await expect(asker.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(button(asker, 'Continue the guardian recovery')).toHaveCount(0);
});

test('guardians with other weights are added up, not counted', async ({ browser }) => {
  const world = lostAccount();
  world.guardians = [{ ...GUARDIANS[0]!, weight: 2 }, GUARDIANS[1]!];
  world.guardianThreshold = 3;
  const asker = await person(browser, world);
  const link = await askFor(asker);
  await paste(asker, await answerFrom(browser, world, { starknet: true }, link, 'Approve with Ready'));
  await expect(asker.getByRole('heading', { name: 'Approvals add up to 2 of 3' })).toBeVisible();
});

//
// Becoming a guardian from an invitation
//

/** The owner, signed in, with nobody's wallet in this browser. */
async function owner(browser: Browser, world: World): Promise<Page> {
  world.walletContracts.set(BigInt(STARK_ADDRESS), STARK_PUB);
  const page = await person(browser, world);
  await page.goto('/');
  await button(page, 'Continue with Google').click();
  await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
  return page;
}

async function invite(page: Page): Promise<string> {
  await unfold(page, 'Guardians');
  await button(page, 'Invite a guardian').click();
  await button(page, 'Share the invitation').click();
  await expect(button(page, 'Share it again')).toBeVisible();
  return shared(page);
}

/** A friend accepts. Returns the message they send back. */
async function accept(page: Page, invitation: string, wallet: string): Promise<string> {
  await page.goto(linkIn(invitation));
  await expect(page.getByRole('heading', { name: 'Be a guardian of this account?' })).toBeVisible();
  await button(page, wallet).click();
  await expect(page.getByText('You become a guardian when the owner adds you', { exact: false })).toBeVisible();
  await button(page, 'Send the answer').click();
  await expect(page.getByText('Answer shared.', { exact: false })).toBeVisible();
  return shared(page);
}

test('one invitation makes two friends guardians, each from their own device', async ({ browser }) => {
  const world = newWorld();
  const mine = await owner(browser, world);
  const invitation = await invite(mine);
  // The whole address is in the message: it is what a person who lost every device has to type.
  expect(invitation).toMatch(/^I would like you to be a guardian of my Kamui account 0x[0-9a-f]{60,64}\./);

  const friends: [Has, string, string][] = [
    [{ starknet: true }, 'Accept with Ready', 'Starknet wallet'],
    [{ ethereum: true }, 'Accept with an Ethereum wallet', 'Ethereum wallet'],
  ];
  for (const [index, [has, wallet, kind]] of friends.entries()) {
    const friend = await person(browser, world, has);
    const answer = await accept(friend, invitation, wallet);
    expect(await friend.evaluate(() => (window as any).asked.sign)).toBe(1);
    // A page that was dropped while the chat was open shows the same answer.
    const code = await digits(friend);
    await friend.reload();
    await expect(button(friend, 'Send the answer')).toBeVisible();
    expect(await digits(friend)).toBe(code);
    await friend.context().close();

    // Opened where the owner is signed in: the same code, and nothing is sent before the tick.
    await mine.goto(linkIn(answer));
    await expect(mine.getByRole('heading', { name: 'Add this guardian?' })).toBeVisible();
    expect(await digits(mine)).toBe(code);
    await expect(button(mine, 'Add as a guardian')).toBeDisabled();
    await expect(mine.getByText('Call, compare the code and tick the box.')).toBeVisible();
    expect(world.sponsorRequests).toHaveLength(index);
    await mine.getByLabel('We talked and the code is the same').check();
    await button(mine, 'Add as a guardian').click();
    await expect(mine.getByRole('heading', { name: 'Your account' })).toBeVisible();
    await expect(mine.getByText('Guardian proposed. Come back in 48 hours', { exact: false })).toBeVisible();
    await expect(mine.getByText(new RegExp(`Adding ${kind} 0x\\w+\\W+\\w+ as a guardian is proposed`))).toBeVisible();
    expect(world.sponsorRequests).toHaveLength(index + 1);
    expect(world.sponsorRequests[index]!.calls[0]!.selector).toBe(selectorOf('propose_add_guardian'));

    // The same answer again does not propose it twice.
    await mine.goto(linkIn(answer));
    await expect(mine.getByText('This guardian is already proposed.', { exact: false })).toBeVisible();
    await button(mine, 'Back').click();
    await expect(mine.getByRole('heading', { name: 'Your account' })).toBeVisible();
  }
});

test('an acceptance is refused where it is no use, and says why', async ({ browser }) => {
  const world = newWorld();
  const mine = await owner(browser, world);
  const invitation = await invite(mine);
  const friend = await person(browser, world, { starknet: true });
  const answer = linkIn(await accept(friend, invitation, 'Accept with Ready'));
  const link = readGuardianLinks(answer)[0]!;
  if (link.kind !== 'acceptance') throw new Error(link.kind);

  // A browser that is not signed in to the account.
  const elsewhere = await person(browser, world);
  await elsewhere.goto(answer);
  await expect(
    elsewhere.getByText('This answer belongs where you are signed in to that account.', { exact: false }),
  ).toBeVisible();
  await button(elsewhere, 'Copy the link').click();
  expect(await elsewhere.evaluate(() => (window as any).copied)).toBe(answer);
  await elsewhere.context().close();

  // A key with a kind or a length no friend's page gives.
  await mine.goto(guardianLink(KEYCHAIN, { ...link, guardianKind: hex(OWNER_KINDS.WEBAUTHN_P256) }));
  await expect(mine.getByText('This is not a whole Kamui link.', { exact: false })).toBeVisible();
  // Somebody else's key has another code, which is all a page can say about it.
  const code = await digits(friend);
  await mine.goto(guardianLink(KEYCHAIN, { ...link, pubkey: ['0x9999', link.pubkey[1]!] }));
  await expect(mine.getByRole('heading', { name: 'Add this guardian?' })).toBeVisible();
  expect(await digits(mine)).not.toBe(code);

  // Already a guardian, on both sides; then an account with no room.
  world.guardians = [GUARDIANS[0]!];
  await mine.goto(answer);
  await expect(mine.getByText('is already a guardian.', { exact: false })).toBeVisible();
  const again = await person(browser, world, { starknet: true });
  await again.goto(linkIn(invitation));
  await button(again, 'Accept with Ready').click();
  await expect(again.getByText('This wallet is already a guardian of that account.', { exact: false })).toBeVisible();
  world.guardians = Array.from({ length: 8 }, (_, i) =>
    guardian(OWNER_KINDS.STARK_SNIP12, [`0x${i + 1}`, `0x${i + 100}`]),
  );
  await mine.goto(guardianLink(KEYCHAIN, link));
  await expect(
    mine.getByText('Your account already has as many guardians as it can hold.', { exact: false }),
  ).toBeVisible();
  await again.reload();
  await expect(again.getByText('This account already has as many guardians as it can hold.')).toBeVisible();
  expect(world.sponsorRequests).toHaveLength(0);
});

test('Kamui cannot pay for the proposal yet: the answer is still open to try again', async ({ browser }) => {
  const world = newWorld();
  const mine = await owner(browser, world);
  const answer = await accept(
    await person(browser, world, { starknet: true }),
    await invite(mine),
    'Accept with Ready',
  );
  const refuse = (route: import('@playwright/test').Route) =>
    route.fulfill({ status: 429, headers: { 'retry-after': '1800' }, json: { error: 'ACCOUNT_FUNDING_CAP' } });
  await mine.context().route(`${KEYCHAIN}/api/wallet/sponsor`, refuse);
  await mine.goto(linkIn(answer));
  await mine.getByRole('checkbox').check();
  await button(mine, 'Add as a guardian').click();
  await expect(mine.getByRole('alert')).toContainText('Kamui has paid for as many');
  await mine.context().unroute(`${KEYCHAIN}/api/wallet/sponsor`, refuse);
  await button(mine, 'Add as a guardian').click();
  await expect(mine.getByText('Guardian proposed. Come back in 48 hours', { exact: false })).toBeVisible();
});

test('with several guardians and a threshold of one, the account page says what that means', async ({ browser }) => {
  const world = newWorld();
  world.guardians = [GUARDIANS[0]!, GUARDIANS[1]!];
  world.guardianThreshold = 1;
  const mine = await owner(browser, world);
  await unfold(mine, 'Guardians');
  await expect(
    mine.getByText('Any one of your 2 guardians can start a recovery alone.', { exact: false }),
  ).toBeVisible();
  world.guardianThreshold = 2;
  await mine.reload();
  await unfold(mine, 'Guardians');
  await expect(mine.getByText('2 of 2 guardians must approve a recovery.')).toBeVisible();
  await expect(mine.getByText('can start a recovery alone', { exact: false })).toHaveCount(0);
});
