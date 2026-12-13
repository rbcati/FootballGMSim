/**
 * PR E: `Number(null) === 0` must never put a no-team player on Buffalo
 * (team 0), through the real worker:
 *  1. Load-time repair clears teamId only on no-team statuses
 *     (free_agent / retired / draft_eligible) and leaves every
 *     status: 'active' player on team 0 alone.
 *  2. League-file export -> roster import keeps free agents unsigned.
 *  3. The AI-to-AI executor refuses a trade that names a free agent.
 *
 * The user team is not Buffalo, so team 0 is an ordinary AI team.
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const ai2aiControl = vi.hoisted(() => ({ next: null, calls: [] }));
vi.mock('../../src/core/trades/aiToAiTradeEngine.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    runWeeklyAIToAITrading: (...args) => {
      ai2aiControl.calls.push(args[4]);
      const trades = ai2aiControl.next;
      ai2aiControl.next = null;
      return trades ?? [];
    },
  };
});

import { loadWorkerModule, dispatchWorker } from '../../src/testSupport/dynastySoakRunner.js';
import { cache } from '../../src/db/cache.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import { toWorker, toUI } from '../../src/worker/protocol.js';

const USER = 6;
const BUF = 0;
const payloadOf = (msg) => (msg?.payload?._jsonPayload ? JSON.parse(msg.payload._jsonPayload) : msg?.payload);

let leagueId;
let activeMarkedFaId = null;

/** For requests the soak runner has no reply mapping for (EXPORT_LEAGUE_FILE). */
function sendRaw(type, replyType, payload = {}) {
  const id = `null-team-${type}-${Date.now()}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { globalThis.__dynastySoakBroadcast = null; reject(new Error(`Timeout waiting for ${replyType}`)); }, 120000);
    globalThis.__dynastySoakBroadcast = (msg) => {
      if (msg?.id !== id) return;
      if (msg.type === replyType || msg.type === toUI.ERROR) {
        clearTimeout(timer);
        globalThis.__dynastySoakBroadcast = null;
        if (msg.type === toUI.ERROR) reject(new Error(msg.payload?.message ?? 'worker error'));
        else resolve(payloadOf(msg));
      }
    };
    globalThis.self.onmessage({ data: { type, payload, id } });
  });
}

const bufRoster = () => cache.getAllPlayers().filter((p) => p.teamId === 0 || p.teamId === '0');

beforeAll(async () => {
  await loadWorkerModule();
  await dispatchWorker(toWorker.INIT);
  const boot = await dispatchWorker(toWorker.NEW_LEAGUE, { teams: DEFAULT_TEAMS, slotKey: 'save_slot_58', options: { year: 2026, rngSeed: 5858, userTeamId: USER, salaryCap: 500 } }, { timeoutMs: 180000 });
  leagueId = payloadOf(boot).activeLeagueId;
  await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
}, 240000);

afterAll(() => { delete globalThis.__dynastySoakBroadcast; });

describe.sequential('null team id is never Buffalo (worker)', () => {
  it('load-time repair heals no-team statuses only', async () => {
    // A fresh league has every player on a team (status unset). Build the
    // stale links an older save could hold, using other teams' players.
    const donors = cache.getAllPlayers().filter((p) => Number(p.teamId) === 9).slice(0, 4);
    expect(donors).toHaveLength(4);
    // Keep Buffalo at its roster size: one of its players moves to team 9 to
    // make room for the active-marked free agent below.
    const movedOut = bufRoster()[0];
    cache.updatePlayer(movedOut.id, { teamId: 9 });
    const bufActive = bufRoster();
    expect(bufActive.length).toBeGreaterThan(0);
    expect(bufActive.every((p) => !['free_agent', 'retired', 'draft_eligible', 'draft_prospect'].includes(p.status))).toBe(true);

    const [staleFa, staleProspect, staleRetiree, activeMarkedFa] = donors;
    activeMarkedFaId = activeMarkedFa.id;
    cache.updatePlayer(staleFa.id, { teamId: 0, status: 'free_agent' });
    cache.updatePlayer(staleProspect.id, { teamId: 0, status: 'draft_eligible' });
    cache.updatePlayer(staleRetiree.id, { teamId: 0, status: 'retired' });
    // Older import damage: a free agent stored as active on Buffalo stays put.
    cache.updatePlayer(activeMarkedFa.id, { teamId: 0, status: 'active' });

    await dispatchWorker(toWorker.SAVE_NOW, {}, { timeoutMs: 120000 });
    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId }, { timeoutMs: 180000 });

    expect(cache.getPlayer(staleFa.id)).toMatchObject({ teamId: null, status: 'free_agent' });
    expect(cache.getPlayer(staleProspect.id)).toMatchObject({ teamId: null, status: 'draft_eligible' });
    expect(cache.getPlayer(staleRetiree.id)).toMatchObject({ teamId: null, status: 'retired' });
    expect(cache.getPlayer(activeMarkedFa.id)).toMatchObject({ teamId: 0, status: 'active' });
    for (const p of bufActive) {
      const now = cache.getPlayer(p.id);
      expect(now.teamId, `buffalo ${p.id}`).toBe(0);
      expect(['free_agent', 'retired', 'draft_eligible', 'draft_prospect']).not.toContain(now.status);
    }

    const roster = bufRoster();
    expect(roster.some((p) => ['free_agent', 'retired', 'draft_eligible', 'draft_prospect'].includes(p.status))).toBe(false);
    const viewBuf = (payloadOf(await dispatchWorker(toWorker.REQUEST_FULL_STATE)).teams ?? []).find((t) => Number(t.id) === BUF);
    for (const id of [staleFa.id, staleProspect.id, staleRetiree.id]) {
      expect((viewBuf?.rosterIds ?? []).map(String)).not.toContain(String(id));
      expect((viewBuf?.roster ?? []).map((p) => String(p?.id ?? p))).not.toContain(String(id));
    }
  }, 600000);

  it('league-file export -> roster import keeps free agents unsigned', async () => {
    const before = new Map(cache.getAllPlayers().map((p) => [String(p.id), { teamId: p.teamId, status: p.status }]));
    const { data } = await sendRaw(toWorker.EXPORT_LEAGUE_FILE, toUI.LEAGUE_FILE_EXPORT);
    const exported = data.modData.roster.players;
    const exportedFas = exported.filter((p) => p.status === 'free_agent');
    expect(exportedFas.length).toBeGreaterThan(0);
    expect(exportedFas.every((p) => p.teamId === null)).toBe(true);
    expect(exported.some((p) => p.status === 'draft_eligible' || p.status === 'retired')).toBe(false);

    const result = payloadOf(await dispatchWorker(toWorker.IMPORT_CUSTOM_ROSTER, { roster: { players: exported } }, { timeoutMs: 120000 }));
    expect(result.ok).toBe(true);

    for (const p of exportedFas) {
      expect(cache.getPlayer(p.id), `free agent ${p.id}`).toMatchObject({ teamId: null, status: 'free_agent' });
    }
    // Round trip changes no team. (Import has always stamped rostered players
    // with status 'active'; an unset status becoming 'active' is not a change of team.)
    for (const p of cache.getAllPlayers()) {
      const prev = before.get(String(p.id));
      expect(p.teamId, `player ${p.id} teamId`).toEqual(prev.teamId);
      if (prev.status === 'free_agent' || prev.status === 'draft_eligible' || prev.status === 'retired') {
        expect(p.status, `player ${p.id} status`).toBe(prev.status);
      } else {
        expect([prev.status, 'active'], `player ${p.id} status`).toContain(p.status);
      }
    }
  }, 300000);

  it('the AI-to-AI executor skips a trade that names a free agent', async () => {
    const fa = cache.getAllPlayers().find((p) => p.status === 'free_agent' && p.teamId == null);
    const onTeam = (p, t) => Number(p.teamId) === t && p.teamId != null && !['free_agent', 'retired', 'draft_eligible'].includes(p.status);
    const denPlayer = cache.getAllPlayers().find((p) => onTeam(p, 5));
    const bufA = bufRoster().find((p) => onTeam(p, BUF) && String(p.id) !== String(activeMarkedFaId));
    const denB = cache.getAllPlayers().find((p) => onTeam(p, 5) && p.id !== denPlayer.id);
    const trade = (o) => ({ offerId: `t-${o.playerId}`, teamAName: 'A', teamBName: 'B', playerName: 'x', playerPos: 'QB', playerOvr: 70, offeredPicks: [], ...o });
    ai2aiControl.next = [
      // Buffalo "sends" a free agent (the coercion bug read teamId null as 0).
      trade({ teamAId: 5, teamBId: BUF, playerId: fa.id, offeredPlayers: [{ id: denPlayer.id }] }),
      // Control: a legitimate swap in the same batch still executes.
      trade({ teamAId: 5, teamBId: BUF, playerId: bufA.id, offeredPlayers: [{ id: denB.id }] }),
    ];

    for (let guard = 0; guard < 4 && ai2aiControl.next; guard += 1) {
      await dispatchWorker(toWorker.ADVANCE_WEEK, { skipUserGame: true }, { timeoutMs: 300000 });
    }
    expect(ai2aiControl.next, 'executor ran the crafted batch').toBeNull();

    expect(cache.getPlayer(fa.id)).toMatchObject({ teamId: null, status: 'free_agent' });
    expect(Number(cache.getPlayer(denPlayer.id).teamId)).toBe(5);
    expect(Number(cache.getPlayer(bufA.id).teamId)).toBe(5);
    expect(Number(cache.getPlayer(denB.id).teamId)).toBe(BUF);
    const offers = cache.getMeta().tradeOffers ?? [];
    expect(offers.some((o) => o.offerId === `t-${fa.id}`)).toBe(false);
    expect(offers.some((o) => o.offerId === `t-${bufA.id}`)).toBe(true);
  }, 900000);
});
