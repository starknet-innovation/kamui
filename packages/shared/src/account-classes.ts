// The KamuiAccount classes a deployment serves. New accounts deploy with the current class;
// accounts deployed with a legacy class keep signing in and managing themselves, and can move
// their funds to the current class's address (docs/guide/account-classes.md).
//
// An account has two classes. Its class at birth is the one it was deployed with: the address
// commits to it, for ever. Its class now is the one the chain reports. They are the same for an
// account that was never upgraded, and always for one of the first classes, which cannot be.
// Derive an address with the class at birth; decide what an account can do, which registry it
// trusts and whether it is legacy with the class now.
//
// Shared by keychain and services/backend via @kamui/shared/account-classes. The current class
// is KAMUI_ACCOUNT_CLASS_HASH or <CHAIN>_KAMUI_ACCOUNT_CLASS_HASH (the generic name wins, as
// before); the legacy classes are KAMUI_LEGACY_ACCOUNT_CLASS_HASHES or
// <CHAIN>_KAMUI_LEGACY_ACCOUNT_CLASS_HASHES, comma separated. An explicit empty generic value
// means no legacy class, whatever deployments.env says for the chain.

export type AccountClasses = {
  /** The class new accounts deploy with. */
  current: string;
  /** Classes of accounts this deployment still serves, but never deploys. */
  legacy: string[];
  /** Current first, then legacy. Every class check accepts any of these. */
  known: string[];
};

const FELT = /^0x[0-9a-fA-F]{1,64}$/;

/** Whether two class hashes name the same class, whatever their zero padding or letter case. */
export function sameClass(a: string | undefined, b: string | undefined): boolean {
  return !!a && !!b && FELT.test(a) && FELT.test(b) && BigInt(a) === BigInt(b);
}

/** Whether `classHash` is one of the classes this deployment serves. */
export function isKnownClass(classHash: string | undefined, known: readonly string[]): boolean {
  return known.some((candidate) => sameClass(candidate, classHash));
}

/** Whether `classHash` is a legacy class: served, not deployed. */
export function isLegacyClass(classHash: string | undefined, classes: Pick<AccountClasses, 'legacy'>): boolean {
  return isKnownClass(classHash, classes.legacy);
}

/** The comma separated class hashes in a setting, checked and deduplicated. Unset or blank is none. */
export function parseClassList(text: string | undefined, name: string): string[] {
  const out: string[] = [];
  for (const raw of (text ?? '').split(',')) {
    const value = raw.trim();
    if (!value) continue;
    if (!FELT.test(value)) throw new Error(`${name} holds a value that is not a class hash`);
    if (!isKnownClass(value, out)) out.push(value);
  }
  return out;
}

/** The legacy classes configured for `chain`: the generic setting when present, else the chain's. */
export function legacyAccountClassHashes(chain: string, vars: Record<string, string | undefined>): string[] {
  const generic = 'KAMUI_LEGACY_ACCOUNT_CLASS_HASHES';
  const name = vars[generic] !== undefined ? generic : `${chain}_${generic}`;
  return parseClassList(vars[name], name);
}

/**
 * The classes configured for `chain`. Throws when no current class is set, as the single-class
 * reader always did. The current class is never also legacy: a stale legacy entry naming it
 * (a declare script run twice) is dropped.
 */
export function accountClasses(chain: string, vars: Record<string, string | undefined>): AccountClasses {
  const current = vars.KAMUI_ACCOUNT_CLASS_HASH || vars[`${chain}_KAMUI_ACCOUNT_CLASS_HASH`];
  if (!current) throw new Error(`KAMUI_ACCOUNT_CLASS_HASH is not set, nor ${chain}_KAMUI_ACCOUNT_CLASS_HASH`);
  const legacy = legacyAccountClassHashes(chain, vars).filter((classHash) => !sameClass(classHash, current));
  return { current, legacy, known: [current, ...legacy] };
}

/** The known classes as a legacy list setting: comma separated, in order. */
export function formatClassList(classes: readonly string[]): string {
  return classes.join(',');
}

// Moving funds to the new account ("Move to your new account" in the keychain). The sweep is one
// owner-signed outside execution from the legacy account: `transfer(newAddress, balance)` per
// token, paid through `/wallet/sponsor`. Only tokens listed here are paid for: STRK and ETH,
// which share their addresses on Starknet mainnet and Sepolia, plus an operator list in
// SWEEP_TOKENS or <CHAIN>_SWEEP_TOKENS (comma separated contract addresses).

/** STRK, the fee token, at the same address on mainnet and Sepolia. */
export const STRK_TOKEN = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
/** ETH (the bridged ERC20), at the same address on mainnet and Sepolia. */
export const ETH_TOKEN = '0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7';

/** The tokens a sweep may move on `chain`: STRK, ETH and the operator's list, deduplicated. */
export function sweepTokens(chain: string, vars: Record<string, string | undefined>): string[] {
  const generic = 'SWEEP_TOKENS';
  const name = vars[generic] !== undefined ? generic : `${chain}_${generic}`;
  const out = [STRK_TOKEN, ETH_TOKEN];
  for (const token of parseClassList(vars[name], name)) if (!isKnownClass(token, out)) out.push(token);
  return out;
}

/**
 * The classes the API pays to upgrade accounts to: KAMUI_UPGRADE_CLASS_HASHES or
 * <CHAIN>_KAMUI_UPGRADE_CLASS_HASHES, comma separated. None, the default, leaves only cancellations paid for.
 * Each must be a class the deployment serves: it would refuse the account after the upgrade.
 */
export function upgradeTargets(
  chain: string,
  vars: Record<string, string | undefined>,
  classes: Pick<AccountClasses, 'known'>,
): string[] {
  const generic = 'KAMUI_UPGRADE_CLASS_HASHES';
  const name = vars[generic] !== undefined ? generic : `${chain}_${generic}`;
  const targets = parseClassList(vars[name], name);
  if (!targets.every((target) => isKnownClass(target, classes.known))) throw new Error('UPGRADE_CLASS_NOT_SERVED');
  return targets;
}
