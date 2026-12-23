import { expect, test, type BrowserContext } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { parsePepperFile } from '../../sdk/src';
import { createHash } from 'node:crypto';
import { DISCORD_ACCOUNT, DISCORD_CLAIMS, KEYCHAIN, installFakes, newWorld, signingIn, token } from './fakes';

async function mockDiscord(context: BrowserContext) {
  let asked: URLSearchParams;
  await context.route('https://discord.com/api/oauth2/authorize**', async (route) => {
    asked = new URL(route.request().url()).searchParams;
    expect(asked.get('client_id')).toBe(DISCORD_CLAIMS.aud);
    expect(asked.get('scope')).toBe('openid');
    expect(asked.get('code_challenge_method')).toBe('S256');
    const params = new URLSearchParams({ iss: DISCORD_CLAIMS.iss, code: 'local', state: asked.get('state')! });
    await route.fulfill({
      contentType: 'text/html',
      body: `<script>location.replace("${KEYCHAIN}/callback?${params}")</script>`,
    });
  });
  await context.route('https://discord.com/api/oauth2/token', async (route) => {
    const params = new URLSearchParams(route.request().postData()!);
    expect(params.get('redirect_uri')).toBe(KEYCHAIN + '/callback');
    expect(params.get('code')).toBe('local');
    expect(createHash('sha256').update(params.get('code_verifier')!).digest('base64url')).toBe(
      asked.get('code_challenge')!,
    );
    const id_token = token(asked.get('nonce')!, { ...DISCORD_CLAIMS, aud: [DISCORD_CLAIMS.aud] });
    await route.fulfill({ headers: { 'access-control-allow-origin': KEYCHAIN }, json: { id_token } });
  });
}

test('Measure with Discord checks an existing account without relaying or adding an owner', async ({
  context,
  page,
}) => {
  const world = newWorld();
  world.deployed = true;
  world.owners = ['0x123'];
  await installFakes(context, world);
  await mockDiscord(context);
  await context.route(`${KEYCHAIN}/config.json`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), measureProof: true } });
  });
  const writes: string[] = [];
  page.on('request', (r) => {
    if (/\/api\/(deploy|relay|sponsor)/.test(r.url())) writes.push(r.url());
  });
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Measure with Google' })).toBeVisible();
  const button = page.getByRole('button', { name: 'Measure with Discord' });
  if (process.env.KAMUI_TEST_DISCORD !== '1') {
    await expect(button).toHaveCount(0);
    return;
  }
  await button.click();
  await expect(page.getByRole('heading', { name: 'Proof measured' })).toBeVisible(signingIn);
  expect(writes).toEqual([]);
  expect(world.owners).toEqual(['0x123']);
  expect(world.recoverRequests).toEqual([]);
});

test('Discord is offered only on its pinned class and exchanges the code before proving', async ({ page, context }) => {
  const world = newWorld();
  await installFakes(context, world);
  await mockDiscord(context);
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
  const button = page.getByRole('button', { name: 'Continue with Discord' });
  if (process.env.KAMUI_TEST_DISCORD !== '1') {
    await expect(button).toHaveCount(0);
    return;
  }
  await button.click();
  await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
  await expect(page.getByText(DISCORD_ACCOUNT)).toBeVisible();
  expect(page.url()).toBe(KEYCHAIN + '/');
  expect(world.pepperRequests).toHaveLength(1);
  expect(world.recoverRequests).toHaveLength(1);
  expect(world.recoverRequests[0].account).toBe(DISCORD_ACCOUNT);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download recovery file' }).click(),
  ]);
  const text = await readFile((await download.path())!, 'utf8');
  expect(parsePepperFile(text)).toMatchObject({
    account: DISCORD_ACCOUNT,
    iss: DISCORD_CLAIMS.iss,
    aud: DISCORD_CLAIMS.aud,
  });
  expect(text).not.toContain(DISCORD_CLAIMS.sub);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: /^Yes/ }).click();
  world.pepperDown = true;
  await page
    .locator('#recovery-file')
    .setInputFiles({ name: 'kamui-recovery.json', mimeType: 'application/json', buffer: Buffer.from(text) });
  await expect(page.locator('#recovery-file-note')).toContainText('Recovery file for the account');
  await button.click();
  await expect(page.getByRole('heading', { name: 'Owners (2 of 5)' })).toBeVisible(signingIn);
  expect(world.pepperRequests).toHaveLength(1);
  expect(world.recoverRequests).toHaveLength(2);
  expect(world.recoverRequests[1].account).toBe(DISCORD_ACCOUNT);
});
