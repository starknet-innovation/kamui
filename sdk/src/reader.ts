// Read-only view of a Kamui account.
import { hash, uint256, type BigNumberish, type ProviderInterface } from 'starknet';
import { MAX_OWNERS } from './constants.js';
import { MAX_GUARDIANS, type GuardianRecord, type PendingGuardianRecovery } from './guardians.js';
import { verifierOpPayload } from './owners.js';
import { ownerKey } from './signers.js';
import { sameFelt, shortStringText, toHex } from './utils.js';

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

/** An owner as the account stores it: its kind, its key as felts, and the slot it occupies. */
export type OwnerRecord = { slot: number; kind: string; pubkey: string[] };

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

export class KamuiReader {
  constructor(
    readonly provider: ProviderInterface,
    readonly address: string,
  ) {}

  private call(entrypoint: string, calldata: string[] = []): Promise<string[]> {
    return this.provider.callContract({ contractAddress: this.address, entrypoint, calldata });
  }

  private async felt(entrypoint: string, calldata: string[] = []): Promise<string> {
    return (await this.call(entrypoint, calldata))[0]!;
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
      // Providers and SDKs can bundle separate starknet.js copies; instanceof would then
      // miss the provider's RpcError. Its typed code check still distinguishes absence from
      // network/auth/rate-limit failures without trusting an error-message substring.
      if (typeof error === 'object' && error !== null && 'isType' in error &&
          typeof error.isType === 'function' && error.isType('CONTRACT_NOT_FOUND')) return false;
      throw error;
    }
  }

  /**
   * Whether the account's class has `get_owner_at`, which the keychain and the SDK need to sign
   * (owner slots). Classes from before owner slots lack it: the node answers ENTRYPOINT_NOT_FOUND
   * (code 21), matched by its typed code as in `isDeployed`. Any other failure is thrown.
   */
  async supportsOwnerSlots(): Promise<boolean> {
    try {
      await this.call('get_owner_at', ['0x0']);
      return true;
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'isType' in error &&
          typeof error.isType === 'function' && error.isType('ENTRYPOINT_NOT_FOUND')) return false;
      throw error;
    }
  }

  /** Owner keys, oldest first. */
  async owners(): Promise<string[]> {
    const [, ...keys] = await this.call('get_owners');
    return keys;
  }

  async isOwner(publicKey: string): Promise<boolean> {
    return BigInt(await this.felt('is_owner', [publicKey])) === 1n;
  }

  /** The owner in `slot`, or null when the slot is empty. */
  async ownerAt(slot: number): Promise<OwnerRecord | null> {
    const [kind, length, ...rest] = await this.call('get_owner_at', [toHex(slot)]);
    if (kind === undefined || BigInt(kind) === 0n) return null;
    const count = Number(BigInt(length ?? '0x0'));
    return { slot, kind: toHex(kind), pubkey: rest.slice(0, count).map((felt) => toHex(felt)) };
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

  /** A timelocked proposal by its id: `kind` is the op kind (`ADD_VERIFIER`, ...), `payload` the hash of its arguments. Unknown ids read as zeros. */
  async pendingOp(opId: string): Promise<PendingOp> {
    const [kind, payload, proposedAt, validAfter, expiresAt, executed, cancelled, generation] = await this.call('get_pending_op', [toHex(opId)]);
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
   * The live proposal to add `classHash` for `kind`, if one exists, read from the account's own
   * pointer to it (`liveOpFor`), whatever the proposal count has reached. Returns the id and the
   * op, or null when none is pending.
   */
  async verifierProposal(kind: string, classHash: string): Promise<{ opId: string; op: PendingOp } | null> {
    const { kind: opKind, payload } = verifierOpPayload(kind, classHash);
    return this.liveOpFor(opKind, payload);
  }

  /**
   * The newest live proposal (not executed, cancelled or expired, and from the current owner set
   * generation) among candidate ids, which are the ids of one change under successive proposal
   * counts (`verifierOpId`, `guardianOpId`).
   */
  async liveOp(ids: readonly string[], opKind: string): Promise<{ opId: string; op: PendingOp } | null> {
    // Eight reads at a time: public nodes rate-limit `starknet_call`.
    const ops: PendingOp[] = [];
    for (let i = 0; i < ids.length; i += 8) ops.push(...(await Promise.all(ids.slice(i, i + 8).map((opId) => this.pendingOp(opId)))));
    const generation = await this.pendingGeneration();
    const now = Math.floor(Date.now() / 1000);
    for (let i = ops.length - 1; i >= 0; i--) {
      const op = ops[i]!;
      if (KamuiReader.isLive(op, opKind, generation, now)) return { opId: ids[i]!, op };
    }
    return null;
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
      const [kind, length, ...rest] = await this.call('get_guardian', [toHex(id)]);
      const n = Number(BigInt(length!));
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

  async recoveryNonce(): Promise<number> {
    return Number(BigInt(await this.felt('get_recovery_nonce')));
  }

  /** The recovery in flight, if any (`active`), with when it can be finalized. */
  async pendingGuardianRecovery(): Promise<PendingGuardianRecovery> {
    const [readyAt, newKind, newCommitment, anchor, version, active] = await this.call('get_pending_guardian_recovery');
    return { readyAt: Number(BigInt(readyAt!)), newKind: toHex(newKind!), newCommitment: toHex(newCommitment!), anchorAtInitiation: toHex(anchor!), guardiansVersionAtInitiation: Number(BigInt(version!)), active: BigInt(active!) === 1n };
  }

  /** What a guardian signs to approve a recovery onto `(newKind, newPubkey)` that expires at `expiresAt`, at the current anchor, version and nonce. */
  guardianRecoveryHash(newKind: string, newPubkey: readonly string[], expiresAt: number): Promise<string> {
    return this.felt('guardian_recovery_hash', [toHex(newKind), toHex(newPubkey.length), ...newPubkey.map((f) => toHex(f)), toHex(expiresAt)]);
  }

  /** Changes whenever the owners change. New-owner signatures and recovery proofs bind to it. */
  ownersAnchor(): Promise<string> {
    return this.felt('get_owners_anchor');
  }

  identity(): Promise<string> {
    return this.felt('identity');
  }

  /** Increases whenever every session is revoked (any owner change, or `revoke_all_sessions`). */
  async sessionEpoch(): Promise<number> {
    return Number(BigInt(await this.felt('get_session_epoch')));
  }

  async session(sessionPublicKey: string): Promise<SessionData> {
    const [validUntil, maxCalls, maxFeePerTx, scopeEntries] = await this.call('get_session_data', [sessionPublicKey]);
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
    const r = await this.call('get_spending_policy', [sessionPublicKey, token]);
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
  async isOutsideNonceAvailable(nonce: BigNumberish): Promise<boolean> {
    return BigInt(await this.felt('is_valid_outside_execution_nonce', [toHex(nonce)])) === 1n;
  }

  async supportsInterface(interfaceId: string): Promise<boolean> {
    return BigInt(await this.felt('supports_interface', [interfaceId])) === 1n;
  }
}
