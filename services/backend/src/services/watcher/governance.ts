// Kamui: what the registry watcher reports about the registry's administration, as opposed to
// its keys. The registry's admin can do more than write keys: grant or revoke the two roles,
// replace the contract's code, and add or remove the audiences whose tokens may recover an
// account. Each of those is rare and deliberate, so every one is an alert: a person confirms it
// was meant.
//
// Events and layouts (contracts/src/jwt/registry.cairo, contracts/src/jwt/rec_aud_component.cairo,
// OpenZeppelin Cairo 4.0.1 `AccessControlComponent` and `UpgradeableComponent`). The components'
// events are flattened into the registry's, so the first key is the selector of the event's own
// name. Unless marked, an event has no `#[key]` field: keys is the selector alone and every field
// is in data, in declaration order. A field marked [key] follows the selector in keys.
//   Initialized            data: (none)
//   RoleGranted            data: role, account, sender
//   RoleGrantedWithDelay   data: role, account, sender, delay
//   RoleRevoked            data: role, account, sender
//   RoleAdminChanged       data: role, previous_admin_role, new_admin_role
//   Upgraded               data: class_hash
//   UpgradeProposed        keys: class_hash [key]; data: ready_at
//   UpgradeCancelled       keys: class_hash [key]; data: (none)
//   KeyWriterProposed      keys: account [key]; data: ready_at
//   KeyWriterCancelled     keys: account [key]; data: (none)
//   RevokerRemovalProposed  keys: account [key]; data: ready_at
//   RevokerRemovalCancelled keys: account [key]; data: (none)
// These six belong to the registry class with the 48-hour delays. `KeyWriterProposed` announces
// the account that `grant_key_writer` can give KEY_WRITER_ROLE from `ready_at`; the grant itself
// then shows as `RoleGranted`. `RevokerRemovalProposed` announces the account that
// `remove_revoker` can take REVOKER_ROLE from at `ready_at`; the removal itself then shows as
// `RoleRevoked`. A removal nobody planned is the warning that an upgrade nobody can cancel may
// follow. For the upgrade pair: `UpgradeProposed`
// starts the delay (`ready_at` is the block timestamp from which `upgrade` accepts the class) and
// is the signal to review the class and, if it was not expected, to cancel.
//   WhitelistAdded         data: iss, aud   (each poseidon over the string's ByteArray, see `slot`)
//   WhitelistRemoved       data: iss, aud
// `KeySet` and `KeyRemoved` are the key watcher's and are skipped here. Any other event from the
// registry, or one of the above with another shape, is reported with its raw keys and data rather
// than dropped: a registry class that gains events is then visible before this table knows them.
import { CallData, byteArray, hash } from 'starknet';
import { KEY_REMOVED_SELECTOR, KEY_SET_SELECTOR } from '../../jwk/modulus';
import { ISSUERS } from '../../jwk/verification';

const felt = (value: string | bigint) => '0x' + BigInt(value).toString(16);

/** `DEFAULT_ADMIN_ROLE` is 0; every other role is the selector of its name. To name a new role, add it here. */
const NAMED_ROLES = ['REVOKER_ROLE', 'KEY_WRITER_ROLE'];
export const ROLE_NAMES: ReadonlyMap<bigint, string> = new Map<bigint, string>([
  [0n, 'DEFAULT_ADMIN_ROLE'],
  ...NAMED_ROLES.map((name): [bigint, string] => [BigInt(hash.getSelectorFromName(name)), name]),
]);
export const roleName = (role: string | bigint): string => ROLE_NAMES.get(BigInt(role)) ?? 'UNKNOWN_ROLE';

/** `slot` in contracts/src/jwt/types.cairo: poseidon over the string serialized as a Cairo ByteArray. */
export function slot(value: string): string {
  return felt(hash.computePoseidonHashOnElements(CallData.compile([byteArray.byteArrayFromString(value)])));
}

export type GovernanceReason =
  | 'INITIALIZED' | 'ROLE_GRANTED' | 'ROLE_GRANTED_WITH_DELAY' | 'ROLE_REVOKED' | 'ROLE_ADMIN_CHANGED' | 'UPGRADED'
  | 'UPGRADE_PROPOSED' | 'UPGRADE_CANCELLED' | 'KEY_WRITER_PROPOSED' | 'KEY_WRITER_CANCELLED'
  | 'REVOKER_REMOVAL_PROPOSED' | 'REVOKER_REMOVAL_CANCELLED'
  | 'WHITELIST_ADDED' | 'WHITELIST_REMOVED' | 'UNKNOWN_EVENT' | 'MALFORMED_EVENT' | 'CLASS_HASH_MISMATCH';

export type GovernanceAlert = {
  source: 'governance';
  reason: GovernanceReason;
  /** The decoded fields, named as in the contract. All values are hex felts, names, or booleans. */
  detail: Record<string, string | boolean>;
  /** Absent for CLASS_HASH_MISMATCH, which is a reading of current state, not an event. */
  blockNumber?: number;
  transactionHash?: string;
  /** True for a state that still holds (a class hash mismatch); false for an event, which happened once. */
  inEffect: boolean;
};

/** An audience the operator expects in the registry, so its hash in a whitelist event can be named. */
export type KnownAudience = { iss: string; aud: string };

/** `fields` are read from data; `keys`, when present, from the event's keys after the selector. */
type Layout = { reason: GovernanceReason; fields: string[]; keys?: string[] };
const LAYOUTS = new Map<bigint, Layout & { name: string }>(Object.entries({
  Initialized: { reason: 'INITIALIZED', fields: [] },
  RoleGranted: { reason: 'ROLE_GRANTED', fields: ['role', 'account', 'sender'] },
  RoleGrantedWithDelay: { reason: 'ROLE_GRANTED_WITH_DELAY', fields: ['role', 'account', 'sender', 'delay'] },
  RoleRevoked: { reason: 'ROLE_REVOKED', fields: ['role', 'account', 'sender'] },
  RoleAdminChanged: { reason: 'ROLE_ADMIN_CHANGED', fields: ['role', 'previous_admin_role', 'new_admin_role'] },
  Upgraded: { reason: 'UPGRADED', fields: ['class_hash'] },
  UpgradeProposed: { reason: 'UPGRADE_PROPOSED', keys: ['class_hash'], fields: ['ready_at'] },
  UpgradeCancelled: { reason: 'UPGRADE_CANCELLED', keys: ['class_hash'], fields: [] },
  KeyWriterProposed: { reason: 'KEY_WRITER_PROPOSED', keys: ['account'], fields: ['ready_at'] },
  KeyWriterCancelled: { reason: 'KEY_WRITER_CANCELLED', keys: ['account'], fields: [] },
  RevokerRemovalProposed: { reason: 'REVOKER_REMOVAL_PROPOSED', keys: ['account'], fields: ['ready_at'] },
  RevokerRemovalCancelled: { reason: 'REVOKER_REMOVAL_CANCELLED', keys: ['account'], fields: [] },
  WhitelistAdded: { reason: 'WHITELIST_ADDED', fields: ['iss_hash', 'aud_hash'] },
  WhitelistRemoved: { reason: 'WHITELIST_REMOVED', fields: ['iss_hash', 'aud_hash'] },
} satisfies Record<string, Layout>).map(([name, layout]): [bigint, Layout & { name: string }] => [BigInt(hash.getSelectorFromName(name)), { name, ...layout }]));
const KEY_EVENTS = new Set([BigInt(KEY_SET_SELECTOR), BigInt(KEY_REMOVED_SELECTOR)]);
/** Fields holding a role, which get a `<field>_name` beside them. */
const ROLE_FIELDS = new Set(['role', 'previous_admin_role', 'new_admin_role']);
/** How many raw felts of an undecoded event are reported. */
const RAW_FELTS = 16;

export type RawEvent = { keys: string[]; data: string[]; block_number?: number; transaction_hash?: string };

function raw(event: RawEvent): Record<string, string> {
  const list = (felts: unknown) => (Array.isArray(felts) ? felts.slice(0, RAW_FELTS).map(String).join(',') : '');
  return { keys: list(event.keys), data: list(event.data) };
}

/**
 * One registry event as a governance alert, or null for `KeySet` / `KeyRemoved`. Never throws: an
 * event this code cannot decode is returned as UNKNOWN_EVENT or MALFORMED_EVENT with its raw felts.
 */
export function parseGovernanceEvent(event: RawEvent, knownAudiences: KnownAudience[] = []): GovernanceAlert | null {
  const at = { blockNumber: event.block_number ?? 0, transactionHash: event.transaction_hash ?? '0x0', inEffect: false };
  let selector: bigint;
  try { selector = BigInt(event.keys[0]!); }
  catch { return { source: 'governance', reason: 'MALFORMED_EVENT', detail: raw(event), ...at }; }
  if (KEY_EVENTS.has(selector)) return null;
  const layout = LAYOUTS.get(selector);
  if (!layout) return { source: 'governance', reason: 'UNKNOWN_EVENT', detail: { selector: felt(selector), ...raw(event) }, ...at };
  const detail: Record<string, string | boolean> = {};
  try {
    const keyed = layout.keys ?? [];
    if (event.keys.length !== 1 + keyed.length || event.data.length !== layout.fields.length) throw new Error('layout');
    keyed.forEach((field, i) => { detail[field] = felt(event.keys[i + 1]!); });
    layout.fields.forEach((field, i) => {
      detail[field] = felt(event.data[i]!);
      if (ROLE_FIELDS.has(field)) detail[`${field}_name`] = roleName(event.data[i]!);
    });
  } catch {
    return { source: 'governance', reason: 'MALFORMED_EVENT', detail: { event_name: layout.name, ...raw(event) }, ...at };
  }
  // Seconds since the epoch; also given as a date so the alert says when the upgrade, the grant or the removal becomes possible.
  if (layout.reason === 'UPGRADE_PROPOSED' || layout.reason === 'KEY_WRITER_PROPOSED' || layout.reason === 'REVOKER_REMOVAL_PROPOSED') {
    const readyAt = BigInt(detail.ready_at as string);
    if (readyAt <= 8_640_000_000_000n) detail.ready_at_utc = new Date(Number(readyAt) * 1000).toISOString();
  }
  if (layout.reason === 'WHITELIST_ADDED' || layout.reason === 'WHITELIST_REMOVED') {
    // The event carries hashes only. The issuer is one of two known strings; the audience can be
    // named only when the operator told the watcher which audiences to expect.
    detail.issuer = ISSUERS.find((issuer) => slot(issuer.iss) === detail.iss_hash)?.iss ?? 'UNKNOWN_ISSUER';
    const known = knownAudiences.find((k) => k.iss === detail.issuer && slot(k.aud) === detail.aud_hash);
    detail.audience_known = Boolean(known);
    if (known) detail.audience = known.aud;
  }
  return { source: 'governance', reason: layout.reason, detail, ...at };
}

export type EventsProvider = {
  getEvents(filter: {
    address: string;
    from_block: { block_number: number };
    to_block: 'latest' | { block_number: number };
    keys: string[][];
    chunk_size: number;
    continuation_token?: string;
  }): Promise<{ events: RawEvent[]; continuation_token?: string }>;
};

/** Every raw event of the registry from `fromBlock`, oldest first. No key filter, so key, governance and unknown events are all fetched in one scan. */
export async function fetchRegistryEvents(provider: EventsProvider, address: string, fromBlock: number, toBlock: 'latest' | number = 'latest'): Promise<RawEvent[]> {
  const out: RawEvent[] = [];
  let continuation_token: string | undefined;
  do {
    const chunk = await provider.getEvents({
      address,
      from_block: { block_number: fromBlock },
      to_block: toBlock === 'latest' ? 'latest' : { block_number: toBlock },
      keys: [],
      chunk_size: 1000,
      continuation_token,
    });
    out.push(...chunk.events);
    continuation_token = chunk.continuation_token;
  } while (continuation_token);
  return out;
}

/** Every event of the registry from `fromBlock` other than `KeySet` and `KeyRemoved`, oldest first. No key filter, so unknown events are included. */
export async function governanceEvents(provider: EventsProvider, address: string, fromBlock: number, toBlock: 'latest' | number = 'latest', knownAudiences: KnownAudience[] = []): Promise<GovernanceAlert[]> {
  const rawEvents = await fetchRegistryEvents(provider, address, fromBlock, toBlock);
  const out: GovernanceAlert[] = [];
  for (const event of rawEvents) {
    const parsed = parseGovernanceEvent(event, knownAudiences);
    if (parsed) out.push(parsed);
  }
  return out;
}

export type ClassHashProvider = { getClassHashAt(address: string, blockIdentifier?: number): Promise<string> };

/**
 * Reads the registry's class hash (`starknet_getClassHashAt`, as of `toBlock` when given) and
 * compares it with `configured` (`<CHAIN>_REGISTRY_CLASS_HASH`), else with `remembered` (the hash
 * an earlier pass observed). With neither there is nothing to compare and no alert. A read that
 * fails or returns something that is not a felt throws, so it is never reported as unchanged.
 */
export async function checkClassHash(provider: ClassHashProvider, address: string, expected: { configured?: string; remembered?: string }, toBlock?: number): Promise<{ observed: string; alert?: GovernanceAlert }> {
  const read = await (toBlock === undefined ? provider.getClassHashAt(address) : provider.getClassHashAt(address, toBlock));
  if (typeof read !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(read)) throw new Error('WATCHER_CLASS_HASH_UNREADABLE');
  const observed = felt(read);
  const want = expected.configured ?? expected.remembered;
  if (want === undefined || felt(want) === observed) return { observed };
  return {
    observed,
    alert: {
      source: 'governance', reason: 'CLASS_HASH_MISMATCH', inEffect: true,
      detail: { class_hash: observed, expected_class_hash: felt(want), expected_from: expected.configured !== undefined ? 'configuration' : 'first_observed' },
    },
  };
}

/** Separates one governance alert from another for deduplication in the continuous watcher. */
export function governanceAlertIdentity(alert: GovernanceAlert): string {
  return JSON.stringify(['governance', alert.reason, alert.transactionHash ?? null, alert.blockNumber ?? null, alert.detail]);
}
