// Browser tests for the keychain. They run the real keychain server and page in Chrome, Firefox
// and WebKit, and replace everything outside it (the chain, the backend, the session registry,
// the pepper service and the issuers) with fakes at the network level. See tests/fakes.ts.
//
//   playwright test                     all three browsers
//   playwright test --project=chrome    one of them
//   KAMUI_TEST_DISCORD=1 playwright test   tests/discord.spec.ts, tests/facebook.spec.ts and
//                                          tests/twitch.spec.ts, on a server that offers all three
//
// Chrome is the installed one. Firefox and WebKit are Playwright's own builds:
//   playwright install firefox webkit
// WebKit is the engine Safari is built on, not Safari itself.
import { defineConfig, devices } from '@playwright/test';
import { fileURLToPath } from 'node:url';

const BUN = process.env.BUN ?? 'bun';
const discord = process.env.KAMUI_TEST_DISCORD === '1';

const ONLY_OFFERED = ['**/discord.spec.ts', '**/facebook.spec.ts', '**/twitch.spec.ts'];

export default defineConfig({
  testDir: './tests',
  ...(discord ? { testMatch: ONLY_OFFERED } : { testIgnore: ONLY_OFFERED }),
  fullyParallel: false,
  workers: 1,
  timeout: 30_000,
  // CI also writes an HTML report and keeps a trace of each failed test, uploaded on failure.
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : [['list']],
  use: {
    baseURL: process.env.KAMUI_TEST_EXTERNAL_ORIGIN ?? 'http://localhost:5183',
    headless: true,
    trace: process.env.CI ? 'retain-on-failure' : 'off',
  },
  projects: [
    // The installed Chrome, so nothing has to be downloaded for it. Playwright starts it with
    // --disable-sync; a Chrome enrolled in cloud management (Chrome 159 and 160 on macOS) then
    // crashes about 5 s after start, with or without a page. The profile is a new temporary
    // one that is never signed in, so leaving sync on changes nothing for the tests.
    { name: 'chrome', use: { ...devices['Desktop Chrome'], ...(process.env.KAMUI_TEST_BUNDLED_CHROMIUM ? {} : { channel: 'chrome' }), launchOptions: { ignoreDefaultArgs: ['--disable-sync'], env: { PATH: process.env.PATH!, HOME: process.env.HOME!, LANG: 'C.UTF-8' } } } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
  webServer: process.env.KAMUI_TEST_EXTERNAL_ORIGIN ? undefined : {
    command: `${BUN} run server.ts`,
    url: 'http://localhost:5183/config.json',
    reuseExistingServer: false,
    env: {
      PORT: '5183',
      // The test presets (tests/presets/*.json), in place of the repository's presets/.
      PRESETS_DIR: fileURLToPath(new URL('./tests/presets', import.meta.url)),
      // KEYCHAIN_PROVER=<release> runs the suite against another pinned prover release.
      KEYCHAIN_PROVER: process.env.KEYCHAIN_PROVER ?? '',
      PROVER_EXECUTOR_ADDRESS: '0x123',
      JWK_REGISTRY_ADDRESS: '0x456',
      GOOGLE_CLIENT_ID: 'test-client',
      APPLE_CLIENT_ID: 'test-apple-client',
      DISCORD_CLIENT_ID: discord ? 'test-discord-client' : '',
      FACEBOOK_CLIENT_ID: discord ? '1111111111111111' : '',
      TWITCH_CLIENT_ID: discord ? 'test-twitch-client' : '',
      RPC_URL: 'http://localhost:5184',
      PEPPER_URL: 'http://localhost:5185',
      POLL_MS: '100',
      // All three classes are ones sdk/src/pending-recovery.ts knows, so a pending recovery can be read.
      KAMUI_ACCOUNT_CLASS_HASH: '0x617c76d33e18b19a99a49333a9af850dddd6e790cddaf83ec20d11840b3a2a8',
      // A class still served but no longer created, for tests/migration.spec.ts (LEGACY_CLASS_HASH in tests/fakes.ts),
      // and version 2 of the class, for tests/waiting-period.spec.ts (CLASS_V2 there).
      KAMUI_LEGACY_ACCOUNT_CLASS_HASHES: '0x10af11fa59a86e922eb295d89e70b49f98ef23a5afdab11ba0fa25b0e6152d0,0x4be940c43237f2bc4a963378e4fbafaf9cdbee13bf7202a6f9e87729f0ef5ba',
      // tests/nfts.spec.ts. Generic, so that no other setting can win over it.
      NFT_COLLECTIONS: 'erc721:0x721a,erc1155:0x1155a',
      // /api is answered by the tests before it reaches this address.
      API_URL: 'http://localhost:5186',
      // The Arabic table awaits its native review and is off by default; the tests exercise it
      // as the right-to-left case (tests/locale.spec.ts).
      KAMUI_UNREVIEWED_LOCALES: 'ar',
    },
  },
});
