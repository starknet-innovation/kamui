// Reads the environment. PEPPER_KEY_SOURCE=env (development: the key comes from PEPPER_KEY_HEX)
// or gcp-kms (production: a Cloud KMS HMAC key).
import { inMemoryDeriver, keyCheckValue, KEY_BYTES, type PepperDeriver } from './derive';
import { assertGcpPepperKey, GCP_KEY_VERSION, type GcpKeyInfo } from './gcp-kms';
import { ISSUERS } from './jwt';
import { macDeriver, macKeyCheckValue, type MacClient } from './mac';

export type Env = Record<string, string | undefined>;

const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

function number(env: Env, name: string, fallback: number): number {
  const v = env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`);
  return n;
}

export function loadKey(env: Env): Uint8Array {
  const hex = env.PEPPER_KEY_HEX ?? '';
  if (!new RegExp(`^[0-9a-fA-F]{${KEY_BYTES * 2}}$`).test(hex)) throw new Error('PEPPER_KEY_HEX must be 64 hex characters');
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

export function loadDeriver(env: Env): PepperDeriver {
  const key = loadKey(env);
  const expected = (env.PEPPER_KEY_CHECK ?? '').toLowerCase();
  // Error text never includes the key or the computed check value.
  if (expected && expected !== keyCheckValue(key)) throw new Error('PEPPER_KEY_CHECK does not match the loaded key');
  return inMemoryDeriver(key, number(env, 'PEPPER_KEY_VERSION', 1));
}

export type KeySource = 'env' | 'gcp-kms';

/**
 * A configuration error whose message is a fixed string, safe to log: it names the setting and
 * what to do, never a value read from the environment.
 */
export class PublicConfigError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export function keySource(env: Env): KeySource {
  const source = env.PEPPER_KEY_SOURCE ?? 'env';
  // The AWS KMS key holder was removed. Refuse the old setting by name, so a deployment that
  // still has it stops at startup instead of running with another key.
  if (source === 'kms') {
    throw new PublicConfigError('key_source_kms_removed', 'PEPPER_KEY_SOURCE=kms (AWS KMS) is no longer supported; use gcp-kms');
  }
  if (source !== 'env' && source !== 'gcp-kms') throw new Error('PEPPER_KEY_SOURCE must be env or gcp-kms');
  return source;
}

/**
 * Cloud KMS settings. The key is named by its full version resource name, so a request can
 * never land on another version, key or project. A SOFTWARE key is refused unless
 * GCP_KMS_ALLOW_SOFTWARE_KEY=true (development projects only).
 */
export function gcpKmsSettings(env: Env): { keyVersion: string; allowSoftwareKey: boolean } {
  const keyVersion = env.GCP_KMS_KEY_VERSION ?? '';
  if (!GCP_KEY_VERSION.test(keyVersion)) throw new Error('GCP_KMS_KEY_VERSION must be a full Cloud KMS key version name');
  const allow = env.GCP_KMS_ALLOW_SOFTWARE_KEY ?? 'false';
  if (allow !== 'true' && allow !== 'false') throw new Error('GCP_KMS_ALLOW_SOFTWARE_KEY must be true or false');
  return { keyVersion, allowSoftwareKey: allow === 'true' };
}

/** The recorded key check value, required for every KMS-held key. */
function requiredKeyCheck(env: Env, source: KeySource): string {
  const expected = (env.PEPPER_KEY_CHECK ?? '').toLowerCase();
  if (!/^[0-9a-f]{16}$/.test(expected)) throw new Error(`PEPPER_KEY_CHECK is required with PEPPER_KEY_SOURCE=${source}`);
  return expected;
}

/**
 * The production deriver. Refuses to start unless the Cloud KMS key is the kind the design calls
 * for and PEPPER_KEY_CHECK matches it. The check is mandatory here: pointing the service at
 * another HMAC key would not fail by itself, it would give every user a different, empty account.
 */
export async function loadGcpKmsDeriver(
  env: Env,
  kms: { client: MacClient; describe(): Promise<GcpKeyInfo> },
): Promise<{ deriver: PepperDeriver; key: GcpKeyInfo }> {
  const expected = requiredKeyCheck(env, 'gcp-kms');
  const { allowSoftwareKey } = gcpKmsSettings(env);
  const key = await kms.describe();
  assertGcpPepperKey(key, allowSoftwareKey);
  // Error text never includes the computed check value.
  if ((await macKeyCheckValue(kms.client)) !== expected) throw new Error('PEPPER_KEY_CHECK does not match the Cloud KMS key');
  return { deriver: macDeriver(kms.client, number(env, 'PEPPER_KEY_VERSION', 1)), key };
}

/**
 * How many X-Forwarded-For entries, counted from the right, were appended by proxies this
 * service trusts. TRUST_PROXY=true is one (one proxy that appends the peer it saw). Behind a
 * Google external Application Load Balancer set 2: its front end appends `<client>,<lb ip>`.
 * Unset or false: the socket peer is the client.
 */
export function trustedProxyHops(env: Env): number {
  const v = env.TRUST_PROXY ?? 'false';
  if (v === 'false' || v === '') return 0;
  if (v === 'true') return 1;
  if (!/^[1-9]$/.test(v)) throw new Error('TRUST_PROXY must be true, false or a hop count from 1 to 9');
  return Number(v);
}

/** The client address for rate limiting: the Nth X-Forwarded-For entry from the right, else the socket peer. */
export function clientAddress(forwardedFor: string | null | undefined, hops: number, peer: string | undefined): string {
  if (hops > 0 && forwardedFor) {
    const chain = forwardedFor.split(',').map((s) => s.trim()).filter(Boolean);
    const picked = chain[chain.length - hops];
    if (picked && picked.length <= 64) return picked;
  }
  return peer || 'unknown';
}

export function loadConfig(env: Env) {
  const audiences: Record<string, string[]> = {
    [ISSUERS[0].iss]: list(env.GOOGLE_AUDIENCES),
    [ISSUERS[1].iss]: list(env.APPLE_AUDIENCES),
  };
  if (Object.values(audiences).every((a) => a.length === 0)) throw new Error('Set GOOGLE_AUDIENCES or APPLE_AUDIENCES');
  return {
    port: number(env, 'PORT', 8787),
    audiences,
    allowedOrigins: list(env.ALLOWED_ORIGINS),
    requireKeyProof: (env.REQUIRE_KEY_PROOF ?? 'true') !== 'false',
    maxTokenAgeSeconds: number(env, 'MAX_TOKEN_AGE_SECONDS', 600),
    trustedProxyHops: trustedProxyHops(env),
    limits: {
      ipBurst: number(env, 'RATE_IP_BURST', 30),
      ipPerMinute: number(env, 'RATE_IP_PER_MINUTE', 30),
      subjectBurst: number(env, 'RATE_SUBJECT_BURST', 10),
      subjectPerHour: number(env, 'RATE_SUBJECT_PER_HOUR', 10),
    },
  };
}
