// The account classes this keychain serves: the one it creates accounts with (the current
// class) and the ones it still signs in to but no longer creates (legacy classes). Ask about
// the class an account runs now; its class at birth only gives its address. An account of a class
// that cannot be upgraded moves to the current one through a new account: src/migration.ts. See
// docs/guide/account-classes.md.
import { STRK_ADDRESS } from '../../sdk/src';
import { isContractNotFound, sameFelt } from '../../sdk/src/utils';
import { config, provider } from './context';

export type ServedClass = {
  classHash: string;
  /** The JWK registry and the executor a Google or Apple sign-in to an account of this class proves against; empty when it cannot prove here. */
  jwkRegistry: string;
  proverExecutor: string;
  legacy: boolean;
};

/** Every served class, the current one first. */
export function servedClasses(): ServedClass[] {
  return [
    {
      classHash: config.classHash,
      jwkRegistry: config.jwkRegistry,
      proverExecutor: config.proverExecutor,
      legacy: false,
    },
    ...(config.legacyClasses ?? [])
      .filter((served) => !sameFelt(served.classHash, config.classHash))
      .map((served) => ({ ...served, legacy: true })),
  ];
}

export const servedClass = (classHash: string): ServedClass | undefined =>
  servedClasses().find((served) => sameFelt(served.classHash, classHash));
export const isKnownClass = (classHash: string): boolean => servedClass(classHash) !== undefined;
export const isLegacyClass = (classHash: string): boolean => servedClass(classHash)?.legacy === true;

/** The class `account` runs now, or `atBirth` when nothing is deployed there yet. */
export async function classNow(account: string, atBirth: string): Promise<string> {
  try {
    return await provider.getClassHashAt(account);
  } catch (error) {
    if (isContractNotFound(error)) return atBirth;
    throw error;
  }
}

/** Whether a Google or Apple sign-in to an account of this class can be proved on this site. */
export const provesHere = (served: ServedClass): boolean =>
  [served.proverExecutor, served.jwkRegistry].every((value) => /^0x[0-9a-f]+$/i.test(value) && BigInt(value) !== 0n);

/** The tokens "Move to your new account" moves, as the server lists them. */
export const sweepTokenList = (): string[] => config.sweepTokens ?? [STRK_ADDRESS];
