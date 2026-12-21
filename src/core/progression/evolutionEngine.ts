import type { AttributesV2 } from '../../types/player.ts';
import { Constants } from '../constants.js';

export interface EvolutionPlayer {
  id: string | number;
  name?: string;
  pos?: string;
  age?: number;
  teamId?: number | string | null;
  attributesV2?: AttributesV2;
  attributeXp?: Partial<Record<keyof AttributesV2, number>>;
  growthHistory?: Array<Record<string, unknown>>;
  lastEvolutionWeek?: string | null;
  isSchemeFit?: boolean;
  potential?: number | null;
  v2OvrOffset?: number | null;
}

/**
 * Displayed (calibrated) overall a player would show with the given
 * attributes. Supplied by the worker; without it the potential ceiling is off.
 */
export type OverallForAttributes = (player: EvolutionPlayer, attributes: AttributesV2) => number | null | undefined;

export interface EvolutionGameResult {
  home?: number | string;
  away?: number | string;
  boxScore?: {
    home?: Record<string, { pos?: string; stats?: Record<string, number> }>;
    away?: Record<string, { pos?: string; stats?: Record<string, number> }>;
  };
  teamDriveStats?: {
    home?: Record<string, number>;
    away?: Record<string, number>;
  };
}

export interface TeamDevelopmentFocus {
  trainingFocus?: string;
  intensity?: 'light' | 'normal' | 'hard' | string;
  drillType?: 'technique' | 'conditioning' | 'teamwork' | 'film' | string;
  positionGroups?: string[];
  staffQuality?: number;
  medicalQuality?: number;
  facilityQuality?: number;
}

interface PlayerDevelopmentAccumulator {
  xp: Partial<Record<keyof AttributesV2, number>>;
  production: number;
}

export interface WeeklyEvolutionInput {
  players: EvolutionPlayer[];
  results: EvolutionGameResult[];
  week: number;
  seasonId: number;
  seed: number;
  teamFocusByTeamId?: Record<string, TeamDevelopmentFocus>;
  overallForAttributes?: OverallForAttributes;
}

export interface PlayerEvolutionUpdate {
  playerId: string;
  attributesV2: AttributesV2;
  attributeXp: Partial<Record<keyof AttributesV2, number>>;
  growthHistoryEntry: {
    seasonId: number;
    week: number;
    deltas: Partial<Record<keyof AttributesV2, number>>;
    totalDelta: number;
    notes: string[];
  };
  notableNote?: string;
}

export interface WeeklyEvolutionResult {
  updates: PlayerEvolutionUpdate[];
  developmentEvents: Array<{
    playerId: string;
    teamId: number | string | null;
    week: number;
    seasonId: number;
    note: string;
  }>;
  stamp: string;
  summary: {
    processedPlayers: number;
    totalPositiveDelta: number;
    totalNegativeDelta: number;
    netDelta: number;
  };
}

const ATTRIBUTE_KEYS: Array<keyof AttributesV2> = [
  'release', 'routeRunning', 'separation', 'catchInTraffic', 'ballTracking',
  'throwAccuracyShort', 'throwAccuracyDeep', 'throwPower', 'decisionMaking',
  'pocketPresence', 'passBlockFootwork', 'passBlockStrength', 'passRush',
  'pressCoverage', 'zoneCoverage',
];

const POSITION_GROUPS: Record<string, string[]> = {
  qb: ['QB'],
  rb: ['RB', 'FB'],
  wr: ['WR'],
  te: ['TE'],
  ol: ['OL', 'C', 'G', 'T'],
  dl: ['DL', 'DE', 'DT', 'NT', 'EDGE'],
  lb: ['LB', 'MLB', 'OLB'],
  db: ['CB', 'S', 'FS', 'SS'],
};

// Most an attribute may rise in one development season: the weekly
// (in-season) gains plus the offseason patch that closes that season share
// this budget. Without it a starting QB's production XP kept paying +2/+3 a
// week (10–16 points on one attribute in a season) and the offseason then
// added up to +5 more (99-OVR inflation).
export const SEASON_ATTRIBUTE_GAIN_CAP = 6;

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

function num(v: unknown) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

// Deterministic 32-bit FNV-1a hash. Player ids are base-36 strings (Utils.id()),
// so numeric coercion (Number(id)) collapses every id to 0; hashing the string
// keeps per-player / per-attribute noise distinct and seed-stable.
export function hashString32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function makeStamp(seasonId: number, week: number) {
  return `${seasonId}:${week}`;
}

function emptyXp(): Partial<Record<keyof AttributesV2, number>> {
  return ATTRIBUTE_KEYS.reduce((acc, key) => {
    acc[key] = 0;
    return acc;
  }, {} as Partial<Record<keyof AttributesV2, number>>);
}

function peakAgeFor(posRaw: unknown): number {
  const peakAges = (Constants as any)?.PLAYER_CONFIG?.PEAK_AGES ?? {};
  return Number(peakAges[String(posRaw ?? '').toUpperCase()] ?? 27);
}

// Age curve boundaries are derived from the position's peak age (PEAK_AGES) so
// each position ages on its own curve rather than a single 25–28 prime window
// applied to everyone. (For an average peak of 27 the boundaries reproduce the
// previous 24/28/31/34 thresholds.)
function getAgeCurve(ageRaw: unknown, posRaw?: unknown) {
  const age = Math.round(num(ageRaw) || 25);
  const peak = peakAgeFor(posRaw);
  // strongest growth potential (up to peak − 3)
  if (age <= peak - 3) return { growth: 1.45, maintenancePressure: 0.01, regressionRisk: 0.02 };
  // consolidation / selective growth (up to peak + 1)
  if (age <= peak + 1) return { growth: 1.1, maintenancePressure: 0.06, regressionRisk: 0.08 };
  // plateau / maintenance (up to peak + 4)
  if (age <= peak + 4) return { growth: 0.85, maintenancePressure: 0.18, regressionRisk: 0.25 };
  // regression pressure (up to peak + 7)
  if (age <= peak + 7) return { growth: 0.65, maintenancePressure: 0.4, regressionRisk: 0.55 };
  // heavy regression
  return { growth: 0.45, maintenancePressure: 0.7, regressionRisk: 0.9 };
}

// Net weekly gain per attribute already booked this season, read from the
// player's growthHistory (weekly entries carry week > 0; the offseason entry is
// week 0 and is not part of the in-season budget).
function seasonWeeklyGains(player: EvolutionPlayer, seasonId: unknown) {
  const gains: Partial<Record<keyof AttributesV2, number>> = {};
  const history = Array.isArray(player.growthHistory) ? player.growthHistory : [];
  const season = String(seasonId);
  for (const entry of history) {
    if (!entry || String(entry.seasonId) !== season || !(num(entry.week) > 0)) continue;
    const deltas = (entry.deltas ?? {}) as Partial<Record<keyof AttributesV2, number>>;
    for (const key of ATTRIBUTE_KEYS) gains[key] = num(gains[key]) + num(deltas[key]);
  }
  return gains;
}

// Net weekly gain per attribute since the player's last offseason patch (the
// season the offseason now closes). Walks growthHistory back to the most recent
// week-0 entry, so it needs no season id.
function weeklyGainsSinceLastOffseason(player: EvolutionPlayer) {
  const gains: Partial<Record<keyof AttributesV2, number>> = {};
  const history = Array.isArray(player.growthHistory) ? player.growthHistory : [];
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i];
    if (!entry) continue;
    if (!(num(entry.week) > 0)) break;
    const deltas = (entry.deltas ?? {}) as Partial<Record<keyof AttributesV2, number>>;
    for (const key of ATTRIBUTE_KEYS) gains[key] = num(gains[key]) + num(deltas[key]);
  }
  return gains;
}

function addXp(acc: PlayerDevelopmentAccumulator, attribute: keyof AttributesV2, value: number) {
  if (!Number.isFinite(value) || value === 0) return;
  const current = num(acc.xp[attribute]);
  acc.xp[attribute] = current + value;
}

function deriveFocusMultiplier(player: EvolutionPlayer, teamFocus?: TeamDevelopmentFocus) {
  if (!teamFocus) return 1;
  const playerPos = String(player.pos ?? '').toUpperCase();
  const trainingFocus = String(teamFocus.trainingFocus ?? 'balanced');
  const intensity = String(teamFocus.intensity ?? 'normal');
  const drillType = String(teamFocus.drillType ?? 'technique');
  const focusGroups = new Set((teamFocus.positionGroups ?? []).map((g) => String(g).toLowerCase()));

  let multiplier = 1.0;

  // Intensity effects
  if (intensity === 'light') multiplier *= 0.92;
  if (intensity === 'hard') multiplier *= 1.12;

  // Staff and facility bonuses
  const staffBonus = (num(teamFocus.staffQuality) / 100) * 0.1;
  const facilityBonus = (num(teamFocus.facilityQuality) / 100) * 0.05;
  multiplier += (staffBonus + facilityBonus);

  // Scheme fit bonus
  if (player.isSchemeFit) multiplier *= 1.05;

  // Drill type bonuses
  if (drillType === 'film' && ['QB', 'WR', 'TE', 'CB', 'S', 'LB'].includes(playerPos)) multiplier *= 1.08;
  if (drillType === 'conditioning' && ['RB', 'WR', 'CB', 'S', 'DL', 'LB', 'OL'].includes(playerPos)) multiplier *= 1.07;
  if (drillType === 'technique' && ['QB', 'WR', 'OL', 'DL', 'TE'].includes(playerPos)) multiplier *= 1.07;

  // Training focus biases
  if (trainingFocus === 'youth_development' && num(player.age) <= 24) multiplier *= 1.15;
  if (trainingFocus === 'win_now' && num(player.age) >= 28) multiplier *= 1.08;
  if (trainingFocus === 'strength_conditioning' && ['OL', 'DL', 'LB', 'TE'].includes(playerPos)) multiplier *= 1.1;

  // Group focus
  if (focusGroups.size > 0) {
    const isFocused = Object.entries(POSITION_GROUPS).some(([group, positions]) =>
      focusGroups.has(group) && positions.includes(playerPos)
    );
    if (isFocused) multiplier *= 1.1;
  }

  return clamp(multiplier, 0.8, 1.4);
}

function summarizeNotableNote(pos: string, deltas: Partial<Record<keyof AttributesV2, number>>) {
  const ranked = Object.entries(deltas)
    .map(([attr, delta]) => ({ attr, delta: num(delta) }))
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  if (!ranked.length || Math.abs(ranked[0].delta) < 1) return null;

  const top = ranked[0];
  if (pos === 'QB' && top.attr === 'pocketPresence' && top.delta > 0) {
    return 'Pocket presence gained from sustained clean-dropback volume.';
  }
  if (['WR', 'TE'].includes(pos) && top.attr === 'routeRunning' && top.delta > 0) {
    return 'Route running trend improved after high-volume usage.';
  }
  if (['CB', 'S'].includes(pos) && top.attr === 'pressCoverage' && top.delta > 0) {
    return 'Press coverage techniques sharpened through consistent usage.';
  }
  if (['OL', 'C', 'G', 'T'].includes(pos) && top.attr === 'passBlockFootwork' && top.delta > 0) {
    return 'Pass blocking footwork improved with heavy snap counts.';
  }
  return null;
}

function applyPositionXp(
  acc: PlayerDevelopmentAccumulator,
  pos: string,
  stats: Record<string, number>,
  teamStats: Record<string, number>,
) {
  const passAtt = num(stats.passAtt);
  const passComp = num(stats.passComp);
  const passYd = num(stats.passYd);
  const passTd = num(stats.passTD);
  const interceptions = num(stats.interceptions);
  const sacks = num(stats.sacks);
  const rushAtt = num(stats.rushAtt);
  const rushYd = num(stats.rushYd);
  const rushTd = num(stats.rushTD);
  const targets = num(stats.targets);
  const receptions = num(stats.receptions);
  const recYd = num(stats.recYd);
  const recTd = num(stats.recTD);
  const passesDefended = num(stats.passesDefended);

  if (pos === 'QB') {
    const usage = clamp((passAtt + sacks) / 34, 0, 1.5);
    const efficiency = passAtt > 0 ? (passComp / passAtt) * 0.8 + (passYd / passAtt) * 0.08 : 0;
    const production = efficiency + passTd * 0.3 - interceptions * 0.4 - sacks * 0.08;
    addXp(acc, 'throwAccuracyShort', usage * 4.5 + production * 2.5);
    addXp(acc, 'throwAccuracyDeep', usage * 3.5 + production * 3.0 + num(teamStats.explosivePlays) * 0.15);
    addXp(acc, 'decisionMaking', usage * 3.0 + production * 2.8);
    addXp(acc, 'pocketPresence', usage * 2.5 + (1 - clamp(sacks / Math.max(1, passAtt), 0, 1)) * 2.5);
    addXp(acc, 'throwPower', (passYd / Math.max(1, passAtt)) * 1.0 + passTd * 0.2);
    acc.production += production;
    return;
  }

  if (pos === 'RB' || pos === 'FB') {
    const touches = rushAtt + receptions;
    const usage = clamp(touches / 20, 0, 1.4);
    const ypc = rushAtt > 0 ? rushYd / rushAtt : 0;
    const production = ypc * 0.4 + rushTd * 0.3 + recYd * 0.015;
    addXp(acc, 'decisionMaking', usage * 2.5 + production * 1.0);
    addXp(acc, 'separation', receptions * 0.35 + production * 0.4);
    addXp(acc, 'catchInTraffic', receptions * 0.3 + targets * 0.15);
    addXp(acc, 'throwPower', rushAtt * 0.05 + rushYd * 0.015);
    acc.production += production;
    return;
  }

  if (pos === 'WR' || pos === 'TE') {
    const usage = clamp(targets / 10, 0, 1.5);
    const catchRate = targets > 0 ? receptions / targets : 0;
    const production = catchRate * 1.0 + recYd * 0.02 + recTd * 0.6;
    addXp(acc, 'release', usage * 2.0 + receptions * 0.4);
    addXp(acc, 'routeRunning', usage * 3.5 + production * 2.0);
    addXp(acc, 'separation', usage * 3.0 + production * 1.8 + num(teamStats.explosivePlays) * 0.15);
    addXp(acc, 'catchInTraffic', receptions * 0.3 + targets * 0.2 + recTd * 0.4);
    addXp(acc, 'ballTracking', recYd * 0.025 + recTd * 0.5);
    acc.production += production;
    return;
  }

  if (['OL', 'C', 'G', 'T'].includes(pos)) {
    const plays = num(teamStats.plays);
    const sackPenalty = num(teamStats.sacksAllowed) * 0.4;
    const runSupport = num(teamStats.rushYd) / Math.max(1, num(teamStats.rushAtt));
    const production = clamp((plays / 65) + runSupport * 0.6 - sackPenalty, -2.0, 3.0);
    addXp(acc, 'passBlockFootwork', plays * 0.08 + production * 2.5);
    addXp(acc, 'passBlockStrength', runSupport * 1.5 + production * 2.8);
    addXp(acc, 'decisionMaking', production * 0.8);
    acc.production += production;
    return;
  }

  if (['DL', 'DE', 'DT', 'NT', 'EDGE', 'LB', 'MLB', 'OLB'].includes(pos)) {
    const pressures = num(stats.pressures);
    const sacksMade = num(stats.sacks);
    const tackles = num(stats.tackles);
    const production = sacksMade * 1.0 + pressures * 0.35 + tackles * 0.08;
    addXp(acc, 'passRush', production * 3.0 + num(teamStats.sacksMade) * 0.25);
    addXp(acc, 'decisionMaking', tackles * 0.1 + production * 0.5);
    addXp(acc, 'zoneCoverage', tackles * 0.05);
    acc.production += production;
    return;
  }

  if (['CB', 'S', 'FS', 'SS'].includes(pos)) {
    const ints = num(stats.interceptions);
    const tackles = num(stats.tackles);
    const production = passesDefended * 0.7 + ints * 1.5 + tackles * 0.06;
    addXp(acc, 'pressCoverage', production * 2.0 + passesDefended * 0.8);
    addXp(acc, 'zoneCoverage', production * 2.0 + ints * 0.5);
    addXp(acc, 'ballTracking', ints * 1.1 + passesDefended * 0.35);
    acc.production += production;
  }
}

function applyDeltas(base: AttributesV2, deltas: Partial<Record<keyof AttributesV2, number>>, positiveCap: number): AttributesV2 {
  const next = { ...base };
  for (const key of ATTRIBUTE_KEYS) {
    let delta = num(deltas[key]);
    if (delta > 0) delta = Math.min(delta, positiveCap);
    if (delta === 0) continue;
    next[key] = clamp(num(next[key]) + delta, 25, 99);
  }
  return next;
}

/**
 * Potential ceiling on growth (PR J1). Only positive deltas are ever reduced;
 * negative deltas (decline) pass through untouched. With no finite potential,
 * no overall function, or no positive delta, the deltas are returned as-is.
 *
 * Compares the displayed (calibrated) overall, never the raw attributesV2 one:
 *  - at or above potential: every positive delta becomes 0;
 *  - below potential: positive deltas share the largest common cap k that
 *    keeps the resulting overall at or below potential.
 */
export function capPositiveGainsAtPotential(
  player: EvolutionPlayer,
  base: AttributesV2,
  deltas: Partial<Record<keyof AttributesV2, number>>,
  overallForAttributes?: OverallForAttributes,
): Partial<Record<keyof AttributesV2, number>> {
  if (typeof overallForAttributes !== 'function') return deltas;
  if (player?.potential == null) return deltas;
  const potential = Number(player.potential);
  if (!Number.isFinite(potential)) return deltas;
  let maxPositive = 0;
  for (const key of ATTRIBUTE_KEYS) maxPositive = Math.max(maxPositive, num(deltas[key]));
  if (maxPositive <= 0) return deltas;

  const current = Number(overallForAttributes(player, base));
  if (!Number.isFinite(current)) return deltas;

  let cap = 0;
  if (current < potential) {
    for (let k = maxPositive; k > 0; k -= 1) {
      const projected = Number(overallForAttributes(player, applyDeltas(base, deltas, k)));
      if (Number.isFinite(projected) && projected <= potential) { cap = k; break; }
    }
  }
  if (cap >= maxPositive) return deltas;

  const capped: Partial<Record<keyof AttributesV2, number>> = { ...deltas };
  for (const key of ATTRIBUTE_KEYS) {
    if (num(capped[key]) > cap) capped[key] = cap;
  }
  return capped;
}

/**
 * The same ceiling applied to a finished attribute set (e.g. after the
 * worker's coaching multiplier enlarged the offseason gains): positive gains
 * over `base` are capped, lower or unchanged attributes are kept as they are.
 */
export function capPositiveAttributeGainsAtPotential(
  player: EvolutionPlayer,
  base: AttributesV2,
  next: AttributesV2,
  overallForAttributes?: OverallForAttributes,
): AttributesV2 {
  const gains: Partial<Record<keyof AttributesV2, number>> = {};
  for (const key of ATTRIBUTE_KEYS) {
    const gain = num(next[key]) - num(base[key]);
    if (gain > 0) gains[key] = gain;
  }
  const capped = capPositiveGainsAtPotential(player, base, gains, overallForAttributes);
  if (capped === gains) return next;
  const result = { ...next };
  for (const key of ATTRIBUTE_KEYS) {
    const gain = num(gains[key]);
    if (gain > 0) result[key] = num(base[key]) + num(capped[key]);
  }
  return result;
}

type EvolutionDeltaRow = { playerId: string; attr: keyof AttributesV2; delta: number; earnedDelta?: number };

function applyParityGuardrail(entries: EvolutionDeltaRow[], playerCount: number) {
  const positive = entries.reduce((sum, row) => sum + Math.max(0, row.delta), 0);
  const negative = Math.abs(entries.reduce((sum, row) => sum + Math.min(0, row.delta), 0));
  const maxNetPositive = Math.max(5, Math.floor(playerCount * 0.15));
  let net = positive - negative;
  if (net <= maxNetPositive) return entries;

  const sortedPositives = entries
    .filter((row) => row.delta > 0)
    .sort((a, b) => a.delta - b.delta || a.playerId.localeCompare(b.playerId) || a.attr.localeCompare(b.attr));

  for (const row of sortedPositives) {
    while (row.delta > 0 && net > maxNetPositive) {
      row.delta -= 1;
      net -= 1;
    }
    if (net <= maxNetPositive) break;
  }
  return entries;
}

export function processWeeklyEvolution(input: WeeklyEvolutionInput): WeeklyEvolutionResult {
  const stamp = makeStamp(input.seasonId, input.week);
  const playersById = new Map<string, EvolutionPlayer>();
  for (const player of input.players) playersById.set(String(player.id), player);

  const accumulators = new Map<string, PlayerDevelopmentAccumulator>();
  const ensureAccumulator = (playerId: string) => {
    if (!accumulators.has(playerId)) accumulators.set(playerId, { xp: emptyXp(), production: 0 });
    return accumulators.get(playerId)!;
  };

  for (const game of input.results) {
    const sideEntries: Array<{ box: Record<string, { pos?: string; stats?: Record<string, number> }>; teamStats: Record<string, number>; teamId: number | string | undefined }> = [
      { box: game.boxScore?.home ?? {}, teamStats: game.teamDriveStats?.home ?? {}, teamId: game.home },
      { box: game.boxScore?.away ?? {}, teamStats: game.teamDriveStats?.away ?? {}, teamId: game.away },
    ];

    for (const side of sideEntries) {
      for (const [rawPlayerId, row] of Object.entries(side.box)) {
        const playerId = String(rawPlayerId);
        const player = playersById.get(playerId);
        if (!player?.attributesV2) continue;
        const stats = row?.stats ?? {};
        const pos = String(player.pos ?? row?.pos ?? '').toUpperCase();
        if (!pos) continue;
        const acc = ensureAccumulator(playerId);
        applyPositionXp(acc, pos, stats, side.teamStats);

        const focusKey = String(player.teamId ?? side.teamId ?? '');
        const focusMultiplier = deriveFocusMultiplier(player, input.teamFocusByTeamId?.[focusKey]);
        for (const key of ATTRIBUTE_KEYS) {
          acc.xp[key] = num(acc.xp[key]) * focusMultiplier;
        }
      }
    }
  }

  const deltaRows: EvolutionDeltaRow[] = [];
  for (const [playerId, acc] of accumulators.entries()) {
    const player = playersById.get(playerId);
    if (!player?.attributesV2) continue;
    const ageCurve = getAgeCurve(player.age, player.pos);
    const productionSoftener = clamp(acc.production * 0.05, 0, 0.65);

    // Medical quality reduces regression pressure
    const teamFocus = input.teamFocusByTeamId?.[String(player.teamId ?? '')];
    const medicalMitigation = (num(teamFocus?.medicalQuality) / 100) * 0.2;

    const veteranPenalty = Number(player.age ?? 0) >= 34 ? 8 : Number(player.age ?? 0) >= 31 ? 3 : 0;
    const seasonGains = seasonWeeklyGains(player, input.seasonId);

    for (const attr of ATTRIBUTE_KEYS) {
      const agePressureXp = -(ageCurve.maintenancePressure * 12 * (1 - productionSoftener - medicalMitigation) + veteranPenalty);
      const xp = num(player.attributeXp?.[attr]) + num(acc.xp[attr]) * ageCurve.growth + agePressureXp;
      const boundedXp = clamp(xp, -160, 160);
      let delta = clamp(Math.trunc(boundedXp / 12), -3, 3);

      // Veteran specific regression
      if (Number(player.age ?? 0) >= 33 && ['throwPower', 'separation', 'passRush', 'pressCoverage'].includes(attr)) {
        delta = Math.min(delta, 0); // Harder to grow physical traits after 33
      }

      // XP is spent on the delta the player earned, even when the season cap
      // below withholds it, so a capped attribute does not bank XP for later.
      const earned = delta;
      if (delta > 0) {
        const room = Math.max(0, SEASON_ATTRIBUTE_GAIN_CAP - num(seasonGains[attr]));
        delta = Math.min(delta, room);
      }

      deltaRows.push({ playerId, attr, delta, earnedDelta: earned });
    }
  }

  applyParityGuardrail(deltaRows, input.players.length);

  const deltasByPlayer = new Map<string, Partial<Record<keyof AttributesV2, number>>>();
  // XP consumption uses the delta the player EARNED (before the season cap and
  // the league-wide parity guardrail trimmed it). Trimmed XP is spent, not banked:
  // banking it let trimmed XP pile up to the ±160 cap and come back as +3
  // per attribute every week (the weekly XP ratchet behind 99-OVR inflation).
  const consumedDeltasByPlayer = new Map<string, Partial<Record<keyof AttributesV2, number>>>();
  for (const row of deltaRows) {
    const existing = deltasByPlayer.get(row.playerId) ?? {};
    existing[row.attr] = row.delta;
    deltasByPlayer.set(row.playerId, existing);
    const consumed = consumedDeltasByPlayer.get(row.playerId) ?? {};
    consumed[row.attr] = Math.max(row.delta, num(row.earnedDelta ?? row.delta));
    consumedDeltasByPlayer.set(row.playerId, consumed);
  }

  const updates: PlayerEvolutionUpdate[] = [];
  const developmentEvents: WeeklyEvolutionResult['developmentEvents'] = [];

  for (const [playerId, earnedDeltas] of deltasByPlayer.entries()) {
    const player = playersById.get(playerId);
    if (!player?.attributesV2) continue;

    const deltas = capPositiveGainsAtPotential(player, player.attributesV2, earnedDeltas, input.overallForAttributes);
    const nextAttributes = { ...player.attributesV2 };
    let totalDelta = 0;
    for (const key of ATTRIBUTE_KEYS) {
      const delta = num(deltas[key]);
      if (delta === 0) continue;
      totalDelta += delta;
      nextAttributes[key] = clamp(num(nextAttributes[key]) + delta, 25, 99);
    }

    const acc = accumulators.get(playerId);
    const consumedDeltas = consumedDeltasByPlayer.get(playerId) ?? earnedDeltas;
    const nextXp: Partial<Record<keyof AttributesV2, number>> = { ...(player.attributeXp ?? {}) };
    const ageCurve = getAgeCurve(player.age, player.pos);
    for (const key of ATTRIBUTE_KEYS) {
      const raw = num(player.attributeXp?.[key]) + num(acc?.xp[key]) * ageCurve.growth;
      const consumed = num(consumedDeltas[key]) * 12;
      nextXp[key] = clamp(raw - consumed, -160, 160);
    }

    const notes: string[] = [];
    if (Math.abs(totalDelta) >= 2 && (player.pos === 'QB' || player.pos === 'WR' || player.pos === 'TE' || player.pos === 'CB')) {
      const note = summarizeNotableNote(String(player.pos ?? ''), deltas);
      if (note) notes.push(note);
    }

    const growthHistoryEntry = {
      seasonId: input.seasonId,
      week: input.week,
      deltas,
      totalDelta,
      notes,
    };

    updates.push({
      playerId,
      attributesV2: nextAttributes,
      attributeXp: nextXp,
      growthHistoryEntry,
      notableNote: notes[0],
    });

    if (notes[0]) {
      developmentEvents.push({
        playerId,
        teamId: player.teamId ?? null,
        week: input.week,
        seasonId: input.seasonId,
        note: notes[0],
      });
    }
  }

  return {
    updates,
    developmentEvents,
    stamp,
    summary: {
      processedPlayers: updates.length,
      totalPositiveDelta: updates.reduce((sum, u) => sum + Object.values(u.growthHistoryEntry.deltas).reduce((i, d) => i + Math.max(0, num(d)), 0), 0),
      totalNegativeDelta: updates.reduce((sum, u) => sum + Object.values(u.growthHistoryEntry.deltas).reduce((i, d) => i + Math.abs(Math.min(0, num(d))), 0), 0),
      netDelta: updates.reduce((sum, u) => sum + u.growthHistoryEntry.totalDelta, 0),
    },
  };
}

export interface OffseasonEvolutionInput {
  players: EvolutionPlayer[];
  seasonId: number;
  seed: number;
  teamFocusByTeamId?: Record<string, TeamDevelopmentFocus>;
  overallForAttributes?: OverallForAttributes;
}

export function processOffseasonEvolution(input: OffseasonEvolutionInput): WeeklyEvolutionResult {
  const stamp = `offseason:${input.seasonId}`;
  const updates: PlayerEvolutionUpdate[] = [];

  for (const player of input.players) {
    if (!player?.attributesV2) continue;

    const ageCurve = getAgeCurve(player.age, player.pos);
    const nextAttributes = { ...player.attributesV2 };
    const deltas: Partial<Record<keyof AttributesV2, number>> = {};
    let totalDelta = 0;

    const teamFocus = input.teamFocusByTeamId?.[String(player.teamId ?? '')];
    const staffBonus = (num(teamFocus?.staffQuality) / 100) * 1.5;
    const seasonGains = weeklyGainsSinceLastOffseason(player);

    const proposed: Partial<Record<keyof AttributesV2, number>> = {};
    for (const key of ATTRIBUTE_KEYS) {
      // Offseason is more aggressive based on age
      const baseGrowth = ageCurve.growth > 1.1 ? 3 : ageCurve.growth > 0.9 ? 1 : ageCurve.growth < 0.6 ? -4 : -1;
      // Seeded per (seed, player id, attribute): string ids no longer collapse
      // to one league-wide noise value, and attributes no longer move in lockstep.
      const noise = (hashString32(`${input.seed}:${String(player.id)}:${key}`) % 5) - 2;
      let delta = clamp(baseGrowth + noise + Math.round(staffBonus), -6, 5);
      if (delta > 0) {
        delta = Math.min(delta, Math.max(0, SEASON_ATTRIBUTE_GAIN_CAP - num(seasonGains[key])));
      }
      proposed[key] = delta;
    }
    const allowed = capPositiveGainsAtPotential(player, player.attributesV2, proposed, input.overallForAttributes);
    // Whether the patch applies is decided on the proposed deltas, exactly as
    // before the potential ceiling existed: a player whose proposed deltas net
    // to 0 still gets no patch, so the ceiling never starts applying declines
    // the base engine skipped.
    let proposedTotal = 0;
    for (const key of ATTRIBUTE_KEYS) proposedTotal += num(proposed[key]);

    for (const key of ATTRIBUTE_KEYS) {
      const delta = num(allowed[key]);
      if (delta !== 0) {
        nextAttributes[key] = clamp(num(nextAttributes[key]) + delta, 25, 99);
        deltas[key] = delta;
        totalDelta += delta;
      }
    }

    if (proposedTotal !== 0) {
      updates.push({
        playerId: String(player.id),
        attributesV2: nextAttributes,
        attributeXp: player.attributeXp ?? {},
        growthHistoryEntry: {
          seasonId: input.seasonId,
          week: 0,
          deltas,
          totalDelta,
          notes: [],
        },
      });
    }
  }

  return {
    updates,
    developmentEvents: [],
    stamp,
    summary: {
      processedPlayers: updates.length,
      totalPositiveDelta: updates.reduce((sum, u) => sum + Math.max(0, u.growthHistoryEntry.totalDelta), 0),
      totalNegativeDelta: updates.reduce((sum, u) => sum + Math.abs(Math.min(0, u.growthHistoryEntry.totalDelta)), 0),
      netDelta: updates.reduce((sum, u) => sum + u.growthHistoryEntry.totalDelta, 0),
    },
  };
}
