/**
 * playoffBracket.js — authoritative NFL postseason progression.
 *
 * The next playoff round is derived from the COMPLETED games of the previous
 * round as recorded in the persisted schedule (meta.schedule.weeks), never from
 * whichever results one simulation call happened to return. A user's game that
 * was Quick-Simmed or watched is simulated on its own and written to that same
 * schedule entry, so user-played and CPU-simulated games share one authority.
 *
 * Structure (7 seeds per conference, seeds from the canonical
 * generatePlayoffWeek19 / meta.playoffSeeds):
 *   Wild Card  (week 19): 2v7, 3v6, 4v5; the #1 seed has a bye.
 *   Divisional (week 20): #1 hosts the lowest remaining seed; the other two
 *                         winners meet, the better seed hosting.
 *   Conference (week 21): the two Divisional winners, the better seed hosting.
 *   Super Bowl (week 22): the two conference champions at a neutral site.
 *
 * Every function is pure. Inconsistent or incomplete data throws a
 * PlayoffBracketError carrying diagnostics; nothing is ever guessed (no
 * default conference, no "first two winners" fallback).
 */

export const PLAYOFF_WEEKS = Object.freeze({ WILDCARD: 19, DIVISIONAL: 20, CONFERENCE: 21, SUPER_BOWL: 22 });
export const PLAYOFF_SEEDS_PER_CONFERENCE = 7;

const ROUND_BY_WEEK = Object.freeze({ 19: 'wildcard', 20: 'divisional', 21: 'conference', 22: 'superbowl' });
const NEXT_ROUND = Object.freeze({ 19: { week: 20, round: 'divisional' }, 20: { week: 21, round: 'conference' }, 21: { week: 22, round: 'superbowl' } });

export class PlayoffBracketError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'PlayoffBracketError';
    this.details = details;
  }
}

const idKey = (value) => String(typeof value === 'object' && value !== null ? value.id : value);
const toTeamNumber = (value) => {
  const n = Number(typeof value === 'object' && value !== null ? value.id : value);
  return Number.isFinite(n) ? n : value;
};

/**
 * Index meta.playoffSeeds ({ [confKey]: [{ teamId, seed, conf }] }) by team id.
 * Conference ids are compared as strings, so numeric (0/1) and string keys
 * behave identically. A seed row whose conference disagrees with its key, a
 * duplicate team, or a duplicate seed is rejected.
 */
export function buildSeedIndex(playoffSeeds) {
  if (!playoffSeeds || typeof playoffSeeds !== 'object') {
    throw new PlayoffBracketError('Playoff seeds are missing.', { playoffSeeds: playoffSeeds ?? null });
  }
  const byTeam = new Map();
  const conferences = [];
  for (const [confKey, rows] of Object.entries(playoffSeeds)) {
    const conf = String(confKey);
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new PlayoffBracketError(`Conference ${conf} has no playoff seeds.`, { conf });
    }
    const seen = new Set();
    for (const row of rows) {
      const teamKey = idKey(row?.teamId);
      const seed = Number(row?.seed);
      if (row?.teamId == null || !Number.isInteger(seed) || seed < 1) {
        throw new PlayoffBracketError(`Invalid playoff seed row in conference ${conf}.`, { conf, row });
      }
      if (row.conf != null && String(row.conf) !== conf) {
        throw new PlayoffBracketError(`Seed row for team ${teamKey} says conference ${row.conf} but is listed under ${conf}.`, { conf, row });
      }
      if (byTeam.has(teamKey)) {
        throw new PlayoffBracketError(`Team ${teamKey} is seeded twice.`, { teamId: row.teamId });
      }
      if (seen.has(seed)) throw new PlayoffBracketError(`Conference ${conf} has seed ${seed} twice.`, { conf, seed });
      seen.add(seed);
      byTeam.set(teamKey, { teamId: toTeamNumber(row.teamId), seed, conf });
    }
    conferences.push(conf);
  }
  conferences.sort((a, b) => (Number.isFinite(Number(a)) && Number.isFinite(Number(b)) ? Number(a) - Number(b) : a.localeCompare(b)));
  return { byTeam, conferences };
}

function seedOf(index, teamId, context) {
  const entry = index.byTeam.get(idKey(teamId));
  if (!entry) {
    throw new PlayoffBracketError(`Team ${idKey(teamId)} is not a seeded playoff team (unknown conference).`, { ...context, teamId });
  }
  return entry;
}

/**
 * Authoritative result of one completed playoff game.
 * @returns {{ gameId, homeId, awayId, homeScore, awayScore, winnerId, loserId }}
 */
export function resolvePlayoffGameResult(game, context = {}) {
  const homeId = toTeamNumber(game?.home ?? game?.homeId);
  const awayId = toTeamNumber(game?.away ?? game?.awayId);
  const detail = { ...context, gameId: game?.gameId ?? null, homeId, awayId, homeScore: game?.homeScore ?? null, awayScore: game?.awayScore ?? null };
  if (homeId == null || awayId == null || idKey(homeId) === idKey(awayId)) {
    throw new PlayoffBracketError('Playoff game has invalid or identical participants.', detail);
  }
  if (game?.played !== true) throw new PlayoffBracketError(`Playoff game ${idKey(awayId)} @ ${idKey(homeId)} has no result yet.`, detail);
  const homeScore = Number(game.homeScore);
  const awayScore = Number(game.awayScore);
  if (game.homeScore == null || game.awayScore == null || !Number.isFinite(homeScore) || !Number.isFinite(awayScore)) {
    throw new PlayoffBracketError(`Playoff game ${idKey(awayId)} @ ${idKey(homeId)} is marked played without a final score.`, detail);
  }
  if (homeScore === awayScore) throw new PlayoffBracketError(`Playoff game ${idKey(awayId)} @ ${idKey(homeId)} ended tied.`, detail);
  const homeWon = homeScore > awayScore;
  return {
    gameId: game?.gameId ?? null,
    homeId, awayId, homeScore, awayScore,
    winnerId: homeWon ? homeId : awayId,
    loserId: homeWon ? awayId : homeId,
  };
}

/**
 * Completed results of one playoff week, one per matchup. A matchup recorded
 * twice with the same result is processed once; conflicting duplicates throw.
 */
export function collectRoundResults(weekEntry, { week } = {}) {
  const games = Array.isArray(weekEntry?.games) ? weekEntry.games : [];
  if (games.length === 0) throw new PlayoffBracketError(`Playoff week ${week} has no games.`, { week });
  const byMatchup = new Map();
  for (const game of games) {
    const result = resolvePlayoffGameResult(game, { week, round: ROUND_BY_WEEK[week] ?? null });
    const key = [idKey(result.homeId), idKey(result.awayId)].sort().join('|');
    const existing = byMatchup.get(key);
    if (existing) {
      if (idKey(existing.winnerId) !== idKey(result.winnerId) || existing.homeScore !== result.homeScore || existing.awayScore !== result.awayScore) {
        throw new PlayoffBracketError('The same playoff matchup has two different results.', { week, first: existing, second: result });
      }
      continue;
    }
    byMatchup.set(key, result);
  }
  const results = [...byMatchup.values()];
  const appearances = new Map();
  for (const r of results) {
    for (const id of [r.homeId, r.awayId]) appearances.set(idKey(id), (appearances.get(idKey(id)) ?? 0) + 1);
  }
  const twice = [...appearances].filter(([, n]) => n > 1).map(([id]) => id);
  if (twice.length) throw new PlayoffBracketError(`Playoff week ${week}: team(s) ${twice.join(', ')} played more than once.`, { week, teams: twice });
  return results;
}

function groupByConference(results, index, week) {
  const byConf = new Map(index.conferences.map((c) => [c, []]));
  for (const r of results) {
    const home = seedOf(index, r.homeId, { week, gameId: r.gameId });
    const away = seedOf(index, r.awayId, { week, gameId: r.gameId });
    if (home.conf !== away.conf) {
      throw new PlayoffBracketError(`Playoff week ${week} game ${r.gameId ?? ''} crosses conferences before the Super Bowl.`, { week, result: r, homeConf: home.conf, awayConf: away.conf });
    }
    byConf.get(home.conf).push({ ...r, winnerSeed: seedOf(index, r.winnerId, { week }).seed });
  }
  return byConf;
}

const game = (home, away, round, conf, extra = {}) => ({ home: home.teamId, away: away.teamId, played: false, round, ...(conf != null ? { conf: Number.isFinite(Number(conf)) ? Number(conf) : conf } : {}), ...extra });

/**
 * Build the next playoff round from the completed week.
 *
 * @param {{ week: number, weekEntry: object, playoffSeeds: object }} input
 * @returns {{ week: number, playoffRound: string, games: object[] } | null}
 *   null after the Super Bowl.
 */
export function buildNextPlayoffRound({ week, weekEntry, playoffSeeds }) {
  const w = Number(week);
  if (w === PLAYOFF_WEEKS.SUPER_BOWL) return null;
  const next = NEXT_ROUND[w];
  if (!next) throw new PlayoffBracketError(`Week ${week} is not a playoff week.`, { week });
  const index = buildSeedIndex(playoffSeeds);
  const results = collectRoundResults(weekEntry, { week: w });
  const byConf = groupByConference(results, index, w);

  if (w === PLAYOFF_WEEKS.WILDCARD) {
    const games = [];
    for (const conf of index.conferences) {
      const confResults = byConf.get(conf);
      const seeds = [...index.byTeam.values()].filter((s) => s.conf === conf).sort((a, b) => a.seed - b.seed);
      if (seeds.length < PLAYOFF_SEEDS_PER_CONFERENCE) {
        throw new PlayoffBracketError(`Conference ${conf} has ${seeds.length} playoff seeds; ${PLAYOFF_SEEDS_PER_CONFERENCE} are required.`, { week: w, conf });
      }
      if (confResults.length !== 3) {
        throw new PlayoffBracketError(`Conference ${conf} has ${confResults.length} completed Wild Card games; 3 are required.`, { week: w, conf, results: confResults });
      }
      const bye = seeds[0];
      if (confResults.some((r) => idKey(r.homeId) === idKey(bye.teamId) || idKey(r.awayId) === idKey(bye.teamId))) {
        throw new PlayoffBracketError(`Conference ${conf} #1 seed played in the Wild Card round.`, { week: w, conf, bye });
      }
      const survivors = [bye, ...confResults.map((r) => seedOf(index, r.winnerId, { week: w }))].sort((a, b) => a.seed - b.seed);
      games.push(game(survivors[0], survivors[3], next.round, conf));
      games.push(game(survivors[1], survivors[2], next.round, conf));
    }
    return { week: next.week, playoffRound: next.round, games };
  }

  if (w === PLAYOFF_WEEKS.DIVISIONAL) {
    const games = [];
    for (const conf of index.conferences) {
      const confResults = byConf.get(conf);
      if (confResults.length !== 2) {
        throw new PlayoffBracketError(`Conference ${conf} has ${confResults.length} completed Divisional games; 2 are required.`, { week: w, conf, results: confResults });
      }
      const finalists = confResults.map((r) => seedOf(index, r.winnerId, { week: w })).sort((a, b) => a.seed - b.seed);
      games.push(game(finalists[0], finalists[1], next.round, conf));
    }
    return { week: next.week, playoffRound: next.round, games };
  }

  // Conference championships → Super Bowl.
  if (index.conferences.length !== 2) {
    throw new PlayoffBracketError(`The Super Bowl needs exactly 2 conferences; found ${index.conferences.length}.`, { week: w, conferences: index.conferences });
  }
  const champions = index.conferences.map((conf) => {
    const confResults = byConf.get(conf);
    if (confResults.length !== 1) {
      throw new PlayoffBracketError(`Conference ${conf} has ${confResults.length} completed Conference Championship games; 1 is required.`, { week: w, conf, results: confResults });
    }
    return seedOf(index, confResults[0].winnerId, { week: w });
  });
  if (idKey(champions[0].teamId) === idKey(champions[1].teamId)) {
    throw new PlayoffBracketError('Both conference champions are the same team.', { week: w, champions });
  }
  // The first conference's champion is the designated home team; the game is
  // at a neutral site, so no home-field advantage applies.
  return { week: next.week, playoffRound: next.round, games: [game(champions[0], champions[1], next.round, null, { neutralSite: true })] };
}

/**
 * Authoritative Super Bowl outcome from the completed week-22 schedule entry.
 * @returns {{ championId, runnerUpId, gameId, homeId, awayId, homeScore, awayScore }}
 */
export function resolveSuperBowlResult({ weekEntry, playoffSeeds }) {
  const index = buildSeedIndex(playoffSeeds);
  const results = collectRoundResults(weekEntry, { week: PLAYOFF_WEEKS.SUPER_BOWL });
  if (results.length !== 1) {
    throw new PlayoffBracketError(`The Super Bowl week has ${results.length} games; exactly 1 is required.`, { results });
  }
  const r = results[0];
  const home = seedOf(index, r.homeId, { week: PLAYOFF_WEEKS.SUPER_BOWL });
  const away = seedOf(index, r.awayId, { week: PLAYOFF_WEEKS.SUPER_BOWL });
  if (home.conf === away.conf) {
    throw new PlayoffBracketError('The Super Bowl is not AFC vs NFC.', { result: r, homeConf: home.conf, awayConf: away.conf });
  }
  return { ...r, championId: r.winnerId, runnerUpId: r.loserId };
}
