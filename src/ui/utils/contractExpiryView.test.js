/**
 * The authoritative EXPIRING count is exactly the set of players the engine's
 * contract-expiry plan (core planContractExpiry, applied by
 * executeContractExpiry when the re-signing window closes) would release.
 */
import { describe, expect, it } from 'vitest';
import { planContractExpiry } from '../../core/contracts/contractExpiry.js';
import { deriveExpiringContracts, teamRosterPlayers } from './contractExpiryView.js';

const TEAM = 4;
const c = (years, extra = {}) => ({ baseAnnual: 5, signingBonus: 0, yearsTotal: Math.max(years, 1), years, yearsRemaining: years, ...extra });

// View-state roster entries: most omit teamId, as buildViewState rosters may.
const roster = () => [
  { id: 'a1', name: 'Expiring Starter', status: 'active', contract: c(1) },
  { id: 'a1', name: 'Expiring Starter', status: 'active', contract: c(1) }, // duplicate record
  { id: 'a2', name: 'No Status', contract: c(1) },
  { id: 'a3', name: 'Remaining Only', contract: { baseAnnual: 2, yearsRemaining: 1 } },
  { id: 'a4', name: 'Legacy Mirror', contract: { baseAnnual: 2 }, years: 1 }, // engine falls back to player.years
  { id: 'a5', name: 'Locked Up', contract: c(3) },
  { id: 'ir', name: 'On IR', status: 'injured_reserve', contract: c(1) },
  { id: 'ps', name: 'Practice Squad', status: 'practice_squad', contract: c(1) },
  { id: 'walk', name: 'Let Walk', contract: c(1), extensionDecision: 'let_walk' },
  { id: 'defer', name: 'Deferred', contract: c(1), extensionDecision: 'deferred' },
  { id: 'ext', name: 'Extended', contract: c(1), extensionDecision: 'extended' },
  { id: 'tag', name: 'Tagged', contract: c(1), extensionDecision: 'tagged' },
  { id: 'ftag', name: 'Franchise Tagged', contract: c(1), extensionDecision: 'franchise_tagged' },
  { id: 'rfa', name: 'RFA Tendered', contract: c(1), extensionDecision: 'rfa_tendered' },
  { id: 'none', name: 'No Contract' },
  { id: 'nolen', name: 'No Length', contract: { baseAnnual: 2 } },
  { id: 'stale', name: 'Traded Away', teamId: 9, contract: c(1) },
  { id: 'gone', name: 'Retired', status: 'retired', contract: c(1) },
  { id: 'fa', name: 'Released', status: 'free_agent', contract: c(1) },
];

const EXPECTED = ['a1', 'a2', 'a3', 'a4', 'ir', 'ps', 'walk', 'defer'];

describe('authoritative EXPIRING count (engine planContractExpiry)', () => {
  it('counts exactly the players the engine would release', () => {
    const team = { id: TEAM, roster: roster() };
    const result = deriveExpiringContracts(team);
    expect(result.isAvailable).toBe(true);
    expect(result.playerIds).toEqual(EXPECTED);
    expect(result.count).toBe(EXPECTED.length);

    // Cross-check against the engine plan run on the same engine-shaped records.
    const released = planContractExpiry(teamRosterPlayers(team)).releases
      .filter((r) => Number(r.teamId) === TEAM).map((r) => r.playerId);
    expect(released).toEqual(EXPECTED);
  });

  it('includes eligible injured-reserve and practice-squad players', () => {
    const { playerIds } = deriveExpiringContracts({ id: TEAM, roster: roster() });
    expect(playerIds).toEqual(expect.arrayContaining(['ir', 'ps']));
  });

  it('excludes extended, tagged, RFA-tendered and contract-less players', () => {
    const { playerIds } = deriveExpiringContracts({ id: TEAM, roster: roster() });
    for (const id of ['ext', 'tag', 'ftag', 'rfa', 'none', 'nolen', 'a5']) expect(playerIds).not.toContain(id);
  });

  it('counts a duplicated player once and ignores other teams\' stale records', () => {
    const { playerIds } = deriveExpiringContracts({ id: TEAM, roster: roster() });
    expect(playerIds.filter((id) => id === 'a1')).toHaveLength(1);
    expect(playerIds).not.toContain('stale');
  });

  it('matches team ids across number and string forms', () => {
    const team = { id: String(TEAM), roster: [{ id: 'x', teamId: TEAM, contract: c(1) }, { id: 'y', contract: c(1) }] };
    expect(deriveExpiringContracts(team)).toMatchObject({ isAvailable: true, count: 2 });
  });

  it('is unavailable only when the roster is not hydrated', () => {
    expect(deriveExpiringContracts({ id: TEAM })).toEqual({ isAvailable: false, count: null, playerIds: [] });
    expect(deriveExpiringContracts(null)).toEqual({ isAvailable: false, count: null, playerIds: [] });
    expect(deriveExpiringContracts({ id: TEAM, roster: [] })).toEqual({ isAvailable: true, count: 0, playerIds: [] });
  });

  it('does not mutate the roster', () => {
    const team = { id: TEAM, roster: roster() };
    const before = structuredClone(team);
    deriveExpiringContracts(team);
    expect(team).toEqual(before);
  });
});
