export function toFiniteNumber(value, fallback = null) {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Strict numeric read for canonical data: null, undefined, '' and booleans are
 * MISSING (null), not 0. A real 0 is preserved.
 */
export function toCanonicalNumber(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

export function safeRound(value, digits = 0, fallback = 0) {
  const n = toFiniteNumber(value, null);
  if (n == null) return fallback;
  const factor = 10 ** Math.max(0, digits);
  return Math.round(n * factor) / factor;
}

export function clampPercent(value, fallback = null) {
  const n = toFiniteNumber(value, fallback);
  if (n == null) return fallback;
  return Math.max(0, Math.min(100, n));
}

export function formatMoneyM(value, fallbackText = "—", { digits = 1, signed = false } = {}) {
  // Missing money renders the fallback ("—"), never "$0.0M".
  const n = toCanonicalNumber(value);
  if (n == null) return fallbackText;
  const abs = Math.abs(n).toFixed(digits);
  if (signed) {
    if (n < 0) return `-$${abs}M`;
    if (n > 0) return `+$${abs}M`;
  }
  return `$${n.toFixed(digits)}M`;
}

export function formatPercent(value, fallbackText = "—", { digits = 0, clamp = true } = {}) {
  const n = toCanonicalNumber(value);
  if (n == null) return fallbackText;
  const pct = clamp ? clampPercent(n, 0) : n;
  return `${pct.toFixed(digits)}%`;
}

/**
 * Baseline team cap snapshot for every UI screen (Header pill, Franchise
 * Summary, Salary Cap, Contracts / Re-sign, Free Agency, Trades, GM Advisor).
 *
 * The worker is the only source of cap math. buildViewState exposes the
 * values recalculateTeamCap (src/worker/worker.js) writes on each team:
 *   - capTotal: the team's cap ceiling (league economy cap, HARD_CAP default)
 *   - capUsed:  player current-year cap hits + deadCap (the NFL player cap;
 *               staff salaries are an operating expense and never included),
 *               i.e. dead money is ALREADY included in capUsed
 *   - capRoom:  capTotal - capUsed, computed by the worker
 *   - deadCap:  the current-year dead money portion of capUsed
 *
 * These are read verbatim: no league-ceiling fallback (the old $200M/$255M),
 * no recomputation from rosters, and no cap room derived from a partial
 * snapshot. A missing field stays `null` (render "—") and `isAvailable` is
 * false until all three of capTotal / capUsed / capRoom are present, so a
 * legitimate 0 is never confused with unhydrated data.
 *
 * `activeCap` is the non-dead part of capUsed (capUsed - deadCap); it is a
 * split of capUsed, never an addition to it.
 */
export function deriveTeamCapSnapshot(team) {
  const capTotal = toCanonicalNumber(team?.capTotal);
  const capUsed = toCanonicalNumber(team?.capUsed);
  // `capSpace` is the legacy name of the same worker value, not a derivation.
  const capRoom = toCanonicalNumber(team?.capRoom) ?? toCanonicalNumber(team?.capSpace);
  const rawDeadCap = toCanonicalNumber(team?.deadCap);
  const deadCap = rawDeadCap == null ? null : Math.max(0, rawDeadCap);
  const activeCap = capUsed != null && deadCap != null
    ? Math.round(Math.max(0, capUsed - deadCap) * 100) / 100
    : null;
  const usedPct = capTotal != null && capTotal > 0 && capUsed != null
    ? clampPercent((capUsed / capTotal) * 100, null)
    : null;

  return {
    isAvailable: capTotal != null && capUsed != null && capRoom != null,
    capTotal,
    capUsed,
    capRoom,
    deadCap,
    activeCap,
    usedPct,
  };
}
