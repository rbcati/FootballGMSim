/**
 * Team abbreviation for a Stat Leaders row.
 *
 * Same id→abbreviation map as GET_DASHBOARD_LEADERS (`teamMap[team.id] = abbr`,
 * then lookup by the row's teamId). `teamId === 0` is a real team (Buffalo in
 * the default league) and must not be treated as missing. `"FA"` is only for
 * a null team id or an id the map does not know.
 *
 * @param {Record<string|number, string>} teamById
 * @param {string|number|null|undefined} teamId
 * @returns {string}
 */
export function leaderTeamAbbr(teamById, teamId) {
  if (teamId == null) return 'FA';
  const abbr = teamById?.[teamId];
  if (abbr == null || abbr === '') return 'FA';
  return abbr;
}

/** `{ [team.id]: team.abbr }` including id 0. */
export function leaderTeamAbbrMap(teams = []) {
  const teamById = {};
  for (const team of teams ?? []) {
    if (team?.id == null) continue;
    teamById[team.id] = team.abbr;
  }
  return teamById;
}
