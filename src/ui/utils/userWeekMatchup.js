/**
 * The user's game this week, read from the authoritative slim schedule
 * (league.schedule.weeks[].games with numeric home/away team ids).
 * Used by the "Play this week" prompt; returns null fields when the schedule
 * has no game for the user this week (bye, or not generated yet).
 */
export function resolveUserWeekMatchup(league) {
  const userTeamId = Number(league?.userTeamId);
  const teams = Array.isArray(league?.teams) ? league.teams : [];
  const userTeam = teams.find((t) => Number(t.id) === userTeamId) ?? null;
  const weekGames = league?.schedule?.weeks?.find((w) => Number(w.week) === Number(league?.week))?.games ?? [];
  const matchup = weekGames.find((g) => Number(g.home) === userTeamId || Number(g.away) === userTeamId) ?? null;
  const isHome = matchup ? Number(matchup.home) === userTeamId : true;
  const opponentId = matchup ? Number(isHome ? matchup.away : matchup.home) : null;
  const opponent = opponentId != null ? teams.find((t) => Number(t.id) === opponentId) ?? null : null;
  return { userTeam, matchup, isHome, opponent };
}
