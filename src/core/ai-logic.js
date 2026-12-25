import { cache } from '../db/cache.js';
import { stableIdCompare, sameEntityId } from './referenceIntegrity.js';
import { Constants } from './constants.js';
import { Transactions } from '../db/index.js';
import { calculateExtensionDemand } from './player.js';
import { calculateLegacyOffensiveSchemeFit as calculateOffensiveSchemeFit, calculateLegacyDefensiveSchemeFit as calculateDefensiveSchemeFit } from './scheme-core.js';
import {
    scoreOffer,
    inferTeamDirection,
    buildDecisionTiming,
} from './contract-market.js';
import { buildAiTeamStrategy } from './aiTeamStrategy.js';
import NewsEngine from './news-engine.js';
import { getTeamContextForNegotiation } from './teamContext/negotiationContext.js';
import { evaluateContractOffer } from './contracts/negotiation.js';
import { isSignableFreeAgent } from './freeAgency/membership.js';
import { buildFaDecisionAsk, faContractTotal, faWeakFloorRatio } from './freeAgency/faMarketPricing.js';
import { checkFaRosterGuard } from './freeAgency/faRosterGuard.js';
import { compareLedgerOfferToDisplayedAsk } from './freeAgency/pendingOffers.js';
import { evaluateReSigningPriority } from './retention/reSigning.js';
import { buildFreeAgencyMarketAnalysis } from './freeAgency/freeAgencyMarketAnalysis.js';
import { buildContractFromMarket, evaluateContractMarket } from './contractModel.js';
import { repairLegacyPlayerContract, splitRosterCapHits } from './contracts/realisticContracts.js';
import { combineCapAmounts } from './contracts/capPrecision.js';
import { projectTeamPlayerCap, projectedCapRoomNextYearOf } from './contracts/playerCapProjection.js';
import { resolveFreeAgentSigning } from './contracts/rookieContractRules.js';
import { evaluatePendingOfferCapReservation } from './pendingOfferCapModel.js';
import { evaluatePlayerMarketRealism, normalizePositionGroup } from './marketRealismModel.js';
import { executeAIOffseasonCuts } from './roster/aiRosterCuts.js';
import {
    normalizePositionGroup as normalizeRosterGroup,
    POSITION_FLOOR as ROSTER_POSITION_FLOOR,
    getPositionCaps,
    countByPositionGroup,
} from './roster/positionCaps.js';
import { buildTeamCapSnapshot, getActiveCapHit } from './contracts/contractObligations.js';
import { canRestructure, computeRestructure, applyRestructure } from './contracts/restructureEngine.js';
import { executeAIOffseasonExtensions } from './retention/aiRetentionLogic.js';
import { calculateTeamDepthDeficiencies, getNeedLevelForPlayer, POSITION_NEED_LEVEL } from './trades/tradePositionalNeeds.js';
import { buildFranchiseTagContract, buildRFATenderContract, TENDER_CONFIG } from './contracts/tenderLogic.js';


export function buildSortedFreeAgentsMapForOffers(allPlayers = []) {
    const freeAgentsMap = {};
    for (const p of allPlayers) {
        if (isSignableFreeAgent(p)) {
            if (!freeAgentsMap[p.pos]) freeAgentsMap[p.pos] = [];
            freeAgentsMap[p.pos].push(p);
        }
    }
    for (const pos in freeAgentsMap) {
        freeAgentsMap[pos].sort((a, b) => ((b.ovr ?? 0) - (a.ovr ?? 0)) || stableIdCompare(a.id, b.id));
    }
    return freeAgentsMap;
}

function positionRank(pos, order) {
    const idx = order.indexOf(pos);
    return idx >= 0 ? idx : order.length;
}

/** A need multiplier below this is noise (K/P sit at ~1.01 on a full roster), not a real need. */
const FILL_NEED_THRESHOLD = 1.15;
/** Cut-down value shift by group: premium spots are kept, specialists go first. */
const CUTDOWN_POSITION_VALUE = Object.freeze({ QB: 12, OL: 6, DL: 6, CB: 4, WR: 3, K: -40, P: -40 });
const SPECIALIST_GROUPS = new Set(['K', 'P']);

/**
 * Roster target a fill is working toward. Before the cut to 53 (offseason,
 * draft, preseason) the 90-man row applies; once the regular season has begun
 * (or the caller says the cut already happened) the 53-man row applies.
 */
function resolveFillRosterTarget(meta, requested = null) {
    if (requested === 'offseason' || requested === 'regular') return requested;
    const phase = String(meta?.phase ?? '');
    return phase === 'regular' || phase === 'playoffs' ? 'regular' : 'offseason';
}

/**
 * Positions in the order a fill should shop them. A group is "needy" when its
 * need multiplier is >= FILL_NEED_THRESHOLD, or when the roster is under that
 * group's POSITION_FLOOR (a missing kicker reads as only ~1.08 on the strategy
 * scale, but it is a real hole). Needy groups come first, strongest need first;
 * a floor hole ranks just above the threshold, so a stronger real need still wins.
 */
function buildFillPositionOrder(needs, roster = []) {
    const counts = countByPositionGroup(roster);
    const effective = {};
    for (const pos of Object.keys(needs)) effective[pos] = Number(needs[pos] ?? 0);
    for (const [group, floor] of Object.entries(ROSTER_POSITION_FLOOR)) {
        const deficit = floor - (counts[group] ?? 0);
        if (deficit > 0) effective[group] = Math.max(effective[group] ?? 0, FILL_NEED_THRESHOLD + 0.01 * deficit);
    }
    const needy = Object.keys(effective)
        .filter((pos) => effective[pos] >= FILL_NEED_THRESHOLD)
        .sort((a, b) => (effective[b] - effective[a]) || a.localeCompare(b));
    return [...needy, ...Constants.POSITIONS.filter((pos) => !needy.includes(pos))];
}

/**
 * Cap handling for a fill. A spare kicker/punter beyond the roster-target cap is
 * never signed (hard). Any other group already at its cap is shopped last: a
 * legal roster beats a soft cap, so such a player is still available when
 * nothing else can complete the roster.
 */
function makePositionCapGate(roster, rosterTarget) {
    const caps = getPositionCaps(rosterTarget);
    const counts = countByPositionGroup(roster);
    const capped = (player) => {
        const group = normalizeRosterGroup(player?.pos);
        const cap = caps[group];
        return cap != null && (counts[group] ?? 0) >= cap;
    };
    return {
        capped,
        allowed: (player) => !(SPECIALIST_GROUPS.has(normalizeRosterGroup(player?.pos)) && capped(player)),
    };
}

export function buildMinimumRosterContract(player = {}, team = {}, context = {}) {
    const year = Number(context.year ?? context.currentYear ?? context.seasonYear ?? 0);
    const market = evaluateContractMarket(player, {
        team,
        strategy: context.strategy,
        teamCapRoom: context.capRoom ?? team?.capRoom,
        capRoom: context.capRoom ?? team?.capRoom,
        positionalNeed: context.needMultiplier ?? 1,
    });
    // Replacement-level players may take the league minimum. Every higher tier
    // retains the canonical market model's term, salary and bonus; roster need
    // never reprices an elite player as minimum-cost depth.
    const replacementLevel = market.marketTier === 'replacement level';
    const years = replacementLevel ? 1 : Math.max(1, Number(market.suggestedYears ?? 1));
    const annual = replacementLevel ? Number(Constants.SALARY_CAP.MIN_CONTRACT) : Number(market.suggestedAnnual);
    const signingBonus = replacementLevel ? 0 : Number(market.signingBonus ?? 0);
    const contract = {
        ...buildContractFromMarket(
            { ...market, suggestedAnnual: annual, suggestedYears: years, signingBonus },
            { startYear: year, signedYear: year },
        ),
        yearsRemaining: years,
        restructureCount: 0,
        restructureHistory: [],
        restructured: false,
        restructureSavings: 0,
        restructureOriginalBase: null,
        restructureOriginalBonus: null,
        restructureYear: null,
        tag: null,
        tender: null,
        franchiseTag: null,
        rfaTender: null,
    };
    // An unsigned undrafted rookie can only sign his 3-year UDFA contract, so
    // roster-fill planning prices him at that contract's real cap hit.
    return resolveFreeAgentSigning(player, contract, { meta: context.meta ?? cache.getMeta?.() ?? null }).contract;
}

function minimumRosterCapHit() {
    return Number(buildContractFromMarket({
        suggestedAnnual: Constants.SALARY_CAP.MIN_CONTRACT,
        suggestedYears: 1,
        signingBonus: 0,
    }).baseAnnual);
}

function buildRosterReadySnapshot(team, roster, {
    legalCap,
    targetBuffer = 0,
    rosterCompletionReserve = null,
    reserveRosterCount = roster.length,
    actualCompletionProjection = null,
} = {}) {
    const cap = buildTeamCapSnapshot({ team, roster, salaryCap: legalCap, targetBuffer });
    const missingRosterSlots = Math.max(0, Constants.ROSTER_LIMITS.REGULAR_SEASON - roster.length);
    const requiredMinimumRoom = Math.round(missingRosterSlots * minimumRosterCapHit() * 100) / 100;
    const hasActualReserve = rosterCompletionReserve !== null
        && rosterCompletionReserve !== undefined
        && Number.isFinite(Number(rosterCompletionReserve))
        && Number(rosterCompletionReserve) >= 0;
    const initialMissingSlots = Math.max(0, Constants.ROSTER_LIMITS.REGULAR_SEASON - Number(reserveRosterCount));
    const releaseCreatedSlots = Math.max(0, missingRosterSlots - initialMissingSlots);
    const hasActualProjection = actualCompletionProjection !== null;
    const requiredRosterCompletionRoom = hasActualProjection
        ? (actualCompletionProjection.feasible ? actualCompletionProjection.cost : Number.POSITIVE_INFINITY)
        : hasActualReserve
        ? Math.round((Number(rosterCompletionReserve) + releaseCreatedSlots * minimumRosterCapHit()) * 100) / 100
        : requiredMinimumRoom;
    const rosterReadyCommitted = roster.reduce((sum, p) => sum + getActiveCapHit(p), 0) + cap.deadCap + requiredRosterCompletionRoom;
    return {
        ...cap,
        projectedRosterCount: roster.length,
        missingRosterSlots,
        requiredMinimumRoom,
        requiredRosterCompletionRoom,
        rosterCompletionReserveSource: hasActualProjection ? 'actual_projection'
            : hasActualReserve ? 'actual_completion' : 'minimum_fallback',
        actualCompletionOfferCount: hasActualProjection ? actualCompletionProjection.candidateCount : null,
        rosterReadyCommitted,
        isRosterReadyCompliant: rosterReadyCommitted <= Number(legalCap),
        isRosterReadyWithinPlanningTarget: rosterReadyCommitted <= Number(cap.targetCommitted),
    };
}

function actualCompletionOffers(offers) {
    return offers
        .map(({ player, contract }) => ({
            playerId: player?.id,
            capHit: Number(getActiveCapHit({ ...player, contract }) ?? 0),
        }))
        .filter(({ capHit }) => Number.isFinite(capHit) && capHit >= 0)
        .sort((a, b) => (a.capHit - b.capHit) || stableIdCompare(a.playerId, b.playerId));
}

function cheapestActualCompletion(sortedOffers, slots, excludedPlayerId = null) {
    const required = Math.max(0, Number(slots) || 0);
    if (required === 0) return { feasible: true, cost: 0, candidateCount: 0 };

    const remaining = sortedOffers.filter(({ playerId }) => stableIdCompare(playerId, excludedPlayerId) !== 0);
    const completion = remaining.slice(0, required);
    const cost = Math.round(completion.reduce((sum, row) => sum + row.capHit, 0) * 100) / 100;
    return {
        feasible: completion.length === required,
        cost,
        candidateCount: remaining.length,
    };
}

function buildActualCompletionProjection({ players, team, roster, meta, slots, excludedPlayerIds = null }) {
    const strategy = buildAiTeamStrategy({
        team,
        roster,
        league: { year: meta?.year, phase: meta?.phase },
        phase: meta?.phase,
        year: meta?.year,
    });
    const needs = AiLogic.calculateTeamNeedsFromRoster(team, roster, meta);
    const offers = players
        .filter((player) => !(excludedPlayerIds instanceof Set
            && [...excludedPlayerIds].some((id) => stableIdCompare(id, player?.id) === 0)))
        .filter((player) => Number(player?.__projectedReleaseFromTeamId) !== Number(team?.id))
        .filter((player) => isSignableFreeAgent(player) || player.__projectedRelease)
        .map((player) => ({
            player,
            contract: buildMinimumRosterContract(player, team, {
                year: meta?.year,
                strategy,
                capRoom: team?.capRoom,
                needMultiplier: needs?.[player?.pos] ?? 1,
            }),
        }));
    return cheapestActualCompletion(actualCompletionOffers(offers), slots);
}

/**
 * The signed player's contract in the canonical form a save reload produces:
 * the nested contract is the authority and the legacy flat mirrors
 * (baseAnnual, signingBonus, years, yearsTotal, guaranteedPct) match it.
 * Writing only the nested contract left the free agent's old asking terms in
 * the flat fields, so views showed one contract this session and the load
 * repair rebuilt another after reload.
 */
function canonicalSignedContract(player = {}, contract = {}) {
    const repaired = repairLegacyPlayerContract({
        ...player,
        contract,
        baseAnnual: contract.baseAnnual,
        signingBonus: contract.signingBonus,
        years: contract.yearsRemaining ?? contract.years,
        yearsTotal: contract.yearsTotal ?? contract.years,
        guaranteedPct: contract.guaranteedPct,
    });
    return {
        // Keep the contract's own metadata (startYear, signedYear, restructure
        // and tag fields); only the core terms take the normalized values.
        contract: { ...contract, ...repaired.contract },
        baseAnnual: repaired.baseAnnual,
        signingBonus: repaired.signingBonus,
        years: repaired.years,
        yearsTotal: repaired.yearsTotal,
        guaranteedPct: repaired.guaranteedPct,
    };
}

function minimumRosterSigningPatch(contract, player = {}) {
    const signing = resolveFreeAgentSigning(player, contract, { meta: cache.getMeta?.() ?? null });
    const canonical = canonicalSignedContract(player, signing.contract);
    return {
        teamId: undefined,
        status: 'active',
        offers: [],
        ...signing.playerPatch,
        ...canonical,
        contractYearsLeft: canonical.contract.yearsRemaining ?? canonical.contract.years,
        tag: null,
        tender: null,
        franchiseTag: null,
        rfaTender: null,
        restructureCount: 0,
        restructureHistory: [],
        restructured: false,
        restructureSavings: 0,
        restructureOriginalBase: null,
        restructureOriginalBonus: null,
        restructureYear: null,
    };
}

const MINIMUM_ROSTER_SIGNING_KEYS = Object.freeze([
    'teamId', 'status', 'offers', 'contract', 'contractYearsLeft', 'tag',
    'baseAnnual', 'signingBonus', 'years', 'yearsTotal', 'guaranteedPct',
    'tender', 'franchiseTag', 'rfaTender', 'restructureCount',
    'restructureHistory', 'restructured', 'restructureSavings',
    'restructureOriginalBase', 'restructureOriginalBonus', 'restructureYear',
]);

function restoreMinimumRosterPlayerPatch(snapshot = {}) {
    const patch = { ...snapshot };
    for (const key of MINIMUM_ROSTER_SIGNING_KEYS) {
        if (!(key in snapshot)) patch[key] = undefined;
    }
    return patch;
}

/**
 * Cap used by the greedy roster-floor fill: never more than the team's own
 * current capTotal. Before the rollover the economy already carries next
 * season's (higher) cap while team.capTotal is still this season's, and
 * spending against the economy figure would push the team over its real cap.
 */
function resolveFillCap(team = {}, meta = {}) {
    const live = resolveLiveCapForMinimumRoster(team, meta);
    const own = Number(team?.capTotal);
    return Number.isFinite(own) && own > 0 ? Math.min(live, own) : live;
}

function resolveLiveCapForMinimumRoster(team = {}, meta = {}) {
    const economyCap = Number(meta?.economy?.currentSalaryCap);
    if (Number.isFinite(economyCap) && economyCap > 0) return economyCap;
    const teamCap = Number(team?.capTotal);
    if (Number.isFinite(teamCap) && teamCap > 0) return teamCap;
    return Constants.SALARY_CAP.HARD_CAP;
}

function minimumRosterCandidateCount(team, roster, meta) {
    const legalCap = resolveLiveCapForMinimumRoster(team, meta);
    const cap = buildTeamCapSnapshot({ team, roster, salaryCap: legalCap });
    const needs = AiLogic.calculateTeamNeedsFromRoster(team, roster, meta);
    const strategy = buildAiTeamStrategy({
        team,
        roster,
        league: { year: meta?.year, phase: meta?.phase },
        phase: meta?.phase,
        year: meta?.year,
    });
    return cache.getAllPlayers().filter((player) => {
        if (!isSignableFreeAgent(player)) return false;
        const contract = buildMinimumRosterContract(player, team, {
            year: meta?.year,
            strategy,
            capRoom: cap.capRoom,
            needMultiplier: needs?.[player?.pos] ?? 1,
        });
        const projected = buildTeamCapSnapshot({
            team,
            roster: [...roster, { ...player, teamId: team.id, status: 'active', contract }],
            salaryCap: legalCap,
        });
        return projected.isLegallyCompliant !== false;
    }).length;
}

class AiLogic {
    static NEED_GROUP_TO_POS = Object.freeze({
        QB: ['QB'],
        RB: ['RB'],
        WR: ['WR'],
        TE: ['TE'],
        OL: ['OL', 'OT', 'OG', 'C', 'G', 'T'],
        DL_EDGE: ['DL', 'DE', 'DT', 'EDGE', 'NT'],
        LB: ['LB', 'MLB', 'OLB'],
        CB: ['CB'],
        S: ['S', 'SS', 'FS'],
        K: ['K'],
        P: ['P'],
    });

    static _teamNeedsFromStrategy(strategy = null) {
        const needs = {};
        Constants.POSITIONS.forEach((pos) => { needs[pos] = 1.0; });
        if (!strategy || !Array.isArray(strategy.positionalNeeds)) return needs;

        const sevWeight = { critical: 1.0, high: 0.7, medium: 0.45, low: 0.2 };
        for (const row of strategy.positionalNeeds) {
            const group = String(row?.positionGroup ?? '');
            const priority = Number(row?.priority ?? 0);
            const severity = String(row?.severity ?? 'low').toLowerCase();
            const positions = AiLogic.NEED_GROUP_TO_POS[group] ?? [group];
            const multiplier = 1 + ((priority / 100) * (sevWeight[severity] ?? 0.2));
            for (const pos of positions) {
                if (pos in needs) needs[pos] = Math.max(needs[pos], Number(multiplier.toFixed(2)));
            }
        }
        return needs;
    }

    /**
     * Dead-money grace below zero. A team may sit at most this far below the
     * hard cap to absorb dead cap from cuts; any transaction that would drive
     * capRoom below `-DEAD_CAP_ALLOWANCE` must be rejected by the caller.
     */
    static DEAD_CAP_ALLOWANCE = 20;

    /**
     * Single salary-cap authority. Reads the live league economy cap, falling
     * back to the constant hard cap. Replaces the old `?? 255` magic number.
     */
    static _getSalaryCap() {
        const meta = cache.getMeta();
        const economyCap = Number(meta?.economy?.currentSalaryCap);
        if (Number.isFinite(economyCap) && economyCap > 0) return economyCap;
        return Constants.SALARY_CAP.HARD_CAP;
    }

    /**
     * Update a team's cap space based on current contracts.
     * Mirrors logic in worker.js but available for AI moves.
     *
     * @returns {{ok:boolean, capRoom:number, capUsed:number, floor:number, error?:string}}
     *   `ok` is false when the recomputed capRoom is below the dead-cap floor;
     *   callers committing a transaction must treat `ok === false` as a rejection.
     */
    static updateTeamCap(teamId) {
        // One cap authority: the same player-cap charges the worker's
        // recalculateTeamCap writes (active player cap hits + dead money).
        // Staff salaries are a team operating expense, never player cap.
        const players = cache.getPlayersByTeam(teamId);
        // Veteran hits on the $0.01M pipeline, scheduled rookie hits at
        // whole-dollar precision (same split as calculateTeamPayroll).
        const { legacy: legacyPlayerPayroll, exact: rookiePayroll } = splitRosterCapHits(players, (p) => Number(getActiveCapHit(p) ?? 0));
        const team = cache.getTeam(teamId);
        if (!team) return { ok: false, capRoom: 0, capUsed: 0, floor: -AiLogic.DEAD_CAP_ALLOWANCE, error: 'Team not found' };

        const capTotal = team.capTotal ?? AiLogic._getSalaryCap();
        const deadCap  = Math.max(0, Number(team.deadCap ?? 0));
        const legacyCapUsed = legacyPlayerPayroll + deadCap;
        const capUsed = combineCapAmounts(Math.round(legacyCapUsed * 100) / 100, rookiePayroll);
        const capRoom = combineCapAmounts(Math.round((capTotal - legacyCapUsed) * 100) / 100, -rookiePayroll);
        const floor = -AiLogic.DEAD_CAP_ALLOWANCE;
        const meta = cache.getMeta();
        const playerCapProjection = projectTeamPlayerCap({
            roster: players,
            capLimit: capTotal,
            deadCap,
            deadMoneyNextYear: team.deadMoneyNextYear ?? 0,
            economy: meta?.economy ?? null,
            season: Number(meta?.year ?? 0),
        });
        cache.updateTeam(teamId, {
            capUsed,
            capRoom,
            playerPayroll: combineCapAmounts(Math.round(legacyPlayerPayroll * 100) / 100, rookiePayroll),
            playerCapProjection,
            projectedCapRoomNextYear: projectedCapRoomNextYearOf(playerCapProjection),
        });

        if (capRoom < floor) {
            console.warn(`[AiLogic] Team ${teamId} capRoom ${capRoom} is below dead-cap floor ${floor}.`);
            return { ok: false, capRoom, capUsed, floor, error: 'Salary cap exceeded' };
        }
        return { ok: true, capRoom, capUsed, floor };
    }

    /**
     * Minimum players to keep at each position during AI cutdowns so a team can
     * never cut its only kicker/punter (or its QB/OL depth) purely on score.
     */
    static POSITION_FLOOR = ROSTER_POSITION_FLOOR;

    /**
     * True if cutting `player` would drop the team to (or below) the minimum
     * number of players at his position, given the current roster.
     */
    static isLastAtPosition(roster, player) {
        const pos = normalizeRosterGroup(player?.pos);
        if (!pos) return false;
        const floor = AiLogic.POSITION_FLOOR[pos] ?? 1;
        const count = (roster ?? []).filter((p) => normalizeRosterGroup(p?.pos) === pos).length;
        return count <= floor;
    }

    /**
     * Execute AI Roster Cutdowns for Preseason.
     * Forces all AI teams to cut down to 53 players.
     */
    static async executeAICutdowns({
        includeUserTeam = false,
        transactionSink = null,
        releasedPlayerIdsByTeam = null,
    } = {}) {
        const meta = cache.getMeta();
        const userTeamId = meta.userTeamId;
        const allTeams = cache.getAllTeams().slice().sort((a, b) => stableIdCompare(a?.id, b?.id));
        const limit = Constants.ROSTER_LIMITS.REGULAR_SEASON;
        const conflicts = [];

        for (const team of allTeams) {
            // Skip user team (they normally cut manually). In headless/batch
            // simulation there is no interactive user, so callers may opt the
            // user team in via includeUserTeam so the season can still start.
            if (!includeUserTeam && team.id === userTeamId) continue;

            const roster = cache.getPlayersByTeam(team.id).slice().sort((a, b) => stableIdCompare(a?.id, b?.id));

            // Value = OVR * 2 + Potential + youth, shifted by positional value so a
            // spare specialist never outranks real depth. Positions are grouped
            // (OT/OG/C -> OL ...) before any floor or cap is counted.
            const scoredPlayers = roster.map((p) => {
                const group = normalizeRosterGroup(p.pos);
                let score = (p.ovr ?? 0) * 2 + (p.potential ?? p.ovr ?? 0);
                if ((p.age ?? 30) < 25) score += 10;
                score += CUTDOWN_POSITION_VALUE[group] ?? 0;
                return { ...p, _group: group, _cutScore: score };
            });
            scoredPlayers.sort((a, b) => (a._cutScore - b._cutScore) || stableIdCompare(a?.id, b?.id));

            const caps = getPositionCaps('regular');
            const posCounts = countByPositionGroup(roster);
            const toCut = [];
            const cutIds = new Set();
            const cutPlayer = (p) => {
                toCut.push(p);
                cutIds.add(p.id);
                posCounts[p._group] -= 1;
            };

            // A cap only binds when a legal roster can still be reached under it: if
            // the per-group caps leave fewer than `limit` players (e.g. a roster of
            // one position), only the specialist cap (1 K / 1 P) is enforced outright
            // and over-cap groups are merely cut first.
            const capacity = Object.entries(posCounts)
                .reduce((sum, [group, count]) => sum + Math.min(count, caps[group] ?? count), 0);
            const enforceAllCaps = capacity >= limit;

            // Pass 1 — 53-man caps: shed surplus beyond each group's regular-season
            // cap, lowest value first, never below the floor. Runs even when the
            // roster is already <= 53, so a 2 K / 2 P roster carried over from the
            // 90-man offseason row is trimmed here (the fill that follows refills).
            for (const p of scoredPlayers) {
                const cap = caps[p._group];
                if (cap == null) continue;
                if (!enforceAllCaps && p._group !== 'K' && p._group !== 'P') continue;
                if ((posCounts[p._group] ?? 0) > cap
                    && (posCounts[p._group] ?? 0) > (AiLogic.POSITION_FLOOR[p._group] ?? 1)) {
                    cutPlayer(p);
                }
            }

            // Pass 2 — roster limit: over-cap groups first, then lowest value, never
            // below a floor. If floors alone cannot reach the limit the conflict is
            // reported, not forced.
            while (roster.length - toCut.length > limit) {
                let pick = null;
                for (const p of scoredPlayers) {
                    if (cutIds.has(p.id)) continue;
                    if ((posCounts[p._group] ?? 0) <= (AiLogic.POSITION_FLOOR[p._group] ?? 1)) continue;
                    const over = (posCounts[p._group] ?? 0) > (caps[p._group] ?? Infinity);
                    const rank = [over ? 0 : 1, p._cutScore];
                    if (!pick || rank[0] < pick.rank[0] || (rank[0] === pick.rank[0] && rank[1] < pick.rank[1])) pick = { p, rank };
                }
                if (!pick) break;
                cutPlayer(pick.p);
            }
            if (roster.length - toCut.length > limit) {
                const conflict = {
                    teamId: team.id,
                    abbr: team.abbr ?? null,
                    rosterCount: roster.length - toCut.length,
                    limit,
                    reason: 'positional_floors_prevent_cut_to_limit',
                };
                conflicts.push(conflict);
                console.warn(`[AiLogic] ${team.abbr ?? team.id} cannot reach ${limit} without cutting below a positional floor (${conflict.rosterCount} left).`);
            }

            for (const p of toCut) {
                // Calculate Dead Cap (post-June 1 rules for preseason)
                const c = p.contract;
                const annualBonus = (c?.signingBonus ?? 0) / (c?.yearsTotal || 1);
                const yearsRemaining = c?.years || 1;
                const currentYearDead = annualBonus;
                const futureYearsDead = annualBonus * Math.max(0, yearsRemaining - 1);

                // Update Cache (Release)
                cache.updatePlayer(p.id, { teamId: null, status: 'free_agent' });
                if (releasedPlayerIdsByTeam instanceof Map) {
                    let releasedIds = releasedPlayerIdsByTeam.get(team.id);
                    if (!(releasedIds instanceof Set)) {
                        releasedIds = new Set();
                        releasedPlayerIdsByTeam.set(team.id, releasedIds);
                    }
                    releasedIds.add(p.id);
                }

                // Update Team Dead Cap (Preseason cutdowns are post-June 1)
                const freshTeam = cache.getTeam(team.id);
                if (currentYearDead > 0) {
                    cache.updateTeam(team.id, { deadCap: (freshTeam.deadCap ?? 0) + currentYearDead });
                }
                if (futureYearsDead > 0) {
                    cache.updateTeam(team.id, { deadMoneyNextYear: (freshTeam.deadMoneyNextYear ?? 0) + futureYearsDead });
                }

                // Log Transaction
                const releaseTransaction = {
                    type: 'RELEASE',
                    seasonId: meta.currentSeasonId,
                    week: meta.currentWeek,
                    teamId: team.id,
                    details: { playerId: p.id, deadCap: currentYearDead }
                };
                if (Array.isArray(transactionSink)) transactionSink.push(releaseTransaction);
                else await Transactions.add(releaseTransaction);
            }

            // Re-calc active cap (roster changed)
            this.updateTeamCap(team.id);
        }
        return { conflicts };
    }

    /**
     * Deterministic minimum-roster reconciliation for AI/headless rollover.
     * This is a last-mile safety pass after offseason churn: it only fills
     * under-minimum rosters from the existing free-agent pool and never cuts or
     * restructures players.
     */
    static async ensureMinimumRosters({
        includeUserTeam = false,
        minimum = Constants.ROSTER_LIMITS.REGULAR_SEASON,
        transactionSink = null,
        searchMaxStates = null,
        releasedPlayerIdsByTeam = null,
        teamIds = null,
        rosterTarget = null,
    } = {}) {
        const meta = cache.getMeta();
        const fillTarget = resolveFillRosterTarget(meta, rosterTarget);
        const userTeamId = meta?.userTeamId;
        // Optional scope: reconcile only these teams (one-team searches stay
        // linear in the deficit; the shared multi-team search does not).
        const teamScope = Array.isArray(teamIds) ? new Set(teamIds.map((tid) => String(tid))) : null;
        const teams = cache.getAllTeams()
            .filter((team) => includeUserTeam || Number(team.id) !== Number(userTeamId))
            .filter((team) => !teamScope || teamScope.has(String(team.id)))
            .sort((a, b) => stableIdCompare(a?.id, b?.id));
        const underfilled = teams.filter((team) => cache.getPlayersByTeam(team.id).length < minimum);
        const projectedRosters = new Map(underfilled.map((team) => [team.id, cache.getPlayersByTeam(team.id)]));
        const availablePlayers = cache.getAllPlayers()
            .filter((player) => isSignableFreeAgent(player))
            .sort((a, b) => stableIdCompare(a?.id, b?.id));
        const initialMissingSlots = underfilled.reduce(
            (sum, team) => sum + Math.max(0, minimum - cache.getPlayersByTeam(team.id).length), 0,
        );
        const candidateEquivalenceKey = new Map();
        const equivalentCounts = new Map();
        for (const player of availablePlayers) {
            const { id, teamId, status, contract, offers, ...traits } = player ?? {};
            const eligibleTeamIds = underfilled
                .filter((team) => {
                    const excludedIds = releasedPlayerIdsByTeam instanceof Map
                        ? releasedPlayerIdsByTeam.get(team.id)
                        : null;
                    return !(excludedIds instanceof Set
                        && [...excludedIds].some((excludedId) => stableIdCompare(excludedId, id) === 0));
                })
                .map((team) => String(team.id));
            const signature = JSON.stringify({ traits, eligibleTeamIds });
            candidateEquivalenceKey.set(id, signature);
            equivalentCounts.set(signature, (equivalentCounts.get(signature) ?? 0) + 1);
        }
        const candidateRows = (team, roster, available, affordableOnly = true) => {
            const freshTeam = cache.getTeam(team.id) ?? team;
            const legalCap = resolveLiveCapForMinimumRoster(freshTeam, meta);
            const cap = buildTeamCapSnapshot({ team: freshTeam, roster, salaryCap: legalCap });
            const liveRoster = cache.getPlayersByTeam(team.id);
            const sameAsLiveRoster = liveRoster.length === roster.length
                && liveRoster.every((player, index) => String(player?.id) === String(roster[index]?.id));
            const needs = sameAsLiveRoster
                ? AiLogic.calculateTeamNeeds(team.id)
                : AiLogic.calculateTeamNeedsFromRoster(freshTeam, roster, meta);
            const positionOrder = buildFillPositionOrder(needs, roster);
            const capGate = makePositionCapGate(roster, fillTarget);
            const cappedAvailable = available.filter((player) => capGate.allowed(player));
            const strategy = buildAiTeamStrategy({
                team: freshTeam,
                roster,
                league: { year: meta?.year, phase: meta?.phase },
                phase: meta?.phase,
                year: meta?.year,
            });
            const excludedIds = releasedPlayerIdsByTeam instanceof Map
                ? releasedPlayerIdsByTeam.get(team.id)
                : null;
            const rows = cappedAvailable.filter((player) => !(excludedIds instanceof Set
                && [...excludedIds].some((id) => stableIdCompare(id, player.id) === 0))).map((player) => {
                const contract = buildMinimumRosterContract(player, freshTeam, {
                    year: meta?.year,
                    strategy,
                    capRoom: cap.capRoom,
                    needMultiplier: needs?.[player?.pos] ?? 1,
                });
                const projectedPlayer = { ...player, teamId: team.id, status: 'active', contract };
                const projectedCap = buildTeamCapSnapshot({
                    team: freshTeam,
                    roster: [...roster, projectedPlayer],
                    salaryCap: legalCap,
                });
                return { player, contract, projectedPlayer, projectedCap };
            }).filter((row) => row.contract && (!affordableOnly
                || (Number(getActiveCapHit(row.projectedPlayer) ?? 0) <= Number(cap.capRoom ?? 0) + 0.01
                    && row.projectedCap?.isLegallyCompliant !== false)))
              .sort((a, b) => {
                  const capDelta = (capGate.capped(a.player) ? 1 : 0) - (capGate.capped(b.player) ? 1 : 0);
                  if (capDelta !== 0) return capDelta;
                  const posDelta = positionRank(normalizeRosterGroup(a.player?.pos), positionOrder) - positionRank(normalizeRosterGroup(b.player?.pos), positionOrder);
                  if (posDelta !== 0) return posDelta;
                  return (Number(b.player?.ovr ?? 0) - Number(a.player?.ovr ?? 0))
                      || stableIdCompare(a.player?.id, b.player?.id);
              });
            // Equivalent rows are limited only after this team's command-local
            // exclusions and canonical offer generation. An ineligible own cut
            // therefore cannot consume the slot of an otherwise identical FA.
            // Include the generated contract so market-distinct players are
            // never collapsed merely because their visible traits match.
            const equivalentRowsKept = new Map();
            return rows.filter((row) => {
                const signature = JSON.stringify({
                    candidate: candidateEquivalenceKey.get(row.player?.id),
                    contract: row.contract,
                });
                const kept = equivalentRowsKept.get(signature) ?? 0;
                if (kept >= initialMissingSlots) return false;
                equivalentRowsKept.set(signature, kept + 1);
                return true;
            });
        };

        // Emergency roster deficits are normally tiny. This deterministic DFS
        // searches only the current deficit and existing signable pool, while
        // recomputing team-specific needs and canonical offers after each
        // projected signing. Most-constrained-first ordering prunes shared-pool
        // conflicts without changing a team's preference order.
        const runCompletionSearch = ({ affordableOnly, acceptPlan = null, maxStates = 20000 }) => {
          const diagnostics = { exploredStates: 0, memoHits: 0, lowerBoundPrunes: 0, exhausted: false };
          const failedStates = new Set();
          const stateSignature = (rosters) => underfilled.map((team) => {
            const originalIds = new Set((projectedRosters.get(team.id) ?? []).map((player) => String(player.id)));
            const additions = (rosters.get(team.id) ?? [])
                .filter((player) => !originalIds.has(String(player.id)))
                .map((player) => {
                    const equivalenceKey = candidateEquivalenceKey.get(player.id);
                    const identity = equivalenceKey && (equivalentCounts.get(equivalenceKey) ?? 0) > 1
                        ? equivalenceKey
                        : String(player.id);
                    return `${identity}:${Number(getActiveCapHit(player) ?? 0).toFixed(2)}`;
                })
                .sort();
            return `${team.id}=${additions.join(',')}`;
          }).join('|');
          const findCompletion = (rosters, available, plan) => {
            diagnostics.exploredStates += 1;
            if (diagnostics.exploredStates > maxStates) {
                diagnostics.exhausted = true;
                return null;
            }
            const stateKey = stateSignature(rosters);
            if (failedStates.has(stateKey)) {
                diagnostics.memoHits += 1;
                return null;
            }
            const remainingSlots = underfilled.reduce(
                (sum, team) => sum + Math.max(0, minimum - (rosters.get(team.id)?.length ?? 0)), 0,
            );
            if (remainingSlots === 0) {
                if (!acceptPlan || acceptPlan(plan)) return plan;
                failedStates.add(stateKey);
                return null;
            }
            if (available.length < remainingSlots) return null;

            // Every canonical emergency offer costs at least the league minimum.
            // This cheap necessary-condition check prevents large, obviously
            // insolvent rosters from entering the combinatorial search at all.
            if (affordableOnly && underfilled.some((team) => {
                const roster = rosters.get(team.id) ?? [];
                const deficit = Math.max(0, minimum - roster.length);
                if (deficit === 0) return false;
                const freshTeam = cache.getTeam(team.id) ?? team;
                const cap = buildTeamCapSnapshot({
                    team: freshTeam,
                    roster,
                    salaryCap: resolveLiveCapForMinimumRoster(freshTeam, meta),
                });
                return Number(cap.capRoom ?? 0) + 0.01 < deficit * minimumRosterCapHit();
            })) {
                diagnostics.lowerBoundPrunes += 1;
                return null;
            }

            const demands = underfilled.map((team) => {
                const roster = rosters.get(team.id) ?? [];
                return { team, roster, deficit: Math.max(0, minimum - roster.length), rows: candidateRows(team, roster, available, affordableOnly) };
            }).filter((row) => row.deficit > 0)
              .sort((a, b) => (a.rows.length - b.rows.length)
                  || (b.deficit - a.deficit)
                  || stableIdCompare(a.team?.id, b.team?.id));
            const demand = demands[0];
            if (!demand || demand.rows.length < demand?.deficit) {
                failedStates.add(stateKey);
                return null;
            }
            const rows = affordableOnly ? demand.rows : [...demand.rows].sort((a, b) => {
                const aHit = Number(getActiveCapHit(a.projectedPlayer) ?? 0);
                const bHit = Number(getActiveCapHit(b.projectedPlayer) ?? 0);
                return (aHit - bHit) || stableIdCompare(a.player?.id, b.player?.id);
            });
            for (const row of rows) {
                const nextRosters = new Map(rosters);
                nextRosters.set(demand.team.id, [...demand.roster, row.projectedPlayer]);
                const nextAvailable = available.filter((player) => String(player.id) !== String(row.player.id));
                const result = findCompletion(nextRosters, nextAvailable, [
                    ...plan,
                    { teamId: demand.team.id, playerId: row.player.id, contract: row.contract, projectedCapRoom: row.projectedCap?.capRoom },
                ]);
                if (result) return result;
                if (diagnostics.exhausted) return null;
            }
            failedStates.add(stateKey);
            return null;
          };
          return { plan: findCompletion(projectedRosters, availablePlayers, []), diagnostics };
        };

        const affordableSearch = runCompletionSearch({
            affordableOnly: true,
            maxStates: Number(searchMaxStates?.affordable ?? 20000),
        });
        const plan = affordableSearch.plan;
        const failures = [];
        const signedByTeam = [];
        const completionCandidateIdsByTeam = new Map();
        const recoveryReserveByTeam = new Map();
        const recoveryCandidateIdsByTeam = new Map();
        if (!plan) {
            // Current cap can be insufficient even though a shared-pool assignment
            // exists after targeted cap work. Build that assignment once here so
            // retries never reserve the same scarce player for multiple teams.
            const recoverySearch = runCompletionSearch({
                affordableOnly: false,
                maxStates: Number(searchMaxStates?.recovery ?? 20000),
                acceptPlan: (candidatePlan) => {
                    const stepsByTeam = new Map();
                    for (const step of candidatePlan) {
                        const rows = stepsByTeam.get(step.teamId) ?? [];
                        rows.push(step);
                        stepsByTeam.set(step.teamId, rows);
                    }
                    return [...stepsByTeam.entries()].every(([teamId, steps]) => {
                        const team = cache.getTeam(teamId);
                        const roster = cache.getPlayersByTeam(teamId);
                        const reserve = Math.round(steps.reduce(
                            (sum, step) => sum + Number(getActiveCapHit({ contract: step.contract }) ?? 0), 0,
                        ) * 100) / 100;
                        const candidates = steps.map((step) => cache.getPlayer(step.playerId)).filter(Boolean);
                        const capPlan = AiLogic.buildAiCapCompliancePlan(team, roster, {
                            legalCap: resolveLiveCapForMinimumRoster(team, meta),
                            targetBuffer: AiLogic._capPlanningBuffer(meta?.difficulty),
                            season: Number(meta?.year ?? 0),
                            rosterCompletionReserve: reserve,
                            rosterCompletionCandidates: candidates,
                            rosterCompletionMeta: meta,
                            excludedCompletionCandidateIds: releasedPlayerIdsByTeam instanceof Map
                                ? releasedPlayerIdsByTeam.get(teamId)
                                : null,
                        });
                        return !capPlan.failure && capPlan.projected?.isRosterReadyCompliant !== false;
                    });
                },
            });
            const recoveryPlan = recoverySearch.plan;
            if (recoveryPlan) {
                for (const step of recoveryPlan) {
                    const hit = Number(getActiveCapHit({ contract: step.contract }) ?? 0);
                    recoveryReserveByTeam.set(step.teamId, Math.round(((recoveryReserveByTeam.get(step.teamId) ?? 0) + hit) * 100) / 100);
                    const ids = recoveryCandidateIdsByTeam.get(step.teamId) ?? [];
                    ids.push(step.playerId);
                    recoveryCandidateIdsByTeam.set(step.teamId, ids);
                }
            }
            for (const team of underfilled) {
                const roster = cache.getPlayersByTeam(team.id);
                const rows = candidateRows(team, roster, availablePlayers, false);
                const offers = actualCompletionOffers(rows.map((row) => ({ player: row.player, contract: row.contract })));
                const remainingSlots = minimum - roster.length;
                const completion = cheapestActualCompletion(offers, remainingSlots);
                const cap = buildTeamCapSnapshot({
                    team: cache.getTeam(team.id), roster,
                    salaryCap: resolveLiveCapForMinimumRoster(cache.getTeam(team.id), meta),
                });
                completionCandidateIdsByTeam.set(team.id, rows.map(({ player }) => player.id));
                failures.push({
                    teamId: team.id,
                    rosterCount: roster.length,
                    capRoom: cap.capRoom,
                    requiredMinimumContractRoom: Math.round(remainingSlots * minimumRosterCapHit() * 100) / 100,
                    remainingSlots,
                    cheapestActualCompletionCost: completion.feasible ? completion.cost : null,
                    availableEligibleMinimumCandidates: completion.candidateCount,
                    reason: recoverySearch.diagnostics.exhausted
                        ? 'recovery_search_exhausted'
                        : affordableSearch.diagnostics.exhausted
                            ? 'affordable_search_exhausted'
                            : 'no_feasible_completion',
                });
            }
            failures.sort((a, b) => {
                const aCompletable = a.cheapestActualCompletionCost !== null
                    && a.capRoom + 0.001 >= a.cheapestActualCompletionCost;
                const bCompletable = b.cheapestActualCompletionCost !== null
                    && b.capRoom + 0.001 >= b.cheapestActualCompletionCost;
                return Number(aCompletable) - Number(bCompletable)
                    || (a.availableEligibleMinimumCandidates - b.availableEligibleMinimumCandidates)
                    || stableIdCompare(b.teamId, a.teamId);
            });
            return {
                failures, signedByTeam, completionCandidateIdsByTeam, recoveryReserveByTeam, recoveryCandidateIdsByTeam,
                searchDiagnostics: {
                    affordable: affordableSearch.diagnostics,
                    recovery: recoverySearch.diagnostics,
                    totalExploredStates: affordableSearch.diagnostics.exploredStates + recoverySearch.diagnostics.exploredStates,
                },
            };
        }

        const signedCounts = new Map();
        const appliedSnapshots = [];
        for (const step of plan) {
            const candidate = cache.getPlayer(step.playerId);
            const freshTeam = cache.getTeam(step.teamId);
            if (!candidate || !freshTeam || !isSignableFreeAgent(candidate)) continue;
            const beforePlayer = JSON.parse(JSON.stringify(candidate));
            const beforeTeam = JSON.parse(JSON.stringify(freshTeam));
            appliedSnapshots.push({ playerId: candidate.id, teamId: step.teamId, beforePlayer, beforeTeam });
            cache.updatePlayer(candidate.id, { ...minimumRosterSigningPatch(step.contract, candidate), teamId: step.teamId });
            const capResult = AiLogic.updateTeamCap(step.teamId);
            if (capResult?.ok === false) {
                for (const snapshot of appliedSnapshots.reverse()) {
                    cache.updatePlayer(snapshot.playerId, restoreMinimumRosterPlayerPatch(snapshot.beforePlayer));
                    cache.updateTeam(snapshot.teamId, snapshot.beforeTeam);
                }
                return {
                    failures: [{ teamId: step.teamId, rosterCount: cache.getPlayersByTeam(step.teamId).length, reason: 'cap_validation_failed' }],
                    signedByTeam: [],
                    completionCandidateIdsByTeam,
                };
            }
            const signingTransaction = {
                type: 'SIGN', seasonId: meta.currentSeasonId, week: meta.currentWeek,
                teamId: step.teamId, playerId: candidate.id,
                details: { playerId: candidate.id, source: 'minimum_roster_reconciliation', contract: step.contract, projectedCapRoom: step.projectedCapRoom },
            };
            if (Array.isArray(transactionSink)) transactionSink.push(signingTransaction);
            else await Transactions.add(signingTransaction);
            signedCounts.set(step.teamId, (signedCounts.get(step.teamId) ?? 0) + 1);
        }
        for (const [teamId, signed] of signedCounts) {
            signedByTeam.push({ teamId, signed, rosterCount: cache.getPlayersByTeam(teamId).length });
        }
        return {
            failures, signedByTeam, completionCandidateIdsByTeam, recoveryReserveByTeam, recoveryCandidateIdsByTeam,
            searchDiagnostics: { affordable: affordableSearch.diagnostics, recovery: null, totalExploredStates: affordableSearch.diagnostics.exploredStates },
        };
    }

    /**
     * Cost of the cheapest canonical offers that would fill a team's open
     * slots from the current pool (used to reserve cap room for completion).
     * @returns {{ deficit: number, cost: number|null, candidateIds: any[] }}
     */
    static cheapestRosterCompletion(teamId, { minimum = Constants.ROSTER_LIMITS.REGULAR_SEASON } = {}) {
        const meta = cache.getMeta();
        const team = cache.getTeam(teamId);
        const roster = cache.getPlayersByTeam(teamId);
        const deficit = Math.max(0, minimum - roster.length);
        if (!team || deficit === 0) return { deficit, cost: 0, candidateIds: [] };
        const legalCap = resolveFillCap(team, meta);
        const cap = buildTeamCapSnapshot({ team, roster, salaryCap: legalCap });
        const strategy = buildAiTeamStrategy({ team, roster, league: { year: meta?.year, phase: meta?.phase }, phase: meta?.phase, year: meta?.year });
        const offers = cache.getAllPlayers()
            .filter((player) => isSignableFreeAgent(player))
            .map((player) => {
                const contract = buildMinimumRosterContract(player, team, { year: meta?.year, strategy, capRoom: cap.capRoom });
                return contract ? { id: player.id, hit: Number(getActiveCapHit({ contract }) ?? 0) } : null;
            })
            .filter(Boolean)
            .sort((a, b) => (a.hit - b.hit) || stableIdCompare(a.id, b.id))
            .slice(0, deficit);
        if (offers.length < deficit) return { deficit, cost: null, candidateIds: offers.map((o) => o.id) };
        return {
            deficit,
            cost: Math.round(offers.reduce((sum, o) => sum + o.hit, 0) * 100) / 100,
            candidateIds: offers.map((o) => o.id),
        };
    }

    /**
     * Budget-aware greedy fill of ONE AI team to the roster minimum from the
     * existing free-agent pool, using the canonical minimum-roster offers.
     *
     * ensureMinimumRosters() is an exhaustive search designed for small
     * emergency deficits; for a team that is a dozen players short it tries the
     * priciest fits first and exhausts its state budget without signing
     * anyone. This pass walks the team's preference order once and accepts a
     * candidate only while enough room remains to fill every other open slot at
     * the league minimum, so it is linear and always makes progress.
     *
     * @returns {{ teamId, signed: number, rosterCount: number }}
     */
    /**
     * Cap room an AI team keeps aside so it can still reach the 53-man floor
     * at league-minimum salaries: the minimum for every other open slot.
     * When placing bids (`capAtHalfRoom`) it never exceeds half of the current
     * room, so stars still draw offers; at acceptance — the binding moment —
     * the full reserve applies, otherwise it decays toward zero as the room
     * shrinks and a team can spend itself below a fillable roster.
     */
    /**
     * Room under the team's player salary cap, recomputed from every rostered
     * contract and dead money (staff salaries are an operating expense and
     * never count), so roster-floor decisions do not depend on which path last
     * wrote team.capRoom.
     */
    static authoritativeCapRoom(teamId) {
        const team = cache.getTeam(teamId);
        if (!team) return 0;
        const used = cache.getPlayersByTeam(teamId).reduce((sum, p) => sum + Number(getActiveCapHit(p) ?? 0), 0);
        return resolveFillCap(team, cache.getMeta())
            - used
            - Math.max(0, Number(team.deadCap ?? 0));
    }

    /**
     * True when re-committing `player` at `newCapHit` still leaves the league
     * minimum for every slot that is empty once this window's expiring
     * contracts run out, against the player cap (dead money included; staff
     * salaries are an operating expense, not cap).
     */
    static extensionKeepsRosterFloor(teamId, player, newCapHit) {
        const team = cache.getTeam(teamId);
        if (!team) return false;
        const committed = cache.getPlayersByTeam(teamId).filter((p) => {
            if (String(p.id) === String(player?.id)) return false;
            const years = Number(p?.contract?.years ?? p?.contract?.yearsRemaining ?? 0);
            return years > 1 || ['extended', 'tagged', 'franchise_tagged', 'rfa_tendered'].includes(String(p?.extensionDecision ?? ''));
        });
        const committedCost = committed.reduce((sum, p) => sum + Number(getActiveCapHit(p) ?? 0), 0);
        const room = resolveFillCap(team, cache.getMeta())
            - committedCost
            - Number(newCapHit || 0)
            - Math.max(0, Number(team.deadCap ?? 0));
        const reserve = AiLogic.rosterFloorCapReserve(committed.length + 1, room, { capAtHalfRoom: false });
        return room >= reserve - 0.001;
    }

    /**
     * Expiring contracts empty rosters only in the offseason; that is the
     * window in which free-agent spending must keep the roster fillable.
     */
    static isRosterFloorWindow(phase = cache.getMeta()?.phase) {
        return ['offseason_resign', 'offseason', 'free_agency', 'draft_combine', 'draft'].includes(String(phase ?? ''));
    }

    static rosterFloorCapReserve(rosterCountAfterSigning, capRoom, { capAtHalfRoom = true } = {}) {
        const open = Math.max(0, Constants.ROSTER_LIMITS.REGULAR_SEASON - Number(rosterCountAfterSigning || 0));
        const reserve = open * minimumRosterCapHit();
        if (!capAtHalfRoom) return reserve;
        return Math.max(0, Math.min(reserve, Math.max(0, Number(capRoom) || 0) * 0.5));
    }

    /**
     * Cap an AI team can spend on one more free agent right now (PR G2). The
     * free-agency bid gate (injectAIFaBids) and the signing acceptance gate
     * (processFreeAgencyDay) both call this, so a bid is only placed when its
     * signing would also be accepted. In the offseason roster-floor window it
     * is the lower of the team's cap snapshot and its authoritative cap room,
     * less the full league-minimum reserve for every other open slot up to 53
     * (the acceptance gate's existing reserve); outside it, plain cap room.
     *
     * @param {number} teamId
     * @param {object} [opts]
     * @param {number} [opts.pendingRosterAdds]  bids already placed this pass (each would fill a slot)
     * @param {number} [opts.pendingCapReserved] cap hits of those bids ($M)
     */
    static aiFaSpendableCap(teamId, { pendingRosterAdds = 0, pendingCapReserved = 0 } = {}) {
        const team = cache.getTeam(teamId);
        if (!team) return 0;
        const capRoom = Number(team.capRoom ?? 0);
        if (!AiLogic.isRosterFloorWindow()) return capRoom - Number(pendingCapReserved || 0);
        const room = Math.min(capRoom, AiLogic.authoritativeCapRoom(teamId));
        const rosterAfter = cache.getPlayersByTeam(teamId).length + Number(pendingRosterAdds || 0) + 1;
        const reserve = AiLogic.rosterFloorCapReserve(rosterAfter, capRoom, { capAtHalfRoom: false });
        return room - Number(pendingCapReserved || 0) - reserve;
    }

    /**
     * Cap space a team still needs to reach `minimum` players on minimum
     * contracts, measured exactly as fillRosterToMinimumGreedy measures room
     * (the AI cap snapshot and the authoritative charges, whichever is lower).
     * The fill never goes over the cap, so this is what the user must free by
     * releasing or restructuring before the fill can finish.
     */
    static rosterFillCapShortfall(teamId, { minimum = Constants.ROSTER_LIMITS.REGULAR_SEASON } = {}) {
        const team = cache.getTeam(teamId);
        const roster = cache.getPlayersByTeam(teamId);
        const remainingSlots = Math.max(0, minimum - roster.length);
        const perSlot = minimumRosterCapHit();
        if (!team || remainingSlots === 0) return { remainingSlots, perSlot, capRoom: null, required: 0, needed: 0 };
        const cap = buildTeamCapSnapshot({ team, roster, salaryCap: resolveFillCap(team, cache.getMeta()) });
        const capRoom = Math.min(Number(cap.capRoom ?? 0), AiLogic.authoritativeCapRoom(teamId));
        const required = remainingSlots * perSlot;
        // The message shows cap room rounded DOWN to $0.1M and the shortfall
        // computed from that shown figure, so the displayed arithmetic adds up
        // (7 x $0.8M - $0.4M = $5.2M) and never understates what is needed.
        const shownRoom = Math.floor((capRoom + 1e-9) * 10) / 10;
        const needed = Math.max(0, Math.round((required - shownRoom) * 10) / 10);
        return { remainingSlots, perSlot, capRoom: shownRoom, required: Math.round(required * 100) / 100, needed };
    }

    static async fillRosterToMinimumGreedy(teamId, {
        minimum = Constants.ROSTER_LIMITS.REGULAR_SEASON,
        transactionSink = null,
        source = 'ai_roster_floor',
        veteranMinimumFallback = false,
        rosterTarget = null,
        // PR G3 (both default off; omitted = unchanged behaviour):
        // positionGroups — only shop free agents in these normalized groups.
        // reserveSlots   — after the signing, keep the league minimum for this
        //                  many open slots (instead of reserving the cheapest
        //                  offers for the remaining deficit), measured against
        //                  the lower of the cap snapshot, the authoritative
        //                  room and team.capRoom (as aiFaSpendableCap does).
        positionGroups = null,
        reserveSlots = null,
    } = {}) {
        const meta = cache.getMeta();
        const fillTarget = resolveFillRosterTarget(meta, rosterTarget);
        const minHit = minimumRosterCapHit();
        const groupFilter = Array.isArray(positionGroups) && positionGroups.length > 0
            ? new Set(positionGroups.map((group) => normalizeRosterGroup(group)))
            : null;
        const fixedReserveSlots = reserveSlots == null ? null : Math.max(0, Math.floor(Number(reserveSlots) || 0));
        const fixedReserve = fixedReserveSlots == null ? null : fixedReserveSlots * minHit;
        let signed = 0;
        const tried = new Set();
        let shopFullGroups = false;
        for (let guard = 0; guard < minimum * 3; guard += 1) {
            const team = cache.getTeam(teamId);
            if (!team) break;
            const roster = cache.getPlayersByTeam(teamId);
            const deficit = minimum - roster.length;
            if (deficit <= 0) break;
            const legalCap = resolveFillCap(team, meta);
            const cap = buildTeamCapSnapshot({ team, roster, salaryCap: legalCap });
            let capRoom = Math.min(Number(cap.capRoom ?? 0), AiLogic.authoritativeCapRoom(teamId));
            if (fixedReserve != null) {
                const teamCapRoom = Number(team.capRoom);
                if (Number.isFinite(teamCapRoom)) capRoom = Math.min(capRoom, teamCapRoom);
            }
            if (capRoom + 0.01 < minHit) break;
            const needs = AiLogic.calculateTeamNeedsFromRoster(team, roster, meta);
            const positionOrder = buildFillPositionOrder(needs, roster);
            const strategy = buildAiTeamStrategy({ team, roster, league: { year: meta?.year, phase: meta?.phase }, phase: meta?.phase, year: meta?.year });
            const capGate = makePositionCapGate(roster, fillTarget);
            const eligible = cache.getAllPlayers()
                .filter((player) => isSignableFreeAgent(player) && !tried.has(String(player.id)) && capGate.allowed(player)
                    && (!groupFilter || groupFilter.has(normalizeRosterGroup(player?.pos))));
            // Groups at their positional cap are left out while any other group
            // still has a player this team can sign, so the price sort below
            // cannot pick them first.
            const underCap = eligible.filter((player) => !capGate.capped(player));
            const underCapOnly = underCap.length > 0 && !shopFullGroups;
            const pool = (underCapOnly ? underCap : eligible)
                .sort((a, b) => (positionRank(normalizeRosterGroup(a?.pos), positionOrder) - positionRank(normalizeRosterGroup(b?.pos), positionOrder))
                    || (Number(b?.ovr ?? 0) - Number(a?.ovr ?? 0))
                    || stableIdCompare(a?.id, b?.id));
            const offers = [];
            for (const player of pool) {
                const contract = buildMinimumRosterContract(player, team, {
                    year: meta?.year, strategy, capRoom, needMultiplier: needs?.[player?.pos] ?? 1,
                });
                if (!contract) continue;
                offers.push({ player, contract, hit: Number(getActiveCapHit({ contract }) ?? 0) });
            }
            // Reserve the real cost of the other open slots: the (deficit - 1)
            // cheapest offers actually available (only replacement-level players
            // take the league minimum, and the pool can run out of them).
            const cheapest = [...offers].sort((a, b) => (a.hit - b.hit) || stableIdCompare(a.player?.id, b.player?.id));
            const reserveExcluding = (offer) => {
                if (fixedReserve != null) return fixedReserve;
                let sum = 0;
                let taken = 0;
                for (const row of cheapest) {
                    if (taken >= deficit - 1) break;
                    if (row === offer) continue;
                    sum += row.hit;
                    taken += 1;
                }
                return taken >= deficit - 1 ? sum : Number.POSITIVE_INFINITY;
            };
            // Price comes first: a league-minimum offer always beats a pricier
            // one (need/OVR order is kept among minimum offers); a player above
            // the minimum is only signed when no minimum-cost offer fits, and
            // then the cheapest such offer wins.
            const atMinimum = (offer) => offer.hit <= minHit + 0.01;
            const byPrice = [
                ...offers.filter(atMinimum),
                ...offers.filter((offer) => !atMinimum(offer))
                    .sort((a, b) => (a.hit - b.hit) || stableIdCompare(a.player?.id, b.player?.id)),
            ];
            let pick = byPrice.find((offer) => offer.hit + reserveExcluding(offer) <= capRoom + 0.01) ?? null;
            // The full deficit is not affordable at market prices. Unsigned
            // depth veterans (OVR < 75, never an elite player) take a one-year
            // league-minimum deal — the cheapest way to keep every slot
            // fillable — before falling back to the cheapest market offer.
            const minimumDealFits = fixedReserve != null
                ? capRoom + 0.01 >= minHit + fixedReserve
                : capRoom + 0.01 >= minHit * deficit || capRoom + 0.01 >= minHit;
            if (!pick && veteranMinimumFallback && minimumDealFits) {
                const depth = pool.filter((player) => Number(player?.ovr ?? 0) < 75);
                if (depth.length) {
                    const player = depth[0];
                    const contract = {
                        ...buildMinimumRosterContract(player, team, { year: meta?.year, strategy, capRoom }),
                        ...buildContractFromMarket(
                            { suggestedAnnual: Constants.SALARY_CAP.MIN_CONTRACT, suggestedYears: 1, signingBonus: 0 },
                            { startYear: meta?.year, signedYear: meta?.year },
                        ),
                        yearsRemaining: 1,
                        veteranMinimum: true,
                    };
                    pick = { player, contract, hit: minHit };
                }
            }
            // Last market fallback keeps the league minimum for every other
            // open slot, so a later replacement-level signing can still fit.
            const otherSlotsReserve = fixedReserve != null ? fixedReserve : minHit * (deficit - 1);
            if (!pick) pick = cheapest.find((offer) => offer.hit + otherSlotsReserve <= capRoom + 0.01) ?? null;
            // Nobody under a positional cap fits: retry this slot with the full
            // groups too (never K/P, which capGate.allowed has already removed).
            if (!pick && underCapOnly && underCap.length < eligible.length) {
                shopFullGroups = true;
                continue;
            }
            if (!pick) break;
            tried.add(String(pick.player.id));
            const beforePlayer = JSON.parse(JSON.stringify(pick.player));
            const beforeTeam = JSON.parse(JSON.stringify(team));
            cache.updatePlayer(pick.player.id, { ...minimumRosterSigningPatch(pick.contract, pick.player), teamId });
            const capResult = AiLogic.updateTeamCap(teamId);
            // The team's own recalculated cap is the authority: a projection
            // that disagrees must never take the team over its real cap.
            const signedRoom = AiLogic.authoritativeCapRoom(teamId);
            if (capResult?.ok === false || signedRoom < -0.01
                || (fixedReserve != null && signedRoom < fixedReserve - 0.01)) {
                cache.updatePlayer(pick.player.id, restoreMinimumRosterPlayerPatch(beforePlayer));
                cache.updateTeam(teamId, beforeTeam);
                AiLogic.updateTeamCap(teamId);
                continue;
            }
            const signingTransaction = {
                type: 'SIGN', seasonId: meta?.currentSeasonId, week: meta?.currentWeek,
                teamId, playerId: pick.player.id,
                details: { playerId: pick.player.id, source, contract: pick.contract },
            };
            if (Array.isArray(transactionSink)) transactionSink.push(signingTransaction);
            else await Transactions.add(signingTransaction);
            signed += 1;
            shopFullGroups = false;
        }
        return { teamId, signed, rosterCount: cache.getPlayersByTeam(teamId).length };
    }

    /**
     * Difficulty-based PLANNING buffer ($M below the legal cap). This is a
     * planning target only — it never changes the legal ceiling and must never
     * drive destructive cuts once a team is already legally under the cap.
     */
    static _capPlanningBuffer(difficulty) {
        if (difficulty === 'Hard') return 10;
        if (difficulty === 'Legendary') return 25;
        return 0;
    }

    /**
     * Post-June-1 dead-cap split for a release. Preseason cap management runs in
     * a POST_JUNE1 phase, so only the current year's bonus proration hits the
     * current cap; the remainder defers to deadMoneyNextYear. Mirrors the split
     * used by executeAICutdowns so the two paths agree.
     */
    static _releaseDeadCapSplit(player) {
        const c = player?.contract ?? {};
        const yearsTotal = Math.max(1, Number(c.yearsTotal ?? c.years ?? 1));
        const yearsRemaining = Math.max(0, Number(c.years ?? c.yearsRemaining ?? 1));
        const annualBonus = Math.max(0, Number(c.signingBonus ?? 0)) / yearsTotal;
        const currentYearDead = Math.round(annualBonus * 100) / 100;
        const futureYearsDead = Math.round(annualBonus * Math.max(0, yearsRemaining - 1) * 100) / 100;
        return { currentYearDead, futureYearsDead };
    }

    /**
     * Build a deterministic, side-effect-free cap-compliance plan for one team.
     *
     * The plan is discovered against clones so nothing is mutated while we are
     * still deciding whether a legal plan exists. Compliance uses the SAME
     * canonical equation as the pre-advance legality gate:
     *
     *   totalCommitted = Σ activeCapHit(roster) + team.deadCap
     *   legal          ⇔ totalCommitted + minimum contracts needed to restore
     *                    the projected roster to 53 ≤ liveSalaryCap
     *
     * Least-destructive ordering:
     *   1. Restructures (non-destructive) toward the PLANNING TARGET
     *      (legalCap − difficulty buffer). Only actions with proven positive
     *      current-year relief are kept; no player is restructured twice in the
     *      same season.
     *   2. Releases (destructive) only while the projected roster plus its
     *      dynamically growing replacement reserve remains over the LEGAL cap.
     *      Ranked by realizable NET current-year relief
     *      (capHit − new current-year dead cap); zero/negative-relief players are
     *      never chosen, and no position is cut below its floor.
     *
     * @returns {{ actions: object[], projected: object, failure: object|null }}
     */
    static buildAiCapCompliancePlan(team, roster, {
        legalCap,
        targetBuffer = 0,
        season = 0,
        rosterCompletionReserve = null,
        rosterCompletionCandidates = null,
        rosterCompletionMeta = null,
        priorRestructureProvenance = null,
        excludedCompletionCandidateIds = null,
    } = {}) {
        const actions = [];
        let workRoster = roster.map((p) => ({ ...p, contract: { ...(p?.contract ?? {}) } }));
        let deadCap = Math.max(0, Number(team?.deadCap ?? 0));
        // Original (pre-restructure) contracts, kept so a restructure can be rolled
        // back if the player later turns out to be the only cap-legal release.
        const priorRestructures = priorRestructureProvenance instanceof Map
            ? priorRestructureProvenance
            : new Map();
        const originalContracts = new Map(
            [...priorRestructures.entries()].map(([playerId, entry]) => [playerId, { ...(entry?.originalContract ?? {}) }]),
        );
        const reserveRosterCount = roster.length;
        const projectedReleasedPlayers = [];
        const snap = () => {
            const base = buildTeamCapSnapshot({ team: { ...team, deadCap }, roster: workRoster, salaryCap: legalCap, targetBuffer });
            const actualCompletionProjection = Array.isArray(rosterCompletionCandidates)
                ? buildActualCompletionProjection({
                    players: [...rosterCompletionCandidates, ...projectedReleasedPlayers],
                    team: { ...team, deadCap, capRoom: base.capRoom },
                    roster: workRoster,
                    meta: rosterCompletionMeta,
                    slots: Math.max(0, Constants.ROSTER_LIMITS.REGULAR_SEASON - workRoster.length),
                    excludedPlayerIds: excludedCompletionCandidateIds,
                })
                : null;
            return buildRosterReadySnapshot({ ...team, deadCap }, workRoster, {
                legalCap,
                targetBuffer,
                rosterCompletionReserve,
                reserveRosterCount,
                actualCompletionProjection,
            });
        };

        // ── Phase 1: restructures toward the planning target ──────────────────
        const touched = new Set();
        let guard = 0;
        while (!snap().isRosterReadyWithinPlanningTarget && guard++ < 500) {
            const s = snap();
            const candidates = workRoster
                .filter((p) => !touched.has(p.id))
                .filter((p) => Number(p?.contract?.lastRestructuredSeason) !== Number(season))
                .filter((p) => canRestructure(p, { capRoom: s.capRoom, deadCapItems: [] }, { phase: cache.getMeta?.()?.phase }).eligible)
                .map((p) => ({ p, hit: getActiveCapHit(p) }))
                .sort((a, b) => (b.hit - a.hit) || String(a.p.id).localeCompare(String(b.p.id)));
            if (!candidates.length) break;

            let applied = false;
            for (const { p, hit } of candidates) {
                const yearsLeft = Number(p.contract?.yearsRemaining ?? p.contract?.years ?? 1);
                const preview = computeRestructure(p, hit, yearsLeft, season);
                // Never convert more base than exists — a restructure must not
                // drive base salary negative.
                if (!(preview.conversionAmount > 0) || preview.conversionAmount > Number(p.contract?.baseAnnual ?? 0)) {
                    touched.add(p.id);
                    continue;
                }
                const { updatedPlayer, updatedTeam } = applyRestructure(p, team ?? {}, preview, season);
                const relief = Math.round((getActiveCapHit(p) - getActiveCapHit(updatedPlayer)) * 100) / 100;
                touched.add(p.id);
                if (relief <= 0) continue; // no genuine current-year relief → skip
                const idx = workRoster.findIndex((r) => r.id === p.id);
                if (!originalContracts.has(p.id)) originalContracts.set(p.id, { ...workRoster[idx].contract });
                workRoster[idx] = { ...updatedPlayer, contract: { ...updatedPlayer.contract, lastRestructuredSeason: Number(season) } };
                const newDeadCapItem = Array.isArray(updatedTeam?.deadCapItems)
                    ? updatedTeam.deadCapItems[updatedTeam.deadCapItems.length - 1]
                    : null;
                actions.push({
                    type: 'RESTRUCTURE',
                    playerId: p.id,
                    conversionAmount: preview.conversionAmount,
                    relief,
                    newContract: workRoster[idx].contract,
                    deadCapItem: newDeadCapItem,
                });
                applied = true;
                break;
            }
            if (!applied) break;
        }

        // ── Phase 2a: releases from the NON-restructured pool ──────────────────
        // Prefer cutting players we did NOT restructure. Restructuring converts
        // base to prorated bonus, so a just-restructured player has HIGHER dead
        // cap and LOWER net release relief — restructuring then releasing the same
        // player is wasteful. Keep the players we chose to restructure and cut the
        // rest first.
        const restructuredIds = new Set([
            ...priorRestructures.keys(),
            ...actions.filter((a) => a.type === 'RESTRUCTURE').map((a) => a.playerId),
        ]);
        const posCount = {};
        for (const p of workRoster) posCount[p.pos] = (posCount[p.pos] ?? 0) + 1;

        guard = 0;
        while (!snap().isRosterReadyCompliant && guard++ < 500) {
            const candidates = workRoster
                .filter((p) => !restructuredIds.has(p.id))
                .map((p) => {
                    const { currentYearDead, futureYearsDead } = AiLogic._releaseDeadCapSplit(p);
                    const netRelief = Math.round((getActiveCapHit(p) - currentYearDead) * 100) / 100;
                    return { p, netRelief, currentYearDead, futureYearsDead };
                })
                .filter((c) => c.netRelief > 0)
                .filter((c) => (posCount[c.p.pos] ?? 0) > (AiLogic.POSITION_FLOOR[c.p.pos] ?? 1))
                .sort((a, b) => (b.netRelief - a.netRelief)
                    || ((a.p.ovr ?? 0) - (b.p.ovr ?? 0))
                    || String(a.p.id).localeCompare(String(b.p.id)));
            if (!candidates.length) break;

            const choice = candidates[0];
            workRoster = workRoster.filter((r) => r.id !== choice.p.id);
            projectedReleasedPlayers.push({
                ...choice.p, teamId: null, status: 'free_agent', __projectedRelease: true,
                __projectedReleaseFromTeamId: team?.id,
            });
            posCount[choice.p.pos] = (posCount[choice.p.pos] ?? 1) - 1;
            deadCap = Math.round((deadCap + choice.currentYearDead) * 100) / 100;
            actions.push({
                type: 'RELEASE',
                playerId: choice.p.id,
                currentYearDead: choice.currentYearDead,
                futureYearsDead: choice.futureYearsDead,
                netRelief: choice.netRelief,
            });
        }

        // ── Phase 2b: rollback releases — LAST resort, only if still over legal ──
        // If cutting the non-restructured pool cannot reach the legal cap, a
        // restructured player may be the only remaining cap-legal release. Rather
        // than restructure AND release him (wasteful) or falsely report no legal
        // plan, ROLL BACK his restructure and release him from his ORIGINAL
        // contract — this both removes the now-pointless restructure and realizes
        // the full original release relief.
        guard = 0;
        while (!snap().isRosterReadyCompliant && guard++ < 500) {
            const candidates = workRoster
                .filter((p) => restructuredIds.has(p.id) && originalContracts.has(p.id))
                .map((p) => {
                    const origPlayer = { ...p, contract: originalContracts.get(p.id) };
                    const { currentYearDead, futureYearsDead } = AiLogic._releaseDeadCapSplit(origPlayer);
                    const netRelief = Math.round((getActiveCapHit(origPlayer) - currentYearDead) * 100) / 100;
                    return { p, netRelief, currentYearDead, futureYearsDead };
                })
                .filter((c) => c.netRelief > 0)
                .filter((c) => (posCount[c.p.pos] ?? 0) > (AiLogic.POSITION_FLOOR[c.p.pos] ?? 1))
                .sort((a, b) => (b.netRelief - a.netRelief)
                    || ((a.p.ovr ?? 0) - (b.p.ovr ?? 0))
                    || String(a.p.id).localeCompare(String(b.p.id)));
            if (!candidates.length) break;

            const choice = candidates[0];
            // Roll back the restructure: drop its action (and its void-year dead
            // money) so the committed contract stays original, then release.
            const rIdx = actions.findIndex((a) => a.type === 'RESTRUCTURE' && a.playerId === choice.p.id);
            if (rIdx >= 0) actions.splice(rIdx, 1);
            restructuredIds.delete(choice.p.id);
            workRoster = workRoster.filter((r) => r.id !== choice.p.id);
            projectedReleasedPlayers.push({
                ...choice.p,
                contract: originalContracts.get(choice.p.id),
                teamId: null,
                status: 'free_agent',
                __projectedRelease: true,
                __projectedReleaseFromTeamId: team?.id,
            });
            posCount[choice.p.pos] = (posCount[choice.p.pos] ?? 1) - 1;
            deadCap = Math.round((deadCap + choice.currentYearDead) * 100) / 100;
            actions.push({
                type: 'RELEASE',
                playerId: choice.p.id,
                currentYearDead: choice.currentYearDead,
                futureYearsDead: choice.futureYearsDead,
                netRelief: choice.netRelief,
                rolledBackRestructure: true,
                supersededPriorRestructure: priorRestructures.has(choice.p.id),
                originalContract: { ...originalContracts.get(choice.p.id) },
            });
        }

        const projected = snap();
        const failure = projected.isRosterReadyCompliant ? null : {
            teamId: team?.id,
            abbr: team?.abbr,
            reason: 'no_legal_plan',
            remainingOverage: projected.overageVsLegal,
            rosterCap: projected.rosterCap,
            deadCap: projected.deadCap,
            totalCommitted: projected.totalCommitted,
            rosterReadyCommitted: projected.rosterReadyCommitted,
            requiredMinimumRoom: projected.requiredMinimumRoom,
            requiredRosterCompletionRoom: projected.requiredRosterCompletionRoom,
            rosterCompletionReserveSource: projected.rosterCompletionReserveSource,
            projectedRosterCount: workRoster.length,
            legalCap,
            protectedPositions: Object.keys(AiLogic.POSITION_FLOOR).filter((pos) => (posCount[pos] ?? 0) <= (AiLogic.POSITION_FLOOR[pos] ?? 1)),
        };

        return { actions, projected, failure };
    }

    /**
     * Execute AI Cap Management before the start of the regular season.
     *
     * Every AI team is brought to a legally cap-compliant state against the LIVE
     * salary cap using the least-destructive plan (restructures first, then
     * net-positive releases). Restructures and releases are committed through the
     * canonical contract helpers so cap state, dead money and transaction records
     * all stay consistent.
     *
     * The interactive user team is NEVER auto-managed. Headless/durability
     * lifecycles pass `autoManageUserCap: true` (gated on the explicit batch-sim
     * capability by the caller) so the franchise can start a season without an
     * interactive front office.
     *
     * @param {{autoManageUserCap?: boolean, teamIds?: Array<number|string>|null,
     *   rosterCompletionReserveByTeam?: Map<number|string, number>|Record<string, number>|null,
     *   rosterCompletionCandidateIdsByTeam?: Map<number|string, Array<number|string>>|null,
     *   transactionSink?: object[]|null,
     *   restructureProvenanceByTeam?: Map<number|string, Map<number|string, object>>|null}} [opts]
     * @returns {Promise<{failures: object[], teamsManaged: number}>}
     */
    static async executeAICapManagement({
        autoManageUserCap = false,
        teamIds = null,
        rosterCompletionReserveByTeam = null,
        rosterCompletionCandidateIdsByTeam = null,
        transactionSink = null,
        restructureProvenanceByTeam = null,
        releasedPlayerIdsByTeam = null,
    } = {}) {
        const txsToCommit = [];
        const meta        = cache.getMeta();
        const userTeamId  = meta.userTeamId;
        const seasonId    = meta.currentSeasonId;
        const week        = meta.currentWeek;
        const season      = Number(meta?.year ?? 0);
        const legalCap    = AiLogic._getSalaryCap();
        const targetBuffer = AiLogic._capPlanningBuffer(meta.difficulty);
        const allTeams    = cache.getAllTeams();
        const failures    = [];
        let teamsManaged  = 0;

        for (const team of allTeams) {
            if (team.id === userTeamId && !autoManageUserCap) continue;
            if (Array.isArray(teamIds) && !teamIds.some((id) => Number(id) === Number(team.id))) continue;

            this.updateTeamCap(team.id);
            const freshTeam = cache.getTeam(team.id);
            const roster = cache.getPlayersByTeam(team.id);
            const rosterCompletionReserve = rosterCompletionReserveByTeam instanceof Map
                ? [...rosterCompletionReserveByTeam.entries()].find(([teamId]) => Number(teamId) === Number(team.id))?.[1]
                : rosterCompletionReserveByTeam?.[String(team.id)];
            const completionCandidateIds = rosterCompletionCandidateIdsByTeam instanceof Map
                ? [...rosterCompletionCandidateIdsByTeam.entries()].find(([teamId]) => Number(teamId) === Number(team.id))?.[1]
                : rosterCompletionCandidateIdsByTeam?.[String(team.id)];
            const rosterCompletionCandidates = Array.isArray(completionCandidateIds)
                ? completionCandidateIds.map((playerId) => cache.getPlayer(playerId)).filter(Boolean)
                : null;
            const snapshot = buildRosterReadySnapshot(freshTeam, roster, {
                legalCap,
                targetBuffer,
                rosterCompletionReserve,
                reserveRosterCount: roster.length,
            });
            if (snapshot.isRosterReadyWithinPlanningTarget) continue;

            const priorRestructureProvenance = restructureProvenanceByTeam instanceof Map
                ? ([...restructureProvenanceByTeam.entries()]
                    .find(([teamId]) => Number(teamId) === Number(team.id))?.[1] ?? null)
                : null;
            const releasedPlayerIds = releasedPlayerIdsByTeam instanceof Map
                ? releasedPlayerIdsByTeam.get(team.id)
                : null;
            const plan = AiLogic.buildAiCapCompliancePlan(freshTeam, roster, {
                legalCap,
                targetBuffer,
                season,
                rosterCompletionReserve,
                rosterCompletionCandidates,
                rosterCompletionMeta: meta,
                priorRestructureProvenance,
                excludedCompletionCandidateIds: releasedPlayerIds,
            });

            // If no legal plan exists, do NOT commit partial destructive actions.
            // Committing releases/restructures that cannot eliminate the overage
            // would strip players/contracts for no compliance benefit and leave
            // retries operating on a needlessly mutated roster. Record the
            // structured failure and leave the roster intact instead.
            if (plan.failure) {
                failures.push({ ...plan.failure, legalCap });
                continue;
            }

            if (plan.actions.length === 0) continue;
            teamsManaged += 1;

            for (const action of plan.actions) {
                const player = cache.getPlayer(action.playerId);
                if (!player) continue;

                if (action.type === 'RESTRUCTURE') {
                    const originalContract = { ...(player.contract ?? {}) };
                    cache.updatePlayer(player.id, {
                        contract: { ...action.newContract, lastRestructuredSeason: season },
                    });
                    if (action.deadCapItem) {
                        const t = cache.getTeam(team.id);
                        const existing = Array.isArray(t?.deadCapItems) ? t.deadCapItems : [];
                        cache.updateTeam(team.id, { deadCapItems: [...existing, action.deadCapItem] });
                    }
                    this.updateTeamCap(team.id);
                    const restructureTransaction = {
                        type: 'RESTRUCTURE', seasonId, week, teamId: team.id,
                        details: { playerId: player.id, convertAmount: action.conversionAmount, relief: action.relief, aiInitiated: true },
                    };
                    txsToCommit.push(restructureTransaction);
                    // Provenance is meaningful only while transactions are staged:
                    // an already-persisted restructure must never be retroactively removed.
                    if (restructureProvenanceByTeam instanceof Map && Array.isArray(transactionSink)) {
                        let teamProvenance = restructureProvenanceByTeam.get(team.id);
                        if (!(teamProvenance instanceof Map)) {
                            teamProvenance = new Map();
                            restructureProvenanceByTeam.set(team.id, teamProvenance);
                        }
                        if (!teamProvenance.has(player.id)) {
                            teamProvenance.set(player.id, {
                                originalContract,
                                deadCapItem: action.deadCapItem ?? null,
                                transaction: restructureTransaction,
                            });
                        }
                    }
                } else if (action.type === 'RELEASE') {
                    const priorEntry = action.supersededPriorRestructure
                        ? priorRestructureProvenance?.get(player.id)
                        : null;
                    cache.updatePlayer(player.id, {
                        ...(priorEntry?.originalContract ? { contract: { ...priorEntry.originalContract } } : {}),
                        teamId: null,
                        status: 'free_agent',
                    });
                    if (priorEntry) {
                        const currentTeam = cache.getTeam(team.id);
                        const existingItems = Array.isArray(currentTeam?.deadCapItems) ? currentTeam.deadCapItems : [];
                        const targetJson = priorEntry.deadCapItem ? JSON.stringify(priorEntry.deadCapItem) : null;
                        let deadCapItemIndex = -1;
                        if (targetJson !== null) {
                            for (let index = existingItems.length - 1; index >= 0; index -= 1) {
                                if (JSON.stringify(existingItems[index]) === targetJson) {
                                    deadCapItemIndex = index;
                                    break;
                                }
                            }
                        }
                        if (deadCapItemIndex >= 0) {
                            const restoredItems = existingItems.slice();
                            restoredItems.splice(deadCapItemIndex, 1);
                            cache.updateTeam(team.id, { deadCapItems: restoredItems });
                        }
                        if (Array.isArray(transactionSink) && priorEntry.transaction) {
                            const stagedIndex = transactionSink.indexOf(priorEntry.transaction);
                            if (stagedIndex >= 0) transactionSink.splice(stagedIndex, 1);
                        }
                        priorRestructureProvenance.delete(player.id);
                    }
                    const t = cache.getTeam(team.id);
                    if (action.currentYearDead > 0) {
                        cache.updateTeam(team.id, { deadCap: Math.round(((t.deadCap ?? 0) + action.currentYearDead) * 100) / 100 });
                    }
                    const t2 = cache.getTeam(team.id);
                    if (action.futureYearsDead > 0) {
                        cache.updateTeam(team.id, { deadMoneyNextYear: Math.round(((t2.deadMoneyNextYear ?? 0) + action.futureYearsDead) * 100) / 100 });
                    }
                    this.updateTeamCap(team.id);
                    txsToCommit.push({
                        type: 'RELEASE', seasonId, week, teamId: team.id,
                        details: { playerId: player.id, deadCap: action.currentYearDead, aiCapCut: true },
                    });
                    if (releasedPlayerIdsByTeam instanceof Map) {
                        let releasedIds = releasedPlayerIdsByTeam.get(team.id);
                        if (!(releasedIds instanceof Set)) {
                            releasedIds = new Set();
                            releasedPlayerIdsByTeam.set(team.id, releasedIds);
                        }
                        releasedIds.add(player.id);
                    }
                }
            }

            // Confirm the live committed result rather than trusting projections.
            this.updateTeamCap(team.id);
            const liveTeam = cache.getTeam(team.id);
            const liveRoster = cache.getPlayersByTeam(team.id);
            const liveSnap = buildTeamCapSnapshot({ team: liveTeam, roster: liveRoster, salaryCap: legalCap });
            if (!liveSnap.isLegallyCompliant) {
                failures.push({
                    teamId: team.id,
                    abbr: team.abbr,
                    remainingOverage: liveSnap.overageVsLegal,
                    rosterCap: liveSnap.rosterCap,
                    deadCap: liveSnap.deadCap,
                    totalCommitted: liveSnap.totalCommitted,
                    legalCap,
                    ...(plan.failure ?? {}),
                });
            }
        }

        if (txsToCommit.length > 0) {
            if (Array.isArray(transactionSink)) transactionSink.push(...txsToCommit);
            else await Promise.all(txsToCommit.map(tx => Transactions.add(tx)));
        }

        if (failures.length > 0) {
            console.warn(`[AiLogic] executeAICapManagement: ${failures.length} team(s) could not reach a legal cap plan:`,
                failures.map((f) => `${f.abbr}(${f.teamId}) over by $${f.remainingOverage}M`).join(', '));
        }

        return { failures, teamsManaged };
    }

    /**
     * Execute AI offseason roster cuts for all AI-controlled teams.
     *
     * Runs just before the free_agency phase transition so that cap-strapped
     * teams can shed toxic contracts and enter free agency with workable space.
     * Only releases players where Cap Savings > 0 — never worsens the cap.
     * Human-controlled teams are explicitly skipped.
     */
    static async executeOffseasonRosterCuts() {
        const meta = cache.getMeta();
        const userTeamId = meta?.userTeamId;
        const allTeams = cache.getAllTeams().slice().sort((a, b) => stableIdCompare(a?.id, b?.id));
        const year = Number(meta?.year ?? 2025);

        for (const team of allTeams) {
            if (team.id === userTeamId) continue;

            // Refresh cap before evaluation so OVR changes from progression are reflected.
            this.updateTeamCap(team.id);
            const freshTeam = cache.getTeam(team.id);
            const roster = cache.getPlayersByTeam(team.id);

            const cuts = executeAIOffseasonCuts(freshTeam, roster, year);
            if (cuts.length === 0) continue;

            for (const { player: p, capSavings, reason } of cuts) {
                if (!p?.contract) continue;

                const c = p.contract;
                // Pre-June-1 (offseason_resign phase): all remaining prorated bonus hits
                // current-year dead cap — matches handleReleasePlayer's pre-June-1 path.
                const yearsRemaining = Math.max(c.years ?? c.yearsRemaining ?? 1, 1);
                const yearsTotal     = Math.max(c.yearsTotal ?? yearsRemaining, 1);
                const annualBonus    = (c.signingBonus ?? 0) / yearsTotal;
                const deadMoney      = Math.round(annualBonus * yearsRemaining * 100) / 100;

                cache.updatePlayer(p.id, { teamId: null, status: 'free_agent', offers: [] });

                const currentTeam = cache.getTeam(team.id);
                if (deadMoney > 0) {
                    cache.updateTeam(team.id, { deadCap: (currentTeam.deadCap ?? 0) + deadMoney });
                }
                this.updateTeamCap(team.id);

                await Transactions.add({
                    type: 'RELEASE',
                    seasonId: meta.currentSeasonId,
                    week: meta.currentWeek,
                    teamId: team.id,
                    details: { playerId: p.id, capSavings, reason, aiOffseasonCut: true },
                });

                await NewsEngine.logTransaction('RELEASE', { teamId: team.id, playerId: p.id });
            }
        }
    }

    /**
     * Calculate positional needs for a team based on its roster.
     * Returns a map of Position -> Multiplier.
     * High Need (> 1.5): Empty starter slot or starter < 75 OVR.
     * Low Need (< 0.8): Starter > 85 OVR.
     */
    static calculateTeamNeeds(teamId) {
        const team = cache.getTeam(teamId);
        const roster = cache.getPlayersByTeam(teamId);
        const meta = cache.getMeta();
        return this.calculateTeamNeedsFromRoster(team, roster, meta);
    }

    static calculateTeamNeedsFromRoster(team, roster, meta) {
        const strategy = buildAiTeamStrategy({
            team,
            roster,
            league: { year: meta?.year, phase: meta?.phase },
            phase: meta?.phase,
            year: meta?.year,
        });
        return this._teamNeedsFromStrategy(strategy);
    }

    /**
     * Evaluate a draft prospect's value to a specific team.
     */
    static evaluateDraftPick(prospect, teamId) {
        const needs = this.calculateTeamNeeds(teamId);
        const multiplier = needs[prospect.pos] || 1.0;
        return (prospect.ovr ?? 0) * multiplier;
    }

    /**
     * Process contract extensions for a team's core players during offseason_resign.
     * Delegates prioritization and cap math to the pure executeAIOffseasonExtensions
     * utility, then applies each accepted extension to cache.
     * Call this before Free Agency / Draft.
     */
    static async processExtensions(teamId) {
        const team = cache.getTeam(teamId);
        if (!team) return;

        this.updateTeamCap(teamId);

        const roster = cache.getPlayersByTeam(teamId);
        const meta   = cache.getMeta();
        const allPlayers = cache.getAllPlayers().slice().sort((a, b) => stableIdCompare(a.id, b.id));
        const freeAgents = allPlayers.filter((p) => isSignableFreeAgent(p));

        const extensions = executeAIOffseasonExtensions(
            team,
            roster,
            { freeAgents, phase: meta?.phase, season: meta?.year },
        );

        const transactionPayloads = [];

        for (const { player, contract } of extensions) {
            const newContract = { ...contract, startYear: meta?.year };
            // Roster floor: keep the league minimum for every slot that will
            // be empty once this window's expiring contracts run out.
            if (!AiLogic.extensionKeepsRosterFloor(teamId, player, Number(getActiveCapHit({ contract: newContract }) ?? 0))) continue;

            cache.updatePlayer(player.id, {
                contract: newContract,
                negotiationStatus: 'SIGNED',
                extensionDecision: 'extended',
            });

            this.updateTeamCap(teamId);

            transactionPayloads.push({
                type: 'EXTEND',
                seasonId: meta?.currentSeasonId,
                week: meta?.currentWeek,
                teamId,
                details: { playerId: player.id, contract: newContract },
            });

            await NewsEngine.logTransaction('EXTEND', {
                teamId,
                playerId: player.id,
                contract: newContract,
            });
        }

        if (transactionPayloads.length > 0) {
            await Transactions.addBulk(transactionPayloads);
        }
    }

    /**
     * Execute the Franchise Tag and RFA Tender sweep for an AI team.
     * Must be called AFTER processExtensions — targets expiring players who
     * did not receive (or accept) a contract extension.
     *
     * Pass 1 — Franchise Tag:
     *   The highest-OVR expiring player at a critical-need position is tagged.
     *   Tagged players receive a 1-year fully-guaranteed contract at the
     *   market average of the top-5 salaries at their position.
     *   contract.tag = 'franchise' prevents the player entering the FA pool.
     *
     * Pass 2 — RFA Tenders:
     *   Remaining eligible drafted players receive a tender valued by their
     *   original draft round.  contract.tender records the pick-compensation
     *   tier owed if another team signs the player away.
     */
    static async processTagsAndTenders(teamId) {
        const team = cache.getTeam(teamId);
        if (!team) return;

        this.updateTeamCap(teamId);

        const meta       = cache.getMeta();
        const allPlayers = cache.getAllPlayers();
        const roster     = cache.getPlayersByTeam(teamId);
        const year       = Number(meta?.year ?? 2025);

        const isExpiring = (p) => {
            const yrs = Number(
                p?.contract?.years ?? p?.contract?.yearsRemaining ?? p?.contract?.yearsLeft ?? 1,
            );
            return yrs <= 1;
        };

        // Expiring players who weren't extended and haven't already been tagged/tendered
        const unsigned = roster.filter(
            (p) =>
                isExpiring(p) &&
                p?.negotiationStatus !== 'SIGNED' &&
                !p?.contract?.tag &&
                !p?.contract?.tender,
        );

        if (unsigned.length === 0) return;

        const needs = this.calculateTeamNeeds(teamId);

        // ── Pass 1: Franchise Tag ─────────────────────────────────────────────
        const tagCandidates = unsigned
            .filter((p) => {
                const ovr = Number(p?.ovr ?? 0);
                const pos = String(p?.pos ?? '');
                return (
                    ovr >= TENDER_CONFIG.MIN_OVR_FOR_FRANCHISE_TAG &&
                    (needs[pos] ?? 1.0) >= 1.2
                );
            })
            .sort((a, b) => (b.ovr ?? 0) - (a.ovr ?? 0));

        if (tagCandidates.length > 0) {
            const target      = tagCandidates[0];
            const tagContract = buildFranchiseTagContract(target, allPlayers, year);
            const freshTeam   = cache.getTeam(teamId);
            const capAfter    = (freshTeam?.capRoom ?? 0) - tagContract.baseAnnual;

            if (capAfter >= TENDER_CONFIG.MIN_CAP_BUFFER_AFTER_TAG) {
                cache.updatePlayer(target.id, {
                    contract:          tagContract,
                    isTagged:          true,
                    negotiationStatus: 'TAGGED',
                    extensionDecision: 'franchise_tagged',
                });
                this.updateTeamCap(teamId);

                const tagTeam  = cache.getTeam(teamId);
                const tagged   = cache.getPlayer(target.id);
                if (tagTeam && tagged) {
                    await NewsEngine.logNews(
                        'TRANSACTION',
                        `${tagTeam.abbr} placed the Franchise Tag on ${tagged.pos} ${tagged.name} ($${tagContract.baseAnnual.toFixed(1)}M).`,
                        teamId,
                        { playerId: target.id, priority: tagged.ovr >= 80 ? 'high' : undefined },
                    );
                }

                await Transactions.add({
                    type:     'FRANCHISE_TAG',
                    seasonId: meta?.currentSeasonId,
                    week:     meta?.currentWeek,
                    teamId,
                    details:  { playerId: target.id, contract: tagContract },
                });
            }
        }

        // ── Pass 2: RFA Tenders ───────────────────────────────────────────────
        // Re-fetch roster so the tagged player is excluded via the contract.tag check
        const rosterNow = cache.getPlayersByTeam(teamId);
        const tenderCandidates = rosterNow.filter(
            (p) =>
                isExpiring(p) &&
                p?.negotiationStatus !== 'SIGNED' &&
                !p?.contract?.tag &&
                !p?.contract?.tender &&
                Number(p?.ovr ?? 0) >= TENDER_CONFIG.MIN_OVR_FOR_RFA_TENDER &&
                Number(p?.draftRound ?? 0) >= 1, // only drafted players qualify as RFAs
        );

        for (const player of tenderCandidates) {
            const tenderContract = buildRFATenderContract(player, year);
            const currentTeam   = cache.getTeam(teamId);
            const capAfter      = (currentTeam?.capRoom ?? 0) - tenderContract.baseAnnual;

            if (capAfter < TENDER_CONFIG.MIN_CAP_BUFFER_AFTER_TAG) continue;

            cache.updatePlayer(player.id, {
                contract:          tenderContract,
                negotiationStatus: 'TENDERED',
                extensionDecision: 'rfa_tendered',
            });
            this.updateTeamCap(teamId);

            await Transactions.add({
                type:     'RFA_TENDER',
                seasonId: meta?.currentSeasonId,
                week:     meta?.currentWeek,
                teamId,
                details:  {
                    playerId:        player.id,
                    contract:        tenderContract,
                    compensationPick: tenderContract.compensationPick,
                },
            });
        }
    }

    /**
     * Execute AI Free Agency logic for a team.
     * Fills roster holes with available Free Agents.
     * @deprecated Use processFreeAgencyDay loop instead.
     */
    static async executeAIFreeAgency(teamId) {
        // ... kept for compatibility or fallback, but logic moved to makeFreeAgencyOffers
        await this.makeFreeAgencyOffers(teamId);
    }

    /**
     * AI submits offers to free agents based on needs.
     * Does NOT sign players immediately; pushes to player.offers.
     *
     * OPTIMIZATION: Now accepts an optional pre-filtered freeAgentsMap to avoid
     * iterating all players for every team.
     * @param {number} teamId
     * @param {Object} [freeAgentsMap] - Optional map of pos -> sorted array of free agents
     */
    static async makeFreeAgencyOffers(teamId, freeAgentsMap = null) {
        const team = cache.getTeam(teamId);
        if (!team) return;
        const meta = cache.getMeta();
        const roster = cache.getPlayersByTeam(teamId);
        const strategy = buildAiTeamStrategy({
            team,
            roster,
            league: { year: meta?.year, phase: meta?.phase },
            phase: meta?.phase,
            year: meta?.year,
        });
        // Positional need sync: classify per-position depth quality to gate bidding decisions.
        const depthDeficiencies = calculateTeamDepthDeficiencies(roster);

        // 1. Identify Needs (prioritize highest gaps; contenders focus on a few real upgrades per day)
        const needs = this._teamNeedsFromStrategy(strategy);
        let highNeedPositions = Object.keys(needs).filter(pos => needs[pos] >= 1.2);
        const needSortScore = (pos) => Number(needs[pos] ?? 0) + (pos === 'QB' ? 0.72 : 0);
        highNeedPositions.sort((a, b) => needSortScore(b) - needSortScore(a));
        const arch = strategy?.archetype;
        const maxNeedSlots = arch === 'contender' || arch === 'playoff_hunt'
          ? 3
          : arch === 'rebuild' || arch === 'development'
            ? 6
            : 4;
        highNeedPositions = highNeedPositions.slice(0, maxNeedSlots);
        // Prune positions the team already has at SECURE quality (avgStarterOvr >= 80).
        // Prevents the AI from burning cap on positions that don't genuinely need help.
        highNeedPositions = highNeedPositions.filter(
            (pos) => getNeedLevelForPlayer({ pos }, depthDeficiencies) !== POSITION_NEED_LEVEL.SECURE,
        );
        // QB force-add: only if QB depth is not already SECURE.
        const qbDepthNeedLevel = getNeedLevelForPlayer({ pos: 'QB' }, depthDeficiencies);
        if (Number(needs.QB ?? 0) >= 1.12 && !highNeedPositions.includes('QB') && qbDepthNeedLevel !== POSITION_NEED_LEVEL.SECURE) {
          highNeedPositions = ['QB', ...highNeedPositions].slice(0, maxNeedSlots);
        }

        if (highNeedPositions.length === 0) return;

        // 2. When we have a shared freeAgentsMap (from processFreeAgencyDay),
        // build a richer market analysis so AI can reason about fit, bargains,
        // and cap pressure instead of sorting purely by OVR.
        let marketByPos = null;
        const demandByPlayerId = new Map();
        if (freeAgentsMap) {
            const flatFreeAgents = Object.values(freeAgentsMap).flat().filter((player) => isSignableFreeAgent(player));
            if (flatFreeAgents.length > 0) {
                const analyzedFreeAgents = flatFreeAgents.map((fa) => {
                    const demand = calculateExtensionDemand(fa);
                    if (demand) {
                        demandByPlayerId.set(fa.id, demand);
                        return { ...fa, contractDemand: demand };
                    }
                    return fa;
                });
                const analysis = buildFreeAgencyMarketAnalysis({
                    team,
                    roster,
                    freeAgents: analyzedFreeAgents,
                    cap: { capRoom: team.capRoom },
                });
                marketByPos = analysis?.marketRows?.reduce((acc, row) => {
                    if (!row?.pos) return acc;
                    if (!acc[row.pos]) acc[row.pos] = [];
                    acc[row.pos].push(row);
                    return acc;
                }, {}) || null;
                if (marketByPos) {
                    for (const pos of Object.keys(marketByPos)) {
                        marketByPos[pos].sort((a, b) => ((b.fitScore ?? 0) - (a.fitScore ?? 0)) || stableIdCompare(a?._player?.id ?? a?.playerId, b?._player?.id ?? b?.playerId));
                    }
                }
            }
        }

        // 3. Get Available FAs (fallback to legacy behaviour if needed)
        const legacyGetCandidates = (pos) => {
            const allPlayers = cache.getAllPlayers();
            return allPlayers
                .filter(p => isSignableFreeAgent(p) && p.pos === pos)
                .sort((a, b) => ((b.ovr ?? 0) - (a.ovr ?? 0)) || stableIdCompare(a?.id, b?.id));
        };

        const getCandidatesForPos = (pos) => {
            if (marketByPos && marketByPos[pos]?.length) {
                return marketByPos[pos]
                    .filter(
                        (row) =>
                            row.recommendation !== 'avoid' &&
                            (row.capFit !== 'expensive' || row.costSource === 'staleContract'),
                    )
                    .map(row => row._player)
                    .filter((player) => isSignableFreeAgent(player));
            }
            if (freeAgentsMap) {
                return (freeAgentsMap[pos] || []).filter((player) => isSignableFreeAgent(player));
            }
            return legacyGetCandidates(pos);
        };


        const hasDuplicateExpensivePendingOffer = (pos, proposedCapHit) => {
            if (pos === 'QB' || proposedCapHit < 10 || !freeAgentsMap) return false;
            const group = normalizePositionGroup(pos);
            return Object.values(freeAgentsMap)
                .flat()
                .filter((player) => isSignableFreeAgent(player))
                .some((player) => {
                    if (normalizePositionGroup(player?.pos) !== group) return false;
                    return Array.isArray(player?.offers) && player.offers.some((offer) => {
                        if (Number(offer?.teamId) !== Number(teamId)) return false;
                        const c = offer?.contract ?? {};
                        const years = Math.max(1, Number(c.yearsTotal ?? c.years ?? 1));
                        const annual = Number(c.baseAnnual ?? 0) + (Number(c.signingBonus ?? 0) / years);
                        return annual >= 10;
                    });
                });
        };

        // 4. Attempt to fill each high need position
        for (const pos of highNeedPositions) {
            const candidates = getCandidatesForPos(pos);

            if (!candidates || candidates.length === 0) continue;

            // Try to offer to the best affordable one
            for (const fa of candidates) {
                // Skip if OVR is too low
                const urgentPos = needs[pos] >= 1.7;
                const minOvr = urgentPos ? 62 : 70;
                if ((fa.ovr ?? 0) < minOvr) continue;

                // Check if we already have an active offer out to this player
                if (fa.offers && fa.offers.find(o => o.teamId === teamId)) continue;

                // Depth-need gate: skip candidates whose position is already SECURE.
                // Target evaluation score multiplier: CRITICAL → 1.5×, MODERATE → 1.1×, others → 1.0×.
                const faDepthNeedLevel = getNeedLevelForPlayer({ pos: fa.pos }, depthDeficiencies);
                if (faDepthNeedLevel === POSITION_NEED_LEVEL.SECURE) continue;
                const depthNeedMultiplier =
                    faDepthNeedLevel === POSITION_NEED_LEVEL.CRITICAL ? 1.5 :
                    faDepthNeedLevel === POSITION_NEED_LEVEL.MODERATE ? 1.1 : 1.0;

                // Calculate Ask / Offer through the V1 contract model.
                const demand = demandByPlayerId.get(fa.id) ?? calculateExtensionDemand(fa);
                if (!demand) continue;
                const market = evaluateContractMarket(fa, {
                    team,
                    strategy,
                    teamArchetype: strategy?.archetype,
                    capHealth: strategy?.capHealth,
                    teamCapRoom: team.capRoom,
                    positionalNeed: needs[pos] ?? 1,
                });
                const marketRiskTags = Array.isArray(market.riskTags) ? market.riskTags : [];
                const age = Number(fa?.age ?? 27);
                const isVeteran = age >= 30;
                const demandAnnual = Number(demand?.baseAnnual ?? market.suggestedAnnual ?? 0);
                const modelAnnualForRisk = Number(market?.annualCapHit ?? market?.suggestedAnnual ?? demandAnnual);
                const oldExpensiveNonQb = isVeteran && fa.pos !== 'QB' && modelAnnualForRisk >= 10;
                const oldExpensiveQbRebuild = fa.pos === 'QB' && age >= 33 && demandAnnual >= 14 && ['rebuild', 'development'].includes(strategy?.archetype);
                if ((['rebuild', 'development'].includes(strategy?.archetype) && oldExpensiveNonQb) || oldExpensiveQbRebuild) continue;
                if (strategy?.archetype === 'retool' && age >= 31 && oldExpensiveNonQb) continue;
                if (marketRiskTags.includes('long veteran commitment') && ['rebuild', 'development', 'retool'].includes(strategy?.archetype)) continue;

                const qbDesperate = pos === 'QB' && Number(needs.QB ?? 0) >= 1.12;
                const realism = evaluatePlayerMarketRealism({
                    player: fa,
                    team,
                    roster: strategy?.roster ?? roster,
                    strategy,
                    positionalNeed: needs[pos] ?? 1,
                    capRoom: team.capRoom,
                    proposedAnnual: modelAnnualForRisk,
                    action: 'free_agency',
                });
                if (realism.shouldAvoid && !realism.flags.includes('qb_need_exception') && !qbDesperate) continue;

                const demandYears = Math.max(1, Number(demand?.yearsTotal ?? demand?.years ?? market.suggestedYears ?? 1));
                const modelAnnual = Number(market.suggestedAnnual ?? demandAnnual);
                const baseAnnual = Math.round(Math.min(modelAnnual, demandAnnual * 1.08) * 10) / 10;
                const years = Math.max(1, Math.min(Number(market.suggestedYears ?? demandYears), demandYears));
                const bonusRatio = demandAnnual > 0 ? Math.min(0.22, Number(demand?.signingBonus ?? 0) / Math.max(1, demandAnnual * demandYears)) : 0;
                const offerContract = buildContractFromMarket({
                    ...market,
                    suggestedAnnual: baseAnnual,
                    suggestedYears: years,
                    signingBonus: Math.round(baseAnnual * years * bonusRatio * 10) / 10,
                }, { startYear: cache.getMeta().year });
                offerContract.years = offerContract.yearsTotal;

                const capHit = offerContract.baseAnnual + (offerContract.signingBonus / offerContract.yearsTotal);
                if (hasDuplicateExpensivePendingOffer(pos, capHit)) continue;

                const pendingCap = evaluatePendingOfferCapReservation({
                    team,
                    freeAgents: freeAgentsMap ? Object.values(freeAgentsMap).flat().filter((player) => isSignableFreeAgent(player)) : [],
                    teamId,
                    currentCapRoom: team.capRoom,
                    proposedOffer: { player: fa, offer: { teamId, contract: offerContract } },
                });
                const pendingAfter = Number(pendingCap?.estimatedCapRoomAfterPending ?? team.capRoom);
                const pendingStatus = pendingCap?.capReservationStatus;
                const pendingBlocks = ['overcommitted'].includes(pendingStatus) || pendingAfter < 0;
                const pendingQbException = pos === 'QB' && Number(needs.QB ?? 0) >= 1.12 && pendingAfter >= -2;
                if (pendingBlocks && !pendingQbException) continue;

                const capHealth = Number(strategy?.capHealth ?? 55);
                let capLimit = strategy?.archetype === 'contender'
                    ? 0.74
                    : ['rebuild', 'development'].includes(strategy?.archetype)
                        ? 0.42
                        : strategy?.archetype === 'middle'
                          ? 0.58
                          : 0.62;
                if (capHealth < 28) capLimit *= 0.68;
                else if (capHealth < 40) capLimit *= 0.86;
                // Widen the cap ceiling for genuine roster holes (CRITICAL → 1.5×, MODERATE → 1.1×).
                capLimit = Math.min(0.88, capLimit * depthNeedMultiplier);
                const maxAllowedHit = Math.max(3, Number(team.capRoom ?? 0) * capLimit);
                if (!urgentPos && capHit > maxAllowedHit) {
                    const qbException = qbDesperate && (market.controlledException || realism.flags.includes('qb_need_exception')) && capHit <= maxAllowedHit * 1.8;
                    if (!qbException) continue;
                }

                // Check Cap — keep the league minimum for every other open
                // slot up to the 53-man floor (rosters emptied by expiring
                // contracts must stay fillable).
                const rosterFloorReserve = AiLogic.isRosterFloorWindow()
                    ? AiLogic.rosterFloorCapReserve(roster.length + 1, team.capRoom)
                    : 0;
                if ((team.capRoom ?? 0) > (capHit + 1 + rosterFloorReserve)) {
                    // MAKE OFFER
                    const offer = {
                        teamId,
                        teamName: team.name, // Snapshot name
                        contract: offerContract,
                        contractModel: {
                            marketTier: market.marketTier,
                            capFit: market.capFit,
                            riskTags: market.riskTags,
                            reasons: [...new Set([...(market.reasons ?? []), ...(realism.reasons ?? [])])],
                            depthNeedLevel: faDepthNeedLevel,
                            depthNeedMultiplier,
                            marketRealism: {
                                marketDemandScore: realism.marketDemandScore,
                                fitScore: realism.fitScore,
                                capRisk: realism.capRisk,
                                ageRisk: realism.ageRisk,
                                contractBurden: realism.contractBurden,
                                teamFitTier: realism.teamFitTier,
                                flags: realism.flags,
                            },
                        },
                        timestamp: Number(meta?.year ?? 0) * 100000 + Number(meta?.currentWeek ?? 0) * 1000 + Number(teamId ?? 0)
                    };

                    // Push to player's offer list (in cache)
                    if (!fa.offers) fa.offers = [];
                    fa.offers.push(offer);
                    fa.offers.sort((a, b) => stableIdCompare(a?.teamId, b?.teamId));

                    // Persist the offer (mark player as dirty)
                    cache.updatePlayer(fa.id, { offers: fa.offers });

                    // We don't deduct cap yet, but ideally we should track "reserved" cap.
                    // For now, we update team cap only on signing.
                    break; // One offer per need position per day
                }
            }
        }
    }

    /**
     * Process one "Day" of Free Agency.
     *
     * Day 1–5 AI bids are placed by the worker's injectAIFaBids before this
     * runs (PR G2: it is the sole Day 1–5 AI bidder; makeFreeAgencyOffers no
     * longer bids here). Each free agent with offers decides
     * (evaluateOffers); when he signs, his acceptable offers are tried in score
     * order: an AI team that fails the cap check (aiFaSpendableCap, the same
     * spendable cap its bid passed) or the offseason roster guard (90-man
     * limit, 'offseason' position caps) is skipped for the next valid bidder.
     * Every rejected offer is removed from the player and persisted, so it
     * cannot be evaluated again on a later day.
     *
     * @returns {Promise<{ day: number, signed: Array, rejected: Array }>}
     */
    static async processFreeAgencyDay(day) {
        const meta = cache.getMeta();
        const summary = { day, signed: [], rejected: [] };

        const allPlayers = cache.getAllPlayers().slice().sort((a, b) => stableIdCompare(a.id, b.id));

        // Players Evaluate Offers
        const freeAgents = allPlayers.filter(p => isSignableFreeAgent(p) && p.offers && p.offers.length > 0);

        const txsToCommit = [];
        for (const player of freeAgents) {
            const decision = this.evaluateOffers(player, day);
            if (!decision.signed || !decision.offer) continue; // player waits for more offers

            // The accepted best offer first, then every other acceptable
            // (not clearly weak) offer in score order.
            const ranked = Array.isArray(decision.rankedOffers) ? decision.rankedOffers : [];
            const candidates = [decision.offer, ...ranked
                .filter((row) => !row.weak && row.offer !== decision.offer)
                .map((row) => row.offer)];

            for (const candidate of candidates) {
                // SIGN PLAYER
                // An unsigned UDFA commits his 3-year undrafted rookie contract;
                // everyone else commits the offer with any rookie schedule removed.
                const signing = resolveFreeAgentSigning(player, candidate.contract, { meta: cache.getMeta?.() ?? null });
                const offer = { ...candidate, contract: signing.contract };
                const teamId = offer.teamId;
                const team = cache.getTeam(teamId);
                const capHit = offer.contract.baseAnnual + (offer.contract.signingBonus / offer.contract.yearsTotal);
                const isAiTeam = !!team && !sameEntityId(teamId, cache.getMeta()?.userTeamId);

                // Verify the team can still take him (cap and roster may have
                // changed since the bid: earlier signings today, other moves).
                let rejectReason = null;
                if (!team) {
                    rejectReason = 'missing_team';
                } else if (isAiTeam) {
                    const guard = checkFaRosterGuard(cache.getPlayersByTeam(teamId), player);
                    if (!guard.allowed) rejectReason = guard.reason;
                    else if (AiLogic.aiFaSpendableCap(teamId) - capHit < -0.001) rejectReason = 'cap';
                } else if (Number(team.capRoom ?? 0) - capHit < -0.001) {
                    rejectReason = 'cap';
                }
                if (rejectReason) {
                    const remaining = (player.offers || []).filter((o) => !sameEntityId(o?.teamId, teamId));
                    player.offers = remaining;
                    cache.updatePlayer(player.id, { offers: remaining });
                    summary.rejected.push({ playerId: player.id, teamId, reason: rejectReason, day });
                    continue;
                }

                const oldTeamId = player.teamId;
                const priorContract = player.contract;
                const priorTeamId = player.teamId;
                const priorStatus = player.status;
                const priorUdfaStatus = player.udfaStatus;
                // cache.updatePlayer mutates the live record: keep the offer
                // list so a rollback can restore the other bidders.
                const priorOffers = Array.isArray(player.offers) ? player.offers : [];
                cache.updatePlayer(player.id, {
                    teamId,
                    status: 'active',
                    contract: offer.contract,
                    ...signing.playerPatch,
                    offers: [] // Clear offers
                });

                // Enforce the dead-cap floor: if committing this signing pushed
                // the team below the floor, roll the signing back and skip it.
                const capResult = AiLogic.updateTeamCap(teamId);
                if (!capResult.ok) {
                    const remaining = priorOffers.filter((o) => !sameEntityId(o?.teamId, teamId));
                    cache.updatePlayer(player.id, {
                        teamId: priorTeamId,
                        status: priorStatus,
                        contract: priorContract,
                        offers: remaining,
                        ...(signing.playerPatch.udfaStatus ? { udfaStatus: priorUdfaStatus } : {}),
                    });
                    AiLogic.updateTeamCap(teamId);
                    player.offers = remaining;
                    summary.rejected.push({ playerId: player.id, teamId, reason: 'dead_cap_floor', day });
                    continue;
                }

                const metaSnapshot = cache.getMeta() ?? {};
                if (metaSnapshot.phase === 'free_agency' && oldTeamId != null && Number(oldTeamId) !== Number(teamId)) {
                    const existing = Array.isArray(metaSnapshot?.offseasonFaMovements) ? metaSnapshot.offseasonFaMovements : [];
                    const years = Math.max(1, Number(offer?.contract?.yearsTotal ?? offer?.contract?.years ?? 1) || 1);
                    const aav = Number(offer?.contract?.baseAnnual ?? 0) + (Number(offer?.contract?.signingBonus ?? 0) / years);
                    const qualifies = aav >= 2.5 && years >= 2 && Number(player?.ovr ?? 0) >= 66;
                    cache.setMeta({
                        offseasonFaMovements: [...existing, {
                            id: `${metaSnapshot.year}-${player.id}-${teamId}-${Date.now()}`,
                            playerId: Number(player.id),
                            playerName: player.name,
                            pos: player.pos,
                            prevTeamId: Number(oldTeamId),
                            newTeamId: Number(teamId),
                            contract: {
                                yearsTotal: years,
                                years: Number(offer?.contract?.years ?? years),
                                baseAnnual: Number(offer?.contract?.baseAnnual ?? 0),
                                signingBonus: Number(offer?.contract?.signingBonus ?? 0),
                            },
                            aav,
                            years,
                            ovrAtDeparture: Number(player?.ovr ?? 65),
                            qualifying: qualifies,
                            externalSigning: true,
                            source: 'ai_fa_signing',
                            compSeason: Number(metaSnapshot?.year ?? 0),
                        }].slice(-260),
                    });
                }

                this.updateTeamCap(teamId);

                txsToCommit.push({
                    type: 'SIGN',
                    seasonId: meta.currentSeasonId,
                    week: meta.currentWeek,
                    teamId,
                    details: { playerId: player.id, contract: offer.contract }
                });

                // Broadcast FA signing news: "[Player] signs a [X]-year, $[Y]M deal with the [Team]"
                const signingTeam = cache.getTeam(teamId);
                const totalDealValue = Math.round(((offer.contract.baseAnnual * offer.contract.yearsTotal) + (offer.contract.signingBonus || 0)) * 10) / 10;
                const signingText = `${player.name} signs a ${offer.contract.yearsTotal}-year, $${totalDealValue}M deal with the ${signingTeam ? signingTeam.name : 'Unknown'}.`;
                await NewsEngine.logNews('TRANSACTION', signingText, teamId, {
                    playerId: player.id,
                    priority: (player.ovr ?? 0) >= 80 ? 'high' : undefined,
                });
                summary.signed.push({ playerId: player.id, teamId, day });
                break;
            }
        }

        if (txsToCommit.length > 0) {
            if (typeof Transactions.addBulk === 'function') {
                await Transactions.addBulk(txsToCommit);
            } else {
                for (const tx of txsToCommit) {
                    await Transactions.add(tx);
                }
            }
        }
        return summary;
    }

    /**
     * Player Decision Matrix — Bidding War edition.
     *
     * Evaluation factors:
     *  1. Total Contract Value (normalized 0-100)
     *  2. Prestige Modifier — teams with more wins last season get a boost
     *  3. Scheme Fit — 0-100
     *
     * Position-specific money sensitivity adjusts the weights.
     * "Divisive" players ignore prestige entirely and strictly chase money.
     * Threshold decreases by 5% per day after day 2 so players eventually commit.
     *
     * @param {object} player
     * @param {number} [day=1] - FA day (1-indexed). Threshold decreases after day 2.
     */
    static evaluateOffers(player, day = 1) {
        if (!player.offers || player.offers.length === 0) return { signed: false, offer: null };
        const allFreeAgents = cache.getAllPlayers().filter((p) => isSignableFreeAgent(p) && p.pos === player.pos);
        // The one AI market ask (PR G2): the same ask AI bids are built from,
        // softened by the Day 1–5 price-discovery curve.
        const { ask, profile, marketHeat: heat, askTotal } = buildFaDecisionAsk(player, { pool: allFreeAgents, day });
        const floorRatio = faWeakFloorRatio(day);
        const userTeamId = cache.getMeta()?.userTeamId;

        // Clearly below the ask (the player holds out on it). Ask parity: the
        // user's own offer that meets the ask the user was shown (the
        // pending-offer ledger snapshot: annual and term) is never weak.
        const isWeak = (offer) => {
            const weak = faContractTotal(offer.contract) < askTotal * floorRatio;
            if (!weak || !sameEntityId(offer?.teamId, userTeamId)) return weak;
            const userAskCheck = compareLedgerOfferToDisplayedAsk(
                cache.getMeta()?.pendingOffers, player.id, offer.teamId, offer.contract,
            );
            return !userAskCheck?.meetsDisplayedAsk;
        };

        const scored = [];
        for (const offer of player.offers) {
            const team = cache.getTeam(offer.teamId);
            if (!team) continue;

            const fitScore = ['QB','RB','WR','TE','OL','K'].includes(player.pos)
                ? calculateOffensiveSchemeFit(player, team?.staff?.headCoach?.offScheme || 'Balanced')
                : calculateDefensiveSchemeFit(player, team?.staff?.headCoach?.defScheme || '4-3');
            const direction = inferTeamDirection(team, Number(cache.getMeta()?.currentWeek ?? 1));
            const roleOpportunity = (this.calculateTeamNeeds(team.id)?.[player.pos] ?? 1) / 2.2;
            const legacyScore = scoreOffer(player, offer, {
                team,
                direction,
                roleOpportunity,
                fit: fitScore,
                loyaltyBoost: Number(team.id) === Number(player.teamId) ? 0.35 : 0,
            }, { profile, askTotalValue: askTotal });
            const teamContext = getTeamContextForNegotiation(player, team, null, {
                teamDirection: direction,
                needsAtPosition: this.calculateTeamNeeds(team.id)?.[player.pos] ?? 1,
                rosterAtPosition: cache.getPlayersByTeam(team.id).filter((p) => p?.pos === player?.pos),
            });
            const offerEval = evaluateContractOffer(player, {
                ...teamContext,
                schemeFitScore: fitScore,
                franchiseDirectionScore: direction === 'contender' ? 78 : direction === 'rebuilding' ? 44 : 58,
            }, offer, { profile, askTotalValue: askTotal, askAnnual: ask.baseAnnual, askYears: ask.yearsTotal });
            const score = legacyScore * 55 + (offerEval.score / 100) * 45;
            scored.push({ offer, score });
        }

        if (scored.length === 0) return { signed: false, offer: null };
        // Best score first; equal scores break to the lower team id.
        scored.sort((a, b) => (b.score - a.score) || stableIdCompare(a.offer?.teamId, b.offer?.teamId));
        const rankedOffers = scored.map((row) => ({ ...row, weak: isWeak(row.offer) }));
        const bestOffer = rankedOffers[0].offer;
        const weakOffer = rankedOffers[0].weak;
        const waitCycles = Math.max(0, Number(day) - 1);
        const timing = buildDecisionTiming(player, heat, player.offers.length, 'free_agency', { waitCycles });

        if (!weakOffer && (timing.resolveNow || day >= 2)) {
            return { signed: true, offer: bestOffer, rankedOffers };
        }

        if (timing.atWaitCap || day >= 3) {
            // Market V2: clearly-below-demand offers no longer auto-sign when
            // patience runs out — the player keeps waiting and the offer is
            // rejected/expired by the pending-offer ledger instead.
            if (weakOffer) return { signed: false, offer: bestOffer, heldOutWeak: true, rankedOffers };
            return { signed: true, offer: bestOffer, rankedOffers };
        }

        return { signed: false, offer: bestOffer, rankedOffers }; // Short review window
    }
}

export default AiLogic;
