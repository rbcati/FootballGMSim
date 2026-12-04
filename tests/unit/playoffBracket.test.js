/**
 * Authoritative playoff bracket progression (core/playoffs/playoffBracket.js).
 * Deterministic fixtures, explicit team ids. AFC = conf 0 (teams 1..7 by seed),
 * NFC = conf 1 (teams 11..17 by seed).
 */
import { describe, expect, it } from 'vitest';
import {
  PLAYOFF_WEEKS,
  PlayoffBracketError,
  buildNextPlayoffRound,
  buildSeedIndex,
  collectRoundResults,
  resolvePlayoffGameResult,
  resolveSuperBowlResult,
} from '../../src/core/playoffs/playoffBracket.js';

const AFC = [1, 2, 3, 4, 5, 6, 7];
const NFC = [11, 12, 13, 14, 15, 16, 17];
const seeds = () => ({
  0: AFC.map((teamId, i) => ({ teamId, seed: i + 1, conf: 0 })),
  1: NFC.map((teamId, i) => ({ teamId, seed: i + 1, conf: 1 })),
});

/** A completed game; `winner` decides the score. `source` documents how it was played. */
const played = (home, away, winner, source = 'cpu') => ({
  home, away, played: true, source,
  homeScore: winner === home ? 27 : 17,
  awayScore: winner === away ? 27 : 17,
  gameId: `g_${home}_${away}`,
});
const week = (games) => ({ games });
const pairs = (round) => round.games.map((g) => [g.home, g.away]);

/** Wild Card week in schedule order: 2v7, 3v6, 4v5 per conference. */
function wildCard(winners, sources = {}) {
  const games = [];
  for (const [conf, ids] of [[0, AFC], [1, NFC]]) {
    for (const [hi, lo] of [[1, 6], [2, 5], [3, 4]]) {
      const home = ids[hi];
      const away = ids[lo];
      const winner = winners[home] ?? winners[away] ?? home;
      games.push({ ...played(home, away, winner, sources[home] ?? sources[away] ?? 'cpu'), conf });
    }
  }
  return week(games);
}

describe('Wild Card → Divisional', () => {
  it('advances the user-played (Quick Sim) winner together with the CPU winners', () => {
    // AFC #2 (team 2) is the user's team and loses at home to #7 (team 7), Quick-Simmed.
    const next = buildNextPlayoffRound({ week: 19, weekEntry: wildCard({ 2: 7 }, { 2: 'user_quick_sim' }), playoffSeeds: seeds() });
    expect(next.week).toBe(PLAYOFF_WEEKS.DIVISIONAL);
    // #1 hosts the LOWEST remaining seed (#7); #3 hosts #4.
    expect(pairs(next).slice(0, 2)).toEqual([[1, 7], [3, 4]]);
    expect(pairs(next).slice(2)).toEqual([[11, 14], [12, 13]]);
    expect(next.games.every((g) => g.round === 'divisional' && g.played === false)).toBe(true);
  });

  it('treats a user-watched game exactly like a CPU game (same authority)', () => {
    const watched = buildNextPlayoffRound({ week: 19, weekEntry: wildCard({}, { 3: 'user_watch' }), playoffSeeds: seeds() });
    const cpu = buildNextPlayoffRound({ week: 19, weekEntry: wildCard({}), playoffSeeds: seeds() });
    expect(pairs(watched)).toEqual(pairs(cpu));
  });

  it('is independent of the order in which games were completed or recorded', () => {
    const base = wildCard({ 2: 7, 4: 5, 12: 17, 13: 16 }, { 2: 'user_quick_sim' });
    const expected = pairs(buildNextPlayoffRound({ week: 19, weekEntry: base, playoffSeeds: seeds() }));
    const orders = [[5, 4, 3, 2, 1, 0], [3, 0, 4, 1, 5, 2], [1, 3, 5, 0, 2, 4]];
    for (const order of orders) {
      const shuffled = week(order.map((i) => base.games[i]));
      expect(pairs(buildNextPlayoffRound({ week: 19, weekEntry: shuffled, playoffSeeds: seeds() }))).toEqual(expected);
    }
  });

  it('reseeds the Divisional round for every upset pattern (1 hosts the lowest remaining seed)', () => {
    const cases = [
      [{}, [[1, 4], [2, 3]]],          // chalk: 2, 3, 4 win
      [{ 2: 7 }, [[1, 7], [3, 4]]],
      [{ 3: 6 }, [[1, 6], [2, 4]]],
      [{ 4: 5 }, [[1, 5], [2, 3]]],
      [{ 2: 7, 3: 6, 4: 5 }, [[1, 7], [5, 6]]],
    ];
    for (const [upsets, expected] of cases) {
      const next = buildNextPlayoffRound({ week: 19, weekEntry: wildCard(upsets), playoffSeeds: seeds() });
      expect(pairs(next).slice(0, 2)).toEqual(expected);
    }
  });

  it('every Wild Card winner advances exactly once and no loser advances', () => {
    const entry = wildCard({ 2: 7, 13: 16 });
    const next = buildNextPlayoffRound({ week: 19, weekEntry: entry, playoffSeeds: seeds() });
    const advancing = next.games.flatMap((g) => [g.home, g.away]);
    const winners = collectRoundResults(entry, { week: 19 }).map((r) => r.winnerId);
    for (const id of [...winners, 1, 11]) expect(advancing.filter((t) => t === id)).toHaveLength(1);
    for (const r of collectRoundResults(entry, { week: 19 })) expect(advancing).not.toContain(r.loserId);
    expect(new Set(advancing).size).toBe(8);
  });
});

describe('Divisional → Conference → Super Bowl', () => {
  const divisional = (winners) => {
    const div = buildNextPlayoffRound({ week: 19, weekEntry: wildCard({}), playoffSeeds: seeds() });
    return week(div.games.map((g) => ({ ...played(g.home, g.away, winners[g.home] ?? winners[g.away] ?? g.home), conf: g.conf })));
  };

  it('builds both conference championships from the Divisional winners (better seed hosts)', () => {
    const next = buildNextPlayoffRound({ week: 20, weekEntry: divisional({ 1: 4, 12: 13 }), playoffSeeds: seeds() });
    expect(next.week).toBe(PLAYOFF_WEEKS.CONFERENCE);
    expect(pairs(next)).toEqual([[2, 4], [11, 13]]);
    expect(next.games.map((g) => g.conf)).toEqual([0, 1]);
  });

  it('pairs the two conference champions in a neutral-site Super Bowl', () => {
    const conf = week([played(2, 4, 4), played(11, 13, 11)]);
    const sb = buildNextPlayoffRound({ week: 21, weekEntry: conf, playoffSeeds: seeds() });
    expect(sb.week).toBe(PLAYOFF_WEEKS.SUPER_BOWL);
    expect(sb.games).toHaveLength(1);
    expect(sb.games[0]).toMatchObject({ home: 4, away: 11, neutralSite: true, round: 'superbowl', played: false });
  });

  it('takes the NFC path the same way when the NFC game is listed first', () => {
    const conf = week([played(11, 13, 13), played(2, 4, 2)]);
    const sb = buildNextPlayoffRound({ week: 21, weekEntry: conf, playoffSeeds: seeds() });
    // The first conference's (AFC) champion is the designated home team.
    expect(sb.games[0]).toMatchObject({ home: 2, away: 13, neutralSite: true });
  });

  it('returns null after the Super Bowl and resolves champion and runner-up from the result', () => {
    const sbWeek = week([{ ...played(4, 11, 11), neutralSite: true }]);
    expect(buildNextPlayoffRound({ week: 22, weekEntry: sbWeek, playoffSeeds: seeds() })).toBeNull();
    expect(resolveSuperBowlResult({ weekEntry: sbWeek, playoffSeeds: seeds() })).toMatchObject({ championId: 11, runnerUpId: 4, homeScore: 17, awayScore: 27 });
  });
});

describe('persistence and identity', () => {
  it('produces the same bracket after a save/reload round-trip (string conference keys, numeric ids)', () => {
    const entry = wildCard({ 2: 7 }, { 2: 'user_quick_sim' });
    const before = buildNextPlayoffRound({ week: 19, weekEntry: entry, playoffSeeds: seeds() });
    const reloadedSeeds = JSON.parse(JSON.stringify(seeds()));
    const reloadedEntry = JSON.parse(JSON.stringify(entry));
    expect(Object.keys(reloadedSeeds)).toEqual(['0', '1']);
    expect(buildNextPlayoffRound({ week: 19, weekEntry: reloadedEntry, playoffSeeds: reloadedSeeds })).toEqual(before);
  });

  it('handles string conference ids and opaque team ids without treating ids as array indexes', () => {
    const s = {
      AFC: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'].map((teamId, i) => ({ teamId, seed: i + 1, conf: 'AFC' })),
      NFC: ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7'].map((teamId, i) => ({ teamId, seed: i + 1, conf: 'NFC' })),
    };
    const wc = week(['a', 'n'].flatMap((p) => [[2, 7], [3, 6], [4, 5]].map(([h, a]) => played(`${p}${h}`, `${p}${a}`, `${p}${h}`))));
    const next = buildNextPlayoffRound({ week: 19, weekEntry: wc, playoffSeeds: s });
    expect(pairs(next)).toEqual([['a1', 'a4'], ['a2', 'a3'], ['n1', 'n4'], ['n2', 'n3']]);
  });

  it('is idempotent: rebuilding from the same completed week gives the same round', () => {
    const entry = wildCard({ 3: 6 });
    const a = buildNextPlayoffRound({ week: 19, weekEntry: entry, playoffSeeds: seeds() });
    const b = buildNextPlayoffRound({ week: 19, weekEntry: entry, playoffSeeds: seeds() });
    expect(b).toEqual(a);
  });
});

describe('explicit failures instead of guessed brackets', () => {
  const expectBracketError = (fn, pattern) => {
    let error;
    try { fn(); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(PlayoffBracketError);
    expect(error.message).toMatch(pattern);
    expect(error.details).toBeTypeOf('object');
    return error;
  };

  it('a missing game result (not played, or played without a score) fails explicitly', () => {
    const notPlayed = wildCard({});
    notPlayed.games[0] = { ...notPlayed.games[0], played: false };
    expectBracketError(() => buildNextPlayoffRound({ week: 19, weekEntry: notPlayed, playoffSeeds: seeds() }), /has no result yet/);
    const noScore = wildCard({});
    noScore.games[4] = { ...noScore.games[4], homeScore: null };
    const err = expectBracketError(() => buildNextPlayoffRound({ week: 19, weekEntry: noScore, playoffSeeds: seeds() }), /without a final score/);
    expect(err.details).toMatchObject({ week: 19, round: 'wildcard', homeId: 13, awayId: 16 });
  });

  it('a whole missing game (the lost-user-result defect) fails instead of dropping a conference', () => {
    const entry = wildCard({});
    entry.games.splice(0, 1); // AFC 2v7 result missing
    const err = expectBracketError(() => buildNextPlayoffRound({ week: 19, weekEntry: entry, playoffSeeds: seeds() }), /2 completed Wild Card games; 3 are required/);
    expect(err.details.conf).toBe('0');
  });

  it('a duplicate identical result is processed once; a conflicting duplicate fails', () => {
    const dup = wildCard({});
    dup.games.push({ ...dup.games[0] });
    expect(collectRoundResults(dup, { week: 19 })).toHaveLength(6);
    expect(pairs(buildNextPlayoffRound({ week: 19, weekEntry: dup, playoffSeeds: seeds() }))).toEqual(pairs(buildNextPlayoffRound({ week: 19, weekEntry: wildCard({}), playoffSeeds: seeds() })));
    const conflict = wildCard({});
    conflict.games.push(played(conflict.games[0].home, conflict.games[0].away, conflict.games[0].away));
    expectBracketError(() => buildNextPlayoffRound({ week: 19, weekEntry: conflict, playoffSeeds: seeds() }), /two different results/);
  });

  it('a team that is not seeded (unknown conference) fails; no default conference is assumed', () => {
    const entry = wildCard({});
    entry.games[0] = played(99, 7, 99);
    expectBracketError(() => buildNextPlayoffRound({ week: 19, weekEntry: entry, playoffSeeds: seeds() }), /not a seeded playoff team \(unknown conference\)/);
    const badSeeds = seeds();
    badSeeds[0][3] = { teamId: 4, seed: 4, conf: 1 };
    expectBracketError(() => buildSeedIndex(badSeeds), /says conference 1 but is listed under 0/);
  });

  it('cross-conference games before the Super Bowl, ties and self-matchups fail', () => {
    expectBracketError(() => buildNextPlayoffRound({ week: 21, weekEntry: week([played(2, 11, 2), played(4, 13, 4)]), playoffSeeds: seeds() }), /crosses conferences/);
    expectBracketError(() => resolvePlayoffGameResult({ home: 2, away: 7, played: true, homeScore: 20, awayScore: 20 }), /ended tied/);
    expectBracketError(() => resolvePlayoffGameResult({ home: 2, away: 2, played: true, homeScore: 21, awayScore: 20 }), /identical participants/);
  });

  it('never invents a Super Bowl from one conference (no winners[0]/winners[1] fallback)', () => {
    // Only the NFC championship completed (the old defect's shape).
    const err = expectBracketError(() => buildNextPlayoffRound({ week: 21, weekEntry: week([played(11, 13, 11)]), playoffSeeds: seeds() }), /Conference 0 has 0 completed Conference Championship games/);
    expect(err.details.conf).toBe('0');
    // A Super Bowl between two teams of the same conference is rejected.
    expectBracketError(() => resolveSuperBowlResult({ weekEntry: week([played(11, 13, 11)]), playoffSeeds: seeds() }), /not AFC vs NFC/);
  });

  it('a team appearing in two games of the same round fails', () => {
    expectBracketError(() => collectRoundResults(week([played(2, 4, 2), played(2, 3, 2)]), { week: 20 }), /played more than once/);
  });
});
