// The SDK makes session keys and request ids with `crypto.getRandomValues`, a global that React
// Native does not have. expo-crypto reads the operating system's secure random source.
import { getRandomValues } from 'expo-crypto';

const target = globalThis as { crypto?: { getRandomValues?: unknown } };
if (typeof target.crypto?.getRandomValues !== 'function') {
  if (target.crypto) target.crypto.getRandomValues = getRandomValues;
  else Object.defineProperty(target, 'crypto', { value: { getRandomValues }, configurable: true, writable: true });
}
