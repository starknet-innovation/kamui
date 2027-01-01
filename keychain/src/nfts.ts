// The "NFTs" part of the account page: what the account holds in the collections Kamui lists, and
// sending one. Nothing is read before the user asks, and an NFT leaves only after a screen that
// shows the collection, the NFT and the full recipient address.
import type { NftCollection } from '@kamui/shared/nft-collections';
import { KamuiReader } from '../../sdk/src';
import { config, provider } from './context';
import type { HomeAccount } from './home-controller';
import {
  nftTransferCall,
  parseRecipient,
  parseWhole,
  readHeld,
  readHolding,
  recipientIsAccount,
  type Holding,
  type Nft,
} from './nft-reads';
import { isolate, ltr, plainText } from './bidi';
import { t } from './i18n';
import { sendOnce } from './submissions';
import {
  actions,
  addressCode,
  button,
  code,
  el,
  networkName,
  noteDone,
  show,
  stacked,
  status,
  table,
  title,
} from './ui';

type Page = Pick<HomeAccount, 'signing' | 'record'>;
/** One NFT, or some units of one, about to be sent. */
type Chosen = { collection: NftCollection; name: string; nft: Nft };

function textInput(id: string, labelText: string, placeholder = ''): { input: HTMLInputElement; nodes: Node[] } {
  const input = el('input');
  input.type = 'text';
  input.id = id;
  input.placeholder = placeholder;
  // An address, an ID or an amount: left to right in every language.
  input.dir = 'ltr';
  input.autocomplete = 'off';
  input.spellcheck = false;
  const label = el('label', labelText);
  label.htmlFor = id;
  return { input, nodes: [label, input] };
}

/** Empty when Kamui lists no collection on this network. `back` draws the account page again. */
export function nftSection(page: Page, sendingPaid: boolean, back: () => Promise<void>): Node[] {
  const collections = config.nftCollections ?? [];
  if (!collections.length) return [];
  const heading = el('h2', t.nftHeading);
  heading.id = 'nfts';
  const list = el('div');
  const load = button(t.nftShow, async (): Promise<false> => {
    status(t.nftReadingAll);
    const holdings = await Promise.all(
      collections.map((collection) => readHolding(provider, collection, page.record.account)),
    );
    status('');
    list.replaceChildren(...holdingNodes(page, holdings, sendingPaid, back));
    load.textContent = t.nftReadAgain;
    return false;
  });
  return [heading, el('p', t.nftNote, 'note'), load, list];
}

function holdingNodes(page: Page, holdings: Holding[], sendingPaid: boolean, back: () => Promise<void>): Node[] {
  // An ERC-1155 collection cannot say how many NFTs an account holds, and an older one may announce
  // transfers in a form Kamui does not know: there, an NFT can always be looked for by its ID.
  const searchable = (holding: Holding) =>
    !!holding.nfts && sendingPaid && (holding.incomplete || holding.collection.standard === 'erc1155');
  // A collection with nothing in it is left out, but not one that may hold more than was found.
  const shown = holdings.filter((holding) => holding.incomplete || holding.nfts?.length || searchable(holding));
  if (!shown.length) return [el('p', t.nftNone)];
  return shown.map((holding, index) => {
    const { collection, name, nfts, incomplete } = holding;
    const box = el('div', '', 'contract');
    box.append(el('p', isolate(name), 'contract-name'), addressCode(collection.address));
    const send = (nft: Nft) => {
      const node = button(t.nftSend, () => showNftForm(page, { collection, name, nft }, back));
      node.setAttribute('aria-label', plainText(t.nftSendOne(name, String(nft.id))));
      return node;
    };
    if (nfts?.length) {
      const amounts = collection.standard === 'erc1155';
      box.append(
        table(
          [t.nftRowId, ...(amounts ? [t.nftRowAmount] : []), ...(sendingPaid ? [''] : [])],
          nfts.map((nft) => [
            code(String(nft.id)),
            ...(amounts ? [String(nft.amount)] : []),
            ...(sendingPaid ? [send(nft)] : []),
          ]),
        ),
      );
    }
    if (!nfts) box.append(el('p', t.nftCollectionUnread, 'warn'));
    if (nfts && incomplete) box.append(el('p', t.nftMayHoldMore, 'note'));
    else if (!nfts?.length && searchable(holding)) box.append(el('p', t.nftNoneHere, 'note'));
    if (searchable(holding)) box.append(...byId(page, collection, name, `nft-id-${index}`, back));
    return box;
  });
}

/** Reaching an NFT the list does not have, by its id. */
function byId(page: Page, collection: NftCollection, name: string, inputId: string, back: () => Promise<void>): Node[] {
  const { input, nodes } = textInput(inputId, t.nftIdNotListed);
  return [
    ...nodes,
    button(t.nftFind, async () => {
      const id = parseWhole(input.value);
      if (id === null) throw new Error(t.nftIdNotWhole);
      status(t.nftReadingOne);
      const amount = await readHeld(provider, collection, page.record.account, id);
      if (!amount) throw new Error(t.nftNotHeld);
      showNftForm(page, { collection, name, nft: { id, amount } }, back);
    }),
  ];
}

/** Who gets it, and how many. */
function showNftForm(page: Page, chosen: Chosen, back: () => Promise<void>, typed = '') {
  const { collection, name, nft } = chosen;
  const recipient = textInput('nft-recipient', t.nftRecipient, '0x…');
  recipient.input.value = typed;
  const several = nft.amount > 1n;
  const amount = textInput('nft-amount', t.nftAmountHeld(ltr(String(nft.amount))));
  amount.input.inputMode = 'numeric';
  amount.input.value = '1';
  show(
    title(t.nftSendHeading),
    table(
      [],
      [
        [t.nftRowCollection, isolate(name)],
        [t.nftRowId, code(String(nft.id))],
      ],
    ),
    ...recipient.nodes,
    ...(several ? amount.nodes : []),
    actions(
      button(t.cancel, back),
      button(
        t.nftReview,
        async () => {
          const to = parseRecipient(recipient.input.value, page.record.account, collection.address);
          const count = several ? parseWhole(amount.input.value) : 1n;
          if (!count || count > nft.amount) throw new Error(t.nftAmountWrong(ltr(String(nft.amount))));
          status(t.nftCheckingAddress);
          const isAccount = await recipientIsAccount(provider, to);
          showNftApproval(page, chosen, { id: nft.id, amount: count }, to, isAccount, back);
        },
        true,
      ),
    ),
  );
  recipient.input.focus();
}

/** The last screen: everything that will happen, with the addresses in full. */
function showNftApproval(
  page: Page,
  chosen: Chosen,
  sent: Nft,
  to: string,
  isAccount: boolean,
  back: () => Promise<void>,
) {
  const { signing, record } = page;
  const { collection, name } = chosen;
  const [shownName, shownId] = [isolate(name), ltr(String(sent.id))];
  const done =
    sent.amount > 1n ? t.nftSentSome(ltr(String(sent.amount)), shownName, shownId) : t.nftSent(shownName, shownId);
  // One identity for this screen: pressing Approve again after a lost answer checks the first
  // attempt and never sends a second one (src/submissions.ts).
  const request = { kind: 'execute' as const, id: crypto.randomUUID(), redirectUri: `${location.origin}/` };
  const collectionCell = el('span', `${isolate(name)} `);
  collectionCell.append(code(collection.address));
  show(
    title(t.nftApproveHeading),
    el('p', t.nftApproveWarning, 'warn'),
    ...(isAccount ? [] : [el('p', t.nftNotAnAccount, 'warn')]),
    table(
      [],
      [
        [t.nftRowCollection, collectionCell],
        [t.nftRowId, code(String(sent.id))],
        ...(collection.standard === 'erc1155'
          ? [[t.nftRowAmount, t.nftAmountOfHeld(ltr(String(sent.amount)), ltr(String(chosen.nft.amount)))]]
          : []),
        [t.rowTo, code(to)],
        [t.nftRowFrom, addressCode(record.account)],
        [t.rowNetwork, networkName(record.chainId)],
        [t.nftRowFee, t.nftFeePaid],
      ],
    ),
    stacked(
      button(
        t.approve,
        async () => {
          const { transaction, markAnswered } = await sendOnce(
            record,
            request,
            signing,
            new KamuiReader(provider, record.account),
            [nftTransferCall(collection, record.account, to, sent)],
            `${config.apiUrl}/wallet/sponsor`,
            t.nftSending,
            'transaction',
          );
          await markAnswered();
          // The collection's own word, read after the transfer. A failed read changes nothing.
          const left = await readHeld(provider, collection, record.account, sent.id).catch(() => null);
          if (collection.standard === 'erc721' && left) throw new Error(t.nftStillHere);
          noteDone(done, transaction ? { hash: transaction, chainId: record.chainId } : undefined);
          await back();
        },
        true,
      ),
      button(t.nftChange, () => showNftForm(page, chosen, back, to)),
      button(t.cancel, back),
    ),
  );
}
