/**
 * Season Complete vs Playoff Bracket (PR #1813 regressions).
 *
 * The bracket opens when the playoffs start. If the season is simulated to the
 * offseason while it is still open, Season Complete must own the screen alone:
 * the bracket is dismissed (not stacked under it), the backdrop and dialog are
 * opaque and readable, and "Proceed to Offseason" is fully visible — without
 * scrolling the page, with real bottom clearance (also with a 48px preview
 * toolbar docked at the bottom, like the Netlify drawer), outside the dialog's
 * independently scrolling body, past a simulated safe-area inset — and works
 * with keyboard, touch and mouse. The dismissal survives a reload.
 *
 * Measurements are taken before any scroll-into-view: a button that is only
 * reachable after scrolling, or only as a sliver, fails.
 */
import { test, expect } from '@playwright/test';
import { launchFranchise } from './helpers/franchise.js';

test.setTimeout(900_000);

// Each viewport activates Proceed a different way, so all three are covered.
const VIEWPORTS = [
  { name: '1920x1000', activate: 'keyboard', use: { viewport: { width: 1920, height: 1000 } } },
  { name: '375x812', activate: 'touch', use: { viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true } },
  { name: '390x844', activate: 'mouse', use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
];

// Height of the Netlify deploy-preview drawer docked at the bottom (measured).
const PREVIEW_DRAWER_PX = 48;
// Proceed must sit at least this far above the bottom edge.
const MIN_BOTTOM_CLEARANCE_PX = PREVIEW_DRAWER_PX + 16;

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
const alphaOf = (css) => (css.startsWith('rgba') ? Number(css.match(/[\d.]+/g)[3]) : 1);

/** Geometry of the dialog, its body, footer and Proceed — no scrolling first. */
function measure(page) {
  return page.evaluate(() => {
    const dialog = document.querySelector('[data-testid="season-complete-dialog"]');
    const body = document.querySelector('[data-testid="season-complete-body"]');
    const footer = document.querySelector('[data-testid="season-complete-actions"]');
    const proceed = document.querySelector('[data-testid="season-complete-proceed"]');
    const r = (el) => el.getBoundingClientRect().toJSON();
    const p = r(proceed);
    const top = document.elementFromPoint(p.left + p.width / 2, p.top + p.height / 2);
    // Probe the button's four edges too (inside its rounded corners, which
    // hit-testing respects): a sliver-only hit must fail.
    const radius = Math.min(parseFloat(getComputedStyle(proceed).borderTopLeftRadius) || 0, p.height / 2);
    const cx = p.left + p.width / 2;
    const cy = p.top + p.height / 2;
    const corners = [
      [p.left + radius + 2, cy], [p.right - radius - 2, cy],
      [cx, p.top + 2], [cx, p.bottom - 2],
    ].map(([x, y]) => {
      const el = document.elementFromPoint(x, y);
      return Boolean(el && (el === proceed || proceed.contains(el)));
    });
    return {
      vw: window.innerWidth,
      vh: window.innerHeight,
      pageScrollY: window.scrollY,
      pageScrollX: window.scrollX,
      docHeight: document.documentElement.scrollHeight,
      docMaxScrollY: document.documentElement.scrollHeight - window.innerHeight,
      dialog: r(dialog),
      body: r(body),
      footer: r(footer),
      proceed: p,
      footerPaddingBottom: parseFloat(getComputedStyle(footer).paddingBottom),
      bodyScroll: { top: body.scrollTop, height: body.scrollHeight, client: body.clientHeight, overflowY: getComputedStyle(body).overflowY },
      centerHit: Boolean(top && (top === proceed || proceed.contains(top))),
      cornersHit: corners,
      activeIsProceed: document.activeElement === proceed,
      // Layout position, independent of the button's hover/press transform.
      proceedLayout: { offsetTop: proceed.offsetTop, offsetLeft: proceed.offsetLeft, offsetParent: proceed.offsetParent?.dataset?.testid ?? proceed.offsetParent?.tagName ?? null },
    };
  });
}

// Where the page was scrolled when Season Complete opened: reaching Proceed
// must never require scrolling the page from there.
let pageScrollBaseline = { y: 0, height: 0 };

/**
 * Nothing scrolled the page. The dashboard behind the backdrop can still
 * reflow on its own after the phase change (e.g. a 50px element above the fold
 * collapsing), and Chrome's scroll anchoring then shifts scrollY by exactly the
 * document's height change; or the browser clamps scrollY when the page can no
 * longer scroll that far. Those are not scrolls; any other change in scrollY is.
 */
function expectPageNotScrolled(m, label) {
  const dy = m.pageScrollY - pageScrollBaseline.y;
  const dHeight = m.docHeight - pageScrollBaseline.height;
  const anchored = dy !== 0 && dy === dHeight;
  const clamped = dy < 0 && m.pageScrollY === m.docMaxScrollY;
  expect(dy === 0 || anchored || clamped, `${label}: the page itself is not scrolled ${JSON.stringify({ baseline: pageScrollBaseline, now: { y: m.pageScrollY, height: m.docHeight, max: m.docMaxScrollY } })}`).toBe(true);
}

function expectProceedFullyVisible(m, label) {
  expectPageNotScrolled(m, label);
  expect(m.pageScrollX, `${label}: no horizontal page scroll`).toBe(0);
  expect(m.proceed.left, `${label}: Proceed not clipped left`).toBeGreaterThanOrEqual(0);
  expect(m.proceed.right, `${label}: Proceed not clipped right`).toBeLessThanOrEqual(m.vw);
  expect(m.proceed.top, `${label}: Proceed below the top edge`).toBeGreaterThanOrEqual(0);
  expect(m.vh - m.proceed.bottom, `${label}: bottom clearance (px)`).toBeGreaterThanOrEqual(MIN_BOTTOM_CLEARANCE_PX);
  expect(m.proceed.height, `${label}: Proceed touch target`).toBeGreaterThanOrEqual(40);
  // Inside the footer, the footer inside the dialog, never over the body.
  expect(m.proceed.top).toBeGreaterThanOrEqual(m.footer.top - 0.5);
  expect(m.proceed.bottom).toBeLessThanOrEqual(m.footer.bottom + 0.5);
  expect(m.footer.top, `${label}: footer does not overlap the body`).toBeGreaterThanOrEqual(m.body.bottom - 0.5);
  expect(m.footer.bottom, `${label}: footer not clipped by the dialog`).toBeLessThanOrEqual(m.dialog.bottom + 0.5);
  expect(m.centerHit, `${label}: nothing covers Proceed at its center`).toBe(true);
  expect(m.cornersHit, `${label}: the whole button is exposed, not a sliver ${JSON.stringify(m.proceed)}`).toEqual([true, true, true, true]);
}

/** Dock a 48px bar at the bottom, above everything, like the preview drawer. */
async function withPreviewDrawer(page, fn) {
  await page.evaluate((h) => {
    const bar = document.createElement('div');
    bar.id = 'fake-preview-drawer';
    Object.assign(bar.style, { position: 'fixed', left: '0', right: '0', bottom: '0', height: `${h}px`, zIndex: '2147483647', background: 'rgba(255,0,0,0.5)' });
    document.body.appendChild(bar);
  }, PREVIEW_DRAWER_PX);
  try { await fn(); } finally { await page.evaluate(() => document.getElementById('fake-preview-drawer')?.remove()); }
}

/** Scroll the dialog body to its end; the footer and Proceed must not move. */
async function scrollBodyToEnd(page, opened) {
  const body = page.getByTestId('season-complete-body');
  await body.hover({ position: { x: 20, y: 20 } });
  const before = await measure(page);
  if (Math.abs(before.proceed.top - opened.proceed.top) > 0.5) {
    console.log(`[season-complete] layout moved between open and scroll: ${JSON.stringify({ opened: { vh: opened.vh, dialog: opened.dialog, proceed: opened.proceed }, before: { vh: before.vh, dialog: before.dialog, proceed: before.proceed } })}`);
  }
  // Real wheel input until the body reaches its end (smooth scrolling may
  // need several gestures).
  await expect.poll(async () => {
    await page.mouse.wheel(0, 1200);
    return body.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  }, { timeout: 15_000, intervals: [250] }).toBeLessThanOrEqual(2);
  const after = await measure(page);
  expect(after.bodyScroll.top + after.bodyScroll.client, 'body scrolled to its end').toBeGreaterThanOrEqual(after.bodyScroll.height - 2);
  expectPageNotScrolled(after, 'scrolling the body does not scroll the page');
  // The footer and the dialog do not move, and Proceed keeps its place in the
  // footer. (Its bounding box alone can shift by the 1-2px hover/press lift the
  // shared .btn styles apply, which is not a layout change.)
  for (const key of ['top', 'bottom', 'left', 'right']) {
    expect(Math.abs(after.footer[key] - before.footer[key]), `footer ${key} pinned while the body scrolls`).toBeLessThanOrEqual(0.5);
    expect(Math.abs(after.dialog[key] - before.dialog[key]), `dialog ${key} unchanged while the body scrolls`).toBeLessThanOrEqual(0.5);
  }
  expect(after.proceedLayout, 'Proceed keeps its layout position in the footer').toEqual(before.proceedLayout);
  expect(Math.abs(after.proceed.top - before.proceed.top), 'Proceed moves at most by the button lift').toBeLessThanOrEqual(2.5);
  return after;
}

for (const vp of VIEWPORTS) {
  test.describe(`Season Complete with the Playoff Bracket still open (${vp.name})`, () => {
    test.use(vp.use);

    test('Season Complete owns the screen; Proceed is fully visible, pinned, reachable and persists', async ({ page }) => {
      const pageErrors = [];
      page.on('pageerror', (e) => pageErrors.push(String(e)));
      await launchFranchise(page);
      await closeNonBracketOverlays(page);

      // Reach the playoffs; the bracket opens and is deliberately left open.
      await page.evaluate(() => window.gameController.simToPhase('playoffs'));
      await expect.poll(() => phase(page), { timeout: 600_000, intervals: [2_000] }).toBe('playoffs');
      await expect(bracketGo(page), 'bracket opens for the playoffs').toBeVisible({ timeout: 60_000 });
      await expect(bracketTitle(page)).toBeVisible();

      // The page under the modals is scrolled, as after reading a long screen:
      // the overlays must still cover the viewport from its top edge.
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      const bracketBox = await page.getByTestId('playoff-bracket-backdrop').evaluate((el) => ({ ...el.getBoundingClientRect().toJSON(), parentIsBody: el.parentElement === document.body }));
      expect(bracketBox.parentIsBody, 'bracket rendered into <body>').toBe(true);
      expect(bracketBox.top, 'bracket backdrop pinned to the viewport').toBe(0);

      // Simulate the rest of the season with the bracket still open.
      await page.evaluate(() => window.gameController.simToPhase('offseason'));
      await expect.poll(() => phase(page), { timeout: 600_000, intervals: [2_000] }).toBe('offseason_resign');
      await expect(page.locator('.app-batch-overlay')).toHaveCount(0, { timeout: 120_000 });

      // ── Exclusive ownership: exactly one modal surface, the bracket is gone. ──
      const dialog = splash(page);
      await expect(dialog).toBeVisible({ timeout: 60_000 });
      await expect(bracketGo(page), 'bracket dismissed, not stacked underneath').toHaveCount(0);
      await expect(bracketTitle(page)).toHaveCount(0);
      await expect(page.getByRole('dialog', { name: 'Playoff Bracket' })).toHaveCount(0);
      expect(await page.getByRole('dialog', { name: 'Season Complete' }).count()).toBe(1);

      pageScrollBaseline = await page.evaluate(() => ({ y: window.scrollY, height: document.documentElement.scrollHeight }));
      const placement = await page.getByTestId('season-complete-backdrop').evaluate((el) => ({ top: el.getBoundingClientRect().top, left: el.getBoundingClientRect().left, parentIsBody: el.parentElement === document.body }));
      expect(placement.parentIsBody, 'Season Complete rendered into <body>').toBe(true);
      expect([placement.top, placement.left], 'backdrop pinned to the viewport, whatever the page scroll').toEqual([0, 0]);

      // ── Opaque, high-contrast surfaces. ──
      const surface = await page.evaluate(() => {
        const backdrop = document.querySelector('[data-testid="season-complete-backdrop"]');
        const dlg = document.querySelector('[data-testid="season-complete-dialog"]');
        const heading = [...dlg.querySelectorAll('div')].find((d) => d.textContent.trim() === 'Season Complete');
        return {
          backdropBg: getComputedStyle(backdrop).backgroundColor,
          backdropOpacity: Number(getComputedStyle(backdrop).opacity),
          backdropRect: backdrop.getBoundingClientRect().toJSON(),
          dialogBg: getComputedStyle(dlg).backgroundColor,
          dialogOpacity: Number(getComputedStyle(dlg).opacity),
          headingColor: heading ? getComputedStyle(heading).color : null,
          vw: window.innerWidth,
          vh: window.innerHeight,
        };
      });
      expect(alphaOf(surface.backdropBg), `backdrop is opaque (${surface.backdropBg})`).toBe(1);
      expect(surface.backdropOpacity).toBe(1);
      expect(surface.backdropRect.width).toBeGreaterThanOrEqual(surface.vw);
      expect(surface.backdropRect.height).toBeGreaterThanOrEqual(surface.vh);
      expect(alphaOf(surface.dialogBg), `dialog is opaque (${surface.dialogBg})`).toBe(1);
      expect(surface.dialogOpacity).toBe(1);
      expect(contrastRatio(surface.headingColor, surface.dialogBg), 'heading contrast').toBeGreaterThanOrEqual(7);

      // ── Proceed fully visible as opened: no page scroll, real clearance. ──
      const opened = await measure(page);
      expectProceedFullyVisible(opened, 'as opened');
      expect(opened.activeIsProceed, 'keyboard focus starts on Proceed').toBe(true);
      // Bounded dialog: at most 85% of the viewport height (and 760px).
      expect(opened.dialog.height).toBeLessThanOrEqual(Math.min(opened.vh * 0.85, 760) + 1);
      expect(opened.bodyScroll.overflowY).toBe('auto');

      // Same with a preview toolbar docked at the bottom.
      await withPreviewDrawer(page, async () => {
        const m = await measure(page);
        expectProceedFullyVisible(m, 'with the preview drawer');
        expect(m.vh - PREVIEW_DRAWER_PX - m.proceed.bottom, 'Proceed clears the drawer').toBeGreaterThanOrEqual(8);
      });

      // ── Body scrolls independently; the footer stays pinned. ──
      if (opened.bodyScroll.height > opened.bodyScroll.client + 1) {
        const scrolled = await scrollBodyToEnd(page, opened);
        expectProceedFullyVisible(scrolled, 'body scrolled');
      }
      // Always exercise it on a short viewport, where the body must overflow.
      const size = page.viewportSize();
      await page.setViewportSize({ width: size.width, height: 560 });
      const short = await measure(page);
      expect(short.bodyScroll.height, 'body overflows on a short viewport').toBeGreaterThan(short.bodyScroll.client + 1);
      expect(short.vh - short.proceed.bottom).toBeGreaterThanOrEqual(MIN_BOTTOM_CLEARANCE_PX);
      expect(short.centerHit && short.cornersHit.every(Boolean), 'Proceed exposed on a short viewport').toBe(true);
      await scrollBodyToEnd(page, short);
      await page.setViewportSize(size);
      await page.getByTestId('season-complete-body').evaluate((el) => { el.scrollTop = 0; });

      // ── Safe-area inset (e.g. iPhone home indicator, 34px). ──
      const base = await measure(page);
      await page.evaluate(() => document.documentElement.style.setProperty('--safe-bottom', '34px'));
      const inset = await measure(page);
      expect(inset.footerPaddingBottom - base.footerPaddingBottom, 'footer pads past the inset').toBeCloseTo(34, 0);
      expectProceedFullyVisible(inset, 'with a 34px safe-area inset');
      // The scrolling body is not displaced by the inset.
      if (inset.bodyScroll.height > inset.bodyScroll.client + 1) {
        const scrolled = await scrollBodyToEnd(page, inset);
        expectProceedFullyVisible(scrolled, 'safe-area + body scrolled');
      }

      // ── Keyboard: Tab / Shift+Tab stay on the only action. ──
      const proceed = dialog.getByRole('button', { name: 'Proceed to Offseason', exact: true });
      await proceed.focus();
      await page.keyboard.press('Tab');
      await expect(proceed).toBeFocused();
      await page.keyboard.press('Shift+Tab');
      await expect(proceed).toBeFocused();
      // Mouse and touch actionability (no activation): visible, stable, receives events.
      await proceed.click({ trial: true });
      if (vp.use.hasTouch) await proceed.tap({ trial: true });

      // ── Activate (one real input per viewport) and verify a clean handoff. ──
      const key = await page.evaluate(() => `dismissed:season-complete:${encodeURIComponent(String(window.state.league.activeLeagueId))}:${window.state.league.year}`);
      expect(await page.evaluate((k) => localStorage.getItem(k), key), 'not marked on open').toBeNull();
      const final = await measure(page);
      expectProceedFullyVisible(final, `before ${vp.activate} activation`);
      if (vp.activate === 'keyboard') {
        await expect(proceed).toBeFocused();
        await page.keyboard.press('Enter');
      } else if (vp.activate === 'touch') {
        await proceed.tap();
      } else {
        await proceed.click();
      }
      await expect(dialog).toHaveCount(0);
      await expect(page.getByTestId('season-complete-backdrop')).toHaveCount(0);
      await expect(bracketGo(page), 'bracket does not reappear after Proceed').toHaveCount(0);
      expect(await page.evaluate((k) => localStorage.getItem(k), key)).toBe('1');
      expect(await phase(page), 'Proceed hands off to the re-signing window').toBe('offseason_resign');
      // The page is usable again: no modal layer is left behind.
      await page.evaluate(() => document.documentElement.style.removeProperty('--safe-bottom'));
      await expect(page.getByTestId('app-shell-ready')).toBeVisible();
      expect(pageErrors, 'no page errors').toEqual([]);

      // ── Reload: the dismissal persists and the bracket stays closed. ──
      await page.reload();
      await expect(page.getByTestId('app-shell-ready')).toBeVisible({ timeout: 90_000 });
      await page.waitForFunction(() => window.state?.league?.phase === 'offseason_resign', null, { timeout: 60_000 });
      await page.waitForTimeout(3_000);
      await expect(splash(page), 'Season Complete stays dismissed after reload').toHaveCount(0);
      await expect(bracketGo(page)).toHaveCount(0);
    });
  });
}
