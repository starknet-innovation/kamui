// Sign-in with Facebook: the token in the fragment as with Google, a cancelled sign-in in the query.
// Runs with tests/discord.spec.ts (KAMUI_TEST_DISCORD=1 in playwright.config.ts).
import { expect, test, type BrowserContext } from '@playwright/test';
import { FACEBOOK_ACCOUNT, FACEBOOK_CLAIMS, KEYCHAIN, installFakes, newWorld, signingIn, token } from './fakes';

async function start(context: BrowserContext, answer: 'token' | 'cancelled') {
  const world = newWorld();
  await installFakes(context, world);
  await context.route('https://www.facebook.com/dialog/oauth**', async (route) => {
    const asked = new URL(route.request().url()).searchParams;
    expect(Object.fromEntries(asked)).toMatchObject({
      client_id: FACEBOOK_CLAIMS.aud,
      scope: 'openid',
      response_type: 'id_token',
      redirect_uri: `${KEYCHAIN}/callback`,
    });
    const back =
      answer === 'token'
        ? `${KEYCHAIN}/callback#id_token=${token(asked.get('nonce')!, FACEBOOK_CLAIMS)}&state=${asked.get('state')}`
        : `${KEYCHAIN}/callback?error_reason=user_denied&error=access_denied&state=${asked.get('state')}#_=_`;
    await route.fulfill({
      contentType: 'text/html',
      body: `<script>location.replace(${JSON.stringify(back)})</script>`,
    });
  });
  return world;
}

test('a first sign-in with Facebook creates the account and lists this device', async ({ context, page }) => {
  const world = await start(context, 'token');
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue with Facebook' }).click();
  await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
  await expect(page.getByText(FACEBOOK_ACCOUNT)).toBeVisible();
  expect(page.url()).toBe(`${KEYCHAIN}/`);
  expect(world.recoverRequests).toHaveLength(1);
  expect(world.recoverRequests[0].account).toBe(FACEBOOK_ACCOUNT);
});

test('cancelling at Facebook changes nothing and says so', async ({ context, page }) => {
  const world = await start(context, 'cancelled');
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue with Facebook' }).click();
  await expect(page.getByText('You cancelled the sign-in at Facebook. Nothing was changed.')).toBeVisible();
  expect(page.url()).toBe(`${KEYCHAIN}/`);
  expect(world.pepperRequests).toHaveLength(0);
  expect(world.recoverRequests).toHaveLength(0);
});
