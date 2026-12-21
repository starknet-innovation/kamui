import { expect, test } from 'bun:test';
import { accountClassHash, servedAccountClasses } from './env';

test('the account class hash is read for the chain, and an explicit one wins', () => {
  const vars = { SN_SEPOLIA_KAMUI_ACCOUNT_CLASS_HASH: '0x5e', SN_MAIN_KAMUI_ACCOUNT_CLASS_HASH: '0x3a' };
  expect(accountClassHash('SN_SEPOLIA', vars)).toBe('0x5e');
  expect(accountClassHash('SN_MAIN', vars)).toBe('0x3a');
  expect(accountClassHash('SN_MAIN', { ...vars, KAMUI_ACCOUNT_CLASS_HASH: '0x1' })).toBe('0x1');
  expect(() => accountClassHash('SN_MAIN', { SN_SEPOLIA_KAMUI_ACCOUNT_CLASS_HASH: '0x5e' })).toThrow('SN_MAIN_KAMUI_ACCOUNT_CLASS_HASH');
});

test('the legacy classes are read next to the current one, under the chain', () => {
  const vars = { SN_MAIN_KAMUI_ACCOUNT_CLASS_HASH: '0x3a', SN_MAIN_KAMUI_LEGACY_ACCOUNT_CLASS_HASHES: '0x1,0x2' };
  expect(servedAccountClasses('SN_MAIN', vars)).toEqual({ current: '0x3a', legacy: ['0x1', '0x2'], known: ['0x3a', '0x1', '0x2'] });
  expect(servedAccountClasses('SN_MAIN', { SN_MAIN_KAMUI_ACCOUNT_CLASS_HASH: '0x3a' })).toEqual({ current: '0x3a', legacy: [], known: ['0x3a'] });
});

test('declaring the account writes the class hash under its chain, never the shared key, and keeps the previous class as legacy', async () => {
  const source = await Bun.file(`${import.meta.dir}/scripts/declare-account.ts`).text();
  expect(source).toContain('[`${chain}_KAMUI_ACCOUNT_CLASS_HASH`]: class_hash');
  expect(source).not.toMatch(/\{\s*KAMUI_ACCOUNT_CLASS_HASH:/);
  expect(source).toContain('`${chain}_KAMUI_LEGACY_ACCOUNT_CLASS_HASHES`');
  expect(source).toContain('legacy.push(previous)');
  const deployments = await Bun.file(`${import.meta.dir}/../deployments.env`).text();
  expect(deployments).not.toMatch(/^KAMUI_ACCOUNT_CLASS_HASH=/m);
});
