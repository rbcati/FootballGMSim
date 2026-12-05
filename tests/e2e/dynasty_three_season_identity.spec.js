/**
 * Three offseasons in a fresh Buffalo 2026 franchise, in the real app:
 *
 *   D1  — the Free Agency screen exits "loading" and shows a non-empty pool in
 *         Offseasons 1–3 (also after a reload); every Let-Walk player that did
 *         not retire is in that pool, by player id.
 *   D9  — every departure of the Re-signing → Free Agency advance has an
 *         explicit disposition (by id) in the advance's ledger, and drafted
 *         rookies who later leave are logged too.
 *   D4  — retained contracts tick down exactly once per offseason; 4-year
 *         rookie deals read 4 → 3 → 2; the roster shows contract.years.
 *   D10 — every Buffalo pick in Drafts 1–3 joins the roster as the same player
 *         (id, name, position) on a 4-year deal and matches Draft History.
 *
 * The data comes through window.gameController — the same hook (and payload
 * decoding) the screens use — and the Free Agency screen is checked in the DOM.
 */
import { test, expect } from '@playwright/test';

test.setTimeout(3_600_000);
test.use({ actionTimeout: 30_000 });

const USER = 0;

async function dismissPreviewDrawer(page) {
  if (new URL(page.url()).hostname.endsWith('.netlify.app')) {
    const frame = page.locator('iframe[src*="app.netlify.com/cdp"]');
    if (await frame.count()) {
      await page.frameLocator('iframe[src*="app.netlify.com/cdp"]').locator('button[aria-label="Dismiss"], button[title="Dismiss"]').first()
        .click({ timeout: 10_000 }).catch(() => {});
    }
  }
}

async function closeOverlays(page) {
  for (const name of ["Let's Go!", 'Close changelog', 'Continue', 'Proceed to Offseason']) {
    const b = page.getByRole('button', { name, exact: true });
    if (await b.isVisible().catch(() => false)) await b.click().catch(() => {});
  }
  const briefing = page.getByRole('dialog', { name: 'Weekly GM briefing', exact: true });
  if (await briefing.isVisible().catch(() => false)) await page.keyboard.press('Escape');
}

async function reloadApp(page) {
  await page.reload();
  await dismissPreviewDrawer(page);
  await expect(page.getByTestId('app-shell-ready')).toBeVisible({ timeout: 90_000 });
  await page.waitForFunction(() => window.state?.league?.phase && window.gameController, null, { timeout: 90_000 });
  await closeOverlays(page);
}

const phase = (page) => page.evaluate(() => window.state?.league?.phase ?? null);

async function openTab(page, nav, tab) {
  await closeOverlays(page);
  await page.locator(`[data-testid="${nav}"], [data-testid="primary-${nav}"]`).first().click();
  await page.getByTestId(`section-tab-${tab}`).click();
}

/** Roster to exactly 53 with user actions (release lowest OVR, never `keep`). */
async function setRosterTo53(page, keepIds = []) {
  await page.evaluate(async ({ USER: uid, keep }) => {
    const gc = window.gameController;
    const roster = (await gc.getRoster(uid)).payload.players.slice()
      .sort((a, b) => (a.ovr - b.ovr) || String(a.id).localeCompare(String(b.id)));
    const extra = roster.length - 53;
    if (extra > 0) {
      const ids = roster.filter((p) => !keep.includes(String(p.id))).slice(0, extra).map((p) => p.id);
      await gc.bulkReleasePlayers(uid, ids);
    }
    const now = (await gc.getRoster(uid)).payload.players.length;
    if (now < 53) await gc.fillRosterToMinimum(uid);
  }, { USER, keep: keepIds.map(String) });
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

test('three offseasons: FA pool, dispositions, contract ticks and 1:1 draft picks', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.dismiss());
  await page.goto('/');
  await dismissPreviewDrawer(page);
  await page.getByTestId('start-new-franchise-cta').first().click();
  await page.locator('.team-card').filter({ hasText: 'Buffalo' }).click();
  await page.getByTestId('onboarding-continue-button').click();
  await page.locator('.settings-group').filter({ has: page.locator('label', { hasText: 'Starting Year' }) }).locator('input').fill('2026');
  await page.getByTestId('onboarding-continue-button').click();
  await page.getByTestId('start-dynasty-button').click();
  await expect(page.getByTestId('franchise-hq')).toBeVisible({ timeout: 90_000 });
  await closeOverlays(page);

  let prevDraft = null; // { season, picks: [{id,name,pos,overall}] }
  for (let season = 1; season <= 3; season += 1) {
    const S = `Offseason ${season}`;
    await test.step(`${S}: re-signing → free agency`, async () => {
      await simToResignWindow(page);
      const before = await page.evaluate(async (uid) => (await window.gameController.getRoster(uid)).payload.players
        .map((p) => ({ id: String(p.id), name: p.name, years: p.contract?.years ?? null, total: p.contract?.yearsTotal ?? null })), USER);
      const walking = before.filter((p) => Number(p.years) <= 1);
      const adv = await page.evaluate(async ({ uid, ids }) => {
        const gc = window.gameController;
        for (const id of ids) await gc.updatePlayerManagement(id, uid, { extensionDecision: 'let_walk' });
        const res = await gc.advanceOffseason();
        return JSON.parse(JSON.stringify(res?.payload?.userDispositions ?? null));
      }, { uid: USER, ids: walking.map((p) => p.id) });
      await expect.poll(() => phase(page), { timeout: 180_000 }).toBe('free_agency');

      const after = await page.evaluate(async (uid) => (await window.gameController.getRoster(uid)).payload.players
        .map((p) => ({ id: String(p.id), years: p.contract?.years ?? null })), USER);
      const afterById = new Map(after.map((p) => [p.id, p]));
      const departed = before.filter((p) => !afterById.has(p.id));
      const ledgerById = new Map((adv?.rows ?? []).map((r) => [String(r.playerId), r]));

      // D9: every departure has a logged disposition (by id).
      expect.soft(adv, `[D9] ${S}: the advance returned no disposition ledger`).not.toBeNull();
      const missing = departed.filter((p) => !ledgerById.has(p.id)).map((p) => `${p.name} (${p.id})`);
      expect.soft(missing, `[D9] ${S}: departures without a disposition`).toEqual([]);
      expect.soft((adv?.rows ?? []).filter((r) => r.disposition === 'unaccounted').map((r) => r.name), `[D9] ${S}: unaccounted departures`).toEqual([]);
      if (prevDraft) {
        const goneRookies = prevDraft.picks.filter((pk) => !afterById.has(String(pk.id)));
        const unlogged = goneRookies.filter((pk) => before.some((b) => b.id === String(pk.id)) && !ledgerById.has(String(pk.id)));
        expect.soft(unlogged.map((pk) => pk.name), `[D9] ${S}: drafted rookies that left without a logged disposition`).toEqual([]);
      }

      // D4: one tick for every retained contract; rookies 4 → 3 → 2.
      const badTicks = after.map((a) => ({ a, b: before.find((x) => x.id === a.id) }))
        .filter(({ a, b }) => b && Number(a.years) !== Number(b.years) - 1)
        .map(({ a, b }) => `${b.name}: ${b.years} → ${a.years}`);
      expect.soft(badTicks, `[D4] ${S}: contracts that did not tick down exactly once`).toEqual([]);
      if (prevDraft) {
        const expected = 4 - (season - prevDraft.season);
        const off = prevDraft.picks.filter((pk) => afterById.has(String(pk.id)) && Number(afterById.get(String(pk.id)).years) !== expected)
          .map((pk) => `${pk.name}: ${afterById.get(String(pk.id)).years}`);
        expect.soft(off, `[D4] ${S}: rookies drafted in Offseason ${prevDraft.season} should show ${expected} years`).toEqual([]);
      }

      // D1: the FA pool the screens use (hook-decoded) and the screen itself.
      const checkPool = async (label) => {
        const pool = await page.evaluate(async () => {
          const res = await window.gameController.getFreeAgents();
          const p = res?.payload ?? {};
          return { phase: p.phase ?? null, ids: (p.freeAgents ?? []).map((f) => String(f.id)), retired: (p.freeAgents ?? []).filter((f) => f.status === 'retired').length };
        });
        expect.soft(pool.ids.length, `[D1] ${S} ${label}: FA pool is empty (phase ${pool.phase})`).toBeGreaterThan(0);
        expect.soft(pool.phase, `[D1] ${S} ${label}: FA payload phase`).toBe('free_agency');
        expect.soft(pool.retired, `[D1] ${S} ${label}: retired players listed as free agents`).toBe(0);
        const walkedOut = walking.filter((p) => !afterById.has(p.id) && ledgerById.get(p.id)?.disposition !== 'retired');
        const notInPool = walkedOut.filter((p) => !pool.ids.includes(p.id)).map((p) => `${p.name} (${p.id})`);
        expect.soft(notInPool, `[D1/D9] ${S} ${label}: Let-Walk players missing from the FA pool`).toEqual([]);
        await openTab(page, 'nav-transactions', 'free-agency');
        await expect.soft(page.locator('body'), `[D1] ${S} ${label}: Free Agency screen shows a non-empty pool`)
          .toContainText(/Showing [1-9]\d* of [1-9]\d* free agents/, { timeout: 60_000 });
        await expect.soft(page.locator('body')).not.toContainText('Showing 0 of 0 free agents');
        await expect.soft(page.locator('body')).not.toContainText('No free agents available');
      };
      await checkPool('before reload');
      await reloadApp(page);
      await checkPool('after reload');
    });

    await test.step(`${S}: draft → roster 1:1 → Draft History`, async () => {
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

      const picks = await page.evaluate(async () => {
        const gc = window.gameController;
        let st = (await gc.startDraft()).payload;
        const made = [];
        for (let guard = 0; guard < 600 && st && st.currentPickIndex != null && !st.isDraftComplete; guard += 1) {
          if (st.isUserPick) {
            const used = new Set(made.map((m) => m.pos));
            const board = (st.prospects ?? []).slice();
            const choice = board.find((p) => !used.has(p.pos)) ?? board[0];
            made.push({ id: String(choice.id), name: choice.name, pos: choice.pos, overall: st.currentPick?.overall ?? null });
            st = (await gc.makeDraftPick(choice.id)).payload;
          } else {
            st = (await gc.simDraftPick()).payload;
          }
        }
        return made;
      });
      await expect.poll(() => phase(page), { timeout: 300_000 }).toBe('preseason');
      expect.soft(picks.length, `[D10] ${S}: Buffalo made fewer than 7 picks`).toBeGreaterThanOrEqual(7);

      const verify = async (label) => {
        const data = await page.evaluate(async ({ uid, ids }) => {
          const gc = window.gameController;
          const roster = (await gc.getRoster(uid)).payload.players;
          const classes = (await gc.getDraftClasses()).payload?.classes ?? [];
          let model = null;
          for (const c of classes) {
            const m = (await gc.getDraftClass({ seasonId: c.seasonId })).payload?.model;
            if ((m?.picks ?? []).some((p) => ids.includes(String(p.playerId)))) { model = m; break; }
          }
          return {
            roster: roster.map((p) => ({ id: String(p.id), name: p.name, pos: p.pos, years: p.contract?.years ?? null })),
            history: (model?.picks ?? []).filter((p) => Number(p.draftTeamId) === uid)
              .map((p) => ({ id: String(p.playerId), name: p.playerName, pos: p.pos, overall: p.overall })),
          };
        }, { uid: USER, ids: picks.map((p) => p.id) });
        const rosterById = new Map(data.roster.map((p) => [p.id, p]));
        const historyById = new Map(data.history.map((p) => [p.id, p]));
        const notLanded = picks.filter((pk) => {
          const r = rosterById.get(pk.id);
          return !r || r.name !== pk.name || r.pos !== pk.pos || Number(r.years) !== 4;
        }).map((pk) => `#${pk.overall} ${pk.pos} ${pk.name} (${pk.id}) → ${JSON.stringify(rosterById.get(pk.id) ?? null)}`);
        expect.soft(notLanded, `[D10] ${S} ${label}: picks not on the roster as drafted`).toEqual([]);
        const historyMismatch = picks.filter((pk) => {
          const h = historyById.get(pk.id);
          return !h || h.name !== pk.name || h.pos !== pk.pos || Number(h.overall) !== Number(pk.overall);
        }).map((pk) => `#${pk.overall} ${pk.pos} ${pk.name} → history ${JSON.stringify(historyById.get(pk.id) ?? null)}`);
        expect.soft(historyMismatch, `[D10] ${S} ${label}: Draft History disagrees with the picks`).toEqual([]);
        expect.soft(data.history.length, `[D10] ${S} ${label}: Draft History lists extra Buffalo picks`).toBe(picks.length);
      };
      await verify('after draft');
      await reloadApp(page);
      await verify('after reload');

      await setRosterTo53(page, picks.map((p) => p.id));
      prevDraft = { season, picks };
    });
  }
  expect(errors.filter((m) => /Minified React error|Maximum update depth/.test(m))).toEqual([]);
});
