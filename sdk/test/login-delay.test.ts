// The waiting period for logins: the calls, and the constants against the contract's source.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { RpcError, type ProviderInterface } from 'starknet';
import {
  KamuiReader,
  LOGIN_DELAY_NOTICE_SECONDS,
  LOGIN_FINISH_WINDOW_SECONDS,
  MAX_LOGIN_DELAY_SECONDS,
  MIN_LOGIN_DELAY_SECONDS,
  finishLoginCall,
  loginDelayNotice,
  setLoginDelayCall,
} from '../src';

const source = readFileSync(new URL('../../contracts/src/social/component.cairo', import.meta.url), 'utf8');

describe('the waiting period for logins', () => {
  test('the bounds are the contract ones', () => {
    const constant = (name: string) => new RegExp(`pub const ${name}: u64 = (\\w+);`).exec(source)![1]!;
    expect(Number(constant('MIN_LOGIN_DELAY'))).toBe(MIN_LOGIN_DELAY_SECONDS);
    expect(constant('MAX_LOGIN_DELAY')).toBe('RECOVERY_DELAY');
    expect(Number(constant('RECOVERY_DELAY'))).toBe(MAX_LOGIN_DELAY_SECONDS);
    expect(Number(constant('LOGIN_DELAY_NOTICE'))).toBe(LOGIN_DELAY_NOTICE_SECONDS);
    expect(Number(constant('FINALIZE_WINDOW'))).toBe(LOGIN_FINISH_WINDOW_SECONDS);
  });

  test('set_login_delay takes 0 or a period in range', () => {
    expect(setLoginDelayCall('0x1', 86_400)).toEqual({
      contractAddress: '0x1',
      entrypoint: 'set_login_delay',
      calldata: ['0x15180'],
    });
    expect(setLoginDelayCall('0x1', 0).calldata).toEqual(['0x0']);
    for (const seconds of [1, 86_399, 604_801, 90_000.5, -1, Number.NaN])
      expect(() => setLoginDelayCall('0x1', seconds)).toThrow(/login delay/);
  });

  test('a change takes two days, or the period in force if that is longer', () => {
    expect([0, 86_400, 259_200, 604_800].map((delay) => loginDelayNotice({ delay }))).toEqual([
      172_800, 172_800, 259_200, 604_800,
    ]);
  });

  test('finishing sends the key and its signature', () => {
    expect(finishLoginCall('0x1', '0xabc', ['0x5', '0x6'])).toEqual({
      contractAddress: '0x1',
      entrypoint: 'finalize_override_recovery',
      calldata: ['0xabc', '0x2', '0x5', '0x6'],
    });
  });

  test('the reader answers the period, a request, and null on a class without either', async () => {
    const reader = (answer: () => string[]) =>
      new KamuiReader({ callContract: async () => answer() } as unknown as ProviderInterface, '0x1');
    expect(await reader(() => ['0x15180', '0x0', '0x64', '0x1']).loginDelay()).toEqual({
      delay: 86_400,
      next: { delay: 0, at: 100 },
      pendingIsLogin: true,
    });
    expect(await reader(() => ['0x0', '0x0', '0x0', '0x0']).loginDelay()).toEqual({
      delay: 0,
      next: null,
      pendingIsLogin: false,
    });
    const missing = () => {
      throw new RpcError({ code: 21, message: 'Entry point not found' } as never, 'starknet_call', {});
    };
    expect(await reader(missing).loginDelay()).toBeNull();
    await expect(
      reader(() => {
        throw new Error('offline');
      }).loginDelay(),
    ).rejects.toThrow('offline');
  });
});
