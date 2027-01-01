// The changes a signed-in device sends for its account, with what the page does around each: the
// status line, the note of what was done, and that this change is the device's own.
import type { KamuiReader } from '../../sdk/src';
import { accountActions } from './home-controller';
import { t } from './i18n';
import type { Signing } from './owner';
import { ownerSubmission } from './owner-submission';
import { ownChange } from './recovery-notice';
import { registryFor } from './sessions';
import { noteDone, status } from './ui';
import type { AccountRecord } from './vault';

export const actionsFor = (signing: Signing, record: AccountRecord, reader: KamuiReader) =>
  accountActions(
    record.account,
    reader,
    ownerSubmission(signing, () => status(t.waitingForStarknet)),
    (done, hash) => noteDone(done, { hash, chainId: record.chainId }),
    (key) => registryFor(signing, record).remove(key),
    (transaction) => ownChange(record, { transaction }),
  );
