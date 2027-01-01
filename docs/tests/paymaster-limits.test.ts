// The checks the paymaster example asks of your server: who, how often, and once per signed call.
import { afterEach, expect, setSystemTime, test } from 'bun:test';
import type { PaymasterInvoke } from '@starknetfoundation/kamui-sdk';
import { playerLimits } from '../snippets/paymaster/limits';

const START = 1_800_000_000;
const at = (seconds: number) => setSystemTime(new Date((START + seconds) * 1000));
afterEach(() => setSystemTime());

const players: Record<string, string | null> = { ana: '0x0a1', ben: '0xb2', new: null };
const limits = (callsPerMinute = 30) =>
  playerLimits({
    playerOf: async (request) => {
      const id = request.headers.get('x-player') ?? '';
      return id in players ? { id, account: players[id] ?? null } : null;
    },
    callsPerMinute,
  });
const from = (player: string) => new Request('https://game.test/api/paymaster', { headers: { 'x-player': player } });
const call = (account: string, nonce: string, validFor = 600) =>
  ({ account, nonce, executeBefore: Math.floor(Date.now() / 1000) + validFor }) as PaymasterInvoke;

test('pays only for a signed-in player, and only for their own account', async () => {
  at(0);
  const allow = limits();
  expect(await allow(from(''), call('0xa1', '0x1'))).toBe(false);
  expect(await allow(from('ben'), call('0xa1', '0x1'))).toBe(false);
  expect(await allow(from('ana'), call('0xa1', '0x1'))).toBe(true);
});

test('pays once per signed call, until it expires', async () => {
  at(0);
  const allow = limits();
  expect(await allow(from('ana'), call('0xa1', '0x1'))).toBe(true);
  expect(await allow(from('ana'), call('0xA1', '0x01'))).toBe('in-flight');
  expect(await allow(from('ben'), call('0xb2', '0x1'))).toBe(true);
  at(599);
  expect(await allow(from('ana'), call('0xa1', '0x1'))).toBe('in-flight');
  at(600);
  expect(await allow(from('ana'), call('0xa1', '0x1'))).toBe(true);
});

test('of the same call posted twice at once, one is paid for', async () => {
  at(0);
  const allow = limits();
  const same = call('0xa1', '0x1');
  expect(await Promise.all([allow(from('ana'), same), allow(from('ana'), same)])).toEqual([true, 'in-flight']);
});

test('a player over the limit waits, others do not, and the refused call can be sent later', async () => {
  at(0);
  const allow = limits(2);
  expect(await allow(from('ana'), call('0xa1', '0x1'))).toBe(true);
  at(30);
  expect(await allow(from('ana'), call('0xa1', '0x2'))).toBe(true);
  expect(await allow(from('ana'), call('0xa1', '0x3'))).toBe('rate-limited');
  expect(await allow(from('ben'), call('0xb2', '0x1'))).toBe(true);
  at(60);
  expect(await allow(from('ana'), call('0xa1', '0x3'))).toBe(true);
  expect(await allow(from('ana'), call('0xa1', '0x4'))).toBe('rate-limited');
});

test('refuses a call that has expired or stays valid for long', async () => {
  at(0);
  const allow = limits();
  expect(await allow(from('ana'), call('0xa1', '0x1', 0))).toBe(false);
  expect(await allow(from('ana'), call('0xa1', '0x1', 901))).toBe(false);
});

test('session approvals have a limit per day of their own, and a new player needs no linked account', async () => {
  at(0);
  const allow = limits(1);
  expect(await allow(from(''), call('0xc3', '0x1'), 'approval')).toBe(false);
  expect(await allow(from('ben'), call('0xa1', '0x1'), 'approval')).toBe(false);
  expect(await allow(from('new'), call('0xc3', '0x9'))).toBe(false);
  for (const nonce of ['0x1', '0x2', '0x3'])
    expect(await allow(from('new'), call('0xc3', nonce), 'approval')).toBe(true);
  expect(await allow(from('new'), call('0xc3', '0x4'), 'approval')).toBe('rate-limited');
  at(24 * 3600);
  expect(await allow(from('new'), call('0xc3', '0x4'), 'approval')).toBe(true);
  // Calls are counted apart.
  expect(await allow(from('ana'), call('0xa1', '0x1'), 'approval')).toBe(true);
  expect(await allow(from('ana'), call('0xa1', '0x2'))).toBe(true);
});
