/**
 * Deterministic navigation (PR 1): 5-section shell, no phase auto-navigation,
 * one decision-table-driven header CTA, portal speed menu, keyed modal
 * dismissals and the 375px phone layout.
 */
import { test, expect } from '@playwright/test';
import { ensureLeagueLoaded, launchFranchise } from './helpers/franchise.js';
import { openSpeedMenuItem } from './helpers/speedMenu.js';
import { NAV_GROUPS } from '../../src/ui/constants/primaryNav.js';
import { BASE_TABS } from '../../src/ui/constants/dashboardTabs.js';
import { normalizeDashboardTab, getShellSectionForDashboardTab } from '../../src/ui/utils/shellNavigation.js';

const NAV_TEST_IDS = { dashboard: 'nav-hq', roster: 'nav-roster', transactions: 'nav-transactions', league: 'nav-league', gameplan: 'nav-gameplan' };
// TabErrorBoundary label of each tab's render block (defaults to the tab id).
const BOUNDARY = { HQ: 'Franchise HQ', '💰 Cap': 'Cap', '🎓 Draft': 'Draft Big Board', '🎙️ Coaches': 'Coaching', '🤖 GM Advisor': 'GM Advisor' };
const SUBTAB_IDS = { '🎓 Draft': 'draft-big-board', '🎙️ Coaches': 'coaching' };
const subTabTestId = (tab) => `section-tab-${SUBTAB_IDS[tab] ?? String(tab).trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`;

const content = (page) => page.getByTestId('dashboard-tab-content');
const activeTab = (page) => content(page).getAttribute('data-active-tab');
const phase = (page) => page.evaluate(() => window.state?.league?.phase);

async function closeOverlays(page) {
  for (const name of ["Let's Go!", 'Close changelog', 'Continue', 'Skip tour']) {
    const b = page.getByRole('button', { name, exact: true });
    if (await b.isVisible().catch(() => false)) await b.click().catch(() => {});
  }
}

async function openSection(page, sectionId) {
  const desktop = page.getByTestId(NAV_TEST_IDS[sectionId]);
  if (await desktop.isVisible().catch(() => false)) await desktop.click();
  else await page.getByTestId(`mobile-nav-${sectionId}`).click();
  await expect(content(page)).toHaveAttribute('data-active-section', sectionId);
}

async function openTab(page, tab) {
  const section = getShellSectionForDashboardTab(tab);
  await openSection(page, section);
  await page.getByTestId(subTabTestId(tab)).click();
  await expect(content(page)).toHaveAttribute('data-active-tab', tab);
}

async function skipUserGamePrompt(page) {
  const more = page.getByText('More Options', { exact: true });
  if (await more.isVisible({ timeout: 8_000 }).catch(() => false)) {
    await more.click();
    await page.getByRole('button', { name: /Simulate Week \(Skip Presentation\)/i }).click();
  }
  const summary = page.getByTestId('post-game-summary');
  if (await summary.isVisible({ timeout: 2_000 }).catch(() => false)) await page.keyboard.press('Escape').catch(() => {});
}

async function noHorizontalOverflow(page) {
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth, `page scrollWidth ${scrollWidth} > clientWidth ${clientWidth}`).toBeLessThanOrEqual(clientWidth);
}

// Reload into the same saved league (never start a new franchise): wait until
// the league is created and idle so the save exists, then require the resume.
async function reloadIntoLeague(page) {
  await page.waitForFunction(() => window.state?.league?.activeLeagueId && !window.state?.busy, null, { timeout: 90_000 });
  const leagueId = await page.evaluate(() => window.state.league.activeLeagueId);
  await page.waitForTimeout(1_000);
  await page.reload();
  await expect(page.getByTestId('app-shell-ready')).toBeVisible({ timeout: 90_000 });
  await page.waitForFunction((id) => window.state?.league?.activeLeagueId === id, leagueId, { timeout: 90_000 });
}

const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

test.describe('5-section navigation map', () => {
  test('every BASE_TABS destination maps to one section and renders its own block', async ({ page }) => {
    test.setTimeout(300_000);
    await page.setViewportSize({ width: 1280, height: 900 });
    await launchFranchise(page);
    await closeOverlays(page);

    // Five sections, in order.
    for (const group of NAV_GROUPS) await expect(page.getByTestId(NAV_TEST_IDS[group.id])).toHaveText(group.title);

    const seen = new Set();
    for (const group of NAV_GROUPS) {
      await openSection(page, group.id);
      const rowIds = await page.getByTestId('dashboard-subtab-row').locator('button').evaluateAll((els) => els.map((el) => el.dataset.testid));
      for (const id of rowIds) {
        expect(seen.has(id), `duplicate destination ${id}`).toBe(false);
        seen.add(id);
      }
      for (const tab of group.tabs) {
        const button = page.getByTestId(subTabTestId(tab));
        if (tab === 'Postseason') { await expect(button).toHaveCount(0); continue; } // playoffs only
        await expect(button, `${tab} is visible under ${group.title}`).toHaveCount(1);
        await button.click();
        await expect(content(page)).toHaveAttribute('data-active-tab', tab);
        await expect(content(page)).toHaveAttribute('data-active-section', group.id);
        await expect(button).toHaveAttribute('aria-current', 'page');
        const boundary = content(page).locator(`[data-tab-boundary="${BOUNDARY[tab] ?? tab}"]`).first();
        await expect(boundary, `${tab} renders its ${BOUNDARY[tab] ?? tab} block`).toHaveCount(1);
        await expect(page.getByText(/encountered a render error/)).toHaveCount(0);
        await expect.poll(async () => (await content(page).innerText()).trim().length, { message: `${tab} rendered content` }).toBeGreaterThan(0);
        await closeOverlays(page);
      }
    }

    // Every BASE_TABS id has exactly one destination: itself or its alias target.
    for (const tab of BASE_TABS) {
      const canonical = normalizeDashboardTab(tab);
      if (canonical === 'Game Detail') continue;
      const owners = NAV_GROUPS.filter((g) => g.tabs.includes(canonical));
      expect(owners.length, `${tab} → ${canonical}`).toBe(1);
    }

    // Legacy alias: the quick-jump "Trades" entry resolves to Transactions.
    await page.locator('.quick-jump-fab-btn').click();
    await page.locator('.quick-jump-menu').getByRole('button', { name: /Trades/ }).click();
    await expect(content(page)).toHaveAttribute('data-active-tab', 'Transactions');
    await expect(content(page)).toHaveAttribute('data-active-section', 'transactions');
  });
});

test.describe('deterministic navigation across phases', () => {
  test('phase changes never move activeTab; header CTA + speed menu follow the decision table', async ({ page }) => {
    test.setTimeout(1_500_000);
    await page.setViewportSize({ width: 1280, height: 900 });
    await launchFranchise(page);
    await closeOverlays(page);

    // HQ owns progression: no duplicate header CTA on HQ.
    await expect(page.getByTestId('advance-week-cta')).toBeVisible();
    await expect(page.getByTestId('header-primary-cta')).toHaveCount(0);

    // ── Advance a week from Roster: the tab does not move. ──
    await openTab(page, 'Roster');
    const cta = page.getByTestId('header-primary-cta');
    await expect(cta).toHaveCount(1);
    await expect(cta).toHaveText(/^▶ Advance Week \d+$/);
    await expect(cta).toHaveAttribute('data-cta-kind', 'advance');
    const week = await page.evaluate(() => window.state.league.week);
    await expect(cta).toBeEnabled({ timeout: 60_000 });
    await cta.click();
    await skipUserGamePrompt(page);
    await expect.poll(() => page.evaluate(() => window.state.league.week), { timeout: 90_000 }).toBeGreaterThan(week);
    await closeOverlays(page);
    expect(await activeTab(page)).toBe('Roster');

    // ── Speed menu: portal, in-viewport, clear of the CTA; keyboard + close rules. ──
    await openTab(page, 'Standings');
    const trigger = page.getByTestId('header-speed-trigger');
    await trigger.click();
    const menu = page.getByTestId('header-speed-menu');
    await expect(menu).toBeVisible();
    expect(await menu.evaluate((el) => el.parentElement === document.body)).toBe(true);
    const checkBounds = async () => {
      const box = await menu.boundingBox();
      const vp = page.viewportSize();
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(vp.width);
      expect(box.y + box.height).toBeLessThanOrEqual(vp.height);
      expect(overlaps(box, await cta.boundingBox()), 'menu covers the primary CTA').toBe(false);
    };
    await checkBounds();
    await page.setViewportSize({ width: 900, height: 700 });
    await expect.poll(async () => (await menu.boundingBox()).x + (await menu.boundingBox()).width).toBeLessThanOrEqual(900);
    await checkBounds();
    await page.mouse.wheel(0, 200);
    await checkBounds();
    await page.setViewportSize({ width: 1280, height: 900 });
    const items = menu.getByRole('menuitem');
    await expect(items.first()).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(items.nth(1)).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(items.first()).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(trigger).toBeFocused();
    // Outside pointerdown closes.
    await trigger.click();
    await expect(menu).toBeVisible();
    // On an inert spot (the header title), so the click cannot also activate
    // whatever page content happens to be under fixed coordinates.
    await page.locator('.app-header .app-title').click();
    await expect(menu).toHaveCount(0);
    await expect(content(page)).toHaveAttribute('data-active-tab', 'Standings');
    // Tab change (no pointer involved) closes.
    await trigger.click();
    await expect(menu).toBeVisible();
    await page.evaluate(() => document.querySelector('[data-testid="section-tab-schedule"]').click());
    await expect(content(page)).toHaveAttribute('data-active-tab', 'Schedule');
    await expect(menu).toHaveCount(0);

    // ── Sim to Playoffs from Standings: confirm dialog, then no jump to Postseason. ──
    await openTab(page, 'Standings');
    await openSpeedMenuItem(page, 'Sim to Playoffs');
    const dialog = page.getByRole('dialog', { name: 'Confirm long simulation' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('sim-confirm-title')).toHaveText('Confirm long simulation');
    await expect(dialog.getByRole('button', { name: 'Sim anyway' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Sim anyway' }).click();
    await expect.poll(() => phase(page), { timeout: 600_000, intervals: [2_000] }).toBe('playoffs');
    await expect(page.locator('.app-batch-overlay')).toHaveCount(0, { timeout: 120_000 });
    await closeOverlays(page);
    expect(await activeTab(page), 'entering the playoffs does not switch to Postseason').toBe('Standings');
    // Postseason is reachable on demand (and hydrates when visited).
    await openSection(page, 'league');
    await page.getByTestId('section-tab-postseason').click();
    await expect(content(page).locator('[data-tab-boundary="Postseason"]')).toHaveCount(1);
    await expect(page.getByTestId('header-primary-cta')).toHaveText(/^▶ (Wild Card|Divisional|Conf\. Champ|Super Bowl|Playoffs Wk \d+|Advance Playoffs)$/);

    // ── Sim to Offseason from Roster: Season Complete splash; dismissal persists. ──
    await openTab(page, 'Roster');
    await openSpeedMenuItem(page, 'Sim to Offseason');
    await page.getByRole('dialog', { name: 'Confirm long simulation' }).getByRole('button', { name: 'Sim anyway' }).click();
    await expect.poll(() => phase(page), { timeout: 600_000, intervals: [2_000] }).toBe('offseason_resign');
    await expect(page.locator('.app-batch-overlay')).toHaveCount(0, { timeout: 120_000 });
    const proceed = page.getByRole('button', { name: 'Proceed to Offseason', exact: true });
    await expect(proceed).toBeVisible({ timeout: 30_000 });
    expect(await activeTab(page)).toBe('Roster');
    const key = await page.evaluate(() => `dismissed:season-complete:${encodeURIComponent(String(window.state.league.activeLeagueId))}:${window.state.league.year}`);
    expect(await page.evaluate((k) => localStorage.getItem(k), key), 'not marked on open').toBeNull();
    await proceed.click();
    expect(await page.evaluate((k) => localStorage.getItem(k), key)).toBe('1');
    await page.reload();
    await expect(page.getByTestId('app-shell-ready')).toBeVisible({ timeout: 90_000 });
    await page.waitForFunction(() => window.state?.league?.phase === 'offseason_resign', null, { timeout: 60_000 });
    await page.waitForTimeout(3_000);
    await expect(proceed, 'dismissed Season Complete stays dismissed after reload').toHaveCount(0);
    await closeOverlays(page);

    // ── Re-signing ends while on Contract Center: read-only phase-ended state. ──
    await openTab(page, 'Contract Center');
    await expect(page.getByText('Re-signing Center', { exact: true })).toBeVisible({ timeout: 30_000 });
    await page.evaluate(() => window.gameController.advanceOffseason());
    await expect.poll(() => phase(page), { timeout: 120_000 }).not.toBe('offseason_resign');
    expect(await activeTab(page)).toBe('Contract Center');
    await expect(page.getByTestId('phase-ended-state')).toHaveAttribute('data-ended-phase', 'offseason_resign');
    await expect(page.getByTestId('phase-ended-banner')).toContainText('Re-Signing ended');

    // ── Reach the draft while on Roster: no jump into the Draft. ──
    await openTab(page, 'Roster');
    for (let i = 0; i < 6 && (await phase(page)) === 'offseason'; i += 1) {
      await page.evaluate(() => window.gameController.advanceOffseason());
      await page.waitForTimeout(1_000);
    }
    for (let i = 0; i < 40 && (await phase(page)) === 'free_agency'; i += 1) {
      const day = await page.evaluate(() => window.state.league.freeAgencyState?.day ?? 0);
      await page.evaluate(() => window.gameController.advanceFreeAgencyDay());
      await expect.poll(async () => (await phase(page)) !== 'free_agency'
        || (await page.evaluate(() => window.state.league.freeAgencyState?.day ?? 0)) !== day, { timeout: 180_000 }).toBe(true);
    }
    for (let i = 0; i < 8 && (await phase(page)) === 'draft_combine'; i += 1) {
      await page.evaluate(() => window.gameController.advanceCombineWeek());
      await page.waitForTimeout(1_500);
    }
    await expect.poll(() => phase(page), { timeout: 120_000 }).toBe('draft');
    await closeOverlays(page);
    expect(await activeTab(page), 'entering the draft does not switch tabs').toBe('Roster');

    // Off the Draft tab the CTA is navigation only.
    await expect(cta).toHaveText('Enter Draft Room');
    await expect(cta).toHaveAttribute('data-cta-kind', 'navigate');
    // Staying off the Draft tab, nothing drafts on its own (the room is not mounted).
    const pickIndex = () => page.evaluate(async () => {
      const res = await window.gameController.getDraftState();
      const ds = res?.payload ?? res;
      return Number(ds?.currentPickIndex ?? NaN);
    });
    const pickBefore = await pickIndex();
    await page.waitForTimeout(3_000);
    expect(await pickIndex(), 'no picks while the user stays on Roster').toBe(pickBefore);
    await cta.click();
    await expect(content(page)).toHaveAttribute('data-active-tab', 'Draft');
    // Hydration: the board loads on visit.
    await expect(page.getByTestId('draft-pick-counter')).toBeVisible({ timeout: 60_000 });

    // On the Draft tab the CTA is "Sim to My Pick", disabled while on the clock.
    const onClock = async () => page.evaluate(async () => {
      const res = await window.gameController.getDraftState();
      return Boolean((res?.payload ?? res)?.isUserPick);
    });
    await expect(cta).toHaveAttribute('data-cta-kind', 'draft-sim');
    await expect(cta).toHaveText('Sim to My Pick');
    if (await onClock()) await expect(cta).toBeDisabled();
    else {
      await expect(cta).toBeEnabled({ timeout: 30_000 });
      await cta.click();
      await expect.poll(onClock, { timeout: 120_000 }).toBe(true);
      await expect(cta).toBeDisabled();
    }

    // Confirm holds the draft clock; Cancel resumes it.
    const clock = page.getByTestId('draft-pick-clock');
    await expect(clock).toBeVisible({ timeout: 30_000 });
    await openSpeedMenuItem(page, 'Sim to Season');
    await expect(page.getByTestId('sim-confirm-dialog')).toBeVisible();
    const held = await clock.innerText();
    await page.waitForTimeout(2_500);
    expect(await clock.innerText(), 'pick clock frozen while the confirm is open').toBe(held);
    await page.getByTestId('sim-confirm-cancel').click();
    await expect(page.getByTestId('sim-confirm-dialog')).toHaveCount(0);
    await expect.poll(() => clock.innerText(), { timeout: 10_000 }).not.toBe(held);

    // Sim to Season from the Draft tab: the draft ends while the user stays put.
    await openSpeedMenuItem(page, 'Sim to Season');
    await page.getByTestId('sim-confirm-proceed').click();
    await expect.poll(() => phase(page), { timeout: 900_000, intervals: [3_000] }).toBe('preseason');
    await expect(page.locator('.app-batch-overlay')).toHaveCount(0, { timeout: 120_000 });
    await closeOverlays(page);
    expect(await activeTab(page), 'Draft → Preseason does not move to HQ').toBe('Draft');
    await expect(page.getByTestId('phase-ended-state')).toHaveAttribute('data-ended-phase', 'draft');
    await expect(page.getByTestId('section-tab-draft'), 'Draft Room stays visible out of phase').toBeVisible();
  });
});

test.describe('Update Notes dismissal', () => {
  test('durable across reloads with localStorage, only after an explicit dismiss', async ({ page }) => {
    // Update Notes render in the in-league shell (not the save-slot picker).
    await page.goto('/');
    await ensureLeagueLoaded(page);
    const close = page.getByLabel('Close changelog');
    await expect(close).toBeVisible({ timeout: 90_000 });
    const key = await page.evaluate(() => Object.keys(localStorage).find((k) => k.startsWith('dismissed:update-notes:')) ?? null);
    expect(key, 'opening does not record a dismissal').toBeNull();
    await reloadIntoLeague(page);
    await expect(close, 'still shown until dismissed').toBeVisible({ timeout: 90_000 });
    await close.click();
    await expect(close).toBeHidden();
    expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('dismissed:update-notes:')).length)).toBe(1);
    await reloadIntoLeague(page);
    await page.waitForTimeout(3_000);
    await expect(close).toHaveCount(0);
  });

  test('session-only when localStorage throws', async ({ page }) => {
    await page.addInitScript(() => {
      const fail = () => { throw new Error('storage disabled'); };
      for (const name of ['getItem', 'setItem']) {
        const original = Storage.prototype[name];
        Storage.prototype[name] = function patched(key, ...rest) {
          if (String(key).startsWith('dismissed:')) return fail();
          return original.call(this, key, ...rest);
        };
      }
    });
    await page.goto('/');
    await ensureLeagueLoaded(page);
    const close = page.getByLabel('Close changelog');
    await expect(close).toBeVisible({ timeout: 90_000 });
    await close.click();
    await expect(close).toBeHidden();
    // In-memory fallback holds for this page session (the "?" toggle aside).
    await page.waitForTimeout(1_500);
    await expect(close).toHaveCount(0);
    // A reload starts a new session: the fallback is not durable.
    await reloadIntoLeague(page);
    await expect(close).toBeVisible({ timeout: 90_000 });
  });
});

// A control a finger can use: on screen, at least 40px tall, and the topmost
// element at its centre (not covered by the bottom nav, a backdrop or the
// safe-area padding).
async function expectTapTarget(locator, label) {
  await locator.scrollIntoViewIfNeeded();
  await expect(locator, `${label} visible`).toBeVisible();
  const hit = await locator.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const bar = document.querySelector('.mobile-bottom-bar');
    return {
      left: r.left, right: r.right, top: r.top, bottom: r.bottom, height: r.height,
      vw: window.innerWidth, vh: window.innerHeight,
      hits: Boolean(top && (top === el || el.contains(top))),
      underBottomBar: Boolean(top && bar && !bar.contains(el) && bar.contains(top)),
    };
  });
  expect(hit.height, `${label} height ${hit.height}`).toBeGreaterThanOrEqual(40);
  expect(hit.left, `${label} clipped left`).toBeGreaterThanOrEqual(-0.5);
  expect(hit.right, `${label} clipped right`).toBeLessThanOrEqual(hit.vw + 0.5);
  expect(hit.top, `${label} clipped top`).toBeGreaterThanOrEqual(-0.5);
  expect(hit.bottom, `${label} clipped bottom`).toBeLessThanOrEqual(hit.vh + 0.5);
  expect(hit.underBottomBar, `${label} covered by the bottom nav`).toBe(false);
  expect(hit.hits, `${label} obscured at its centre`).toBe(true);
}

async function noWindowOverflow(page) {
  await noHorizontalOverflow(page);
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));
  expect(scrollWidth, `scrollWidth ${scrollWidth} > innerWidth ${innerWidth}`).toBeLessThanOrEqual(innerWidth);
}

for (const vp of [{ width: 375, height: 812 }, { width: 390, height: 844 }]) {
  test.describe(`${vp.width}x${vp.height} phone layout`, () => {
    test.use({ viewport: vp, isMobile: true, hasTouch: true });

    test('header CTA + speed trigger, 5 sections, League sub-nav, speed menu and modal buttons fit and are tappable', async ({ page }) => {
      test.setTimeout(300_000);
      await launchFranchise(page);
      await closeOverlays(page);
      await noWindowOverflow(page);

      // ── Bottom nav: all 5 sections reachable, 40px targets, no overflow. ──
      const sections = ['dashboard', 'roster', 'transactions', 'league', 'gameplan'];
      const bar = page.locator('.mobile-bottom-bar');
      await expect(bar).toBeVisible();
      expect(['auto', 'scroll']).toContain(await bar.evaluate((el) => getComputedStyle(el).overflowX));
      for (const id of sections) {
        const button = page.getByTestId(`mobile-nav-${id}`);
        await expectTapTarget(button, `bottom nav ${id}`);
        await button.click();
        await expect(content(page)).toHaveAttribute('data-active-section', id);
        await noWindowOverflow(page);
        if (id !== 'dashboard') {
          // Every sub-tab is reachable: nothing overflows to the left of the row,
          // where scrolling can never reach (a centred, non-wrapping row does).
          const reach = await page.getByTestId('dashboard-subtab-row').evaluate((row) => {
            row.scrollLeft = 0;
            const left = row.getBoundingClientRect().left;
            return Math.min(...[...row.querySelectorAll('button')].map((b) => b.getBoundingClientRect().left)) - left;
          });
          expect(reach, `${id} sub-tabs overflow to the left`).toBeGreaterThanOrEqual(-1);
        }
      }

      // ── League sub-nav scrolls from its first tab to its last, no left clipping. ──
      await page.getByTestId('mobile-nav-league').click();
      const row = page.getByTestId('dashboard-subtab-row');
      await expect(row).toBeVisible();
      expect(['auto', 'scroll']).toContain(await row.evaluate((el) => getComputedStyle(el).overflowX));
      const ends = await row.evaluate((el) => {
        const buttons = [...el.querySelectorAll('button')];
        const fits = (b) => {
          const r = el.getBoundingClientRect();
          const br = b.getBoundingClientRect();
          return br.left >= r.left - 1 && br.right <= r.right + 1;
        };
        el.scrollLeft = 0;
        const firstFits = fits(buttons[0]);
        el.scrollLeft = el.scrollWidth;
        const lastFits = fits(buttons[buttons.length - 1]);
        const scrolled = el.scrollLeft;
        el.scrollLeft = 0;
        return { count: buttons.length, firstFits, lastFits, scrolled, overflow: el.scrollWidth - el.clientWidth };
      });
      expect(ends.count).toBeGreaterThan(1);
      expect(ends.firstFits, 'first League tab fully visible at scrollLeft 0').toBe(true);
      expect(ends.lastFits, 'last League tab fully visible at the end of the scroll').toBe(true);
      if (ends.overflow > 1) expect(ends.scrolled, 'League sub-nav actually scrolls').toBeGreaterThan(0);
      const leagueTabs = row.locator('button');
      for (let i = 0; i < ends.count; i += 1) await expectTapTarget(leagueTabs.nth(i), `League sub-tab ${i + 1}/${ends.count}`);
      const lastTab = leagueTabs.nth(ends.count - 1);
      await lastTab.click();
      await expect(content(page)).toHaveAttribute('data-active-section', 'league');
      const firstTab = leagueTabs.nth(0);
      await expectTapTarget(firstTab, 'first League sub-tab after scrolling back');
      await firstTab.click();
      await noWindowOverflow(page);

      // ── Header: CTA and speed trigger visible, unobstructed, 40px; every header control 40px. ──
      await page.getByTestId('mobile-nav-roster').click();
      const cta = page.getByTestId('header-primary-cta');
      const trigger = page.getByTestId('header-speed-trigger');
      await expectTapTarget(cta, 'header CTA');
      await expectTapTarget(trigger, 'speed trigger');
      // The CTA label is not squeezed: it gets most of the row and shows its text.
      const ctaFit = await cta.evaluate((el) => ({ w: el.getBoundingClientRect().width, clipped: el.scrollWidth > el.clientWidth + 1 }));
      expect(ctaFit.w, 'header CTA width').toBeGreaterThanOrEqual(vp.width * 0.45);
      expect(ctaFit.clipped, 'header CTA label clipped').toBe(false);
      expect(overlaps(await cta.boundingBox(), await trigger.boundingBox())).toBe(false);
      const header = page.getByTestId('app-shell-header');
      for (const control of await header.locator('button:visible, a:visible').all()) {
        const name = (await control.getAttribute('aria-label')) ?? (await control.textContent())?.trim();
        expect((await control.boundingBox()).height, `header control "${name}"`).toBeGreaterThanOrEqual(40);
      }

      // ── Speed menu clamped to the viewport. ──
      await trigger.click();
      const menu = page.getByTestId('header-speed-menu');
      await expect(menu).toBeVisible();
      const box = await menu.boundingBox();
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(vp.width);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(vp.height);
      expect(overlaps(box, await cta.boundingBox())).toBe(false);
      for (const item of await menu.getByRole('menuitem').all()) await expectTapTarget(item, `speed menu "${(await item.textContent()).trim()}"`);
      await page.keyboard.press('Escape');
      await expect(menu).toHaveCount(0);
      await noWindowOverflow(page);

      // ── Modal primary buttons are reachable, not under the bottom nav. ──
      const phaseBefore = await phase(page);
      await openSpeedMenuItem(page, 'Sim to Playoffs');
      const confirm = page.getByRole('dialog', { name: 'Confirm long simulation' });
      await expect(confirm).toBeVisible();
      await expectTapTarget(confirm.getByRole('button', { name: 'Sim anyway' }), 'Confirm "Sim anyway"');
      await expectTapTarget(confirm.getByRole('button', { name: 'Cancel' }), 'Confirm "Cancel"');
      await confirm.getByRole('button', { name: 'Cancel' }).click();
      await expect(confirm).toHaveCount(0);
      expect(await phase(page), 'Cancel does not simulate').toBe(phaseBefore);

      await cta.click();
      const pregame = page.getByRole('dialog', { name: 'Play this week' });
      await expect(pregame).toBeVisible({ timeout: 60_000 });
      for (const name of [/^Watch Game/, /^Quick Sim/]) await expectTapTarget(pregame.getByRole('button', { name }).first(), `pregame ${name}`);
      await expectTapTarget(pregame.getByText('More Options', { exact: true }), 'pregame "More Options"');
      await noWindowOverflow(page);
      await pregame.getByText('More Options', { exact: true }).click();
      const skip = page.getByRole('button', { name: /Simulate Week \(Skip Presentation\)/i });
      await expectTapTarget(skip, 'pregame "Simulate Week (Skip Presentation)"');
      // Season Complete's "Proceed to Offseason" is covered at both phone sizes
      // by season_complete_bracket_collision.spec.js.
    });
  });
}

// ── Real-interaction journey at phone and desktop sizes (PR #1813 round 4). ──
// Every step is driven by real input (tap / click / wheel / touch scroll /
// keyboard); geometry is measured separately and logged under its own tag so
// the PR can report interaction results apart from bounding-box checks.
const JOURNEY_VIEWPORTS = [
  { name: '375x812 touch', use: { viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true }, activate: 'touch' },
  { name: '390x844 touch', use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }, activate: 'touch' },
  { name: '1280x600', use: { viewport: { width: 1280, height: 600 } }, activate: 'click' },
  { name: '1920x1000', use: { viewport: { width: 1920, height: 1000 } }, activate: 'keyboard' },
];

const renderedPrimaryCtas = (page) => page.evaluate(() => [...document.querySelectorAll('[data-testid="header-primary-cta"], [data-testid="advance-week-cta"]')]
  .filter((el) => el.getClientRects().length > 0)
  .map((el) => ({ testid: el.dataset.testid, label: el.textContent.trim() })));

for (const vp of JOURNEY_VIEWPORTS) {
  test.describe(`real-interaction journey ${vp.name}`, () => {
    test.use(vp.use);

    test('5 sections, Sim menu → playoffs, one playoff CTA, Sim to Offseason, Season Complete scroll + Proceed', async ({ page }) => {
      test.setTimeout(900_000);
      const touch = vp.activate === 'touch';
      const press = (locator) => (touch ? locator.tap() : locator.click());
      const geometry = {};
      const interaction = {};
      const pageErrors = [];
      page.on('pageerror', (err) => pageErrors.push(String(err)));

      await launchFranchise(page);
      await closeOverlays(page);
      await noWindowOverflow(page);

      // ── 5-section nav: each section opened by real input. ──
      for (const id of ['roster', 'transactions', 'league', 'gameplan', 'dashboard']) {
        const desktop = page.getByTestId(NAV_TEST_IDS[id]);
        const button = (await desktop.isVisible().catch(() => false)) ? desktop : page.getByTestId(`mobile-nav-${id}`);
        await press(button);
        await expect(content(page)).toHaveAttribute('data-active-section', id);
        await noWindowOverflow(page);
      }
      interaction.navSections = 'all 5 opened';
      geometry.overflowAfterNav = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

      // ── Sim menu → Sim to Playoffs → Sim anyway, from the Roster tab. ──
      await press(page.getByTestId(touch ? 'mobile-nav-roster' : NAV_TEST_IDS.roster));
      await expect(content(page)).toHaveAttribute('data-active-section', 'roster');
      const simTab = await activeTab(page);
      const cta = page.getByTestId('header-primary-cta');
      const trigger = page.getByTestId('header-speed-trigger');
      if (touch) { await expectTapTarget(cta, 'header CTA'); await expectTapTarget(trigger, 'Sim trigger'); }
      geometry.headerCta = await cta.boundingBox();
      geometry.simTrigger = await trigger.boundingBox();
      await press(trigger);
      await press(page.getByRole('menuitem', { name: 'Sim to Playoffs', exact: true }));
      const confirm = page.getByRole('dialog', { name: 'Confirm long simulation' });
      await expect(confirm).toBeVisible();
      await press(confirm.getByRole('button', { name: 'Sim anyway' }));
      await expect.poll(() => phase(page), { timeout: 300_000, intervals: [1_000] }).toBe('playoffs');
      const go = page.getByRole('button', { name: "Let's Go!", exact: true });
      await expect(go, 'bracket opens on its own').toBeVisible({ timeout: 60_000 });
      await press(go);
      await expect(go).toHaveCount(0);
      await expect(content(page), 'the sim did not move the tab').toHaveAttribute('data-active-tab', simTab);
      await expect(content(page)).toHaveAttribute('data-active-section', 'roster');
      if (!touch) {
        const f = await page.evaluate(() => document.activeElement?.dataset?.testid ?? document.activeElement?.tagName);
        expect(f, 'focus returns to the Sim trigger after the bracket').toBe('header-speed-trigger');
      }
      interaction.simToPlayoffs = 'menu → confirm → bracket closed';

      // ── Playoffs Dashboard: exactly one primary CTA, and it works. ──
      await press(page.getByTestId(touch ? 'mobile-nav-dashboard' : NAV_TEST_IDS.dashboard));
      await expect(page.getByTestId('franchise-hq')).toBeVisible();
      await expect.poll(() => renderedPrimaryCtas(page)).toHaveLength(1);
      const [only] = await renderedPrimaryCtas(page);
      expect(only.testid).toBe('advance-week-cta');
      expect(only.label).toMatch(/^(Play (Wild Card|Divisional|Conference Championship|Super Bowl)|Advance Playoffs) →$/);
      const hqCta = page.getByTestId('advance-week-cta');
      if (touch) await expectTapTarget(hqCta, 'HQ playoff CTA');
      geometry.playoffCta = await hqCta.boundingBox();
      const week = await page.evaluate(() => window.state.league.week);
      await press(hqCta);
      await skipUserGamePrompt(page);
      for (let k = 0; k < 4; k += 1) {
        const back = page.getByRole('button', { name: /Back to Hub/ });
        if (await back.isVisible().catch(() => false)) await press(back).catch(() => {});
        const close = page.getByTestId('post-game-summary-close');
        if (await close.isVisible().catch(() => false)) await press(close).catch(() => {});
        await page.waitForTimeout(400);
      }
      await expect.poll(() => page.evaluate(() => window.state.league.week), { timeout: 120_000 }).toBeGreaterThan(week);
      interaction.playoffCta = `${only.label} → week ${week} advanced`;
      await expect.poll(() => renderedPrimaryCtas(page), { message: 'still one CTA next round' }).toHaveLength(1);

      // ── Sim to Offseason through the menu. ──
      await press(trigger);
      await press(page.getByRole('menuitem', { name: 'Sim to Offseason', exact: true }));
      await expect(confirm).toBeVisible();
      await press(confirm.getByRole('button', { name: 'Sim anyway' }));
      await expect.poll(() => phase(page), { timeout: 300_000, intervals: [1_000] }).toBe('offseason_resign');
      const dialog = page.getByTestId('season-complete-dialog');
      const proceed = page.getByTestId('season-complete-proceed');
      await expect(proceed).toBeVisible({ timeout: 60_000 });
      const tabBefore = await activeTab(page);

      // ── Season Complete: real scroll to the end and back; the footer stays put. ──
      const body = page.getByTestId('season-complete-body');
      const footer = page.getByTestId('season-complete-actions');
      const footerAt = () => footer.evaluate((el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; });
      const remaining = () => body.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
      const footerStart = await footerAt();
      const bodyBox = await body.boundingBox();
      const scrollBy = async (dy) => {
        if (touch) {
          // A finger swipe inside the body: raw touch start/move/end (headless
          // Chromium ignores synthesized touch scroll gestures).
          const client = await page.context().newCDPSession(page);
          const x = Math.round(bodyBox.x + bodyBox.width / 2);
          const mid = bodyBox.y + bodyBox.height / 2;
          const from = mid + dy / 2;
          const to = mid - dy / 2;
          await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: Math.round(from) }] });
          for (let i = 1; i <= 10; i += 1) {
            await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: Math.round(from + ((to - from) * i) / 10) }] });
            await page.waitForTimeout(16);
          }
          await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          await client.detach();
          await page.waitForTimeout(300);
        } else {
          await body.hover({ position: { x: 20, y: 20 } });
          await page.mouse.wheel(0, dy);
        }
      };
      const scrollable = await body.evaluate((el) => el.scrollHeight - el.clientHeight);
      if (scrollable > 2) {
        await expect.poll(async () => { await scrollBy(Math.min(600, bodyBox.height * 0.6)); return remaining(); }, { timeout: 30_000, intervals: [200] }).toBeLessThanOrEqual(2);
        const footerEnd = await footerAt();
        await expect.poll(async () => { await scrollBy(-Math.min(600, bodyBox.height * 0.6)); return body.evaluate((el) => el.scrollTop); }, { timeout: 30_000, intervals: [200] }).toBeLessThanOrEqual(1);
        const footerBack = await footerAt();
        for (const f of [footerEnd, footerBack]) {
          expect(Math.abs(f.top - footerStart.top), 'footer stationary while the body scrolls').toBeLessThanOrEqual(0.5);
          expect(Math.abs(f.bottom - footerStart.bottom)).toBeLessThanOrEqual(0.5);
        }
        interaction.seasonCompleteScroll = `${touch ? 'touch swipe' : 'wheel'} to end (${scrollable}px) and back, footer stationary`;
      } else {
        interaction.seasonCompleteScroll = 'body fits without scrolling at this size';
      }
      geometry.seasonComplete = await page.evaluate(() => {
        const r = (sel) => { const b = document.querySelector(sel).getBoundingClientRect(); return { top: Math.round(b.top), bottom: Math.round(b.bottom), left: Math.round(b.left), right: Math.round(b.right) }; };
        return { vw: window.innerWidth, vh: window.innerHeight, dialog: r('[data-testid="season-complete-dialog"]'), footer: r('[data-testid="season-complete-actions"]'), proceed: r('[data-testid="season-complete-proceed"]') };
      });
      expect(geometry.seasonComplete.proceed.bottom).toBeLessThanOrEqual(geometry.seasonComplete.vh);
      if (touch) await expectTapTarget(proceed, 'Proceed');
      await noWindowOverflow(page);

      // ── Proceed by the viewport's real input; land in re-signing, no teleport. ──
      if (vp.activate === 'keyboard') { await proceed.focus(); await page.keyboard.press('Enter'); }
      else await press(proceed);
      await expect(dialog).toHaveCount(0);
      expect(await phase(page)).toBe('offseason_resign');
      await expect(content(page), 'Proceed does not teleport the tab').toHaveAttribute('data-active-tab', tabBefore);
      interaction.proceed = `${vp.activate} → offseason_resign, tab ${tabBefore} kept`;

      // ── Header CTA and Sim menu usable afterwards; nav still reachable. ──
      await press(page.getByTestId(touch ? 'mobile-nav-roster' : NAV_TEST_IDS.roster));
      await expect(cta).toBeEnabled();
      await expect(cta).toHaveText('▶ Advance');
      await press(trigger);
      await expect(page.getByRole('menuitem', { name: 'Sim to Season', exact: true })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('header-speed-menu')).toHaveCount(0);
      await noWindowOverflow(page);
      interaction.afterProceed = 'header CTA enabled, Sim menu opens/closes, nav reachable';
      geometry.overflowEnd = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

      expect(pageErrors, 'no page errors').toEqual([]);
      console.log(`[r4-interaction ${vp.name}] ${JSON.stringify(interaction)}`);
      console.log(`[r4-geometry ${vp.name}] ${JSON.stringify(geometry)}`);
    });
  });
}
