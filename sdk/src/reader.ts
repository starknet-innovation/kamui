// Read-only view of a Kamui account.
import { hash, uint256, type BigNumberish, type ProviderInterface } from 'starknet';
import { MAX_OWNERS } from './constants.js';
import { MAX_GUARDIANS, guardianOpPayload, type GuardianRecord, type PendingGuardianRecovery } from './guardians.js';
import { ownerCommitment, ownerKey } from './signers.js';
import { isContractNotFound, sameFelt, shortStringText, toHex } from './utils.js';

/**
 * A timelocked proposal as `get_pending_op` returns it. `kind` is empty for an unknown id.
 * `generation` is the owner set generation it was made under: it can only execute while the
 * account's generation (`KamuiReader.pendingGeneration`) is the same.
 */
export type PendingOp = { kind: string; payload: string; proposedAt: number; validAfter: number; expiresAt: number; executed: boolean; cancelled: boolean; generation: number };

// PendingOpsComponent's storage (contracts/src/pending_ops.cairo), embedded flat
// (`#[substorage(v0)]`), has no getter for the generation or the live pointers, so they are read
// as storage: a scalar lives at `sn_keccak(name)`, a `Map<felt252, _>` entry at
// `pedersen(sn_keccak(name), key)` reduced below 2^251 - 256.
const STORAGE_ADDRESS_BOUND = (1n << 251n) - 256n;
const PENDING_GENERATION_KEY = toHex(hash.starknetKeccak('Pending_generation'));
/** The storage address of `Pending_live[poseidon(kind, payload)]`, the id of the op last proposed for that change. */
export function pendingLiveStorageKey(kind: string, payload: string): string {
  const liveKey = hash.computePoseidonHashOnElements([toHex(kind), toHex(payload)]);
  return toHex(BigInt(hash.computePedersenHash(toHex(hash.starknetKeccak('Pending_live')), liveKey)) % STORAGE_ADDRESS_BOUND);
}

// GuardiansComponent's storage (contracts/src/guardians.cairo), read the same way.
const THRESHOLD_CHANGED_AT_KEY = toHex(hash.starknetKeccak('Guardians_threshold_changed_at'));
/** The storage address of `Guardians_removed_at[commitment]`, when that guardian was last removed. */
export function guardianRemovedAtStorageKey(commitment: string): string {
  return toHex(BigInt(hash.computePedersenHash(toHex(hash.starknetKeccak('Guardians_removed_at')), toHex(commitment))) % STORAGE_ADDRESS_BOUND);
}

/** An owner as the account stores it: its kind, its key as felts, and the slot it occupies. */
export type OwnerRecord = { slot: number; kind: string; pubkey: string[] };

/** The waiting period for logins (login-delay.ts). Times are Unix seconds. */
export type LoginDelay = {
  /** The period in force, in seconds. 0: a login adds its device at once. */
  delay: number;
  /** The one an owner asked for and when it takes effect, or null. */
  next: { delay: number; at: number } | null;
  /** Whether what waits in `pendingLogin` is a login, and not a recovery through another app. */
  pendingIsLogin: boolean;
};

export type SessionData = {
  validUntil: number;
  maxCalls: number;
  maxFeePerTx: bigint;
  scopeEntries: number;
  /** False when the session does not exist, was revoked, or died with an owner change. */
  exists: boolean;
};

export type SpendingPolicy = {
  maxPerCall: bigint;
  maxPerWindow: bigint;
  windowSeconds: number;
  spentInWindow: bigint;
  windowStart: number;
  /** False when the token has no policy, which means unrestricted. */
  exists: boolean;
};

/**
 * The felts an entry point answered, checked to hold at least `expected` of them. A shorter
 * answer (an account of another class, a node that truncated it) is an error naming the entry
 * point, instead of `BigInt(undefined)` failing somewhere below with no context.
 */
function fields(entrypoint: string, answer: readonly string[], expected: number): string[] {
  if (!Array.isArray(answer) || answer.length < expected) {
    throw new Error(`reader: unexpected answer from ${entrypoint}: ${Array.isArray(answer) ? answer.length : 'no'} felts, expected at least ${expected}`);
  }
  return answer;
}

export class KamuiReader {
  constructor(
    readonly provider: ProviderInterface,
    readonly address: string,
  ) {}

  private async call(entrypoint: string, calldata: string[] = [], blockHash?: string, expected = 0): Promise<string[]> {
    const answer = await this.provider.callContract({ contractAddress: this.address, entrypoint, calldata }, blockHash);
    return fields(entrypoint, answer, expected);
  }

  private async felt(entrypoint: string, calldata: string[] = [], blockHash?: string): Promise<string> {
    return (await this.call(entrypoint, calldata, blockHash, 1))[0]!;
  }

  private async storage(key: string): Promise<string> {
    // RpcProvider answers `{ value }`; other providers may answer the bare felt.
    const result = (await this.provider.getStorageAt(this.address, key)) as unknown as string | { value: string };
    return typeof result === 'string' ? result : result.value;
  }

  async isDeployed(): Promise<boolean> {
    try {
      await this.provider.getClassHashAt(this.address);
      return true;
    } catch (error) {
      if (isContractNotFound(error)) return false;
      throw error;
    }
  }

  /**
   * Whether the account's class has `get_owner_at`, which the keychain and the SDK need to sign
   * (owner slots). Classes from before owner slots lack it: the node answers ENTRYPOINT_NOT_FOUND
   * (code 21), matched by its typed code as in `isDeployed`. Any other failure is thrown.
   */
  async supportsOwnerSlots(): Promise<boolean> {
    return (await this.callIfPresent('get_owner_at', 0, ['0x0'])) !== null;
  }

  /** The answer of a view, or null when the account's class does not have it. */
  private async callIfPresent(entrypoint: string, expected: number, calldata: string[] = []): Promise<string[] | null> {
    try {
      return await this.call(entrypoint, calldata, undefined, expected);
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'isType' in error &&
          typeof error.isType === 'function' && error.isType('ENTRYPOINT_NOT_FOUND')) return null;
      throw error;
    }
  }

  /** Owner keys, oldest first. */
  async owners(): Promise<string[]> {
    const [, ...keys] = await this.call('get_owners', [], undefined, 1);
    return keys;
  }

  async isOwner(publicKey: string, blockHash?: string): Promise<boolean> {
    return BigInt(await this.felt('is_owner', [publicKey], blockHash)) === 1n;
  }

  /** The owner in `slot`, or null when the slot is empty. */
  async ownerAt(slot: number): Promise<OwnerRecord | null> {
    const [kind, length, ...rest] = await this.call('get_owner_at', [toHex(slot)], undefined, 2);
    if (BigInt(kind!) === 0n) return null;
    const count = Number(BigInt(length!));
    fields('get_owner_at', rest, count);
    return { slot, kind: toHex(kind!), pubkey: rest.slice(0, count).map((felt) => toHex(felt)) };
  }

  /** Every owner with its kind and key, by slot. */
  async ownersDetailed(): Promise<OwnerRecord[]> {
    const slots = await Promise.all(Array.from({ length: MAX_OWNERS }, (_, slot) => this.ownerAt(slot)));
    return slots.filter((owner): owner is OwnerRecord => owner !== null);
  }

  /** The slot `(kind, pubkey)` occupies, or null when it is not an owner. Read it fresh before signing an envelope. */
  async ownerSlot(kind: string, pubkey: readonly string[]): Promise<number | null> {
    const key = ownerKey(kind, pubkey);
    const owners = await this.ownersDetailed();
    const match = owners.find((owner) => sameFelt(owner.kind, kind) && sameFelt(ownerKey(owner.kind, owner.pubkey), key));
    return match ? match.slot : null;
  }

  /** A timelocked proposal by its id: `kind` is the op kind (`ADD_GUARDIAN`, ...), `payload` the hash of its arguments. Unknown ids read as zeros. */
  async pendingOp(opId: string): Promise<PendingOp> {
    const [kind, payload, proposedAt, validAfter, expiresAt, executed, cancelled, generation] = await this.call('get_pending_op', [toHex(opId)], undefined, 8);
    return {
      kind: BigInt(kind!) === 0n ? '' : shortStringText(kind!),
      payload: toHex(payload!),
      proposedAt: Number(BigInt(proposedAt!)),
      validAfter: Number(BigInt(validAfter!)),
      expiresAt: Number(BigInt(expiresAt!)),
      executed: BigInt(executed!) === 1n,
      cancelled: BigInt(cancelled!) === 1n,
      generation: Number(BigInt(generation!)),
    };
  }

  /** The owner set generation: bumped on every owner change, which kills every proposal made before it. */
  async pendingGeneration(): Promise<number> {
    return Number(BigInt(await this.storage(PENDING_GENERATION_KEY)));
  }

  /** Whether `op` could still execute, as the contract's `live_op_id` judges it: not executed, cancelled or expired, and from the current generation. */
  static isLive(op: PendingOp, opKind: string, generation: number, now = Math.floor(Date.now() / 1000)): boolean {
    return op.kind === opKind && !op.executed && !op.cancelled && op.expiresAt >= now && op.generation === generation;
  }

  /**
   * The live proposal for one change (`kind` is the op kind tag as a felt, `payload` its payload
   * hash, e.g. from `guardianOpPayload`), read from the account's own pointer to it, whatever the
   * proposal count was. Null when none is live.
   */
  async liveOpFor(kind: string, payload: string): Promise<{ opId: string; op: PendingOp } | null> {
    const opId = await this.storage(pendingLiveStorageKey(kind, payload));
    if (BigInt(opId) === 0n) return null;
    const [op, generation] = await Promise.all([this.pendingOp(opId), this.pendingGeneration()]);
    return KamuiReader.isLive(op, shortStringText(kind), generation) ? { opId: toHex(opId), op } : null;
  }

  /**
   * The live proposal for one guardian change. A proposal older than the last change of the
   * threshold, or than the last removal of that guardian, can no longer execute
   * ('Guardians: older than a change'), so it is not live. Earlier classes store neither time and
   * have no such rule: both read as 0 there.
   */
  async liveGuardianOp(change: Parameters<typeof guardianOpPayload>[0]): Promise<{ opId: string; op: PendingOp } | null> {
    const { kind, payload } = guardianOpPayload(change);
    const found = await this.liveOpFor(kind, payload);
    if (!found || 'remove' in change) return found;
    const changedAt = 'add' in change ? guardianRemovedAtStorageKey(ownerCommitment(change.add.kind, change.add.pubkey)) : THRESHOLD_CHANGED_AT_KEY;
    return found.op.proposedAt >= Number(BigInt(await this.storage(changedAt))) ? found : null;
  }

  /** The verifier class registered for `kind`; 0 when the kind is not accepted. */
  verifierClass(kind: string): Promise<string> {
    return this.felt('get_verifier_class', [toHex(kind)]);
  }

  /**
   * Every guardian with its id, kind, key and weight. Removing a guardian empties its slot without
   * moving the others (`execute_remove_guardian`), so every slot is read, not the first `count`.
   */
  async guardians(): Promise<GuardianRecord[]> {
    const records = await Promise.all(Array.from({ length: MAX_GUARDIANS }, async (_, id) => {
      const [kind, length, ...rest] = await this.call('get_guardian', [toHex(id)], undefined, 2);
      const n = Number(BigInt(length!));
      // The key's felts, then the weight.
      fields('get_guardian', rest, n + 1);
      return { id, kind: toHex(kind!), pubkey: rest.slice(0, n).map((f) => toHex(f)), weight: Number(BigInt(rest[n]!)) };
    }));
    return records.filter((g) => BigInt(g.kind) !== 0n);
  }

  async guardianThreshold(): Promise<number> {
    return Number(BigInt(await this.felt('get_guardian_threshold')));
  }

  async guardiansVersion(): Promise<number> {
    return Number(BigInt(await this.felt('get_guardians_version')));
  }

  async recoveryNonce(blockHash?: string): Promise<number> {
    return Number(BigInt(await this.felt('get_recovery_nonce', [], blockHash)));
  }

  /** The recovery in flight, if any (`active`), with when it can be finalized. */
  async pendingGuardianRecovery(blockHash?: string): Promise<PendingGuardianRecovery> {
    const [readyAt, newKind, newCommitment, anchor, version, active] = await this.call('get_pending_guardian_recovery', [], blockHash, 6);
    return { readyAt: Number(BigInt(readyAt!)), newKind: toHex(newKind!), newCommitment: toHex(newCommitment!), anchorAtInitiation: toHex(anchor!), guardiansVersionAtInitiation: Number(BigInt(version!)), active: BigInt(active!) === 1n };
  }

  /** What a guardian signs to approve a recovery onto `(newKind, newPubkey)` that expires at `expiresAt`, at the current anchor, version and nonce. */
  guardianRecoveryHash(newKind: string, newPubkey: readonly string[], expiresAt: number): Promise<string> {
    return this.felt('guardian_recovery_hash', [toHex(newKind), toHex(newPubkey.length), ...newPubkey.map((f) => toHex(f)), toHex(expiresAt)]);
  }

  /** Changes whenever the owners change. New-owner signatures and recovery proofs bind to it. */
  ownersAnchor(blockHash?: string): Promise<string> {
    return this.felt('get_owners_anchor', [], blockHash);
  }

  /** The waiting period for logins, or null on a class that has none. */
  async loginDelay(): Promise<LoginDelay | null> {
    const answer = await this.callIfPresent('get_login_delay', 4);
    if (!answer) return null;
    const [delay, nextDelay, nextAt, pendingIsLogin] = answer.map((felt) => Number(BigInt(felt)));
    return { delay: delay!, next: nextAt ? { delay: nextDelay!, at: nextAt } : null, pendingIsLogin: pendingIsLogin === 1 };
  }

  /** The login that waits, or the recovery through another app: they share one record. `live` is false when nothing can be finished. */
  async pendingLogin(): Promise<{ readyAt: number; commitment: string; live: boolean }> {
    const [readyAt, commitment, live] = await this.call('get_pending_override_recovery', [], undefined, 3);
    return { readyAt: Number(BigInt(readyAt!)), commitment: toHex(commitment!), live: BigInt(live!) === 1n };
  }

  identity(): Promise<string> {
    return this.felt('identity');
  }

  /** Increases whenever every session is revoked (any owner change, or `revoke_all_sessions`). */
  async sessionEpoch(): Promise<number> {
    return Number(BigInt(await this.felt('get_session_epoch')));
  }

  async session(sessionPublicKey: string): Promise<SessionData> {
    const [validUntil, maxCalls, maxFeePerTx, scopeEntries] = await this.call('get_session_data', [sessionPublicKey], undefined, 4);
    return {
      validUntil: Number(BigInt(validUntil!)),
      maxCalls: Number(BigInt(maxCalls!)),
      maxFeePerTx: BigInt(maxFeePerTx!),
      scopeEntries: Number(BigInt(scopeEntries!)),
      exists: BigInt(validUntil!) !== 0n,
    };
  }

  /** Whether the session may call `entrypoint` on `to`. Does not cover expiry, limits or fees. */
  async isSessionCallAllowed(sessionPublicKey: string, to: string, entrypoint: string): Promise<boolean> {
    const allowed = await this.felt('is_session_call_allowed', [sessionPublicKey, to, hash.getSelectorFromName(entrypoint)]);
    return BigInt(allowed) === 1n;
  }

  /** First SNIP-9 nonce reserved for the session. Sponsored calls use `base .. base + maxCalls - 1`. */
  sessionNonceBase(sessionPublicKey: string): Promise<string> {
    return this.felt('get_session_nonce_base', [sessionPublicKey]);
  }

  /** First account nonce the session can no longer use on the self-paid path; 0 before first use. */
  async sessionNonceLimit(sessionPublicKey: string): Promise<number> {
    return Number(BigInt(await this.felt('get_session_nonce_limit', [sessionPublicKey])));
  }

  async spendingPolicy(sessionPublicKey: string, token: string): Promise<SpendingPolicy> {
    const r = await this.call('get_spending_policy', [sessionPublicKey, token], undefined, 8);
    const u256 = (low: string, high: string) => uint256.uint256ToBN({ low, high });
    const maxPerWindow = u256(r[2]!, r[3]!);
    return {
      maxPerCall: u256(r[0]!, r[1]!),
      maxPerWindow,
      windowSeconds: Number(BigInt(r[4]!)),
      spentInWindow: u256(r[5]!, r[6]!),
      windowStart: Number(BigInt(r[7]!)),
      exists: maxPerWindow !== 0n,
    };
  }

  /** Whether a SNIP-9 nonce is still unused. */
  async isOutsideNonceAvailable(nonce: BigNumberish, blockHash?: string): Promise<boolean> {
    return BigInt(await this.felt('is_valid_outside_execution_nonce', [toHex(nonce)], blockHash)) === 1n;
  }

  async supportsInterface(interfaceId: string): Promise<boolean> {
    return BigInt(await this.felt('supports_interface', [interfaceId])) === 1n;
  }
}
