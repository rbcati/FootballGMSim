/**
 * PR B — spent and past-season draft picks cannot be traded (worker paths).
 *
 * Past-season records stay in team.picks (history), but every trade entry
 * point rejects them before valuation with rejectionType 'invalid_pick':
 * TRADE_OFFER (both sides), COUNTER_INCOMING_TRADE, COUNTER_TRADE_OFFER,
 * ACCEPT_TRADE_OFFER and ACCEPT_INCOMING_TRADE (the offer is pruned). Non-held,
 * duplicated, overlapping and fabricated pick ids are rejected the same way.
 * The view state carries tradable/untradableReason and survives reload.
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadWorkerModule, dispatchWorker } from '../../src/testSupport/dynastySoakRunner.js';
import { cache } from '../../src/db/cache.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import { toWorker, toUI } from '../../src/worker/protocol.js';

const USER = 0;
const AI = 1;
const payloadOf = (msg) => (msg?.payload?._jsonPayload ? JSON.parse(msg.payload._jsonPayload) : msg?.payload);

// ACCEPT_INCOMING_TRADE is not in dispatchWorker's reply map: route by id.
const pending = new Map();
let seq = 0;
function sendRaw(type, payload = {}, replyTypes = [toUI.TRADE_RESPONSE]) {
  const id = `spent-pick-${++seq}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timeout waiting for ${type}`)); }, 60000);
    pending.set(id, { replyTypes: new Set([...replyTypes, toUI.ERROR]), done: (msg) => { clearTimeout(timer); resolve(msg); } });
    globalThis.self.onmessage({ data: { type, payload, id } });
  });
}

let leagueId;
let YEAR;

beforeAll(async () => {
  await loadWorkerModule();
  globalThis.__dynastySoakBroadcast = (msg) => {
    const entry = msg?.id ? pending.get(msg.id) : null;
    if (entry && entry.replyTypes.has(msg.type)) {
      pending.delete(msg.id);
      entry.done(msg);
    }
  };
  await dispatchWorker(toWorker.INIT);
  const boot = await dispatchWorker(toWorker.NEW_LEAGUE, { teams: DEFAULT_TEAMS, slotKey: 'save_slot_6', options: { year: 2026, rngSeed: 4242, userTeamId: USER, salaryCap: 500 } }, { timeoutMs: 180000 });
  leagueId = payloadOf(boot).activeLeagueId;
  await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
  YEAR = Number(cache.getMeta().year);
  expect(YEAR).toBe(2026);

  // Past-season history records (a draft that already happened), held by
  // their teams exactly as a rolled-over league keeps them.
  const addPicks = (teamId, extra) => cache.updateTeam(teamId, { picks: [...(cache.getTeam(teamId).picks ?? []), ...extra] });
  addPicks(USER, [
    { id: 'hist-2025-r1-u', season: 2025, round: 1, originalOwner: USER, currentOwner: USER, isCompensatory: false },
    { id: 'hist-2025-r2-u', season: 2025, round: 2, originalOwner: USER, currentOwner: USER, isCompensatory: false },
    // Legacy records with only `year` (no `season`).
    { id: 'legacy-year-past-u', year: 2024, round: 3, originalOwner: USER, currentOwner: USER },
    { id: 'legacy-year-future-u', year: 2028, round: 6, originalOwner: USER, currentOwner: USER },
  ]);
  addPicks(AI, [
    { id: 'hist-2025-r1-ai', season: 2025, round: 1, originalOwner: AI, currentOwner: AI, isCompensatory: false },
  ]);
}, 240000);

afterAll(() => { delete globalThis.__dynastySoakBroadcast; });

const heldBy = (pickId) => cache.getAllTeams().filter((t) => (t.picks ?? []).some((pk) => String(pk.id) === String(pickId))).map((t) => t.id);
const pickOf = (teamId, season, round) => (cache.getTeam(teamId).picks ?? []).find((pk) =>
  Number(pk.season) === season && Number(pk.round) === round && Number(pk.originalOwner) === teamId && !pk.isCompensatory);
const topPlayer = (teamId) => [...cache.getPlayersByTeam(teamId)].sort((a, b) => (b.ovr ?? 0) - (a.ovr ?? 0))[0];
const lowPlayer = (teamId) => [...cache.getPlayersByTeam(teamId)].sort((a, b) => (a.ovr ?? 0) - (b.ovr ?? 0))[0];

async function offer(offeringPickIds, receivingPickIds, extra = {}) {
  const reply = await dispatchWorker(toWorker.TRADE_OFFER, {
    fromTeamId: USER,
    toTeamId: AI,
    offering: { playerIds: extra.offerPlayers ?? [], pickIds: offeringPickIds },
    receiving: { playerIds: extra.receivePlayers ?? [], pickIds: receivingPickIds },
  });
  return payloadOf(reply);
}

describe.sequential('spent and past-season picks in worker trades', () => {
  it('TRADE_OFFER rejects a past-season pick on either side before valuation, and moves nothing', async () => {
    const userFutureR1 = pickOf(USER, YEAR + 1, 1);
    const sent = await offer(['hist-2025-r1-u', userFutureR1.id], []);
    expect(sent).toMatchObject({ accepted: false, rejectionType: 'invalid_pick', pickId: 'hist-2025-r1-u' });
    // Rejection copy names the draft year: stored season 2025 is the 2026 draft.
    expect(sent.reason).toMatch(/2026.*already happened/);

    const asked = await offer([userFutureR1.id], ['hist-2025-r1-ai']);
    expect(asked).toMatchObject({ accepted: false, rejectionType: 'invalid_pick', pickId: 'hist-2025-r1-ai' });

    const legacyPast = await offer(['legacy-year-past-u'], []);
    expect(legacyPast).toMatchObject({ accepted: false, rejectionType: 'invalid_pick', pickId: 'legacy-year-past-u' });

    expect(heldBy('hist-2025-r1-u')).toEqual([USER]);
    expect(heldBy('hist-2025-r1-ai')).toEqual([AI]);
    expect(heldBy(userFutureR1.id)).toEqual([USER]);
  }, 120000);

  it('TRADE_OFFER rejects non-held, duplicate, both-sides and fabricated pick ids', async () => {
    const userFutureR1 = pickOf(USER, YEAR + 1, 1);
    const aiFutureR7 = pickOf(AI, YEAR + 2, 7);
    expect((await offer([aiFutureR7.id], []))).toMatchObject({ accepted: false, rejectionType: 'invalid_pick', pickId: String(aiFutureR7.id) });
    expect((await offer([], [userFutureR1.id]))).toMatchObject({ accepted: false, rejectionType: 'invalid_pick' });
    expect((await offer([userFutureR1.id, userFutureR1.id], []))).toMatchObject({ accepted: false, rejectionType: 'invalid_pick' });
    expect((await offer([userFutureR1.id], [userFutureR1.id]))).toMatchObject({ accepted: false, rejectionType: 'invalid_pick' });
    expect((await offer([`up_1_${Date.now()}`], [aiFutureR7.id]))).toMatchObject({ accepted: false, rejectionType: 'invalid_pick' });
    expect(heldBy(userFutureR1.id)).toEqual([USER]);
    expect(heldBy(aiFutureR7.id)).toEqual([AI]);
  }, 120000);

  it('a future pick (and a legacy year-only future pick) still trades, once, to the receiving team', async () => {
    const give = [pickOf(USER, YEAR + 1, 1), pickOf(USER, YEAR + 1, 2)];
    const target = pickOf(AI, YEAR + 2, 7);
    const sent = await offer([...give.map((pk) => pk.id), 'legacy-year-future-u'], [target.id]);
    expect(sent.accepted, JSON.stringify(sent)).toBe(true);
    for (const pk of give) expect(heldBy(pk.id)).toEqual([AI]);
    expect(heldBy('legacy-year-future-u')).toEqual([AI]);
    expect(heldBy(target.id)).toEqual([USER]);
    expect(cache.getTeam(USER).picks.find((pk) => String(pk.id) === String(target.id)).currentOwner).toBe(USER);
  }, 120000);

  it('COUNTER_INCOMING_TRADE rejects a spent pick on either side', async () => {
    cache.setMeta({ phase: 'regular', currentWeek: 2 });
    const aiPlayer = lowPlayer(AI);
    const userPlayer = lowPlayer(USER);
    cache.setMeta({
      tradeOffers: [{
        id: 'inc-spent', offeringTeamId: AI, offeringTeamAbbr: cache.getTeam(AI).abbr, receivingTeamId: USER, week: 2,
        offering: { playerIds: [aiPlayer.id], pickIds: [] }, receiving: { playerIds: [userPlayer.id], pickIds: [] },
        isBlockOffer: false, origin: 'ai_pursuit', status: 'pending',
      }],
    });
    const userSends = payloadOf(await dispatchWorker(toWorker.COUNTER_INCOMING_TRADE, {
      offerId: 'inc-spent', offering: { playerIds: [userPlayer.id], pickIds: ['hist-2025-r2-u'] }, receiving: { playerIds: [aiPlayer.id], pickIds: [] },
    }));
    expect(userSends).toMatchObject({ accepted: false, rejectionType: 'invalid_pick', pickId: 'hist-2025-r2-u' });
    const userAsks = payloadOf(await dispatchWorker(toWorker.COUNTER_INCOMING_TRADE, {
      offerId: 'inc-spent', offering: { playerIds: [userPlayer.id], pickIds: [] }, receiving: { playerIds: [aiPlayer.id], pickIds: ['hist-2025-r1-ai'] },
    }));
    expect(userAsks).toMatchObject({ accepted: false, rejectionType: 'invalid_pick', pickId: 'hist-2025-r1-ai' });
    expect(cache.getPlayer(aiPlayer.id).teamId).toBe(AI);
    expect(cache.getPlayer(userPlayer.id).teamId).toBe(USER);
  }, 120000);

  it('COUNTER_TRADE_OFFER and ACCEPT_TRADE_OFFER (trade-block offers) refuse spent picks', async () => {
    const target = topPlayer(USER);
    const aiPlayer = lowPlayer(AI);
    const blockOffer = (offerId, offerPicks) => ({
      offerId, aiTeamId: AI, aiTeamAbbr: cache.getTeam(AI).abbr, targetPlayerId: target.id,
      offerPlayers: [{ id: aiPlayer.id }], offerPicks, isBlockOffer: true, status: 'pending', week: 2,
    });
    cache.setMeta({ tradeOffers: [blockOffer('blk-counter', []), blockOffer('blk-accept', [{ id: 'hist-2025-r1-ai', round: 1, season: 2025 }])] });

    const counter = payloadOf(await dispatchWorker(toWorker.COUNTER_TRADE_OFFER, { offerId: 'blk-counter', counterPlayers: [String(target.id)], counterPicks: ['hist-2025-r1-u'] }));
    expect(counter).toMatchObject({ accepted: false, rejectionType: 'invalid_pick', pickId: 'hist-2025-r1-u' });

    const accept = payloadOf(await dispatchWorker(toWorker.ACCEPT_TRADE_OFFER, { offerId: 'blk-accept' }));
    expect(accept.accepted).toBe(false);
    expect(accept.reason).toMatch(/Trade blocked/);
    expect(cache.getPlayer(target.id).teamId).toBe(USER);
    expect(cache.getPlayer(aiPlayer.id).teamId).toBe(AI);
    expect(heldBy('hist-2025-r1-ai')).toEqual([AI]);
  }, 120000);

  it('view state marks every pick tradable or not, and it survives SAVE_NOW → LOAD_SAVE; an incoming offer naming a spent pick is pruned', async () => {
    const aiPlayer = lowPlayer(AI);
    const userPlayer = lowPlayer(USER);
    cache.setMeta({
      phase: 'regular',
      currentWeek: 2,
      tradeOffers: [{
        id: 'inc-with-spent-pick', offeringTeamId: AI, offeringTeamAbbr: cache.getTeam(AI).abbr, receivingTeamId: USER, week: 2,
        offering: { playerIds: [aiPlayer.id], pickIds: ['hist-2025-r1-ai'] }, receiving: { playerIds: [userPlayer.id], pickIds: [] },
        isBlockOffer: false, origin: 'ai_pursuit', status: 'pending',
      }],
    });
    await dispatchWorker(toWorker.SAVE_NOW);
    const reloaded = payloadOf(await dispatchWorker(toWorker.LOAD_SAVE, { leagueId }));

    const viewUser = reloaded.teams.find((t) => Number(t.id) === USER);
    const byId = new Map(viewUser.picks.map((pk) => [String(pk.id), pk]));
    expect(byId.get('hist-2025-r1-u')).toMatchObject({ tradable: false, untradableReason: 'past_season' });
    expect(byId.get('legacy-year-past-u')).toMatchObject({ tradable: false, untradableReason: 'past_season' });
    for (const pk of viewUser.picks.filter((p) => Number(p.season) >= YEAR)) expect(pk).toMatchObject({ tradable: true, untradableReason: null });
    for (const team of reloaded.teams) for (const pk of team.picks) expect(typeof pk.tradable).toBe('boolean');

    // History records persist across the reload; they are only untradable.
    expect(heldBy('hist-2025-r1-u')).toEqual([USER]);
    expect(heldBy('hist-2025-r1-ai')).toEqual([AI]);

    const accepted = payloadOf(await sendRaw(toWorker.ACCEPT_INCOMING_TRADE, { offerId: 'inc-with-spent-pick' }));
    expect(accepted).toMatchObject({ accepted: false });
    expect(accepted.reason).toMatch(/expired|no longer/i);
    expect(cache.getPlayer(aiPlayer.id).teamId).toBe(AI);
    expect(cache.getPlayer(userPlayer.id).teamId).toBe(USER);
    expect(heldBy('hist-2025-r1-ai')).toEqual([AI]);
    expect((await offer(['hist-2025-r1-u'], [])).rejectionType).toBe('invalid_pick');
  }, 120000);
});
