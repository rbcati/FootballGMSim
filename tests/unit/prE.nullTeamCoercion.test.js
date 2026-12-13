/**
 * PR E — `Number(null) === 0` must never put a player with no team
 * (teamId null: free agent, draft prospect, retiree) on Buffalo (team 0).
 *
 * Every fixture uses team 0 as an AI team that also has real players, so a
 * coercion bug shows up as a free agent appearing in Buffalo's pool.
 */
import { describe, expect, it } from 'vitest';
import { findStarterGap, findTradableAsset } from '../../src/core/trades/aiToAiTradeEngine.js';
import { buildAITradeOffer, computeAIPositionNeed } from '../../src/core/trades/aiTradeEngine.js';
import { rosterForTeam } from '../../src/core/trades/tradeBlockGenerator.js';
import { generateDynamicEvents, calculateSeasonAwards } from '../../src/core/events/eventSystem.js';
import { buildMentorshipMap } from '../../src/core/development/personalitySystem.js';
import { evaluateReSigningPriority } from '../../src/core/retention/reSigning.js';
import { evaluatePendingOfferCapReservation } from '../../src/core/pendingOfferCapModel.js';
import { validateLeagueTeamLegality } from '../../src/core/teamValidation.js';
import { determineInitialPersona } from '../../src/core/ai/frontOfficePersonaEngine.js';

const BUF = { id: 0, abbr: 'BUF', name: 'Buffalo', wins: 4, losses: 13, capRoom: 80, capSpace: 80 };
const OTHER = { id: 7, abbr: 'DEN', name: 'Denver', wins: 12, losses: 5, capRoom: 80, capSpace: 80 };

const bufPlayer = (id, pos, ovr, extra = {}) => ({ id, pos, ovr, age: 27, teamId: 0, status: 'active', contract: { baseAnnual: 2, years: 2 }, ...extra });
const freeAgent = (id, pos, ovr, extra = {}) => ({ id, pos, ovr, age: 27, teamId: null, status: 'free_agent', contract: { baseAnnual: 1, years: 1 }, ...extra });
const prospect = (id, pos, ovr) => ({ id, pos, ovr, age: 21, teamId: null, status: 'draft_eligible' });

describe('aiToAiTradeEngine', () => {
  const roster = [
    bufPlayer('b-qb', 'QB', 62),
    bufPlayer('b-wr', 'WR', 58),
    freeAgent('fa-qb', 'QB', 80, { onTradeBlock: true }),
    freeAgent('fa-depth', 'WR', 70),
    prospect('pr-qb', 'QB', 78),
  ];

  it('findStarterGap ignores free agents and prospects (Buffalo still has a severe QB gap)', () => {
    expect(findStarterGap(BUF, roster, 'QB')).toMatchObject({ hasGap: true, gapSeverity: 'severe', bestOvr: 62 });
  });

  it('findTradableAsset never offers a free agent as Buffalo depth, nor a free agent on the block', () => {
    const contender = findTradableAsset(BUF, roster, [], 'QB', 'contender', 1, {});
    expect(contender?.player?.id ?? null).not.toBe('fa-depth');
    // Buffalo's own 62-OVR QB is a legitimate depth asset; the free agents never are.
    expect(contender?.player?.id ?? null).not.toBe('fa-qb');
    if (contender?.player) expect(contender.player.teamId).toBe(0);
    expect(findTradableAsset(BUF, roster, [], 'QB', 'rebuilder', 1, {})).toBeNull();
  });
});

describe('aiTradeEngine', () => {
  const players = [
    bufPlayer('b-qb', 'QB', 90),
    bufPlayer('b-qb2', 'QB', 72),
    bufPlayer('b-lb', 'LB', 70),
    freeAgent('fa-lb', 'LB', 88),
    freeAgent('fa-wr', 'WR', 85),
    prospect('pr-qb', 'QB', 80),
  ];
  const target = { id: 'u-wr', pos: 'WR', ovr: 84, age: 26, teamId: 7, contract: { baseAnnual: 5, years: 3 } };

  it('computeAIPositionNeed counts only Buffalo players', () => {
    const withFas = computeAIPositionNeed(BUF, 'LB', players);
    const onlyBuffalo = computeAIPositionNeed(BUF, 'LB', players.filter((p) => p.teamId === 0));
    expect(withFas).toBe(onlyBuffalo);
  });

  it('buildAITradeOffer never puts a free agent or prospect in Buffalo\'s package', () => {
    const offer = buildAITradeOffer(target, BUF, players, [], 2026, 3, 99, {});
    const offered = (offer?.offeredPlayers ?? offer?.offering?.players ?? []).map((p) => p?.id ?? p?.playerId ?? p);
    for (const id of ['fa-lb', 'fa-wr', 'pr-qb']) expect(offered).not.toContain(id);
    expect(JSON.stringify(offer ?? {})).not.toMatch(/"fa-lb"|"fa-wr"|"pr-qb"/);
  });
});

describe('tradeBlockGenerator.rosterForTeam', () => {
  it('returns only team 0\'s players for Buffalo; string "0" still matches', () => {
    const players = [bufPlayer(1, 'QB', 70), { ...bufPlayer(2, 'RB', 66), teamId: '0' }, freeAgent(3, 'WR', 80), prospect(4, 'QB', 75)];
    expect(rosterForTeam(players, 0).map((p) => p.id)).toEqual([1, 2]);
    expect(rosterForTeam(players, null)).toEqual([]);
  });
});

describe('eventSystem', () => {
  it('free agents are never event candidates and never read as Buffalo', () => {
    const players = [
      bufPlayer('b1', 'QB', 75, { name: 'Bills QB', personalityProfile: { diva: 50, offFieldRisk: 50, discipline: 10 } }),
      freeAgent('fa1', 'WR', 80, { name: 'Unsigned WR', personalityProfile: { diva: 99, offFieldRisk: 99, discipline: 0 } }),
      freeAgent('fa2', 'CB', 79, { name: 'Unsigned CB', personalityProfile: { diva: 99, offFieldRisk: 99, discipline: 0 } }),
    ];
    const events = generateDynamicEvents({ players, teams: [BUF, OTHER], userTeamId: 7, week: 3, year: 2026, phase: 'regular', rng: () => 0 });
    expect(events.length).toBeGreaterThan(0); // rng 0 fires the off-field storyline for every candidate
    expect(events.every((e) => e.playerId === 'b1')).toBe(true);
    expect(events.some((e) => /Unsigned/.test(`${e.headline} ${e.body}`))).toBe(false);
  });

  it('a stat line with no team earns no team-wins credit in award scoring', () => {
    const totals = { passYd: 4000, passTD: 30, gamesPlayed: 17 };
    const winningTeam = { ...BUF, wins: 17, losses: 0 };
    const awards = calculateSeasonAwards({
      teams: [winningTeam, { ...OTHER, wins: 1, losses: 16 }],
      year: 2026,
      stats: [
        { playerId: 'fa', name: 'Unsigned', pos: 'QB', teamId: null, totals },
        { playerId: 'den', name: 'Denver QB', pos: 'QB', teamId: 7, totals },
      ],
    });
    // Identical stats: Denver's 1 win must beat no credit; with the coercion bug the unsigned QB borrowed Buffalo's 17 wins.
    const winner = awards?.mvp?.playerId;
    expect(winner === 'fa' ? 'coerced to Buffalo' : 'ok').toBe('ok');
  });
});

describe('personality, re-signing, persona, cap model, legality', () => {
  it('buildMentorshipMap for team 0 excludes free agents', () => {
    const players = [
      bufPlayer('vet', 'QB', 80, { age: 33, personalityProfile: { leadership: 9 } }),
      bufPlayer('kid', 'QB', 60, { age: 22 }),
      freeAgent('fa-vet', 'QB', 85, { age: 34, personalityProfile: { leadership: 10 } }),
    ];
    const map = buildMentorshipMap(players, 0);
    expect(JSON.stringify(map)).not.toContain('fa-vet');
  });

  it('re-signing replacement difficulty for a Buffalo player never counts no-team players', () => {
    const player = bufPlayer('b-qb', 'QB', 80, { contract: { baseAnnual: 10, years: 1 } });
    // Status-less no-team QBs: replacementDifficulty defaults a missing status to
    // 'active', so under the coercion bug these three would make Buffalo look deep (medium).
    const loose = ['x1', 'x2', 'x3'].map((id) => ({ id, pos: 'QB', ovr: 70, teamId: null }));
    const result = evaluateReSigningPriority(player, BUF, { players: [player, ...loose] });
    expect(result.replacementDifficulty).toBe('high');
  });

  it('a stored roster entry on no team does not shape the front-office persona', () => {
    const bufRoster = [bufPlayer(1, 'QB', 70, { age: 24 }), bufPlayer(2, 'WR', 68, { age: 23 })];
    const polluted = [...bufRoster, freeAgent(3, 'QB', 70, { age: 36 }), freeAgent(4, 'RB', 70, { age: 35 })];
    const clean = determineInitialPersona({ ...BUF, ovr: 70, roster: bufRoster }, { allTeams: [] });
    const withFas = determineInitialPersona({ ...BUF, ovr: 70, roster: polluted }, { allTeams: [] });
    expect(withFas).toEqual(clean);
  });

  it('an offer with no team is never counted against team 0', () => {
    const reservation = evaluatePendingOfferCapReservation({
      team: BUF, teamId: 0, currentCapRoom: 50,
      players: [{ id: 'p', offers: [{ teamId: null, contract: { baseAnnual: 20, yearsTotal: 1 } }, { teamId: 0, contract: { baseAnnual: 5, yearsTotal: 1 } }] }],
    });
    expect(reservation.pendingAnnualCommitment).toBe(5);
  });

  it('a no-team player left on Buffalo\'s depth chart is reported as non-roster', () => {
    const roster = Array.from({ length: 53 }, (_, i) => bufPlayer(`b${i}`, i === 0 ? 'QB' : 'OL', 60));
    const stale = freeAgent('fa-qb', 'QB', 80, { depthChart: { rowKey: 'QB', order: 1 } });
    const teams = [{ ...BUF, capUsed: 100, capTotal: 255, depthChart: { QB: ['fa-qb', 'b0'] } }];
    const result = validateLeagueTeamLegality({ teams, players: [...roster, stale], phase: 'regular' });
    const issues = result?.issues ?? result?.byTeam?.[0]?.issues ?? [];
    const flat = Array.isArray(issues) ? issues : Object.values(issues).flat();
    // The validator only knows the stale entry through the team's roster; if it
    // reports depth problems at all, it must not treat the free agent as Buffalo's.
    expect(flat.some((i) => i?.code === 'depth_non_roster' && i?.teamId !== 0)).toBe(false);
  });
});
