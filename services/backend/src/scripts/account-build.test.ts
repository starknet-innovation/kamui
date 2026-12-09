import { expect, test } from 'bun:test';
import { accountBuildFeatures } from './account-build';

test('the account is built for the chain it is declared on', () => {
  expect(accountBuildFeatures('SN_MAIN')).toEqual([]);
  expect(accountBuildFeatures('SN_SEPOLIA')).toEqual(['--no-default-features', '--features', 'sepolia']);
  expect(() => accountBuildFeatures('SN_DEVNET')).toThrow('only SN_MAIN and SN_SEPOLIA');
});
