import { expect, test } from 'bun:test';
import { accountClassHash } from './env';

test('the account class hash is read for the chain, and an explicit one wins', () => {
  const vars = { SN_SEPOLIA_KAMUI_ACCOUNT_CLASS_HASH: '0x5e', SN_MAIN_KAMUI_ACCOUNT_CLASS_HASH: '0x3a' };
  expect(accountClassHash('SN_SEPOLIA', vars)).toBe('0x5e');
  expect(accountClassHash('SN_MAIN', vars)).toBe('0x3a');
  expect(accountClassHash('SN_MAIN', { ...vars, KAMUI_ACCOUNT_CLASS_HASH: '0x1' })).toBe('0x1');
  expect(() => accountClassHash('SN_MAIN', { SN_SEPOLIA_KAMUI_ACCOUNT_CLASS_HASH: '0x5e' })).toThrow('SN_MAIN_KAMUI_ACCOUNT_CLASS_HASH');
});

test('declaring the account writes the class hash under its chain, never the shared key', async () => {
  const source = await Bun.file(`${import.meta.dir}/scripts/declare-account.ts`).text();
  expect(source).toContain('[`${chain}_KAMUI_ACCOUNT_CLASS_HASH`]: class_hash');
  expect(source).not.toMatch(/\{\s*KAMUI_ACCOUNT_CLASS_HASH:/);
  const deployments = await Bun.file(`${import.meta.dir}/../deployments.env`).text();
  expect(deployments).not.toMatch(/^KAMUI_ACCOUNT_CLASS_HASH=/m);
});
