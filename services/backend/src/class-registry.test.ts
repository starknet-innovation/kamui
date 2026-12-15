import { expect, test } from 'bun:test';
import { assertMainnetRegistryMatchesClass, mainnetClassRegistry, mainnetStartupRefusal, SN_MAIN_CLASS_REGISTRIES } from '@kamui/shared/class-registry';

const PROOF_CLASS = '0x10af11fa59a86e922eb295d89e70b49f98ef23a5afdab11ba0fa25b0e6152d0';
const TEST_REGISTRY = '0x1c3441b8c7423ac425cb59155dd4a261ddfb7cb3ad96ff2f531c3019c5f8237';
// contracts/docs/mainnet-foundation-registry.md: the class declared in D, the registry deployed in B, the executor deployed in E2.
const FOUNDATION_CLASS = '0x3d42ef387d26be1c300c9590a17b3941ee5fe3389bd868ceb3334385401edc7';
const FOUNDATION_REGISTRY = '0x42af5e310e393f7e83533cea62f907b8cd08eb745fef0e0243faf0b5bc1d403';
const FOUNDATION_EXECUTOR = '0xd17ddd1b715a5f2da677578508f019b01a868dafebadedff511b33f6167e67';

test('the proof class trusts the test registry and is not production; the Foundation class is the only production one', () => {
  expect(mainnetClassRegistry(PROOF_CLASS)).toMatchObject({ registry: TEST_REGISTRY, production: false });
  expect(mainnetClassRegistry('0x' + PROOF_CLASS.slice(2).padStart(64, '0'))).toMatchObject({ registry: TEST_REGISTRY });
  expect(mainnetClassRegistry(FOUNDATION_CLASS)).toEqual({ registry: FOUNDATION_REGISTRY, production: true, executor: FOUNDATION_EXECUTOR, note: expect.any(String) });
  expect(Object.entries(SN_MAIN_CLASS_REGISTRIES).filter(([, entry]) => entry.production).map(([cls]) => cls)).toEqual([FOUNDATION_CLASS]);
  for (const unknown of [undefined, '', 'class', '0x1234']) expect(mainnetClassRegistry(unknown)).toBeNull();
});

test('a registry setting that names another registry than the class trusts is refused, naming the setting', () => {
  expect(() => assertMainnetRegistryMatchesClass(PROOF_CLASS, { SN_MAIN_REGISTRY_ADDRESS: '0x1234' })).toThrow('CLASS_REGISTRY_MISMATCH SN_MAIN_REGISTRY_ADDRESS');
  expect(() => assertMainnetRegistryMatchesClass(PROOF_CLASS, { SN_MAIN_REGISTRY_ADDRESS: TEST_REGISTRY, SN_MAIN_PINNED_REGISTRY_ADDRESS: 'registry' })).toThrow('CLASS_REGISTRY_MISMATCH SN_MAIN_PINNED_REGISTRY_ADDRESS');
  expect(assertMainnetRegistryMatchesClass(PROOF_CLASS, { SN_MAIN_REGISTRY_ADDRESS: TEST_REGISTRY.toUpperCase().replace('0X', '0x'), SN_MAIN_PINNED_REGISTRY_ADDRESS: undefined })?.registry).toBe(TEST_REGISTRY);
  // Nothing to compare for a class the table does not know.
  expect(assertMainnetRegistryMatchesClass('0x1234', { SN_MAIN_REGISTRY_ADDRESS: '0x1' })).toBeNull();
});

test('an SN_MAIN API refuses to start with a class the table does not know, or a registry setting the class does not trust', async () => {
  const { mainnetStartupRefusal } = await import('@kamui/shared/class-registry');
  expect(mainnetStartupRefusal(PROOF_CLASS, { SN_MAIN_REGISTRY_ADDRESS: TEST_REGISTRY, SN_MAIN_PINNED_REGISTRY_ADDRESS: undefined })).toBeNull();
  // The window right after a new class is declared and before it is added here.
  expect(mainnetStartupRefusal('0xbaceb0a540f1d40ebfa240db932bf88fa0ece9e7300ec53d81db9f04202aab', { SN_MAIN_REGISTRY_ADDRESS: '0x4d0bad70' })).toEqual({ event: 'class_registry_unknown' });
  expect(mainnetStartupRefusal(PROOF_CLASS, { SN_MAIN_PINNED_REGISTRY_ADDRESS: '0x1234' })).toEqual({ event: 'class_registry_mismatch', setting: 'SN_MAIN_PINNED_REGISTRY_ADDRESS' });
});

test('a production class pins its executor: the configured one must match it, unset takes it', async () => {
  const { mainnetClassExecutor } = await import('@kamui/shared/class-registry');
  const entry = { registry: '0xabc', production: true, executor: '0xe1', note: 'test' };
  expect(mainnetClassExecutor(entry, undefined)).toBe('0xe1');
  expect(mainnetClassExecutor(entry, '0x00E1')).toBe('0xe1');
  expect(() => mainnetClassExecutor(entry, '0xe2')).toThrow('CLASS_EXECUTOR_MISMATCH');
  expect(() => mainnetClassExecutor({ ...entry, executor: undefined }, '0xe1')).toThrow('CLASS_EXECUTOR_MISMATCH');
});

test('the Foundation registry in the table is the one compiled into the mainnet class (component.cairo)', async () => {
  const source = await Bun.file(`${import.meta.dir}/../../../contracts/src/social/component.cairo`).text();
  const felts = [...source.matchAll(/0x[0-9a-fA-F]{60,64}/g)].map((m) => BigInt(m[0]));
  expect(felts).toContain(BigInt(FOUNDATION_REGISTRY));
  const both = (registry: string) => ({ SN_MAIN_REGISTRY_ADDRESS: registry, SN_MAIN_PINNED_REGISTRY_ADDRESS: registry });
  expect(mainnetStartupRefusal(FOUNDATION_CLASS, both(FOUNDATION_REGISTRY))).toBeNull();
  expect(mainnetStartupRefusal(FOUNDATION_CLASS, both(TEST_REGISTRY))).toEqual({ event: 'class_registry_mismatch', setting: 'SN_MAIN_REGISTRY_ADDRESS' });
});
