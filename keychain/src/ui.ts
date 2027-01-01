// Small DOM helpers. Everything a site or a token supplies is written with textContent, never as HTML.
import { statusLine, view } from './context';
import { explain, short } from './explain';
import { bdi, literal, ltr, setText, textNodes } from './bidi';
import { t } from './i18n';
import { OWNER_KINDS } from '../../sdk/src';

export { short };

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text) setText(node, text);
  if (className) node.className = className;
  return node;
}

/** The line under every page ("Your account on Starknet"), from index.html. */
const underPage = document.querySelector('footer.on-starknet');

/**
 * Draws a page. A page drawn is a wait over, so the status line is cleared with it. On a page with
 * a bar of `actions`, the status line sits in the bar, over the buttons it speaks for, and the
 * line under the page comes before the bar, which stays at the foot of the window.
 */
export function show(...nodes: Node[]) {
  view.replaceChildren(...nodes);
  statusLine.textContent = '';
  const bar = view.querySelector(':scope > .actions');
  document.body.classList.toggle('with-actions', !!bar);
  document.body.classList.toggle('one-thing', !!view.querySelector(':scope > .title'));
  document.body.classList.toggle('wide', !!view.querySelector(':scope > .columns'));
  if (bar) {
    bar.prepend(statusLine);
    if (underPage) bar.before(underPage);
  } else {
    view.after(statusLine);
    if (underPage) document.body.append(underPage);
  }
}

/**
 * The page's decision, last on the page and always in sight: it sticks to the foot of the window
 * while the page scrolls (style.css). Inside the page, so `button` and `showError` find it.
 */
export function actions(...controls: Node[]): HTMLElement {
  const bar = el('div', '', 'actions');
  bar.append(...controls);
  return bar;
}

/** `actions` one over the other, for three of them or for words too long to sit side by side. */
export function stacked(...controls: Node[]): HTMLElement {
  const bar = actions(...controls);
  bar.classList.add('stacked');
  return bar;
}

/** The heading of a page about one thing (sign in, wait, something failed), in the middle of it. */
export const title = (text: string): HTMLElement => el('h2', text, 'title');

/** The mark over the heading of a page that only says something. */
export function ring(name: keyof typeof ICONS): HTMLElement {
  const node = el('div', '', 'ring');
  node.append(icon(name));
  return node;
}

/**
 * Keeps `control` disabled until the reader has come to the end of `end`: its last line has been
 * over the bar of `actions`, inside the window. For a decision that is always in sight, about
 * something that may not be. Call it once the page is drawn; what already fits holds nothing.
 */
export function holdUntilSeen(control: HTMLButtonElement, end: Element | undefined) {
  if (!end) return;
  control.dataset.unread = 'true';
  control.disabled = true;
  const listening = new AbortController();
  // Not only a scroll shows the end: a turned phone, a larger window or a part that closes does too.
  const resized = new ResizeObserver(() => check());
  const stop = () => {
    listening.abort();
    resized.disconnect();
  };
  const check = () => {
    const bar = control.closest('.actions');
    if (!control.isConnected || !bar) return stop();
    const visibleTo = Math.min(bar.getBoundingClientRect().top, window.innerHeight);
    if (end.getBoundingClientRect().bottom > visibleTo + 1) return;
    stop();
    delete control.dataset.unread;
    // While another button of the page runs, that one gives the buttons back.
    control.disabled = control.dataset.held === 'true' || !!view.querySelector('button[data-running="true"]');
  };
  window.addEventListener('scroll', check, { passive: true, signal: listening.signal });
  window.addEventListener('resize', check, { signal: listening.signal });
  resized.observe(view);
  check();
}

/**
 * Keeps `control` disabled while `held`: a field is empty, a box is not ticked, a moment has not
 * come. The page says which, next to it.
 */
export function hold(control: HTMLButtonElement, held: boolean): void {
  if (held) control.dataset.held = 'true';
  else delete control.dataset.held;
  // While another button of the page runs, that one gives the buttons back.
  control.disabled = held || control.dataset.unread === 'true' || !!view.querySelector('button[data-running="true"]');
}

/** How often a page that waits for a moment looks at the clock. */
const TICK_MS = 10_000;

/**
 * Runs `tick` every ten seconds and when the tab comes back into view (`returned`), for as long
 * as `anchor` is on the page. Never while a button runs or a question is open: the page would be
 * drawn again under it. A read that fails is tried again at the next turn.
 */
export function whileShown(anchor: Node, tick: (returned: boolean) => unknown, atOnce = false): void {
  let turning = false;
  const turn = async (returned: boolean) => {
    if (!anchor.isConnected) return stop();
    if (turning || document.hidden || view.querySelector('button[data-running="true"], .confirm')) return;
    turning = true;
    try {
      await tick(returned);
    } catch { /* the next turn tries again */ } finally {
      turning = false;
    }
  };
  const timer = setInterval(() => void turn(false), TICK_MS);
  const back = () => void turn(true);
  const stop = () => {
    clearInterval(timer);
    document.removeEventListener('visibilitychange', back);
  };
  document.addEventListener('visibilitychange', back);
  if (atOnce) void tick(false);
}

/** A row of a checklist: done, or still to do. */
export function checkRow(done: boolean, text: string): HTMLLIElement {
  const item = el('li', '', done ? 'checked' : 'todo');
  if (done) item.append(el('span', t.doneMark, 'visually-hidden'));
  item.append(...textNodes(text));
  return item;
}

/** The code two people compare on a call (guardian-links.ts `checkCode`), and what to do with it. */
export function checkCodeBox(digits: string, note: string, heading = true): HTMLElement {
  const box = el('div', '', 'match');
  if (heading) box.append(el('p', t.checkCodeLabel, 'match-label'));
  const value = raw('p', digits, 'digits');
  value.dir = 'ltr';
  box.append(value, el('p', note, 'note'));
  return box;
}

/** Something that opens on a click: `summary` is always in sight, `inside` once opened. */
export function fold(summary: string | Node, inside: Node[], className = 'fold'): HTMLDetailsElement {
  const node = el('details', '', className);
  const head = el('summary');
  head.append(typeof summary === 'string' ? el('span', summary) : summary);
  const body = el('div', '', 'inside');
  body.append(...inside);
  node.append(head, body);
  return node;
}

/** The sections the user opened, or used while they were open: every action draws the page again, and they stay open. */
const opened = new Set<string>();

/**
 * A part of the account page that opens on a click: its heading is in sight, the rest of `nodes`
 * once opened. `name` keeps it open when the page is drawn again. A section with a warning in it
 * is drawn open, as is one where something waits (`open`): neither is ever behind a click.
 */
export function section(name: string, mark: keyof typeof ICONS, nodes: Node[], open = false): HTMLDetailsElement[] {
  const [heading, ...inside] = nodes;
  if (!heading) return [];
  const node = fold(heading, inside);
  node.querySelector('summary')!.prepend(icon(mark));
  node.open = open || opened.has(name) || !!node.querySelector('.warn:not([hidden])');
  node.querySelector('summary')!.addEventListener('click', () => {
    if (node.open) opened.delete(name);
    else opened.add(name);
  });
  // What an action did is shown where it was asked for, even in a section that was drawn open.
  node.lastElementChild!.addEventListener('click', ({ target }) => {
    if (target instanceof Element && target.closest('button')) opened.add(name);
  });
  return [node];
}

/** Opens the section that holds the element `id`, before a link to it is followed. */
export function reveal(id: string): void {
  const node = document.getElementById(id)?.closest('details');
  if (node) node.open = true;
}

/** Decorative line icons: a coin for a call a spending limit covers, an arrow for any other; the rest for `ring` and `section`. */
const ICONS = {
  clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7.5V12l3 2',
  cross: 'M6 6l12 12M18 6 6 18',
  alert: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7.5V13M12 16.4v.1',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  coin: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zM12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z',
  call: 'M5 12h13M12.5 6.5 18 12l-5.5 5.5',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3A4 4 0 0 0 13 5.300l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.700l1-1',
  image: 'M4 5h16v14H4zM4 16l5-5 4 4 2.5-2.500L20 17M15.5 8.500v.1',
  device: 'M4 5h16v11H4zM9 20h6M12 16v4',
  key: 'M8 11a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM11 12.5 19 4.500M16 7.500l2.5 2.5',
  wallet: 'M4 7h15v12H4zM4 7l11-3v3M15.5 13v.1',
  shield: 'M12 3.5 5 6v5.500c0 4.3 3 7.5 7 9 4-1.5 7-4.7 7-9V6z',
  file: 'M12 4v11M7.5 10.5 12 15l4.5-4.500M5 19.500h14',
  leave: 'M10 4.500H5v15h5M10 12h10M16 8l4 4-4 4',
};

export function icon(name: keyof typeof ICONS): SVGSVGElement {
  return drawing('0 0 24 24', `icon ${name}`, [[ICONS[name]]]);
}

/** An inline SVG that says nothing to a screen reader: each path, with its colour if it has its own. */
function drawing(viewBox: string, className: string, paths: [d: string, fill?: string][]): SVGSVGElement {
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  node.setAttribute('viewBox', viewBox);
  node.setAttribute('class', className);
  node.setAttribute('aria-hidden', 'true');
  for (const [d, fill] of paths) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    if (fill) path.setAttribute('fill', fill);
    node.append(path);
  }
  return node;
}

/** The services' own marks, which their sign-in rules ask for next to "Continue with". */
const MARKS: Record<string, [d: string, fill?: string][]> = {
  google: [
    ['M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.27-4.74 3.27-8.1z', '#4285F4'],
    ['M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84A11 11 0 0 0 12 23z', '#34A853'],
    ['M5.84 14.1a6.6 6.6 0 0 1 0-4.2V7.06H2.18a11 11 0 0 0 0 9.88l3.66-2.84z', '#FBBC05'],
    ['M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1A11 11 0 0 0 2.18 7.06l3.66 2.84C6.71 7.3 9.14 5.38 12 5.38z', '#EA4335'],
  ],
  apple: [['M17.05 12.54c-.03-2.7 2.2-3.99 2.3-4.06-1.25-1.83-3.2-2.08-3.9-2.11-1.66-.17-3.24.98-4.08.98-.84 0-2.14-.95-3.52-.93-1.81.03-3.48 1.05-4.41 2.67-1.88 3.26-.48 8.1 1.35 10.75.9 1.3 1.96 2.75 3.37 2.7 1.35-.05 1.86-.87 3.5-.87 1.63 0 2.09.87 3.52.84 1.45-.02 2.37-1.32 3.26-2.62 1.03-1.5 1.45-2.96 1.47-3.03-.03-.01-2.83-1.09-2.86-4.32zM14.37 4.62c.75-.9 1.25-2.16 1.11-3.41-1.07.04-2.37.71-3.14 1.61-.69.8-1.29 2.08-1.13 3.3 1.2.1 2.42-.6 3.16-1.5z']],
};

export const status = (text: string) => setText(statusLine, text);

/** Where a transaction can be looked at, per network. Compared by value: a chain id may be padded. */
const EXPLORERS: Record<string, string> = {
  [BigInt('0x534e5f4d41494e').toString()]: 'https://voyager.online/tx/',
  [BigInt('0x534e5f5345504f4c4941').toString()]: 'https://sepolia.voyager.online/tx/',
};

/** The network a chain id names, as the pages say it: "Starknet mainnet", "Starknet Sepolia (testnet)". */
export function networkName(chainId: string): string {
  try {
    const value = BigInt(chainId);
    if (value === BigInt('0x534e5f4d41494e')) return t.networkMainnet;
    if (value === BigInt('0x534e5f5345504f4c4941')) return t.networkSepolia;
  } catch { /* not a chain id */ }
  return t.networkOther(ltr(chainId));
}

/**
 * The shortened transaction hash, linked to the network's explorer when there is one for it. The
 * hash keeps its left-to-right order inside a right-to-left sentence.
 */
export function transactionLink(chainId: string, hash: string): Node {
  let explorer: string | undefined;
  try {
    explorer = EXPLORERS[BigInt(chainId).toString()];
  } catch { /* not a chain id: no link */ }
  if (!explorer) {
    const node = el('span');
    node.append(t.transactionWord, ' ', code(short(hash)));
    node.title = hash;
    return node;
  }
  const link = el('a');
  link.append(t.transactionWord, ' ', bdi(short(hash)));
  link.href = `${explorer}${hash}`;
  link.target = '_blank';
  link.rel = 'noreferrer';
  link.title = hash;
  return link;
}

/**
 * Warns before the tab is closed or left while work that must not be interrupted runs (proving,
 * a submission). Returns the function that lifts the warning. Browsers show their own wording.
 */
export function guardLeaving(): () => void {
  const warn = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = '';
  };
  window.addEventListener('beforeunload', warn);
  return () => window.removeEventListener('beforeunload', warn);
}

/** The full value in a code element, with a button that copies it. For the account's address. */
export function copyable(value: string): Node {
  const cell = el('span');
  const copy = button(t.copy, async (): Promise<false> => {
    await navigator.clipboard.writeText(value);
    status(t.addressCopied);
    return false;
  });
  cell.append(code(value), ' ', copy);
  return cell;
}

let done: HTMLElement | null = null;

/**
 * What just succeeded, for the next page to show once: one line, with the transaction linked to
 * the explorer when there was one. Pages that redraw after an action take it with `takeDone`.
 */
export function noteDone(text: string, transaction?: { hash: string; chainId: string }) {
  const node = el('div', '', 'done');
  node.setAttribute('role', 'status');
  const line = el('p', text);
  if (transaction) line.append(' ', transactionLink(transaction.chainId, transaction.hash));
  node.append(line);
  done = node;
}

/**
 * Adds a line under the success line set last, for something worth knowing with it (a hint, not a
 * failure). The line may come after a page has taken the success line and shows it.
 */
export function noteAlsoLater(): (text: string) => void {
  const node = done;
  return (text) => node?.append(el('p', text, 'note'));
}

export function takeDone(): Node | null {
  const node = done;
  done = null;
  return node;
}

/**
 * An error as the page shows it: what happened and what to do next (explain.ts), with the text
 * the error carried under a collapsed "Details" for support. Announced to screen readers.
 */
export function errorNode(error: unknown): HTMLElement {
  const explained = explain(error);
  const box = el('div', '', 'error');
  box.setAttribute('role', 'alert');
  box.append(el('p', explained.title));
  if (explained.detail) box.append(el('p', explained.detail, 'note'));
  if (explained.raw && explained.raw !== explained.title) {
    const details = el('details');
    details.append(el('summary', t.details), code(explained.raw));
    box.append(details);
  }
  return box;
}

/** Removes the errors shown so far: a new one replaces them, so they never stack. */
export function clearErrors() {
  for (const node of view.querySelectorAll('.error[role="alert"]')) node.remove();
}

/**
 * Shows one error, right after the control that was clicked (past the buttons it sits with, so a
 * row of buttons stays together), or at the top of the page when that control is gone. In a bar
 * of `actions` it goes over the buttons, where it does not push them out of the window.
 */
export function showError(error: unknown, near?: Element | null) {
  clearErrors();
  const box = errorNode(error);
  const bar = near?.closest('.actions');
  if (bar && view.contains(bar)) {
    bar.prepend(box);
  } else if (near && view.contains(near)) {
    let anchor: Element = near;
    while (anchor.nextElementSibling instanceof HTMLButtonElement) anchor = anchor.nextElementSibling;
    anchor.after(box);
  } else {
    view.prepend(box);
  }
}

/**
 * "Continue with <service>", the main action of a sign-in. Apple's design rules allow its button in
 * black or white only (style.css); the others share the look of the page.
 */
export function signInButton(via: string, label: string, onClick: () => void | false | Promise<void | false>): HTMLButtonElement {
  const node = button(label, onClick, true);
  node.classList.add(`via-${via}`);
  const mark = MARKS[via];
  if (mark) node.prepend(drawing('0 0 24 24', 'mark', mark));
  return node;
}

/**
 * A button that disables every button on the page while its action runs. An action normally
 * ends by drawing another page or leaving this one. One that does neither (a declined
 * confirmation, a download) returns false, and the buttons work again, but for one that still
 * waits for the page to be read (`holdUntilSeen`) or for something else (`hold`).
 */
export function button(label: string, onClick: () => void | false | Promise<void | false>, primary = false): HTMLButtonElement {
  const node = el('button', label, primary ? 'primary' : '');
  const enable = () => {
    for (const b of view.querySelectorAll('button')) b.disabled = b.dataset.unread === 'true' || b.dataset.held === 'true';
  };
  node.onclick = async () => {
    if (node.dataset.running === 'true') return;
    node.dataset.running = 'true';
    node.setAttribute('aria-busy', 'true');
    for (const b of view.querySelectorAll('button')) b.disabled = true;
    let handedBack = false;
    try {
      if ((await onClick()) === false) handedBack = true;
    } catch (error) {
      status('');
      showError(error, node);
      handedBack = true;
    } finally {
      delete node.dataset.running;
      node.removeAttribute('aria-busy');
    }
    if (handedBack) enable();
  };
  return node;
}

/**
 * Asks the user to confirm, inside the page. Not `window.confirm`: embedded browsers and webviews
 * often suppress native dialogs and answer "cancel" without showing anything, which made these
 * buttons do nothing there. Shown under the button that asked; resolves when one is chosen.
 */
export const ask = async (question: string, yes: string): Promise<boolean> => (await choose(question, [[yes, true]])) ?? false;

/** `ask` with more than one way to say yes, the first the default. Null when the user cancels. */
export function choose<T>(question: string, ways: readonly [label: string, value: T][]): Promise<T | null> {
  // A button whose action already runs is disabled and has lost the focus: it still says so itself.
  const focused = document.activeElement;
  const asker = focused instanceof HTMLButtonElement && view.contains(focused) ? focused : view.querySelector<HTMLButtonElement>('button[data-running="true"]');
  const box = el('div', '', 'confirm');
  box.setAttribute('role', 'alertdialog');
  box.setAttribute('aria-label', t.confirm);
  const text = el('p', question);
  text.id = 'confirm-question';
  box.setAttribute('aria-describedby', text.id);
  const accepts = ways.map(([label], index) => el('button', label, index ? '' : 'primary'));
  const cancel = el('button', t.cancel);
  box.append(text, ...accepts, cancel);
  if (asker) asker.after(box);
  else view.insertBefore(box, view.querySelector(':scope > .on-starknet, :scope > .actions'));
  cancel.focus();
  return new Promise((resolve) => {
    const answer = (value: T | null) => {
      box.remove();
      resolve(value);
      // Focus goes back to the button that asked, once the page has enabled it again (a declined
      // confirmation) and if it is still on the page (an accepted one usually redraws it).
      setTimeout(() => {
        if (asker?.isConnected && !asker.disabled) asker.focus();
      }, 0);
    };
    accepts.forEach((accept, index) => (accept.onclick = () => answer(ways[index]![1])));
    cancel.onclick = () => answer(null);
  });
}

export function table(headers: string[], rows: (string | Node)[][]): HTMLTableElement {
  const node = el('table');
  if (headers.length) {
    const head = el('tr');
    for (const header of headers) head.append(el('th', header));
    node.append(head);
  }
  for (const row of rows) {
    const tr = el('tr');
    for (const cell of row) {
      const td = el('td');
      if (typeof cell === 'string') td.append(...textNodes(cell));
      else td.append(cell);
      tr.append(td);
    }
    node.append(tr);
  }
  return node;
}

/**
 * A machine value (a felt, an address, a hash, a selector, calldata): monospace, and always left
 * to right, isolated from the sentence around it (style.css gives code `unicode-bidi: isolate`).
 */
/** An element whose text is a value as a site or a chain wrote it, never a sentence: see `literal`. */
export function raw<K extends keyof HTMLElementTagNameMap>(tag: K, text: string, className = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  literal(node, text);
  if (className) node.className = className;
  return node;
}

export function code(text: string): HTMLElement {
  const node = raw('code', text);
  node.dir = 'ltr';
  // A whole address or hash takes two lines on a phone (style.css).
  if (text.length > 40) node.classList.add('long');
  return node;
}
/** An address or key as the pages show it: short, with the full value as its title. */
export function addressCode(felt: string): HTMLElement {
  const node = code(short(felt));
  node.classList.add('short');
  node.title = felt;
  return node;
}
export const sameFelt = (a: string, b: string) => BigInt(a) === BigInt(b);

/** A kind of owner as the pages name it: "device key", "passkey", "Starknet wallet", "Ethereum wallet". */
export function ownerKindWords(kind: string): string {
  if (sameFelt(kind, OWNER_KINDS.STARK)) return t.kindDeviceKey;
  if (sameFelt(kind, OWNER_KINDS.WEBAUTHN_P256)) return t.kindPasskey;
  if (sameFelt(kind, OWNER_KINDS.STARK_SNIP12)) return t.kindStarknetWallet;
  if (sameFelt(kind, OWNER_KINDS.EIP191_SECP256K1)) return t.kindEthereumWallet;
  return t.kindUnknown;
}
