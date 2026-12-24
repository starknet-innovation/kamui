// Guardians, from the account page: who can recover the account together, the threshold, the
// proposals in flight and the recovery in flight. Guardians never sign transactions; a change to
// the set is a 48-hour proposal (24 to remove, unless it is the last one) and a recovery is a 7-day delay any owner cancels.
// The device signed in here sends every change through wallet sponsorship.
import {
  GUARDIAN_ADD_TIMELOCK_SECONDS,
  GUARDIAN_RECOVERY_DELAY_SECONDS,
  KamuiReader,
  MAX_GUARDIANS,
  OWNER_KINDS,
  evmOwnerSigner,
  executeAddGuardianCall,
  executeGuardianThresholdCall,
  executeRemoveGuardianCall,
  ownerKindName,
  proposeAddGuardianCall,
  proposeGuardianThresholdCall,
  proposeRemoveGuardianCall,
  readStarkPublicKey,
  walletOwnerSigner,
  type GuardianRecord,
  type PendingGuardianRecovery,
  type PendingOp,
} from '../../sdk/src';
import { hash, type Call, type TypedData } from 'starknet';
import { shortStringFelt } from '../../sdk/src/utils';
import { provider } from './context';
import { sameFelt } from './ui';
import { ethereumProvider, starknetWallets, type InjectedStarknetWallet } from './wallets';

export type GuardianState = {
  guardians: GuardianRecord[];
  threshold: number;
  recovery: PendingGuardianRecovery;
  /** Proposals in flight for this page's actions, with whether their timelock has passed. */
  pending: { kind: 'add' | 'remove' | 'threshold'; label: string; opId: string; op: PendingOp; readyAt: number; ready: boolean; /** The proposed threshold, for that kind. */ threshold?: number; /** The guardian who goes, for a removal. */ guardianId?: number; /** The threshold must be lowered to this first. */ needsThreshold?: number; execute: Call }[];
};

const now = () => Math.floor(Date.now() / 1000);

/** The summed weight of the guardians: the most the threshold can be. */
export const totalWeight = (guardians: GuardianRecord[]) => guardians.reduce((sum, g) => sum + g.weight, 0);

/**
 * Whether every guardian has weight 1, as every guardian this page adds does. Only then is the
 * threshold (a summed weight on chain) the number of guardians who must approve.
 */
export const everyWeightOne = (guardians: GuardianRecord[]) => guardians.every((g) => g.weight === 1);

/**
 * The threshold must stay within reach: the account refuses a removal that would leave less weight
 * than it. Returns what it must be lowered to before `g` can go, or undefined when it can go now.
 * The last guardian can always go, and takes the threshold along.
 */
export function thresholdBeforeRemoval(guardians: GuardianRecord[], threshold: number, g: GuardianRecord): number | undefined {
  const left = totalWeight(guardians) - g.weight;
  return guardians.length > 1 && threshold > left ? left : undefined;
}

/**
 * Everything the Guardians section shows, in four reads plus the live proposals for the obvious
 * changes. Each proposal is found through the account's own pointer to the live op for that
 * change (`liveOpFor`), so it is found whatever the account's proposal count has reached.
 */
export async function readGuardians(reader: KamuiReader, account: string, candidates: { kind: string; pubkey: string[]; label: string }[]): Promise<GuardianState> {
  const [guardians, threshold, recovery] = await Promise.all([reader.guardians(), reader.guardianThreshold(), reader.pendingGuardianRecovery()]);
  const pending: GuardianState['pending'] = [];
  for (const c of candidates) {
    const found = await reader.liveGuardianOp({ add: { kind: c.kind, pubkey: c.pubkey, weight: 1 } });
    if (found) pending.push({ kind: 'add', label: c.label, ...found, readyAt: found.op.validAfter, ready: found.op.validAfter <= now(), execute: executeAddGuardianCall(account, found.opId, c.kind, c.pubkey, 1) });
  }
  for (const g of guardians) {
    const found = await reader.liveGuardianOp({ remove: { guardianId: g.id, kind: g.kind, pubkey: g.pubkey } });
    if (!found) continue;
    // The last guardian leaves 48 hours after the proposal, also when it became the last one since.
    const readyAt = guardians.length === 1 ? Math.max(found.op.validAfter, found.op.proposedAt + GUARDIAN_ADD_TIMELOCK_SECONDS) : found.op.validAfter;
    pending.push({ kind: 'remove', label: `${ownerKindName(g.kind)} (guardian ${g.id + 1})`, ...found, readyAt, ready: readyAt <= now(), guardianId: g.id, needsThreshold: thresholdBeforeRemoval(guardians, threshold, g), execute: executeRemoveGuardianCall(account, found.opId, g.id) });
  }
  // The thresholds this page proposes: 1 to the number of guardians. On chain the threshold is a
  // summed weight; with every guardian at weight 1 that is the number who must approve. A removal
  // can also propose the weight left without that guardian (`thresholdBeforeRemoval`).
  const total = totalWeight(guardians);
  const counted = everyWeightOne(guardians);
  const proposable = new Set([1, ...guardians.map((_, i) => i + 1), ...guardians.map((g) => total - g.weight).filter((left) => left > 0)]);
  for (const t of [...proposable].sort((a, b) => a - b)) {
    const found = await reader.liveGuardianOp({ threshold: t });
    const label = counted ? `${t} of ${guardians.length} to recover` : `a total weight of ${t} of ${total} to recover`;
    if (found) pending.push({ kind: 'threshold', label, ...found, readyAt: found.op.validAfter, ready: found.op.validAfter <= now(), threshold: t, execute: executeGuardianThresholdCall(account, found.opId, t) });
  }
  return { guardians, threshold, recovery, pending };
}

/**
 * What a wallet signs before it is proposed as a guardian: a hash no transaction, ownership
 * acceptance or recovery can have, bound to the account it would guard.
 */
export const guardianProbeHash = (account: string) => hash.computePoseidonHashOnElements([shortStringFelt('kamui-guardian-probe'), account]);

/**
 * A wallet extension as a guardian candidate: its kind and key, read from its account, and a
 * probe signature that shows it can approve a recovery. At recovery its approval goes through
 * `walletOwnerSigner`, which accepts exactly one Stark signature from that key; a wallet that signs
 * with several (a guardian such as Argent Shield, a hardware signer) would be a guardian whose
 * approval is always refused, so it is refused here, with the same check, before it is proposed.
 */
export async function starknetWalletGuardian(wallet: InjectedStarknetWallet, chainId: string, account: string): Promise<{ kind: string; pubkey: string[]; label: string }> {
  const [address] = (await wallet.request({ type: 'wallet_requestAccounts' })) as string[];
  if (!address) throw new Error(`${wallet.name} gave no account.`);
  if (!sameFelt((await wallet.request({ type: 'wallet_requestChainId' })) as string, chainId)) throw new Error(`${wallet.name} is on another network.`);
  const starkPublicKey = await readStarkPublicKey(provider, address);
  if (!starkPublicKey) throw new Error(`${wallet.name}'s account does not expose a single signing key, so it cannot be a guardian.`);
  const signer = walletOwnerSigner({
    account,
    chainId,
    starkPublicKey,
    walletAddress: address,
    signTypedData: (data: TypedData) => wallet.request({ type: 'wallet_signTypedData', params: data }) as Promise<string[]>,
    selectedAddress: async () => ((await wallet.request({ type: 'wallet_requestAccounts' })) as string[])[0]!,
  });
  try {
    await signer.sign(guardianProbeHash(account));
  } catch (error) {
    const message = (error as Error).message ?? '';
    if (/not supported|does not verify|out of range/.test(message)) {
      throw new Error(`${wallet.name} did not sign with its account's one signing key, so it could not approve a recovery and cannot be a guardian. A wallet with a guardian (such as Argent Shield), a hardware signer or several signers is not supported.`);
    }
    throw error;
  }
  return { kind: OWNER_KINDS.STARK_SNIP12, pubkey: [starkPublicKey, address], label: `${wallet.name} (Starknet wallet)` };
}

/**
 * An Ethereum wallet as a guardian candidate. Its public key is only known from a signature, so
 * it signs a fixed statement once (`personal_sign` of a hash of the account address); the
 * signature is not sent anywhere, only the recovered key is used.
 */
export async function ethereumWalletGuardian(account: string): Promise<{ kind: string; pubkey: string[]; label: string } | null> {
  const ethereum = ethereumProvider();
  if (!ethereum) return null;
  const [address] = (await ethereum.request({ method: 'eth_requestAccounts' })) as string[];
  if (!address) throw new Error('The Ethereum wallet gave no account.');
  const signer = evmOwnerSigner({ provider: ethereum, address });
  await signer.sign(account);
  return { kind: OWNER_KINDS.EIP191_SECP256K1, pubkey: signer.pubkey, label: 'Ethereum wallet' };
}

export const guardianCalls = {
  proposeAdd: (account: string, c: { kind: string; pubkey: string[] }) => proposeAddGuardianCall(account, c.kind, c.pubkey, 1),
  proposeRemove: (account: string, id: number) => proposeRemoveGuardianCall(account, id),
  proposeThreshold: (account: string, t: number) => proposeGuardianThresholdCall(account, t),
};

export const RECOVERY_DAYS = GUARDIAN_RECOVERY_DELAY_SECONDS / 86_400;
export { MAX_GUARDIANS, starknetWallets };
