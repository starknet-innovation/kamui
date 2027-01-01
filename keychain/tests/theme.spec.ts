import { test, expect } from '@playwright/test';

test('theme fonts are served without caching across deployments', async ({ request }) => {
  const font = await request.get('/theme/fonts/inter.woff2');
  expect(font.ok()).toBe(true);
  expect(font.headers()['content-type']).toBe('font/woff2');
  expect(font.headers()['cache-control']).toBe('no-store');
});

for (const theme of ['light', 'dark'] as const) {
  test(`the bundled ${theme} theme meets text contrast on every box and on primary actions`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    await page.goto('/');
    const ratios = await page.evaluate(() => {
      const styles = getComputedStyle(document.documentElement);
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('2d', { willReadFrequently: true })!;
      // A translucent box is seen over the page, so each colour is painted over what is under it.
      const luminance = (...layers: string[]) => {
        for (const token of layers) {
          context.fillStyle = styles.getPropertyValue(token).trim();
          context.fillRect(0, 0, 1, 1);
        }
        const [r, g, b] = Array.from(context.getImageData(0, 0, 1, 1).data).map((channel) => {
          const srgb = channel / 255;
          return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! + 0.05;
      };
      const contrast = (foreground: string, background: string) => {
        const first = luminance('--k-bg', background, foreground);
        const second = luminance('--k-bg', background);
        return Math.max(first, second) / Math.min(first, second);
      };
      const boxes = ['--k-bg', '--k-surface', '--k-surface-2', '--k-ok-bg', '--k-warn-bg', '--k-danger-bg'];
      return Object.fromEntries(
        [
          ...boxes.flatMap((box) => ['--k-ink', '--k-mute'].map((text) => [text, box])),
          ['--k-accent', '--k-bg'],
          ['--k-accent', '--k-surface'],
          ['--k-ok', '--k-ok-bg'],
          ['--k-warn', '--k-warn-bg'],
          ['--k-danger', '--k-danger-bg'],
          ['--k-on-accent', '--k-accent'],
          ['--k-on-accent', '--k-accent-2'],
        ].map(([text, box]) => [`${text} on ${box}`, contrast(text!, box!)]),
      );
    });
    for (const [label, ratio] of Object.entries(ratios)) {
      expect(ratio, label).toBeGreaterThanOrEqual(4.5);
    }
  });
}

test('the name comes with the Starknet symbol, and is read as one word', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('h1 svg')).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: 'Kamui', exact: true })).toBeVisible();
});
