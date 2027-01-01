// NFTs on the account page, in a real browser against the fakes in tests/fakes.ts. The test server
// lists two collections (NFT_COLLECTIONS in playwright.config.ts).
import { expect, test, type Page } from '@playwright/test';
import {
  ACCOUNT,
  installFakes,
  newWorld,
  selectorOf,
  signingIn,
  unfold,
  type FakeCollection,
  type World,
} from './fakes';

const ART = 0x721an;
const ITEMS = 0x1155an;
const FRIEND = `0x${'0'.repeat(60)}f41e`;
const OWNER = BigInt(ACCOUNT);
const text = (value: string) => [`0x${Buffer.from(value).toString('hex')}`];

function nftWorld(art: Partial<FakeCollection> = {}): World {
  const world = newWorld();
  world.walletContracts.set(BigInt(FRIEND), '0x1');
  world.collections = new Map<bigint, FakeCollection>([
    [
      ART,
      {
        name: text('Art'),
        standard: 'erc721',
        holdings: new Map([
          [
            OWNER,
            new Map([
              [7n, 1n],
              [8n, 1n],
            ]),
          ],
        ]),
        ...art,
      },
    ],
    [ITEMS, { name: text('Items'), standard: 'erc1155', holdings: new Map([[OWNER, new Map([[3n, 5n]])]]) }],
  ]);
  return world;
}

async function openNfts(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
  await unfold(page, 'NFTs');
  await page.getByRole('button', { name: 'Show my NFTs' }).click();
}

async function review(page: Page, nft: string, to: string, amount?: string) {
  await page.getByRole('button', { name: `Send ${nft}`, exact: true }).click();
  await page.getByLabel('Send to (Starknet address)').fill(to);
  if (amount !== undefined) await page.getByLabel(/^Amount/).fill(amount);
  await page.getByRole('button', { name: 'Review' }).click();
}

const approval = (page: Page) => page.getByRole('heading', { name: 'Send this NFT?' });

test('an ERC-721 is listed, reviewed with the full addresses, and sent once', async ({ page, context }) => {
  const world = nftWorld();
  await installFakes(context, world);
  await openNfts(page);
  await review(page, 'Art 7', FRIEND);
  await expect(approval(page)).toBeVisible();
  await expect(page.getByText(FRIEND, { exact: true })).toBeVisible();
  await expect(page.getByText('0x721a', { exact: true })).toBeVisible();
  await expect(page.getByRole('row', { name: 'Fee paid by Kamui' })).toBeVisible();
  await expect(page.getByText('does not say that it is an account')).toHaveCount(0);
  expect(world.sponsorRequests).toHaveLength(0);
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByText('Sent Art 7.', { exact: false })).toBeVisible(signingIn);
  expect(world.sponsorRequests).toHaveLength(1);
  const [sent] = world.sponsorRequests;
  expect(sent!.endpoint).toBe('/api/wallet/sponsor');
  expect(sent!.calls).toHaveLength(1);
  expect(sent!.calls[0]!.selector).toBe(selectorOf('transfer_from'));
  expect(sent!.calls[0]!.data.map(BigInt)).toEqual([OWNER, BigInt(FRIEND), 7n, 0n]);
  expect(world.collections!.get(ART)!.holdings.get(BigInt(FRIEND))!.has(7n)).toBe(true);
  await page.getByRole('button', { name: 'Show my NFTs' }).click();
  await expect(page.getByRole('button', { name: 'Send Art 8' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send Art 7' })).toHaveCount(0);
});

test('an ERC-1155 is sent in the amount typed, never more than is held', async ({ page, context }) => {
  const world = nftWorld();
  await installFakes(context, world);
  await openNfts(page);
  for (const wrong of ['6', '0', '1.5']) {
    await review(page, 'Items 3', FRIEND, wrong);
    await expect(page.getByText('The amount must be a whole number from 1 to 5.')).toBeVisible();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: 'Show my NFTs' }).click();
  }
  await review(page, 'Items 3', FRIEND, '2');
  await expect(page.getByText('2 of the 5 you hold')).toBeVisible();
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByText('Sent 2 of Items 3.', { exact: false })).toBeVisible(signingIn);
  expect(world.sponsorRequests[0]!.calls[0]!.selector).toBe(selectorOf('safe_transfer_from'));
  expect(world.sponsorRequests[0]!.calls[0]!.data.map(BigInt)).toEqual([OWNER, BigInt(FRIEND), 3n, 0n, 2n, 0n, 0n]);
  expect(world.collections!.get(ITEMS)!.holdings.get(OWNER)!.get(3n)).toBe(3n);
});

test('a lost answer: approving again checks the first attempt and does not send twice', async ({ page, context }) => {
  const world = nftWorld();
  world.sponsorUncertain = 'applied';
  await installFakes(context, world);
  await openNfts(page);
  await review(page, 'Items 3', FRIEND, '2');
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByText('may or may not have gone through', { exact: false })).toBeVisible(signingIn);
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByText('Sent 2 of Items 3.', { exact: false })).toBeVisible(signingIn);
  expect(world.sponsorRequests).toHaveLength(1);
  expect(world.collections!.get(ITEMS)!.holdings.get(OWNER)!.get(3n)).toBe(3n);
});

test('a recipient that is wrong, empty or not an account', async ({ page, context }) => {
  const world = nftWorld();
  world.tokens.set(0x70c3n, { symbol: 'TOK', decimals: 18 });
  await installFakes(context, world);
  await openNfts(page);
  await review(page, 'Art 7', 'friend.stark');
  await expect(page.getByText('That is not a Starknet address.', { exact: false })).toBeVisible();
  const refused = async (to: string, message: string) => {
    await page.getByLabel('Send to (Starknet address)').fill(to);
    await page.getByRole('button', { name: 'Review' }).click();
    await expect(page.getByText(message, { exact: false })).toBeVisible();
    await expect(approval(page)).toHaveCount(0);
  };
  await refused(ACCOUNT, 'That is your own account.');
  await refused('0x721a', 'That is the address of the NFT collection');
  await refused('0x5', 'No account exists at that address on this network');
  await page.getByLabel('Send to (Starknet address)').fill('0x70c3');
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(approval(page)).toBeVisible();
  await expect(page.getByText('This address does not say that it is an account.', { exact: false })).toBeVisible();
  expect(world.sponsorRequests).toHaveLength(0);
});

test('a hostile name is text on one line, and nothing outside the usual services is contacted', async ({
  page,
  context,
}) => {
  const world = nftWorld({ name: text('<b>A</b>\u202Et\n\u200B!') });
  await installFakes(context, world);
  const hosts = new Set<string>();
  page.on('request', (request) => hosts.add(new URL(request.url()).host));
  await openNfts(page);
  await expect(page.getByText('<b>A</b> t !', { exact: true })).toBeVisible();
  expect(
    [...hosts].filter(
      (host) => !/^localhost:518[345]$|^accounts\.google\.com$|^sepolia\.nodes\.starknet\.org$/.test(host),
    ),
  ).toEqual([]);
});

test('an NFT without a standard event is found by its id, and a collection that cannot be read is not called empty', async ({
  page,
  context,
}) => {
  const world = nftWorld({ unannounced: new Set([8n]) });
  world.unreadableContracts = new Set([ITEMS]);
  await installFakes(context, world);
  await openNfts(page);
  await expect(page.getByText('You may hold more NFTs here than Kamui found.')).toBeVisible();
  await expect(page.getByText('Kamui could not read this collection', { exact: false })).toBeVisible();
  const id = page.getByLabel('ID of an NFT that is not listed');
  await id.fill('9');
  await page.getByRole('button', { name: 'Find it' }).click();
  await expect(page.getByText('Your account does not hold this NFT.')).toBeVisible();
  await id.fill('8');
  await page.getByRole('button', { name: 'Find it' }).click();
  await expect(page.getByRole('heading', { name: 'Send an NFT' })).toBeVisible();
});

test('a collection that takes the transfer and moves nothing is not reported as sent', async ({ page, context }) => {
  const world = nftWorld({ ignoresTransfers: true });
  await installFakes(context, world);
  await openNfts(page);
  await review(page, 'Art 7', FRIEND);
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByText('the collection still says the NFT is in your account', { exact: false })).toBeVisible(
    signingIn,
  );
  await expect(page.getByText('Sent Art 7.', { exact: false })).toHaveCount(0);
});

test('when the NFT sends Kamui pays for are used up, the page says so and the NFT stays', async ({ page, context }) => {
  const world = nftWorld();
  await installFakes(context, world);
  await openNfts(page);
  await review(page, 'Art 7', FRIEND);
  for (const [code, message] of [
    ['ACCOUNT_NFT_FUNDING_CAP', 'as many NFTs from your account as it allows in a day. Try again tomorrow.'],
    ['NFT_FUNDING_CAP', 'as many NFTs as it can today. Try again tomorrow.'],
  ] as const) {
    world.sponsorError = code;
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByText(message, { exact: false })).toBeVisible(signingIn);
  }
  expect(world.sponsorRequests).toHaveLength(0);
  expect(world.collections!.get(ART)!.holdings.get(OWNER)!.has(7n)).toBe(true);
  // Nothing went out, so the same approval works once there is room again.
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByText('Sent Art 7.', { exact: false })).toBeVisible(signingIn);
  expect(world.sponsorRequests).toHaveLength(1);
});

test('when Kamui pays no fees, NFTs are shown without a way to send them', async ({ page, context }) => {
  const world = nftWorld();
  world.walletChangesPaid = false;
  await installFakes(context, world);
  await openNfts(page);
  await expect(page.getByText('Art', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Send / })).toHaveCount(0);
});

test('an ERC-1155 collection that announces nothing Kamui knows still lets an NFT be found by its ID', async ({
  page,
  context,
}) => {
  const world = nftWorld();
  world.collections!.get(ART)!.holdings.clear();
  world.collections!.get(ITEMS)!.unannounced = new Set([3n]);
  await installFakes(context, world);
  await openNfts(page);
  await expect(page.getByText('Kamui found no NFT of yours in this collection.', { exact: false })).toBeVisible();
  await page.getByLabel('ID of an NFT that is not listed').fill('3');
  await page.getByRole('button', { name: 'Find it' }).click();
  await expect(page.getByLabel('Amount (you hold 5)')).toBeVisible();
});

/** The words of the send in a language the keychain speaks, as its table (src/i18n) has them. */
const LANGUAGES = [
  {
    locale: 'es',
    dir: 'ltr',
    signIn: 'Continuar con Google',
    account: 'Tu cuenta',
    show: 'Mostrar mis NFT',
    send: 'Enviar Items 3',
    sendHeading: 'Enviar un NFT',
    recipient: 'Enviar a (dirección de Starknet)',
    amount: 'Cantidad (tienes 5)',
    review: 'Revisar',
    typo: 'Esa no es una dirección de Starknet. Empieza con 0x.',
    approvalHeading: '¿Enviar este NFT?',
    warning: 'Sale de tu cuenta para siempre',
    notAnAccount: 'Esta dirección no indica que sea una cuenta.',
    held: 'Cantidad 2 de los 5 que tienes',
    fee: 'la paga Kamui',
    approve: 'Aprobar',
    cancel: 'Cancelar',
    sent: 'Se enviaron 2 de Items 3.',
  },
  {
    locale: 'ar',
    dir: 'rtl',
    signIn: 'المتابعة عبر Google',
    account: 'حسابك',
    show: 'عرض رموز NFT الخاصة بي',
    send: 'إرسال Items 3',
    sendHeading: 'إرسال رمز NFT',
    recipient: 'إرسال إلى (عنوان Starknet)',
    amount: 'الكمية (تملك 5)',
    review: 'مراجعة',
    typo: 'هذا ليس عنوان Starknet. يبدأ العنوان بـ 0x.',
    approvalHeading: 'أتريد إرسال رمز NFT هذا؟',
    warning: 'سيغادر حسابك نهائيًا',
    notAnAccount: 'لا يفيد هذا العنوان بأنه حساب.',
    held: 'الكمية 2 من أصل 5 تملكها',
    fee: 'يدفعها Kamui',
    approve: 'موافقة',
    cancel: 'إلغاء',
    sent: 'أُرسلت 2 من Items 3.',
  },
] as const;

for (const words of LANGUAGES) {
  test.describe(`in ${words.locale}`, () => {
    // A phone's width: the full addresses have to fit.
    test.use({ locale: words.locale, viewport: { width: 390, height: 844 } });

    test('the send and approval screens speak the language, in its direction, with values left to right', async ({
      page,
      context,
    }) => {
      const world = nftWorld();
      world.tokens.set(0x70c3n, { symbol: 'TOK', decimals: 18 });
      await installFakes(context, world);
      const direction = (locator: ReturnType<Page['locator']>) =>
        locator.evaluate((node) => getComputedStyle(node).direction);
      /** Texts cut by their own box, and whether the page is wider than the screen. */
      const misfits = () =>
        page.evaluate(() => [
          ...[...document.querySelectorAll('main h2, main p, main button, main label')]
            .filter((node) => node.scrollHeight > node.clientHeight + 1 && getComputedStyle(node).display !== 'inline')
            .map((node) => node.textContent),
          ...(document.documentElement.scrollWidth > innerWidth ? ['the page scrolls sideways'] : []),
        ]);

      await page.goto('/');
      await expect(page.locator('html')).toHaveAttribute('lang', words.locale);
      await expect(page.locator('html')).toHaveAttribute('dir', words.dir);
      await page.getByRole('button', { name: words.signIn }).click();
      await expect(page.getByRole('heading', { name: words.account, exact: true })).toBeVisible(signingIn);
      await unfold(page, 'NFT');
      await page.getByRole('button', { name: words.show }).click();
      await page.getByRole('button', { name: words.send, exact: true }).click();

      await expect(page.getByRole('heading', { name: words.sendHeading })).toBeVisible();
      const recipient = page.getByLabel(words.recipient);
      expect(await direction(recipient)).toBe('ltr');
      await recipient.fill('friend');
      await page.getByRole('button', { name: words.review }).click();
      await expect(page.getByText(words.typo)).toBeVisible();
      expect(await misfits()).toEqual([]);
      await recipient.fill('0x70c3');
      await page.getByLabel(words.amount).fill('2');
      await page.getByRole('button', { name: words.review }).click();

      await expect(page.getByRole('heading', { name: words.approvalHeading })).toBeVisible();
      await expect(page.getByText(words.warning, { exact: false })).toBeVisible();
      await expect(page.getByText(words.notAnAccount, { exact: false })).toBeVisible();
      await expect(page.getByRole('row', { name: words.held })).toBeVisible();
      await expect(page.getByRole('cell', { name: words.fee })).toBeVisible();
      const to = page.locator('code').filter({ hasText: `0x${'0'.repeat(60)}70c3` });
      await expect(to).toBeVisible();
      expect(await direction(to)).toBe('ltr');
      expect(await direction(page.locator('main'))).toBe(words.dir);
      // The labels are on the side the language starts from.
      const [label, value] = await page
        .getByRole('row')
        .filter({ has: to })
        .locator('td')
        .evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect().x));
      expect(label! < value!).toBe(words.dir === 'ltr');
      expect(await misfits()).toEqual([]);
      await expect(page.getByRole('button', { name: words.cancel })).toBeVisible();

      await page.getByRole('button', { name: words.approve }).click();
      await expect(page.getByRole('status').filter({ hasText: words.sent })).toBeVisible(signingIn);
      expect(world.sponsorRequests).toHaveLength(1);
    });
  });
}
