/**
 * Playoff Bracket focus return across the real asynchronous Sim flow
 * (PR #1813 round 4).
 *
 * Sim menu → "Sim to Playoffs" → "Confirm long simulation" → "Sim anyway":
 * the menu and the confirmation unmount and the header controls are disabled
 * while the simulation runs; when it lands, the bracket opens on its own.
 * Closing the bracket must return focus to the control the user started from
 * (the Sim menu trigger), never to <body> or the first header control
 * ("Toggle sound effects"). Season Complete replacing the bracket must keep
 * focus in the new modal.
 */
import { test, expect } from '@playwright/test';
import { goToTab, launchFranchise } from './helpers/franchise.js';

test.setTimeout(600_000);
test.use({ viewport: { width: 1920, height: 1000 } });

const phase = (page) => page.evaluate(() => window.state?.league?.phase ?? null);
const letsGo = (page) => page.getByRole('button', { name: "Let's Go!", exact: true });
const bracketDialog = (page) => page.getByTestId('playoff-bracket-dialog');

async function closeStartupOverlays(page) {
  for (const name of ['Close changelog', 'Skip tour']) {
    const b = page.getByRole('button', { name, exact: true });
    if (await b.isVisible().catch(() => false)) await b.click().catch(() => {});
  }
}

/** What has focus, described for assertions and failure messages. */
const focused = (page) => page.evaluate(() => {
  const el = document.activeElement;
  if (!el || el === document.body) return { body: true };
  return {
    body: false,
    testid: el.dataset?.testid ?? null,
    label: (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 40),
    inBracket: Boolean(el.closest('[data-testid="playoff-bracket-dialog"]')),
  };
});

/** Real clicks through the Sim menu and the confirmation; returns once the bracket opened. */
async function simToPlayoffsThroughMenu(page) {
  await page.getByTestId('header-speed-trigger').click();
  await page.getByRole('menuitem', { name: /Sim to Playoffs/ }).click();
  const confirm = page.getByRole('dialog', { name: 'Confirm long simulation' });
  await expect(confirm).toBeVisible();
  await page.getByRole('button', { name: 'Sim anyway', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect.poll(() => phase(page), { timeout: 300_000, intervals: [1_000] }).toBe('playoffs');
  await expect(bracketDialog(page), 'bracket opens on its own').toBeVisible({ timeout: 60_000 });
  await expect(letsGo(page)).toBeFocused();
}

async function expectTrapped(page) {
  for (let i = 0; i < 10; i += 1) {
    await page.keyboard.press(i % 2 ? 'Shift+Tab' : 'Tab');
    const f = await focused(page);
    expect(f.inBracket, `Tab press ${i + 1} stays in the bracket: ${JSON.stringify(f)}`).toBe(true);
  }
  await letsGo(page).focus();
}

test('Dashboard: Sim menu → Sim to Playoffs → Sim anyway → bracket → Enter on "Let\'s Go!" returns focus to the Sim trigger', async ({ page }) => {
  await launchFranchise(page);
  await closeStartupOverlays(page);
  await expect(page.locator('[data-testid="dashboard-tab-content"]')).toHaveAttribute('data-active-tab', 'HQ');

  await simToPlayoffsThroughMenu(page);
  await expectTrapped(page);

  await page.keyboard.press('Enter');
  await expect(bracketDialog(page)).toHaveCount(0);
  const after = await focused(page);
  expect(after, 'focus returned to the Sim menu trigger').toMatchObject({ body: false, testid: 'header-speed-trigger' });

  // The next Tab continues from the trigger instead of restarting at the top.
  await page.keyboard.press('Tab');
  const next = await focused(page);
  expect(next.body, 'Tab after closing does not fall to <body>').toBe(false);
  expect(next.label, 'Tab after closing does not restart at the sound toggle').not.toMatch(/sound/i);
});

test('Roster: same async flow, closed with Escape, returns focus to the Sim trigger', async ({ page }) => {
  await launchFranchise(page);
  await closeStartupOverlays(page);
  await goToTab(page, 'Roster');

  await simToPlayoffsThroughMenu(page);
  await page.keyboard.press('Escape');
  await expect(bracketDialog(page)).toHaveCount(0);
  expect(await focused(page)).toMatchObject({ body: false, testid: 'header-speed-trigger' });
  // The control focus returned to works: the menu opens from the keyboard.
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('header-speed-menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('header-speed-menu')).toHaveCount(0);
});

test('Season Complete replacing the auto-opened bracket keeps focus in the new modal, then Proceed returns to the Sim trigger', async ({ page }) => {
  await launchFranchise(page);
  await closeStartupOverlays(page);
  await simToPlayoffsThroughMenu(page);

  // Record every element outside a modal that receives focus from here on.
  await page.evaluate(() => {
    window.__focusBehind = [];
    document.addEventListener('focusin', (e) => {
      if (!e.target.closest?.('[aria-modal="true"]')) window.__focusBehind.push(e.target.dataset?.testid || e.target.textContent?.trim().slice(0, 30) || e.target.tagName);
    }, true);
  });
  // The bracket stays open while the rest of the season is simulated.
  await page.evaluate(() => window.gameController.simToPhase('offseason'));
  await expect.poll(() => phase(page), { timeout: 300_000, intervals: [1_000] }).toBe('offseason_resign');
  const proceed = page.getByTestId('season-complete-proceed');
  await expect(proceed).toBeVisible({ timeout: 60_000 });
  await expect(bracketDialog(page)).toHaveCount(0);
  await expect(proceed).toBeFocused();
  expect(await page.evaluate(() => window.__focusBehind), 'nothing behind Season Complete took focus').toEqual([]);

  await page.keyboard.press('Enter');
  await expect(proceed).toHaveCount(0);
  expect(await focused(page)).toMatchObject({ body: false, testid: 'header-speed-trigger' });
});
