// player.js - Combined Player System
// Core Logic - Pure JS (No DOM/Window dependencies)

import { Utils as U } from './utils.js';
import { Constants as C } from './constants.js';
import { calculateWAR as calculateWARImpl } from './war-calculator.js';
import { generateTraits } from './traits.js';
import { generateFaceConfig } from './face.js';
import { generatePersonalityProfile, ensurePersonalityProfile, contractPersonalityModifier } from './development/personalitySystem.js';
import { computeCollegeProductionScore, generateCollegeStats, generateInterviewReport, getScoutingRangeFromProfile, simulateCombineResults } from './draft/draftScouting.js';
import { applyDraftHiddenVariance } from './draft/draftVariance.js';
import { generateDeterministicAgentProfile } from './contracts/agentNegotiationEngine.js';
import { getPositionalMultiplier } from './contractModel.js';

const CONTRACT_DEFAULT = {
  salary: 2,
  years: 1,
  guaranteed: 0,
  isFranchiseTagged: false,
};

const DEV_TRAITS = ['Normal', 'Star', 'Superstar', 'XFactor'];

// Weighted dev-trait roll. Replaces the old flat U.choice (25% each), which made
// 25% of every draft class a Superstar/X-Factor and flooded the league with
// elites. The six talent bands collapse onto the four engine dev traits:
//   X-Factor 2% → XFactor | Superstar 8% → Superstar | Star 20% → Star
//   Solid 35% + Backup 25% + Bust 10% (70%) → Normal
function rollDevTrait() {
  const r = U.random();
  if (r < 0.02) return 'XFactor';
  if (r < 0.10) return 'Superstar';
  if (r < 0.30) return 'Star';
  return 'Normal';
}

// Target OVR + potential bands by draft slot (1-based rank within the sorted
// class). Tiers the class so top picks are genuinely scarce blue-chips and the
// talent tapers realistically by round, instead of a flat uniform roll.
function draftTargetForRank(rank) {
  if (rank <= 5)   return { ovrMin: 78, ovrMax: 85, potMin: 85, potMax: 99 }; // picks 1–5
  if (rank <= 32)  return { ovrMin: 72, ovrMax: 80, potMin: 78, potMax: 92 }; // picks 6–32
  if (rank <= 96)  return { ovrMin: 65, ovrMax: 74, potMin: 70, potMax: 85 }; // rounds 2–3
  if (rank <= 160) return { ovrMin: 58, ovrMax: 68, potMin: 62, potMax: 78 }; // rounds 4–5
  return { ovrMin: 50, ovrMax: 62, potMin: 55, potMax: 72 };                  // round 6+ / UDFA
}

// ============================================================================
// PLAYER PROGRESSION & SKILL TREES
// ============================================================================

const SKILL_TREES = {
    QB: [
      { name: 'Pocket Presence', cost: 1, boosts: { awareness: 2, intelligence: 1 } },
      { name: 'Arm Strength I', cost: 1, boosts: { throwPower: 3 } },
      { name: 'Short Accuracy', cost: 1, boosts: { throwAccuracy: 2, awareness: 1 } },
      { name: 'Deep Ball I', cost: 2, boosts: { throwPower: 2, throwAccuracy: 2 } },
      { name: 'Scramble Drill', cost: 2, boosts: { speed: 2, agility: 2, awareness: 1 } },
      { name: 'Play Action Mastery', cost: 2, boosts: { awareness: 3, intelligence: 1 } },
      { name: 'Clutch Passer', cost: 3, boosts: { awareness: 4, intelligence: 2 } },
      { name: 'Deadeye Elite', cost: 3, boosts: { throwAccuracy: 5 } }
    ],
    RB: [
      { name: 'Evasive Runner', cost: 1, boosts: { juking: 3, agility: 1 } },
      { name: 'Power Runner I', cost: 1, boosts: { trucking: 3, weight: 5 } },
      { name: 'Burst of Speed', cost: 1, boosts: { acceleration: 3 } },
      { name: 'Receiving Back', cost: 2, boosts: { catching: 3, agility: 2 } },
      { name: 'Endurance Training', cost: 2, boosts: { awareness: 1 } },
      { name: 'Pass Protection', cost: 2, boosts: { passBlock: 3, intelligence: 2 } },
      { name: 'Workhorse', cost: 3, boosts: { trucking: 4, awareness: 3 } },
      { name: 'Human Joystick', cost: 3, boosts: { juking: 4, agility: 4 } }
    ],
    WR: [
      { name: 'Route Running', cost: 1, boosts: { agility: 2, awareness: 1 } },
      { name: 'Hands', cost: 1, boosts: { catching: 3 } },
      { name: 'Speed Training', cost: 1, boosts: { speed: 3 } },
      { name: 'Deep Threat', cost: 2, boosts: { speed: 2, catching: 2 } },
      { name: 'Possession Receiver', cost: 2, boosts: { catchInTraffic: 3, catching: 2 } },
      { name: 'Elite Receiver', cost: 3, boosts: { catching: 4, agility: 3 } }
    ],
    DL: [
      { name: 'Pass Rush I', cost: 1, boosts: { passRushSpeed: 3 } },
      { name: 'Power Rush', cost: 1, boosts: { passRushPower: 3 } },
      { name: 'Run Stopper', cost: 1, boosts: { runStop: 3 } },
      { name: 'Elite Pass Rusher', cost: 2, boosts: { passRushSpeed: 2, passRushPower: 2 } },
      { name: 'Complete Defender', cost: 3, boosts: { passRushSpeed: 3, runStop: 3 } }
    ],
    LB: [
      { name: 'Coverage I', cost: 1, boosts: { coverage: 3 } },
      { name: 'Run Defense', cost: 1, boosts: { runStop: 3 } },
      { name: 'Blitz Specialist', cost: 1, boosts: { passRushSpeed: 2, awareness: 1 } },
      { name: 'Coverage Master', cost: 2, boosts: { coverage: 4, speed: 2 } },
      { name: 'Complete Linebacker', cost: 3, boosts: { coverage: 3, runStop: 3, awareness: 2 } }
    ],
    CB: [
      { name: 'Man Coverage', cost: 1, boosts: { coverage: 3, speed: 1 } },
      { name: 'Zone Coverage', cost: 1, boosts: { coverage: 2, awareness: 2 } },
      { name: 'Ball Skills', cost: 1, boosts: { awareness: 3 } },
      { name: 'Shutdown Corner', cost: 2, boosts: { coverage: 4, speed: 2 } },
      { name: 'Elite Coverage', cost: 3, boosts: { coverage: 5, awareness: 3 } }
    ],
    S: [
      { name: 'Deep Coverage', cost: 1, boosts: { coverage: 2, awareness: 2 } },
      { name: 'Run Support', cost: 1, boosts: { runStop: 3 } },
      { name: 'Ball Hawk', cost: 1, boosts: { awareness: 3 } },
      { name: 'Complete Safety', cost: 2, boosts: { coverage: 3, runStop: 3 } },
      { name: 'Elite Safety', cost: 3, boosts: { coverage: 4, awareness: 4 } }
    ],
    OL: [
      { name: 'Pass Block I', cost: 1, boosts: { passBlock: 3 } },
      { name: 'Run Block I', cost: 1, boosts: { runBlock: 3 } },
      { name: 'Technique', cost: 1, boosts: { awareness: 2, intelligence: 1 } },
      { name: 'Elite Pass Protector', cost: 2, boosts: { passBlock: 4 } },
      { name: 'Complete Lineman', cost: 3, boosts: { passBlock: 3, runBlock: 3, awareness: 2 } }
    ],
    TE: [
      { name: 'Receiving', cost: 1, boosts: { catching: 3 } },
      { name: 'Blocking', cost: 1, boosts: { runBlock: 2, passBlock: 2 } },
      { name: 'Route Running', cost: 1, boosts: { agility: 2, awareness: 1 } },
      { name: 'Complete Tight End', cost: 2, boosts: { catching: 3, runBlock: 2 } },
      { name: 'Elite TE', cost: 3, boosts: { catching: 4, runBlock: 3 } }
    ],
    K: [
      { name: 'Accuracy', cost: 1, boosts: { kickAccuracy: 3 } },
      { name: 'Power', cost: 1, boosts: { kickPower: 3 } },
      { name: 'Clutch Kicker', cost: 2, boosts: { kickAccuracy: 4, kickPower: 2 } }
    ],
    P: [
      { name: 'Distance', cost: 1, boosts: { kickPower: 3 } },
      { name: 'Accuracy', cost: 1, boosts: { kickAccuracy: 3 } },
      { name: 'Elite Punter', cost: 2, boosts: { kickPower: 4, kickAccuracy: 3 } }
    ]
};

function initProgressionStats(player) {
    if (!player.progression) {
      player.progression = {
        xp: 0,
        skillPoints: 0,
        upgrades: [],
        treeOvrBonus: 0
      };
    }
}

function calculateGameXP(gameStats, ovr) {
    let baseXP = 50;
    if (ovr >= 90) baseXP += 40;
    else if (ovr >= 80) baseXP += 30;
    else if (ovr >= 70) baseXP += 20;

    const age = gameStats.age || 22;
    const potential = gameStats.potential || ovr;
    const potentialDiff = potential - ovr;
    baseXP += U.clamp(potentialDiff * 5, 0, 100);

    if (age <= 24) baseXP *= 1.15;
    else if (age <= 27) baseXP *= 1.0;
    else if (age <= 30) baseXP *= 0.8;
    else if (age <= 33) baseXP *= 0.4;
    else baseXP *= 0.15;

    const workEthic = gameStats.workEthic || gameStats.character?.workEthic || 75;
    if (workEthic >= 90) baseXP *= 1.25;
    else if (workEthic >= 80) baseXP *= 1.10;
    else if (workEthic < 65) baseXP *= 0.85;

    if (gameStats.years <= 1) baseXP += 20;

    if (gameStats.passYd && gameStats.passYd > 200) baseXP += Math.floor(gameStats.passYd / 50);
    if (gameStats.rushYd && gameStats.rushYd > 100) baseXP += Math.floor(gameStats.rushYd / 20);
    if (gameStats.interceptions === 0) baseXP += 10;

    return U.clamp(Math.round(baseXP), 20, 500);
}

function addXP(player, xpGained) {
    initProgressionStats(player);
    const XP_FOR_SP = 1000;
    player.progression.xp += xpGained;
    while (player.progression.xp >= XP_FOR_SP) {
      player.progression.xp -= XP_FOR_SP;
      player.progression.skillPoints++;
    }
}

function applySkillTreeUpgrade(player, skillName) {
    initProgressionStats(player);
    if (!SKILL_TREES[player.pos]) return false;

    const skill = SKILL_TREES[player.pos].find(s => s.name === skillName);
    if (!skill) return false;

    if (player.progression.upgrades.includes(skillName)) return false;
    if (player.progression.skillPoints < skill.cost) return false;

    player.progression.skillPoints -= skill.cost;

    let ovrGained = 0;
    for (const [rating, boost] of Object.entries(skill.boosts)) {
      if (player.ratings[rating] !== undefined) {
        player.ratings[rating] = Math.min(99, player.ratings[rating] + boost);
        ovrGained += boost * 0.5;
      }
    }

    player.progression.upgrades.push(skillName);
    player.progression.treeOvrBonus += ovrGained;
    player.ovr = calculateOvr(player.pos, player.ratings);

    return true;
}

// ============================================================================
// CORE HELPERS (Extracted from fixes.js)
// ============================================================================

function generatePlayerRatings(pos, targetOvr = null) {
  const genRating = (min, max, weight = 1.0) => {
      if (targetOvr) {
          const variance = 10;
          let r = targetOvr + U.rand(-variance, variance);
          r = r * weight;
          return U.clamp(Math.round(r), min, max);
      }
      return U.rand(min, max);
  };

  const baseRatings = {
    throwPower: genRating(50, 99),
    throwAccuracy: genRating(50, 99),
    awareness: genRating(40, 99),
    catching: genRating(40, 99),
    catchInTraffic: genRating(40, 99),
    acceleration: genRating(60, 99),
    speed: genRating(60, 99),
    agility: genRating(60, 99),
    trucking: genRating(40, 99),
    juking: genRating(40, 99),
    passRushSpeed: genRating(40, 99),
    passRushPower: genRating(40, 99),
    runStop: genRating(40, 99),
    coverage: genRating(40, 99),
    runBlock: genRating(50, 99),
    passBlock: genRating(50, 99),
    intelligence: genRating(40, 99),
    kickPower: genRating(60, 99),
    kickAccuracy: genRating(60, 99),
    durability: genRating(60, 99),
    height: U.rand(68, 80),
    weight: U.rand(180, 320)
  };

  const positionAdjustments = {
    QB: { speed: [50, 90], throwPower: [65, 99], throwAccuracy: [55, 99] },
    RB: { speed: [70, 99], acceleration: [70, 99], trucking: [60, 99], juking: [50, 99] },
    WR: { speed: [75, 99], acceleration: [70, 99], catching: [65, 99], catchInTraffic: [55, 99] },
    TE: { catching: [55, 95], runBlock: [60, 95], passBlock: [55, 90], speed: [45, 85] },
    OL: { speed: [40, 65], runBlock: [70, 99], passBlock: [70, 99], weight: [290, 350] },
    DL: { passRushPower: [60, 99], passRushSpeed: [55, 99], runStop: [65, 99], weight: [250, 320] },
    LB: { speed: [60, 95], runStop: [60, 95], coverage: [45, 90], awareness: [55, 95] },
    CB: { speed: [75, 99], acceleration: [75, 99], coverage: [60, 99], intelligence: [50, 95] },
    S: { speed: [65, 95], coverage: [55, 95], runStop: [50, 90], awareness: [60, 95] },
    K: { kickPower: [70, 99], kickAccuracy: [60, 99], speed: [40, 70] },
    P: { kickPower: [65, 99], kickAccuracy: [60, 99], speed: [40, 70] }
  };

  const adjustments = positionAdjustments[pos] || {};
  Object.keys(adjustments).forEach(stat => {
    const [min, max] = adjustments[stat];
    baseRatings[stat] = genRating(min, max);
  });

  return baseRatings;
}

function calculateOvr(pos, ratings) {
  const weights = C.OVR_WEIGHTS[pos];
  if (!weights) return U.rand(50, 75);

  let weightedSum = 0;
  let totalWeight = 0;

  for (const stat in weights) {
    const weight = weights[stat];
    let rating = parseInt(ratings[stat], 10);
    if (isNaN(rating)) rating = 50;
    weightedSum += rating * weight;
    totalWeight += weight;
  }

  const rawOvr = totalWeight > 0 ? weightedSum / totalWeight : 50;
  return U.clamp(Math.round(rawOvr), C.PLAYER_CONFIG.MIN_OVR, C.PLAYER_CONFIG.MAX_OVR);
}

const salaryBandByOvr = (ovr, elite, star, depth) => {
  if (ovr >= 90) return elite;
  if (ovr >= 80) return star;
  return depth;
};

// Position-neutral market salary bands ($M): roughly the Day-0 bands below with
// each position's multiplier divided out. Always multiplied by the shared
// positional table (contractModel.js).
const marketSalaryBand = (ovr) => salaryBandByOvr(ovr, [16.5, 23], [9.5, 15.5], [2, 8]);

/** Longest Day-0 contract by age (PR J2b); under 30 keeps the full 1-5 range. */
export function dayZeroMaxContractYears(age) {
  const a = Number(age);
  if (a >= 34) return 2;
  if (a >= 32) return 3;
  if (a >= 30) return 4;
  return 5;
}

/** Three RNG draws, always in this order: salary, years, guarantee. */
function drawContract(range, multiplier = 1, maxYears = 5) {
  const salary = Math.round((U.rand(range[0] * 10, range[1] * 10) / 10) * multiplier * 10) / 10;
  const years = Math.min(U.rand(1, 5), maxYears);
  const guaranteedRatio = 0.3 + (U.random() * 0.4);
  const guaranteed = Math.round((salary * years * guaranteedRatio) * 10) / 10;

  return { salary, years, guaranteed, isFranchiseTagged: false };
}

function generateContract(ovr, pos, age = null) {
  const byOvr = (elite, star, depth) => salaryBandByOvr(ovr, elite, star, depth);
  // Positions without a band of their own (EDGE, OT, ...) use the market band.
  let range = null;
  if (pos === 'QB') range = byOvr([35, 45], [20, 34], [3, 9]);
  else if (pos === 'WR' || pos === 'CB') range = byOvr([20, 28], [12, 19], [3, 11]);
  else if (pos === 'RB') range = byOvr([12, 16], [7, 11], [1, 6]);
  else if (pos === 'OL' || pos === 'DL') range = byOvr([18, 24], [10, 17], [2, 9]);
  else if (pos === 'LB' || pos === 'TE') range = byOvr([14, 20], [8, 13], [2, 7]);
  else if (pos === 'K' || pos === 'P') range = [1, 4];
  else if (pos === 'S') range = byOvr([12, 18], [7, 12], [2, 8]);

  const maxYears = dayZeroMaxContractYears(age);
  return range
    ? drawContract(range, 1, maxYears)
    : drawContract(marketSalaryBand(ovr), getPositionalMultiplier(pos), maxYears);
}

function tagAbilities(player) {
  if (!player || !player.ratings) return;
  player.abilities = [];
  const r = player.ratings;

  const abilityThresholds = { ELITE: 95, VERY_GOOD: 88, GOOD: 82 };

  if (player.pos === 'QB') {
    if (r.throwPower >= abilityThresholds.ELITE) player.abilities.push('Cannon Arm');
    if (r.throwAccuracy >= abilityThresholds.ELITE) player.abilities.push('Deadeye');
    if (r.speed >= abilityThresholds.VERY_GOOD) player.abilities.push('Escape Artist');
  }
  // Add other positions if needed... simplified for brevity but core logic is here
}

function generatePersonality() {
    const traits = [];
    const numTraits = U.rand(1, 2);
    const possibleTraits = ['High Work Ethic', 'Low Work Ethic', 'Leadership', 'Divisive', 'Clutch', 'Loyal', 'Greedy', 'Mentor'];

    // Prevent conflicting traits
    const addTrait = (trait) => {
        if (trait === 'High Work Ethic' && traits.includes('Low Work Ethic')) return false;
        if (trait === 'Low Work Ethic' && traits.includes('High Work Ethic')) return false;
        if (trait === 'Leadership' && traits.includes('Divisive')) return false;
        if (trait === 'Divisive' && traits.includes('Leadership')) return false;
        if (!traits.includes(trait)) {
            traits.push(trait);
            return true;
        }
        return false;
    };

    let attempts = 0;
    while (traits.length < numTraits && attempts < 10) {
        addTrait(U.choice(possibleTraits));
        attempts++;
    }
    return { traits };
}

function getZeroStats() {
    return {
      gamesPlayed: 0,
      passYd: 0, passTD: 0, interceptions: 0, passAtt: 0, passComp: 0, sacks: 0,
      rushYd: 0, rushTD: 0, rushAtt: 0, fumbles: 0,
      recYd: 0, recTD: 0, receptions: 0, targets: 0, drops: 0,
      tackles: 0, forcedFumbles: 0, passesDefended: 0, tacklesForLoss: 0,
      fgMade: 0, fgAttempts: 0, xpMade: 0, xpAttempts: 0, punts: 0,
      twoPtMade: 0
    };
}

function generateCollege() {
    return U.choice(C.COLLEGES) || 'Unknown University';
}

function generateName() {
    // Use Constants directly for names to avoid window dep
    return U.choice(C.FIRST_NAMES) + ' ' + U.choice(C.LAST_NAMES);
}

/**
 * Generate a unique name that doesn't collide with existing elite players (OVR > 80).
 * Re-rolls up to 10 times if a collision with an elite player name is found.
 * @param {Set<string>} eliteNames - Set of names belonging to elite players.
 * @returns {string} A player name.
 */
function generateUniqueName(eliteNames) {
    if (!eliteNames || eliteNames.size === 0) return generateName();
    for (let attempt = 0; attempt < 10; attempt++) {
        const name = generateName();
        if (!eliteNames.has(name)) return name;
    }
    // Fallback: return whatever we got (extremely rare with 52k+ combos)
    return generateName();
}

// ============================================================================
// MAIN PLAYER FUNCTIONS
// ============================================================================

/**
 * Build an immutable player GUID. Unlike the numeric `id` (which can be recycled
 * when a player is deleted and a new one generated), the GUID is generated once
 * at creation and never reused, so record/HOF attribution can't leak to a
 * different player who inherits a freed id.
 */
export function buildPlayerGuid(player = {}) {
    const nameSlug = String(player?.name ?? 'unknown').trim().replace(/\s+/g, '_') || 'unknown';
    const year = player?.draftYear ?? player?.rookieYear ?? player?.birthYear ?? '';
    const pos = String(player?.pos ?? '').trim();
    // A unique random token guarantees no two players ever share a GUID.
    const token = (U && typeof U.id === 'function') ? U.id() : Math.random().toString(36).slice(2, 12);
    return `${nameSlug}_${year}_${pos}_${token}`;
}

/**
 * Largest Day-0 potential headroom (potential - ovr) for a player of this
 * position and age (PR J1). Growth-window players keep room to develop, more
 * the further they are from the end of that window; prime players have a
 * little; players past their prime have almost none. Windows follow the same
 * PEAK_AGES boundaries as progression (growth up to peak - 2, prime to
 * peak + 2, decline after).
 */
export function dayZeroPotentialHeadroomMax(pos, age) {
    const peak = Number(C?.PLAYER_CONFIG?.PEAK_AGES?.[String(pos ?? '').toUpperCase()] ?? 27);
    const growthEnd = peak - 2;
    const a = Number(age);
    if (!Number.isFinite(a) || a <= growthEnd) {
        const yearsLeft = Number.isFinite(a) ? growthEnd - a : 0;
        return Math.min(24, 8 + 4 * yearsLeft);
    }
    if (a <= peak + 2) return 4;
    return 1;
}

function makePlayer(pos, age = null, ovr = null, eliteNames = null) {
    if (!U || !C) throw new Error('Utils and Constants must be loaded');

    const playerAge = age || U.rand(C.PLAYER_CONFIG.MIN_AGE, C.PLAYER_CONFIG.MAX_AGE);
    const ratings = generatePlayerRatings(pos, ovr);
    const playerOvr = calculateOvr(pos, ratings);
    const contractDetails = generateContract(playerOvr, pos, playerAge);

    // One RNG draw, as before, so everything generated after it is unchanged.
    const potentialHeadroom = U.rand(0, dayZeroPotentialHeadroomMax(pos, playerAge));
    const playerPotential = Math.max(playerOvr, Math.min(99, playerOvr + potentialHeadroom));
    const college = generateCollege();
    const personalityProfile = generatePersonalityProfile({ college, age: playerAge });
    const combineResults = simulateCombineResults(pos, ratings);
    const collegeStats = generateCollegeStats(pos, playerOvr, playerPotential);
    const playerName = eliteNames ? generateUniqueName(eliteNames) : generateName();
    const player = {
        id: U.id(),
        // Immutable identity — never recycled (see buildPlayerGuid).
        playerGuid: buildPlayerGuid({ name: playerName, pos }),
        name: playerName,
        pos: pos,
        age: playerAge,
        ratings: ratings,
        ovr: playerOvr,
        displayOvr: playerOvr, // Simplified calibration
        years: contractDetails.years,
        yearsTotal: contractDetails.years,
        baseAnnual: contractDetails.salary,
        signingBonus: 0,
        guaranteedPct: contractDetails.years > 0
          ? (contractDetails.guaranteed / (contractDetails.salary * contractDetails.years))
          : 0.5,
        contract: {
          ...CONTRACT_DEFAULT,
          ...contractDetails
        },
        injuryWeeksRemaining: 0,
        injuryWeeks: 0,
        fatigue: 0,
        morale: U.rand(70, 95),
        negotiationStatus: 'OPEN',
        lockoutWeeks: 0,
        devTrait: rollDevTrait(),
        xp: 0,
        ovrHistory: [],
        potential: playerPotential,
        isFollowed: false,
                depthOrder: 0,
        scoutStatus: { grade: calculateScoutGrade(playerOvr, playerPotential), fullyScouted: false },
        combineStats: generateCombineStats(ratings, pos),
        combineResults,
        collegeStats,
traits: generateTraits(pos, playerOvr),
        abilities: [],
        offers: [], // FA offers
        onTradeBlock: false,
        awards: [],
        honorsHistory: [],
        personality: generatePersonality(),
        personalityProfile,
        mentorship: { mentorId: null, menteeIds: [], maxMentees: 2 },
        face: generateFaceConfig(`player-${pos}-${playerAge}-${Date.now()}-${Math.random()}`),
        stats: {
          game: getZeroStats(),
          season: getZeroStats(),
          career: getZeroStats()
        },
        // careerStats: archived per-season stat lines (SeasonStatLine[]).
        // Populated by archiveSeason() in the worker at the end of each season.
        // Shape: { season, team, gamesPlayed, passYds, passTDs, ints, compPct,
        //          rushYds, rushTDs, receptions, recYds, recTDs,
        //          tackles, sacks, ffum, ovr }
        careerStats: [],
        history: [],
        college,
        trueOvr: playerOvr,
        scoutedOvr: U.clamp(playerOvr + U.rand(-15, 15), 40, 99),
        interviewReport: generateInterviewReport({ ratings, personalityProfile }),
        trueRatings: { ...ratings },
        visibleRatings: { ...ratings },
    };

    // Assign deterministic agent profile so new players always have agent data.
    player.agent           = generateDeterministicAgentProfile(player);
    player.negotiationState = { negotiationsFrozenUntilSeason: null };

    initProgressionStats(player);
    tagAbilities(player);

    return player;
}


// ============================================================================
// LEGACY & STATS (Simplified)
// ============================================================================

function initializePlayerLegacy(player) {
    if (!player.legacy) {
      player.legacy = { milestones: [], achievements: [], awards: {}, records: { team: [], league: [] }, metrics: {} };
    }
}

function updatePlayerGameLegacy(player, gameStats, gameContext) {
    initializePlayerLegacy(player);
    // ... Legacy logic can be expanded here
}

function updateAdvancedStats(player, seasonStats) {
    if (!player.stats.career) player.stats.career = getZeroStats();
    if (!player.stats.career.advanced) player.stats.career.advanced = {};

    // Calculate WAR
    if (calculateWARImpl) {
        seasonStats.war = calculateWARImpl(player, seasonStats);
    }
}

// ============================================================================
// ROOKIES
// ============================================================================

// NFL-shaped positional mix of a draft class (relative weights). K+P are ~2.5%
// combined and OL ~14%; the old uniform roll made K/P ~18% of every class.
const DRAFT_POSITION_WEIGHTS = Object.freeze({
    QB: 6, RB: 10, WR: 14, TE: 6, OL: 14, DL: 18, LB: 10, CB: 12, S: 8, K: 1.25, P: 1.25,
});

// Generated K/P prospects never exceed this OVR, so specialists cannot occupy
// top-of-class raw-OVR slots. Applies to prospects only, never to rostered vets.
const SPECIALIST_PROSPECT_OVR_CEILING = 78;

/**
 * Deterministic positional plan for a class: largest-remainder quotas from
 * DRAFT_POSITION_WEIGHTS, then shuffled with the seeded RNG so the draft slot
 * a position lands in is random but the class shares are fixed.
 */
function buildDraftPositionPlan(classSize) {
    const entries = Object.entries(DRAFT_POSITION_WEIGHTS);
    const total = entries.reduce((sum, [, w]) => sum + w, 0);
    const rows = entries.map(([pos, w]) => {
        const exact = (w / total) * classSize;
        return { pos, count: Math.floor(exact), rem: exact - Math.floor(exact) };
    });
    let missing = classSize - rows.reduce((sum, r) => sum + r.count, 0);
    rows.sort((a, b) => (b.rem - a.rem) || a.pos.localeCompare(b.pos));
    for (let i = 0; missing > 0; i = (i + 1) % rows.length, missing -= 1) rows[i].count += 1;
    const plan = [];
    for (const r of rows) for (let i = 0; i < r.count; i += 1) plan.push(r.pos);
    return U.shuffle(plan);
}

function generateDraftClass(year, options = {}) {
    const classSize = options.classSize || 250;
    const draftClass = [];
    const positionPlan = buildDraftPositionPlan(classSize);

    // Build a set of existing elite player names to avoid collisions
    const eliteNames = options.eliteNames || new Set();

    for (let i = 0; i < classSize; i++) {
        const pos = positionPlan[i];
        // Tier target OVR/potential by draft slot so the class isn't a flat roll.
        // Specialists are never blue-chip talent: their target band starts below the
        // first two rounds, so a K/P cannot take a top-32 raw-OVR slot.
        const isSpecialist = pos === 'K' || pos === 'P';
        const band = draftTargetForRank(isSpecialist ? Math.max(i + 1, 65) : i + 1);
        const targetOvr = U.rand(band.ovrMin, band.ovrMax);
        const rookie = makePlayer(pos, 21, targetOvr, eliteNames); // Rookies are young
        if ((pos === 'K' || pos === 'P') && rookie.ovr > SPECIALIST_PROSPECT_OVR_CEILING) {
            const excess = rookie.ovr - SPECIALIST_PROSPECT_OVR_CEILING;
            rookie.ratings.kickPower = U.clamp(rookie.ratings.kickPower - excess, 40, 99);
            rookie.ratings.kickAccuracy = U.clamp(rookie.ratings.kickAccuracy - excess, 40, 99);
            rookie.ovr = Math.min(SPECIALIST_PROSPECT_OVR_CEILING, calculateOvr(pos, rookie.ratings));
            rookie.displayOvr = rookie.ovr;
        }
        rookie.potential = U.clamp(U.rand(band.potMin, band.potMax), rookie.ovr, 99);
        rookie.year = year;
        rookie.draftId = i + 1;
        rookie.age = U.choice([21, 22, 23]);
        rookie.trueOvr = rookie.trueOvr ?? rookie.ovr;
        const scoutingRange = getScoutingRangeFromProfile({
          trueRating: rookie.trueOvr,
          scoutSkill: options?.scoutSkill ?? 68,
          scoutingLevel: options?.scoutingLevel ?? 1,
          scoutingBudget: options?.scoutingBudget ?? 1,
          fogStrength: options?.fogStrength ?? 55,
        });
        rookie.scoutedOvr = scoutingRange.estimated;
        rookie.scoutingReport = scoutingRange;
        rookie.devTrait = rollDevTrait();
        rookie.projectedRound = U.clamp(Math.ceil((100 - rookie.scoutedOvr) / 10), 1, 7);
        // Hidden variance: stamps hiddenDevTrait + hiddenTrueOvr (anchor rolled
        // from scoutedOvr with round-based spread) via the seeded RNG stream.
        applyDraftHiddenVariance(rookie, U.random);
        rookie.combineResults = simulateCombineResults(rookie.pos, rookie.ratings);
        rookie.collegeStats = generateCollegeStats(rookie.pos, rookie.trueOvr, rookie.potential);
        rookie.interviewReport = generateInterviewReport(rookie);
        rookie.trueRatings = { ...(rookie.ratings ?? {}) };
        rookie.visibleRatings = Object.fromEntries(
          Object.entries(rookie.trueRatings).map(([key, value]) => {
            if (typeof value !== 'number') return [key, value];
            const spread = Math.max(1, Math.round((scoutingRange.spread ?? 8) / 2));
            return [key, U.clamp(value + U.rand(-spread, spread), 35, 99)];
          })
        );
        rookie.collegeProductionScore = computeCollegeProductionScore(rookie.pos, rookie.collegeStats);
        draftClass.push(rookie);
        // If this rookie is elite, add them to the set too
        if (rookie.ovr > 80) eliteNames.add(rookie.name);
    }

    draftClass.sort((a, b) => b.ovr - a.ovr);
    return draftClass;
}

// ============================================================================
// EXPORTS
// ============================================================================

function applyStaffDevelopmentInfluence(baseDelta, staffBonuses = {}) {
    const dev = Number(staffBonuses?.developmentDelta ?? 0);
    const mentor = Number(staffBonuses?.mentorDelta ?? 0);
    return Number(baseDelta || 0) + (dev * 2.4) + (mentor * 1.8);
}

export {
    SKILL_TREES,
    initProgressionStats,
    calculateGameXP,
    addXP,
    applySkillTreeUpgrade,
    makePlayer,
    getZeroStats,
    generatePersonality,
    initializePlayerLegacy,
    updatePlayerGameLegacy,
    updateAdvancedStats,
    generateDraftClass,
    buildDraftPositionPlan,
    DRAFT_POSITION_WEIGHTS,
    SPECIALIST_PROSPECT_OVR_CEILING,
    calculateOvr,
    generateContract,
    generatePlayerRatings,
    tagAbilities,
    calculateMorale,
    calculateExtensionDemand,
    generateUniqueName,
    applyStaffDevelopmentInfluence,
};

/**
 * Calculates a player's morale based on team performance and their role.
 * @param {Object} player - Player object.
 * @param {Object} team - Team object (must have wins/losses).
 * @param {boolean} isStarter - Whether the player is a starter.
 * @returns {number} Morale value (0-100).
 */
function calculateMorale(player, team, isStarter = true) {
    if (!player || !team) return 50;

    // 1. Team Performance (Weight: 40%)
    const games = (team.wins || 0) + (team.losses || 0);
    const winPct = games > 0 ? team.wins / games : 0.5; // Default to .500 for new season

    // 0.0 -> -20, 1.0 -> +20
    let teamFactor = (winPct - 0.5) * 40;

    // 2. Personal/Role (Weight: 30%)
    // Deterministic base component (Player personality)
    const baseMorale = 75;

    // Personality Trait Check
    let traitFactor = 0;
    if (player.personality && player.personality.traits) {
        if (player.personality.traits.includes('Winner')) {
             // Winners care MORE about winning
             traitFactor = (winPct - 0.5) * 20;
        } else if (player.personality.traits.includes('Loyal')) {
             traitFactor = 5; // Always happier
        }
    }

    // Role Satisfaction
    // Starters are happier (+10), Bench players (-5)
    const roleFactor = isStarter ? 10 : -5;

    // Calculate final
    let morale = baseMorale + teamFactor + traitFactor + roleFactor;

    // Jitter (Deterministic based on ID to avoid flickering)
    // Use player.id as seed
    const idNum = parseInt(player.id, 36) || 0;
    const jitter = (idNum % 11) - 5; // -5 to +5
    morale += jitter;

    return Math.max(0, Math.min(100, Math.round(morale)));
}

/**
 * Calculate contract extension demand for a player.
 * @param {Object} player
 * @returns {Object} { years, baseAnnual, signingBonus, guaranteedPct }
 */
function calculateExtensionDemand(player, difficulty = 'Normal') {
    if (!player) return null;

    // Determine years based on age
    let years = 1;
    const age = player.age;
    if (age < 26) years = U.rand(4, 5);
    else if (age < 30) years = U.rand(3, 4);
    else if (age < 33) years = U.rand(2, 3);
    else years = 1;

    // Baseline market value for their OVR at the shared positional price; only the
    // salary is used (years are set by age above). Same RNG draws as a generated
    // contract. Extension should be slightly higher (retention premium).
    const baseline = drawContract(marketSalaryBand(player.ovr), getPositionalMultiplier(player.pos));

    // Apply Extension Premium & Difficulty Modifier
    let diffMult = 1.0;
    if (difficulty === 'Easy') diffMult = 0.9;
    if (difficulty === 'Hard') diffMult = 1.1;
    if (difficulty === 'Legendary') diffMult = 1.25;

    const personalityProfile = ensurePersonalityProfile(player);
    const personality = contractPersonalityModifier(personalityProfile);
    const premiumMult = 1.15 * diffMult * (personality.annualDemandMultiplier || 1);
    // Never below the $0.8M floor a free-agent ask has (contract-market.js).
    const baseAnnual = Math.max(0.8, Math.round(baseline.salary * premiumMult * 10) / 10);

    // Recalculate signing bonus based on new annual
    // Maintain similar bonus ratio as baseline
    const bonusRatio = (baseline.signingBonus / (baseline.baseAnnual * baseline.yearsTotal)) || 0.15;

    // Cap bonus ratio
    const safeBonusRatio = Math.min(bonusRatio, 0.4);

    const signingBonus = Math.round(baseAnnual * years * safeBonusRatio * 10) / 10;

    return {
        years,
        yearsTotal: years,
        baseAnnual,
        signingBonus,
        guaranteedPct: baseline.guaranteedPct || 0.5,
        holdoutRisk: personality.holdoutRisk,
    };
}

function calculateScoutGrade(ovr, pot) {
    const avg = (ovr + pot) / 2;
    if (avg >= 85) return "1st Round Talent";
    if (avg >= 75) return "Day 2 Starter";
    if (avg >= 65) return "Day 3 Project";
    return "Undrafted Free Agent";
}

function generateCombineStats(ratings, pos) {
    const combine = simulateCombineResults(pos, ratings);
    return `40-Yd: ${combine.fortyTime}s | Bench: ${combine.benchPress} | Vertical: ${combine.verticalLeap}"`;
}
