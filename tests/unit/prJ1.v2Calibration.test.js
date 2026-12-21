/**
 * PR J1 (Option 1b) — one-time attributesV2 conversion calibration.
 *
 * The migrator gives each of the 15 attributesV2 keys a fixed offset; the
 * position weights then turned a legacy overall into a different V2 overall
 * (OL/DL up to about +7, WR down to about -7) the first time attributesV2
 * drove the displayed overall. The calibration stores that gap once, at
 * conversion, and adds it back when the overall is displayed. The attributes
 * themselves (what the game sim reads) are never changed.
 */
import { describe, expect, it } from 'vitest';
import { ensureAttributesV2, mapOverallToAttributesV2 } from '../../src/core/migration/attributeMigrator.ts';
import {
  calculateOverallFromAttributesV2,
  calculateRawOverallFromAttributesV2,
  computeV2OvrOffset,
  derivePlayerVisibleRatingsPatch,
  getV2OvrOffset,
} from '../../src/worker/playerDerivedRatings.js';

const POSITIONS = [
  'QB', 'RB', 'FB', 'WR', 'TE', 'OL', 'C', 'G', 'T', 'LT', 'RG',
  'DL', 'DE', 'DT', 'NT', 'EDGE', 'LB', 'MLB', 'OLB', 'CB', 'S', 'FS', 'SS', 'K', 'P',
];

function convert(pos, ovr) {
  const player = { id: `cal-${pos}-${ovr}`, name: `Cal ${pos} ${ovr}`, pos, ovr };
  const { attributesV2 } = ensureAttributesV2(player);
  return { player, attributesV2 };
}

describe('PR J1 conversion calibration', () => {
  it('calibrated V2 overall equals the pre-conversion overall for every position and OVR 40-99', () => {
    let rawJumps = 0;
    for (const pos of POSITIONS) {
      for (let ovr = 40; ovr <= 99; ovr += 1) {
        const { player, attributesV2 } = convert(pos, ovr);
        const offset = computeV2OvrOffset(player, attributesV2);
        const calibrated = calculateOverallFromAttributesV2({ ...player, v2OvrOffset: offset }, attributesV2);
        expect(Math.abs(calibrated - ovr), `${pos} ${ovr}`).toBeLessThanOrEqual(1);
        if (calculateRawOverallFromAttributesV2(player, attributesV2) !== ovr) rawJumps += 1;
      }
    }
    // The raw formula really does jump for most conversions (the bug fixed here).
    expect(rawJumps).toBeGreaterThan(POSITIONS.length * 30);
  });

  it('measures the positional jump the migrator offsets create (OL/DL up, WR down)', () => {
    const meanOffset = (pos) => {
      let sum = 0;
      for (let ovr = 50; ovr <= 90; ovr += 1) {
        const { player, attributesV2 } = convert(pos, ovr);
        sum += computeV2OvrOffset(player, attributesV2);
      }
      return sum / 41;
    };
    expect(meanOffset('OL')).toBeLessThan(-3);
    expect(meanOffset('DL')).toBeLessThan(-3);
    expect(meanOffset('WR')).toBeGreaterThan(3);
  });

  it('leaves attributesV2 values untouched (migrator output is what the sim reads)', () => {
    for (const pos of POSITIONS) {
      for (const ovr of [40, 63, 77, 88, 99]) {
        const { player, attributesV2 } = convert(pos, ovr);
        const before = JSON.stringify(attributesV2);
        const offset = computeV2OvrOffset(player, attributesV2);
        calculateOverallFromAttributesV2({ ...player, v2OvrOffset: offset }, attributesV2);
        derivePlayerVisibleRatingsPatch({ ...player, attributesV2, v2OvrOffset: offset }, attributesV2);
        expect(JSON.stringify(attributesV2)).toBe(before);
        expect(attributesV2).toEqual(mapOverallToAttributesV2(ovr, 5.5, `${player.id}:${player.name}`));
      }
    }
  });

  it('defaults to 0 for legacy players with no stored offset', () => {
    const { player, attributesV2 } = convert('OL', 80);
    for (const legacy of [player, { ...player, v2OvrOffset: undefined }, { ...player, v2OvrOffset: null }, { ...player, v2OvrOffset: 'x' }]) {
      expect(getV2OvrOffset(legacy)).toBe(0);
      expect(calculateOverallFromAttributesV2(legacy, attributesV2)).toBe(calculateRawOverallFromAttributesV2(legacy, attributesV2));
    }
    // A non-finite pre-conversion overall also yields 0, never NaN.
    expect(computeV2OvrOffset({ pos: 'OL', ovr: undefined }, attributesV2)).toBe(0);
  });

  it('keeps displayed values clamped to 25-99', () => {
    const { player, attributesV2 } = convert('WR', 95);
    expect(calculateOverallFromAttributesV2({ ...player, v2OvrOffset: 40 }, attributesV2)).toBe(99);
    expect(calculateOverallFromAttributesV2({ ...player, v2OvrOffset: -200 }, attributesV2)).toBe(25);
  });

  it('progressionDelta excludes the conversion jump: a converted player with no development moves 0', () => {
    for (const pos of POSITIONS) {
      for (let ovr = 40; ovr <= 99; ovr += 3) {
        const { player, attributesV2 } = convert(pos, ovr);
        const converted = { ...player, attributesV2, v2OvrOffset: computeV2OvrOffset(player, attributesV2) };
        // Displayed overall before = legacy ovr (never patched yet); first patch with unchanged attributes:
        const patch = derivePlayerVisibleRatingsPatch(converted, attributesV2);
        expect(patch.ovr - converted.ovr, `${pos} ${ovr}`).toBe(0);
        // On the one displayed formula (what the worker's offseason uses), before -> after is also 0.
        expect(calculateOverallFromAttributesV2(converted, attributesV2) - converted.ovr).toBe(0);
      }
    }
    // Without the calibration (legacy save) the same first patch would jump.
    const { player, attributesV2 } = convert('WR', 80);
    expect(derivePlayerVisibleRatingsPatch({ ...player, attributesV2 }, attributesV2).ovr).not.toBe(80);
  });

  it('a calibrated player still develops 1:1 with attribute growth', () => {
    const { player, attributesV2 } = convert('QB', 70);
    const converted = { ...player, attributesV2, v2OvrOffset: computeV2OvrOffset(player, attributesV2) };
    const grown = Object.fromEntries(Object.entries(attributesV2).map(([k, v]) => [k, Math.min(99, v + 3)]));
    const rawDelta = calculateRawOverallFromAttributesV2(converted, grown) - calculateRawOverallFromAttributesV2(converted, attributesV2);
    const shownDelta = calculateOverallFromAttributesV2(converted, grown) - calculateOverallFromAttributesV2(converted, attributesV2);
    expect(shownDelta).toBe(rawDelta);
    expect(shownDelta).toBe(3);
  });
});
