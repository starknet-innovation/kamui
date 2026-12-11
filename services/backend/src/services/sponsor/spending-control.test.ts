import { expect, test } from 'bun:test';
import { SQL } from 'bun';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { openPostgresPool } from '../../storage/postgres';

const url = process.env.KAMUI_TEST_POSTGRES_URL;
const integration = url ? test : test.skip;
integration('operator spending control works live alongside an open API pool and accepts optional --api-stopped compat flag', async () => {
  const admin = new SQL(url!);
  const database = `kamui_funding_cli_${randomUUID().replaceAll('-', '')}`;
  const target = new URL(url!); target.pathname = `/${database}`;
  const script = resolve(import.meta.dir, '../../scripts/spending-control.ts');
  const run = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, script, ...args], { cwd: tmpdir(), env: { DATABASE_URL: target.toString(), STORAGE_BACKEND: 'postgres', PATH: process.env.PATH }, stdout: 'pipe', stderr: 'pipe' });
    return { exit: await child.exited, stdout: await new Response(child.stdout).text(), stderr: await new Response(child.stderr).text() };
  };
  await admin.unsafe(`CREATE DATABASE ${database}`);
  try {
    const bad = await run('invalid'); expect(bad.exit).toBe(1);
    expect(bad.stderr).toContain('Usage:');
    const first = await run('status'); expect(first.exit).toBe(0);
    expect(JSON.parse(first.stdout)).toEqual({ status: 'ok', paused: true });
    // Live API pool stays open while operator toggles funding pause/resume.
    const apiPool = await openPostgresPool(target.toString());
    try {
      const resumed = await run('resume'); expect(resumed.exit).toBe(0);
      expect(JSON.parse(resumed.stdout)).toEqual({ status: 'ok', paused: false });
      const paused = await run('--api-stopped', 'pause'); expect(paused.exit).toBe(0);
      expect(JSON.parse(paused.stdout)).toEqual({ status: 'ok', paused: true });
    } finally { await apiPool.close(); }
    const final = await run('--api-stopped', 'status'); expect(final.exit).toBe(0);
    expect(JSON.parse(final.stdout)).toEqual({ status: 'ok', paused: true });
    expect(final.stdout + final.stderr).not.toContain(target.toString());
  } finally {
    await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`);
    await admin.close();
  }
});
