import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page } from '@playwright/test';

export const themes = ['light', 'dark'] as const;

// These fixtures are single documents. Run axe in place so a new blank
// window cannot change Chrome's active-tab or keyboard focus during a scan.
export async function audit(page: Page, state: string, host?: string) {
  const builder = new AxeBuilder({ page })
    .setLegacyMode()
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']);
  if (host) builder.include(host);
  const { violations, passes, incomplete } = await builder.analyze();
  console.log('axe', state, violations.length, 'violations', incomplete.length, 'incomplete');
  expect(violations, state).toEqual([]);
  expect(incomplete, state).toEqual([]);
  // Guard against an empty scope or a scan that missed the shadow tree.
  const scope = host ? page.locator(host) : page;
  // A modal makes background controls inert even when they're still painted.
  const dialog = scope.getByRole('dialog');
  const active = (await dialog.count()) ? dialog : scope;
  const buttons = await active.getByRole('button').count();
  const rule = buttons ? 'button-name' : 'label';
  const nodes = passes.find((pass) => pass.id === rule)?.nodes ?? [];
  expect(nodes.length, state).toBeGreaterThanOrEqual(Math.max(1, buttons));
  expect(
    passes.some((pass) => pass.id === 'color-contrast'),
    state,
  ).toBe(true);
}

export async function focused(control: Locator, ring = control) {
  await expect(control).toBeFocused();
  await expect(ring).toHaveCSS('outline-style', 'solid');
  // Chromium rounds borders to device pixels at fractional display scaling.
  expect(
    await ring.evaluate((el) => parseFloat(getComputedStyle(el).outlineWidth)),
  ).toBeGreaterThanOrEqual(2);
  await expect(ring).toBeInViewport();
  const contrast = await ring.evaluate((el) => {
    const luminance = (color: string) => {
      const [r = 0, g = 0, b = 0] = (color.match(/\d+/g) ?? [])
        .map((channel) => Number(channel) / 255)
        .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    // Shadow rings sit inside the surface or on a solid halo. Extension
    // pages use an offset outline against the surrounding container.
    let surface = el.getRootNode() instanceof ShadowRoot ? el : el.parentElement;
    while (surface && getComputedStyle(surface).backgroundColor === 'rgba(0, 0, 0, 0)')
      surface = surface.parentElement;
    if (!surface) throw new Error('Missing focus background');
    const fg = luminance(getComputedStyle(el).outlineColor);
    const bg = luminance(getComputedStyle(surface).backgroundColor);
    return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
  });
  expect(contrast).toBeGreaterThanOrEqual(3);
}

export async function youtubeTheme(
  page: Page,
  theme: (typeof themes)[number],
  ...surfaces: Locator[]
) {
  await page.emulateMedia({ colorScheme: theme === 'dark' ? 'light' : 'dark' });
  await page.evaluate(
    (dark) => document.documentElement.toggleAttribute('dark', dark),
    theme === 'dark',
  );
  for (const surface of surfaces) {
    await expect(surface).toHaveCSS('color-scheme', theme);
    await expect(surface).toHaveCSS(
      'background-color',
      theme === 'dark' ? 'rgb(33, 33, 33)' : 'rgb(255, 255, 255)',
    );
  }
}
