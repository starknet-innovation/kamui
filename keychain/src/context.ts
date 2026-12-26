// What every part of the keychain shares: the page's two fixed elements, the configuration and
// the RPC provider. Evaluated once, at startup, before any page is drawn.
import { RpcProvider } from 'starknet';
import { loadPresetRegistry, type PresetRegistry } from '../../sdk/src';
import type { ClassUpgrade } from '@kamui/shared/class-registry';
import type { NftCollection } from '@kamui/shared/nft-collections';
import type { ProverName } from '../server-config';
import { explain } from './explain';
import { anyOf, applyLocale, availableLocales, t } from './i18n';
import { requestedLanguage } from './request';
import { textNodes } from './bidi';

type Config = {
  /** SN_SEPOLIA or SN_MAIN, as the server was configured. */
  chain?: string;
  /** False where no proving profile is pinned (SN_MAIN): no Google or Apple sign-in. Absent means true. */
  browserProving?: boolean;
  /** Sepolia test setting (issue #44): offer a sign-in that only measures the proof. Absent means false. */
  measureProof?: boolean;
  /** With measureProof: a measuring sign-in may keep the PIE and the proof for its user to save (issue #44, step 3). Absent means false. */
  exportPie?: boolean;
  /** The pinned prover release the server serves (KEYCHAIN_PROVER). */
  prover: ProverName;
  proverReady: boolean;
  proverExecutor: string;
  proverRpcUrl: string;
  jwkRegistry: string; googleClientId: string; appleClientId?: string; discordClientId?: string; facebookClientId?: string; twitchClientId?: string; rpcUrl: string; rpcFallbackUrl?: string; classHash: string; pepperUrl: string; apiUrl: string; redirectUri: string; pollMs: number;
  /**
   * Classes of accounts this keychain still serves but no longer creates. Absent in an older
   * server's answer: then none. Each says which registry and executor a Google or Apple sign-in
   * to such an account proves against; empty strings mean only passkeys and guardians sign in to it.
   */
  legacyClasses?: { classHash: string; jwkRegistry: string; proverExecutor: string }[];
  /** The tokens "Move to your new account" moves. Absent in an older server's answer: STRK alone. */
  sweepTokens?: string[];
  /** The languages the page has a string table for (src/i18n). Absent in an older server's answer. */
  locales?: string[];
  /** The NFT collections the account page shows. Absent in an older server's answer: none. */
  nftCollections?: NftCollection[];
  /** The account upgrades offered on this network. Absent in an older server's answer: none. */
  upgrades?: readonly ClassUpgrade[];
  /** The reviewed session presets, by file name, as the server read them. Checked below. */
  presets?: Record<string, unknown> };

// The language, before anything is drawn: the app's, then the browser's, among the tables this
// server serves, which it writes on <html data-locales> (i18n/index.ts; server.ts).
applyLocale(
  requestedLanguage(),
  navigator.languages ?? [],
  document.documentElement.dataset.locales?.split(' ').filter(Boolean) ?? availableLocales(),
);
for (const span of document.querySelectorAll('footer.on-starknet span')) span.textContent = t.footerOnStarknet;

export const view = document.getElementById('view')!;
export const statusLine = document.getElementById('status')!;

/**
 * The configuration, fetched once. This module runs before main.ts can install its error page, so
 * a failure here is drawn in place (with the DOM alone: ui.ts imports this module): without that
 * the page would stay blank under its heading.
 */
async function loadConfig(): Promise<Config> {
  let failure: Error;
  try {
    const response = await fetch('/config.json');
    if (!response.ok) throw new Error(`config: ${response.status}`);
    return (await response.json()) as Config;
  } catch (error) {
    failure = error instanceof Error && /^config: /.test(error.message) ? error : new Error(`config: ${(error as { message?: string })?.message ?? String(error)}`);
  }
  const explained = explain(failure);
  const text = (tag: string, content: string, className = '') => {
    const node = document.createElement(tag);
    node.append(...textNodes(content));
    if (className) node.className = className;
    return node;
  };
  const box = text('div', '', 'error');
  box.setAttribute('role', 'alert');
  box.append(text('p', explained.title));
  if (explained.raw && explained.raw !== explained.title) {
    const details = text('details', '');
    const raw = text('code', explained.raw);
    raw.dir = 'ltr';
    details.append(text('summary', t.details), raw);
    box.append(details);
  }
  const reload = text('button', t.reload, 'primary') as HTMLButtonElement;
  reload.onclick = () => location.reload();
  view.replaceChildren(text('h2', t.somethingWentWrong), box, reload);
  throw failure;
}
export const config = await loadConfig();

/** The sign-in services this site offers, for sentences that name them: "Google", "Google or Apple", "Google, Apple or Discord". */
export const signInServices = () =>
  anyOf(['Google', ...(config.appleClientId ? ['Apple'] : []), ...(config.discordClientId ? ['Discord'] : []), ...(config.facebookClientId ? ['Facebook'] : []), ...(config.twitchClientId ? ['Twitch'] : [])]);
/**
 * The reviewed presets (presets/README.md). A registry that fails the SDK's rules is treated as
 * empty: every request that names a preset is then refused as unknown, which is visible, while
 * requests that name none work as before.
 */
export const presets: PresetRegistry = (() => {
  try {
    return loadPresetRegistry(config.presets ?? {});
  } catch (error) {
    console.error('the preset registry is not usable:', (error as Error).message);
    return {};
  }
})();
// A request the first node cannot serve (unreachable, 429 or 5xx) goes once to the fallback.
// Only the content-type header is sent, which is all the public nodes' CORS allows.
const rpcFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (!config.rpcFallbackUrl) return fetch(input, init);
  try {
    const answer = await fetch(input, init);
    if (answer.status !== 429 && answer.status < 500) return answer;
  } catch { /* unreachable: try the fallback */ }
  return fetch(config.rpcFallbackUrl, init);
}) as typeof fetch;
export const provider = new RpcProvider({ nodeUrl: config.rpcUrl, transactionRetryIntervalFallback: config.pollMs, baseFetch: rpcFetch });
/** The same node, with reads started together sent as one request: for the pending recovery check. */
export const batchProvider = new RpcProvider({ nodeUrl: config.rpcUrl, baseFetch: rpcFetch, batch: 0 });
