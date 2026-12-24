// Guardian calls and op ids: pure functions checked against the contract's recipes.
import { describe, expect, test } from 'bun:test';
import { ec, hash, type ProviderInterface } from 'starknet';
import {
  KamuiReader,
  MAX_GUARDIANS,
  GUARDIAN_FINALIZE_WINDOW_SECONDS,
  guardianOpPayload,
  guardianRecoveryExpired,
  pendingLiveStorageKey,
  guardianRemovedAtStorageKey,
  GUARDIAN_ADD_TIMELOCK_SECONDS,
  GUARDIAN_RECOVERY_DELAY_SECONDS,
  OWNER_KINDS,
  cancelGuardianRecoveryCall,
  executeAddGuardianCall,
  finalizeGuardianRecoveryCall,
  guardianOpId,
  initiateGuardianRecoveryCall,
  ownerCommitment,
  proposeAddGuardianCall,
  proposeGuardianThresholdCall,
  proposeRemoveGuardianCall,
  signGuardianApprovalWith,
  starkOwnerSigner,
  newKeyPair,
} from '../src';
import { shortStringFelt } from '../src/utils';

const ACCOUNT = '0x222c6332e5b184b8b0ff1016ca6d7cb54a169221b65700cff35ff637e055b3e';
const tag = (t: string) => shortStringFelt(t);

describe('guardians', () => {
  test('calls carry spans and scalars the way the contract reads them', () => {
    const pubkey = ['0x11', '0x22'];
    expect(proposeAddGuardianCall(ACCOUNT, OWNER_KINDS.STARK_SNIP12, pubkey, 1)).toEqual({ contractAddress: ACCOUNT, entrypoint: 'propose_add_guardian', calldata: [OWNER_KINDS.STARK_SNIP12, '0x2', '0x11', '0x22', '0x1'] });
    expect(executeAddGuardianCall(ACCOUNT, '0x77', OWNER_KINDS.STARK_SNIP12, pubkey, 2).calldata).toEqual(['0x77', OWNER_KINDS.STARK_SNIP12, '0x2', '0x11', '0x22', '0x2']);
    expect(proposeRemoveGuardianCall(ACCOUNT, 3).calldata).toEqual(['0x3']);
    expect(proposeGuardianThresholdCall(ACCOUNT, 2).calldata).toEqual(['0x2']);
    expect(cancelGuardianRecoveryCall(ACCOUNT).calldata).toEqual([]);
    expect(finalizeGuardianRecoveryCall(ACCOUNT, OWNER_KINDS.STARK, ['0xabc']).calldata).toEqual([OWNER_KINDS.STARK, '0x1', '0xabc']);
    const approvals = [{ guardianId: 0, signature: ['0x1', '0x2'] }, { guardianId: 1, signature: ['0x3', '0x4', '0x5'] }];
    expect(initiateGuardianRecoveryCall(ACCOUNT, OWNER_KINDS.STARK, ['0xabc'], 1_800_000_000, approvals).calldata).toEqual([
      OWNER_KINDS.STARK, '0x1', '0xabc', '0x' + (1_800_000_000).toString(16), '0x2', '0x0', '0x2', '0x1', '0x2', '0x1', '0x3', '0x3', '0x4', '0x5',
    ]);
    expect(GUARDIAN_ADD_TIMELOCK_SECONDS).toBe(172_800);
    expect(GUARDIAN_RECOVERY_DELAY_SECONDS).toBe(604_800);
  });

  test('op ids follow poseidon(kind tag, payload, count) with the contract payload recipes', () => {
    const pubkey = ['0x11', '0x22'];
    const commitment = ownerCommitment(OWNER_KINDS.STARK_SNIP12, pubkey);
    const add = hash.computePoseidonHashOnElements([tag('add'), commitment, '0x1']);
    expect(BigInt(guardianOpId({ add: { kind: OWNER_KINDS.STARK_SNIP12, pubkey, weight: 1 } }, 0))).toBe(BigInt(hash.computePoseidonHashOnElements([tag('ADD_GUARDIAN'), add, '0x0'])));
    const remove = hash.computePoseidonHashOnElements([tag('remove'), '0x3', commitment]);
    expect(BigInt(guardianOpId({ remove: { guardianId: 3, kind: OWNER_KINDS.STARK_SNIP12, pubkey } }, 5))).toBe(BigInt(hash.computePoseidonHashOnElements([tag('REMOVE_GUARDIAN'), remove, '0x5'])));
    const threshold = hash.computePoseidonHashOnElements([tag('threshold'), '0x2']);
    expect(BigInt(guardianOpId({ threshold: 2 }, 1))).toBe(BigInt(hash.computePoseidonHashOnElements([tag('GUARDIAN_THRESHOLD'), threshold, '0x1'])));
    expect(guardianOpId({ threshold: 2 }, 1)).not.toBe(guardianOpId({ threshold: 2 }, 2));
  });

  test('a recovery expires once the finalization window after ready_at has passed', () => {
    const recovery = { readyAt: 1_000_000, newKind: OWNER_KINDS.STARK, newCommitment: '0x1', anchorAtInitiation: '0x2', guardiansVersionAtInitiation: 1, active: true };
    expect(GUARDIAN_FINALIZE_WINDOW_SECONDS).toBe(604_800);
    expect(guardianRecoveryExpired(recovery, 1_000_000 + GUARDIAN_FINALIZE_WINDOW_SECONDS)).toBe(false);
    expect(guardianRecoveryExpired(recovery, 1_000_000 + GUARDIAN_FINALIZE_WINDOW_SECONDS + 1)).toBe(true);
    expect(guardianRecoveryExpired({ ...recovery, active: false }, 9_999_999_999)).toBe(false);
  });

  test('an approval is the guardian kind\'s bare payload over the recovery hash', async () => {
    const key = newKeyPair();
    const signer = starkOwnerSigner(key.privateKey);
    const signature = await signGuardianApprovalWith(signer, '0x1234');
    expect(signature).toHaveLength(2);
  });
});

/** A provider that answers `get_guardian`, `get_pending_op` and storage reads from maps. */
function fakeProvider(state: { guardians?: Record<number, string[]>; ops?: Record<string, string[]>; storage?: Record<string, string> }) {
  const calls: { entrypoint: string; calldata: string[] }[] = [];
  const storageReads: string[] = [];
  const provider = {
    async callContract({ entrypoint, calldata }: { entrypoint: string; calldata: string[] }) {
      calls.push({ entrypoint, calldata });
      if (entrypoint === 'get_guardian') return state.guardians?.[Number(BigInt(calldata[0]!))] ?? ['0x0', '0x0', '0x0'];
      if (entrypoint === 'get_pending_op') return state.ops?.[BigInt(calldata[0]!).toString(16)] ?? Array(8).fill('0x0');
      if (entrypoint === 'get_guardian_count') return ['0x1'];
      throw new Error(`unexpected ${entrypoint}`);
    },
    async getStorageAt(_address: string, key: string) {
      storageReads.push(BigInt(key).toString(16));
      return { value: state.storage?.[BigInt(key).toString(16)] ?? '0x0', last_update_block: 0 };
    },
  } as unknown as ProviderInterface;
  return { provider, calls, storageReads };
}

describe('reader', () => {
  const pending = (kind: string, generation: number, overrides: Partial<{ executed: boolean; cancelled: boolean; expiresAt: number }> = {}) => [
    tag(kind), '0x99', '0x1', '0x2', '0x' + (overrides.expiresAt ?? 4_000_000_000).toString(16), overrides.executed ? '0x1' : '0x0', overrides.cancelled ? '0x1' : '0x0', '0x' + generation.toString(16),
  ];
  const generationKey = hash.starknetKeccak('Pending_generation').toString(16);

  test('guardians are read from every slot: a removal leaves a hole, not a shorter list', async () => {
    // Slot 0 was removed (execute_remove_guardian zeroes it and decrements the count to 1); slot 1 remains.
    const { provider, calls } = fakeProvider({ guardians: { 1: [OWNER_KINDS.STARK, '0x1', '0xabc', '0x2'] } });
    const guardians = await new KamuiReader(provider, ACCOUNT).guardians();
    expect(guardians).toEqual([{ id: 1, kind: OWNER_KINDS.STARK, pubkey: ['0xabc'], weight: 2 }]);
    expect(calls.filter((c) => c.entrypoint === 'get_guardian')).toHaveLength(MAX_GUARDIANS);
  });

  test('a short answer names the entry point instead of failing on an undefined felt', async () => {
    // A key of 2 felts but only one present, and no weight: an account of another class, or a truncated answer.
    const { provider } = fakeProvider({ guardians: { 0: [OWNER_KINDS.STARK, '0x2', '0xabc'] } });
    await expect(new KamuiReader(provider, ACCOUNT).guardians()).rejects.toThrow('reader: unexpected answer from get_guardian: 1 felts, expected at least 3');
    const empty = { callContract: async () => [] } as unknown as ProviderInterface;
    await expect(new KamuiReader(empty, ACCOUNT).guardians()).rejects.toThrow('reader: unexpected answer from get_guardian: 0 felts, expected at least 2');
    await expect(new KamuiReader(empty, ACCOUNT).session('0x1')).rejects.toThrow('reader: unexpected answer from get_session_data: 0 felts, expected at least 4');
    await expect(new KamuiReader(empty, ACCOUNT).pendingOp('0x1')).rejects.toThrow('reader: unexpected answer from get_pending_op: 0 felts, expected at least 8');
    await expect(new KamuiReader(empty, ACCOUNT).spendingPolicy('0x1', '0x2')).rejects.toThrow('reader: unexpected answer from get_spending_policy: 0 felts, expected at least 8');
    await expect(new KamuiReader(empty, ACCOUNT).pendingGuardianRecovery()).rejects.toThrow('reader: unexpected answer from get_pending_guardian_recovery: 0 felts, expected at least 6');
    await expect(new KamuiReader(empty, ACCOUNT).ownerAt(0)).rejects.toThrow('reader: unexpected answer from get_owner_at: 0 felts, expected at least 2');
    await expect(new KamuiReader(empty, ACCOUNT).guardianThreshold()).rejects.toThrow('reader: unexpected answer from get_guardian_threshold: 0 felts, expected at least 1');
    const shortKey = { callContract: async () => [OWNER_KINDS.STARK, '0x2', '0xabc'] } as unknown as ProviderInterface;
    await expect(new KamuiReader(shortKey, ACCOUNT).ownerAt(0)).rejects.toThrow('reader: unexpected answer from get_owner_at: 1 felts, expected at least 2');
  });

  test('a pending op carries its generation, and one from an older owner set is not live', async () => {
    const { provider } = fakeProvider({ ops: { a1: pending('GUARDIAN_THRESHOLD', 0) }, storage: { [generationKey]: '0x1' } });
    const reader = new KamuiReader(provider, ACCOUNT);
    const op = await reader.pendingOp('0xa1');
    const generation = await reader.pendingGeneration();
    expect(op.generation).toBe(0);
    expect(generation).toBe(1);
    expect(KamuiReader.isLive(op, 'GUARDIAN_THRESHOLD', generation)).toBe(false);
    expect(KamuiReader.isLive({ ...op, generation: 1 }, 'GUARDIAN_THRESHOLD', generation)).toBe(true);
  });

  test('the live-pointer address is the one the contract writes', () => {
    // Checked with snforge `load` after `propose_add_guardian(STARK, [pub(0x6001)], 1)` on the account.
    const p = guardianOpPayload({ add: { kind: OWNER_KINDS.STARK, pubkey: [ec.starkCurve.getStarkKey('0x6001')], weight: 1 } });
    expect(pendingLiveStorageKey(p.kind, p.payload)).toBe('0x69ad5327ac1f68d47d87aab3aad4102f08d46c0deff59e677b34d0bf8dcfe9d');
  });

  test('liveOpFor follows the account\'s live pointer, whatever the proposal count', async () => {
    const p = guardianOpPayload({ threshold: 2 });
    const opId = guardianOpId({ threshold: 2 }, 40); // far past any fixed range of counts
    const slot = BigInt(pendingLiveStorageKey(p.kind, p.payload)).toString(16);
    const opKey = BigInt(opId).toString(16);
    const live = fakeProvider({ ops: { [opKey]: pending('GUARDIAN_THRESHOLD', 3) }, storage: { [slot]: opId, [generationKey]: '0x3' } });
    expect(await new KamuiReader(live.provider, ACCOUNT).liveOpFor(p.kind, p.payload)).toEqual({ opId: '0x' + opKey, op: expect.objectContaining({ kind: 'GUARDIAN_THRESHOLD', generation: 3 }) });
    // The owners changed since: the pointer still names it, but it can no longer execute.
    const stale = fakeProvider({ ops: { [opKey]: pending('GUARDIAN_THRESHOLD', 3) }, storage: { [slot]: opId, [generationKey]: '0x4' } });
    expect(await new KamuiReader(stale.provider, ACCOUNT).liveOpFor(p.kind, p.payload)).toBeNull();
    const executed = fakeProvider({ ops: { [opKey]: pending('GUARDIAN_THRESHOLD', 3, { executed: true }) }, storage: { [slot]: opId, [generationKey]: '0x3' } });
    expect(await new KamuiReader(executed.provider, ACCOUNT).liveOpFor(p.kind, p.payload)).toBeNull();
    const none = fakeProvider({});
    expect(await new KamuiReader(none.provider, ACCOUNT).liveOpFor(p.kind, p.payload)).toBeNull();
    expect(none.calls).toHaveLength(0);
  });

  test('a guardian proposal older than the last change it depends on is not live', async () => {
    const add = { kind: OWNER_KINDS.STARK, pubkey: [ec.starkCurve.getStarkKey('0x6001')], weight: 1 };
    const cases = [
      { change: { threshold: 2 }, kind: 'GUARDIAN_THRESHOLD', slot: hash.starknetKeccak('Guardians_threshold_changed_at') },
      { change: { add }, kind: 'ADD_GUARDIAN', slot: BigInt(guardianRemovedAtStorageKey(ownerCommitment(add.kind, add.pubkey))) },
    ];
    for (const { change, kind, slot } of cases) {
      const p = guardianOpPayload(change);
      const opId = guardianOpId(change, 0);
      const op = pending(kind, 0);
      const read = (changedAt: number) => new KamuiReader(fakeProvider({
        ops: { [BigInt(opId).toString(16)]: op },
        storage: { [BigInt(pendingLiveStorageKey(p.kind, p.payload)).toString(16)]: opId, [slot.toString(16)]: '0x' + changedAt.toString(16) },
      }).provider, ACCOUNT).liveGuardianOp(change);
      expect(await read(0)).not.toBeNull();
      expect(await read(1)).not.toBeNull();
      expect(await read(2)).toBeNull();
    }
  });
});
