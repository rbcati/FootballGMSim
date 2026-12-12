/**
 * Draft year display unification (PR C).
 *
 * Stored draft seasons (pick.season / pick.year, player.draftYear) stay on the
 * meta.year clock: the season-Y draft runs inside league year Y. Every label
 * shows the draft year, stored + 1, through one helper. getDraftLeagueYear
 * (meta.year + 1) is already shifted and is never passed through it again.
 */
import { describe, expect, it } from 'vitest';
import {
  formatDraftYear,
  getPickDraftYear,
  getDraftLeagueYear,
} from '../../src/core/contracts/leagueYear.js';
import { getPickLabel } from '../../src/core/trades/draftPickIntegrity.js';
import { buildTradeAssetDisplay } from '../../src/ui/utils/tradeAssetDisplay.js';
import { formatPickLabel } from '../../src/ui/utils/tradeOfferPresentation.js';
import { buildTradeFinderAnalysis } from '../../src/core/trades/tradeFinderAnalysis.js';
import { logDraftOutcome } from '../../src/ui/utils/franchiseChronicle.js';
import { buildPlayerCareerTimeline } from '../../src/ui/utils/playerCareerTimeline.js';

describe('formatDraftYear / getPickDraftYear', () => {
  it('maps a stored season to the draft year (stored + 1)', () => {
    expect(formatDraftYear(2025)).toBe(2026);
    expect(formatDraftYear('2030')).toBe(2031);
    expect(getPickDraftYear({ season: 2027, round: 1 })).toBe(2028);
    expect(getPickDraftYear(2027)).toBe(2028);
  });

  it('falls back to the legacy `year` field and prefers `season`', () => {
    expect(getPickDraftYear({ year: 2026 })).toBe(2027);
    expect(getPickDraftYear({ season: 2029, year: 2001 })).toBe(2030);
  });

  it('returns null for missing or invalid input (no Number(null) → 1)', () => {
    for (const bad of [null, undefined, '', 'Future', NaN, Infinity, true, {}, { season: null }, { year: 'x' }]) {
      expect(getPickDraftYear(bad)).toBeNull();
    }
    expect(formatDraftYear(null)).toBeNull();
    expect(formatDraftYear(undefined)).toBeNull();
  });

  it('never mutates the pick', () => {
    const pick = Object.freeze({ id: 'p', season: 2026, round: 2, originalOwner: 1, currentOwner: 1 });
    expect(getPickDraftYear(pick)).toBe(2027);
    expect(pick.season).toBe(2026);
  });

  it('a current-draft pick displays getDraftLeagueYear(meta); no double shift', () => {
    const meta = { year: 2026, phase: 'draft' };
    const currentPick = { season: meta.year, round: 1 };
    expect(getPickDraftYear(currentPick)).toBe(getDraftLeagueYear(meta));
    expect(getDraftLeagueYear(meta)).toBe(2027);
    // getDraftLeagueYear is already the display year; formatting it again would be 2028.
    expect(formatDraftYear(getDraftLeagueYear(meta))).toBe(2028);
    expect(formatDraftYear(getDraftLeagueYear(meta))).not.toBe(getPickDraftYear(currentPick));
  });
});

describe('pick label builders show the draft year', () => {
  const pick = { id: 'x', season: 2026, round: 1, originalOwner: 4, currentOwner: 9 };
  const teamsById = new Map([[4, { id: 4, abbr: 'PIT' }], [9, { id: 9, abbr: 'DAL' }]]);

  it('getPickLabel', () => {
    expect(getPickLabel(pick, teamsById)).toBe('2027 1st Round via PIT');
    expect(getPickLabel({ round: 3 })).toBe('3rd Round');
  });

  it('buildTradeAssetDisplay (Trade Center chips/options)', () => {
    expect(buildTradeAssetDisplay(pick, { type: 'pick' }).title).toBe('2027 Round 1');
    expect(buildTradeAssetDisplay({ round: 2 }, { type: 'pick' }).title).toBe('Future Round 2');
  });

  it('formatPickLabel (pending offer cards)', () => {
    expect(formatPickLabel(pick, teamsById)).toBe('2027 1st via PIT');
    expect(formatPickLabel({ ...pick, currentOwner: 4 }, teamsById)).toBe('2027 1st (PIT)');
  });

  it('Trade Finder pick chips: label shifted, numeric year kept for valuation', () => {
    const analysis = buildTradeFinderAnalysis({
      userTeam: { id: 0, abbr: 'AAA', picks: [{ id: 'f', season: 2027, round: 1, originalOwner: 0, currentOwner: 0, tradable: true }] },
      league: { year: 2026 },
      teams: [],
    });
    expect(analysis.userPickChips).toHaveLength(1);
    expect(analysis.userPickChips[0]).toMatchObject({ pickId: 'f', label: '2028 Round 1', year: 2027, round: 1 });
  });

  it('Franchise Chronicle draft labels', () => {
    const entry = logDraftOutcome({ year: 2026, week: 1, franchiseChronicle: [] }, { playerName: 'A', round: 2, pickNumber: 40 });
    expect(entry.meta.pickLabel).toBe('2027 Round 2 Pick 40');
  });

  it('career timeline draft summary uses player.draftYear on the meta.year clock', () => {
    const model = buildPlayerCareerTimeline({
      player: { id: 1, name: 'R', draftYear: 2026, draftRound: 1, draftPick: 3, draftTeamId: 1 },
      league: { year: 2028, teams: [{ id: 1, abbr: 'AAA', name: 'Alphas' }] },
    });
    expect(model.acquisition.summary).toMatch(/Drafted 2027 Round 1 Pick 3/);
  });
});
