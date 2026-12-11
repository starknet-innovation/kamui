import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, symlinkSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { acknowledgeRestoreGate, assertRestoreReady, blockRestoreGate, initializeRestoreGate, readRestoreGate, RESTORE_REPLAY_WAIT_MS } from './restore-fence';
function directory() { const dir = mkdtempSync(join(tmpdir(), 'kamui-restore-')); return { path: join(dir, 'state.json'), close: () => rmSync(dir, { recursive: true, force: true }) }; }
const acknowledgement = (generation: string) => ({ version: 1 as const, generation, mode: 'restored' as const, reviewRef: 'local-drill-2026-11-12', apiAndRotatorStopped: true as const, originalWriterCannotRestart: true as const, signerHistoryReconciled: true as const, uncertainIntentsRetained: true as const, replayAndBudgetsConservative: true as const });

test('missing, malformed, oversized and symlinked restore gates fail closed', async () => {
  const temp = directory();
  try {
    const env = { RESTORE_GATE_FILE: temp.path };
    await expect(assertRestoreReady({})).resolves.toBeUndefined();
    await expect(assertRestoreReady(env)).rejects.toThrow('RESTORE_RECONCILIATION_REQUIRED');
    writeFileSync(temp.path, '{}'); await expect(assertRestoreReady(env)).rejects.toThrow();
    // Use otherwise valid data so JSON parsing alone cannot explain either refusal.
    const target = temp.path + '.ready';
    const gate = initializeRestoreGate(target);
    const ready = acknowledgeRestoreGate(target, { ...acknowledgement(gate.generation), mode: 'fresh' });
    writeFileSync(temp.path, JSON.stringify(ready).padEnd(4097));
    await expect(assertRestoreReady(env)).rejects.toThrow('RESTORE_RECONCILIATION_REQUIRED');
    rmSync(temp.path);
    symlinkSync(target, temp.path);
    await expect(assertRestoreReady(env)).rejects.toThrow('RESTORE_RECONCILIATION_REQUIRED');
    expect(() => blockRestoreGate(temp.path)).toThrow('RESTORE_GATE_PATH_INVALID');
  } finally { temp.close(); }
});

test('a FIFO restore gate fails closed without blocking', async () => {
  const temp = directory();
  try {
    if (spawnSync('mkfifo', [temp.path]).status !== 0) return;
    await expect(assertRestoreReady({ RESTORE_GATE_FILE: temp.path })).rejects.toThrow('RESTORE_RECONCILIATION_REQUIRED');
  } finally { temp.close(); }
});

test('fresh gate requires explicit generation-matched acknowledgement and cannot be reinitialized', async () => {
  const temp = directory();
  try {
    const gate = initializeRestoreGate(temp.path, 1000);
    await expect(assertRestoreReady({ RESTORE_GATE_FILE: temp.path })).rejects.toThrow();
    expect(() => initializeRestoreGate(temp.path)).toThrow('RESTORE_GATE_ALREADY_EXISTS');
    expect(() => acknowledgeRestoreGate(temp.path, { ...acknowledgement(gate.generation), mode: 'fresh', originalWriterCannotRestart: false } as any, 2000)).toThrow();
    acknowledgeRestoreGate(temp.path, { ...acknowledgement(gate.generation), mode: 'fresh' }, 2000);
    await expect(assertRestoreReady({ RESTORE_GATE_FILE: temp.path })).resolves.toBeUndefined();
    expect((await readRestoreGate(temp.path)).reason).toBe('fresh');
    const blocked = blockRestoreGate(temp.path, 3000);
    expect(blocked.generation).not.toBe(gate.generation);
    expect(() => acknowledgeRestoreGate(temp.path, acknowledgement(gate.generation), 999999)).toThrow();
    expect(() => acknowledgeRestoreGate(temp.path, { ...acknowledgement(blocked.generation), mode: 'fresh' }, 999999)).toThrow();
  } finally { temp.close(); }
});

test('restored gate retains pause until replay window and reconciliation attestations hold', async () => {
  const temp = directory();
  try {
    const gate = blockRestoreGate(temp.path, 1000);
    const ack = acknowledgement(gate.generation);
    expect(() => acknowledgeRestoreGate(temp.path, ack, 1000 + RESTORE_REPLAY_WAIT_MS - 1)).toThrow('RESTORE_REPLAY_WINDOW_ACTIVE');
    expect(() => acknowledgeRestoreGate(temp.path, { ...ack, signerHistoryReconciled: false } as any, 999999)).toThrow('RESTORE_RECONCILIATION_REQUIRED');
    expect(() => acknowledgeRestoreGate(temp.path, { ...ack, signerHistoryReconciled: 'false' } as any, 999999)).toThrow('RESTORE_RECONCILIATION_REQUIRED');
    expect(() => acknowledgeRestoreGate(temp.path, { ...ack, reviewRef: undefined } as any, 999999)).toThrow();
    acknowledgeRestoreGate(temp.path, ack, 1000 + RESTORE_REPLAY_WAIT_MS);
    await expect(assertRestoreReady({ RESTORE_GATE_FILE: temp.path })).resolves.toBeUndefined();
    expect((await readRestoreGate(temp.path)).mode).toBe('restored');
    const invalid = { ...(await readRestoreGate(temp.path)), mode: 'fresh' };
    writeFileSync(temp.path, JSON.stringify(invalid));
    await expect(assertRestoreReady({ RESTORE_GATE_FILE: temp.path })).rejects.toThrow('RESTORE_RECONCILIATION_REQUIRED');
  } finally { temp.close(); }
});


test('operator umask does not hide nonsecret gate metadata from the read-only API user', () => {
  const temp = directory();
  const old = process.umask(0o077);
  try {
    initializeRestoreGate(temp.path, 1000);
    expect(statSync(temp.path).mode & 0o777).toBe(0o644);
    blockRestoreGate(temp.path, 2000);
    expect(statSync(temp.path).mode & 0o777).toBe(0o644);
  } finally { process.umask(old); temp.close(); }
});
