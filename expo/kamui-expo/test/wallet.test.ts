// The whole trip, with the real SDK on both ends: the app's request goes through the start page's
// own rules and the keychain's own request parser, and the answer comes back as a link.
import { beforeEach, expect, test } from 'bun:test';
import {
  fragmentId,
  parseConnectRequest,
  parseExecuteRequest,
  parseSignMessageRequest,
  resultUrl,
} from '@starknetfoundation/kamui-sdk';
import type { ProviderInterface } from 'starknet';
import { kamuiAppPages } from '../src/server';
import { phone } from './native';

const { KamuiExpoWallet } = await import('../src/index');
const { answerFragment, proofIn } = await import('../src/browser');

const ORIGIN = 'https://mygame.example';
const GAME = '0x111';
const CHAIN = '0x534e5f5345504f4c4941';
const pages = kamuiAppPages({
  keychainUrl: 'https://sepolia.kamui.page',
  appName: 'My game',
  ios: { appId: 'TEAM.example.mygame' },
  android: { packageName: 'example.mygame', sha256CertFingerprints: ['AA:BB'] },
});

/** The phone's browser, with its cookies, asking for a start page as `headers` say. */
function browserOnPhone() {
  const jar = { cookie: '', pairings: 0 };
  const visit = (url: string, headers: Record<string, string>) => {
    const sent: Record<string, string> = { ...headers };
    if (jar.cookie) sent.cookie = jar.cookie;
    if (phone.os === 'android') sent['sec-ch-ua-platform'] = '"Android"';
    const response = pages(new Request(url.split('#')[0]!, { headers: sent }))!;
    const cookie = response.headers.get('set-cookie');
    if (cookie) jar.cookie = cookie.split(';')[0]!;
    return response;
  };
  const arrive = (url: string, headers: Record<string, string>) => {
    const response = visit(url, headers);
    if (response.status !== 302) {
      if (response.status !== 200) throw new Error('refused by the start page');
      return null;
    }
    jar.pairings++;
    return { type: 'success', url: `${ORIGIN}${response.headers.get('location')}` };
  };
  return { jar, visit, arrive };
}
let browser = browserOnPhone();

/** An account with a live session and every nonce free. */
const provider = {
  async callContract({ entrypoint }: { entrypoint: string }) {
    if (entrypoint === 'get_session_data') return ['0xee6b2800', '0xa', '0x0', '0x1']; // valid until 4,000,000,000
    return entrypoint === 'get_session_nonce_base' ? ['0x1000'] : ['0x1'];
  },
} as unknown as ProviderInterface;

const wallet = (options = {}) =>
  new KamuiExpoWallet({
    domain: 'mygame.example',
    provider,
    session: () => ({ validUntil: 4_000_000_000, maxCalls: 10, calls: [{ to: GAME, entrypoint: 'ping' }] }),
    ...options,
  });

/** What the start page hands to the keychain. Throws where either would refuse. */
function keychainReads(url: string, headers: Record<string, string>) {
  const { pathname, hash } = new URL(url);
  if (browser.visit(url, headers).status !== 200) throw new Error('refused by the start page');
  if (pathname.endsWith('/connect')) return parseConnectRequest(hash, `${ORIGIN}/`)!;
  if (pathname.endsWith('/execute')) return parseExecuteRequest(hash, `${ORIGIN}/`)!;
  return parseSignMessageRequest(hash, `${ORIGIN}/`)!;
}
type Reply = Record<string, unknown>;
const connected: Reply = { ok: true, account: '0xacc', chainId: CHAIN, classHash: '0xc1a55' };
const answerUrl = (url: string, headers: Record<string, string>, reply: Reply) => {
  const request = keychainReads(url, headers);
  return resultUrl(request, { v: 1, id: request.id, ...reply } as never);
};
const replyWith = (reply: Reply) => async (url: string, headers: Record<string, string>) => ({
  type: 'success',
  url: answerUrl(url, headers, reply),
});

beforeEach(() => {
  phone.reset();
  browser = browserOnPhone();
  phone.arrive = browser.arrive;
});

test('connects through the start page and keeps the session in secure storage', async () => {
  phone.browse = replyWith(connected);
  const app = wallet();
  expect(await app.resume()).toBeNull();
  const connection = await app.connect();
  expect(connection.account).toBe('0xacc');

  const [opening] = phone.openings;
  expect(opening!.url.startsWith(`${ORIGIN}/kamui/start/connect#kamui=`)).toBe(true);
  expect(opening!.redirectUrl).toBe(`${ORIGIN}/kamui/return`);
  expect(opening!.options.preferUniversalLinks).toBe(true);
  expect(opening!.options.createTask).toBe(false);
  expect(opening!.options.preferEphemeralSession).toBeUndefined();
  expect(opening!.url).not.toContain(connection.session.privateKey);

  // Another start of the app.
  const again = await wallet().resume();
  expect(again?.session.privateKey).toBe(connection.session.privateKey);
});

test('writes no key to the phone before the user has approved', async () => {
  phone.browse = async () => {
    expect([...phone.storage.keys()].filter((key) => key.includes('connection'))).toEqual([]);
    return { type: 'cancel' };
  };
  await expect(wallet().connect()).rejects.toMatchObject({ code: 'CLOSED' });
  expect([...phone.storage.keys()].filter((key) => key.includes('connection'))).toEqual([]);
});

test('signs session calls without the browser, each with its own nonce', async () => {
  phone.browse = replyWith(connected);
  const sent: string[] = [];
  const app = wallet({
    sponsor: async (call: { calldata: string[] }) => {
      sent.push(call.calldata[1]!);
      return '0xabc';
    },
  });
  await app.connect();
  const ping = { contractAddress: GAME, entrypoint: 'ping', calldata: [] };
  await Promise.all([app.execute(ping), app.execute(ping)]);
  expect(sent.map(BigInt)).toEqual([0x1000n, 0x1001n]);
  expect(phone.openings).toHaveLength(1);
  await expect(app.execute({ ...ping, entrypoint: 'burn' })).rejects.toMatchObject({ code: 'OUT_OF_SCOPE' });
});

test('iOS: proves the app to its domain once, and again when the browser forgot', async () => {
  phone.browse = replyWith(connected);
  const app = wallet();
  await app.connect();
  expect(browser.jar.pairings).toBe(1);
  await app.renew();
  expect(browser.jar.pairings).toBe(1);

  browser.jar.cookie = '';
  await app.renew();
  expect(browser.jar.pairings).toBe(2);
  expect(phone.openings).toHaveLength(3);
});

test('iOS: says so when the browser keeps no cookie, and does not go round in circles', async () => {
  phone.arrive = (url, headers) => {
    browser.jar.cookie = '';
    return browser.arrive(url, headers);
  };
  await expect(wallet().connect()).rejects.toMatchObject({ code: 'BROWSER_FAILED' });
  expect(browser.jar.pairings).toBe(2);
  expect(phone.openings).toHaveLength(0);
});

test('Android: goes straight to the keychain', async () => {
  phone.os = 'android';
  phone.version = 35;
  phone.browse = replyWith(connected);
  await wallet().connect();
  expect(browser.jar.pairings).toBe(0);
});

test('renews under the same key', async () => {
  phone.browse = replyWith(connected);
  const app = wallet();
  const { session } = await app.connect();
  expect((await app.renew()).session.privateKey).toBe(session.privateKey);
  expect(phone.openings).toHaveLength(2);
});

test('has a transaction approved and a message signed by the owner', async () => {
  phone.browse = replyWith(connected);
  const app = wallet();
  await app.connect();
  phone.browse = replyWith({ ok: true, transactionHash: '0xdef' });
  expect(await app.approveInKeychain([{ contractAddress: GAME, entrypoint: 'burn', calldata: [] }])).toEqual({
    transactionHash: '0xdef',
  });

  phone.browse = replyWith({ ok: true, account: '0xacc', chainId: CHAIN, signature: ['0x1', '0x2'] });
  const typedData = {
    types: {
      StarknetDomain: ['name', 'version', 'chainId', 'revision'].map((name) => ({ name, type: 'shortstring' })),
      SignIn: [{ name: 'nonce', type: 'felt' }],
    },
    primaryType: 'SignIn',
    domain: { name: 'My game', version: '1', chainId: 'SN_SEPOLIA', revision: '1' },
    message: { nonce: '0x1234' },
  };
  expect((await app.signMessage(typedData)).signature).toEqual(['0x1', '0x2']);
});

test("a refusal is the keychain's own reason", async () => {
  phone.browse = replyWith({ ok: false, error: 'denied by the user' });
  await expect(wallet().connect()).rejects.toThrow('denied by the user');
});

test('Android: takes an answer that arrives after the browser looked closed', async () => {
  phone.os = 'android';
  phone.version = 35;
  phone.browse = async (url, headers) => {
    const link = answerUrl(url, headers, connected);
    setTimeout(() => {
      for (const listener of phone.links) listener({ url: link });
    }, 800);
    return { type: 'dismiss' };
  };
  expect((await wallet().connect()).account).toBe('0xacc');
  expect(phone.links.size).toBe(0);
});

/** Android: the app is in front with the keychain in a small window. `approve` answers from there. */
function minimised(reply: Reply = connected) {
  phone.os = 'android';
  phone.version = 35;
  const approvals: (() => void)[] = [];
  phone.browse = async (url, headers) => {
    const link = answerUrl(url, headers, reply);
    approvals.push(() => {
      for (const listener of [...phone.links]) listener({ url: link });
    });
    return { type: 'dismiss' };
  };
  return approvals;
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

test('Android: an approval in a minimised tab connects the wallet after CLOSED', async () => {
  const approvals = minimised();
  const app = wallet();
  const accounts: unknown[] = [];
  app.on('accountsChanged', (list: unknown) => accounts.push(list));
  const first = app.connect();
  expect(app.connect()).toBe(first);
  await expect(first).rejects.toMatchObject({ code: 'CLOSED' });
  expect(app.connection).toBeNull();

  approvals[0]!();
  await settled();
  expect(app.connection?.account).toBe('0xacc');
  expect(accounts).toEqual([['0xacc']]);
  expect((await wallet().resume())?.session.privateKey).toBe(app.connection!.session.privateKey);
  expect(phone.links.size).toBe(0);
});

test('Android: a new connect ends the wait for the minimised tab', async () => {
  const approvals = minimised();
  const app = wallet();
  await expect(app.connect()).rejects.toMatchObject({ code: 'CLOSED' });
  const again = app.connect();
  await settled();
  expect(phone.openings).toHaveLength(2);
  approvals[0]!();
  await settled();
  expect(app.connection).toBeNull();
  approvals[1]!();
  expect((await again).account).toBe('0xacc');
});

test('Android: disconnect ends the wait too, and a late transaction does not count', async () => {
  const approvals = minimised();
  const app = wallet();
  await expect(app.connect()).rejects.toMatchObject({ code: 'CLOSED' });
  app.disconnect();
  approvals[0]!();
  await settled();
  expect(app.connection).toBeNull();
  expect(phone.links.size).toBe(0);

  phone.browse = replyWith(connected);
  await app.connect();
  const late = minimised({ ok: true, transactionHash: '0xdef' });
  const burn = [{ contractAddress: GAME, entrypoint: 'burn', calldata: [] }];
  await expect(app.approveInKeychain(burn)).rejects.toMatchObject({ code: 'CLOSED' });
  late[0]!();
  await settled();
  expect(app.lastApproved).toBeNull();
}, 15_000);

test('Android: a slow sponsor does not turn an approved transaction into CLOSED', async () => {
  phone.browse = replyWith(connected);
  const app = wallet({ sponsor: () => new Promise((resolve) => setTimeout(() => resolve('0xabc'), 2500)) });
  await app.connect();
  phone.os = 'android';
  phone.version = 35;
  // An owner-signed call, for the app to send: anyone may, one call, a two-felt signature.
  const calldata = [
    '0x414e595f43414c4c4552',
    '0x1',
    '0x0',
    '0xffffffff',
    '0x1',
    GAME,
    '0x1',
    '0x0',
    '0x2',
    '0x1',
    '0x1',
  ];
  phone.browse = replyWith({ ok: true, account: '0xacc', calldata });
  const burn = [{ contractAddress: GAME, entrypoint: 'burn', calldata: [] }];
  expect(await app.approveInKeychain(burn)).toEqual({ transactionHash: '0xabc' });
}, 15_000);

test('disconnect ends a connect under way, and the next connect opens the browser again', async () => {
  let opened = () => {};
  const open = new Promise<void>((resolve) => {
    opened = resolve;
  });
  phone.browse = () => {
    opened();
    return new Promise(() => {});
  };
  const app = wallet();
  const first = app.connect();
  await open;
  app.disconnect();
  phone.browse = replyWith(connected);
  const second = app.connect();
  await expect(first).rejects.toMatchObject({ code: 'ABORTED' });
  expect((await second).account).toBe('0xacc');
  expect(app.connection?.account).toBe('0xacc');
});

test('disconnect right after connect: the browser does not open', async () => {
  phone.browse = replyWith(connected);
  const app = wallet();
  const first = app.connect();
  app.disconnect();
  await expect(first).rejects.toMatchObject({ code: 'ABORTED' });
  expect(phone.openings).toHaveLength(0);
  expect(app.connection).toBeNull();
});

test('Android: a forged link does not answer, nor use up the request', async () => {
  phone.os = 'android';
  phone.version = 35;
  phone.browse = async (url, headers) => {
    const real = answerUrl(url, headers, connected);
    const request = keychainReads(url, headers);
    const forged = { v: 1, ok: true, account: '0xbad', chainId: CHAIN, classHash: '0x1' };
    const links = [
      resultUrl(request, { ...forged, id: '0x1' } as never),
      resultUrl({ redirectUri: `${ORIGIN}/kamui/returned?kamui_popup=1` }, { ...forged, id: request.id } as never),
      `${request.redirectUri}#kamui=%%%`,
      real,
    ];
    await Promise.resolve(); // a link never arrives while the browser is still being opened
    for (const link of links) for (const listener of phone.links) listener({ url: link });
    return { type: 'dismiss' };
  };
  expect((await wallet().connect()).account).toBe('0xacc');
});

test('only the exact return address carries a proof', () => {
  const proof = 'ab'.repeat(32);
  expect(proofIn(`${ORIGIN}/kamui/return#kamui-app=${proof}`, ORIGIN)).toBe(proof);
  for (const url of [
    `https://evil.example/kamui/return#kamui-app=${proof}`,
    `${ORIGIN}/kamui/return?x=1#kamui-app=${proof}`,
    `${ORIGIN}/kamui/return#kamui-app=${proof}0`,
    `${ORIGIN}/kamui/return#kamui=${proof}`,
  ]) {
    expect(proofIn(url, ORIGIN)).toBeNull();
  }
});

test('only the exact return address carries an answer', () => {
  const good = `${ORIGIN}/kamui/return?kamui_popup=1#kamui=abc`;
  expect(answerFragment(good, ORIGIN)).toBe('#kamui=abc');
  for (const url of [
    'https://mygame.example.evil.example/kamui/return?kamui_popup=1#kamui=abc',
    'https://user@mygame.example/kamui/return?kamui_popup=1#kamui=abc',
    'http://mygame.example/kamui/return?kamui_popup=1#kamui=abc',
    `${ORIGIN}/kamui/return#kamui=abc`,
    `${ORIGIN}/kamui/return?kamui_popup=1&x=1#kamui=abc`,
    `${ORIGIN}/kamui/return?kamui_popup=1`,
    'mygame://kamui/return?kamui_popup=1#kamui=abc',
    'not an address',
  ]) {
    expect(answerFragment(url, ORIGIN)).toBeNull();
  }
});

test('refuses an iOS that cannot return through https, before opening anything', async () => {
  phone.version = '17.3';
  await expect(wallet().connect()).rejects.toMatchObject({ code: 'UNSUPPORTED_OS' });
  expect(phone.openings).toHaveLength(0);
});

test('says why the browser did not open, and can be tried again', async () => {
  phone.browse = async () => {
    throw new Error('origin verification timed out');
  };
  const app = wallet();
  await expect(app.connect()).rejects.toMatchObject({ code: 'BROWSER_FAILED' });
  phone.browse = replyWith(connected);
  expect((await app.connect()).account).toBe('0xacc');
});

test('stops waiting and closes the browser on a timeout or an abort', async () => {
  phone.browse = () => new Promise(() => {});
  await expect(wallet({ timeoutMs: 20 }).connect()).rejects.toMatchObject({ code: 'TIMEOUT' });
  const abort = new AbortController();
  const waiting = wallet({ signal: abort.signal }).connect();
  setTimeout(() => abort.abort(), 20);
  await expect(waiting).rejects.toMatchObject({ code: 'ABORTED' });
  expect(phone.dismissed).toBe(2);
});

test('takes a host name only', () => {
  for (const domain of ['https://mygame.example', 'mygame.example/x', 'localhost', 'MyGame.example', 'a@b.example']) {
    expect(() => wallet({ domain })).toThrow('domain');
  }
  expect(fragmentId('#kamui=')).toBeNull();
});
