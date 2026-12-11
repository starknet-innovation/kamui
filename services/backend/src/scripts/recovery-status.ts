// Operator-only, read-only: which recovery jobs are unfinished, and what each one waits on.
//
//   bun run src/scripts/recovery-status.ts unfinished
//   bun run src/scripts/recovery-status.ts account <0x account address>
//
// Through the GCP operator job:
//   gcloud run jobs execute kamui-operator-<net> --region europe-west1 --wait \
//     --args=src/scripts/recovery-status.ts,unfinished
//
// It opens a read-only PostgreSQL session (default_transaction_read_only) and does not take the
// writer lease, so it runs while the API is up and cannot change anything. It prints only public
// chain data and job bookkeeping: never the request, JWT, pepper, proof, identity or result.
import '../env';
import { SQL } from 'bun';
import { loadRuntimeSecretFiles } from '../secrets';
import { postgresTls, postgresUrl } from '../storage/postgres';

/** The fields of one recovery_jobs row that are safe to print. */
export function describeRecoveryRow(row: { id: string; account: string; state: string; finished_at: unknown; intent: string | null }) {
  const state = (() => { try { return JSON.parse(row.state) as Record<string, unknown>; } catch { return {}; } })();
  const intent = (() => { try { return row.intent ? JSON.parse(row.intent) as Record<string, unknown> : null; } catch { return { unreadable: true }; } })();
  const pick = (from: Record<string, unknown> | null, keys: string[]) =>
    from ? Object.fromEntries(keys.filter((key) => from[key] !== undefined).map((key) => [key, from[key]])) : null;
  return {
    // The id is a keyed hash of the client's job id; a prefix is enough to tell rows apart.
    id: `${row.id.slice(0, 12)}…`,
    account: `0x${row.account}`,
    finished_at: row.finished_at === null ? null : new Date(Number(row.finished_at)).toISOString(),
    state: pick(state, ['status', 'phase', 'error', 'httpStatus', 'transaction_hash']),
    intent: pick(intent, ['kind', 'transaction_hash', 'sender_address', 'nonce', 'verdict', 'unreadable']),
  };
}

const [mode, value, ...extra] = process.argv.slice(2);
if (import.meta.main) {
  let sql: SQL | undefined;
  try {
    if (extra.length || !((mode === 'unfinished' && value === undefined) || (mode === 'account' && value && /^0x[0-9a-fA-F]{1,64}$/.test(value))))
      throw new Error('RECOVERY_STATUS_USAGE');
    await loadRuntimeSecretFiles(process.env, ['DATABASE_URL']);
    sql = new SQL(postgresUrl(process.env.DATABASE_URL), {
      ...postgresTls(process.env),
      max: 1, connectionTimeout: 5,
      connection: { application_name: 'kamui-recovery-status', default_transaction_read_only: 'on', statement_timeout: '15000' },
    });
    const rows = mode === 'unfinished'
      ? await sql`SELECT id, account, state, finished_at, intent FROM recovery_jobs WHERE finished_at IS NULL ORDER BY id LIMIT 100`
      : await sql`SELECT id, account, state, finished_at, intent FROM recovery_jobs WHERE account = ${BigInt(value!).toString(16)} ORDER BY finished_at DESC NULLS FIRST LIMIT 20`;
    console.log(JSON.stringify({ status: 'ok', mode, count: rows.length, rows: rows.map(describeRecoveryRow) }, null, 2));
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    console.error(JSON.stringify({ status: 'refused', error: /^(RECOVERY_STATUS_[A-Z_]+|DATABASE_CA_FILE_[A-Z_]+)$/.test(message) ? message : 'RECOVERY_STATUS_UNAVAILABLE' }));
    process.exitCode = 1;
  } finally { await sql?.close(); }
}
