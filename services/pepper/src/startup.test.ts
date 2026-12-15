import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function startWith(PEPPER_KEY_SOURCE: string): Promise<{ code: number; output: string }> {
  const cwd=mkdtempSync(join(tmpdir(),'kamui-pepper-startup-'));
  try {
    const child=Bun.spawn([process.execPath,join(import.meta.dir,'index.ts')],{cwd,env:{PATH:process.env.PATH!,HOME:process.env.HOME!,PEPPER_KEY_SOURCE},stdout:'pipe',stderr:'pipe'});
    const output=await new Response(child.stderr).text();
    return { code: await child.exited, output };
  } finally {rmSync(cwd,{recursive:true,force:true});}
}

test('pepper startup emits only a fixed error code for invalid private configuration', async()=>{
  const sentinel='SYNTHETIC_INVALID_PRIVATE_CONFIGURATION';
  const { code, output } = await startWith(sentinel);
  expect(code).toBe(1);
  expect(JSON.parse(output)).toEqual({event:'pepper_startup_failed'});
  expect(output).not.toContain(sentinel);
});

test('pepper startup refuses the removed AWS KMS key source with a fixed reason', async()=>{
  const { code, output } = await startWith('kms');
  expect(code).toBe(1);
  expect(JSON.parse(output)).toEqual({event:'pepper_startup_failed',reason:'key_source_kms_removed'});
});
