import { guardianRecoveryExpired, OWNER_KINDS, ownerCommitment, type KeyPair, type PendingGuardianRecovery } from '../../sdk/src';

type Device = { account: string; chainId: string; classHash: string; device: KeyPair };
type Approval = { expiresAt: number; recoveryNonce: number };

// Persist only what this device knows. Until a hash comes back, a crash before the
// request and a lost relay response are indistinguishable after a reload.
export type PendingGuardianRecoveryRecord = Device & (
  | { phase: 'legacy' }
  | ({ phase: 'initiating' } & Approval)
  | ({ phase: 'submitted'; transactionHash: string } & Approval)
  | { phase: 'observed'; readyAt: number; expiresAt?: number; recoveryNonce?: number; transactionHash?: string }
);

type LegacyRecord = Device & { readyAt: number; expiresAt?: number; recoveryNonce?: number; transactionHash?: string };

export type StoredGuardianRecovery = LegacyRecord | PendingGuardianRecoveryRecord;

// Keep the previous vault layout so an older tab or a rollback can resume the same key.
export function storedRecovery(record: PendingGuardianRecoveryRecord): LegacyRecord {
  const { phase, ...fields } = record;
  return { ...fields, readyAt: phase === 'observed' ? record.readyAt : 0 };
}

/** Older vault records used a zero readyAt and, initially, kept no approval details. */
export function restoreRecovery(record: StoredGuardianRecovery): PendingGuardianRecoveryRecord {
  if ('phase' in record) return record;
  const { readyAt, expiresAt, recoveryNonce, transactionHash, ...device } = record;
  if (readyAt > 0) return { ...record, phase: 'observed' };
  if (expiresAt === undefined || recoveryNonce === undefined) return { ...device, phase: 'legacy' };
  return transactionHash
    ? { ...device, phase: 'submitted', expiresAt, recoveryNonce, transactionHash }
    : { ...device, phase: 'initiating', expiresAt, recoveryNonce };
}

export type RecoveryStatus =
  | { phase: 'completed' }
  | { phase: 'uncertain'; expiresAt?: number }
  | { phase: 'ended' }
  | { phase: 'expired' }
  | { phase: 'waiting'; readyAt: number }
  | { phase: 'finalizable' };

export function matchesRecovery(record: Device, pending: PendingGuardianRecovery): boolean {
  return pending.active && BigInt(pending.newCommitment) === BigInt(ownerCommitment(OWNER_KINDS.STARK, [record.device.publicKey]));
}

/** A local deadline can guide the UI. Only chain evidence can rule out a late initiation. */
export function recoveryStatus(
  record: PendingGuardianRecoveryRecord,
  pending: PendingGuardianRecovery,
  alreadyOwner: boolean,
  now: number,
  evidence?: { nonce: number; timestamp: number; acceptedRevert?: boolean },
): RecoveryStatus {
  if (alreadyOwner) return { phase: 'completed' };
  if (matchesRecovery(record, pending)) {
    if (guardianRecoveryExpired(pending, now)) return { phase: 'expired' };
    return now < pending.readyAt ? { phase: 'waiting', readyAt: pending.readyAt } : { phase: 'finalizable' };
  }
  switch (record.phase) {
    case 'observed': return { phase: 'ended' };
    case 'legacy': return { phase: 'uncertain' };
    case 'initiating':
    case 'submitted':
      if (evidence && (evidence.nonce > record.recoveryNonce || evidence.timestamp >= record.expiresAt
        || (record.phase === 'submitted' && evidence.acceptedRevert))) return { phase: 'ended' };
      return { phase: 'uncertain', expiresAt: record.expiresAt };
  }
}
