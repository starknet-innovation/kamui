// Operator-only: adds and changes the apps of SPONSOR_APPS=true while the API runs.
//
// The one operator script that does not take the writer lease. It writes `sponsor_apps` and
// `sponsor_app_tokens` only, never a debit, the pause or a journal, and it takes the ledger's
// lock for each change, which the API takes before every debit that reads them. It sends no
// transaction and reads no signing key. It prints no token: an app's owner makes the token and
// hands over its SHA-256 digest.
import '../env';
import { SQL } from 'bun';
import { loadRuntimeSecretFiles } from '../secrets';
import { acquirePostgresWriterLock, postgresTls, postgresUrl, storageBackend } from '../storage/postgres';
import { assertRestoreReady } from '../storage/restore-fence';
import {
  type AppChange,
  createStoredApp,
  listStoredApps,
  replaceStoredTokens,
  updateStoredApp,
} from '../services/sponsor/apps';

const USAGE = `Usage: bun run src/scripts/sponsor-apps.ts [--api-stopped] <command>
  list
  create <app key> name=<name> credentialHash=<sha256 hex> <every limit> [preset=<id>] [grant]
  set <app key> [name=] [preset=<id or none>] [suspended=true|false] [any limit] [grant]
  token <app key> credentialHash=<sha256 hex>     every earlier token stops working now
Limits: periodSeconds txPerPeriod perAccountPerPeriod maxFeePerTx maxFeePerPeriod perAccountMaxFeePerPeriod (fees in fri)
Sign-ups: the same six with signup. in front (signup.txPerPeriod=...), for the accounts created and the sign-ins
  made with the app's passes, or signup=none to take them away
Grant: totalMaxFee=<fri or none> endsAt=<UTC date and time, 2027-03-31T00:00:00Z, or none>
--api-stopped: also while the restore gate is blocked. Takes the writer lease, so it fails while an API runs.`;

const COUNTS = ['periodSeconds', 'txPerPeriod', 'perAccountPerPeriod'];
const FEES = ['maxFeePerTx', 'maxFeePerPeriod', 'perAccountMaxFeePerPeriod'];

type Change = AppChange & { credentialHash?: string };

/** An end is written out in full, in UTC, so nobody reads a local time or a bare number into it. */
function endChange(value: string): Change | null {
  if (value === 'none') return { endsAt: null };
  const at = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value) ? Date.parse(value) : Number.NaN;
  return Number.isNaN(at) ? null : { endsAt: at };
}

/** One field of a limit, or null. */
function limitChange(field: string, value: string): Record<string, unknown> | null {
  if (COUNTS.includes(field) && /^\d+$/.test(value)) return { [field]: Number(value) };
  return FEES.includes(field) ? { [field]: value } : null;
}

/** What one `field=value` argument changes, or null for a field or value it does not know. */
function fieldChange(field: string, value: string): Change | null {
  if (field === 'signup') return value === 'none' ? { signupLimit: null } : null;
  if (field.startsWith('signup.')) {
    const signupLimit = limitChange(field.slice('signup.'.length), value);
    return signupLimit && { signupLimit };
  }
  const limit = limitChange(field, value);
  if (limit) return { limit };
  if (field === 'suspended') return /^(true|false)$/.test(value) ? { suspended: value === 'true' } : null;
  if (field === 'totalMaxFee') return { totalMaxFee: value === 'none' ? null : value };
  if (field === 'endsAt') return endChange(value);
  if (field === 'preset') return { preset: value === 'none' ? null : value };
  return field === 'name' || field === 'credentialHash' ? { [field]: value } : null;
}

/** `field=value` arguments as a change. An unknown, repeated or empty field is refused, not ignored. */
export function parseChange(args: string[]): Change {
  let change: Change = {};
  const seen = new Set<string>();
  for (const arg of args) {
    const at = arg.indexOf('=');
    const field = arg.slice(0, Math.max(at, 0));
    const value = arg.slice(at + 1);
    const part = field && value && !seen.has(field) ? fieldChange(field, value) : null;
    if (!part) throw new Error('SPONSOR_APP_ARGUMENTS_INVALID');
    seen.add(field);
    change = {
      ...change,
      ...part,
      ...(part.limit ? { limit: { ...change.limit, ...part.limit } } : {}),
      ...(part.signupLimit ? { signupLimit: { ...change.signupLimit, ...part.signupLimit } } : {}),
    };
  }
  return change;
}

async function run(sql: SQL, command: string, appKey: string, args: string[]): Promise<unknown> {
  if (command === 'list') return listStoredApps(sql);
  const { credentialHash, ...change } = parseChange(args);
  if (command === 'create') await createStoredApp(sql, appKey, change, credentialHash ?? '');
  else if (command === 'token') {
    if (Object.keys(change).length) throw new Error('SPONSOR_APP_ARGUMENTS_INVALID');
    await replaceStoredTokens(sql, appKey, credentialHash ?? '');
  } else {
    if (credentialHash || !Object.keys(change).length) throw new Error('SPONSOR_APP_ARGUMENTS_INVALID');
    await updateStoredApp(sql, appKey, change);
  }
  return (await listStoredApps(sql)).filter((app) => app.appKey === appKey);
}

const SAFE_ERROR =
  /^(POSTGRES_[A-Z_]+|DATABASE_URL_[A-Z_]+|DATABASE_CA_FILE_[A-Z_]+|RESTORE_[A-Z_]+|SPONSOR_APP_[A-Z_]+|FUNDING_POLICY_INVALID)$/;

/** The connection of the script. After a restore the gate is blocked; the lease then proves that no API runs. */
async function connect(apiStopped: boolean): Promise<{ sql: SQL; close(): Promise<void> }> {
  if (apiStopped) return acquirePostgresWriterLock(process.env.DATABASE_URL!);
  await assertRestoreReady(process.env);
  const sql = new SQL(postgresUrl(process.env.DATABASE_URL), {
    ...postgresTls(process.env),
    max: 1,
    connectionTimeout: 10,
    connection: {
      application_name: 'kamui-sponsor-apps',
      synchronous_commit: 'on',
      statement_timeout: '15000',
      lock_timeout: '5000',
    },
  });
  return { sql, close: () => sql.close() };
}

async function main(argv: string[]): Promise<void> {
  const apiStopped = argv[0] === '--api-stopped';
  const [command = '', appKey = '', ...args] = apiStopped ? argv.slice(1) : argv;
  const known = command === 'list' ? !appKey : ['create', 'set', 'token'].includes(command) && Boolean(appKey);
  if (!known) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  let connection: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    await loadRuntimeSecretFiles(process.env, ['DATABASE_URL']);
    if (storageBackend(process.env) !== 'postgres') throw new Error('POSTGRES_REQUIRED');
    connection = await connect(apiStopped);
    const { sql } = connection;
    // The API creates the tables when it starts; this script changes no schema.
    const [table] = await sql`SELECT to_regclass('sponsor_signup_passes') IS NOT NULL AS ready`;
    if (!table.ready) throw new Error('SPONSOR_APP_TABLES_MISSING');
    const apps = await run(sql, command, appKey, args);
    console.log(JSON.stringify({ status: 'ok', apps }, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    console.error(
      JSON.stringify({ status: 'refused', error: SAFE_ERROR.test(message) ? message : 'SPONSOR_APPS_FAILED' }),
    );
    process.exitCode = 1;
  } finally {
    await connection?.close();
  }
}

if (import.meta.main) await main(process.argv.slice(2));
