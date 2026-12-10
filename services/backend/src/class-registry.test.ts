import { expect, test } from 'bun:test';
import { assertMainnetRegistryMatchesClass, mainnetClassRegistry, SN_MAIN_CLASS_REGISTRIES } from './class-registry';

const PROOF_CLASS = '0x10af11fa59a86e922eb295d89e70b49f98ef23a5afdab11ba0fa25b0e6152d0';
const TEST_REGISTRY = '0x1c3441b8c7423ac425cb59155dd4a261ddfb7cb3ad96ff2f531c3019c5f8237';

test('the proof class trusts the test registry and is not production; no class is production yet', () => {
  expect(mainnetClassRegistry(PROOF_CLASS)).toMatchObject({ registry: TEST_REGISTRY, production: false });
  expect(mainnetClassRegistry('0x' + PROOF_CLASS.slice(2).padStart(64, '0'))).toMatchObject({ registry: TEST_REGISTRY });
  expect(Object.values(SN_MAIN_CLASS_REGISTRIES).some((entry) => entry.production)).toBe(false);
  for (const unknown of [undefined, '', 'class', '0x1234']) expect(mainnetClassRegistry(unknown)).toBeNull();
});

test('a registry setting that names another registry than the class trusts is refused, naming the setting', () => {
  expect(() => assertMainnetRegistryMatchesClass(PROOF_CLASS, { SN_MAIN_REGISTRY_ADDRESS: '0x1234' })).toThrow('CLASS_REGISTRY_MISMATCH SN_MAIN_REGISTRY_ADDRESS');
  expect(() => assertMainnetRegistryMatchesClass(PROOF_CLASS, { SN_MAIN_REGISTRY_ADDRESS: TEST_REGISTRY, SN_MAIN_PINNED_REGISTRY_ADDRESS: 'registry' })).toThrow('CLASS_REGISTRY_MISMATCH SN_MAIN_PINNED_REGISTRY_ADDRESS');
  expect(assertMainnetRegistryMatchesClass(PROOF_CLASS, { SN_MAIN_REGISTRY_ADDRESS: TEST_REGISTRY.toUpperCase().replace('0X', '0x'), SN_MAIN_PINNED_REGISTRY_ADDRESS: undefined })?.registry).toBe(TEST_REGISTRY);
  // Nothing to compare for a class the table does not know.
  expect(assertMainnetRegistryMatchesClass('0x1234', { SN_MAIN_REGISTRY_ADDRESS: '0x1' })).toBeNull();
});
