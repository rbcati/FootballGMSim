/**
 * PR H — 32-team worker integration at a realistic $301.2M cap, two seasons.
 *
 * Covers: no Round 1-2 K/P, OL drafted in Rounds 1-3, the user recommendation
 * never being a K/P early, the post-draft validator judging against NEXT
 * season's cap and naming every over-cap team, and 1 K / 1 P (floors met) after
 * the 53-man cut-down. Cap compliance is never forced: a team passes when it is
 * under the cap with a legal 53-man roster, OR when the rollover stops and
 * reports the cap-versus-roster conflict.
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadWorkerModule, dispatchWorker } from '../../src/testSupport/dynastySoakRunner.js';
import { cache } from '../../src/db/cache.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import { toWorker, toUI } from '../../src/worker/protocol.js';
import { countByPositionGroup, POSITION_FLOOR } from '../../src/core/roster/positionCaps.js';

const USER = 0;
const CAP = 301.2;
const payloadOf = (msg) => (msg?.payload?._jsonPayload ? JSON.parse(msg.payload._jsonPayload) : msg?.payload);
const TERMINAL = new Set([toUI.DRAFT_STATE, toUI.FULL_STATE, toUI.ERROR]);

const pending = new Map();
const notes = [];
const madePicks = [];
let seq = 0;
function send(type, payload = {}) {
  const id = `prh-${++seq}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timeout waiting for ${type}`)); }, 300000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    globalThis.self.onmessage({ data: { type, payload, id } });
  });
}

let leagueId;
beforeAll(async () => {
  await loadWorkerModule();
  globalThis.__dynastySoakBroadcast = (msg) => {
    if (msg?.type === toUI.NOTIFICATION) notes.push(String(payloadOf(msg)?.message ?? ''));
    if (msg?.type === toUI.DRAFT_PICK_MADE) madePicks.push(payloadOf(msg));
    if (msg?.id && pending.has(msg.id) && TERMINAL.has(msg.type)) {
      const done = pending.get(msg.id);
      pending.delete(msg.id);
      done(msg);
    }
  };
  await dispatchWorker(toWorker.INIT);
  const boot = await dispatchWorker(toWorker.NEW_LEAGUE, { teams: DEFAULT_TEAMS, slotKey: 'save_slot_5', options: { year: 2026, rngSeed: 31337, userTeamId: USER, salaryCap: CAP } }, { timeoutMs: 180000 });
  leagueId = payloadOf(boot).activeLeagueId;
  await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
}, 240000);

afterAll(() => { delete globalThis.__dynastySoakBroadcast; delete globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__; });

/** Push a team `over` $M past its cap by inflating its best player's salary. */
function pushOverCap(abbr, over) {
  const team = cache.getAllTeams().find((t) => t.abbr === abbr);
  const roster = cache.getPlayersByTeam(team.id);
  const payroll = roster.reduce((sum, p) => sum + Number(p.contract?.baseAnnual ?? p.baseAnnual ?? 0), 0);
  const star = roster.slice().sort((a, b) => (b.ovr ?? 0) - (a.ovr ?? 0))[0];
  const room = Math.max(0, CAP - payroll - Number(team.deadCap ?? 0));
  cache.updatePlayer(star.id, { contract: { ...star.contract, baseAnnual: Number(star.contract?.baseAnnual ?? 0) + room + over } });
  return team;
}

async function runDraft() {
  const userRecs = [];
  for (let guard = 0; guard < 600 && cache.getMeta().phase === 'draft'; guard += 1) {
    const ds = cache.getMeta().draftState;
    const pick = ds.picks[ds.currentPickIndex];
    let reply;
    if (pick && Number(pick.teamId) === USER) {
      const view = payloadOf(await send(toWorker.GET_DRAFT_STATE));
      const rec = view.recommendedPick;
      const prospect = view.prospects.find((p) => String(p.id) === String(rec?.playerId));
      userRecs.push({ round: pick.round, pos: prospect?.pos });
      reply = await send(toWorker.MAKE_DRAFT_PICK, { playerId: rec.playerId });
    } else {
      reply = await send(toWorker.SIM_DRAFT_PICK, {});
    }
    if (reply.type === toUI.ERROR) return { error: payloadOf(reply)?.message ?? 'unknown', userRecs };
  }
  return { error: null, userRecs };
}

const ai = () => cache.getAllTeams().filter((t) => Number(t.id) !== USER);

describe.sequential('PR H draft, cut-down and cap over two seasons', () => {
  for (const season of [1, 2]) {
    it(`season ${season}: draft shape, post-draft validator, rollover cap outcome, 53-man cut-down`, async () => {
      madePicks.length = 0;
      notes.length = 0;
      if (season > 1) cache.setMeta({ phase: 'draft', currentWeek: 1 });
      else cache.setMeta({ phase: 'draft', currentWeek: 1 });
      await send(toWorker.START_DRAFT);
      // Two teams far over any plausible cap, so the post-draft toast must name both.
      pushOverCap('MIA', 60);
      pushOverCap('NE', 60);

      const { error, userRecs } = await runDraft();

      // --- draft shape (every made pick) ---
      const early = madePicks.filter((p) => p.round <= 2 && (p.playerPos === 'K' || p.playerPos === 'P'));
      expect(early, `K/P taken in Rounds 1-2: ${JSON.stringify(early)}`).toEqual([]);
      const aiPicks = madePicks.filter((p) => Number(p.teamId) !== USER);
      expect(aiPicks.filter((p) => p.round <= 3 && p.playerPos === 'OL').length, 'OL drafted in Rounds 1-3').toBeGreaterThan(0);
      for (const rec of userRecs.filter((r) => r.round <= 4)) expect(['K', 'P']).not.toContain(rec.pos);

      // --- post-draft validator: every over-cap team named, judged against next season's cap ---
      const toast = notes.find((n) => /teams are over cap/.test(n));
      expect(toast, `notes: ${notes.slice(-6).join(' | ')}`).toBeTruthy();
      expect(toast, 'no internal stage tag in user-facing copy').not.toMatch(/^\[|post-draft/);
      expect(toast).toMatch(/MIA/);
      expect(toast).toMatch(/NE/);
      const denominators = [...toast.matchAll(/\/ (\d+(?:\.\d+)?)M/g)].map((m) => Number(m[1]));
      expect(denominators.length).toBeGreaterThan(0);
      for (const d of denominators) expect(d, 'judged against the next-season cap').toBeGreaterThan(CAP);

      // --- rollover: reconciled, or refused and reported ---
      const posMix = {};
      for (const pk of aiPicks.filter((x) => x.round <= 3)) posMix[pk.playerPos] = (posMix[pk.playerPos] ?? 0) + 1;
      console.info(`[prH s${season}] toast="${toast.slice(0, 160)}" rolloverError=${error ?? 'none'} AI R1-3 mix=${JSON.stringify(posMix)} K/P picks R5+=${aiPicks.filter((x) => x.playerPos === 'K' || x.playerPos === 'P').length}`);
      if (error) {
        expect(error).toMatch(/cannot enter preseason over the salary cap|53|roster/i);
        expect(cache.getMeta().phase).toBe('draft');
        return;
      }
      expect(cache.getMeta().phase).toBe('preseason');

      // --- 53-man cut-down (batch flag auto-manages the user team like an AI team) ---
      globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__ = true;
      let advanceError = null;
      try { await dispatchWorker(toWorker.ADVANCE_WEEK, {}); } catch (e) { advanceError = String(e?.message ?? e); }
      globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__ = false;
      if (advanceError) {
        // Allowed only as a reported cap/roster conflict, never silently.
        expect(advanceError).toMatch(/cap|roster|53/i);
        return;
      }
      const kp = ai().map((t) => countByPositionGroup(cache.getPlayersByTeam(t.id)));
      console.info(`[prH s${season}] after cut-down: max K=${Math.max(...kp.map((c) => c.K ?? 0))} max P=${Math.max(...kp.map((c) => c.P ?? 0))} sizes=${[...new Set(ai().map((t) => cache.getPlayersByTeam(t.id).length))]} overCap=${ai().filter((t) => (cache.getTeam(t.id).capRoom ?? 0) < -0.01).length} MIA=${cache.getAllTeams().find((t) => t.abbr === 'MIA')?.capRoom?.toFixed(1)} NE=${cache.getAllTeams().find((t) => t.abbr === 'NE')?.capRoom?.toFixed(1)}`);
      for (const team of ai()) {
        const roster = cache.getPlayersByTeam(team.id);
        const counts = countByPositionGroup(roster);
        expect(roster.length, `${team.abbr} roster`).toBe(53);
        expect(counts.K ?? 0, `${team.abbr} K`).toBeLessThanOrEqual(1);
        expect(counts.P ?? 0, `${team.abbr} P`).toBeLessThanOrEqual(1);
        for (const [group, floor] of Object.entries(POSITION_FLOOR)) {
          expect(counts[group] ?? 0, `${team.abbr} ${group} floor`).toBeGreaterThanOrEqual(floor);
        }
        const fresh = cache.getTeam(team.id);
        expect(Number(fresh.capRoom ?? 0), `${team.abbr} cap room`).toBeGreaterThanOrEqual(-0.01);
      }
    }, 900000);
  }

  it('AI depth charts promote a clearly better QB; the human user\'s manual chart is never overwritten', async () => {
    const setUp = (teamId) => {
      const qbs = cache.getPlayersByTeam(teamId).filter((p) => p.pos === 'QB').sort((a, b) => (a.ovr ?? 0) - (b.ovr ?? 0));
      expect(qbs.length).toBeGreaterThanOrEqual(2);
      const star = qbs[qbs.length - 1];
      const rest = qbs.slice(0, -1);
      rest.forEach((q, i) => cache.updatePlayer(q.id, { ovr: 60 + i, depthOrder: i + 1, depthChart: { rowKey: 'QB', order: i + 1, role: 'starter' } }));
      cache.updatePlayer(star.id, { ovr: 90, depthOrder: 0, depthChart: null });
      const team = cache.getTeam(teamId);
      cache.updateTeam(teamId, { depthChart: { ...(team.depthChart ?? {}), QB: rest.map((q) => q.id) } });
      return { starId: star.id, incumbentId: rest[rest.length - 1].id, rest };
    };
    const aiTeam = ai().find((t) => t.abbr === 'DAL');
    const aiCase = setUp(aiTeam.id);
    const userCase = setUp(USER);
    // the pre-sim integrity pass runs before every simulation step
    cache.setMeta({ phase: 'preseason', currentWeek: 1 });
    globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__ = true;
    await dispatchWorker(toWorker.ADVANCE_WEEK, {});
    globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__ = false;
    const aiQb1 = cache.getTeam(aiTeam.id).depthChart.QB[0];
    expect(String(aiQb1), 'AI team starts its 90 OVR QB').toBe(String(aiCase.starId));
    const userChart = cache.getTeam(USER).depthChart.QB;
    expect(userChart.map(String)).not.toContain(String(userCase.starId));
    expect(String(userChart[0])).toBe(String(userCase.rest[0].id));
  }, 300000);

  it('an unresolvable cap-vs-roster conflict stops the rollover with a report and never cuts below a floor', async () => {
    cache.setMeta({ phase: 'draft', currentWeek: 1 });
    await send(toWorker.START_DRAFT);
    const mia = cache.getAllTeams().find((t) => t.abbr === 'MIA');
    // Every contract carries a huge guaranteed bonus: releasing a player leaves the
    // dead money behind, so no cut (and no restructure) can reach the cap.
    for (const p of cache.getPlayersByTeam(mia.id)) {
      cache.updatePlayer(p.id, { contract: { ...p.contract, baseAnnual: 8, signingBonus: 100, years: 4, yearsTotal: 4, yearsRemaining: 4 } });
    }
    const { error } = await runDraft();
    expect(error, 'rollover must stop and report').toBeTruthy();
    expect(String(error)).toMatch(/MIA|salary cap|53/);
    expect(cache.getMeta().phase).toBe('draft');
    const counts = countByPositionGroup(cache.getPlayersByTeam(mia.id));
    for (const [group, floor] of Object.entries(POSITION_FLOOR)) expect(counts[group] ?? 0, `MIA ${group} floor`).toBeGreaterThanOrEqual(floor);
    expect(cache.getPlayersByTeam(mia.id).length).toBeGreaterThanOrEqual(53);
  }, 900000);
});
