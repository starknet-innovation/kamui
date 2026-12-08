// Entry point. `bun run src/index.ts` serves; `--print-key-check` prints the key check value.
// PEPPER_KEY_SOURCE picks the key holder: env (development), kms (AWS KMS) or gcp-kms (Cloud KMS).
import { createApp } from './app';
import { clientAddress, gcpKmsSettings, keySource, kmsSettings, loadConfig, loadDeriver, loadGcpKmsDeriver, loadKey, loadKmsDeriver } from './config';
import { keyCheckValue } from './derive';
import { assertGcpPepperKey, gcpKms } from './gcp-kms';
import { cachedJwks, fetchJwks } from './jwt';
import { awsKms, macKeyCheckValue } from './kms';
import { stdoutLogger } from './log';

async function main(): Promise<void> {
  const source = keySource(process.env);
  const kms = source === 'kms' ? await awsKms(kmsSettings(process.env).keyId, kmsSettings(process.env).region) : undefined;
  const gcp = source === 'gcp-kms' ? gcpKms(gcpKmsSettings(process.env).keyVersion) : undefined;

  // Run once when the key is created, and record the output as PEPPER_KEY_CHECK.
  if (process.argv.includes('--print-key-check')) {
    if (gcp) {
      // Never record the check value of a key the service would then refuse.
      assertGcpPepperKey(await gcp.describe(), gcpKmsSettings(process.env).allowSoftwareKey);
      console.log(await macKeyCheckValue(gcp.client));
    } else {
      console.log(kms ? await macKeyCheckValue(kms.client) : keyCheckValue(loadKey(process.env)));
    }
    process.exit(0);
  }

  const cfg = loadConfig(process.env);
  let deriver;
  if (kms) {
    const loaded = await loadKmsDeriver(process.env, kms);
    deriver = loaded.deriver;
    stdoutLogger({ event: 'kms_key', kms_provider: 'aws', multi_region: loaded.key.multiRegion === true });
  } else if (gcp) {
    const loaded = await loadGcpKmsDeriver(process.env, gcp);
    deriver = loaded.deriver;
    stdoutLogger({ event: 'kms_key', kms_provider: 'gcp', protection_level: loaded.key.protectionLevel === 'HSM' ? 'HSM' : 'SOFTWARE' });
  } else {
    deriver = loadDeriver(process.env);
  }
  const handle = createApp({
    deriver,
    audiences: cfg.audiences,
    lookupKey: cachedJwks(fetchJwks, Date.now),
    now: Date.now,
    log: stdoutLogger,
    requireKeyProof: cfg.requireKeyProof,
    maxTokenAgeSeconds: cfg.maxTokenAgeSeconds,
    allowedOrigins: cfg.allowedOrigins,
    limits: cfg.limits,
  });

  const server = Bun.serve({
    port: cfg.port,
    fetch(req, srv) {
      // Behind proxies the socket address is the nearest proxy's; take the entry the outermost
      // trusted proxy appended (TRUST_PROXY, counted from the right).
      return handle(req, clientAddress(req.headers.get('x-forwarded-for'), cfg.trustedProxyHops, srv.requestIP(req)?.address));
    },
  });
  stdoutLogger({ event: 'start', port: server.port });
}

void main().catch(() => { console.error(JSON.stringify({ event: 'pepper_startup_failed' })); process.exit(1); });
