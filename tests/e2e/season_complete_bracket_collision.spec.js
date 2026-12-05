/**
 * Season Complete vs Playoff Bracket (PR #1813 regression).
 *
 * The bracket opens when the playoffs start. If the season is simulated to the
 * offseason while it is still open, Season Complete must own the screen alone:
 * the bracket is dismissed (not stacked under it), the splash surface is opaque
 * and readable, "Proceed to Offseason" is visible and clickable inside the
 * viewport (never under the mobile bottom nav), and the dismissal survives a
 * reload. Run at desktop and at real phone viewports.
 */
import { test, expect } from '@playwright/test';
import { launchFranchise } from './helpers/franchise.js';

test.setTimeout(900_000);

const VIEWPORTS = [
  { name: 'desktop', use: {} },
  { name: '375x812', use: { viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true } },
  { name: '390x844', use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
];

const phase = (page) => page.evaluate(() => window.state?.league?.phase ?? null);
const bracketGo = (page) => page.getByRole('button', { name: "Let's Go!", exact: true });
const bracketTitle = (page) => page.getByText('PLAYOFF BRACKET', { exact: true });
const splash = (page) => page.getByRole('dialog', { name: 'Season Complete' });

async function closeNonBracketOverlays(page) {
  for (const name of ['Close changelog', 'Skip tour']) {
    const b = page.getByRole('button', { name, exact: true });
    if (await b.isVisible().catch(() => false)) await b.click().catch(() => {});
  }
}

/** Relative luminance contrast ratio between two CSS rgb()/rgba() colors. */
function contrastRatio(fg, bg) {
  const lum = (css) => {
    const [r, g, b] = css.match(/[\d.]+/g).slice(0, 3).map(Number).map((v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
}

/** Proceed is inside the viewport and is the element actually hit at its center. */
async function expectReachable(page, button) {
  await button.scrollIntoViewIfNeeded();
  const hit = await button.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const top = document.elementFromPoint(x, y);
    const bar = document.querySelector('.mobile-bottom-bar');
    return {
      rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, height: r.height },
      viewport: { w: window.innerWidth, h: window.innerHeight },
      hitsButton: Boolean(top && (top === el || el.contains(top))),
      hitInsideBottomBar: Boolean(top && bar && bar.contains(top)),
    };
  });
  expect(hit.rect.left, 'Proceed not clipped left').toBeGreaterThanOrEqual(0);
  expect(hit.rect.right, 'Proceed not clipped right').toBeLessThanOrEqual(hit.viewport.w);
  expect(hit.rect.top, 'Proceed below the top edge').toBeGreaterThanOrEqual(0);
  expect(hit.rect.bottom, 'Proceed above the bottom edge').toBeLessThanOrEqual(hit.viewport.h);
  expect(hit.rect.height, 'Proceed touch target').toBeGreaterThanOrEqual(40);
  expect(hit.hitsButton, 'nothing covers Proceed at its center').toBe(true);
  expect(hit.hitInsideBottomBar, 'bottom nav does not cover Proceed').toBe(false);
}

for (const vp of VIEWPORTS) {
  test.describe(`Season Complete with the Playoff Bracket still open (${vp.name})`, () => {
    test.use(vp.use);

    test('Season Complete owns the screen; Proceed is readable, reachable and persists', async ({ page }) => {
      await launchFranchise(page);
      await closeNonBracketOverlays(page);

      // Reach the playoffs; the bracket opens and is deliberately left open.
      await page.evaluate(() => window.gameController.simToPhase('playoffs'));
      await expect.poll(() => phase(page), { timeout: 600_000, intervals: [2_000] }).toBe('playoffs');
      await expect(bracketGo(page), 'bracket opens for the playoffs').toBeVisible({ timeout: 60_000 });
      await expect(bracketTitle(page)).toBeVisible();

      // Simulate the rest of the season with the bracket still open.
      await page.evaluate(() => window.gameController.simToPhase('offseason'));
      await expect.poll(() => phase(page), { timeout: 600_000, intervals: [2_000] }).toBe('offseason_resign');
      await expect(page.locator('.app-batch-overlay')).toHaveCount(0, { timeout: 120_000 });

      // Exclusive ownership: exactly one modal surface, the bracket is gone.
      const dialog = splash(page);
      await expect(dialog).toBeVisible({ timeout: 60_000 });
      await expect(bracketGo(page), 'bracket dismissed, not stacked underneath').toHaveCount(0);
      await expect(bracketTitle(page)).toHaveCount(0);
      expect(await page.getByRole('dialog', { name: 'Season Complete' }).count()).toBe(1);

      // Opaque, high-contrast surface.
      const surface = await dialog.evaluate((el) => {
        const cs = getComputedStyle(el);
        const heading = [...el.querySelectorAll('div')].find((d) => d.textContent.trim() === 'Season Complete');
        return {
          bg: cs.backgroundColor,
          opacity: Number(cs.opacity),
          headingColor: heading ? getComputedStyle(heading).color : null,
          rect: el.getBoundingClientRect().toJSON(),
          viewport: { w: window.innerWidth, h: window.innerHeight },
        };
      });
      const alpha = surface.bg.startsWith('rgba') ? Number(surface.bg.match(/[\d.]+/g)[3]) : 1;
      expect(alpha, `splash background is opaque (${surface.bg})`).toBe(1);
      expect(surface.opacity).toBe(1);
      expect(surface.rect.width).toBeGreaterThanOrEqual(surface.viewport.w);
      expect(surface.rect.height).toBeGreaterThanOrEqual(surface.viewport.h);
      expect(contrastRatio(surface.headingColor, surface.bg), 'heading contrast').toBeGreaterThanOrEqual(7);

      // Proceed is visible, unobstructed and clickable.
      const proceed = dialog.getByRole('button', { name: 'Proceed to Offseason', exact: true });
      await expect(proceed).toBeVisible();
      await expectReachable(page, proceed);
      const key = await page.evaluate(() => `dismissed:season-complete:${encodeURIComponent(String(window.state.league.activeLeagueId))}:${window.state.league.year}`);
      expect(await page.evaluate((k) => localStorage.getItem(k), key), 'not marked on open').toBeNull();
      await proceed.click(); // real (non-forced) click: fails if anything intercepts it
      await expect(dialog).toHaveCount(0);
      await expect(bracketGo(page), 'bracket does not reappear after Proceed').toHaveCount(0);
      expect(await page.evaluate((k) => localStorage.getItem(k), key)).toBe('1');

      // Reload: the dismissal persists and the bracket stays closed.
      await page.reload();
      await expect(page.getByTestId('app-shell-ready')).toBeVisible({ timeout: 90_000 });
      await page.waitForFunction(() => window.state?.league?.phase === 'offseason_resign', null, { timeout: 60_000 });
      await page.waitForTimeout(3_000);
      await expect(splash(page), 'Season Complete stays dismissed after reload').toHaveCount(0);
      await expect(bracketGo(page)).toHaveCount(0);
    });
  });
}
