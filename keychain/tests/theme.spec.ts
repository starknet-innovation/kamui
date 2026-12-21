import { test, expect } from '@playwright/test';

test('theme fonts are served without caching across deployments', async ({ request }) => {
  const font = await request.get('/theme/fonts/inter.woff2');
  expect(font.ok()).toBe(true);
  expect(font.headers()['content-type']).toBe('font/woff2');
  expect(font.headers()['cache-control']).toBe('no-store');
});

test('the bundled light theme meets text contrast on guidance and primary actions', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.goto('/');
  const ratios = await page.evaluate(() => {
    const styles = getComputedStyle(document.documentElement);
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d')!;
    const luminance = (token: string) => {
      context.fillStyle = styles.getPropertyValue(token).trim();
      context.fillRect(0, 0, 1, 1);
      const [r, g, b] = Array.from(context.getImageData(0, 0, 1, 1).data).map((channel) => {
        const srgb = channel / 255;
        return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! + 0.05;
    };
    const contrast = (foreground: string, background: string) => {
      const first = luminance(foreground);
      const second = luminance(background);
      return Math.max(first, second) / Math.min(first, second);
    };
    return {
      guidance: contrast('--k-mute', '--k-bg'),
      errorDetails: contrast('--k-mute', '--k-danger-bg'),
      links: contrast('--k-accent', '--k-bg'),
      primaryStart: contrast('--k-on-accent', '--k-accent'),
      primaryEnd: contrast('--k-on-accent', '--k-accent-2'),
    };
  });
  for (const [label, ratio] of Object.entries(ratios)) {
    expect(ratio, label).toBeGreaterThanOrEqual(4.5);
  }
});
