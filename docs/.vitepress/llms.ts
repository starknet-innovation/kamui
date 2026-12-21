// Writes llms.txt and llms-full.txt into the built site, for coding agents and other tools that
// read documentation as plain text (https://llmstxt.org). llms.txt is the index: one line per
// page with its URL. llms-full.txt is every page in sidebar order, with the snippets the pages
// include pasted in, so one fetch holds the whole site.
import { readFile, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { DefaultTheme, SiteConfig } from 'vitepress';

type SidebarItem = DefaultTheme.SidebarItem;

const SNIPPET = /^<<< @\/(\S+?)(?:#(\S+))?(?:\{.*\})?\s*$/;
const CONTAINER_OPEN = /^:::\s*(tip|info|warning|danger|details)\s*(.*)$/;
const SNIPPET_LANGUAGES: Record<string, string> = { '.tsx': 'tsx', '.svelte': 'svelte', '.json': 'json' };

export function pagesInOrder(
  sidebar: SidebarItem[] | DefaultTheme.SidebarMulti | undefined,
): { title: string; link: string }[] {
  const items = Array.isArray(sidebar)
    ? sidebar
    : Object.values(sidebar ?? {}).flatMap((s) => (Array.isArray(s) ? s : s.items));
  const out: { title: string; link: string }[] = [];
  const walk = (list: SidebarItem[], section?: string) => {
    for (const item of list) {
      if (item.link)
        out.push({ title: section ? `${section}: ${item.text}` : (item.text ?? item.link), link: item.link });
      if (item.items) walk(item.items, item.link ? undefined : item.text);
    }
  };
  walk(items);
  return out;
}

/** Markdown as a reader without VitePress sees it: snippets inlined, containers flattened. */
export async function plainMarkdown(source: string, srcDir: string, linkBase = '', pageUrl = ''): Promise<string> {
  const lines = source.split('\n');
  const out: string[] = [];
  for (const line of lines) {
    const snippet = line.match(SNIPPET);
    if (snippet) {
      const [, file] = snippet;
      const code = await readFile(join(srcDir, file), 'utf8');
      const lang = SNIPPET_LANGUAGES[extname(file)] ?? 'ts';
      out.push(`\`\`\`${lang}`, `// ${file}`, code.replace(/\n$/, ''), '```');
      continue;
    }
    const container = line.match(CONTAINER_OPEN);
    if (container) {
      const [, kind, title] = container;
      out.push(`**${title || kind[0].toUpperCase() + kind.slice(1)}**`, '');
      continue;
    }
    if (/^:::\s*code-group\s*$/.test(line) || /^:::\s*$/.test(line)) continue;
    out.push(line);
  }
  // Site-relative links (`/guide/sessions#renewing-a-session`) become absolute, and links to a
  // heading of the same page (`#calls-outside-the-session`) name their page, so both work out of context.
  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\]\(\/(?!\/)/g, `](${linkBase}/`)
    .replace(/\]\(#/g, `](${pageUrl}#`);
}

export async function writeLlmsFiles(config: SiteConfig, siteUrl: string) {
  const pages = pagesInOrder(config.site.themeConfig?.sidebar);
  const base = config.site.base.replace(/\/$/, '');
  const url = (link: string) => `${siteUrl}${base}${link}`;
  const index = [
    `# ${config.site.title}`,
    '',
    `> ${config.site.description}`,
    '',
    `Every page below in one file: ${url('/llms-full.txt')}. Source: https://github.com/starknet-innovation/kamui (docs/). A skill for coding agents that build on Kamui is in the repository at skills/build-on-kamui.`,
    '',
    '## Docs',
    '',
    ...pages.map((p) => `- [${p.title}](${url(p.link)})`),
    '',
  ].join('\n');

  const full: string[] = [`# ${config.site.title}`, '', `> ${config.site.description}`, '', `Source: ${url('/')}`, ''];
  for (const page of pages) {
    const source = await readFile(join(config.srcDir, `${page.link}.md`), 'utf8');
    full.push(
      '',
      '---',
      '',
      `<!-- ${url(page.link)} -->`,
      '',
      await plainMarkdown(source, config.srcDir, `${siteUrl}${base}`, url(page.link)),
    );
  }
  await writeFile(join(config.outDir, 'llms.txt'), index);
  await writeFile(join(config.outDir, 'llms-full.txt'), full.join('\n') + '\n');
}
