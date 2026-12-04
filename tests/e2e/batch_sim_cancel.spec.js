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
 * PR #1809 audits on c35b7675 and f92250aa (Muse), from the draft room:
 *  2a. With the "Sim to Season" confirm open, picks advanced underneath it in
 *      jumps of +31 (64 -> 95, 96 -> 127, 128 -> 159). Each jump is one
 *      draft-room CPU run: a single worker call that picks until Buffalo's next
 *      pick. A run that had already started when the confirm opened could not be
 *      stopped by pausing the room's timers.
 *  2b. "Sim anyway", then Cancel (click or 300 ms hold): the run reached 2027
 *      Preseason Week 1. The remaining picks took well under a second and the
 *      rollover a few more, so Cancel never landed mid-draft.
 *
 * The draft room now also holds the worker (stopping a run under way within a
 * pick), and Sim to Season's draft runs at a pace a person can follow, with
 * "Draft · Pick N of 224" on the overlay.
 *
 * Round 5 (ae58d909), on a slower browser: Cancel clicked at "Pick 51" never
 * stopped the draft and the run ended with "Cancel came too late". Every pick
 * re-rendered the whole App (and the draft room under the overlay) twice, the
 * main thread fell behind, and the worker, at a fixed pace, ran far ahead of
 * the screen. The overlay's pick line now re-renders on its own, Cancel shows
 * "Cancelling…" at once, and the worker never runs more than a pick ahead of
 * what the page has shown. Checked here with the page's CPU throttled 4x.
 */
const counter = () => page.getByTestId('draft-pick-counter');
const userOnClock = () => page.evaluate(async () => {
  const res = await window.gameController.getDraftState();
  return !!(res?.payload ?? res)?.isUserPick;
});
// Buffalo's pick by clicking Draft on the top prospect; it must register.
// Buffalo sometimes holds back-to-back picks: keep picking until a CPU team
// is on the clock, so a CPU run is due.
async function makeBuffaloPick() {
  do {
    const before = await pickIndex();
    await expect(page.getByRole('row').getByRole('button', { name: 'Draft', exact: true }).first()).toBeEnabled({ timeout: 10_000 });
    await page.getByRole('row').getByRole('button', { name: 'Draft', exact: true }).first().click({ timeout: 10_000 });
    await expect.poll(pickIndex, { timeout: 10_000, message: 'the Draft click made the pick' }).toBe(before + 1);
  } while (await userOnClock() && (await dismissPickGrade(), true));
}
// "Sim to my pick" (shown while a CPU team is on the clock) resumes a paused
// draft and runs it to Buffalo's clock.
async function simToMyPick() {
  if (await userOnClock()) return;
  await page.getByRole('button', { name: /Sim to my pick/i }).first().click({ timeout: 10_000 });
  await expect(page.getByTestId('draft-paused-banner')).toHaveCount(0, { timeout: 30_000 });
  await expect.poll(userOnClock, { timeout: 60_000 }).toBe(true);
}
// The pick-grade card after a pick covers the page; a user clicks it away.
async function dismissPickGrade() {
  const card = page.getByTestId('pick-grade-modal');
  await card.waitFor({ state: 'visible', timeout: 2_000 }).catch(() => {});
  if (await card.isVisible().catch(() => false)) await card.click({ position: { x: 5, y: 5 } });
  await expect(card).toHaveCount(0);
}
const uiPickIndex = async () => Number(((await counter().innerText()).split('/')[0] || '').trim());
const userPicks = () => page.evaluate(async () => {
  const res = await window.gameController.getDraftState();
  const ds = res?.payload ?? res;
  return (ds?.completedPicks ?? []).filter((pk) => Number(pk.teamId) === 0).map((pk) => ({ overall: pk.overall, playerId: String(pk.playerId) }));
});

test('Draft room + Sim to Season: confirm holds the draft (also a CPU run under way); Cancel stops mid-draft; reload, a manual pick and resume all hold', async () => {
  const draftSeasonId = (await league()).seasonId;
  const yearBefore = (await league()).year;
  // Resume the draft the way a user does; it runs to Buffalo's clock.
  await simToMyPick();
  await expect(page.getByTestId('draft-pick-clock')).toBeVisible({ timeout: 30_000 });
  // Room for two more Buffalo picks, the confirm checks and a mid-draft cancel.
  expect(await pickIndex(), 'test 2 cancelled early enough in the draft').toBeLessThan(140);

  // 2a: Buffalo picks, so a CPU run is due. Open the confirm right away and
  // also once the run has had time to start: either way nothing moves while
  // the confirm is open.
  for (const delayMs of [0, 1_300]) {
    await expect(page.getByTestId('draft-pick-clock')).toBeVisible({ timeout: 60_000 });
    await makeBuffaloPick();
    if (delayMs) await page.waitForTimeout(delayMs);
    await dismissPickGrade();
    await page.getByRole('button', { name: 'Sim to Season' }).first().click({ timeout: 10_000 });
    await expect(page.getByTestId('sim-confirm-dialog')).toBeVisible();
    await page.waitForTimeout(500); // a CPU run under way stops within a pick
    const held = await pickIndex();
    await expect.poll(uiPickIndex, { timeout: 10_000 }).toBe(held);
    await page.waitForTimeout(3_500);
    expect(await pickIndex(), `no pick while the confirm is open (opened ${delayMs} ms after Buffalo's pick)`).toBe(held);
    expect(await uiPickIndex()).toBe(held);
    // The confirm's own Cancel resumes the draft at the same pick: the CPU
    // picks continue to Buffalo's next pick and the Draft buttons work.
    const heldOnUserClock = await userOnClock();
    const clockWhileHeld = heldOnUserClock ? await page.getByTestId('draft-pick-clock').innerText() : null;
    await page.getByTestId('sim-confirm-cancel').click();
    await expect(page.getByTestId('sim-confirm-dialog')).toHaveCount(0);
    expect(await pickIndex()).toBe(held);
    if (heldOnUserClock) {
      // The CPU run had finished before the confirm opened (Buffalo on the
      // clock): the pick clock, frozen while the confirm was open, runs again.
      await expect.poll(() => page.getByTestId('draft-pick-clock').innerText(), { timeout: 5_000 }).not.toBe(clockWhileHeld);
    } else {
      await expect.poll(pickIndex, { timeout: 60_000 }).toBeGreaterThan(held);
    }
    test.info().annotations.push({ type: 'confirm', description: `opened ${delayMs} ms after Buffalo's pick: held at ${held} (${heldOnUserClock ? "Buffalo's clock" : 'CPU pick'})` });
    await expect(page.getByTestId('draft-pick-clock')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByRole('row').getByRole('button', { name: 'Draft', exact: true }).first()).toBeEnabled();
  }

  // On Buffalo's clock: the confirm freezes the pick clock too.
  await page.getByRole('button', { name: 'Sim to Season' }).first().click({ timeout: 10_000 });
  await expect(page.getByTestId('sim-confirm-dialog')).toBeVisible();
  const atConfirm = await pickIndex();
  const clockAtConfirm = await page.getByTestId('draft-pick-clock').innerText();
  await page.waitForTimeout(3_500);
  expect(await pickIndex()).toBe(atConfirm);
  expect(await page.getByTestId('draft-pick-clock').innerText(), 'pick clock frozen').toBe(clockAtConfirm);

  // 2b: "Sim anyway", then the real Cancel button, mid-draft, on a slow
  // browser: the page's main thread runs 4x slower (Chromium CPU throttling),
  // as on the audit machine where "Pick 51" was on screen while the worker
  // was already saving the new season.
  await page.getByTestId('sim-confirm-proceed').click();
  await expect(overlay()).toContainText('Simulating to next season', { timeout: 20_000 });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  const shownPick = async () => Number(((await page.getByTestId('batch-sim-progress').innerText()).match(/Draft · Pick (\d+) of 224/) || [])[1] || 0);
  await expect.poll(shownPick, { timeout: 60_000, intervals: [50] }).toBeGreaterThanOrEqual(atConfirm + 20);
  const cancel = overlay().getByTestId('batch-sim-cancel');
  await expect(cancel).toBeEnabled();
  const box = await cancel.boundingBox();
  const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.getAttribute('data-testid'), { x: box.x + box.width / 2, y: box.y + box.height / 2 });
  expect(hit, 'Cancel is the hit target').toBe('batch-sim-cancel');
  // What the user sees at the moment of the click, and what the page shows
  // right after it (before any worker reply).
  await page.evaluate(() => {
    window.__cancelProbe = {};
    window.addEventListener('pointerdown', () => {
      window.__cancelProbe.shownAtClick = document.querySelector('[data-testid="batch-sim-progress"]')?.textContent ?? '';
    }, { capture: true, once: true });
    window.addEventListener('click', () => {
      queueMicrotask(() => setTimeout(() => {
        const btn = document.querySelector('[data-testid="batch-sim-cancel"]');
        window.__cancelProbe.statusAfterClick = document.querySelector('[data-testid="batch-sim-status"]')?.textContent ?? '';
        window.__cancelProbe.disabledAfterClick = btn ? btn.disabled : null;
      }, 0));
    }, { capture: true, once: true });
  });
  await cancel.click();
  await expect.poll(() => page.evaluate(() => window.__cancelProbe?.statusAfterClick ?? null), { timeout: 10_000 }).not.toBeNull();
  const probe = await page.evaluate(() => window.__cancelProbe);
  expect(probe.statusAfterClick, 'immediate "Cancelling…" feedback').toMatch(/^Cancelling/);
  expect(probe.disabledAfterClick, 'Cancel disables at once').toBe(true);
  const shownAtClick = Number((probe.shownAtClick.match(/Pick (\d+) of 224/) || [])[1]);
  expect(shownAtClick, `clicked while "${probe.shownAtClick}" was shown`).toBeGreaterThan(atConfirm);
  await expect(overlay()).toHaveCount(0, { timeout: 60_000 });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  expect(await league()).toMatchObject({ phase: 'draft', year: yearBefore });
  const stoppedAt = await pickIndex();
  expect(stoppedAt, 'stopped mid-draft').toBeLessThan(224);
  expect(stoppedAt - shownAtClick, `stopped at ${stoppedAt}, within 2 picks of the "Pick ${shownAtClick}" on screen at the click`).toBeLessThanOrEqual(2);
  expect(stoppedAt).toBeGreaterThanOrEqual(shownAtClick);
  await expect(page.getByTestId('draft-paused-banner')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('draft-paused-banner')).toContainText('Draft paused');
  await page.waitForTimeout(4_000);
  expect(await pickIndex(), 'nothing moves after the cancel').toBe(stoppedAt);
  const buffaloAtCancel = await userPicks();
  test.info().annotations.push({ type: 'cancel', description: `Cancel clicked at "Pick ${shownAtClick} of 224" (page CPU 4x slower) stopped the draft at pick ${stoppedAt}` });

  // Reload: the interrupted pick and Buffalo's picks are exactly as they were.
  await page.reload();
  await expect.poll(async () => (await league())?.phase, { timeout: 90_000 }).toBe('draft');
  await expect(page.getByTestId('draft-paused-banner')).toBeVisible({ timeout: 30_000 });
  expect(await pickIndex()).toBe(stoppedAt);
  expect(await userPicks()).toEqual(buffaloAtCancel);

  // A manual pick after the cancel persists across reload.
  await simToMyPick();
  await expect(page.getByTestId('draft-pick-clock')).toBeVisible({ timeout: 60_000 });
  const beforeManual = await pickIndex();
  await page.getByRole('row').getByRole('button', { name: 'Draft', exact: true }).first().click({ timeout: 10_000 });
  await expect.poll(pickIndex, { timeout: 10_000 }).toBe(beforeManual + 1);
  await dismissPickGrade();
  const buffaloAfterManual = await userPicks();
  expect(buffaloAfterManual.length).toBe(buffaloAtCancel.length + 1);
  const manual = buffaloAfterManual.at(-1);
  await page.reload();
  await expect.poll(async () => (await league())?.phase, { timeout: 90_000 }).toBe('draft');
  await expect.poll(async () => (await userPicks()).length, { timeout: 30_000 }).toBe(buffaloAfterManual.length);
  expect(await userPicks()).toEqual(expect.arrayContaining([manual]));

  // Resume and finish: 224/224, no duplicates or orphans, 7 Buffalo rookies
  // on the active roster.
  await page.evaluate(() => window.gameController.simToPhase('preseason'));
  await expect.poll(async () => (await league())?.phase, { timeout: 600_000 }).toBe('preseason');
  const model = await page.evaluate(async (seasonId) => {
    const res = await window.gameController.getDraftClass({ seasonId });
    return (res?.payload ?? res)?.model;
  }, draftSeasonId);
  expect(model.picks).toHaveLength(224);
  expect(model.picks.filter((p) => !p.draftTeamAbbr), 'no "—" picks').toEqual([]);
  expect(new Set(model.picks.map((p) => String(p.playerId ?? p.id))).size, 'no player drafted twice').toBe(224);
  const buffaloClass = model.picks.filter((p) => p.draftTeamAbbr === 'BUF');
  expect(buffaloClass).toHaveLength(7);
  for (const pk of buffaloAfterManual) {
    expect(buffaloClass.map((p) => String(p.playerId ?? p.id)), 'picks made before/after the cancel kept').toContain(pk.playerId);
  }
  const roster = await page.evaluate(async () => {
    const res = await window.gameController.getRoster(0);
    const payload = res?.payload ?? res;
    return (payload?.players ?? payload ?? []).map((p) => ({ id: String(p.id), name: p.name, pos: p.pos, status: p.status, teamId: Number(p.teamId) }));
  });
  // Every Buffalo rookie in Draft History is on Buffalo's active roster as
  // the same player: same id, name and position (no shifted or swapped rookies).
  for (const pk of buffaloClass) {
    expect(roster.find((p) => p.id === String(pk.playerId ?? pk.id)), `BUF #${pk.overall} ${pk.pos} ${pk.playerName} on the active roster`)
      .toEqual({ id: String(pk.playerId ?? pk.id), name: pk.playerName, pos: pk.pos, status: 'active', teamId: 0 });
  }
  test.info().annotations.push({ type: 'buffalo-class', description: buffaloClass.map((p) => `#${p.overall} ${p.pos} ${p.playerName}`).join(', ') });
});
