// The JWK registry each KamuiAccount class trusts. A class has its registry compiled in
// (contracts/src/social/component.cairo, JWK_REGISTRY_ADDRESS), so on mainnet the configured
// class decides the registry: the keychain proves against it and the API's gate and watcher
// check it. Settings that name another registry are refused at startup.
//
// One file, two copies: services/backend/src/class-registry.ts (the API image is built from
// services/backend alone) and keychain/class-registry.ts. keychain/server-config.test.ts checks
// they are identical. Add a class here when it is declared; mark it production only once its
// registry is the Foundation's, initialized and loaded with keys, and its executor is deployed.

/** A production entry also names the ProverExecutor proofs for this class go through. */
export type ClassRegistry = { registry: string; production: boolean; executor?: string; note: string };

export const SN_MAIN_CLASS_REGISTRIES: Readonly<Record<string, ClassRegistry>> = {
  // contracts/docs/mainnet-proof-final-class.md: Carlos's proof class and test registry. Never production.
  '0x10af11fa59a86e922eb295d89e70b49f98ef23a5afdab11ba0fa25b0e6152d0': {
    registry: '0x1c3441b8c7423ac425cb59155dd4a261ddfb7cb3ad96ff2f531c3019c5f8237',
    production: false,
    note: 'mainnet-proof class bound to the test registry',
  },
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
