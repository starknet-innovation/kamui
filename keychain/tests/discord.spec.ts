// Sign-in with Discord: a code in the query, traded for a token with PKCE, a 4096-bit key whose hash
// is all the registry holds. Run with KAMUI_TEST_DISCORD=1 (playwright.config.ts).
import { createHash, generateKeyPairSync } from 'node:crypto';
import { expect, test, type BrowserContext } from '@playwright/test';
import { hash } from 'starknet';
import { limbs4096 } from '../../packages/shared/src/discord';
import {
  DISCORD_ACCOUNT,
  DISCORD_CLAIMS,
  KEYCHAIN,
  installFakes,
  newWorld,
  signingIn,
  token,
  type World,
} from './fakes';

const pair = generateKeyPairSync('rsa', { modulusLength: 4096 });
const jwk = {
  ...(pair.publicKey.export({ format: 'jwk' }) as { n: string; e: string; kty: string }),
  kid: 'test',
  alg: 'RS256',
  use: 'sig',
};
const modulus = BigInt(`0x${Buffer.from(jwk.n, 'base64url').toString('hex')}`);
const KEY_HASH = hash.computePoseidonHashOnElements(limbs4096(modulus));
const cors = { 'access-control-allow-origin': KEYCHAIN };

type Discord = {
  exchanges: number;
  keyReads: number;
  error?: string;
  state?: string;
  tokenStatus?: number;
  aud?: string[];
};

async function fakeDiscord(context: BrowserContext, discord: Discord) {
  let asked = new URLSearchParams();
  await context.route('https://discord.com/api/oauth2/authorize**', async (route) => {
    asked = new URL(route.request().url()).searchParams;
    expect(Object.fromEntries(asked)).toMatchObject({
      client_id: DISCORD_CLAIMS.aud,
      scope: 'openid',
      response_type: 'code',
      code_challenge_method: 'S256',
    });
    expect(asked.has('code_verifier')).toBe(false);
    const answer = new URLSearchParams({
      state: discord.state ?? asked.get('state')!,
      iss: DISCORD_CLAIMS.iss,
      ...(discord.error ? { error: discord.error } : { code: 'one-use-code' }),
    });
    await route.fulfill({
      contentType: 'text/html',
      body: `<script>location.replace(${JSON.stringify(`${KEYCHAIN}/callback?${answer}`)})</script>`,
    });
  });
  await context.route('https://discord.com/api/oauth2/token', async (route) => {
    discord.exchanges += 1;
    const sent = new URLSearchParams(route.request().postData()!);
    expect(sent.get('redirect_uri')).toBe(`${KEYCHAIN}/callback`);
    expect(sent.get('code')).toBe('one-use-code');
    expect(createHash('sha256').update(sent.get('code_verifier')!).digest('base64url')).toBe(
      asked.get('code_challenge')!,
    );
    if (discord.tokenStatus) return route.fulfill({ status: discord.tokenStatus, headers: cors, json: {} });
    const id_token = token(
      asked.get('nonce')!,
      { ...DISCORD_CLAIMS, aud: discord.aud ?? [DISCORD_CLAIMS.aud] },
      pair.privateKey,
    );
    return route.fulfill({ headers: cors, json: { id_token } });
  });
  await context.route('https://discord.com/api/oauth2/keys', async (route) => {
    discord.keyReads += 1;
    await route.fulfill({ headers: cors, json: { keys: [jwk] } });
  });
}

async function start(
  context: BrowserContext,
  change: Partial<Discord> = {},
  world: World = Object.assign(newWorld(), { discordKeyHash: KEY_HASH }),
) {
  const discord: Discord = { exchanges: 0, keyReads: 0, ...change };
  await installFakes(context, world);
  await fakeDiscord(context, discord);
  return { discord, world };
}

test('a first sign-in with Discord creates the account and lists this device', async ({ context, page }) => {
  const { discord, world } = await start(context);
  await page.goto('/');
  await expect(
    page.getByText('Continue with Google, Apple, Discord, Facebook or Twitch to create your account'),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Continue with Discord' }).click();
  await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible(signingIn);
  await expect(page.getByText(DISCORD_ACCOUNT)).toBeVisible();
  // The code is gone from the address bar and used once.
  expect(page.url()).toBe(`${KEYCHAIN}/`);
  expect(discord).toMatchObject({ exchanges: 1, keyReads: 1 });
  expect(world.recoverRequests).toHaveLength(1);
  expect(world.recoverRequests[0].account).toBe(DISCORD_ACCOUNT);
  // Neither the code nor the verifier stays in the tab.
  expect(await page.evaluate(() => JSON.stringify({ ...sessionStorage, ...localStorage }))).not.toMatch(
    /one-use-code|verifier/,
  );
});

test('cancelling at Discord changes nothing and says so', async ({ context, page }) => {
  const { discord, world } = await start(context, { error: 'access_denied' });
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue with Discord' }).click();
  await expect(page.getByText('You cancelled the sign-in at Discord. Nothing was changed.')).toBeVisible();
  expect(discord.exchanges).toBe(0);
  expect(world.recoverRequests).toHaveLength(0);
});

test('an answer to another sign-in is refused before its code is used', async ({ context, page }) => {
  const { discord, world } = await start(context, { state: '0x1' });
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue with Discord' }).click();
  await expect(page.getByText('This sign-in answer does not match the sign-in started on this device.')).toBeVisible();
  expect(discord.exchanges).toBe(0);
  expect(world.pepperRequests).toHaveLength(0);
});

test('a refused exchange, and a token with two audiences, stop before the account lookup', async ({
  context,
  page,
}) => {
  const { discord, world } = await start(context, { tokenStatus: 400 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue with Discord' }).click();
  await expect(page.getByText('Discord could not complete the sign-in.')).toBeVisible();
  Object.assign(discord, { tokenStatus: undefined, aud: [DISCORD_CLAIMS.aud, 'other'] });
  await page.getByRole('button', { name: 'Start again' }).click();
  await page.getByRole('button', { name: 'Continue with Discord' }).click();
  await expect(page.getByText('The sign-in service answered with something Kamui could not read.')).toBeVisible();
  expect(world.pepperRequests).toHaveLength(0);
});

test('a key the registry does not hold is never proved with', async ({ context, page }) => {
  const world = Object.assign(newWorld(), { discordKeyHash: '0x1234' });
  await start(context, {}, world);
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue with Discord' }).click();
  await expect(page.getByText('Kamui cannot verify sign-ins from this account provider right now.')).toBeVisible(
    signingIn,
  );
  expect(world.recoverRequests).toHaveLength(0);
});
