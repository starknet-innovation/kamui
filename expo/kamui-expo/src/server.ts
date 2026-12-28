// The pages and files an app serves on its own domain, as one function from a Request to a
// Response (Bun, Deno, Workers, Next.js route handlers). It keeps nothing and reads no secret.
import { APP_HEADER, PROOF, PROOF_FRAGMENT, RETURN_PATH, START_PATH } from './paths.js';

export type AppPagesOptions = {
  /** `https://sepolia.kamui.page` or `https://keychain.kamui.page`. */
  keychainUrl: string;
  /** Shown on the pages. */
  appName: string;
  ios?: {
    /** `<team id>.<bundle id>`. */
    appId: string;
  };
  android?: {
    packageName: string;
    /** SHA-256 fingerprints of the signing certificates, as `AB:CD:…`. */
    sha256CertFingerprints: string[];
  };
};

/** What `/.well-known/apple-app-site-association` must hold: merge it if you already serve one. */
export function appleAppSiteAssociation(appId: string) {
  // No `applinks`: only the browser session the app itself opened may hand it an answer, never a
  // link opened from elsewhere.
  return { webcredentials: { apps: [appId] } };
}

/** What `/.well-known/assetlinks.json` must hold: append it if you already serve one. */
export function assetLinks(packageName: string, sha256CertFingerprints: string[]) {
  return [
    {
      // The first opens the return address in the app; the second lets the app send APP_HEADER.
      relation: ['delegate_permission/common.handle_all_urls', 'delegate_permission/common.use_as_origin'],
      target: {
        namespace: 'android_app',
        package_name: packageName,
        sha256_cert_fingerprints: sha256CertFingerprints,
      },
    },
  ];
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
/** A JavaScript string literal that cannot end the script element it is in. */
const literal = (text: string) => JSON.stringify(text).replace(/</g, '\\u003c');

function page(status: number, appName: string, text: string, body = '', script = ''): Response {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))));
  const title = escapeHtml(appName);
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${title}</title><h1>${title}</h1><p>${escapeHtml(text)}</p>${body}
${script ? `<script nonce="${nonce}">${script}</script>` : ''}</html>`;
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      // The keychain refuses a request without a referrer, and needs no more than the origin.
      'referrer-policy': 'origin',
      // A cached start page would answer a request that has no APP_HEADER.
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

const json = (value: unknown) =>
  new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

const KINDS = ['connect', 'execute', 'sign'];

// `__Host-`: no other subdomain can set it, so nobody can plant a proof of their own.
const PROOF_COOKIE = '__Host-kamui-app';

/** The proof this browser holds, or null. */
function heldProof(request: Request): string | null {
  for (const pair of (request.headers.get('cookie') ?? '').split(';')) {
    const [name, value = ''] = pair.trim().split('=');
    if (name === PROOF_COOKIE && PROOF.test(value)) return value;
  }
  return null;
}

/**
 * Gives this browser a proof, and sends the same one to the return address, which iOS hands to
 * the app tied to this domain and to no other. An app that is not gets nothing: the user sees the
 * return page. One made on another phone does not help it either, as this browser holds another.
 */
function pair(request: Request): Response {
  const proof =
    heldProof(request) ??
    Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return new Response(null, {
    status: 302,
    headers: {
      // A fragment: it reaches no server and no log.
      location: `${RETURN_PATH}${PROOF_FRAGMENT}${proof}`,
      'set-cookie': `${PROOF_COOKIE}=${proof}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=34560000`,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    },
  });
}

/**
 * Answers the requests that belong to Kamui, and null for every other: serve those as you did.
 *
 * The start page passes a request on to the keychain under this domain's name. Were it to do so
 * for anyone, a link could ask your users, in your name, to approve a session key that somebody
 * else holds, or a transaction. So it only serves the app itself:
 *
 *   - An Android browser sends APP_HEADER only for the app that assetlinks.json names.
 *   - iOS sends it for any app, so there it must hold the proof of `pair`.
 */
export function kamuiAppPages(options: AppPagesOptions): (request: Request) => Response | null {
  const keychain = new URL(options.keychainUrl);
  if (keychain.protocol !== 'https:' && keychain.hostname !== 'localhost') {
    throw new Error('kamui: keychainUrl must be https');
  }
  const { appName, ios, android } = options;

  const start = (request: Request, kind: string): Response => {
    const header = request.headers.get(APP_HEADER);
    // Set by the browser itself: iOS lets no app add a header that starts with `sec-`, so an app
    // there cannot pass for one on Android. Chrome on Android says "Linux" when set to desktop
    // sites. Not any value: an iPhone app running on a Mac can open Chrome there, which says "macOS".
    const platform = request.headers.get('sec-ch-ua-platform');
    const isAndroid = android !== undefined && (platform === '"Android"' || platform === '"Linux"');
    if (header !== null && !isAndroid && ios) {
      if (!PROOF.test(header) || header !== heldProof(request)) return pair(request);
    } else if (header === null || !isAndroid) {
      return page(403, appName, `This page opens from the ${appName} app. If you followed a link here, close it.`);
    }
    // `replace`: going back from the keychain should not land here and bounce forward again.
    const script = `location.replace(${literal(`${keychain.origin}/${kind}`)} + location.hash);`;
    return page(200, appName, 'Opening Kamui…', '', script);
  };

  const back = (): Response => {
    if (!android) return page(200, appName, 'You can close this page and go back to the app.');
    // Chrome opens an app only after a tap, and the keychain may answer long after the last one. An
    // intent address names the package, so no other app can receive the answer.
    const intent = `;scheme=https;package=${encodeURIComponent(android.packageName)};end`;
    const script = `const link = document.getElementById('back');
if (location.hash.startsWith('#kamui=')) {
  link.href = 'intent://' + location.host + location.pathname + location.search + location.hash + '#Intent' + ${literal(intent)};
  document.querySelector('p').textContent = ${literal(`Kamui has finished. ${appName} gets your answer when you go back to it.`)};
} else link.remove();`;
    return page(
      200,
      appName,
      'Almost done.',
      `<p><a id="back">Tap to go back to ${escapeHtml(appName)}</a></p>`,
      script,
    );
  };

  return (request) => {
    if (request.method !== 'GET') return null;
    const { pathname } = new URL(request.url);
    if (pathname === RETURN_PATH) return back();
    if (pathname.startsWith(`${START_PATH}/`)) {
      const kind = pathname.slice(START_PATH.length + 1);
      return KINDS.includes(kind) ? start(request, kind) : null;
    }
    if (ios && pathname === '/.well-known/apple-app-site-association') return json(appleAppSiteAssociation(ios.appId));
    if (android && pathname === '/.well-known/assetlinks.json') {
      return json(assetLinks(android.packageName, android.sha256CertFingerprints));
    }
    return null;
  };
}
