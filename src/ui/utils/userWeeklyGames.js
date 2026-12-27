import { isCanonicalCompletedGame, resolveCanonicalCompletedGame } from './canonicalCompletedGame.js';

function asId(value) {
  const id = Number(value);
  return Number.isFinite(id) ? id : null;
}

function teamFor(league, id) {
  return (league?.teams ?? []).find((team) => asId(team?.id) === id) ?? null;
}

/** Canonical UI projection of the worker-owned nested schedule. */
export function getUserScheduleGames(league) {
  const userTeamId = asId(league?.userTeamId);
  if (userTeamId == null) return [];

  return (league?.schedule?.weeks ?? []).flatMap((weekRow) =>
    (weekRow?.games ?? []).flatMap((game, index) => {
      const homeId = asId(game?.homeId ?? game?.home?.id ?? game?.home);
      const awayId = asId(game?.awayId ?? game?.away?.id ?? game?.away);
      if (homeId !== userTeamId && awayId !== userTeamId) return [];
      const isHome = homeId === userTeamId;
      const oppId = isHome ? awayId : homeId;
      const gameId = game?.gameId ?? game?.id ?? null;
      const canonical = resolveCanonicalCompletedGame({ league, gameId, scheduleGame: game });
      const isCompleted = isCanonicalCompletedGame(canonical);
      return [{
        ...game,
        ...(isCompleted ? canonical : null),
        homeId,
        awayId,
        week: Number(weekRow?.week ?? game?.week ?? league?.week ?? 1),
        season: Number(game?.season ?? game?.year ?? weekRow?.season ?? weekRow?.year ?? league?.year),
        isHome,
        oppId,
        opp: teamFor(league, oppId),
        game,
        isCompleted,
        _order: Number(weekRow?.week ?? game?.week ?? 0) * 1000 + index,
      }];
    }),
  ).sort((a, b) => a._order - b._order);
}

export function getNextUserGame(league) {
  return getUserScheduleGames(league).find((game) => !game.isCompleted) ?? null;
}

export function getPreviousUserGame(league) {
  return getUserScheduleGames(league).filter((game) => game.isCompleted).at(-1) ?? null;
}

const FIRST_PLAYOFF_WEEK = 19;

function lostGame(game) {
  if (!game.isCompleted || game.homeScore == null || game.awayScore == null) return false;
  const home = Number(game.homeScore);
  const away = Number(game.awayScore);
  return game.isHome ? home < away : away < home;
}

/**
 * Where the user's team stands in the current postseason.
 *
 * - `'missed'`: the bracket is set and the team is not seeded.
 * - `'bye'`: the #1 seed during the Wild Card round (no game, still alive).
 * - `'active'`: the team is alive and has a game in the bracket.
 * - `'eliminated'`: the team lost a playoff game.
 * - `null`: unknown (not the playoffs, no `playoffSeeds`, or no bracket data to
 *   decide from). Callers must keep their default behavior.
 *
 * @returns {'missed' | 'bye' | 'active' | 'eliminated' | null}
 */
export function getUserPlayoffStatus(league) {
  // `asId(null)` is 0, which is a real team id, so rule out a missing id first.
  if (league?.phase !== 'playoffs' || league.userTeamId == null) return null;
  const userTeamId = asId(league.userTeamId);
  const seeds = Object.values(league?.playoffSeeds ?? {}).flat().filter(Boolean);
  if (!seeds.length) return null;

  const userSeed = seeds.find((row) => asId(row.teamId) === userTeamId);
  if (!userSeed) return 'missed';

  const playoffGames = getUserScheduleGames(league).filter((game) => game.week >= FIRST_PLAYOFF_WEEK);
  if (playoffGames.some(lostGame)) return 'eliminated';

  const week = Number(league?.week);
  if (playoffGames.some((game) => game.week >= week)) return 'active';
  if (week === FIRST_PLAYOFF_WEEK) return Number(userSeed.seed) === 1 ? 'bye' : null;
  // A later round is set without the team, so it is out even if the loss itself
  // was not recorded with a score.
  const currentRound = (league?.schedule?.weeks ?? []).find((row) => Number(row?.week) === week);
  return currentRound?.games?.length ? 'eliminated' : null;
}
