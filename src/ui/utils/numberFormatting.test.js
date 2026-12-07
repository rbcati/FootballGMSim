import { describe, expect, it } from 'vitest';
import { deriveTeamCapSnapshot, formatMoneyM, toCanonicalNumber } from './numberFormatting.js';

/**
 * Canonical cap fields come from the worker's buildViewState team slice,
 * written by recalculateTeamCap (src/worker/worker.js):
 *   capTotal = team.capTotal ?? league economy cap
 *   capUsed  = player cap hits + staff payroll + deadCap   (dead money INCLUDED)
 *   capRoom  = capTotal - capUsed                          (computed by the worker)
 * The UI snapshot reads these verbatim and never re-derives or falls back to a
 * fabricated league ceiling.
 */
const CANONICAL_TEAM = { capTotal: 301.2, capUsed: 262.45, capRoom: 38.75, deadCap: 6.5 };

describe('deriveTeamCapSnapshot — canonical worker fields', () => {
  it('produces the exact snapshot from canonical fields', () => {
    expect(deriveTeamCapSnapshot(CANONICAL_TEAM)).toEqual({
      isAvailable: true,
      capTotal: 301.2,
      capUsed: 262.45,
      capRoom: 38.75,
      deadCap: 6.5,
      activeCap: 255.95,
      usedPct: (262.45 / 301.2) * 100,
    });
  });

  it('does not double-count dead money (capUsed already includes it)', () => {
    const snap = deriveTeamCapSnapshot(CANONICAL_TEAM);
    // capRoom is the worker value, not capTotal - capUsed - deadCap.
    expect(snap.capRoom).toBe(38.75);
    expect(snap.capUsed).toBe(262.45);
    expect(snap.capUsed + snap.capRoom).toBeCloseTo(snap.capTotal, 6);
    // Active (non-dead) cap is the dead-money split OF capUsed.
    expect(snap.activeCap + snap.deadCap).toBeCloseTo(snap.capUsed, 6);
  });

  it('uses the worker capRoom verbatim even when it is over the cap', () => {
    const snap = deriveTeamCapSnapshot({ capTotal: 301.2, capUsed: 310.2, capRoom: -9, deadCap: 0 });
    expect(snap.isAvailable).toBe(true);
    expect(snap.capRoom).toBe(-9);
  });
});

describe('deriveTeamCapSnapshot — unavailable vs zero', () => {
  it.each([
    ['null team', null],
    ['undefined team', undefined],
    ['empty team', {}],
    ['null canonical fields', { capTotal: null, capUsed: null, capRoom: null, deadCap: null }],
  ])('%s → explicit unavailable state, never $255M or $0', (_label, team) => {
    expect(deriveTeamCapSnapshot(team)).toEqual({
      isAvailable: false,
      capTotal: null,
      capUsed: null,
      capRoom: null,
      deadCap: null,
      activeCap: null,
      usedPct: null,
    });
  });

  it('keeps a legitimate 0 distinguishable from missing data', () => {
    const snap = deriveTeamCapSnapshot({ capTotal: 301.2, capUsed: 301.2, capRoom: 0, deadCap: 0 });
    expect(snap.isAvailable).toBe(true);
    expect(snap.capRoom).toBe(0);
    expect(snap.deadCap).toBe(0);
    expect(formatMoneyM(snap.capRoom)).toBe('$0.0M');

    const missing = deriveTeamCapSnapshot({ capTotal: 301.2, capUsed: 301.2, capRoom: null, deadCap: 0 });
    expect(missing.capRoom).toBeNull();
    expect(formatMoneyM(missing.capRoom)).toBe('—');
  });

  it('does not fabricate cap room from a partial (unhydrated) snapshot', () => {
    const partial = deriveTeamCapSnapshot({ capTotal: 301.2, capUsed: 250 });
    expect(partial.isAvailable).toBe(false);
    expect(partial.capRoom).toBeNull();
    expect(partial.capTotal).toBe(301.2);
    expect(partial.capUsed).toBe(250);
  });

  it('does not fabricate cap used or the league ceiling from capRoom alone', () => {
    const partial = deriveTeamCapSnapshot({ capRoom: 24.2, deadCap: 5 });
    expect(partial.isAvailable).toBe(false);
    expect(partial.capRoom).toBe(24.2);
    expect(partial.capTotal).toBeNull();
    expect(partial.capUsed).toBeNull();
    expect(partial.activeCap).toBeNull();
    expect(partial.usedPct).toBeNull();
  });

  it('ignores the removed fallbackCapTotal option (no silent $255M ceiling)', () => {
    const snap = deriveTeamCapSnapshot({}, { fallbackCapTotal: 255 });
    expect(snap.capTotal).toBeNull();
    expect(snap.isAvailable).toBe(false);
  });
});

describe('cap formatting helpers', () => {
  it('formatMoneyM renders "—" for null/undefined/empty and never "$0.0M"', () => {
    expect(formatMoneyM(null)).toBe('—');
    expect(formatMoneyM(undefined)).toBe('—');
    expect(formatMoneyM('')).toBe('—');
    expect(formatMoneyM(0)).toBe('$0.0M');
    expect(formatMoneyM(38.75)).toBe('$38.8M');
  });

  it('toCanonicalNumber keeps 0 but rejects null-ish values', () => {
    expect(toCanonicalNumber(0)).toBe(0);
    expect(toCanonicalNumber('12.5')).toBe(12.5);
    expect(toCanonicalNumber(null)).toBeNull();
    expect(toCanonicalNumber(undefined)).toBeNull();
    expect(toCanonicalNumber('')).toBeNull();
    expect(toCanonicalNumber(false)).toBeNull();
    expect(toCanonicalNumber(Number.NaN)).toBeNull();
  });
});
