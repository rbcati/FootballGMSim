import { describe, expect, it } from 'vitest';
import * as labels from './displayLabels.js';

const CASES = [
  [labels.formatFeasibility, labels.FEASIBILITY_LABELS, {
    likely_reasonable: 'Likely acceptable', needs_more_value: 'Needs more value', long_shot: 'Long shot',
    cap_constrained: 'Big cap hit', overpay_risk: 'Overpay risk', unknown: 'Not rated',
  }],
  [labels.formatValueMatch, labels.VALUE_MATCH_LABELS, {
    favorable: 'You may overpay', fair: 'Fair value', expensive: 'Short on value', unrealistic: 'Far short on value',
  }],
  [labels.formatPackageType, labels.PACKAGE_TYPE_LABELS, {
    one_for_one: '1-for-1', player_plus_pick: 'Player + pick', two_players: 'Two players', cap_relief: 'Cap relief', pick_heavy: 'Multiple picks',
  }],
  [labels.formatRoleFit, labels.ROLE_FIT_LABELS, {
    starter_upgrade: 'Starter upgrade', depth_patch: 'Depth help', youth_upside: 'Youth upside',
  }],
  [labels.formatAdvice, labels.ADVICE_LABELS, { pursue: 'Pursue', consider: 'Consider', watch: 'Watch', avoid: 'Avoid' }],
  [labels.formatCapFit, labels.CAP_FIT_LABELS, {
    affordable: 'Affordable', tight: 'Tight fit', expensive: 'Over budget', unknown: 'Cost unknown',
  }],
  [labels.formatPhase, labels.PHASE_LABELS, {
    preseason: 'Preseason', regular: 'Regular Season', playoffs: 'Playoffs', offseason: 'Offseason', offseason_resign: 'Re-Signing',
    free_agency: 'Free Agency', draft_combine: 'Draft Combine', draft: 'Draft',
  }],
  [labels.formatDirection, labels.DIRECTION_LABELS, { contender: 'Contender', middling: 'Middling', rebuilding: 'Rebuilding' }],
  [labels.formatTradeFilter, labels.TRADE_FILTER_LABELS, { cap_relief: 'Cap relief', cap_safe: 'Cap safe', player_plus_pick: 'Player + pick' }],
];

describe('displayLabels', () => {
  it.each(CASES)('%o maps its tokens', (format, _map, expected) => {
    for (const [token, label] of Object.entries(expected)) expect(format(token)).toBe(label);
  });

  it('never renders an underscore for any known token', () => {
    for (const [format, map] of CASES) {
      for (const token of Object.keys(map)) expect(format(token)).not.toMatch(/_/);
    }
  });

  it('spells out unknown tokens and handles missing ones', () => {
    for (const [format] of CASES) {
      expect(format('brand_new_token')).toMatch(/^Brand new token$/i);
      expect(format('constructor')).toBe('Constructor');
      expect(format(null)).not.toMatch(/_|null|undefined/);
    }
    expect(labels.formatPhase(undefined, 'Loading')).toBe('Loading');
  });

  it('accepts the already-spaced phase the header context supplies', () => {
    expect(labels.formatPhase('offseason resign')).toBe('Re-Signing');
    expect(labels.formatPhase('free agency')).toBe('Free Agency');
  });

  it('only returns a cap year it actually knows', () => {
    expect(labels.capYear(2026)).toBe(2026);
    expect(labels.capYear('2026', 1)).toBe(2027);
    for (const missing of [null, undefined, '—', 0, NaN]) expect(labels.capYear(missing)).toBeNull();
  });
});
