// Where things are on a page, at the sizes it is used at: phones, the popup the SDK opens
// (480 x 720) and a desktop window. The words and the flows are checked in the other files.
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { guardianLink, readGuardianLinks } from '../src/guardian-links';
import {
  OWNER_KINDS,
  beginConnect,
  beginExecute,
  beginSignMessage,
  type ConnectOptions,
  type KeyValueStore,
} from '../../sdk/src';
import {
  ACCOUNT,
  CHAIN_ID,
  KEYCHAIN,
  STRK,
  installApp,
  installFakes,
  moreWaysToSignIn,
  newWorld,
  signingIn,
  unfold,
  type World,
} from './fakes';

const SITE = 'http://localhost:5195';
/** The site of the test preset with a call no spending limit covers. */
const NFT_SITE = 'http://localhost:5194';
const GAME = '0x2f8ce9fcc5f6e165ab5dcccf865c4c08e7d752d6b930938195683eef9f43dfc';
const SIZES = {
  'a small phone': [320, 568],
  'a phone': [390, 664],
  'the popup': [480, 720],
  'a desktop window': [1280, 800],
} as const;

function memoryStore(): KeyValueStore {
  const data = new Map<string, string>();
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

async function signedIn(context: BrowserContext, page: Page): Promise<World> {
  const world = newWorld();
  await installFakes(context, world);
  await installApp(context, SITE);
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
  return world;
}

async function ask(page: Page, url: string, site = SITE) {
  await page.goto(`${site}/`);
  await page.evaluate((target) => location.assign(target), url);
  await expect(page.locator('.origin')).toHaveText(site);
}

const session = (options: Partial<ConnectOptions>) =>
  beginConnect(
    {
      keychainUrl: KEYCHAIN,
      redirectUri: `${SITE}/`,
      appName: 'Paid Game',
      validUntil: Math.floor(Date.now() / 1000) + 3600,
      maxCalls: 20,
      ...options,
    },
    memoryStore(),
  );
const transfer = () =>
  beginExecute(
    {
      keychainUrl: KEYCHAIN,
      redirectUri: `${SITE}/`,
      calls: [{ contractAddress: STRK, entrypoint: 'transfer', calldata: [GAME, '0x14d1120d7b160000', '0x0'] }],
    },
    memoryStore(),
  );

/** What is wrong with the page as drawn: it scrolls sideways, or a control is cut, small or covered. */
function flaws(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const found: string[] = [];
    if (document.documentElement.scrollWidth > innerWidth) found.push('the page scrolls sideways');
    for (const node of document.querySelectorAll<HTMLElement>('#view button, #view a.back, #view summary')) {
      if (node.closest('details:not([open])') && node.tagName !== 'SUMMARY') continue;
      node.scrollIntoView({ block: 'nearest' });
      const { left, right, top, width, height } = node.getBoundingClientRect();
      const hit = document.elementFromPoint(left + width / 2, top + height / 2);
      if (left < 0 || right > innerWidth) found.push(`cut: ${node.textContent}`);
      if (height < 44) found.push(`${height} px tall: ${node.textContent}`);
      if (!hit || !(node.contains(hit) || hit.contains(node))) found.push(`covered: ${node.textContent}`);
    }
    scrollTo(0, 0);
    return found;
  });
}

test.describe('signing in', () => {
  for (const [name, [width, height]] of Object.entries(SIZES)) {
    test(`on ${name}, every way in is in sight or one click away`, async ({ page, context }) => {
      await installFakes(context, newWorld());
      await page.setViewportSize({ width, height });
      await page.goto('/');
      for (const way of ['Continue with Google', 'Continue with Apple', 'Use a passkey'])
        await expect(page.getByRole('button', { name: way })).toBeInViewport({ ratio: 1 });
      expect(await flaws(page)).toEqual([]);
      await moreWaysToSignIn(page);
      expect(await flaws(page)).toEqual([]);
      await page.getByRole('button', { name: 'Recover with a guardian' }).click();
      await expect(page.getByLabel('Account address')).toBeInViewport({ ratio: 1 });
      expect(await flaws(page)).toEqual([]);
    });
  }

  test('while it runs, the step that runs is told apart, and cancelling is in sight', async ({ page, context }) => {
    await installFakes(context, newWorld());
    // The account is never created, so the sign-in stays on that step.
    await context.route(`${KEYCHAIN}/api/deploy/authenticated`, () => {});
    await page.setViewportSize({ width: 390, height: 664 });
    await page.goto('/');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('listitem').filter({ hasText: 'Finding your account' })).toHaveClass('over', signingIn);
    await expect(page.locator('[aria-current="step"]')).toContainText('Creating your account');
    await expect(page.locator('.actions').getByRole('button', { name: 'Cancel the sign-in' })).toBeInViewport({
      ratio: 1,
    });
    expect(await flaws(page)).toEqual([]);
  });

  test('a page that failed keeps its way out in sight', async ({ page, context }) => {
    await installFakes(context, newWorld());
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto('/callback#error=access_denied&state=x');
    await expect(page.getByRole('heading', { name: 'Something went wrong' })).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('button', { name: 'Start again' })).toBeInViewport({ ratio: 1 });
    expect(await flaws(page)).toEqual([]);
  });
});

test.describe('guardians on their own devices', () => {
  // Landscape too: a call is on the same phone, and people turn it.
  const ALL = { ...SIZES, 'a phone on its side': [664, 390] } as const;
  // By place, not by words: the same steps in every language.
  const main = (page: Page) => page.locator('.actions > button').first();

  for (const locale of ['en-US', 'es-MX', 'ar']) {
    for (const [name, [width, height]] of Object.entries(ALL)) {
      test(`in ${locale} on ${name}, nothing is cut and the next step is in sight`, async ({ browser }) => {
        const context = await browser.newContext({ locale, viewport: { width, height }, reducedMotion: 'reduce' });
        const world = newWorld();
        world.deployed = true;
        world.owners = ['0x5151'];
        world.guardians = [0x11, 0x22, 0x33].map((n) => ({
          kind: OWNER_KINDS.STARK_SNIP12,
          pubkey: [`0x${n}`, `0x${n}1`],
          weight: 1,
        }));
        world.guardianThreshold = 2;
        await installFakes(context, world);
        await context.addInitScript(() => {
          (window as any).starknet_w = {
            id: 'w',
            name: 'Argent and Ready Wallet',
            request: () => new Promise(() => {}),
          };
          Object.defineProperty(Navigator.prototype, 'share', {
            configurable: true,
            value: async ({ text }: { text: string }) => void ((window as any).shared = text),
          });
        });
        const page = await context.newPage();
        const good = async () => {
          expect(await flaws(page)).toEqual([]);
          const cut = await page.evaluate(() =>
            [...document.querySelectorAll<HTMLElement>('.digits, .actions button, .title, .tick')]
              .filter((node) => node.scrollWidth > node.clientWidth + 1)
              .map((node) => node.textContent),
          );
          expect(cut).toEqual([]);
          // On its side a phone has no room for a bar that stays: the buttons end the page there.
          if (height > 440) await expect(main(page)).toBeInViewport({ ratio: 1 });
        };
        // The device that asks. Its wallet never answers, so the page is reached from the request kept.
        const device = await context.newPage();
        await device.addInitScript(() => delete (window as any).starknet_w);
        await device.goto('/');
        const fold = device.locator('details.more');
        if (!(await fold.evaluate((node) => (node as HTMLDetailsElement).open))) await fold.locator('summary').click();
        await fold.locator('button').first().click();
        await device.locator('#recover-account').fill(ACCOUNT);
        await main(device).click();
        await expect(device.locator('.digits')).toBeVisible();
        await main(device).click();
        const message: string = await device
          .waitForFunction(() => (window as any).shared)
          .then((value) => value.jsonValue());
        const link = message.match(/https?:\/\/\S+/)![0];
        await device.close();
        await page.goto('/');
        await page.locator('details.more button').first().click();
        await expect(page.locator('.digits')).toBeVisible();
        await page.locator('summary').last().click();
        await good();

        // The guardian: before the tick, after it, and the answer.
        await page.goto(link);
        await expect(page.getByRole('checkbox')).toBeVisible();
        await good();
        await page.getByRole('checkbox').check();
        await good();
        const request = readGuardianLinks(link)[0]!;
        if (request.kind !== 'request') throw new Error(request.kind);
        const { chainId, account, code } = request;
        const answer = guardianLink(KEYCHAIN, {
          kind: 'approval',
          chainId,
          account,
          code,
          guardianId: 0,
          signature: ['0x1', '0x2'],
        });
        await page.evaluate((text) => sessionStorage.setItem('kamui.keychain.guardian-answer', text), answer);
        await page.reload();
        await expect(page.getByRole('checkbox')).toHaveCount(0);
        await good();

        // The answers come back, and the seven days.
        await page.goto(answer);
        await expect(page.locator('.checklist .checked')).toHaveCount(1);
        await good();
        await page.goto(
          guardianLink(KEYCHAIN, {
            kind: 'approval',
            chainId,
            account,
            code,
            guardianId: 1,
            signature: ['0x1', '0x2'],
          }),
        );
        await expect(page.locator('.ring')).toBeVisible();
        await good();
        await context.close();
      });

      test(`in ${locale} on ${name}, an invitation and its answer fit too`, async ({ browser }) => {
        const context = await browser.newContext({ locale, viewport: { width, height }, reducedMotion: 'reduce' });
        const world = newWorld();
        await installFakes(context, world);
        const page = await context.newPage();
        const good = async () => {
          expect(await flaws(page)).toEqual([]);
          if (height > 440) await expect(main(page)).toBeInViewport({ ratio: 1 });
        };
        // The owner, signed in.
        await page.goto('/');
        await page.locator('.actions button, .sign-in button, button').first().click();
        await expect(page.locator('#guardians')).toBeAttached(signingIn);
        await page.locator('details', { has: page.locator('#guardians') }).evaluate((node) => {
          (node as HTMLDetailsElement).open = true;
        });
        await page
          .locator('details', { has: page.locator('#guardians') })
          .locator('button')
          .last()
          .click();
        await expect(page.locator('.title')).toBeVisible();
        await good();
        const link = { chainId: CHAIN_ID, account: ACCOUNT };
        const answer = guardianLink(KEYCHAIN, {
          ...link,
          kind: 'acceptance',
          guardianKind: OWNER_KINDS.STARK_SNIP12,
          pubkey: ['0x11', '0x111'],
        });
        await page.goto(answer);
        await expect(page.getByRole('checkbox')).toBeVisible();
        await good();
        await page.getByRole('checkbox').check();
        await good();

        // The friend: the invitation, and the answer to send.
        await context.addInitScript(() => {
          (window as any).starknet_w = {
            id: 'w',
            name: 'Argent and Ready Wallet',
            request: () => new Promise(() => {}),
          };
        });
        await page.goto(guardianLink(KEYCHAIN, { ...link, kind: 'invitation' }));
        await expect(page.locator('.actions > button')).toHaveCount(1);
        await good();
        await page.evaluate((text) => sessionStorage.setItem('kamui.keychain.guardian-answer', text), answer);
        await page.reload();
        await expect(page.locator('.digits')).toBeVisible();
        await good();
        await context.close();
      });
    }
  }
});

test.describe('a request', () => {
  for (const [name, [width, height]] of Object.entries(SIZES)) {
    test(`on ${name}, the decision is in sight without scrolling and stays there`, async ({ page, context }) => {
      await signedIn(context, page);
      await page.setViewportSize({ width, height });
      for (const url of [
        session({ preset: 'paid-game' }),
        session({ calls: [{ to: GAME, entrypoint: 'move' }] }),
        transfer(),
      ]) {
        await ask(page, url);
        for (const at of ['top', 'bottom']) {
          await page.evaluate((end) => scrollTo(0, end ? document.body.scrollHeight : 0), at === 'bottom');
          await expect(page.getByRole('button', { name: 'Approve' })).toBeInViewport({ ratio: 1 });
          await expect(page.getByRole('button', { name: 'Deny' })).toBeInViewport({ ratio: 1 });
        }
        expect(await flaws(page)).toEqual([]);
        await page.evaluate(() => {
          for (const node of document.querySelectorAll('details')) node.open = true;
        });
        expect(await flaws(page)).toEqual([]);
      }
    });
  }

  const PLAIN = { contractAddress: GAME, entrypoint: 'move', calldata: ['0x1', '0x2'] };
  const SENDS = { contractAddress: STRK, entrypoint: 'transfer', calldata: [GAME, '0x14d1120d7b160000', '0x0'] };
  const several = (plain: number) =>
    beginExecute(
      { keychainUrl: KEYCHAIN, redirectUri: `${SITE}/`, calls: [...Array(plain).fill(PLAIN), SENDS] },
      memoryStore(),
    );
  const approve = (page: Page) => page.getByRole('button', { name: 'Approve' });

  for (const name of ['a small phone', 'a phone', 'the popup'] as const) {
    for (const plain of [2, 9]) {
      test(`on ${name}, a transfer after ${plain} other calls is seen before Approve can be used`, async ({
        page,
        context,
      }) => {
        await signedIn(context, page);
        const [width, height] = SIZES[name];
        await page.setViewportSize({ width, height });
        await ask(page, several(plain));
        const amount = page.getByText('Sends 1.5 STRK out of your account.');
        await expect(approve(page)).toBeInViewport({ ratio: 1 });
        await expect(approve(page)).toBeDisabled();
        await expect(page.getByRole('button', { name: 'Deny' })).toBeEnabled();
        expect(await flaws(page)).toEqual([]);

        // The first pixels of the last call are not its end.
        await ask(page, several(plain));
        const bar = (await page.locator('.actions').boundingBox())!.y;
        const { y } = (await amount.boundingBox())!;
        await page.evaluate((by) => scrollTo(0, by), Math.max(0, y - bar + 10));
        await expect(approve(page)).toBeDisabled();

        await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
        await expect(approve(page)).toBeEnabled();
        // Read once is read: going back up does not take it away.
        await page.evaluate(() => scrollTo(0, 0));
        await expect(approve(page)).toBeEnabled();
        await approve(page).click();
        await page.waitForURL(`${SITE}/**`);
      });
    }
  }

  test('a window made larger shows the last call as well as a scroll does', async ({ page, context }) => {
    await signedIn(context, page);
    await page.setViewportSize({ width: 480, height: 720 });
    await ask(page, several(2));
    await expect(approve(page)).toBeDisabled();
    await page.setViewportSize({ width: 480, height: 1600 });
    await expect(approve(page)).toBeEnabled();
  });

  test('in a window too low for a fixed bar, the last call still comes first', async ({ page, context }) => {
    await signedIn(context, page);
    await page.setViewportSize({ width: 844, height: 390 });
    await ask(page, several(2));
    await expect(approve(page)).toBeDisabled();
    await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
    await expect(approve(page)).toBeEnabled();
  });

  test('a short transaction, and a session without a warning, wait for nothing', async ({ page, context }) => {
    await signedIn(context, page);
    await page.setViewportSize({ width: 480, height: 720 });
    await ask(page, transfer());
    await expect(approve(page)).toBeEnabled();
    await page.setViewportSize({ width: 320, height: 568 });
    await ask(page, session({ preset: 'paid-game' }));
    await expect(approve(page)).toBeEnabled();
  });

  for (const [what, options] of [
    [
      'that is not the reviewed one',
      { preset: 'paid-game', override: true, calls: [{ to: GAME, entrypoint: 'move' }] },
    ],
    ['with a token call no spending limit covers', { preset: 'nft-game', redirectUri: `${NFT_SITE}/` }],
  ] as const) {
    test(`a session ${what} waits for that warning`, async ({ page, context }) => {
      await signedIn(context, page);
      await installApp(context, NFT_SITE);
      await page.setViewportSize({ width: 320, height: 460 });
      const site = options.preset === 'nft-game' ? NFT_SITE : SITE;
      await ask(page, session(options as Partial<ConnectOptions>), site);
      const warning = page.locator('#view > .warn').last();
      await expect(warning).toBeVisible();
      await expect(approve(page)).toBeDisabled();
      await warning.evaluate((node) => scrollTo(0, node.getBoundingClientRect().bottom + scrollY - innerHeight / 2));
      await expect(warning).toBeInViewport();
      await expect(approve(page)).toBeEnabled();
    });
  }

  for (const name of ['a phone', 'the popup'] as const) {
    test(`on ${name}, the last of many spending limits is seen before Approve can be used`, async ({
      page,
      context,
    }) => {
      const world = await signedIn(context, page);
      const small = Array.from({ length: 8 }, (_, index) => `0x70c${index}`);
      small.forEach((token, index) => world.tokens.set(BigInt(token), { symbol: `T${index}`, decimals: 18 }));
      const [width, height] = SIZES[name];
      await page.setViewportSize({ width, height });
      const one = 10n ** 18n;
      const limit = (token: string, most: bigint) => ({
        token,
        maxPerCall: most,
        maxPerWindow: most,
        windowSeconds: 3600,
      });
      await ask(
        page,
        session({
          calls: [...small, STRK].map((to) => ({ to, entrypoint: 'transfer' })),
          limits: [...small.map((token) => limit(token, one)), limit(STRK, 100_000n * one)],
        }),
      );
      await expect(page.locator('#view > .warn')).toHaveCount(0);
      const largest = page.getByRole('row', { name: /100,000 STRK every hour/ });
      const end = async () => (await largest.boundingBox())!.y + (await largest.boundingBox())!.height;
      const bar = async () => (await page.locator('.actions').boundingBox())!.y;
      expect(await end()).toBeGreaterThan(await bar());
      await expect(approve(page)).toBeDisabled();

      // What it may call may stay below: the limits bound it.
      await page.evaluate((by) => scrollTo(0, by), (await end()) - (await bar()) + 12);
      await expect(approve(page)).toBeEnabled();
      expect((await page.getByRole('heading', { name: 'What it may call' }).boundingBox())!.y).toBeGreaterThan(
        await bar(),
      );
    });
  }

  test('a long message is seen to its last field before it can be signed', async ({ page, context }) => {
    await signedIn(context, page);
    await page.setViewportSize({ width: 480, height: 720 });
    const fields = Array.from({ length: 20 }, (_, index) => ({ name: `field${index}`, type: 'felt' }));
    await ask(
      page,
      beginSignMessage(
        {
          keychainUrl: KEYCHAIN,
          redirectUri: `${SITE}/`,
          typedData: {
            types: {
              StarknetDomain: ['name', 'version', 'chainId', 'revision'].map((name) => ({ name, type: 'shortstring' })),
              Order: fields,
            },
            primaryType: 'Order',
            domain: { name: 'Game', version: '1', chainId: CHAIN_ID, revision: '1' },
            message: Object.fromEntries(fields.map(({ name }, index) => [name, `0x${index + 1}`])),
          },
        },
        memoryStore(),
      ),
    );
    const sign = page.getByRole('button', { name: 'Sign', exact: true });
    await expect(sign).toBeDisabled();
    await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
    await expect(sign).toBeEnabled();
  });

  test('spending limits come before what may be called, and are never folded', async ({ page, context }) => {
    await signedIn(context, page);
    await ask(page, session({ preset: 'paid-game' }));
    await expect(page.locator('#view h2')).toHaveText([
      'Connection request',
      'Spending limits',
      'What it may call',
      'Limits',
    ]);
    await expect(page.getByText('1.5 STRK every hour')).toBeVisible();
  });

  test('without a review, the contract and the function are in sight', async ({ page, context }) => {
    await signedIn(context, page);
    await ask(page, session({ calls: [{ to: GAME, entrypoint: 'move' }] }));
    await expect(page.locator('.scope')).toHaveCount(0);
    await expect(page.getByRole('row', { name: '0x2f8ce9fc…f43dfc move' })).toBeVisible();
  });

  test('a transaction shows its contract, recipient and amount without opening anything', async ({ page, context }) => {
    await signedIn(context, page);
    await ask(page, transfer());
    for (const row of [`Contract ${STRK}`, `To ${GAME}`, /^Amount 1\.5 STRK/])
      await expect(page.getByRole('row', { name: row })).toBeVisible();
  });

  test('an error comes over the buttons, which stay in sight', async ({ page, context }) => {
    const world = await signedIn(context, page);
    await page.setViewportSize({ width: 390, height: 664 });
    world.sponsorError = 'SPONSOR_CALL_NOT_ALLOWED';
    await ask(page, session({ preset: 'paid-game' }));
    await page.getByRole('button', { name: 'Approve' }).click();
    const bar = page.locator('.actions');
    await expect(bar.getByRole('alert')).toBeInViewport({ ratio: 1 });
    await expect(bar.getByRole('button', { name: 'Approve' })).toBeInViewport({ ratio: 1 });
    expect((await bar.getByRole('alert').boundingBox())!.y).toBeLessThan(
      (await bar.getByRole('button', { name: 'Approve' }).boundingBox())!.y,
    );
  });

  test('the keyboard reaches every control, never under the buttons', async ({ page, context, browserName }) => {
    test.skip(browserName === 'webkit', 'WebKit moves the keyboard to form fields only, by default');
    await signedIn(context, page);
    await page.setViewportSize({ width: 390, height: 664 });
    await ask(page, session({ preset: 'paid-game' }));
    await unfold(page, 'Pay an entry fee');
    const reached: string[] = [];
    for (let step = 0; step < 6; step += 1) {
      await page.keyboard.press('Tab');
      const at = await page.evaluate(() => {
        const node = document.activeElement as HTMLElement;
        const { left, top, width, height } = node.getBoundingClientRect();
        const hit = document.elementFromPoint(left + width / 2, top + height / 2);
        return { words: node.textContent ?? '', seen: !!hit && (node.contains(hit) || hit.contains(node)) };
      });
      expect(at.seen, at.words).toBe(true);
      reached.push(at.words);
    }
    expect(reached).toEqual(expect.arrayContaining(['Details', 'Deny', 'Approve']));
  });
});

test.describe('the account page', () => {
  /** Signed in, on the account page. */
  async function account(page: Page, context: BrowserContext) {
    const world = newWorld();
    await installFakes(context, world);
    await page.goto('/');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
    return world;
  }

  test('what needs the user is in sight, and every section opens without breaking the page', async ({
    page,
    context,
  }) => {
    await account(page, context);
    for (const [width, height] of Object.values(SIZES)) {
      await page.setViewportSize({ width, height });
      await expect(page.getByText(ACCOUNT)).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Protect this account', exact: true })).toBeVisible();
      expect(await flaws(page)).toEqual([]);
    }
    for (const name of [
      'Sessions',
      'NFTs',
      'Owners',
      'Protect this account with a passkey',
      'Wallets',
      'Guardians',
      'Sign out',
    ])
      await unfold(page, name);
    for (const [width, height] of Object.values(SIZES)) {
      await page.setViewportSize({ width, height });
      expect(await flaws(page)).toEqual([]);
    }
  });

  test('two columns where they fit, one on a phone', async ({ page, context }) => {
    await account(page, context);
    const beside = () =>
      page.evaluate(
        () =>
          document.querySelector('.sections')!.getBoundingClientRect().left >
          document.querySelector('.first')!.getBoundingClientRect().right,
      );
    await page.setViewportSize({ width: 1280, height: 800 });
    expect(await beside()).toBe(true);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await beside()).toBe(false);
  });

  test('a section stays open when an action draws the page again', async ({ page, context }) => {
    await account(page, context);
    await unfold(page, 'Owners');
    await unfold(page, 'Sessions');
    await page.getByRole('button', { name: 'Revoke all sessions' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: /^Yes/ }).click();
    await expect(page.locator('.done')).toContainText('revoked');
    await expect(page.getByText('No site has a session on your account.')).toBeVisible();
    await expect(page.getByText('this device', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign out' })).toHaveCount(0);
  });

  test('a warning is never behind a click, and a link of the checklist opens the section it leads to', async ({
    page,
    context,
  }) => {
    await account(page, context);
    await expect(page.getByText('Keep this file outside the browser.', { exact: false })).toBeVisible();
    expect(await page.locator('details:not([open]) .warn:not([hidden])').count()).toBe(0);
    await page.getByRole('link', { name: 'Add a guardian' }).click();
    await expect(page.getByText('Your account has no guardians.')).toBeVisible();
    await page.getByRole('link', { name: 'Add a passkey' }).click();
    await expect(page.locator('#add-passkey')).toBeInViewport();
  });
});
