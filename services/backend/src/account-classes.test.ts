import { expect, test } from 'bun:test';
import {
  accountClasses,
  formatClassList,
  isKnownClass,
  isLegacyClass,
  legacyAccountClassHashes,
  parseClassList,
  sameClass,
  upgradeTargets,
} from '@kamui/shared/account-classes';

test('a class list is parsed, checked and deduplicated; unset or blank is none', () => {
  expect(parseClassList(undefined, 'X')).toEqual([]);
  expect(parseClassList(' , ', 'X')).toEqual([]);
  expect(parseClassList('0x1, 0x2,0x0001', 'X')).toEqual(['0x1', '0x2']);
  expect(() => parseClassList('0x1,class', 'SN_MAIN_KAMUI_LEGACY_ACCOUNT_CLASS_HASHES')).toThrow(
    'SN_MAIN_KAMUI_LEGACY_ACCOUNT_CLASS_HASHES holds a value that is not a class hash',
  );
  expect(formatClassList(['0x1', '0x2'])).toBe('0x1,0x2');
});

test('the legacy list is read for the chain; a generic setting wins, an empty one means none', () => {
  const vars = {
    SN_SEPOLIA_KAMUI_LEGACY_ACCOUNT_CLASS_HASHES: '0x5e,0x5f',
    SN_MAIN_KAMUI_LEGACY_ACCOUNT_CLASS_HASHES: '0x3a',
  };
  expect(legacyAccountClassHashes('SN_SEPOLIA', vars)).toEqual(['0x5e', '0x5f']);
  expect(legacyAccountClassHashes('SN_MAIN', vars)).toEqual(['0x3a']);
  expect(legacyAccountClassHashes('SN_MAIN', { ...vars, KAMUI_LEGACY_ACCOUNT_CLASS_HASHES: '0x9' })).toEqual(['0x9']);
  expect(legacyAccountClassHashes('SN_MAIN', { ...vars, KAMUI_LEGACY_ACCOUNT_CLASS_HASHES: '' })).toEqual([]);
  expect(legacyAccountClassHashes('SN_MAIN', {})).toEqual([]);
});

test('the served classes are the current one first, then the legacy ones, which never repeat it', () => {
  const classes = accountClasses('SN_MAIN', {
    SN_MAIN_KAMUI_ACCOUNT_CLASS_HASH: '0x3a',
    SN_MAIN_KAMUI_LEGACY_ACCOUNT_CLASS_HASHES: '0x1,0x003a,0x2',
  });
  expect(classes).toEqual({ current: '0x3a', legacy: ['0x1', '0x2'], known: ['0x3a', '0x1', '0x2'] });
  expect(
    accountClasses('SN_MAIN', { KAMUI_ACCOUNT_CLASS_HASH: '0x7', SN_MAIN_KAMUI_ACCOUNT_CLASS_HASH: '0x3a' }).known,
  ).toEqual(['0x7']);
  expect(() => accountClasses('SN_MAIN', { SN_SEPOLIA_KAMUI_ACCOUNT_CLASS_HASH: '0x5e' })).toThrow(
    'SN_MAIN_KAMUI_ACCOUNT_CLASS_HASH',
  );
  expect(isKnownClass('0x0002', classes.known)).toBe(true);
  expect(isKnownClass('0x3', classes.known)).toBe(false);
  expect(isKnownClass(undefined, classes.known)).toBe(false);
  expect(isLegacyClass('0x1', classes)).toBe(true);
  expect(isLegacyClass('0x3a', classes)).toBe(false);
  expect(sameClass('0x0A', '0xa')).toBe(true);
  expect(sameClass('0xa', 'a')).toBe(false);
});

test('upgrade classes are none by default, read per chain, and must be served', () => {
  const classes = { known: ['0x3a', '0x1'] };
  const vars = { SN_MAIN_KAMUI_UPGRADE_CLASS_HASHES: '0x003a', SN_SEPOLIA_KAMUI_UPGRADE_CLASS_HASHES: '0x1' };
  expect(upgradeTargets('SN_MAIN', {}, classes)).toEqual([]);
  expect(upgradeTargets('SN_MAIN', vars, classes)).toEqual(['0x003a']);
  expect(upgradeTargets('SN_SEPOLIA', vars, classes)).toEqual(['0x1']);
  expect(upgradeTargets('SN_MAIN', { ...vars, KAMUI_UPGRADE_CLASS_HASHES: '' }, classes)).toEqual([]);
  expect(() => upgradeTargets('SN_MAIN', { KAMUI_UPGRADE_CLASS_HASHES: '0x3a,0x9' }, classes)).toThrow(
    'UPGRADE_CLASS_NOT_SERVED',
  );
  expect(() => upgradeTargets('SN_MAIN', { KAMUI_UPGRADE_CLASS_HASHES: 'latest' }, classes)).toThrow(
    'not a class hash',
  );
});
