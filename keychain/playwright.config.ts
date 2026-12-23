// Browser tests for the keychain. They run the real keychain server and page in Chrome, Firefox
// and WebKit, and replace everything outside it (the chain, the backend, the session registry,
// the pepper service and the issuers) with fakes at the network level. See tests/fakes.ts.
//
//   playwright test                     all three browsers
//   playwright test --project=chrome    one of them
//
// Chrome is the installed one. Firefox and WebKit are Playwright's own builds:
//   playwright install firefox webkit
// WebKit is the engine Safari is built on, not Safari itself.
import { defineConfig, devices } from '@playwright/test';
import { fileURLToPath } from 'node:url';

import { discord } from '@kamui/shared/discord';
const discordTest = process.env.KAMUI_TEST_DISCORD === '1';
const port = discordTest ? '5187' : '5183';
const BUN = process.env.BUN ?? 'bun';

export default defineConfig({
  testDir: './tests',
  ...(discordTest ? { testMatch: '**/discord.spec.ts' } : {}),
  fullyParallel: false,
  workers: 1,
  timeout: 30_000,
  // CI also writes an HTML report and keeps a trace of each failed test, uploaded on failure.
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : [['list']],
  use: {
    baseURL: process.env.KAMUI_TEST_EXTERNAL_ORIGIN ?? `http://localhost:${port}`,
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
    url: `http://localhost:${port}/config.json`,
    reuseExistingServer: false,
    env: {
      PORT: port,
      DISCORD_CLIENT_ID: discordTest ? discord.client : '',
      // The test presets (tests/presets/*.json), in place of the repository's presets/.
      PRESETS_DIR: fileURLToPath(new URL('./tests/presets', import.meta.url)),
      // KEYCHAIN_PROVER=<release> runs the suite against another pinned prover release.
      KEYCHAIN_PROVER: process.env.KEYCHAIN_PROVER ?? '',
      PROVER_EXECUTOR_ADDRESS: '0x123',
      JWK_REGISTRY_ADDRESS: discordTest ? discord.registry : '0x456',
      GOOGLE_CLIENT_ID: 'test-client',
      APPLE_CLIENT_ID: 'test-apple-client',
      RPC_URL: 'http://localhost:5184',
      PEPPER_URL: 'http://localhost:5185',
      POLL_MS: '100',
      KAMUI_ACCOUNT_CLASS_HASH: discordTest ? discord.account : '0x13c5e8166199db99e894da9e55ce642267e5258c42eae8851357747b6201fdc',
      // A class still served but no longer created, for tests/migration.spec.ts (LEGACY_CLASS_HASH in tests/fakes.ts).
      KAMUI_LEGACY_ACCOUNT_CLASS_HASHES: discordTest ? '' : '0x0ac5e8166199db99e894da9e55ce642267e5258c42eae8851357747b6201fdd',
      // /api is answered by the tests before it reaches this address.
      API_URL: 'http://localhost:5186',
    },
  },
});
