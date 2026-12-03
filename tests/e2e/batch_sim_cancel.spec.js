/**
 * The batch-sim overlay's Cancel button stops a live run in the browser.
 *
 * PR #1809 browser audit: on "Simulating to playoffs…" and "Simulating to
 * next season…" (paused mid-draft) Cancel never stopped the run. The overlay
 * had `pointer-events: none` (src/ui/styles/app-mobile.css), which its
 * buttons inherited, so every click fell through to the page underneath and
 * CANCEL_SIM_TO_PHASE was never posted. The worker-level cancel test passed
 * because it calls the worker's onmessage directly and never touches the UI.
 *
 * These tests click the real button (Playwright's click fails if another
 * element would receive the click), then check the run stopped, the draft
 * picks made before the cancel survive a reload, and resuming finishes the
 * draft with every slot filled once and no "—" picks.
 */
import { test, expect } from '@playwright/test';

test.describe.configure({ mode: 'serial' });
test.setTimeout(900_000);

let page;

const league = () => page.evaluate(() => {
  const l = window.state?.league;
  return l ? { phase: l.phase, week: Number(l.week), year: Number(l.year), seasonId: l.seasonId, draftStarted: !!l.draftStarted } : null;
});
const overlay = () => page.locator('.app-batch-overlay');
const pickIndex = () => page.evaluate(async () => {
  const res = await window.gameController.getDraftState();
  const ds = res?.payload ?? res;
  return Number(ds?.currentPickIndex ?? ds?.draftState?.currentPickIndex ?? NaN);
});

async function clickCancel() {
  const cancel = overlay().getByRole('button', { name: 'Cancel' });
  await expect(cancel).toBeEnabled();
  // A real pointer click: fails if the button is not the hit target.
  await cancel.click({ timeout: 5_000 });
  await expect(overlay()).toHaveCount(0, { timeout: 60_000 });
}

test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
  page.on('dialog', (d) => d.accept());
  await page.goto('/');
  await page.getByTestId('start-new-franchise-cta').first().click();
  await page.locator('.team-card').filter({ hasText: 'Buffalo' }).click();
  await page.getByTestId('onboarding-continue-button').click();
  await page.locator('.settings-group').filter({ has: page.locator('label', { hasText: 'Starting Year' }) }).locator('input').fill('2026');
  await page.getByTestId('onboarding-continue-button').click();
  await page.getByTestId('start-dynasty-button').click();
  await expect(page.getByTestId('franchise-hq')).toBeVisible({ timeout: 90_000 });
  const close = page.getByLabel('Close changelog');
  if (await close.isVisible().catch(() => false)) await close.click();
});

test.afterAll(async () => { await page?.close(); });

test('Cancel stops "Simulating to playoffs…"', async () => {
  await page.evaluate(() => window.gameController.simToPhase('playoffs'));
  await expect(overlay()).toBeVisible({ timeout: 20_000 });
  await expect(overlay()).toContainText('Simulating to playoffs');
  await expect.poll(async () => (await league())?.week, { timeout: 60_000 }).toBeGreaterThanOrEqual(2);
  await clickCancel();
  const stopped = await league();
  expect(stopped.phase).toBe('regular');
  // The run is really stopped: no week advances afterwards.
  await page.waitForTimeout(4_000);
  expect(await league()).toMatchObject({ phase: 'regular', week: stopped.week });
});

test('Cancel stops "Simulating to next season…" mid-draft; kept picks survive reload', async () => {
  await page.evaluate(() => window.gameController.simToPhase('playoffs'));
  await expect.poll(async () => (await league())?.phase, { timeout: 300_000 }).toBe('playoffs');
  await page.evaluate(() => window.gameController.simToPhase('offseason'));
  await expect.poll(async () => (await league())?.phase, { timeout: 300_000 }).toMatch(/^offseason/);
  await expect(overlay()).toHaveCount(0, { timeout: 60_000 });

  await page.evaluate(() => window.gameController.simToPhase('preseason'));
  await expect(overlay()).toContainText('Simulating to next season', { timeout: 20_000 });
  const draftSeasonId = (await league()).seasonId;
  // The league view is not refreshed during a batch; the overlay's progress is.
  await expect.poll(() => page.evaluate(() => window.state?.batchSim?.phase), { timeout: 600_000, intervals: [50] }).toBe('draft');
  await page.waitForTimeout(1_000);
  await clickCancel();

  const cancelled = await league();
  expect(cancelled.phase).toBe('draft');
  const keptIndex = await pickIndex();
  expect(keptIndex).toBeGreaterThan(0);
  expect(keptIndex).toBeLessThan(224);
  await page.waitForTimeout(4_000);
  expect(await pickIndex()).toBe(keptIndex);
  expect((await league()).phase).toBe('draft');

  await page.reload();
  // A save in the draft phase reopens on the draft room, not Franchise HQ.
  await expect.poll(async () => (await league())?.phase, { timeout: 90_000 }).toBe('draft');
  await expect(page.getByTestId('draft-paused-banner')).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(4_000);
  expect(await pickIndex()).toBe(keptIndex);
  test.info().annotations.push({ type: 'cancel', description: `kept ${keptIndex} picks at cancel` });
});

/*
 * PR #1809 re-audit on c35b7675 (Muse): from the draft room with Buffalo on
 * the clock, "Sim to Season" → confirm → "Sim anyway", then a 300 ms hold on
 * Cancel. The run went on to Preseason Week 1, and while the confirm sat open
 * the draft room kept auto-picking (54 → 85).
 *
 * Cause: from the draft room the batch finishes the remaining picks in about
 * a second, then spends several seconds in the season rollover, which ignored
 * Cancel and then reported "cancelled" from preseason. A user's Cancel almost
 * always lands in that rollover. The draft room also kept its CPU picks and
 * pick clock running while the (non-modal) confirm was open.
 */
test('Sim to Season from the draft room: no picks while confirming; a Cancel hold stops the run in the draft', async () => {
  const draftSeasonId = (await league()).seasonId;
  const yearBefore = (await league()).year;
  // Resume the draft room the way a user does; it runs to Buffalo's clock.
  await page.getByRole('button', { name: /Sim to my pick/i }).first().click({ timeout: 10_000 });
  await expect(page.getByTestId('draft-paused-banner')).toHaveCount(0, { timeout: 30_000 });
  await page.waitForTimeout(3_000);

  // Header "Sim to Season", then Buffalo makes its pick with the (inline)
  // confirm still open. CPU picks are due next, but the draft room waits
  // while the confirm is open: only Buffalo's own pick is made.
  await page.getByRole('button', { name: 'Sim to Season' }).first().click({ timeout: 10_000 });
  await expect(page.getByTestId('sim-confirm-dialog')).toBeVisible();
  const atConfirm = await pickIndex();
  await page.getByRole('row').getByRole('button', { name: 'Draft', exact: true }).first().click({ timeout: 10_000 });
  await expect.poll(pickIndex, { timeout: 10_000 }).toBe(atConfirm + 1);
  await page.waitForTimeout(6_000); // the pick-grade card closes itself after 3.5 s
  expect(await pickIndex(), 'no CPU pick while the confirm is open').toBe(atConfirm + 1);

  await page.getByTestId('sim-confirm-proceed').click();
  await expect(overlay()).toContainText('Simulating to next season', { timeout: 20_000 });
  await page.waitForTimeout(1_500);
  // A real 300 ms press-and-hold on the overlay's Cancel.
  const cancel = overlay().getByTestId('batch-sim-cancel');
  await expect(cancel).toBeEnabled();
  const box = await cancel.boundingBox();
  const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.getAttribute('data-testid'), { x: box.x + box.width / 2, y: box.y + box.height / 2 });
  expect(hit, 'Cancel is the hit target').toBe('batch-sim-cancel');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(300);
  await page.mouse.up();
  await expect(overlay()).toHaveCount(0, { timeout: 120_000 });

  // Stopped in the draft: no new season, and nothing moves afterwards.
  expect(await league()).toMatchObject({ phase: 'draft', year: yearBefore });
  const stoppedAt = await pickIndex();
  await expect(page.getByTestId('draft-paused-banner')).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(5_000);
  expect(await pickIndex()).toBe(stoppedAt);
  expect(await league()).toMatchObject({ phase: 'draft', year: yearBefore });
  test.info().annotations.push({ type: 'cancel', description: `stopped at pick index ${stoppedAt} of 224` });

  // Resume finishes the draft and the rollover; the class is whole.
  await page.evaluate(() => window.gameController.simToPhase('preseason'));
  await expect.poll(async () => (await league())?.phase, { timeout: 600_000 }).toBe('preseason');
  const model = await page.evaluate(async (seasonId) => {
    const res = await window.gameController.getDraftClass({ seasonId });
    return (res?.payload ?? res)?.model;
  }, draftSeasonId);
  expect(model.picks).toHaveLength(224);
  expect(model.picks.filter((p) => !p.draftTeamAbbr), 'no "—" picks').toEqual([]);
  expect(new Set(model.picks.map((p) => String(p.playerId ?? p.id))).size, 'no player drafted twice').toBe(224);
  expect(model.picks.filter((p) => p.draftTeamAbbr === 'BUF')).toHaveLength(7);
});
