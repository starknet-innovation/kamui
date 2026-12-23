import { expect, test } from 'bun:test';
import { discord } from '@kamui/shared/discord';
import { claims, makeDevice, makeIssuer, makeService } from './helpers';
import { loadConfig } from '../src/config';

test('Discord requires explicit opt-in, singleton audience and a device key proof', async () => {
  const issuer = await makeIssuer('local', 4096);
  const { audiences } = loadConfig({ DISCORD_AUDIENCES: discord.client });
  const service = makeService([issuer], { audiences });
  const device = makeDevice();
  const payload = claims({ iss: discord.iss, aud: [discord.client], nonce: device.nonce });
  const jwt = await issuer.sign(payload);
  const request = { jwt, ...device.proof };
  expect((await makeService([issuer]).post(request)).status).toBe(403);
  expect((await service.post({ jwt, ...makeDevice().proof })).status).not.toBe(200);
  expect((await service.post(request)).status).toBe(200);
  for (const patch of [
    { aud: discord.client },
    { aud: ['wrong'] },
    { aud: [discord.client, discord.client] },
    { azp: 'wrong' },
  ]) {
    const bad = await issuer.sign({ ...payload, ...patch });
    expect((await service.post({ ...request, jwt: bad })).status).toBe(400);
  }
  expect(() => loadConfig({ DISCORD_AUDIENCES: 'other' })).toThrow('DISCORD_PROFILE_MISMATCH');
});
