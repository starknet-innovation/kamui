// Reviewed session presets on the keychain's pages (presets/README.md): a scope shown by the
// names its preset gives, with the addresses and entry points still visible.
import { type PresetChain, type ScopedCall } from '../../sdk/src';
import { addressCode, code, el, fold, icon, sameFelt, table } from './ui';
import { t } from './i18n';
import { isolate } from './bidi';

/**
 * The scope of a session. With a preset's network entry, one line per call with the name and
 * description the review gives it, which opens on the contract, its address and the entry point;
 * a call the review does not name starts open. Without one, the plain table of addresses and
 * entry points, always in sight. `limited` are the tokens a spending limit covers.
 */
export function scopeNodes(calls: ScopedCall[], chain: PresetChain | null, limited: string[] = []): Node[] {
  if (!chain) return [table([t.columnContract, t.columnFunction], calls.map((call) => [addressCode(call.to), code(call.entrypoint)]))];
  const list = el('div', '', 'scope');
  for (const call of calls) {
    const contract = chain.contracts.find((candidate) => sameFelt(candidate.address, call.to));
    const method = contract?.methods.find((candidate) => candidate.entrypoint === call.entrypoint);
    const words = el('span', '', 'words');
    words.append(method ? el('strong', isolate(method.name)) : code(call.entrypoint));
    const what = method ? method.description && isolate(method.description) : t.notInReviewedPreset;
    if (what) words.append(' ', el('span', what, 'note'));
    const head = el('span', '', 'what');
    head.append(icon(limited.some((token) => sameFelt(token, call.to)) ? 'coin' : 'call'), words);
    const inside: Node[] = [
      table([], [
        [contract ? isolate(contract.name) : t.unnamedContract, addressCode(call.to)],
        [t.columnFunction, code(call.entrypoint)],
      ]),
    ];
    if (contract?.description) inside.unshift(el('p', isolate(contract.description), 'note'));
    const line = fold(head, inside);
    line.open = !method;
    list.append(line);
  }
  return [list];
}
