/**
 * D10 — Draft History vs roster identity across three drafts, the way the
 * browser audit plays them (PR #1812, Muse on efa321c9):
 *
 *   each offseason → draft room → "Sim to my pick" → Buffalo's first picks by
 *   clicking Draft → "Sim to Season" (confirm → proceed) auto-drafts the rest
 *   of Buffalo's picks and runs the rollover → reload.
 *
 * The audit saw Draft 1 match 7/7 but Drafts 2 and 3 show a different player
 * in Draft History than on the roster for Buffalo's later (auto) picks — same
 * position, same slot salary, 4-year deal — and it survived a reload.
 *
 * For every Buffalo pick of each draft this checks, by player id:
 *   Draft History row (id, name, pos, slot) == the rostered rookie record
 *   and every Buffalo rookie of that draft year on the roster is in Draft History
 * before and after a reload.
 */
import { test, expect } from '@playwright/test';
import { openSpeedMenuItem } from './helpers/speedMenu.js';

test.setTimeout(3_600_000);
test.use({ actionTimeout: 30_000 });

const USER = 0;
const MANUAL_PICKS = 4;
// D10_CANCEL=1: also cancel the Sim to Season mid-draft, reload, and resume
// (the PR #1809 Cancel → Reload → Resume path) before checking.
const CANCEL_RESUME = process.env.D10_CANCEL === '1';

async function closeOverlays(page) {
  for (const name of ["Let's Go!", 'Close changelog', 'Continue', 'Proceed to Offseason']) {
    const b = page.getByRole('button', { name, exact: true });
    if (await b.isVisible().catch(() => false)) await b.click().catch(() => {});
  }
  const briefing = page.getByRole('dialog', { name: 'Weekly GM briefing', exact: true });
  if (await briefing.isVisible().catch(() => false)) await page.keyboard.press('Escape');
}

const phase = (page) => page.evaluate(() => window.state?.league?.phase ?? null);

async function reloadApp(page) {
  await page.reload();
  await expect(page.getByTestId('app-shell-ready')).toBeVisible({ timeout: 90_000 });
  await page.waitForFunction(() => window.state?.league?.phase && window.gameController, null, { timeout: 90_000 });
  await closeOverlays(page);
}

async function simToResignWindow(page) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if ((await phase(page)) === 'offseason_resign') return;
    await page.evaluate(() => window.gameController.simToPhase('offseason'));
    await expect.poll(async () => {
      await closeOverlays(page);
      const st = await page.evaluate(() => ({ phase: window.state?.league?.phase, busy: !!(window.state?.busy || window.state?.simulating || window.state?.batchSim?.running) }));
      return st.phase === 'offseason_resign' || (!st.busy && ['preseason', 'regular'].includes(st.phase));
    }, { timeout: 900_000, intervals: [3_000] }).toBe(true);
  }
  await expect.poll(() => phase(page), { timeout: 60_000 }).toBe('offseason_resign');
}

async function setRosterTo53(page) {
  await page.evaluate(async (uid) => {
    const gc = window.gameController;
    const roster = (await gc.getRoster(uid)).payload.players.slice()
      .sort((a, b) => (a.ovr - b.ovr) || String(a.id).localeCompare(String(b.id)));
    const extra = roster.length - 53;
    if (extra > 0) await gc.bulkReleasePlayers(uid, roster.slice(0, extra).map((p) => p.id));
    if ((await gc.getRoster(uid)).payload.players.length < 53) await gc.fillRosterToMinimum(uid);
  }, USER);
}

const draftState = (page) => page.evaluate(async () => {
  const res = await window.gameController.getDraftState();
  const ds = res?.payload ?? res;
  return { index: Number(ds?.currentPickIndex ?? NaN), isUserPick: !!ds?.isUserPick };
});

async function dismissPickGrade(page) {
  const card = page.getByTestId('pick-grade-modal');
  await card.waitFor({ state: 'visible', timeout: 2_000 }).catch(() => {});
  if (await card.isVisible().catch(() => false)) await card.click({ position: { x: 5, y: 5 } });
  await expect(card).toHaveCount(0);
}

async function simToMyPick(page) {
  if ((await draftState(page)).isUserPick) return;
  await page.getByRole('button', { name: /Sim to my pick/i }).first().click({ timeout: 10_000 });
  await expect.poll(async () => (await draftState(page)).isUserPick, { timeout: 120_000 }).toBe(true);
}

/** Buffalo's draft-year rookies on the roster, and Draft History's Buffalo rows for that class. */
async function snapshot(page, draftYear) {
  return page.evaluate(async ({ uid, year }) => {
    const gc = window.gameController;
    const roster = (await gc.getRoster(uid)).payload.players;
    // This draft's rookies: the only 4-year rookie-scale deals on the roster
    // (earlier classes have ticked to 3 or fewer).
    const rookies = roster.filter((p) => p.contract?.rookieScale && Number(p.contract?.years) === 4)
      .map((p) => ({ id: String(p.id), name: p.name, pos: p.pos, salary: p.contract?.baseAnnual ?? null, years: p.contract?.years ?? null }));
    const classes = (await gc.getDraftClasses()).payload?.classes ?? [];
    let history = [];
    for (const c of classes) {
      const model = (await gc.getDraftClass({ seasonId: c.seasonId })).payload?.model;
      if (Number(model?.year) !== Number(year)) continue;
      history = (model?.picks ?? []).filter((p) => Number(p.draftTeamId) === uid)
        .map((p) => ({ id: String(p.playerId), name: p.playerName, pos: p.pos, overall: p.overall, seasonId: c.seasonId }));
    }
    return { rookies, history, rosterIds: roster.map((p) => String(p.id)) };
  }, { uid: USER, year: draftYear });
}

function compare(snap) {
  const rosterById = new Map(snap.rookies.map((r) => [r.id, r]));
  const historyIds = new Set(snap.history.map((h) => h.id));
  const mismatches = [];
  for (const h of snap.history) {
    const r = rosterById.get(h.id);
    if (!r) {
      const samePos = snap.rookies.filter((x) => x.pos === h.pos && !historyIds.has(x.id));
      mismatches.push(`#${h.overall} history ${h.pos} ${h.name} (${h.id}) is not a rostered rookie; unlisted ${h.pos} rookies on roster: ${samePos.map((x) => `${x.name} (${x.id}) $${x.salary}M/${x.years}yr`).join(', ') || 'none'}`);
    } else if (r.name !== h.name || r.pos !== h.pos) {
      mismatches.push(`#${h.overall} history ${h.pos} ${h.name} vs roster ${r.pos} ${r.name} (same id ${h.id})`);
    }
  }
  const unlisted = snap.rookies.filter((r) => !historyIds.has(r.id))
    .map((r) => `roster rookie ${r.pos} ${r.name} (${r.id}) $${r.salary}M/${r.years}yr not in Draft History`);
  return { mismatches, unlisted };
}

test('three drafts: manual early picks, then Sim to Season — Draft History matches the roster by id', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.dismiss());
  await page.goto('/');
  await page.getByTestId('start-new-franchise-cta').first().click();
  await page.locator('.team-card').filter({ hasText: 'Buffalo' }).click();
  await page.getByTestId('onboarding-continue-button').click();
  await page.locator('.settings-group').filter({ has: page.locator('label', { hasText: 'Starting Year' }) }).locator('input').fill('2026');
  await page.getByTestId('onboarding-continue-button').click();
  await page.getByTestId('start-dynasty-button').click();
  await expect(page.getByTestId('franchise-hq')).toBeVisible({ timeout: 90_000 });
  await closeOverlays(page);

  for (let season = 1; season <= 3; season += 1) {
    const D = `Draft ${season}`;
    await test.step(`${D}: offseason → draft room`, async () => {
      await simToResignWindow(page);
      await page.evaluate(() => window.gameController.advanceOffseason());
      await expect.poll(() => phase(page), { timeout: 180_000 }).toBe('free_agency');
      for (let i = 0; i < 12 && (await phase(page)) === 'free_agency'; i += 1) {
        const day = await page.evaluate(() => window.state.league.freeAgencyState?.day ?? 0);
        await page.evaluate(() => window.gameController.advanceFreeAgencyDay());
        await expect.poll(async () => (await phase(page)) !== 'free_agency'
          || (await page.evaluate(() => window.state.league.freeAgencyState?.day ?? 0)) !== day, { timeout: 180_000 }).toBe(true);
      }
      for (let i = 0; i < 8 && (await phase(page)) === 'draft_combine'; i += 1) {
        await page.evaluate(() => window.gameController.advanceCombineWeek());
        await page.waitForTimeout(1500);
      }
      await expect.poll(() => phase(page), { timeout: 120_000 }).toBe('draft');
      await page.evaluate((uid) => window.gameController.fillRosterToMinimum(uid), USER);
      await closeOverlays(page);
      await page.locator('[data-testid="nav-transactions"], [data-testid="primary-nav-transactions"]').first().click();
      await page.getByTestId('section-tab-draft').click();
      await expect(page.getByRole('button', { name: /Sim to my pick/i }).first()).toBeVisible({ timeout: 60_000 });
    });

    let draftYear = null;
    await test.step(`${D}: ${MANUAL_PICKS} Buffalo picks by hand, then Sim to Season`, async () => {
      draftYear = await page.evaluate(() => Number(window.state?.league?.year));
      for (let n = 0; n < MANUAL_PICKS; n += 1) {
        await simToMyPick(page);
        const before = (await draftState(page)).index;
        const draftBtn = page.getByRole('row').getByRole('button', { name: 'Draft', exact: true }).first();
        await expect(draftBtn).toBeEnabled({ timeout: 30_000 });
        await draftBtn.click();
        await expect.poll(async () => (await draftState(page)).index, { timeout: 30_000 }).toBeGreaterThan(before);
        await dismissPickGrade(page);
      }
      const startSim = async () => {
        await openSpeedMenuItem(page, 'Sim to Season');
        const confirm = page.getByTestId('sim-confirm-proceed');
        if (await confirm.isVisible({ timeout: 5_000 }).catch(() => false)) await confirm.click();
      };
      const afterManual = (await draftState(page)).index;
      await startSim();
      if (CANCEL_RESUME) {
        // Cancel a few picks into the auto-draft, reload, resume.
        const shownPick = async () => Number(((await page.getByTestId('batch-sim-progress').innerText().catch(() => '')).match(/Pick (\d+) of/) || [])[1] || 0);
        await expect.poll(shownPick, { timeout: 120_000, intervals: [50] }).toBeGreaterThanOrEqual(afterManual + 25);
        await page.locator('.app-batch-overlay').getByTestId('batch-sim-cancel').click();
        await expect(page.locator('.app-batch-overlay')).toHaveCount(0, { timeout: 60_000 });
        console.log(`[D10] ${D}: cancelled at pick ${(await draftState(page)).index} (phase ${await phase(page)})`);
        await reloadApp(page);
        if ((await phase(page)) === 'draft') {
          await page.locator('[data-testid="nav-transactions"], [data-testid="primary-nav-transactions"]').first().click().catch(() => {});
          await page.getByTestId('section-tab-draft').click().catch(() => {});
          await startSim();
        }
      }
      await expect.poll(async () => { await closeOverlays(page); return phase(page); }, { timeout: 900_000, intervals: [3_000] }).toBe('preseason');
    });

    await test.step(`${D}: Draft History vs roster, before and after reload`, async () => {
      for (const label of ['after Sim to Season', 'after reload']) {
        if (label === 'after reload') await reloadApp(page);
        const snap = await snapshot(page, draftYear);
        const { mismatches, unlisted } = compare(snap);
        console.log(`[D10] ${D} (${draftYear}) ${label}: history ${snap.history.length}, rookies ${snap.rookies.length}; mismatches ${JSON.stringify(mismatches)}; unlisted ${JSON.stringify(unlisted)}`);
        test.info().annotations.push({ type: `${D} ${label}`, description: `history ${snap.history.length}, roster rookies ${snap.rookies.length}; ${mismatches.length} mismatches, ${unlisted.length} unlisted` });
        expect.soft(snap.history.length, `[D10] ${D} (${draftYear}) ${label}: Buffalo has 7 Draft History rows`).toBe(7);
        expect.soft(mismatches, `[D10] ${D} (${draftYear}) ${label}: Draft History row ≠ rostered player (by id)`).toEqual([]);
        expect.soft(unlisted, `[D10] ${D} (${draftYear}) ${label}: rostered rookie missing from Draft History`).toEqual([]);
      }
      await setRosterTo53(page);
    });
  }
  expect(errors.filter((m) => /Minified React error|Maximum update depth/.test(m))).toEqual([]);
});
