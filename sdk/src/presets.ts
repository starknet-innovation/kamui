// Reviewed session presets. A preset is a JSON file in the repository's `presets/` folder that
// names, for one app, the contracts and functions a session may call on each network, with
// names a person can read, and which of those calls the app's sponsor pays for. The keychain
// ships with the folder and shows a reviewed scope by its names; the backend's `/sponsor`
// refuses to pay for a call the app's preset does not mark as sponsored.
//
// The user still approves every session. A preset changes what the approval screen can say
// and what is sponsored, not whether approval happens.
import { hash } from 'starknet';
import { isLoopbackHost, sessionProblems, type WireSession } from './keychain.js';
import type { ScopedCall } from './sessions.js';
import { sameFelt, shortStringText } from './utils.js';

export type PresetMethod = {
  entrypoint: string;
  /** Shown instead of the entry point, with the entry point still visible. */
  name: string;
  description?: string;
  /** The app's sponsor pays for this call. Default false. */
  sponsored?: boolean;
};

export type PresetContract = {
  address: string;
  name: string;
  description?: string;
  methods: PresetMethod[];
};

/** The scope for one network. Amounts are hex strings, as on the wire. */
export type PresetChain = {
  contracts: PresetContract[];
  limits?: WireSession['limits'];
};

export type Preset = {
  /** Equals the file name without `.json`. What an app names in its connect request. */
  id: string;
  /** The app's display name. */
  name: string;
  description?: string;
  /** Bare origins. The preset applies to a request from these origins and no other. */
  origins: string[];
  /** By network name: `SN_MAIN`, `SN_SEPOLIA`. */
  chains: Partial<Record<PresetChainName, PresetChain>>;
};

export type PresetChainName = 'SN_MAIN' | 'SN_SEPOLIA';
export const PRESET_CHAIN_NAMES: readonly PresetChainName[] = ['SN_MAIN', 'SN_SEPOLIA'];

/** Presets by id. */
export type PresetRegistry = Record<string, Preset>;

export const PRESET_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ENTRYPOINT = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const HEX = /^0x[0-9a-fA-F]{1,64}$/;
export const MAX_PRESET_NAME = 60;
export const MAX_PRESET_DESCRIPTION = 200;
export const MAX_PRESET_ORIGINS = 8;

/** The network name a chain id spells, or null for a chain presets do not cover. */
export function presetChainName(chainId: string): PresetChainName | null {
  let name: string;
  try {
    name = shortStringText(chainId);
  } catch {
    return null;
  }
  return (PRESET_CHAIN_NAMES as readonly string[]).includes(name) ? (name as PresetChainName) : null;
}

/** Whether `origin` is a bare origin a preset may list: https, or http on a loopback host. */
export function isPresetOrigin(origin: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.origin !== origin || url.origin === 'null') return false;
  return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname));
}

const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= max;

/**
 * What is wrong with a preset, as a list of readable reasons. Empty when it may be used. `id`
 * is the file name the preset must match. The scope of every network must pass the same rules
 * the keychain applies to a request (blocked entry points, spending limits for token calls,
 * at most the account's number of scope entries).
 */
export function presetProblems(value: unknown, id?: string): string[] {
  const problems: string[] = [];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return ['a preset must be an object'];
  const preset = value as Record<string, unknown>;

  if (!text(preset.id, 40) || !PRESET_ID.test(preset.id)) problems.push('id must be 1 to 40 lower-case letters, digits and hyphens');
  else if (id !== undefined && preset.id !== id) problems.push(`id "${preset.id}" does not match the file name "${id}"`);
  if (!text(preset.name, MAX_PRESET_NAME)) problems.push(`name must be text of at most ${MAX_PRESET_NAME} characters`);
  if (preset.description !== undefined && !text(preset.description, MAX_PRESET_DESCRIPTION)) problems.push(`description must be text of at most ${MAX_PRESET_DESCRIPTION} characters`);

  if (!Array.isArray(preset.origins) || preset.origins.length === 0 || preset.origins.length > MAX_PRESET_ORIGINS) {
    problems.push(`origins must list 1 to ${MAX_PRESET_ORIGINS} origins`);
  } else {
    for (const origin of preset.origins) {
      if (typeof origin !== 'string' || !isPresetOrigin(origin)) problems.push(`origin ${JSON.stringify(origin)} is not a bare https origin or a loopback http origin`);
    }
    if (new Set(preset.origins).size !== preset.origins.length) problems.push('an origin is listed twice');
  }

  if (typeof preset.chains !== 'object' || preset.chains === null || Array.isArray(preset.chains) || Object.keys(preset.chains).length === 0) {
    problems.push('chains must name at least one network');
    return problems;
  }
  for (const [chain, scope] of Object.entries(preset.chains as Record<string, unknown>)) {
    if (!(PRESET_CHAIN_NAMES as readonly string[]).includes(chain)) {
      problems.push(`unknown network "${chain}" (one of ${PRESET_CHAIN_NAMES.join(', ')})`);
      continue;
    }
    for (const problem of chainProblems(scope)) problems.push(`${chain}: ${problem}`);
  }
  return problems;
}

function chainProblems(value: unknown): string[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return ['the network entry must be an object'];
  const scope = value as Record<string, unknown>;
  if (!Array.isArray(scope.contracts) || scope.contracts.length === 0) return ['contracts must list at least one contract'];
  const addresses: string[] = [];
  const problems: string[] = [];
  // for...of, not flatMap: a hole in a sparse array is visited as undefined and refused.
  for (const contract of scope.contracts as unknown[]) problems.push(...contractProblems(contract, addresses));
  problems.push(...limitsProblems(scope.limits));
  if (problems.length) return problems;

  // The same rules the keychain applies to a request. The account and the key are placeholders:
  // what is checked here is the scope and its spending limits.
  const { calls, limits } = presetScope(scope as unknown as PresetChain);
  const session: WireSession = { publicKey: '0x1', validUntil: 2, maxCalls: 1, maxFeePerTx: '0x0', calls, limits };
  return sessionProblems('0x1', session, 1);
}

/** Problems with one contract entry. `addresses` collects the valid addresses seen so far. */
function contractProblems(value: unknown, addresses: string[]): string[] {
  if (typeof value !== 'object' || value === null) return ['a contract entry is not an object'];
  const contract = value as Record<string, unknown>;
  const problems: string[] = [];
  const where = typeof contract.address === 'string' ? contract.address : '(no address)';
  if (!HEX.test(where)) problems.push(`contract ${where}: address must be a hex felt`);
  else if (addresses.some((other) => sameFelt(other, where))) problems.push(`contract ${where}: listed twice`);
  else addresses.push(where);
  if (!text(contract.name, MAX_PRESET_NAME)) problems.push(`contract ${where}: name must be text of at most ${MAX_PRESET_NAME} characters`);
  if (contract.description !== undefined && !text(contract.description, MAX_PRESET_DESCRIPTION)) problems.push(`contract ${where}: description too long`);
  if (!Array.isArray(contract.methods) || contract.methods.length === 0) {
    problems.push(`contract ${where}: methods must list at least one function`);
    return problems;
  }
  const entrypoints = new Set<string>();
  for (const method of contract.methods as unknown[]) problems.push(...methodProblems(method, where, entrypoints));
  return problems;
}

/** Problems with one method of the contract at `where`. `entrypoints` collects those seen so far. */
function methodProblems(value: unknown, where: string, entrypoints: Set<string>): string[] {
  if (typeof value !== 'object' || value === null) return [`contract ${where}: a method entry is not an object`];
  const method = value as Record<string, unknown>;
  const problems: string[] = [];
  const entrypoint = typeof method.entrypoint === 'string' ? method.entrypoint : '(no entrypoint)';
  if (!ENTRYPOINT.test(entrypoint)) problems.push(`contract ${where}: bad entrypoint ${JSON.stringify(method.entrypoint)}`);
  else if (entrypoints.has(entrypoint)) problems.push(`contract ${where}: ${entrypoint} is listed twice`);
  entrypoints.add(entrypoint);
  if (!text(method.name, MAX_PRESET_NAME)) problems.push(`contract ${where}, ${entrypoint}: name must be text of at most ${MAX_PRESET_NAME} characters`);
  if (method.description !== undefined && !text(method.description, MAX_PRESET_DESCRIPTION)) problems.push(`contract ${where}, ${entrypoint}: description too long`);
  if (method.sponsored !== undefined && typeof method.sponsored !== 'boolean') problems.push(`contract ${where}, ${entrypoint}: sponsored must be true or false`);
  return problems;
}

/** Problems with a network entry's optional spending limits. */
function limitsProblems(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return ['limits must be a list'];
  const problems: string[] = [];
  // for...of, not filter: a hole in a sparse array is visited as undefined and refused.
  for (const limit of value as unknown[]) {
    if (!isSpendingLimit(limit)) problems.push('a spending limit needs token, maxPerCall and maxPerWindow as hex strings and windowSeconds as a positive integer');
  }
  return problems;
}

function isSpendingLimit(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const limit = value as Record<string, unknown>;
  return HEX.test(String(limit.token)) && HEX.test(String(limit.maxPerCall)) && HEX.test(String(limit.maxPerWindow)) &&
    typeof limit.windowSeconds === 'number' && Number.isInteger(limit.windowSeconds) && limit.windowSeconds > 0;
}

/** Reads a preset, throwing with the first problem. */
export function parsePreset(value: unknown, id?: string): Preset {
  const problems = presetProblems(value, id);
  if (problems.length) throw new Error(`preset${id ? ` ${id}` : ''}: ${problems[0]}`);
  const raw = value as Preset;
  return {
    id: raw.id,
    name: raw.name,
    ...(raw.description !== undefined ? { description: raw.description } : {}),
    origins: [...raw.origins],
    chains: Object.fromEntries(
      Object.entries(raw.chains).map(([chain, scope]) => [
        chain,
        {
          contracts: scope!.contracts.map((contract) => ({
            address: contract.address,
            name: contract.name,
            ...(contract.description !== undefined ? { description: contract.description } : {}),
            methods: contract.methods.map((method) => ({
              entrypoint: method.entrypoint,
              name: method.name,
              ...(method.description !== undefined ? { description: method.description } : {}),
              sponsored: method.sponsored === true,
            })),
          })),
          limits: (scope!.limits ?? []).map((limit) => ({ token: limit.token, maxPerCall: limit.maxPerCall, maxPerWindow: limit.maxPerWindow, windowSeconds: limit.windowSeconds })),
        },
      ]),
    ),
  };
}

/**
 * Reads a whole folder of presets: `files` maps each file name without `.json` to its parsed
 * JSON. Throws on the first bad file, and when two presets claim the same origin on the same
 * network, which would leave the account page unable to say which one a session followed.
 */
export function loadPresetRegistry(files: Record<string, unknown>): PresetRegistry {
  const registry: PresetRegistry = {};
  const claimed = new Map<string, string>();
  for (const id of Object.keys(files).sort()) {
    const preset = parsePreset(files[id], id);
    for (const chain of Object.keys(preset.chains)) {
      for (const origin of preset.origins) {
        const key = `${chain} ${origin}`;
        const other = claimed.get(key);
        if (other) throw new Error(`preset ${id}: ${origin} on ${chain} already belongs to preset ${other}`);
        claimed.set(key, id);
      }
    }
    registry[id] = preset;
  }
  return registry;
}

/** The session scope a network entry stands for. */
export function presetScope(chain: PresetChain): { calls: ScopedCall[]; limits: WireSession['limits'] } {
  return {
    calls: chain.contracts.flatMap((contract) => contract.methods.map((method) => ({ to: contract.address, entrypoint: method.entrypoint }))),
    limits: (chain.limits ?? []).map((limit) => ({ ...limit })),
  };
}

export type PresetResolution =
  /** No preset has this id. */
  | { status: 'unknown' }
  /** The preset exists but does not list the requesting origin. */
  | { status: 'origin'; preset: Preset }
  /** The preset applies to the origin but has no scope for this network: the request's own scope is used. */
  | { status: 'chain'; preset: Preset }
  /** The preset applies: its scope replaces the request's unless the app overrides it. */
  | { status: 'ok'; preset: Preset; chain: PresetChain; chainName: PresetChainName };

/** What a preset named by a request from `origin` on `chainId` means for the keychain. */
export function resolvePreset(registry: PresetRegistry, id: string, origin: string, chainId: string): PresetResolution {
  const preset = registry[id];
  if (!preset) return { status: 'unknown' };
  if (!preset.origins.includes(origin)) return { status: 'origin', preset };
  const chainName = presetChainName(chainId);
  const chain = chainName ? preset.chains[chainName] : undefined;
  if (!chainName || !chain) return { status: 'chain', preset };
  return { status: 'ok', preset, chain, chainName };
}

/** The preset that covers `origin` on `chainId`, if one does. For sessions recorded by origin. */
export function presetForOrigin(registry: PresetRegistry, origin: string, chainId: string): { preset: Preset; chain: PresetChain } | null {
  const chainName = presetChainName(chainId);
  if (!chainName) return null;
  for (const preset of Object.values(registry)) {
    const chain = preset.chains[chainName];
    if (chain && preset.origins.includes(origin)) return { preset, chain };
  }
  return null;
}

/** The preset's names for one scope entry, or null when the preset does not list it. */
export function describeScopedCall(chain: PresetChain, call: ScopedCall): { contract: PresetContract; method: PresetMethod } | null {
  const contract = chain.contracts.find((candidate) => sameFelt(candidate.address, call.to));
  const method = contract?.methods.find((candidate) => candidate.entrypoint === call.entrypoint);
  return contract && method ? { contract, method } : null;
}

/**
 * Whether a call to `to` with `selector` is one the preset marks as sponsored on `chainId`.
 * The backend keeps a copy of this check (services/backend/src/services/sponsor/presets.ts).
 */
export function isSponsoredCall(preset: Preset, chainId: string, to: string, selector: string): boolean {
  const chainName = presetChainName(chainId);
  const chain = chainName ? preset.chains[chainName] : undefined;
  if (!chain) return false;
  const contract = chain.contracts.find((candidate) => sameFelt(candidate.address, to));
  return contract?.methods.some((method) => method.sponsored === true && sameFelt(hash.getSelectorFromName(method.entrypoint), selector)) ?? false;
}
