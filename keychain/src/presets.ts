// Reviewed session presets on the keychain's pages (presets/README.md): a scope shown by the
// names its preset gives, with the addresses and entry points still visible.
import { type PresetChain, type ScopedCall } from '../../sdk/src';
import { addressCode, code, el, sameFelt, table } from './ui';

/**
 * The scope of a session. With a preset's network entry, one block per contract with the
 * preset's names and descriptions; without one, the plain table of addresses and entry points.
 */
export function scopeNodes(calls: ScopedCall[], chain: PresetChain | null): Node[] {
  if (!chain) return [table(['Contract', 'Function'], calls.map((call) => [addressCode(call.to), code(call.entrypoint)]))];
  const groups = new Map<string, ScopedCall[]>();
  for (const call of calls) {
    const key = BigInt(call.to).toString();
    groups.set(key, [...(groups.get(key) ?? []), call]);
  }
  return [...groups.values()].map((group) => {
    const address = group[0]!.to;
    const contract = chain.contracts.find((candidate) => sameFelt(candidate.address, address));
    const box = el('div', '', 'contract');
    const title = el('p', '', 'contract-name');
    title.append(el('strong', contract?.name ?? 'Unnamed contract'), ' ', addressCode(address));
    box.append(title);
    if (contract?.description) box.append(el('p', contract.description, 'note'));
    box.append(
      table(
        ['Function', 'What it does'],
        group.map((call) => {
          const method = contract?.methods.find((candidate) => candidate.entrypoint === call.entrypoint);
          const cell = el('span');
          if (method) cell.append(el('strong', method.name), ' ');
          cell.append(code(call.entrypoint));
          return [cell, method ? method.description ?? '' : 'Not in the reviewed preset.'];
        }),
      ),
    );
    return box;
  });
}
