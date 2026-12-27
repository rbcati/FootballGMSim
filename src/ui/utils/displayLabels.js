/**
 * Display labels for internal tokens. Pure text mapping: nothing here feeds
 * back into trade, free-agency or cap logic.
 *
 * Unknown tokens are spelled out ("some_token" -> "Some token") so a raw
 * underscored string is never shown.
 */

export const FEASIBILITY_LABELS = Object.freeze({
  likely_reasonable: 'Likely acceptable',
  needs_more_value: 'Needs more value',
  long_shot: 'Long shot',
  cap_constrained: 'Big cap hit',
  overpay_risk: 'Overpay risk',
  unknown: 'Not rated',
});

/** `favorable` favors the other team: the user is sending more than they get back. */
export const VALUE_MATCH_LABELS = Object.freeze({
  favorable: 'You may overpay',
  fair: 'Fair value',
  expensive: 'Short on value',
  unrealistic: 'Far short on value',
});

export const PACKAGE_TYPE_LABELS = Object.freeze({
  one_for_one: '1-for-1',
  player_plus_pick: 'Player + pick',
  two_players: 'Two players',
  cap_relief: 'Cap relief',
  pick_heavy: 'Multiple picks',
});

export const ROLE_FIT_LABELS = Object.freeze({
  starter_upgrade: 'Starter upgrade',
  depth_patch: 'Depth help',
  youth_upside: 'Youth upside',
});

export const TRADE_FILTER_LABELS = Object.freeze({
  all: 'All',
  team_need: 'Team need',
  starter_upgrade: 'Starter upgrade',
  youth_upside: 'Youth upside',
  fair_value: 'Fair value',
  high_confidence: 'High confidence',
  needs_more_value: 'Needs more value',
  cap_safe: 'Cap safe',
  long_shot: 'Long shot',
  selected: 'Selected',
  cap_relief: 'Cap relief',
  avoid_risks: 'Avoid risks',
  player_plus_pick: 'Player + pick',
  pick_included: 'Pick included',
  multi_asset: 'Multi-asset',
  overpay_risk: 'Overpay risk',
  premium_pick: 'Premium pick',
});

export const ADVICE_LABELS = Object.freeze({
  pursue: 'Pursue',
  consider: 'Consider',
  watch: 'Watch',
  avoid: 'Avoid',
});

export const CAP_FIT_LABELS = Object.freeze({
  affordable: 'Affordable',
  tight: 'Tight fit',
  expensive: 'Over budget',
  unknown: 'Cost unknown',
});

export const DIRECTION_LABELS = Object.freeze({
  contender: 'Contender',
  middling: 'Middling',
  balanced: 'Balanced',
  retool: 'Retooling',
  rebuilding: 'Rebuilding',
  desperate: 'Desperate',
});

export const PHASE_LABELS = Object.freeze({
  preseason: 'Preseason',
  regular: 'Regular Season',
  playoffs: 'Playoffs',
  offseason: 'Offseason',
  offseason_resign: 'Re-Signing',
  free_agency: 'Free Agency',
  trades: 'Trades',
  draft_combine: 'Draft Combine',
  draft: 'Draft',
  post_draft: 'Post-Draft',
});

function tokenWords(token) {
  return String(token ?? '').trim().replace(/[_\s]+/g, ' ').trim();
}

function mapToken(labels, token, fallback) {
  const words = tokenWords(token);
  if (!words) return fallback;
  // Lookup accepts "offseason_resign" and the already-spaced "offseason resign".
  const key = words.toLowerCase().replaceAll(' ', '_');
  return Object.hasOwn(labels, key) ? labels[key] : words.charAt(0).toUpperCase() + words.slice(1);
}

export const formatFeasibility = (token) => mapToken(FEASIBILITY_LABELS, token, 'Not rated');
export const formatValueMatch = (token) => mapToken(VALUE_MATCH_LABELS, token, 'Not rated');
export const formatPackageType = (token) => mapToken(PACKAGE_TYPE_LABELS, token, '—');
export const formatRoleFit = (token) => mapToken(ROLE_FIT_LABELS, token, '—');
export const formatTradeFilter = (token) => mapToken(TRADE_FILTER_LABELS, token, '—');
export const formatAdvice = (token) => mapToken(ADVICE_LABELS, token, 'Not rated');
export const formatCapFit = (token) => mapToken(CAP_FIT_LABELS, token, 'Cost unknown');
export const formatDirection = (token) => mapToken(DIRECTION_LABELS, token, 'Balanced');

/** Phases are Title Case, unknown ones included. */
export function formatPhase(token, fallback = '—') {
  return mapToken(PHASE_LABELS, token, fallback).replace(/(^|\s)([a-z])/g, (_, gap, ch) => gap + ch.toUpperCase());
}

/** Season year for a cap label, or null when the league year is not known. */
export function capYear(year, offset = 0) {
  const n = Number(year);
  return Number.isInteger(n) && n > 0 ? n + offset : null;
}
