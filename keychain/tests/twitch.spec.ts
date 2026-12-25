// Sign-in with Twitch: the token in the fragment as with Google, a cancelled sign-in in the query.
// Runs with tests/discord.spec.ts (KAMUI_TEST_DISCORD=1 in playwright.config.ts).
import { expect, test, type BrowserContext } from '@playwright/test';
import { TWITCH_ACCOUNT, TWITCH_CLAIMS, KEYCHAIN, installFakes, newWorld, signingIn, token } from './fakes';

async function start(context: BrowserContext, answer: 'token' | 'cancelled') {
  const world = newWorld();
  await installFakes(context, world);
  await context.route('https://id.twitch.tv/oauth2/authorize**', async (route) => {
    const asked = new URL(route.request().url()).searchParams;
    expect(Object.fromEntries(asked)).toMatchObject({
      client_id: TWITCH_CLAIMS.aud,
      scope: 'openid',
      response_type: 'id_token',
      redirect_uri: `${KEYCHAIN}/callback`,
    });
    const back =
      answer === 'token'
        ? `${KEYCHAIN}/callback#id_token=${token(asked.get('nonce')!, TWITCH_CLAIMS)}&state=${asked.get('state')}`
        : `${KEYCHAIN}/callback?error=access_denied&error_description=The+user+denied+you+access&state=${asked.get('state')}`;
    await route.fulfill({
      contentType: 'text/html',
      body: `<script>location.replace(${JSON.stringify(back)})</script>`,
    });
  });
  return world;
}

test('a first sign-in with Twitch creates the account and lists this device', async ({ context, page }) => {
  const world = await start(context, 'token');
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue with Twitch' }).click();
  await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
  await expect(page.getByText(TWITCH_ACCOUNT)).toBeVisible();
  expect(page.url()).toBe(`${KEYCHAIN}/`);
  expect(world.recoverRequests).toHaveLength(1);
  expect(world.recoverRequests[0].account).toBe(TWITCH_ACCOUNT);
});

test('cancelling at Twitch changes nothing and says so', async ({ context, page }) => {
  const world = await start(context, 'cancelled');
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue with Twitch' }).click();
  await expect(page.getByText('You cancelled the sign-in at Twitch. Nothing was changed.')).toBeVisible();
  expect(page.url()).toBe(`${KEYCHAIN}/`);
  expect(world.pepperRequests).toHaveLength(0);
  expect(world.recoverRequests).toHaveLength(0);
});
