import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('API startup never echoes malformed signing configuration in top-level exceptions', async () => {
  const cwd=mkdtempSync(join(tmpdir(),'kamui-startup-'));
  const sentinel='SYNTHETIC_INVALID_SIGNING_FIXTURE_DO_NOT_LOG';
  try {
    const child=Bun.spawn([process.execPath,join(import.meta.dir,'services/api/index.ts')],{
      cwd,env:{PATH:process.env.PATH!,HOME:process.env.HOME!,STORAGE_BACKEND:'postgres',DATABASE_URL:'invalid://never-connect',SECRET_SOURCE:'env',RELAYER_PRIVATE_KEY:sentinel,RELAYER_ADDRESS:'0x1',RPC_URL:'http://127.0.0.1:1',CHAIN_ID:'SN_SEPOLIA',AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID:'fixture',KAMUI_ACCOUNT_CLASS_HASH:'0x1'},stdout:'pipe',stderr:'pipe'});
    const output=await new Response(child.stderr).text();
    expect(await child.exited).toBe(1);
    expect(output).toContain('api_startup_failed');
    expect(output).not.toContain(sentinel);
    expect(output).not.toContain('BigInt');
  } finally {rmSync(cwd,{recursive:true,force:true});}
});

test('API startup refuses an unknown RELAYER_SIGNER or a bare KMS key name before reading any key', async () => {
  const cwd=mkdtempSync(join(tmpdir(),'kamui-startup-'));
  try {
    for (const extra of [{RELAYER_SIGNER:'aws-kms'},{RELAYER_SIGNER:'gcp-kms',RELAYER_KMS_KEY_VERSION:'projects/kamui-test/locations/global/keyRings/r/cryptoKeys/k'}]) {
      const child=Bun.spawn([process.execPath,join(import.meta.dir,'services/api/index.ts')],{
        cwd,env:{PATH:process.env.PATH!,HOME:process.env.HOME!,STORAGE_BACKEND:'postgres',DATABASE_URL:'invalid://never-connect',SECRET_SOURCE:'env',RELAYER_ADDRESS:'0x1',RPC_URL:'http://127.0.0.1:1',CHAIN_ID:'SN_SEPOLIA',AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID:'fixture',KAMUI_ACCOUNT_CLASS_HASH:'0x1',...extra},stdout:'pipe',stderr:'pipe'});
      const output=await new Response(child.stderr).text();
      expect(await child.exited).toBe(1);
      expect(output).toContain('relayer_signer_config_invalid');
      expect(output).not.toContain('keyRings');
    }
  } finally {rmSync(cwd,{recursive:true,force:true});}
});

test('API startup refuses to pay for upgrades to a class it does not serve', async () => {
  const cwd=mkdtempSync(join(tmpdir(),'kamui-startup-'));
  try {
    const child=Bun.spawn([process.execPath,join(import.meta.dir,'services/api/index.ts')],{
      cwd,env:{PATH:process.env.PATH!,HOME:process.env.HOME!,STORAGE_BACKEND:'postgres',DATABASE_URL:'invalid://never-connect',SECRET_SOURCE:'env',RELAYER_ADDRESS:'0x1',RPC_URL:'http://127.0.0.1:1',CHAIN_ID:'SN_SEPOLIA',AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID:'fixture',KAMUI_ACCOUNT_CLASS_HASH:'0x1',KAMUI_UPGRADE_CLASS_HASHES:'0x2'},stdout:'pipe',stderr:'pipe'});
    const output=await new Response(child.stderr).text();
    expect(await child.exited).toBe(1);
    expect(output).toContain('upgrade_classes_invalid');
    expect(output).toContain('UPGRADE_CLASS_NOT_SERVED');
  } finally {rmSync(cwd,{recursive:true,force:true});}
});
