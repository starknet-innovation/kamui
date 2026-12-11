import { onTestFinished } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RecoveryJobs, type RecoveryJobOptions } from './jobs';

export function temporaryJobs(options: RecoveryJobOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kamui-jobs-'));
  const jobs = new RecoveryJobs({ ...options, path: join(dir, 'jobs.sqlite') });
  onTestFinished(() => {
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return jobs;
}
