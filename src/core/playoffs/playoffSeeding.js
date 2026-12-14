/**
 * Shared playoff field (Option A).
 *
 * Division winners are seeded ahead of wild cards. Within each group, teams
 * are ordered by win percentage (ties count as half a win), then point
 * differential. This is the rule `generatePlayoffWeek19` already used, so
 * bracket invitations stay the same and the Playoff Picture reads the same
 * seven seeds.
 *
 * Head-to-head, division record, and strength of schedule stay on the
 * standings tables (`sortStandingsRows`). They do not decide this field.
 */

export const PLAYOFF_SEED_COUNT = 7;

export function playoffWinPct(team) {
  const wins = team?.wins ?? 0;
  const losses = team?.losses ?? 0;
  const ties = team?.ties ?? 0;
  const games = wins + losses + ties;
  return games > 0 ? (wins + 0.5 * ties) / games : 0;
}

function pointsFor(team) {
  return team?.ptsFor ?? team?.pf ?? 0;
}

function pointsAgainst(team) {
  return team?.ptsAgainst ?? team?.pa ?? 0;
}

/** Exact comparator used to rank a playoff field. Point differential breaks win-percentage ties. */
export function comparePlayoffRecord(a, b) {
  const pctDiff = playoffWinPct(b) - playoffWinPct(a);
  if (Math.abs(pctDiff) > 1e-9) return pctDiff > 0 ? 1 : -1;
  const diffA = pointsFor(a) - pointsAgainst(a);
  const diffB = pointsFor(b) - pointsAgainst(b);
  return diffB - diffA;
}

/**
 * Seed one conference.
 * `teams` must already be that conference's teams.
 *
 * @returns {{ divisionWinners: object[], wildCards: object[], seeds: object[] }}
 *   `seeds` is the top `seedCount` (division winners, then wild cards).
 *   `wildCards` is every non-winner, in the same order, so the picture can
 *   show teams outside the field without changing the top-7 prefix.
 */
export function seedConferencePlayoffField(teams = [], seedCount = PLAYOFF_SEED_COUNT) {
  const confTeams = Array.isArray(teams) ? teams : [];
  const divisions = [...new Set(confTeams.map((team) => team.div))];
  const divisionWinners = divisions
    .map((div) => confTeams.filter((team) => team.div === div).sort(comparePlayoffRecord)[0])
    .filter(Boolean)
    .sort(comparePlayoffRecord);
  const winnerIds = new Set(divisionWinners.map((team) => team.id));
  const wildCards = confTeams
    .filter((team) => !winnerIds.has(team.id))
    .sort(comparePlayoffRecord);
  const seeds = [...divisionWinners, ...wildCards].slice(0, seedCount);
  return { divisionWinners, wildCards, seeds };
}

/**
 * The seed map `generatePlayoffWeek19` stores on `meta.playoffSeeds`.
 * Conference membership is strict `team.conf === confId`, matching the
 * bracket builder.
 */
export function buildPlayoffSeedMap(teams = [], seedCount = PLAYOFF_SEED_COUNT) {
  const confs = [...new Set((teams ?? []).map((team) => team.conf))];
  const playoffSeeds = {};
  for (const confId of confs) {
    const seeded = seedConferencePlayoffField(
      teams.filter((team) => team.conf === confId),
      seedCount,
    );
    playoffSeeds[confId] = seeded.seeds.map((team, index) => ({
      teamId: team.id,
      seed: index + 1,
      conf: confId,
    }));
  }
  return playoffSeeds;
}
