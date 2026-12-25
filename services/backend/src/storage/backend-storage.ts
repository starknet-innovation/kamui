import { loadFundingPolicy, PostgresFunding } from '../services/sponsor/funding';
import { dirname, join } from 'node:path';
import { RegistryStore, DEFAULT_REGISTRY_DB, type RegistryStorage } from '../services/registry/store';
import { PostgresRegistryStore } from '../services/registry/postgres-store';
import { RecoveryJobs, type RecoveryJobsService } from '../services/recovery/jobs';
import { PostgresRecoveryJobs } from '../services/recovery/postgres-store';
import { acquirePostgresWriterLockWithRetry, initializePostgres, storageBackend } from './postgres';
import { log } from '../log';
export { sameBinding } from './binding';
import type { AccountClasses } from '@kamui/shared/account-classes';

/**
 * What the recovery store is bound to: `chainId:classHash` of the current class, and the same
 * for each legacy class: a store written before a class change opens with its binding unchanged.
 */
export type RecoveryBinding = { current: string; legacy: readonly string[] };

export function recoveryBinding(chainId: string, classes: Pick<AccountClasses, 'current' | 'legacy'>): RecoveryBinding {
  return { current: `${chainId}:${classes.current}`, legacy: classes.legacy.map((classHash) => `${chainId}:${classHash}`) };
}

/** SPONSOR_APPS: `true` serves the apps kept in the database (sponsor/apps.ts). Anything but true, false or empty stops startup. */
export function storedAppsEnabled(value: string | undefined): boolean {
  if (value && !['true', 'false'].includes(value)) throw new Error('SPONSOR_APPS_INVALID');
  return value === 'true';
}

/** SPONSOR_APPS_SIGNUP: `true` also lets a Starknet account register an app (sponsor/signup.ts). Needs SPONSOR_APPS=true. */
export function appSignupEnabled(env: Record<string, string | undefined>): boolean {
  const signup = storedAppsEnabled(env.SPONSOR_APPS_SIGNUP);
  if (signup && !storedAppsEnabled(env.SPONSOR_APPS)) throw new Error('SPONSOR_APPS_INVALID');
  return signup;
}

export async function openBackendStorage(env: Record<string, string | undefined>, bound: string | RecoveryBinding, onLeaseLost: () => void) {
  const { current: binding, legacy: legacyBindings } = typeof bound === 'string' ? { current: bound, legacy: [] } : bound;
  const backend = storageBackend(env);
  if (backend === 'sqlite') {
    if (env.REGISTRY_JOURNAL_MODE && env.REGISTRY_JOURNAL_MODE.toUpperCase() !== 'DELETE') {
      log('warn', 'registry_journal_mode_ignored', { used: 'DELETE' });
    }
    const store = new RegistryStore(env.REGISTRY_DB || undefined);
    try {
      const recoveryJobs = new RecoveryJobs({ path: env.RECOVERY_DB || join(dirname(env.REGISTRY_DB || DEFAULT_REGISTRY_DB), 'recovery.sqlite'), binding, legacyBindings });
      return { backend, store: store as RegistryStorage, recoveryJobs: recoveryJobs as RecoveryJobsService, funding: undefined, fundingPolicy: undefined, appSignup: false,
        async close() { recoveryJobs.close(); store.close(); } };
    } catch (error) { store.close(); throw error; }
  }
  // A connect that times out or is refused at startup is tried again (kamui#153), logged without the URL.
  const lease = await acquirePostgresWriterLockWithRetry(env.DATABASE_URL!, onLeaseLost, process.env, {
    onRetry: (attempt, code) => log('warn', 'postgres_connect_retry', { attempt, code }),
  });
  const sql = lease.sql;
  try {
    await initializePostgres(sql);
    const recoveryJobs = await PostgresRecoveryJobs.create(sql, { binding, legacyBindings });
    const appSignup = appSignupEnabled(env);
    const fundingPolicy = loadFundingPolicy(env.FUNDING_POLICY_FILE);
    const funding = new PostgresFunding(sql, fundingPolicy, Date.now, { storedApps: storedAppsEnabled(env.SPONSOR_APPS) });
    return { backend, funding, fundingPolicy, appSignup, store: new PostgresRegistryStore(sql) as RegistryStorage, recoveryJobs: recoveryJobs as RecoveryJobsService,
      async close() { await lease.close(); } };
  } catch (error) {
    await lease.close();
    throw error;
  }
}
