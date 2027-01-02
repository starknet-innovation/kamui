import type { EventsProvider, storedKey, RegistryEvent } from '../../jwk/modulus';
import type { Jwk } from '../../jwk/verification';
import type { Fetch } from '../../net';
import type { ClassHashProvider, GovernanceAlert, KnownAudience } from './governance';

export type AlertReason = 'MODULUS_MISMATCH' | 'KID_NOT_PUBLISHED' | 'UNKNOWN_ISSUER' | 'NO_MODULUS_HASH' | 'REGISTRY_KEY_MISSING';
export type Alert = {
  /** Event incidents and current issuer publication lag have different evidence. */
  source: 'event' | 'issuer';
  reason: AlertReason;
  iss: string;
  kid: string;
  /** Event/storage hash and current issuer hash; publication alerts need no event. */
  onChainHash?: string;
  issuerHash?: string;
  blockNumber?: number;
  transactionHash?: string;
  /** False when a later event removed or replaced this write. */
  inEffect: boolean;
  /** REGISTRY_KEY_MISSING with a grace period: when the key was first seen missing, and for how long. Not part of its identity. */
  missingSince?: string;
  missingForSeconds?: number;
};
/** A published key missing from the registry, still within the grace period: logged, not an alert. */
export type PendingMissingKey = { iss: string; kid: string; missingSince: string; missingForSeconds: number };
/** When each published key missing from the registry was first seen missing (epoch ms), by `missingKeyId`. */
export type MissingKeys = Map<string, number>;
export const missingKeyId = (iss: string, kid: string) => `${iss}\n${kid}`;
/**
 * The watcher's own evidence that an issuer published a stored key: seen on a pass in which the key
 * this transaction wrote matched the issuer's list. It is tied to the transaction, so a key that is
 * removed and written again needs new evidence.
 */
export type PublishedKey = {
  modulusHash: string;
  transactionHash: string;
  /** When the issuer was first seen not publishing it any more (epoch ms). Unset while it does. */
  retiredSince?: number;
  /** It went together with every other key of its issuer seen published until then: remove it now. */
  allRetired?: boolean;
};
/** By `missingKeyId`. */
export type PublishedKeys = Map<string, PublishedKey>;
/** A key its issuer published and retired, still stored in the registry: it has to be removed. Logged, not an alert that fails the pass. */
export type RetiredKey = { iss: string; kid: string; transactionHash: string; retiredSince: string; removeBy: string; isNew: boolean; due?: 'DEADLINE_PASSED' | 'ALL_KEYS_RETIRED' };
export type CheckResult = {
  alerts: Alert[]; unverifiable: RegistryEvent[]; verified: number; issuersUnavailable: string[];
  /** Set when the published-key check ran with a grace period. */
  pendingMissing?: PendingMissingKey[];
  missingKeys?: MissingKeys;
  /** Set when the pass was given the evidence of earlier ones: the new record, and the retired keys still stored. */
  publishedKeys?: PublishedKeys;
  retired?: RetiredKey[];
};
/** A whole pass: the key checks, plus the registry's administration (governance.ts). */
export type PassResult = CheckResult & {
  /** Governance events seen while watching, and a class hash that is not the expected one. All are alerts. */
  governance: GovernanceAlert[];
  /** Governance events from before the watcher's boundary: logged, not alerts. */
  governanceHistory: GovernanceAlert[];
  /** The registry's class hash as read in this pass. */
  classHash: string;
};

export type WatcherDeps = {
  provider: EventsProvider & Parameters<typeof storedKey>[0]['provider'] & ClassHashProvider & {
    getBlockNumber(): Promise<number>;
    /** Used by `--once` with a state file to pin the boundary to a block hash. */
    getBlock(blockNumber: number): Promise<{ block_hash?: string }>;
  };
  registryAddress: string;
  fromBlock: number;
  /** `<CHAIN>_CLASS_LIST_ADDRESS`: the list of account upgrades. Every change to it is an alert. Unset: not watched. */
  classListAddress?: string;
  /** WATCHER_HEAD_LAG_BLOCKS: `--once` with a state file checks up to this many blocks behind the head it
   * reads, never before the stored boundary or the start block. Public RPC endpoints balance requests across
   * nodes at slightly different heights, so a read at the exact head can land on a node that lacks it
   * (RPC error 24). Unset: 0. */
  headLagBlocks?: number;
  /** Independently check every currently published key, even with no KeySet history. */
  publishedIssuers?: string[];
  /** Issuers checked the same way, but only while the registry holds one of their keys in effect. */
  publishedIssuersWhenInRegistry?: string[];
  /** WATCHER_MISSING_KEY_GRACE_SECONDS: how long a published key may be missing from the registry before
   * it is an alert. Unset or 0: at once. Needs somewhere to remember first sightings (the continuous
   * watcher, or `--once` with a state file); without one a missing key is an alert at once. */
  missingKeyGraceSeconds?: number;
  /** WATCHER_RETIRED_KEY_REMOVAL_SECONDS: how long a key its issuer retired may stay in the registry before its
   * removal is due. Needs the same memory; without one a retired key is `KID_NOT_PUBLISHED` at once. Unset: 0. */
  retiredKeyRemovalSeconds?: number;
  /** The clock, in epoch ms (tests replace it). */
  now?: () => number;
  /** `<CHAIN>_REGISTRY_CLASS_HASH`: the classes the registry may have. Unset: the first one observed is remembered. */
  expectedClassHashes?: string[];
  /** Audiences the operator expects, so a whitelist event's hashes can be named. */
  knownAudiences?: KnownAudience[];
  /** One issuer's published keys. Throws when they cannot be fetched. */
  fetchKeys?: (iss: string) => Promise<Jwk[]>;
  webhookUrl?: string;
  send?: Fetch;
};
