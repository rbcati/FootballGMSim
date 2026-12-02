/**
 * The Super Bowl closes with opaque (non-numeric) team ids (Codex P2 on
 * 473c8511). resolveSuperBowlResult preserves the bracket's ids; the worker
 * used to coerce them with Number(), so an opaque id became NaN, the team
 * lookups failed and the season never reached the offseason.
 */
import 'fake-indexeddb/auto';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadWorkerModule, dispatchWorker } from '../../src/testSupport/dynastySoakRunner.js';
import { cache } from '../../src/db/cache.js';
import { DEFAULT_TEAMS } from '../../src/data/default-teams.js';
import { toWorker, toUI } from '../../src/worker/protocol.js';

const payloadOf = (msg) => (msg?.payload?._jsonPayload ? JSON.parse(msg.payload._jsonPayload) : msg?.payload);

beforeAll(async () => {
  await loadWorkerModule();
  await dispatchWorker(toWorker.INIT);
  const boot = await dispatchWorker(toWorker.NEW_LEAGUE, { teams: DEFAULT_TEAMS, slotKey: 'save_slot_9', options: { year: 2026, rngSeed: 4040, userTeamId: 0, salaryCap: 500 } }, { timeoutMs: 180000 });
  await dispatchWorker(toWorker.LOAD_SAVE, { leagueId: payloadOf(boot).activeLeagueId });
}, 240000);

describe('Super Bowl with opaque team ids', () => {
  it('records the champion and runner-up and enters the offseason', async () => {
    const afcTemplate = cache.getAllTeams().find((t) => String(t.conf) === '0' && Number(t.id) !== 0);
    const nfcTemplate = cache.getAllTeams().find((t) => String(t.conf) === '1');
    const afc = { ...JSON.parse(JSON.stringify(afcTemplate)), id: 'opaque-afc', abbr: 'OPA', name: 'Opaque AFC', championshipYears: [] };
    const nfc = { ...JSON.parse(JSON.stringify(nfcTemplate)), id: 'opaque-nfc', abbr: 'OPN', name: 'Opaque NFC', championshipYears: [] };
    cache.setTeam(afc);
    cache.setTeam(nfc);
    const meta = cache.getMeta();
    const weeks = (meta.schedule?.weeks ?? []).filter((w) => w.week < 22);
    weeks.push({ week: 22, games: [{ home: 'opaque-afc', away: 'opaque-nfc', played: true, homeScore: 27, awayScore: 20, neutralSite: true, round: 'superbowl' }] });
    cache.setMeta({
      phase: 'playoffs',
      currentWeek: 22,
      schedule: { ...meta.schedule, weeks },
      playoffSeeds: {
        0: [{ teamId: 'opaque-afc', seed: 1, conf: 0 }],
        1: [{ teamId: 'opaque-nfc', seed: 1, conf: 1 }],
      },
    });

    const reply = await dispatchWorker(toWorker.ADVANCE_WEEK, { skipUserGame: true }, { timeoutMs: 180000 });
    // The WEEK_COMPLETE row the UI keeps as seasonFinale carries the ids as stored.
    expect(reply.type).toBe(toUI.WEEK_COMPLETE);
    const results = payloadOf(reply)?.results ?? [];
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ week: 22, homeId: 'opaque-afc', awayId: 'opaque-nfc', homeName: 'Opaque AFC', awayName: 'Opaque NFC', homeScore: 27, awayScore: 20 });

    expect(cache.getMeta()).toMatchObject({ phase: 'offseason_resign', championTeamId: 'opaque-afc', runnerUpTeamId: 'opaque-nfc' });
    expect(cache.getTeam('opaque-afc').championshipYears).toContain(Number(meta.year));
  }, 240000);
});
