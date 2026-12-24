// Where the session's private key is kept: the iOS Keychain, or on Android a file encrypted with a
// Keystore key, through expo-secure-store.
import type { KeyValueStore } from '@starknetfoundation/kamui-sdk';
import * as SecureStore from 'expo-secure-store';

// Some iOS versions refuse values above about 2048 bytes, and a session with a long scope is
// longer. A value is split into parts, written in full before the head points at them, so that an
// app stopped halfway still reads the previous value.
const PART_BYTES = 1800;
// expo-secure-store deletes only asynchronously, and a late delete could take a newer value with
// it. Overwriting is synchronous and leaves nothing of the secret behind.
const BLANK = '-';

const isAscii = (value: string) => /^[\x20-\x7e]*$/.test(value);

function split(value: string): string[] {
  // Three bytes is the most one UTF-16 unit takes in UTF-8.
  const size = isAscii(value) ? PART_BYTES : PART_BYTES / 3;
  const parts: string[] = [];
  for (let at = 0; at < value.length || at === 0; at += size) parts.push(value.slice(at, at + size));
  return parts;
}

/**
 * A store in the device's secure storage, readable only while the device is unlocked and never
 * moved to another device by a backup. `service` separates two wallets in one app.
 */
export function secureStore(service = 'kamui'): KeyValueStore {
  const options: SecureStore.SecureStoreOptions = {
    keychainService: service,
    keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  };
  const read = (key: string) => SecureStore.getItem(key, options);
  const write = (key: string, value: string) => SecureStore.setItem(key, value, options);
  const partKey = (key: string, side: string, index: number) => `${key}.${side}.${index}`;

  const head = (key: string): { side: 'a' | 'b'; count: number } | null => {
    const match = /^([ab]):(\d+)$/.exec(read(key) ?? '');
    return match ? { side: match[1] as 'a' | 'b', count: Number(match[2]) } : null;
  };
  /** Overwrites every part ever written on one side: parts are numbered without gaps. */
  const wipe = (key: string, side: string, from = 0) => {
    for (let index = from; ; index++) {
      const part = read(partKey(key, side, index));
      if (part === null) return;
      if (part !== BLANK) write(partKey(key, side, index), BLANK);
    }
  };

  return {
    getItem(key) {
      const current = head(key);
      if (!current) return null;
      let value = '';
      for (let index = 0; index < current.count; index++) {
        const part = read(partKey(key, current.side, index));
        if (part === null) return null;
        value += part;
      }
      return value;
    },
    setItem(key, value) {
      const previous = head(key)?.side ?? 'b';
      const side = previous === 'a' ? 'b' : 'a';
      const parts = split(value);
      parts.forEach((part, index) => write(partKey(key, side, index), part));
      write(key, `${side}:${parts.length}`);
      wipe(key, side, parts.length);
      wipe(key, previous);
    },
    removeItem(key) {
      if (read(key) === null) return;
      write(key, BLANK);
      wipe(key, 'a');
      wipe(key, 'b');
    },
  };
}
