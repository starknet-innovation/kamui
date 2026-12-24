// Stand-ins for the phone: secure storage, the system browser and links. Import this before the
// package. `phone` is what a test drives and reads.
import { mock } from 'bun:test';

type AuthResult = { type: string; url?: string };
type Entry = { value: string; options: Record<string, unknown> };

export const phone = {
  os: 'ios' as string,
  version: '18.0' as string | number,
  storage: new Map<string, Entry>(),
  links: new Set<(event: { url: string }) => void>(),
  dismissed: 0,
  openings: [] as { url: string; redirectUrl: string; options: Record<string, any> }[],
  /** The browser at the start page: an answer of its own, or null to go on to the keychain. */
  arrive: (() => null) as (url: string, headers: Record<string, string>) => AuthResult | null,
  /** What the user and the keychain do with an opened address. */
  browse: (async () => ({ type: 'cancel' })) as (url: string, headers: Record<string, string>) => Promise<AuthResult>,
  reset() {
    Object.assign(phone, {
      os: 'ios',
      version: '18.0',
      dismissed: 0,
      openings: [],
      arrive: () => null,
      browse: async () => ({ type: 'cancel' }),
    });
    phone.storage.clear();
    phone.links.clear();
  },
};

mock.module('react-native', () => ({
  Platform: {
    get OS() {
      return phone.os;
    },
    get Version() {
      return phone.version;
    },
  },
  Linking: {
    addEventListener(_type: string, listener: (event: { url: string }) => void) {
      phone.links.add(listener);
      return { remove: () => phone.links.delete(listener) };
    },
  },
}));

mock.module('expo-crypto', () => ({
  getRandomValues: <T extends Uint8Array>(array: T) => crypto.getRandomValues(array),
}));

mock.module('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
  getItem: (key: string, options: Record<string, unknown>) =>
    phone.storage.get(`${options.keychainService}/${key}`)?.value ?? null,
  setItem(key: string, value: string, options: Record<string, unknown>) {
    // The rules of the real one: these keys only, and the size old iOS versions refused.
    if (!/^[\w.-]+$/.test(key)) throw new Error(`Invalid key ${key}`);
    if (new TextEncoder().encode(value).length > 2048) throw new Error('value too large');
    phone.storage.set(`${options.keychainService}/${key}`, { value, options });
  },
}));

mock.module('expo-web-browser', () => ({
  openAuthSessionAsync(url: string, redirectUrl: string, options: Record<string, any>) {
    const headers = options.additionalHeaderFields ?? {};
    const answer = phone.arrive(url, headers);
    if (answer) return Promise.resolve(answer);
    phone.openings.push({ url, redirectUrl, options });
    return phone.browse(url, headers);
  },
  dismissAuthSession: () => void phone.dismissed++,
}));
