/**
 * capPrecision.js — the two cap-accounting precisions, kept in one place.
 *
 * Veteran (unscheduled) contracts have always been charged at $0.01M: each
 * contract's cap hit is rounded to the cent-of-a-million, and team totals
 * (player hits + staff payroll + dead money) are rounded the same way. That
 * pipeline is left exactly as it was, so a veteran-only team's capUsed and
 * capRoom stay bit-for-bit identical.
 *
 * Scheduled rookie-scale contracts are priced in whole dollars. Their cap hits
 * (and the projected rookie cap reserve) are carried at 1e-6 $M — one dollar —
 * and are added on top of the already-rounded veteran total. Every team uses
 * the same formula whether or not it has a rookie, so signing a rookie raises
 * capUsed by exactly that rookie's cap hit and the veteran portion never
 * shifts.
 */

/** Round to $0.01M (the existing veteran precision). */
export function round2(value) {
  const num = Number(value);
  return Number.isFinite(num) ? Math.round(num * 100) / 100 : 0;
}

/** Round to one dollar, expressed in $M (1e-6 precision). */
export function roundToDollarM(value) {
  const num = Number(value);
  return Number.isFinite(num) ? Math.round(num * 1e6) / 1e6 : 0;
}

/** Whole dollars → engine $M units, without truncation. */
export function dollarsToM(dollars) {
  return Math.round(Number(dollars) || 0) / 1e6;
}

/** Engine $M units → whole dollars. */
export function mToDollars(millions) {
  return Math.round((Number(millions) || 0) * 1e6);
}

/**
 * Combine a total computed on the legacy $0.01M pipeline with amounts that are
 * carried at whole-dollar precision. `legacyRounded` must already be rounded by
 * the legacy rule; the exact part is added on top.
 */
export function combineCapAmounts(legacyRounded, exactAmount = 0) {
  return roundToDollarM(Number(legacyRounded || 0) + Number(exactAmount || 0));
}
