// Operator-only, read-only: a snapshot of the database to compare before an export and after an
// import (a move to a new project, or a restore). Two snapshots of the same data print the same
// `digest`.
//
//   bun run src/scripts/restore-evidence.ts
//
// Through the GCP operator job:
//   gcloud run jobs execute kamui-operator-<net> --region europe-west1 --wait \
//     --args=src/scripts/restore-evidence.ts
//
// It opens a read-only PostgreSQL session (default_transaction_read_only) and does not take the
// writer lease, so it cannot change anything. Run it with the API stopped, or the two snapshots
// differ. It prints counts, timestamps, the funding pause, public transaction hashes and the last
// filler's relayer nonce only:
// never a request, JWT, pepper, proof, identity, session or account list.
//
// What it backs in a `restored` acknowledgement:
// - uncertainIntentsRetained: `recovery.unfinished` and `recovery.unfinishedIntentHashes` match.
// - replayAndBudgetsConservative: `funding` (pause, debit count, fee sum, latest debit) matches.
// - signerHistoryReconciled, in part: `guardianRelay.latest`, `nonceFiller.latest` (hash, relayer
//   nonce and time of the last do-nothing transaction) and the recovery hashes are the
//   transactions the database knows of. The relayer's on-chain nonce is not in the database:
//   check that it has not moved since the API stopped.
import '../env';
import { SQL } from 'bun';
import { createHash } from 'node:crypto';
import { loadRuntimeSecretFiles } from '../secrets';
import { postgresTls, postgresUrl } from '../storage/postgres';

const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;
const num = (v: unknown) => v === null || v === undefined ? null : Number(v);
const hashOf = (text: string | null) => {
  if (!text) return null;
  try { const h = (JSON.parse(text) as Record<string, unknown>).transaction_hash; return typeof h === 'string' ? h : null; } catch { return 'unreadable'; }
};

export async function restoreEvidence(sql: SQL) {
  const tables = (await sql`SELECT table_name FROM information_schema.tables
    WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY table_name`).map((r: { table_name: string }) => r.table_name);
  const has = (name: string) => tables.includes(name);
  const rowCounts: Record<string, number> = {};
  for (const name of tables) {
    if (!IDENT.test(name)) throw new Error('RESTORE_EVIDENCE_TABLE_NAME');
    const [row] = await sql.unsafe(`SELECT count(*)::bigint AS n FROM "${name}"`);
    rowCounts[name] = Number(row.n);
  }
  const [meta] = has('kamui_storage_meta') ? await sql`SELECT value FROM kamui_storage_meta WHERE key = 'schema_version'` : [];
  let recovery = null;
  if (has('recovery_jobs')) {
    const unfinished = await sql`SELECT state, intent FROM recovery_jobs WHERE finished_at IS NULL ORDER BY id`;
    const [last] = await sql`SELECT max(finished_at) AS m FROM recovery_jobs`;
    recovery = {
      unfinished: unfinished.length,
      unfinishedWithIntent: unfinished.filter((r: { intent: string | null }) => r.intent !== null).length,
      unfinishedIntentHashes: unfinished.map((r: { state: string; intent: string | null }) => hashOf(r.intent) ?? hashOf(r.state)).filter((h: string | null) => h !== null).sort(),
      latestFinishedAt: num(last.m),
    };
  }
  let funding = null;
  if (has('funding_control') && has('funding_debits')) {
    const control = await sql`SELECT key, paused FROM funding_control ORDER BY key`;
    const [debits] = await sql`SELECT count(*)::bigint AS n, coalesce(sum(fee), 0)::text AS fee, max(created_at) AS latest FROM funding_debits`;
    funding = {
      paused: Object.fromEntries(control.map((r: { key: string; paused: boolean }) => [r.key, r.paused])),
      debits: Number(debits.n), feeSum: debits.fee, latestDebitAt: num(debits.latest),
    };
  }
  let guardianRelay = null;
  if (has('guardian_relay_attempts')) {
    const [latest] = await sql`SELECT transaction_hash, created_at FROM guardian_relay_attempts ORDER BY created_at DESC, transaction_hash DESC LIMIT 1`;
    guardianRelay = { latest: latest ? { transactionHash: latest.transaction_hash, createdAt: num(latest.created_at) } : null };
  }
  let nonceFiller = null;
  if (has('relayer_nonce_fillers')) {
    const [latest] = await sql`SELECT transaction_hash, nonce, created_at FROM relayer_nonce_fillers ORDER BY created_at DESC, transaction_hash DESC LIMIT 1`;
    nonceFiller = { latest: latest ? { transactionHash: latest.transaction_hash, nonce: latest.nonce, createdAt: num(latest.created_at) } : null };
  }
  const evidence = { schemaVersion: meta?.value ?? null, rowCounts, recovery, funding, guardianRelay, nonceFiller };
  return { ...evidence, digest: createHash('sha256').update(JSON.stringify(evidence)).digest('hex') };
}

if (import.meta.main) {
  let sql: SQL | undefined;
  try {
    if (process.argv.length > 2) throw new Error('RESTORE_EVIDENCE_USAGE');
    await loadRuntimeSecretFiles(process.env, ['DATABASE_URL']);
    sql = new SQL(postgresUrl(process.env.DATABASE_URL), {
      ...postgresTls(process.env),
      max: 1, connectionTimeout: 5,
      connection: { application_name: 'kamui-restore-evidence', default_transaction_read_only: 'on', statement_timeout: '60000' },
    });
    // One snapshot, so the counts agree with each other.
    const evidence = await sql.begin('ISOLATION LEVEL REPEATABLE READ READ ONLY', (tx: SQL) => restoreEvidence(tx));
    console.log(JSON.stringify({ status: 'ok', ...evidence }, null, 2));
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    console.error(JSON.stringify({ status: 'refused', error: /^(RESTORE_EVIDENCE_[A-Z_]+|DATABASE_CA_FILE_[A-Z_]+)$/.test(message) ? message : 'RESTORE_EVIDENCE_UNAVAILABLE' }));
    process.exitCode = 1;
  } finally { await sql?.close(); }
}
