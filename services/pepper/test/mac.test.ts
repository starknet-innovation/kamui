// The deriver over a KMS-held key, against a fake MAC client that computes HMAC-SHA-256 locally.
// What is tested is that this service asks for the right MACs and turns them into the same
// peppers as the in-memory deriver. The Cloud KMS client itself is tested in gcp-kms.test.ts.
import { describe, expect, test } from 'bun:test';
import { createHmac, randomBytes } from 'node:crypto';
import { keySource, PublicConfigError } from '../src/config';
import { encodeInput, inMemoryDeriver, keyCheckValue } from '../src/derive';
import { macDeriver, macKeyCheckValue, type MacClient } from '../src/mac';

const GOOGLE = 'https://accounts.google.com';

function fakeMac(key: Uint8Array) {
  const messages: Uint8Array[] = [];
  const client: MacClient = {
    async generateMac(message) {
      messages.push(message);
      return Uint8Array.from(createHmac('sha256', key).update(message).digest());
    },
  };
  return { client, messages };
}

const newKey = () => Uint8Array.from(randomBytes(32));

describe('MAC deriver', () => {
  test('gives the same pepper as the in-memory deriver for the same key', async () => {
    const key = newKey();
    const viaMac = macDeriver(fakeMac(key).client, 1);
    const inMemory = inMemoryDeriver(key, 1);
    for (const [iss, sub] of [
      [GOOGLE, '1'],
      [GOOGLE, '123456789012345678901'],
      ['https://appleid.apple.com', 'abc.def'],
    ] as const) {
      expect(await viaMac.derive(iss, sub)).toBe(await inMemory.derive(iss, sub));
    }
  });

  test('sends the key holder exactly the derivation message, nothing else', async () => {
    const mac = fakeMac(newKey());
    await macDeriver(mac.client, 1).derive(GOOGLE, 'sub-1');
    expect(mac.messages).toHaveLength(1);
    expect(Buffer.from(mac.messages[0]!).equals(Buffer.from(encodeInput(GOOGLE, 'sub-1')))).toBe(true);
  });

  test('the key check value matches the in-memory one', async () => {
    const key = newKey();
    expect(await macKeyCheckValue(fakeMac(key).client)).toBe(keyCheckValue(key));
  });

  test('refuses empty input and a MAC of the wrong length', async () => {
    const mac = fakeMac(newKey());
    await expect(macDeriver(mac.client, 1).derive('', 'x')).rejects.toThrow('EMPTY_INPUT');
    const short: MacClient = { generateMac: async () => new Uint8Array(16) };
    await expect(macDeriver(short, 1).derive(GOOGLE, 'x')).rejects.toThrow('BAD_MAC_LENGTH');
    await expect(macKeyCheckValue(short)).rejects.toThrow('BAD_MAC_LENGTH');
  });

  test('a key holder failure surfaces as an error, not as a pepper', async () => {
    const failing: MacClient = {
      generateMac: async () => {
        throw new Error('PERMISSION_DENIED');
      },
    };
    await expect(macDeriver(failing, 1).derive(GOOGLE, 'x')).rejects.toThrow();
  });
});

describe('key source', () => {
  test('defaults to env and refuses anything unknown', () => {
    expect(keySource({})).toBe('env');
    expect(keySource({ PEPPER_KEY_SOURCE: 'env' })).toBe('env');
    expect(() => keySource({ PEPPER_KEY_SOURCE: 'file' })).toThrow(/must be env or gcp-kms/);
  });

  test('refuses the removed AWS KMS source by name', () => {
    const error = (() => {
      try {
        keySource({ PEPPER_KEY_SOURCE: 'kms' });
      } catch (e) {
        return e;
      }
    })();
    expect(error).toBeInstanceOf(PublicConfigError);
    expect((error as PublicConfigError).code).toBe('key_source_kms_removed');
    expect((error as Error).message).toBe('PEPPER_KEY_SOURCE=kms (AWS KMS) is no longer supported; use gcp-kms');
  });
});
