/**
 * Playoffs Dashboard: one primary "advance" CTA per round (PR #1813 round 4).
 *
 * The header CTA and HQ's week-control CTA must never be on screen together
 * on the Dashboard, in any playoff round (Wild Card → Super Bowl), and the
 * single CTA must work. A MutationObserver records every DOM state in which
 * more than one primary CTA is rendered, so a duplicate that exists only
 * between React's commit and the tab-ownership sync is caught too.
 */
import { test, expect } from '@playwright/test';
import { goToTab, launchFranchise, simulateSingleWeek } from './helpers/franchise.js';

test.setTimeout(900_000);
test.use({ viewport: { width: 1920, height: 1000 } });

const league = (page) => page.evaluate(() => ({ phase: window.state?.league?.phase ?? null, week: window.state?.league?.week ?? null }));
const ROUND_CTA = /^(Play (Wild Card|Divisional|Conference Championship|Super Bowl)|Advance Playoffs) →$/;
const HEADER_ROUND = { 19: '▶ Wild Card', 20: '▶ Divisional', 21: '▶ Conf. Champ', 22: '▶ Super Bowl' };
// Shown instead of the round name when the user's team has no game (missed, bye or eliminated).
const HEADER_IDLE = '▶ Advance Playoffs';

async function closeStartupOverlays(page) {
  for (const name of ['Close changelog', 'Skip tour']) {
    const b = page.getByRole('button', { name, exact: true });
    if (await b.isVisible().catch(() => false)) await b.click().catch(() => {});
  }
}

/** Rendered primary progression CTAs right now. */
const primaryCtas = (page) => page.evaluate(() => [...document.querySelectorAll('[data-testid="header-primary-cta"], [data-testid="advance-week-cta"]')]
  .filter((el) => el.isConnected && el.getClientRects().length > 0)
  .map((el) => ({ testid: el.dataset.testid, label: el.textContent.trim() })));

async function watchForDuplicates(page) {
  await page.evaluate(() => {
    window.__primaryCtaDuplicates = [];
    const sel = '[data-testid="header-primary-cta"], [data-testid="advance-week-cta"]';
    const check = () => {
      const els = [...document.querySelectorAll(sel)].filter((el) => el.getClientRects().length > 0);
      if (els.length > 1) {
        window.__primaryCtaDuplicates.push({
          week: window.state?.league?.week,
          tab: document.querySelector('[data-testid="dashboard-tab-content"]')?.dataset.activeTab ?? null,
          ctas: els.map((el) => `${el.dataset.testid}: ${el.textContent.trim()}`),
        });
      }
    };
    new MutationObserver(check).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
  });
}

async function closePostGameSurfaces(page) {
  for (let k = 0; k < 5; k += 1) {
    const close = page.getByTestId('post-game-summary-close');
    if (await close.isVisible().catch(() => false)) await close.click().catch(() => {});
    const back = page.getByRole('button', { name: /Back to Hub/ });
    if (await back.isVisible().catch(() => false)) await back.click().catch(() => {});
    await page.waitForTimeout(500);
  }
}

test('playoffs Dashboard shows exactly one primary CTA in every round, and it advances the round', async ({ page }) => {
  await launchFranchise(page);
  await closeStartupOverlays(page);
  await page.evaluate(() => window.gameController.simToPhase('playoffs'));
  await expect.poll(async () => (await league(page)).phase, { timeout: 300_000, intervals: [1_000] }).toBe('playoffs');
  const go = page.getByRole('button', { name: "Let's Go!", exact: true });
  await expect(go).toBeVisible({ timeout: 60_000 });
  await go.click();
  await watchForDuplicates(page);

  const rounds = [];
  for (let i = 0; i < 4; i += 1) {
    const { phase, week } = await league(page);
    if (phase !== 'playoffs') break;
    rounds.push(week);

    // Dashboard: HQ owns progression, the header CTA is not rendered.
    await goToTab(page, 'hq');
    await expect.poll(() => primaryCtas(page), { message: `week ${week} Dashboard` }).toHaveLength(1);
    const [hq] = await primaryCtas(page);
    expect(hq.testid, `week ${week}: the Dashboard's one CTA is HQ's`).toBe('advance-week-cta');
    expect(hq.label).toMatch(ROUND_CTA);

    // Another tab: the header owns progression, still exactly one.
    await goToTab(page, 'Roster');
    await expect.poll(() => primaryCtas(page), { message: `week ${week} Roster` }).toHaveLength(1);
    const [header] = await primaryCtas(page);
    expect(header.testid).toBe('header-primary-cta');
    expect([HEADER_ROUND[week], HEADER_IDLE], `week ${week} header CTA label`).toContain(header.label);

    // Back to the Dashboard: never two at once, not even for one commit.
    await goToTab(page, 'hq');
    await expect.poll(() => primaryCtas(page)).toHaveLength(1);
    expect(await page.evaluate(() => window.__primaryCtaDuplicates), `week ${week}: no DOM state with two primary CTAs`).toEqual([]);

    // The single CTA advances the round.
    await simulateSingleWeek(page, { advanceAnyway: true });
    await closePostGameSurfaces(page);
    await expect.poll(async () => {
      const now = await league(page);
      return now.phase !== 'playoffs' || now.week > week;
    }, { timeout: 120_000, message: `week ${week} advanced` }).toBe(true);
  }

  expect(rounds, 'Wild Card, Divisional, Conference and Super Bowl rounds were each checked').toEqual([19, 20, 21, 22]);
  expect(await page.evaluate(() => window.__primaryCtaDuplicates)).toEqual([]);
});
