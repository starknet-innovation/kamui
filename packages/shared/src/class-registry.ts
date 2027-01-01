// The JWK registry each KamuiAccount class trusts. A class has its registry compiled in
// (contracts/src/social/component.cairo, JWK_REGISTRY_ADDRESS), so on mainnet the configured
// class decides the registry: the keychain proves against it and the API's gate and watcher
// check it. Settings that name another registry are refused at startup.
//
// Shared by keychain and services/backend via @kamui/shared/class-registry. Add a class here
// when it is declared; mark it production only once its registry is the Foundation's,
// initialized and loaded with keys, and its executor is deployed.

/**
 * A production entry also names the ProverExecutor proofs for this class go through, and the
 * issuers whose keys and recovery audience its registry holds: sign-in with any other issuer would
 * prove against a registry that has no key for it (UNKNOWN_KID), after the account may already
 * have been deployed and paid for. No issuers listed means none.
 */
export type Issuer = 'google' | 'apple' | 'discord' | 'facebook' | 'twitch';
export type ClassRegistry = { registry: string; production: boolean; executor?: string; issuers?: readonly Issuer[]; note: string };

export const SN_MAIN_CLASS_REGISTRIES: Readonly<Record<string, ClassRegistry>> = {
  // contracts/docs/mainnet-proof-final-class.md: Carlos's proof class and test registry. Never production.
  '0x10af11fa59a86e922eb295d89e70b49f98ef23a5afdab11ba0fa25b0e6152d0': {
    registry: '0x1c3441b8c7423ac425cb59155dd4a261ddfb7cb3ad96ff2f531c3019c5f8237',
    production: false,
    note: 'mainnet-proof class bound to the test registry',
  },
  // contracts/docs/mainnet-foundation-registry.md, "Mainnet run (15 December 2026)": declared in
  // step D (block 19552140). Its registry was deployed in B, initialized with Google's keys in C1
  // and handed to the governance multisig in C2; its executor was deployed in E2 (block 19552231).
  '0x3d42ef387d26be1c300c9590a17b3941ee5fe3389bd868ceb3334385401edc7': {
    registry: '0x42af5e310e393f7e83533cea62f907b8cd08eb745fef0e0243faf0b5bc1d403',
    production: true,
    executor: '0xd17ddd1b715a5f2da677578508f019b01a868dafebadedff511b33f6167e67',
    // C1 loaded Google's keys and audience only. Apple needs its audience pinned (runbook
    // decision 5), whitelisted by governance and its keys written before it is listed here.
    issuers: ['google'],
    note: 'Foundation class bound to the Foundation registry',
  },
  // The first class that can be upgraded: version 1, frozen (contracts/next-account-classes.txt). Same
  // registry and executor as the class above. It also knows Discord and Twitch, whose keys the registry
  // can hold from the class 0x703b6a8b (services/backend/src/scripts/next-jwk-registry-class.txt) on.
  // Not Facebook: this class cannot read the escaped slashes in the issuer of its tokens.
  '0x706fed1f6ab5400d24a70c76d6f0123a457109fd9a5fb31a896f0c0416067e7': {
    registry: '0x42af5e310e393f7e83533cea62f907b8cd08eb745fef0e0243faf0b5bc1d403',
    production: true,
    executor: '0xd17ddd1b715a5f2da677578508f019b01a868dafebadedff511b33f6167e67',
    issuers: ['google', 'discord', 'twitch'],
    note: 'Upgradeable Foundation class bound to the Foundation registry',
  },
  // Version 3 (contracts/account-classes-v3.txt): same registry and executor. It reads Facebook's
  // tokens, whose keys the registry can hold from the class 0x703b6a8b on. Version 2 is not here and
  // was never declared on mainnet.
  '0x3896668f96ec7de5e033e95418cc0f4d5ba5c91ec82fca5e88e55da7d349278': {
    registry: '0x42af5e310e393f7e83533cea62f907b8cd08eb745fef0e0243faf0b5bc1d403',
    production: true,
    executor: '0xd17ddd1b715a5f2da677578508f019b01a868dafebadedff511b33f6167e67',
    issuers: ['google', 'discord', 'facebook', 'twitch'],
    note: 'Upgradeable Foundation class, version 3, bound to the Foundation registry',
  },
};

/**
 * An upgrade the keychain offers to accounts that run `from`. `changes` is shown to users as it is
 * written here: one or two plain sentences on what the new version changes for them. `to` must be a
 * class the deployment serves, and the move must be on the network's AccountClassList: an entry
 * that is not is never shown.
 */
export type ClassUpgrade = { from: string; to: string; changes: string };

const ALLOWANCES_CLOSE =
  "When a connected app lets another contract spend your tokens, what is left of that permission now ends with the app's transaction.";

const VERSION_1_TO_3 =
  'You can choose a waiting period for sign-ins on a new device, so that you have time to cancel one that is not yours. ' +
  'You can also keep your apps connected when you add a passkey or a wallet. ' +
  ALLOWANCES_CLOSE;

export const CLASS_UPGRADES: Readonly<Record<'SN_MAIN' | 'SN_SEPOLIA', readonly ClassUpgrade[]>> = {
  SN_MAIN: [
    {
      // Version 1 (contracts/next-account-classes.txt) to version 3 (contracts/account-classes-v3.txt).
      // Shown only once the deployment serves version 3 and the move is on the network's AccountClassList.
      from: '0x706fed1f6ab5400d24a70c76d6f0123a457109fd9a5fb31a896f0c0416067e7',
      to: '0x3896668f96ec7de5e033e95418cc0f4d5ba5c91ec82fca5e88e55da7d349278',
      changes: VERSION_1_TO_3,
    },
  ],
  SN_SEPOLIA: [
    {
      // Version 1 (contracts/next-account-classes.txt) to version 3 (contracts/account-classes-v3.txt).
      // One entry for each class: the keychain offers the first that matches.
      from: '0x67a287da0481280c175d1b20c83fd4f140054f4c327b1d00efa98d92deed849',
      to: '0x50a4bf1f8c4491c31e02b237d6ccadb9e727c1f98f9227e33ddd71ba2d5e2b8',
      changes: VERSION_1_TO_3,
    },
    {
      // Version 2 (contracts/account-classes-v2.txt) to version 3.
      from: '0x6976c1714a94a14c464dfc28f6e954391e127761ecf9145ccfb6073c1c671c7',
      to: '0x50a4bf1f8c4491c31e02b237d6ccadb9e727c1f98f9227e33ddd71ba2d5e2b8',
      changes: ALLOWANCES_CLOSE,
    },
  ],
};

const FELT = /^0x[0-9a-fA-F]{1,64}$/;
const same = (a: string, b: string) => FELT.test(a) && FELT.test(b) && BigInt(a) === BigInt(b);

/** The registry the SN_MAIN class trusts, or null when the class is not in the table. */
export function mainnetClassRegistry(classHash: string | undefined, table: Readonly<Record<string, ClassRegistry>> = SN_MAIN_CLASS_REGISTRIES): ClassRegistry | null {
  if (!classHash || !FELT.test(classHash)) return null;
  for (const [known, entry] of Object.entries(table)) if (same(known, classHash)) return entry;
  return null;
}

/**
 * The executor a production SN_MAIN class proves through: the configured one, which must equal the
 * table's (CLASS_EXECUTOR_MISMATCH), or the table's when none is configured.
 */
export function mainnetClassExecutor(entry: ClassRegistry, configured: string | undefined): string | undefined {
  if (configured && !(entry.executor && same(configured, entry.executor))) throw new Error('CLASS_EXECUTOR_MISMATCH');
  return entry.executor;
}

/**
 * Refuses (CLASS_REGISTRY_MISMATCH, naming the setting) when a configured registry setting is
 * not the registry the SN_MAIN class trusts. Unset settings and classes not in the table pass:
 * there is nothing to compare, and the caller decides what an unknown class may do.
 */
export function assertMainnetRegistryMatchesClass(classHash: string | undefined, settings: Record<string, string | undefined>, table: Readonly<Record<string, ClassRegistry>> = SN_MAIN_CLASS_REGISTRIES): ClassRegistry | null {
  const entry = mainnetClassRegistry(classHash, table);
  if (!entry) return null;
  for (const [name, value] of Object.entries(settings)) {
    if (value && !same(value, entry.registry)) throw new Error(`CLASS_REGISTRY_MISMATCH ${name}`);
  }
  return entry;
}

/**
 * Why an SN_MAIN API must not start with this class and these registry settings, or null when it
 * may: a class missing from the table ('class_registry_unknown'), or a setting naming another
 * registry than the class trusts ('class_registry_mismatch', with the setting).
 */
export function mainnetStartupRefusal(classHash: string | undefined, settings: Record<string, string | undefined>, table: Readonly<Record<string, ClassRegistry>> = SN_MAIN_CLASS_REGISTRIES): { event: 'class_registry_unknown' } | { event: 'class_registry_mismatch'; setting: string } | null {
  try {
    return assertMainnetRegistryMatchesClass(classHash, settings, table) ? null : { event: 'class_registry_unknown' };
  } catch (error) {
    const setting = /^CLASS_REGISTRY_MISMATCH (.+)$/.exec(error instanceof Error ? error.message : '')?.[1];
    if (!setting) throw error;
    return { event: 'class_registry_mismatch', setting };
  }
}

/**
 * Why an SN_MAIN API must not serve this legacy class, or null when it may: only a class missing
 * from the table ('class_registry_unknown'). A legacy class trusts its own registry, pinned by its
 * entry, so the deployment's registry settings (which belong to the current class) are not
 * compared with it. Whether it may prove is decided per request by its `production` flag.
 */
export function mainnetLegacyClassRefusal(classHash: string | undefined, table: Readonly<Record<string, ClassRegistry>> = SN_MAIN_CLASS_REGISTRIES): { event: 'class_registry_unknown' } | null {
  return mainnetClassRegistry(classHash, table) ? null : { event: 'class_registry_unknown' };
}

/** The setting that names each issuer's recovery client. */
const ISSUER_SETTINGS: Readonly<Record<Issuer, string>> = {
  google: 'AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID',
  apple: 'AUTHORIZED_APPLE_RECOVERY_CLIENT_ID',
  discord: 'AUTHORIZED_DISCORD_RECOVERY_CLIENT_ID',
  facebook: 'AUTHORIZED_FACEBOOK_RECOVERY_CLIENT_ID',
  twitch: 'AUTHORIZED_TWITCH_RECOVERY_CLIENT_ID',
};

/**
 * The first issuer setting configured for an SN_MAIN class whose registry does not hold that
 * issuer's keys (`issuers`), or null. A configured Apple client on a Google-only class would offer
 * an Apple sign-in that can never prove: refuse to start instead. Classes that are not production,
 * or not in the table, pass.
 */
export function mainnetIssuerRefusal(classHash: string | undefined, settings: Partial<Record<string, string | undefined>>, table: Readonly<Record<string, ClassRegistry>> = SN_MAIN_CLASS_REGISTRIES): string | null {
  const entry = mainnetClassRegistry(classHash, table);
  // Only a production class proves; any other has no sign-in to protect.
  if (!entry?.production) return null;
  for (const [issuer, name] of Object.entries(ISSUER_SETTINGS) as [Issuer, string][]) {
    if (settings[name] && !(entry.issuers ?? []).includes(issuer)) return name;
  }
  return null;
}

/**
 * The upgrades to offer on `chain`. An account checks that a class is a newer Kamui account only
 * when the upgrade executes, after both delays, so on SN_MAIN a target that has no production
 * entry above is never offered. Sepolia has no such table: there the keychain's served classes decide.
 */
export function classUpgrades(chain: 'SN_MAIN' | 'SN_SEPOLIA', upgrades: readonly ClassUpgrade[] = CLASS_UPGRADES[chain], table: Readonly<Record<string, ClassRegistry>> = SN_MAIN_CLASS_REGISTRIES): readonly ClassUpgrade[] {
  return chain === 'SN_MAIN' ? upgrades.filter(({ to }) => mainnetClassRegistry(to, table)?.production) : upgrades;
}
