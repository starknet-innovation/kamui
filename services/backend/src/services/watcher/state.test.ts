import { describe, expect, test } from 'bun:test';
import { nextWatcherCheckpoint } from './state';

describe('nextWatcherCheckpoint', () => {
  const v1 = { version: 1, chain: 'sepolia', registry_address: '0x1', last_checked_block: 10 } as const;
  const v2 = { ...v1, version: 2, last_checked_block_hash: '0xaa' } as const;
  const v3 = { ...v2, version: 3, registry_class_hash: '0xbb' } as const;
  const firstSeen = { iss: 'issuer', kid: 'key', first_seen: '2026-01-01T00:00:00Z' };
  const v4 = { ...v3, version: 4 as const, missing_keys: [firstSeen] };
  const missingKeys = new Map([['issuer\nkey', Date.parse(firstSeen.first_seen)]]);
  const result = { classHash: '0xdd', missingKeys };

  test('a successful pass advances the boundary and clears resolved keys', () => {
    expect(nextWatcherCheckpoint(v4, 20, '0xcc', 0, { classHash: '0xdd' })).toEqual({
      block: 20, blockHash: '0xcc', classHash: '0xdd', missingKeys: new Map(), publishedKeys: new Map(),
    });
  });

  for (const code of [1, 2] as const) {
    test(`exit ${code} saves changed grace periods without moving the boundary or adopting a new class`, () => {
      const previous = { block: 10, blockHash: '0xaa', classHash: '0xbb' };
      expect(nextWatcherCheckpoint(v3, 20, '0xcc', code, result)).toEqual({ ...previous, missingKeys, publishedKeys: new Map() });
      expect(nextWatcherCheckpoint(v4, 20, '0xcc', code, { ...result, missingKeys: new Map() }))
        .toEqual({ ...previous, missingKeys: new Map(), publishedKeys: new Map() });
    });

    test(`exit ${code} skips writes for unchanged keys or an incomplete baseline`, () => {
      for (const state of [null, v1, v2, v4]) {
        expect(nextWatcherCheckpoint(state, 20, '0xcc', code, result)).toBeNull();
      }
      expect(nextWatcherCheckpoint(v4, 20, '0xcc', code, { classHash: '0xdd' })).toBeNull();
    });
  }
});
