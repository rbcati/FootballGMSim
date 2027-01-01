import { expect } from '@playwright/test';

const APP_READY = '[data-testid="app-shell-ready"]';
const SAVE_HUB_CTA = '[data-testid="start-new-franchise-cta"]';
const ONBOARDING_CONTINUE = '[data-testid="onboarding-continue-button"]';
const START_DYNASTY = '[data-testid="start-dynasty-button"]';
const TEAM_SELECT = '[data-testid="team-selection-flow"]';

async function detectBootstrapState(page) {
  if (await page.locator(APP_READY).first().isVisible().catch(() => false)) return 'app_ready';
  if (await page.locator(SAVE_HUB_CTA).first().isVisible().catch(() => false)) return 'save_hub';
  if (await page.locator(START_DYNASTY).first().isVisible().catch(() => false)) return 'start_dynasty';
  if (await page.locator(TEAM_SELECT).first().isVisible().catch(() => false)) return 'team_select';
  if (await page.locator(ONBOARDING_CONTINUE).first().isVisible().catch(() => false)) return 'onboarding_continue';
  return 'unknown';
}

export async function ensureLeagueLoaded(page) {
  // Deterministic boot gate: wait for one known state, then branch.
  await page.waitForFunction(() => {
    const selectors = [
      '[data-testid="app-shell-ready"]',
      '[data-testid="start-new-franchise-cta"]',
      '[data-testid="onboarding-continue-button"]',
      '[data-testid="start-dynasty-button"]',
      '[data-testid="team-selection-flow"]',
    ];
    return selectors.some((selector) => document.querySelector(selector));
  }, { timeout: 60000 });

  // Presence can precede visibility while the worker and save hub hydrate.
  await expect.poll(() => detectBootstrapState(page), { timeout: 60000 }).not.toBe('unknown');
  let state = await detectBootstrapState(page);
  if (state === 'app_ready') {
    await expect(page.locator(APP_READY)).toBeVisible();
    return;
  }

  if (state === 'save_hub') {
    await page.locator(SAVE_HUB_CTA).first().click();
    await expect.poll(async () => {
      const next = await detectBootstrapState(page);
      return next !== 'unknown' && next !== 'save_hub';
    }, { timeout: 60000 }).toBe(true);
    state = await detectBootstrapState(page);
  }

  if (state === 'team_select') {
    await page.locator(`${TEAM_SELECT} .team-card`).first().click();
  }

  while (await page.locator(ONBOARDING_CONTINUE).first().isVisible().catch(() => false)) {
    await page.locator(ONBOARDING_CONTINUE).first().click();
  }

  if (await page.locator(START_DYNASTY).first().isVisible().catch(() => false)) {
    await page.locator(START_DYNASTY).first().click();
  }

  await expect(page.locator(APP_READY)).toBeVisible({ timeout: 60000 });
}

export async function launchFranchise(page) {
  // Playwright starts each test on about:blank; callers must load the app before
  // boot selectors exist. Specs that already called page.goto('/') are unchanged.
  const url = page.url();
  if (url === 'about:blank' || url === 'chrome-error://chromewebdata/') {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
  }
  await ensureLeagueLoaded(page);
  // First-install activation no longer reloads away the intended changelog.
  // Dismiss the top dialog before interacting with the tour underneath it.
  const closeChangelog = page.getByLabel('Close changelog');
  if (await closeChangelog.isVisible()) {
    await closeChangelog.click();
    await expect(closeChangelog).toBeHidden();
  }
  // Honoring the selected 2025 start year now correctly shows the first-career
  // tour. Complete this real UI step before exercising the controls behind it.
  const expectsTour = await page.evaluate(() => {
    const league = window.state?.league;
    return !localStorage.getItem('gmsim_onboarding_done')
      && [2025, 1].includes(league?.year)
      && (league?.week ?? 1) <= 2 && league?.phase === 'regular';
  });
  if (expectsTour) {
    const skipTour = page.getByRole('button', { name: 'Skip tour', exact: true });
    await expect(skipTour).toBeVisible();
    await skipTour.click();
    await expect(skipTour).toBeHidden();
    await expect.poll(() => page.evaluate(() => localStorage.getItem('gmsim_onboarding_done'))).toBe('1');
  }
}

export async function goToTab(page, name) {
  const tab = String(name).toLowerCase();

  // HQ primary nav shows quick links (Roster Hub, Schedule, …), not `section-tab-hq`.
  if (tab === 'hq') {
    const desktop = page.locator('[data-testid="nav-hq"], [data-testid="primary-nav-hq"]').first();
    if (await desktop.isVisible().catch(() => false)) {
      await desktop.click({ force: true });
    } else {
      await page.getByTestId('mobile-nav-dashboard').click();
    }
    await expect(page.getByTestId('franchise-hq')).toBeVisible({ timeout: 20000 });
    return;
  }

  if (['weekly-results', 'schedule'].includes(tab) && await page.locator('.premium-bottom-nav').isVisible()) {
    await page.getByRole('button', { name: 'More', exact: true }).click();
    const menu = page.getByRole('navigation', { name: 'More navigation' });
    await expect(menu).toBeVisible();
    await menu.getByRole('button', { name: tab === 'schedule' ? 'Schedule' : 'Weekly Results', exact: true }).click();
    if (tab === 'schedule') await expect(page.getByLabel('Schedule view mode')).toBeVisible();
    else await expect(page.getByTestId('weekly-results')).toBeVisible();
    return;
  }

  // Five shell sections: Dashboard (nav-hq), Roster, Transactions, League, Game Plan.
  const sectionByTab = {
    team: 'roster',
    roster: 'roster',
    'roster-hub': 'roster',
    injuries: 'roster',
    'game-plan': 'gameplan',
    'depth-chart': 'gameplan',
    standings: 'league',
    schedule: 'league',
    stats: 'league',
    'league-leaders': 'league',
    'weekly-results': 'league',
    news: 'league',
    'history-hub': 'league',
    draft: 'transactions',
    transactions: 'transactions',
    'free-agency': 'transactions',
    'contract-center': 'transactions',
  };
  const primary = sectionByTab[tab];
  if (primary) {
    const primaryLocator = page.locator(`[data-testid="nav-${primary}"], [data-testid="primary-nav-${primary}"]`).first();
    if (await primaryLocator.isVisible().catch(() => false)) {
      await primaryLocator.click({ force: true });
    } else {
      await page.getByTestId(`mobile-nav-${primary}`).click();
    }
  }
  const sectionTab = page.locator(`[data-testid="section-tab-${tab}"]`).first();
  if (await sectionTab.isVisible().catch(() => false)) {
    await sectionTab.click({ force: true });
    return;
  }

  // HQ also contains completed-game links. Wait for the actual results screen
  // instead of treating those links as proof that navigation has completed.
  if (tab === 'weekly-results' && await page.getByTestId('weekly-results').isVisible().catch(() => false)) {
    return;
  }

  if (tab === 'standings' || tab === 'stats' || tab === 'roster') {
        const textBtn = page.getByRole('tab', { name: new RegExp('^' + tab, 'i') }).first();
        if (await textBtn.isVisible().catch(() => false)) {
            await textBtn.click({ force: true });
            return;
        }
        const backupTextBtn = page.locator('button', { hasText: new RegExp('^' + tab, 'i') }).first();
        if (await backupTextBtn.isVisible().catch(() => false)) {
            await backupTextBtn.click({ force: true });
            return;
        }
        const anyBtn = page.locator('button, [role="tab"]');
        const count = await anyBtn.count();
        for (let i = 0; i < count; i++) {
            const b = anyBtn.nth(i);
            const text = await b.innerText();
            if (text && text.toLowerCase().includes(tab)) {
                 try {
                     await b.click({ timeout: 1000 });
                     return;
                 } catch (e) {
                 }
            }
        }
  }
  if (tab === 'standings' || tab === 'stats' || tab === 'roster' || tab === 'league') {
    // For legacy mobile hub where tabs are just generic buttons
    await page.evaluate((t) => {
        const btns = Array.from(document.querySelectorAll('button, [role="tab"], .nav-item'));
        const target = btns.find(b => b.innerText && b.innerText.trim().toLowerCase() === t.toLowerCase());
        if (target) target.click();
    }, tab);
    await page.waitForTimeout(500);
    return;
  }
  try {
    await expect(sectionTab, `Could not open tab "${tab}" (section tab missing after primary nav)`).toBeVisible({ timeout: 5000 });
    await sectionTab.click({ force: true });
  } catch (e) {
    if (tab === 'standings' || tab === 'stats' || tab === 'roster') {
        const textBtn = page.getByRole('tab', { name: new RegExp('^' + tab, 'i') }).first();
        if (await textBtn.isVisible().catch(() => false)) {
            await textBtn.click({ force: true });
            return;
        }
        const backupTextBtn = page.locator('button', { hasText: new RegExp('^' + tab, 'i') }).first();
        if (await backupTextBtn.isVisible().catch(() => false)) {
            await backupTextBtn.click({ force: true });
            return;
        }
        const anyBtn = page.locator('button, [role="tab"]');
        const count = await anyBtn.count();
        for (let i = 0; i < count; i++) {
            const b = anyBtn.nth(i);
            const text = await b.innerText();
            if (text && text.toLowerCase().includes(tab)) {
                 try {
                     await b.click({ timeout: 1000 });
                     return;
                 } catch (e) {
                 }
            }
        }
    }
    throw e;
  }
}

/** After advancing the season, completed box scores live on the prior week’s slate. */
export async function selectScheduleWeekTab(page, weekNumber) {
  await goToTab(page, 'schedule');
  const weekRow = page.locator('[aria-label="Week selector"]');
  await weekRow.getByRole('tab', { name: String(weekNumber), exact: true }).click();
}

/**
 * Close the weekly GM briefing if this week opens one. It renders shortly after
 * the week lands (it loads the box score first), so wait for it only when the
 * user's team has a result to brief and no Playoff Bracket replaced it.
 */
async function closeWeeklyBriefing(page) {
  const expected = await page.evaluate(() => {
    const { league, lastResults } = window?.state ?? {};
    const uid = Number(league?.userTeamId);
    return ['preseason', 'regular', 'playoffs'].includes(league?.phase)
      && (lastResults ?? []).some((r) => Number(r?.homeId) === uid || Number(r?.awayId) === uid)
      && !document.querySelector('[data-testid="playoff-bracket-dialog"]');
  });
  if (!expected) return;
  const close = page.getByTestId('post-game-summary-close');
  try {
    await close.waitFor({ state: 'visible', timeout: 5000 });
  } catch (err) {
    if (err.name !== 'TimeoutError') throw err;
    return;
  }
  await close.click();
  await expect(close).toBeHidden();
}

export async function simulateSingleWeek(page, options = {}) {
  const { advanceAnyway = false } = options;
  const startWeek = await page.evaluate(() => window?.state?.league?.week ?? 1);

  if (advanceAnyway) {
    await page.evaluate(() => {
      try {
        const PREP_KEY = 'footballgm_weekly_prep_v1';
        const league = window?.state?.league ?? {};
        const seasonId = league?.seasonId ?? league?.year ?? 'season';
        const week = league?.week ?? 1;
        const userTeamId = league?.userTeamId ?? 'user';
        const slotKey = `${seasonId}:${week}:${userTeamId}`;
        const stored = JSON.parse(window.localStorage.getItem(PREP_KEY) ?? '{}');
        stored[slotKey] = {
          lineupChecked: true,
          injuriesReviewed: true,
          opponentScouted: true,
          planReviewed: true,
          ...(stored[slotKey] ?? {}),
          planReviewed: true,
        };
        window.localStorage.setItem(PREP_KEY, JSON.stringify(stored));
      } catch (_e) { /* non-fatal */ }
    });
    // Let the readiness state settle if the CTA is rendered. This is a probe,
    // not an assertion: readiness may still be gated (that is exactly what the
    // "Advance anyway" branch below exists to bypass), so we must not fail here.
    const advanceCta = page.getByTestId('advance-week-cta');
    try {
      await advanceCta.waitFor({ state: 'visible', timeout: 500 });
      try {
        await expect(advanceCta).toBeEnabled({ timeout: 500 });
      } catch (err) {
        if (err.name !== 'TimeoutError') throw err;
      }
    } catch (err) {
      if (err.name !== 'TimeoutError') throw err;
    }
  }

  const advanceCta = page.getByTestId('advance-week-cta');
  let ctaVisible = false;
  try {
    await advanceCta.waitFor({ state: 'visible', timeout: 1000 });
    ctaVisible = true;
  } catch (err) {
    if (err.name !== 'TimeoutError') throw err;
  }

  if (ctaVisible) {
    await advanceCta.click();
  } else {
    await page.evaluate(() => {
      const btn = document.querySelector('.app-advance-btn');
      if (btn) btn.click();
      else if (window.handleGlobalAdvance) window.handleGlobalAdvance();
    });
  }
  // The advance flow can present two dialogs in order: an optional readiness
  // gate ("Advance anyway"), then the user-game prompt (skip presentation).
  // Each is handled with an explicit visibility probe — but once we commit to a
  // branch, the button's enabled state is asserted and the click is NOT
  // swallowed. A missing button that WAS visible then fails loudly; the final
  // week-advance assertion below guarantees the transition actually happened.
  if (advanceAnyway) {
    const advanceAnywayBtn = page.getByRole('button', { name: /Advance anyway/i });
    try {
      await advanceAnywayBtn.waitFor({ state: 'visible', timeout: 2000 });
      await expect(advanceAnywayBtn).toBeEnabled({ timeout: 5000 });
      await advanceAnywayBtn.click();
    } catch (err) {
      if (err.name !== 'TimeoutError') throw err;
    }
  }
  const skipPromptBtn = page.getByRole('button', { name: /Simulate Week \(Skip Presentation\)/i });
  try {
    await page.getByText('More Options', { exact: true }).waitFor({ state: 'visible', timeout: 10000 });
    await page.getByText('More Options', { exact: true }).click();
    await skipPromptBtn.waitFor({ state: 'visible', timeout: 10000 });
    await expect(skipPromptBtn).toBeEnabled({ timeout: 5000 });
    await skipPromptBtn.click();
  } catch (err) {
    if (err.name !== 'TimeoutError') throw err;
  }
  await page.waitForFunction(
    (baseline) => {
      const week = window?.state?.league?.week ?? baseline;
      const phase = window?.state?.league?.phase;
      return week > baseline || phase === 'offseason_resign' || phase === 'offseason' || phase === 'free_agency' || phase === 'draft';
    },
    startWeek,
    { timeout: 90000 },
  );
  await closeWeeklyBriefing(page);
}
