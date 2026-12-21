// Operator-only: settle an orphaned intent using a finalized replacement transaction.
// No signing, private key, JWT, proof or pepper is read or accepted by this command.
import { chainName, makeProvider, servedAccountClasses } from '../env';
import { openBackendStorage, recoveryBinding } from '../storage/backend-storage';

import { loadRuntimeSecretFiles } from '../secrets';

const [originalHash, replacementHash] = process.argv.slice(2);
if (!originalHash || !replacementHash || ![originalHash, replacementHash].every((v) => /^0x[0-9a-fA-F]{1,64}$/.test(v))) {
  console.error('Usage: bun run src/scripts/reconcile-recovery.ts <original-tx-hash> <finalized-replacement-tx-hash>');
  process.exit(1);
}
let storage: Awaited<ReturnType<typeof openBackendStorage>> | undefined;
try {
  await loadRuntimeSecretFiles(process.env, ['DATABASE_URL']);
  const provider = makeProvider();
  // The same binding the API opens the store with, legacy classes included (backend-storage.ts).
  storage = await openBackendStorage(process.env, recoveryBinding(await provider.getChainId(), servedAccountClasses(await chainName(provider))), () => {
    console.error(JSON.stringify({ status: 'refused', error: 'POSTGRES_WRITER_LEASE_LOST' }));
    process.exit(1);
  });
  await storage.recoveryJobs.resolveSuperseded(originalHash, replacementHash, provider);
  console.log(JSON.stringify({ status: 'resolved', transaction_hash: originalHash }));
} catch (error) {
  // No arbitrary RPC text (which can hold URLs or request material).
  const message = error instanceof Error ? error.message : '';
  console.error(JSON.stringify({ status: 'refused', error: /^[A-Z_]{3,60}$/.test(message) ? message : 'RECONCILIATION_UNAVAILABLE' }));
  process.exitCode = 1;
} finally { await storage?.close(); }
