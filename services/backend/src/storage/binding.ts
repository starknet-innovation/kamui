// The `chainId:classHash` binding a recovery store is opened with.
import { sameClass } from '@kamui/shared/account-classes';

/**
 * Whether two `chainId:classHash` bindings name the same chain and class. Equal strings always
 * do. Beyond that, the class part is compared as a felt (`sameClass`), like class hashes
 * everywhere else: a legacy hash written with other zero padding or letter case must still be
 * recognised. A binding whose class part is not a felt matches only itself.
 */
export function sameBinding(a: string, b: string): boolean {
  if (a === b) return true;
  const [chainA, classA, ...restA] = a.split(':');
  const [chainB, classB, ...restB] = b.split(':');
  if (restA.length || restB.length || !chainA || !classA || !chainB || !classB) return false;
  return chainA === chainB && sameClass(classA, classB);
}
