/**
 * Live Game View Escape dismissal (PR #1813 regression):
 *  - Escape at the Final Whistle closes the view without opening the recap.
 *  - Escape on the postgame recap closes it like "Back to Hub →".
 *  - The next game starts fresh and Escape still works; the tab never moves.
 */
import { test, expect } from '@playwright/test';
import { launchFranchise } from './helpers/franchise.js';

test.setTimeout(300_000);

const content = (page) => page.getByTestId('dashboard-tab-content');
const league = (page) => page.evaluate(() => {
  const l = window.state?.league;
  return l ? { week: l.week, phase: l.phase } : null;
});
const idle = (page) => page.waitForFunction(
  () => !window.state?.busy && !window.state?.simulating && !window.state?.batchSim,
  null,
  { timeout: 120_000 },
);

async function closeTransientOverlays(page) {
  for (const testId of ['post-game-summary-close']) {
    const el = page.getByTestId(testId);
    if (await el.isVisible().catch(() => false)) await el.click();
  }
  for (const name of ["Let's Go!", 'Close changelog', 'Skip tour']) {
    const b = page.getByRole('button', { name, exact: true });
    if (await b.isVisible().catch(() => false)) await b.click().catch(() => {});
  }
  const briefing = page.getByRole('dialog', { name: 'Weekly GM briefing', exact: true });
  if (await briefing.isVisible().catch(() => false)) {
    await briefing.getByRole('button').first().click().catch(() => {});
  }
}

/** From the Roster tab: header CTA → pregame prompt → Quick Sim → Final Whistle. */
async function quickSimToFinalWhistle(page) {
  await closeTransientOverlays(page);
  const cta = page.getByTestId('header-primary-cta');
  await expect(cta).toBeEnabled({ timeout: 60_000 });
  await cta.click();
  const prompt = page.getByRole('dialog', { name: 'Play this week' });
  await expect(prompt).toBeVisible({ timeout: 60_000 });
  await prompt.getByRole('button', { name: /^Quick Sim/ }).click();
  const finalBook = page.getByRole('button', { name: 'Open Final Game Book', exact: true });
  await expect(finalBook, 'viewer reached the final whistle').toBeVisible({ timeout: 120_000 });
  await expect(page.getByTestId('live-game-close')).toBeVisible();
  return finalBook;
}

/**
 * Single-save integrity: the user's game for `week` is archived exactly once,
 * with the league's recorded final (not a viewer-side score).
 */
async function expectSingleArchivedGame(page, week) {
  const r = await page.evaluate((wk) => {
    const l = window.state.league;
    const uid = Number(l.userTeamId);
    const raw = JSON.parse(localStorage.getItem('footballgm_game_archive_v1') || '{}');
    const games = Object.values(raw.games ?? raw)
      .filter((g) => Number(g.week) === wk && (Number(g.homeId) === uid || Number(g.awayId) === uid));
    const sched = l.schedule?.weeks?.find((w) => Number(w.week) === wk)?.games
      ?.find((g) => Number(g.home) === uid || Number(g.away) === uid);
    return {
      count: games.length,
      ids: games.map((g) => g.id),
      archived: games[0] ? { home: games[0].score?.home, away: games[0].score?.away } : null,
      recorded: sched ? { home: sched.homeScore, away: sched.awayScore } : null,
    };
  }, week);
  expect(r.count, `week ${week}: archived exactly once (${r.ids.join(', ')})`).toBe(1);
  expect(Number.isFinite(Number(r.archived.home)) && Number.isFinite(Number(r.archived.away))).toBe(true);
  expect(r.recorded, `week ${week}: league recorded the result`).not.toBeNull();
  expect(r.archived, `week ${week}: archive holds the recorded final`).toEqual(r.recorded);
}

async function expectBackOnHub(page, previousWeek) {
  await expect(page.getByTestId('live-game-close'), 'Live Game View closed').toHaveCount(0);
  await expect.poll(async () => (await league(page))?.week, { timeout: 120_000 }).toBeGreaterThan(previousWeek);
  await idle(page);
}

test('Escape closes the Live Game View at the Final Whistle and on the recap; the next game starts fresh', async ({ page }) => {
  await launchFranchise(page);
  await page.getByTestId('nav-roster').click();
  await page.getByTestId('section-tab-roster').click();
  await expect(content(page)).toHaveAttribute('data-active-tab', 'Roster');

  // 1) Escape at the Final Whistle: closes immediately, no recap.
  let before = await league(page);
  await quickSimToFinalWhistle(page);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('postgame-result-banner'), 'no recap after Escape at the final whistle').toHaveCount(0);
  await expectBackOnHub(page, before.week);
  await expect(page.getByTestId('postgame-result-banner')).toHaveCount(0);
  await expect(content(page), 'Escape does not navigate').toHaveAttribute('data-active-tab', 'Roster');
  // The dismissed game was still recorded in the Game Book archive (same
  // payload the recap would have saved before "Back to Hub →"), exactly once.
  await expectSingleArchivedGame(page, before.week);
  await closeTransientOverlays(page);

  // 2) Escape on the postgame recap: closes like "Back to Hub →".
  before = await league(page);
  const finalBook = await quickSimToFinalWhistle(page);
  await finalBook.click();
  const banner = page.getByTestId('postgame-result-banner');
  await expect(banner).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('button', { name: /Back to Hub/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(banner, 'recap closed by Escape').toHaveCount(0);
  await expectBackOnHub(page, before.week);
  await expect(content(page)).toHaveAttribute('data-active-tab', 'Roster');
  await expectSingleArchivedGame(page, before.week);
  await closeTransientOverlays(page);

  // 3) A subsequent game opens with fresh Live Game View state; Escape still works.
  before = await league(page);
  await quickSimToFinalWhistle(page);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('postgame-result-banner')).toHaveCount(0);
  await expectBackOnHub(page, before.week);
  await expect(content(page)).toHaveAttribute('data-active-tab', 'Roster');
  await expectSingleArchivedGame(page, before.week);
});

test('"Back to Hub →" and the "Close live game viewer ×" button keep working', async ({ page }) => {
  await launchFranchise(page);
  await page.getByTestId('nav-roster').click();
  await page.getByTestId('section-tab-roster').click();

  // The viewer's own final action still opens the recap; "Back to Hub →" leaves it.
  const before = await league(page);
  const finalBook = await quickSimToFinalWhistle(page);
  await finalBook.click();
  const banner = page.getByTestId('postgame-result-banner');
  await expect(banner).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: /Back to Hub/ }).click();
  await expect(banner).toHaveCount(0);
  await expectBackOnHub(page, before.week);
  await expectSingleArchivedGame(page, before.week);
  await expect(content(page)).toHaveAttribute('data-active-tab', 'Roster');
  await closeTransientOverlays(page);

  // The week's results panel still closes with its × button.
  const closeX = page.getByRole('button', { name: 'Close live game viewer', exact: true });
  await expect(closeX).toBeVisible({ timeout: 30_000 });
  await closeX.click();
  await expect(closeX).toHaveCount(0);
  await expect(content(page)).toHaveAttribute('data-active-tab', 'Roster');
});
