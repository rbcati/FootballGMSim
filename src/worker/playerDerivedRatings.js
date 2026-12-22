const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

const POSITION_ATTRIBUTE_WEIGHTS = {
  QB: [
    ['throwAccuracyShort', 0.24],
    ['throwAccuracyDeep', 0.22],
    ['throwPower', 0.2],
    ['decisionMaking', 0.2],
    ['pocketPresence', 0.14],
  ],
  RB: [
    ['decisionMaking', 0.28],
    ['separation', 0.2],
    ['catchInTraffic', 0.2],
    ['ballTracking', 0.16],
    ['passBlockStrength', 0.16],
  ],
  FB: [
    ['passBlockStrength', 0.28],
    ['passBlockFootwork', 0.24],
    ['decisionMaking', 0.2],
    ['catchInTraffic', 0.14],
    ['separation', 0.14],
  ],
  WR: [
    ['release', 0.22],
    ['routeRunning', 0.24],
    ['separation', 0.24],
    ['catchInTraffic', 0.15],
    ['ballTracking', 0.15],
  ],
  TE: [
    ['routeRunning', 0.18],
    ['catchInTraffic', 0.22],
    ['ballTracking', 0.16],
    ['passBlockFootwork', 0.18],
    ['passBlockStrength', 0.26],
  ],
  OL: [
    ['passBlockFootwork', 0.48],
    ['passBlockStrength', 0.37],
    ['decisionMaking', 0.15],
  ],
  C: [
    ['passBlockFootwork', 0.48],
    ['passBlockStrength', 0.37],
    ['decisionMaking', 0.15],
  ],
  G: [
    ['passBlockFootwork', 0.48],
    ['passBlockStrength', 0.37],
    ['decisionMaking', 0.15],
  ],
  T: [
    ['passBlockFootwork', 0.48],
    ['passBlockStrength', 0.37],
    ['decisionMaking', 0.15],
  ],
  DL: [
    ['passRush', 0.45],
    ['passBlockStrength', 0.2],
    ['decisionMaking', 0.2],
    ['pressCoverage', 0.15],
  ],
  // DE: edge defender — pass rush, block shedding (strength), motor (pursuit).
  DE: [
    ['passRush', 0.40],
    ['passBlockStrength', 0.28],
    ['decisionMaking', 0.20],
    ['pressCoverage', 0.12],
  ],
  // DT: interior run stopper — block shedding/strength/tackle anchor with some push.
  DT: [
    ['passBlockStrength', 0.40],
    ['passRush', 0.30],
    ['decisionMaking', 0.20],
    ['pressCoverage', 0.10],
  ],
  // NT: nose tackle — heavy strength/run-stop/tackle anchor, low speed/pass rush.
  NT: [
    ['passBlockStrength', 0.55],
    ['decisionMaking', 0.25],
    ['passRush', 0.12],
    ['pressCoverage', 0.08],
  ],
  // EDGE: speed rusher — pass rush, burst/motor, moderate run stop.
  EDGE: [
    ['passRush', 0.50],
    ['decisionMaking', 0.22],
    ['passBlockStrength', 0.16],
    ['pressCoverage', 0.12],
  ],
  LB: [
    ['passRush', 0.27],
    ['zoneCoverage', 0.24],
    ['pressCoverage', 0.2],
    ['decisionMaking', 0.29],
  ],
  MLB: [
    ['passRush', 0.27],
    ['zoneCoverage', 0.24],
    ['pressCoverage', 0.2],
    ['decisionMaking', 0.29],
  ],
  OLB: [
    ['passRush', 0.27],
    ['zoneCoverage', 0.24],
    ['pressCoverage', 0.2],
    ['decisionMaking', 0.29],
  ],
  CB: [
    ['pressCoverage', 0.34],
    ['zoneCoverage', 0.32],
    ['ballTracking', 0.18],
    ['release', 0.16],
  ],
  S: [
    ['zoneCoverage', 0.32],
    ['pressCoverage', 0.26],
    ['ballTracking', 0.2],
    ['decisionMaking', 0.22],
  ],
  FS: [
    ['zoneCoverage', 0.32],
    ['pressCoverage', 0.26],
    ['ballTracking', 0.2],
    ['decisionMaking', 0.22],
  ],
  SS: [
    ['zoneCoverage', 0.32],
    ['pressCoverage', 0.26],
    ['ballTracking', 0.2],
    ['decisionMaking', 0.22],
  ],
};

function numeric(value, fallback = 50) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizePosition(pos) {
  const value = String(pos ?? '').toUpperCase();
  if (['LT', 'RT', 'LG', 'RG', 'OT', 'OG'].includes(value)) return 'T';
  if (['HB'].includes(value)) return 'RB';
  if (['DB'].includes(value)) return 'CB';
  if (['ILB'].includes(value)) return 'LB';
  return value;
}

function fallbackOverall(attributesV2) {
  const values = Object.values(attributesV2 ?? {})
    .map((value) => numeric(value, NaN))
    .filter((value) => Number.isFinite(value));
  if (!values.length) return 50;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * Overall from attributesV2 on the position weights alone, without the
 * player's conversion calibration. Used to measure that calibration.
 */
export function calculateRawOverallFromAttributesV2(player, attributesV2 = player?.attributesV2) {
  if (!attributesV2 || typeof attributesV2 !== 'object') return null;
  const position = normalizePosition(player?.pos);
  const weights = POSITION_ATTRIBUTE_WEIGHTS[position] ?? [];

  if (!weights.length) {
    return clamp(Math.round(fallbackOverall(attributesV2)), 25, 99);
  }

  const weighted = weights.reduce((sum, [key, weight]) => sum + (numeric(attributesV2[key], 50) * weight), 0);
  return clamp(Math.round(weighted), 25, 99);
}

/**
 * The player's stored conversion calibration (PR J1). Players converted
 * before it existed, or never converted, have none: 0.
 */
export function getV2OvrOffset(player) {
  const offset = Number(player?.v2OvrOffset);
  return Number.isFinite(offset) ? Math.round(offset) : 0;
}

/**
 * One-time calibration taken when a player's attributesV2 are first created:
 * the gap between the overall he showed before conversion and the raw
 * attributesV2 overall of his new attributes. The migrator's fixed per-key
 * offsets otherwise shift the displayed overall by up to about ±7 depending on
 * position (OL/DL up, WR down) the first time attributesV2 drive it. The
 * attributes themselves are never changed, so the game sim reads the same
 * values it always did.
 */
export function computeV2OvrOffset(player, attributesV2 = player?.attributesV2) {
  const before = Number(player?.ovr);
  const raw = calculateRawOverallFromAttributesV2(player, attributesV2);
  if (!Number.isFinite(before) || !Number.isFinite(raw)) return 0;
  return Math.round(before) - raw;
}

/**
 * Displayed overall from attributesV2: the raw position-weighted overall plus
 * the player's conversion calibration (0 when he has none).
 */
export function calculateOverallFromAttributesV2(player, attributesV2 = player?.attributesV2) {
  const raw = calculateRawOverallFromAttributesV2(player, attributesV2);
  if (!Number.isFinite(raw)) return raw;
  return clamp(raw + getV2OvrOffset(player), 25, 99);
}

export function derivePlayerVisibleRatingsPatch(player, attributesV2 = player?.attributesV2) {
  const nextOverall = calculateOverallFromAttributesV2(player, attributesV2);
  if (!Number.isFinite(nextOverall)) return null;
  const ratings = {
    ...(player?.ratings ?? {}),
    overall: nextOverall,
    ovr: nextOverall,
  };
  return {
    ovr: nextOverall,
    ratings,
  };
}
