// The nonce memory on its own (audit finding M2 / M9): use counting, expiry, the cap.
import { describe, expect, test } from 'bun:test';
import { ReplayMemory } from '../src/replay';
import { GOOGLE } from './helpers';

describe('ReplayMemory', () => {
  test('answers a nonce maxUses times, then reports a replay; other nonces are unaffected', () => {
    const m = new ReplayMemory(() => 1_000, 2, 100);
    expect(m.use(GOOGLE, '0x1', 5_000)).toBe('ok');
    expect(m.use(GOOGLE, '0x1', 5_000)).toBe('ok');
    expect(m.use(GOOGLE, '0x1', 5_000)).toBe('replayed');
    expect(m.use(GOOGLE, '0x1', 5_000)).toBe('replayed');
    expect(m.use(GOOGLE, '0x2', 5_000)).toBe('ok');
    // The same nonce under another issuer is another pair.
    expect(m.use('https://appleid.apple.com', '0x1', 5_000)).toBe('ok');
    expect(m.size).toBe(3);
  });

  test('maxUses 1 refuses the second request', () => {
    const m = new ReplayMemory(() => 1_000, 1, 100);
    expect(m.use(GOOGLE, '0x1', 5_000)).toBe('ok');
    expect(m.use(GOOGLE, '0x1', 5_000)).toBe('replayed');
  });

  test('a nonce is forgotten at its expiry, and an already expired one is not remembered', () => {
    let t = 1_000;
    const m = new ReplayMemory(() => t, 1, 100);
    expect(m.use(GOOGLE, '0x1', 2_000)).toBe('ok');
    t = 1_999;
    expect(m.use(GOOGLE, '0x1', 2_000)).toBe('replayed');
    t = 2_000;
    expect(m.use(GOOGLE, '0x1', 2_000)).toBe('ok'); // nothing kept: expiresAt <= now
    expect(m.size).toBe(0);
    expect(m.use(GOOGLE, '0x3', 1_500)).toBe('ok');
    expect(m.size).toBe(0);
  });

  test('at the cap, expired entries are dropped to make room; with none to drop, new nonces are refused', () => {
    let t = 0;
    const m = new ReplayMemory(() => t, 1, 3, 1_000_000); // sweep only when forced by the cap
    expect(m.use(GOOGLE, '0xa', 100)).toBe('ok');
    expect(m.use(GOOGLE, '0xb', 100)).toBe('ok');
    expect(m.use(GOOGLE, '0xc', 10_000)).toBe('ok');
    expect(m.use(GOOGLE, '0xd', 10_000)).toBe('full');
    // A nonce already in memory is still tracked while the memory is full.
    expect(m.use(GOOGLE, '0xc', 10_000)).toBe('replayed');
    expect(m.size).toBe(3);
    t = 101; // two entries have expired: room for two more, then full again
    expect(m.use(GOOGLE, '0xd', 10_000)).toBe('ok');
    expect(m.use(GOOGLE, '0xe', 10_000)).toBe('ok');
    expect(m.use(GOOGLE, '0xf', 10_000)).toBe('full');
    expect(m.size).toBe(3);
  });

  test('expired entries are also swept periodically, not only at the cap', () => {
    let t = 0;
    const m = new ReplayMemory(() => t, 1, 1_000, 60_000);
    for (let i = 0; i < 10; i++) m.use(GOOGLE, `0x${i}`, 1_000);
    expect(m.size).toBe(10);
    t = 30_000;
    m.use(GOOGLE, '0xaa', 100_000); // within the sweep interval: nothing dropped yet
    expect(m.size).toBe(11);
    t = 60_000;
    m.use(GOOGLE, '0xbb', 100_000);
    expect(m.size).toBe(2);
  });

  test('refuses a non-positive or fractional configuration', () => {
    expect(() => new ReplayMemory(() => 0, 0, 10)).toThrow('maxUses');
    expect(() => new ReplayMemory(() => 0, 1.5, 10)).toThrow('maxUses');
    expect(() => new ReplayMemory(() => 0, 1, 0)).toThrow('maxEntries');
  });
});
