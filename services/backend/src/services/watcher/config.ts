import { discord } from '@kamui/shared/discord';
import { sameClass } from '@kamui/shared/account-classes';
import type { WatcherDeps } from './types';

export const FELT = /^0x[0-9a-fA-F]{1,64}$/;
export const normalizeFelt = (value: string) => '0x' + BigInt(value).toString(16);

/** How long `--once` waits for the node to confirm CHAIN_ID before giving up. */
export const ONCE_CHAIN_CONFIRM_MS = 30_000;

/**
 * WATCHER_MISSING_KEY_GRACE_SECONDS default: 8 hours. The rotator re-reads Google's JWKS only when
 * its Cache-Control max-age runs out (up to about 6.7 hours), so a healthy rotator can take up to
 * one cache cycle to write a new kid; 8 hours adds headroom for retries and a slow chain. A stalled
 * rotator is therefore reported after one cache cycle, not inside it. Google normally publishes a
 * kid well before signing with it, but that lead is not guaranteed: lower this if it shrinks.
 */
export const DEFAULT_MISSING_KEY_GRACE_SECONDS = 28800;

/**
 * WATCHER_HEAD_LAG_BLOCKS default: 10. `starknet_blockNumber` and the reads that follow it can reach
 * different nodes behind one RPC URL; on 12 December 2026 about 1 run in 20 on Sepolia read a head
 * another node did not have yet ("Block not found"). Ten blocks is well past that spread and holds
 * detection back by about a minute.
 */
export const DEFAULT_HEAD_LAG_BLOCKS = 10;

const GOOGLE_ISS = 'https://accounts.google.com';
const APPLE_ISS = 'https://appleid.apple.com';

/**
 * The watcher's optional settings, read from `vars`. Throws WATCHER_CONFIG_INVALID on a value it
 * cannot use. On SN_MAIN the class hash is not optional (WATCHER_CLASS_HASH_REQUIRED): a class
 * remembered from the first read would make a planned, confirmed upgrade an alert until the next
 * restart, and would accept whatever class the registry had when the watcher first started.
 */
export function watcherConfig(chain: string, vars: Record<string, string | undefined> = process.env): Pick<WatcherDeps, 'publishedIssuers' | 'publishedIssuersWhenInRegistry' | 'expectedClassHash' | 'knownAudiences' | 'missingKeyGraceSeconds' | 'headLagBlocks'> {
  const apple = vars.WATCHER_APPLE_KEYS || 'auto';
  if (!['auto', 'on', 'off'].includes(apple)) throw new Error('WATCHER_CONFIG_INVALID');
  const classHash = vars[`${chain}_REGISTRY_CLASS_HASH`] || undefined;
  if (classHash !== undefined && !FELT.test(classHash)) throw new Error('WATCHER_CONFIG_INVALID');
  if (classHash === undefined && chain === 'SN_MAIN') throw new Error('WATCHER_CLASS_HASH_REQUIRED');
  const grace = vars.WATCHER_MISSING_KEY_GRACE_SECONDS || String(DEFAULT_MISSING_KEY_GRACE_SECONDS);
  if (!/^\d+$/.test(grace) || !Number.isSafeInteger(Number(grace))) throw new Error('WATCHER_CONFIG_INVALID');
  const lag = vars.WATCHER_HEAD_LAG_BLOCKS || String(DEFAULT_HEAD_LAG_BLOCKS);
  if (!/^\d+$/.test(lag) || Number(lag) > 1000) throw new Error('WATCHER_CONFIG_INVALID');
  const audiences = (iss: string, value: string | undefined) => (value ?? '').split(',').map((aud) => aud.trim()).filter(Boolean).map((aud) => ({ iss, aud }));
  return {
    // Google is always checked, on every chain (mainnet included).
    publishedIssuers: [
      GOOGLE_ISS,
      ...(apple === 'on' ? [APPLE_ISS] : []),
      ...(chain === 'SN_SEPOLIA' && sameClass(vars.SN_SEPOLIA_REGISTRY_ADDRESS, discord.registry) ? [discord.iss] : []),
    ],
    publishedIssuersWhenInRegistry: apple === 'auto' ? [APPLE_ISS] : [],
    expectedClassHash: classHash === undefined ? undefined : normalizeFelt(classHash),
    knownAudiences: [...audiences(GOOGLE_ISS, vars.AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID), ...audiences(APPLE_ISS, vars.AUTHORIZED_APPLE_RECOVERY_CLIENT_ID)],
    missingKeyGraceSeconds: Number(grace),
    headLagBlocks: Number(lag),
  };
}
