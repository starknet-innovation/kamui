import { expect, test } from 'bun:test';
import { CLASS_UPGRADES, classUpgrades, assertMainnetRegistryMatchesClass, mainnetClassRegistry, mainnetIssuerRefusal, mainnetLegacyClassRefusal, mainnetStartupRefusal, SN_MAIN_CLASS_REGISTRIES } from '@kamui/shared/class-registry';

const PROOF_CLASS = '0x10af11fa59a86e922eb295d89e70b49f98ef23a5afdab11ba0fa25b0e6152d0';
const TEST_REGISTRY = '0x1c3441b8c7423ac425cb59155dd4a261ddfb7cb3ad96ff2f531c3019c5f8237';
// contracts/docs/mainnet-foundation-registry.md: the class declared in D, the registry deployed in B, the executor deployed in E2.
const FOUNDATION_CLASS = '0x3d42ef387d26be1c300c9590a17b3941ee5fe3389bd868ceb3334385401edc7';
const FOUNDATION_REGISTRY = '0x42af5e310e393f7e83533cea62f907b8cd08eb745fef0e0243faf0b5bc1d403';
const FOUNDATION_EXECUTOR = '0xd17ddd1b715a5f2da677578508f019b01a868dafebadedff511b33f6167e67';
// contracts/next-account-classes.txt: version 1, the first class that can be upgraded.
const UPGRADEABLE_CLASS = '0x706fed1f6ab5400d24a70c76d6f0123a457109fd9a5fb31a896f0c0416067e7';
// contracts/account-classes-v3.txt: version 3.
const VERSION_3_CLASS = '0x3896668f96ec7de5e033e95418cc0f4d5ba5c91ec82fca5e88e55da7d349278';

test('the proof class trusts the test registry and is not production; the three Foundation classes are the production ones', () => {
  expect(mainnetClassRegistry(PROOF_CLASS)).toMatchObject({ registry: TEST_REGISTRY, production: false });
  expect(mainnetClassRegistry('0x' + PROOF_CLASS.slice(2).padStart(64, '0'))).toMatchObject({ registry: TEST_REGISTRY });
  expect(mainnetClassRegistry(FOUNDATION_CLASS)).toEqual({ registry: FOUNDATION_REGISTRY, production: true, executor: FOUNDATION_EXECUTOR, issuers: ['google'], note: expect.any(String) });
  expect(Object.entries(SN_MAIN_CLASS_REGISTRIES).filter(([, entry]) => entry.production).map(([cls]) => cls)).toEqual([FOUNDATION_CLASS, UPGRADEABLE_CLASS, VERSION_3_CLASS]);
  // The same registry and executor, and two issuers more.
  expect(mainnetClassRegistry(UPGRADEABLE_CLASS)).toEqual({ registry: FOUNDATION_REGISTRY, production: true, executor: FOUNDATION_EXECUTOR, issuers: ['google', 'discord', 'twitch'], note: expect.any(String) });
  expect(mainnetClassRegistry(VERSION_3_CLASS)).toEqual({ registry: FOUNDATION_REGISTRY, production: true, executor: FOUNDATION_EXECUTOR, issuers: ['google', 'discord', 'facebook', 'twitch'], note: expect.any(String) });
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
  // The constant under #[cfg(feature: 'mainnet')] only, not any felt in the file (the Sepolia one is there too).
  const mainnet = /#\[cfg\(feature: 'mainnet'\)\]\s*pub const JWK_REGISTRY_ADDRESS: ContractAddress =\s*(0x[0-9a-fA-F]+);/.exec(source)?.[1];
  expect(mainnet).toBeDefined();
  expect(BigInt(mainnet!)).toBe(BigInt(FOUNDATION_REGISTRY));
  const both = (registry: string) => ({ SN_MAIN_REGISTRY_ADDRESS: registry, SN_MAIN_PINNED_REGISTRY_ADDRESS: registry });
  expect(mainnetStartupRefusal(FOUNDATION_CLASS, both(FOUNDATION_REGISTRY))).toBeNull();
  expect(mainnetStartupRefusal(FOUNDATION_CLASS, both(TEST_REGISTRY))).toEqual({ event: 'class_registry_mismatch', setting: 'SN_MAIN_REGISTRY_ADDRESS' });
});

test('version 1 takes Google, Discord and Twitch, and refuses Facebook and Apple; the first class takes Google only', () => {
  const discord = { AUTHORIZED_DISCORD_RECOVERY_CLIENT_ID: 'd' }, twitch = { AUTHORIZED_TWITCH_RECOVERY_CLIENT_ID: 't' };
  expect(mainnetIssuerRefusal(UPGRADEABLE_CLASS, { AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID: 'g', ...discord, ...twitch })).toBeNull();
  expect(mainnetIssuerRefusal(UPGRADEABLE_CLASS, { AUTHORIZED_FACEBOOK_RECOVERY_CLIENT_ID: 'f' })).toBe('AUTHORIZED_FACEBOOK_RECOVERY_CLIENT_ID');
  expect(mainnetIssuerRefusal(UPGRADEABLE_CLASS, { AUTHORIZED_APPLE_RECOVERY_CLIENT_ID: 'a' })).toBe('AUTHORIZED_APPLE_RECOVERY_CLIENT_ID');
  expect(mainnetIssuerRefusal(FOUNDATION_CLASS, discord)).toBe('AUTHORIZED_DISCORD_RECOVERY_CLIENT_ID');
  expect(mainnetIssuerRefusal(FOUNDATION_CLASS, twitch)).toBe('AUTHORIZED_TWITCH_RECOVERY_CLIENT_ID');
});

test('version 3 takes Google, Discord, Facebook and Twitch, and refuses Apple', () => {
  expect(mainnetIssuerRefusal(VERSION_3_CLASS, { AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID: 'g', AUTHORIZED_DISCORD_RECOVERY_CLIENT_ID: 'd', AUTHORIZED_FACEBOOK_RECOVERY_CLIENT_ID: 'f', AUTHORIZED_TWITCH_RECOVERY_CLIENT_ID: 't' })).toBeNull();
  expect(mainnetIssuerRefusal(VERSION_3_CLASS, { AUTHORIZED_APPLE_RECOVERY_CLIENT_ID: 'a' })).toBe('AUTHORIZED_APPLE_RECOVERY_CLIENT_ID');
});

test('version 2 was never declared on mainnet and is not in the table', async () => {
  const [mainnet] = (await Bun.file(`${import.meta.dir}/../../../contracts/account-classes-v2.txt`).text()).trim().split('\n');
  expect(mainnetClassRegistry(mainnet)).toBeNull();
});

test('an issuer whose keys the class registry does not hold is refused: C1 loaded Google only', () => {
  expect(mainnetIssuerRefusal(FOUNDATION_CLASS, { AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID: 'g' })).toBeNull();
  expect(mainnetIssuerRefusal(FOUNDATION_CLASS, { AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID: 'g', AUTHORIZED_APPLE_RECOVERY_CLIENT_ID: '' })).toBeNull();
  expect(mainnetIssuerRefusal(FOUNDATION_CLASS, { AUTHORIZED_APPLE_RECOVERY_CLIENT_ID: 'a' })).toBe('AUTHORIZED_APPLE_RECOVERY_CLIENT_ID');
  // No issuers listed means none, for a production class; a class that does not prove has nothing to refuse.
  const table = { '0xc1': { registry: '0xabc', production: true, executor: '0xe1', note: 'test' } };
  expect(mainnetIssuerRefusal('0xc1', { AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID: 'g' }, table)).toBe('AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID');
  expect(mainnetIssuerRefusal(PROOF_CLASS, { AUTHORIZED_APPLE_RECOVERY_CLIENT_ID: 'a' })).toBeNull();
  expect(mainnetIssuerRefusal('0x1234', { AUTHORIZED_APPLE_RECOVERY_CLIENT_ID: 'a' })).toBeNull();
});

test('a legacy class only has to be in the table: the proof class is served next to a Foundation-registry current class', () => {
  // The current class is checked against the registry settings; the legacy one is not, since it
  // proves against the registry its own entry pins.
  expect(mainnetStartupRefusal(FOUNDATION_CLASS, { SN_MAIN_REGISTRY_ADDRESS: FOUNDATION_REGISTRY, SN_MAIN_PINNED_REGISTRY_ADDRESS: FOUNDATION_REGISTRY })).toBeNull();
  expect(mainnetLegacyClassRefusal(PROOF_CLASS)).toBeNull();
  expect(mainnetLegacyClassRefusal('0xbaceb0a540f1d40ebfa240db932bf88fa0ece9e7300ec53d81db9f04202aab')).toEqual({ event: 'class_registry_unknown' });
  expect(mainnetLegacyClassRefusal(undefined)).toEqual({ event: 'class_registry_unknown' });
});

test('mainnet offers the move from version 1 to version 3 of the account class; Sepolia also the one from version 2', async () => {
  // Each file lists the mainnet class, then the Sepolia one.
  const classes = async (file: string) => (await Bun.file(`${import.meta.dir}/../../../contracts/${file}`).text()).trim().split('\n') as [string, string];
  const [v1, v2, v3] = [await classes('next-account-classes.txt'), await classes('account-classes-v2.txt'), await classes('account-classes-v3.txt')];
  const changes = expect.any(String);
  expect(CLASS_UPGRADES.SN_SEPOLIA).toEqual([
    { from: v1[1], to: v3[1], changes },
    { from: v2[1], to: v3[1], changes },
  ]);
  expect(CLASS_UPGRADES.SN_MAIN).toEqual([{ from: v1[0], to: v3[0], changes }]);
  expect(classUpgrades('SN_MAIN')).toEqual(CLASS_UPGRADES.SN_MAIN);
});
