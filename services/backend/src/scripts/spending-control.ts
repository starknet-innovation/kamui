// Operator control for persisted funding pause/resume. Safe to run while the API is live
// (serialized via pg_advisory_xact_lock). No signing key or transaction is read/submitted.
import '../env';
import { loadRuntimeSecretFiles } from '../secrets';
import { initializePostgres, openPostgresPool, storageBackend } from '../storage/postgres';
import { disabledFundingPolicy, PostgresFunding } from '../services/sponsor/funding';

const rawArgs = process.argv.slice(2);
const args = rawArgs[0] === '--api-stopped' ? rawArgs.slice(1) : rawArgs;
const [command, ...extra] = args;
if (!['pause', 'resume', 'status'].includes(command ?? '') || extra.length) {
  console.error('Usage: bun run src/scripts/spending-control.ts [--api-stopped] <pause|resume|status>');
  process.exit(1);
}
let pool: Awaited<ReturnType<typeof openPostgresPool>> | undefined;
try {
  await loadRuntimeSecretFiles(process.env, ['DATABASE_URL']);
  if (storageBackend(process.env) !== 'postgres') throw new Error('POSTGRES_REQUIRED');
  pool = await openPostgresPool(process.env.DATABASE_URL!);
  await initializePostgres(pool.sql);
  const funding = new PostgresFunding(pool.sql, disabledFundingPolicy());
  if (command !== 'status') await funding.setPaused(command === 'pause');
  console.log(JSON.stringify({ status: 'ok', paused: await funding.isPaused() }));
} catch (error) {
  const message = error instanceof Error ? error.message : '';
  console.error(JSON.stringify({ status: 'refused', error: /^(POSTGRES_[A-Z_]+|DATABASE_[A-Z_]+|STORAGE_BACKEND_INVALID|SQLITE_PATHS_WITH_POSTGRES)$/.test(message) ? message : 'SPENDING_CONTROL_FAILED' }));
  process.exitCode = 1;
} finally { await pool?.close(); }
