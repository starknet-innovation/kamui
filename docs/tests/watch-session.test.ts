import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { storeConnection, type Connection } from '@starknetfoundation/kamui-sdk';
import type { ProviderInterface } from 'starknet';
import { watchSharedSession } from '../snippets/browser/watch-session';

const initial: Connection = {
  account: '0x1',
  chainId: '0x2',
  classHash: '0x3',
  session: { privateKey: '0x4', publicKey: '0x5', validUntil: Math.floor(Date.now() / 1000) + 3600, maxCalls: 1 },
};
const renewed: Connection = { ...initial, session: { ...initial.session, maxCalls: 10 } };
const laterRenewal: Connection = {
  ...renewed,
  session: { ...renewed.session, validUntil: renewed.session.validUntil + 60 },
};
const storage = new Map<string, string>();
const browser = {
  window: new EventTarget(),
  localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
  },
};
const originalGlobals = Object.getOwnPropertyDescriptors(globalThis);

beforeEach(() => {
  storage.clear();
  storeConnection(initial, browser.localStorage);
  for (const [key, value] of Object.entries(browser)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
});

afterEach(() => {
  for (const key of Object.keys(browser)) {
    const original = originalGlobals[key];
    if (original) Object.defineProperty(globalThis, key, original);
    else Reflect.deleteProperty(globalThis, key);
  }
});

function fakeProvider() {
  const getBlockNumber = mock(async () => 101);
  const callContract = async () => ['0x' + initial.session.validUntil.toString(16), '0xa', '0x0', '0x1'];
  return { getBlockNumber, provider: { getBlockNumber, callContract } as unknown as ProviderInterface };
}

test('adopts popup terms when the deadline stays the same', () => {
  const { getBlockNumber, provider } = fakeProvider();
  const onConnection = mock(() => {});
  const watcher = watchSharedSession(initial, provider, onConnection, () => {});
  try {
    storeConnection(renewed, browser.localStorage);
    expect(watcher.adoptRenewal(renewed)).toBe(true);
    expect(onConnection).toHaveBeenCalledWith(renewed);
    expect(getBlockNumber).toHaveBeenCalledTimes(2);
  } finally {
    watcher.stop();
  }
});

test('a late popup result has no effect after cleanup', () => {
  const { getBlockNumber, provider } = fakeProvider();
  const onConnection = mock(() => {});
  const watcher = watchSharedSession(initial, provider, onConnection, () => {});
  try {
    watcher.stop();
    storeConnection(laterRenewal, browser.localStorage);
    expect(watcher.adoptRenewal(laterRenewal)).toBe(false);
    expect(onConnection).not.toHaveBeenCalled();
    expect(getBlockNumber).toHaveBeenCalledTimes(1);
  } finally {
    watcher.stop();
  }
});

test('a callback that tears down the watcher does not start another poll', () => {
  const { getBlockNumber, provider } = fakeProvider();
  const watcher = watchSharedSession(
    initial,
    provider,
    () => watcher.stop(),
    () => {},
  );
  try {
    storeConnection(laterRenewal, browser.localStorage);
    expect(watcher.adoptRenewal(laterRenewal)).toBe(true);
    expect(getBlockNumber).toHaveBeenCalledTimes(1);
  } finally {
    watcher.stop();
  }
});

test('adopts a renewal saved by another tab', () => {
  const { getBlockNumber, provider } = fakeProvider();
  const onConnection = mock(() => {});
  const watcher = watchSharedSession(initial, provider, onConnection, () => {});
  try {
    storeConnection(laterRenewal, browser.localStorage);
    const event = Object.assign(new Event('storage'), { storageArea: browser.localStorage });
    browser.window.dispatchEvent(event);
    expect(onConnection).toHaveBeenCalledWith(laterRenewal);
    expect(getBlockNumber).toHaveBeenCalledTimes(2);
  } finally {
    watcher.stop();
  }
});
