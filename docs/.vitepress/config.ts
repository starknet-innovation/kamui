import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vitepress';
import { writeLlmsFiles } from './llms';

// GitHub Pages serves a project site under /<repo>/. Override with DOCS_BASE for a custom domain.
const base = process.env.DOCS_BASE || '/kamui/';
// Where the site is served, for the absolute links in llms.txt.
const siteUrl = process.env.DOCS_SITE_URL || 'https://starknet-innovation.github.io';

export default defineConfig({
  title: 'Kamui',
  description: 'Embedded Starknet wallet with social login, session keys and sponsored transactions.',
  base,
  cleanUrls: true,
  lastUpdated: true,
  // docs/legal is the beta's terms and privacy notice, not developer docs; snippets/ are included
  // into pages as snippets.
  srcExclude: ['legal/**', 'snippets/**', 'README.md'],
  head: [
    ['meta', { name: 'theme-color', content: '#0a0a0b' }],
    ['link', { rel: 'icon', href: `${base}starknet-symbol.svg`, type: 'image/svg+xml' }],
  ],
  appearance: 'dark',
  // The home page is React (see theme/landing); Tailwind styles it, esbuild compiles its JSX.
  vite: {
    plugins: [tailwindcss()],
    esbuild: { jsx: 'automatic' },
    // framer-motion ships "use client" directives; Rollup warns once per file and drops them.
    build: {
      rollupOptions: {
        onwarn: (warning, warn) => {
          if (warning.code !== 'MODULE_LEVEL_DIRECTIVE') warn(warning);
        },
      },
    },
  },
  // The whole site as plain text at /llms.txt and /llms-full.txt, for coding agents.
  buildEnd: (config) => writeLlmsFiles(config, siteUrl),
  themeConfig: {
    logo: '/starknet-symbol.svg',
    siteTitle: 'Kamui',
    nav: [
      { text: 'Guide', link: '/guide/introduction' },
      { text: 'Examples', link: '/examples/react' },
      { text: 'Native', link: '/native/overview' },
      { text: 'Reference', link: '/reference/sdk' },
    ],
    sidebar: [
      {
        text: 'Getting started',
        items: [
          { text: 'Introduction', link: '/guide/introduction' },
          { text: 'Quickstart', link: '/guide/quickstart' },
          { text: 'Sessions', link: '/guide/sessions' },
          { text: 'Owners', link: '/guide/owners' },
          { text: 'Guardians', link: '/guide/guardians' },
          { text: 'Account classes', link: '/guide/account-classes' },
          { text: 'Sponsorship', link: '/guide/sponsorship' },
          { text: 'Presets', link: '/guide/presets' },
          { text: 'Build a game', link: '/guide/games' },
          { text: 'Popup mode', link: '/guide/popup' },
          { text: 'Coding agents', link: '/guide/agents' },
          { text: 'Status and limitations', link: '/guide/limitations' },
        ],
      },
      {
        text: 'Examples',
        items: [
          { text: 'React', link: '/examples/react' },
          { text: 'Starknet Start', link: '/examples/starknet-start' },
          { text: 'Svelte', link: '/examples/svelte' },
          { text: 'Node.js', link: '/examples/node' },
          { text: 'Expo and React Native', link: '/examples/expo' },
          { text: 'Your own paymaster', link: '/examples/paymaster' },
        ],
      },
      {
        text: 'Native',
        items: [{ text: 'Overview', link: '/native/overview' }],
      },
      {
        text: 'Reference',
        items: [
          { text: 'SDK (app side)', link: '/reference/sdk' },
          { text: 'Keychain protocol', link: '/reference/protocol' },
          { text: 'Errors', link: '/reference/errors' },
        ],
      },
    ],
    socialLinks: [{ icon: 'github', link: 'https://github.com/starknet-innovation/kamui' }],
    editLink: {
      pattern: 'https://github.com/starknet-innovation/kamui/edit/main/docs/:path',
      text: 'Edit this page on GitHub',
    },
    search: { provider: 'local' },
    footer: { message: 'Your account on Starknet. On mainnet and Sepolia, not audited, MIT licensed.' },
  },
});
