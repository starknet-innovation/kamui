import { afterAll, beforeAll, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { randomUUID } from 'node:crypto';
import { restoreEvidence } from './restore-evidence';
import { RECOVERY_POSTGRES_SCHEMA } from '../services/recovery/postgres-store';
import { FUNDING_SCHEMA_SQL } from '../services/sponsor/funding';

const integration = process.env.KAMUI_TEST_POSTGRES_URL ? test : test.skip;
const names = ['kamui_evidence_' + randomUUID().replaceAll('-', ''), 'kamui_evidence_' + randomUUID().replaceAll('-', '')];
let admin: SQL;
const dbs: SQL[] = [];

async function seed(sql: SQL) {
  await sql.unsafe(RECOVERY_POSTGRES_SCHEMA);
  await sql.unsafe(FUNDING_SCHEMA_SQL);
  await sql`INSERT INTO recovery_jobs (id, fingerprint, account, state, finished_at, intent) VALUES
    ('a', 'f', '1', ${JSON.stringify({ status: 'running' })}, NULL, ${JSON.stringify({ kind: 'recover', transaction_hash: '0x7', identity: 'secret-identity' })}),
    ('b', 'f', '2', ${JSON.stringify({ status: 'succeeded', result: { identity: 'secret-identity' } })}, 1765443077000, NULL)`;
  await sql`INSERT INTO funding_debits (id, kind, account, app, fee, created_at, external) VALUES
    ('d1', 'sponsor', '0xabc', 'app', 5, 100, false), ('d2', 'recovery', '0xdef', NULL, 7, 200, false)`;
  await sql`INSERT INTO guardian_relay_attempts (base, attempt, debit_id, transaction_hash, expires_at, created_at) VALUES ('s', 0, 'd2', '0x9', NULL, 200)`;
  await sql`INSERT INTO relayer_nonce_fillers (chain_id, relayer, nonce, transaction_hash, dropped_hash, created_at) VALUES
    ('0x1', '0xfeed', '0x7', '0xa1', '0x7', 300), ('0x1', '0xfeed', '0x8', '0xa2', '0x6', 400)`;
}

beforeAll(async () => {
  if (!process.env.KAMUI_TEST_POSTGRES_URL) return;
  admin = new SQL(process.env.KAMUI_TEST_POSTGRES_URL);
  for (const name of names) {
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const url = new URL(process.env.KAMUI_TEST_POSTGRES_URL); url.pathname = '/' + name;
    const sql = new SQL(url.toString()); dbs.push(sql); await seed(sql);
  }
});
afterAll(async () => {
  if (!admin) return;
  for (const sql of dbs) await sql.close();
  for (const name of names) await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
  await admin.close();
});

integration('the same data gives the same evidence, and nothing private', async () => {
  const [a, b] = [await restoreEvidence(dbs[0]), await restoreEvidence(dbs[1])];
  expect(a).toEqual(b);
  expect(a.recovery).toEqual({ unfinished: 1, unfinishedWithIntent: 1, unfinishedIntentHashes: ['0x7'], latestFinishedAt: 1765443077000 });
  expect(a.funding).toEqual({ paused: { global: true }, debits: 2, feeSum: '12', latestDebitAt: 200 });
  expect(a.guardianRelay).toEqual({ latest: { transactionHash: '0x9', createdAt: 200 } });
  expect(a.nonceFiller).toEqual({ latest: { transactionHash: '0xa2', nonce: '0x8', createdAt: 400 } });
  expect(a.rowCounts).toMatchObject({ recovery_jobs: 2, funding_debits: 2, guardian_relay_attempts: 1 });
  const text = JSON.stringify(a);
  for (const secret of ['secret-identity', '0xabc', '0xdef', '0xfeed']) expect(text).not.toContain(secret);
});

integration('a missing row changes the digest', async () => {
  const before = await restoreEvidence(dbs[1]);
  await dbs[1]`DELETE FROM funding_debits WHERE id = 'd1'`;
  const after = await restoreEvidence(dbs[1]);
  expect(after.digest).not.toBe(before.digest);
  expect(after.funding).toMatchObject({ debits: 1, feeSum: '7' });
});
