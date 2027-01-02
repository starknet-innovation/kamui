import { DISCORD_ISS } from '@kamui/shared/discord';
import { FACEBOOK_ISS } from '@kamui/shared/facebook';
import { TWITCH_ISS } from '@kamui/shared/twitch';
import { JWK_REGISTRY_CLASSES_NOW } from '../../scripts/mainnet-registry-plan';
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
/** 7 days: how long a key its issuer retired may stay in the registry before its removal is due. */
export const DEFAULT_RETIRED_KEY_REMOVAL_SECONDS = 7 * 86_400;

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
 * Around a planned upgrade it may list the class before and the one after, comma separated without
 * spaces; each must then be a reviewed one (JWK_REGISTRY_CLASSES_NOW).
 */
export function watcherConfig(chain: string, vars: Record<string, string | undefined> = process.env): Pick<WatcherDeps, 'classListAddress' | 'publishedIssuers' | 'publishedIssuersWhenInRegistry' | 'expectedClassHashes' | 'knownAudiences' | 'missingKeyGraceSeconds' | 'retiredKeyRemovalSeconds' | 'headLagBlocks'> {
  const apple = vars.WATCHER_APPLE_KEYS || 'auto';
  if (!['auto', 'on', 'off'].includes(apple)) throw new Error('WATCHER_CONFIG_INVALID');
  const classHashes = (vars[`${chain}_REGISTRY_CLASS_HASH`] || undefined)?.split(',');
  if (classHashes?.some((value) => !FELT.test(value))) throw new Error('WATCHER_CONFIG_INVALID');
  const reviewed = JWK_REGISTRY_CLASSES_NOW.map(normalizeFelt);
  if (classHashes && classHashes.length > 1 && !classHashes.every((value) => reviewed.includes(normalizeFelt(value)))) throw new Error('WATCHER_CLASS_HASH_NOT_REVIEWED');
  if (classHashes === undefined && chain === 'SN_MAIN') throw new Error('WATCHER_CLASS_HASH_REQUIRED');
  const classList = vars[`${chain}_CLASS_LIST_ADDRESS`] || undefined;
  if (classList !== undefined && !FELT.test(classList)) throw new Error('WATCHER_CONFIG_INVALID');
  const lag = vars.WATCHER_HEAD_LAG_BLOCKS || String(DEFAULT_HEAD_LAG_BLOCKS);
  if (!/^\d+$/.test(lag) || Number(lag) > 1000) throw new Error('WATCHER_CONFIG_INVALID');
  const audiences = (iss: string, value: string | undefined) => (value ?? '').split(',').map((aud) => aud.trim()).filter(Boolean).map((aud) => ({ iss, aud }));
  return {
    ...(classList === undefined ? {} : { classListAddress: normalizeFelt(classList) }),
    // Google is always checked, on every chain (mainnet included).
    publishedIssuers: apple === 'on' ? [GOOGLE_ISS, APPLE_ISS] : [GOOGLE_ISS],
    publishedIssuersWhenInRegistry: apple === 'auto' ? [APPLE_ISS, DISCORD_ISS, FACEBOOK_ISS, TWITCH_ISS] : [DISCORD_ISS, FACEBOOK_ISS, TWITCH_ISS],
    expectedClassHashes: classHashes?.map(normalizeFelt),
    knownAudiences: [...audiences(GOOGLE_ISS, vars.AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID), ...audiences(APPLE_ISS, vars.AUTHORIZED_APPLE_RECOVERY_CLIENT_ID), ...audiences(DISCORD_ISS, vars.AUTHORIZED_DISCORD_RECOVERY_CLIENT_ID), ...audiences(FACEBOOK_ISS, vars.AUTHORIZED_FACEBOOK_RECOVERY_CLIENT_ID), ...audiences(TWITCH_ISS, vars.AUTHORIZED_TWITCH_RECOVERY_CLIENT_ID)],
    missingKeyGraceSeconds: seconds(vars.WATCHER_MISSING_KEY_GRACE_SECONDS, DEFAULT_MISSING_KEY_GRACE_SECONDS),
    retiredKeyRemovalSeconds: seconds(vars.WATCHER_RETIRED_KEY_REMOVAL_SECONDS, DEFAULT_RETIRED_KEY_REMOVAL_SECONDS),
    headLagBlocks: Number(lag),
  };
}

/** A whole number of seconds, or `fallback` when the variable is unset or empty. */
function seconds(value: string | undefined, fallback: number): number {
  const text = value || String(fallback);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) throw new Error('WATCHER_CONFIG_INVALID');
  return Number(text);
}
