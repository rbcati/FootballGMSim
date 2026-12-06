/**
 * Playoff Bracket focus management and modal ownership (PR #1813).
 *
 * While the bracket is open it owns the screen: Tab / Shift+Tab stay inside
 * it, background header / nav controls cannot take focus or be activated by
 * keyboard (global hotkeys included) and cannot launch the "Confirm long
 * simulation" dialog underneath it. Escape closes it and focus returns to the
 * opener. Afterwards the same confirmation opens on top, reachable.
 */
import { test, expect } from '@playwright/test';
import { launchFranchise } from './helpers/franchise.js';
import { openSpeedMenuItem } from './helpers/speedMenu.js';

test.setTimeout(600_000);
test.use({ viewport: { width: 1920, height: 1000 } });

const league = (page) => page.evaluate(() => {
  const l = window.state?.league;
  return l ? { week: l.week, phase: l.phase } : null;
});
const DIALOG = '[data-testid="playoff-bracket-dialog"]';
const focusInBracket = (page) => page.evaluate((sel) => {
  const dialog = document.querySelector(sel);
  const el = document.activeElement;
  return {
    inside: Boolean(dialog && el && dialog.contains(el)),
    inHeader: Boolean(el?.closest('header, nav, .mobile-bottom-bar, [data-testid="app-shell-header"]')),
    desc: el ? `${el.tagName.toLowerCase()}${el.dataset?.testid ? `[${el.dataset.testid}]` : ''} "${(el.textContent || '').trim().slice(0, 30)}"` : 'none',
  };
}, DIALOG);

test('bracket traps Tab and Shift+Tab, blocks the background, and restores focus on close', async ({ page }) => {
  await launchFranchise(page);
  for (const name of ['Close changelog', 'Skip tour']) {
    const b = page.getByRole('button', { name, exact: true });
    if (await b.isVisible().catch(() => false)) await b.click().catch(() => {});
  }
  await page.getByTestId('nav-roster').click();
  const cta = page.getByTestId('header-primary-cta');
  await expect(cta).toBeVisible();
  // The control the user was on when the bracket opened is the opener.
  await cta.focus();

  await page.evaluate(() => window.gameController.simToPhase('playoffs'));
  await expect.poll(async () => (await league(page))?.phase, { timeout: 600_000, intervals: [2_000] }).toBe('playoffs');
  const dialog = page.getByRole('dialog', { name: 'Playoff Bracket' });
  await expect(dialog).toBeVisible({ timeout: 60_000 });
  const go = page.getByRole('button', { name: "Let's Go!", exact: true });
  await expect(go, 'focus moves into the bracket on open').toBeFocused();
  const before = await league(page);

  // ── Tab / Shift+Tab never leave the bracket. ──
  for (const key of ['Tab', 'Shift+Tab']) {
    for (let i = 0; i < 12; i += 1) {
      await page.keyboard.press(key);
      const f = await focusInBracket(page);
      expect(f.inside, `${key} #${i + 1} focused ${f.desc}`).toBe(true);
      expect(f.inHeader).toBe(false);
    }
  }

  // ── Background controls cannot take focus… ──
  for (const testId of ['header-speed-trigger', 'header-primary-cta', 'nav-roster']) {
    await page.evaluate((id) => document.querySelector(`[data-testid="${id}"]`)?.focus(), testId);
    const f = await focusInBracket(page);
    expect(f.inside, `${testId} cannot hold focus (got ${f.desc})`).toBe(true);
  }
  // …or pointer input: the bracket backdrop is what sits over the header.
  const covered = await page.evaluate(() => {
    const t = document.querySelector('[data-testid="header-speed-trigger"]').getBoundingClientRect();
    const hit = document.elementFromPoint(t.left + t.width / 2, t.top + t.height / 2);
    return Boolean(hit?.closest('[data-testid="playoff-bracket-backdrop"]'));
  });
  expect(covered, 'header controls are under the bracket backdrop').toBe(true);

  // ── …or keyboard activation: global hotkeys (Space / Enter advance) are off. ──
  await page.locator(DIALOG).focus();
  await page.keyboard.press('Space');
  await page.locator(DIALOG).focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1_500);
  expect(await league(page), 'hotkeys did not advance behind the bracket').toEqual(before);
  await expect(page.getByRole('dialog', { name: 'Play this week' })).toHaveCount(0);
  await expect(dialog).toBeVisible();

  // ── …nor launch the confirmation underneath it, even if activated directly. ──
  await page.evaluate(() => document.querySelector('[data-testid="header-speed-trigger"]').click());
  await expect(page.getByTestId('header-speed-menu'), 'speed menu does not open behind the bracket').toHaveCount(0);
  await expect(page.getByTestId('sim-confirm-dialog')).toHaveCount(0);

  // ── Escape closes the bracket and restores focus to the opener. ──
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(cta, 'focus returns to the control that opened the bracket').toBeFocused();
  expect(await league(page), 'closing the bracket changes nothing else').toEqual(before);

  // ── With no modal open, the confirmation opens on top and is reachable. ──
  await openSpeedMenuItem(page, 'Sim to Offseason');
  const confirm = page.getByRole('dialog', { name: 'Confirm long simulation' });
  await expect(confirm).toBeVisible();
  const cancel = confirm.getByRole('button', { name: 'Cancel' });
  await expect(cancel).toBeFocused();
  for (const button of [cancel, confirm.getByRole('button', { name: 'Sim anyway' })]) {
    const onTop = await button.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return Boolean(hit && (hit === el || el.contains(hit)));
    });
    expect(onTop, 'confirmation buttons are not covered').toBe(true);
  }
  await cancel.click();
  await expect(confirm).toHaveCount(0);
  expect((await league(page)).phase).toBe('playoffs');
});
