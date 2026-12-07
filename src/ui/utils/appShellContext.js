import { deriveTeamCapSnapshot, formatMoneyM } from './numberFormatting.js';

export function getAppShellContext(league) {
  const teams = Array.isArray(league?.teams) ? league.teams : [];
  const ownTeam = league?.userTeamId == null
    ? null
    : teams.find((team) => Number(team?.id) === Number(league.userTeamId)) ?? null;
  const userTeam = ownTeam ?? teams[0] ?? null;
  // Header cap pill: the user's canonical worker snapshot ("— room" until
  // hydrated). Never another franchise's cap via the teams[0] label fallback.
  const cap = deriveTeamCapSnapshot(ownTeam);

  return {
    teamName: userTeam?.name ?? 'No Team',
    teamAbbr: userTeam?.abbr ?? '---',
    year: Number(league?.year ?? 0) || '—',
    week: Number(league?.week ?? 1),
    phase: String(league?.phase ?? 'regular').replaceAll('_', ' '),
    capRoom: cap.capRoom,
    capSummary: `${formatMoneyM(cap.capRoom)} room`,
  };
}
