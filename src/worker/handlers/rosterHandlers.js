/**
 * rosterHandlers.js — GET_ROSTER.
 *
 * Extracted from worker.js (Worker Handler Registry V1); behavior unchanged.
 * Produces the ROSTER_DATA view-model slice for one team.
 */
import { toUI } from '../protocol.js';
import { Constants } from '../../core/constants.js';
import { calculateMorale } from '../../core/player.js';
import { computeTeamSchemeFits } from '../../core/scheme-core.js';
import { buildRosterBuildingAnalysis } from '../../core/rosterBuildingAnalysis.js';
import { playerCapHitForYear } from '../../core/contracts/playerCapProjection.js';

// ── Handler: GET_ROSTER ───────────────────────────────────────────────────────

export async function handleGetRoster({ teamId }, id, ctx) {
  const { cache, post } = ctx;
  const numId = Number(teamId);
  const team  = cache.getTeam(numId);
  if (!team) { post(toUI.ERROR, { message: `Team ${teamId} not found` }, id); return; }

  const roster = cache.getPlayersByTeam(numId);
  const fits = new Map(computeTeamSchemeFits(roster,
    team.strategies?.offSchemeId ?? team.staff?.headCoach?.offScheme,
    team.strategies?.defSchemeId ?? team.staff?.headCoach?.defScheme,
  ).map((fit) => [fit.playerId, fit.schemeFit]));
  const players = roster.map(p => {
      const fit = fits.get(p.id) ?? 50;

      // Normalise contract: handle both nested p.contract and legacy flat fields.
      const contract = p.contract ?? (
        p.baseAnnual != null ? {
          years:         p.years        ?? 1,
          yearsTotal:    p.yearsTotal   ?? p.years ?? 1,
          yearsRemaining:p.years        ?? 1,
          baseAnnual:    p.baseAnnual,
          signingBonus:  p.signingBonus ?? 0,
          guaranteedPct: p.guaranteedPct ?? 0.5,
        } : null
      );

      return {
        id:               p.id,
        name:             p.name,
        pos:              p.pos,
        age:              p.age,
        ovr:              p.ovr,
        progressionDelta: p.progressionDelta ?? null,
        potential:        p.potential ?? null,
        status:           p.status ?? 'active',
        onTradeBlock:     p?.onTradeBlock ?? false,
        teamId:           p.teamId ?? numId,
        extensionDecision: p.extensionDecision ?? null,
        tradeStatus:      p.tradeStatus ?? 'available',
        contractPlan:     Array.isArray(p.contractPlan) ? [...p.contractPlan] : [],
        contract,
        traits:           p.traits ?? [],
        schemeFit:        fit,
        morale:           calculateMorale(p, team, true)
      };
  });

  const analysis = buildRosterBuildingAnalysis({
    team,
    roster: players,
    cap: { capRoom: team?.capRoom, capUsed: team?.capUsed, deadCap: team?.deadCap },
    freeAgents: cache.getAllPlayers().filter((p) => p?.teamId == null || p?.status === 'free_agent'),
    draftPicks: Array.isArray(team?.picks) ? team.picks : [],
  });

  post(toUI.ROSTER_DATA, {
    teamId: numId,
    team: {
      id:                team.id,
      name:              team.name,
      abbr:              team.abbr,
      capUsed:           team.capUsed           ?? 0,
      capRoom:           team.capRoom           ?? 0,
      capTotal:          team.capTotal          ?? Constants.SALARY_CAP.HARD_CAP,
      deadCap:           team.deadCap           ?? 0,
      deadMoneyNextYear: team.deadMoneyNextYear  ?? 0,
      staff:             team.staff,
    },
    players,
    analysis,
    // Player salary-cap authority (recalculateTeamCap), for screens that show
    // cap detail: the payroll split, each player's current cap hit as capUsed
    // charges it, the Year +0..+3 projection and next season's room. Staff
    // payroll is an operating expense, reported alongside, never cap.
    playerCap: {
      playerPayroll:            team.playerPayroll ?? null,
      staffPayroll:             team.staffPayroll ?? null,
      capFloor:                 team.capFloor ?? null,
      capStatus:                team.capStatus ?? null,
      projection:               Array.isArray(team.playerCapProjection) ? team.playerCapProjection : null,
      projectedCapRoomNextYear: team.projectedCapRoomNextYear ?? null,
      financials:               team.financials ?? null,
      capHitByPlayerId:         Object.fromEntries(roster.map((p) => [String(p.id), playerCapHitForYear(p, 0)])),
    },
  }, id);
}
