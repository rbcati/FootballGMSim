/**
 * First contract expiry in an OLDER save (follow-up to PR #1809, Codex P2 on
 * contractExpiry.js).
 *
 * Saves from before contract expiry existed never cleared `extensionDecision`,
 * so a player can still carry an `extended` / `franchise_tagged` marker from an
 * earlier offseason. On that save's first re-signing → free agency transition
 * a stale marker must not keep a played-out one-year tag or skip a decrement;
 * a marker backed by a re-commitment logged THIS season must still count.
 */
import 'fake-indexeddb/auto';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadWorkerModule, dispatchWorker } from '../../src/testSupport/dynastySoakRunner.js';
import { cache } from '../../src/db/cache.js';
import { Transactions } from '../../src/db/index.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import { toWorker } from '../../src/worker/protocol.js';

const USER = 0; // Buffalo
const payloadOf = (msg) => (msg?.payload?._jsonPayload ? JSON.parse(msg.payload._jsonPayload) : msg?.payload);

beforeAll(async () => {
  await loadWorkerModule();
  await dispatchWorker(toWorker.INIT);
}, 60000);

describe('stale re-commitment markers at the first expiry of an older save', () => {
  it('releases a stale tag, decrements a stale extension, keeps current-season re-commitments, and clears every marker', async () => {
    const boot = await dispatchWorker(toWorker.NEW_LEAGUE, { teams: DEFAULT_TEAMS, slotKey: 'save_slot_6', options: { year: 2026, rngSeed: 6060, userTeamId: USER, salaryCap: 500 } }, { timeoutMs: 180000 });
    const leagueId = payloadOf(boot).activeLeagueId;
    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
    cache.setMeta({ phase: 'offseason_resign' });
    const meta = cache.getMeta();

    const roster = cache.getPlayersByTeam(USER).slice().sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const [staleTag, staleExt, currentTag, stampedExt, staleOtherSeason] = roster;
    // Older save: unstamped markers left over from an earlier offseason.
    cache.updatePlayer(staleTag.id, { contract: { ...staleTag.contract, years: 1, yearsRemaining: 1 }, extensionDecision: 'franchise_tagged', isTagged: true });
    cache.updatePlayer(staleExt.id, { contract: { ...staleExt.contract, years: 4, yearsTotal: 5, yearsRemaining: 4 }, extensionDecision: 'extended' });
    // Unstamped marker, but the tag WAS logged this season (pre-upgrade save mid-window).
    cache.updatePlayer(currentTag.id, { contract: { ...currentTag.contract, years: 1, yearsRemaining: 1 }, extensionDecision: 'franchise_tagged', isTagged: true });
    await Transactions.add({ type: 'FRANCHISE_TAG', seasonId: meta.currentSeasonId, week: 0, teamId: USER, details: { playerId: currentTag.id, contract: currentTag.contract } });
    // New-code marker stamped for this season.
    cache.updatePlayer(stampedExt.id, { contract: { ...stampedExt.contract, years: 5, yearsTotal: 5, yearsRemaining: 5 }, extensionDecision: 'extended', extensionDecisionSeasonId: meta.currentSeasonId });
    // Stamped for an earlier season: stale even though it is stamped.
    cache.updatePlayer(staleOtherSeason.id, { contract: { ...staleOtherSeason.contract, years: 1, yearsRemaining: 1 }, extensionDecision: 'extended', extensionDecisionSeasonId: 'season-from-an-earlier-year' });
    await dispatchWorker(toWorker.SAVE_NOW);

    await dispatchWorker(toWorker.ADVANCE_OFFSEASON, {}, { timeoutMs: 180000 });
    expect(cache.getMeta().phase).toBe('free_agency');

    const check = () => {
      const tag = cache.getPlayer(staleTag.id);
      expect(tag).toMatchObject({ teamId: null, status: 'free_agent', contractExpiredFromTeamId: USER });
      const ext = cache.getPlayer(staleExt.id);
      expect(ext.teamId).toBe(USER);
      expect(ext.contract.years).toBe(3);
      const cur = cache.getPlayer(currentTag.id);
      expect(cur.teamId).toBe(USER);
      expect(cur.contract.years).toBe(1);
      const stamped = cache.getPlayer(stampedExt.id);
      expect(stamped.teamId).toBe(USER);
      expect(stamped.contract.years).toBe(5);
      expect(cache.getPlayer(staleOtherSeason.id)).toMatchObject({ teamId: null, status: 'free_agent' });
      // Every marker is cleared once the window closes, so none can go stale again.
      for (const p of [staleTag, staleExt, currentTag, stampedExt, staleOtherSeason]) {
        expect(cache.getPlayer(p.id).extensionDecision ?? null).toBeNull();
      }
    };
    check();

    const expired = (await Transactions.bySeason(meta.currentSeasonId)).filter((t) => t.type === 'CONTRACT_EXPIRED').map((t) => String(t.details.playerId));
    expect(expired).toEqual(expect.arrayContaining([String(staleTag.id), String(staleOtherSeason.id)]));
    expect(expired).not.toContain(String(currentTag.id));

    await dispatchWorker(toWorker.SAVE_NOW);
    await dispatchWorker(toWorker.LOAD_SAVE, { leagueId });
    check();
  }, 300000);
});
