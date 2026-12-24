import { expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { RETURN_PATH } from '../src/paths';

const withKamui = createRequire(import.meta.url)('../app.plugin.cjs');

test('adds the domain on both platforms, once, next to what is there', () => {
  const config = { name: 'x', ios: { associatedDomains: ['applinks:other.example'] } };
  const once = withKamui(config, { domain: 'mygame.example' });
  expect(once.ios.associatedDomains).toEqual(['applinks:other.example', 'webcredentials:mygame.example']);
  expect(once.android.intentFilters).toHaveLength(1);
  expect(once.android.intentFilters[0]).toMatchObject({
    autoVerify: true,
    data: [{ scheme: 'https', host: 'mygame.example', path: RETURN_PATH }],
  });
  expect(withKamui(once, { domain: 'mygame.example' })).toEqual(once);
});

test('refuses anything but a host name', () => {
  for (const domain of [undefined, 'https://mygame.example', 'mygame', 'mygame.example/x']) {
    expect(() => withKamui({}, { domain })).toThrow('domain');
  }
});
