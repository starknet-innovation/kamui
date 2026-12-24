import { beforeEach, expect, test } from 'bun:test';
import { phone } from './native';

const { secureStore } = await import('../src/store');

beforeEach(() => phone.reset());

const everything = () => [...phone.storage.values()].map((entry) => entry.value).join('\n');

test('keeps short, long and non-ASCII values', () => {
  const store = secureStore();
  for (const value of ['', 'x', 'k'.repeat(1800), 'long '.repeat(3000), '日本語🎮'.repeat(900)]) {
    store.setItem('kamui.connection', value);
    expect(store.getItem('kamui.connection')).toBe(value);
  }
});

test('an absent, removed or incomplete value reads as null', () => {
  const store = secureStore();
  expect(store.getItem('a')).toBeNull();
  store.removeItem('a');
  expect(phone.storage.size).toBe(0);
  store.setItem('a', 'v');
  store.removeItem('a');
  expect(store.getItem('a')).toBeNull();
  store.setItem('a', 'y'.repeat(4000));
  phone.storage.delete('kamui/a.a.1');
  phone.storage.delete('kamui/a.b.1');
  expect(store.getItem('a')).toBeNull();
});

test('leaves nothing of a replaced or removed value on the phone', () => {
  const store = secureStore();
  store.setItem('a', 'first-secret'.repeat(500));
  store.setItem('a', 'second-secret');
  expect(everything()).not.toContain('first-secret');
  store.setItem('a', 'third-secret'.repeat(500));
  store.removeItem('a');
  expect(everything()).not.toContain('secret');
});

test('an app stopped while writing keeps the previous value', () => {
  const store = secureStore();
  store.setItem('a', 'previous');
  const set = phone.storage.set.bind(phone.storage);
  phone.storage.set = (key, entry) => {
    if (key === 'kamui/a') throw new Error('stopped');
    return set(key, entry);
  };
  try {
    expect(() => store.setItem('a', 'next')).toThrow('stopped');
  } finally {
    phone.storage.set = set;
  }
  expect(store.getItem('a')).toBe('previous');
});

test('asks for storage that stays on this unlocked device, apart per service', () => {
  secureStore().setItem('a', 'one');
  secureStore('other').setItem('a', 'two');
  expect(secureStore().getItem('a')).toBe('one');
  for (const { options } of phone.storage.values()) expect(options.keychainAccessible).toBe(6);
});
