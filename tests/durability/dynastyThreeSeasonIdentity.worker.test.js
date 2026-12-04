/**
 * Three-season roster identity / disposition / contract regression (D9, D1,
 * D4, D14, D10) through the REAL worker message protocol.
 *
 * Canonical identity is the player id (never name or roster index):
 *   prospect (status 'draft_eligible', teamId null)
 *     → selection (draftState pick.playerId + DRAFT transaction, same id)
 *     → rookie (same record: teamId = drafting team, 4-year slotted contract)
 *     → active veteran (same id; contract.years ticks down once per season)
 *     → free agent (same id; status 'free_agent', teamId null) or retired
 *       (same id; status 'retired', RETIREMENT transaction).
 *
 * The user team is driven interactively (no batch auto-management): every
 * expiring contract is marked Let Walk, the roster is cut / filled to 53 by
 * explicit user actions, and every user pick is made with MAKE_DRAFT_PICK.
 *
 * Assertions are soft and named "[Dn] ..." so one run reports every broken
 * invariant. Set DEFECT_REPORT=<path> to also write a JSON report.
 */
import 'fake-indexeddb/auto';
import { expect, it } from 'vitest';
import { appendFileSync, writeFileSync } from 'node:fs';
import { toWorker, toUI } from '../../src/worker/protocol.js';
import { dispatchWorker, loadWorkerModule } from '../../src/testSupport/dynastySoakRunner.js';
import { cache } from '../../src/db/cache.js';
import { Utils } from '../../src/core/utils.js';
import { Transactions } from '../../src/db/index.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import * as serialization from '../../src/worker/serialization.js';
import * as contractFormatting from '../../src/ui/utils/contractFormatting.js';

const USER = 0;
const SEASONS = 3;
const LONG = { timeoutMs: 1_800_000 };
const REPORT = process.env.DEFECT_REPORT || null;
const TRACE = process.env.DEFECT_TRACE || null;

const results = [];
function check(name, pass, detail = {}) {
  results.push({ name, pass: !!pass, ...(pass ? {} : { detail }) });
  if (TRACE) appendFileSync(TRACE, `${pass ? 'PASS' : 'FAIL'} ${name}${pass ? '' : ` ${JSON.stringify(detail).slice(0, 600)}`}\n`);
  expect.soft(pass, `${name} ${pass ? '' : JSON.stringify(detail).slice(0, 1500)}`).toBe(true);
}

/** What the UI sees: the hook decodes large payloads when it can (D1). */
const decodeForUi = typeof serialization.decodeWorkerPayload === 'function'
  ? serialization.decodeWorkerPayload
  : (payload) => payload;
const yearsOf = (p) => p?.contract?.years ?? null;
const key = (id) => String(id);

async function req(type, payload = {}, opts = {}) {
  return dispatchWorker(type, payload, { timeoutMs: 600_000, ...opts });
}
/** Fire-and-wait for handlers that do not answer with a dedicated message. */
async function fire(type, payload = {}) {
  globalThis.self.onmessage({ data: { type, payload } });
  return req(toWorker.REQUEST_FULL_STATE, {});
}

async function cutUserRosterTo53(keepIds = new Set()) {
  const roster = cache.getPlayersByTeam(USER).slice().sort((a, b) => (a.ovr - b.ovr) || String(a.id).localeCompare(String(b.id)));
  const extra = roster.length - 53;
  if (extra > 0) {
    const ids = roster.filter((p) => !keepIds.has(key(p.id))).slice(0, extra).map((p) => p.id);
    await req(toWorker.BULK_RELEASE_PLAYERS, { teamId: USER, playerIds: ids });
  }
  if (cache.getPlayersByTeam(USER).length < 53) await req(toWorker.FILL_ROSTER_TO_MINIMUM, { teamId: USER });
}

async function uiFreeAgentPool() {
  const res = await req(toWorker.GET_FREE_AGENTS, {});
  const raw = res.payload;
  const ui = decodeForUi(raw) ?? {};
  return {
    wrapped: typeof raw?._jsonPayload === 'string',
    phase: ui?.phase ?? null,
    ids: new Set((ui?.freeAgents ?? []).map((p) => key(p.id))),
    count: Array.isArray(ui?.freeAgents) ? ui.freeAgents.length : 0,
    statuses: (ui?.freeAgents ?? []).reduce((m, p) => { m[p.status ?? 'none'] = (m[p.status ?? 'none'] ?? 0) + 1; return m; }, {}),
  };
}

async function rosterViewYearsMismatches() {
  const res = await req(toWorker.GET_ROSTER, { teamId: USER });
  const rows = res.payload?.players ?? res.payload?.roster ?? [];
  const bad = [];
  for (const row of rows) {
    const live = cache.getPlayer(row.id);
    const truth = yearsOf(live);
    if (truth == null) continue;
    const shown = contractFormatting.derivePlayerContractFinancials(row).yearsRemaining;
    if (Number(row?.contract?.years) !== truth || Number(shown) !== truth) {
      bad.push({ id: row.id, name: row.name, truth, view: row?.contract?.years, shown, yearsTotal: row?.contract?.yearsTotal });
    }
  }
  return { rows: rows.length, bad };
}

it('3 seasons: every departure has a disposition, FA is populated, contracts tick once, picks land 1:1', async () => {
  let leagueId = null;
  const notes = [];
  globalThis.__dynastySoakBroadcast = (msg) => {
    if (msg.type === toUI.NOTIFICATION) notes.push(String(msg.payload?.message ?? ''));
    if (msg.type === 'SAVE_MANIFEST_UPDATE' && msg.payload?.id) leagueId = msg.payload.id;
  };
  Utils.setSeed(1684);
  await loadWorkerModule();
  await req(toWorker.INIT, {});
  await req(toWorker.NEW_LEAGUE, {
    teams: DEFAULT_TEAMS,
    options: { userTeamId: USER, name: 'Identity', year: 2026, salaryCap: 301.2, difficulty: 'Normal', settings: { salaryCap: 301.2 } },
  }, LONG);
  await req(toWorker.SAVE_NOW, {});
  expect(leagueId, 'league id from SAVE_MANIFEST_UPDATE').toBeTruthy();

  async function reload(label) {
    await req(toWorker.SAVE_NOW, {});
    const re = await req(toWorker.LOAD_SAVE, { leagueId }, LONG);
    check(`[reload] ${label} reload succeeded`, re.type !== toUI.ERROR && !!re.payload?.phase, { type: re.type, message: re.payload?.message });
  }

  // ── D14: acquire a mid-contract AI player by trade; contract must not change ──
  // Run once contracts have ticked (preseason after the first offseason): at
  // league creation every deal is fresh, so none is mid-contract.
  let traded = null;
  async function acquireMidContractPlayer(season) {
    const candidates = cache.getAllPlayers()
      .filter((p) => p.teamId != null && Number(p.teamId) !== USER && (p.status ?? 'active') === 'active'
        && Number(p.contract?.yearsTotal) > Number(p.contract?.years) && Number(p.contract?.years) >= 1 && p.ovr < 72)
      .sort((a, b) => (a.ovr - b.ovr) || String(a.id).localeCompare(String(b.id)))
      .slice(0, 25);
    for (const target of candidates) {
      const userBest = cache.getPlayersByTeam(USER).slice().sort((a, b) => b.ovr - a.ovr);
      const before = JSON.parse(JSON.stringify(target.contract));
      const give = userBest.find((p) => p.pos === target.pos && p.ovr > target.ovr + 4) ?? userBest[10];
      const res = await req(toWorker.TRADE_OFFER, {
        fromTeamId: USER, toTeamId: Number(target.teamId),
        offering: { playerIds: [give.id], pickIds: [] },
        receiving: { playerIds: [target.id], pickIds: [] },
      }).catch((e) => ({ payload: { accepted: false, reason: e.message } }));
      if (res.payload?.accepted && Number(cache.getPlayer(target.id)?.teamId) === USER) {
        traded = { id: target.id, name: target.name, before, fromTeamId: target.teamId, season };
        break;
      }
    }
    check('[D14] setup: an AI mid-contract player was acquired by trade', !!traded, { tried: candidates.length });
    if (!traded) return;
    const after = cache.getPlayer(traded.id).contract;
    const same = (c) => c && c.years === traded.before.years && c.yearsTotal === traded.before.yearsTotal && c.baseAnnual === traded.before.baseAnnual;
    check('[D14] trade keeps yearsRemaining and salary', same(after), { before: traded.before, after });
    await reload('after trade');
    const reloaded = cache.getPlayer(traded.id)?.contract;
    check('[D14] reload keeps traded contract', same(reloaded), { before: traded.before, after: reloaded });
    const view = await rosterViewYearsMismatches();
    const mine = view.bad.find((b) => key(b.id) === key(traded.id));
    check('[D14] traded player shows his remaining years (not deal length)', !mine, mine);
  }

  let prevDraft = null; // { ids:Set, contracts:Map }
  let prevAfterAdvance = null; // Map id -> years right after the last advance
  for (let season = 1; season <= SEASONS; season += 1) {
    const S = `S${season}`;
    // ── regular season → re-signing window ──
    for (let k = 0; k < 8; k += 1) {
      const v = await req(toWorker.SIM_TO_PHASE, { targetPhase: 'offseason' }, LONG);
      if (['offseason_resign', 'offseason'].includes(v.payload?.phase)) break;
      await cutUserRosterTo53();
    }
    expect(cache.getMeta().phase).toBe('offseason_resign');

    // D4: nothing changes contract length during a season.
    if (prevAfterAdvance) {
      const changed = [];
      for (const p of cache.getPlayersByTeam(USER)) {
        const was = prevAfterAdvance.get(key(p.id));
        if (was != null && yearsOf(p) !== was) changed.push({ id: p.id, name: p.name, was, now: yearsOf(p) });
      }
      check(`[D4] ${S} contract years unchanged between offseasons' end and next re-sign window`, changed.length === 0, changed.slice(0, 10));
    }
    // D10 (later seasons): previous draft's rookies are still the same records.
    if (prevDraft) {
      const drift = [];
      for (const [pid, pick] of prevDraft.picks) {
        const p = cache.getPlayer(pid);
        if (p && (p.name !== pick.name || p.pos !== pick.pos)) drift.push({ pid, pick, now: { name: p.name, pos: p.pos } });
      }
      check(`[D10] ${S} drafted ids keep their pick-time identity a season later`, drift.length === 0, drift);
    }

    const rosterBefore = cache.getPlayersByTeam(USER);
    const before = new Map(rosterBefore.map((p) => [key(p.id), { id: p.id, name: p.name, pos: p.pos, years: yearsOf(p) }]));
    const walking = rosterBefore.filter((p) => Number(yearsOf(p)) <= 1);
    for (const p of walking) {
      await req(toWorker.UPDATE_PLAYER_MANAGEMENT, { playerId: p.id, teamId: USER, updates: { extensionDecision: 'let_walk' } });
    }
    const view0 = await rosterViewYearsMismatches();
    check(`[D4] ${S} roster view shows contract.years as years remaining`, view0.bad.length === 0, { rows: view0.rows, bad: view0.bad.slice(0, 8) });

    notes.length = 0;
    const adv = await req(toWorker.ADVANCE_OFFSEASON, {}, LONG);
    const afterIds = new Set(cache.getPlayersByTeam(USER).map((p) => key(p.id)));
    const departed = [...before.values()].filter((b) => !afterIds.has(key(b.id)));
    const seasonTxs = await Transactions.bySeason(cache.getMeta().currentSeasonId).catch(() => []);
    const txById = new Map();
    for (const tx of seasonTxs) {
      const pid = key(tx?.details?.playerId ?? tx?.playerId);
      if (!txById.has(pid)) txById.set(pid, []);
      txById.get(pid).push(tx);
    }

    // ── D9: explicit, logged disposition for every departure ──
    const ledger = cache.getMeta()?.lastOffseasonDispositions ?? adv.payload?.userDispositions ?? null;
    check(`[D9] ${S} departure ledger recorded for the user team`, !!ledger && Array.isArray(ledger.rows), { departed: departed.length });
    const ledgerById = new Map((ledger?.rows ?? []).map((r) => [key(r.playerId), r]));
    const missingFromLedger = departed.filter((d) => !ledgerById.has(key(d.id)));
    check(`[D9] ${S} every departure (${departed.length}) is in the ledger`, missingFromLedger.length === 0, missingFromLedger.slice(0, 10));
    const unaccounted = (ledger?.rows ?? []).filter((r) => r.disposition === 'unaccounted');
    check(`[D9] ${S} no departure is unaccounted`, unaccounted.length === 0, unaccounted);
    const silentMultiYear = departed.filter((d) => Number(d.years) > 1 && !(txById.get(key(d.id)) ?? []).length);
    check(`[D9] ${S} no multi-year player leaves without a logged transaction`, silentMultiYear.length === 0, silentMultiYear);
    const retiredRows = (ledger?.rows ?? []).filter((r) => r.disposition === 'retired');
    const retiredWithoutTx = retiredRows.filter((r) => !(txById.get(key(r.playerId)) ?? []).some((tx) => tx.type === 'RETIREMENT' && tx.details?.name));
    check(`[D9] ${S} each retiree has a RETIREMENT row carrying his name`, retiredWithoutTx.length === 0, retiredWithoutTx);
    const notice = notes.find((n) => /departure/.test(n)) ?? null;
    check(`[D9] ${S} one notice accounts for the whole roster delta (${before.size} → ${afterIds.size})`,
      !!notice && notice.includes(`${before.size} → ${afterIds.size}`) && notice.includes(`${departed.length} departure`),
      { notes: notes.slice(0, 4) });

    // ── D1: the FA pool the UI renders ──
    const pool = await uiFreeAgentPool();
    check(`[D1] ${S} FA pool visible to the UI is non-empty`, pool.count > 0, { wrapped: pool.wrapped, count: pool.count, phase: pool.phase });
    check(`[D1] ${S} FA payload reports the free_agency phase (not loading)`, pool.phase === 'free_agency', { phase: pool.phase });
    const expiredRows = (ledger?.rows ?? []).filter((r) => r.disposition === 'expired_to_fa');
    const walkedNotInPool = walking
      .filter((p) => !afterIds.has(key(p.id)))
      .filter((p) => (ledgerById.get(key(p.id))?.disposition ?? 'expired_to_fa') !== 'retired')
      .filter((p) => !pool.ids.has(key(p.id)))
      .map((p) => ({ id: p.id, name: p.name }));
    check(`[D9/D1] ${S} every let-walk that did not retire is listed in the FA pool`, walkedNotInPool.length === 0, walkedNotInPool);
    check(`[D9] ${S} every expired_to_fa ledger row is in the FA pool`, expiredRows.every((r) => pool.ids.has(key(r.playerId))), expiredRows.filter((r) => !pool.ids.has(key(r.playerId))).slice(0, 5));

    await reload(`${S} free agency`);
    const pool2 = await uiFreeAgentPool();
    check(`[D1] ${S} FA pool non-empty after reload`, pool2.count > 0, { wrapped: pool2.wrapped, count: pool2.count });
    check(`[D1] ${S} FA pool after reload lists no retired players`, !pool2.statuses.retired, pool2.statuses);

    // ── D4: exactly one tick for every retained, un-renegotiated contract ──
    const extended = new Set(seasonTxs.filter((tx) => ['EXTEND', 'SIGN', 'RESIGN', 'FRANCHISE_TAG'].includes(String(tx.type))).map((tx) => key(tx?.details?.playerId ?? tx?.playerId)));
    const badTicks = [];
    for (const p of cache.getPlayersByTeam(USER)) {
      const b = before.get(key(p.id));
      if (!b || extended.has(key(p.id))) continue;
      if (yearsOf(p) !== Number(b.years) - 1) badTicks.push({ id: p.id, name: p.name, before: b.years, after: yearsOf(p) });
    }
    check(`[D4] ${S} every retained contract decremented exactly once`, badTicks.length === 0, badTicks.slice(0, 10));
    if (prevDraft) {
      const allTxsById = new Map();
      for (const tx of await Transactions.loadRecent(6000).catch(() => [])) {
        const pid = key(tx?.details?.playerId ?? tx?.playerId);
        if (!allTxsById.has(pid)) allTxsById.set(pid, []);
        allTxsById.get(pid).push(tx);
      }
      const rookieTicks = [...prevDraft.picks.keys()].map((pid) => cache.getPlayer(pid)).filter((p) => p && Number(p.teamId) === USER)
        .filter((p) => yearsOf(p) !== 4 - (season - prevDraft.season));
      check(`[D4] ${S} rookies drafted in S${prevDraft.season} show ${4 - (season - prevDraft.season)} years`, rookieTicks.length === 0,
        rookieTicks.map((p) => ({
          id: p.id, name: p.name, years: yearsOf(p), contract: p.contract,
          onRosterAtResign: before.has(key(p.id)), yearsAtResign: before.get(key(p.id))?.years ?? null,
          txs: (txById.get(key(p.id)) ?? []).map((tx) => ({ type: tx.type, week: tx.week, teamId: tx.teamId, details: tx.details })),
          history: (allTxsById.get(key(p.id)) ?? []).map((tx) => `${tx.seasonId}:${tx.type}:w${tx.week}:t${tx.teamId}`),
        })));
    }
    if (traded && season === traded.season + 1) {
      const tp = cache.getPlayer(traded.id);
      const expected = traded.before.years - 1;
      check('[D14] traded player ticks from his pre-trade remaining years', !tp || tp.status !== 'active' || Number(tp.teamId) !== USER || yearsOf(tp) === expected,
        { before: traded.before.years, after: yearsOf(tp), status: tp?.status });
    }

    // ── free agency → draft ──
    for (let d = 0; d < 10 && cache.getMeta().phase === 'free_agency'; d += 1) await fire(toWorker.ADVANCE_FREE_AGENCY_DAY);
    await req(toWorker.FILL_ROSTER_TO_MINIMUM, { teamId: USER });
    for (let w = 0; w < 8 && cache.getMeta().phase === 'draft_combine'; w += 1) await fire(toWorker.ADVANCE_COMBINE_WEEK);
    await req(toWorker.START_DRAFT, {});
    const draftYear = cache.getMeta().year;
    const madePicks = new Map();
    for (let guard = 0; guard < 600 && cache.getMeta().phase === 'draft'; guard += 1) {
      const ds = cache.getMeta().draftState;
      if (!ds || ds.currentPickIndex >= ds.picks.length) break;
      const pick = ds.picks[ds.currentPickIndex];
      if (Number(pick.teamId) === USER) {
        const board = cache.getAllPlayers().filter((p) => p.status === 'draft_eligible')
          .sort((a, b) => (b.ovr - a.ovr) || String(a.id).localeCompare(String(b.id)));
        // Take a different position each pick so same-position swaps would show.
        const used = new Set([...madePicks.values()].map((m) => m.pos));
        const choice = board.find((p) => !used.has(p.pos)) ?? board[0];
        madePicks.set(key(choice.id), { id: choice.id, name: choice.name, pos: choice.pos, overall: pick.overall });
        await req(toWorker.MAKE_DRAFT_PICK, { playerId: choice.id });
      } else {
        await req(toWorker.SIM_DRAFT_PICK, {});
      }
    }
    expect(cache.getMeta().phase).toBe('preseason');

    // ── D10: every user pick joined the roster 1:1 and Draft History agrees ──
    check(`[D10] ${S} user made at least 7 picks`, madePicks.size >= 7, { picks: madePicks.size });
    const roster = new Set(cache.getPlayersByTeam(USER).map((p) => key(p.id)));
    const notLanded = [...madePicks.values()].filter((m) => {
      const p = cache.getPlayer(m.id);
      return !roster.has(key(m.id)) || !p || p.name !== m.name || p.pos !== m.pos || yearsOf(p) !== 4;
    }).map((m) => ({ pick: m, now: cache.getPlayer(m.id) ? { name: cache.getPlayer(m.id).name, pos: cache.getPlayer(m.id).pos, team: cache.getPlayer(m.id).teamId, years: yearsOf(cache.getPlayer(m.id)) } : null }));
    check(`[D10] ${S} every user pick is on the roster as the same player with a 4-year deal`, notLanded.length === 0, notLanded);
    const classes = (await req(toWorker.GET_DRAFT_CLASSES, {})).payload?.classes ?? [];
    const seasonIdOfDraft = String((await Transactions.bySeason(cache.getMeta().currentSeasonId).catch(() => [])).find((tx) => tx.type === 'DRAFT')?.seasonId
      ?? classes.find((c) => Number(c.year) === Number(draftYear))?.seasonId ?? '');
    const model = (await req(toWorker.GET_DRAFT_CLASS, { seasonId: seasonIdOfDraft })).payload?.model;
    const historyUser = (model?.picks ?? []).filter((p) => Number(p.draftTeamId) === USER);
    const historyById = new Map(historyUser.map((p) => [key(p.playerId), p]));
    const historyMismatch = [...madePicks.values()].filter((m) => {
      const h = historyById.get(key(m.id));
      return !h || h.playerName !== m.name || h.pos !== m.pos || Number(h.overall) !== Number(m.overall);
    }).map((m) => ({ pick: m, history: historyById.get(key(m.id)) ?? null }));
    check(`[D10] ${S} Draft History lists exactly the user's picks (id/name/pos/slot)`, historyMismatch.length === 0 && historyUser.length === madePicks.size,
      { historyCount: historyUser.length, picks: madePicks.size, mismatch: historyMismatch.slice(0, 5) });

    await reload(`${S} post-draft`);
    const afterReload = [...madePicks.values()].filter((m) => {
      const p = cache.getPlayer(m.id);
      return !p || Number(p.teamId) !== USER || p.name !== m.name || p.pos !== m.pos || yearsOf(p) !== 4;
    });
    check(`[D10] ${S} picks survive save/reload unchanged`, afterReload.length === 0, afterReload);

    await cutUserRosterTo53(new Set(madePicks.keys()));
    if (season === 1) await acquireMidContractPlayer(season);
    prevDraft = { season, picks: madePicks };
    prevAfterAdvance = new Map(cache.getPlayersByTeam(USER).map((p) => [key(p.id), yearsOf(p)]));
  }

  const failed = results.filter((r) => !r.pass);
  if (REPORT) writeFileSync(REPORT, JSON.stringify({ total: results.length, failed: failed.length, results }, null, 2));
  globalThis.__dynastySoakBroadcast = null;
}, 7_200_000);
