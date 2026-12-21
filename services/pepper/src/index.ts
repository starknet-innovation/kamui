// Entry point. `bun run src/index.ts` serves; `--print-key-check` prints the key check value.
// PEPPER_KEY_SOURCE picks the key holder: env (development) or gcp-kms (Cloud KMS).
import { createApp, MAX_BODY_BYTES } from './app';
import { clientAddress, gcpKmsSettings, keySource, loadConfig, loadDeriver, loadGcpKmsDeriver, loadKey, PublicConfigError } from './config';
import { keyCheckValue } from './derive';
import { assertGcpPepperKey, gcpKms } from './gcp-kms';
import { cachedJwks, fetchJwks } from './jwt';
import { stdoutLogger } from './log';
import { macKeyCheckValue } from './mac';

async function main(): Promise<void> {
  const source = keySource(process.env);
  const gcp = source === 'gcp-kms' ? gcpKms(gcpKmsSettings(process.env).keyVersion) : undefined;

  // Run once when the key is created, and record the output as PEPPER_KEY_CHECK.
  if (process.argv.includes('--print-key-check')) {
    if (gcp) {
      // Never record the check value of a key the service would then refuse.
      assertGcpPepperKey(await gcp.describe(), gcpKmsSettings(process.env).allowSoftwareKey);
      console.log(await macKeyCheckValue(gcp.client));
    } else {
      console.log(keyCheckValue(loadKey(process.env)));
    }
    process.exit(0);
  }

  const cfg = loadConfig(process.env);
  let deriver;
  if (gcp) {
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
    replay: cfg.replay,
  });

  const server = Bun.serve({
    port: cfg.port,
    // The handler refuses oversized bodies itself; this stops the runtime buffering more than that first.
    maxRequestBodySize: MAX_BODY_BYTES,
    fetch(req, srv) {
      // Behind proxies the socket address is the nearest proxy's; take the entry the outermost
      // trusted proxy appended (TRUST_PROXY, counted from the right).
      return handle(req, clientAddress(req.headers.get('x-forwarded-for'), cfg.trustedProxyHops, srv.requestIP(req)?.address));
    },
  });
  stdoutLogger({ event: 'start', port: server.port });
}

// Only a fixed code is logged: an error message may carry a value from the environment. A
// PublicConfigError adds its fixed reason code, which never does.
void main().catch((e: unknown) => {
  const reason = e instanceof PublicConfigError ? { reason: e.code } : {};
  console.error(JSON.stringify({ event: 'pepper_startup_failed', ...reason }));
  process.exit(1);
});
