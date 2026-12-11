import { loadFundingPolicy, PostgresFunding } from '../services/sponsor/funding';
import { dirname, join } from 'node:path';
import { RegistryStore, DEFAULT_REGISTRY_DB, type RegistryStorage } from '../services/registry/store';
import { PostgresRegistryStore } from '../services/registry/postgres-store';
import { RecoveryJobs, type RecoveryJobsService } from '../services/recovery/jobs';
import { PostgresRecoveryJobs } from '../services/recovery/postgres-store';
import { acquirePostgresWriterLock, initializePostgres, storageBackend } from './postgres';
import { log } from '../log';

export async function openBackendStorage(env: Record<string, string | undefined>, binding: string, onLeaseLost: () => void) {
  const backend = storageBackend(env);
  // REGISTRY_JOURNAL_MODE was removed: SQLite always uses DELETE. Say so when an old config still sets it.
  if (env.REGISTRY_JOURNAL_MODE && env.REGISTRY_JOURNAL_MODE.toUpperCase() !== 'DELETE') {
    log('warn', 'registry_journal_mode_ignored', { journal_mode: env.REGISTRY_JOURNAL_MODE, used: 'DELETE' });
  }
  if (backend === 'sqlite') {
    const store = new RegistryStore(env.REGISTRY_DB || undefined);
    try {
      const recoveryJobs = new RecoveryJobs({ path: env.RECOVERY_DB || join(dirname(env.REGISTRY_DB || DEFAULT_REGISTRY_DB), 'recovery.sqlite'), binding });
      return { backend, store: store as RegistryStorage, recoveryJobs: recoveryJobs as RecoveryJobsService, funding: undefined, fundingPolicy: undefined,
        async close() { recoveryJobs.close(); store.close(); } };
    } catch (error) { store.close(); throw error; }
  }
  const lease = await acquirePostgresWriterLock(env.DATABASE_URL!, onLeaseLost);
  const sql = lease.sql;
  try {
    await initializePostgres(sql);
    const recoveryJobs = await PostgresRecoveryJobs.create(sql, { binding });
    const fundingPolicy = loadFundingPolicy(env.FUNDING_POLICY_FILE);
    const funding = new PostgresFunding(sql, fundingPolicy);
    return { backend, funding, fundingPolicy, store: new PostgresRegistryStore(sql) as RegistryStorage, recoveryJobs: recoveryJobs as RecoveryJobsService,
      async close() { await lease.close(); } };
  } catch (error) {
    await lease.close();
    throw error;
  }
}
