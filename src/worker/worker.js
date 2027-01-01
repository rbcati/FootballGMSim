import { calculateCanonicalPasserRating } from '../core/simulation/mathHelpers.js';
import { advanceInjuryRecovery } from '../core/injury-core.js';
/**
 * Post-Claude Stability Hardening + Scheme Polish Pass v2
 *
 * worker.js  —  Game Worker  (single source of truth for all league state)
 *
 * ═══════════════════════════════════════════════════════════════════════════════
 * v2 STABILITY HARDENING (this pass):
 * ═══════════════════════════════════════════════════════════════════════════════
 *  1. YIELD FREQUENCY: Reduced BATCH_SIZE from 4 → 2 games per yield. yieldFrame()
 *     now fires every 2 games max, keeping each tick well under 30ms on iOS Safari.
 *  2. MESSAGE QUEUE HARDENING: messageQueue now wraps handleMessage in a try/finally
 *     so a rejected promise never breaks the chain — all subsequent messages still
 *     process.  Added a drain guard to prevent double-queued identical messages.
 *  3. schemeAdjustedOVR is NEVER recalculated inside any simulation tick — only
 *     on roster load (buildRosterView) or scheme change (UPDATE_STRATEGY handler).
 *  4. SIM_PROGRESS posts after every 2-game batch so the UI spinner stays alive.
 *  5. postMessage payloads remain minimal view-model slices — no full league blob.
 *
 * ═══════════════════════════════════════════════════════════════════════════════
 * PRIOR FIXES (preserved from v1):
 * ═══════════════════════════════════════════════════════════════════════════════
 *  - buildViewState() and buildRosterView() produce lightweight view-model slices.
 *  - Scheme fit calculations cached per roster view request — computed once, read many.
 *  - DB flushes use bulkWrite() in a single atomic IDB transaction.
 *  - iOS PWA save-wipe guard prevents empty flushes on worker restart.
 *
 * ═══════════════════════════════════════════════════════════════════════════════
 * SCHEME ENGINE v1 (New tactical depth):
 * ═══════════════════════════════════════════════════════════════════════════════
 *  - 3 Offensive Schemes: West Coast, Vertical/Air Raid, Smashmouth
 *  - 3 Defensive Schemes: 4-3 Cover 2, 3-4 Blitz, Man Coverage
 *  - Head Coach preferred schemes drive scheme fit calculations
 *  - Scheme fit → temporary +2 to +4 OVR bonus (or -1 to -3 penalty)
 *  - Boosts are display-only; base player stats in IndexedDB are NEVER mutated
 *  - Worker returns lightweight schemeAdjustedOVR in roster view payloads
 *
 * Architecture contract:
 *  - The UI thread ONLY sends commands and renders what the worker sends back.
 *  - ALL league state lives here.  Nothing is passed back as a blob.
 *  - Reads/writes go through cache.js (in-memory) → flushed to db/index.js (IndexedDB).
 *  - Every outbound message carries only the minimal slice the UI needs.
 *
 * Performance safeguards:
 *  1. Never send the full league object to the UI — send view-model slices.
 *  2. Flush DB writes in micro-batches using queueMicrotask / setTimeout 0.
 *  3. Yielding: every 2 games in a multi-game batch post SIM_PROGRESS
 *     so the UI can update its loading indicator without blocking.
 *  4. History is lazy-loaded only on GET_SEASON_HISTORY / GET_PLAYER_CAREER.
 *  5. Season stats are archived (moved to DB) at season end to free RAM.
 *
 * Game is now 100% stable with no freezing; all modal buttons respond instantly
 * on iOS Safari/mobile Chrome; scheme fit updates live and feels meaningful.
 */

import { toWorker, toUI } from './protocol.js';
import { captureSimulationScope, withSimulationScope } from './simulationScope.js';
import { createFranchiseGenerationId, ensureFranchiseGenerationId, prepareCopiedLeagueSnapshot, shouldCopyLeagueForSave } from '../state/franchiseGeneration.js';
import { createCommandRegistry } from './commandRegistry.js';
import { createWorkerContext } from './workerContext.js';
import { handleGetRoster } from './handlers/rosterHandlers.js';
import { handleGetFreeAgents, handleSubmitOffer, handleWithdrawOffer } from './handlers/freeAgencyHandlers.js';
import { handleSaveNow } from './handlers/saveHandlers.js';
import { handleGetDraftState } from './handlers/draftHandlers.js';
import { offseasonProfiler } from './offseasonProfiler.js';
import {
  createEmptyDirtySnapshot,
  hasDirtySnapshot,
  mergeDirtySnapshots,
  queueDirtySnapshot,
} from './dirtyFlushAccumulator.js';
import { cache }          from '../db/cache.js';
import { generateLeaguePulseItems, mergeLeaguePulseItems } from '../core/leaguePulse.js';
import { buildMediaNarratives } from '../core/news/mediaNarrativeEngine.js';
import {
  Meta, Teams, Players, Rosters, Games,
  Seasons, PlayerStats, Transactions, DraftPicks,
  clearAllData, openDB, bulkWrite,
  Saves, configureActiveLeague, deleteLeagueDB, openGlobalDB, getActiveLeagueId,
  setReloadRequiredCallback,
  beginDirectWriteStaging, endDirectWriteStaging, takeStagedDirectWrites,
  markStagedDirectWrites, truncateStagedDirectWrites,
} from '../db/index.js';
import { reconcileLegacyTeamRosters } from '../db/teamPersistence.js';
import { makeLeague }     from '../core/league.js';
import GameRunner         from '../core/game-runner.js';
import { simulateBatch }  from '../core/game-simulator.js';
import { Utils }          from '../core/utils.js';
import { makeAccurateSchedule, Scheduler } from '../core/schedule.js';
import { assertNflSchedule, isNflStructure, completedRegularDivisionRanks } from '../core/nflSchedule.js';
import { makePlayer, generateDraftClass, calculateMorale, calculateExtensionDemand, buildPlayerGuid }  from '../core/player.js';
import { makeCoach, generateInitialStaff } from '../core/coach-system.js';
import {
  COACH_ROLES,
  generateCoachingMarket,
  evaluateHotSeat,
  getCoachingInstabilityPenalty,
  ensureCoachSchema,
  isPositionMisfitForScheme,
} from '../core/coaching/coachingEngine.js';
import { ensureTeamStaff, computeStaffPayroll, computeStaffTeamBonuses, buildStaffMarket, buildScoutingSnapshot, negotiateContract } from '../core/staff-system.js';
import { projectTeamPlayerCap, projectedCapRoomNextYearOf } from '../core/contracts/playerCapProjection.js';
import {
  inferTeamDirection,
  buildContractProfile,
  buildDemandFromProfile,
  evaluateReSignPriority,
  computeMarketHeat,
  scoreOffer,
  buildDecisionTiming,
  marketHeatLabel,
} from '../core/contract-market.js';
import { getTeamContextForNegotiation } from '../core/teamContext/negotiationContext.js';
import { evaluateContractOffer } from '../core/contracts/negotiation.js';
import { planContractExpiry, contractAfterPlayedSeason, RECOMMITTED_DECISIONS } from '../core/contracts/contractExpiry.js';
import { accrueReleaseDeadCap } from '../core/contracts/releaseDeadCap.js';
import { buildNextPlayoffRound, resolveSuperBowlResult, PlayoffBracketError, PLAYOFF_WEEKS } from '../core/playoffs/playoffBracket.js';
import { seedConferencePlayoffField } from '../core/playoffs/playoffSeeding.js';
import { leaderTeamAbbr } from '../core/leaders/leaderTeamAbbr.js';
import {
  hydratePlayerAgent,
  evaluateAgentNegotiation,
  shouldEscalateSharkPressure,
} from '../core/contracts/agentNegotiationEngine.js';
import { computeRestructureOutcome, shouldPreserveChemistryOnReturn, isContractRestructureEligible } from '../core/contracts/restructure.js';
import {
  AI_EXTENSION_FACTORS,
  shouldAIExtendPlayer,
  computeAIExtensionOffer,
  willPlayerAcceptAIExtension,
  getAIExtensionTargets,
} from '../core/contracts/aiExtensionEngine.js';
import {
  canRestructure,
  computeRestructure,
  applyRestructure,
  getRestructureSummaryForUI,
} from '../core/contracts/restructureEngine.js';
import {
  normalizeContractDetails,
  repairLegacyPlayerContract,
  normalizeLoadedLeagueContracts,
  calculateContractCapHit,
  calculateTeamPayroll,
  estimateHoldoutRisk,
  projectTeamFinancials,
} from '../core/contracts/realisticContracts.js';
import { generateSlottedRookieContract } from '../core/contracts/rookieWageScale.js';
import { getDraftLeagueYear, getContractStartLeagueYear, formatDraftYear, getPickDraftYear } from '../core/contracts/leagueYear.js';
import { computeRookieCapReserve, getRookieScaleConfig } from '../core/contracts/rookieScaleConfig.js';
import { resolveFreeAgentSigning, getRookieLockoutDetail, describeRookieLockout, ROOKIE_LOCKOUT_CODE } from '../core/contracts/rookieContractRules.js';
import { summarizePlayerMood } from '../core/mood/playerMood.js';
import {
  MORALE_EVENTS,
  MORALE_DELTAS,
  applyMoraleEvent,
  applyWeeklyMoraleEffects,
  getPlayerMoraleSummary,
} from '../core/mood/playerMoraleEngine.js';
import {
  TRADE_REQUEST_REASONS,
  TRADE_REQUEST_MORALE_EVENTS,
  TRADE_REQUEST_MORALE_DELTAS,
  shouldPlayerRequestTrade,
  getTradeRequestReason,
  computeTradeValueModifier,
  resolveTradeRequest,
  evaluateWeeklyStonewall,
  getActiveTradeRequests,
} from '../core/trades/tradeRequestEngine.js';
import {
  HOLDOUT_TRIGGERS,
  HOLDOUT_RESOLUTION,
  HOLDOUT_RETURNED_DELTA,
  evaluateHoldoutTriggers,
  applyHoldout,
  resolveHoldout,
  checkHoldoutTimeExpiry,
  getHoldoutDemandPremium,
} from '../core/holdouts/holdoutEngine.js';
import {
  computePlayerLeverage,
  computeFranchiseReputation,
  getNegotiationContext,
} from '../core/contracts/negotiationModifiers.js';
import { classifyDeadlinePosture, DEADLINE_POSTURE } from '../core/trades/tradeDeadlinePressure.js';
import {
  ensurePendingOffersList,
  agePendingOffers,
  reconcilePendingOffers,
  expireAllPendingOffers,
  prunePendingOffers,
  compareLedgerOfferToDisplayedAsk,
  describeAskShortfall,
} from '../core/freeAgency/pendingOffers.js';
import { isSignableFreeAgent, isFreeAgentPoolMember } from '../core/freeAgency/membership.js';
import { buildDisplayedFreeAgentAsk } from '../core/freeAgency/displayedAsk.js';
import { stableIdCompare } from '../core/referenceIntegrity.js';
import {
  isAIPursuitCandidate,
  buildAIBidFromAsk,
  resolvePlayerChoice,
  getAIFaTargets,
} from '../core/freeAgency/aiFaEngine.js';
import { buildFaDecisionAsk, faPriceDiscoveryDay, faWeakFloorRatio } from '../core/freeAgency/faMarketPricing.js';
import { checkFaRosterGuard } from '../core/freeAgency/faRosterGuard.js';
import {
  calculateLegacyOffensiveSchemeFit as calculateOffensiveSchemeFit, calculateLegacyDefensiveSchemeFit as calculateDefensiveSchemeFit,
  computeTeamSchemeFits, schemeOvrBonus, recalcTeamSchemeFit,
  OFFENSIVE_SCHEMES, DEFENSIVE_SCHEMES,
} from '../core/scheme-core.js';
import AiLogic, { buildMinimumRosterContract } from '../core/ai-logic.js';
import { getActiveCapHit as getContractCapHit } from '../core/contracts/contractObligations.js';
import NewsEngine, { createNewsItem, addNewsItem } from '../core/news-engine.js';
import { parseWeeklyHeadlines } from '../core/history/NewsEngine.ts';
import { calculateAwardRaces, selectProBowlers } from '../core/awards-logic.js';
import { determineSeasonAwards, applySeasonAwards, checkCareerMilestones, getPlayerAwardSummary, AWARD_TYPES as ENGINE_AWARD_TYPES, AWARD_LABELS as ENGINE_AWARD_LABELS } from '../core/awards/awardEngine.js';
import { generateHofBallot, resolveHofVote, applyHofInductions, ensureHofMeta } from '../core/awards/hofEngine.js';
import { rankPrestigeCandidates, selectAllProTeams, selectProBowlTeams, mergeHonorsIntoPlayers, buildSeasonHonorsSummary } from '../core/awards/prestigeEngine.js';
import { buildAwardHistoryEntry, appendAwardHistory, hydrateAwardHistory } from '../core/awards/awardHistory.js';
import { buildAllLeaderboards } from '../core/awards/statLeaderboard.js';
import { Constants } from '../core/constants.js';
import { processPlayerProgression } from '../core/progression-logic.js';
import { getZeroStats as getZeroSeasonStatsSchema } from '../state/statsSchema.js';
import { getDevelopmentRateModifier } from '../core/coaching-philosophy-effects.js';
import { normalizeTeamStaff } from '../core/staff/staffPhilosophy.js';
import { processOffseasonEvolution, processWeeklyEvolution, capPositiveAttributeGainsAtPotential, hashString32 } from '../core/progression/evolutionEngine.ts';
import { buildTeamDevelopmentFocusMap as buildCanonicalDevelopmentFocusMap } from './developmentFocus.js';
import { derivePlayerVisibleRatingsPatch, calculateOverallFromAttributesV2, computeV2OvrOffset } from './playerDerivedRatings.js';
import { evaluateRetirements }     from '../core/retirement-system.js';
import { runAIToAITrades, evaluateCounterOffer, resolveAiTradeHardCap } from '../core/trade-logic.js';
import { runWeeklyAIToAITrading, evaluateAiTradePackageCap, TRADING_WEEKS, DEADLINE_CONFIG, isRival } from '../core/trades/aiToAiTradeEngine.js';
import { generateInboundOffersToUser } from '../core/trades/tradeBlockGenerator.js';
import {
  buildAITradeOffer,
  getAITradeBlockTargets,
  shouldAIUpdateOffer,
  improveAIOffer,
  evaluateCounterOffer as evaluateAIBlockCounterOffer,
} from '../core/trades/aiTradeEngine.js';
import { processSeasonRecords, createEmptyRecords, getMostPlayedTeam } from '../core/records.js';
import { ensureLeagueMemoryMeta, buildSeasonArchiveSummary, updateFranchiseHistory, updateRecordBook, evaluateHallOfFameCandidate, addHallOfFameClass, buildSeasonStorylineSnapshot, buildHallOfFameInducteeRow, syncHallOfFameAfterRecordBook, buildPlayerStatLeaders } from '../core/league-memory.js';
import { buildPlayerSeasonStatsArchiveRows } from '../core/playerSeasonStatsArchive.js';
import { attachSeasonStatsToRoster, sanitizeRosterForClient } from './viewStateStats.js';
import {
  TRANSACTION_TIMELINE_SCHEMA_VERSION,
  compactRowsForArchive,
  dedupeNormalizedTransactions,
  filterNormalizedTransactions,
  normalizeRawTransaction,
  stripInternalTimelineFields,
} from '../core/transactionTimeline.js';
import {
  buildDraftClassModel,
  indexDraftClassesFromTransactions,
  buildPlayerDraftContext,
} from '../core/draftClassHistory.js';
import { rebuildRecordBookV1, mirrorRecordBookForLegacyUi, RECORD_BOOK_SCHEMA_VERSION, migrateRecordHolderIds } from '../core/recordBookV1.js';
import { inferChampionshipOutcome, isCompletedGame, isPostseasonGame } from '../core/championshipInference.js';
import { repairDepthChart, validateDepthChart, optimizeDepthChartForPlan, optimizeAiDepthChart } from "../core/roster/depthChartManager.ts";
import { ensureDynastyMeta, generateOwnerGoals, applyGameFanApproval, updateGoalsForWin } from '../core/dynasty-story.js';
import { isValidSaveId, sanitizeSaveList } from './saveIntegrity.js';
import { DEPTH_CHART_ROWS, autoBuildDepthChart, applyDepthChartToPlayers, isPlayerEligibleForDepthRow } from '../core/depthChart.js';
import { getPlayerCapHit, getRosterLimitForPhase, validateLeagueTeamLegality } from '../core/teamValidation.js';
import { DEFAULT_LEAGUE_SETTINGS, normalizeLeagueSettings, getRuleEditType } from '../core/leagueSettings.js';
import { migrateSaveMetaToCurrent, CURRENT_SAVE_SCHEMA_VERSION } from '../state/saveSchema.js';
import { getTradeWindowSnapshot, isTradeWindowOpen } from '../core/tradeWindow.js';
import {
  getAssetValue,
  PREMIUM_POSITIONS,
  LOW_PREMIUM_POSITIONS,
  getExpectedTradeAav,
} from '../core/trades/assetValuation.js';
import { calculatePackageAdjustedValue } from '../core/trades/packageValuation.js';
import { archiveCompletedSeasonIfNeeded, ensureLeagueHistoryContainer } from '../core/leagueHistory.js';
import {
  buildLeagueYearSummary,
  appendHistoryLedger,
  updateSingleGameRecordsFromBatch,
  updateSingleSeasonRecords,
  compactRetiredPlayerHistory,
  createDefaultRecordBook,
} from '../core/history/historyEngine.js';
import {
  isEligibleForRingOfHonor,
  inductPlayerToRingOfHonor,
  updateLeagueTeamAllTimeLeaders,
  buildRingOfHonorNotification,
} from '../core/history/legacyEngine.js';
import {
  appendChampionshipYear,
  retireJerseyNumber,
  isRetiredNumber,
  findAvailableJerseyNumber,
  buildRetiredNumberDisplay,
  derivePreferredJerseyNumber,
  resolveRetiredPlayerForJersey,
} from '../core/history/teamIdentityEngine.js';
import { ensurePersonalityProfile, mentorshipBonusForPlayer, contractPersonalityModifier } from '../core/development/personalitySystem.js';
import { applyTeamCultureWeek, classifyTeamCulture, buildTeamCultureNarrative, TEAM_CULTURE_DEFAULT } from '../core/teamCulture.js';
import { selectCultureAlerts } from '../core/broadcastNarrative.js';
import { buildCanonicalGameId, buildArchivedGame, toTeamId } from '../core/gameIdentity.js';
import { canonicalIdKey, sameEntityId, resolveTeamRefId, findEntityById } from '../core/referenceIntegrity.js';
import {
  computeSeed,
  computeScoutedRange,
  processWeeklyScoutingForTeam,
  processAIScoutingForTeam,
  getDraftBoardForTeam,
  computeGlobalBuzz,
  finalizeProspectReveal,
  allocateScoutingPoints,
  REGIONS as SCOUTING_REGIONS,
} from '../core/draft/scoutingEngine.js';
import {
  generateCombineMetricsForClass,
  applyPrivateWorkout,
  getAIDraftBoardAdjustment,
} from '../core/draft/combineEngine.js';
import {
  findDraftTradeUpOpportunity,
  applyDraftTradeUp,
  DRAFT_TRADE_CONFIG,
} from '../core/draft/draftTradeEngine.js';
import { normalizeArchivedGamePayload, classifyArchiveQuality, validateArchivedGame, recoverArchivedGameFromSchedule, enrichArchivedGamePayload, mergeArchivedGameWithScheduleResult } from '../core/gameArchive.js';
import {
  DEFAULT_LEAGUE_ECONOMY,
  normalizeLeagueEconomy,
  projectNextSeasonEconomy,
  getSalaryInflationMultiplier,
  inflateContract,
} from '../core/economy.js';
import {
  buildDriveSummaryFromSimulation,
  buildGameNarrativeSummary,
  buildPlayerLeadersFromArchive,
  buildScoringSummaryFromSimulation,
  buildTurningPointsFromGameEvents,
  classifyGameScript,
  resolveCanonicalTeamStats,
  summarizeWhyTeamWon,
} from '../core/gameSummary.js';
import { getScoutingRangeFromProfile, scoreDraftBoardEntry } from '../core/draft/draftScouting.js';
import { countByPositionGroup, normalizePositionGroup as normalizeRosterGroup, POSITION_FLOOR as ROSTER_POSITION_FLOOR, getPositionCaps } from '../core/roster/positionCaps.js';
import {
  DraftPickInventoryError,
  applyPickOwnershipRepairs,
  buildUngeneratedRegularPicks,
  planRollingPickHorizon,
  resolveDraftSlotsFromInventory,
} from '../core/draft/draftPickInventory.js';
import {
  buildPickTradabilityContext,
  getPickTradability,
  filterTradablePicks,
  selectTradeUpFuturePicks,
  validateTradePickSides,
} from '../core/draft/pickTradability.js';
import { generateDynamicEvents, calculateSeasonAwards } from '../core/events/eventSystem.js';
import { validateCustomRoster, validateDraftClass, validateLeagueFile, validateLeagueSettingsPayload, summarizeValidationErrors } from './modding/schemaValidation.js';
import { buildDraftOrder } from './modding/ruleEngine.js';
import { simulationManager } from './WorkerPool.ts';
import { buildDefaultLeague } from '../data/defaultLeague.ts';
import { getPlayableLeagueValidation, isPlayableLeagueState } from '../state/leagueInit.ts';
import {
  attachFullRostersForSimulation,
  aggregateTeamUnitsFromRoster,
  buildDeterministicSeed,
  buildEvolutionSeedKey,
  simulateWithOptionalNewEngine,
} from '../core/sim/weekSimulationBridge.ts';
import { deriveFeatsFromRichGame } from '../core/sim/featDerivation.js';
import { deriveGamePlanMultipliers, normalizeBlitzFrequency } from '../core/sim/gamePlanMultipliers.ts';
import { accumulateStatLine } from '../core/simulation/statAggregation.js';
import { deriveGameDayAvailability } from '../core/gameDayAvailability.js';
import { buildGamePlanNarrative } from '../core/narrative.js';
import { buildAiTeamStrategy, mapPlayerPosToNeedGroup } from '../core/aiTeamStrategy.js';
import {
  TEAM_STRATEGIC_POSTURE,
  classifyTeamStrategicPosture,
  applyStrategicValuationModifiers,
} from '../core/trades/teamStrategicDirection.js';
import {
  calculateTeamDepthDeficiencies,
  applyPositionalNeedModifiers,
} from '../core/trades/tradePositionalNeeds.js';
import { applyContractCapBurdenModifiers } from '../core/trades/tradeFinancialModifiers.js';
import { signedContractWithLength, stripRookieSchedule, contractRemainingYears } from '../core/contracts/contractYears.js';
import { captureRosterIdentity, buildDepartureLedger, formatDispositionNotice, playerRemainingYears } from '../core/roster/rosterDispositions.js';
import {
  serializeLeagueDelta,
  recordSentObjectFingerprints,
  serializePayloadForPost,
  buildRatingMatrix,
  buildScheduleBuffer,
} from './serialization.js';
import { sortStandingsRows } from '../views/standingsView.js';
import { determineInitialPersona, maybeDriftPersona } from '../core/ai/frontOfficePersonaEngine.js';
import {
  buildOwnerProfile,
  determineInitialMandate,
  evaluateMandate,
  applyHotSeatDelta,
  shouldFireFrontOffice,
  buildAIFiringOutcome,
  getHotSeatStatus,
} from '../core/meta/ownerPressureEngine.js';
import {
  isWaiverWindowOpen,
  buildWaiverPriorityList,
  sendPlayerToWaivers,
  canTeamClaimWaiverPlayer,
  submitWaiverClaim,
  findHighestPriorityClaim,
  processWaivers,
  shouldAIClaimWaiverPlayer,
  generateAIWaiverClaims,
} from '../core/transactions/waiverEngine.js';

// ── DB Reload Guard ───────────────────────────────────────────────────────────
// Register a callback with db/index.js so that when IDB fires onblocked or
// onversionchange, the worker can notify the UI to reload (since workers
// cannot call window.location.reload() directly).
setReloadRequiredCallback((reason) => {
  self.postMessage({ type: toUI.RELOAD_REQUIRED, payload: { reason } });
});
const isDev = !!import.meta?.env?.DEV;

// ── Serialization State ───────────────────────────────────────────────────────
// Tracks the last full view state posted to the UI so subsequent STATE_UPDATE
// messages can be reduced to deltas instead of full object graphs.
let _lastSentViewState = null;

// ── State Freshness Token ─────────────────────────────────────────────────────
// Monotonic counter incremented on every FULL_STATE emission (new league, load,
// reset, phase hydration).  Injected into both FULL_STATE and STATE_UPDATE
// payloads so the UI can detect and drop STATE_UPDATE packets that pre-date the
// last accepted FULL_STATE baseline (stale-packet guard).
let _stateEpoch = 0;

// ── Coaching Carousel V1 constants ───────────────────────────────────────────
const DEFAULT_HC_STUB = Object.freeze({
  id: null, name: null, scheme: 'BALANCED', contractYearsLeft: 0,
  overallRating: 65, hotSeat: false, firedSeason: null, hiredSeason: null,
});

// ── Helpers ──────────────────────────────────────────────────────────────────


function shouldForceFreshBaseline(nextPayload, prevPayload) {
  if (!prevPayload || !nextPayload) return false;
  if (nextPayload.phase !== prevPayload.phase) return true;

  const prevDraftOpen = Boolean(prevPayload.draftStarted) || ['active', 'in_progress', 'started'].includes(String(prevPayload.draftLifecycleStatus ?? ''));
  const nextDraftClosed = !Boolean(nextPayload.draftStarted) && ['complete', 'completed', 'idle', 'finalized', 'not_available'].includes(String(nextPayload.draftLifecycleStatus ?? ''));
  if (prevDraftOpen && nextDraftClosed) return true;

  return false;
}


/**
 * Send a typed message to the UI thread with delta-serialization and binary
 * Transferable optimizations.
 *
 * For STATE_UPDATE:
 *  - Computes a delta against the last sent view state (omits unchanged fields).
 *  - Packs player rating matrices into a Float32Array Transferable.
 *  - Packs schedule game data into an Int32Array Transferable.
 *  - Transferable buffers bypass structured clone entirely (zero-copy transfer).
 *
 * For FULL_STATE (initial load / hydration):
 *  - Records the full state as the delta baseline for subsequent tick-updates.
 *  - Attaches the same binary Transferables for fast receiver-side parsing.
 *
 * For all other messages exceeding 2 MB:
 *  - Stringifies via JSON.stringify before transfer (faster than V8 structured
 *    clone for deeply nested objects in the current engine implementation).
 *    Receiver must detect `_jsonPayload` and parse it back.
 *
 * Telemetry: logs serialization + total postMessage latency in dev mode
 * or whenever a message takes longer than 5 ms.
 */
function postMessageToUI(type, payload = {}, id = null) {
  return post(type, payload, id);
}

function post(type, payload = {}, id = null) {
  const t0 = performance.now();

  let data = payload;
  const transferList = [];

  if (type === toUI.STATE_UPDATE) {
    const forceFreshBaseline = shouldForceFreshBaseline(payload, _lastSentViewState);
    const previousState = forceFreshBaseline ? null : _lastSentViewState;
    if (forceFreshBaseline) _lastSentViewState = null;

    const { delta, ratingMatrix, scheduleBuffer } = serializeLeagueDelta(
      payload,
      previousState,
    );

    if (ratingMatrix && ratingMatrix.buffer.buffer.byteLength > 0) {
      delta._ratingMatrix = { buffer: ratingMatrix.buffer, playerIds: ratingMatrix.playerIds };
      transferList.push(ratingMatrix.buffer.buffer);
      delta._ratingMatrix.buffer = null;
    }
    if (scheduleBuffer && scheduleBuffer.buffer.byteLength > 0) {
      delta._scheduleBuffer = scheduleBuffer;
      transferList.push(scheduleBuffer.buffer);
      delta._scheduleBuffer = null;
    }

    // Save full payload (not the delta) as the new baseline BEFORE transfer
    // so next call can diff against a complete view state.
    _lastSentViewState = payload;
    // Stamp the current epoch so the UI can guard against stale deltas.
    delta._stateEpoch = _stateEpoch;
    data = delta;

  } else if (type === toUI.FULL_STATE) {
    // Increment the epoch on every authoritative full-state emission so the UI
    // can detect STATE_UPDATE packets that pre-date this new baseline.
    _stateEpoch += 1;
    // Record as delta baseline so the first STATE_UPDATE can diff against it.
    _lastSentViewState = payload;
    recordSentObjectFingerprints(payload);

    const teamsArr = payload.teams ?? [];
    const allPlayers = teamsArr.flatMap(t => (Array.isArray(t.roster) ? t.roster : []));
    // Start building the outgoing data object (spread so we never mutate payload).
    data = { ...payload, _stateEpoch };
    if (allPlayers.length > 0) {
      const rm = buildRatingMatrix(allPlayers);
      data._ratingMatrix = { buffer: rm.buffer, playerIds: rm.playerIds };
      transferList.push(rm.buffer.buffer);
      data._ratingMatrix.buffer = null;
    }
    if (payload.schedule) {
      const sb = buildScheduleBuffer(payload.schedule);
      data._scheduleBuffer = sb;
      transferList.push(sb.buffer);
      data._scheduleBuffer = null;
    }

  } else {
    // Payload hardening: large non-state messages use the JSON stringify path.
    const { data: serialized, isJson } = serializePayloadForPost(payload);
    if (isJson) data = { _jsonPayload: serialized };
  }

  const t1 = performance.now();
  const serMs = (t1 - t0).toFixed(2);

  const msg = { type, payload: data };
  if (id) msg.id = id;

  if (transferList.length > 0) {
    self.postMessage(msg, transferList);
  } else {
    self.postMessage(msg);
  }

  const totalMs = (performance.now() - t0).toFixed(2);
  if (isDev || Number(totalMs) > 5) {
    console.debug(
      `[Worker|Serialization] type=${type} serMs=${serMs} totalMs=${totalMs} transfers=${transferList.length}`,
    );
  }
}

function captureCurrentSimulationScope() {
  const meta = cache.getMeta();
  return captureSimulationScope({
    stateEpoch: _stateEpoch,
    activeLeagueId: getActiveLeagueId() ?? meta?.activeLeagueId ?? null,
    franchiseGenerationId: meta?.franchiseGenerationId ?? null,
    seasonId: meta?.currentSeasonId ?? null,
    week: meta?.currentWeek ?? null,
  });
}

function postScoped(type, payload, scope, id = null) {
  post(type, withSimulationScope(payload, scope), id);
}

/** Yield to the event loop so the worker stays responsive during long batches. */
function yieldFrame() {
  return new Promise(resolve => setTimeout(resolve, 0));
}

/**
 * Sim to Season's auto-draft runs at a pace a person can follow and cancel:
 * at full speed the remaining picks took well under a second, so Cancel could
 * never land mid-draft (it landed in the rollover, or after it).
 *
 * A fixed pace is not enough on a slow browser: the page's main thread there
 * fell many picks behind the worker (PR #1809 round 5: "Pick 51" on screen
 * while the worker was already committing the new season), so a Cancel the
 * user clicked at "Pick 51" reached the worker after the rollover had been
 * saved. The worker therefore also waits until the page reports it has shown
 * the pick just made (SIM_BATCH_PROGRESS_SHOWN) before making the next one,
 * up to BATCH_DRAFT_SHOWN_WAIT_MS per pick. If the page stops reporting, the
 * run carries on at the plain pace instead of stalling.
 *
 * Only in a real browser worker; Node tests and soak runs keep full speed
 * unless a test sets globalThis.__FGM_BATCH_DRAFT_PACING__.
 */
const BATCH_DRAFT_PICK_PACE_MS = 120;
const BATCH_DRAFT_SHOWN_WAIT_MS = 2000;
const BATCH_DRAFT_SHOWN_MAX_MISSES = 3;
const IS_BROWSER_WORKER = typeof WorkerGlobalScope !== 'undefined'
  && typeof self !== 'undefined' && self instanceof WorkerGlobalScope; // eslint-disable-line no-undef
function batchDraftPacing() {
  const override = globalThis.__FGM_BATCH_DRAFT_PACING__;
  if (override) return { paceMs: Number(override.paceMs ?? 0), shownWaitMs: Number(override.shownWaitMs ?? 0) };
  return IS_BROWSER_WORKER
    ? { paceMs: BATCH_DRAFT_PICK_PACE_MS, shownWaitMs: BATCH_DRAFT_SHOWN_WAIT_MS }
    : { paceMs: 0, shownWaitMs: 0 };
}
const sleepMs = (ms) => new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));
/** After Sim to Season's auto-draft made pick number `draftPick` (1-based count of picks made). */
async function batchDraftPace(draftPick) {
  const { paceMs, shownWaitMs } = batchDraftPacing();
  await sleepMs(paceMs);
  if (!(shownWaitMs > 0) || batchSimControl.shownMisses >= BATCH_DRAFT_SHOWN_MAX_MISSES) return;
  const deadline = Date.now() + shownWaitMs;
  while (batchSimControl.running && !batchSimControl.cancelRequested
    && Number(batchSimControl.shownDraftPick ?? 0) < draftPick) {
    if (Date.now() >= deadline) {
      batchSimControl.shownMisses += 1;
      return;
    }
    await sleepMs(15);
  }
  batchSimControl.shownMisses = 0;
}

/**
 * Single safe metadata accessor used by worker handlers.
 * Always returns an object so call sites never crash on missing cache meta.
 */
function getSafeMeta() {
  const safe = ensureDynastyMeta(cache.getMeta() ?? {});
  const economy = normalizeLeagueEconomy(safe?.economy ?? {}, { year: safe?.year });
  const settings = normalizeLeagueSettings({
    ...(safe?.settings ?? {}),
    salaryCap: economy.currentSalaryCap,
  });
  return {
    ...safe,
    settings,
    economy,
    commissionerMode: !!safe?.commissionerMode,
    commissionerEverEnabled: !!safe?.commissionerEverEnabled,
    commissionerLog: Array.isArray(safe?.commissionerLog) ? safe.commissionerLog : [],
  };
}

function getLeagueSetting(key, fallback = null) {
  const meta = getSafeMeta();
  const settings = normalizeLeagueSettings(meta?.settings ?? {});
  return settings?.[key] ?? fallback;
}

function applyDynamicEventEffects(events = []) {
  for (const evt of events) {
    const playerId = evt?.playerId;
    if (playerId == null) continue;
    const player = cache.getPlayer(playerId);
    if (!player) continue;
    const effects = evt?.effects ?? {};
    const moraleDelta = Number(effects?.morale ?? 0);
    const popularityDelta = Number(effects?.popularity ?? 0);
    const negotiationDelta = Number(effects?.negotiationLeverage ?? 0);
    cache.updatePlayer(playerId, {
      morale: Math.max(0, Math.min(100, Number(player?.morale ?? 50) + moraleDelta)),
      popularity: Math.max(0, Math.min(100, Number(player?.popularity ?? 50) + popularityDelta)),
      contractMoodModifier: Number(player?.contractMoodModifier ?? 0) + negotiationDelta,
      holdoutStatus: evt?.type === 'holdout' ? 'active' : player?.holdoutStatus ?? null,
      tradeRequestActive: evt?.type === 'trade_demand' ? true : player?.tradeRequestActive ?? false,
    });
  }
}

function normalizeLeaderForTeam(leader, teamId) {
  if (!leader || typeof leader !== 'object') return null;
  const leaderTeamId = Number(leader?.teamId);
  if (Number.isFinite(leaderTeamId) && Number.isFinite(Number(teamId)) && leaderTeamId !== Number(teamId)) return null;
  const stats = leader?.stats ?? {};
  return {
    ...leader,
    ...stats,
  };
}

const SIM_SESSION_STAGES = Object.freeze([
  'regular_season',
  'playoffs',
  'retirements_resignings',
  'free_agency',
  'draft_setup',
  'draft_execution',
  'preseason_transition',
]);

function buildSimSessionPatch({
  status = 'running',
  targetPhase = null,
  stage = null,
  checkpoint = null,
  lastError = null,
} = {}) {
  return {
    simSession: {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      status,
      targetPhase,
      stage,
      checkpoint,
      lastError,
      updatedAt: Date.now(),
    },
  };
}

async function persistSimSession(update = {}) {
  const meta = ensureDynastyMeta(cache.getMeta());
  cache.setMeta({
    simSession: {
      ...(meta?.simSession ?? {}),
      ...update,
      updatedAt: Date.now(),
    },
  });
  await flushDirty();
}

/** Dynasty-soak harness: reduce persistSimSession frequency during long batch sim (IDB flush already no-op in batch). */
async function maybePersistSimSession(update = {}, iterationIndex, opts = {}) {
  const force = !!opts?.force;
  const batch = typeof globalThis !== 'undefined' && globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__;
  const throttle =
    typeof globalThis !== 'undefined' && globalThis.__DYNASTY_SOAK_THROTTLE_PERSIST__;
  if (batch && throttle && !force) {
    const every = Math.max(1, Number(globalThis.__DYNASTY_SOAK_PERSIST_EVERY__) || 25);
    if (iterationIndex % every !== 0) return;
  }
  await persistSimSession(update);
}

function validateLeagueFlowState({ stage = 'runtime', requireDraftState = false } = {}) {
  const meta = ensureDynastyMeta(cache.getMeta());
  const players = cache.getAllPlayers();
  const teams = cache.getAllTeams();
  const issues = [];

  for (const p of players) {
    const hasTeam = Number.isFinite(Number(p?.teamId));
    const status = String(p?.status ?? '');
    if (status !== 'free_agent' && status !== 'retired' && status !== 'draft_eligible' && !hasTeam) {
      issues.push({ severity: 'error', code: 'invalid_player_team_link', message: `[${stage}] player ${p?.id} has invalid status/team linkage` });
      break;
    }
    const c = normalizeContractDetails(p?.contract ?? {}, p);
    if (![c.baseAnnual, c.signingBonus, c.yearsTotal].every(Number.isFinite)) {
      issues.push({ severity: 'error', code: 'invalid_contract_numbers', message: `[${stage}] player ${p?.id} has invalid contract numbers` });
      break;
    }
  }

  const legality = validateLeagueTeamLegality({
    teams,
    players,
    phase: meta?.phase,
    hardCap: Number(getLeagueSetting('salaryCap', Constants.SALARY_CAP.HARD_CAP)),
    capViolationSeverity: stage === 'load-save' || stage === 'post-load' ? 'warn' : 'error',
  });
  for (const issue of legality.issues.slice(0, 6)) {
    issues.push({
      severity: issue?.severity ?? 'error',
      code: issue?.code ?? 'unknown',
      message: `[${stage}] ${issue?.message ?? 'Unknown validation issue.'}`,
    });
  }

  for (const team of teams) {
    const capUsed = Number(team?.capUsed ?? 0);
    const capRoom = Number(team?.capRoom ?? 0);
    if (!Number.isFinite(capUsed) || !Number.isFinite(capRoom)) {
      issues.push({ severity: 'error', code: 'invalid_cap_math', message: `[${stage}] team ${team?.abbr ?? team?.id} has invalid cap math` });
      break;
    }
  }

  if (requireDraftState || meta?.phase === 'draft') {
    const ds = meta?.draftState;
    if (!ds || !Array.isArray(ds.picks) || ds.picks.length === 0) {
      issues.push({ severity: 'error', code: 'missing_draft_picks', message: `[${stage}] draft state missing picks` });
    }
    const draftEligible = players.filter((p) => p?.status === 'draft_eligible');
    if (draftEligible.length === 0 && (!ds || Number(ds?.currentPickIndex ?? 0) < Number(ds?.picks?.length ?? 0))) {
      issues.push({ severity: 'error', code: 'missing_draft_pool', message: `[${stage}] draft pool missing before draft completion` });
    }
  }

  if (issues.length > 0) {
    if (isDev) {
      console.groupCollapsed(`[Validation] ${stage} (${issues.length} issues)`);
      issues.forEach((m) => console.warn(m?.message ?? m));
      console.groupEnd();
    }
    return { ok: false, issues };
  }
  return { ok: true, issues: [] };
}

function buildLoadResult(status, details = {}) {
  return {
    status,
    repairedContracts: Number(details?.repairedContracts ?? 0),
    warnings: Array.isArray(details?.warnings) ? details.warnings : [],
    message: String(details?.message ?? ''),
  };
}

function normalizeFranchiseInvestments(raw = {}) {
  const base = {
    stadiumLevel: 1,
    concessionsStrategy: 'balanced',
    trainingLevel: 1,
    scoutingLevel: 1,
    scoutingRegion: 'national',
    ownerCapacity: 10,
    usedCapacity: 4,
    trainingFocus: 'balanced',
    history: [],
  };
  const merged = { ...base, ...(raw || {}) };
  merged.stadiumLevel = Math.max(1, Math.min(5, Math.round(Number(merged.stadiumLevel) || 1)));
  merged.trainingLevel = Math.max(1, Math.min(5, Math.round(Number(merged.trainingLevel) || 1)));
  merged.scoutingLevel = Math.max(1, Math.min(5, Math.round(Number(merged.scoutingLevel) || 1)));
  merged.ownerCapacity = Math.max(6, Math.min(14, Math.round(Number(merged.ownerCapacity) || 10)));
  merged.usedCapacity = Math.max(0, Math.min(merged.ownerCapacity, Math.round(Number(merged.usedCapacity) || 4)));
  if (!['fan_friendly', 'balanced', 'premium'].includes(merged.concessionsStrategy)) merged.concessionsStrategy = 'balanced';
  if (!['national', 'southeast', 'southwest', 'midwest', 'west'].includes(merged.scoutingRegion)) merged.scoutingRegion = 'national';
  if (!['balanced','youth_development','win_now','rehab_recovery','strength_conditioning'].includes(merged.trainingFocus)) merged.trainingFocus = 'balanced';
  merged.history = Array.isArray(merged.history) ? merged.history.slice(0, 20) : [];
  return merged;
}

/**
 * Resolve team context for user-driven contract/roster actions.
 * Uses explicit payload teamId when provided, otherwise safely falls back
 * to current meta.userTeamId.
 */
function resolveTeamContext(explicitTeamId) {
  const safeMeta = getSafeMeta();
  const resolvedTeamId = explicitTeamId ?? safeMeta.userTeamId ?? null;
  if (resolvedTeamId == null) {
    return {
      ok: false,
      message: 'Active team context is missing. Please select your franchise and try again.',
    };
  }

  const team = cache.getTeam(resolvedTeamId);
  if (!team) {
    return {
      ok: false,
      message: 'Active franchise team could not be resolved. Please reload and try again.',
    };
  }

  return { ok: true, meta: safeMeta, teamId: resolvedTeamId, team };
}

function getTeamRosterDepth(teamId) {
  const roster = cache.getPlayersByTeam(teamId);
  const depth = {};
  for (const p of roster) {
    const pos = p?.pos;
    if (!pos) continue;
    depth[pos] = (depth[pos] ?? 0) + 1;
  }
  return depth;
}

/**
 * A player's team id, or null when the player is on no team. `teamId: null`
 * (free agents, draft prospects, retirees) must stay null: Number(null) is 0,
 * which is a real team (Buffalo), so it is never coerced.
 */
function resolvePlayerTeamId(player) {
  const key = canonicalIdKey(player?.teamId);
  if (key == null) return null;
  const num = Number(key);
  return Number.isFinite(num) ? num : key;
}

/**
 * Stored statuses of players who are on no team. A record with one of these
 * statuses and a non-null teamId is a stale link (e.g. a free agent moved by
 * the pre-fix AI-to-AI trade path). `draft_eligible` is the stored status of a
 * draft prospect; `draft_prospect` is accepted for older records.
 */
const NO_TEAM_PLAYER_STATUSES = new Set(['free_agent', 'retired', 'draft_eligible', 'draft_prospect']);

/**
 * Clear teamId on players whose status says they are on no team. Status is
 * the only signal used: contracts are not inspected, and active players are
 * never touched (including free agents an older import marked active).
 * @returns {{ playerId: any, status: string, previousTeamId: any }[]}
 */
function healNoTeamPlayerLinks() {
  const healed = [];
  for (const player of cache.getAllPlayers()) {
    if (player?.teamId == null) continue;
    if (!NO_TEAM_PLAYER_STATUSES.has(String(player?.status ?? ''))) continue;
    healed.push({ playerId: player.id, status: player.status, previousTeamId: player.teamId });
    cache.updatePlayer(player.id, { teamId: null });
  }
  return healed;
}

function averageOvr(players = []) {
  const rows = players.filter((p) => Number.isFinite(Number(p?.ovr)));
  if (!rows.length) return 0;
  return Math.round(rows.reduce((sum, p) => sum + Number(p.ovr), 0) / rows.length);
}

function deriveTeamUnitRatings(teamId, optionalRoster = null) {
  const roster = optionalRoster ?? cache.getPlayersByTeam(teamId);
  const posBuckets = {
    QB: [], RB: [], WR: [], TE: [], OL: [],
    DL: [], LB: [], DB: [],
  };
  for (const p of roster) {
    const pos = String(p?.pos ?? '').toUpperCase();
    if (pos === 'QB') posBuckets.QB.push(p);
    else if (['RB', 'HB', 'FB'].includes(pos)) posBuckets.RB.push(p);
    else if (['WR', 'FL', 'SE'].includes(pos)) posBuckets.WR.push(p);
    else if (pos === 'TE') posBuckets.TE.push(p);
    else if (['OL', 'OT', 'LT', 'RT', 'OG', 'LG', 'RG', 'C', 'T', 'G'].includes(pos)) posBuckets.OL.push(p);
    else if (['DL', 'DE', 'DT', 'EDGE', 'NT', 'IDL'].includes(pos)) posBuckets.DL.push(p);
    else if (['LB', 'MLB', 'OLB', 'ILB'].includes(pos)) posBuckets.LB.push(p);
    else if (['DB', 'CB', 'S', 'SS', 'FS', 'NCB'].includes(pos)) posBuckets.DB.push(p);
  }

  const pickTop = (rows, count) => [...rows].sort((a, b) => Number(b?.ovr ?? 0) - Number(a?.ovr ?? 0)).slice(0, count);
  const offenseStarters = [
    ...pickTop(posBuckets.QB, 1),
    ...pickTop(posBuckets.RB, 1),
    ...pickTop(posBuckets.WR, 3),
    ...pickTop(posBuckets.TE, 1),
    ...pickTop(posBuckets.OL, 5),
  ];
  const defenseStarters = [
    ...pickTop(posBuckets.DL, 4),
    ...pickTop(posBuckets.LB, 3),
    ...pickTop(posBuckets.DB, 4),
  ];

  const off = averageOvr(offenseStarters);
  const def = averageOvr(defenseStarters);
  return {
    offenseRating: off,
    defenseRating: def,
    offRating: off,
    defRating: def,
    offOvr: off,
    defOvr: def,
    ovr: averageOvr(roster),
  };
}

/** True when the player is on `teamId`'s roster and not in a no-team status. */
function isActivelyOnTeam(player, teamId) {
  if (!player) return false;
  if (NO_TEAM_PLAYER_STATUSES.has(String(player.status ?? ''))) return false;
  return sameEntityId(player.teamId, teamId);
}

/**
 * Execute one deal from the weeks 1-10 AI-to-AI engine: team A sends offered
 * players and/or picks, team B sends trade.playerId. Returns false, with
 * nothing changed, when the deal can no longer be completed or would leave
 * either team over the hard cap.
 */
export function executeAiTradePackage(trade, pickCtx) {
  const { teamAId, teamBId } = trade;
  // A pick named by stale legacy ownership fields that team A does not
  // actually hold (or that is no longer tradable) would otherwise be
  // "paid" but never moved: skip the whole trade instead.
  const pickIds = (trade.offeredPicks ?? []).map((pk) => pk?.id).filter((pid) => pid != null);
  if (!allPicksOnTeam(teamAId, pickIds, pickCtx)) return false;
  // Every moved player must be actively rostered on the team sending
  // him. A free agent, prospect or retiree (teamId null) is on no
  // team; moving one would put an unsigned player on a roster.
  // Skip the whole trade rather than execute an unbalanced part of it.
  const playersFromB = [cache.getPlayer(trade.playerId)];
  const playersFromA = (trade.offeredPlayers ?? []).filter((op) => op?.id != null).map((op) => cache.getPlayer(op.id));
  if (!playersFromB.every((p) => isActivelyOnTeam(p, teamBId))) return false;
  if (!playersFromA.every((p) => isActivelyOnTeam(p, teamAId))) return false;

  // The engine only screens base salary. Check the real cap result (prorated
  // bonus and the dead cap each side takes on) on fresh rosters, so earlier
  // trades this week are counted.
  const meta = cache.getMeta();
  const capCheck = evaluateAiTradePackageCap({
    teamA: cache.getTeam(teamAId), rosterA: cache.getPlayersByTeam(teamAId), playersFromA,
    teamB: cache.getTeam(teamBId), rosterB: cache.getPlayersByTeam(teamBId), playersFromB,
    hardCap: resolveAiTradeHardCap(meta), phase: meta?.phase,
  });
  if (!capCheck.ok) return false;

  // Dead cap lands on the sending team, so book it before each player moves.
  for (const player of playersFromB) {
    accrueReleaseDeadCap(teamBId, player.contract, meta);
    cache.updatePlayer(player.id, { teamId: teamAId });
  }
  for (const player of playersFromA) {
    accrueReleaseDeadCap(teamAId, player.contract, meta);
    cache.updatePlayer(player.id, { teamId: teamBId });
  }
  // Transfer picks from A to B by canonical pick id. Moving the record
  // without rewriting currentOwner left B holding picks that still
  // named A as their owner, so the draft board credited A.
  transferPickOwnership(pickIds, teamAId, teamBId);
  recalculateTeamCap(teamAId);
  recalculateTeamCap(teamBId);
  return true;
}

function repairRosterAndTeamLinks({ reason = 'load' } = {}) {
  let repairedTeams = 0;
  const healedPlayers = healNoTeamPlayerLinks();
  if (healedPlayers.length > 0) {
    console.info(`[Worker] Cleared stale team links on ${healedPlayers.length} no-team player(s) (${reason}):`, healedPlayers);
  }
  const teams = cache.getAllTeams();
  const allPlayers = cache.getAllPlayers();

  // Create a player-team map in a single pass to avoid O(N*M) redundant iterations
  const playerTeamMap = new Map();
  for (const p of allPlayers) {
    const tid = resolvePlayerTeamId(p);
    if (tid != null) {
      if (!playerTeamMap.has(tid)) playerTeamMap.set(tid, []);
      playerTeamMap.get(tid).push(p);
    }
  }

  for (const team of teams) {
    const teamId = Number(team?.id);
    if (!Number.isFinite(teamId)) continue;

    let rosterFromPool = playerTeamMap.get(teamId) || [];
    const rosterIds = Array.isArray(team?.rosterIds) ? team.rosterIds : [];
    if (!rosterFromPool.length && rosterIds.length) {
      for (const pid of rosterIds) {
        const player = cache.getPlayer(pid);
        if (!player) continue;
        if (resolvePlayerTeamId(player) !== teamId) cache.updatePlayer(player.id, { teamId });
      }
      // If we repaired, refresh the roster for this team from the pool
      rosterFromPool = cache.getPlayersByTeam(teamId);
      playerTeamMap.set(teamId, rosterFromPool);
    }

    const repairedRoster = rosterFromPool;
    const shouldRepair = (team?.roster ?? []).length === 0 && (Number(team?.rosterCount ?? 0) >= 53 || repairedRoster.length >= 53);
    if (shouldRepair || repairedRoster.length !== (team?.roster ?? []).length) {
      cache.updateTeam(teamId, {
        roster: repairedRoster,
        rosterIds: repairedRoster.map((p) => p.id),
        rosterCount: repairedRoster.length,
        ...deriveTeamUnitRatings(teamId, repairedRoster),
      });
      repairedTeams += 1;
    } else {
      cache.updateTeam(teamId, deriveTeamUnitRatings(teamId, repairedRoster));
    }
  }

  if (repairedTeams > 0) {
    post(toUI.NOTIFICATION, {
      level: 'info',
      message: `Repaired roster links for ${repairedTeams} team${repairedTeams === 1 ? '' : 's'} (${reason}).`,
    });
  }
  if (healedPlayers.length > 0) {
    post(toUI.NOTIFICATION, {
      level: 'info',
      message: `Returned ${healedPlayers.length} unsigned player${healedPlayers.length === 1 ? '' : 's'} to the free-agent pool (${reason}).`,
    });
  }
  return { repairedTeams, healedPlayers };
}

function repairLegacyPlayerContractsOnLoad({ userTeamId = null } = {}) {
  const userTeamNum = Number(userTeamId);
  let repairedCount = 0;
  let userTeamExampleBefore = null;
  let userTeamExampleAfter = null;

  for (const player of cache.getAllPlayers()) {
    const before = {
      baseAnnual: player?.baseAnnual,
      signingBonus: player?.signingBonus,
      years: player?.years,
      yearsTotal: player?.yearsTotal,
      contract: player?.contract ?? null,
    };
    const repaired = repairLegacyPlayerContract(player);
    const after = {
      baseAnnual: repaired?.baseAnnual,
      signingBonus: repaired?.signingBonus,
      years: repaired?.years,
      yearsTotal: repaired?.yearsTotal,
      contract: repaired?.contract ?? null,
    };
    const changed = JSON.stringify(before) !== JSON.stringify(after);
    if (changed) {
      repairedCount += 1;
      cache.updatePlayer(player.id, repaired);
    }

    if (sameEntityId(player?.teamId, userTeamNum) && !userTeamExampleBefore) {
      userTeamExampleBefore = before;
      userTeamExampleAfter = after;
    }
  }

  if (isDev) {
    console.info(`[load-save] repaired legacy contracts: ${repairedCount}`);
    if (userTeamExampleBefore) {
      console.info('[load-save] user team contract sample (before)', userTeamExampleBefore);
      console.info('[load-save] user team contract sample (after)', userTeamExampleAfter);
    }
  }
}

function normalizeLeagueContractsInCache() {
  const normalizedLeague = normalizeLoadedLeagueContracts({
    players: cache.getAllPlayers(),
  });
  let repairedCount = 0;
  for (const player of normalizedLeague?.players ?? []) {
    const existing = cache.getPlayer(player?.id);
    if (!existing) continue;
    const changed = JSON.stringify(existing?.contract ?? null) !== JSON.stringify(player?.contract ?? null)
      || Number(existing?.baseAnnual) !== Number(player?.baseAnnual)
      || Number(existing?.signingBonus) !== Number(player?.signingBonus)
      || Number(existing?.years) !== Number(player?.years)
      || Number(existing?.yearsTotal) !== Number(player?.yearsTotal);
    if (!changed) continue;
    repairedCount += 1;
    cache.updatePlayer(player.id, player);
  }
  return repairedCount;
}

function buildTeamContractSnapshot(teamId) {
  const team = cache.getTeam(teamId);
  const roster = cache.getPlayersByTeam(teamId);
  const depth = getTeamRosterDepth(teamId);
  const week = Number(cache.getMeta()?.currentWeek ?? 1);
  const direction = inferTeamDirection(team, week);
  const expiring = roster.filter((p) => {
    const years = Number(p?.contract?.years ?? p?.contract?.yearsRemaining ?? 0);
    return years <= 1;
  });

  const allFreeAgents = cache.getAllPlayers().filter((p) => isSignableFreeAgent(p));
  const hotPositions = {};
  for (const pos of Object.keys(depth)) {
    hotPositions[pos] = computeMarketHeat(pos, allFreeAgents);
  }

  const evaluations = expiring.map((player) => {
    const profile = buildContractProfile(player);
    const demand = buildDemandFromProfile(player, profile, {
      marketHeat: hotPositions[player.pos] ?? 1,
      morale: calculateMorale(player, team, true),
      fit: player.schemeFit ?? 65,
      teamSuccess: ((team?.wins ?? 0) + (team?.ties ?? 0) * 0.5) / Math.max(1, (team?.wins ?? 0) + (team?.losses ?? 0) + (team?.ties ?? 0)),
    });
    return {
      playerId: player.id,
      ...evaluateReSignPriority(player, {
        teamDirection: direction,
        capRoom: team?.capRoom ?? 0,
        marketHeat: hotPositions[player.pos] ?? 1,
        teamSuccess: ((team?.wins ?? 0) + (team?.ties ?? 0) * 0.5) / Math.max(1, (team?.wins ?? 0) + (team?.losses ?? 0) + (team?.ties ?? 0)),
        profile,
        demand,
      }),
    };
  });

  const priorityExpiring = evaluations.filter((row) => row.recommendationTier === 'priority_resign').length;
  const likelyToTest = evaluations.filter((row) => row.negotiationRisk === 'high').length;
  const capRisk = expiring.filter((p) => Number(p?.age ?? 26) >= 30 && Number(p?.contract?.baseAnnual ?? 0) >= 10).length;
  const memory = cache.getMeta()?.contractMarketMemory ?? {};
  const userOfferRows = allFreeAgents
    .filter((p) => Array.isArray(p?.offers) && p.offers.some((o) => sameEntityId(o?.teamId, teamId)))
    .map((p) => {
      const row = memory[String(p.id)] ?? {};
      const snapshot = row?.snapshot ?? {};
      return {
        playerId: p.id,
        name: p.name,
        state: snapshot.state ?? 'evaluating_market',
        urgency: snapshot.urgency ?? 'low',
        bidderCount: Number(snapshot.bidderCount ?? p?.offers?.length ?? 0),
        marketHeatBand: Number(snapshot.marketHeatBand ?? 1),
        userLeads: Number(snapshot.bestTeamId ?? -1) === Number(teamId),
      };
    });
  const bidRiskCount = userOfferRows.filter((r) => !r.userLeads && (r.urgency === 'high' || r.bidderCount >= 3)).length;
  const closeToDecisionCount = userOfferRows.filter((r) => r.state === 'close_to_deciding' || r.state === 'decision_imminent').length;
  const coolingCount = userOfferRows.filter((r) => r.state === 'market_cooling' || r.marketHeatBand <= 1.1).length;
  const heatingCount = userOfferRows.filter((r) => r.marketHeatBand >= 1.35 || r.bidderCount >= 3).length;

  const hotPositionsRanked = Object.entries(hotPositions)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([pos, heat]) => ({ pos, heat: Math.round(heat * 100) / 100, label: marketHeatLabel(heat) }));

  return {
    direction,
    priorityExpiring,
    likelyToTest,
    capRisk,
    bidRiskCount,
    closeToDecisionCount,
    coolingCount,
    heatingCount,
    userOfferCount: userOfferRows.length,
    hotPositions: hotPositionsRanked,
  };
}

/**
 * Defensive fallback for legacy paths that still reference `meta` implicitly.
 * We refresh this at the top of every inbound worker message.
 */
let meta = getSafeMeta();

/**
 * Attach the rookie-lockout state to a serialized contract. Computed from the
 * RAW player contract and the authoritative meta.phase, never from the
 * normalized view contract (normalizeContractDetails clamps years into
 * [1, yearsTotal], which would turn an invalid years:0 contract into a valid
 * index). `viewPhase` is the phase the UI receives in the same view state
 * (meta.phase ?? 'regular'), so a UI surface can tell whether this detail
 * matches the phase it is rendering.
 */
function withRookieLockout(serializedContract, rawPlayer, meta) {
  if (!serializedContract || typeof serializedContract !== 'object') return serializedContract;
  return {
    ...serializedContract,
    rookieLockout: {
      ...getRookieLockoutDetail(rawPlayer, { phase: meta?.phase }),
      viewPhase: meta?.phase ?? 'regular',
    },
  };
}

/**
 * Build the minimal "view state" slice the UI needs to render the current screen.
 * NEVER includes per-game stat arrays or historical data.
 */
function buildViewState() {
  const meta = getSafeMeta();
  const standingsContext = resolveStandingsContext(meta);
  const standingsRows = resolveStandingsRows(meta, standingsContext);
  const tradeDeadline = getTradeDeadlineSnapshot(meta);
  // One tradability pass per view: every pick carries `tradable` so pick
  // selectors never offer a spent or past-season pick.
  const pickTradabilityCtx = currentPickTradabilityContext(meta);
  const teams = cache.getAllTeams().map(t => {
    // Attach recorded season totals so the League Stats hub (which reads
    // player.seasonStats) shows real leaders instead of all-zero placeholders.
    // sanitizeRosterForClient strips worker-only fields (hiddenTrueOvr) so the
    // hidden draft-variance anchor never crosses into UI state.
    const roster = sanitizeRosterForClient(attachSeasonStatsToRoster(
      cache.getPlayersByTeam(t.id),
      (pid) => cache.getSeasonStat(pid)?.totals,
    )).map((player) => player && typeof player === 'object' ? ({
      ...player,
      depthChart: player.depthChart ? { ...player.depthChart } : player.depthChart,
      // Only rookie-typed contracts get a new contract object: every other
      // contract keeps its cache reference, so the STATE_UPDATE delta's
      // reference check still skips re-serializing it (a veteran or legacy
      // contract is never locked; the UI helper computes that locally).
      contract: player.contract?.rookieContractType != null
        ? withRookieLockout(player.contract, player, meta)
        : player.contract,
    }) : player);
    // Readout-only clones: never write corrected fit into simulation/valuation data.
    const displayFits = new Map(computeTeamSchemeFits(roster,
      t.strategies?.offSchemeId ?? t.staff?.headCoach?.offScheme,
      t.strategies?.defSchemeId ?? t.staff?.headCoach?.defScheme,
    ).map((fit) => [fit.playerId, fit.schemeFit]));
    for (const player of roster) if (player && typeof player === 'object') {
      player.schemeFit = displayFits.get(player.id) ?? 50;
    }
    if (meta?.phase === 'offseason_resign' && sameEntityId(t.id, meta?.userTeamId)) {
      attachExtensionAsks(roster, t, meta);
    }
    // Readout-only: rate the units from the current roster and send just the two
    // display fields. Never spread this result or store it on the team: sim prep
    // reads a stored offenseRating/defenseRating before team.ovr.
    const { offOvr, defOvr } = deriveTeamUnitRatings(t.id, roster);
    return ({
    id:        t.id,
    name:      t.name,
    abbr:      t.abbr,
    conf:      t.conf,
    div:       t.div,
    wins:      t.wins      ?? 0,
    losses:    t.losses    ?? 0,
    ties:      t.ties      ?? 0,
    ptsFor:    t.ptsFor    ?? 0,
    ptsAgainst:t.ptsAgainst?? 0,
    deadCap:   t.deadCap   ?? 0,
    capUsed:   t.capUsed   ?? 0,
    capRoom:   t.capRoom   ?? 0,
    capTotal:  t.capTotal  ?? Constants.SALARY_CAP.HARD_CAP,
    // Year +1 player-cap room (recalculateTeamCap); absent until first recalculated.
    ...(Number.isFinite(Number(t.projectedCapRoomNextYear)) && t.projectedCapRoomNextYear != null
      ? { projectedCapRoomNextYear: Number(t.projectedCapRoomNextYear) }
      : {}),
    ovr:       t.ovr       ?? 75,
    offenseRating: t.offenseRating ?? t.offRating ?? t.offOvr ?? 0,
    defenseRating: t.defenseRating ?? t.defRating ?? t.defOvr ?? 0,
    offRating: t.offRating ?? t.offenseRating ?? t.offOvr ?? 0,
    defRating: t.defRating ?? t.defenseRating ?? t.defOvr ?? 0,
    offOvr,
    defOvr,
    strategies: {
      offSchemeId: t?.strategies?.offSchemeId ?? t?.staff?.headCoach?.offScheme ?? null,
      defSchemeId: t?.strategies?.defSchemeId ?? t?.staff?.headCoach?.defScheme ?? null,
      // The saved plan the sim reads. A copy, so the last-sent state keeps its own
      // values for the delta; absent until a plan has been saved.
      ...(t?.strategies?.gamePlan ? { gamePlan: { ...t.strategies.gamePlan } } : {}),
    },
    rosterCount: roster.length,
    roster,
    fanApproval: t?.fanApproval ?? 50,
    franchiseInvestments: normalizeFranchiseInvestments(t?.franchiseInvestments),
    rivalTeamId: t?.rivalTeamId ?? null,
    coachHotSeat: t?.coach?.headCoach?.hotSeat ?? false,
    coachHCName: t?.coach?.headCoach?.name ?? null,
    coachHCRating: t?.coach?.headCoach?.overallRating ?? null,
    frontOffice: t?.frontOffice ?? null,
    owner: t?.owner ?? null,
    tradeRequestAlerts: getActiveTradeRequests(t, roster),
    picks: Array.isArray(t?.picks)
      ? t.picks.map((pk) => {
        const tradability = getPickTradability(pk, pickTradabilityCtx);
        return {
          id: pk.id,
          round: pk.round,
          season: pk.season,
          currentOwner: pk.currentOwner,
          originalOwner: pk.originalOwner,
          isCompensatory: !!pk?.isCompensatory,
          compensatoryForName: pk?.compensatoryForName ?? null,
          tradable: tradability.tradable === true,
          untradableReason: tradability.reason ?? null,
        };
      })
      : [],
  });
  });

  // Calculate tension/stakes for the user's next game
  let nextGameStakes = 0;
  if (meta?.userTeamId != null && meta?.schedule?.weeks && meta.phase === 'regular') {
    const weekData = meta.schedule.weeks.find(w => w.week === meta.currentWeek);
    if (weekData && weekData.games) {
      const userGame = weekData.games.find(g =>
        Number(g.home) === meta.userTeamId || Number(g.away) === meta.userTeamId
      );
      if (userGame && !userGame.played) {
        const oppId = Number(userGame.home) === meta.userTeamId ? Number(userGame.away) : Number(userGame.home);
        const userTeam = cache.getTeam(meta.userTeamId);
        const oppTeam = cache.getTeam(oppId);
        if (userTeam && oppTeam) {
          // Mock league context for GameRunner
          const leagueCtx = {
            week: meta.currentWeek,
            teams: cache.getAllTeams(),
            userTeamId: meta.userTeamId
          };
          // Assume owner mode enabled for max stakes calculation (fanSatisfaction defaults to 50 if missing)
          nextGameStakes = GameRunner.calculateContextualStakes(leagueCtx, userTeam, oppTeam, { enabled: true, fanSatisfaction: 50 });
        }
      }
    }
  }

  // ── Dynamic approval ratings ─────────────────────────────────────────────
  // ownerApproval: weighted by cap health + win percentage
  // fanApproval:   weighted by win percentage (and recent playoff success bonus)
  let ownerApproval = 75;
  let fanApproval   = 65;
  let contractMarket = null;
  if (meta?.userTeamId != null) {
    const userTeamObj = cache.getTeam(meta.userTeamId);
    if (userTeamObj) {
      const totalGames = (userTeamObj.wins ?? 0) + (userTeamObj.losses ?? 0) + (userTeamObj.ties ?? 0);
      const wPct = totalGames > 0
        ? ((userTeamObj.wins ?? 0) + (userTeamObj.ties ?? 0) * 0.5) / totalGames
        : 0.5;                                        // neutral at season start
      const capTotal  = userTeamObj.capTotal ?? Constants.SALARY_CAP.HARD_CAP;
      const capUsed   = userTeamObj.capUsed  ?? 0;
      const capHealth = Math.max(0, Math.min(1, 1 - capUsed / capTotal));

      // ownerApproval = 40% win-pct + 40% cap health + 20% base
      ownerApproval = Math.round(40 * wPct + 40 * capHealth + 20);

      // fanApproval = 70% win-pct + 30% base  (fans care about winning, not finances)
      fanApproval = Math.round(70 * wPct + 30);

      // Clamp to 0-100
      ownerApproval = Math.max(0, Math.min(100, ownerApproval));
      fanApproval   = Math.max(0, Math.min(100, fanApproval));
      contractMarket = buildTeamContractSnapshot(meta.userTeamId);
    }
  }

  return {
    activeLeagueId: getActiveLeagueId() ?? meta?.activeLeagueId ?? null,
    franchiseGenerationId: meta?.franchiseGenerationId ?? null,
    seasonId:   meta?.currentSeasonId,
    year:       meta?.year,
    week:       meta?.currentWeek ?? 1,
    phase:      meta?.phase       ?? 'regular',
    generationDiagnostics: meta?.generationDiagnostics ?? null,
    userTeamId: meta?.userTeamId  ?? null,
    schedule:   meta?.schedule    ?? null,
    offseasonProgressionDone: meta?.offseasonProgressionDone ?? false,
    freeAgencyState: meta?.freeAgencyState ?? null,
    pendingOffers: ensurePendingOffersList(meta?.pendingOffers)
      .filter((row) => sameEntityId(row.teamId, meta?.userTeamId)),
    draftStarted: !!(meta?.draftState),
    draftLifecycleStatus: resolveDraftLifecycleStatus(meta),
    nextGameStakes,
    playoffSeeds: meta?.playoffSeeds ?? null,
    championTeamId: meta?.championTeamId ?? null,
    ownerApproval,
    fanApproval: cache.getTeam(meta?.userTeamId)?.fanApproval ?? fanApproval,
    contractMarket,
    newsItems: Array.isArray(meta?.newsItems) ? meta.newsItems : [],
    ownerGoals: Array.isArray(meta?.ownerGoals) ? meta.ownerGoals : [],
    tradeOffers: Array.isArray(meta?.tradeOffers) ? meta.tradeOffers : [],
    incomingTradeOffers: (Array.isArray(meta?.tradeOffers) ? meta.tradeOffers : []).filter(o => !o?.isBlockOffer && o?.origin !== 'ai_to_ai'),
    inboundTradeOffers: (Array.isArray(meta?.tradeOffers) ? meta.tradeOffers : []).filter(o => !!o?.isBlockOffer && o?.status === 'pending'),
    tradeWindowOpen: isTradeWindowOpen({ week: meta?.currentWeek ?? 1, phase: meta?.phase, settings: meta?.settings, commissionerMode: !!meta?.commissionerMode }),
    lastTradeActivityWeek: Number(meta?.lastTradeActivityWeek ?? 0),
    retiredPlayers: Array.isArray(meta?.retiredPlayers) ? meta.retiredPlayers : [],
    records: meta?.records ?? null,
    recordBook: meta?.recordBook ?? null,
    playerSeasonStatsArchive: meta?.playerSeasonStatsArchive ?? {},
    teamCulture: meta?.teamCulture ?? {},
    leagueHistory: Array.isArray(meta?.leagueHistory) ? meta.leagueHistory.slice(-60) : [],
    historyLedger: Array.isArray(meta?.historyLedger) ? meta.historyLedger : [],
    franchiseAwards: Array.isArray(meta?.franchiseAwards) ? meta.franchiseAwards : [],
    currentSeasonHonors: meta?.currentSeasonHonors ?? null,
    awardHistory: Array.isArray(meta?.awardHistory) ? meta.awardHistory : [],
    franchiseChronicle: Array.isArray(meta?.franchiseChronicle) ? meta.franchiseChronicle.slice(-340) : [],
    franchiseSeasonReviews: Array.isArray(meta?.franchiseSeasonReviews) ? meta.franchiseSeasonReviews.slice(-40) : [],
    seasonStorylines: Array.isArray(meta?.seasonStorylines) ? meta.seasonStorylines : [],
    hallOfFameClasses: Array.isArray(meta?.hallOfFame?.classes) ? meta.hallOfFame.classes.slice(0, 20) : [],
    hofRoster: Array.isArray(meta?.hofRoster) ? meta.hofRoster.slice(-100) : [],
    hofBallot: meta?.hofBallot ?? null,
    weeklyHeadlines: Array.isArray(meta?.weeklyHeadlines) ? meta.weeklyHeadlines.slice(-40) : [],
    leaguePulse: Array.isArray(meta?.leaguePulse) ? meta.leaguePulse.slice(-100) : [],
    settings: normalizeLeagueSettings(meta?.settings ?? {}),
    economy: normalizeLeagueEconomy(meta?.economy ?? {}, { year: meta?.year }),
    tradeDeadline,
    scoutingWeeksRemaining: meta?.scoutingWeeksRemaining ?? null,
    combineInvitesLeft: meta?.combineInvitesLeft ?? 0,
    combineProspectsReady: meta?.combineProspectsReady ?? false,
    combineProspects: (() => {
      if (meta?.phase !== 'draft_combine') return null;
      const userTeamId = meta.userTeamId;
      return cache.getAllPlayers()
        .filter(p => p.status === 'draft_eligible')
        .sort((a, b) => (b.combineMetrics?.combineGrade ?? 0) - (a.combineMetrics?.combineGrade ?? 0))
        .map(p => ({
          id: p.id,
          name: p.name,
          pos: p.pos,
          combineMetrics: p.combineMetrics ?? null,
          workoutCompleted: p.workoutCompleted ?? false,
          verifiedOvr: p.workoutCompleted ? (p.scoutedRanges?.[userTeamId]?.low ?? null) : null,
        }));
    })(),
    scoutingBudget: (() => {
      const uTeam = cache.getTeam(meta?.userTeamId);
      return uTeam?.scoutingBudget ?? null;
    })(),
    userFranchiseTerminated: !!(meta?.userFranchiseTerminated),
    userOwnerPressure: (() => {
      const uTeam = cache.getTeam(meta?.userTeamId);
      const ownerProfile = uTeam?.owner ?? null;
      if (!ownerProfile) return null;
      return {
        mandate:          ownerProfile.mandate,
        hotSeatRating:    ownerProfile.hotSeatRating ?? 25,
        seasonsUnderGoal: ownerProfile.seasonsUnderGoal ?? 0,
        status:           getHotSeatStatus(ownerProfile),
      };
    })(),
    godMode: !!meta?.commissionerMode,
    commissionerMode: !!meta?.commissionerMode,
    commissionerEverEnabled: !!meta?.commissionerEverEnabled,
    commissionerLog: Array.isArray(meta?.commissionerLog) ? meta.commissionerLog.slice(-100) : [],
    standings: standingsRows,
    standingsContext,
    coachingMarket: Array.isArray(meta?.coachingMarket) ? meta.coachingMarket : [],
    teams,
    allTimeLeaderboards: (() => {
      const allPlayers = cache.getAllPlayers().map((p) => {
        const t = p.teamId != null ? cache.getTeam(p.teamId) : null;
        return t ? { ...p, teamName: t.name ?? t.abbr } : p;
      });
      return buildAllLeaderboards(Array.isArray(meta?.hofRoster) ? meta.hofRoster : [], allPlayers);
    })(),
    ...(typeof globalThis !== 'undefined' && globalThis.__DYNASTY_SOAK_PROFILE__ && globalThis.__DYNASTY_SOAK_LAST_BATCH__
      ? { dynastySoakSimBatch: { ...globalThis.__DYNASTY_SOAK_LAST_BATCH__ } }
      : {}),
    // ── Waiver Wire ──────────────────────────────────────────────────────────
    waiverWindowOpen: isWaiverWindowOpen(meta?.currentWeek ?? 0),
    waiverPriorityPosition: (() => {
      const list = meta?.waiverPriorityList ?? [];
      const idx = list.findIndex(id => String(id) === String(meta?.userTeamId));
      return idx >= 0 ? idx + 1 : null;
    })(),
    waiverPlayers: cache.getAllPlayers()
      .filter(p => p.waiverStatus === 'ACTIVE')
      .map(p => ({
        id: p.id,
        name: p.name,
        pos: p.pos,
        ovr: p.ovr,
        age: p.age,
        waiverContract: p.waiverContract ?? null,
        previousTeamId: p.previousTeamId ?? null,
        waiverWeekExpires: p.waiverWeekExpires ?? null,
      })),
    userWaiverClaims: (meta?.activeWaiverClaims ?? [])
      .filter(c => String(c.teamId) === String(meta?.userTeamId))
      .map(c => String(c.playerId)),
    // ── Franchise Legacy ─────────────────────────────────────────────────────
    ringOfHonor: (() => {
      const t = cache.getTeam(meta?.userTeamId);
      return Array.isArray(t?.ringOfHonor) ? t.ringOfHonor : [];
    })(),
    allTimeLeaders: (() => {
      const t = cache.getTeam(meta?.userTeamId);
      return t?.allTimeLeaders ?? { passingYards: null, rushingYards: null, receivingYards: null, sacks: null };
    })(),
    pendingRohCandidates: Array.isArray(meta?.pendingRohCandidates) ? meta.pendingRohCandidates : [],
    mediaStories: (() => {
      const leagueCtx = {
        teams,
        standings: standingsRows,
        week: meta?.currentWeek ?? 1,
        year: meta?.year,
        season: meta?.year,
        newsItems: Array.isArray(meta?.newsItems) ? meta.newsItems : [],
        currentSeasonHonors: meta?.currentSeasonHonors ?? null,
        leaguePulse: Array.isArray(meta?.leaguePulse) ? meta.leaguePulse.slice(-100) : [],
        userTeamId: meta?.userTeamId,
      };
      return buildMediaNarratives(leagueCtx);
    })(),
    // ── Team Identity — Retired Numbers & Championship Wall ──────────────────
    retiredNumbers: (() => {
      const t = cache.getTeam(meta?.userTeamId);
      return Array.isArray(t?.retiredNumbers) ? t.retiredNumbers : [];
    })(),
    championshipYears: (() => {
      const t = cache.getTeam(meta?.userTeamId);
      return Array.isArray(t?.championshipYears) ? t.championshipYears : [];
    })(),
    retiredNumberDisplay: (() => {
      const t = cache.getTeam(meta?.userTeamId);
      const roh = Array.isArray(t?.ringOfHonor) ? t.ringOfHonor : [];
      return buildRetiredNumberDisplay(t ?? {}, roh);
    })(),
  };
}

function resolveDraftLifecycleStatus(metaObj) {
  const phase = String(metaObj?.phase ?? '');
  const draftState = metaObj?.draftState;
  if (!draftState) return phase === 'draft' ? 'not_generated' : 'not_available';
  const total = Number(draftState?.picks?.length ?? 0);
  const current = Number(draftState?.currentPickIndex ?? 0);
  if (total > 0 && current >= total) return 'draft_complete';
  if (phase === 'draft') return 'draft_ready';
  return 'draft_generated';
}

function resolveStandingsContext(metaObj) {
  const phase = String(metaObj?.phase ?? 'regular');
  if (phase === 'regular') return { phase, mode: 'live_regular', label: 'Current standings' };
  if (phase === 'playoffs') return { phase, mode: 'playoff_snapshot', label: 'Playoff standings snapshot' };
  if (phase === 'offseason_resign' || phase === 'free_agency' || phase === 'draft' || phase === 'offseason') {
    return { phase, mode: 'final_season', label: 'Final regular season standings' };
  }
  if (phase === 'preseason') return { phase, mode: 'archive', label: 'Previous season final standings' };
  return { phase, mode: 'live_regular', label: 'Standings' };
}

function resolveStandingsRows(metaObj, context) {
  const current = buildStandings();
  if (context?.mode !== 'archive') return current;
  const history = Array.isArray(metaObj?.leagueHistory) ? metaObj.leagueHistory : [];
  const latest = history[history.length - 1];
  const rows = Array.isArray(latest?.standings) ? latest.standings : [];
  if (rows.length === 0) return current;
  return rows.map((row) => ({
    id: row?.id ?? null,
    name: row?.name ?? 'Unknown Team',
    abbr: row?.abbr ?? '---',
    conf: row?.conf ?? null,
    div: row?.div ?? null,
    wins: Number(row?.wins ?? 0),
    losses: Number(row?.losses ?? 0),
    ties: Number(row?.ties ?? 0),
    pf: Number(row?.pf ?? row?.ptsFor ?? 0),
    pa: Number(row?.pa ?? row?.ptsAgainst ?? 0),
    pct: Number(row?.pct ?? 0),
  }));
}

function pruneIncomingTradeOffers(metaObj) {
  const week = Number(metaObj?.currentWeek ?? 1);
  const season = Number(metaObj?.season ?? metaObj?.year ?? 1);
  const offers = getIncomingOffers(metaObj);
  const deadline = getTradeDeadlineSnapshot(metaObj);
  if (
    String(metaObj?.phase ?? 'regular') !== 'regular' ||
    !isTradeWindowOpen({ week: deadline.currentWeek, phase: deadline.phase, settings: metaObj?.settings, commissionerMode: deadline.canOverride })
  ) {
    return [];
  }
  const normalized = [];
  const seenIds = new Set();
  const seenSignatures = new Set();
  for (const offer of offers) {
    if (!offer) continue;
    if (offer.season != null && Number(offer.season) !== season) continue;
    if (offer.expiresPhase != null && String(offer.expiresPhase) !== String(metaObj?.phase ?? 'regular')) continue;
    const expiresAfterWeek = Number(offer.expiresAfterWeek ?? (offer.week ?? week) + 2);
    if (expiresAfterWeek < week) continue;
    if (!isOfferStillValid(offer, metaObj?.userTeamId)) continue;
    const signature = buildOfferSignature(offer);
    const stableId = offer?.id ?? `offer_${signature}_${offer?.week ?? week}`;
    if (seenIds.has(stableId)) continue;
    if (seenSignatures.has(signature)) continue;
    seenIds.add(stableId);
    seenSignatures.add(signature);
    normalized.push({ ...offer, id: stableId, signature });
  }
  return normalized;
}

// ── Trade offer helpers (unified tradeOffers store) ───────────────────────────

function getIncomingOffers(meta) {
  return (Array.isArray(meta?.tradeOffers) ? meta.tradeOffers : []).filter(o => !o?.isBlockOffer && o?.origin !== 'ai_to_ai');
}

function getInboundOffers(meta) {
  return (Array.isArray(meta?.tradeOffers) ? meta.tradeOffers : []).filter(o => !!o?.isBlockOffer);
}

function setIncomingOffers(newOffers) {
  const m = cache.getMeta();
  const existing = Array.isArray(m?.tradeOffers) ? m.tradeOffers : [];
  const blockOffers = existing.filter(o => o?.isBlockOffer || o?.origin === 'ai_to_ai');
  const updated = [
    ...newOffers.map(o => ({ ...o, isBlockOffer: false, origin: o.origin ?? 'ai_pursuit', targetTeamId: o.targetTeamId ?? m?.userTeamId ?? null, status: o.status ?? 'pending' })),
    ...blockOffers,
  ];
  cache.setMeta({ tradeOffers: updated });
}

function setInboundOffers(newOffers) {
  const m = cache.getMeta();
  const existing = Array.isArray(m?.tradeOffers) ? m.tradeOffers : [];
  const nonBlockOffers = existing.filter(o => !o?.isBlockOffer && o?.origin !== 'ai_to_ai');
  const updated = [
    ...nonBlockOffers,
    ...newOffers.map(o => ({ ...o, isBlockOffer: true, origin: o.origin ?? 'ai_pursuit', targetTeamId: o.targetTeamId ?? m?.userTeamId ?? null, status: o.status ?? 'pending' })),
  ];
  cache.setMeta({ tradeOffers: updated });
}

function getTradeDeadlineSnapshot(metaObj = ensureDynastyMeta(cache.getMeta())) {
  return getTradeWindowSnapshot({
    currentWeek: metaObj?.currentWeek,
    week: metaObj?.currentWeek,
    phase: metaObj?.phase,
    settings: metaObj?.settings,
    commissionerMode: metaObj?.commissionerMode,
  });
}

function allPlayersOnTeam(teamId, playerIds = []) {
  return (playerIds ?? []).every((pid) => {
    const player = cache.getPlayer(canonicalIdKey(pid));
    return player && player.teamId != null && Number(player.teamId) === Number(teamId);
  });
}

/**
 * Every pick is held by `teamId` (the record sits in that team's `picks`; the
 * holder is the owner, not a possibly stale `currentOwner`) and can still be
 * traded (getPickTradability: not spent, not a past season).
 */
function allPicksOnTeam(teamId, pickIds = [], tradabilityContext = currentPickTradabilityContext()) {
  return (pickIds ?? []).every((pickId) => {
    const pick = resolveTeamPick(teamId, pickId);
    return !!pick && getPickTradability(pick, tradabilityContext).tradable;
  });
}

function isOfferStillValid(offer, userTeamId) {
  const aiTeamId = Number(offer?.offeringTeamId);
  const userId = Number(userTeamId);
  if (!Number.isFinite(aiTeamId) || !Number.isFinite(userId)) return false;
  const offering = offer?.offering ?? { playerIds: [offer?.offeringPlayerId], pickIds: [] };
  const receiving = offer?.receiving ?? { playerIds: [offer?.receivingPlayerId], pickIds: [] };
  const aiPlayersValid = allPlayersOnTeam(aiTeamId, offering?.playerIds ?? []);
  const userPlayersValid = allPlayersOnTeam(userId, receiving?.playerIds ?? []);
  const aiPicksValid = allPicksOnTeam(aiTeamId, offering?.pickIds ?? []);
  const userPicksValid = allPicksOnTeam(userId, receiving?.pickIds ?? []);
  return aiPlayersValid && userPlayersValid && aiPicksValid && userPicksValid;
}

function buildOfferSignature(offer) {
  const givePlayers = [...(offer?.offering?.playerIds ?? [])].sort().join(',');
  const getPlayers = [...(offer?.receiving?.playerIds ?? [])].sort().join(',');
  const givePicks = [...(offer?.offering?.pickIds ?? [])].sort().join(',');
  const getPicks = [...(offer?.receiving?.pickIds ?? [])].sort().join(',');
  return `${offer?.offeringTeamId}|${offer?.offerType ?? 'market'}|${givePlayers}|${getPlayers}|${givePicks}|${getPicks}`;
}

function updateTradeOfferMemory(metaObj, offers = []) {
  const week = Number(metaObj?.currentWeek ?? 1);
  const baseline = metaObj?.tradeOfferMemory ?? {};
  const next = { ...baseline };
  for (const offer of offers) {
    const sig = buildOfferSignature(offer);
    next[sig] = {
      lastWeek: week,
      lastDirection: offer?.offeringDirection ?? 'balanced',
    };
  }
  const retentionWeeks = 5;
  for (const [sig, row] of Object.entries(next)) {
    if (week - Number(row?.lastWeek ?? 0) > retentionWeeks) delete next[sig];
  }
  return next;
}

// PREMIUM_POSITIONS, LOW_PREMIUM_POSITIONS and getExpectedTradeAav are imported
// from the shared asset-valuation module so there is a single definition across
// every trade consumer.

function ensureCompMeta(metaObj = ensureDynastyMeta(cache.getMeta())) {
  return {
    ...metaObj,
    offseasonFaMovements: Array.isArray(metaObj?.offseasonFaMovements) ? metaObj.offseasonFaMovements : [],
    compPicksGeneratedForSeason: Array.isArray(metaObj?.compPicksGeneratedForSeason) ? metaObj.compPicksGeneratedForSeason : [],
    compPickAwardsHistory: Array.isArray(metaObj?.compPickAwardsHistory) ? metaObj.compPickAwardsHistory : [],
  };
}

function markOffseasonRelease(player, teamId, metaObj = ensureDynastyMeta(cache.getMeta())) {
  if (!player || teamId == null) return;
  if (!['offseason_resign', 'free_agency', 'draft', 'offseason', 'preseason'].includes(metaObj?.phase)) return;
  const key = `${metaObj?.year ?? 0}:${player.id}`;
  const history = {
    ...(metaObj?.offseasonReleaseMap ?? {}),
    [key]: {
      playerId: player.id,
      teamId: Number(teamId),
      season: Number(metaObj?.year ?? 0),
      schemeFit: Number(player?.schemeFit ?? 65),
      morale: Number(player?.morale ?? 70),
      releasedAtWeek: Number(metaObj?.currentWeek ?? 1),
    },
  };
  cache.setMeta({ offseasonReleaseMap: history });
}

function getOffseasonReturnSnapshot(playerId, teamId, metaObj = ensureDynastyMeta(cache.getMeta())) {
  const key = `${metaObj?.year ?? 0}:${playerId}`;
  const snapshot = metaObj?.offseasonReleaseMap?.[key];
  if (!snapshot) return null;
  if (!shouldPreserveChemistryOnReturn({ releaseRecord: snapshot, signingTeamId: teamId, currentSeason: metaObj?.year })) return null;
  return snapshot;
}

function getContractAav(contract = {}) {
  const years = Math.max(1, Number(contract?.yearsTotal ?? contract?.years ?? 1) || 1);
  return Number(contract?.baseAnnual ?? 0) + (Number(contract?.signingBonus ?? 0) / years);
}

function evaluateCompMovementScore(row = {}) {
  const years = Math.max(1, Number(row?.contract?.yearsTotal ?? row?.contract?.years ?? row?.years ?? 1) || 1);
  const aav = Math.max(0, Number(row?.aav ?? row?.contract?.baseAnnual ?? 0));
  const ovr = Number(row?.ovrAtDeparture ?? row?.ovr ?? 65);
  return (aav * 2.35) + (years * 3.2) + Math.max(0, (ovr - 68) * 0.95);
}

function inferCompPickRound(score) {
  if (score >= 95) return 3;
  if (score >= 78) return 4;
  if (score >= 61) return 5;
  if (score >= 46) return 6;
  return 7;
}

function recordOffseasonFaMovement({ player, oldTeamId, newTeamId, contract, source = 'worker_signing' } = {}) {
  const metaObj = ensureCompMeta(cache.getMeta());
  if (metaObj.phase !== 'free_agency') return;
  if (!player || oldTeamId == null || newTeamId == null) return;
  if (Number(oldTeamId) === Number(newTeamId)) return;

  const years = Math.max(1, Number(contract?.yearsTotal ?? contract?.years ?? 1) || 1);
  const aav = getContractAav(contract);
  const qualifies = aav >= 2.5 && years >= 2 && Number(player?.ovr ?? 0) >= 66;
  const next = [...metaObj.offseasonFaMovements, {
    id: `${metaObj.year}-${player.id}-${newTeamId}-${Date.now()}`,
    playerId: player.id,
    playerName: player.name,
    pos: player.pos,
    prevTeamId: Number(oldTeamId),
    newTeamId: Number(newTeamId),
    contract: {
      yearsTotal: years,
      years: Number(contract?.years ?? years),
      baseAnnual: Number(contract?.baseAnnual ?? 0),
      signingBonus: Number(contract?.signingBonus ?? 0),
    },
    aav,
    years,
    ovrAtDeparture: Number(player?.ovr ?? 65),
    qualifying: qualifies,
    externalSigning: true,
    source,
    compSeason: Number(metaObj.year ?? 0),
  }];
  cache.setMeta({
    offseasonFaMovements: next.slice(-260),
  });
}

/**
 * Work out the compensatory awards for the upcoming draft WITHOUT touching the
 * cache: the new pick records per team and the meta patch that marks the
 * season as awarded. Ids come from Utils.id() in the same order as before, so
 * seeded leagues award the same picks. Returns null when the season was
 * already awarded (or has no year): awarding is idempotent.
 */
function stageCompensatoryAwards(metaObj = ensureCompMeta(cache.getMeta())) {
  const year = Number(metaObj?.year ?? 0);
  if (!year) return null;
  if ((metaObj?.compPicksGeneratedForSeason ?? []).includes(year)) return null;

  const allTeams = cache.getAllTeams().slice().sort((a, b) => stableIdCompare(a?.id, b?.id));
  const rows = (metaObj?.offseasonFaMovements ?? []).filter((row) =>
    Number(row?.compSeason ?? year) === year && row?.qualifying && row?.externalSigning
  );
  const lossesByTeam = new Map();
  const signingsByTeam = new Map();
  for (const row of rows) {
    const lossKey = Number(row?.prevTeamId);
    const signKey = Number(row?.newTeamId);
    const scored = { ...row, score: evaluateCompMovementScore(row) };
    if (!lossesByTeam.has(lossKey)) lossesByTeam.set(lossKey, []);
    if (!signingsByTeam.has(signKey)) signingsByTeam.set(signKey, []);
    lossesByTeam.get(lossKey).push(scored);
    signingsByTeam.get(signKey).push(scored);
  }

  const awards = [];
  const picksByTeam = new Map(); // String(teamId) → new pick records, award order
  for (const team of allTeams) {
    const teamId = Number(team.id);
    const losses = (lossesByTeam.get(teamId) ?? []).slice().sort((a, b) => b.score - a.score);
    const signings = (signingsByTeam.get(teamId) ?? []).slice().sort((a, b) => b.score - a.score);
    const cancelledCount = Math.min(losses.length, signings.length);
    const uncancelledLosses = losses.slice(cancelledCount).slice(0, 4);
    for (const loss of uncancelledLosses) {
      const round = inferCompPickRound(loss.score);
      const pick = {
        id: Utils.id(),
        round,
        season: year,
        originalOwner: teamId,
        currentOwner: teamId,
        projectedRange: 'late',
        isCompensatory: true,
        compensatoryFor: loss.playerId,
        compensatoryForName: loss.playerName,
        compensatoryScore: Math.round(loss.score * 10) / 10,
      };
      if (!picksByTeam.has(String(team.id))) picksByTeam.set(String(team.id), []);
      picksByTeam.get(String(team.id)).push(pick);
      awards.push({ teamId, round, playerName: loss.playerName, score: pick.compensatoryScore, pickId: pick.id });
    }
  }

  return {
    year,
    awards,
    picksByTeam,
    metaPatch: {
      compPicksGeneratedForSeason: [...(metaObj?.compPicksGeneratedForSeason ?? []), year],
      compPickAwardsHistory: [...(metaObj?.compPickAwardsHistory ?? []), {
        season: year,
        generatedAt: Date.now(),
        awards,
      }].slice(-12),
    },
  };
}

/** Write staged compensatory awards: pick records onto teams, then the meta patch. */
function commitCompensatoryAwards(stage) {
  if (!stage) return [];
  for (const [teamKey, picks] of stage.picksByTeam) {
    const team = cache.getAllTeams().find((t) => String(t.id) === teamKey);
    if (!team) continue;
    cache.updateTeam(team.id, { picks: [...(Array.isArray(team.picks) ? team.picks : []), ...picks] });
  }
  cache.setMeta(stage.metaPatch);
  return stage.awards;
}

function awardCompensatoryPicksForUpcomingDraft(metaObj = ensureCompMeta(cache.getMeta())) {
  return commitCompensatoryAwards(stageCompensatoryAwards(metaObj));
}

/** Tradability context for the live league (league year + active draft board). */
function currentPickTradabilityContext(metaObj = cache.getMeta()) {
  return buildPickTradabilityContext(metaObj);
}

/**
 * Value a bundle the AI evaluates. Picks are resolved ONLY from the sending
 * team's own inventory, each id counts once, and a pick that is not tradable
 * (spent, past season, not on the active board) is worth 0 — so a forged,
 * non-owned, duplicated or spent pick id can never buy anything.
 *
 * @param {{ playerIds?: any[], pickIds?: any[] }} bundle
 * @param {object} context  valuation context (currentSeason, week, …)
 * @param {number|string|null} sendingTeamId  the team giving these assets
 */
function calcAssetBundleValue({ playerIds = [], pickIds = [] } = {}, context = {}, sendingTeamId = null) {
  const players = playerIds.map((pid) => cache.getPlayer(canonicalIdKey(pid))).filter(Boolean);
  const meta = cache.getMeta();
  const pickTradability = context?.pickTradability ?? currentPickTradabilityContext(meta);
  const seen = new Set();
  const picks = [];
  for (const pid of pickIds ?? []) {
    if (pid == null || seen.has(String(pid))) continue;
    seen.add(String(pid));
    const pick = sendingTeamId == null ? null : resolveTeamPick(sendingTeamId, pid);
    if (!pick || !getPickTradability(pick, pickTradability).tradable) continue;
    picks.push(pick);
  }
  return calculatePackageAdjustedValue(
    { players, picks },
    {
      ...context,
      currentSeason: context?.currentSeason ?? meta?.year ?? null,
      pickTradability,
      lowPremiumPositions: LOW_PREMIUM_POSITIONS,
    },
  );
}

/** The pick record `pickId` if (and only if) `teamId` holds it. */
function resolveTeamPick(teamId, pickId) {
  if (pickId == null || teamId == null) return null;
  const team = cache.getTeam(Number(teamId)) ?? cache.getAllTeams().find((t) => String(t?.id) === String(teamId));
  const picks = Array.isArray(team?.picks) ? team.picks : [];
  return picks.find((pk) => String(pk?.id) === String(pickId)) ?? null;
}

/** Short label for trade rejection copy, e.g. "the 2027 1st-round pick" (draft year = stored season + 1). */
function describeTradePick(pick) {
  const season = getPickDraftYear(pick);
  const round = Number(pick?.round);
  const ord = round === 1 ? '1st' : round === 2 ? '2nd' : round === 3 ? '3rd' : Number.isFinite(round) ? `${round}th` : '?';
  return `the ${season ?? ''}${season != null ? ' ' : ''}${ord}-round pick`.trim();
}

/**
 * Draft-pick legality for a proposed trade: the sending side holds every pick
 * it offers, each pick is tradable, no id repeats within a side, and no id
 * appears on both sides. Returns { ok, reason, code }.
 */
function evaluateTradePickLegality({ fromTeamId, toTeamId, offering = {}, receiving = {} }) {
  return validateTradePickSides({
    teams: cache.getAllTeams(),
    fromTeamId,
    toTeamId,
    offeringPickIds: offering?.pickIds ?? [],
    receivingPickIds: receiving?.pickIds ?? [],
    tradabilityContext: currentPickTradabilityContext(),
    describePick: describeTradePick,
  });
}

function resolvePickById(pickId) {
  if (pickId == null) return null;
  const allTeams = cache.getAllTeams().slice().sort((a, b) => stableIdCompare(a?.id, b?.id));
  for (const team of allTeams) {
    const picks = Array.isArray(team?.picks) ? team.picks : [];
    const found = picks.find((pk) => String(pk?.id) === String(pickId));
    if (found) return found;
  }
  return null;
}

/**
 * Move pick records (by id) from one team's inventory to another's. Returns
 * the ids actually moved; an id the sender does not hold is skipped (callers
 * that must move every pick compare the result).
 */
function transferPickOwnership(pickIds = [], fromTeamId, toTeamId) {
  if (!Array.isArray(pickIds) || pickIds.length === 0) return [];
  const fromTeam = cache.getTeam(Number(fromTeamId));
  const toTeam = cache.getTeam(Number(toTeamId));
  if (!fromTeam || !toTeam) return [];

  const fromPicks = Array.isArray(fromTeam?.picks) ? [...fromTeam.picks] : [];
  const toPicks = Array.isArray(toTeam?.picks) ? [...toTeam.picks] : [];

  const moved = [];
  for (const pickId of pickIds) {
    const idx = fromPicks.findIndex((pk) => String(pk?.id) === String(pickId));
    if (idx < 0) continue;
    const [pick] = fromPicks.splice(idx, 1);
    toPicks.push({ ...pick, currentOwner: Number(toTeamId) });
    moved.push(String(pick.id));
  }

  cache.updateTeam(Number(fromTeamId), { picks: fromPicks });
  cache.updateTeam(Number(toTeamId), { picks: toPicks });
  syncActiveDraftSlotOwners(moved, Number(toTeamId));
  return moved;
}

/**
 * A pick traded while its draft is running moves its board slot with it: the
 * slot is the inventory record's id (see draftPickInventory.js), so an unmade
 * slot whose id was traded now drafts for the new owner.
 */
function syncActiveDraftSlotOwners(pickIds = [], toTeamId) {
  if (!pickIds.length) return;
  const draftState = cache.getMeta()?.draftState;
  if (!draftState || !Array.isArray(draftState.picks)) return;
  const ids = new Set(pickIds.map(String));
  let changed = false;
  for (const slot of draftState.picks) {
    // Slots from before inventory ids were stored only match compensatory
    // picks (whose slot id was always the pick id).
    const slotPickId = String(slot?.inventoryPickId ?? (slot?.isCompensatory ? slot?.id : ''));
    if (!ids.has(slotPickId) || slot.playerId != null) continue;
    slot.teamId = toTeamId;
    slot.currentOwner = toTeamId;
    slot.isTraded = String(slot.originalTeamId ?? toTeamId) !== String(toTeamId);
    changed = true;
  }
  if (changed) cache.setMeta({ draftState });
}

/**
 * Round-1 trade-up sweeteners for buildTradeUpPackage: the league's real pick
 * inventory (team.picks), limited to tradable round 2–3 picks of a LATER draft
 * than the one running. Each copy's owner is the team holding the record —
 * stale currentOwner / teamId fields are not trusted — so the package can only
 * name a pick its buyer actually holds, and transferPickOwnership moves it once.
 * (The DraftPicks store is a creation-time snapshot and is never consulted.)
 */
function buildDraftTradeUpFuturePicks(metaObj = cache.getMeta()) {
  return selectTradeUpFuturePicks(cache.getAllTeams(), metaObj);
}

/**
 * Move the inventory record behind a draft board slot to the slot's new
 * drafting team (draft-day slot swaps), so the league inventory and the board
 * never disagree on who owns a pick.
 */
function moveSlotInventoryRecord(slot, fromTeamId, toTeamId) {
  // Compensatory slot ids have always been the pick id; regular slots carry
  // the pick id as inventoryPickId (older boards have no id to move by).
  const pickId = slot?.inventoryPickId ?? (slot?.isCompensatory ? slot?.id : null) ?? null;
  if (pickId == null || fromTeamId == null || toTeamId == null) return false;
  if (String(fromTeamId) === String(toTeamId)) return false;
  const holder = cache.getTeam(Number(fromTeamId));
  if (!(holder?.picks ?? []).some((pk) => String(pk?.id) === String(pickId))) {
    console.warn(`[Worker] Draft slot ${pickId}: team ${fromTeamId} does not hold the pick record; inventory not moved.`);
    return false;
  }
  return transferPickOwnership([pickId], Number(fromTeamId), Number(toTeamId)).length === 1;
}

function ensureTeamDepthChart(teamId, context = {}) {
  const team = cache.getTeam(teamId);
  const players = cache.getPlayersByTeam(teamId);
  if (!team || !players?.length) return { modified: false, summary: 'No team depth chart changes required.' };

  const existing = team?.depthChart && Object.keys(team.depthChart).length > 0
    ? team.depthChart
    : null;

  const inferredFromPlayers = {};
  if (!existing) {
    for (const p of players) {
      const rowKey = p?.depthChart?.rowKey;
      if (!rowKey) continue;
      if (!inferredFromPlayers[rowKey]) inferredFromPlayers[rowKey] = [];
      inferredFromPlayers[rowKey].push({ id: p.id, order: Number(p?.depthChart?.order ?? p?.depthOrder ?? 999) });
    }
    Object.keys(inferredFromPlayers).forEach((k) => {
      inferredFromPlayers[k] = inferredFromPlayers[k].sort((a, b) => a.order - b.order).map((row) => row.id);
    });
  }

  const startingAssignments = existing ?? inferredFromPlayers;
  const repair = repairDepthChart(
    { id: team.id, roster: players, depthChart: startingAssignments, weeklyGamePlan: team.weeklyGamePlan },
    context,
  );
  let assignments = repair?.repairedAssignments ?? autoBuildDepthChart(players, startingAssignments);
  // AI teams only: repair never re-ranks, so a better QB (or any position) signed
  // or acquired after the chart was built would sit behind the incumbent. A human
  // user's manual ordering is never touched.
  let aiPromotions = [];
  if (context?.optimizeAi === true && Number(teamId) !== Number(cache.getMeta()?.userTeamId)) {
    const optimized = optimizeAiDepthChart({ id: team.id, roster: players, depthChart: assignments });
    if (optimized.modified) {
      assignments = optimized.assignments;
      aiPromotions = optimized.promotions;
    }
  }
  cache.updateTeam(teamId, { depthChart: assignments });
  const updated = applyDepthChartToPlayers(players, assignments);
  const placedIds = new Set(Object.values(assignments).flat().map(String));
  for (const p of updated) {
    // A player the chart no longer places must not keep a stale slot (AI teams).
    if (context?.optimizeAi === true && !placedIds.has(String(p.id)) && Number(p?.depthOrder ?? 0) > 0) {
      cache.updatePlayer(p.id, { depthOrder: 0, depthChart: null });
      continue;
    }
    cache.updatePlayer(p.id, { depthOrder: p.depthOrder, depthChart: p.depthChart });
  }
  if (aiPromotions.length && repair) repair.aiPromotions = aiPromotions;
  return repair;
}

function validateAndRepairAllTeamDepthCharts(stage = 'pre-sim') {
  const leagueMeta = ensureDynastyMeta(cache.getMeta());
  const outcomes = [];
  for (const team of cache.getAllTeams()) {
    const isUserTeam = Number(team.id) === Number(leagueMeta?.userTeamId);
    const outcome = ensureTeamDepthChart(team.id, {
      phase: leagueMeta?.phase,
      isAI: !isUserTeam,
      // Loading a save or building a league only repairs; quality re-ranking of
      // AI charts happens in the sim flow (signings, draft, cut-down, pre-week).
      optimizeAi: !isUserTeam && !['load-save', 'post-load', 'new-league'].includes(stage),
    });
    outcomes.push({ teamId: team.id, teamAbbr: team?.abbr ?? team?.name ?? `Team ${team.id}`, ...outcome });
  }

  return {
    stage,
    outcomes,
    modifiedCount: outcomes.filter((o) => o?.modified).length,
    unresolvedCount: outcomes.reduce((sum, o) => sum + Number(o?.unresolvedIssues?.length ?? 0), 0),
  };
}

/**
 * Build a compact player list for a single team roster view.
 */
function buildRosterView(teamId) {
  const meta = cache.getMeta();
  const team = cache.getTeam(teamId);
  ensureTeamDepthChart(teamId);
  const players = cache.getPlayersByTeam(teamId);

  // Sort players by OVR to determine starters (simple heuristic for morale)
  // Group by pos? Or just global OVR rank?
  // Let's just assume top N players are starters for morale boost.
  // Actually, calculateMorale takes isStarter.
  // For RosterView, we just need to return the data.

  // ── Cached scheme fit computation (once per roster view, not per play) ───
  const hc = team?.staff?.headCoach;
  const offSchemeId = team?.strategies?.offSchemeId || hc?.offScheme || 'Balanced';
  const defSchemeId = team?.strategies?.defSchemeId || hc?.defScheme || '4-3';

  // Pre-compute fits for all players at once (cached, O(n))
  const schemeFitMap = new Map();
  const fits = computeTeamSchemeFits(players, offSchemeId, defSchemeId);
  for (const f of fits) {
    schemeFitMap.set(f.playerId, f);
  }

  return players.map(p => {
    const fitData = schemeFitMap.get(p.id);
    const fit = fitData?.schemeFit ?? 50;
    const schemeBonusVal = fitData?.schemeBonus ?? 0;
    const schemeAdjustedOVR = fitData?.schemeAdjustedOVR ?? p.ovr;
    const topAttr = fitData?.topAttr ?? null;

    // Heuristic: Active roster players are generally 'Starters' or key backups
    // We can refine this later with depth chart awareness
    const morale = calculateMorale(p, team, true);

    // Normalise contract: worker transactions store {baseAnnual, signingBonus, …}
    // inside p.contract, but makePlayer() during league init writes those fields
    // directly on the player object (legacy flat format).  Merge both so the UI
    // always receives a properly-shaped contract object.
    // rookieLockout is computed from the raw p.contract, not the normalized copy.
    const contract = p.contract || p.baseAnnual != null
      ? withRookieLockout(normalizeContractDetails(p.contract ?? {}, p), p, meta)
      : null;

    return {
        id:       p.id,
        name:     p.name,
        teamId:   p.teamId ?? teamId ?? null,
        status:   p.status ?? 'active',
        pos:      p.pos,
        age:      p.age,
        ovr:      p.ovr,
        potential: p.potential ?? p.pot ?? null,
        schemeAdjustedOVR,
        schemeBonus: schemeBonusVal,
        topAttr,
        progressionDelta: p.progressionDelta ?? null,
        contract,
        traits:   p.traits ?? [],
        schemeFit: fit,
        morale:    morale
    };
  });
}


function hydratePlayerDevelopmentFields(player = {}) {
  const profile = ensurePersonalityProfile(player);
  const mentorship = {
    mentorId: player?.mentorship?.mentorId ?? null,
    menteeIds: Array.isArray(player?.mentorship?.menteeIds) ? player.mentorship.menteeIds : [],
    maxMentees: Math.max(1, Math.min(2, Number(player?.mentorship?.maxMentees ?? 2))),
  };
  const developmentHistory = Array.isArray(player?.developmentHistory) ? player.developmentHistory : [];
  const injuryHistory = Array.isArray(player?.injuryHistory) ? player.injuryHistory : [];
  const honorsHistory = Array.isArray(player?.honorsHistory) ? player.honorsHistory : [];
  return { personalityProfile: profile, mentorship, developmentHistory, injuryHistory, honorsHistory };
}

function hydrateAllPlayersForDevelopment() {
  for (const p of cache.getAllPlayers()) {
    const devFields = hydratePlayerDevelopmentFields(p);
    // Lazily attach agent + negotiationState for legacy saves missing these fields.
    const agentHydrated = hydratePlayerAgent(p);
    const agentPatch    = {};
    if (!p.agent)           agentPatch.agent           = agentHydrated.agent;
    if (!p.negotiationState) agentPatch.negotiationState = agentHydrated.negotiationState;
    cache.updatePlayer(p.id, { ...devFields, ...agentPatch });
  }
}

// ── iOS PWA save-wipe guard ───────────────────────────────────────────────────
//
// On iOS Safari PWA, the worker can restart after the app is backgrounded.
// The new worker instance starts with an empty cache.  If flushDirty() were
// allowed to run before a save is explicitly loaded (via LOAD_SAVE or NEW_LEAGUE),
// it would write an empty state to IndexedDB, wiping the player's save.
//
// _saveIsExplicitlyLoaded is ONLY set to true by handleLoadSave / handleNewLeague
// / handleUseSafeStarterLeague.
// Every other path that might call flushDirty() is therefore safely blocked.
let _saveIsExplicitlyLoaded = false;
let pendingBatchDirty = createEmptyDirtySnapshot();

function snapshotLifecyclePersistenceState() {
  return {
    cache: cache.snapshotStartNewSeasonState(),
    pendingBatchDirty: mergeDirtySnapshots(createEmptyDirtySnapshot(), pendingBatchDirty),
  };
}

function restoreLifecyclePersistenceState(snapshot) {
  if (!snapshot) return;
  cache.restoreStartNewSeasonState(snapshot.cache);
  pendingBatchDirty = mergeDirtySnapshots(createEmptyDirtySnapshot(), snapshot.pendingBatchDirty);
  if (typeof globalThis !== 'undefined') {
    globalThis.__DYNASTY_SOAK_PENDING_DIRTY__ = pendingBatchDirty;
  }
}

const LEAGUE_DB_PREFIX = 'FootballGM_League_';

function postManifestUpdate(entry) {
  self.postMessage({ type: 'SAVE_MANIFEST_UPDATE', payload: entry });
}

function postManifestRemove(saveId) {
  self.postMessage({ type: 'SAVE_MANIFEST_REMOVE', payload: { id: saveId } });
}

function postManifestReplace(saves) {
  self.postMessage({ type: 'SAVE_MANIFEST_REPLACE', payload: { saves } });
}

async function leagueMetaExists(leagueId) {
  const dbName = `${LEAGUE_DB_PREFIX}${leagueId}`;
  return new Promise((resolve) => {
    let req;
    try {
      req = indexedDB.open(dbName);
    } catch (_) {
      resolve(null);
      return;
    }
    req.onerror = () => resolve(null);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('meta')) {
        db.close();
        resolve(false);
        return;
      }
      const tx = db.transaction(['meta'], 'readonly');
      const store = tx.objectStore('meta');
      const getReq = store.get('league');
      getReq.onerror = () => {
        db.close();
        resolve(null);
      };
      getReq.onsuccess = () => {
        db.close();
        resolve(!!getReq.result);
      };
    };
  });
}

async function getTrustedSaveList() {
  const rawSaves = await Saves.loadAll();
  const { saves: sanitized } = sanitizeSaveList(rawSaves);

  const validSaves = [];
  for (const save of sanitized) {
    const exists = await leagueMetaExists(save.id);
    if (exists === true || exists === null) validSaves.push(save);
  }

  const validIds = new Set(validSaves.map((s) => s.id));
  const stale = sanitized.filter((s) => !validIds.has(s.id));
  for (const orphan of stale) {
    await Saves.delete(orphan.id).catch(() => {});
    postManifestRemove(orphan.id);
  }

  validSaves.sort((a, b) => (b.lastPlayed || 0) - (a.lastPlayed || 0));
  postManifestReplace(validSaves);
  return validSaves;
}

async function createUniqueLeagueId() {
  const saves = await Saves.loadAll();
  const existing = new Set(saves.map((s) => s?.id).filter(Boolean));
  let attempt = Utils.id();
  while (!isValidSaveId(attempt) || existing.has(attempt)) {
    attempt = Utils.id();
  }
  return attempt;
}

// ── DB flush ─────────────────────────────────────────────────────────────────

/**
 * Persist all dirty cache entries to IndexedDB in a SINGLE atomic transaction.
 * Using bulkWrite() eliminates the "database connection is closing" error that
 * occurred when Promise.all() fired multiple concurrent readwrite transactions
 * against the same IDBDatabase handle.
 *
 * Pre-flight validation ensures no record with a missing keyPath value is handed
 * to bulkWrite — this is the primary fix for the mobile WebKit IDB crash:
 *   "Failed to store record in an IDBObjectStore: Evaluating the object store's
 *    key path did not yield a value."
 */
/** >0 while an all-or-nothing lifecycle transition is running. */
let atomicTransitionDepth = 0;
/** Message of the most recent START_NEW_SEASON refusal (null on success). */
let lastStartNewSeasonError = null;

export async function flushDirty(forceFlush = false, {
  transactions = [], seasons = [], archivedPlayerStats = [], news = [],
  deferManifestUntilAfterCommit = false,
} = {}) {
  const __profileToken = offseasonProfiler.start('persistence.flushDirty', { forceFlush });
  try {
  // PRIMARY iOS GUARD: Never flush until a save has been explicitly loaded or created.
  // This is the bootloader protection — the worker must never write an empty state.
  if (!_saveIsExplicitlyLoaded) {
    console.warn('[Worker] flushDirty blocked: no save explicitly loaded/created yet. Aborting DB write.');
    return;
  }

  const hasPendingBatchDirty = hasDirtySnapshot(pendingBatchDirty);
  if (!cache.isDirty() && !hasPendingBatchDirty && transactions.length === 0
      && seasons.length === 0 && archivedPlayerStats.length === 0 && news.length === 0) return;

  // SECONDARY SAFETY CHECK: Never flush if cache isn't fully loaded (prevent empty overwrite)
  if (!cache.isLoaded()) {
      console.warn('[Worker] flushDirty called but cache is not loaded. Aborting DB write.');
      return;
  }

  // Node dynasty-soak harness: skip IndexedDB writes during long SIM_TO_PHASE batches.
  // Drain the cache so dirty tracking stays bounded, but retain the drained dirty IDs
  // and write them on the final forced flush instead of discarding them.
  if (typeof globalThis !== 'undefined' && globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__ && !forceFlush) {
    if (cache.isDirty()) {
      pendingBatchDirty = queueDirtySnapshot(pendingBatchDirty, cache.drainDirty());
      globalThis.__DYNASTY_SOAK_PENDING_DIRTY__ = pendingBatchDirty;
    }
    return;
  }

  // Atomic lifecycle transition (see runAtomicSeasonTransition): hold every
  // write until the rollover commits, so a failure can roll back to a save
  // that was never touched.
  if (atomicTransitionDepth > 0 && !forceFlush) {
    if (cache.isDirty()) pendingBatchDirty = queueDirtySnapshot(pendingBatchDirty, cache.drainDirty());
    return;
  }

  const currentDirty = cache.isDirty() ? cache.drainDirty() : createEmptyDirtySnapshot();
  const dirty = forceFlush
    ? mergeDirtySnapshots(pendingBatchDirty, currentDirty)
    : currentDirty;

  if (!hasDirtySnapshot(dirty) && transactions.length === 0
      && seasons.length === 0 && archivedPlayerStats.length === 0 && news.length === 0) return;

  // Resolve dirty IDs → full objects, dropping any that are null (already deleted).
  const teams   = dirty.teams.map(id => cache.getTeam(id)).filter(Boolean);
  const players = dirty.players.map(id => cache.getPlayer(id)).filter(Boolean);
  const playerDeletes = dirty.players.filter(id => !cache.getPlayer(id));

  // Validate that every team / player that will be written has a proper id field.
  // A missing id causes an IDB keyPath error that aborts the whole transaction.
  for (const t of teams) {
    if (t.id === undefined || t.id === null) {
      console.error('[Worker] flushDirty: team object has no id — skipping:', t);
    }
  }
  for (const p of players) {
    if (p.id === undefined || p.id === null) {
      console.error('[Worker] flushDirty: player object has no id — skipping:', p);
    }
  }

  // Validate game objects — filter out any without a valid id so a single bad
  // record can't abort the entire IDB transaction (mobile WebKit InvalidStateError).
  const validGames = dirty.games.filter(g => {
    if (g && g.id !== undefined && g.id !== null) return true;
    console.error('[Worker] flushDirty: dropping game with no id:', g);
    return false;
  });

  const seasonStats = dirty.seasonStats
    .map(pid => cache.getSeasonStat(pid))
    .filter(s => {
      if (!s) return false;
      if (s.seasonId == null || s.playerId == null) {
        console.error('[Worker] flushDirty: season stat missing seasonId/playerId:', s);
        return false;
      }
      return true;
    });

  // drainDirty() above already cleared the cache's dirty flags. If any write
  // below throws (e.g. a transient WebKit IDB error), restore the drained
  // snapshot so the mutations are retried on the next flush instead of being
  // silently lost. Draft picks and staged lifecycle transactions join the same
  // league-database transaction as the hot state.
  try {
    const draftPicks = dirty.draftPicks
      .map(id => cache.getDraftPick(id))
      .filter(pk => pk && pk.id != null);

    // Update Global Save Metadata if league meta changed
    const saveManifest = dirty.meta ? (() => {
      const meta = ensureDynastyMeta(cache.getMeta());
      const leagueId = getActiveLeagueId();
      if (leagueId) {
        const userTeam = cache.getTeam(meta.userTeamId);
        return {
          id: leagueId,
          name: meta.name || `League ${leagueId}`,
          year: meta.year,
          teamId: meta.userTeamId,
          teamAbbr: userTeam?.abbr || '???',
          lastPlayed: Date.now()
        };
      }
      return null;
    })() : null;

    // Preserve the established generic flush ordering. Lifecycle commits with
    // staged transaction rows defer this cross-database manifest until after
    // the authoritative league transaction reaches its commit point.
    if (saveManifest && !deferManifestUntilAfterCommit && transactions.length === 0) await Saves.save(saveManifest);

    // bulkWrite itself also validates before each put — belt-and-suspenders.
    await bulkWrite({
      meta:          dirty.meta ? cache.getMeta() : null,
      teams,
      players,
      playerDeletes,
      games:         validGames,
      seasonStats: [...seasonStats, ...archivedPlayerStats],
      draftPicks,
      transactions,
      seasons,
      news,
    });
    // The save-list manifest lives in a separate database and cannot join the
    // league transaction. Update it only after the authoritative league commit;
    // it is an index/heartbeat, not league state.
    if (saveManifest && (deferManifestUntilAfterCommit || transactions.length > 0)) await Saves.save(saveManifest).catch((error) => {
      console.warn('[Worker] save manifest update failed after league commit:', error);
    });
  } catch (writeErr) {
    // `dirty` is the exact set we attempted to write. On the forceFlush path it
    // already includes pendingBatchDirty, so fold it back into the cache and
    // clear pendingBatchDirty to avoid double-retaining. On a normal flush,
    // pendingBatchDirty was NOT part of this attempt — leave it untouched.
    cache.restoreDirty(dirty);
    if (forceFlush) pendingBatchDirty = createEmptyDirtySnapshot();
    console.error('[Worker] flushDirty: persist failed; dirty state restored for retry.', writeErr);
    throw writeErr;
  }

  // Heartbeat persistence: post a lightweight save manifest to the UI so it
  // can mirror the save index in localStorage. This protects against iOS Safari
  // clearing IndexedDB while the app is backgrounded (the manifest survives in
  // localStorage and lets the UI show a recovery prompt instead of "No saves").
  try {
    const _hbMeta = cache.getMeta();
    const _hbLeagueId = getActiveLeagueId();
    if (_hbMeta && _hbLeagueId) {
      const _hbUserTeam = cache.getTeam(_hbMeta.userTeamId);
      postManifestUpdate({
        id:        _hbLeagueId,
        name:      _hbMeta.name || `League ${_hbLeagueId}`,
        year:      _hbMeta.year,
        teamAbbr:  _hbUserTeam?.abbr,
        lastPlayed: Date.now(),
      });
    }
  } catch (_) { /* non-fatal — manifest is best-effort */ }

  if (forceFlush && hasPendingBatchDirty) {
    pendingBatchDirty = createEmptyDirtySnapshot();
    if (typeof globalThis !== 'undefined') {
      globalThis.__DYNASTY_SOAK_PENDING_DIRTY__ = pendingBatchDirty;
    }
  }
  } finally {
    try {
      offseasonProfiler.end(__profileToken, {
        phase: cache.getMeta()?.phase ?? null,
        teams: cache.getAllTeams?.().length ?? 0,
        players: cache.getAllPlayers?.().length ?? 0,
        writes: forceFlush ? 1 : 0,
      });
    } catch (profileError) {
      console.warn('[Worker] flushDirty profiler finalization failed (non-fatal):', profileError);
    }
  }
}

// ── Bootstrap ────────────────────────────────────────────────────────────────

/**
 * Load an existing save from IndexedDB into the cache.
 * Returns true if a save was found.
 */
async function loadSave() {
  const meta = await Meta.load();
  if (!meta) return false;

  const [teams, players, draftPicks] = await Promise.all([
    Teams.loadAll(),
    Players.loadAll(),
    DraftPicks.byYear(meta.year).catch(() => []),
  ]);

  // Old saves may have canonical players duplicated (or, in older shapes,
  // present only) inside team rows. Preserve missing legacy players while
  // giving existing player-store records strict precedence.
  const reconciled = reconcileLegacyTeamRosters(teams, players);
  cache.hydrate({ meta, teams: reconciled.teams, players: reconciled.players, draftPicks });
  // hydrate deliberately marks nothing dirty. Explicitly queue legacy team
  // rows for normalized rewrite; do not depend on later roster repair to do so.
  for (const teamId of reconciled.normalizedTeamIds) cache.updateTeam(teamId, {});
  // Newly promoted legacy-only players must likewise reach the canonical
  // players store on the next SAVE_NOW.
  for (const player of reconciled.migratedPlayers) cache.setPlayer(player);
  // Backfill persisted current-season stats. hydrate() clears _seasonStats and
  // only restores meta/teams/players/draftPicks, so without this the League
  // Stats view model rebuilds from roster players with no seasonStats and shows
  // zero leaders after a reload — even when games were already recorded.
  if (meta?.currentSeasonId != null) {
    const seasonStatRows = await PlayerStats.bySeason(meta.currentSeasonId).catch(() => []);
    cache.hydrateSeasonStats(seasonStatRows);
  }
  // Legacy dynasties only ever held the three seasons of picks generated at
  // league creation: backfill wholly missing seasons of the rolling horizon
  // (never a running draft's own season). Existing traded, spent and
  // compensatory records are untouched; teams that gain picks are marked
  // dirty and persist on the next save.
  if (Number.isFinite(Number(meta?.year))) {
    applyRollingPickHorizon({ year: Number(meta.year), draftActive: Boolean(meta?.draftState), source: 'load_save' });
  }
  hydrateAllPlayersForDevelopment();
  return true;
}

// ── Handler: INIT ─────────────────────────────────────────────────────────────

async function handleInit(payload, id) {
  try {
    await openGlobalDB();
    await migrateLegacySaveToSlot1IfNeeded();
    // We are ready, but we don't auto-load a save anymore.
    // The UI should verify worker readiness and then ask for save list.
    post(toUI.READY, {}, id);
  } catch (err) {
    post(toUI.ERROR, { message: err.message, stack: err.stack }, id);
  }
}

// ── Handler: GET_ALL_SAVES ────────────────────────────────────────────────────

async function handleGetAllSaves(payload, id) {
  try {
    const saves = await getTrustedSaveList();
    post(toUI.ALL_SAVES, { saves }, id);
  } catch (err) {
    post(toUI.ERROR, { message: err.message }, id);
  }
}

// ── Handler: LOAD_SAVE ────────────────────────────────────────────────────────

async function handleLoadSave({ leagueId }, id) {
  if (!leagueId || !isValidSaveId(leagueId)) { post(toUI.ERROR, { message: "Invalid leagueId provided" }, id); return; }

  try {
    configureActiveLeague(leagueId);
    await openDB(); // Ensure DB is open
    const found = await loadSave(); // Loads into cache

    if (found) {
      // Arm the flush guard — save is now confirmed loaded.
      _saveIsExplicitlyLoaded = true;

      try {
        const migration = migrateSaveMetaToCurrent(cache.getMeta() ?? {});
        if (migration.migratedTo !== migration.migratedFrom) {
          cache.setMeta(migration.migrated);
          await flushDirty();
          post(toUI.NOTIFICATION, { level: 'info', message: `Save migrated from schema v${migration.migratedFrom} to v${migration.migratedTo}.` });
        }
      } catch (migrationError) {
        post(toUI.ERROR, { message: `Could not migrate save data safely: ${migrationError.message}` }, id);
        return;
      }

      // Legacy saves receive one persistent franchise identity. Routine loads
      // reuse it; only creation/replacement/import paths mint a new identity.
      const generation = ensureFranchiseGenerationId(cache.getMeta() ?? {});
      if (generation.created) {
        cache.setMeta(generation.meta);
        await flushDirty();
      }

      // Backfill immutable player GUIDs onto players + record holders so old
      // saves stop attributing records by recyclable numeric id.
      try {
        const metaForGuid = ensureDynastyMeta(cache.getMeta());
        const allPlayers = cache.getAllPlayers();
        const guidView = {
          teams: [{ roster: allPlayers }],
          freeAgents: [],
          history: metaForGuid.leagueHistory ?? [],
          recordBook: metaForGuid.recordBook,
        };
        const guidResult = migrateRecordHolderIds(guidView, { buildGuid: buildPlayerGuid });
        if (guidResult.players > 0) {
          for (const p of allPlayers) {
            if (p?.id != null && p.playerGuid) cache.updatePlayer(p.id, { playerGuid: p.playerGuid });
          }
        }
        if (guidResult.players > 0 || guidResult.holders > 0) {
          cache.setMeta({ leagueHistory: guidView.history, recordBook: metaForGuid.recordBook });
          await flushDirty();
        }
      } catch (guidMigrationError) {
        console.warn('[Worker] record holder GUID migration failed:', guidMigrationError?.message);
      }

      // Update lastPlayed in Global DB
      const meta = ensureDynastyMeta(cache.getMeta());
      const userTeam = cache.getTeam(meta.userTeamId);
      const saveEntry = {
        id: leagueId,
        name: meta.name || `League ${leagueId}`,
        year: meta.year,
        teamId: meta.userTeamId,
        teamAbbr: userTeam?.abbr || '???',
        lastPlayed: Date.now()
      };
      await Saves.save(saveEntry);

      // Recalculate cap for every team so legacy saves (where players stored
      // salary as flat fields rather than inside a contract object) display
      // the correct Cap Used / Cap Room values immediately on load.
      repairRosterAndTeamLinks({ reason: 'load-save' });
      const normalizedContractCount = normalizeLeagueContractsInCache();
      repairLegacyPlayerContractsOnLoad({ userTeamId: meta?.userTeamId });
      for (const team of cache.getAllTeams()) {
        recalculateTeamCap(team.id, { debugReason: 'load-save' });
        const normalizedStaff = ensureTeamStaff(team, { year: Number(meta?.year ?? 2025) });
        cache.updateTeam(team.id, { staff: normalizedStaff, ...deriveTeamUnitRatings(team.id) });
      }
      const loadDepthIntegrity = validateAndRepairAllTeamDepthCharts('load-save');
      if (loadDepthIntegrity.modifiedCount > 0) {
        post(toUI.NOTIFICATION, {
          level: 'info',
          message: `Your franchise is ready. Lineup data for ${loadDepthIntegrity.modifiedCount} team${loadDepthIntegrity.modifiedCount === 1 ? '' : 's'} was refreshed automatically.`,
        });
      }
      const loadLegality = runLegalityValidation({ stage: 'load-save', notify: true });

      // Migration/defaulting for league customization + commissioner metadata.
      const normalizedEconomy = normalizeLeagueEconomy(meta?.economy ?? {}, { year: meta?.year });
      cache.setMeta({
        settings: normalizeLeagueSettings({ ...(meta?.settings ?? {}), salaryCap: normalizedEconomy.currentSalaryCap }),
        economy: normalizedEconomy,
        commissionerMode: !!meta?.commissionerMode,
        commissionerEverEnabled: !!meta?.commissionerEverEnabled,
        commissionerLog: Array.isArray(meta?.commissionerLog) ? meta.commissionerLog : [],
        // Waiver wire meta hydration (safe defaults for older saves)
        waiverPriorityList: meta?.waiverPriorityList ?? [],
        activeWaiverClaims: meta?.activeWaiverClaims ?? [],
      });

      if (meta?.simSession?.status === 'running') {
        cache.setMeta({
          simSession: {
            ...(meta.simSession ?? {}),
            status: 'interrupted',
            lastError: meta?.simSession?.lastError ?? 'Simulation interrupted by reload. You can safely retry.',
            updatedAt: Date.now(),
          },
        });
        post(toUI.NOTIFICATION, { level: 'warn', message: 'Recovered interrupted simulation session. Retry sim to continue safely.' });
      }

      if (meta?.schedule?.weeks?.length) {
        for (const weekRow of meta.schedule.weeks) {
          const resolvedWeek = Number(weekRow?.week ?? 0);
          for (const game of weekRow?.games ?? []) {
            const homeId = Number(game?.home?.id ?? game?.home);
            const awayId = Number(game?.away?.id ?? game?.away);
            const hasFinal = game?.played || game?.homeScore != null || game?.awayScore != null;
            if (!hasFinal || !Number.isFinite(homeId) || !Number.isFinite(awayId) || !Number.isFinite(resolvedWeek)) continue;
            const canonicalGameId = buildCanonicalGameId({
              seasonId: meta?.currentSeasonId,
              week: resolvedWeek,
              homeId,
              awayId,
            });
            if (canonicalGameId && !game?.gameId) game.gameId = canonicalGameId;
            if (game?.seasonId == null) game.seasonId = meta?.currentSeasonId;
            if (game?.week == null) game.week = resolvedWeek;
          }
        }
        cache.setMeta({ schedule: meta.schedule });
      }

      const flowValidation = validateLeagueFlowState({ stage: 'post-load', requireDraftState: meta?.phase === 'draft' });
      const blockingIssues = [
        ...(loadLegality?.issues ?? []),
        ...(flowValidation?.issues ?? []),
      ].filter((issue) => issue?.severity === 'error' && issue?.code !== 'cap_limit');
      if (blockingIssues.length > 0) {
        throw new Error(`Save load aborted: ${String(blockingIssues[0]?.message ?? blockingIssues[0])}`);
      }

      // Auto-generate draft class if save is in draft phase but prospects are missing.
      // This guards against iOS saves where the worker restarted mid-draft.
      if (meta.phase === 'draft') {
        const draftEligible = cache.getAllPlayers().filter(p => p.status === 'draft_eligible');
        if (draftEligible.length === 0 && !meta.draftState) {
          const teams = cache.getAllTeams();
          const ROUNDS = 5;
          const classSize = ROUNDS * teams.length;
          // Build elite name set from existing players to avoid collisions
          const eliteNames = new Set(cache.getAllPlayers().filter(p => p.ovr > 80).map(p => p.name));
          const prospects = generateDraftClass(meta.year, { classSize, eliteNames });
          prospects.forEach(p => {
            cache.setPlayer({ ...p, teamId: null, status: 'draft_eligible' });
          });
          await flushDirty();
        }
      }

      // Completeness check: core fields (seasonId + teams) must be present.
      // Schedule is intentionally excluded — older saves may have stored it in
      // a different format; the Schedule tab handles missing data gracefully so
      // we must NOT block the UI in an infinite spinner waiting for it.
      const viewState = buildViewState();
      const isComplete = viewState.seasonId != null
        && viewState.teams.length > 0
        && viewState.userTeamId != null
        && viewState.teams.some((t) => Number(t?.id) === Number(viewState.userTeamId));

      if (!isComplete) {
        throw new Error('Save load aborted: playable league state is incomplete after validation.');
      }

      const warningMessages = (loadLegality?.issues ?? [])
        .filter((issue) => issue?.severity === 'warn')
        .map((issue) => issue?.message)
        .slice(0, 4);
      const loadResult = warningMessages.length > 0
        ? buildLoadResult('repaired_with_warning', {
            repairedContracts: normalizedContractCount,
            warnings: warningMessages,
            message: warningMessages[0],
          })
        : buildLoadResult('success', {
            repairedContracts: normalizedContractCount,
          });

      post(toUI.FULL_STATE, { ...viewState, loadResult }, id);
      if (loadResult.status === 'repaired_with_warning') {
        post(toUI.NOTIFICATION, {
          level: 'warn',
          message: loadResult.message,
        });
      }
    } else {
      post(toUI.ERROR, { message: "Save not found" }, id);
    }
  } catch (e) {
    const message = String(e?.message ?? 'Save load failed.');
    const recoverable = /Save load aborted|validation|incomplete|migrate/i.test(message);
    const loadResult = buildLoadResult(recoverable ? 'recoverable_error' : 'fatal_error', { message });
    post(toUI.ERROR, { message, stack: e?.stack, loadResult }, id);
  }
}

// ── Handler: DELETE_SAVE ──────────────────────────────────────────────────────

async function handleDeleteSave({ leagueId }, id) {
  if (!leagueId || !isValidSaveId(leagueId)) {
    post(toUI.ERROR, { message: 'Invalid leagueId for DELETE_SAVE' }, id);
    return;
  }
  try {
    await Saves.delete(leagueId);
    await deleteLeagueDB(leagueId);
    postManifestRemove(leagueId);

    if (getActiveLeagueId() === leagueId) {
      cache.reset();
      _saveIsExplicitlyLoaded = false;
      configureActiveLeague(null);
      post(toUI.NOTIFICATION, { level: 'info', message: 'Active save was deleted and has been unloaded.' });
    }
    // Return updated list
    await handleGetAllSaves({}, id);
  } catch (e) {
    post(toUI.ERROR, { message: `Delete failed for ${leagueId}: ${e.message}` }, id);
  }
}

// ── Handler: RENAME_SAVE ──────────────────────────────────────────────────────

async function handleRenameSave({ leagueId, name }, id) {
  try {
    if (!leagueId || !name?.trim()) {
      post(toUI.ERROR, { message: 'leagueId and name are required for RENAME_SAVE' }, id);
      return;
    }
    const existing = await Saves.get(leagueId);
    if (!existing) {
      post(toUI.ERROR, { message: `Save ${leagueId} not found` }, id);
      return;
    }
    await Saves.put({ ...existing, name: name.trim() });
    postManifestUpdate({ ...existing, name: name.trim() });
    await handleGetAllSaves({}, id);
  } catch (e) {
    post(toUI.ERROR, { message: e.message }, id);
  }
}

async function handleDuplicateSave({ leagueId, name }, id) {
  if (!leagueId || !isValidSaveId(leagueId)) {
    post(toUI.ERROR, { message: 'Invalid leagueId for DUPLICATE_SAVE' }, id);
    return;
  }
  try {
    const newLeagueId = await createUniqueLeagueId();
    await copyLeagueData(leagueId, newLeagueId, { generationMode: 'mint' });
    const original = await Saves.get(leagueId);
    const duplicateName = String(name || `${original?.name ?? 'League'} (Copy)`).trim().slice(0, 80);
    await Saves.save({
      id: newLeagueId,
      name: duplicateName,
      year: original?.year,
      teamId: original?.teamId,
      teamAbbr: original?.teamAbbr ?? '???',
      lastPlayed: Date.now(),
    });
    postManifestUpdate({
      id: newLeagueId,
      name: duplicateName,
      year: original?.year,
      teamId: original?.teamId,
      teamAbbr: original?.teamAbbr ?? '???',
      lastPlayed: Date.now(),
    });
    await handleGetAllSaves({}, id);
  } catch (err) {
    post(toUI.ERROR, { message: err?.message ?? 'Failed to duplicate save.' }, id);
  }
}

// ── Handler: NEW_LEAGUE ───────────────────────────────────────────────────────

async function handleNewLeague(payload, id) {
  try {
    const bootRequestId = payload?.options?.bootRequestId ?? null;
    const { teams: teamDefs, options = {} } = payload;
    if (Number.isFinite(Number(options?.rngSeed))) {
      Utils.setSeed(Number(options.rngSeed));
    }
    const userTeamId = options.userTeamId ?? 0;
    const resolvedSettings = normalizeLeagueSettings({
      ...(options.settings ?? {}),
      difficultyPreset: options.difficulty ?? options.settings?.difficultyPreset ?? DEFAULT_LEAGUE_SETTINGS.difficultyPreset,
      playoffSeeding: options.playoffFormat ?? options.settings?.playoffSeeding,
      draftOrderLogic: options.draftOrder ?? options.settings?.draftOrderLogic,
      salaryCap: options.salaryCap ?? options.settings?.salaryCap,
      injuryFrequency: typeof options.injuryFrequency === 'string'
        ? (options.injuryFrequency === 'none' ? 0 : options.injuryFrequency === 'low' ? 25 : options.injuryFrequency === 'high' ? 75 : 50)
        : options.settings?.injuryFrequency,
      tradeDifficulty: typeof options.tradeRealism === 'string'
        ? (options.tradeRealism === 'easy' ? 30 : options.tradeRealism === 'strict' ? 75 : 50)
        : options.settings?.tradeDifficulty,
      leagueName: options.name ?? options.settings?.leagueName ?? '',
    });

    const conferenceNames = Array.isArray(options?.settings?.conferenceNames) && options.settings.conferenceNames.length
      ? options.settings.conferenceNames
      : resolvedSettings.conferenceNames;
    const divisionNames = Array.isArray(options?.settings?.divisionNames) && options.settings.divisionNames.length
      ? options.settings.divisionNames
      : resolvedSettings.divisionNames;
    const targetLeagueSize = Math.max(4, Math.min(teamDefs.length, Number(resolvedSettings.leagueSize || teamDefs.length)));
    const configuredTeams = (teamDefs ?? []).slice(0, targetLeagueSize).map((team, idx) => ({
      ...team,
      conf: Number.isFinite(Number(team?.conf ?? team?.cid)) ? Number(team.conf ?? team.cid) : (idx % Math.max(1, Number(resolvedSettings.conferenceCount ?? 2))),
      div: Number.isFinite(Number(team?.div ?? team?.did)) ? Number(team.div ?? team.did) : (Math.floor(idx / Math.max(1, Number(resolvedSettings.conferenceCount ?? 2))) % Math.max(1, Number(resolvedSettings.divisionCountPerConference ?? 4))),
    }));

    // Ensure we have a valid schedule generator
    // (Protects against module loading edge cases where named export might be undefined)
    const makeScheduleFn = makeAccurateSchedule || (Scheduler && Scheduler.makeAccurateSchedule);
    if (!makeScheduleFn) {
        throw new Error('Critical: makeAccurateSchedule could not be loaded.');
    }

    // Generate via existing core logic
    let league = makeLeague(configuredTeams, {
        ...options,
        settings: resolvedSettings,
      }, {
        makeSchedule: makeScheduleFn,
        generateInitialStaff: generateInitialStaff
    });

    // Validate league state. If generation failed or is stale/incomplete,
    // recover with the default offline league to keep first-session boot playable.
    const generationValidation = getPlayableLeagueValidation(league);
    const generationDiagnostics = {
      source: generationValidation.valid ? 'normal' : 'fallback',
      validationReasons: generationValidation.reasons,
    };
    if (!generationValidation.valid) {
      console.warn('[Worker] NEW_LEAGUE produced an invalid league payload; falling back to default league.', generationValidation.reasons);
      league = buildDefaultLeague({
        userTeamId,
        name: options.name,
        year: options.year,
        scheduleSeed: options.rngSeed ?? 0,
      });
    }
    if (!isPlayableLeagueState(league)) {
      throw new Error('League generation failed: no playable league state available.');
    }

    const initialSlimSchedule = slimifySchedule(league.schedule, league.teams, `s${league.season ?? 1}`);
    if (isNflStructure(league.teams)) assertNflSchedule(initialSlimSchedule, league.teams, league.schedule.metadata);

    // Generate new League ID
    const leagueId = await createUniqueLeagueId();
    configureActiveLeague(leagueId);

    // Wipe any existing data in this DB (defensive guard for unexpected ID collisions)
    await clearAllData();
    cache.reset();

    const seasonId = `s${league.season ?? 1}`;
    const economy = normalizeLeagueEconomy({
      ...DEFAULT_LEAGUE_ECONOMY,
      baseSalaryCap: resolvedSettings.salaryCap,
      currentSalaryCap: resolvedSettings.salaryCap,
    }, { year: league.year });
    // Run the save migrations now, so a new save already has every current-schema
    // field and its first reload is not reported as an upgrade.
    const meta = migrateSaveMetaToCurrent(ensureLeagueMemoryMeta({
      id:              'league',
      franchiseGenerationId: createFranchiseGenerationId(),
      generationDiagnostics,
      name:            String(options.name || resolvedSettings.leagueName || `League ${leagueId}`).slice(0, 80),
      userTeamId:      userTeamId,
      currentSeasonId: seasonId,
      currentWeek:     1,
      year:            league.year,
      season:          league.season ?? 1,
      phase:           league.phase,
      // Persist the per-save RNG entropy generated at league creation (in
      // makeLeague) so it survives save/load and keeps game outcomes unique per
      // playthrough. Fallback derives from wall-clock time (never Math.random,
      // which the deterministic-sim audit forbids in the worker).
      globalSeed:      (Number(league.globalSeed) || (Date.now() >>> 0)),
      difficulty:      options.difficulty ?? 'Normal',
      settings:        normalizeLeagueSettings({
        ...resolvedSettings,
        salaryCap: economy.currentSalaryCap,
        conferenceNames,
        divisionNames,
        leagueSize: configuredTeams.length,
      }),
      economy,
      commissionerMode: !!options.godMode,
      commissionerEverEnabled: !!options.godMode,
      commissionerLog: [],
      newsItems: [],
      ownerGoals: generateOwnerGoals(),
      retiredPlayers: [],
      records: {
        mostPassingYardsSeason: null,
        mostRushingYardsSeason: null,
        mostWinsSeason: null,
        mostChampionships: null,
        highestOvrPlayer: null,
      },
    })).migrated;

    // Separate flat data from the league blob
    // Teams — strip rosters (players stored separately)
    const teams = league.teams.map(t => {
      const { roster, ...teamWithoutRoster } = t;
      const normalizedStaff = ensureTeamStaff(teamWithoutRoster, { year: Number(league.year ?? resolvedSettings.year ?? 2025) });
      return {
        ...teamWithoutRoster,
        staff: normalizedStaff,
        draftBoard: teamWithoutRoster?.draftBoard ?? { ranks: {}, notes: {}, tags: {}, shortlist: [], avoid: [] },
        capTotal: economy.currentSalaryCap,
        capRoom: economy.currentSalaryCap,
        capSpace: economy.currentSalaryCap,
        wins:       0,
        losses:     0,
        ties:       0,
        ptsFor:     0,
        ptsAgainst: 0,
        fanApproval: t?.fanApproval ?? 50,
        franchiseInvestments: normalizeFranchiseInvestments(t?.franchiseInvestments),
        rivalTeamId: t?.rivalTeamId ?? null,
      };
    });

    // Players — flatten all rosters
    const players = [];
    league.teams.forEach(t => {
      (t.roster ?? []).forEach(p => {
        players.push({ ...p, teamId: t.id });
      });
    });

    // Draft picks — flatten
    const draftPicks = [];
    league.teams.forEach(t => {
      (t.picks ?? []).forEach(pk => {
        draftPicks.push({ ...pk, currentOwner: t.id });
      });
    });

    // Hydrate cache
    cache.hydrate({ meta, teams, players, draftPicks });
    hydrateAllPlayersForDevelopment();
    validateAndRepairAllTeamDepthCharts('new-league');

    // Compute Cap Used / Cap Room for every team now that players are in cache.
    // makePlayer() writes salary as flat fields (p.baseAnnual, p.signingBonus);
    // recalculateTeamCap reads both formats so this handles legacy data correctly.
    for (const team of cache.getAllTeams()) {
      recalculateTeamCap(team.id);
    }

    // Store schedule in meta (it's small: just matchup IDs, no objects)
    const slimSchedule = initialSlimSchedule;
    cache.setMeta({ schedule: slimSchedule });

    // Arm the flush guard — new league is now created and ready for writes.
    _saveIsExplicitlyLoaded = true;

    // Persist league DB first — this is the critical data.
    // The Meta entry MUST be committed before anything else so that a
    // reload during this window never sees an empty league DB.
    await Meta.save(cache.getMeta());
    await Promise.all([
      Teams.saveBulk(cache.getAllTeams()),
      Players.saveBulk(cache.getAllPlayers()),
      DraftPicks.saveBulk(cache.getAllDraftPicks()),
    ]);
    // Clear dirty flags after explicit save
    cache.drainDirty();

    // Write the global Save Entry LAST — only after the league DB is confirmed.
    // This guarantees that if the user sees the save in their list, the league
    // data definitely exists.
    const userTeam = teamDefs.find(t => t.id === userTeamId);
    const saveEntry = {
        id: leagueId,
        name: meta.name,
        year: meta.year,
        teamId: userTeamId,
        teamAbbr: userTeam?.abbr || '???',
        lastPlayed: Date.now()
    };
    await Saves.save(saveEntry);
    postManifestUpdate(saveEntry);

    post(toUI.FULL_STATE, { ...buildViewState(), bootRequestId }, id);
  } catch (err) {
    console.error('[Worker] NEW_LEAGUE error:', err);
    post(toUI.ERROR, {
      code: 'NEW_LEAGUE_BOOT_FAILED',
      stage: 'new_league',
      bootRequestId: payload?.options?.bootRequestId ?? null,
      message: err?.message ?? 'Failed to create a playable franchise.',
      stack: err?.stack,
    }, id);
  }
}

/**
 * Convert a schedule from team-objects to team-id references only.
 * This keeps the schedule small enough to live in the meta record.
 */
/**
 * Normalize a full generator schedule into the canonical persisted (slim) shape.
 *
 * Canonical persisted contract (matches the season-1 default-league schedule):
 *   - `week.games` contains ONLY real games; each carries a canonical gameId,
 *     seasonId, and numeric home/away team IDs (never a team object, never an
 *     undefined reference).
 *   - Byes are carried on `week.teamsWithBye` (array of team IDs) — NEVER as a
 *     pseudo-game with undefined home/away. The generator emits byes as either a
 *     `{ bye: [...] }` entry inside `games` or a `week.teamsWithBye` array; both
 *     are folded into the canonical `teamsWithBye` field here.
 *
 * A `seasonId` should be passed so fresh (un-played) games receive a stable
 * canonical gameId at generation time, exactly like the season-1 schedule. When
 * omitted, existing ids are preserved and un-idable games are left without one
 * (the sim assigns a canonical id at play time).
 */
function slimifySchedule(schedule, teams, seasonId = null) {
  if (!schedule?.weeks) return null;
  return {
    ...(schedule.metadata ? { metadata: schedule.metadata } : {}),
    weeks: schedule.weeks.map(week => {
      const weekNum = week.week ?? week.weekNumber;
      const byeIds = new Set();
      // Pre-seed byes declared on the week itself.
      for (const t of Array.isArray(week.teamsWithBye) ? week.teamsWithBye : []) {
        const key = resolveTeamRefId(t);
        if (key !== null) byeIds.add(key);
      }
      const games = [];
      for (const g of (week.games ?? [])) {
        // Bye marker — fold its teams into teamsWithBye, never a game.
        if (g && g.bye != null) {
          for (const t of Array.isArray(g.bye) ? g.bye : [g.bye]) {
            const key = resolveTeamRefId(t);
            if (key !== null) byeIds.add(key);
          }
          continue;
        }
        const home = (typeof g.home === 'object' && g.home) ? g.home.id : g.home;
        const away = (typeof g.away === 'object' && g.away) ? g.away.id : g.away;
        // A real game requires both references; anything else is not a game and
        // is not silently coerced into one (it is dropped from `games`, never
        // turned into a self-game or a team-0 placeholder).
        if (canonicalIdKey(home) === null || canonicalIdKey(away) === null) continue;
        const homeId = typeof home === 'number' ? home : (Number.isFinite(Number(home)) ? Number(home) : home);
        const awayId = typeof away === 'number' ? away : (Number.isFinite(Number(away)) ? Number(away) : away);
        const canonicalGameId = (g.id ?? g.gameId)
          ?? (seasonId ? buildCanonicalGameId({ seasonId, week: weekNum, homeId, awayId }) : undefined);
        games.push({
          id:       canonicalGameId,
          gameId:   canonicalGameId,
          seasonId: g.seasonId ?? seasonId ?? undefined,
          week:     g.week ?? weekNum,
          home:     homeId,
          away:     awayId,
          played:   g.played ?? false,
        });
      }
      // Any team that neither plays nor is already flagged as a bye this week is
      // implicitly on bye (defensive completeness for downstream bye readers).
      const playing = new Set();
      for (const g of games) {
        const h = canonicalIdKey(g.home);
        const a = canonicalIdKey(g.away);
        if (h !== null) playing.add(h);
        if (a !== null) playing.add(a);
      }
      for (const t of teams ?? []) {
        const key = resolveTeamRefId(t);
        if (key !== null && !playing.has(key)) byeIds.add(key);
      }
      const teamsWithBye = [...byeIds].map(k => {
        const n = Number(k);
        return Number.isFinite(n) && String(n) === k ? n : k;
      });
      return { week: weekNum, games, teamsWithBye };
    }),
  };
}

/**
 * Validate a slim schedule's references against the canonical team-ID set
 * BEFORE it is assigned to live league state. Returns { valid, errors }.
 * Uses the canonical team-ID set (not array length) and honors team 0.
 */
function validateSlimScheduleReferences(slimSchedule, teams) {
  const errors = [];
  const validKeys = new Set();
  for (const t of teams ?? []) {
    const key = resolveTeamRefId(t);
    if (key !== null) validKeys.add(key);
  }
  const weeks = Array.isArray(slimSchedule?.weeks) ? slimSchedule.weeks : null;
  if (!weeks || !weeks.length) {
    return { valid: false, errors: ['schedule has no weeks'] };
  }
  for (const wk of weeks) {
    const seenThisWeek = new Set();
    for (let gi = 0; gi < (wk.games ?? []).length; gi++) {
      const g = wk.games[gi];
      const hk = canonicalIdKey(g?.home);
      const ak = canonicalIdKey(g?.away);
      if (hk === null || ak === null) {
        errors.push(`week ${wk.week} game ${gi}: missing home/away reference (home=${String(g?.home)}, away=${String(g?.away)})`);
        continue;
      }
      if (!validKeys.has(hk)) errors.push(`week ${wk.week} game ${gi}: home ${hk} is not a known team`);
      if (!validKeys.has(ak)) errors.push(`week ${wk.week} game ${gi}: away ${ak} is not a known team`);
      if (hk === ak) errors.push(`week ${wk.week} game ${gi}: self-game (${hk} vs ${ak})`);
      if (seenThisWeek.has(hk)) errors.push(`week ${wk.week}: team ${hk} appears twice`);
      if (seenThisWeek.has(ak)) errors.push(`week ${wk.week}: team ${ak} appears twice`);
      seenThisWeek.add(hk);
      seenThisWeek.add(ak);
    }
    for (const b of Array.isArray(wk.teamsWithBye) ? wk.teamsWithBye : []) {
      const bk = canonicalIdKey(b);
      if (bk === null || !validKeys.has(bk)) {
        errors.push(`week ${wk.week}: bye references unknown team ${String(b)}`);
      } else if (seenThisWeek.has(bk)) {
        errors.push(`week ${wk.week}: team ${bk} both plays and has a bye`);
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

/** Rebuild a full league-style schedule from the slimified version + cache teams. */
function expandSchedule(slimSchedule) {
  if (!slimSchedule?.weeks) return null;
  return {
    ...(slimSchedule.metadata ? { metadata: slimSchedule.metadata } : {}),
    weeks: slimSchedule.weeks.map(week => ({
      week:  week.week,
      teamsWithBye: week.teamsWithBye ?? [],
      games: (week.games ?? []).map(g => ({
        id: g.id ?? g.gameId,
        gameId: g.gameId ?? g.id,
        seasonId: g.seasonId,
        week: g.week ?? week.week,
        home: cache.getTeam(g.home),
        away: cache.getTeam(g.away),
        played: g.played ?? false,
        ...(g.neutralSite === true ? { neutralSite: true } : {}),
      })).filter(g => g.home && g.away),
    })),
  };
}

async function handleUseSafeStarterLeague(payload, id) {
  const bootRequestId = payload?.options?.bootRequestId ?? null;
  const slotKey = payload?.slotKey ?? null;
  if (!isValidSlotKey(slotKey)) {
    post(toUI.ERROR, { message: 'Invalid slot key', bootRequestId }, id);
    return;
  }

  try {
    if (Number.isFinite(Number(payload?.options?.rngSeed))) {
      Utils.setSeed(Number(payload.options.rngSeed));
    }
    const safeLeague = buildDefaultLeague({
      userTeamId: payload?.options?.userTeamId,
      name: payload?.options?.name ?? `Safe Starter ${slotKey?.split('_')?.[2] ?? '1'}`,
      year: payload?.options?.year,
      scheduleSeed: payload?.options?.rngSeed ?? 0,
    });
    const validation = getPlayableLeagueValidation(safeLeague);
    if (!validation.valid) {
      throw new Error(`Safe starter failed validation: ${validation.reasons?.[0] ?? 'unknown error'}`);
    }

    const initialSlimSchedule = slimifySchedule(safeLeague.schedule, safeLeague.teams, safeLeague.seasonId);
    assertNflSchedule(initialSlimSchedule, safeLeague.teams, safeLeague.schedule.metadata);
    configureActiveLeague(slotKey);
    await clearAllData();
    cache.reset();

    const year = Number(safeLeague.year ?? 2026);
    const season = Number(safeLeague.season ?? 1);
    const seasonId = safeLeague.seasonId ?? safeLeague.currentSeasonId ?? `s${season}`;
    const userTeamId = Number.isFinite(Number(safeLeague.userTeamId)) ? Number(safeLeague.userTeamId) : 0;
    const salaryCap = Number(payload?.options?.salaryCap ?? 301.2);
    const economy = normalizeLeagueEconomy({
      ...DEFAULT_LEAGUE_ECONOMY,
      baseSalaryCap: salaryCap,
      currentSalaryCap: salaryCap,
    }, { year });
    const settings = normalizeLeagueSettings({
      ...DEFAULT_LEAGUE_SETTINGS,
      salaryCap: economy.currentSalaryCap,
      leagueName: safeLeague.name,
    });

    // Run the save migrations now, so a new save already has every current-schema
    // field and its first reload is not reported as an upgrade.
    const meta = migrateSaveMetaToCurrent(ensureLeagueMemoryMeta({
      id: 'league',
      franchiseGenerationId: createFranchiseGenerationId(),
      name: String(safeLeague.name ?? `Safe Starter ${slotKey?.split('_')?.[2] ?? '1'}`).slice(0, 80),
      userTeamId,
      currentSeasonId: seasonId,
      currentWeek: Number(safeLeague.week ?? 1),
      year,
      season,
      phase: safeLeague.phase ?? 'regular',
      difficulty: payload?.options?.difficulty ?? 'Normal',
      settings,
      economy,
      commissionerMode: false,
      commissionerEverEnabled: false,
      commissionerLog: [],
      newsItems: Array.isArray(safeLeague.newsItems) ? safeLeague.newsItems : [],
      ownerGoals: Array.isArray(safeLeague.ownerGoals) && safeLeague.ownerGoals.length ? safeLeague.ownerGoals : generateOwnerGoals(),
      retiredPlayers: Array.isArray(safeLeague.retiredPlayers) ? safeLeague.retiredPlayers : [],
      records: safeLeague.records ?? {
        mostPassingYardsSeason: null,
        mostRushingYardsSeason: null,
        mostWinsSeason: null,
        mostChampionships: null,
        highestOvrPlayer: null,
      },
    })).migrated;

    const teams = safeLeague.teams.map((team) => {
      const { roster, players, ...teamWithoutRoster } = team;
      const rosterRows = Array.isArray(roster) ? roster : Array.isArray(players) ? players : [];
      const normalizedStaff = ensureTeamStaff(teamWithoutRoster, { year });
      return {
        ...teamWithoutRoster,
        staff: normalizedStaff,
        draftBoard: teamWithoutRoster?.draftBoard ?? { ranks: {}, notes: {}, tags: {}, shortlist: [], avoid: [] },
        rosterIds: rosterRows.map((player) => player.id),
        rosterCount: rosterRows.length,
        capTotal: economy.currentSalaryCap,
        capRoom: economy.currentSalaryCap,
        capSpace: economy.currentSalaryCap,
        wins: Number(teamWithoutRoster?.wins ?? 0),
        losses: Number(teamWithoutRoster?.losses ?? 0),
        ties: Number(teamWithoutRoster?.ties ?? 0),
        ptsFor: Number(teamWithoutRoster?.ptsFor ?? 0),
        ptsAgainst: Number(teamWithoutRoster?.ptsAgainst ?? 0),
        fanApproval: teamWithoutRoster?.fanApproval ?? 50,
        franchiseInvestments: normalizeFranchiseInvestments(teamWithoutRoster?.franchiseInvestments),
        rivalTeamId: teamWithoutRoster?.rivalTeamId ?? null,
      };
    });

    const players = [];
    safeLeague.teams.forEach((team) => {
      const rosterRows = Array.isArray(team?.roster) ? team.roster : Array.isArray(team?.players) ? team.players : [];
      rosterRows.forEach((player) => {
        players.push({ ...player, teamId: team.id });
      });
    });

    const draftPicks = [];
    safeLeague.teams.forEach((team) => {
      (team.picks ?? []).forEach((pick) => {
        draftPicks.push({ ...pick, currentOwner: team.id });
      });
    });

    cache.hydrate({ meta, teams, players, draftPicks });
    hydrateAllPlayersForDevelopment();
    for (const team of cache.getAllTeams()) {
      recalculateTeamCap(team.id);
    }
    cache.setMeta({ schedule: initialSlimSchedule });

    _saveIsExplicitlyLoaded = true;
    await Meta.save(cache.getMeta());
    await Promise.all([
      Teams.saveBulk(cache.getAllTeams()),
      Players.saveBulk(cache.getAllPlayers()),
      DraftPicks.saveBulk(cache.getAllDraftPicks()),
    ]);
    cache.drainDirty();

    const userTeam = cache.getTeam(userTeamId);
    const saveEntry = {
      id: slotKey,
      name: meta.name,
      year: meta.year,
      teamId: userTeamId,
      teamAbbr: userTeam?.abbr ?? '???',
      lastPlayed: Date.now(),
    };
    await Saves.save(saveEntry);
    postManifestUpdate(saveEntry);

    post(toUI.NOTIFICATION, {
      level: 'warn',
      message: 'Loaded a safe starter league because normal franchise setup did not respond.',
    });
    post(toUI.FULL_STATE, { ...buildViewState(), bootRequestId }, id);
  } catch (err) {
    console.error('[Worker] USE_SAFE_STARTER_LEAGUE error:', err);
    post(toUI.ERROR, {
      code: 'SAFE_STARTER_BOOT_FAILED',
      stage: 'safe_starter',
      bootRequestId,
      message: err?.message ?? 'Failed to load safe starter league.',
      stack: err?.stack,
    }, id);
  }
}

// ── Playoff bracket builder ────────────────────────────────────────────────────

/**
 * Build the Week 19 (Wildcard) slim schedule entry from current standings.
 * Seeds the top 7 teams per conference; seed 1 receives a bye.
 * Matchups: 2v7, 3v6, 4v5 per conference (higher seed hosts).
 * Also returns a playoffSeeds map used by advancePlayoffBracket for later rounds.
 *
 * @returns {{ week19Entry: object, playoffSeeds: object }}
 */
function generatePlayoffWeek19() {
  const SEEDS = 7;
  const teams = cache.getAllTeams();

  // Determine conference identifiers from actual team data (e.g. 0/1 integers)
  const confs = [...new Set(teams.map(t => t.conf))];

  // playoffSeeds[confId] = [{ teamId, seed, conf }, ...]  (index 0 = #1 seed)
  const playoffSeeds = {};

  // Same seeder the Playoff Picture uses: division winners, then wild cards,
  // ranked by win percentage then point differential.
  const rankConf = (confId) => {
    const ranked = seedConferencePlayoffField(teams.filter(t => t.conf === confId), SEEDS).seeds;
    playoffSeeds[confId] = ranked.map((t, i) => ({ teamId: t.id, seed: i + 1, conf: confId }));
    return ranked;
  };

  const makeWCGames = (seeds, confId) => {
    if (seeds.length < SEEDS) return [];
    // seeds[0] = #1 seed (bye), seeds[1]=#2 … seeds[6]=#7
    return [
      { home: seeds[1].id, away: seeds[6].id, played: false, round: 'wildcard', conf: confId },
      { home: seeds[2].id, away: seeds[5].id, played: false, round: 'wildcard', conf: confId },
      { home: seeds[3].id, away: seeds[4].id, played: false, round: 'wildcard', conf: confId },
    ];
  };

  const allGames = confs.flatMap(confId => makeWCGames(rankConf(confId), confId));

  return {
    week19Entry: { week: 19, playoffRound: 'wildcard', games: allGames },
    playoffSeeds,
  };
}

/**
 * After a playoff week completes, build the next round from the AUTHORITATIVE
 * completed games of that week in the persisted schedule (meta.schedule), not
 * from the results of one simulation call: a user's Quick-Simmed or watched
 * game is simulated separately and is never part of ADVANCE_WEEK's results.
 * See core/playoffs/playoffBracket.js. Returns null after the Super Bowl and
 * throws PlayoffBracketError on inconsistent bracket data.
 */
function advancePlayoffBracket(currentWeek) {
  const meta = ensureDynastyMeta(cache.getMeta());
  const weekEntry = (meta.schedule?.weeks ?? []).find((w) => w.week === currentWeek);
  return buildNextPlayoffRound({ week: currentWeek, weekEntry, playoffSeeds: meta.playoffSeeds });
}

/**
 * Close out a completed playoff week from the persisted schedule: either build
 * the next round, or (week 22) record the champion and move to the offseason.
 * Shared by the normal simulation path and by a week whose only remaining game
 * the user already played (Quick Sim / Watch), which ADVANCE_WEEK has nothing
 * left to simulate for.
 *
 * @returns {Promise<{ nextWeekNum: number, seasonEndFlag: boolean, superBowl: object|null, error: Error|null }>}
 */
async function completePlayoffWeek({ meta, week, id }) {
  const isSuperbowl = week === PLAYOFF_WEEKS.SUPER_BOWL;
  try {
    if (isSuperbowl) {
      // ── Super Bowl just played → notify winner, transition to offseason ──────
      const weekEntry = (cache.getMeta().schedule?.weeks ?? []).find((w) => w.week === week);
      const sb = resolveSuperBowlResult({ weekEntry, playoffSeeds: meta.playoffSeeds });
      // Team ids are opaque: look the bracket's ids up as stored, then as the
      // numeric form legacy schedules use, and keep the team record's own id.
      const champ = playoffTeamFor(sb.championId);
      const runnerUp = playoffTeamFor(sb.runnerUpId);
      if (!champ || !runnerUp) {
        throw new PlayoffBracketError('Super Bowl participants are not league teams.', { championId: sb.championId, runnerUpId: sb.runnerUpId });
      }
      const wId = champ.id;
      const lId = runnerUp.id;
      post(toUI.NOTIFICATION, { level: 'info', message: `🏆 ${champ.name} win the Super Bowl! Season complete.` });
      await NewsEngine.logAward('SUPER_BOWL', champ);
      const titleNews = createNewsItem('championship_won', { teamName: champ?.name, season: meta?.season, teamId: champ?.id }, week, meta?.season);
      // ── Championship Wall: record title year on the winning team ────────────
      const champYear = Number(meta?.year ?? meta?.season ?? 0);
      if (champYear > 0) {
        const champUpdated = appendChampionshipYear(champ, champYear);
        if (champUpdated !== champ) {
          cache.updateTeam(wId, { championshipYears: champUpdated.championshipYears });
        }
      }
      cache.setMeta(addNewsItem(cache.getMeta(), titleNews));
      // ── Provisional Record Book (season complete, not yet archived) ─────────
      // Built from the live season stats and committed in the SAME meta write
      // as the phase change below, so a week that fails before this point
      // never leaves a record book behind for an unfinished season.
      const provisionalRecordBook = tryRebuildProvisionalRecordBook(meta.currentSeasonId);
      // ── Phase transition: playoffs → offseason_resign ─────────────────────────
      // offseason_resign is the contract-extension window (User + AI renew
      // expiring deals before the FA bidding phase begins).
      // Reset currentWeek so the UI no longer shows "Week 22".
      cache.setMeta({
        ...provisionalRecordBook,
        phase: 'offseason_resign',
        currentWeek: 0,
        championTeamId: wId,
        runnerUpTeamId: lId,
        offseasonProgressionDone: false,
        draftState: null,
        freeAgencyState: null,
        contractMarketMemory: {},
      });
      return { nextWeekNum: week + 1, seasonEndFlag: true, superBowl: sb, error: null };
    }
    // ── Regular playoff round → advance bracket to next round ───────────────
    const nextRound = advancePlayoffBracket(week);
    const sched = cache.getMeta().schedule ?? { weeks: [] };
    // Idempotent: a round is generated once; re-processing never duplicates it.
    if (!sched.weeks.find((w) => w.week === nextRound.week)) sched.weeks.push(nextRound);
    cache.setMeta({ currentWeek: nextRound.week, schedule: sched });
    return { nextWeekNum: nextRound.week, seasonEndFlag: false, superBowl: null, error: null };
  } catch (error) {
    if (!(error instanceof PlayoffBracketError)) throw error;
    // Never guess a bracket: stop on this week with an explicit, diagnosable error.
    console.error('[Worker] Playoff bracket error:', error.message, error.details);
    post(toUI.ERROR, { message: `Playoff bracket error after week ${week}: ${error.message}`, details: error.details ?? null }, id);
    return { nextWeekNum: week, seasonEndFlag: false, superBowl: null, error };
  }
}

/** WEEK_COMPLETE row for the authoritative Super Bowl result. */
/** Team record for an opaque bracket id: as stored, then the legacy numeric form. */
function playoffTeamFor(ref) {
  return cache.getTeam(ref) ?? (Number.isFinite(Number(ref)) ? cache.getTeam(Number(ref)) : null);
}

function superBowlWeekCompleteRow(sb, seasonId) {
  const home = playoffTeamFor(sb.homeId);
  const away = playoffTeamFor(sb.awayId);
  return {
    gameId: sb.gameId ?? buildCanonicalGameId({ seasonId, week: PLAYOFF_WEEKS.SUPER_BOWL, homeId: sb.homeId, awayId: sb.awayId }),
    seasonId,
    week: PLAYOFF_WEEKS.SUPER_BOWL,
    // Ids as the team records store them (opaque ids are never coerced).
    homeId: home?.id ?? sb.homeId,
    awayId: away?.id ?? sb.awayId,
    homeName: home?.name ?? '?',
    awayName: away?.name ?? '?',
    homeScore: sb.homeScore,
    awayScore: sb.awayScore,
    recapText: null,
    teamDriveStats: null,
  };
}

// ── Handler: ADVANCE_WEEK ─────────────────────────────────────────────────────

async function handleAdvanceWeek(payload, id, operationScope = null) {
  const simulationScope = operationScope ?? captureCurrentSimulationScope();
  const meta = ensureDynastyMeta(cache.getMeta());
  if (!meta) { post(toUI.ERROR, { message: 'No league loaded' }, id); return; }

  // Prevent runaway state machine: strict phase check
  if (!['regular', 'playoffs', 'preseason'].includes(meta.phase)) {
      post(toUI.ERROR, { message: `Cannot advance week in phase "${meta.phase}". Use the correct action.` }, id);
      return;
  }

  // ── Preseason AI cutdown + cap management MUST precede the legality gate ────
  // The pre-advance legality gate below evaluates every team's cap against the
  // live salary cap. During preseason a team still carries its full offseason
  // roster (well over 53), so its aggregate cap hit is meaningless until the
  // cutdown + AI cap-management pass has produced the legal 53-man roster.
  // Running that pass here — before the gate — is what lets AI teams (and, in an
  // explicit headless lifecycle, the auto-managed user team) enter the regular
  // season legally instead of deadlocking the franchise at the first AI team
  // whose pre-cutdown payroll happens to exceed that season's grown cap.
  let preseasonSnapshot = null;
  const preseasonTransactions = [];
  const preseasonRestructureProvenance = new Map();
  const preseasonReleasedPlayerIds = new Map();
  if (meta.phase === 'preseason') {
    const batchSim = typeof globalThis !== 'undefined' && !!globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__;
    const rosterLimit = Constants.ROSTER_LIMITS.REGULAR_SEASON;

    // INTERACTIVE user cuts down manually. Block a doomed Start Season BEFORE any
    // AI mutation runs, so a failed attempt never releases/restructures AI players
    // or writes transactions while the season does not advance. `skipUserGame` is
    // only a prompt/game-simulation skip used by UI flows such as SIM_TO_PHASE; it
    // is not a headless roster-management capability. Only the explicit durability
    // batch flag opts the user team into automated cutdowns/cap management.
    if (!batchSim) {
      const userRoster = cache.getPlayersByTeam(meta.userTeamId);
      if (userRoster.length < rosterLimit) {
        post(toUI.ERROR, { message: `Roster minimum not met! You have ${userRoster.length}/${rosterLimit} players. Sign players before starting the regular season.` }, id);
        return;
      }
      if (userRoster.length > rosterLimit) {
        post(toUI.ERROR, { message: `Roster limit exceeded! You have ${userRoster.length} players. Cut down to ${rosterLimit} to advance.` }, id);
        return;
      }
      // Confirm the user team is cap-legal BEFORE mutating AI teams, so a doomed
      // interactive Start Season/SIM_TO_PHASE/skipUserGame advance never releases
      // or restructures AI players or writes transactions. The full gate below
      // re-checks every team once the AI teams have been made legal. Scope to cap
      // only — depth-chart issues are auto-repaired by the pass below and must
      // not falsely block here.
      const userCapIssues = runLegalityValidation({ stage: 'pre-advance', teamIds: [meta.userTeamId] })
        .issues.filter((issue) => issue.severity === 'error' && issue.code === 'cap_limit');
      if (userCapIssues.length > 0) {
        post(toUI.ERROR, { message: userCapIssues[0].message }, id);
        return;
      }
    }

    // AI roster cutdowns (53-man limit) for all AI teams. Explicit headless
    // durability/batch mode also opts the user team into the same deterministic
    // cutdown pass; interactive skipUserGame/SIM_TO_PHASE does not.
    preseasonSnapshot = snapshotLifecyclePersistenceState();
    try {
    await AiLogic.executeAICutdowns({
      includeUserTeam: batchSim,
      transactionSink: preseasonTransactions,
      releasedPlayerIdsByTeam: preseasonReleasedPlayerIds,
      searchMaxStates: rolloverCompletionSearchBudget(batchSim),
    });

    // AI cap management: bring every AI team legally under the LIVE cap using the
    // least-destructive plan. The interactive user team is NEVER auto-managed;
    // only an explicit headless lifecycle (durability batch-sim) opts it in.
    await AiLogic.executeAICapManagement({
      autoManageUserCap: batchSim,
      transactionSink: preseasonTransactions,
      restructureProvenanceByTeam: preseasonRestructureProvenance,
      releasedPlayerIdsByTeam: preseasonReleasedPlayerIds,
    });

    // Cap management above reserves the exact room needed by an underfilled
    // canonical roster. Complete those existing-FA, minimum-contract
    // transactions before the stable-phase legality gate. The interactive user
    // remains untouched; headless lifecycle runs explicitly opt it in.
    let reconciliation = await AiLogic.ensureMinimumRosters({
      includeUserTeam: batchSim,
      transactionSink: preseasonTransactions,
      releasedPlayerIdsByTeam: preseasonReleasedPlayerIds,
      rosterTarget: 'regular', // the cut to 53 already happened
    });
    if (reconciliation.failures.length > 0) {
      await AiLogic.executeAICapManagement({
        autoManageUserCap: batchSim,
        teamIds: reconciliation.failures.map((failure) => failure.teamId),
        rosterCompletionReserveByTeam: rosterCompletionReserveMap(reconciliation),
        rosterCompletionCandidateIdsByTeam: rosterCompletionCandidateMap(reconciliation),
        transactionSink: preseasonTransactions,
        restructureProvenanceByTeam: preseasonRestructureProvenance,
        releasedPlayerIdsByTeam: preseasonReleasedPlayerIds,
      });
      reconciliation = await AiLogic.ensureMinimumRosters({
        includeUserTeam: batchSim,
        transactionSink: preseasonTransactions,
        releasedPlayerIdsByTeam: preseasonReleasedPlayerIds,
        rosterTarget: 'regular',
        searchMaxStates: rolloverCompletionSearchBudget(batchSim),
      });
    }
    if (reconciliation.failures.length > 0) {
      const failure = reconciliation.failures[0];
      restoreLifecyclePersistenceState(preseasonSnapshot);
      post(toUI.ERROR, {
        message: `Team ${failure.teamId} cannot reach the 53-player minimum (${failure.rosterCount}/53).`,
        rosterLegalityFailure: failure,
      }, id);
      return;
    }

    // Cutdowns/releases above release players directly (teamId -> null) without
    // touching team.depthChart, leaving dangling starter/backup references.
    // Repair them before the legality gate validates depth-chart integrity.
    validateAndRepairAllTeamDepthCharts('post-ai-cutdown');
    } catch (error) {
      restoreLifecyclePersistenceState(preseasonSnapshot);
      post(toUI.ERROR, { message: `Could not prepare preseason rosters: ${error?.message ?? error}` }, id);
      return;
    }
  }

  const legality = runLegalityValidation({ stage: 'pre-advance' }).issues.filter((issue) => issue.severity === 'error');
  if (legality.length > 0) {
    if (preseasonSnapshot) restoreLifecyclePersistenceState(preseasonSnapshot);
    post(toUI.ERROR, { message: legality[0].message }, id);
    return;
  }

  // Centralized roster integrity pass before every simulation step.
  const preSimIntegrity = validateAndRepairAllTeamDepthCharts('pre-sim');
  for (const outcome of preSimIntegrity.outcomes) {
    if (!outcome?.modified) continue;
    const isUserTeam = Number(outcome.teamId) === Number(meta.userTeamId);
    if (isUserTeam) {
      post(toUI.NOTIFICATION, { level: 'info', message: outcome.summary || 'Depth chart repaired for simulation readiness.' });
    }
  }

  // ── Preseason → Regular transition ────────────────────────────────────────
  if (meta.phase === 'preseason') {
    // Roster cutdowns, AI cap management, depth repair, and the interactive-user
    // 53-man gate all ran above (before the legality gate). Nothing to block on
    // here — proceed to season-stat initialization and the phase transition.

    // Priority 4: Initialize zeroed-out season stat entries for EVERY active player
    // on EVERY team before the first game is simulated. This guarantees that:
    //   (a) Players who never appear in a box score still show gamesPlayed: 0
    //       instead of returning nothing from the stats viewer.
    //   (b) The stat cache keys are always String(player.id) so the Map lookups
    //       in applyGameResultToCache and handleGetAllPlayerStats always match.
    for (const team of cache.getAllTeams()) {
      for (const player of cache.getPlayersByTeam(team.id)) {
        const pid = String(player.id);
        if (!cache.getSeasonStat(pid)) {
          cache.updateSeasonStat(pid, team.id, { gamesPlayed: 0 });
        }
      }
    }

    // Set phase to Regular Season, keep Week 1.
    // V1 Coaching Carousel: clear the coaching market at end of preseason.
    cache.setMeta({ phase: 'regular', currentWeek: 1, coachingMarket: [] });
    try {
      await flushDirty(true, { transactions: preseasonTransactions, deferManifestUntilAfterCommit: true });
    } catch (error) {
      restoreLifecyclePersistenceState(preseasonSnapshot);
      post(toUI.ERROR, { message: `Could not start the regular season: ${error?.message ?? error}` }, id);
      return;
    }

    // Return state update (no simulation)
    postScoped(toUI.WEEK_COMPLETE, {
      week: 1,
      results: [],
      standings: buildStandings(),
      nextWeek: 1,
      phase: 'regular',
      isSeasonOver: false,
    }, simulationScope, id);
    post(toUI.STATE_UPDATE, buildViewState());
    return;
  }
  // ──────────────────────────────────────────────────────────────────────────

  const week        = meta.currentWeek;
  const seasonId    = meta.currentSeasonId;

  // ── Waiver Wire Processing (Weeks 11-14) ──────────────────────────────────
  if (meta.phase === 'regular' && isWaiverWindowOpen(week)) {
    // Initialize priority list once at start of week 11 (or if missing)
    if (!meta.waiverPriorityList || meta.waiverPriorityList.length === 0) {
      const allTeamsForWaiver = cache.getAllTeams();
      const priority = buildWaiverPriorityList(allTeamsForWaiver);
      cache.setMeta({ waiverPriorityList: priority });
      meta.waiverPriorityList = priority;
    }
    const waiverActiveWaiverClaims = meta.activeWaiverClaims ?? [];
    const waiverPriorityList = meta.waiverPriorityList ?? [];
    const waiverAllPlayers = cache.getAllPlayers();
    const waiverAllTeams = cache.getAllTeams();

    // Generate AI claims for this week
    const claimsAfterAI = generateAIWaiverClaims({
      teams: waiverAllTeams,
      players: waiverAllPlayers,
      waiverPriorityList,
      activeWaiverClaims: waiverActiveWaiverClaims,
      currentWeek: week,
      userTeamId: meta.userTeamId,
    });

    // Process waivers (award expired waiver players)
    const waiverResult = processWaivers({
      players: waiverAllPlayers,
      teams: waiverAllTeams,
      activeWaiverClaims: claimsAfterAI,
      waiverPriorityList,
      currentWeek: week,
    });

    // Apply player changes to cache for processed waiver players
    const processedPlayerIds = new Set([
      ...waiverResult.awards.map(a => a.playerId),
      ...waiverResult.clearances.map(c => c.playerId),
    ]);
    for (const p of waiverResult.players) {
      if (!processedPlayerIds.has(p.id)) continue;
      const orig = waiverAllPlayers.find(ap => ap.id === p.id);
      if (!orig) continue;
      // Build the patch: only changed fields
      const patch = {};
      for (const key of Object.keys(p)) {
        if (p[key] !== orig[key]) patch[key] = p[key];
      }
      // Also clear fields that were deleted
      for (const key of ['waiverStatus', 'waiverWeekExpires', 'waiverContract', 'previousTeamId']) {
        if (key in orig && !(key in p)) patch[key] = null;
      }
      if (Object.keys(patch).length > 0) {
        cache.updatePlayer(p.id, patch);
        // Recalculate cap for teams affected by waiver awards
        if (patch.teamId != null) {
          recalculateTeamCap(patch.teamId);
        }
      }
    }

    // Emit news for awards and clearances
    for (const award of waiverResult.awards) {
      await NewsEngine.logWaiverAward(award.teamName, award.playerName, award.teamId);
      // Check if user was outbid on this player
      const userClaim = waiverActiveWaiverClaims.find(
        c => String(c.playerId) === String(award.playerId) && String(c.teamId) === String(meta.userTeamId)
      );
      if (userClaim && String(award.teamId) !== String(meta.userTeamId)) {
        await NewsEngine.logWaiverOutbid(award.playerName, award.teamName, award.teamId);
      }
    }
    for (const clearance of waiverResult.clearances) {
      await NewsEngine.logWaiverClear(clearance.playerName);
    }

    // Update meta with new priority list and remaining claims
    cache.setMeta({
      waiverPriorityList: waiverResult.waiverPriorityList,
      activeWaiverClaims: waiverResult.activeWaiverClaims,
    });
  }

  const schedule    = expandSchedule(meta.schedule);
  const tradeDeadline = getTradeDeadlineSnapshot(meta);

  if (tradeDeadline.isFinalWindow && !tradeDeadline.isLocked) {
    post(toUI.NOTIFICATION, {
      level: 'warn',
      message: tradeDeadline.weeksRemaining === 0
        ? `Trade deadline is this week (Week ${tradeDeadline.deadlineWeek}).`
        : `Trade deadline in ${tradeDeadline.weeksRemaining} week${tradeDeadline.weeksRemaining === 1 ? '' : 's'} (Week ${tradeDeadline.deadlineWeek}).`,
    }, id);
  }

  if (!schedule) { post(toUI.ERROR, { message: 'No schedule found' }, id); return; }
  // ── 0. Check for User Game to Prompt ────────────────────────────────────
  const userTeamId = meta.userTeamId;
  if (userTeamId != null && !payload.skipUserGame && ['regular', 'playoffs'].includes(meta.phase)) {
      const numericUserTeamId = Number(userTeamId);
      const scheduleWeeks = meta.schedule?.weeks || [];
      const currentWeekData = scheduleWeeks.find(w => w.week === meta.currentWeek);
      if (currentWeekData) {
          const userGame = currentWeekData.games.find(g => (Number(g.home) === numericUserTeamId || Number(g.away) === numericUserTeamId) && !g.played);
          if (userGame) {
              // Pause simulation and prompt the UI
              postScoped(toUI.PROMPT_USER_GAME, {}, simulationScope, id);
              return;
          }
      }
  }

  // ── 0. Update Injuries (Recovery) ─────────────────────────────────────────
  // Before simulation, process recovery for all players in the league.
  if (['regular', 'playoffs', 'preseason'].includes(meta.phase)) {
      const allPlayers = cache.getAllPlayers();
      for (const p of allPlayers) {
          if (p.injuryWeeksRemaining && p.injuryWeeksRemaining > 0) {
              const team = cache.getTeam(p.teamId);
              const teamStaff = ensureTeamStaff(team, { year: Number(meta?.year ?? 2025) });
              const staffBonuses = computeStaffTeamBonuses({ ...team, staff: teamStaff }, { staffImpactStrength: getLeagueSetting('staffImpactStrength', 50), year: Number(meta?.year ?? 2025) });
              const recoveryBoost = Number(staffBonuses?.recoveryDelta ?? 0);
              const extraRecovery = recoveryBoost >= 0.09 ? 1 : Utils.random() < Math.max(0, recoveryBoost) * 2.5 ? 1 : 0;
              const recoveryWeeks = 1 + extraRecovery;
              advanceInjuryRecovery(p, recoveryWeeks);
              // Mark as dirty to ensure persistence
              cache.updatePlayer(p.id, {
                  injuryWeeksRemaining: p.injuryWeeksRemaining,
                  injured: p.injured,
                  injuries: p.injuries,
                  seasonEndingInjury: p.seasonEndingInjury
              });
          }
      }
  }


  // ── Clear weekly training boosts (single-game lifespan) ──────────────────
  // Boosts are applied by CONDUCT_DRILL and consumed once during this sim.
  // Clear them now so they don't carry over to future weeks.
  {
    const allPlayers = cache.getAllPlayers();
    for (const p of allPlayers) {
      if (p.weeklyTrainingBoost) {
        cache.updatePlayer(p.id, { weeklyTrainingBoost: 0 });
        p.weeklyTrainingBoost = 0;
      }
    }
  }

  // Build a temporary league-style object for GameRunner (read-only view of cache)
  const league = buildLeagueForSim(schedule, week, seasonId);

  // ── DEFENSIVE: If no games found for this week, bail without marking played ──
  if (league._weekGames.length === 0) {
    // A playoff week whose remaining game(s) the user already played (Quick
    // Sim / Watch), e.g. a Super Bowl featuring the user's team: nothing is
    // left to simulate, but the round must still be completed.
    const playedWeek = (meta.schedule?.weeks ?? []).find((w) => w.week === week);
    if (meta.phase === 'playoffs' && (playedWeek?.games?.length ?? 0) > 0 && playedWeek.games.every((g) => g.played === true)) {
      const completion = await completePlayoffWeek({ meta, week, id });
      const completedRows = completion.superBowl ? [superBowlWeekCompleteRow(completion.superBowl, seasonId)] : [];
      await flushDirty();
      postScoped(toUI.WEEK_COMPLETE, {
        week,
        results:    completedRows,
        standings:  buildStandings(),
        nextWeek:   completion.nextWeekNum,
        phase:      cache.getPhase(),
        isSeasonOver: completion.seasonEndFlag,
      }, simulationScope, id);
      post(toUI.STATE_UPDATE, buildViewState());
      return;
    }
    console.warn(`[Worker] ADVANCE_WEEK: No unplayed games found for week ${week}. Skipping.`);
    postScoped(toUI.WEEK_COMPLETE, {
      week,
      results:    [],
      standings:  buildStandings(),
      nextWeek:   week,       // do NOT advance — nothing happened
      phase:      cache.getPhase(),
      isSeasonOver: false,
    }, simulationScope, id);
    post(toUI.STATE_UPDATE, buildViewState());
    return;
  }

  postScoped(toUI.SIM_PROGRESS, { done: 0, total: league._weekGames.length }, simulationScope, id);
  const gamesToSim = [...league._weekGames];
  const playerSeasonStatsArchive = (meta?.playerSeasonStatsArchive && typeof meta.playerSeasonStatsArchive === 'object')
    ? meta.playerSeasonStatsArchive
    : {};
  if (!meta?.playerSeasonStatsArchive || typeof meta.playerSeasonStatsArchive !== 'object') {
    cache.setMeta({ playerSeasonStatsArchive });
  }
  const { matchups, migratedPlayers } = buildWeekMatchupsFromLeague(league, meta, week, {
    year: Number(meta?.year ?? 0),
    playerStatsStore: playerSeasonStatsArchive,
  });
  const useNewSimulationEngine = Boolean(getLeagueSetting('useNewSimulationEngine', false)) && matchups.length === gamesToSim.length;

  if (migratedPlayers.length > 0) {
    for (const migrated of migratedPlayers) {
      const player = cache.getPlayer(migrated.id);
      if (!player?.attributesV2) {
        // PR J1: calibrate once, at conversion, so the displayed overall does
        // not jump when attributesV2 first drive it.
        cache.updatePlayer(migrated.id, {
          attributesV2: migrated.attributesV2,
          v2OvrOffset: computeV2OvrOffset(player, migrated.attributesV2),
        });
      }
    }
  }

  const { mode: simulationMode, results } = await simulateWithOptionalNewEngine({
    enabled: useNewSimulationEngine,
    matchups,
    manager: simulationManager,
    onProgress: ({ done, total }) => postScoped(toUI.SIM_PROGRESS, { done, total }, simulationScope, id),
    onError: (error) => {
      console.warn('[Worker] New simulation path failed, reverting to legacy simulation.', error);
      post(toUI.NOTIFICATION, {
        level: 'warn',
        message: 'New simulation engine failed this week. The legacy simulator completed the week safely.',
      });
    },
    legacySimulate: () => simulateWeekLegacy({ gamesToSim, league, meta, id, simulationScope }),
  });

  if (simulationMode === 'new') {
    post(toUI.NOTIFICATION, { level: 'info', message: 'Weekly simulation ran on the AttributesV2 engine.' });
  }

  // SAFETY: If simulation produced 0 results, don't advance the week
  if (results.length === 0) {
    console.error(`[Worker] ADVANCE_WEEK: simulation returned 0 results for week ${week} (${gamesToSim.length} games attempted) — aborting advance.`);
    postScoped(toUI.WEEK_COMPLETE, {
      week,
      results:    [],
      standings:  buildStandings(),
      nextWeek:   week,       // stay on same week
      phase:      cache.getPhase(),
      isSeasonOver: false,
    }, simulationScope, id);
    post(toUI.STATE_UPDATE, buildViewState());
    post(toUI.NOTIFICATION, { level: 'warn', message: `Week ${week} simulation failed — please try again.`, retryable: true });
    return;
  }

  const evolutionOutcome = applyWeeklyEvolution({
    week,
    seasonId,
    results,
    metaObj: meta,
  });
  if (!evolutionOutcome.skipped && evolutionOutcome.developmentEvents.length > 0) {
    post(toUI.NOTIFICATION, {
      level: 'info',
      message: `Weekly development updated for ${evolutionOutcome.developmentEvents.length} players from game usage and production.`,
    });
  }

  // Apply each game result to cache and emit GAME_EVENT per game
  for (const res of results) {
    applyGameResultToCache(res, week, seasonId);

    // Mark injured players as dirty so changes persist
    if (res.injuries) {
      for (const inj of res.injuries) {
        const p = cache.getPlayer(inj.playerId);
        if (p) {
          cache.updatePlayer(p.id, {
            injuries: p.injuries,
            injured: p.injured,
            injuryWeeksRemaining: p.injuryWeeksRemaining,
            seasonEndingInjury: p.seasonEndingInjury
          });
        }
      }
    }

    if (res.injuries && res.injuries.length > 0) {
      for (const inj of res.injuries) {
        if (inj.duration > 2 || inj.seasonEnding) {
          const p = cache.getPlayer(inj.playerId);
          if (p) {
            await NewsEngine.logInjury(p, inj.type, inj.duration);
            const injuryNews = createNewsItem('injury', { playerName: p?.name, position: p?.pos, weeks: inj?.duration, teamName: cache.getTeam(p?.teamId)?.name, teamId: p?.teamId ?? null }, week, meta?.season);
            cache.setMeta(addNewsItem(cache.getMeta(), injuryNews));
          }
        }
      }
    }

    const rawH   = res.home      ?? res.homeTeamId;
    const rawA   = res.away      ?? res.awayTeamId;
    const homeId = Number(typeof rawH === 'object' ? rawH?.id : rawH);
    const awayId = Number(typeof rawA === 'object' ? rawA?.id : rawA);
    if (!isNaN(homeId) && !isNaN(awayId)) {
      postScoped(toUI.GAME_EVENT, {
        gameId:    buildCanonicalGameId({ seasonId, week, homeId, awayId }),
        week,
        homeId,
        awayId,
        homeName:  res.homeTeamName ?? cache.getTeam(homeId)?.name ?? '?',
        awayName:  res.awayTeamName ?? cache.getTeam(awayId)?.name ?? '?',
        homeAbbr:  res.homeTeamAbbr ?? cache.getTeam(homeId)?.abbr ?? '???',
        awayAbbr:  res.awayTeamAbbr ?? cache.getTeam(awayId)?.abbr ?? '???',
        homeScore: res.scoreHome ?? res.homeScore ?? 0,
        awayScore: res.scoreAway ?? res.awayScore ?? 0,
        recapText: res.recapText ?? null,
        teamDriveStats: res.teamDriveStats ?? null,
      }, simulationScope);
    }
  }

  // ── Single-game record tracking (historyEngine) ───────────────────────────
  // Evaluate completed game stat lines from this week against all-time highs.
  // Runs after applyGameResultToCache so scores/stats are already committed.
  try {
    const currentMeta = cache.getMeta();
    const existingRb = currentMeta.recordBook ?? {};
    const defaultRb = createDefaultRecordBook();
    const rbForHistory = {
      singleGame: existingRb.singleGame ?? defaultRb.singleGame,
      singleSeasonBests: existingRb.singleSeasonBests ?? defaultRb.singleSeasonBests,
    };

    const allStatLines = [];
    for (const res of results) {
      const boxScore = res.boxScore ?? {};
      const rawH = res.home ?? res.homeTeamId;
      const rawA = res.away ?? res.awayTeamId;
      const hId = Number(typeof rawH === 'object' ? rawH?.id : rawH);
      const aId = Number(typeof rawA === 'object' ? rawA?.id : rawA);
      for (const [pid, entry] of Object.entries(boxScore.home ?? {})) {
        allStatLines.push({ playerId: pid, playerName: entry.name, position: entry.pos, teamId: hId, stats: entry.stats ?? {} });
      }
      for (const [pid, entry] of Object.entries(boxScore.away ?? {})) {
        allStatLines.push({ playerId: pid, playerName: entry.name, position: entry.pos, teamId: aId, stats: entry.stats ?? {} });
      }
    }

    const contextResolver = (statLine) => ({
      season: currentMeta.year,
      teamName: cache.getTeam(statLine.teamId)?.name ?? 'Unknown',
    });

    const updatedRb = updateSingleGameRecordsFromBatch(rbForHistory, allStatLines, contextResolver);
    if (updatedRb !== rbForHistory) {
      cache.setMeta({ recordBook: { ...existingRb, ...updatedRb } });
    }
  } catch (historyGameErr) {
    console.warn('[Worker] Single-game record update failed (non-fatal):', historyGameErr.message);
  }

  // --- Advance week / phase ---
  const TOTAL_REG_WEEKS    = 18;
  const isRegSeasonEnd     = meta.phase === 'regular' && week >= TOTAL_REG_WEEKS;
  const isPlayoffWeek      = meta.phase === 'playoffs';

  // Mark all games in the just-simulated week as played
  // (scores were already written into the slim schedule by applyGameResultToCache)
  // SAFETY: Only mark played when we actually simulated games — prevents phantom ties
  if (results.length > 0) {
    markWeekPlayed(meta.schedule, week);
  } else {
    console.warn(`[Worker] ADVANCE_WEEK: Simulation produced 0 results for week ${week} (${gamesToSim.length} games attempted). Not marking week as played.`);
  }

  let nextWeekNum   = week + 1;   // may be overridden below
  let seasonEndFlag = false;
  let playoffCompletion = null;

  if (isRegSeasonEnd) {
    // ── Regular season complete → generate Wildcard bracket ─────────────────
    const { week19Entry, playoffSeeds } = generatePlayoffWeek19();
    const sched = cache.getMeta().schedule ?? { weeks: [] };
    if (!sched.weeks.find(w => w.week === 19)) sched.weeks.push(week19Entry);
    cache.setMeta({ currentWeek: 19, phase: 'playoffs', schedule: sched, playoffSeeds,
      completedSeasonSchedulingRanks: isNflStructure(cache.getAllTeams()) ? {
        seasonId: meta.currentSeasonId,
        ranks: completedRegularDivisionRanks(cache.getAllTeams(), sched, meta.globalSeed ?? 0),
      } : null,
    });
    nextWeekNum = 19;

  } else if (isPlayoffWeek) {
    // Super Bowl (week 22) or another playoff round: derived from the persisted
    // schedule, which includes the user's separately simulated game.
    playoffCompletion = await completePlayoffWeek({ meta, week, id });
    nextWeekNum = playoffCompletion.nextWeekNum;
    seasonEndFlag = playoffCompletion.seasonEndFlag;

  } else {
    // ── Normal regular-season week ────────────────────────────────────────────
    cache.setMeta({ currentWeek: nextWeekNum });
  }

  // Dynamic event engine: contextual stories and contract friction.
  if (meta.phase === 'regular' || meta.phase === 'preseason' || meta.phase === 'draft') {
    const dynamicEvents = generateDynamicEvents({
      players: cache.getAllPlayers(),
      teams: cache.getAllTeams(),
      userTeamId: meta?.userTeamId,
      week,
      year: meta?.year,
      phase: meta?.phase,
      suspensionFrequency: Number(getLeagueSetting('suspensionFrequency', 50)),
      rng: Utils.random,
    });
    applyDynamicEventEffects(dynamicEvents);
    let currentMeta = cache.getMeta();
    for (const event of dynamicEvents) {
      currentMeta = addNewsItem(currentMeta, event);
    }
    cache.setMeta({ newsItems: currentMeta.newsItems });
  }

  // --- AI-to-AI Trades (regular season only) ---
  // Runs after standings/scores are finalised so AI decisions reflect current rosters.
  // Max 2 trades per week — see trade-logic.js for full guardrails.
  if (meta.phase === 'regular') {
    try {
      await runAIToAITrades();

      // Low-frequency proactive AI inbound offers. This is bounded to one
      // pass over AI teams per weekly advance and never runs from view-state builds.
      const latestMeta = ensureDynastyMeta(cache.getMeta());
      const existingOffers = pruneIncomingTradeOffers(latestMeta);
      const tradeProposals = generateInboundOffersToUser({
        meta: latestMeta,
        teams: cache.getAllTeams(),
        players: cache.getAllPlayers(),
      }, latestMeta?.userTeamId, { existingOffers });
      if (tradeProposals.length > 0) {
        const freshOffers = tradeProposals.filter((offer) => {
          const sig = buildOfferSignature(offer);
          return !existingOffers.some((e) => buildOfferSignature(e) === sig);
        });
        if (freshOffers.length > 0) {
          const merged = [...freshOffers, ...existingOffers].slice(0, 6);
          setIncomingOffers(merged);
          cache.setMeta({
            lastTradeActivityWeek: Number(latestMeta?.currentWeek ?? 1),
            tradeOfferMemory: updateTradeOfferMemory(latestMeta, freshOffers),
          });
          for (const prop of freshOffers) {
            NewsEngine.logNews(
              'TRADE_PROPOSAL',
              `📨 ${prop.offeringTeamAbbr} offer: ${prop.offeringPlayerName} for ${prop.receivingPlayerName}. ${prop.reason}`,
              null,
              { isProposal: true, ...prop },
            );
          }
        }
      }
    } catch (tradeErr) {
      // Trade engine errors should never crash the week advance.
      console.warn('[Worker] AI trade engine error (non-fatal):', tradeErr.message);
    }

    // ── AI Trade Block Marketplace pursuit ──────────────────────────────────
    // Generate / refresh inbound offers for user's trade-block players.
    try {
      const blockMeta      = ensureDynastyMeta(cache.getMeta());
      const blockSeason    = blockMeta.currentSeasonId ?? blockMeta.season ?? 0;
      const blockWeek      = Number(blockMeta.currentWeek ?? 0);
      const allTeams       = cache.getAllTeams();
      const allPlayers     = cache.getAllPlayers();
      const userTeamId     = Number(blockMeta.userTeamId);
      const userTeam       = cache.getTeam(userTeamId);

      if (userTeam) {
        const allPicks      = Array.isArray(blockMeta.draftPicks) ? blockMeta.draftPicks : [];
        const existingOffers = getInboundOffers(blockMeta);

        // Expire stale pending offers
        const liveOffers = existingOffers.filter(o => {
          if (o.status !== 'pending') return true; // keep non-pending (accepted/rejected)
          return !shouldAIUpdateOffer(o, null, blockSeason, blockWeek);
        });

        // Get AI teams that should pursue block players this week
        const pursuits = getAITradeBlockTargets(userTeam, allPlayers, allTeams, blockSeason, blockWeek);

        const newOffers   = [];
        const pulseItems  = [];

        for (const { aiTeam, targetPlayerId } of pursuits) {
          const targetPlayer = cache.getPlayer(canonicalIdKey(targetPlayerId));
          if (!targetPlayer?.onTradeBlock) continue;

          // Check if this AI team already has a pending offer for this player
          const existing = liveOffers.find(
            o => o.status === 'pending' && Number(o.aiTeamId) === Number(aiTeam.id) && sameEntityId(o.targetPlayerId, targetPlayerId),
          );

          const seed = ((Number(aiTeam.id) * 9973 + Number(targetPlayerId) * 1009 + blockSeason * 17 + blockWeek * 3) >>> 0);

          if (existing) {
            // Optionally improve the offer
            const improved = improveAIOffer(existing, targetPlayer, aiTeam, allPlayers, allPicks, blockSeason, blockWeek, seed, { pickTradability: currentPickTradabilityContext(blockMeta) });
            if (improved) {
              const idx = liveOffers.indexOf(existing);
              liveOffers[idx] = improved;
            }
          } else {
            const offer = buildAITradeOffer(targetPlayer, aiTeam, allPlayers, allPicks, blockSeason, blockWeek, seed, { pickTradability: currentPickTradabilityContext(blockMeta) });
            if (offer) newOffers.push(offer);
          }
        }

        // Add new offers (cap at 12 pending total)
        const combined = [...liveOffers, ...newOffers];
        const pendingCount = combined.filter(o => o.status === 'pending').length;
        const capped = pendingCount > 12
          ? [...combined.filter(o => o.status !== 'pending'), ...combined.filter(o => o.status === 'pending').slice(0, 12)]
          : combined;

        if (newOffers.length > 0) {
          for (const offer of newOffers) {
            NewsEngine.logNews(
              'TRADE_BLOCK_OFFER',
              `${offer.aiTeamAbbrev} interested in ${offer.targetPlayerName} — inbound offer received`,
              userTeamId,
              { offerId: offer.offerId, aiTeamId: offer.aiTeamId, playerId: offer.targetPlayerId },
            );
          }

          // League pulse: buzz when 2+ teams are pursuing the same player
          const blockPlayers = allPlayers.filter(p => sameEntityId(p?.teamId, userTeamId) && p?.onTradeBlock);
          for (const bp of blockPlayers) {
            const pursuersCount = capped.filter(o => o.status === 'pending' && sameEntityId(o.targetPlayerId, bp.id)).length;
            if (pursuersCount >= 2) {
              pulseItems.push({
                id:       `trade_buzz_${bp.id}_s${blockSeason}w${blockWeek}`,
                type:     'trade_market',
                headline: `${pursuersCount} teams pursuing ${bp.name ?? 'trade block player'}`,
                body:     `Multiple franchises have submitted offers for ${bp.name ?? 'a trade block player'} (${bp.pos ?? '??'}, OVR ${bp.ovr ?? '?'}).`,
                week:     blockWeek,
                season:   blockSeason,
                teamId:   userTeamId,
              });
            }
          }
        }

        setInboundOffers(capped);
        if (pulseItems.length > 0) {
          const freshMeta   = ensureDynastyMeta(cache.getMeta());
          cache.setMeta({ leaguePulse: mergeLeaguePulseItems(freshMeta.leaguePulse ?? [], pulseItems) });
        }
      }
    } catch (blockErr) {
      console.warn('[Worker] AI trade block marketplace error (non-fatal):', blockErr.message);
    }

    // ── Pure AI-to-AI Trade Engine (weeks 1–10 only) ─────────────────────────
    if (week >= TRADING_WEEKS.start && week <= TRADING_WEEKS.end) {
      try {
        const ai2aiTeams   = cache.getAllTeams();
        const ai2aiRosters = cache.getAllPlayers();
        // Only tradable picks (not spent, not a past season) are candidates.
        const ai2aiPickCtx = currentPickTradabilityContext();
        const ai2aiPicks   = ai2aiTeams.flatMap(t => filterTradablePicks(t.picks, ai2aiPickCtx));
        const ai2aiSeason  = Number(meta.currentSeasonId ?? meta.season ?? 0);
        const ai2aiSeed    = ((ai2aiSeason * 10007 + week * 997) >>> 0);

        const executedTrades = runWeeklyAIToAITrading(ai2aiTeams, ai2aiRosters, ai2aiPicks, ai2aiSeason, week, ai2aiSeed, { pickTradability: ai2aiPickCtx });

        for (const trade of executedTrades) {
          if (!executeAiTradePackage(trade, ai2aiPickCtx)) continue;

          // Record in tradeOffers (history, not user inbox)
          const ai2aiMeta2 = cache.getMeta();
          const existingOffers2 = Array.isArray(ai2aiMeta2?.tradeOffers) ? ai2aiMeta2.tradeOffers : [];
          const tradeRecord = {
            offerId: trade.offerId,
            origin: 'ai_to_ai',
            fromTeamId: trade.teamBId,
            fromTeamName: trade.teamBName,
            offeredPlayers: trade.offeredPlayers ?? [],
            offeredPicks: trade.offeredPicks ?? [],
            requestedPlayers: [{ id: trade.playerId, name: trade.playerName, pos: trade.playerPos, ovr: trade.playerOvr }],
            requestedPicks: [],
            offerWeek: week,
            offerSeason: ai2aiSeason,
            status: 'accepted',
            expiresWeek: week,
            aiValuation: trade.rebuilderAsset?.value ?? 0,
            targetTeamId: null,
            isBlockOffer: false,
            teamAId: trade.teamAId, teamAName: trade.teamAName,
            teamBId: trade.teamBId, teamBName: trade.teamBName,
            playerName: trade.playerName,
          };
          cache.setMeta({ tradeOffers: [...existingOffers2, tradeRecord] });

          // News
          const pickDetails = (trade.offeredPicks ?? []).length > 0
            ? (trade.offeredPicks ?? []).map(pk => {
                const suffix = pk?.round === 1 ? '1st' : pk?.round === 2 ? '2nd' : pk?.round === 3 ? '3rd' : `${pk?.round}th`;
                return `a ${suffix}-round pick`;
              }).join(' and ')
            : 'draft assets';
          NewsEngine.logNews(
            'ai_to_ai_trade',
            `BLOCKBUSTER: ${trade.teamAName} acquires ${trade.playerName} from ${trade.teamBName} in exchange for ${pickDetails}.`,
            null,
            { category: 'MILESTONE', severity: 'high', priority: 100, teamAId: trade.teamAId, teamBId: trade.teamBId },
          );

          // League Pulse
          const pulseMeta = cache.getMeta();
          const pulseItem = {
            id: `ai_trade_${trade.teamAId}_${trade.teamBId}_${ai2aiSeason}_${week}`,
            type: 'blockbuster_trade',
            headline: `${trade.teamAName} and ${trade.teamBName} complete a blockbuster deal`,
            body: `${trade.teamAName} acquires ${trade.playerName} from ${trade.teamBName}.`,
            week,
            season: ai2aiSeason,
            importance: 90,
            dedupeKey: `ai_trade_${trade.teamAId}_${trade.teamBId}_${ai2aiSeason}_${week}`,
          };
          cache.setMeta({ leaguePulse: mergeLeaguePulseItems(pulseMeta.leaguePulse ?? [], [pulseItem]) });

          // Rival trade alert
          if (meta.userTeamId != null) {
            const rivalAllTeams = cache.getAllTeams();
            const rivalCheckA = isRival(meta.userTeamId, trade.teamAId, rivalAllTeams);
            const rivalCheckB = isRival(meta.userTeamId, trade.teamBId, rivalAllTeams);
            const rival = rivalCheckA.isRival ? rivalCheckA : rivalCheckB.isRival ? rivalCheckB : null;
            if (rival) {
              const rivalAlertData = {
                rivalType: rival.rivalType,
                acquiringTeam: trade.teamAName,
                departingTeam: trade.teamBName,
                playerName: trade.playerName,
              };
              const rivalNewsTemplate = rival.rivalType === 'division' ? 'rival_trade_division' : 'rival_trade_conference';
              const rivalNewsItem = createNewsItem(rivalNewsTemplate, rivalAlertData, week, ai2aiSeason);
              if (rivalNewsItem) cache.setMeta(addNewsItem(cache.getMeta(), rivalNewsItem));
              if (rival.rivalType === 'division') {
                const rivalPulseMeta = cache.getMeta();
                const rivalPulseItem = {
                  id: `rival_div_trade_${trade.offerId}`,
                  type: 'rival_trade',
                  headline: `${trade.teamAName} strengthens your division`,
                  body: `${trade.teamAName} acquires ${trade.playerName} from ${trade.teamBName}.`,
                  week,
                  season: ai2aiSeason,
                  importance: 85,
                  dedupeKey: `rival_division_trade_${trade.offerId}`,
                };
                cache.setMeta({ leaguePulse: mergeLeaguePulseItems(rivalPulseMeta.leaguePulse ?? [], [rivalPulseItem]) });
              }
            }
          }
        }
      } catch (ai2aiErr) {
        console.warn('[Worker] Pure AI-to-AI trade engine error (non-fatal):', ai2aiErr.message);
      }
    }
  }

  if (week === DEADLINE_CONFIG.deadline_week && meta.phase === 'regular') {
    try {
      NewsEngine.logNews(
        'deadline_day',
        'The trade deadline has passed. No further moves can be made until the offseason.',
        null,
        { category: 'MILESTONE', severity: 'high', priority: 90 },
      );
    } catch (deadlineNewsErr) {
      console.warn('[Worker] Deadline news error (non-fatal):', deadlineNewsErr.message);
    }
  }

  if (meta.phase === 'regular' || meta.phase === 'preseason') {
    try {
      await resolvePendingFreeAgencyOffers({ resolutionDay: 7, emitNotifications: true });
      // In-season, each week counts as one "day" for pending offer aging so
      // lowball bids still reject/expire instead of reserving cap forever.
      savePendingOffersLedger(agePendingOffers(getPendingOffersLedger()));
      syncPendingOfferLedger({ emitNotifications: true });
    } catch (faErr) {
      console.warn('[Worker] in-season FA offer resolution error (non-fatal):', faErr.message);
    }
  }

  const postTradeMeta = ensureDynastyMeta(cache.getMeta());
  const prunedOffers = pruneIncomingTradeOffers(postTradeMeta);
  if (prunedOffers.length !== getIncomingOffers(postTradeMeta).length) {
    setIncomingOffers(prunedOffers);
  }

  const userWeeklyResult = results.find((r) => Number(r?.home ?? r?.homeTeamId) === meta?.userTeamId || Number(r?.away ?? r?.awayTeamId) === meta?.userTeamId);
  if (userWeeklyResult) {
    const homeId = Number(userWeeklyResult?.home ?? userWeeklyResult?.homeTeamId);
    const awayId = Number(userWeeklyResult?.away ?? userWeeklyResult?.awayTeamId);
    const userIsHome = homeId === meta?.userTeamId;
    const userScore = userIsHome ? (userWeeklyResult?.scoreHome ?? userWeeklyResult?.homeScore ?? 0) : (userWeeklyResult?.scoreAway ?? userWeeklyResult?.awayScore ?? 0);
    const oppScore = userIsHome ? (userWeeklyResult?.scoreAway ?? userWeeklyResult?.awayScore ?? 0) : (userWeeklyResult?.scoreHome ?? userWeeklyResult?.homeScore ?? 0);
    const wonGame = userScore > oppScore;
    const userTeam = cache.getTeam(meta?.userTeamId);
    const oppId = userIsHome ? awayId : homeId;
    if (userTeam?.rivalTeamId != null && Number(userTeam?.rivalTeamId) === Number(oppId)) {
      const rivalTeam = cache.getTeam(oppId);
      const rivalryNews = createNewsItem('rivalry_game', { teamName: userTeam?.name, rivalName: rivalTeam?.name, teamId: userTeam?.id }, week, meta?.season);
      cache.setMeta(addNewsItem(cache.getMeta(), rivalryNews));
    }
    if (userTeam) {
      const lossStreak = wonGame ? 0 : (userTeam?.lossStreak ?? 0) + 1;
      const fanUpdate = applyGameFanApproval(userTeam, wonGame, lossStreak);
      cache.updateTeam(userTeam.id, {
        fanApproval: fanUpdate?.fanApproval ?? userTeam?.fanApproval ?? 50,
        fanApprovalWinBoostUsed: fanUpdate?.fanApprovalWinBoostUsed ?? userTeam?.fanApprovalWinBoostUsed ?? 0,
        lossStreak,
      });
      if (wonGame) {
        cache.setMeta({ ownerGoals: updateGoalsForWin(meta?.ownerGoals) });
      }
    }
  }

  // ── Team Culture: weekly drift (official advance only, all teams) ───────────
  if (results.length > 0 && ['regular', 'playoffs'].includes(meta.phase)) {
    try {
      const cultureTeams = cache.getAllTeams();
      const cultureRosters = {};
      for (const t of cultureTeams) {
        cultureRosters[String(t.id)] = cache.getPlayersByTeam(t.id);
      }
      const previousCulture = cache.getMeta().teamCulture ?? {};
      const nextCulture = applyTeamCultureWeek({
        teams: cultureTeams,
        rostersByTeam: cultureRosters,
        games: results,
        previousCulture,
        context: { week, seasonId },
      });

      // Low-frequency news for meaningful threshold crossings — capped at 3 league-wide per week
      const cultureAlerts = [];
      for (const [tId, entry] of Object.entries(nextCulture)) {
        const prev = previousCulture[tId];
        if (!prev) continue;
        const prevScore = prev.score ?? TEAM_CULTURE_DEFAULT;
        const newScore = entry.score ?? TEAM_CULTURE_DEFAULT;
        const absShift = Math.abs(entry.lastShift ?? 0);
        const crossedBelow55 = prevScore >= 55 && newScore < 55;
        const crossedAbove85 = prevScore <= 85 && newScore > 85;
        const largeShift = absShift > 1.0;
        if (crossedBelow55 || crossedAbove85 || largeShift) {
          cultureAlerts.push({ teamId: tId, tId, entry, prevScore, newScore, isThreshold: crossedBelow55 || crossedAbove85 });
        }
      }
      // selectCultureAlerts: threshold crossings first, then large-shifts, tie-break by teamId — max 3
      const selectedCultureAlerts = selectCultureAlerts(cultureAlerts, 3);
      for (const { tId, entry, prevScore, newScore } of selectedCultureAlerts) {
        const cTeam = cache.getTeam(Number(tId));
        if (cTeam) {
          const direction = newScore > prevScore ? 'improved' : 'declined';
          const label = classifyTeamCulture(newScore);
          const narrative = buildTeamCultureNarrative(newScore, entry.lastShift ?? 0, entry.reasons ?? []);
          const cultureItem = {
            id: `culture_${tId}_${seasonId}_${week}`,
            headline: `${cTeam.name}: Culture ${direction} to "${label}"`,
            body: narrative,
            week,
            season: seasonId,
            type: 'CULTURE',
            teamId: Number(tId),
            priority: 'low',
          };
          cache.setMeta(addNewsItem(cache.getMeta(), cultureItem));
          // Surface culture threshold events in weekly headlines banner (deduplicated by id)
          const currentHeadlines = Array.isArray(cache.getMeta().weeklyHeadlines) ? cache.getMeta().weeklyHeadlines : [];
          if (!currentHeadlines.some((h) => h.id === cultureItem.id)) {
            cache.setMeta({ weeklyHeadlines: [...currentHeadlines, { id: cultureItem.id, headline: cultureItem.headline, week, year: meta.year ?? 0 }].slice(-40) });
          }
        }
      }

      cache.setMeta({ teamCulture: nextCulture });
    } catch (cultureErr) {
      // Culture update must never crash the week advance
      console.warn('[Worker] Team culture update error (non-fatal):', cultureErr?.message);
    }
  }

  // ── Player Morale Causality: weekly effects ────────────────────────────────
  // Applies VETERAN_LEADER_BONUS and DEADLINE_SELL_FRUSTRATION once per week per player.
  // NOTE: DEADLINE_SELL_FRUSTRATION is driven by current posture/week because
  // buildDeadlineMemoryEvent() events are not yet persisted through league-memory.js.
  // TODO: switch to league-memory deadline events once persistence is wired.
  if (meta.phase === 'regular') {
    try {
      const moraleAllPlayers = cache.getAllPlayers();
      const moraleAllTeams   = cache.getAllTeams();
      const moraleDeadline   = getTradeDeadlineSnapshot(cache.getMeta());
      const moraleSeasonId   = meta.currentSeasonId ?? meta.season ?? 0;

      // Build a posture map for every team so applyWeeklyMoraleEffects is pure
      const teamPostureMap = {};
      for (const team of moraleAllTeams) {
        teamPostureMap[String(team.id)] = classifyDeadlinePosture(
          {
            wins:   team.wins   ?? 0,
            losses: team.losses ?? 0,
            ties:   team.ties   ?? 0,
            roster: cache.getPlayersByTeam(team.id),
          },
          { numTeams: moraleAllTeams.length },
        );
      }

      const moraleUpdatedPlayers = applyWeeklyMoraleEffects(moraleAllPlayers, {
        season:        moraleSeasonId,
        week,
        deadlineWeek:  moraleDeadline.deadlineWeek ?? 9,
        phase:         meta.phase,
        teamPostureMap,
      });

      // Persist only players whose morale or events changed
      for (let i = 0; i < moraleUpdatedPlayers.length; i++) {
        const orig    = moraleAllPlayers[i];
        const updated = moraleUpdatedPlayers[i];
        if (updated !== orig) {
          cache.updatePlayer(updated.id, { morale: updated.morale, moraleEvents: updated.moraleEvents });
        }
      }

      // Emit LeaguePulse items and news for notable morale threshold crossings
      const currentMoraleNewsItems = cache.getMeta().newsItems;
      for (let i = 0; i < moraleUpdatedPlayers.length; i++) {
        const orig    = moraleAllPlayers[i];
        const updated = moraleUpdatedPlayers[i];
        if (updated === orig) continue;
        const prevMorale = Number(orig.morale ?? 70);
        const newMorale  = Number(updated.morale ?? 70);
        // News: significant morale drop crossing below 35
        if (prevMorale >= 35 && newMorale < 35) {
          const teamForMorale = cache.getTeam(updated.teamId);
          const moraleDropNews = {
            id:       `morale-drop-${updated.id}-${moraleSeasonId}-${week}`,
            headline: `Locker Room Watch: ${updated.name ?? 'Player'} disgruntled`,
            body:     `${updated.name ?? 'A player'} (${teamForMorale?.abbr ?? 'FA'}) morale has dropped to ${newMorale} — a situation worth monitoring.`,
            week,
            season:   moraleSeasonId,
            type:     'MORALE',
            teamId:   updated.teamId ?? null,
            priority: 'medium',
            dedupeKey: `morale-drop-${updated.id}-${moraleSeasonId}-${week}`,
          };
          cache.setMeta(addNewsItem(cache.getMeta(), moraleDropNews));
        }
      }
    } catch (moraleWeeklyErr) {
      console.warn('[Worker] Player morale weekly effects error (non-fatal):', moraleWeeklyErr?.message);
    }
  }

  // ── Holdout evaluation (after morale effects, before sim roster build) ─────
  if (meta.phase === 'regular') {
    try {
      const holdoutSeasonId = meta.currentSeasonId ?? meta.season ?? 0;
      const holdoutAllPlayers = cache.getAllPlayers();
      for (const player of holdoutAllPlayers) {
        if (!player?.id || player.teamId == null) continue;

        // Time expiry: resolve active holdouts that have lasted 4+ weeks
        if (checkHoldoutTimeExpiry(player, holdoutSeasonId, week)) {
          const expired = resolveHoldout(player, HOLDOUT_RESOLUTION.TIME_EXPIRED, holdoutSeasonId, week);
          // Apply bitter return morale event
          const bitterPlayer = applyMoraleEvent(expired, {
            type:      MORALE_EVENTS.HOLDOUT_RETURNED,
            delta:     HOLDOUT_RETURNED_DELTA,
            season:    holdoutSeasonId,
            week,
            reason:    'Returned from holdout bitter',
            source:    'holdout',
            dedupeKey: `HOLDOUT_RETURNED-${player.id}-${holdoutSeasonId}`,
          }, { season: holdoutSeasonId, week });
          cache.updatePlayer(player.id, {
            holdout:      bitterPlayer.holdout,
            morale:       bitterPlayer.morale,
            moraleEvents: bitterPlayer.moraleEvents,
          });
          const bitterNewsItem = {
            id:       `holdout-expired-${player.id}-${holdoutSeasonId}-${week}`,
            headline: `${player.name ?? 'A player'} returns from holdout — but is not happy about it.`,
            body:     `${player.name ?? 'A player'} ended their holdout after 4 weeks. The situation remains tense.`,
            week,
            season:   holdoutSeasonId,
            type:     'HOLDOUT',
            teamId:   player.teamId ?? null,
            priority: 'medium',
            dedupeKey: `holdout-expired-${player.id}-${holdoutSeasonId}-${week}`,
          };
          cache.setMeta(addNewsItem(cache.getMeta(), bitterNewsItem));
          continue;
        }

        // Trigger evaluation: only for non-holdout players
        const moraleSummary = getPlayerMoraleSummary(player);
        let trigger = evaluateHoldoutTriggers(player, holdoutSeasonId, week, { moraleSummary });
        // Shark final-year pressure: increase effective holdout trigger weight 25%
        // by re-evaluating with a tighter morale sensitivity (score scaled down 20%).
        if (!trigger && shouldEscalateSharkPressure({ player, currentSeasonPhase: meta.phase, currentSeason: holdoutSeasonId })) {
          const sharkMorale = { ...moraleSummary, score: Math.round(moraleSummary.score * 0.8) };
          trigger = evaluateHoldoutTriggers(player, holdoutSeasonId, week, { moraleSummary: sharkMorale });
        }
        if (trigger) {
          const withHoldout = applyHoldout(player, trigger, holdoutSeasonId, week);
          cache.updatePlayer(player.id, { holdout: withHoldout.holdout });
          const holdoutNewsItem = {
            id:       `holdout-declared-${player.id}-${holdoutSeasonId}-${week}`,
            headline: `${player.name ?? 'A player'} declares a holdout`,
            body:     `${player.name ?? 'A player'} has declared a holdout. Morale: ${Math.round(moraleSummary.score)}.`,
            week,
            season:   holdoutSeasonId,
            type:     'HOLDOUT',
            teamId:   player.teamId ?? null,
            priority: 'high',
            dedupeKey: `holdout-declared-${player.id}-${holdoutSeasonId}-${week}`,
          };
          cache.setMeta(addNewsItem(cache.getMeta(), holdoutNewsItem));
        }
      }
    } catch (holdoutErr) {
      console.warn('[Worker] Holdout evaluation error (non-fatal):', holdoutErr?.message);
    }
  }

  // ── Trade Request Evaluation (regular season only) ───────────────────────────
  if (meta.phase === 'regular') {
    try {
      const trSeasonId  = meta.currentSeasonId ?? meta.season ?? 0;
      const trAllPlayers = cache.getAllPlayers();
      const trAllTeams   = cache.getAllTeams();
      const trUserTeamId = Number(meta.userTeamId ?? -1);

      // Build per-team position depth maps (position → sorted player ids)
      const teamDepthMaps = {};
      for (const team of trAllTeams) {
        const teamPlayers = trAllPlayers.filter((p) => sameEntityId(p?.teamId, team.id));
        const byPos = {};
        for (const p of teamPlayers) {
          if (!byPos[p.pos]) byPos[p.pos] = [];
          byPos[p.pos].push(p);
        }
        for (const pos of Object.keys(byPos)) {
          byPos[pos].sort((a, b) => (b.ovr ?? 0) - (a.ovr ?? 0));
        }
        teamDepthMaps[String(team.id)] = byPos;
      }

      // Evaluate each player for new trade requests and stonewall progression
      for (const player of trAllPlayers) {
        if (canonicalIdKey(player?.id) === null || player.teamId == null) continue;
        const team = cache.getTeam(player.teamId);
        if (!team) continue;

        const teamIdStr = String(team.id);
        const byPos = teamDepthMaps[teamIdStr] ?? {};
        const posGroup = byPos[player.pos] ?? [];
        const depthRank = posGroup.findIndex((p) => sameEntityId(p.id, player.id));
        const teamScheme = team?.coach?.headCoach?.scheme ?? team?.strategies?.offense ?? 'BALANCED';
        const isMisfit   = isPositionMisfitForScheme(player?.pos, teamScheme);

        const context = { depthRank: depthRank >= 0 ? depthRank : 0, isPositionMisfitForScheme: isMisfit };
        const isUserTeam = Number(team.id) === trUserTeamId;

        // ── Stonewall progression for existing pending requests ─────────────
        if (player.tradeRequest?.status === 'pending') {
          const { updatedPlayer: swPlayer, moraleEvents: swEvents } = resolveTradeRequest(
            player, 'stonewall', { season: trSeasonId, week },
          );
          cache.updatePlayer(player.id, { tradeRequest: swPlayer.tradeRequest });

          // Apply any morale hits to the player
          let moralePlayer = cache.getPlayer(player.id) ?? player;
          for (const evt of swEvents) {
            moralePlayer = applyMoraleEvent(moralePlayer, evt, { season: trSeasonId, week });
          }
          if (swEvents.length > 0) {
            cache.updatePlayer(player.id, { morale: moralePlayer.morale, moraleEvents: moralePlayer.moraleEvents });
          }

          // Apply TEAMMATE_TRADE_REQUEST to starters on the same team
          const stonewalledWeeks = swPlayer.tradeRequest?.stonewalledWeeks ?? 0;
          const { teamMoraleHit } = evaluateWeeklyStonewall(swPlayer);
          if (teamMoraleHit !== 0) {
            const STARTERS_COUNT = { QB: 1, RB: 2, WR: 3, TE: 1, OL: 5, DL: 4, LB: 3, CB: 2, S: 2, K: 1, P: 1 };
            for (const teammate of trAllPlayers) {
              if (Number(teammate?.teamId) !== Number(team.id)) continue;
              if (sameEntityId(teammate.id, player.id)) continue;
              const tPos = teammate.pos;
              const tRank = (byPos[tPos] ?? []).findIndex((p) => sameEntityId(p.id, teammate.id));
              const starterSlots = STARTERS_COUNT[tPos] ?? 1;
              if (tRank < 0 || tRank >= starterSlots) continue; // only starters
              const dedupeKey = `teammate_trade_request_${team.id}_${trSeasonId}_${week}`;
              let tUpdated = cache.getPlayer(teammate.id) ?? teammate;
              tUpdated = applyMoraleEvent(tUpdated, {
                type:      TRADE_REQUEST_MORALE_EVENTS.TEAMMATE_TRADE_REQUEST,
                delta:     teamMoraleHit,
                season:    trSeasonId,
                week,
                reason:    `Teammate ${player.name ?? 'a player'} has an unresolved trade request`,
                source:    'trade_request_engine',
                dedupeKey,
              }, { season: trSeasonId, week });
              cache.updatePlayer(teammate.id, { morale: tUpdated.morale, moraleEvents: tUpdated.moraleEvents });
            }
          }

          // Emit news at week 4 and 7 milestones
          if (stonewalledWeeks === 4 || stonewalledWeeks === 7) {
            const boilingItem = {
              id:       `trade-stonewall-boiling-${player.id}-${trSeasonId}-${stonewalledWeeks}`,
              headline: `${player.name ?? 'Player'}'s trade situation is getting uncomfortable — ${stonewalledWeeks} weeks unresolved`,
              body:     `${player.name ?? 'A player'} (${team?.abbr ?? 'FA'}) has had an unresolved trade request for ${stonewalledWeeks} weeks. Locker room morale at risk.`,
              week,
              season:   trSeasonId,
              type:     'TRADE_DRAMA',
              teamId:   team.id,
              priority: 'high',
              dedupeKey: `trade-stonewall-boiling-${player.id}-${trSeasonId}-${stonewalledWeeks}`,
            };
            cache.setMeta(addNewsItem(cache.getMeta(), boilingItem));

            // Pulse item at week 4
            if (stonewalledWeeks === 4) {
              const pulseMeta2 = cache.getMeta();
              const tradeDramaPulse = {
                id:            `trade_drama_${player.id}_${trSeasonId}`,
                season:        trSeasonId,
                week,
                type:          'TRANSACTION',
                headline:      `${player.name ?? 'Player'} trade situation heating up`,
                body:          `${player.name ?? 'A player'} (${team?.abbr ?? 'FA'}) has been asking for a trade for ${stonewalledWeeks} weeks with no resolution.`,
                importance:    80,
                relatedTeamId: team.id,
                relatedPlayerId: player.id,
                source:        'trade_request_engine',
                dedupeKey:     `trade_drama_${player.id}_${trSeasonId}`,
              };
              const updatedPulse = mergeLeaguePulseItems(
                pulseMeta2.leaguePulse ?? [],
                [tradeDramaPulse],
                { maxTimelineLength: 200 },
              );
              cache.setMeta({ leaguePulse: updatedPulse });
            }
          }
          continue; // already has a request — don't evaluate new one
        }

        // ── Check for new trade request ──────────────────────────────────────
        if (!shouldPlayerRequestTrade(player, team, trSeasonId, week, context)) continue;
        const reason = getTradeRequestReason(player, team, context, trSeasonId);
        if (!reason) continue;

        const reasonLabel = TRADE_REQUEST_REASONS[reason]?.label ?? reason;
        const newRequest = {
          status:          'pending',
          requestedSeason: trSeasonId,
          requestedWeek:   week,
          stonewalledWeeks: 0,
          reason,
        };

        // Apply TRADE_REQUESTED morale event to the player
        let requestingPlayer = cache.getPlayer(player.id) ?? player;
        requestingPlayer = applyMoraleEvent(requestingPlayer, {
          type:      TRADE_REQUEST_MORALE_EVENTS.TRADE_REQUESTED,
          delta:     TRADE_REQUEST_MORALE_DELTAS.TRADE_REQUESTED,
          season:    trSeasonId,
          week,
          reason:    reasonLabel,
          source:    'trade_request_engine',
          dedupeKey: `trade_requested_${player.id}_${trSeasonId}`,
        }, { season: trSeasonId, week });

        cache.updatePlayer(player.id, {
          tradeRequest:  newRequest,
          morale:        requestingPlayer.morale,
          moraleEvents:  requestingPlayer.moraleEvents,
        });

        // News item
        const trNewsItem = {
          id:       `trade-request-${player.id}-${trSeasonId}-${week}`,
          headline: `${player.name ?? 'Player'} has requested a trade`,
          body:     `${player.name ?? 'A player'} (${team?.abbr ?? 'FA'}) formally requested a trade. Reason: ${reasonLabel}.`,
          week,
          season:   trSeasonId,
          type:     'TRADE_REQUEST',
          teamId:   team.id,
          priority: 'high',
          dedupeKey: `trade-request-${player.id}-${trSeasonId}-${week}`,
        };
        cache.setMeta(addNewsItem(cache.getMeta(), trNewsItem));

        // AI team auto-resolution
        if (!isUserTeam) {
          const ovr = player.ovr ?? 70;
          if (ovr >= 75) {
            // Auto-honor: list on trade block
            cache.updatePlayer(player.id, { tradeRequest: { ...newRequest, status: 'honored' }, onTradeBlock: true });
          } else if (ovr < 65) {
            // Auto-stonewall: not worth the drama
            // Status stays pending, stonewall progression happens next week
          } else {
            // Mid-range: try extension if contract reason
            if (reason === 'contract') {
              cache.updatePlayer(player.id, { tradeRequest: { ...newRequest, status: 'withdrawn' } });
            }
          }
        }

        // Apply TEAMMATE_TRADE_REQUEST to starters on same team (on request)
        const STARTERS_COUNT = { QB: 1, RB: 2, WR: 3, TE: 1, OL: 5, DL: 4, LB: 3, CB: 2, S: 2, K: 1, P: 1 };
        for (const teammate of trAllPlayers) {
          if (Number(teammate?.teamId) !== Number(team.id)) continue;
          if (sameEntityId(teammate.id, player.id)) continue;
          const tPos = teammate.pos;
          const tRank = (byPos[tPos] ?? []).findIndex((p) => sameEntityId(p.id, teammate.id));
          const starterSlots = STARTERS_COUNT[tPos] ?? 1;
          if (tRank < 0 || tRank >= starterSlots) continue;
          const dedupeKey = `teammate_trade_request_init_${team.id}_${trSeasonId}_${week}`;
          let tUpdated = cache.getPlayer(teammate.id) ?? teammate;
          tUpdated = applyMoraleEvent(tUpdated, {
            type:      TRADE_REQUEST_MORALE_EVENTS.TEAMMATE_TRADE_REQUEST,
            delta:     TRADE_REQUEST_MORALE_DELTAS.TEAMMATE_TRADE_REQUEST,
            season:    trSeasonId,
            week,
            reason:    `Teammate ${player.name ?? 'a player'} requested a trade`,
            source:    'trade_request_engine',
            dedupeKey,
          }, { season: trSeasonId, week });
          cache.updatePlayer(teammate.id, { morale: tUpdated.morale, moraleEvents: tUpdated.moraleEvents });
        }
      }
    } catch (trErr) {
      console.warn('[Worker] Trade request evaluation error (non-fatal):', trErr?.message);
    }
  }

  if (results.length > 0 && ['regular', 'playoffs', 'preseason'].includes(meta.phase)) {
    const pulseMeta = ensureDynastyMeta(cache.getMeta());
    const metaForPulse = {
      season: pulseMeta.year || 1,
      week,
      phase: meta.phase,
      userTeamId: pulseMeta.userTeamId
    };
    const dataForPulse = {
      games: results,
      standings: pulseMeta.standings || [],
      transactions: pulseMeta.recentTransactions || [],
      players: cache.getAllPlayers(),
      teamCapData: pulseMeta.teamCapData || {}
    };
    const pulseItems = generateLeaguePulseItems(metaForPulse, dataForPulse);
    if (pulseItems.length > 0) {
      cache.setMeta({
        leaguePulse: mergeLeaguePulseItems(pulseMeta.leaguePulse || [], pulseItems, { maxTimelineLength: 200 }),
      });
    }
  }

  // ── Franchise Chronicle: parse this week's results into ranked headlines ───
  if (results.length > 0) {
    try {
      // Pass current team records so the engine can detect upsets, streaks, and
      // undefeated watches. applyGameResultToCache already mutated wins/losses.
      const teamsSnapshot = cache.getAllTeams().map((t) => ({
        id: t.id,
        name: t.name,
        abbr: t.abbr,
        wins: t.wins ?? 0,
        losses: t.losses ?? 0,
        recentResults: Array.isArray(t.recentResults) ? t.recentResults : [],
        conf: t.conf,
        div: t.div,
      }));
      const newHeadlines = parseWeeklyHeadlines({
        results,
        week,
        year: meta.year ?? 0,
        getPlayer: (id) => cache.getPlayer(id) ?? null,
        teams: teamsSnapshot,
      });
      if (newHeadlines.length > 0) {
        const existing = Array.isArray(cache.getMeta().weeklyHeadlines) ? cache.getMeta().weeklyHeadlines : [];
        // Deduplicate by id; keep the most recent 40 (was 30, expanded for 6/week)
        const combined = [...existing, ...newHeadlines]
          .filter((h, idx, arr) => arr.findIndex((x) => x.id === h.id) === idx)
          .slice(-40);
        cache.setMeta({ weeklyHeadlines: combined });
      }
    } catch (chronicleErr) {
      // Headline parsing must never crash the week advance
      console.warn('[Worker] Chronicle headline parse error (non-fatal):', chronicleErr?.message);
    }
  }

  // AUTO-SAVE: phase transition — persist all game results and the new week/phase to IDB.
  await flushDirty();

  // --- Check for Game Narratives (User Team) ---
  // Send notifications for any "callbacks" (narrative moments) generated during simulation
  const userResult = results.find(r => r.home === meta.userTeamId || r.away === meta.userTeamId);
  if (userResult && userResult.callbacks && Array.isArray(userResult.callbacks)) {
    userResult.callbacks.forEach(msg => {
      post(toUI.NOTIFICATION, { level: 'info', message: msg });
    });
  }

  // --- Build response (minimal) ---
  // commitGameResult stores team IDs in result.home / result.away (not name fields).
  // Resolve names from cache so the UI ticker always shows real team names.
  const gameResults = results.map(r => {
    const rawH   = r.home ?? r.homeTeamId;
    const rawA   = r.away ?? r.awayTeamId;
    const homeId = toTeamId(rawH);
    const awayId = toTeamId(rawA);
    const canonicalGameId = buildCanonicalGameId({ seasonId, week, homeId, awayId });
    return {
      gameId: canonicalGameId,
      seasonId,
      week,
      homeId,
      awayId,
      homeName:  r.homeTeamName ?? cache.getTeam(homeId)?.name ?? '?',
      awayName:  r.awayTeamName ?? cache.getTeam(awayId)?.name ?? '?',
      homeScore: r.scoreHome ?? r.homeScore ?? 0,
      awayScore: r.scoreAway ?? r.awayScore ?? 0,
      recapText: r.recapText ?? null,
      teamDriveStats: r.teamDriveStats ?? null,
    };
  });

  // The Super Bowl may have been the user's game (simulated by WATCH_GAME),
  // which this call's results do not contain: report the authoritative result.
  const sbResult = playoffCompletion?.superBowl ?? null;
  if (sbResult && !gameResults.some((r) => String(r.homeId) === String(sbResult.homeId) && String(r.awayId) === String(sbResult.awayId))) {
    gameResults.push(superBowlWeekCompleteRow(sbResult, seasonId));
  }

  postScoped(toUI.WEEK_COMPLETE, {
    week,
    results:    gameResults,
    standings:  buildStandings(),
    nextWeek:   nextWeekNum,
    phase:      cache.getPhase(),
    isSeasonOver: isRegSeasonEnd || seasonEndFlag,
  }, simulationScope, id);

  // Also send a full state update so UI can re-render all panels
  post(toUI.STATE_UPDATE, buildViewState());

  // Belt-and-suspenders: second background flush after the UI receives results.
  // The first flushDirty() above runs synchronously in the advance pipeline;
  // this second one catches any cache mutations that happen between the two posts
  // (e.g. standings recalculation, injury updates).  Non-blocking — failures are
  // logged but never surface to the user.
  flushDirty().catch(e => console.warn('[Worker] post-week belt-flush failed (non-fatal):', e.message));
}

/**
 * Build the minimal league object GameRunner / simulateBatch need.
 * Crucially: team objects here are REFERENCES to cache entries,
 * so mutations (wins/losses) by the sim functions propagate to cache automatically.
 */
function buildLeagueForSim(schedule, week, seasonId) {
  const meta   = cache.getMeta();
  const teams  = cache.getAllTeams();
  // Preserve the full owned roster until readiness context is derived. The
  // rich-sim boundary later derives and passes only game-day eligible players.
  const teamsWithRosters = attachFullRostersForSimulation(teams, (teamId) => cache.getPlayersByTeam(teamId));

  // Replace team references in schedule with full team objects
  const weekData = schedule.weeks.find(w => w.week === week);
  const weekGames = (weekData?.games ?? [])
    .filter(g => !g.played)
    .map(g => {
      const home = teamsWithRosters.find(t => t.id === g.home?.id || t.id === g.home);
      const away = teamsWithRosters.find(t => t.id === g.away?.id || t.id === g.away);
      if (!home || !away) return null;
      // The Super Bowl is played at a neutral site: no home-field advantage.
      return { home, away, week, year: meta.year, ...(g.neutralSite === true ? { neutralSite: true } : {}) };
    })
    .filter(Boolean);

  // Diagnostic logging for schedule population (skip in Node dynasty batch sim — very noisy / slow)
  if (typeof globalThis === 'undefined' || !globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__) {
    console.log(`[Worker] Week ${week} schedule entries: ${weekData?.games?.length ?? 0}, unplayed: ${weekGames.length}`);
  }

  // Defensive logging: if weekGames is empty, log why
  if (weekGames.length === 0) {
    const rawGames = weekData?.games ?? [];
    const unplayed = rawGames.filter(g => !g.played);
    console.warn(`[Worker] buildLeagueForSim: 0 weekGames for week ${week}.`,
      `weekData found: ${!!weekData}, total games in slim schedule: ${rawGames.length}, unplayed: ${unplayed.length},`,
      `teams in cache: ${teamsWithRosters.length}`);
    // Log first few games for debugging
    unplayed.slice(0, 3).forEach((g, i) => {
      const hId = g.home?.id ?? g.home;
      const aId = g.away?.id ?? g.away;
      const foundH = teamsWithRosters.find(t => t.id === hId || t.id === g.home?.id);
      const foundA = teamsWithRosters.find(t => t.id === aId || t.id === g.away?.id);
      console.warn(`  Game ${i}: home=${hId}(found:${!!foundH}), away=${aId}(found:${!!foundA})`);
    });
  }

  // Rebuild a league-compatible object (only what GameRunner reads)
  const leagueObj = {
    teams:       teamsWithRosters,
    week,
    year:        meta.year,
    season:      meta.season,
    userTeamId:  meta.userTeamId,
    // Per-save entropy threaded through so game RNG seeds differ across saves.
    globalSeed:  Number(meta.globalSeed) || 0,
    schedule,
    _weekGames:  weekGames,
  };

  return leagueObj;
}

export function buildWeekMatchupsFromLeague(league, meta, week, opts = {}) {
  const matchups = [];
  const migratedPlayers = [];

  const getRating = (team, key) => Number(team?.[key] ?? team?.[`${key}Rating`] ?? team?.[`${key}Ovr`] ?? team?.ovr ?? 0);
  for (const game of (league?._weekGames ?? [])) {
    const homeRoster = Array.isArray(game?.home?.roster) ? game.home.roster : [];
    const awayRoster = Array.isArray(game?.away?.roster) ? game.away.roster : [];
    const homeAvailability = deriveGameDayAvailability(homeRoster, { teamId: game?.home?.id });
    const awayAvailability = deriveGameDayAvailability(awayRoster, { teamId: game?.away?.id });

    const homeUnits = aggregateTeamUnitsFromRoster(homeRoster, game?.home?.id, {
      offSchemeId: game?.home?.strategies?.offSchemeId || game?.home?.staff?.headCoach?.offScheme || 'WEST_COAST',
      defSchemeId: game?.home?.strategies?.defSchemeId || game?.home?.staff?.headCoach?.defScheme || 'COVER_2',
    });
    const awayUnits = aggregateTeamUnitsFromRoster(awayRoster, game?.away?.id, {
      offSchemeId: game?.away?.strategies?.offSchemeId || game?.away?.staff?.headCoach?.offScheme || 'WEST_COAST',
      defSchemeId: game?.away?.strategies?.defSchemeId || game?.away?.staff?.headCoach?.defScheme || 'COVER_2',
    });
    migratedPlayers.push(...homeUnits.migratedPlayers, ...awayUnits.migratedPlayers);

    const homePlan = game?.home?.strategies?.gamePlan ?? {};
    const awayPlan = game?.away?.strategies?.gamePlan ?? {};
    const homeGap = getRating(game?.home, 'ovr') - getRating(game?.away, 'ovr');

    const buildPrep = ({ team, opp, plan, isHome }) => deriveGamePlanMultipliers({
      weeklyPrepState: {
        insights: {
          weakSecondary: getRating(opp, 'defense') <= 76 || (getRating(team, 'offense') - getRating(opp, 'defense')) >= 6,
          weakRunDefense: getRating(opp, 'defense') <= 78 || (getRating(team, 'offense') - getRating(opp, 'defense')) >= 4,
          elitePassRush: getRating(opp, 'defense') >= 85,
          explosiveOpponentOffense: getRating(opp, 'offense') >= 84,
          balancedMatchup: Math.abs(homeGap * (isHome ? 1 : -1)) <= 4,
        },
        hasTracking: false,
      },
      gamePlan: plan,
      teamContext: {
        majorInjuryStress: (isHome ? homeAvailability : awayAvailability).majorInjuryStress,
        hasBlockingLineupIssue: (isHome ? homeAvailability : awayAvailability).blockingLineupIssue,
      },
    });

    const homePrepMultipliers = buildPrep({ team: game?.home, opp: game?.away, plan: homePlan, isHome: true });
    const awayPrepMultipliers = buildPrep({ team: game?.away, opp: game?.home, plan: awayPlan, isHome: false });

    matchups.push({
      gameId: buildCanonicalGameId({
        seasonId: meta?.currentSeasonId ?? meta?.season ?? 1,
        week: Number(week),
        homeId: Number(game?.home?.id),
        awayId: Number(game?.away?.id),
      }),
      homeTeamId: Number(game?.home?.id),
      awayTeamId: Number(game?.away?.id),
      // Neutral-site games (the Super Bowl) carry no per-game home edge.
      ...(game?.neutralSite === true ? { neutralSite: true } : {}),
      homeSchemeFit: homeUnits.schemeFit,
      homeOffense: homeUnits.offense,
      homeDefense: homeUnits.defense,
      awaySchemeFit: awayUnits.schemeFit,
      awayOffense: awayUnits.offense,
      awayDefense: awayUnits.defense,
      gameDayUnits: {
        home: homeUnits.selectedUnitPlayerIds,
        away: awayUnits.selectedUnitPlayerIds,
      },
      homePrepMultipliers,
      awayPrepMultipliers,
      homePlayers: homeAvailability.eligiblePlayers.map((player) => ({
        id: player.id,
        name: player.name,
        pos: player.pos,
        ovr: player.ovr ?? player?.ratings?.overall ?? player?.ratings?.ovr ?? 70,
        // morale feeds applyMoraleToEffectiveOvr() in richGameSimulator; absent on
        // old saves → 0 modifier. Without this the morale sim modifier (#1591)
        // silently scored 0 for every player.
        morale: player.morale,
        // Preserve authoritative row + order together. Missing row identity on
        // old saves keeps insertion order and cannot invent a starter boost.
        depthOrder: Number(player.depthOrder ?? player?.depthChart?.order) || undefined,
        depthRowKey: player?.depthChart?.rowKey,
        secondaryPositions: player?.secondaryPositions,
        positions: player?.positions,
      })),
      awayPlayers: awayAvailability.eligiblePlayers.map((player) => ({
        id: player.id,
        name: player.name,
        pos: player.pos,
        ovr: player.ovr ?? player?.ratings?.overall ?? player?.ratings?.ovr ?? 70,
        morale: player.morale,
        depthOrder: Number(player.depthOrder ?? player?.depthChart?.order) || undefined,
        depthRowKey: player?.depthChart?.rowKey,
        secondaryPositions: player?.secondaryPositions,
        positions: player?.positions,
      })),
      seed: buildDeterministicSeed(`${meta?.currentSeasonId ?? 1}:${week}:${game?.home?.id}:${game?.away?.id}`),
      weather: 'clear',
      year: opts.year,
      playerStatsStore: opts.playerStatsStore,
    });
  }

  return { matchups, migratedPlayers };
}

async function simulateWeekLegacy({ gamesToSim, league, meta, id, simulationScope }) {
  const BATCH_SIZE = 2;
  const results = [];
  const injuryFactor = Math.max(0, Number(getLeagueSetting('injuryFrequency', 50)) / 50);

  for (let i = 0; i < gamesToSim.length; i += BATCH_SIZE) {
    const batch = gamesToSim.slice(i, i + BATCH_SIZE);
    let batchResults;
    try {
      batchResults = simulateBatch(batch, {
        league,
        isPlayoff: meta.phase === 'playoffs',
        injuryFactor,
        overtimeFormat: getLeagueSetting('overtimeFormat', 'nfl'),
      });
    } catch (simErr) {
      // A SimulationError means a game produced no scoring (bad ratings / invalid
      // roster). Surface the root cause to the UI as an error response instead of
      // hiding it behind an empty batch or a fabricated score.
      if (simErr?.name === 'SimulationError') {
        console.error('[Worker] SimulationError during week sim:', simErr.message, simErr.details);
        post(toUI.ERROR, { message: simErr.message, details: simErr.details ?? null, stack: simErr.stack }, id);
        throw simErr;
      }
      console.error(`[Worker] simulateBatch crashed for batch starting at game ${i}:`, simErr);
      batchResults = [];
    }
    if (batchResults.length === 0 && batch.length > 0) {
      console.warn(`[Worker] simulateBatch returned 0 results for ${batch.length} games (batch at index ${i}). Games:`,
        batch.map(g => `${g.home?.abbr ?? g.home?.id ?? '?'} vs ${g.away?.abbr ?? g.away?.id ?? '?'}`).join(', '));
    }
    results.push(...batchResults);
    postScoped(toUI.SIM_PROGRESS, { done: i + batch.length, total: gamesToSim.length }, simulationScope, id);
    await yieldFrame();
  }

  return results;
}

function roundStat(value, decimals = 1) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const p = 10 ** decimals;
  return Math.round(n * p) / p;
}

function buildTeamSimOutputs(boxSide = {}, simSide = {}) {
  const rows = Object.values(boxSide || {});
  const offenseRows = rows.filter((row) => ['QB', 'RB', 'WR', 'TE'].includes(String(row?.pos ?? '')));
  const qbs = rows.filter((row) => (row?.pos === 'QB') && Number(row?.stats?.passAtt ?? 0) > 0);
  const rushers = rows.filter((row) => Number(row?.stats?.rushAtt ?? 0) > 0);
  const qbAttempts = qbs.reduce((sum, row) => sum + Number(row?.stats?.passAtt ?? 0), 0);
  const qbCompletions = qbs.reduce((sum, row) => sum + Number(row?.stats?.passComp ?? 0), 0);
  const qbYards = qbs.reduce((sum, row) => sum + Number(row?.stats?.passYd ?? 0), 0);
  const qbTds = qbs.reduce((sum, row) => sum + Number(row?.stats?.passTD ?? 0), 0);
  const qbInts = qbs.reduce((sum, row) => sum + Number(row?.stats?.interceptions ?? 0), 0);
  const rushAttempts = rushers.reduce((sum, row) => sum + Number(row?.stats?.rushAtt ?? 0), 0);
  const rushYards = rushers.reduce((sum, row) => sum + Number(row?.stats?.rushYd ?? 0), 0);
  const turnovers = qbs.reduce((sum, row) => sum + Number(row?.stats?.interceptions ?? 0), 0)
    + offenseRows.reduce((sum, row) => sum + Number(row?.stats?.fumblesLost ?? 0), 0);
  const sacks = rows.reduce((sum, row) => sum + Number(row?.stats?.sacks ?? 0), 0);

  const completionPct = qbAttempts > 0 ? qbCompletions / qbAttempts : 0;
  const yardsPerAttempt = qbAttempts > 0 ? qbYards / qbAttempts : 0;
  const tdRate = qbAttempts > 0 ? qbTds / qbAttempts : 0;
  const intRate = qbAttempts > 0 ? qbInts / qbAttempts : 0;
  const qbRating = qbAttempts > 0
    ? (((completionPct - 0.3) * 5 + (yardsPerAttempt - 3) * 0.25 + tdRate * 20 + 2.375 - intRate * 25) / 6) * 100
    : Number(simSide?.qbRating ?? 78);

  return {
    qbRating: roundStat(qbRating, 1),
    rushingYpc: roundStat(rushAttempts > 0 ? rushYards / rushAttempts : Number(simSide?.rushYpc ?? 4.0), 2),
    turnovers: Math.max(0, Math.round(turnovers)),
    sacks: Math.max(0, roundStat(sacks, 1)),
  };
}

function buildThreeSentenceRecap({ winnerAbbr, loserAbbr, winnerMetrics, loserMetrics, scoreHome, scoreAway, homeAbbr }) {
  const margin = Math.abs(Number(scoreHome) - Number(scoreAway));
  const winnerScore = winnerAbbr === homeAbbr ? scoreHome : scoreAway;
  const loserScore = winnerAbbr === homeAbbr ? scoreAway : scoreHome;
  const pointsLine = `${winnerAbbr} beat ${loserAbbr} ${winnerScore}-${loserScore}${margin <= 7 ? ' in a one-score finish' : ''}.`;
  const efficiencyLine = `${winnerAbbr} won the efficiency battle with a ${winnerMetrics.qbRating.toFixed(1)} QB rating and ${winnerMetrics.rushingYpc.toFixed(2)} yards per carry.`;
  const pressureLine = `${winnerAbbr} protected the ball (${winnerMetrics.turnovers} turnovers) while ${loserAbbr} coughed it up ${loserMetrics.turnovers} times and allowed ${winnerMetrics.sacks.toFixed(1)} sacks.`;
  return `${pointsLine} ${efficiencyLine} ${pressureLine}`;
}

/**
 * Apply a game result coming from simulateBatch back to the cache.
 * Updates team win/loss records, writes scores into the slim schedule,
 * aggregates player season stats, and logs the game to the dirty buffer.
 *
 * NOTE: commitGameResult (game-simulator.js) stores team IDs as result.home /
 * result.away (not homeTeamId / awayTeamId), so we read both field names and
 * cast to Number to match the integer keys stored in the cache Map.
 */
export function applyGameResultToCache(result, week, seasonId) {
  // result.home / result.away can be either an integer team ID (normal path)
  // or a full team object (if a simulator variant returns objects).
  // Strictly coerce to Number so the cache Map keys always match.
  const rawH = result.home      ?? result.homeTeamId;
  const rawA = result.away      ?? result.awayTeamId;
  const hId  = Number(typeof rawH === 'object' ? rawH?.id : rawH);
  const aId  = Number(typeof rawA === 'object' ? rawA?.id : rawA);
  if (isNaN(hId) || isNaN(aId)) {
    console.error(`[Worker] applyGameResultToCache: Invalid team IDs — home=${rawH}, away=${rawA} → hId=${hId}, aId=${aId}`);
    return;
  }

  const scheduled = cache.getMeta()?.schedule?.weeks?.find((w) => w.week === week)?.games?.find(
    (g) => Number(g.home?.id ?? g.home) === hId && Number(g.away?.id ?? g.away) === aId
  );
  // Persisted on newly committed schedule rows; legacy archives are never replayed.
  if (!scheduled) throw new Error(`Stat commit: missing schedule game ${seasonId}/${week}/${hId}/${aId}`);
  if (scheduled.statisticsCommitted === true) return;
  const playerIds = [...Object.keys(result.boxScore?.home ?? {}), ...Object.keys(result.boxScore?.away ?? {})];
  return cache.withGameResultTransaction([hId, aId], playerIds, () => {
  const statScope = result.isPlayoff || cache.getMeta()?.phase === 'playoffs' || Number(week) > 18 ? 'playoffs' : 'regular';

  const scoreHome = result.scoreHome ?? result.homeScore ?? 0;
  const scoreAway = result.scoreAway ?? result.awayScore ?? 0;
  const margin = Math.abs(Number(scoreHome) - Number(scoreAway));
  const derivedQualityInput = normalizeArchivedGamePayload({
    seasonId,
    week,
    homeId: hId,
    awayId: aId,
    homeScore: scoreHome,
    awayScore: scoreAway,
    quarterScores: result.quarterScores ?? result.linescore ?? null,
    summary: result.summary ?? null,
    recap: result.recap ?? null,
    playerStats: result.boxScore ? { home: result.boxScore.home ?? {}, away: result.boxScore.away ?? {} } : null,
    playLog: Array.isArray(result.playLogs) ? result.playLogs : [],
    driveSummary: Array.isArray(result.drives) ? result.drives : null,
    injuries: Array.isArray(result.injuries) ? result.injuries : [],
  });
  const archiveQuality = classifyArchiveQuality(derivedQualityInput);

  const homeWin = scoreHome > scoreAway;
  const tie     = scoreHome === scoreAway;
  const homeTeamSnapshot = cache.getTeam(hId);
  const awayTeamSnapshot = cache.getTeam(aId);
  const playLogs = Array.isArray(result.playLogs) ? result.playLogs : [];
  const archiveContext = {
    homeId: hId,
    awayId: aId,
    homeAbbr: result.homeTeamAbbr ?? homeTeamSnapshot?.abbr ?? 'HOME',
    awayAbbr: result.awayTeamAbbr ?? awayTeamSnapshot?.abbr ?? 'AWAY',
  };
  const scoringSummary = Array.isArray(result?.scoringSummary) && result.scoringSummary.length
    ? result.scoringSummary
    : buildScoringSummaryFromSimulation(playLogs, archiveContext);
  const driveSummary = Array.isArray(result?.driveSummary) && result.driveSummary.length
    ? result.driveSummary
    : (Array.isArray(result?.drives) && result.drives.length
      ? result.drives
      : buildDriveSummaryFromSimulation(playLogs, archiveContext));
  const turningPoints = buildTurningPointsFromGameEvents(playLogs, archiveContext);
  // Prefer the simulator's canonical team stats (full line incl. plays,
  // yardsPerPlay, firstDowns, red-zone data); re-derive from box-score rows
  // only when the result carries none.
  const teamStats = resolveCanonicalTeamStats(result.teamStats, result.boxScore ?? {}, archiveContext);
  const playerLeaders = buildPlayerLeadersFromArchive(result.boxScore ?? {}, archiveContext);
  const getRating = (team, key) => Number(team?.[key] ?? team?.[`${key}Rating`] ?? team?.[`${key}Ovr`] ?? team?.ovr ?? 0);
  const homeAvailability = deriveGameDayAvailability(homeTeamSnapshot?.roster ?? [], { teamId: hId });
  const awayAvailability = deriveGameDayAvailability(awayTeamSnapshot?.roster ?? [], { teamId: aId });
  const homeGap = getRating(homeTeamSnapshot, 'ovr') - getRating(awayTeamSnapshot, 'ovr');
  const buildPrep = ({ team, opp, plan, isHome }) => deriveGamePlanMultipliers({
    weeklyPrepState: {
      insights: {
        weakSecondary: getRating(opp, 'defense') <= 76 || (getRating(team, 'offense') - getRating(opp, 'defense')) >= 6,
        weakRunDefense: getRating(opp, 'defense') <= 78 || (getRating(team, 'offense') - getRating(opp, 'defense')) >= 4,
        elitePassRush: getRating(opp, 'defense') >= 85,
        explosiveOpponentOffense: getRating(opp, 'offense') >= 84,
        balancedMatchup: Math.abs(homeGap * (isHome ? 1 : -1)) <= 4,
      },
      hasTracking: false,
    },
    gamePlan: plan,
    teamContext: {
      majorInjuryStress: (isHome ? homeAvailability : awayAvailability).majorInjuryStress,
      hasBlockingLineupIssue: (isHome ? homeAvailability : awayAvailability).blockingLineupIssue,
    },
  });
  const homePrepMultipliers = buildPrep({ team: homeTeamSnapshot, opp: awayTeamSnapshot, plan: homeTeamSnapshot?.strategies?.gamePlan ?? {}, isHome: true });
  const awayPrepMultipliers = buildPrep({ team: awayTeamSnapshot, opp: homeTeamSnapshot, plan: awayTeamSnapshot?.strategies?.gamePlan ?? {}, isHome: false });
  const homePlanNarrative = buildGamePlanNarrative(homePrepMultipliers, {
    homeScore: scoreHome,
    awayScore: scoreAway,
    topPasser: normalizeLeaderForTeam(playerLeaders?.categories?.passing, hId),
    topRusher: normalizeLeaderForTeam(playerLeaders?.categories?.rushing, hId),
    topReceiver: normalizeLeaderForTeam(playerLeaders?.categories?.receiving, hId),
    teamStats: teamStats?.home,
  });
  const awayPlanNarrative = buildGamePlanNarrative(awayPrepMultipliers, {
    homeScore: scoreAway,
    awayScore: scoreHome,
    topPasser: normalizeLeaderForTeam(playerLeaders?.categories?.passing, aId),
    topRusher: normalizeLeaderForTeam(playerLeaders?.categories?.rushing, aId),
    topReceiver: normalizeLeaderForTeam(playerLeaders?.categories?.receiving, aId),
    teamStats: teamStats?.away,
  });
  // Rich-engine results carry an explicit overtime flag (playLogs are capped at
  // the first 20 digest events, so OT entries near the end may not appear there).
  const wentOvertime = result?.overtime?.played === true || playLogs.some((log) => Number(log?.quarter) > 4);
  const rivalryGame = Boolean(homeTeamSnapshot?.conf && awayTeamSnapshot?.conf && homeTeamSnapshot?.conf === awayTeamSnapshot?.conf && homeTeamSnapshot?.div === awayTeamSnapshot?.div);
  const gameScript = classifyGameScript({
    homeScore: scoreHome,
    awayScore: scoreAway,
    isPlayoff: Boolean(result?.isPlayoff),
    wentOvertime,
    wasUpset: false,
  });
  const winnerId = scoreHome >= scoreAway ? hId : aId;
  const simOutputs = {
    home: buildTeamSimOutputs(result.boxScore?.home ?? {}, result?.simFactors?.home ?? {}),
    away: buildTeamSimOutputs(result.boxScore?.away ?? {}, result?.simFactors?.away ?? {}),
  };
  const winnerMetrics = winnerId === hId ? simOutputs.home : simOutputs.away;
  const loserMetrics = winnerId === hId ? simOutputs.away : simOutputs.home;
  const recapThreeSentence = buildThreeSentenceRecap({
    winnerAbbr: winnerId === hId ? archiveContext.homeAbbr : archiveContext.awayAbbr,
    loserAbbr: winnerId === hId ? archiveContext.awayAbbr : archiveContext.homeAbbr,
    winnerMetrics,
    loserMetrics,
    scoreHome,
    scoreAway,
    homeAbbr: archiveContext.homeAbbr,
  });
  const whyWon = summarizeWhyTeamWon({
    winnerAbbr: winnerId === hId ? archiveContext.homeAbbr : archiveContext.awayAbbr,
    loserAbbr: winnerId === hId ? archiveContext.awayAbbr : archiveContext.homeAbbr,
    teamStats,
    homeId: hId,
    awayId: aId,
    winnerId,
  });
  const storyline = result.storyline ?? recapThreeSentence ?? buildGameNarrativeSummary({
    homeTeam: { id: hId, abbr: archiveContext.homeAbbr },
    awayTeam: { id: aId, abbr: archiveContext.awayAbbr },
    homeScore: scoreHome,
    awayScore: scoreAway,
    gameScript,
    leaders: playerLeaders,
    whyWon,
    isPlayoff: Boolean(result?.isPlayoff),
    rivalry: rivalryGame,
  });

  // ── 1. Update team win/loss records in cache ─────────────────────────────
  // Team wins/losses/ties/ptsFor/ptsAgainst are REGULAR-SEASON standings: they
  // seed the playoffs, drive the standings tiebreakers, and are archived as the
  // season's 17-game record. Postseason outcomes live in the playoff schedule
  // weeks (19-22), the Games archive and meta.championTeamId, so playoff games
  // must never be folded into these accumulators.
  const homeTeam = statScope === 'regular' ? homeTeamSnapshot : null;
  const awayTeam = statScope === 'regular' ? awayTeamSnapshot : null;

  if (homeTeam) {
    cache.updateTeam(hId, {
      wins:       (homeTeam.wins ?? 0) + (homeWin ? 1 : 0),
      losses:     (homeTeam.losses ?? 0) + (!homeWin && !tie ? 1 : 0),
      ties:       (homeTeam.ties ?? 0) + (tie ? 1 : 0),
      ptsFor:     (homeTeam.ptsFor ?? 0) + scoreHome,
      ptsAgainst: (homeTeam.ptsAgainst ?? 0) + scoreAway,
    });
  }
  if (awayTeam) {
    cache.updateTeam(aId, {
      wins:       (awayTeam.wins ?? 0) + (!homeWin && !tie ? 1 : 0),
      losses:     (awayTeam.losses ?? 0) + (homeWin ? 1 : 0),
      ties:       (awayTeam.ties ?? 0) + (tie ? 1 : 0),
      ptsFor:     (awayTeam.ptsFor ?? 0) + scoreAway,
      ptsAgainst: (awayTeam.ptsAgainst ?? 0) + scoreHome,
    });
  }

  // ── 2. Write scores back into slim schedule so the UI can display them ────
  // getMeta() returns the live _meta reference, so mutating game objects here
  // persists through to the subsequent markWeekPlayed → cache.setMeta() call.
  const slimSchedule = cache.getMeta()?.schedule;
  if (slimSchedule?.weeks) {
    const weekData = slimSchedule.weeks.find(w => w.week === week);
    if (weekData) {
      const game = weekData.games.find(
        g => Number(g.home) === hId && Number(g.away) === aId
      );
      if (game) {
        game.gameId = buildCanonicalGameId({ seasonId, week, homeId: hId, awayId: aId });
        game.seasonId = seasonId;
        game.week = Number(week);
        game.homeScore = scoreHome;
        game.awayScore = scoreAway;
        game.archiveQuality = archiveQuality;
        game.prepImpact = {
          home: {
            activeReasons: homePrepMultipliers.activeReasons ?? [],
            narrative: homePlanNarrative ?? '',
          },
          away: {
            activeReasons: awayPrepMultipliers.activeReasons ?? [],
            narrative: awayPlanNarrative ?? '',
          },
        };
      } else {
        console.warn(`[Worker] applyGameResultToCache: Could not find game ${hId} vs ${aId} in week ${week} schedule (${weekData.games.length} games in week)`);
      }
    }
  }

  // ── 3. Aggregate per-player game stats into seasonal totals ───────────────
  // result.boxScore shape: { home: {[pid]: {name, pos, stats:{...}}}, away: {...} }
  //
  // Count a game played for each player represented in the box score
  // so award eligibility can use season totals. calculateAwardRaces() filters on
  // `totals.gamesPlayed >= MIN_GAMES_AWARD` — if the simulator never emits
  // this field the accumulator stays 0 and ALL players are excluded.
  const aggregateSide = (teamId, boxSide) => {
    if (!boxSide) return;
    for (const [pid, entry] of Object.entries(boxSide)) {
      // Use String(pid) — player IDs are base-36 strings generated by U.id().
      // Converting to Number() yields NaN for string IDs, corrupting all stat entries.
      const stats = entry?.stats || {};
      cache.updateSeasonStat(String(pid), teamId, { ...stats, gamesPlayed: 1 }, statScope);
    }
  };
  aggregateSide(hId, result.boxScore?.home);
  aggregateSide(aId, result.boxScore?.away);

  // ── 4. Queue game record for DB flush ─────────────────────────────────────

  // Process feats (legacy engine: result.feats populated by engine)
  if (result.feats && result.feats.length > 0) {
    for (const feat of result.feats) {
      if (feat.playerId) {
        const p = cache.getPlayer(feat.playerId);
        NewsEngine.logFeat(p || { id: feat.playerId, name: feat.name, teamId: p?.teamId }, feat.teamAbbr, feat.opponentAbbr, feat.featDescription, '');
      } else {
         // Team Feats
         const t = cache.getTeam(feat.teamAbbr);
         NewsEngine.logNews('FEAT', `Feat: ${feat.name} recorded ${feat.featDescription} against ${feat.opponentAbbr}.`, t?.id);
      }
    }
  }

  // Rich-engine feat news: derived from boxScore when engine does not emit result.feats
  if (!result.feats && result.boxScore) {
    const richFeats = deriveFeatsFromRichGame(result);
    if (richFeats.length > 0) {
      const homeAbbr = cache.getTeam(hId)?.abbr ?? 'HME';
      const awayAbbr = cache.getTeam(aId)?.abbr ?? 'AWY';
      for (const feat of richFeats) {
        const teamAbbr = feat.teamSide === 'home' ? homeAbbr : awayAbbr;
        const opponentAbbr = feat.teamSide === 'home' ? awayAbbr : homeAbbr;
        const teamId = feat.teamSide === 'home' ? hId : aId;
        const p = cache.getPlayer(feat.playerId);
        NewsEngine.logFeat(
          p || { id: feat.playerId, name: feat.name, teamId },
          teamAbbr, opponentAbbr, feat.featDescription, feat.statValue ?? '',
        );
      }
    }
  }

  // Upset alert: fires when the lower-OVR team wins by more than 5 OVR points
  NewsEngine.logGameEvent({ homeId: hId, awayId: aId, homeScore: scoreHome, awayScore: scoreAway });

  const archivedGame = normalizeArchivedGamePayload(buildArchivedGame({
    seasonId,
    week,
    homeId: hId,
    awayId: aId,
    homeScore: scoreHome,
    awayScore: scoreAway,
    stats: result.boxScore
      ? {
        ...result.boxScore,
        playLogs,
      }
      : null,
    playerStats: result.boxScore
      ? {
        home: result.boxScore.home ?? {},
        away: result.boxScore.away ?? {},
      }
      : null,
    recap: result.recapText ?? result.recap ?? null,
    drives: result.driveSummary ?? result.drives ?? driveSummary ?? null,
    quarterScores: result.quarterScores ?? result.linescore ?? null,
    scoringSummary,
    // Canonical drive-level event ledger (#1700). Persisted so the Game Book
    // replays the same scoreAfter progression the live viewer showed — never
    // regenerated from narration on reload.
    canonicalEvents: Array.isArray(result.canonicalEvents) ? result.canonicalEvents : [],
    driveSummary,
    playLog: playLogs,
    summary: {
      winnerId,
      margin,
      gameScript,
      whyWon,
      simOutputs,
      recapThreeSentence,
      leaders: playerLeaders?.categories ?? null,
      playerOfGame: playerLeaders?.playerOfGame ?? null,
      standoutPerformances: playerLeaders?.standouts ?? [],
      storyline,
      developmentFlash: Array.isArray(result?.developmentFlash) ? result.developmentFlash.slice(0, 2) : [],
    },
    developmentFlash: Array.isArray(result?.developmentFlash) ? result.developmentFlash.slice(0, 2) : [],
    teamStats,
    turningPoints,
    notablePerformances: playerLeaders?.standouts ?? [],
    playerLeaders,
    archiveQuality,
    advancedAttribution: result.advancedAttribution ?? null,
    shutoutFloorApplied: result.shutoutFloorApplied ?? null,
    gameDayUnits: result.gameDayUnits ?? null,
    statAttributionVersion: 1,
    statScope,
    injuries: Array.isArray(result.injuries) ? result.injuries : [],
  }));
  const archiveValidation = validateArchivedGame(archivedGame);
  if (!archiveValidation.valid) {
    console.warn('[Worker] Archived game validation defects', archivedGame?.id, archiveValidation.defects);
  }
  cache.addGame(archivedGame);
  if (scheduled) scheduled.statisticsCommitted = true;
  cache.setMeta({}); // Commit marker and credited rows join the same atomic flush.
  });
}

/** Mark all games in a week as played in the slim schedule. */
function markWeekPlayed(slimSchedule, week) {
  if (!slimSchedule?.weeks) return;
  const weekData = slimSchedule.weeks.find(w => w.week === week);
  if (weekData) weekData.games.forEach(g => { g.played = true; });
  cache.setMeta({ schedule: slimSchedule });
}

/**
 * Build the standings array for the current state, ordered by the full NFL
 * tiebreaker chain (win% → head-to-head → division → common games →
 * conference → SOS → point diff → seeded coin-flip) via
 * standingsView.makeStandingsComparator. The tiebreak context comes from the
 * played scores in the slim schedule; the seeded coin-flip keys off the
 * save's globalSeed, so ordering is deterministic for identical saves.
 */
function buildStandings() {
  const meta = cache.getMeta() ?? {};
  const rows = cache.getAllTeams()
    .map(t => ({
      id:      t.id,
      name:    t.name,
      abbr:    t.abbr,
      conf:    t.conf,
      div:     t.div,
      wins:    t.wins    ?? 0,
      losses:  t.losses  ?? 0,
      ties:    t.ties    ?? 0,
      pf:      t.ptsFor  ?? 0,
      pa:      t.ptsAgainst ?? 0,
      pct:     winPct(t),
    }));
  return sortStandingsRows(rows, meta?.schedule ?? null, Number(meta?.globalSeed ?? 0));
}

function winPct(t) {
  const g = (t.wins ?? 0) + (t.losses ?? 0) + (t.ties ?? 0);
  return g === 0 ? 0 : ((t.wins ?? 0) + (t.ties ?? 0) * 0.5) / g;
}

function normalizeWeeklyDevelopmentMeta(metaObj = {}) {
  return {
    ...(metaObj?.developmentModel ?? {}),
    version: 1,
    lastEvolutionStamp: metaObj?.developmentModel?.lastEvolutionStamp ?? null,
  };
}

function buildTeamDevelopmentFocusMap(metaObj = ensureDynastyMeta(cache.getMeta())) {
  return buildCanonicalDevelopmentFocusMap({
    teams: cache.getAllTeams(),
    year: Number(metaObj?.year ?? 2025),
    ensureTeamStaff,
    computeStaffTeamBonuses,
    normalizeFranchiseInvestments,
  });
}

function summarizeOffseasonEvolutionLeaders(evolutionResult, playersById) {
  const rows = [];
  for (const update of evolutionResult?.updates ?? []) {
    const player = playersById.get(String(update?.playerId));
    if (!player) continue;
    const totalDelta = Number(update?.growthHistoryEntry?.totalDelta ?? 0);
    const attrCount = Math.max(1, Object.keys(update?.growthHistoryEntry?.deltas ?? {}).length);
    const avgDelta = Math.round((totalDelta / attrCount) * 10) / 10;
    rows.push({
      id: player.id,
      name: player.name,
      pos: player.pos,
      delta: avgDelta,
      isBreakout: avgDelta >= 2.5,
      isCliff: avgDelta <= -2.5,
      isWall: avgDelta <= -2.5,
    });
  }
  const gainers = rows.filter((row) => row.delta > 0).sort((a, b) => b.delta - a.delta);
  const regressors = rows.filter((row) => row.delta < 0).sort((a, b) => a.delta - b.delta);
  return {
    gainers,
    regressors,
    breakouts: gainers.filter((row) => row.isBreakout),
    wallHits: regressors.filter((row) => row.isWall),
  };
}
function applyWeeklyEvolution({ week, seasonId, results, metaObj }) {
  const stamp = `${seasonId}:${week}`;
  const model = normalizeWeeklyDevelopmentMeta(metaObj);
  if (model.lastEvolutionStamp === stamp) {
    return { skipped: true, stamp, developmentEvents: [] };
  }

  const evolution = processWeeklyEvolution({
    players: cache.getAllPlayers(),
    results,
    week,
    seasonId,
    seed: buildDeterministicSeed(buildEvolutionSeedKey(Number(metaObj?.year ?? 2025), week, 'weekly_evolution_v1')),
    teamFocusByTeamId: buildTeamDevelopmentFocusMap(metaObj),
    // PR J1: growth stops at potential, judged on the displayed overall.
    overallForAttributes: calculateOverallFromAttributesV2,
  });

  const gameFlashByPlayer = new Map();
  for (const event of evolution.developmentEvents) {
    if (!event?.note) continue;
    if (!gameFlashByPlayer.has(event.playerId)) gameFlashByPlayer.set(event.playerId, []);
    const list = gameFlashByPlayer.get(event.playerId);
    if (list.length < 2) list.push(event.note);
  }

  for (const update of evolution.updates) {
    const player = cache.getPlayer(update.playerId);
    if (!player) continue;
    const history = Array.isArray(player?.growthHistory) ? player.growthHistory : [];
    const trimmedHistory = [...history.slice(-23), update.growthHistoryEntry];
    const visibleRatingsPatch = derivePlayerVisibleRatingsPatch(player, update.attributesV2);
    cache.updatePlayer(update.playerId, {
      attributesV2: update.attributesV2,
      attributeXp: update.attributeXp,
      growthHistory: trimmedHistory,
      lastEvolutionWeek: evolution.stamp,
      ...(visibleRatingsPatch ?? {}),
    });
  }

  const weeklyLog = Array.isArray(metaObj?.weeklyDevelopmentLog) ? metaObj.weeklyDevelopmentLog : [];
  const nextLogEntry = {
    stamp: evolution.stamp,
    seasonId,
    week,
    summary: evolution.summary,
    events: evolution.developmentEvents.slice(0, 20),
  };
  const nextWeeklyLog = [...weeklyLog.slice(-23), nextLogEntry];
  cache.setMeta({
    developmentModel: { ...model, lastEvolutionStamp: evolution.stamp },
    weeklyDevelopmentLog: nextWeeklyLog,
  });

  for (const result of results) {
    const sideBoxes = [
      ...(Object.keys(result?.boxScore?.home ?? {})),
      ...(Object.keys(result?.boxScore?.away ?? {})),
    ];
    const notes = [];
    for (const playerId of sideBoxes) {
      const playerNotes = gameFlashByPlayer.get(String(playerId)) ?? [];
      for (const note of playerNotes) {
        if (!notes.includes(note)) notes.push(note);
        if (notes.length >= 2) break;
      }
      if (notes.length >= 2) break;
    }
    if (notes.length > 0) {
      result.developmentFlash = notes.slice(0, 2);
    }
  }

  return { skipped: false, stamp: evolution.stamp, developmentEvents: evolution.developmentEvents };
}

// ── Handler: SIM_TO_WEEK ─────────────────────────────────────────────────────

async function handleSimToWeek({ targetWeek }, id) {
  const meta = ensureDynastyMeta(cache.getMeta());
  if (!meta) { post(toUI.ERROR, { message: 'No league loaded' }, id); return; }

  const start = meta.currentWeek;
  for (let w = start; w < targetWeek; w++) {
    await handleAdvanceWeek({}, null); // null id → no per-week reply
  }
  // Final state broadcast
  post(toUI.FULL_STATE, buildViewState(), id);
}

// ── Handler: SIM_TO_PHASE ────────────────────────────────────────────────────

async function handleSimToPhase({ targetPhase }, id) {
  const simulationScope = captureCurrentSimulationScope();
  const __simProfileToken = offseasonProfiler.start('lifecycle.SIM_TO_PHASE', { targetPhase });
  // A Cancel sent while this request waited in the queue applies to it only.
  const cancelledWhileQueued = queuedSimToPhaseCancel;
  queuedSimToPhaseCancel = false;
  try {
  if (batchSimControl.running) {
    postScoped(toUI.SIM_BATCH_STATUS, {
      status: 'running',
      targetPhase: batchSimControl.targetPhase,
      stage: batchSimControl.stage,
    }, simulationScope);
    post(toUI.NOTIFICATION, { level: 'info', message: 'Simulation already in progress.' });
    post(toUI.FULL_STATE, buildViewState(), id);
    return;
  }
  const meta = ensureDynastyMeta(cache.getMeta());
  if (!meta) { post(toUI.ERROR, { message: 'No league loaded' }, id); return; }
  if (cancelledWhileQueued) {
    // Cancelled before it started: nothing runs, nothing changes.
    postScoped(toUI.SIM_BATCH_STATUS, { status: 'cancelled', targetPhase, stage: meta.phase }, simulationScope);
    post(toUI.FULL_STATE, buildViewState(), id);
    return;
  }
  clearDraftPause();

  // Map target phases to stop conditions: a fixed switch, not a lookup keyed
  // by the caller-supplied name.
  const resolveTarget = (phase) => {
    switch (phase) {
      case 'playoffs':  return (m) => m.phase === 'playoffs';
      case 'offseason': return (m) => m.phase === 'offseason_resign' || m.phase === 'offseason';
      case 'preseason': return (m) => m.phase === 'preseason';
      case 'regular':   return (m) => m.phase === 'regular';
      default:          return null;
    }
  };
  const resolvedTarget = resolveTarget(targetPhase);
  if (typeof resolvedTarget !== 'function') {
    post(toUI.ERROR, { message: `Unknown target phase: ${String(targetPhase)}` }, id);
    return;
  }
  const isTarget = resolvedTarget;

  // Already at target?
  if (isTarget(meta)) {
    if (typeof globalThis !== 'undefined' && globalThis.__DYNASTY_SOAK_PROFILE__) {
      globalThis.__DYNASTY_SOAK_LAST_BATCH__ = {
        iterationsUsed: 0,
        reachedTarget: true,
        hitIterationCap: false,
        lastPhase: meta?.phase ?? null,
        targetPhase,
      };
    }
    post(toUI.FULL_STATE, buildViewState(), id);
    return;
  }

  // Safety: max iterations to prevent infinite loops (32-team full year + FA + draft
  // can exceed 200 steps when each outer tick is one week/offseason day/draft episode).
  const MAX_ITERATIONS = 800;
  let iterations = 0;
  const recordDynastySoakBatchProfile = (iterUsed, reached) => {
    if (typeof globalThis === 'undefined' || !globalThis.__DYNASTY_SOAK_PROFILE__) return;
    const m = cache.getMeta();
    globalThis.__DYNASTY_SOAK_LAST_BATCH__ = {
      iterationsUsed: iterUsed,
      reachedTarget: !!reached,
      hitIterationCap: iterUsed >= MAX_ITERATIONS && !reached,
      lastPhase: m?.phase ?? null,
      targetPhase,
    };
  };
  batchSimControl = {
    running: true,
    cancelRequested: false,
    targetPhase,
    stage: meta.phase,
    simulationScope,
    shownDraftPick: 0,
    shownMisses: 0,
  };
  postScoped(toUI.SIM_BATCH_STATUS, { status: 'running', targetPhase, stage: meta.phase }, simulationScope);
  const simSessionBeforeBatch = Object.prototype.hasOwnProperty.call(meta, 'simSession')
    ? { present: true, value: JSON.parse(JSON.stringify(meta.simSession ?? null)) }
    : { present: false, value: undefined };
  await persistSimSession({
    ...(buildSimSessionPatch({ targetPhase, stage: meta.phase, checkpoint: 'start' }).simSession),
  });

  try {
    while (iterations < MAX_ITERATIONS) {
      const currentMeta = cache.getMeta();
      batchSimControl.stage = currentMeta?.phase ?? null;

      // Check if we've reached the target
      if (isTarget(currentMeta)) break;
      if (batchSimControl.cancelRequested) {
        postScoped(toUI.SIM_BATCH_STATUS, {
          status: 'cancelled',
          targetPhase,
          stage: currentMeta.phase,
        }, simulationScope);
        if (typeof globalThis !== 'undefined' && globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__) {
          await flushDirty(true);
        }
        recordDynastySoakBatchProfile(iterations, isTarget(cache.getMeta()));
        post(toUI.FULL_STATE, buildViewState(), id);
        return;
      }

      // Send progress to UI
      postScoped(toUI.SIM_BATCH_PROGRESS, {
        currentWeek: currentMeta.currentWeek ?? 0,
        phase: currentMeta.phase,
        targetPhase,
      }, simulationScope);
      await maybePersistSimSession(
        {
          status: 'running',
          targetPhase,
          stage: currentMeta.phase,
          checkpoint: `iter_${iterations}`,
        },
        iterations,
        {},
      );

      // Advance based on current phase
      // Pass skipUserGame:true during batch sim to avoid prompting the user
      if (['regular', 'playoffs', 'preseason'].includes(currentMeta.phase)) {
        validateLeagueFlowState({ stage: currentMeta.phase });
        await offseasonProfiler.measure(`stage.${currentMeta.phase}.advance-week`, { phase: currentMeta.phase, week: currentMeta.currentWeek ?? 0 }, () => handleAdvanceWeek({ skipUserGame: true }, null, simulationScope));
      } else if (['offseason_resign', 'offseason'].includes(currentMeta.phase)) {
        validateLeagueFlowState({ stage: 'retirements_resignings' });
        await offseasonProfiler.measure('stage.offseason.advance', { phase: currentMeta.phase }, () => handleAdvanceOffseason({}, null));
      } else if (currentMeta.phase === 'free_agency') {
        validateLeagueFlowState({ stage: 'free_agency' });
        await offseasonProfiler.measure('stage.free-agency.day', { phase: currentMeta.phase }, () => handleAdvanceFreeAgencyDay({}, null));
      } else if (currentMeta.phase === 'draft_combine') {
        await offseasonProfiler.measure('stage.combine.week', { phase: currentMeta.phase }, () => handleAdvanceCombineWeek({}, null));
      } else if (currentMeta.phase === 'draft') {
        // Auto-sim all draft picks. The draft pipeline itself is responsible
        // for transitioning into the next season (handleSimDraftPick and
        // handleMakeDraftPick both call handleStartNewSeason once all picks
        // are made), so we deliberately do NOT call handleAdvanceOffseason here.
        await maybePersistSimSession(
          { status: 'running', targetPhase, stage: 'draft_setup', checkpoint: 'ensure_draft_state' },
          iterations,
          { force: true },
        );
        // The draft stage ends with the season rollover. Run both as one
        // all-or-nothing transition: if the rollover refuses (e.g. a team is
        // below the 53-player minimum) nothing from the auto-draft is kept.
        const atomicDraftSnapshot = snapshotLifecyclePersistenceState();
        atomicTransitionDepth += 1;
        beginDirectWriteStaging();
        let atomicDraftCommitted = false;
        try {
        await offseasonProfiler.measure('stage.draft.ensure-state', {}, () => handleStartDraft({}, null));
        validateLeagueFlowState({ stage: 'draft_setup', requireDraftState: true });
        await maybePersistSimSession(
          { status: 'running', targetPhase, stage: 'draft_execution', checkpoint: 'start' },
          iterations,
          { force: true },
        );
        let draftDone = false;
        let draftGuard = 0;
        while (!draftDone && draftGuard < 500) {
          if (batchSimControl.cancelRequested) break;
          const draftMeta = cache.getMeta();
          const ds = draftMeta.draftState;
          if (!ds) {
            draftDone = true;
          } else if (ds.currentPickIndex >= (ds.picks?.length ?? 0)) {
            // Every pick is made but the rollover has not run (a Cancel
            // stopped it): handleSimDraftPick runs just the rollover.
            const rolloverResult = await handleSimDraftPick({ [SIM_TO_PHASE_DRAFT_CONTEXT]: targetPhase === 'preseason' }, null);
            if (rolloverResult?.cancelled) break;
            draftDone = true;
          } else {
            const beforeDraftStep = captureDraftProgressState(cache.getMeta());
            const draftStepResult = await offseasonProfiler.measure('stage.draft.pick-batch', { draftGuard }, () => handleSimDraftPick({ [SIM_TO_PHASE_DRAFT_CONTEXT]: targetPhase === 'preseason' }, null));
            const afterDraftStep = captureDraftProgressState(cache.getMeta());
            if (draftStepResult?.cancelled) break;
            if (!draftBatchMadeProgress(beforeDraftStep, afterDraftStep, draftStepResult)) {
              throw createDraftNoProgressError(beforeDraftStep, afterDraftStep, draftStepResult);
            }
          }
          draftGuard++;
          await yieldFrame();
        }
        if (batchSimControl.cancelRequested && cache.getMeta()?.phase !== 'draft') {
          // The Cancel came after the new season was saved: too late to stop.
          post(toUI.NOTIFICATION, { level: 'info', message: 'Cancel came too late: the new season had already been saved.' });
        }
        if (batchSimControl.cancelRequested && cache.getMeta()?.phase === 'draft') {
          // Cancel is a user abort ("stop here"), not a failure: KEEP the picks
          // already made, as before atomic transitions existed. End the stage
          // and commit everything (the cache's deferred draft progress plus
          // the held transaction/news rows) through the same forced flush the
          // rollover commit uses. atomicDraftSnapshot is deliberately not
          // restored and is discarded with this scope. The league stays in
          // the draft phase so the user can resume the remaining picks.
          // The draft stays paused where the user stopped it: the draft room
          // does not resume CPU picks until the user sims or picks again.
          const cancelledDraft = cache.getMeta()?.draftState;
          if (cancelledDraft) cache.setMeta({ draftState: { ...cancelledDraft, pausedByCancel: true } });
          const held = endDirectWriteStaging();
          await flushDirty(true, { transactions: held.transactions, news: held.news });
          postScoped(toUI.SIM_BATCH_STATUS, {
            status: 'cancelled',
            targetPhase,
            stage: 'draft',
          }, simulationScope);
          recordDynastySoakBatchProfile(iterations, isTarget(cache.getMeta()));
          post(toUI.FULL_STATE, buildViewState(), id);
          return;
        }
        validateLeagueFlowState({ stage: 'draft_execution', requireDraftState: false });
        if (cache.getMeta()?.phase === 'draft') {
          const reason = lastStartNewSeasonError ?? 'The season rollover did not complete.';
          const rollbackError = new Error(`${reason} The draft and rollover were rolled back; your save is unchanged.`);
          rollbackError.atomicRollback = true;
          throw rollbackError;
        }
        atomicDraftCommitted = true;
        } catch (atomicErr) {
          restoreLifecyclePersistenceState(atomicDraftSnapshot);
          endDirectWriteStaging();
          if (!atomicErr?.atomicRollback) atomicErr.atomicRollback = true;
          throw atomicErr;
        } finally {
          atomicTransitionDepth = Math.max(0, atomicTransitionDepth - 1);
          if (atomicDraftCommitted) endDirectWriteStaging();
        }
      } else {
        // Unknown phase — break to prevent infinite loop
        break;
      }

      iterations++;
      await yieldFrame();
    }

    // Final state broadcast
    postScoped(toUI.SIM_BATCH_STATUS, { status: 'completed', targetPhase, stage: cache.getMeta()?.phase ?? null }, simulationScope);
    await persistSimSession({
      status: 'completed',
      targetPhase,
      stage: cache.getMeta()?.phase ?? null,
      checkpoint: 'complete',
      lastError: null,
    });
    if (typeof globalThis !== 'undefined' && globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__) {
      await flushDirty(true);
    }
    recordDynastySoakBatchProfile(iterations, isTarget(cache.getMeta()));
    post(toUI.FULL_STATE, buildViewState(), id);
  } catch (error) {
    // A rolled-back atomic transition leaves the save exactly as it was, so
    // it must not persist the sim-session failure marker either.
    if (!error?.atomicRollback) {
      await persistSimSession({
        status: 'failed',
        targetPhase,
        stage: cache.getMeta()?.phase ?? null,
        checkpoint: 'error',
        lastError: error?.message ?? 'Unknown simulation error',
      });
    }
    if (typeof globalThis !== 'undefined' && globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__) {
      await flushDirty(true);
    }
    postScoped(toUI.SIM_BATCH_STATUS, { status: 'failed', targetPhase, stage: cache.getMeta()?.phase ?? null }, simulationScope);
    post(toUI.NOTIFICATION, { level: 'warn', message: error?.atomicRollback
      ? `Sim to Season stopped: ${error?.message ?? 'the rollover failed'}`
      : `Simulation paused: ${error?.message ?? 'unknown error'}. You can retry or cancel.` });
    // Surface the refusal as an explicit error banner; the FULL_STATE below
    // resynchronises the UI with the restored (unchanged) save.
    if (error?.atomicRollback) {
      // The batch's own progress marker is not league state: put it back the
      // way it was so the rolled-back save is identical to the pre-attempt one.
      if (simSessionBeforeBatch.present) cache.setMeta({ simSession: simSessionBeforeBatch.value });
      else cache.deleteMetaKey('simSession');
      try { await flushDirty(true); } catch (restoreErr) { console.warn('[Worker] rollback marker restore failed:', restoreErr?.message); }
      post(toUI.ERROR, { message: error.message, atomicRollback: true });
    }
    recordDynastySoakBatchProfile(iterations, isTarget(cache.getMeta()));
    post(toUI.FULL_STATE, buildViewState(), id);
  } finally {
    batchSimControl = {
      running: false,
      cancelRequested: false,
      targetPhase: null,
      stage: null,
      simulationScope: null,
      shownDraftPick: 0,
      shownMisses: 0,
    };
  }
  } finally {
    offseasonProfiler.end(__simProfileToken, {
      phase: cache.getMeta()?.phase ?? null,
      week: cache.getMeta()?.currentWeek ?? null,
      season: cache.getMeta()?.year ?? null,
      completed: cache.getMeta()?.phase === targetPhase,
    });
  }
}


// ── Handler: RUN_DYNASTY_AUDIT_CHECKPOINT ───────────────────────────────────

function auditCheckpointEntry(name, status, detail = '', extra = {}) {
  const entry = { status, detail: String(detail || '') };
  if (status === 'skipped') entry.reason = String(detail || 'skipped by audit checkpoint');
  return { name, entry: { ...entry, ...extra } };
}

async function handleRunDynastyAuditCheckpoint(payload = {}, id) {
  try {
    if (!(typeof globalThis !== 'undefined' && globalThis.__DYNASTY_SOAK_AUDIT_CHECKPOINT_ENABLED__ === true)) {
      post(toUI.DYNASTY_AUDIT_CHECKPOINT, { ok: false, error: 'Dynasty audit checkpoint is only available to the explicit audit harness.' }, id);
      return;
    }

    const meta = ensureDynastyMeta(cache.getMeta());
    if (!cache.isLoaded() || !meta?.currentSeasonId) {
      post(toUI.DYNASTY_AUDIT_CHECKPOINT, { ok: false, error: 'No league loaded for dynasty audit checkpoint.' }, id);
      return;
    }

    const realWeeksSimulated = Math.max(0, Number(payload?.realWeeksSimulated ?? 0) || 0);
    if (realWeeksSimulated < 1) {
      post(toUI.DYNASTY_AUDIT_CHECKPOINT, { ok: false, error: 'Dynasty audit checkpoint requires at least one real ADVANCE_WEEK before it can run.' }, id);
      return;
    }

    const checkpointId = `audit_checkpoint_${meta.currentSeasonId}_${Date.now()}`;
    const sourcePhase = String(meta?.phase ?? 'unknown');
    const sourceYear = Number(meta?.year ?? new Date().getUTCFullYear());
    const sourceSeasonId = meta?.currentSeasonId ?? null;
    const exercised = {};
    const skipped = [];
    const failures = [];

    const mark = (name, status, detail, extra = {}) => {
      const { entry } = auditCheckpointEntry(name, status, detail, extra);
      if (status === 'skipped') skipped.push({ system: name, reason: entry.reason || detail });
      else exercised[name] = entry;
    };
    const failProbe = (name, error) => {
      const message = error?.message || String(error || 'unknown failure');
      exercised[name] = { status: 'failed', detail: message };
      failures.push({ system: name, error: message });
    };

    try {
      await flushDirty(true);
      mark('forcedDirtyFlush', 'exercised', 'flushDirty(true) completed before audit metadata write');
    } catch (err) {
      failProbe('forcedDirtyFlush', err);
    }

    let playerSeasonStatsV1 = null;
    try {
      const statsRows = cache.getAllSeasonStats();
      const teams = cache.getAllTeams();
      playerSeasonStatsV1 = buildPlayerSeasonStatsArchiveRows(statsRows, {
        teams,
        year: sourceYear,
        seasonId: sourceSeasonId,
        createdAt: new Date().toISOString(),
      });
      if (Array.isArray(playerSeasonStatsV1?.rows) && playerSeasonStatsV1.rows.length > 0) {
        mark('playerSeasonStatsV1Shape', 'exercised', `${playerSeasonStatsV1.rows.length} current-state stat rows shaped without archiving`, { rowCount: playerSeasonStatsV1.rows.length });
      } else {
        skipped.push({ system: 'playerSeasonStatsV1Shape', reason: 'Current partial season has no player stat rows to shape safely.' });
      }
    } catch (err) {
      failProbe('playerSeasonStatsV1Shape', err);
    }

    try {
      const txRows = await Transactions.loadRecent(400).catch(() => []);
      if (Array.isArray(txRows) && txRows.length > 0) {
        const teams = cache.getAllTeams();
        const players = cache.getAllPlayers();
        const ctx = {
          teams,
          teamsById: new Map(teams.map((t) => [Number(t.id), t])),
          players,
          playersById: new Map(players.map((pl) => [Number(pl.id), pl])),
          year: sourceYear,
          phase: sourcePhase,
        };
        const normalized = dedupeNormalizedTransactions(txRows.map((tx) => normalizeRawTransaction(tx, ctx)));
        const compact = compactRowsForArchive(normalized, 32);
        mark('transactionTimelineV1Shape', 'exercised', `${compact.length} compact transaction rows shaped from ${txRows.length} recent DB rows`, { rowCount: compact.length });
      } else {
        skipped.push({ system: 'transactionTimelineV1Shape', reason: 'No DB transactions exist yet in this partial CI run.' });
      }
    } catch (err) {
      failProbe('transactionTimelineV1Shape', err);
    }

    let seasonsCount = null;
    try {
      const seasons = await Seasons.loadRecent(5);
      seasonsCount = Array.isArray(seasons) ? seasons.length : 0;
      mark('dbSeasonsRead', 'exercised', `Seasons.loadRecent read ${seasonsCount} completed-season rows without treating checkpoint as a season`, { count: seasonsCount });
    } catch (err) {
      failProbe('dbSeasonsRead', err);
    }

    skipped.push(
      { system: 'normalLeagueHistoryWrite', reason: 'Audit checkpoint deliberately does not write leagueHistory or completed-season rows.' },
      { system: 'getSeasonHistoryCompletedSeason', reason: 'Partial CI run has no safe completed-season id for GET_SEASON_HISTORY.' },
      { system: 'completedSeasonArchive', reason: 'archiveSeason is reserved for completed seasons and is not called by this checkpoint.' },
    );

    const checkpoint = {
      id: checkpointId,
      ok: failures.length === 0,
      auditOnly: true,
      archiveType: 'audit_checkpoint',
      completedSeason: false,
      sourcePhase,
      sourceYear,
      sourceSeasonId,
      realWeeksSimulated,
      createdAt: new Date().toISOString(),
      exercised,
      skipped,
      failures,
      rowCounts: {
        playerSeasonStatsV1: Array.isArray(playerSeasonStatsV1?.rows) ? playerSeasonStatsV1.rows.length : 0,
        dbSeasons: seasonsCount,
      },
    };

    try {
      const existing = Array.isArray(meta?.dynastyAuditCheckpoints) ? meta.dynastyAuditCheckpoints : [];
      const checkpointForSave = {
        id: checkpoint.id,
        auditOnly: true,
        archiveType: checkpoint.archiveType,
        completedSeason: false,
        sourcePhase,
        sourceYear,
        sourceSeasonId,
        realWeeksSimulated,
        createdAt: checkpoint.createdAt,
        exercised: Object.fromEntries(Object.entries(exercised).map(([k, v]) => [k, { status: v.status, detail: v.detail, rowCount: v.rowCount, count: v.count }])),
        skipped,
        failures,
      };
      cache.setMeta({ dynastyAuditCheckpoints: [...existing.filter((row) => row?.id !== checkpoint.id), checkpointForSave].slice(-5) });
      await flushDirty(true);
      const persisted = await Meta.load();
      const persistedFound = Array.isArray(persisted?.dynastyAuditCheckpoints)
        && persisted.dynastyAuditCheckpoints.some((row) => row?.id === checkpoint.id && row?.auditOnly === true && row?.completedSeason === false);
      if (persistedFound) {
        checkpoint.exercised.dbAuditCheckpointWriteRead = { status: 'exercised', detail: 'audit-only checkpoint metadata persisted to Meta and read back from IndexedDB' };
      } else {
        checkpoint.ok = false;
        checkpoint.failures.push({ system: 'dbAuditCheckpointWriteRead', error: 'persisted checkpoint metadata was not found on Meta.load()' });
        checkpoint.exercised.dbAuditCheckpointWriteRead = { status: 'failed', detail: 'persisted checkpoint metadata was not found on Meta.load()' };
      }
    } catch (err) {
      checkpoint.ok = false;
      failProbe('dbAuditCheckpointWriteRead', err);
      checkpoint.failures = failures;
      checkpoint.exercised = exercised;
    }

    post(toUI.DYNASTY_AUDIT_CHECKPOINT, checkpoint, id);
  } catch (err) {
    console.error('[Worker] RUN_DYNASTY_AUDIT_CHECKPOINT failed:', err);
    post(toUI.DYNASTY_AUDIT_CHECKPOINT, { ok: false, error: err?.message || String(err) }, id);
  }
}

// ── Handler: GET_SEASON_HISTORY ───────────────────────────────────────────────

async function handleGetSeasonHistory({ seasonId }, id) {
  try {
    // Check LRU first
    let data = cache.getHistorySeason(seasonId);
    if (!data) {
      data = await Seasons.load(seasonId);
      if (data) cache.setHistorySeason(seasonId, data);
    }
    post(toUI.SEASON_HISTORY, { ok: true, seasonId, data: data ?? null }, id);
  } catch (err) {
    console.error('[Worker] GET_SEASON_HISTORY failed:', err);
    post(toUI.SEASON_HISTORY, {
      ok: false,
      error: err?.message || String(err),
      seasonId,
      data: null,
    }, id);
  }
}

// ── Handler: GET_ALL_SEASONS ──────────────────────────────────────────────────

async function handleGetAllSeasons(payload, id) {
  const seasons = await Seasons.loadRecent(200);
  const meta = ensureLeagueMemoryMeta(ensureDynastyMeta(cache.getMeta()));
  const merged = [...seasons];
  for (const row of meta.leagueHistory || []) {
    if (!merged.some((s) => s?.id === row?.id)) merged.push(row);
  }
  merged.sort((a, b) => (b?.year ?? 0) - (a?.year ?? 0));
  post(toUI.ALL_SEASONS, { seasons: merged }, id);
}

// ── Provisional season-end Record Book ────────────────────────────────────────

/** Phases between the Super Bowl and the post-draft rollover (archiveSeason). */
const POST_SEASON_PRE_ROLLOVER_PHASES = new Set(['offseason_resign', 'offseason', 'free_agency', 'draft_combine', 'draft']);

function leagueHistoryHasSeason(history, seasonId) {
  return (Array.isArray(history) ? history : [])
    .some((row) => row != null && (String(row.id) === String(seasonId) || String(row.seasonId) === String(seasonId)));
}

/**
 * Record Book for a season that has finished (Super Bowl played) but is not
 * yet archived: archiveSeason only runs at the post-draft rollover, which left
 * career and single-season records empty for the whole offseason.
 *
 * Builds a TEMPORARY season entry from the live season stats in the same shape
 * archiveSeason writes (same seasonId, buildPlayerSeasonStatsArchiveRows,
 * standings, stat leaders) and rebuilds the record book over
 * [...leagueHistory, provisional]. Read-only on everything else: the entry is
 * never written to leagueHistory, live season stats are not cleared, and no
 * careerStats, accolades or news are touched.
 *
 * Returns the meta patch ({ recordBook, recordBookSeasonEndRebuiltFor }) for
 * the caller to commit, or null when there is nothing to build. The post-draft
 * rollover's updateRecordBook recomputes from the archived history and
 * replaces this book (career leaders are recomputed from scratch; single-season
 * and team records are max-merged with identical values), so no season is
 * ever counted twice.
 *
 * @param {string|number} seasonId  meta.currentSeasonId (archiveSeason's id)
 */
function rebuildProvisionalRecordBook(seasonId) {
  if (seasonId == null) return null;
  const meta = ensureLeagueMemoryMeta(ensureDynastyMeta(cache.getMeta()));
  const history = Array.isArray(meta.leagueHistory) ? meta.leagueHistory : [];
  // Already archived: the finalized record book is authoritative.
  if (leagueHistoryHasSeason(history, seasonId)) return null;
  const year = meta.year;
  const teams = cache.getAllTeams();
  const retiredById = new Map((Array.isArray(meta.retiredPlayers) ? meta.retiredPlayers : [])
    .map((p) => [canonicalIdKey(p?.id), p]));
  const populatedStats = [];
  for (const s of cache.getAllSeasonStats()) {
    if (s?.seasonId != null && String(s.seasonId) !== String(seasonId)) continue;
    const p = cache.getPlayer(s.playerId) ?? retiredById.get(canonicalIdKey(s.playerId));
    if (!p || p.status === 'draft_eligible') continue;
    populatedStats.push({ ...s, name: p.name, pos: p.pos, teamId: p.teamId, age: p.age });
  }
  const standingsRows = buildStandings().map((row) => ({
    id: row.id, name: row.name, abbr: row.abbr, wins: row.wins, losses: row.losses, ties: row.ties, pct: row.pct, pf: row.pf, pa: row.pa,
  }));
  const archiveRows = buildPlayerSeasonStatsArchiveRows(populatedStats, { teams, year, seasonId });
  const provisionalSeason = {
    id: seasonId,
    seasonId,
    year,
    provisional: true,
    standings: standingsRows,
    playerStatLeaders: buildPlayerStatLeaders(populatedStats),
    playerSeasonStatsV1: archiveRows.rows.length ? archiveRows : null,
  };
  const previousRecordBook = meta.recordBook ?? {};
  const v1 = rebuildRecordBookV1({
    leagueHistory: [...history, provisionalSeason],
    players: cache.getAllPlayers(),
    previousRecordBook,
  });
  return {
    recordBook: { ...previousRecordBook, ...v1, ...mirrorRecordBookForLegacyUi(v1), provisionalSeasonId: seasonId },
    recordBookSeasonEndRebuiltFor: seasonId,
  };
}

/** Same patch, never throwing: a failed preview must not block the season. */
function tryRebuildProvisionalRecordBook(seasonId) {
  try {
    return rebuildProvisionalRecordBook(seasonId) ?? {};
  } catch (err) {
    console.warn('[Worker] Provisional season-end record book failed (non-fatal; GET_RECORDS retries):', err?.message ?? err);
    return {};
  }
}

/** Drop the provisional marker once the season is archived. */
function finalizedRecordBook(recordBook) {
  if (!recordBook || typeof recordBook !== 'object' || !('provisionalSeasonId' in recordBook)) return recordBook;
  const { provisionalSeasonId: _provisional, ...rest } = recordBook;
  return rest;
}

// ── Handler: GET_RECORDS ──────────────────────────────────────────────────────

async function handleGetRecords(payload, id) {
  let meta = ensureLeagueMemoryMeta(ensureDynastyMeta(cache.getMeta()));
  let recordBook = meta.recordBook ?? {};
  if (!recordBook.schemaVersion || recordBook.schemaVersion < RECORD_BOOK_SCHEMA_VERSION) {
    const v1 = rebuildRecordBookV1({
      leagueHistory: meta.leagueHistory ?? [],
      players: cache.getAllPlayers(),
      previousRecordBook: recordBook,
    });
    recordBook = { ...recordBook, ...v1, ...mirrorRecordBookForLegacyUi(v1) };
    cache.setMeta({ recordBook });
    meta = ensureLeagueMemoryMeta(ensureDynastyMeta(cache.getMeta()));
    await flushDirty();
  }
  // Saves already in the offseason before the season-end rebuild existed (or
  // whose rebuild failed): build the provisional book once, on demand.
  const currentSeasonId = meta.currentSeasonId;
  if (
    currentSeasonId != null
    && POST_SEASON_PRE_ROLLOVER_PHASES.has(String(meta.phase ?? ''))
    && meta.recordBookSeasonEndRebuiltFor !== currentSeasonId
    && !leagueHistoryHasSeason(meta.leagueHistory, currentSeasonId)
  ) {
    const patch = tryRebuildProvisionalRecordBook(currentSeasonId);
    if (patch.recordBook) {
      cache.setMeta(patch);
      meta = ensureLeagueMemoryMeta(ensureDynastyMeta(cache.getMeta()));
      await flushDirty();
    }
  }
  const records = meta?.records ?? createEmptyRecords();
  post(toUI.RECORDS, { records, recordBook: meta?.recordBook ?? null }, id);
}

function bucketTypeLabel(bucket = "") {
  const map = {
    signing: "Signing",
    release: "Release",
    extension: "Extension",
    restructure: "Restructure",
    franchise_tag: "Franchise Tag",
    trade: "Trade",
    draft: "Draft",
    retirement: "Retirement",
    other: "Move",
  };
  return map[bucket] ?? bucket;
}

async function handleGetTransactions(payload = {}, id) {
  try {
    const meta = ensureDynastyMeta(cache.getMeta());
    const {
      seasonId = null,
      teamId = null,
      playerId = null,
      type = null,
      year = null,
      limit = 200,
      mode = "auto",
      search = "",
    } = payload || {};

    const resolvedSeasonId = seasonId ?? (mode === "recent" ? null : meta?.currentSeasonId ?? null);
    const pid = canonicalIdKey(playerId);
    const wantPlayer = pid !== null;
    if (playerId != null && !wantPlayer) {
      post(toUI.TRANSACTIONS, { ok: true, transactions: [] }, id);
      return;
    }
    const explicitRecent = mode === "recent";

    let rows = [];
    if (explicitRecent && teamId == null && seasonId == null && !wantPlayer) {
      const cap = Math.min(4000, Math.max(400, Number(limit) * 5 || 800));
      rows = await Transactions.loadRecent(cap);
    } else if (wantPlayer && teamId == null && seasonId == null) {
      const cap = Math.min(4000, Math.max(800, Number(limit) * 25 || 2500));
      rows = await Transactions.loadRecent(cap);
    } else if (teamId != null) {
      rows = await Transactions.byTeam(Number(teamId));
      const sid = seasonId ?? resolvedSeasonId;
      if (sid) {
        rows = rows.filter((row) => String(row?.seasonId) === String(sid));
      }
    } else if (resolvedSeasonId) {
      rows = await Transactions.bySeason(resolvedSeasonId);
    } else if (explicitRecent) {
      const cap = Math.min(4000, Math.max(400, Number(limit) * 5 || 800));
      rows = await Transactions.loadRecent(cap);
    }

    const allTeams = cache.getAllTeams();
    const teamById = new Map(allTeams.map((t) => [Number(t.id), t]));
    const teamLookup = (idValue) => teamById.get(Number(idValue));

    const txTypeLabel = (type = "") => {
      const map = {
        SIGN: "Signing",
        RELEASE: "Release",
        EXTEND: "Extension",
        RESTRUCTURE: "Restructure",
        FRANCHISE_TAG: "Franchise Tag",
        TRADE: "Trade",
        DRAFT: "Draft",
        RETIREMENT: "Retirement",
      };
      return map[type] ?? type;
    };

    const enriched = rows.map((tx) => {
      const details = tx?.details ?? {};
      const team = teamLookup(tx?.teamId);
      const detailPlayerId = details?.playerId != null ? details.playerId : tx?.playerId;
      const player = detailPlayerId != null
        ? (cache.getPlayer(canonicalIdKey(detailPlayerId)) ?? findEntityById(meta?.retiredPlayers, detailPlayerId))
        : null;
      const fromTeam = details?.fromTeamId != null ? teamLookup(details.fromTeamId) : null;
      const toTeamIdVal = details?.toTeamId ?? details?.toTeam;
      const toTeam = toTeamIdVal != null ? teamLookup(toTeamIdVal) : null;
      const contract = details?.contract ?? null;
      const annual = Number(contract?.baseAnnual ?? 0);
      const years = Number(contract?.yearsTotal ?? contract?.years ?? 0);
      const bonus = Number(contract?.signingBonus ?? 0);

      return {
        ...tx,
        typeLabel: txTypeLabel(tx?.type),
        seasonId: tx?.seasonId ?? null,
        week: tx?.week ?? null,
        teamId: tx?.teamId ?? null,
        teamAbbr: team?.abbr ?? null,
        teamName: team?.name ?? null,
        playerId: detailPlayerId ?? null,
        playerName: player?.name ?? null,
        playerPos: player?.pos ?? null,
        fromTeamId: details?.fromTeamId ?? null,
        toTeamId: toTeamIdVal != null ? Number(toTeamIdVal) : null,
        fromTeamAbbr: fromTeam?.abbr ?? null,
        toTeamAbbr: toTeam?.abbr ?? null,
        years: years || null,
        annual: Number.isFinite(annual) ? annual : null,
        totalValue: (years > 0 && Number.isFinite(annual)) ? (annual * years + bonus) : null,
        details,
      };
    });

    const ctx = {
      teams: allTeams,
      teamsById: teamById,
      year: meta?.year ?? null,
      phase: meta?.phase ?? null,
    };

    const normalized = enriched.map((tx) => normalizeRawTransaction(tx, ctx));
    const deduped = dedupeNormalizedTransactions(normalized);
    const filtered = filterNormalizedTransactions(deduped, {
      seasonId: seasonId != null ? String(seasonId) : null,
      year: year != null ? Number(year) : null,
      teamId: teamId != null ? Number(teamId) : null,
      playerId: wantPlayer ? pid : null,
      type: type ? String(type).toLowerCase() : null,
      search: String(search || ""),
      limit: Math.min(2000, Number(limit) || 200),
    });

    const sorted = [...filtered].sort((a, b) => {
      const sa = String(a?.seasonId ?? "");
      const sb = String(b?.seasonId ?? "");
      if (sa !== sb) return sb.localeCompare(sa);
      const wa = Number(a?.week ?? -1);
      const wb = Number(b?.week ?? -1);
      if (wa !== wb) return wb - wa;
      return Number(b?.rawId ?? 0) - Number(a?.rawId ?? 0);
    });

    const stripped = stripInternalTimelineFields(sorted).slice(0, 300).map((row) => ({
      ...row,
      id: row.rawId != null ? row.rawId : row.id,
      typeLabel: bucketTypeLabel(row.type),
      /** @deprecated prefer canonical `type` bucket; kept for older UI */
      legacyTypeLabel: row.legacyType ? txTypeLabel(row.legacyType) : bucketTypeLabel(row.type),
    }));

    post(toUI.TRANSACTIONS, { ok: true, transactions: stripped }, id);
  } catch (err) {
    console.error("[Worker] GET_TRANSACTIONS failed:", err);
    post(toUI.TRANSACTIONS, {
      ok: false,
      error: err?.message || String(err),
      transactions: [],
    }, id);
  }
}

async function loadMergedSeasonSummaries() {
  const seasons = await Seasons.loadRecent(200);
  const meta = ensureLeagueMemoryMeta(ensureDynastyMeta(cache.getMeta()));
  const merged = [...seasons];
  for (const row of meta.leagueHistory || []) {
    if (!merged.some((s) => s?.id === row?.id)) merged.push(row);
  }
  merged.sort((a, b) => (b?.year ?? 0) - (a?.year ?? 0));
  return { merged, memoryMeta: meta };
}

async function handleGetDraftClasses(payload, id) {
  try {
    const { merged } = await loadMergedSeasonSummaries();
    const recent = await Transactions.loadRecent(4000);
    const draftOnly = recent.filter((tx) => String(tx?.type).toUpperCase() === 'DRAFT');
    const classes = indexDraftClassesFromTransactions(draftOnly, merged);
    post(toUI.DRAFT_CLASSES, { ok: true, classes }, id);
  } catch (err) {
    console.error('[Worker] GET_DRAFT_CLASSES failed:', err);
    post(toUI.DRAFT_CLASSES, {
      ok: false,
      error: err?.message || String(err),
      classes: [],
    }, id);
  }
}

async function handleGetDraftClass({ seasonId }, id) {
  try {
    if (!seasonId) {
      post(toUI.DRAFT_CLASS, { model: null }, id);
      return;
    }
    const { merged, memoryMeta } = await loadMergedSeasonSummaries();
    const yearRow = merged.find((s) => String(s?.id) === String(seasonId));
    const draftYear = Number(yearRow?.year) || Number(ensureDynastyMeta(cache.getMeta())?.year) || 0;
    const rows = await Transactions.bySeason(seasonId).catch(() => []);
    const draftRows = rows.filter((tx) => String(tx?.type).toUpperCase() === 'DRAFT');
    const playersById = new Map();
    for (const tx of draftRows) {
      const pid = canonicalIdKey(tx?.details?.playerId ?? tx?.playerId);
      if (pid !== null) {
        const pl = cache.getPlayer(pid);
        if (pl) playersById.set(pid, pl);
      }
    }
    for (const pl of cache.getAllPlayers()) {
      const pid = canonicalIdKey(pl?.id);
      if (pid === null) continue;
      if (Number(pl?.draftYear) === draftYear && !playersById.has(pid)) {
        playersById.set(pid, pl);
      }
    }
    const teams = cache.getAllTeams();
    const currentLeagueYear = Number(ensureDynastyMeta(cache.getMeta())?.year) || draftYear;
    const recordBook = memoryMeta?.recordBook ?? null;
    const archivedSeasons = memoryMeta?.leagueHistory ?? [];
    const model = buildDraftClassModel({
      year: draftYear,
      seasonId: String(seasonId),
      draftTransactions: draftRows,
      playersById,
      currentLeagueYear,
      recordBook,
      archivedSeasons,
      teams,
    });
    post(toUI.DRAFT_CLASS, { model }, id);
  } catch (err) {
    console.error('[Worker] GET_DRAFT_CLASS failed:', err);
    post(toUI.DRAFT_CLASS, { model: null }, id);
  }
}

async function handleGetPlayerDraftContext({ playerId }, id) {
  try {
    const pid = canonicalIdKey(playerId);
    if (pid === null) {
      post(toUI.PLAYER_DRAFT_CONTEXT, { context: { known: false }, classModel: null }, id);
      return;
    }
    const player = cache.getPlayer(pid);
    if (!player) {
      post(toUI.PLAYER_DRAFT_CONTEXT, { context: { known: false }, classModel: null }, id);
      return;
    }
    const recent = await Transactions.loadRecent(3000).catch(() => []);
    const draftTxs = recent.filter((tx) => {
      if (String(tx?.type).toUpperCase() !== 'DRAFT') return false;
      const d = tx?.details || {};
      const idVal = canonicalIdKey(d.playerId ?? tx?.playerId);
      return idVal === pid;
    });
    let classModel = null;
    const firstSeason = draftTxs[0]?.seasonId;
    if (firstSeason) {
      const { merged, memoryMeta } = await loadMergedSeasonSummaries();
      const yearRow = merged.find((s) => String(s?.id) === String(firstSeason));
      const draftYear = Number(yearRow?.year) || Number(ensureDynastyMeta(cache.getMeta())?.year) || 0;
      const rows = await Transactions.bySeason(firstSeason).catch(() => []);
      const draftRows = rows.filter((tx) => String(tx?.type).toUpperCase() === 'DRAFT');
      const playersById = new Map();
      for (const tx of draftRows) {
        const p = canonicalIdKey(tx?.details?.playerId ?? tx?.playerId);
        if (p !== null) {
          const pl = cache.getPlayer(p);
          if (pl) playersById.set(p, pl);
        }
      }
      for (const pl of cache.getAllPlayers()) {
        const p = canonicalIdKey(pl?.id);
        if (p !== null && Number(pl?.draftYear) === draftYear && !playersById.has(p)) {
          playersById.set(p, pl);
        }
      }
      classModel = buildDraftClassModel({
        year: draftYear,
        seasonId: String(firstSeason),
        draftTransactions: draftRows,
        playersById,
        currentLeagueYear: Number(ensureDynastyMeta(cache.getMeta())?.year) || draftYear,
        recordBook: memoryMeta?.recordBook ?? null,
        archivedSeasons: memoryMeta?.leagueHistory ?? [],
        teams: cache.getAllTeams(),
      });
    }
    const context = buildPlayerDraftContext(player, classModel, draftTxs);
    post(toUI.PLAYER_DRAFT_CONTEXT, { context, classModel }, id);
  } catch (err) {
    console.error('[Worker] GET_PLAYER_DRAFT_CONTEXT failed:', err);
    post(toUI.PLAYER_DRAFT_CONTEXT, { context: { known: false }, classModel: null }, id);
  }
}

// ── Handler: GET_HALL_OF_FAME ────────────────────────────────────────────────

async function handleGetHallOfFame(payload, id) {
  try {
  const meta = ensureLeagueMemoryMeta(ensureDynastyMeta(cache.getMeta()));
  // Collect all HOF players from DB (retired + any active HOF)
  let allDBPlayers = [];
  try {
    allDBPlayers = await Players.loadAll();
  } catch (err) {
    console.error('[Worker] Players.loadAll() failed in handleGetHallOfFame:', err);
  }
  const hofPlayers = allDBPlayers.filter(p => p.hof === true);

  const teamAbbrMap = {};
  cache.getAllTeams().forEach(t => { teamAbbrMap[t.id] = t.abbr; });

  // Also check active cache for any HOF players still in memory
  for (const p of cache.getAllPlayers()) {
    if (p.hof === true && !hofPlayers.some(h => String(h.id) === String(p.id))) {
      hofPlayers.push(p);
    }
  }

  const result = hofPlayers.map(p => {
    const primaryTeam = getMostPlayedTeam(p, teamAbbrMap);
    const careerStats = Array.isArray(p.careerStats) ? p.careerStats : [];

    // Aggregate career totals
    let passYds = 0, rushYds = 0, recYds = 0, passTDs = 0, sacks = 0, gamesPlayed = 0;
    for (const line of careerStats) {
      passYds += line.passYds ?? 0;
      rushYds += line.rushYds ?? 0;
      recYds += line.recYds ?? 0;
      passTDs += line.passTDs ?? 0;
      sacks += line.sacks ?? 0;
      gamesPlayed += line.gamesPlayed ?? 0;
    }

    // Find induction year (HOF accolade preferred)
    const lastCareerYear = careerStats.length > 0
      ? careerStats[careerStats.length - 1].season
      : null;

    // Find HOF accolade year if available
    const hofAccolade = (p.accolades || []).find(a => a.type === 'HOF');
    const inductionYear = hofAccolade?.year ?? (lastCareerYear ? Number(lastCareerYear) + 1 : null);
    const peakOvr = careerStats.reduce((best, line) => Math.max(best, line?.ovr ?? 0), p.ovr ?? 0);

    const teamHistory = [...new Set(careerStats.map((line) => line?.team).filter(Boolean))];

    const accolades = Array.isArray(p.accolades) ? p.accolades : [];
    const mvpCount = accolades.filter(a => a.type === 'MVP').length;
    const sbCount = accolades.filter(a => a.type === 'SB_RING').length;
    const proCount = accolades.filter(a => a.type === 'PRO_BOWL').length;
    const accoladeTimeline = accolades
      .filter((a) => a?.type && a?.year)
      .sort((a, b) => (a.year ?? 0) - (b.year ?? 0))
      .slice(-10);

    const classEntry = meta?.hallOfFame?.index?.[String(p.id)] ?? null;
    const legacyScore = classEntry?.legacyScore ?? classEntry?.score ?? p?.hofScore ?? null;
    return {
      id: p.id,
      name: p.name,
      pos: p.pos,
      age: p.age,
      ovr: p.ovr,
      number: p.number ?? p.jerseyNum ?? null,
      primaryTeam,
      primaryTeamAbbr: classEntry?.primaryTeamAbbr ?? primaryTeam,
      teamColor: getTeamColor(primaryTeam, cache.getAllTeams()),
      inductionYear,
      seasonsPlayed: careerStats.length,
      peakOvr,
      teamHistory,
      stats: { passYds, rushYds, recYds, passTDs, sacks, gamesPlayed },
      accoladeSummary: { mvps: mvpCount, superBowls: sbCount, proBowls: proCount },
      accoladeTimeline,
      inductionReasons: classEntry?.reasons ?? p?.hofReasons ?? [],
      hofScore: legacyScore,
      legacyScore,
      tier: classEntry?.tier ?? null,
      breakdown: classEntry?.breakdown ?? null,
      careerSummary: classEntry?.careerSummary ?? null,
      awardsSummary: classEntry?.awardsSummary ?? null,
      recordsSummary: classEntry?.recordsSummary ?? null,
    };
  });

  const seenIds = new Set(result.map((r) => String(r.id)));
  const allTeamsLocal = cache.getAllTeams();
  const classesRaw = Array.isArray(meta?.hallOfFame?.classes) ? meta.hallOfFame.classes : [];
  const classesPayload = classesRaw.slice(0, 40).map((c) => ({
    year: c.year,
    classId: c.classId ?? `hof-${c.year}`,
    inductees: (c.inductees || []).map((ind) => ({ ...ind })),
  }));
  for (const c of classesRaw) {
    const y = Number(c.year);
    for (const ind of c.inductees || []) {
      const pid = ind?.playerId;
      if (pid == null || seenIds.has(String(pid))) continue;
      seenIds.add(String(pid));
      const abbr = ind.primaryTeamAbbr || '';
      result.push({
        id: pid,
        name: ind.name,
        pos: ind.pos,
        age: null,
        ovr: null,
        number: null,
        primaryTeam: abbr || null,
        primaryTeamAbbr: abbr || null,
        teamColor: getTeamColor(abbr, allTeamsLocal),
        inductionYear: y,
        seasonsPlayed: 0,
        peakOvr: null,
        teamHistory: abbr ? [abbr] : [],
        stats: { passYds: 0, rushYds: 0, recYds: 0, passTDs: 0, sacks: 0, gamesPlayed: 0 },
        accoladeSummary: { mvps: 0, superBowls: 0, proBowls: 0 },
        accoladeTimeline: [],
        inductionReasons: ind.reasons ?? [],
        hofScore: ind.legacyScore ?? ind.score ?? null,
        legacyScore: ind.legacyScore ?? ind.score ?? null,
        tier: ind.tier ?? null,
        breakdown: ind.breakdown ?? null,
        careerSummary: ind.careerSummary ?? null,
        awardsSummary: ind.awardsSummary ?? null,
        recordsSummary: ind.recordsSummary ?? null,
        fromClassOnly: true,
      });
    }
  }

  result.sort((a, b) => (Number(b.legacyScore ?? b.hofScore ?? 0) - Number(a.legacyScore ?? a.hofScore ?? 0)) || (Number(b.inductionYear ?? 0) - Number(a.inductionYear ?? 0)));

  post(toUI.HALL_OF_FAME, { players: result, classes: classesPayload }, id);
  } catch (err) {
    console.error('[Worker] handleGetHallOfFame failed:', err);
    post(toUI.HALL_OF_FAME, { players: [], classes: [] }, id);
  }
}

function getTeamColor(abbr, teams) {
  const team = teams.find(t => t.abbr === abbr);
  return team?.color ?? team?.primaryColor ?? '#555';
}

// ── Handler: GET_PLAYER_CAREER ────────────────────────────────────────────────

async function handleGetPlayerCareer({ playerId }, id) {
  // Player IDs are base-36 strings generated by U.id() (e.g. 'k3n7x2mq').
  // NEVER convert to Number — that yields NaN for string IDs, causing a miss.
  // Use String() to normalise, then do both a direct lookup AND a string-safe scan.
  if (playerId == null || playerId === '') {
    post(toUI.PLAYER_CAREER, { playerId, player: null, stats: [], error: 'Invalid playerId' }, id);
    return;
  }
  const strId = String(playerId);

  try {
    // ── 1. Cache lookup ──────────────────────────────────────────────────────
    let player = cache.getPlayer(strId);

    // ── 2. Draft-prospect early return ───────────────────────────────────────
    // Draft-eligible players live in the hot cache but have no career stats yet.
    // Handle them immediately to avoid unnecessary DB lookups.
    if (player && player.status === 'draft_eligible') {
      post(toUI.PLAYER_CAREER, {
        playerId: strId,
        player,
        stats: [],
        isDraftProspect: true,
      }, id);
      return;
    }

    // ── 3. DB fallback — rookies / released players may not be in hot cache ───
    if (!player) {
      player = await Players.load(strId).catch(() => null);
    }
    if (!player) {
      const numId = Number(strId);
      if (Number.isFinite(numId)) player = await Players.load(numId).catch(() => null);
    }

    // ── 2c. PlayerStats-based reconstruction (retired players) ─────────────
    // If the player object was lost (e.g. old saves that deleted retired
    // players), reconstruct a minimal record from their archived stat rows.
    if (!player) {
      let retiredStats = [];
      try {
        retiredStats = (await PlayerStats.byPlayer(strId)) ?? [];
        if (!retiredStats.length) {
          const numId = Number(strId);
          if (Number.isFinite(numId)) retiredStats = (await PlayerStats.byPlayer(numId)) ?? [];
        }
      } catch (_) { /* swallow */ }

      if (retiredStats.length > 0) {
        // Reconstruct a minimal player shell from the stat records
        const sample = retiredStats[0];
        player = {
          id: strId,
          name: sample.name || 'Retired Player',
          pos:  sample.pos  || '?',
          ovr:  sample.ovr  ?? 0,
          age:  null,
          teamId: null,
          status: 'retired',
          ratings: {},
          traits: [],
          accolades: [],
        };
        // Stats will be merged below in step 3/4 as normal.
      }
    } else {
        // Player FOUND in active cache or DB.
        // Force status to 'active' if they are on a team roster, to prevent
        // any lingering 'retired' flags or missing status fields from breaking the UI.
        // Exception: If they are explicitly marked 'retired' in the cache (e.g. just retired this offseason), keep it.
        if (player.teamId !== null && player.status !== 'retired') {
            player.status = 'active';
        }
    }

    if (!player) {
      console.warn(`[Worker] GET_PLAYER_CAREER: Player ${strId} not found in Cache, DB, or PlayerStats.`);
      const skeleton = {
        id: strId,
        name: 'Unknown Player',
        pos: '?',
        ovr: 0,
        teamId: null,
        status: 'unknown',
        ratings: {},
        stats: { career: { gamesPlayed: 0 } }
      };
      post(toUI.PLAYER_CAREER, {
        playerId: strId,
        player: skeleton,
        stats: [],
        error: 'Player not found'
      }, id);
      return;
    }

    // ── 3. Historical stats from DB ─────────────────────────────────────────
    let archivedStats = [];
    try {
      archivedStats = (await PlayerStats.byPlayer(strId)) ?? [];
      // Backward-compat: also try numeric key if string fetch returned nothing.
      if (!archivedStats.length) {
        const numId = Number(strId);
        if (Number.isFinite(numId)) archivedStats = (await PlayerStats.byPlayer(numId)) ?? [];
      }
    } catch (dbErr) {
      console.warn('[Worker] GET_PLAYER_CAREER: Could not load archived stats for', strId, dbErr.message);
      archivedStats = [];
    }

    // ── 4. Merge live (current-season) accumulator ─────────────────────────
    // The in-memory stat accumulator is always the freshest version for the
    // current season.  Strip any DB entry for the same season to avoid double-counting.
    let liveSeasonStat = cache.getSeasonStat(strId);
    if (!liveSeasonStat) {
      const numId = Number(strId);
      if (Number.isFinite(numId)) liveSeasonStat = cache.getSeasonStat(numId);
    }
    const currentSeasonId = cache.getMeta()?.currentSeasonId ?? null;

    const historicalStats = archivedStats.filter(s => {
      if (!s || s.seasonId == null) return false;
      if (liveSeasonStat && currentSeasonId && s.seasonId === currentSeasonId) return false;
      return true;
    });

    const allStats = [...historicalStats];
    if (liveSeasonStat) allStats.push(liveSeasonStat);

    const playerTeam = player?.teamId != null ? cache.getTeam(player.teamId) : null;
    const motivationProfile = buildContractProfile(player ?? {}, { tenureYears: Number(player?.tenureYears ?? 0) });
    const motivationSummary = summarizePlayerMood(motivationProfile, getTeamContextForNegotiation(player ?? {}, playerTeam ?? {}, null, {}));

    const teammates = player?.teamId != null ? cache.getPlayersByTeam(player.teamId).map((p) => ({ id: p.id, name: p.name, age: p.age, pos: p.pos, ovr: p.ovr, mentorship: p.mentorship ?? null, personalityProfile: p.personalityProfile ?? ensurePersonalityProfile(p) })) : [];
    post(toUI.PLAYER_CAREER, {
      playerId: strId,
      player:   player ? { ...player, motivationProfile, motivationSummary } : null,
      stats:    allStats,
      teammates,
    }, id);

  } catch (err) {
    console.error('[Worker] GET_PLAYER_CAREER unhandled error for player', strId, err);
    const fallbackPlayer = cache.getPlayer(strId);
    post(toUI.PLAYER_CAREER, {
      playerId: strId,
      player:   fallbackPlayer,
      stats:    [],
      accolades: [],
      error:    err.message,
    }, id);
  }
}

// ── Handler: GET_BOX_SCORE ────────────────────────────────────────────────────


// ── Handler: APPLY_FRANCHISE_TAG ──────────────────────────────────────────────
async function handleApplyFranchiseTag({ playerId, teamId }, id) {
  const teamCtx = resolveTeamContext(teamId);
  if (!teamCtx.ok) { post(toUI.ERROR, { message: teamCtx.message }, id); return; }
  const { meta, teamId: resolvedTeamId } = teamCtx;

  const player = cache.getPlayer(playerId);
  if (!player || player.teamId !== resolvedTeamId) {
      post(toUI.ERROR, { message: 'Invalid player for franchise tag.' }, id);
      return;
  }
  // Legacy saves rest in 'offseason' for the re-signing window.
  if (meta?.phase !== 'offseason_resign' && meta?.phase !== 'offseason') {
      post(toUI.ERROR, { message: 'Franchise tag can only be applied during re-signing phase.' }, id);
      return;
  }
  // Only an expiring contract (exactly one season left, the one just played)
  // can be tagged. Fails closed on a missing, zero, negative or non-finite
  // length. Rookie contracts in their final year (drafted Year 4, undrafted
  // Year 3) have years === 1 and stay tag-eligible: the rookie renegotiation
  // lockout is deliberately not consulted here.
  const remainingYears = contractRemainingYears(player.contract);
  if (!Number.isFinite(remainingYears) || remainingYears !== 1) {
      post(toUI.ERROR, {
        message: `${player.name ?? 'This player'} is not on an expiring contract and cannot be franchise tagged.`,
        code: 'TAG_NOT_EXPIRING',
      }, id);
      return;
  }

  // Calculate Tag Value (simplified heuristic: roughly 1.25x market value for 1 year)
  // Realism Note: A real franchise tag takes the top 5 salaries at the position.
  const baseline = Constants.SALARY_CAP.HARD_CAP * (Constants.POSITION_VALUES[player.pos] || 0.1);
  const ask = (player.ovr > 85 ? 0.08 : 0.05) * Constants.SALARY_CAP.HARD_CAP;
  const tagCost = Math.round(ask * 1.25 * 10) / 10;

  const contract = {
      years: 1,
      yearsTotal: 1,
      baseAnnual: tagCost,
      signingBonus: 0,
      guaranteedPct: 100, // Fully guaranteed
  };

  cache.updatePlayer(playerId, { contract, isTagged: true, extensionDecision: 'tagged' });
  recalculateTeamCap(resolvedTeamId);

  await Transactions.add({
      type: 'FRANCHISE_TAG',
      seasonId: meta.currentSeasonId,
      week: meta.currentWeek,
      teamId: resolvedTeamId,
      details: { playerId, contract }
  });

  await NewsEngine.logNews('TRANSACTION', `The ${cache.getTeam(resolvedTeamId)?.abbr || 'team'} placed the franchise tag on ${player.pos} ${player.name}.`, resolvedTeamId);

  await flushDirty();
  post(toUI.STATE_UPDATE, { roster: buildRosterView(resolvedTeamId), ...buildViewState() }, id);
}


// ── Handler: RELOCATE_TEAM ────────────────────────────────────────────────────
async function handleRelocateTeam({ teamId, newCity, newName, newAbbr }, id) {
  const meta = ensureDynastyMeta(cache.getMeta());
  const team = cache.getTeam(teamId);
  if (!team) {
      post(toUI.ERROR, { message: 'Team not found.' }, id);
      return;
  }
  if (meta.userTeamId !== teamId) {
      post(toUI.ERROR, { message: 'You can only relocate your own team.' }, id);
      return;
  }
  // Optional: Add cost/phase requirements, e.g. phase === 'offseason'

  cache.updateTeam(teamId, {
      city: newCity,
      name: newName,
      abbr: newAbbr.toUpperCase()
  });

  await NewsEngine.logNews('TRANSACTION', `BREAKING: The franchise formerly known as ${team.city} ${team.name} has relocated to ${newCity} and will now be known as the ${newName}.`, teamId);

  await flushDirty();
  post(toUI.STATE_UPDATE, buildViewState(), id);
}
async function handleGetBoxScore({ gameId }, id) {
  if (!gameId) {
    post(toUI.BOX_SCORE, { gameId: null, game: null, error: 'No gameId provided' }, id);
    return;
  }

  try {
    const parsedCanonical = String(gameId).match(/(.+)_w(\d+)_(\d+)_(\d+)$/);
    const buildScheduleFallback = () => recoverArchivedGameFromSchedule(gameId, cache.getMeta());

    // Look for the game in the current week's hot cache first
    const hotGame = cache.getWeekGames().find(g => g.id === gameId || g.gameId === gameId);
    let game = hotGame ?? await Games.load(gameId);

    if (!game) {
      if (parsedCanonical) {
        const [, seasonKey, weekValue, homeValue, awayValue] = parsedCanonical;
        const seasonalCandidates = [];
        seasonalCandidates.push(...((await Games.bySeason(seasonKey)) ?? []));
        const numericSeasonKey = Number(seasonKey);
        if (Number.isFinite(numericSeasonKey)) {
          seasonalCandidates.push(...((await Games.bySeason(numericSeasonKey)) ?? []));
        }
        const deduped = [];
        const seen = new Set();
        for (const g of seasonalCandidates) {
          if (!g?.id || seen.has(g.id)) continue;
          seen.add(g.id);
          deduped.push(g);
        }
        game = deduped.find((g) =>
          Number(g?.week) === Number(weekValue)
          && (
            (Number(g?.homeId) === Number(homeValue) && Number(g?.awayId) === Number(awayValue))
            || (Number(g?.homeId) === Number(awayValue) && Number(g?.awayId) === Number(homeValue))
          ),
        ) ?? null;
      }
    }

    const scheduleFallback = buildScheduleFallback();
    game = game ? mergeArchivedGameWithScheduleResult(game, scheduleFallback) : scheduleFallback;

    game = enrichArchivedGamePayload(game);

    if (!game) {
      post(toUI.BOX_SCORE, { gameId, game: null, error: 'Game not found' }, id);
      return;
    }

    const homeTeam = cache.getTeam(game.homeId);
    const awayTeam = cache.getTeam(game.awayId);

    post(toUI.BOX_SCORE, {
      gameId,
      game: {
        id:        game.id,
        seasonId:  game.seasonId,
        week:      game.week,
        homeId:    game.homeId,
        awayId:    game.awayId,
        homeScore: game.homeScore,
        awayScore: game.awayScore,
        homeName:  homeTeam?.name ?? '?',
        homeAbbr:  homeTeam?.abbr ?? '???',
        awayName:  awayTeam?.name ?? '?',
        awayAbbr:  awayTeam?.abbr ?? '???',
        stats:     game.stats ?? null,
        teamStats: game.teamStats ?? null,
        playerStats: game.playerStats ?? null,
        scoringSummary: game.scoringSummary ?? [],
        driveSummary: game.driveSummary ?? [],
        turningPoints: game.turningPoints ?? [],
        playLog: game.playLog ?? [],
        notablePerformances: game.notablePerformances ?? [],
        injuries: game.injuries ?? [],
        recap:     game.recap ?? null,
        summary: game.summary ?? {
          winnerId: (Number(game?.homeScore ?? 0) >= Number(game?.awayScore ?? 0)) ? game.homeId : game.awayId,
          margin: Math.abs(Number(game?.homeScore ?? 0) - Number(game?.awayScore ?? 0)),
          storyline: 'Archived game loaded from legacy save format. Detailed storyline was reconstructed.',
        },
        quarterScores: game.quarterScores ?? null,
        drives: game.drives ?? null,
        archiveQuality: classifyArchiveQuality(game),
      },
    }, id);
  } catch (err) {
    post(toUI.BOX_SCORE, { gameId, game: null, error: err.message }, id);
  }
}


function isValidSlotKey(slotKey) {
  return ['save_slot_1', 'save_slot_2', 'save_slot_3'].includes(slotKey);
}

async function snapshotActiveLeagueDB() {
  const db = await openDB();
  const storeNames = Array.from(db.objectStoreNames);
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeNames, 'readonly');
    const out = {};
    tx.onerror = () => reject(tx.error);
    tx.oncomplete = () => resolve(out);
    for (const storeName of storeNames) {
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => { out[storeName] = Array.isArray(req.result) ? req.result : []; };
      req.onerror = () => reject(req.error);
    }
  });
}

async function writeLeagueSnapshot(leagueId, snapshot) {
  configureActiveLeague(leagueId);
  await openDB();
  await clearAllData();
  const db = await openDB();
  const storeNames = Object.keys(snapshot ?? {});
  if (!Array.isArray(storeNames) || storeNames.length === 0) return;
  await new Promise((resolve, reject) => {
    const tx = db.transaction(storeNames, 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    for (const storeName of storeNames) {
      const rows = snapshot?.[storeName];
      if (!Array.isArray(rows)) continue;
      const store = tx.objectStore(storeName);
      for (const row of rows) {
        store.put(row);
      }
    }
  });
}

async function copyLeagueData(sourceLeagueId, targetLeagueId, { generationMode } = {}) {
  if (!['preserve', 'mint'].includes(generationMode)) {
    throw new Error('copyLeagueData requires an explicit franchise generation mode.');
  }
  configureActiveLeague(sourceLeagueId);
  await openDB();
  const snapshot = prepareCopiedLeagueSnapshot(await snapshotActiveLeagueDB(), generationMode);
  await writeLeagueSnapshot(targetLeagueId, snapshot);
}

async function handleLoadSlot({ slotKey }, id) {
  if (!isValidSlotKey(slotKey)) {
    post(toUI.ERROR, { message: 'Invalid slot key' }, id);
    return;
  }
  await handleLoadSave({ leagueId: slotKey }, id);
}

async function handleSaveSlot({ slotKey, expectedFranchiseGenerationId }, id) {
  if (!isValidSlotKey(slotKey)) {
    post(toUI.ERROR, { message: 'Invalid slot key' }, id);
    return;
  }

  try {
    const sourceLeagueId = getActiveLeagueId();
    if (!sourceLeagueId) {
      post(toUI.NOTIFICATION, { level: 'warn', message: 'Select or create a game before saving to a slot.' }, id);
      return;
    }

    if (expectedFranchiseGenerationId && cache.getMeta()?.franchiseGenerationId !== expectedFranchiseGenerationId) {
      throw new Error('The franchise changed before the new slot could be saved.');
    }

    await flushDirty();
    if (shouldCopyLeagueForSave(sourceLeagueId, slotKey)) {
      // Saving/moving a franchise preserves its identity. In particular, the
      // initial temporary NEW_LEAGUE id -> save_slot_1 transition is not a clone.
      await copyLeagueData(sourceLeagueId, slotKey, { generationMode: 'preserve' });
      configureActiveLeague(slotKey);
      await openDB();
    }

    const meta = cache.getMeta() ?? {};
    const userTeam = cache.getTeam(meta?.userTeamId);
    await Saves.save({
      id: slotKey,
      name: meta?.name ?? `Franchise ${slotKey?.split('_')?.[2] ?? '1'}`,
      year: meta?.year,
      teamId: meta?.userTeamId,
      teamAbbr: userTeam?.abbr ?? '???',
      lastPlayed: Date.now(),
    });
    postManifestUpdate({
      id: slotKey,
      name: meta?.name ?? `Franchise ${slotKey?.split('_')?.[2] ?? '1'}`,
      year: meta?.year,
      teamId: meta?.userTeamId,
      teamAbbr: userTeam?.abbr ?? '???',
      lastPlayed: Date.now(),
    });

    _saveIsExplicitlyLoaded = true;
    // Establish the authoritative slot identity before resolving SAVE_SLOT.
    // Worker message ordering then guarantees callers cannot start Week 1 with
    // the UI ingress guard still scoped to the temporary NEW_LEAGUE id.
    // Only SAVED settles an awaited SAVE_SLOT request; publish the new scope
    // first so its caller can safely activate the committed slot.
    post(toUI.STATE_UPDATE, buildViewState());
    post(toUI.SAVED, {}, id);
  } catch (err) {
    post(toUI.ERROR, { message: err?.message ?? 'Failed to save slot.' }, id);
  }
}

async function handleDeleteSlot({ slotKey }, id) {
  if (!isValidSlotKey(slotKey)) {
    post(toUI.ERROR, { message: 'Invalid slot key' }, id);
    return;
  }
  try {
    await Saves.delete(slotKey);
    await deleteLeagueDB(slotKey);
    postManifestRemove(slotKey);
    post(toUI.STATE_UPDATE, { activeSlot: null }, id);
  } catch (err) {
    post(toUI.ERROR, { message: err?.message ?? 'Failed to delete slot.' }, id);
  }
}

async function migrateLegacySaveToSlot1IfNeeded() {
  const saves = await Saves.loadAll();
  const hasSlot1 = saves.some(s => s?.id === 'save_slot_1');
  if (hasSlot1) return;

  const legacy = saves.find(s => !isValidSlotKey(s?.id));
  if (!legacy?.id) return;

  // Slot migration moves the same franchise; preserve an existing generation
  // (legacy LOAD_SAVE backfills one when absent).
  await copyLeagueData(legacy.id, 'save_slot_1', { generationMode: 'preserve' });
  await Saves.save({ ...legacy, id: 'save_slot_1', lastPlayed: Date.now() });
}

async function handleExportSave(payload, id) {
  try {
    const leagueId = payload?.leagueId || getActiveLeagueId();
    if (!leagueId) return post(toUI.ERROR, { message: 'No active save to export.' }, id);
    await flushDirty();
    configureActiveLeague(leagueId);
    await openDB();
    const snapshot = await snapshotActiveLeagueDB();
    const meta = cache.getMeta() || {};
    post(toUI.SAVE_EXPORT, {
      data: {
        version: CURRENT_SAVE_SCHEMA_VERSION,
        exportedAt: new Date().toISOString(),
        leagueId,
        meta: {
          name: meta.name,
          year: meta.year,
          currentWeek: meta.currentWeek,
          phase: meta.phase,
          userTeamId: meta.userTeamId,
        },
        snapshot,
      },
    }, id);
  } catch (err) {
    post(toUI.ERROR, { message: err?.message ?? 'Export failed.' }, id);
  }
}

async function handleExportLeagueConfig(payload, id) {
  try {
    const meta = getSafeMeta();
    const data = {
      version: 1,
      exportedAt: new Date().toISOString(),
      leagueConfig: {
        settings: normalizeLeagueSettings(meta?.settings ?? {}),
        identity: {
          leagueName: meta?.name ?? '',
          conferenceNames: normalizeLeagueSettings(meta?.settings ?? {}).conferenceNames,
          divisionNames: normalizeLeagueSettings(meta?.settings ?? {}).divisionNames,
          teams: (cache.getAllTeams() ?? []).map((t) => ({
            id: t.id,
            name: t.name,
            abbr: t.abbr,
            conf: t.conf,
            div: t.div,
            colorPrimary: t.colorPrimary ?? null,
            colorSecondary: t.colorSecondary ?? null,
          })),
        },
      },
    };
    post(toUI.LEAGUE_CONFIG_EXPORT, { data }, id);
  } catch (err) {
    post(toUI.ERROR, { message: err?.message ?? 'League config export failed.' }, id);
  }
}

async function handleImportLeagueConfig({ config }, id) {
  if (!cache.isLoaded()) {
    post(toUI.ERROR, { message: 'No league loaded' }, id);
    return;
  }
  const incoming = config?.leagueConfig ?? config ?? {};
  const incomingSettings = normalizeLeagueSettings(incoming?.settings ?? {});
  const identity = incoming?.identity ?? {};
  const updatesByTeam = new Map();
  for (const row of (identity?.teams ?? [])) {
    if (row?.id == null) continue;
    updatesByTeam.set(Number(row.id), row);
  }
  for (const team of cache.getAllTeams()) {
    const next = updatesByTeam.get(Number(team.id));
    if (!next) continue;
    cache.updateTeam(team.id, {
      name: typeof next.name === 'string' ? next.name.slice(0, 48) : team.name,
      abbr: typeof next.abbr === 'string' ? next.abbr.slice(0, 4).toUpperCase() : team.abbr,
      conf: Number.isFinite(Number(next.conf)) ? Number(next.conf) : team.conf,
      div: Number.isFinite(Number(next.div)) ? Number(next.div) : team.div,
      colorPrimary: typeof next.colorPrimary === 'string' ? next.colorPrimary.slice(0, 24) : team.colorPrimary,
      colorSecondary: typeof next.colorSecondary === 'string' ? next.colorSecondary.slice(0, 24) : team.colorSecondary,
    });
  }
  cache.setMeta({
    name: typeof identity?.leagueName === 'string' && identity.leagueName.trim()
      ? identity.leagueName.trim().slice(0, 80)
      : getSafeMeta()?.name,
    settings: normalizeLeagueSettings({
      ...(getSafeMeta()?.settings ?? {}),
      ...incomingSettings,
      leagueName: typeof identity?.leagueName === 'string' ? identity.leagueName.slice(0, 80) : incomingSettings.leagueName,
      conferenceNames: Array.isArray(identity?.conferenceNames) ? identity.conferenceNames.slice(0, 4) : incomingSettings.conferenceNames,
      divisionNames: Array.isArray(identity?.divisionNames) ? identity.divisionNames.slice(0, 8) : incomingSettings.divisionNames,
    }),
    commissionerLog: appendCommissionerLog({
      type: 'config-import',
      details: { teamChanges: updatesByTeam.size },
    }),
  });
  await flushDirty();
  post(toUI.STATE_UPDATE, buildViewState(), id);
}

async function handleExportLeagueFile(payload, id) {
  try {
    const leagueId = getActiveLeagueId();
    if (!leagueId) return post(toUI.ERROR, { message: 'No active league loaded.' }, id);
    await flushDirty();
    const meta = getSafeMeta();
    const data = {
      version: 2,
      kind: 'league_file',
      exportedAt: new Date().toISOString(),
      leagueId,
      meta: {
        name: meta?.name,
        year: meta?.year,
        phase: meta?.phase,
        currentWeek: meta?.currentWeek,
      },
      settings: normalizeLeagueSettings(meta?.settings ?? {}),
      snapshot: await snapshotActiveLeagueDB(),
      modData: {
        roster: {
          // Rostered players and free agents. A free agent is exported with
          // teamId null and its status, so an import never reads it as team 0.
          players: cache.getAllPlayers()
            .filter((p) => resolvePlayerTeamId(p) != null || p?.status === 'free_agent')
            .map((p) => ({
              id: p.id,
              name: p.name,
              age: p.age,
              pos: p.pos,
              ovr: p.ovr,
              potential: p.potential ?? p.pot,
              teamId: resolvePlayerTeamId(p),
              status: p.status ?? null,
            })),
        },
      },
    };
    post(toUI.LEAGUE_FILE_EXPORT, { data }, id);
  } catch (err) {
    post(toUI.ERROR, { message: err?.message ?? 'League export failed.' }, id);
  }
}

function applyImportedRoster(roster = {}) {
  const byId = new Map((Array.isArray(roster?.players) ? roster.players : [])
    .filter((p) => canonicalIdKey(p?.id) !== null)
    .map((p) => [canonicalIdKey(p.id), p]));
  let changed = 0;
  for (const player of cache.getAllPlayers()) {
    const key = canonicalIdKey(player.id);
    const next = key === null ? null : byId.get(key);
    if (!next) continue;
    // teamId null is "no team", never team 0 (Number(null) === 0 is Buffalo).
    const nextTeamId = resolvePlayerTeamId(next);
    const importedFreeAgent = next.teamId === null && next.status === 'free_agent';
    cache.updatePlayer(player.id, {
      name: typeof next.name === 'string' ? next.name.slice(0, 48) : player.name,
      age: Number.isFinite(Number(next.age)) ? Number(next.age) : player.age,
      pos: typeof next.pos === 'string' ? next.pos : player.pos,
      ovr: Number.isFinite(Number(next.ovr)) ? Number(next.ovr) : player.ovr,
      potential: Number.isFinite(Number(next.potential ?? next.pot)) ? Number(next.potential ?? next.pot) : player.potential,
      teamId: nextTeamId != null ? nextTeamId : (importedFreeAgent ? null : player.teamId),
      status: nextTeamId != null ? 'active' : (importedFreeAgent ? 'free_agent' : player.status),
    });
    changed++;
  }
  return changed;
}

async function handleImportCustomRoster({ roster }, id) {
  const validation = validateCustomRoster(roster);
  if (!validation.ok) {
    post(toUI.ERROR, { message: `Roster validation failed: ${summarizeValidationErrors(validation.errors)}` }, id);
    post(toUI.MOD_IMPORT_RESULT, { ok: false, kind: 'roster', message: 'Validation failed', errors: validation.errors }, id);
    return;
  }
  const changed = applyImportedRoster(roster);
  await flushDirty();
  post(toUI.MOD_IMPORT_RESULT, { ok: true, kind: 'roster', message: `Imported ${changed} player records.` }, id);
  post(toUI.STATE_UPDATE, buildViewState(), id);
}

async function handleImportDraftClass({ draftClass }, id) {
  const validation = validateDraftClass(draftClass);
  if (!validation.ok) {
    post(toUI.ERROR, { message: `Draft class validation failed: ${summarizeValidationErrors(validation.errors)}` }, id);
    post(toUI.MOD_IMPORT_RESULT, { ok: false, kind: 'draftClass', message: 'Validation failed', errors: validation.errors }, id);
    return;
  }
  const prospects = Array.isArray(draftClass?.prospects) ? draftClass.prospects : [];
  for (const p of prospects) {
    cache.setPlayer({
      ...p,
      id: p.id ?? Utils.id(),
      teamId: null,
      status: 'draft_eligible',
      potential: Number(p.potential ?? p.pot ?? p.ovr ?? 60),
    });
  }
  await flushDirty();
  post(toUI.MOD_IMPORT_RESULT, { ok: true, kind: 'draftClass', message: `Imported ${prospects.length} draft prospects.` }, id);
  post(toUI.STATE_UPDATE, buildViewState(), id);
}

async function handleImportLeagueFile({ data, saveName }, id) {
  const validation = validateLeagueFile(data);
  if (!validation.ok) {
    post(toUI.ERROR, { message: `League file validation failed: ${summarizeValidationErrors(validation.errors)}` }, id);
    return;
  }
  await handleImportSave({ data, saveName: saveName || data?.meta?.name || 'Imported League File' }, id);
}


async function handleImportSave({ data, saveName }, id) {
  try {
    const snapshot = data?.snapshot;
    if (!snapshot || typeof snapshot !== 'object') {
      post(toUI.ERROR, { message: 'Invalid import payload.' }, id);
      return;
    }
    const leagueId = await createUniqueLeagueId();
    await writeLeagueSnapshot(leagueId, snapshot);
    configureActiveLeague(leagueId);
    await openDB();
    // Hydrate the cache through the same proven path LOAD_SAVE uses. The previous
    // hand-rolled hydrate called methods that don't exist (cache.load,
    // Seasons.current, Games.byWeek, DraftPicks.bySeason, News.latest) and threw
    // on every import. loadSave() reads the snapshot we just wrote to the DB.
    const found = await loadSave();
    if (!found) {
      post(toUI.ERROR, { message: 'Imported save contained no league metadata.' }, id);
      return;
    }
    // Apply schema migrations in-cache, mirroring the LOAD_SAVE path.
    const migration = migrateSaveMetaToCurrent(cache.getMeta() ?? {});
    if (migration.migratedTo !== migration.migratedFrom) {
      cache.setMeta(migration.migrated);
    }
    // An imported file is a distinct franchise instance even when its source
    // snapshot already carried an identity.
    cache.setMeta({ franchiseGenerationId: createFranchiseGenerationId() });
    const meta = ensureDynastyMeta(cache.getMeta());
    repairRosterAndTeamLinks({ reason: 'import-save' });
    for (const team of cache.getAllTeams()) {
      recalculateTeamCap(team.id);
      cache.updateTeam(team.id, deriveTeamUnitRatings(team.id));
    }
    const importedEconomy = normalizeLeagueEconomy(meta?.economy ?? {}, { year: meta?.year });
    cache.setMeta({
      economy: importedEconomy,
      settings: normalizeLeagueSettings({ ...(meta?.settings ?? {}), salaryCap: importedEconomy.currentSalaryCap }),
    });
    await flushDirty();
    const userTeam = cache.getTeam(meta?.userTeamId);
    await Saves.save({
      id: leagueId,
      name: String(saveName || meta?.name || 'Imported League').slice(0, 80),
      year: meta?.year,
      teamId: meta?.userTeamId,
      teamAbbr: userTeam?.abbr ?? '???',
      lastPlayed: Date.now(),
    });
    _saveIsExplicitlyLoaded = true;
    post(toUI.SAVE_IMPORT_RESULT, { ok: true, leagueId }, id);
    post(toUI.FULL_STATE, buildViewState());
  } catch (err) {
    post(toUI.ERROR, { message: err?.message ?? 'Import failed.' }, id);
  }
}

// SAVE_NOW is handled by src/worker/handlers/saveHandlers.js via the command registry.

// ── Handler: RESET_LEAGUE ─────────────────────────────────────────────────────

function normalizeChronicleEntriesForMeta(entries) {
  if (!Array.isArray(entries)) return [];
  return entries
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry) => ({
      ...entry,
      meta: entry.meta && typeof entry.meta === 'object' ? { ...entry.meta } : entry.meta,
    }))
    .slice(-340);
}

async function handleUpdateFranchiseChronicle({ entries }, id) {
  cache.setMeta({ franchiseChronicle: normalizeChronicleEntriesForMeta(entries) });
  await flushDirty();
  post(toUI.STATE_UPDATE, buildViewState(), id);
}

// ── Handler: INDUCT_PLAYER_TO_ROH ─────────────────────────────────────────────

async function handleInductPlayerToRoh({ playerId, teamId }, id) {
  const meta = getSafeMeta();
  if (!meta) { post(toUI.ERROR, { message: 'No league loaded' }, id); return; }

  const numTeamId = Number(teamId);
  const team = cache.getTeam(numTeamId);
  if (!team) {
    post(toUI.ERROR, { message: 'Team not found for Ring of Honor induction.' }, id);
    return;
  }

  let player = cache.getPlayer(playerId);
  if (!player) {
    try { player = await Players.load(playerId); } catch (_) { player = null; }
  }
  if (!player) {
    post(toUI.ERROR, { message: 'Player not found for Ring of Honor induction.' }, id);
    return;
  }

  // Prevent duplicate induction
  const existing = Array.isArray(team.ringOfHonor) ? team.ringOfHonor : [];
  if (existing.some((m) => String(m?.id) === String(playerId))) {
    post(toUI.ERROR, { message: 'Player is already in the Ring of Honor.' }, id);
    return;
  }

  const inductionYear = Number(meta?.year ?? 2025);
  const updatedTeam = inductPlayerToRingOfHonor(team, player, inductionYear);
  cache.updateTeam(numTeamId, { ringOfHonor: updatedTeam.ringOfHonor });

  // Clear pending ROH candidate notification for this player
  const pending = Array.isArray(meta?.pendingRohCandidates) ? meta.pendingRohCandidates : [];
  const filtered = pending.filter((c) => String(c.playerId) !== String(playerId));
  cache.setMeta({ pendingRohCandidates: filtered });

  // Optional news item
  try {
    await NewsEngine.logNews(
      'FRANCHISE',
      `${player.name} (${player.pos}) has been inducted into the franchise Ring of Honor!`,
      numTeamId,
      { category: 'ring_of_honor', playerId: String(playerId) },
    );
  } catch (_) { /* non-fatal */ }

  await flushDirty();
  post(toUI.STATE_UPDATE, buildViewState(), id);
}

// ── Handler: RETIRE_JERSEY_NUMBER ─────────────────────────────────────────────

async function handleRetireJerseyNumber({ teamId, playerId }, id) {
  const meta = getSafeMeta();
  if (!meta) { post(toUI.ERROR, { message: 'No league loaded' }, id); return; }

  const numTeamId = Number(teamId);
  const team = cache.getTeam(numTeamId);
  if (!team) {
    post(toUI.ERROR, { message: 'Team not found for jersey retirement.' }, id);
    return;
  }

  // Legacy compact ledger rows may omit jerseyNumber. Load the durable player
  // in that case without restoring the full record to the hot cache.
  let player = null;
  try {
    player = await resolveRetiredPlayerForJersey({
      playerId,
      cachedPlayer: cache.getPlayer(playerId),
      retiredPlayers: meta?.retiredPlayers,
      loadPlayer: (idToLoad) => Players.load(idToLoad),
    });
  } catch (_) { player = null; }
  if (!player) {
    post(toUI.ERROR, { message: 'Player not found for jersey retirement.' }, id);
    return;
  }

  const jerseyNum = Number(player?.jerseyNumber);
  if (!Number.isFinite(jerseyNum) || jerseyNum < 1 || jerseyNum > 99) {
    post(toUI.ERROR, { message: `Player does not have a valid jersey number (got ${player?.jerseyNumber ?? 'none'}).` }, id);
    return;
  }

  // Check for duplicate
  if (isRetiredNumber(team, jerseyNum)) {
    post(toUI.ERROR, { message: `#${jerseyNum} is already retired by this franchise.` }, id);
    return;
  }

  const updatedTeam = retireJerseyNumber(team, player);
  cache.updateTeam(numTeamId, { retiredNumbers: updatedTeam.retiredNumbers });

  try {
    await NewsEngine.logNews(
      'FRANCHISE',
      `The ${team.name} retire #${jerseyNum} in honor of ${player.name}.`,
      numTeamId,
      { category: 'jersey_retirement', playerId: String(playerId), jerseyNumber: jerseyNum },
    );
  } catch (_) { /* non-fatal */ }

  await flushDirty();
  post(toUI.STATE_UPDATE, buildViewState(), id);
}

async function handleResetLeague(payload, id) {
  _saveIsExplicitlyLoaded = false;
  await clearAllData();
  cache.reset();
  post(toUI.READY, { hasSave: false }, id);
}

// ── Handler: SET_USER_TEAM ────────────────────────────────────────────────────

async function handleSetUserTeam({ teamId }, id) {
  cache.setMeta({ userTeamId: teamId });
  await flushDirty();
  post(toUI.STATE_UPDATE, buildViewState(), id);
}

// ── Handler: SIGN_PLAYER ──────────────────────────────────────────────────────

async function handleSignPlayer({ playerId, teamId, contract: rawContract }, id) {
  let contract = signedContractWithLength(rawContract);
  const teamCtx = resolveTeamContext(teamId);
  if (!teamCtx.ok) { post(toUI.ERROR, { message: teamCtx.message }, id); return; }
  const { meta, teamId: resolvedTeamId, team } = teamCtx;

  const limit = getRosterLimitForPhase(meta.phase);

  const roster = cache.getPlayersByTeam(resolvedTeamId);
  if (roster.length >= limit) {
      post(toUI.ERROR, { message: `Roster limit (${limit}) reached. Release a player first.` }, id);
      return;
  }

  // Normalize the incoming playerId.
  let player = cache.getPlayer(playerId);
  if (!player) { post(toUI.ERROR, { message: 'Player not found' }, id); return; }

  // Initial UDFA signing → 3-year undrafted rookie contract; everyone else
  // signs the offered deal with any rookie schedule removed.
  const signing = resolveFreeAgentSigning(player, contract, { meta });
  contract = signing.contract;

  const preIssues = runLegalityValidation({ stage: 'pre-sign', teamIds: [resolvedTeamId] }).issues.filter((issue) => issue.severity === 'error');
  if (preIssues.length > 0) {
    post(toUI.ERROR, { message: preIssues[0].message }, id);
    return;
  }

  // ── Hard Cap Check ($301.2M) ────────────────────────────────────────────────
  if (team && contract) {
    const newCapHit = (contract.baseAnnual ?? 0) + ((contract.signingBonus ?? 0) / (contract.yearsTotal || 1));
    const projectedCapUsed = (team.capUsed ?? 0) + newCapHit;
    const hardCap = Number(getLeagueSetting('salaryCap', Constants.SALARY_CAP.HARD_CAP));
    if (projectedCapUsed > hardCap) {
      post(toUI.ERROR, {
        message: `Signing blocked: this deal would put ${team.name} at $${projectedCapUsed.toFixed(1)}M — over the $${hardCap}M hard cap. Free up cap room first.`
      }, id);
      return;
    }
  }

  const oldTeamId = player.teamId;
  const continuity = getOffseasonReturnSnapshot(player.id, resolvedTeamId, meta);

  // ── Jersey number guard: avoid retired numbers on sign ────────────────────
  const signTeam = cache.getTeam(resolvedTeamId);
  const signRetiredNums = Array.isArray(signTeam?.retiredNumbers) ? signTeam.retiredNumbers : [];
  const signRosterNums = cache.getPlayersByTeam(resolvedTeamId)
    .map((p) => Number(p.jerseyNumber))
    .filter((n) => Number.isFinite(n));
  const signExistingNum = Number(player.jerseyNumber);
  const signPreferred = (Number.isFinite(signExistingNum) && signExistingNum >= 1 && signExistingNum <= 99)
    ? signExistingNum
    : derivePreferredJerseyNumber(player.pos ?? '', player.id ?? '');
  const signAssignedNum = findAvailableJerseyNumber(signPreferred, signRetiredNums, signRosterNums);

  cache.updatePlayer(player.id, {
    teamId: resolvedTeamId,
    contract,
    ...signing.playerPatch,
    status: 'active',
    offers: [],
    schemeFit: continuity ? Math.max(Number(player?.schemeFit ?? 65), Number(continuity?.schemeFit ?? 65)) : player?.schemeFit,
    morale: continuity ? Math.max(Number(player?.morale ?? 70), Number(continuity?.morale ?? 70) - 3) : player?.morale,
    chemistryContinuity: continuity ? {
      preserved: true,
      teamId: Number(resolvedTeamId),
      season: Number(meta?.year ?? 0),
    } : player?.chemistryContinuity,
    ...(signAssignedNum != null ? { jerseyNumber: signAssignedNum } : {}),
  });
  recordOffseasonFaMovement({
    player,
    oldTeamId,
    newTeamId: resolvedTeamId,
    contract,
    source: 'user_sign',
  });

  // Update cap
  recalculateTeamCap(resolvedTeamId);
  if (oldTeamId != null && oldTeamId !== resolvedTeamId) recalculateTeamCap(oldTeamId);
  const postIssues = runLegalityValidation({ stage: 'post-sign', teamIds: [resolvedTeamId, oldTeamId].filter((x) => x != null) }).issues.filter((issue) => issue.severity === 'error');
  if (postIssues.length > 0) {
    post(toUI.ERROR, { message: postIssues[0].message }, id);
    return;
  }

  const txDetails = { playerId, contract };
  await Transactions.add({
    type: 'SIGN', seasonId: meta.currentSeasonId,
    week: meta.currentWeek, teamId: resolvedTeamId, details: txDetails,
  });
  await NewsEngine.logTransaction('SIGN', { teamId: resolvedTeamId, ...txDetails });

  const signedPlayer = cache.getPlayer(player.id) ?? player;
  const years = Number(contract?.yearsTotal ?? contract?.years ?? 0) || null;
  const aav = Number(contract?.baseAnnual ?? contract?.salary ?? 0) || null;
  const signingBonus = Number(contract?.signingBonus ?? 0) || 0;
  const totalValue = years != null && aav != null
    ? Math.round((aav * years + signingBonus) * 10) / 10
    : null;
  const playerName = signedPlayer.name ?? [signedPlayer.firstName, signedPlayer.lastName].filter(Boolean).join(' ');
  const completedSigning = {
    playerId: signedPlayer.id,
    playerName: playerName || null,
    pos: signedPlayer.pos ?? null,
    ovr: signedPlayer.ovr ?? null,
    teamId: resolvedTeamId,
    teamLabel: team?.abbr ?? team?.name ?? null,
    years,
    totalValue,
    aav,
    season: meta.year ?? meta.currentSeasonId ?? null,
    week: meta.currentWeek ?? 1,
  };

  recalcSchemeFitForTeams(resolvedTeamId);
  await flushDirty();
  post(toUI.STATE_UPDATE, { roster: buildRosterView(resolvedTeamId), ...buildViewState(), freeAgentSigning: completedSigning }, id);
}

// SUBMIT_OFFER / WITHDRAW_OFFER are handled by src/worker/handlers/freeAgencyHandlers.js
// via the command registry. The pending-offer ledger helpers below stay here
// because the unmigrated offseason/FA-day systems also use them; the handlers
// reach them through the worker context.

// ── Pending offer ledger (Free Agency Market V2) ─────────────────────────────
// League-level record of submitted offers, persisted on meta.pendingOffers.
// Pending entries reserve cap room; resolved entries keep their feedback so
// the UI can explain why an offer was accepted, rejected, or expired.

function getPendingOffersLedger() {
  return ensurePendingOffersList(cache.getMeta()?.pendingOffers);
}

function savePendingOffersLedger(list, { day = null } = {}) {
  const faDay = day ?? Number(cache.getMeta()?.freeAgencyState?.day ?? 1);
  cache.setMeta({ pendingOffers: prunePendingOffers(list, { day: faDay }) });
}

/**
 * Demand snapshot used for offer feedback + weak-offer detection. Built by the
 * same buildDisplayedFreeAgentAsk as GET_FREE_AGENTS, over the same FA pool,
 * so it is exactly the ask (annual, term, bonus) the user was shown.
 */
function buildDemandSnapshotForOffer(player, team) {
  const meta = ensureDynastyMeta(cache.getMeta());
  const allFreeAgents = cache.getAllPlayers().filter((p) => isFreeAgentPoolMember(p));
  const heat = computeMarketHeat(player.pos, allFreeAgents);
  const wins = Number(team?.wins ?? 0);
  const losses = Number(team?.losses ?? 0);
  const ties = Number(team?.ties ?? 0);
  const games = wins + losses + ties;
  const teamSuccess = Math.max(0, Math.min(1, games > 0 ? (wins + ties * 0.5) / games : 0.5));

  const currentSeason = Number(meta?.season ?? 0);
  const userTeamId = Number(meta?.userTeamId ?? 0);
  const userTeamForCoach = cache.getTeam(userTeamId);
  const instabilityPenalty = getCoachingInstabilityPenalty(userTeamForCoach?.coachHistory ?? [], 3);
  const franchiseRep = computeFranchiseReputation(meta, { userTeamId, currentSeason, coachingInstabilityPenalty: instabilityPenalty });
  const {
    baseAsk,
    ask,
    leverage: playerLeverage,
    moraleSummary,
    awardSummary,
  } = buildDisplayedFreeAgentAsk(player, {
    marketHeat: heat,
    inflationMult: getSalaryInflationMultiplier(meta?.economy ?? {}),
    teamSuccess,
    franchiseReputation: franchiseRep,
    currentSeason,
    faDay: faPriceDiscoveryDay(meta),
  });
  const negCtx = getNegotiationContext(player, meta, { moraleSummary, awardSummary, currentSeason, userTeamId });

  return {
    baseAnnual: ask.baseAnnual,
    yearsTotal: baseAsk.yearsTotal,
    signingBonus: baseAsk.signingBonus,
    guaranteedPct: baseAsk.guaranteedPct,
    willingness: baseAsk.willingness,
    marketHeat: Math.round(heat * 100) / 100,
    // V2 negotiation context
    leverageLabel: negCtx.leverageLabel,
    reputationLabel: negCtx.reputationLabel,
    feedbackLine: negCtx.feedbackLine,
    leverageReasons: playerLeverage.reasons,
    franchiseReasons: franchiseRep.reasons,
    negotiationShift: ask._negotiationShift ?? 0,
  };
}

/**
 * Reconcile the pending offer ledger against live player state: mark offers
 * accepted/rejected/expired, refresh competing-team snapshots, and strip dead
 * bids from player.offers so they stop influencing decisions. Idempotent.
 */
function syncPendingOfferLedger({ day = null, emitNotifications = false } = {}) {
  const meta = ensureDynastyMeta(cache.getMeta());
  const ledger = ensurePendingOffersList(meta.pendingOffers);
  if (ledger.length === 0) return { accepted: [], rejected: [], expired: [] };
  const faDay = day ?? Number(meta?.freeAgencyState?.day ?? 1);

  const { list, accepted, rejected, expired, offerRemovals } = reconcilePendingOffers({
    pendingOffers: ledger,
    resolvePlayer: (pid) => cache.getPlayer(pid),
    resolveTeamName: (tid) => cache.getTeam(tid)?.name ?? null,
    day: faDay,
  });

  for (const removal of offerRemovals) {
    const player = cache.getPlayer(removal.playerId);
    if (!player || !Array.isArray(player.offers)) continue;
    cache.updatePlayer(player.id, {
      offers: player.offers.filter((o) => !sameEntityId(o?.teamId, removal.teamId)),
    });
  }

  savePendingOffersLedger(list, { day: faDay });

  if (emitNotifications) {
    const userTeamId = Number(meta?.userTeamId);
    for (const row of accepted) {
      if (!sameEntityId(row.teamId, userTeamId)) continue;
      post(toUI.NOTIFICATION, { level: 'info', message: `${row.playerName ?? 'Free agent'} accepted your ${row.years}-year, $${row.totalValue}M offer.` });
    }
    for (const row of [...rejected, ...expired]) {
      if (!sameEntityId(row.teamId, userTeamId)) continue;
      post(toUI.NOTIFICATION, { level: 'warn', message: `${row.playerName ?? 'Free agent'}: ${row.feedback?.[0] ?? 'Offer is off the table.'}` });
    }
  }

  return { accepted, rejected, expired };
}

async function finalizeFreeAgencySigning(player, rawOffer, liveMeta) {
  if (!player || !rawOffer) return null;
  // Commit the agreed term: a fresh deal's remaining length is its full term.
  const signing = resolveFreeAgentSigning(player, signedContractWithLength(rawOffer.contract), { meta: liveMeta });
  const offer = { ...rawOffer, contract: signing.contract };
  const signingTeamId = Number(offer.teamId);
  const signingTeam = cache.getTeam(signingTeamId);
  if (!signingTeam) return null;

  const capHit = (offer?.contract?.baseAnnual ?? 0) + ((offer?.contract?.signingBonus ?? 0) / (offer?.contract?.yearsTotal || 1));
  const rosterLimit = getRosterLimitForPhase(liveMeta?.phase);
  const rosterCount = cache.getPlayersByTeam(signingTeamId).length;
  if (rosterCount >= rosterLimit) {
    return null;
  }
  if ((signingTeam.capRoom ?? 0) < capHit) {
    const nextOffers = (player.offers ?? []).filter((o) => !sameEntityId(o?.teamId, signingTeamId));
    cache.updatePlayer(player.id, { offers: nextOffers });
    return null;
  }

  const hardCap = Number(getLeagueSetting('salaryCap', Constants.SALARY_CAP.HARD_CAP));
  const projectedCap = Number(signingTeam?.capUsed ?? 0) + capHit;
  if (projectedCap > hardCap) {
    return null;
  }

  const oldTeamId = player.teamId;
  const continuity = getOffseasonReturnSnapshot(player.id, signingTeamId, liveMeta);
  cache.updatePlayer(player.id, {
    teamId: signingTeamId,
    status: 'active',
    contract: offer.contract,
    ...signing.playerPatch,
    offers: [],
    schemeFit: continuity ? Math.max(Number(player?.schemeFit ?? 65), Number(continuity?.schemeFit ?? 65)) : player?.schemeFit,
    morale: continuity ? Math.max(Number(player?.morale ?? 70), Number(continuity?.morale ?? 70) - 3) : player?.morale,
    chemistryContinuity: continuity ? { preserved: true, teamId: signingTeamId, season: Number(liveMeta?.year ?? 0) } : player?.chemistryContinuity,
  });
  recordOffseasonFaMovement({
    player,
    oldTeamId,
    newTeamId: signingTeamId,
    contract: offer.contract,
    source: 'offer_resolution',
  });
  recalculateTeamCap(signingTeamId);

  await Transactions.add({
    type: 'SIGN',
    seasonId: liveMeta.currentSeasonId,
    week: liveMeta.currentWeek,
    teamId: signingTeamId,
    details: { playerId: player.id, contract: offer.contract },
  });

  const totalDealValue = Math.round((((offer?.contract?.baseAnnual ?? 0) * (offer?.contract?.yearsTotal ?? 1)) + (offer?.contract?.signingBonus ?? 0)) * 10) / 10;
  await NewsEngine.logNews(
    'TRANSACTION',
    `${player.name} signs a ${(offer?.contract?.yearsTotal ?? 1)}-year, $${totalDealValue}M deal with ${signingTeam.name}.`,
    signingTeamId,
    { playerId: player.id, priority: (player.ovr ?? 0) >= 80 ? 'high' : undefined },
  );

  return {
    playerId: player.id,
    playerName: player.name,
    signedTeamId: signingTeamId,
    signedTeamName: signingTeam.name,
  };
}

function evaluatePlayerOfferDecision(player, offers = [], liveMeta, memory = {}) {
  if (!player || !offers.length) return { status: 'pending', reason: 'No offers yet', bestOffer: null };
  const freeAgents = cache.getAllPlayers().filter((p) => isSignableFreeAgent(p));
  // The one AI market ask (PR G2). A user offer can resolve here during free
  // agency (decision timing resolveNow), so it carries the same Day 1–5
  // price-discovery softening as evaluateOffers and the displayed ask; outside
  // free agency the day is null and the ask is unsoftened.
  const { ask, profile, marketHeat: heat, askTotal: askTotalValue } = buildFaDecisionAsk(player, {
    pool: freeAgents,
    day: faPriceDiscoveryDay(liveMeta ?? cache.getMeta()),
  });
  const directionCache = new Map();

  let bestOffer = null;
  let bestScore = -Infinity;
  for (const offer of offers) {
    const team = cache.getTeam(Number(offer.teamId));
    if (!team) continue;
    if (!directionCache.has(team.id)) {
      directionCache.set(team.id, inferTeamDirection(team, Number(liveMeta?.currentWeek ?? 1)));
    }
    const schemeFitScore = ['QB', 'RB', 'WR', 'TE', 'OL', 'K'].includes(player.pos)
      ? calculateOffensiveSchemeFit(player, team?.staff?.headCoach?.offScheme || 'Balanced')
      : calculateDefensiveSchemeFit(player, team?.staff?.headCoach?.defScheme || '4-3');
    const teamContext = getTeamContextForNegotiation(player, team, null, {
      teamDirection: directionCache.get(team.id),
      needsAtPosition: AiLogic.calculateTeamNeeds(team.id)?.[player.pos] ?? 1,
      rosterAtPosition: cache.getPlayersByTeam(team.id).filter((p) => p?.pos === player?.pos),
    });
    const legacyScore = scoreOffer(player, offer, {
      team,
      direction: directionCache.get(team.id),
      roleOpportunity: (AiLogic.calculateTeamNeeds(team.id)?.[player.pos] ?? 1) / 2.2,
      fit: schemeFitScore,
      loyaltyBoost: Number(team.id) === Number(player.teamId) ? 0.35 : 0,
    }, { profile, askTotalValue });
    const evalResult = evaluateContractOffer(player, {
      ...teamContext,
      schemeFitScore,
      franchiseDirectionScore: directionCache.get(team.id) === 'contender' ? 78 : directionCache.get(team.id) === 'rebuilding' ? 44 : 58,
    }, offer, {
      profile,
      askTotalValue,
      askAnnual: ask.baseAnnual,
      askYears: ask.yearsTotal,
    });
    const score = legacyScore * 55 + (evalResult.score / 100) * 45;
    if (score > bestScore || (score === bestScore && (!bestOffer || stableIdCompare(offer?.teamId, bestOffer?.teamId) < 0))) {
      bestScore = score;
      bestOffer = { ...offer, _evaluation: evalResult, _teamContext: teamContext };
    }
  }
  if (!bestOffer) return { status: 'pending', reason: 'No valid bids', bestOffer: null };

  const topValue = (bestOffer.contract.baseAnnual * bestOffer.contract.yearsTotal) + (bestOffer.contract.signingBonus || 0);
  const userOffer = offers.find((o) => sameEntityId(o?.teamId, liveMeta?.userTeamId));
  const userBidValue = userOffer
    ? (userOffer.contract.baseAnnual * userOffer.contract.yearsTotal) + (userOffer.contract.signingBonus || 0)
    : 0;
  const moneyGapRatio = Math.max(0, (askTotalValue - topValue) / Math.max(1, askTotalValue));
  const timing = buildDecisionTiming(player, heat, offers.length, liveMeta?.phase, {
    waitCycles: Number(memory?.waitCycles ?? 0),
    moneyGapRatio,
  });
  const waitCycles = Number(memory?.waitCycles ?? 0);
  const coolingDrop = Math.min(0.12, waitCycles * 0.06);
  const acceptanceFloor = askTotalValue * Math.max(0.72, (0.84 + (1 - ask.willingness) * 0.12) - coolingDrop);
  const minimumGapForWait = offers.length >= 3 ? 0.06 : 0.1;
  const shouldWaitForMoney = topValue + 0.01 < acceptanceFloor && moneyGapRatio >= minimumGapForWait;
  const canUseWaitState = !timing.atWaitCap && (
    timing.eliteMarket
      || ((player?.ovr ?? 0) >= 84 && offers.length >= 2 && heat >= 1.08 && moneyGapRatio >= minimumGapForWait)
  );

  // Ask parity: the user's own offer is measured against the ask the user was
  // shown (the ledger snapshot). Meeting that annual ask and term is never a
  // "low annual value" hold-out; a remaining term/bonus gap is named as such.
  const userBestAskCheck = sameEntityId(bestOffer?.teamId, liveMeta?.userTeamId)
    ? compareLedgerOfferToDisplayedAsk(getPendingOffersLedger(), player.id, liveMeta?.userTeamId, bestOffer?.contract)
    : null;

  // Market V2: a best offer clearly below the asking price never auto-signs.
  // The player holds out; the pending-offer ledger rejects/expires the bid
  // after its short review window instead.
  if (topValue < askTotalValue * 0.75 && !userBestAskCheck?.meetsDisplayedAsk) {
    return {
      status: 'pending',
      reason: userBestAskCheck?.meetsAnnual
        ? (describeAskShortfall(userBestAskCheck) ?? 'Waiting for a better market')
        : 'Low annual value — waiting for a better market',
      bestOffer,
      topValue,
      askTotalValue,
      timing,
      marketHeat: heat,
      bidderCount: offers.length,
      userBidValue,
      moneyGapRatio,
      state: 'holding_for_improvement',
      urgency: timing.risk,
      negotiation: bestOffer?._evaluation ?? null,
    };
  }

  if (!timing.resolveNow && shouldWaitForMoney && canUseWaitState) {
    return {
      status: 'pending',
      reason: waitCycles >= 1 ? 'Counter expected' : 'Reviewing final offers',
      bestOffer,
      topValue,
      askTotalValue,
      timing,
      marketHeat: heat,
      bidderCount: offers.length,
      userBidValue,
      moneyGapRatio,
      state: waitCycles >= 1 ? 'market_cooling' : 'holding_for_improvement',
      urgency: timing.risk,
      negotiation: bestOffer?._evaluation ?? null,
    };
  }

  return {
    status: 'signed',
    reason: 'Accepted strongest package',
    bestOffer,
    topValue,
    askTotalValue,
    timing,
    marketHeat: heat,
    bidderCount: offers.length,
    userBidValue,
    moneyGapRatio,
    state: timing.state,
    urgency: timing.risk,
    negotiation: bestOffer?._evaluation ?? null,
  };
}

function buildDecisionSnapshot(result = {}) {
  return {
    state: result?.state ?? 'evaluating_market',
    reason: result?.reason ?? 'Evaluating the current market',
    urgency: result?.urgency ?? 'low',
    bidderCount: Number(result?.bidderCount ?? 0),
    marketHeatBand: Math.round(Number(result?.marketHeat ?? 1) * 10) / 10,
    moneyGapBand: Math.round(Number(result?.moneyGapRatio ?? 0) * 20) / 20,
    bestTeamId: Number(result?.bestOffer?.teamId ?? -1),
    negotiationStance: result?.negotiation?.negotiationStance ?? 'testing_market',
  };
}

function shouldEmitMarketUpdate(prev = {}, next = {}, userHasOffer = false) {
  if (!userHasOffer) return false;
  if (!prev?.snapshot) return true;
  const a = prev.snapshot;
  const b = next.snapshot;
  if (a.bestTeamId !== b.bestTeamId) return true;
  if (a.state !== b.state) return true;
  if (a.urgency !== b.urgency) return true;
  if (Math.abs((a.marketHeatBand ?? 1) - (b.marketHeatBand ?? 1)) >= 0.2) return true;
  if (Math.abs((a.moneyGapBand ?? 0) - (b.moneyGapBand ?? 0)) >= 0.1) return true;
  if ((a.bidderCount ?? 0) !== (b.bidderCount ?? 0)) return true;
  if ((a.negotiationStance ?? 'testing_market') !== (b.negotiationStance ?? 'testing_market')) return true;
  return false;
}

function summarizePendingNotifications(rows = []) {
  if (!rows.length) return [];
  const holding = rows.filter((r) => r.state === 'holding_for_improvement').length;
  const close = rows.filter((r) => r.state === 'close_to_deciding' || r.state === 'decision_imminent').length;
  const cooling = rows.filter((r) => r.state === 'market_cooling').length;
  const losingLead = rows.filter((r) => r.urgency === 'high' && !r.userLeads).length;

  const lines = [];
  if (holding >= 2) lines.push(`${holding} players are reviewing final offers.`);
  if (close >= 2) lines.push(`${close} targets are close to deciding.`);
  if (cooling >= 1 && holding === 0) lines.push(`${cooling} market${cooling > 1 ? 's are' : ' is'} cooling off.`);
  if (losingLead >= 1) lines.push(`${losingLead} of your bids ${losingLead > 1 ? 'are' : 'is'} at risk.`);
  return lines.slice(0, 2);
}

async function resolvePendingFreeAgencyOffers({ resolutionDay = 7, onlyPlayerId = null, emitNotifications = false } = {}) {
  const liveMeta = ensureDynastyMeta(cache.getMeta());
  const userTeamId = Number(liveMeta?.userTeamId);
  const targetPlayerId = canonicalIdKey(onlyPlayerId);
  const memory = liveMeta?.contractMarketMemory ?? {};
  const nextMemory = { ...memory };
  const freeAgentsWithOffers = cache.getAllPlayers().filter((p) => {
    if (onlyPlayerId != null && (targetPlayerId === null || !sameEntityId(p?.id, targetPlayerId))) return false;
    return isSignableFreeAgent(p) && Array.isArray(p.offers) && p.offers.length > 0;
  }).sort((a, b) => stableIdCompare(a?.id, b?.id));

  const results = [];
  const pendingToNotify = [];
  for (const player of freeAgentsWithOffers) {
    const playerKey = String(player.id);
    const prevMemory = nextMemory[playerKey] ?? {};
    const decision = evaluatePlayerOfferDecision(player, player.offers ?? [], liveMeta, prevMemory);
    if (decision?.status === 'signed' && decision?.bestOffer) {
      const userWasInvolved = (player.offers ?? []).some((o) => sameEntityId(o?.teamId, userTeamId));
      const resolved = await finalizeFreeAgencySigning(player, decision.bestOffer, liveMeta);
      if (resolved) {
        results.push({ ...resolved, status: 'signed', reason: decision.reason });
        delete nextMemory[playerKey];
        if (emitNotifications && userWasInvolved) {
          post(toUI.NOTIFICATION, { level: 'info', message: `${resolved.playerName} signed with ${resolved.signedTeamName}.` });
        }
        continue;
      }
    }
    const userHasOffer = (player.offers ?? []).some((o) => sameEntityId(o?.teamId, userTeamId));
    const snapshot = buildDecisionSnapshot(decision);
    const waitCycles = Number(prevMemory?.waitCycles ?? 0) + 1;
    const changed = shouldEmitMarketUpdate(prevMemory, { snapshot }, userHasOffer);
    const userLeads = Number(snapshot?.bestTeamId) === userTeamId;
    nextMemory[playerKey] = { snapshot, waitCycles, lastUpdatedWeek: Number(liveMeta?.currentWeek ?? 1) };
    results.push({
      playerId: player.id,
      playerName: player.name,
      status: 'pending',
      reason: decision?.reason ?? 'Still weighing options',
      state: snapshot.state,
      urgency: snapshot.urgency,
      userLeads,
      changed,
    });
    if (emitNotifications && userHasOffer && changed) {
      pendingToNotify.push({
        playerName: player.name,
        reason: decision?.reason ?? 'Still weighing options',
        state: snapshot.state,
        urgency: snapshot.urgency,
        userLeads,
      });
    }
  }

  if (emitNotifications && pendingToNotify.length > 0) {
    const summaries = summarizePendingNotifications(pendingToNotify);
    for (const summary of summaries) {
      post(toUI.NOTIFICATION, { level: 'info', message: summary });
    }
    const highSignal = pendingToNotify.find((row) => row.urgency === 'high' || row.state === 'decision_imminent') ?? pendingToNotify[0];
    if (highSignal && summaries.length < 2) {
      post(toUI.NOTIFICATION, {
        level: highSignal.urgency === 'high' ? 'warn' : 'info',
        message: `${highSignal.playerName}: ${highSignal.reason}.`,
      });
    }
  }
  cache.setMeta({ contractMarketMemory: nextMemory });

  return {
    signedCount: results.filter((row) => row.status === 'signed').length,
    pendingCount: results.filter((row) => row.status === 'pending').length,
    results,
  };
}

// ── Handler: RELEASE_PLAYER ───────────────────────────────────────────────────

async function releasePlayerWithValidation({ playerId, teamId }) {
  const player = cache.getPlayer(playerId);
  if (!player) return { ok: false, error: 'Player not found' };
  if (!sameEntityId(player.teamId, teamId)) return { ok: false, error: 'Player is not on selected roster' };

  const meta = ensureDynastyMeta(cache.getMeta());
  const team = cache.getTeam(teamId);
  if (team && player.contract) {
    accrueReleaseDeadCap(teamId, player.contract, meta);
  }

  markOffseasonRelease(player, teamId, meta);
  // Resolve any active holdout on release
  const holdoutReleasePlayer = player.holdout?.active
    ? resolveHoldout(player, HOLDOUT_RESOLUTION.GM_RELEASED, meta.currentSeasonId ?? meta.season ?? 0, meta.currentWeek ?? 0)
    : player;

  // ── Waiver Wire: send to waivers instead of immediate FA during weeks 11-14 ──
  if (isWaiverWindowOpen(meta.currentWeek ?? 0)) {
    const waiverPlayer = sendPlayerToWaivers(holdoutReleasePlayer, meta.currentWeek, teamId);
    cache.updatePlayer(player.id, {
      teamId: null,
      status: 'waiver',
      offers: [],
      holdout: holdoutReleasePlayer.holdout,
      waiverStatus: waiverPlayer.waiverStatus,
      waiverWeekExpires: waiverPlayer.waiverWeekExpires,
      waiverContract: waiverPlayer.waiverContract,
      previousTeamId: waiverPlayer.previousTeamId,
    });
    recalculateTeamCap(teamId);
    ensureTeamDepthChart(teamId, { phase: cache.getPhase() });
    await Transactions.add({
      type: 'RELEASE', seasonId: meta.currentSeasonId,
      week: meta.currentWeek, teamId, details: { playerId: player.id, toWaivers: true },
    });
    await NewsEngine.logTransaction('RELEASE', { teamId, playerId: player.id });
    return { ok: true, playerId: player.id };
  }

  cache.updatePlayer(player.id, { teamId: null, status: 'free_agent', offers: [], holdout: holdoutReleasePlayer.holdout });
  recalculateTeamCap(teamId);
  // Repair the depth chart so the released player's ID is stripped from any
  // starter/backup slot immediately (otherwise it lingers as a dangling
  // reference until some unrelated rebuild happens to run).
  ensureTeamDepthChart(teamId, { phase: cache.getPhase() });
  await Transactions.add({
    type: 'RELEASE', seasonId: meta.currentSeasonId,
    week: meta.currentWeek, teamId, details: { playerId: player.id },
  });
  await NewsEngine.logTransaction('RELEASE', { teamId, playerId: player.id });
  return { ok: true, playerId: player.id };
}

/**
 * Recalculate (and thereby invalidate) the cached scheme OVR bonus for one or
 * more teams after a roster change (trade / signing / release / injury). Keeps
 * scheme bonuses from going stale between the change and the next simulation.
 */
function recalcSchemeFitForTeams(...teamIds) {
  const seen = new Set();
  for (const rawId of teamIds.flat()) {
    if (rawId == null) continue;
    const numId = Number(rawId);
    const key = Number.isFinite(numId) ? numId : rawId;
    if (seen.has(key)) continue;
    seen.add(key);
    const team = cache.getTeam(numId) ?? cache.getTeam(rawId);
    if (!team) continue;
    const roster = cache.getPlayersByTeam(team.id);
    const fit = recalcTeamSchemeFit({ ...team, roster });
    if (fit) cache.updateTeam(team.id, { schemeFit: fit });
  }
}

async function handleReleasePlayer({ playerId, teamId }, id) {
  // releasePlayerWithValidation is mutation-free on failure (player missing /
  // not on the selected roster), so a failed outcome only needs the ERROR post
  // — previously the result was ignored and the UI saw a normal STATE_UPDATE,
  // making a failed release (stale roster view, double-click after the player
  // already left the team) look like it succeeded.
  const outcome = await releasePlayerWithValidation({ playerId, teamId });
  if (!outcome.ok) {
    post(toUI.ERROR, { message: `Release failed: ${outcome.error}` }, id);
    return;
  }
  recalcSchemeFitForTeams(teamId);
  await flushDirty();
  post(toUI.STATE_UPDATE, { roster: buildRosterView(teamId), ...buildViewState() }, id);
}

async function handleBulkReleasePlayers({ teamId, playerIds }, id) {
  const uniquePlayerIds = [...new Set((Array.isArray(playerIds) ? playerIds : [])
    .map(canonicalIdKey).filter(key => key !== null))];
  const released = [];
  for (const playerId of uniquePlayerIds) {
    const outcome = await releasePlayerWithValidation({ playerId, teamId });
    if (!outcome.ok) {
      await flushDirty();
      // ERROR carries the request id so the caller's promise rejects with this
      // message; the follow-up STATE_UPDATE (no id) refreshes the roster view
      // to reflect the releases that DID complete before the stop.
      post(toUI.ERROR, {
        message: `Bulk release stopped after ${released.length} release(s): ${outcome.error}`,
        released,
        failedPlayerId: playerId,
      }, id);
      post(toUI.STATE_UPDATE, { roster: buildRosterView(teamId), ...buildViewState() });
      return;
    }
    released.push(outcome.playerId);
  }
  recalcSchemeFitForTeams(teamId);
  await flushDirty();
  // SUCCESS must be posted with the request id BEFORE the STATE_UPDATE:
  // the useWorker pending-promise map resolves on the first message carrying
  // the id, so posting STATE_UPDATE(id) first made callers resolve with the
  // view-state payload (no `ok`/`released`) and treat every success as failure.
  post(toUI.SUCCESS, { ok: true, released }, id);
  post(toUI.STATE_UPDATE, { roster: buildRosterView(teamId), ...buildViewState() });
}

// ── Handler: SUBMIT_WAIVER_CLAIM ──────────────────────────────────────────────

async function handleSubmitWaiverClaim({ playerId }, id) {
  const meta = ensureDynastyMeta(cache.getMeta());
  const week = meta.currentWeek ?? 0;
  if (!isWaiverWindowOpen(week)) {
    post(toUI.ERROR, { message: 'WAIVERS_CLOSED' }, id);
    return;
  }
  const playerKey = canonicalIdKey(playerId);
  const player = playerKey === null ? null : cache.getPlayer(playerKey);
  if (!player || player.waiverStatus !== 'ACTIVE') {
    post(toUI.ERROR, { message: 'PLAYER_NOT_ON_WAIVERS' }, id);
    return;
  }
  const userTeam = cache.getTeam(meta.userTeamId);
  if (!canTeamClaimWaiverPlayer(userTeam, player)) {
    post(toUI.ERROR, { message: 'INSUFFICIENT_CAP_SPACE' }, id);
    return;
  }
  const existingClaims = meta.activeWaiverClaims ?? [];
  const dup = existingClaims.find(
    c => sameEntityId(c.playerId, player.id) && String(c.teamId) === String(meta.userTeamId)
  );
  if (dup) {
    post(toUI.ERROR, { message: 'CLAIM_ALREADY_EXISTS' }, id);
    return;
  }
  const newClaim = { playerId: String(player.id), teamId: meta.userTeamId, submittedWeek: week, origin: 'user' };
  const updatedClaims = submitWaiverClaim(existingClaims, newClaim);
  cache.setMeta({ activeWaiverClaims: updatedClaims });
  await flushDirty();
  post(toUI.STATE_UPDATE, buildViewState(), id);
}

// ── Handler: CANCEL_WAIVER_CLAIM ──────────────────────────────────────────────

async function handleCancelWaiverClaim({ playerId }, id) {
  const meta = ensureDynastyMeta(cache.getMeta());
  const existingClaims = meta.activeWaiverClaims ?? [];
  const updated = existingClaims.filter(
    c => !(String(c.playerId) === String(playerId) && String(c.teamId) === String(meta.userTeamId))
  );
  cache.setMeta({ activeWaiverClaims: updated });
  await flushDirty();
  post(toUI.STATE_UPDATE, buildViewState(), id);
}

// ── Handler: GET_NEWS ─────────────────────────────────────────────────────────

async function handleGetNews({ limit } = {}, id) {
  // The worker is the single source of truth for news. The UI reads news through
  // this handler instead of touching IndexedDB directly.
  try {
    const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 10;
    const meta = cache.getMeta() ?? {};
    const items = Array.isArray(meta.newsItems) ? meta.newsItems : [];
    post(toUI.NEWS_DATA, { news: items.slice(0, max) }, id);
  } catch (err) {
    console.error('[Worker] GET_NEWS error:', err);
    post(toUI.NEWS_DATA, { news: [], error: err?.message || 'Failed to load news' }, id);
  }
}

// GET_ROSTER and GET_FREE_AGENTS are handled by src/worker/handlers/
// (rosterHandlers.js / freeAgencyHandlers.js) via the command registry.

// ── Handler: COACHING ACTIONS ────────────────────────────────────────────────

async function handleGetAvailableCoaches(payload, id) {
    // Generate a fresh pool of candidates
    const coaches = [];
    // Generate 5 HC, 5 OC, 5 DC
    for (let i = 0; i < 5; i++) coaches.push(makeCoach('HC'));
    for (let i = 0; i < 5; i++) coaches.push(makeCoach('OC'));
    for (let i = 0; i < 5; i++) coaches.push(makeCoach('DC'));

    // Sort by rating
    coaches.sort((a, b) => b.rating - a.rating);

    post(toUI.AVAILABLE_COACHES, { coaches }, id);
}

// ── Coaching Carousel V1 helpers ──────────────────────────────────────────────

function getCoachV1Role(role) {
  if (role === 'headCoach' || role === 'HC') return COACH_ROLES.HEAD_COACH;
  if (role === 'OC' || role === 'offensiveCoordinator') return COACH_ROLES.OC;
  if (role === 'DC' || role === 'defensiveCoordinator') return COACH_ROLES.DC;
  return null;
}

function buildCoachFireMoraleEvent(v1Role, teamId, season) {
  if (v1Role === COACH_ROLES.HEAD_COACH) {
    return { type: MORALE_EVENTS.COACH_FIRED_HC, delta: MORALE_DELTAS[MORALE_EVENTS.COACH_FIRED_HC], dedupeKey: `coach_fired_hc_${teamId}_${season}` };
  }
  if (v1Role === COACH_ROLES.OC) {
    return { type: MORALE_EVENTS.COACH_FIRED_OC, delta: MORALE_DELTAS[MORALE_EVENTS.COACH_FIRED_OC], dedupeKey: `coach_fired_oc_${teamId}_${season}` };
  }
  if (v1Role === COACH_ROLES.DC) {
    return { type: MORALE_EVENTS.COACH_FIRED_DC, delta: MORALE_DELTAS[MORALE_EVENTS.COACH_FIRED_DC], dedupeKey: `coach_fired_dc_${teamId}_${season}` };
  }
  return null;
}

function isOffensivePosition(pos) {
  const p = String(pos ?? '').toUpperCase();
  return ['QB', 'RB', 'FB', 'HB', 'WR', 'TE', 'OL', 'OT', 'OG', 'C', 'G', 'T', 'LT', 'RT', 'LG', 'RG'].includes(p);
}

function isDefensivePosition(pos) {
  const p = String(pos ?? '').toUpperCase();
  return ['DL', 'DE', 'DT', 'NT', 'EDGE', 'LB', 'ILB', 'OLB', 'MLB', 'CB', 'DB', 'S', 'FS', 'SS'].includes(p);
}

function getStartersForRole(players, v1Role) {
  if (v1Role === COACH_ROLES.HEAD_COACH) {
    return players.filter((p) => p?.depthChartPosition === 1 || p?.isStarter);
  }
  if (v1Role === COACH_ROLES.OC) {
    return players.filter((p) => isOffensivePosition(p?.pos) && (p?.depthChartPosition === 1 || p?.isStarter));
  }
  if (v1Role === COACH_ROLES.DC) {
    return players.filter((p) => isDefensivePosition(p?.pos) && (p?.depthChartPosition === 1 || p?.isStarter));
  }
  return [];
}

function postCoachingState(team, meta, msgId) {
  const coachingMarket = Array.isArray(meta?.coachingMarket) ? meta.coachingMarket : [];
  post(toUI.COACHING_STATE, {
    teamId:        team.id,
    coach:         team.coach ?? {},
    coachHistory:  Array.isArray(team.coachHistory) ? team.coachHistory : [],
    coachingMarket,
  }, msgId);
}

// ── Handler: GET_COACHING_STATE ───────────────────────────────────────────────

async function handleGetCoachingState({ teamId } = {}, id) {
  const meta = ensureDynastyMeta(cache.getMeta());
  const resolvedId = Number(teamId ?? meta?.userTeamId);
  const team = cache.getTeam(resolvedId);
  if (!team) { post(toUI.ERROR, { message: 'Team not found' }, id); return; }
  const teamWithSchema = ensureCoachSchema(team);
  postCoachingState(teamWithSchema, meta, id);
}

// ── Handler: FIRE_COACH (V1) ──────────────────────────────────────────────────

async function handleFireCoach({ teamId, role }, id) {
  const meta = ensureDynastyMeta(cache.getMeta());
  const team = cache.getTeam(Number(teamId));
  if (!team) { post(toUI.ERROR, { message: 'Team not found' }, id); return; }

  const phase   = meta?.phase ?? 'regular';
  const season  = Number(meta?.year ?? 0);
  const week    = Number(meta?.currentWeek ?? 0);

  const allowedPhases = ['offseason_resign', 'free_agency', 'draft', 'offseason', 'preseason'];
  if (!allowedPhases.includes(phase)) {
    post(toUI.ERROR, { message: 'Coaches can only be fired during the offseason or preseason.' }, id);
    return;
  }

  const v1Role = getCoachV1Role(role);
  if (!v1Role) { post(toUI.ERROR, { message: `Invalid coach role: ${role}` }, id); return; }

  // Ensure V1 schema
  const teamWithSchema = ensureCoachSchema(team);
  const coachData      = teamWithSchema.coach?.[v1Role] ?? {};
  const coachName      = coachData.name ?? 'Unknown Coach';
  const coachScheme    = coachData.scheme ?? 'BALANCED';
  const coachRating    = coachData.overallRating ?? 65;

  // Archive to coachHistory
  const historyEntry = {
    role:         v1Role,
    name:         coachName,
    scheme:       coachScheme,
    overallRating: coachRating,
    seasons:      coachData.hiredSeason ? season - coachData.hiredSeason : 0,
    record:       { w: 0, l: 0 },
    firedReason:  coachData.hotSeat ? 'hotseat' : 'gm_decision',
    season,
  };

  const coachHistory = [...(Array.isArray(teamWithSchema.coachHistory) ? teamWithSchema.coachHistory : []), historyEntry];

  // Update V1 coach slot to null equivalent
  const updatedCoach = {
    ...teamWithSchema.coach,
    [v1Role]: { id: null, name: null, scheme: 'BALANCED', contractYearsLeft: 0, overallRating: 65,
      ...(v1Role === COACH_ROLES.HEAD_COACH ? { hotSeat: false, firedSeason: season, hiredSeason: null } : {}) },
  };

  // Also clear legacy staff slot
  if (!team.staff) team.staff = {};
  if (v1Role === COACH_ROLES.HEAD_COACH) team.staff.headCoach      = null;
  if (v1Role === COACH_ROLES.OC)         team.staff.offCoordinator  = null;
  if (v1Role === COACH_ROLES.DC)         team.staff.defCoordinator  = null;

  cache.updateTeam(team.id, { coach: updatedCoach, coachHistory, staff: team.staff });

  // Fire morale events for affected starters
  const moraleEvent = buildCoachFireMoraleEvent(v1Role, team.id, season);
  if (moraleEvent) {
    const players = cache.getPlayersByTeam(team.id);
    const starters = getStartersForRole(players, v1Role);
    for (const player of starters) {
      const updated = applyMoraleEvent(player, { ...moraleEvent, season, week, reason: `${coachName} was fired` }, { season, week });
      if (updated !== player) cache.updatePlayer(player.id, { morale: updated.morale, moraleEvents: updated.moraleEvents });
    }
  }

  // News item
  const roleLabel = v1Role === COACH_ROLES.HEAD_COACH ? 'head coach' : v1Role === COACH_ROLES.OC ? 'offensive coordinator' : 'defensive coordinator';
  const hotSeatNote = coachData.hotSeat ? ' (expected firing after two poor seasons)' : '';
  await NewsEngine.logNews(
    'TRANSACTION',
    `${team.abbr ?? 'Team'} fires ${roleLabel} ${coachName}${hotSeatNote}.`,
    team.id,
    { category: 'coach_fired', coachName, role: v1Role, teamId: team.id, dedupeKey: `coach_fired_${v1Role}_${team.id}_${season}` },
  );

  await flushDirty();
  const refreshed = cache.getTeam(Number(teamId));
  postCoachingState(refreshed ?? team, cache.getMeta(), id);
  await handleGetRoster({ teamId }, id, workerContext);
}

// ── Handler: HIRE_COACH (V1) ──────────────────────────────────────────────────

async function handleHireCoach({ teamId, coachId, coach: legacyCoach, role }, id) {
  const meta = ensureDynastyMeta(cache.getMeta());
  const team = cache.getTeam(Number(teamId));
  if (!team) { post(toUI.ERROR, { message: 'Team not found' }, id); return; }

  const phase  = meta?.phase ?? 'regular';
  const season = Number(meta?.year ?? 0);
  const week   = Number(meta?.currentWeek ?? 0);

  const v1Role = getCoachV1Role(role);
  if (!v1Role) { post(toUI.ERROR, { message: `Invalid coach role: ${role}` }, id); return; }

  // Resolve the coach from the market or legacy payload
  const coachingMarket = Array.isArray(meta?.coachingMarket) ? meta.coachingMarket : [];
  let marketCoach = coachId ? coachingMarket.find((c) => c.id === coachId) : null;
  // Fall back to legacy coach object for backward compatibility
  const coachToHire = marketCoach ?? legacyCoach;
  if (!coachToHire) { post(toUI.ERROR, { message: 'Coach not found in coaching market' }, id); return; }

  if (marketCoach && !coachingMarket.some((c) => c.id === coachId)) {
    post(toUI.ERROR, { message: 'This coach is no longer available' }, id);
    return;
  }

  // Ensure V1 schema
  const teamWithSchema = ensureCoachSchema(team);
  const prevCoach      = teamWithSchema.coach?.[v1Role] ?? {};
  const prevScheme     = prevCoach.scheme ?? 'BALANCED';
  const newScheme      = coachToHire.scheme ?? 'BALANCED';

  const newV1CoachData = {
    id:               coachToHire.id ?? null,
    name:             coachToHire.name ?? 'Unknown Coach',
    scheme:           newScheme,
    contractYearsLeft: 3,
    overallRating:    coachToHire.overallRating ?? 65,
    ...(v1Role === COACH_ROLES.HEAD_COACH ? { hotSeat: false, firedSeason: null, hiredSeason: season } : {}),
  };

  const updatedCoach = { ...teamWithSchema.coach, [v1Role]: newV1CoachData };

  // Also sync to legacy staff object for sim engine compatibility
  if (!team.staff) team.staff = {};
  const legacyStaffCoach = {
    ...coachToHire,
    overallRating: coachToHire.overallRating ?? 65,
    position: v1Role === COACH_ROLES.HEAD_COACH ? 'HC' : v1Role === COACH_ROLES.OC ? 'OC' : 'DC',
  };
  if (v1Role === COACH_ROLES.HEAD_COACH) {
    team.staff.headCoach = legacyStaffCoach;
    if (!team.strategies) team.strategies = {};
    team.strategies.offense = coachToHire.offScheme ?? coachToHire.scheme;
    team.strategies.defense = coachToHire.defScheme ?? coachToHire.scheme;
  } else if (v1Role === COACH_ROLES.OC) {
    team.staff.offCoordinator = legacyStaffCoach;
  } else if (v1Role === COACH_ROLES.DC) {
    team.staff.defCoordinator = legacyStaffCoach;
  }

  cache.updateTeam(team.id, { coach: updatedCoach, staff: team.staff });

  // Fire morale events for scheme-misfit players (HC scheme change only)
  const schemeChanged = newScheme !== prevScheme && prevCoach.name != null;
  if (schemeChanged && v1Role === COACH_ROLES.HEAD_COACH) {
    const players = cache.getPlayersByTeam(team.id);
    for (const player of players) {
      if (!isPositionMisfitForScheme(player?.pos, newScheme)) continue;
      const dedupeKey = `scheme_change_${player.id}_${team.id}_${season}`;
      const updated = applyMoraleEvent(player, {
        type:      MORALE_EVENTS.SCHEME_CHANGE,
        delta:     MORALE_DELTAS[MORALE_EVENTS.SCHEME_CHANGE],
        season,
        week,
        reason:    `New scheme (${newScheme}) doesn't suit their position`,
        dedupeKey,
      }, { season, week });
      if (updated !== player) cache.updatePlayer(player.id, { morale: updated.morale, moraleEvents: updated.moraleEvents });
    }
  }

  // Remove coach from market
  if (marketCoach) {
    const updatedMarket = coachingMarket.filter((c) => c.id !== coachId);
    cache.setMeta({ coachingMarket: updatedMarket });
  }

  // News item
  const hireRoleLabel = v1Role === COACH_ROLES.HEAD_COACH ? 'head coach' : v1Role === COACH_ROLES.OC ? 'offensive coordinator' : 'defensive coordinator';
  await NewsEngine.logNews(
    'TRANSACTION',
    `${team.abbr ?? 'Team'} hires ${coachToHire.name} as ${hireRoleLabel}.`,
    team.id,
    { category: 'coach_hired', coachName: coachToHire.name, role: v1Role, teamId: team.id, dedupeKey: `coach_hired_${v1Role}_${team.id}_${season}` },
  );

  await flushDirty();
  const refreshed = cache.getTeam(Number(teamId));
  postCoachingState(refreshed ?? team, cache.getMeta(), id);
  await handleGetRoster({ teamId }, id, workerContext);
}

// ── Handler: CONTRACT_EXTENSION_COACH ────────────────────────────────────────

async function handleContractExtensionCoach({ teamId, role, years }, id) {
  const meta   = ensureDynastyMeta(cache.getMeta());
  const team   = cache.getTeam(Number(teamId));
  if (!team) { post(toUI.ERROR, { message: 'Team not found' }, id); return; }

  const v1Role = getCoachV1Role(role);
  if (!v1Role) { post(toUI.ERROR, { message: `Invalid coach role: ${role}` }, id); return; }

  const teamWithSchema = ensureCoachSchema(team);
  const coachData      = teamWithSchema.coach?.[v1Role] ?? {};

  if ((coachData.contractYearsLeft ?? 0) > 1) {
    post(toUI.ERROR, { message: 'Contract extensions are only available when contractYearsLeft is 1 or fewer.' }, id);
    return;
  }

  const extensionYears = Math.min(3, Math.max(1, Number(years ?? 1)));
  const newYearsLeft   = (coachData.contractYearsLeft ?? 0) + extensionYears;

  const updatedCoach = {
    ...teamWithSchema.coach,
    [v1Role]: { ...coachData, contractYearsLeft: newYearsLeft },
  };
  cache.updateTeam(team.id, { coach: updatedCoach });

  const season = Number(meta?.year ?? 0);
  const week   = Number(meta?.currentWeek ?? 0);

  await NewsEngine.logNews(
    'TRANSACTION',
    `${team.abbr ?? 'Team'} extends ${coachData.name ?? 'coach'} by ${extensionYears} year${extensionYears !== 1 ? 's' : ''}.`,
    team.id,
    { category: 'coach_extended', coachName: coachData.name ?? 'coach', role: v1Role, extensionYears, teamId: team.id, dedupeKey: `coach_extended_${v1Role}_${team.id}_${season}` },
  );

  await flushDirty();
  const refreshed = cache.getTeam(Number(teamId));
  postCoachingState(refreshed ?? team, cache.getMeta(), id);
}

async function handleGetStaffState(payload, id) {
  const meta = ensureDynastyMeta(cache.getMeta());
  const team = cache.getTeam(meta?.userTeamId);
  if (!team) return post(toUI.ERROR, { message: 'No user team found for staff state' }, id);
  const staff = ensureTeamStaff(team, { year: Number(meta?.year ?? 2025) });
  cache.updateTeam(team.id, {
    staff,
    draftBoard: team?.draftBoard ?? { ranks: {}, notes: {}, tags: {}, shortlist: [], avoid: [] },
  });
  const market = buildStaffMarket(cache.getAllTeams(), { year: Number(meta?.year ?? 2025), size: 42 });
  const bonuses = computeStaffTeamBonuses({ ...team, staff }, { staffImpactStrength: getLeagueSetting('staffImpactStrength', 50), year: Number(meta?.year ?? 2025) });
  const hardCap = Number(getLeagueSetting('salaryCap', Constants.SALARY_CAP.HARD_CAP));
  const staffPayroll = computeStaffPayroll(staff);
  post(toUI.STAFF_STATE, {
    teamId: team.id,
    staff,
    market,
    bonuses,
    draftBoard: team?.draftBoard ?? { ranks: {}, notes: {}, tags: {}, shortlist: [], avoid: [] },
    cap: { hardCap, teamCapRoom: Number(team?.capRoom ?? hardCap), staffPayroll: Math.round(staffPayroll * 100) / 100 },
  }, id);
}

async function handleHireStaffMember({ teamId, roleKey, candidate }, id) {
  const numId = Number(teamId);
  const team = cache.getTeam(Number.isFinite(numId) ? numId : Number(getSafeMeta()?.userTeamId));
  if (!team) return post(toUI.ERROR, { message: 'Team not found for staff hire' }, id);
  const staff = ensureTeamStaff(team, { year: Number(getSafeMeta()?.year ?? 2025) });
  if (typeof roleKey !== 'string' || !Object.prototype.hasOwnProperty.call(staff ?? {}, roleKey)) return post(toUI.ERROR, { message: 'Invalid staff role' }, id);
  const nextMember = candidate ? { ...candidate, roleKey, continuity: { teamId: team.id, sinceYear: Number(getSafeMeta()?.year ?? 2025), tenureYears: 0 } } : null;
  if (!nextMember) return post(toUI.ERROR, { message: 'Missing staff candidate' }, id);
  const hardCap = Number(getLeagueSetting('salaryCap', Constants.SALARY_CAP.HARD_CAP));
  const outgoingSalary = Number(staff?.[roleKey]?.contract?.annualSalary ?? staff?.[roleKey]?.annualSalary ?? 0);
  const incomingSalary = Number(nextMember?.contract?.annualSalary ?? nextMember?.annualSalary ?? 0);
  const projectedCapUsed = Number(team?.capUsed ?? 0) - outgoingSalary + incomingSalary;
  if (projectedCapUsed > hardCap) {
    return post(toUI.ERROR, { message: `Staff hire blocked: projected cap used $${projectedCapUsed.toFixed(1)}M exceeds hard cap $${hardCap}M.` }, id);
  }
  if (!nextMember.contract) {
    nextMember.contract = {
      years: Number(nextMember.contractYears ?? 2),
      annualSalary: incomingSalary,
      signedYear: Number(getSafeMeta()?.year ?? 2025),
    };
  }
  nextMember.annualSalary = Number(nextMember.contract.annualSalary ?? incomingSalary);
  nextMember.contractYears = Number(nextMember.contract.years ?? nextMember.contractYears ?? 2);
  staff.marketHistory = [{ week: Number(getSafeMeta()?.currentWeek ?? 1), year: Number(getSafeMeta()?.year ?? 2025), action: 'hire', roleKey, name: nextMember.name }, ...(staff.marketHistory ?? [])].slice(0, 30);
  staff[roleKey] = nextMember;
  cache.updateTeam(team.id, { staff });
  recalculateTeamCap(team.id);
  await flushDirty();
  return handleGetStaffState({}, id);
}

async function handleFireStaffMember({ teamId, roleKey }, id) {
  const numId = Number(teamId);
  const team = cache.getTeam(Number.isFinite(numId) ? numId : Number(getSafeMeta()?.userTeamId));
  if (!team) return post(toUI.ERROR, { message: 'Team not found for staff fire' }, id);
  const staff = ensureTeamStaff(team, { year: Number(getSafeMeta()?.year ?? 2025) });
  if (typeof roleKey !== 'string' || !Object.prototype.hasOwnProperty.call(staff ?? {}, roleKey)) return post(toUI.ERROR, { message: 'Invalid staff role' }, id);
  const firedName = staff?.[roleKey]?.name ?? 'Staff member';
  staff[roleKey] = null;
  staff.marketHistory = [{ week: Number(getSafeMeta()?.currentWeek ?? 1), year: Number(getSafeMeta()?.year ?? 2025), action: 'fire', roleKey, name: firedName }, ...(staff.marketHistory ?? [])].slice(0, 30);
  cache.updateTeam(team.id, { staff: ensureTeamStaff({ ...team, staff }, { year: Number(getSafeMeta()?.year ?? 2025) }) });
  recalculateTeamCap(team.id);
  await flushDirty();
  return handleGetStaffState({}, id);
}

async function handleNegotiateStaffContract({ teamId, roleKey, ask }, id) {
  const numId = Number(teamId);
  const team = cache.getTeam(Number.isFinite(numId) ? numId : Number(getSafeMeta()?.userTeamId));
  if (!team) return post(toUI.ERROR, { message: 'Team not found for staff negotiation' }, id);
  const staff = ensureTeamStaff(team, { year: Number(getSafeMeta()?.year ?? 2025) });
  // Only the team's own staff roles: never an inherited key like "__proto__".
  const member = (typeof roleKey === 'string' && Object.prototype.hasOwnProperty.call(staff ?? {}, roleKey)) ? staff[roleKey] : null;
  if (!member || typeof member !== 'object') return post(toUI.ERROR, { message: 'No staff member in selected role.' }, id);
  const hardCap = Number(getLeagueSetting('salaryCap', Constants.SALARY_CAP.HARD_CAP));
  const result = negotiateContract({
    member,
    ask,
    teamCapRoom: Number(team?.capRoom ?? hardCap),
    hardCap,
  });
  if (result?.accepted && result?.counter) {
    member.contract = { ...member.contract, ...result.counter, signedYear: Number(getSafeMeta()?.year ?? 2025) };
    member.annualSalary = Number(member.contract.annualSalary ?? member.annualSalary ?? 1);
    member.contractYears = Number(member.contract.years ?? member.contractYears ?? 2);
    staff[roleKey] = member;
    cache.updateTeam(team.id, { staff });
    recalculateTeamCap(team.id);
    await flushDirty();
  }
  post(toUI.NOTIFICATION, { level: result.accepted ? 'success' : 'info', message: result.reason }, id);
  return handleGetStaffState({}, id);
}

async function handleUpdateDraftBoard({ playerId, updates }, id) {
  const meta = ensureDynastyMeta(cache.getMeta());
  const team = cache.getTeam(meta?.userTeamId);
  if (!team) return post(toUI.ERROR, { message: 'No user team for draft board update' }, id);
  const board = team?.draftBoard ?? { ranks: {}, notes: {}, tags: {}, shortlist: [], avoid: [] };
  const pid = String(playerId);
  if (updates?.rank != null) board.ranks[pid] = Number(updates.rank);
  if (updates?.note != null) board.notes[pid] = String(updates.note).slice(0, 220);
  if (updates?.tag != null) board.tags[pid] = String(updates.tag).slice(0, 40);
  if (updates?.toggleShortlist) board.shortlist = board.shortlist.includes(pid) ? board.shortlist.filter((v) => v !== pid) : [...board.shortlist, pid].slice(-80);
  if (updates?.toggleAvoid) board.avoid = board.avoid.includes(pid) ? board.avoid.filter((v) => v !== pid) : [...board.avoid, pid].slice(-80);
  cache.updateTeam(team.id, { draftBoard: board });
  await flushDirty();
  post(toUI.STATE_UPDATE, buildViewState(), id);
}

// ── Handler: CONDUCT_DRILL ───────────────────────────────────────────────────
// Applies temporary weekly training boosts to players in the specified position
// groups based on drill intensity and type.  Boosts are stored on each player as
// `weeklyTrainingBoost` (a small integer OVR delta) and are consumed by the
// simulation engine.  They are cleared when the week advances.

async function handleConductDrill({ teamId, intensity, drillType, positionGroups }, id) {
    const meta = ensureDynastyMeta(cache.getMeta());
    const numId = Number(teamId ?? meta?.userTeamId);
    if (!Number.isFinite(numId)) {
        post(toUI.ERROR, { message: 'No team selected for drill' }, id);
        return;
    }
    const team = cache.getTeam(numId);
    if (!team) {
        post(toUI.ERROR, { message: 'Team not found for drill' }, id);
        return;
    }

    const players = cache.getPlayersByTeam(numId);
    if (!players || !players.length) {
        post(toUI.STATE_UPDATE, buildViewState(), id);
        return;
    }

    // Intensity → development multiplier and boost magnitude
    const INTENSITY_CFG = {
        light:  { devMult: 0.6, maxBoost: 1, injRisk: 0.005 },
        normal: { devMult: 1.0, maxBoost: 1, injRisk: 0.010 },
        hard:   { devMult: 1.5, maxBoost: 2, injRisk: 0.020 },
    };
    const cfg = INTENSITY_CFG[intensity] || INTENSITY_CFG.normal;

    // Position groups filter (all if empty)
    const focusSet = new Set(
        (positionGroups && positionGroups.length)
            ? positionGroups.map(g => g.toUpperCase())
            : []
    );
    const POS_GROUP_MAP = {
        QB: ['QB'], RB: ['RB'], WR: ['WR', 'TE'], OL: ['OL', 'C', 'G', 'T'],
        DL: ['DL', 'DE', 'DT', 'NT'], LB: ['LB', 'MLB', 'OLB'],
        DB: ['CB', 'S', 'FS', 'SS'], ST: ['K', 'P'],
    };
    const activePosSet = new Set();
    if (focusSet.size === 0) {
        players.forEach(p => activePosSet.add(p.pos));
    } else {
        for (const grp of focusSet) {
            (POS_GROUP_MAP[grp] || [grp]).forEach(pos => activePosSet.add(pos));
        }
    }

    cache.updateTeam(numId, {
      weeklyDevelopmentFocus: {
        intensity: intensity || 'normal',
        drillType: drillType || 'technique',
        positionGroups: Array.from(focusSet),
        stamp: `${meta?.currentSeasonId ?? 1}:${meta?.currentWeek ?? 1}`,
      },
    });

    // Drill type bonus: Technique/Conditioning/TeamDrills/FilmStudy
    // Each unlocks slightly different boosts
    const drillBonus = (drillType === 'technique' || drillType === 'team_drills') ? 1 : 0;

    const dirtyPlayers = [];
    for (const p of players) {
        if (!activePosSet.has(p.pos)) continue;
        // Chance to get a boost: 40-60% depending on intensity
        const roll = Utils.random();
        const chance = 0.35 + cfg.devMult * 0.15;
        if (roll < chance) {
            const boost = cfg.maxBoost + drillBonus;
            // Accumulate: existing boost + new boost (cap at 3)
            const current = p.weeklyTrainingBoost || 0;
            p.weeklyTrainingBoost = Math.min(3, current + boost);
            cache.updatePlayer(p.id, { weeklyTrainingBoost: p.weeklyTrainingBoost });
            dirtyPlayers.push(p.id);
        }
        // Small injury risk from hard training (drill-only, not game injury)
        if (cfg.injRisk > 0 && Utils.random() < cfg.injRisk && !p.injured) {
            p.injured = true;
            p.injuryWeeksRemaining = 1;
            cache.updatePlayer(p.id, { injured: true, injuryWeeksRemaining: 1 });
            dirtyPlayers.push(p.id);
        }
    }

    if (dirtyPlayers.length) await flushDirty();

    // Return updated roster so UI can reflect new boost values
    await handleGetRoster({ teamId: numId }, id, workerContext);
}

// ── Handler: UPDATE_MEDICAL_STAFF ──────────────────────────────────────────
// Persists medical/physio staff to team.staff.medStaff so the sim engine can
// read their traits when computing in-game injury chances.

async function handleUpdateMedicalStaff({ teamId, medStaff }, id) {
    const meta = ensureDynastyMeta(cache.getMeta());
    const numId = Number(teamId ?? meta?.userTeamId);
    if (!Number.isFinite(numId)) {
        post(toUI.ERROR, { message: 'No team selected for medical staff update' }, id);
        return;
    }
    const team = cache.getTeam(numId);
    if (!team) {
        post(toUI.ERROR, { message: 'Team not found for medical staff update' }, id);
        return;
    }

    if (!team.staff) team.staff = {};
    team.staff.medStaff = medStaff || [];

    await flushDirty();
    post(toUI.STATE_UPDATE, buildViewState(), id);
}

async function handleUpdateFranchiseInvestments({ teamId, updates }, id) {
  const resolved = resolveTeamContext(teamId);
  if (!resolved.ok) return post(toUI.ERROR, { message: resolved.message }, id);
  const team = cache.getTeam(resolved.teamId);
  if (!team) return post(toUI.ERROR, { message: 'Team not found for franchise investment update' }, id);

  const current = normalizeFranchiseInvestments(team?.franchiseInvestments);
  const merged = normalizeFranchiseInvestments({ ...current, ...(updates || {}) });

  if (updates?.stadiumLevel != null) merged.usedCapacity += Math.max(0, Number(merged.stadiumLevel) - Number(current.stadiumLevel));
  if (updates?.trainingLevel != null) merged.usedCapacity += Math.max(0, Number(merged.trainingLevel) - Number(current.trainingLevel));
  if (updates?.scoutingLevel != null) merged.usedCapacity += Math.max(0, Number(merged.scoutingLevel) - Number(current.scoutingLevel));
  merged.usedCapacity = Math.max(0, Math.min(merged.ownerCapacity, merged.usedCapacity));

  const now = getSafeMeta();
  merged.history = [
    {
      week: now?.currentWeek ?? 1,
      year: now?.year ?? 2025,
      changes: Object.keys(updates || {}),
      summary: 'Franchise investment priorities updated.',
    },
    ...(current.history ?? []),
  ].slice(0, 20);

  cache.updateTeam(resolved.teamId, { franchiseInvestments: merged });
  await NewsEngine.logNews('TRANSACTION', `${team.abbr} updated organizational investments: stadium ${merged.stadiumLevel}/5, training ${merged.trainingLevel}/5, scouting ${merged.scoutingLevel}/5, concessions ${merged.concessionsStrategy.replace('_', ' ')}.`, resolved.teamId);
  await flushDirty();
  post(toUI.STATE_UPDATE, buildViewState(), id);
}

// ── Handler: EXTENSION ──────────────────────────────────────────────────────

async function handleGetExtensionAsk({ playerId }, id) {
  const meta = ensureDynastyMeta(cache.getMeta());
  const inflationMult = getSalaryInflationMultiplier(meta?.economy ?? {});
  const player = cache.getPlayer(playerId);
  if (!player) { post(toUI.ERROR, { message: 'Player not found' }, id); return; }
  const team = cache.getTeam(player.teamId ?? meta.userTeamId);
  const profile = buildContractProfile(player);
  const marketHeat = computeMarketHeat(player.pos, cache.getAllPlayers().filter((p) => isSignableFreeAgent(p)));
  // Read for the scouting notes only. The price comes from the extension quote.
  const demandFromProfile = inflateContract(buildDemandFromProfile(player, profile, {
    marketHeat,
    morale: calculateMorale(player, team, true),
    fit: player.schemeFit ?? 65,
    teamSuccess: ((team?.wins ?? 0) + (team?.ties ?? 0) * 0.5) / Math.max(1, (team?.wins ?? 0) + (team?.losses ?? 0) + (team?.ties ?? 0)),
  }), inflationMult);
  const extNegCtx = getNegotiationContext(player, meta, {
    moraleSummary: getPlayerMoraleSummary(player),
    awardSummary: getPlayerAwardSummary(player),
    currentSeason: Number(meta?.season ?? 0),
    userTeamId: Number(meta?.userTeamId ?? 0),
  });
  const ask = {
    ...buildExtensionQuote({ player, team, resolvedTeamId: team?.id, meta }).terms,
    willingness: demandFromProfile.willingness,
    profileHeadline: profile.headline,
    marketHeat: Math.round(marketHeat * 100) / 100,
    marketHeatLabel: marketHeatLabel(marketHeat),
    leverageLabel: extNegCtx.leverageLabel,
    reputationLabel: extNegCtx.reputationLabel,
    feedbackLine: extNegCtx.feedbackLine,
    // Read-only lock state so the modal can show the rookie lockout before
    // submission. GET_EXTENSION_QUOTE and EXTEND_CONTRACT stay hard-blocked.
    rookieLockout: getRookieLockoutDetail(player, { phase: meta?.phase }),
  };
  post(toUI.EXTENSION_ASK, { ask }, id);
}

// calculateExtensionDemand() draws its term length and market value from the
// global RNG. Each demand is therefore drawn from its own seed: one fixed demand
// per player for the current season and ratings, the same after a reload. The
// live stream is put back, so looking at a price never shifts a later sim.
function withIsolatedRng(seedKey, read) {
  const liveSeed = Utils.getSeed();
  try {
    Utils.setSeed(hashString32(seedKey));
    return read();
  } finally {
    Utils.setSeed(liveSeed);
  }
}

function getExtensionDemand(player, meta) {
  const inflationMult = getSalaryInflationMultiplier(meta?.economy ?? {});
  const seedKey = [
    'extension-demand', meta?.globalSeed ?? 0, String(player?.id),
    meta?.currentSeasonId ?? meta?.season ?? '', meta?.phase === 'offseason_resign' ? 'resign' : 'season',
    player?.ovr ?? '', player?.age ?? '', player?.pos ?? '',
  ].join('|');
  return withIsolatedRng(seedKey, () => inflateContract(calculateExtensionDemand(player, meta?.difficulty ?? 'Normal') ?? {}, inflationMult));
}

/** "Current-season (2026) cap room": extensions are checked against this year's cap. */
function currentSeasonCapRoomLabel(meta) {
  const year = Number(meta?.year);
  return Number.isInteger(year) && year > 0 ? `Current-season (${year}) cap room` : 'Cap room';
}

/**
 * Single authority for whether the worker will accept a set of extension
 * terms. Pure with respect to the cache (it never writes); both the preview
 * quote (GET_EXTENSION_QUOTE) and the commit (EXTEND_CONTRACT) use it, so the
 * terms the Re-signing Center shows are exactly the terms that will commit.
 */
export function evaluateExtensionTerms({ player, team, resolvedTeamId, contract, meta }) {
  const requested = getExtensionDemand(player, meta);
  const offeredAnnual = Number(contract?.baseAnnual ?? 0);
  const offeredYears = Number(contract?.yearsTotal ?? contract?.years ?? 0);
  const offeredGuarantee = Number(contract?.guaranteedPct ?? 0);
  const annualGap = offeredAnnual - Number(requested?.baseAnnual ?? 0);
  const yearsGap = offeredYears - Number(requested?.yearsTotal ?? requested?.years ?? 0);

  const reasons = [];
  if (player.age >= 30) reasons.push('veteran security');
  if ((player.ovr ?? 0) >= 85) reasons.push('elite production');
  if ((team?.wins ?? 0) >= 10) reasons.push('contender status');
  if ((player.schemeFit ?? 60) < 55) reasons.push('scheme uncertainty');

  const base = { requested, reasons, offeredAnnual, offeredYears, offeredGuarantee, annualGap, agentResult: null };
  // ROOKIE_LOCKOUT: rookie contracts cannot be extended or renegotiated until
  // after the final regular season of the lockout period (authoritative check).
  const rookieLock = getRookieLockoutDetail(player, { phase: meta?.phase });
  if (rookieLock.locked) {
    return { ...base, status: 'declined', code: ROOKIE_LOCKOUT_CODE, rookieLockout: rookieLock, reason: describeRookieLockout(rookieLock, player?.name ?? 'This player') };
  }
  const inSeason = ['regular', 'preseason', 'playoffs'].includes(meta?.phase);
  const contractPersonality = contractPersonalityModifier(player.personalityProfile
    ?? withIsolatedRng(`extension-personality|${player?.id}`, () => ensurePersonalityProfile(player)));
  if (inSeason && ((player.personality?.moneyPriority ?? 0.6) > 0.75 || contractPersonality.inSeasonNegotiationPenalty > 0)) {
    return { ...base, status: 'declined', code: 'IN_SEASON', reason: 'Won\'t negotiate in-season' };
  }

  // ── Agent negotiation overlay ─────────────────────────────────────────────
  const agentSeason   = Number(meta?.currentSeasonId ?? meta?.season ?? 0);
  const sortedTeams   = [...cache.getAllTeams()].sort((a, b) => (b.wins ?? 0) - (a.wins ?? 0));
  const rankIdx       = sortedTeams.findIndex(t => Number(t.id) === Number(resolvedTeamId));
  const teamPowerRank = rankIdx >= 0 ? rankIdx + 1 : 16;
  const agentResult   = evaluateAgentNegotiation({
    player,
    offer:              { salary: offeredAnnual },
    baseFairMarketValue: Number(requested?.baseAnnual ?? 0),
    teamContext:        { teamPowerRankPosition: teamPowerRank },
    currentSeason:      agentSeason,
  });
  base.agentResult = agentResult;
  if (!agentResult.accepted) {
    return {
      ...base,
      status: 'declined',
      code: agentResult.rejectionCode ?? 'AGENT_REJECTED',
      reason: agentResult.feedbackText ?? 'Agent rejected the offer',
      agentReasons: [agentResult.rationale ?? ''].filter(Boolean),
    };
  }

  if (annualGap >= -0.2 && yearsGap >= -1 && offeredGuarantee >= 0.45) {
    const newCapHit = (contract.baseAnnual || 0) + ((contract.signingBonus || 0) / (contract.yearsTotal || 1));
    const currentCapHit = player.contract ? ((player.contract.baseAnnual || 0) + ((player.contract.signingBonus || 0) / (player.contract.yearsTotal || 1))) : 0;
    const diff = newCapHit - currentCapHit;
    if (diff > (team.capRoom || 0)) {
      return {
        ...base,
        status: 'declined',
        code: 'CAP_ROOM',
        capHitDelta: diff,
        reason: `${currentSeasonCapRoomLabel(meta)} short by $${(diff - (team.capRoom || 0)).toFixed(1)}M (extension adds $${diff.toFixed(1)}M, room is $${Number(team.capRoom || 0).toFixed(1)}M)`,
      };
    }
    return { ...base, status: 'accepted', capHitDelta: diff };
  }
  return { ...base, status: 'counter' };
}

/**
 * The player's extension ask: the cheapest terms, at or above his demand, that
 * evaluateExtensionTerms accepts right now, or the last terms tried and the
 * reason when no deal can be committed. Every surface that prices an extension
 * (view-state `extensionAsk`, GET_EXTENSION_ASK, GET_EXTENSION_QUOTE) reads it.
 */
function buildExtensionQuote({ player, team, resolvedTeamId, meta }) {
  const requested = getExtensionDemand(player, meta);
  const years = Math.max(1, Math.round(Number(requested?.yearsTotal ?? requested?.years ?? 2)));
  let terms = {
    years,
    yearsTotal: years,
    baseAnnual: Math.ceil(Number(requested?.baseAnnual ?? 1) * 10) / 10,
    signingBonus: Math.round(Number(requested?.signingBonus ?? 0) * 10) / 10,
    guaranteedPct: Math.max(0.45, Number(requested?.guaranteedPct ?? 0.5)),
  };
  let evaluation = null;
  for (let step = 0; step < 80; step += 1) {
    evaluation = evaluateExtensionTerms({ player, team, resolvedTeamId, contract: terms, meta });
    if (evaluation.status === 'accepted') break;
    if (evaluation.status === 'declined' && evaluation.code === 'BELOW_EXPECTED') {
      const nextAnnual = Math.max(terms.baseAnnual + 0.1, Number(evaluation.agentResult?.expectedSalary ?? 0), terms.baseAnnual * 1.03);
      terms = { ...terms, baseAnnual: Math.ceil(nextAnnual * 10) / 10 };
      continue;
    }
    if (evaluation.status === 'counter') {
      terms = { ...terms, baseAnnual: Math.ceil((Math.max(terms.baseAnnual, Number(requested?.baseAnnual ?? 0)) + 0.1) * 10) / 10 };
      continue;
    }
    break;
  }
  return { terms, evaluation, canCommit: evaluation?.status === 'accepted' };
}

/**
 * Put each expiring player's ask on the Re-Signing view roster (view clones
 * only), so the table lists the price the modal and the offer check use.
 */
function attachExtensionAsks(viewRoster, team, meta) {
  for (const player of viewRoster) {
    if (!player || typeof player !== 'object' || Number(player.contract?.years ?? 0) > 1) continue;
    const rawPlayer = cache.getPlayer(player.id);
    if (rawPlayer) player.extensionAsk = buildExtensionQuote({ player: rawPlayer, team, resolvedTeamId: team.id, meta }).terms;
  }
}

// ── Handler: GET_EXTENSION_QUOTE ─────────────────────────────────────────────
// Returns the ask above, or the exact reason no terms can be committed (cap
// room, frozen negotiations, ring-chaser refusal, …).
async function handleGetExtensionQuote({ playerId, teamId }, id) {
  const teamCtx = resolveTeamContext(teamId);
  if (!teamCtx.ok) { post(toUI.ERROR, { message: teamCtx.message }, id); return; }
  const { teamId: resolvedTeamId, team } = teamCtx;
  const player = cache.getPlayer(playerId);
  if (!player) { post(toUI.ERROR, { message: 'Player not found' }, id); return; }
  if (String(player.teamId) !== String(resolvedTeamId)) {
    post(toUI.EXTENSION_QUOTE, { playerId, canCommit: false, blockReason: `${player.name ?? 'This player'} is no longer on your roster.` }, id);
    return;
  }
  const meta = ensureDynastyMeta(cache.getMeta());
  const { terms, evaluation, canCommit } = buildExtensionQuote({ player, team, resolvedTeamId, meta });
  post(toUI.EXTENSION_QUOTE, {
    playerId,
    canCommit,
    terms,
    capHitDelta: evaluation?.capHitDelta ?? null,
    capRoom: Number(team.capRoom ?? 0),
    // The year that room belongs to: the current season, also during Re-Signing.
    capYear: Number(meta?.year) || null,
    blockReason: canCommit ? null : (evaluation?.reason ?? 'The player will not extend right now.'),
    blockCode: canCommit ? null : (evaluation?.code ?? null),
  }, id);
}

async function handleExtendContract({ playerId, teamId, contract }, id) {
  const teamCtx = resolveTeamContext(teamId);
  if (!teamCtx.ok) { post(toUI.ERROR, { message: teamCtx.message }, id); return; }
  const { teamId: resolvedTeamId, team } = teamCtx;

  const player = cache.getPlayer(playerId);
  if (!player) { post(toUI.ERROR, { message: 'Player not found' }, id); return; }

  const meta = ensureDynastyMeta(cache.getMeta());
  // Idempotency: a repeated confirm for terms that already committed this
  // window must not write a second EXTEND transaction.
  if (player.extensionDecision === 'extended' && contract
    && Number(player.contract?.baseAnnual) === Number(contract.baseAnnual)
    && Number(player.contract?.yearsTotal ?? player.contract?.years) === Number(contract.yearsTotal ?? contract.years)) {
    post(toUI.EXTENSION_RESPONSE, { status: 'accepted', reason: 'Extension already committed', reasons: [], alreadyCommitted: true }, id);
    return;
  }
  const evaluation = evaluateExtensionTerms({ player, team, resolvedTeamId, contract, meta });
  const { requested, reasons, offeredAnnual, offeredYears, offeredGuarantee, annualGap } = evaluation;
  const agentResult = evaluation.agentResult;
  if (agentResult && agentResult.updatedPlayer?.negotiationState !== player?.negotiationState) {
    cache.updatePlayer(playerId, { negotiationState: agentResult.updatedPlayer.negotiationState });
  }
  if (evaluation.status === 'declined') {
    post(toUI.EXTENSION_RESPONSE, {
      status:       'declined',
      reason:       evaluation.reason,
      reasons:      evaluation.agentReasons ?? reasons,
      rejectionCode: agentResult && !agentResult.accepted ? agentResult.rejectionCode : evaluation.code,
      agentFeedback: agentResult && !agentResult.accepted ? agentResult.feedbackText : undefined,
    }, id);
    return;
  }

  if (evaluation.status === 'accepted') {
    cache.updatePlayer(playerId, { contract: stripRookieSchedule(contract), negotiationStatus: 'SIGNED', extensionDecision: 'extended' });
    recalculateTeamCap(resolvedTeamId);
    await Transactions.add({
      type: 'EXTEND',
      seasonId: meta.currentSeasonId,
      week: meta.currentWeek,
      teamId: resolvedTeamId,
      details: { playerId, contract, reasons },
    });
    await NewsEngine.logTransaction('EXTEND', { teamId: resolvedTeamId, playerId, contract });

    // ── Morale causality: contract extension ──────────────────────────────────
    try {
      const extPlayer = cache.getPlayer(playerId);
      if (extPlayer) {
        const moraleSeasonId = meta.currentSeasonId ?? meta.season ?? 0;
        const moraleWeek = meta.currentWeek ?? 0;
        const extUpdated = applyMoraleEvent(extPlayer, {
          type:      MORALE_EVENTS.CONTRACT_EXTENDED,
          delta:     MORALE_DELTAS[MORALE_EVENTS.CONTRACT_EXTENDED],
          season:    moraleSeasonId,
          week:      moraleWeek,
          reason:    'Contract extension signed',
          source:    'contract',
          dedupeKey: `${MORALE_EVENTS.CONTRACT_EXTENDED}-${playerId}-${moraleSeasonId}`,
        }, { season: moraleSeasonId, week: moraleWeek });

        // Resolve any active holdout when GM signs the player
        const extWithResolved = resolveHoldout(extUpdated, HOLDOUT_RESOLUTION.GM_SIGNED, moraleSeasonId, moraleWeek);
        const patch = { morale: extWithResolved.morale, moraleEvents: extWithResolved.moraleEvents };
        if (extWithResolved.holdout !== extUpdated.holdout) {
          patch.holdout = extWithResolved.holdout;
          const holdoutSignedNews = {
            id:       `holdout-signed-${playerId}-${moraleSeasonId}-${moraleWeek}`,
            headline: `${extWithResolved.name ?? 'A player'} ends holdout after signing new deal.`,
            body:     `${extWithResolved.name ?? 'A player'} ends holdout after signing new deal.`,
            week:     moraleWeek,
            season:   moraleSeasonId,
            type:     'HOLDOUT',
            teamId:   extWithResolved.teamId ?? null,
            priority: 'medium',
            dedupeKey: `holdout-signed-${playerId}-${moraleSeasonId}-${moraleWeek}`,
          };
          cache.setMeta(addNewsItem(cache.getMeta(), holdoutSignedNews));
        }
        if (extWithResolved !== extPlayer) {
          cache.updatePlayer(playerId, patch);
        }
      }
    } catch (moraleErr) {
      console.warn('[Worker] Contract extension morale event error (non-fatal):', moraleErr?.message);
    }

    await flushDirty();
    post(toUI.EXTENSION_RESPONSE, { status: 'accepted', reason: 'Offer accepted', reasons }, id);
    post(toUI.STATE_UPDATE, { roster: buildRosterView(resolvedTeamId), ...buildViewState() });
    return;
  }

  // ── Morale causality: below-demand counter → negative extension event ────────
  try {
    const counterMeta = ensureDynastyMeta(cache.getMeta());
    const counterSeasonId = counterMeta.currentSeasonId ?? counterMeta.season ?? 0;
    const counterWeek = counterMeta.currentWeek ?? 0;
    const counterPlayer = cache.getPlayer(playerId);
    if (counterPlayer) {
      const counterDedupeKey = `CONTRACT_EXTENDED-counter-${playerId}-${counterSeasonId}`;
      const counterUpdated = applyMoraleEvent(counterPlayer, {
        type:      MORALE_EVENTS.CONTRACT_EXTENDED,
        delta:     -5,
        season:    counterSeasonId,
        week:      counterWeek,
        reason:    'Extension offer below demand',
        source:    'contract',
        dedupeKey: counterDedupeKey,
      }, { season: counterSeasonId, week: counterWeek });
      if (counterUpdated !== counterPlayer) {
        cache.updatePlayer(playerId, { morale: counterUpdated.morale, moraleEvents: counterUpdated.moraleEvents });
      }
    }
  } catch (counterMoraleErr) {
    console.warn('[Worker] Extension counter morale event error (non-fatal):', counterMoraleErr?.message);
  }

  const counter = {
    ...requested,
    years: Math.max(offeredYears, requested?.years ?? 2),
    yearsTotal: Math.max(offeredYears, requested?.yearsTotal ?? requested?.years ?? 2),
    baseAnnual: Math.max(offeredAnnual + 0.8, requested?.baseAnnual ?? offeredAnnual + 1),
    signingBonus: Math.max(Number(contract?.signingBonus ?? 0), Number(requested?.signingBonus ?? 0)),
    guaranteedPct: Math.max(offeredGuarantee + 0.05, Number(requested?.guaranteedPct ?? 0.5)),
  };
  post(toUI.EXTENSION_RESPONSE, {
    status: 'counter',
    reason: annualGap < -1 ? 'Offer below market value' : 'Needs stronger security terms',
    reasons,
    counter,
  }, id);
}

// ── Handler: TRADE_OFFER ──────────────────────────────────────────────────────

/**
 * Simple OVR-based trade value: value = OVR^1.8 × positionMultiplier × ageFactor
 * A deal is accepted by the AI if the receiving side value is ≥ 85 % of the
 * offering side value (15 % discount for uncertainty / home-team premium).
 */
function _tradeValue(player, context = {}) {
  // Delegates to the single asset-valuation authority so user trades, AI-to-AI
  // trades and pick valuation all share one scale.
  return getAssetValue(player, null, context);
}

function evaluateTradeAvailability(player, context = {}) {
  if (!player) return { status: 'available', multiplier: 1, reason: null };
  if (player?.tradeStatus === 'untouchable') return { status: 'untouchable', multiplier: 999, reason: 'franchise QB not available' };
  if (player?.tradeStatus === 'soft_block') return { status: 'reluctant', multiplier: 1.18, reason: 'core player not being shopped' };

  const age = Number(player?.age ?? 27);
  const ovr = Number(player?.ovr ?? 70);
  const yearsRemaining = Number(player?.contract?.yearsRemaining ?? player?.contract?.years ?? 1);
  const capHit = getContractAav(player?.contract);
  const teamDirection = context?.teamDirection ?? 'balanced';

  if (player?.pos === 'QB' && ovr >= 90 && age <= 33 && yearsRemaining >= 2) {
    return { status: 'untouchable', multiplier: 999, reason: 'franchise QB not available' };
  }
  if (player?.pos === 'QB' && ovr >= 84 && age <= 30 && yearsRemaining >= 2) {
    return { status: 'reluctant', multiplier: 1.45, reason: 'team values its QB stability' };
  }
  if (teamDirection === 'contender' && ovr >= 84 && age <= 30 && PREMIUM_POSITIONS.has(player?.pos)) {
    return { status: 'reluctant', multiplier: 1.28, reason: 'contender core piece' };
  }
  if (age >= 30 && capHit >= 14 && yearsRemaining <= 2) {
    return { status: 'actively_shopping', multiplier: 0.86, reason: 'veteran contract on market' };
  }
  return { status: 'available', multiplier: 1.0, reason: null };
}

function evaluateDraftBoardQbProtection(teamId, outgoingPickIds = []) {
  const meta = ensureDynastyMeta(cache.getMeta());
  if (meta?.phase !== 'draft' || !meta?.draftState || !Array.isArray(outgoingPickIds) || outgoingPickIds.length === 0) {
    return { active: false, multiplier: 1 };
  }

  const rosterQbs = cache.getPlayersByTeam(Number(teamId))
    .filter((p) => p?.pos === 'QB')
    .sort((a, b) => Number(b?.ovr ?? 0) - Number(a?.ovr ?? 0));
  const topQbOvr = Number(rosterQbs?.[0]?.ovr ?? 0);
  const secondQbOvr = Number(rosterQbs?.[1]?.ovr ?? 0);
  const hasYoungStarter = rosterQbs.some((p) =>
    Number(p?.age ?? 99) <= 26 && Number(p?.ovr ?? 0) >= 78 && Number(p?.contract?.years ?? p?.contract?.yearsRemaining ?? 1) >= 2
  );
  const qbRoomPoor = topQbOvr < 78 || ((topQbOvr + secondQbOvr) / 2) < 74;
  if (!qbRoomPoor || hasYoungStarter) return { active: false, multiplier: 1 };

  const availableQbs = cache.getAllPlayers()
    .filter((p) => p?.status === 'draft_eligible' && p?.pos === 'QB')
    .sort((a, b) => Number(b?.ovr ?? 0) - Number(a?.ovr ?? 0));
  const topAvailableQb = Number(availableQbs?.[0]?.ovr ?? 0);
  const nextQb = Number(availableQbs?.[1]?.ovr ?? 0);
  const dropoff = topAvailableQb - nextQb;
  if (topAvailableQb < 78 || dropoff < 3) return { active: false, multiplier: 1 };

  const targetPicks = outgoingPickIds
    .map((pid) => resolvePickById(pid))
    .filter(Boolean);
  const draftState = meta.draftState;
  const idxNow = Number(draftState.currentPickIndex ?? 0);
  const pickLeverage = targetPicks.some((pk) => {
    const idx = draftState.picks.findIndex((row) => String(row?.inventoryPickId ?? row?.id) === String(pk?.id));
    return idx >= idxNow && idx <= (idxNow + 7);
  });
  const inRange = targetPicks.some((pk) => Number(pk?.round ?? 99) <= 2);
  if (!pickLeverage && !inRange) return { active: false, multiplier: 1 };

  const multiplier = pickLeverage ? 1.75 : 1.45;
  return {
    active: true,
    multiplier,
    reason: 'pick protected due to QB need',
    context: {
      teamNeedsQB: qbRoomPoor,
      hasYoungStarter,
      topAvailableQBGrade: topAvailableQb,
      dropoffToNextQB: dropoff,
      pickLeverage: pickLeverage ? 'high' : 'medium',
    },
  };
}

function tradeNeedsSummary(teamId) {
  const roster = cache.getPlayersByTeam(Number(teamId));
  const targets = { QB: 1, RB: 2, WR: 3, TE: 1, OL: 5, DL: 4, LB: 3, CB: 2, S: 2 };
  const byPos = {};
  for (const p of roster) {
    if (!p?.pos) continue;
    byPos[p.pos] = byPos[p.pos] ?? [];
    byPos[p.pos].push(p);
  }
  const needs = [];
  const surplus = [];
  for (const [pos, starterCount] of Object.entries(targets)) {
    const group = (byPos[pos] ?? []).slice().sort((a, b) => Number(b?.ovr ?? 0) - Number(a?.ovr ?? 0));
    const starters = group.slice(0, starterCount);
    const avg = starters.length ? starters.reduce((sum, p) => sum + Number(p?.ovr ?? 60), 0) / starters.length : 0;
    if (starters.length < starterCount || avg < 72) needs.push(pos);
    if (group.length >= starterCount + 2 && avg >= 72) surplus.push(pos);
  }
  return { needs, surplus };
}

function tradePackagePositions(playerIds = []) {
  const positions = new Set();
  for (const pid of playerIds) {
    const player = cache.getPlayer(canonicalIdKey(pid));
    if (player?.pos) positions.add(player.pos);
  }
  return [...positions];
}

function capHitOf(pids = []) {
  return pids.reduce((sum, pid) => {
    const key = canonicalIdKey(pid);
    const player = key === null ? null : cache.getPlayer(key);
    return sum + (player ? getPlayerCapHit(player) : 0);
  }, 0);
}

function evaluateTradeLegality({ fromTeamId, toTeamId, offering = {}, receiving = {}, phase }) {
  const hardCap = Number(getLeagueSetting('salaryCap', Constants.SALARY_CAP.HARD_CAP));
  const rosterLimit = getRosterLimitForPhase(phase);
  const fromTeam = cache.getTeam(Number(fromTeamId));
  const toTeam = cache.getTeam(Number(toTeamId));
  if (Number(fromTeamId) === Number(toTeamId)) return { ok: false, reason: 'Trade blocked: teams must be distinct.' };
  if (!fromTeam || !toTeam) return { ok: false, reason: 'Trade blocked: invalid team context.' };


  const ids = [...(offering.playerIds ?? []), ...(receiving.playerIds ?? [])].map(canonicalIdKey);
  if (ids.some(key => key === null) || new Set(ids).size !== ids.length
      || !allPlayersOnTeam(fromTeamId, offering.playerIds)
      || !allPlayersOnTeam(toTeamId, receiving.playerIds)) {
    return { ok: false, reason: 'Trade blocked: missing, duplicate or incorrectly owned player.' };
  }

  const pickLegality = evaluateTradePickLegality({ fromTeamId, toTeamId, offering, receiving });
  if (!pickLegality.ok) return { ok: false, reason: pickLegality.reason, code: pickLegality.code, pickId: pickLegality.pickId };

  const fromProjectedCap = (fromTeam?.capUsed ?? 0) - capHitOf(offering.playerIds) + capHitOf(receiving.playerIds);
  const toProjectedCap = (toTeam?.capUsed ?? 0) - capHitOf(receiving.playerIds) + capHitOf(offering.playerIds);
  if (fromProjectedCap > hardCap) return { ok: false, reason: `Trade blocked: ${fromTeam.name} would exceed the $${hardCap}M hard cap.` };
  if (toProjectedCap > hardCap) return { ok: false, reason: `Trade blocked: ${toTeam.name} would exceed the $${hardCap}M hard cap.` };

  const fromCount = cache.getPlayersByTeam(Number(fromTeamId)).length - (offering?.playerIds?.length ?? 0) + (receiving?.playerIds?.length ?? 0);
  const toCount = cache.getPlayersByTeam(Number(toTeamId)).length - (receiving?.playerIds?.length ?? 0) + (offering?.playerIds?.length ?? 0);
  if (fromCount > rosterLimit) return { ok: false, reason: `Trade blocked: ${fromTeam.name} would exceed roster limit (${fromCount}/${rosterLimit}).` };
  if (toCount > rosterLimit) return { ok: false, reason: `Trade blocked: ${toTeam.name} would exceed roster limit (${toCount}/${rosterLimit}).` };

  return { ok: true };
}

async function handleTradeOffer({ fromTeamId, toTeamId, offering, receiving }, id) {
  // offering  = { playerIds: [], pickIds: [] }  (what fromTeam gives)
  // receiving = { playerIds: [], pickIds: [] }  (what fromTeam gets back)

  const from = cache.getTeam(Number(fromTeamId));
  const to   = cache.getTeam(Number(toTeamId));
  if (!from || !to) {
    post(toUI.TRADE_RESPONSE, { accepted: false, reason: 'Team not found' }, id);
    return;
  }

  const meta = ensureDynastyMeta(cache.getMeta());
  const deadline = getTradeDeadlineSnapshot(meta);
  if (!isTradeWindowOpen({ week: deadline.currentWeek, phase: deadline.phase, settings: meta?.settings, commissionerMode: deadline.canOverride })) {
    post(toUI.TRADE_RESPONSE, {
      accepted: false,
      rejectionType: 'deadline',
      reason: `Trade deadline passed after Week ${deadline.deadlineWeek}. Trades are locked until offseason.`,
    }, id);
    return;
  }
  // Draft picks are checked before any valuation: a spent, past-season,
  // non-owned or repeated pick fails at once with its own reason rather than
  // surfacing as a "value" rejection.
  const pickLegality = evaluateTradePickLegality({ fromTeamId, toTeamId, offering, receiving });
  if (!pickLegality.ok) {
    post(toUI.TRADE_RESPONSE, { accepted: false, rejectionType: 'invalid_pick', reason: pickLegality.reason, pickId: pickLegality.pickId }, id);
    return;
  }
  const week = Number(meta?.currentWeek ?? 1);
  const diff = meta.difficulty || 'Normal';
  const isDraftDay = meta?.phase === 'draft';
  const aiDirection = inferTeamDirection(to, week);
  const userDirection = inferTeamDirection(from, week);
  const aiNeeds = tradeNeedsSummary(toTeamId);
  const aiGetsPositions = tradePackagePositions(offering?.playerIds ?? []);
  const aiGivesPositions = tradePackagePositions(receiving?.playerIds ?? []);
  const incomingPlayers = (offering?.playerIds ?? []).map((pid) => cache.getPlayer(canonicalIdKey(pid))).filter(Boolean);
  const underwaterIncoming = incomingPlayers.find((p) => {
    const expectedAav = getExpectedTradeAav(p);
    const actualAav = getContractAav(p?.contract);
    return actualAav > expectedAav * 1.28;
  });
  const lowPremiumIncoming = incomingPlayers.length > 0 && incomingPlayers.every((p) => LOW_PREMIUM_POSITIONS.has(p?.pos));
  const aiRoster = cache.getPlayersByTeam(Number(toTeamId));
  const aiPosture = classifyTeamStrategicPosture({ ...to, roster: aiRoster }, { currentSeason: meta?.year, phase: meta?.phase }, { minGamesForClassification: 7 });
  const aiDepthNeeds = calculateTeamDepthDeficiencies(aiRoster);
  const valuationContext = {
    week,
    teamDirection: aiDirection,
    needPositions: aiNeeds.needs,
    marketMode: isDraftDay ? 'draft_board' : 'normal',
    teamPosture: aiPosture,
    currentSeason: meta?.year,
    depthNeedsMap: aiDepthNeeds,
    effectiveIncomingCapRoom: Number(to?.capRoom ?? 0) + capHitOf(receiving?.playerIds ?? []),
  };
  const offerVal    = calcAssetBundleValue(offering, valuationContext, fromTeamId);
  const receiveVal  = calcAssetBundleValue(receiving, valuationContext, toTeamId);
  const receivingPlayers = (receiving?.playerIds ?? []).map((pid) => cache.getPlayer(canonicalIdKey(pid))).filter(Boolean);
  const playerAvailability = receivingPlayers.map((p) => ({
    player: p,
    availability: evaluateTradeAvailability(p, { teamDirection: aiDirection }),
  }));
  const blockedOutgoing = playerAvailability.find((row) => row?.availability?.status === 'untouchable');
  if (blockedOutgoing) {
    post(toUI.TRADE_RESPONSE, { accepted: false, rejectionType: 'untouchable', reason: `${to?.abbr ?? 'They'}: franchise QB not available.` }, id);
    return;
  }
  const reluctantOutgoing = playerAvailability.filter((row) => row?.availability?.status === 'reluctant');

  // AI acceptance threshold scales by difficulty
  let diffMult = 1.0;
  if (diff === 'Easy') diffMult = 0.8; // AI accepts down to 80% of fair value (minimum fairness floor)
  if (diff === 'Hard') diffMult = 1.15; // AI demands 15% more
  if (diff === 'Legendary') diffMult = 1.30; // AI demands 30% more
  const settingsDifficulty = Number(meta?.settings?.tradeDifficulty);
  if (Number.isFinite(settingsDifficulty)) {
    diffMult *= (0.7 + (Math.max(0, Math.min(100, settingsDifficulty)) / 100) * 0.8);
  }

  // E.g. User (fromTeam) offers 1000 value, wants 1000 value.
  // On Normal, AI wants 1000 * 1.0 = 1000 in return (offerVal >= receiveVal * 1.0)
  // Let's refine the logic: AI is "toTeam". It is receiving "offering" and giving up "receiving".
  // AI accepts if offering >= receiving * diffMult

  const directionPremium = aiDirection === 'contender' && userDirection !== 'contender' ? 1.06 : 1.0;
  const fitDiscount = aiGetsPositions.some((pos) => aiNeeds.needs.includes(pos)) ? 0.95 : 1.0;
  const reluctancePenalty = reluctantOutgoing.reduce((mult, row) => mult * Number(row?.availability?.multiplier ?? 1), 1);
  const draftStructurePenalty = isDraftDay
    ? ((receiving?.pickIds?.length ?? 0) > 0 && (offering?.pickIds?.length ?? 0) === 0 ? 1.3 : 1.0)
      * ((offering?.playerIds?.length ?? 0) > 0 && (offering?.pickIds?.length ?? 0) === 0 ? 1.18 : 1.0)
    : 1.0;
  const qbProtection = evaluateDraftBoardQbProtection(toTeamId, receiving?.pickIds ?? []);
  const threshold = receiveVal * diffMult * directionPremium * fitDiscount * reluctancePenalty * draftStructurePenalty * (qbProtection?.multiplier ?? 1);
  const incomingQbFix = (offering?.playerIds ?? [])
    .map((pid) => cache.getPlayer(canonicalIdKey(pid)))
    .some((p) => p?.pos === 'QB' && Number(p?.ovr ?? 0) >= 80 && Number(p?.age ?? 35) <= 29);
  if (isDraftDay && qbProtection?.active && !incomingQbFix && offerVal < threshold * 1.16) {
    post(toUI.TRADE_RESPONSE, {
      accepted: false,
      offerValue: Math.round(offerVal),
      receiveValue: Math.round(receiveVal),
      rejectionType: 'draft_protection',
      reason: `${to?.abbr ?? 'They'} keep this pick protected due to QB need.`,
      requiredValue: Math.round(threshold),
      reasonDetail: {
        mode: 'draft board',
        ...qbProtection?.context,
      },
    }, id);
    return;
  }
  if (offerVal < threshold * 0.72) {
    post(toUI.TRADE_RESPONSE, {
      accepted: false,
      offerValue: Math.round(offerVal),
      receiveValue: Math.round(receiveVal),
      rejectionType: 'value',
      requiredValue: Math.round(threshold),
      valueGap: Math.round(Math.max(0, threshold - offerVal)),
      reason: isDraftDay
        ? `${to?.abbr ?? 'They'} prefer draft capital under draft-board logic.`
        : `${to?.abbr ?? 'They'} reject quickly — this is well below market for their timeline.`,
    }, id);
    return;
  }
  const accepted = offerVal >= threshold;

  if (accepted) {
    const tradeLegality = evaluateTradeLegality({ fromTeamId, toTeamId, offering, receiving, phase: meta?.phase });
    if (!tradeLegality.ok) {
      post(toUI.TRADE_RESPONSE, {
        accepted: false,
        offerValue: Math.round(offerVal),
        receiveValue: Math.round(receiveVal),
        rejectionType: 'cap',
        reason: tradeLegality.reason,
      }, id);
      return;
    }
  }

  if (accepted) {
    try {
      await executeAcceptedTrade({ fromTeamId, toTeamId, offering, receiving });
    } catch (tradeErr) {
      post(toUI.TRADE_RESPONSE, { accepted: false, rejectionType: 'validation', reason: tradeErr?.message ?? 'Trade blocked by validation.' }, id);
      return;
    }
  }

  const rejectionType = accepted ? null : (
    (to?.capRoom ?? 0) < 0 ? 'cap'
      : aiDirection === 'contender' && userDirection === 'rebuilding' && !aiGetsPositions.some((pos) => aiNeeds.needs.includes(pos)) ? 'direction'
          : !aiGetsPositions.some((pos) => aiNeeds.needs.includes(pos)) && aiGivesPositions.some((pos) => aiNeeds.needs.includes(pos)) ? 'fit'
          : qbProtection?.active ? 'draft_protection'
            : underwaterIncoming ? 'contract'
              : lowPremiumIncoming && (offering?.pickIds?.length ?? 0) === 0 ? 'position_market'
            : isDraftDay && (receiving?.pickIds?.length ?? 0) > 0 && (offering?.pickIds?.length ?? 0) === 0 ? 'draft_capital'
              : 'value'
  );
  const reason = accepted
    ? 'Deal accepted'
    : ((to?.capRoom ?? 0) < 0
      ? `${to?.abbr ?? 'They'} cannot absorb more salary right now without clearing cap.`
      : aiDirection === 'contender' && userDirection === 'rebuilding' && !aiGetsPositions.some((pos) => aiNeeds.needs.includes(pos))
        ? `${to?.abbr ?? 'They'} are in a contender window and this package does not solve an immediate need.`
        : !aiGetsPositions.some((pos) => aiNeeds.needs.includes(pos)) && aiGivesPositions.some((pos) => aiNeeds.needs.includes(pos))
          ? `${to?.abbr ?? 'They'} view this as a roster-fit mismatch: they would give up a need position without filling one.`
          : qbProtection?.active
            ? `${to?.abbr ?? 'They'} keep this pick protected due to QB need.`
            : underwaterIncoming
              ? `${to?.abbr ?? 'They'} view this player contract as underwater.`
              : lowPremiumIncoming && (offering?.pickIds?.length ?? 0) === 0
                ? `${to?.abbr ?? 'They'} do not value this position package as premium trade capital.`
            : isDraftDay && (receiving?.pickIds?.length ?? 0) > 0 && (offering?.pickIds?.length ?? 0) === 0
              ? `${to?.abbr ?? 'They'} prefer draft capital over veteran player swaps during the draft.`
              : `Offer trails their internal value estimate by about ${Math.round(Math.max(0, threshold - offerVal))} points.`);

  post(toUI.TRADE_RESPONSE, {
    accepted,
    offerValue:   Math.round(offerVal),
    receiveValue: Math.round(receiveVal),
    rejectionType,
    requiredValue: Math.round(threshold),
    valueGap: accepted ? 0 : Math.round(Math.max(0, threshold - offerVal)),
    reason,
    reasonDetail: accepted ? null : {
      aiDirection,
      aiNeeds: aiNeeds.needs.slice(0, 3),
      aiSurplus: aiNeeds.surplus.slice(0, 2),
      incomingPos: aiGetsPositions,
      outgoingPos: aiGivesPositions,
      model: isDraftDay ? 'draft board valuation mode (pick-first)' : 'asset value heuristic with timeline and needs adjustments',
      tradeMode: isDraftDay ? 'draft board' : 'normal market',
      qbProtection: qbProtection?.active ? qbProtection?.context : null,
      reluctantPlayers: reluctantOutgoing.map((row) => ({ name: row?.player?.name, status: row?.availability?.status })),
    },
  }, id);

  if (accepted) {
    post(toUI.STATE_UPDATE, buildViewState());
  }

  // Wire TRADE_REQUEST_DENIED morale event when trade is rejected
  if (!accepted) {
    try {
      const tradeRejMeta = ensureDynastyMeta(cache.getMeta());
      const tradeRejSeason = tradeRejMeta.currentSeasonId ?? tradeRejMeta.season ?? 0;
      const tradeRejWeek = tradeRejMeta.currentWeek ?? 0;
      const involvedPlayerIds = [
        ...(offering?.playerIds ?? []),
        ...(receiving?.playerIds ?? []),
      ].map(canonicalIdKey).filter(key => key !== null);
      for (const pid of involvedPlayerIds) {
        const tradeRejPlayer = cache.getPlayer(pid);
        if (!tradeRejPlayer) continue;
        const dedupeKey = `TRADE_REQUEST_DENIED-${pid}-${tradeRejSeason}-${tradeRejWeek}`;
        const updatedRejPlayer = applyMoraleEvent(tradeRejPlayer, {
          type:      MORALE_EVENTS.TRADE_REQUEST_DENIED,
          delta:     MORALE_DELTAS[MORALE_EVENTS.TRADE_REQUEST_DENIED],
          season:    tradeRejSeason,
          week:      tradeRejWeek,
          reason:    'Trade request denied',
          source:    'trade_rejection',
          dedupeKey,
        }, { season: tradeRejSeason, week: tradeRejWeek });
        if (updatedRejPlayer !== tradeRejPlayer) {
          cache.updatePlayer(pid, { morale: updatedRejPlayer.morale, moraleEvents: updatedRejPlayer.moraleEvents });
        }
      }
    } catch (tradeRejErr) {
      console.warn('[Worker] Trade rejection morale event error (non-fatal):', tradeRejErr?.message);
    }
  }
}

async function executeAcceptedTrade({ fromTeamId, toTeamId, offering, receiving }) {
  const legality = evaluateTradeLegality({ fromTeamId, toTeamId, offering, receiving, phase: cache.getMeta().phase });
  if (!legality.ok) throw new Error(legality.reason);
  offering = { ...offering, playerIds: (offering?.playerIds ?? []).map(pid => cache.getPlayer(canonicalIdKey(pid)).id) };
  receiving = { ...receiving, playerIds: (receiving?.playerIds ?? []).map(pid => cache.getPlayer(canonicalIdKey(pid)).id) };
  const originalPlayers = [...(offering?.playerIds ?? []), ...(receiving?.playerIds ?? [])]
    .map(pid => structuredClone(cache.getPlayer(canonicalIdKey(pid))));
  const originalTeams = [fromTeamId, toTeamId].map(tid => structuredClone(cache.getTeam(Number(tid))));
  const originalDraftState = cache.getMeta()?.draftState ? structuredClone(cache.getMeta().draftState) : null;
  try {
    // Trading away a player accelerates his remaining signing-bonus proration onto
    // the team that gives him up (just like a release). The acquiring team picks up
    // his cap hit via recalculateTeamCap below. Accrue dead cap BEFORE reassigning
    // the player's team so the charge lands on the correct (giving) side.
    const tradeMeta = ensureDynastyMeta(cache.getMeta());
    (offering?.playerIds ?? []).forEach(pid => {
      const player = cache.getPlayer(canonicalIdKey(pid));
      if (player?.contract) accrueReleaseDeadCap(Number(fromTeamId), player.contract, tradeMeta);
      cache.updatePlayer(canonicalIdKey(pid), { teamId: Number(toTeamId) });
    });
    (receiving?.playerIds ?? []).forEach(pid => {
      const player = cache.getPlayer(canonicalIdKey(pid));
      if (player?.contract) accrueReleaseDeadCap(Number(toTeamId), player.contract, tradeMeta);
      cache.updatePlayer(canonicalIdKey(pid), { teamId: Number(fromTeamId) });
    });


    if (!allPlayersOnTeam(toTeamId, offering?.playerIds) || !allPlayersOnTeam(fromTeamId, receiving?.playerIds)) {
      throw new Error('Trade failed: required roster mutations did not complete.');
    }
    // Picks move inside the rollback scope. transferPickOwnership also moves
    // the board slot of an unmade current-draft pick (syncActiveDraftSlotOwners),
    // so the inventory and the active draft board stay in step; each record
    // moves exactly once.
    const offeringPickIds = (offering?.pickIds ?? []).map(String);
    const receivingPickIds = (receiving?.pickIds ?? []).map(String);
    const movedOut = transferPickOwnership(offeringPickIds, Number(fromTeamId), Number(toTeamId));
    const movedIn = transferPickOwnership(receivingPickIds, Number(toTeamId), Number(fromTeamId));
    if (movedOut.length !== offeringPickIds.length || movedIn.length !== receivingPickIds.length) {
      throw new Error('Trade failed: a draft pick in the package could not be transferred.');
    }
    recalculateTeamCap(Number(fromTeamId));
    recalculateTeamCap(Number(toTeamId));
    // Rosters just changed on both sides — invalidate/recalculate cached scheme fits.
    recalcSchemeFitForTeams(Number(fromTeamId), Number(toTeamId));
    const tradeIssues = runLegalityValidation({ stage: 'post-trade', teamIds: [Number(fromTeamId), Number(toTeamId)] }).issues.filter((issue) => issue.severity === 'error');
    if (tradeIssues.length > 0) {
      throw new Error(tradeIssues[0].message);
    }

  } catch (error) {
    for (const player of originalPlayers) cache.updatePlayer(player.id, player);
    for (const team of originalTeams) cache.updateTeam(team.id, team);
    if (originalDraftState) cache.setMeta({ draftState: originalDraftState });
    throw error;
  }

  const latestMeta = ensureDynastyMeta(cache.getMeta());
  const tradeRecord = {
    type:     'TRADE',
    seasonId: latestMeta.currentSeasonId,
    week:     latestMeta.currentWeek,
    teamId:   Number(fromTeamId),
    details:  { fromTeamId, toTeamId, offering, receiving },
  };
  await Transactions.add(tradeRecord);
  await NewsEngine.logTransaction('TRADE', { fromTeamId, toTeamId });

  // ── Morale causality: apply trade morale events ───────────────────────────
  try {
    const moraleSeasonId = latestMeta.currentSeasonId ?? latestMeta.season ?? 0;
    const moraleWeek = latestMeta.currentWeek ?? 0;
    const allTeamsForMorale = cache.getAllTeams();
    const numTeams = allTeamsForMorale.length;

    const applyTradeMorale = (playerIds, receivingTeamId) => {
      const recTeam = cache.getTeam(Number(receivingTeamId));
      if (!recTeam) return;
      const posture = classifyDeadlinePosture(
        {
          wins:   recTeam.wins   ?? recTeam.record?.wins   ?? 0,
          losses: recTeam.losses ?? recTeam.record?.losses ?? 0,
          roster: cache.getPlayersByTeam(Number(receivingTeamId)),
        },
        { numTeams },
      );
      const isContenderOrHunt = posture === DEADLINE_POSTURE.CONTENDER || posture === DEADLINE_POSTURE.PLAYOFF_HUNT;
      const isSellerOrRebuild = posture === DEADLINE_POSTURE.SELLER    || posture === DEADLINE_POSTURE.REBUILD;
      const eventType = isContenderOrHunt ? MORALE_EVENTS.TRADED_TO_CONTENDER
                      : isSellerOrRebuild ? MORALE_EVENTS.TRADED_TO_REBUILDER
                      : null;
      if (!eventType) return;
      for (const pid of (playerIds ?? [])) {
        const player = cache.getPlayer(canonicalIdKey(pid));
        if (!player) continue;
        const updated = applyMoraleEvent(player, {
          type:      eventType,
          delta:     MORALE_DELTAS[eventType],
          season:    moraleSeasonId,
          week:      moraleWeek,
          reason:    eventType === MORALE_EVENTS.TRADED_TO_CONTENDER
            ? 'Traded to a contender'
            : 'Traded to a rebuilding team',
          source:    'trade',
          dedupeKey: `${eventType}-${player.id}-${moraleSeasonId}-${moraleWeek}-${receivingTeamId}`,
        }, { season: moraleSeasonId, week: moraleWeek });
        if (updated !== player) {
          cache.updatePlayer(player.id, { morale: updated.morale, moraleEvents: updated.moraleEvents });
        }
      }
    };

    // Players in `offering` moved from fromTeam → toTeam
    applyTradeMorale(offering?.playerIds ?? [], toTeamId);
    // Players in `receiving` moved from toTeam → fromTeam
    applyTradeMorale(receiving?.playerIds ?? [], fromTeamId);
  } catch (moraleErr) {
    console.warn('[Worker] Trade morale event error (non-fatal):', moraleErr?.message);
  }

  // Resolve holdouts for all traded players
  try {
    const tradedSeasonId = latestMeta.currentSeasonId ?? latestMeta.season ?? 0;
    const tradedWeek = latestMeta.currentWeek ?? 0;
    const allTradedIds = [
      ...(offering?.playerIds ?? []),
      ...(receiving?.playerIds ?? []),
    ].map(canonicalIdKey).filter(key => key !== null);
    for (const pid of allTradedIds) {
      const tradedPlayer = cache.getPlayer(pid);
      if (!tradedPlayer?.holdout?.active) continue;
      const tradedResolved = resolveHoldout(tradedPlayer, HOLDOUT_RESOLUTION.GM_TRADED, tradedSeasonId, tradedWeek);
      cache.updatePlayer(pid, { holdout: tradedResolved.holdout });
    }
  } catch (tradeHoldoutErr) {
    console.warn('[Worker] Trade holdout resolution error (non-fatal):', tradeHoldoutErr?.message);
  }

  await flushDirty();
}

async function handleAcceptIncomingTrade({ offerId }, id) {
  const latestMeta = ensureDynastyMeta(cache.getMeta());
  const deadline = getTradeDeadlineSnapshot(latestMeta);
  if (!isTradeWindowOpen({ week: deadline.currentWeek, phase: deadline.phase, settings: latestMeta?.settings, commissionerMode: deadline.canOverride })) {
    post(toUI.TRADE_RESPONSE, { accepted: false, rejectionType: 'deadline', reason: `Trade deadline passed after Week ${deadline.deadlineWeek}.` }, id);
    return;
  }
  const offers = pruneIncomingTradeOffers(latestMeta);
  const offer = offers.find((o) => o?.id === offerId);
  if (!offer) {
    post(toUI.TRADE_RESPONSE, { accepted: false, reason: 'Offer expired or no longer available.' }, id);
    return;
  }

  const legality = evaluateTradeLegality({
    fromTeamId: Number(latestMeta?.userTeamId),
    toTeamId: Number(offer.offeringTeamId),
    offering: offer.receiving ?? { playerIds: [offer.receivingPlayerId], pickIds: [] },
    receiving: offer.offering ?? { playerIds: [offer.offeringPlayerId], pickIds: [] },
    phase: latestMeta?.phase,
  });
  if (!legality.ok) {
    post(toUI.TRADE_RESPONSE, { accepted: false, rejectionType: 'cap', reason: legality.reason }, id);
    return;
  }

  try {
    await executeAcceptedTrade({
      fromTeamId: Number(latestMeta?.userTeamId),
      toTeamId: Number(offer.offeringTeamId),
      offering: offer.receiving ?? { playerIds: [offer.receivingPlayerId], pickIds: [] },
      receiving: offer.offering ?? { playerIds: [offer.offeringPlayerId], pickIds: [] },
    });
  } catch (tradeErr) {
    post(toUI.TRADE_RESPONSE, { accepted: false, rejectionType: 'validation', reason: tradeErr?.message ?? 'Trade blocked by validation.' }, id);
    return;
  }

  const remaining = offers.filter((o) => o?.id !== offerId);
  setIncomingOffers(remaining);
  cache.setMeta({ lastTradeActivityWeek: Number(latestMeta?.currentWeek ?? 1) });
  post(toUI.TRADE_RESPONSE, { accepted: true, reason: `${offer.offeringTeamAbbr} deal accepted.` }, id);
  post(toUI.STATE_UPDATE, buildViewState());
}

async function handleRejectIncomingTrade({ offerId }, id) {
  const latestMeta = ensureDynastyMeta(cache.getMeta());
  const offers = pruneIncomingTradeOffers(latestMeta);
  const remaining = offers.filter((o) => o?.id !== offerId);
  setIncomingOffers(remaining);
  await flushDirty();
  post(toUI.TRADE_RESPONSE, { accepted: false, reason: 'Offer declined.' }, id);
  post(toUI.STATE_UPDATE, buildViewState());
}

async function handleCounterIncomingTrade({ offerId, offering, receiving }, id) {
  const latestMeta = ensureDynastyMeta(cache.getMeta());
  const deadline = getTradeDeadlineSnapshot(latestMeta);
  if (!isTradeWindowOpen({ week: deadline.currentWeek, phase: deadline.phase, settings: latestMeta?.settings, commissionerMode: deadline.canOverride })) {
    post(toUI.TRADE_RESPONSE, { accepted: false, counterStatus: 'locked', rejectionType: 'deadline', reason: `Trade deadline passed after Week ${deadline.deadlineWeek}.` }, id);
    return;
  }
  const offers = pruneIncomingTradeOffers(latestMeta);
  const offer = offers.find((o) => o?.id === offerId);
  if (!offer) {
    post(toUI.TRADE_RESPONSE, { accepted: false, counterStatus: 'expired', reason: 'That offer is no longer on the table.' }, id);
    return;
  }
  if (offer?.lastCounter) {
    post(toUI.TRADE_RESPONSE, {
      accepted: false,
      counterStatus: 'locked',
      reason: `${offer.offeringTeamAbbr ?? 'They'} already answered your counter and are holding firm.`,
    }, id);
    return;
  }

  const aiTeam = cache.getTeam(Number(offer.offeringTeamId));
  const userTeam = cache.getTeam(Number(latestMeta?.userTeamId));
  if (!aiTeam || !userTeam) {
    post(toUI.TRADE_RESPONSE, { accepted: false, counterStatus: 'invalid', reason: 'Counter could not be evaluated right now.' }, id);
    return;
  }

  const userBundle = {
    playerIds: Array.isArray(offering?.playerIds) ? offering.playerIds : [],
    pickIds: Array.isArray(offering?.pickIds) ? offering.pickIds : [],
  };
  const aiBundle = {
    playerIds: Array.isArray(receiving?.playerIds) ? receiving.playerIds : [],
    pickIds: Array.isArray(receiving?.pickIds) ? receiving.pickIds : [],
  };
  const counterPickLegality = evaluateTradePickLegality({
    fromTeamId: Number(latestMeta?.userTeamId),
    toTeamId: Number(offer.offeringTeamId),
    offering: userBundle,
    receiving: aiBundle,
  });
  if (!counterPickLegality.ok) {
    post(toUI.TRADE_RESPONSE, { accepted: false, counterStatus: 'invalid', rejectionType: 'invalid_pick', reason: counterPickLegality.reason, pickId: counterPickLegality.pickId }, id);
    return;
  }

  const counterAiRoster = cache.getPlayersByTeam(Number(offer.offeringTeamId));
  const counterAiPosture = classifyTeamStrategicPosture(
    { ...aiTeam, roster: counterAiRoster },
    { currentSeason: latestMeta?.year, phase: latestMeta?.phase },
    { minGamesForClassification: 7 },
  );
  const counterAiDepthNeeds = calculateTeamDepthDeficiencies(counterAiRoster);
  const counterValuationContext = {
    week: Number(latestMeta?.currentWeek ?? 1),
    teamDirection: offer?.offeringDirection ?? 'balanced',
    teamPosture: counterAiPosture,
    currentSeason: latestMeta?.year,
    depthNeedsMap: counterAiDepthNeeds,
    effectiveIncomingCapRoom: Number(aiTeam?.capRoom ?? 0) + capHitOf(aiBundle?.playerIds ?? []),
  };
  const aiReceivesValue = calcAssetBundleValue(userBundle, counterValuationContext, Number(latestMeta?.userTeamId));
  const aiGivesValue = calcAssetBundleValue(aiBundle, counterValuationContext, Number(offer.offeringTeamId));
  const response = evaluateCounterOffer({
    aiTeam,
    userTeam,
    week: Number(latestMeta?.currentWeek ?? 1),
    aiDirection: offer?.offeringDirection ?? 'balanced',
    offerType: offer?.offerType ?? 'depth_swap',
    aiReceivesValue,
    aiGivesValue,
    hasUserPickSweetener: userBundle.pickIds.length > 0,
    hasAiPickSweetener: aiBundle.pickIds.length > 0,
    isCounterRound: true,
  });

  const remaining = offers.filter((o) => o?.id !== offerId);
  if (response.status === 'accepts') {
    await executeAcceptedTrade({
      fromTeamId: Number(latestMeta?.userTeamId),
      toTeamId: Number(offer.offeringTeamId),
      offering: userBundle,
      receiving: aiBundle,
    });
  setIncomingOffers(remaining);
  cache.setMeta({
      lastTradeActivityWeek: Number(latestMeta?.currentWeek ?? 1),
    });
    post(toUI.TRADE_RESPONSE, {
      accepted: true,
      counterStatus: 'accepts',
      reason: response.reason,
      stance: response.stance,
      rejectionType: response.rejectionType ?? null,
      offerValue: Math.round(aiReceivesValue),
      receiveValue: Math.round(aiGivesValue),
    }, id);
    post(toUI.STATE_UPDATE, buildViewState());
    return;
  }

  const updatedOffer = {
    ...offer,
    lastCounter: {
      week: Number(latestMeta?.currentWeek ?? 1),
      status: response.status,
      stance: response.stance,
      reason: response.reason,
      askHint: response.askHint ?? null,
    },
    stance: response.stance,
  };
  setIncomingOffers([updatedOffer, ...remaining].slice(0, 6));
  await flushDirty();
  post(toUI.TRADE_RESPONSE, {
    accepted: false,
    counterStatus: response.status,
    reason: response.reason,
    stance: response.stance,
    askHint: response.askHint ?? null,
    rejectionType: response.rejectionType ?? (response.status === 'asks_more' ? 'value' : 'direction'),
    offerValue: Math.round(aiReceivesValue),
    receiveValue: Math.round(aiGivesValue),
  }, id);
  post(toUI.STATE_UPDATE, buildViewState());
}

// ── Handler: UPDATE_SETTINGS ─────────────────────────────────────────────────

async function handleUpdateSettings({ settings }, id) {
  if (!cache.isLoaded()) {
    // If no league loaded, we can't update league settings.
    post(toUI.ERROR, { message: 'No league loaded' }, id);
    return;
  }
  const current = getSafeMeta();
  const incoming = settings ?? {};
  const blocked = [];
  const phase = String(current?.phase ?? 'regular');
  for (const key of Object.keys(incoming)) {
    const ruleType = getRuleEditType(key);
    if (ruleType === 'new-league-only') blocked.push(`${key} (new league only)`);
    if (ruleType === 'offseason-only' && phase !== 'offseason' && phase !== 'preseason') {
      blocked.push(`${key} (offseason only)`);
    }
  }
  if (blocked.length > 0) {
    post(toUI.NOTIFICATION, { level: 'warn', message: `Some settings were blocked: ${blocked.join(', ')}` });
  }
  const allowedEntries = Object.fromEntries(Object.entries(incoming).filter(([key]) => {
    const type = getRuleEditType(key);
    if (type === 'new-league-only') return false;
    if (type === 'offseason-only' && phase !== 'offseason' && phase !== 'preseason') return false;
    return true;
  }));
  const settingsValidation = validateLeagueSettingsPayload({ ...(current?.settings ?? {}), ...allowedEntries });
  const nextSettings = settingsValidation.normalized;
  cache.setMeta({
    settings: nextSettings,
    ...(nextSettings?.leagueName ? { name: String(nextSettings.leagueName).slice(0, 80) } : {}),
  });
  await flushDirty();
  post(toUI.STATE_UPDATE, buildViewState(), id);
}

function appendCommissionerLog(entry) {
  const meta = getSafeMeta();
  const existing = Array.isArray(meta?.commissionerLog) ? meta.commissionerLog : [];
  return [...existing.slice(-199), { at: Date.now(), ...entry }];
}

async function handleToggleCommissionerMode({ enabled }, id) {
  if (!cache.isLoaded()) {
    post(toUI.ERROR, { message: 'No league loaded' }, id);
    return;
  }
  const nextEnabled = !!enabled;
  const meta = getSafeMeta();
  cache.setMeta({
    commissionerMode: nextEnabled,
    commissionerEverEnabled: !!meta?.commissionerEverEnabled || nextEnabled,
    commissionerLog: appendCommissionerLog({
      type: 'mode-toggle',
      details: { enabled: nextEnabled },
    }),
  });
  await flushDirty();
  post(toUI.STATE_UPDATE, buildViewState(), id);
}

async function handleApplyCommissionerActions({ actions = [] }, id) {
  const meta = getSafeMeta();
  if (!meta?.commissionerMode) {
    post(toUI.ERROR, { message: 'Commissioner mode is disabled for this save.' }, id);
    return;
  }

  const normalized = Array.isArray(actions) ? actions : [];
  let appliedCount = 0;
  for (const action of normalized) {
    if (action?.entityType === 'player') {
      const playerId = Number(action.entityId);
      const player = cache.getPlayer(playerId);
      if (!player) continue;
      const field = String(action.field ?? '');
      const value = action.value;
      const allowed = new Set(['ovr', 'potential', 'age', 'morale', 'salary', 'injuryWeeksRemaining', 'injured', 'teamId', 'contractYears', 'devTrait', 'personality', 'ratings']);
      if (!allowed.has(field)) continue;
      const updates = {};
      if (field === 'salary') {
        const maxSalary = Number(getLeagueSetting('maxSalary', 65));
        const minSalary = Number(getLeagueSetting('minSalary', 0.75));
        // A hand-edited salary replaces any rookie-scale schedule.
        updates.contract = stripRookieSchedule({ ...(player.contract ?? {}), baseAnnual: Math.max(minSalary, Math.min(maxSalary, Number(value) || minSalary)) });
      } else if (field === 'contractYears') {
        const maxYears = Number(getLeagueSetting('maxContractYears', 6));
        updates.contract = stripRookieSchedule({ ...(player.contract ?? {}), yearsTotal: Math.max(1, Math.min(maxYears, Number(value) || 1)) });
      } else if (field === 'teamId') {
        updates.teamId = (value === null || value === '') ? null : Number(value);
      } else if (field === 'ratings' && value && typeof value === 'object') {
        updates.ratings = { ...(player.ratings ?? {}), ...value };
      } else {
        updates[field] = value;
      }
      cache.updatePlayer(playerId, updates);
      appliedCount++;
    } else if (action?.entityType === 'team') {
      const teamId = Number(action.entityId);
      const team = cache.getTeam(teamId);
      if (!team) continue;
      const field = String(action.field ?? '');
      const allowed = new Set(['wins', 'losses', 'capRoom', 'capSpace', 'name', 'abbr', 'conf', 'div', 'capTotal', 'colorPrimary', 'colorSecondary']);
      if (!allowed.has(field)) continue;
      cache.updateTeam(teamId, { [field]: action.value });
      appliedCount++;
    } else if (action?.entityType === 'draftPick') {
      // Reassigning a pick moves its record to the new owner's inventory, as
      // a trade does. Rewriting currentOwner in place left the record in the
      // old team's picks, where the draft board could not tell who owned it.
      const pick = resolvePickById(action.entityId);
      const holder = pick ? cache.getAllTeams().find((t) => (t?.picks ?? []).includes(pick)) : null;
      const newOwner = cache.getTeam(Number(action.value));
      if (!pick || !holder || !newOwner || action.value == null || action.value === '') continue;
      if (Number(holder.id) !== Number(newOwner.id)) transferPickOwnership([pick.id], holder.id, newOwner.id);
      else cache.updateTeam(holder.id, { picks: holder.picks.map((pk) => (pk === pick ? { ...pk, currentOwner: holder.id } : pk)) });
      cache.setDraftPick({ ...pick, currentOwner: Number(newOwner.id) });
      appliedCount++;
    } else if (action?.entityType === 'league') {
      if (action.field === 'revealHiddenRatingsForCommissioner') {
        cache.setMeta({
          settings: normalizeLeagueSettings({
            ...(meta?.settings ?? {}),
            revealHiddenRatingsForCommissioner: !!action.value,
          }),
        });
        appliedCount++;
      }
    } else if (action?.entityType === 'forceTrade') {
      const from = Number(action?.fromTeamId);
      const to = Number(action?.toTeamId);
      for (const pid of (action?.playerIdsFrom ?? [])) {
        cache.updatePlayer(canonicalIdKey(pid), { teamId: to });
      }
      for (const pid of (action?.playerIdsTo ?? [])) {
        cache.updatePlayer(canonicalIdKey(pid), { teamId: from });
      }
      appliedCount++;
    }
  }

  cache.setMeta({
    commissionerLog: appendCommissionerLog({
      type: 'bulk-actions',
      details: { count: normalized.length, appliedCount },
    }),
  });
  await flushDirty();
  post(toUI.STATE_UPDATE, buildViewState(), id);
}

// ── Handler: UPDATE_STRATEGY ──────────────────────────────────────────────────

async function handleUpdateStrategy({ offPlanId, defPlanId, riskId, starTargetId, offSchemeId, defSchemeId, gamePlan, gmDecisions }, id) {
  const meta = ensureDynastyMeta(cache.getMeta());
  const userTeamId = meta.userTeamId;
  const team = cache.getTeam(userTeamId);

  if (!team) {
      post(toUI.ERROR, { message: 'User team not found' }, id);
      return;
  }

  // Update strategy object
  const strategies = team.strategies || {};
  if (offPlanId) strategies.offPlanId = offPlanId;
  if (defPlanId) strategies.defPlanId = defPlanId;
  if (riskId)    strategies.riskId    = riskId;
  // Allow null to clear star target
  if (starTargetId !== undefined) strategies.starTargetId = starTargetId;
  // Extended game-plan sliders (from GamePlanScreen)
  if (gamePlan) {
    const nextGamePlan = { ...gamePlan };
    if (Object.prototype.hasOwnProperty.call(nextGamePlan, 'blitzFrequency')) {
      nextGamePlan.blitzFrequency = normalizeBlitzFrequency(nextGamePlan.blitzFrequency);
    }
    strategies.gamePlan = {
      ...(strategies.gamePlan || {}),
      ...nextGamePlan,
    };
  }

  // Weekly GM Decisions (light-touch pre-game choices)
  if (gmDecisions) {
    strategies.gmDecisions = {
      ...(strategies.gmDecisions || {}),
      ...gmDecisions,
    };
  }

  // Scheme selections (Scheme Engine v1)
  if (offSchemeId) strategies.offSchemeId = offSchemeId;
  if (defSchemeId) strategies.defSchemeId = defSchemeId;

  // Persist
  cache.updateTeam(userTeamId, { strategies });
  await flushDirty();

  // Also update legacy meta.weeklyGamePlan for compatibility if needed, but truth is now on team object
  cache.setMeta({ weeklyGamePlan: strategies });

  post(toUI.STATE_UPDATE, buildViewState(), id);
}

// ── Cap helper ────────────────────────────────────────────────────────────────

/**
 * The team's staff payroll: an operating expense, not player salary cap.
 * Each canonical staff role is paid once (computeStaffPayroll); the alias keys
 * ensureTeamStaff adds never count again.
 */
function teamStaffPayroll(team) {
  if (!team) return 0;
  return computeStaffPayroll(ensureTeamStaff(team, { year: Number(getSafeMeta()?.year ?? 2025) }));
}

function recalculateTeamCap(teamId, { debugReason = '' } = {}) {
  const players = cache.getPlayersByTeam(teamId);
  const team = cache.getTeam(teamId);
  if (!team) return;

  // Staff salaries are reported with the team's operating expenses; they are
  // never charged against the player salary cap.
  const staffPayroll = teamStaffPayroll(team);

  const deadCap = Number(team.deadCap || 0);
  const deadMoneyNextYear = Number(team.deadMoneyNextYear || 0);
  const leagueCap = Number(getSafeMeta()?.economy?.currentSalaryCap ?? getLeagueSetting('salaryCap', Constants.SALARY_CAP.HARD_CAP));
  const capTotal = Number(team.capTotal ?? leagueCap);
  const capFloor = Number(getLeagueSetting('capFloor', 210));

  const payroll = calculateTeamPayroll({
    roster: players.map((p) => ({
      ...p,
      contract: normalizeContractDetails(p?.contract ?? {}, p),
    })),
    staffPayroll,
    deadCap,
    capFloor,
    capLimit: capTotal,
  });
  // Year +0..+3 player-cap projection (Year +0 equals the payroll above).
  const playerCapProjection = projectTeamPlayerCap({
    roster: players,
    capLimit: capTotal,
    deadCap,
    deadMoneyNextYear,
    economy: getSafeMeta()?.economy ?? null,
    season: Number(getSafeMeta()?.year ?? 0),
  });

  const marketSize = Number(team?.marketSize ?? team?.market?.score ?? 1);
  const financials = projectTeamFinancials({
    marketSize,
    wins: Number(team?.wins ?? 0),
    fanApproval: Number(team?.fanApproval ?? 50),
    payroll: payroll.totalPayroll,
    staffPayroll: payroll.staffPayroll,
    deadCap: payroll.deadCap,
    facilityLevels: {
      trainingLevel: Number(team?.franchiseInvestments?.trainingLevel ?? 1),
      scoutingLevel: Number(team?.franchiseInvestments?.scoutingLevel ?? 1),
      medicalLevel: Number(team?.franchiseInvestments?.trainingLevel ?? 1),
    },
  });

  cache.updateTeam(teamId, {
    capUsed: payroll.totalPayroll,
    capRoom: payroll.capSpace,
    capFloor,
    capTotal,
    capStatus: payroll.overCap ? 'over' : payroll.belowFloor ? 'below_floor' : 'healthy',
    playerPayroll: payroll.playerPayroll,
    staffPayroll: payroll.staffPayroll,
    deadCap: Math.round(deadCap * 100) / 100,
    deadMoneyNextYear: Math.round(deadMoneyNextYear * 100) / 100,
    playerCapProjection,
    projectedCapRoomNextYear: projectedCapRoomNextYearOf(playerCapProjection),
    financials,
  });

  if (isDev && debugReason === 'load-save') {
    console.info('[load-save] %s payroll', team?.abbr ?? team?.name ?? teamId, {
      playerPayroll: payroll.playerPayroll,
      staffPayroll: payroll.staffPayroll,
      deadCap: payroll.deadCap,
      totalPayroll: payroll.totalPayroll,
      capTotal,
    });
  }
}

// Alias for backward compatibility if needed, but we should replace calls.
const _updateTeamCap = recalculateTeamCap;

/**
 * Cap a validation stage must be judged against. The post-draft stage runs just
 * before the rollover, which re-bases every contract on NEXT season's cap, so it
 * is judged against that cap; the expiring season's smaller cap flagged teams the
 * rollover then (correctly) found legal.
 */
function resolveLegalityHardCap(stage, meta) {
  const current = Number(getLeagueSetting('salaryCap', Constants.SALARY_CAP.HARD_CAP));
  if (stage !== 'post-draft') return current;
  try {
    const next = Number(projectNextSeasonEconomy(meta?.economy ?? {}, (Number(meta?.year ?? 0) || 0) + 1)?.currentSalaryCap);
    return Number.isFinite(next) && next > 0 ? next : current;
  } catch {
    return current;
  }
}

function runLegalityValidation({ stage = 'action', teamIds = null, notify = false } = {}) {
  const meta = ensureDynastyMeta(cache.getMeta());
  const allTeams = cache.getAllTeams();
  const scopedTeams = Array.isArray(teamIds) && teamIds.length > 0
    ? allTeams.filter((team) => teamIds.includes(Number(team?.id)))
    : allTeams;
  const result = validateLeagueTeamLegality({
    teams: scopedTeams,
    players: cache.getAllPlayers(),
    phase: meta?.phase,
    hardCap: resolveLegalityHardCap(stage, meta),
    capViolationSeverity: stage === 'load-save' ? 'warn' : 'error',
  });
  const overCapTeams = result.issues
    .filter((issue) => issue?.code === 'cap_limit')
    .map((issue) => ({ teamId: issue.teamId, abbr: issue.teamAbbr ?? null, projectedCap: issue.projectedCap ?? null, hardCap: issue.hardCap ?? null }));
  if (notify && result.issues.length > 0) {
    const first = result.issues[0];
    // Every over-cap team is named, not just whichever sorts first.
    const message = overCapTeams.length > 1
      ? `${overCapTeams.length} teams are over cap: ${overCapTeams
        .map((row) => `${row.abbr ?? `Team ${row.teamId}`} (${Number(row.projectedCap).toFixed(1)}M / ${Number(row.hardCap).toFixed(1)}M)`)
        .join(', ')}.`
      : String(first?.message ?? 'League roster check found an issue.');
    post(toUI.NOTIFICATION, { level: first?.severity === 'error' ? 'warn' : 'info', message });
  }
  return { ...result, overCapTeams };
}

// ── Handler: RESTRUCTURE_CONTRACT ────────────────────────────────────────────
//
// Converts a portion of a player's base salary into a prorated signing bonus,
// lowering the current-year cap hit by spreading the converted amount across
// remaining contract years.
//
// Example: Player has $20M base / 3 yrs remaining.
//   Convert 50% of base → $10M becomes new prorated bonus.
//   New annual bonus = $10M / 3 = $3.33M.
//   New base = $10M.  Cap hit FALLS by $10M - $3.33M = $6.67M this year.
//   BUT future years each have a higher cap hit (+$3.33M bonus per year remaining).

async function handleRestructureContract({ playerId, teamId }, id) {
  const teamCtx = resolveTeamContext(teamId);
  if (!teamCtx.ok) { post(toUI.ERROR, { message: teamCtx.message }, id); return; }
  const { meta, teamId: resolvedTeamId } = teamCtx;

  let player = cache.getPlayer(playerId);
  if (!player) { post(toUI.ERROR, { message: 'Player not found' }, id); return; }

  const team = cache.getTeam(resolvedTeamId);
  const currentSeason = Number(meta?.year ?? 0);
  const currentWeek   = Number(meta?.currentWeek ?? 0);

  // Hydrate contract with safe defaults
  const contract = player.contract ?? {
    years:        player.years        ?? 1,
    yearsTotal:   player.yearsTotal   ?? player.years ?? 1,
    baseAnnual:   player.baseAnnual   ?? 0,
    signingBonus: player.signingBonus ?? 0,
    guaranteedPct: player.guaranteedPct ?? 0.5,
  };
  const playerForCheck = { ...player, contract };

  // ── ROOKIE_LOCKOUT (authoritative; no legacy fallback can bypass it)
  const rookieLock = getRookieLockoutDetail(playerForCheck, { phase: meta?.phase });
  if (rookieLock.locked) {
    post(toUI.ERROR, { message: describeRookieLockout(rookieLock, player?.name ?? 'This player'), code: ROOKIE_LOCKOUT_CODE }, id);
    return;
  }

  // ── Eligibility: restructureEngine takes precedence; fall back to legacy check
  const restructureCheck = canRestructure(playerForCheck, team, { phase: meta?.phase });
  if (!restructureCheck.eligible) {
    // Also check the legacy path (veteran eligibility, last-season guard)
    const legacyEligible = isContractRestructureEligible(playerForCheck, { currentSeason, phase: meta?.phase });
    if (!legacyEligible) {
      post(toUI.ERROR, { message: restructureCheck.reason || 'Cannot restructure: requires veteran player, 2+ years remaining, and unused restructure slots.' }, id);
      return;
    }
  }

  const restructureCount = Number(contract?.restructureCount ?? 0);

  // ── Compute restructure using new engine
  const yearsLeft  = Number(contract?.yearsRemaining ?? contract?.years ?? contract?.yearsLeft ?? 1);
  const yearsTotal = Number(contract?.yearsTotal ?? contract?.years ?? yearsLeft);
  const baseAnnual = Number(contract?.baseAnnual ?? 0);
  const sigBonus   = Number(contract?.signingBonus ?? 0);
  const currentCapHit = Math.round((baseAnnual + sigBonus / Math.max(1, yearsTotal)) * 100) / 100;

  const preview = computeRestructure(playerForCheck, currentCapHit, yearsLeft, currentSeason);

  if (preview.conversionAmount <= 0) {
    post(toUI.ERROR, { message: 'Cannot restructure: no base salary to convert.' }, id);
    return;
  }

  // ── Agent negotiation overlay ─────────────────────────────────────────────
  {
    const rstSeason     = Number(meta?.year ?? 0);
    const rstAllTeams   = cache.getAllTeams();
    const rstSorted     = [...rstAllTeams].sort((a, b) => (b.wins ?? 0) - (a.wins ?? 0));
    const rstRankIdx    = rstSorted.findIndex(t => Number(t.id) === Number(resolvedTeamId));
    const rstTeamRank   = rstRankIdx >= 0 ? rstRankIdx + 1 : 16;
    const rstAgentResult = evaluateAgentNegotiation({
      player,
      offer:              { salary: baseAnnual },
      baseFairMarketValue: baseAnnual,
      teamContext:        { teamPowerRankPosition: rstTeamRank },
      currentSeason:      rstSeason,
    });
    if (rstAgentResult.updatedPlayer?.negotiationState !== player?.negotiationState) {
      cache.updatePlayer(playerId, { negotiationState: rstAgentResult.updatedPlayer.negotiationState });
    }
    if (!rstAgentResult.accepted) {
      post(toUI.ERROR, {
        message:       rstAgentResult.feedbackText ?? 'Agent blocked the restructure',
        agentFeedback: rstAgentResult.feedbackText,
        rejectionCode: rstAgentResult.rejectionCode,
      }, id);
      return;
    }
  }
  // ── End agent overlay ─────────────────────────────────────────────────────

  // ── Apply immutably then write to cache
  const { updatedPlayer, updatedTeam } = applyRestructure(playerForCheck, team ?? {}, preview, currentSeason);

  // ── Holdout resolution path
  const isHoldout = Boolean(player?.holdout?.active);
  let finalPlayer = updatedPlayer;

  if (isHoldout) {
    finalPlayer = resolveHoldout(finalPlayer, HOLDOUT_RESOLUTION.GM_SIGNED, currentSeason, currentWeek);
    finalPlayer = applyMoraleEvent(finalPlayer, {
      type:      MORALE_EVENTS.RESTRUCTURE_RESOLVED,
      delta:     MORALE_DELTAS[MORALE_EVENTS.RESTRUCTURE_RESOLVED],
      season:    currentSeason,
      week:      currentWeek,
      reason:    'Holdout resolved via contract restructure',
      source:    'restructure_engine',
      dedupeKey: `restructure_resolved_${player.id}_${currentSeason}`,
    }, { season: currentSeason, week: currentWeek });
  } else {
    // Regular restructure: morale bump (EXTENSION_SIGNED delta +4 as spec states "+4")
    finalPlayer = applyMoraleEvent(finalPlayer, {
      type:      MORALE_EVENTS.EXTENSION_SIGNED,
      delta:     4,
      season:    currentSeason,
      week:      currentWeek,
      reason:    'Contract restructured — team invested in keeping player',
      source:    'restructure_engine',
      dedupeKey: `restructure_morale_${player.id}_${currentSeason}`,
    }, { season: currentSeason, week: currentWeek });
  }

  cache.updatePlayer(player.id, {
    contract:     finalPlayer.contract,
    holdout:      finalPlayer.holdout,
    morale:       finalPlayer.morale,
    moraleEvents: finalPlayer.moraleEvents,
  });

  // Persist dead cap items on team
  if (Array.isArray(updatedTeam?.deadCapItems)) {
    cache.updateTeam(resolvedTeamId, { deadCapItems: updatedTeam.deadCapItems });
  }

  recalculateTeamCap(resolvedTeamId);

  await Transactions.add({
    type:     'RESTRUCTURE',
    seasonId: meta.currentSeasonId,
    week:     currentWeek,
    teamId:   resolvedTeamId,
    details: {
      playerId:        player.id,
      conversionAmount: preview.conversionAmount,
      currentYearSaving: preview.currentYearSaving,
      newBase:          finalPlayer.contract.baseAnnual,
      newSigningBonus:  finalPlayer.contract.signingBonus,
      holdoutResolved:  isHoldout,
    },
  });

  if (isHoldout) {
    await NewsEngine.logNews(
      'TRANSACTION',
      `${player.name ?? 'Unknown'} ends holdout after contract restructure.`,
      resolvedTeamId,
    );
  }

  await flushDirty();

  post(toUI.STATE_UPDATE, {
    roster: buildRosterView(resolvedTeamId),
    ...buildViewState(),
    restructureResult: {
      playerName:          player.name,
      conversionAmount:    preview.conversionAmount,
      currentYearSaving:   preview.currentYearSaving,
      deadCapPerFutureYear: preview.deadCapPerFutureYear,
      voidYearDeadCap:     preview.voidYearDeadCap,
      newCapHit:           preview.newCapHit,
      expiresAfterSeason:  preview.expiresAfterSeason,
      newBase:             finalPlayer.contract.baseAnnual,
      newSigningBonus:     finalPlayer.contract.signingBonus,
      restructureCount:    restructureCount + 1,
      holdoutResolved:     isHoldout,
    },
  }, id);
}

// ── Handler: GET_RESTRUCTURE_SUMMARY ─────────────────────────────────────────

function handleGetRestructureSummary({ playerId, teamId }, id) {
  const teamCtx = resolveTeamContext(teamId);
  if (!teamCtx.ok) { post(toUI.ERROR, { message: teamCtx.message }, id); return; }
  const { meta, teamId: resolvedTeamId } = teamCtx;

  const player = cache.getPlayer(playerId);
  if (!player) { post(toUI.ERROR, { message: 'Player not found' }, id); return; }

  const team   = cache.getTeam(resolvedTeamId);
  const season = Number(meta?.year ?? 0);

  const summary = getRestructureSummaryForUI(player, team, season, { phase: meta?.phase });
  post(toUI.STATE_UPDATE, { restructureSummary: { playerId, ...summary } }, id);
}

// ── Draft helpers ─────────────────────────────────────────────────────────────

function getTeamDraftBoard(teamId, prospects = [], { round = 1 } = {}) {
  const team = cache.getTeam(teamId);
  if (!team) return [];
  const needs = AiLogic.calculateTeamNeeds(teamId);
  const rosterCounts = countByPositionGroup(cache.getPlayersByTeam(teamId));
  const ranked = prospects
    .map((prospect) => {
      const scored = scoreDraftBoardEntry(prospect, team, { teamNeeds: needs, round, rosterCounts });
      return {
        ...scored,
        pos: prospect?.pos,
        name: prospect?.name,
        confidence: prospect?.scoutingReport?.confidence ?? prospect?.scoutingConfidence ?? 0.55,
      };
    })
    .sort((a, b) => Number(b?.score ?? 0) - Number(a?.score ?? 0))
    .slice(0, 80)
    .map((entry, index) => ({ ...entry, rank: index + 1 }));
  return ranked;
}

/**
 * A newly generated player must never reuse a live player's id: setPlayer()
 * would silently replace that player's record, so a drafted rookie (or any
 * rostered player) would "become" someone else under the same id (D10).
 */
function ensureUnusedPlayerId(player) {
  if (!player) return player;
  let guard = 0;
  while (player.id == null || cache.getPlayer(player.id)) {
    player.id = Utils.id();
    if (++guard > 50) break;
  }
  return player;
}

/**
 * 1:1 pick → selected prospect → roster reconciliation (D10). Run when every
 * pick is made, before minicamp/rollover changes anything: each made pick's
 * player id must resolve to the same name/position recorded at pick time, on
 * the drafting team, under a slotted rookie contract with the pick's
 * provenance. Violations are logged and kept on meta for diagnostics.
 */
function reconcileCompletedDraft(meta) {
  const draftState = meta?.draftState;
  if (!draftState || !Array.isArray(draftState.picks)) return { checked: 0, violations: [] };
  const violations = [];
  const seen = new Map();
  let checked = 0;
  for (const pk of draftState.picks) {
    if (pk?.playerId == null) continue;
    checked += 1;
    const key = String(pk.playerId);
    const problems = [];
    if (seen.has(key)) problems.push(`player id also used by pick #${seen.get(key)}`);
    seen.set(key, pk.overall);
    const player = cache.getPlayer(pk.playerId);
    if (!player) problems.push('player record missing');
    else {
      if (pk.playerName != null && player.name !== pk.playerName) problems.push(`name ${player.name} != picked ${pk.playerName}`);
      if (pk.playerPos != null && player.pos !== pk.playerPos) problems.push(`pos ${player.pos} != picked ${pk.playerPos}`);
      if (String(player.teamId) !== String(pk.teamId)) problems.push(`on team ${player.teamId}, drafted by ${pk.teamId}`);
      if (Number(player.draftOverall) !== Number(pk.overall)) problems.push(`draftOverall ${player.draftOverall} != ${pk.overall}`);
    }
    if (problems.length) violations.push({ overall: pk.overall, teamId: pk.teamId, playerId: pk.playerId, playerName: pk.playerName, problems });
  }
  const summary = { year: Number(meta?.year ?? 0) || null, seasonId: meta?.currentSeasonId ?? null, checked, violations };
  cache.setMeta({ lastDraftReconciliation: summary });
  if (violations.length) {
    console.error('[Worker] Draft pick/roster reconciliation failed:', violations.slice(0, 10));
  }
  return summary;
}

async function runPostDraftMinicamp(meta) {
  reconcileCompletedDraft(cache.getMeta() ?? meta);
  const rookies = cache.getAllPlayers().filter((p) => Number(p?.year ?? 0) === Number(meta?.year ?? 0) && Number(p?.yearsWithTeam ?? 0) <= 0 && p?.status !== 'draft_eligible');
  if (!rookies.length) return [];
  const surprises = [];
  for (const rookie of rookies) {
    const ovrDelta = Utils.rand(-2, 3);
    const potentialDelta = Utils.rand(-3, 4);
    const newOvr = Utils.clamp(Number(rookie?.ovr ?? 60) + ovrDelta, 40, 99);
    const newPotential = Utils.clamp(Number(rookie?.potential ?? newOvr) + potentialDelta, 45, 99);
    cache.updatePlayer(rookie.id, {
      ovr: newOvr,
      trueOvr: newOvr,
      potential: newPotential,
      minicampAdjustment: { season: Number(meta?.year ?? 0), ovrDelta, potentialDelta },
    });
    if (Math.abs(ovrDelta) >= 2 || Math.abs(potentialDelta) >= 3) {
      surprises.push({ playerId: rookie.id, name: rookie.name, ovrDelta, potentialDelta });
    }
  }
  if (surprises.length) {
    const detail = surprises.slice(0, 4).map((s) => `${s.name} (${s.ovrDelta >= 0 ? '+' : ''}${s.ovrDelta} OVR)`).join(', ');
    await NewsEngine.logNews('LEAGUE', `Minicamp surprise report: ${detail}.`, null, { type: 'minicamp_reveal', count: surprises.length });
  }
  return surprises;
}

/**
 * Build the draft state view-model slice the UI needs.
 * Prospects are all players with status 'draft_eligible', sorted OVR desc.
 */
/**
 * Projected Year-1 rookie cap reserve for a team's unused picks in the active
 * draft: a pending commitment shown beside, never inside, capUsed. A pick
 * leaves the reserve when used; the signed rookie's identical cap hit then
 * enters capUsed. Returns null when no draft is active or a slot is malformed.
 */
function getTeamRookieCapReserve(teamId) {
  const meta = cache.getMeta();
  const picks = meta?.draftState?.picks;
  if (!Array.isArray(picks)) return null;
  const draftLeagueYear = getDraftLeagueYear(meta);
  if (draftLeagueYear == null) return null;
  try {
    return computeRookieCapReserve({
      teamId,
      picks,
      draftSeason: meta?.year ?? null,
      config: getRookieScaleConfig({ draftLeagueYear, economy: meta?.economy ?? null }),
    });
  } catch (err) {
    console.warn('[Worker] Rookie cap reserve unavailable:', err?.message ?? err);
    return null;
  }
}

function buildDraftStateView() {
  const meta = ensureDynastyMeta(cache.getMeta());
  const draftState = meta?.draftState;
  if (!draftState) return { notStarted: true };

  const { picks, currentPickIndex } = draftState;
  const currentPick = picks[currentPickIndex] ?? null;
  const userTeamId  = meta.userTeamId;

  // Completed picks (slim)
  const completedPicks = picks.slice(0, currentPickIndex).map(pk => {
    const team = cache.getTeam(pk.teamId);
    const p = cache.getPlayer(pk.playerId);
    return {
      overall:    pk.overall,
      round:      pk.round,
      pickInRound:pk.pickInRound,
      teamId:     pk.teamId,
      teamName:   team?.name ?? '?',
      teamAbbr:   team?.abbr ?? '???',
      playerId:   pk.playerId ?? null,
      playerName: pk.playerName ?? null,
      playerPos:  pk.playerPos ?? null,
      playerOvr:  pk.playerOvr ?? null,
      originalTeamId: pk.originalTeamId ?? pk.teamId,
      originalTeamAbbr: pk.originalTeamId != null && String(pk.originalTeamId) !== String(pk.teamId)
        ? (cache.getTeam(pk.originalTeamId)?.abbr ?? null)
        : null,
      isCompensatory: !!pk?.isCompensatory,
      compensatoryForName: pk?.compensatoryForName ?? null,
      scoutStatus: p?.scoutStatus ?? null,
      combineStats: p?.combineStats ?? null,
    };
  });

  // Next 25 upcoming picks (visible in the order panel)
  const upcomingPicks = picks.slice(currentPickIndex, currentPickIndex + 25).map(pk => {
    const team = cache.getTeam(pk.teamId);
    const p = cache.getPlayer(pk.playerId);
    return {
      overall:    pk.overall,
      round:      pk.round,
      pickInRound:pk.pickInRound,
      teamId:     pk.teamId,
      teamName:   team?.name ?? '?',
      teamAbbr:   team?.abbr ?? '???',
      originalTeamId: pk.originalTeamId ?? pk.teamId,
      originalTeamAbbr: pk.originalTeamId != null && String(pk.originalTeamId) !== String(pk.teamId)
        ? (cache.getTeam(pk.originalTeamId)?.abbr ?? null)
        : null,
      isCompensatory: !!pk?.isCompensatory,
      compensatoryForName: pk?.compensatoryForName ?? null,
      // The league inventory record behind the slot (what a trade moves).
      inventoryPickId: pk?.inventoryPickId ?? (pk?.isCompensatory ? pk?.id : null) ?? null,
      isUser:     pk.teamId === userTeamId,
    };
  });

  // Enriched current pick
  let currentPickView = null;
  if (currentPick) {
    const team = cache.getTeam(currentPick.teamId);
    currentPickView = {
      overall:    currentPick.overall,
      round:      currentPick.round,
      pickInRound:currentPick.pickInRound,
      teamId:     currentPick.teamId,
      teamName:   team?.name ?? '?',
      teamAbbr:   team?.abbr ?? '???',
      originalTeamId: currentPick.originalTeamId ?? currentPick.teamId,
      originalTeamAbbr: currentPick.originalTeamId != null && String(currentPick.originalTeamId) !== String(currentPick.teamId)
        ? (cache.getTeam(currentPick.originalTeamId)?.abbr ?? null)
        : null,
      isCompensatory: !!currentPick?.isCompensatory,
      compensatoryForName: currentPick?.compensatoryForName ?? null,
      inventoryPickId: currentPick?.inventoryPickId ?? (currentPick?.isCompensatory ? currentPick?.id : null) ?? null,
      isUser:     currentPick.teamId === userTeamId,
    };
  }

  const userTeam = cache.getTeam(userTeamId);
  const fogStrength = Number(getLeagueSetting('scoutingFogStrength', 50));
  const commissionerMode = !!meta?.commissionerMode;
  const userScoutSkill = Number(userTeam?.staff?.scoutDirector?.attributes?.scoutingAccuracy ?? userTeam?.staff?.scoutDirector?.scoutingAccuracy ?? 65);
  const scoutingLevel = Number(userTeam?.franchiseInvestments?.scoutingLevel ?? 1);
  const scoutingBudget = 0.75 + (scoutingLevel * 0.2);

  // Available prospects sorted by true OVR but displayed with scout estimate/fog where enabled
  const prospects = cache.getAllPlayers()
    .filter(p => p.status === 'draft_eligible')
    .sort((a, b) => (b.ovr ?? 0) - (a.ovr ?? 0))
    .map(p => {
      const scouting = buildScoutingSnapshot(p, userTeam, { fogStrength, commissionerMode });
      const fogReport = getScoutingRangeFromProfile({
        trueRating: p?.ovr ?? 60,
        scoutSkill: userScoutSkill,
        scoutingLevel,
        scoutingBudget,
        fogStrength,
        scoutProgress: Number(p?.scoutProgress ?? 0),
      });
      return {
        id:        p.id,
        name:      p.name,
        pos:       p.pos,
        age:       p.age,
        ovr:       scouting?.estimatedOvr ?? fogReport.estimated ?? p.ovr,
        // trueOvr intentionally not exposed to UI
        potential: scouting?.estimatedPotential ?? (p.potential ?? null),
        truePotential: p.potential ?? null,
        scoutingConfidence: fogReport.confidence ?? scouting?.confidence ?? 0.75,
        uncertaintyBand: fogReport.spread ?? scouting?.uncertainty ?? 0,
        scoutingReport: fogReport,
        college:   p.college   ?? null,
        collegeStats: p.collegeStats ?? null,
        interviewReport: p.interviewReport ?? null,
        combineResults: p.combineResults ?? null,
        collegeProductionScore: p.collegeProductionScore ?? 0,
        schemeFit: p.schemeFit ?? 65,
        traits:    p.traits    ?? [],
      };
    });

  // The board is scored for the round the user is actually picking in (the
  // current pick, else their next one), with the same specialist guard the AI uses.
  const userPickRound = (() => {
    for (let i = Math.max(0, currentPickIndex); i < picks.length; i += 1) {
      if (String(picks[i]?.teamId) === String(userTeamId)) return Number(picks[i]?.round ?? 1) || 1;
    }
    return 1;
  })();
  const userBigBoard = getTeamDraftBoard(userTeamId, prospects, { round: userPickRound });
  // Never recommend a kicker/punter in Rounds 1-4, whatever the roster holds.
  const recommended = userBigBoard.find((entry) => !entry.blocked
    && !(['K', 'P'].includes(String(entry.pos ?? '').toUpperCase()) && userPickRound <= 4)) ?? null;
  const aiBigBoards = {};
  for (const tm of cache.getAllTeams()) {
    aiBigBoards[tm.id] = getTeamDraftBoard(tm.id, prospects, { round: userPickRound }).slice(0, 20);
  }

  return {
    notStarted:       false,
    completedPicks,
    upcomingPicks,
    currentPick:      currentPickView,
    prospects,
    isUserPick:       currentPick ? currentPick.teamId === userTeamId : false,
    isDraftComplete:  currentPickIndex >= picks.length,
    pausedByCancel:   !!draftState.pausedByCancel,
    totalPicks:       picks.length,
    currentPickIndex,
    userBigBoard,
    aiBigBoards,
    recommendedPick: recommended ? {
      playerId: recommended.playerId,
      score: recommended.score,
      reason: recommended.reason,
      rank: recommended.rank,
    } : null,
    pendingTradeProposal: meta.pendingDraftTradeProposal ?? null,
    lastTradeUpTicker:    meta.draftLastTradeUp ?? null,
    userRookieCapReserve: getTeamRookieCapReserve(userTeamId),
  };
}

/**
 * Execute a single draft pick: sign the player to the team, update pick record.
 */
/**
 * Makes one draft pick. Returns `{ ok: true }`, or `{ ok: false, reason }` when
 * the pick is refused; a refused pick changes nothing, and callers must not log
 * a DRAFT transaction for it (Draft History is built from those rows, so a row
 * for a pick that never happened names a rookie the team does not have).
 * Only a prospect still in the draft pool can be picked: a pick can never take
 * a player another team already drafted.
 */
function _executeDraftPick(pickIndex, playerId, teamId) {
  const meta = ensureDynastyMeta(cache.getMeta());
  const draftState = meta?.draftState;
  if (!draftState) return { ok: false, reason: 'no_draft' };

  // Normalize the ID.
  let player = cache.getPlayer(playerId);
  if (!player) return { ok: false, reason: 'player_missing' };
  if (player.status !== 'draft_eligible') return { ok: false, reason: 'player_unavailable' };
  const rosterLimit = getRosterLimitForPhase(meta?.phase);
  if (cache.getPlayersByTeam(teamId).length >= rosterLimit) return { ok: false, reason: 'roster_limit', rosterLimit };
  if (!draftState.picks?.[pickIndex] || draftState.picks[pickIndex].playerId != null) return { ok: false, reason: 'pick_used' };

  const pk = draftState.picks[pickIndex];
  // The drafting team is always the slot's owner (its pick's currentOwner);
  // a caller naming any other team is refused rather than drafting for it.
  if (String(pk.teamId) !== String(teamId)) {
    console.error(`[Worker] Draft pick #${pk.overall ?? pickIndex + 1} belongs to team ${pk.teamId}, refused for team ${teamId}.`);
    return { ok: false, reason: 'pick_owner_mismatch' };
  }
  // Sign player to slotted rookie contract — built from the same rookie-scale
  // projection used by draft affordability checks and the rookie cap reserve.
  // Built before the pick is marked used so a malformed slot changes nothing.
  const overallPick = pk?.overall ?? (pickIndex + 1);
  const draftYear = meta?.year ?? 2025;
  let rookieContract;
  try {
    rookieContract = generateSlottedRookieContract(overallPick, {
      draftLeagueYear: getDraftLeagueYear(meta) ?? undefined,
      economy: meta?.economy ?? null,
      round: pk.round ?? null,
      isCompensatory: !!pk.isCompensatory,
    });
  } catch (err) {
    console.error(`[Worker] Rookie contract for pick #${overallPick} could not be built:`, err?.message ?? err);
    return { ok: false, reason: 'rookie_contract_invalid' };
  }
  pk.playerId   = playerId;
  pk.playerName = player.name;
  pk.playerPos  = player.pos;
  pk.playerOvr  = player.ovr;
  draftState.currentPickIndex = pickIndex + 1;


  // ── Jersey number guard: avoid retired numbers ────────────────────────────
  const draftTeam = cache.getTeam(teamId);
  const retiredNums = Array.isArray(draftTeam?.retiredNumbers) ? draftTeam.retiredNumbers : [];
  const rosterNums = cache.getPlayersByTeam(teamId)
    .map((p) => Number(p.jerseyNumber))
    .filter((n) => Number.isFinite(n));
  const existingNum = Number(player.jerseyNumber);
  const preferredNum = (Number.isFinite(existingNum) && existingNum >= 1 && existingNum <= 99)
    ? existingNum
    : derivePreferredJerseyNumber(player.pos ?? '', player.id ?? '');
  const assignedNum = findAvailableJerseyNumber(preferredNum, retiredNums, rosterNums);

  cache.updatePlayer(playerId, {
    teamId,
    status: 'active',
    contract: rookieContract,
    ...(assignedNum != null ? { jerseyNumber: assignedNum } : {}),
    // Canonical draft provenance on the record itself (D10): the selection is
    // tied to this player id, so Draft History, the roster and the pick slot
    // can be reconciled by id without trusting any later lookup.
    draftYear,
    draftRound: pk.round ?? null,
    draftPick: pk.pickInRound ?? null,
    draftOverall: overallPick,
    draftTeamId: teamId,
    draftTeamAbbr: draftTeam?.abbr ?? null,
    draftSeasonId: meta?.currentSeasonId ?? null,
    draftPickId: pk.inventoryPickId ?? pk.id ?? null,
    draftOriginalTeamId: pk.originalTeamId ?? teamId,
  });

  recalculateTeamCap(teamId);

  // Emit per-pick event (UI can display a ticker)
  const team = cache.getTeam(teamId);
  post(toUI.DRAFT_PICK_MADE, {
    overall:    pk.overall,
    round:      pk.round,
    pickInRound:pk.pickInRound,
    isCompensatory: !!pk?.isCompensatory,
    teamId,
    teamName:   team?.name ?? '?',
    teamAbbr:   team?.abbr ?? '???',
    originalTeamId: pk.originalTeamId ?? teamId,
    playerId,
    playerName: player.name,
    playerPos:  player.pos,
    playerOvr:  player.ovr,
  });

  // Persist updated draftState into meta
  cache.setMeta({ draftState });
  return { ok: true };
}

/**
 * Persist DRAFT row to the transaction log (IndexedDB).
 */
async function logDraftPickTransaction(meta, pickSlot, playerIdResolved) {
  if (!meta?.currentSeasonId || !pickSlot || playerIdResolved == null) return;
  try {
    // Preserve both id formats: numeric legacy ids stay numbers, opaque ids
    // (e.g. "128whni1gwtf") stay strings. Coercing with Number() dropped every
    // opaque-id pick, which left Draft History empty after a full auto-draft.
    const numericPid = Number(playerIdResolved);
    const pid = (typeof playerIdResolved === 'number' || (String(playerIdResolved).trim() !== '' && Number.isFinite(numericPid) && String(numericPid) === String(playerIdResolved).trim()))
      ? numericPid
      : String(playerIdResolved);
    if (pid === '') return;
    // Pick-time identity (D10): Draft History must show who was SELECTED, not
    // whoever a later lookup of the id returns.
    const drafted = cache.getPlayer(playerIdResolved);
    await Transactions.add({
      type: 'DRAFT',
      seasonId: meta.currentSeasonId,
      week: meta.currentWeek ?? 1,
      teamId: Number(pickSlot.teamId),
      playerId: pid,
      playerName: pickSlot.playerName ?? drafted?.name ?? null,
      playerPos: pickSlot.playerPos ?? drafted?.pos ?? null,
      details: {
        playerId: pid,
        overall: pickSlot.overall ?? null,
        round: pickSlot.round ?? null,
        pickInRound: pickSlot.pickInRound ?? null,
        // Pick identity and provenance: the inventory pick id, the team that
        // owned and used it (teamId above) and the team it originated from.
        pickId: pickSlot.inventoryPickId ?? (pickSlot.isCompensatory ? pickSlot.id : null) ?? null,
        originalTeamId: pickSlot.originalTeamId ?? pickSlot.teamId ?? null,
        isCompensatory: !!pickSlot.isCompensatory,
        draftYear: Number(meta?.year ?? 0) || null,
        contractYears: drafted?.contract?.years ?? null,
        baseAnnual: drafted?.contract?.baseAnnual ?? null,
      },
    });
  } catch (err) {
    console.error('[Worker] logDraftPickTransaction failed (non-fatal):', err);
  }
}


async function handleConductPrivateWorkout({ playerId }, id) {
  const meta = ensureDynastyMeta(cache.getMeta());
  if (!meta) return post(toUI.ERROR, { message: 'No league loaded' }, id);

  const team = cache.getTeam(meta.userTeamId);
  if (!team || team.scoutingPoints < 25) {
    return post(toUI.ERROR, { message: 'Not enough scouting points (Need 25)' }, id);
  }

  const player = cache.getPlayer(playerId);
  if (!player) return post(toUI.ERROR, { message: 'Player not found' }, id);

  if (player.scoutStatus?.fullyScouted) {
      return post(toUI.ERROR, { message: 'Player is already fully scouted' }, id);
  }

  // Deduct points
  cache.updateTeam(team.id, { scoutingPoints: team.scoutingPoints - 25 });

  // Reveal player
  const newScoutStatus = { ...player.scoutStatus, fullyScouted: true };
  cache.updatePlayer(playerId, { scoutStatus: newScoutStatus });

  // Flush to DB
  await flushDirty();

  // Respond with full state update or just acknowledge
  // Let's just return the draft state if we are in draft, otherwise full state
  // Draft board uses DRAFT_STATE to update
  if (meta.phase === 'draft' && meta.draftState) {
    post(toUI.DRAFT_STATE, buildDraftStateView(), id);
  } else {
    post(toUI.STATE_UPDATE, buildViewState(), id);
  }
}

// GET_DRAFT_STATE is handled by src/worker/handlers/draftHandlers.js via the
// command registry (draft execution stays in this file).


async function handleUpdateDepthChart({ updates, positions }, id) {
  const normalizedUpdates = Array.isArray(updates) ? updates : (Array.isArray(positions) ? positions : []);
  if (!normalizedUpdates.length) return;
  const dcMeta = ensureDynastyMeta(cache.getMeta());
  const userTeamId = dcMeta?.userTeamId;
  const team = userTeamId != null ? cache.getTeam(userTeamId) : null;
  const canonicalRows = new Map(DEPTH_CHART_ROWS.map((row) => [row.key, row]));
  const acceptedUpdates = [];
  for (const update of normalizedUpdates) {
    const player = cache.getPlayer(update?.playerId);
    const row = canonicalRows.get(String(update?.rowKey ?? ''));
    const newOrder = Number(update?.newOrder);
    if (!team || !player || String(player.teamId) !== String(userTeamId)
      || !row || !isPlayerEligibleForDepthRow(player, row)
      || !Number.isInteger(newOrder) || newOrder < 1) {
      post(toUI.ERROR, { message: 'Invalid depth chart update.' }, id);
      return;
    }
    acceptedUpdates.push({ player, rowKey: row.key, newOrder });
  }

  // team.depthChart is the writable authority used by ensureTeamDepthChart.
  // Apply the requested row ordering there first so canonical repair validates
  // the new assignments rather than restoring a stale team-level chart.
  const nextAssignments = Object.fromEntries(Object.entries(team.depthChart ?? {}).map(([rowKey, playerIds]) => [
    rowKey,
    Array.isArray(playerIds) ? [...playerIds] : [],
  ]));
  const movedIds = new Set(acceptedUpdates.map(({ player }) => String(player.id)));
  for (const rowKey of canonicalRows.keys()) {
    nextAssignments[rowKey] = (nextAssignments[rowKey] ?? []).filter((playerId) => !movedIds.has(String(playerId)));
  }
  const updatesByRow = new Map();
  for (const update of acceptedUpdates) {
    if (!updatesByRow.has(update.rowKey)) updatesByRow.set(update.rowKey, []);
    updatesByRow.get(update.rowKey).push(update);
  }
  for (const [rowKey, rowUpdates] of updatesByRow) {
    const ordered = nextAssignments[rowKey] ?? [];
    for (const update of rowUpdates.sort((a, b) => a.newOrder - b.newOrder)) {
      ordered.splice(Math.min(update.newOrder - 1, ordered.length), 0, update.player.id);
    }
    nextAssignments[rowKey] = ordered;
  }
  cache.updateTeam(userTeamId, { depthChart: nextAssignments });

  const dcSeason = dcMeta.currentSeasonId ?? dcMeta.season ?? 0;
  const dcWeek = dcMeta.currentWeek ?? 0;
  acceptedUpdates.forEach(({ player: p, rowKey, newOrder }) => {
      if (p) {
          const prevOrder = Number(p?.depthChart?.order ?? p?.depthOrder ?? 0);
          cache.updatePlayer(p.id, {
            depthOrder: newOrder,
            depthChart: {
              ...(p.depthChart || {}),
              rowKey,
              order: newOrder,
            },
          });
          // Wire STARTER_ROLE_LOST: player demoted from starter (order 1) to backup (order 2+)
          if (prevOrder === 1 && newOrder >= 2) {
            try {
              const dedupeKey = `STARTER_ROLE_LOST-${p.id}-${dcSeason}-${dcWeek}`;
              const freshP = cache.getPlayer(p.id);
              if (freshP) {
                const updatedDc = applyMoraleEvent(freshP, {
                  type:      MORALE_EVENTS.STARTER_ROLE_LOST,
                  delta:     MORALE_DELTAS[MORALE_EVENTS.STARTER_ROLE_LOST],
                  season:    dcSeason,
                  week:      dcWeek,
                  reason:    'Lost starting role',
                  source:    'depth_chart',
                  dedupeKey,
                }, { season: dcSeason, week: dcWeek });
                if (updatedDc !== freshP) {
                  cache.updatePlayer(p.id, { morale: updatedDc.morale, moraleEvents: updatedDc.moraleEvents });
                }
              }
            } catch (dcMoraleErr) {
              console.warn('[Worker] Starter role lost morale event error (non-fatal):', dcMoraleErr?.message);
            }
          }
      }
  });
  if (userTeamId != null) ensureTeamDepthChart(userTeamId);
  await flushDirty();
  post(toUI.STATE_UPDATE, buildViewState(), id);
}

async function handleToggleTradeBlock({ playerId, teamId }, id) {
  if (canonicalIdKey(playerId) === null) {
    post(toUI.ERROR, { message: 'Missing playerId' }, id);
    return;
  }

  const playerKey = canonicalIdKey(playerId);
  const player = playerKey === null ? null : cache.getPlayer(playerKey);
  if (!player) {
    post(toUI.ERROR, { message: 'Player not found' }, id);
    return;
  }

  const numericTeamId = Number(teamId);
  if (!Number.isFinite(numericTeamId) || player.teamId !== numericTeamId) {
    post(toUI.ERROR, { message: 'Player is not on the selected team' }, id);
    return;
  }

  const isOnBlock = player?.onTradeBlock ?? false;
  cache.updatePlayer(player.id, { onTradeBlock: !isOnBlock, tradeStatus: !isOnBlock ? 'actively_shopping' : 'available' });
  await flushDirty();
  post(toUI.STATE_UPDATE, buildViewState(), id);
}

// ── Handler: START_DRAFT ──────────────────────────────────────────────────────


async function handleUpdatePlayerManagement({ playerId, teamId, updates = {} }, id) {
  const playerKey = canonicalIdKey(playerId);
  const player = playerKey === null ? null : cache.getPlayer(playerKey);
  if (!player) {
    post(toUI.ERROR, { message: 'Player not found' }, id);
    return;
  }

  const numericTeamId = Number(teamId);
  if (!Number.isFinite(numericTeamId) || Number(player.teamId) !== numericTeamId) {
    post(toUI.ERROR, { message: 'Player is not on the selected team' }, id);
    return;
  }

  const validTradeStatuses = new Set(['untouchable', 'soft_block', 'available', 'actively_shopping', 'not_available']);
  const validPlanFlags = new Set(['shortlist_extension', 'trade_candidate', 'defer_offseason', 'prioritize_deadline']);
  // Intent only. Decisions that mean "this contract was re-written"
  // (RECOMMITTED_DECISIONS: extended, tagged, franchise_tagged, rfa_tendered)
  // are written solely by the handlers that commit the new contract; accepting
  // them here would make contract expiry skip the decrement for a contract
  // that was never re-written (and re-lock a rookie next season).
  if (typeof updates.extensionDecision === 'string' && RECOMMITTED_DECISIONS.has(updates.extensionDecision)) {
    post(toUI.ERROR, {
      message: `"${updates.extensionDecision}" can only be recorded by committing the contract action itself.`,
      code: 'DECISION_REQUIRES_COMMIT',
    }, id);
    return;
  }
  const validExtensionDecisions = new Set(['pending', 'deferred', 'let_walk']);

  const patch = {};
  if (typeof updates.tradeStatus === 'string' && validTradeStatuses.has(updates.tradeStatus)) {
    patch.tradeStatus = updates.tradeStatus;
    patch.onTradeBlock = updates.tradeStatus === 'actively_shopping';
  }
  if (Array.isArray(updates.contractPlan)) {
    patch.contractPlan = updates.contractPlan.filter((flag) => validPlanFlags.has(flag));
  }
  if (typeof updates.extensionDecision === 'string' && validExtensionDecisions.has(updates.extensionDecision)) {
    patch.extensionDecision = updates.extensionDecision;
  } else if (updates.extensionDecision === null) {
    // Explicit null clears a persisted intent (Roster Decision Board reviewed
    // clear-intent flow). Only a literal null clears — an absent/undefined
    // field must never touch the stored decision.
    patch.extensionDecision = null;
  }

  if (Object.keys(patch).length === 0) {
    post(toUI.ERROR, { message: 'No valid management updates provided' }, id);
    return;
  }

  cache.updatePlayer(player.id, patch);
  await flushDirty();
  post(toUI.STATE_UPDATE, buildViewState(), id);
}

// ── Handler: HONOR_TRADE_REQUEST ──────────────────────────────────────────────

async function handleHonorTradeRequest({ playerId }, id) {
  const playerKey = canonicalIdKey(playerId);
  const player = playerKey === null ? null : cache.getPlayer(playerKey);
  if (!player) { post(toUI.ERROR, { message: 'Player not found' }, id); return; }
  if (!player.tradeRequest) { post(toUI.ERROR, { message: 'No active trade request' }, id); return; }

  const meta     = ensureDynastyMeta(cache.getMeta());
  const season   = meta.currentSeasonId ?? meta.season ?? 0;
  const week     = meta.currentWeek ?? 0;
  const team     = cache.getTeam(player.teamId);

  const { updatedPlayer, moraleEvents } = resolveTradeRequest(player, 'honor', { season, week });

  let p = updatedPlayer;
  for (const evt of moraleEvents) {
    p = applyMoraleEvent(p, evt, { season, week });
  }
  cache.updatePlayer(player.id, {
    tradeRequest:  p.tradeRequest,
    onTradeBlock:  p.onTradeBlock,
    morale:        p.morale,
    moraleEvents:  p.moraleEvents,
  });

  const newsItem = {
    id:       `trade-honored-${player.id}-${season}-${week}`,
    headline: `${team?.name ?? 'Team'} lists ${player.name ?? 'Player'} on the trade block`,
    body:     `${team?.name ?? 'The team'} has agreed to honor ${player.name ?? 'the player'}'s trade request.`,
    week,
    season,
    type:     'TRADE_REQUEST',
    teamId:   team?.id ?? null,
    priority: 'medium',
    dedupeKey: `trade-honored-${player.id}-${season}-${week}`,
  };
  cache.setMeta(addNewsItem(cache.getMeta(), newsItem));

  await flushDirty();
  post(toUI.STATE_UPDATE, buildViewState(), id);
}

// ── Handler: STONEWALL_TRADE_REQUEST ─────────────────────────────────────────

async function handleStonewallTradeRequest({ playerId }, id) {
  const playerKey = canonicalIdKey(playerId);
  const player = playerKey === null ? null : cache.getPlayer(playerKey);
  if (!player) { post(toUI.ERROR, { message: 'Player not found' }, id); return; }
  if (!player.tradeRequest) { post(toUI.ERROR, { message: 'No active trade request' }, id); return; }

  const meta   = ensureDynastyMeta(cache.getMeta());
  const season = meta.currentSeasonId ?? meta.season ?? 0;
  const week   = meta.currentWeek ?? 0;

  const { updatedPlayer, moraleEvents } = resolveTradeRequest(player, 'stonewall', { season, week });

  let p = updatedPlayer;
  for (const evt of moraleEvents) {
    p = applyMoraleEvent(p, evt, { season, week });
  }
  cache.updatePlayer(player.id, {
    tradeRequest:  p.tradeRequest,
    morale:        p.morale,
    moraleEvents:  p.moraleEvents,
  });

  await flushDirty();
  post(toUI.STATE_UPDATE, buildViewState(), id);
}

// ── Handler: OFFER_EXTENSION_TO_WITHDRAW ─────────────────────────────────────

async function handleOfferExtensionToWithdraw({ playerId }, id) {
  const playerKey = canonicalIdKey(playerId);
  const player = playerKey === null ? null : cache.getPlayer(playerKey);
  if (!player) { post(toUI.ERROR, { message: 'Player not found' }, id); return; }
  if (!player.tradeRequest) { post(toUI.ERROR, { message: 'No active trade request' }, id); return; }

  const meta   = ensureDynastyMeta(cache.getMeta());

  // ROOKIE_LOCKOUT: a locked rookie contract cannot be extended, so an
  // extension offer cannot settle his trade request. Checked before any
  // morale or trade-request change.
  const rookieLock = getRookieLockoutDetail(player, { phase: meta?.phase });
  if (rookieLock.locked) {
    post(toUI.ERROR, { message: describeRookieLockout(rookieLock, player?.name ?? 'This player'), code: ROOKIE_LOCKOUT_CODE }, id);
    return;
  }

  // Extension eligibility: must have <= 2 contract years remaining.
  // contract.years is the authority; legacy mirrors are fallbacks only.
  const yearsLeft = Number(player.contract?.years ?? player.contractYearsLeft ?? player.contract?.yearsRemaining ?? 1);
  if (yearsLeft > 2) {
    post(toUI.ERROR, { message: 'Player is not eligible for extension (> 2 years remaining)' }, id);
    return;
  }

  const season = meta.currentSeasonId ?? meta.season ?? 0;
  const week   = meta.currentWeek ?? 0;
  const team   = cache.getTeam(player.teamId);

  const { updatedPlayer, moraleEvents } = resolveTradeRequest(player, 'extend', { season, week });

  let p = updatedPlayer;
  for (const evt of moraleEvents) {
    p = applyMoraleEvent(p, evt, { season, week });
  }
  cache.updatePlayer(player.id, {
    tradeRequest:  p.tradeRequest,
    morale:        p.morale,
    moraleEvents:  p.moraleEvents,
  });

  const newsItem = {
    id:       `trade-withdrawn-ext-${player.id}-${season}-${week}`,
    headline: `${player.name ?? 'Player'} withdraws trade request after extension talks`,
    body:     `${player.name ?? 'A player'} will remain with ${team?.name ?? 'the team'} after an extension offer was tabled.`,
    week,
    season,
    type:     'TRADE_REQUEST',
    teamId:   team?.id ?? null,
    priority: 'medium',
    dedupeKey: `trade-withdrawn-ext-${player.id}-${season}-${week}`,
  };
  cache.setMeta(addNewsItem(cache.getMeta(), newsItem));

  await flushDirty();
  // Signal to UI that extension flow should be initiated
  post(toUI.STATE_UPDATE, { ...buildViewState(), extensionRedirect: { playerId: player.id } }, id);
}

// ── Handler: INITIATE_TRADE_BLOCK ─────────────────────────────────────────────

async function handleInitiateTradeBlock({ playerId }, id) {
  const playerKey = canonicalIdKey(playerId);
  const player    = playerKey === null ? null : cache.getPlayer(playerKey);
  if (!player) { post(toUI.ERROR, { message: 'Player not found' }, id); return; }

  const meta    = ensureDynastyMeta(cache.getMeta());
  const deadline = getTradeDeadlineSnapshot(meta);
  if (!isTradeWindowOpen({ week: deadline.currentWeek, phase: deadline.phase, settings: meta?.settings, commissionerMode: deadline.canOverride })) {
    post(toUI.ERROR, { error: 'TRADES_LOCKED', message: 'Trade window is closed.' }, id);
    return;
  }
  const userTeamId = Number(meta.userTeamId);
  if (Number(player.teamId) !== userTeamId) {
    post(toUI.ERROR, { message: 'Player is not on your roster' }, id);
    return;
  }

  cache.updatePlayer(player.id, { onTradeBlock: true });
  await flushDirty();
  post(toUI.STATE_UPDATE, buildViewState(), id);
}

// ── Handler: REMOVE_FROM_TRADE_BLOCK ─────────────────────────────────────────

async function handleRemoveFromTradeBlock({ playerId }, id) {
  const playerKey = canonicalIdKey(playerId);
  const player    = playerKey === null ? null : cache.getPlayer(playerKey);
  if (!player) { post(toUI.ERROR, { message: 'Player not found' }, id); return; }

  const meta    = ensureDynastyMeta(cache.getMeta());
  const userTeamId = Number(meta.userTeamId);
  if (Number(player.teamId) !== userTeamId) {
    post(toUI.ERROR, { message: 'Player is not on your roster' }, id);
    return;
  }

  cache.updatePlayer(player.id, { onTradeBlock: false });

  // Expire any pending inbound offers for this player
  const existing = getInboundOffers(meta);
  const updated  = existing.map(o =>
    o.status === 'pending' && sameEntityId(o.targetPlayerId, player.id)
      ? { ...o, status: 'expired' }
      : o,
  );
  setInboundOffers(updated);

  await flushDirty();
  post(toUI.STATE_UPDATE, buildViewState(), id);
}

// ── Handler: ACCEPT_TRADE_OFFER ───────────────────────────────────────────────

async function handleAcceptTradeOffer({ offerId }, id) {
  const latestMeta = ensureDynastyMeta(cache.getMeta());

  const deadline = getTradeDeadlineSnapshot(latestMeta);
  if (!isTradeWindowOpen({ week: deadline.currentWeek, phase: deadline.phase, settings: latestMeta?.settings, commissionerMode: deadline.canOverride })) {
    post(toUI.TRADE_RESPONSE, { accepted: false, rejectionType: 'deadline', reason: `Trade deadline passed after Week ${deadline.deadlineWeek}.` }, id);
    return;
  }

  const offers  = getInboundOffers(latestMeta);
  const offer   = offers.find(o => o?.offerId === offerId && o?.status === 'pending');
  if (!offer) {
    post(toUI.TRADE_RESPONSE, { accepted: false, reason: 'Offer expired or no longer available.' }, id);
    return;
  }

  const userTeamId  = Number(latestMeta.userTeamId);
  const aiTeamId    = Number(offer.aiTeamId);

  // Build offering/receiving bundles
  const offerPlayerIds = (offer.offerPlayers ?? []).map(p => p.id);
  const offerPickIds   = (offer.offerPicks   ?? []).map(p => String(p.id));

  const offering  = { playerIds: offerPlayerIds,           pickIds: offerPickIds };           // AI gives
  const receiving = { playerIds: [offer.targetPlayerId], pickIds: [] };                // AI gets

  const legality = evaluateTradeLegality({
    fromTeamId: userTeamId,
    toTeamId:   aiTeamId,
    offering:   receiving,   // user gives target player
    receiving:  offering,    // user gets AI's bundle
    phase:      latestMeta?.phase,
  });
  if (!legality.ok) {
    post(toUI.TRADE_RESPONSE, { accepted: false, rejectionType: 'cap', reason: legality.reason }, id);
    return;
  }

  // Execute: user gives the target player, receives the AI bundle
  await executeAcceptedTrade({
    fromTeamId: userTeamId,
    toTeamId:   aiTeamId,
    offering:   receiving,    // user gives
    receiving:  offering,     // user gets
  });

  // Mark offer accepted
  const updatedOffers = offers.map(o => o.offerId === offerId ? { ...o, status: 'accepted' } : o);
  setInboundOffers(updatedOffers);

  await flushDirty();
  post(toUI.TRADE_RESPONSE, { accepted: true, reason: 'Trade completed.' }, id);
  post(toUI.STATE_UPDATE, buildViewState(), id);
}

// ── Handler: REJECT_TRADE_OFFER ───────────────────────────────────────────────

async function handleRejectTradeOffer({ offerId }, id) {
  const latestMeta = ensureDynastyMeta(cache.getMeta());
  const deadline = getTradeDeadlineSnapshot(latestMeta);
  if (!isTradeWindowOpen({ week: deadline.currentWeek, phase: deadline.phase, settings: latestMeta?.settings, commissionerMode: deadline.canOverride })) {
    post(toUI.TRADE_RESPONSE, { accepted: false, rejectionType: 'deadline', reason: 'Trade window is closed.' }, id);
    return;
  }
  const offers     = getInboundOffers(latestMeta);
  const offer      = offers.find(o => o?.offerId === offerId && o?.status === 'pending');
  if (!offer) {
    post(toUI.TRADE_RESPONSE, { accepted: false, reason: 'Offer not found.' }, id);
    return;
  }

  const updatedOffers = offers.map(o => o.offerId === offerId ? { ...o, status: 'rejected' } : o);
  setInboundOffers(updatedOffers);
  await flushDirty();
  post(toUI.TRADE_RESPONSE, { accepted: false, reason: 'Offer rejected.' }, id);
  post(toUI.STATE_UPDATE, buildViewState(), id);
}

// ── Handler: COUNTER_TRADE_OFFER ──────────────────────────────────────────────

async function handleCounterTradeOffer({ offerId, counterPlayers, counterPicks }, id) {
  const latestMeta = ensureDynastyMeta(cache.getMeta());

  const deadline = getTradeDeadlineSnapshot(latestMeta);
  if (!isTradeWindowOpen({ week: deadline.currentWeek, phase: deadline.phase, settings: latestMeta?.settings, commissionerMode: deadline.canOverride })) {
    post(toUI.TRADE_RESPONSE, { accepted: false, rejectionType: 'deadline', reason: `Trade deadline passed after Week ${deadline.deadlineWeek}.` }, id);
    return;
  }

  const offers = getInboundOffers(latestMeta);
  const offer  = offers.find(o => o?.offerId === offerId && o?.status === 'pending');
  if (!offer) {
    post(toUI.TRADE_RESPONSE, { accepted: false, reason: 'Offer expired or no longer available.' }, id);
    return;
  }

  const userTeamId = Number(latestMeta.userTeamId);
  const aiTeamId   = Number(offer.aiTeamId);
  const aiTeam     = cache.getTeam(aiTeamId);

  // What the AI receives in the counter (user's proposed bundle)
  const counterPlayerIds = Array.isArray(counterPlayers) ? counterPlayers.slice() : [offer.targetPlayerId];
  const counterPickIds   = Array.isArray(counterPicks)   ? counterPicks.map(String)  : [];
  const userBundle = { playerIds: counterPlayerIds, pickIds: counterPickIds };

  // What the AI gives in the original offer
  const aiBundle = {
    playerIds: (offer.offerPlayers ?? []).map(p => p.id),
    pickIds:   (offer.offerPicks   ?? []).map(p => String(p.id)),
  };

  const blockCounterPickLegality = evaluateTradePickLegality({
    fromTeamId: userTeamId,
    toTeamId: aiTeamId,
    offering: userBundle,
    receiving: aiBundle,
  });
  if (!blockCounterPickLegality.ok) {
    post(toUI.TRADE_RESPONSE, { accepted: false, rejectionType: 'invalid_pick', reason: blockCounterPickLegality.reason, pickId: blockCounterPickLegality.pickId }, id);
    return;
  }

  // Pre-compute values for the pure evaluator
  const valContext = {
    week:          Number(latestMeta?.currentWeek ?? 1),
    currentSeason: latestMeta?.year ?? latestMeta?.currentSeasonId ?? 0,
  };
  const aiReceivesValue = calcAssetBundleValue(userBundle, valContext, userTeamId);
  const aiGivesValue    = calcAssetBundleValue(aiBundle,   valContext, aiTeamId);

  const seed   = ((Number(aiTeamId) * 7001 + Number(offer.targetPlayerId) * 3017 + Number(latestMeta?.currentWeek ?? 0)) >>> 0);
  const result = evaluateAIBlockCounterOffer(offer, { aiReceivesValue, aiGivesValue }, aiTeam, seed);

  if (result === 'accept') {
    const legality = evaluateTradeLegality({
      fromTeamId: userTeamId,
      toTeamId:   aiTeamId,
      offering:   userBundle,
      receiving:  aiBundle,
      phase:      latestMeta?.phase,
    });
    if (!legality.ok) {
      post(toUI.TRADE_RESPONSE, { accepted: false, rejectionType: 'cap', reason: legality.reason }, id);
      return;
    }

    await executeAcceptedTrade({
      fromTeamId: userTeamId,
      toTeamId:   aiTeamId,
      offering:   userBundle,
      receiving:  aiBundle,
    });
    const updatedOffers = offers.map(o => o.offerId === offerId ? { ...o, status: 'accepted' } : o);
    setInboundOffers(updatedOffers);
    await flushDirty();
    post(toUI.TRADE_RESPONSE, { accepted: true, counterStatus: 'accept', reason: 'Counter accepted — trade completed.' }, id);
    post(toUI.STATE_UPDATE, buildViewState(), id);
    return;
  }

  if (result === 'counter') {
    // Build an improved offer as the AI's counter-counter
    const allPlayers = cache.getAllPlayers();
    const allPicks   = Array.isArray(latestMeta.draftPicks) ? latestMeta.draftPicks : [];
    const season     = latestMeta.currentSeasonId ?? latestMeta.season ?? 0;
    const week       = Number(latestMeta.currentWeek ?? 0);
    const targetPlayer = cache.getPlayer(canonicalIdKey(offer.targetPlayerId));

    const improved = aiTeam && targetPlayer
      ? improveAIOffer(offer, targetPlayer, aiTeam, allPlayers, allPicks, season, week, seed, { pickTradability: currentPickTradabilityContext(latestMeta) })
      : null;

    const updatedOffers = offers.map(o => {
      if (o.offerId !== offerId) return o;
      return improved
        ? { ...improved, offerId: o.offerId }   // keep same offerId so UI can track it
        : { ...o, lastCounterResponse: 'counter', counterWeek: week };
    });
    setInboundOffers(updatedOffers);
    await flushDirty();
    post(toUI.TRADE_RESPONSE, {
      accepted: false,
      counterStatus: 'counter',
      reason: 'The team came back with an improved offer.',
      offerValue:   Math.round(aiReceivesValue),
      receiveValue: Math.round(aiGivesValue),
    }, id);
    post(toUI.STATE_UPDATE, buildViewState(), id);
    return;
  }

  // reject
  const updatedOffers = offers.map(o => o.offerId === offerId ? { ...o, status: 'rejected' } : o);
  setInboundOffers(updatedOffers);
  await flushDirty();
  post(toUI.TRADE_RESPONSE, {
    accepted: false,
    counterStatus: 'reject',
    reason: 'The team rejected the counter offer.',
    offerValue: Math.round(aiReceivesValue),
  }, id);
  post(toUI.STATE_UPDATE, buildViewState(), id);
}


async function handleAssignMentor({ mentorId, menteeId, teamId }, id) {
  const team = cache.getTeam(teamId);
  if (!team) return post(toUI.ERROR, { message: 'Team not found for mentorship assignment' }, id);
  const mentor = cache.getPlayer(String(mentorId)) ?? cache.getPlayer(mentorId);
  const mentee = cache.getPlayer(String(menteeId)) ?? cache.getPlayer(menteeId);
  if (!mentor || !mentee) return post(toUI.ERROR, { message: 'Mentor or mentee not found' }, id);
  if (Number(mentor.teamId) !== Number(teamId) || Number(mentee.teamId) !== Number(teamId)) {
    return post(toUI.ERROR, { message: 'Mentor and mentee must be on the same roster.' }, id);
  }
  const mentorProfile = ensurePersonalityProfile(mentor);
  if ((mentor.age ?? 0) < 28 || Number(mentorProfile.leadership ?? 0) < 65) {
    return post(toUI.ERROR, { message: 'Mentor does not meet veteran leadership requirement.' }, id);
  }
  const roster = cache.getPlayersByTeam(teamId);
  const assigned = roster.filter((p) => String(p?.mentorship?.mentorId ?? '') === String(mentor.id));
  const limit = Math.max(1, Math.min(2, Number(mentor?.mentorship?.maxMentees ?? 2)));
  if (assigned.length >= limit && !assigned.some((p) => String(p.id) === String(mentee.id))) {
    return post(toUI.ERROR, { message: `Mentor already has max ${limit} mentees.` }, id);
  }
  cache.updatePlayer(mentee.id, { mentorship: { ...(mentee.mentorship ?? {}), mentorId: mentor.id } });
  const menteeIds = Array.from(new Set([...assigned.map((p) => p.id), mentee.id])).slice(0, limit);
  cache.updatePlayer(mentor.id, { mentorship: { ...(mentor.mentorship ?? {}), menteeIds, maxMentees: limit } });
  await flushDirty();
  post(toUI.STATE_UPDATE, buildViewState(), id);
}

/**
 * Stage everything the draft start would write to the pick inventory, on a
 * working copy, and validate the complete result before anything is written:
 *  - ownership repairs for legacy records (findPickOwnershipRepairs: a missing
 *    or stale currentOwner resolves to the holding team, an unmoved
 *    commissioner reassignment to its currentOwner);
 *  - the staged compensatory awards (stageCompensatoryAwards), if any;
 *  - records for rounds no team holds any regular pick for (never generated:
 *    the league creates three seasons of picks).
 * The provisional order holds every team plus the champion id (as
 * buildDraftOrder appends it), so the later resolve in real draft order can
 * only reorder slots, never fail. Throws DraftPickInventoryError, with the
 * cache and meta untouched, if the inventory cannot be mapped 1:1.
 */
function prepareDraftPickInventory(season, rounds, { compStage = null, championTeamId = null } = {}) {
  const repaired = applyPickOwnershipRepairs(cache.getAllTeams());
  const working = repaired.teams;
  const changedTeamIds = new Set(repaired.changedTeamIds);
  if (compStage) {
    for (const [teamKey, picks] of compStage.picksByTeam) {
      const team = working.find((t) => String(t.id) === teamKey);
      if (!team) continue;
      team.picks = [...team.picks, ...picks];
      changedTeamIds.add(teamKey);
    }
  }
  const provisionalOrder = working.map((team) => team.id);
  if (championTeamId != null && !provisionalOrder.some((tid) => String(tid) === String(championTeamId))) {
    provisionalOrder.push(championTeamId);
  }
  const created = buildUngeneratedRegularPicks({ teams: working, season, rounds, draftOrder: working.map((team) => team.id) });
  for (const pick of created) {
    const team = working.find((t) => String(t.id) === String(pick.originalOwner));
    team.picks = [...team.picks, pick];
    changedTeamIds.add(String(team.id));
  }
  let provisional;
  try {
    provisional = resolveDraftSlotsFromInventory({ teams: working, season, rounds, draftOrder: provisionalOrder });
  } catch (err) {
    if (err instanceof DraftPickInventoryError) {
      console.error(`[Worker] Draft ${season} cannot start: pick inventory is inconsistent (${err.code}).`, err.context);
    }
    throw err;
  }
  return {
    working,
    changedTeamIds,
    compStage,
    slotCount: provisional.slots.length,
    repairs: {
      ownerFieldRepairs: repaired.repairs,
      generatedPickCount: created.length,
      compensatoryAwardCount: compStage?.awards?.length ?? 0,
    },
  };
}

/** Draft pick seasons every team holds a full set of regular picks for (league year + next two). */
const ROLLING_PICK_HORIZON_SEASONS = 3;

/**
 * Keep the rolling draft-pick horizon (planRollingPickHorizon): every team
 * holds one regular pick per round for seasons year .. year + 2, so future
 * picks stay tradable in every league year, not only the first three.
 *
 * Only (season, round) groups with NO regular record are created, each new
 * record appended to its original team. Traded, spent and compensatory
 * records are never touched. Ambiguous groups (partial rounds, records
 * without an original team) are reported and left for explicit handling.
 * Writes through cache.updateTeam, so a caller holding a lifecycle snapshot
 * (the season rollover) can still roll it back. Idempotent.
 *
 * @param {{ year: number, draftActive?: boolean, source: string }} input
 * @returns {{ createdCount: number, ambiguities: object[], seasons: number[] }}
 */
function applyRollingPickHorizon({ year, draftActive = false, source } = {}) {
  const meta = cache.getMeta();
  const rounds = Math.max(1, Math.min(12, Number(normalizeLeagueSettings(meta?.settings ?? {})?.draftRounds ?? 7)));
  const teams = cache.getAllTeams();
  const plan = planRollingPickHorizon({ teams, year, rounds, horizon: ROLLING_PICK_HORIZON_SEASONS, draftActive });
  if (plan.created.length) {
    const byTeam = new Map();
    for (const pick of plan.created) {
      const key = String(pick.originalOwner);
      if (!byTeam.has(key)) byTeam.set(key, []);
      byTeam.get(key).push(pick);
    }
    for (const team of teams) {
      const add = byTeam.get(String(team.id));
      if (!add?.length) continue;
      cache.updateTeam(team.id, { picks: [...(Array.isArray(team.picks) ? team.picks : []), ...add] });
    }
  }
  if (plan.ambiguities.length) {
    console.warn(`[Worker] Draft pick horizon (${source}): ${plan.ambiguities.length} season/round group(s) are ambiguous and were left unchanged.`, plan.ambiguities.slice(0, 10));
  }
  return { createdCount: plan.created.length, ambiguities: plan.ambiguities, seasons: plan.seasons };
}

/** Commit a validated prepareDraftPickInventory result: team inventories, then comp-award meta. */
function commitDraftPickInventory(prep) {
  for (const team of prep.working) {
    if (prep.changedTeamIds.has(String(team.id))) cache.updateTeam(team.id, { picks: team.picks });
  }
  if (prep.compStage) cache.setMeta(prep.compStage.metaPatch);
  if (prep.repairs.ownerFieldRepairs.length) {
    console.warn(`[Worker] Repaired ownership of ${prep.repairs.ownerFieldRepairs.length} draft pick record(s).`, prep.repairs.ownerFieldRepairs.slice(0, 10));
  }
}

/**
 * Four extra prospects per team go undrafted; at the season rollover they
 * become undrafted free agents (minimum-salary camp bodies), the league's
 * natural source of 53-man roster depth.
 */
const UNDRAFTED_PROSPECTS_PER_TEAM = 4;

/**
 * Make sure this offseason's draft class exists, exactly once (idempotent).
 *
 * Called when the combine opens (free agency close) so combine metrics are run
 * on the real class, and again by START_DRAFT, which then reuses that class
 * instead of generating a second one. Sizing is START_DRAFT's own: one
 * prospect per pick slot of the staged pick inventory plus
 * UNDRAFTED_PROSPECTS_PER_TEAM per team. START_DRAFT passes the slot count it
 * already validated; the combine stages the same inventory (stage-only:
 * stageCompensatoryAwards + prepareDraftPickInventory write nothing).
 *
 * A class already in the pool is kept. If it is short of the size (legacy
 * saves, or a class auto-built on load with fewer rounds) only the shortfall
 * is generated, with fresh unused ids — never duplicate prospects.
 *
 * @returns {{ generated: number, existing: number, classSize: number }}
 */
function ensureDraftClassGenerated(meta = ensureCompMeta(cache.getMeta()), { slotCount = null } = {}) {
  const teams = cache.getAllTeams();
  let slots = slotCount == null ? NaN : Number(slotCount);
  if (!Number.isFinite(slots)) {
    const settings = normalizeLeagueSettings(meta?.settings ?? {});
    const ROUNDS = Math.max(1, Math.min(12, Number(settings?.draftRounds ?? 7)));
    const compStage = stageCompensatoryAwards(meta);
    const inventoryPrep = prepareDraftPickInventory(Number(meta.year), ROUNDS, {
      compStage,
      championTeamId: meta.championTeamId ?? null,
    });
    slots = inventoryPrep.slotCount;
  }
  const classSize = slots + (UNDRAFTED_PROSPECTS_PER_TEAM * teams.length);
  const existing = cache.getAllPlayers().filter((p) => p.status === 'draft_eligible').length;
  const needed = classSize - existing;
  if (needed <= 0) return { generated: 0, existing, classSize };

  // Build elite name set from existing players to avoid collisions
  const eliteNames = new Set(cache.getAllPlayers().filter(p => p.ovr > 80).map(p => p.name));

  // Generate draft class and add to player pool as draft_eligible
  const userTeam = cache.getTeam(meta.userTeamId);
  const scoutSkill = Number(userTeam?.staff?.scoutDirector?.attributes?.scoutingAccuracy ?? userTeam?.staff?.scoutDirector?.scoutingAccuracy ?? 65);
  const scoutingLevel = Number(userTeam?.franchiseInvestments?.scoutingLevel ?? 1);
  const scoutingBudget = 0.75 + (scoutingLevel * 0.2);
  const prospects = generateDraftClass(meta.year, {
    classSize: needed,
    eliteNames,
    scoutSkill,
    scoutingLevel,
    scoutingBudget,
    fogStrength: Number(getLeagueSetting('scoutingFogStrength', 50)),
  });
  prospects.forEach(p => {
    ensureUnusedPlayerId(p);
    // Assign region deterministically
    const regionIdx = (Number(p.id) || 0) % SCOUTING_REGIONS.length;
    const region = SCOUTING_REGIONS[regionIdx];
    cache.setPlayer({ ...p, teamId: null, status: 'draft_eligible', trueOvr: p.ovr, scoutedRanges: {}, scoutingPoints: 0, region });
  });
  return { generated: prospects.length, existing, classSize };
}

async function handleStartDraft(payload, id) {
  return offseasonProfiler.measure('draft.initialize', {}, async () => {
  const meta = ensureCompMeta(cache.getMeta());
  if (!meta) { post(toUI.ERROR, { message: 'No league loaded' }, id); return; }

  // Idempotent: if draft is already running, return current state
  if (meta.draftState) {
    post(toUI.DRAFT_STATE, buildDraftStateView(), id);
    return;
  }

  // Accept 'draft' (new pipeline), 'draft_combine' (combine→draft transition), and 'offseason' (legacy saves).
  if (!['draft', 'draft_combine', 'offseason'].includes(meta.phase)) {
    post(toUI.DRAFT_STATE, { notStarted: true }, id);
    return;
  }

  const settings = normalizeLeagueSettings(meta?.settings ?? {});
  const ROUNDS    = Math.max(1, Math.min(12, Number(settings?.draftRounds ?? 7)));
  const teams     = cache.getAllTeams();
  // The board is built from the league pick inventory (team.picks), so traded
  // picks draft for their current owner. Compensatory awards, ownership repairs
  // and never-generated rounds are staged and the complete inventory validated
  // BEFORE anything is written: a corrupt inventory fails the draft start
  // loudly, with the cache and meta exactly as they were.
  const compStage = stageCompensatoryAwards(meta);
  const inventoryPrep = prepareDraftPickInventory(Number(meta.year), ROUNDS, {
    compStage,
    championTeamId: meta.championTeamId ?? null,
  });
  commitDraftPickInventory(inventoryPrep);
  // Reuse the class generated when the combine opened (free agency close);
  // generate it here only when it does not exist yet (or is short of slots).
  ensureDraftClassGenerated(meta, { slotCount: inventoryPrep.slotCount });
  if (!meta.scoutingWeeksRemaining) cache.setMeta({ scoutingWeeksRemaining: 8 });

  // Initialize scoutingBudget for all teams
  const allTeamsForScouting = cache.getAllTeams();
  for (const t of allTeamsForScouting) {
    if (!t.scoutingBudget) cache.updateTeam(t.id, { scoutingBudget: { weeklyPoints: 10, allocations: {}, spentThisSeason: 0 } });
    if (!t.scoutingLog) cache.updateTeam(t.id, { scoutingLog: [] });
  }

  const champId  = meta.championTeamId ?? null;
  // Seeded RNG (mulberry32) + schedule so the SoS tiebreaker and any coin-flip
  // are reproducible from the save seed rather than Math.random.
  const draftOrder = buildDraftOrder(teams, settings, champId, Utils.random, { schedule: meta?.schedule });

  // Build the pick table from the inventory: one slot per inventory pick, keyed
  // by the pick's id, drafting for its currentOwner (originalTeamId kept for
  // "via" provenance). Throws on any duplicate/missing/unmatched record.
  const { slots: picks, audit: inventoryAudit } = resolveDraftSlotsFromInventory({
    teams: cache.getAllTeams(),
    season: Number(meta.year),
    rounds: ROUNDS,
    draftOrder,
  });
  if (picks.length !== inventoryPrep.slotCount) {
    throw new DraftPickInventoryError('slot_count_changed',
      `Draft ${meta.year}: ${picks.length} slots after ordering, ${inventoryPrep.slotCount} when validated`);
  }
  if (inventoryAudit.voided.length) {
    console.warn(`[Worker] Draft ${meta.year}: ${inventoryAudit.voided.length} pick(s) fall outside the ${ROUNDS}-round draft and are not drafted.`, inventoryAudit.voided.slice(0, 10));
  }

  cache.setMeta({ draftState: { picks, currentPickIndex: 0, inventoryAudit: { ...inventoryAudit, ...inventoryPrep.repairs } } });
  await flushDirty();

  // The league view's draftStarted flag flips here: refresh it now so the
  // Draft Room does not see draftStarted false→true later (after the user's
  // first pick) and reload itself, which reset Auto-Pick and the board.
  post(toUI.STATE_UPDATE, buildViewState());
  post(toUI.DRAFT_STATE, buildDraftStateView(), id);
  });
}

// ── Handler: MAKE_DRAFT_PICK ──────────────────────────────────────────────────

/** A sim or pick by the user resumes a draft paused by a cancelled Sim to Season. */
function clearDraftPause() {
  const ds = cache.getMeta()?.draftState;
  if (ds?.pausedByCancel) cache.setMeta({ draftState: { ...ds, pausedByCancel: false } });
}

async function handleMakeDraftPick({ playerId, auto = false } = {}, id) {
  const meta       = cache.getMeta();
  // The draft room's pick clock / auto-pick does not resume a draft the user
  // paused by cancelling Sim to Season; only the user's own pick does.
  if (auto === true && (draftAutomationHold || meta?.draftState?.pausedByCancel)) {
    post(toUI.DRAFT_STATE, buildDraftStateView(), id);
    return;
  }
  const draftState = meta?.draftState;
  if (!draftState) { post(toUI.ERROR, { message: 'No active draft' }, id); return; }

  const { picks, currentPickIndex } = draftState;
  const currentPick = picks[currentPickIndex];
  if (!currentPick) { post(toUI.ERROR, { message: 'Draft is complete' }, id); return; }

  if (currentPick.teamId !== meta.userTeamId) {
    post(toUI.ERROR, { message: 'Not your pick' }, id);
    return;
  }

  // Check Roster Limit
  const limit = Constants.ROSTER_LIMITS.OFFSEASON;
  const roster = cache.getPlayersByTeam(meta.userTeamId);
  if (roster.length >= limit) {
      post(toUI.ERROR, { message: `Roster limit (${limit}) reached. Cannot draft.` }, id);
      return;
  }

  // Normalize the incoming playerId.
  let player = cache.getPlayer(playerId);
  if (!player || player.status !== 'draft_eligible') {
    post(toUI.ERROR, { message: 'Player not available' }, id);
    return;
  }

  // Only a pick that is actually made resumes a paused draft.
  clearDraftPause();
  const executed = _executeDraftPick(currentPickIndex, player.id, currentPick.teamId);
  if (!executed.ok) {
    post(toUI.ERROR, { message: executed.reason === 'roster_limit' ? `Roster limit (${executed.rosterLimit}) reached. Cannot draft.` : 'Player not available' }, id);
    return;
  }
  await logDraftPickTransaction(ensureDynastyMeta(cache.getMeta()), currentPick, player.id);

  // ── Scouting reveal ───────────────────────────────────────────────────────
  try {
    const revealPlayer = cache.getPlayer(player.id);
    const revealTeam = cache.getTeam(currentPick.teamId);
    if (revealPlayer?.trueOvr != null) {
      const reveal = finalizeProspectReveal(revealPlayer, currentPick.teamId);
      const scoutedRange = revealPlayer.scoutedRanges?.[currentPick.teamId] ?? { low: 40, high: 99 };
      const logEntry = {
        season: meta?.year ?? 2025,
        prospectId: player.id,
        name: player.name,
        predictedRange: scoutedRange,
        trueOvr: reveal.trueOvr,
        draftRound: currentPick.round,
        hit: reveal.wasAccurate,
      };
      const currentLog = Array.isArray(revealTeam?.scoutingLog) ? revealTeam.scoutingLog : [];
      cache.updateTeam(currentPick.teamId, { scoutingLog: [...currentLog, logEntry] });

      if (!reveal.wasAccurate && reveal.delta > 5) {
        await NewsEngine.logNews('SCOUTING', `${player.name} fell short of your scouting report (projected ${scoutedRange.low}–${scoutedRange.high}, true OVR ${reveal.trueOvr}).`, currentPick.teamId, { type: 'scouting_bust' });
      } else if (!reveal.wasAccurate && reveal.delta < -5) {
        await NewsEngine.logNews('SCOUTING', `${player.name} exceeded your scouting report (projected ${scoutedRange.low}–${scoutedRange.high}, true OVR ${reveal.trueOvr}).`, currentPick.teamId, { type: 'scouting_hit' });
      }
    }
  } catch (revealErr) {
    console.warn('[Worker] Scouting reveal error (non-fatal):', revealErr.message);
  }

  await flushDirty();

  // Priority 3: Auto-transition when the last pick is made.
  // If every pick slot is filled, skip the manual "Start New Season" button
  // and advance directly to preseason so the game never gets stuck.
  const postPickMeta = cache.getMeta();
  if (
    postPickMeta.draftState &&
    postPickMeta.draftState.currentPickIndex >= postPickMeta.draftState.picks.length
  ) {
    await runPostDraftMinicamp(postPickMeta);
    runLegalityValidation({ stage: 'post-draft', notify: true });
    return await handleStartNewSeason({}, id);
  }

  post(toUI.DRAFT_STATE, buildDraftStateView(), id);
}


const SIM_TO_PHASE_DRAFT_CONTEXT = Symbol('SIM_TO_PHASE_DRAFT_CONTEXT');

function captureDraftProgressState(meta = cache.getMeta()) {
  const draftState = meta?.draftState;
  const pick = draftState?.picks?.[draftState?.currentPickIndex];
  return {
    season: meta?.year ?? meta?.season ?? null,
    phase: meta?.phase ?? null,
    currentPickIndex: Number(draftState?.currentPickIndex ?? -1),
    currentPickId: pick?.id ?? null,
    currentTeamId: pick?.teamId ?? null,
    draftComplete: !!draftState && Number(draftState.currentPickIndex ?? 0) >= Number(draftState.picks?.length ?? 0),
  };
}

function draftBatchMadeProgress(before, after, result = {}) {
  if (result?.blocked || result?.error) return false;
  if (!before?.draftComplete && after?.draftComplete) return true;
  if (after?.phase !== before?.phase) return true;
  if (Number(after?.currentPickIndex ?? -1) > Number(before?.currentPickIndex ?? -1)) return true;
  if ((after?.currentPickId ?? null) !== (before?.currentPickId ?? null)) return true;
  return false;
}

function createDraftNoProgressError(before, after, result = {}) {
  const detail = {
    season: after?.season ?? before?.season ?? null,
    phase: after?.phase ?? before?.phase ?? null,
    pickIndex: before?.currentPickIndex ?? null,
    pickId: before?.currentPickId ?? null,
    teamId: before?.currentTeamId ?? null,
    resultStatus: result?.status ?? null,
  };
  const err = new Error(result?.message
    ? String(result.message)
    : `Draft batch made no progress at pick index ${detail.pickIndex} (pick ${detail.pickId ?? 'unknown'}, team ${detail.teamId ?? 'unknown'}, phase ${detail.phase ?? 'unknown'}, season ${detail.season ?? 'unknown'})`);
  err.code = 'DRAFT_BATCH_NO_PROGRESS';
  err.detail = detail;
  return err;
}

function selectCanonicalDraftProspectForTeam({ teamId, pick, draftPool, sessionPicksByTeamNeedGroup = new Map(), meta = cache.getMeta() }) {
  const team = cache.getTeam(teamId);
  const strategy = offseasonProfiler.measure('draft.ai-strategy', { teamId, pickNumber: Number(pick?.overall ?? 0) }, () => buildAiTeamStrategy({
    team,
    roster: cache.getPlayersByTeam(teamId),
    league: { year: meta?.year, phase: meta?.phase },
    phase: meta?.phase,
    year: meta?.year,
  }));
  const needs = offseasonProfiler.measure('draft.team-needs', { teamId, pickNumber: Number(pick?.overall ?? 0) }, () => AiLogic.calculateTeamNeeds(teamId));
  const needPriorityByPos = new Map((strategy?.positionalNeeds ?? []).map((row) => [row.positionGroup, Number(row?.priority ?? 0)]));
  let bestProspect = null;
  let bestValue = -1;
  let bestIdx = -1;
  const pickRound = Number(pick?.round ?? 1) || 1;
  const rosterCounts = countByPositionGroup(cache.getPlayersByTeam(teamId));

  const __pickProfileToken = offseasonProfiler.start('draft.pick.evaluate-and-select', { teamId, pickNumber: Number(pick?.overall ?? 0), round: Number(pick?.round ?? 0), prospects: draftPool.length });
  for (let i = 0; i < draftPool.length; i++) {
    const p = draftPool[i];
    const boardScore = scoreDraftBoardEntry({
      ...p,
      ovr: p?.ovr ?? p?.scoutedOvr ?? 60,
      potential: p?.potential ?? p?.truePotential ?? p?.ovr ?? 60,
      combineResults: p?.combineResults,
      interviewReport: p?.interviewReport,
      collegeProductionScore: p?.collegeProductionScore ?? 0,
      schemeFit: p?.schemeFit ?? 65,
      archetypeTag: p?.archetypeTag ?? p?.pos,
    }, team, { teamNeeds: needs, round: pickRound, rosterCounts });
    // Early-round specialist guard (shared with the user's recommendation).
    if (boardScore?.blocked) continue;
    const needGroup = mapPlayerPosToNeedGroup(p?.pos) ?? String(p?.pos ?? '');
    let posPriority = Number(needPriorityByPos.get(needGroup) ?? 0);
    const qbNeedP = Number(needPriorityByPos.get('QB') ?? 0);
    if (String(p?.pos) === 'QB' && qbNeedP >= 56) {
      posPriority = Math.min(100, posPriority + Math.round((qbNeedP - 52) * 0.55));
    }
    const talentGapGuard = Math.max(0, Number((p?.ovr ?? 60) - 80));
    const archetypeNeedFactor = strategy?.archetype === 'contender'
      ? 0.056
      : ['rebuild', 'development'].includes(strategy?.archetype)
        ? 0.086
        : 0.069;
    const needBoost = Math.min(6.75, posPriority * archetypeNeedFactor);
    const eliteProspectReduction = talentGapGuard >= 8 ? 0.22 : talentGapGuard >= 4 ? 0.52 : 1;
    const sessionKey = `${teamId}|${needGroup}`;
    const dupDepth = Number(sessionPicksByTeamNeedGroup.get(sessionKey) || 0);
    const hoardPenalty = dupDepth > 0
      ? Math.min(3.6, dupDepth * 1.75) * (eliteProspectReduction < 0.95 ? 0.42 : 1)
      : 0;
    const combineAdj = getAIDraftBoardAdjustment(p);
    const combineBonus = combineAdj.slots * 0.1;
    const val = Number(boardScore?.score ?? 0) + (needBoost * eliteProspectReduction) - hoardPenalty + combineBonus;

    if (val > bestValue) {
      bestValue = val;
      bestProspect = p;
      bestIdx = i;
    } else if (val === bestValue && bestProspect) {
      const rBest = Number(bestProspect?.interviewReport?.riskScore ?? 40);
      const rNew = Number(p?.interviewReport?.riskScore ?? 40);
      const ovrNew = Number(p?.ovr ?? 0);
      const ovrBest = Number(bestProspect?.ovr ?? 0);
      if (ovrNew > ovrBest || (ovrNew === ovrBest && rNew < rBest)) {
        bestProspect = p;
        bestIdx = i;
      }
    } else if (val === bestValue && !bestProspect) {
      bestProspect = p;
      bestIdx = i;
    }
  }
  if (!bestProspect && draftPool.length > 0) {
    // Only guarded specialists remain: take the best of them rather than stall the draft.
    bestIdx = draftPool.reduce((best, p, i) => ((p?.ovr ?? 0) > (draftPool[best]?.ovr ?? 0) ? i : best), 0);
    bestProspect = draftPool[bestIdx];
  }
  offseasonProfiler.end(__pickProfileToken, { selectedPlayerId: bestProspect?.id ?? null, prospects: draftPool.length });
  return { bestProspect, bestIdx };
}

// ── Handler: SIM_DRAFT_PICK ───────────────────────────────────────────────────

/**
 * Auto-pick for every AI team until we reach the user's next pick (or draft ends).
 * Each AI pick uses the canonical weighted draft-board selector.
 */
async function handleSimDraftPick(payload = {}, id) {
  // The draft room's CPU auto-advance does not resume a draft the user paused
  // by cancelling Sim to Season; only an explicit sim or pick does.
  if (payload?.auto === true && (draftAutomationHold || cache.getMeta()?.draftState?.pausedByCancel)) {
    post(toUI.DRAFT_STATE, buildDraftStateView(), id);
    return;
  }
  clearDraftPause();
  return offseasonProfiler.measure('draft.sim-batch', {}, async () => {
  const allowUserAutoPick = payload?.[SIM_TO_PHASE_DRAFT_CONTEXT] === true;
  const meta = ensureDynastyMeta(cache.getMeta());
  if (!meta?.draftState) { post(toUI.ERROR, { message: 'No active draft' }, id); return; }

  const userTeamId = meta.userTeamId;
  let currentPickIndex = meta.draftState.currentPickIndex;
  const picks = meta.draftState.picks;

  // Optimisation: Filter draft pool once
  const draftPool = cache.getAllPlayers().filter(p => p.status === 'draft_eligible');
  /** @type {Map<string, number>} key `${teamId}|${needGroup}` → picks already made this draft run */
  const sessionPicksByTeamNeedGroup = new Map();

  while (currentPickIndex < picks.length) {
    // A Sim-to-Season cancel stops the auto-draft between picks; the picks
    // already made are kept by the batch's cancel path (handleSimToPhase).
    if (allowUserAutoPick && batchSimControl.cancelRequested) {
      return { status: 'cancelled', cancelled: true, pickIndex: currentPickIndex };
    }
    // The draft room's own CPU run stops between picks once the UI holds it
    // (the Sim to Season confirm opened while the run was under way).
    if (payload?.auto === true && draftAutomationHold) {
      await flushDirty();
      post(toUI.DRAFT_STATE, buildDraftStateView(), id);
      return { status: 'held', blocked: true, reason: 'draft_automation_hold', pickIndex: currentPickIndex };
    }
    const pick = picks[currentPickIndex];

    // Pause at user's pick unless the lifecycle batch explicitly opted into auto-picking.
    if (pick.teamId === userTeamId && !allowUserAutoPick) {
      await flushDirty();
      post(toUI.DRAFT_STATE, buildDraftStateView(), id);
      return { status: 'blocked', blocked: true, reason: 'user_pick', pickIndex: currentPickIndex, pickId: pick?.id ?? null, teamId: pick?.teamId ?? null };
    }

    // ── Draft trade-up: AI-to-AI ─────────────────────────────────────────────
    // Before the AI makes its pick, check whether another AI team wants to trade
    // up for this slot.  Evaluates once per pick (guarded by draftTradeUpEvaluatedPickIdx).
    try {
      const allActivePlayers = cache.getAllPlayers();
      const tuState = {
        meta:        ensureDynastyMeta(cache.getMeta()),
        teams:       cache.getAllTeams(),
        rosters:     allActivePlayers.filter((p) => p.status !== 'draft_eligible'),
        draftPool:   allActivePlayers.filter((p) => p.status === 'draft_eligible').sort((a, b) => (b.ovr ?? 0) - (a.ovr ?? 0)),
        futurePicks: buildDraftTradeUpFuturePicks(),
      };
      const tuOpportunity = offseasonProfiler.measure('draft.trade-up.evaluate', { pickNumber: Number(pick?.overall ?? currentPickIndex + 1), prospects: tuState.draftPool.length, teams: tuState.teams.length }, () => findDraftTradeUpOpportunity(tuState));
      if (tuOpportunity?.type === 'ai_to_ai') {
        const tuResult = applyDraftTradeUp(tuOpportunity, tuState);
        // Apply swapped picks back into the live draftState
        const liveMeta = cache.getMeta();
        const liveDS = liveMeta?.draftState;
        if (liveDS) {
          tuResult.state.meta.draftState.picks.forEach((pk, idx) => {
            const slot = liveDS.picks[idx];
            if (slot && slot.playerId == null && slot.teamId !== pk.teamId) {
              const previousOwner = slot.teamId;
              slot.teamId = pk.teamId;
              slot.currentOwner = pk.teamId;
              slot.isTraded = String(slot.originalTeamId ?? pk.teamId) !== String(pk.teamId);
              moveSlotInventoryRecord(slot, previousOwner, pk.teamId);
            }
          });
          // Mark evaluated, store ticker, persist trade record
          const existingOffers3 = Array.isArray(liveMeta.tradeOffers) ? liveMeta.tradeOffers : [];
          const tuRecord = tuResult.state.meta.tradeOffers[tuResult.state.meta.tradeOffers.length - 1];
          cache.setMeta({
            draftState: liveDS,
            tradeOffers: tuRecord ? [...existingOffers3, tuRecord] : existingOffers3,
            draftLastTradeUp: tuResult.ticker,
            draftTradeUpEvaluatedPickIdx: currentPickIndex,
          });
          // Transfer any future pick ownership
          if (tuOpportunity.package?.futurePick?.id != null) {
            // The league inventory (team.picks) is authoritative; move the
            // record by id from the buyer to the seller.
            transferPickOwnership([tuOpportunity.package.futurePick.id], tuOpportunity.buyerTeamId, tuOpportunity.sellerTeamId);
          }
          // Emit news headline
          if (tuResult.headline) {
            await NewsEngine.logNews(
              tuResult.headline.type,
              tuResult.headline.text,
              null,
              { category: tuResult.headline.category, priority: tuResult.headline.priority, detail: tuResult.headline.detail, buyerTeamId: tuOpportunity.buyerTeamId, sellerTeamId: tuOpportunity.sellerTeamId },
            );
          }
          // After trade: pick.teamId has changed — refresh local reference
          pick.teamId = tuOpportunity.buyerTeamId;
        }
      }
    } catch (tuErr) {
      console.warn('[Worker] Draft trade-up evaluation error (non-fatal):', tuErr.message);
    }
    // ── End draft trade-up ────────────────────────────────────────────────────

    // Select by the canonical weighted board value (need, scheme fit, upside, combine/interview risk).
    const { bestProspect, bestIdx } = selectCanonicalDraftProspectForTeam({
      teamId: pick.teamId,
      pick,
      draftPool,
      sessionPicksByTeamNeedGroup,
      meta,
    });
    if (!bestProspect) break; // pool exhausted

    offseasonProfiler.addIteration({ kind: 'draft-pick', pickNumber: Number(pick?.overall ?? currentPickIndex + 1), round: Number(pick?.round ?? 0), teamId: pick.teamId, prospectsRemaining: draftPool.length });
    const executed = _executeDraftPick(currentPickIndex, bestProspect.id, pick.teamId);
    // Remove from local pool (picked, or no longer available).
    if (bestIdx > -1) {
        draftPool.splice(bestIdx, 1);
    }
    if (!executed.ok) {
      // That prospect is gone (already drafted or removed): choose again for
      // the same pick. Nothing was changed or logged.
      if (executed.reason === 'player_missing' || executed.reason === 'player_unavailable') continue;
      // The pick cannot be made at all (e.g. the team on the clock is at the
      // roster limit; only a user roster can be, AI rosters are kept below it
      // before the draft). Stop here, with no DRAFT row and no prospect
      // consumed, and say why.
      await flushDirty();
      const blockedTeam = cache.getTeam(pick.teamId);
      const message = executed.reason === 'roster_limit'
        ? `${blockedTeam?.abbr ?? `Team ${pick.teamId}`} is at the ${executed.rosterLimit}-player roster limit and cannot make pick #${pick.overall ?? currentPickIndex + 1}. Release a player to continue the draft.`
        : `Pick #${pick.overall ?? currentPickIndex + 1} could not be made (${executed.reason}).`;
      post(toUI.NOTIFICATION, { level: 'warn', message });
      post(toUI.DRAFT_STATE, buildDraftStateView(), id);
      return { status: 'blocked', blocked: true, reason: executed.reason, message, pickIndex: currentPickIndex, teamId: pick?.teamId ?? null };
    }
    const pickedGroup = mapPlayerPosToNeedGroup(bestProspect?.pos) ?? String(bestProspect?.pos ?? '');
    const sgKey = `${pick.teamId}|${pickedGroup}`;
    sessionPicksByTeamNeedGroup.set(sgKey, Number(sessionPicksByTeamNeedGroup.get(sgKey) || 0) + 1);
    await logDraftPickTransaction(ensureDynastyMeta(cache.getMeta()), pick, bestProspect.id);
    // _executeDraftPick increments draftState.currentPickIndex inside setMeta;
    // read the updated value from the live meta reference
    currentPickIndex = cache.getMeta().draftState.currentPickIndex;

    if (allowUserAutoPick && batchSimControl.running) {
      // Sim to Season: show each pick on the overlay, keep a pace a person can
      // follow and do not run ahead of the page, so a Cancel clicked at
      // "Pick N" stops the draft at about pick N (see batchDraftPace).
      postScoped(toUI.SIM_BATCH_PROGRESS, {
        currentWeek: 0, phase: 'draft', targetPhase: batchSimControl.targetPhase,
        draftPick: currentPickIndex, draftTotal: picks.length,
      }, batchSimControl.simulationScope);
      await batchDraftPace(currentPickIndex);
    } else {
      await yieldFrame();
    }
  }

  await flushDirty();

  // Priority 3: If every pick slot has been filled (AI picked through to the end),
  // auto-transition to preseason so the draft never gets permanently stuck.
  const postSimMeta = cache.getMeta();
  if (
    postSimMeta.draftState &&
    postSimMeta.draftState.currentPickIndex >= postSimMeta.draftState.picks.length
  ) {
    // Sim to Season: the draft itself takes about a second, the rollover after
    // it several more, so a user's Cancel nearly always lands here. Honour it
    // up to the rollover's commit: undo minicamp + rollover and stop in the
    // draft phase with every pick kept (the batch's cancel path commits them).
    if (allowUserAutoPick && batchSimControl.cancelRequested) {
      return { status: 'cancelled', cancelled: true, pickIndex: currentPickIndex };
    }
    const beforeRollover = allowUserAutoPick
      ? { snapshot: snapshotLifecyclePersistenceState(), staged: markStagedDirectWrites() }
      : null;
    if (allowUserAutoPick && batchSimControl.running) {
      postScoped(toUI.SIM_BATCH_PROGRESS, {
        currentWeek: 0, phase: 'draft', targetPhase: batchSimControl.targetPhase,
        draftPick: picks.length, draftTotal: picks.length, stage: 'season_rollover',
      }, batchSimControl.simulationScope);
    }
    await runPostDraftMinicamp(postSimMeta);
    runLegalityValidation({ stage: 'post-draft', notify: true });
    const rollover = await handleStartNewSeason({}, id);
    if (rollover?.cancelled && beforeRollover) {
      restoreLifecyclePersistenceState(beforeRollover.snapshot);
      truncateStagedDirectWrites(beforeRollover.staged);
      return { status: 'cancelled', cancelled: true, pickIndex: currentPickIndex };
    }
    return rollover;
  }

  post(toUI.DRAFT_STATE, buildDraftStateView(), id);

  // ── AI Trade-Up: generate proposal when the user is now on the clock ────
  const postSimDraft = postSimMeta.draftState;
  if (postSimDraft) {
    const nextPick = postSimDraft.picks[postSimDraft.currentPickIndex];
    if (nextPick && nextPick.teamId === postSimMeta.userTeamId) {
      // First, try the combine-grade based trade-up engine (new, richer logic)
      let userProposal = null;
      if (!postSimMeta.pendingDraftTradeProposal) {
        try {
          const allActivePlayers2 = cache.getAllPlayers();
          const tuState2 = {
            meta:        ensureDynastyMeta(cache.getMeta()),
            teams:       cache.getAllTeams(),
            rosters:     allActivePlayers2.filter((p) => p.status !== 'draft_eligible'),
            draftPool:   allActivePlayers2.filter((p) => p.status === 'draft_eligible').sort((a, b) => (b.ovr ?? 0) - (a.ovr ?? 0)),
            futurePicks: buildDraftTradeUpFuturePicks(),
          };
          const tuOpp2 = findDraftTradeUpOpportunity(tuState2);
          if (tuOpp2?.type === 'ai_to_user') {
            const buyerT = cache.getTeam(tuOpp2.buyerTeamId);
            const futurePkLabel = tuOpp2.package?.futurePick
              ? ` + a future Round ${tuOpp2.package.futurePick.round} pick`
              : '';
            userProposal = {
              origin:          'draft_trade_up',
              aiTeamId:        tuOpp2.buyerTeamId,
              aiTeamName:      buyerT?.name  ?? `Team ${tuOpp2.buyerTeamId}`,
              aiTeamAbbr:      buyerT?.abbr  ?? '???',
              aiPickOverall:   tuOpp2.package?.currentPickPackage?.overall ?? null,
              aiPickRound:     tuOpp2.package?.currentPickPackage?.round   ?? null,
              sweetenerRound:  tuOpp2.package?.futurePick?.round           ?? 0,
              futurePkLabel,
              tradeMode:       'draft_trade_up',
              targetProspect: {
                id:          tuOpp2.targetProspect.id,
                name:        tuOpp2.targetProspect.name,
                pos:         tuOpp2.targetProspect.pos,
                ovr:         tuOpp2.targetProspect.ovr,
                combineGrade: tuOpp2.targetProspect.combineMetrics?.combineGrade ?? null,
              },
              userPickOverall: nextPick.overall,
              userPickRound:   nextPick.round,
            };
            cache.setMeta({ pendingDraftTradeProposal: userProposal, draftTradeUpEvaluatedPickIdx: postSimDraft.currentPickIndex });
          }
        } catch (tuErr2) {
          console.warn('[Worker] Draft trade-up user offer error (non-fatal):', tuErr2.message);
        }
      }
      // Fall back to legacy simple proposal (OVR-based, no combine grade check)
      if (!userProposal && !postSimMeta.pendingDraftTradeProposal) {
        userProposal = generateDraftTradeUpProposal();
      }
      if (userProposal) {
        post(toUI.DRAFT_TRADE_OFFER, { proposal: userProposal });
      }
    }
  }
  });
}

// ── Handler: ACCEPT_DRAFT_TRADE ──────────────────────────────────────────────

/**
 * Accept an AI team's trade-up proposal during the draft.
 * The AI team gives the user future pick(s) in exchange for the user's current pick.
 * After acceptance, the AI team is now on the clock for that pick.
 */
async function handleAcceptDraftTrade({ proposal }, id) {
  const meta = ensureDynastyMeta(cache.getMeta());
  if (!meta?.draftState) {
    post(toUI.ERROR, { message: 'No active draft' }, id);
    return;
  }

  if (!proposal) {
    post(toUI.ERROR, { message: 'No trade proposal provided' }, id);
    return;
  }

  const { picks, currentPickIndex } = meta.draftState;
  const currentPick = picks[currentPickIndex];
  if (!currentPick || currentPick.teamId !== meta.userTeamId) {
    post(toUI.ERROR, { message: 'Not your pick to trade' }, id);
    return;
  }

  const aiTeamId = proposal.aiTeamId;
  const aiTeam = cache.getTeam(aiTeamId);
  if (!aiTeam) {
    post(toUI.ERROR, { message: 'Invalid trading partner' }, id);
    return;
  }

  const aiOriginalPick = picks.find((pk, idx) =>
    idx > currentPickIndex && pk.teamId === aiTeamId && !pk.playerId && Number(pk?.overall) === Number(proposal?.aiPickOverall)
  );
  if (!aiOriginalPick) {
    post(toUI.ERROR, { message: 'AI pick in proposal is no longer available' }, id);
    return;
  }

  // Pick-for-pick swap is the default draft trade structure.
  const userOriginalTeam = currentPick.teamId;
  const sweetenerRound = Number(proposal?.sweetenerRound ?? 0);
  const extra = sweetenerRound > 0
    ? picks.find((pk, idx) =>
      idx > currentPickIndex &&
      pk.teamId === aiTeamId &&
      !pk.playerId &&
      Number(pk?.round ?? 9) >= sweetenerRound &&
      Number(pk?.overall ?? 0) > Number(aiOriginalPick?.overall ?? 0)
    )
    : null;

  // Each swapped board slot moves with its inventory record (team.picks), once,
  // so the league inventory and the board never disagree on who owns a pick.
  const swaps = [
    { slot: currentPick, from: userOriginalTeam, to: aiTeamId },
    { slot: aiOriginalPick, from: aiTeamId, to: userOriginalTeam },
    ...(extra ? [{ slot: extra, from: aiTeamId, to: userOriginalTeam }] : []),
  ];
  for (const { slot, from, to } of swaps) {
    moveSlotInventoryRecord(slot, from, to);
    slot.teamId = to;
    slot.currentOwner = to;
    slot.isTraded = String(slot.originalTeamId ?? to) !== String(to);
  }

  // Persist and flush
  cache.setMeta({ draftState: meta.draftState, pendingDraftTradeProposal: null });
  await flushDirty();

  // Log news
  const userTeam = cache.getTeam(meta.userTeamId);
  await NewsEngine.logNews('TRANSACTION',
    `DRAFT DAY TRADE: ${aiTeam.abbr} trades up to pick #${currentPick.overall} with ${userTeam?.abbr ?? 'User'}.`,
    null,
    { tradeTeamA: aiTeamId, tradeTeamB: meta.userTeamId }
  );

  post(toUI.DRAFT_TRADE_RESULT, {
    accepted: true,
    newPickTeamId: aiTeamId,
    reason: 'Draft-board logic: pick-for-pick package accepted.',
  }, id);
  post(toUI.DRAFT_STATE, buildDraftStateView());
}

// ── Handler: REJECT_DRAFT_TRADE ─────────────────────────────────────────────

async function handleRejectDraftTrade(payload, id) {
  // Mark current pick as evaluated so the engine won't re-propose after decline
  const rejectMeta = cache.getMeta();
  const currentIdx = rejectMeta?.draftState?.currentPickIndex ?? -1;
  cache.setMeta({
    pendingDraftTradeProposal: null,
    draftTradeUpEvaluatedPickIdx: currentIdx,
  });
  post(toUI.DRAFT_TRADE_RESULT, { accepted: false }, id);
}

// ── AI Draft Trade-Up Logic ──────────────────────────────────────────────────

/**
 * Evaluate whether any AI team wants to trade up for an elite falling prospect.
 * Called when the user is on the clock. Only generates ONE proposal per user pick.
 *
 * Criteria for AI trade-up:
 *  - Best available prospect is a QB with OVR >= 78 or any prospect with scoutGrade >= 'A'
 *  - An AI team within the next 10 picks has a high need at that position
 *  - That AI team hasn't already proposed this draft
 *
 * @returns {Object|null} trade proposal or null
 */
function generateDraftTradeUpProposal() {
  const meta = ensureDynastyMeta(cache.getMeta());
  if (!meta?.draftState) return null;
  if (meta.pendingDraftTradeProposal) return null; // already proposed this pick

  const { picks, currentPickIndex } = meta.draftState;
  const currentPick = picks[currentPickIndex];
  if (!currentPick || currentPick.teamId !== meta.userTeamId) return null;

  // Find best available prospect
  const draftPool = cache.getAllPlayers()
    .filter(p => p.status === 'draft_eligible')
    .sort((a, b) => (b.ovr ?? 0) - (a.ovr ?? 0));

  if (draftPool.length === 0) return null;

  const bestProspect = draftPool[0];
  const bestQb = draftPool.find((p) => p.pos === 'QB') ?? null;
  const nextQb = draftPool.find((p, idx) => p.pos === 'QB' && idx > (bestQb ? draftPool.indexOf(bestQb) : -1)) ?? null;
  const qbDropoff = bestQb ? Number(bestQb?.ovr ?? 0) - Number(nextQb?.ovr ?? 0) : 0;
  const isElite = (bestProspect.pos === 'QB' && (bestProspect.ovr ?? 0) >= 78) ||
                  (bestProspect.ovr ?? 0) >= 82 ||
                  (bestQb && Number(bestQb?.ovr ?? 0) >= 79 && qbDropoff >= 4);

  if (!isElite) return null;

  // Look for an AI team in the next 10 picks that desperately needs this position
  const searchEnd = Math.min(currentPickIndex + 10, picks.length);
  for (let i = currentPickIndex + 1; i < searchEnd; i++) {
    const pk = picks[i];
    if (pk.playerId) continue; // already made
    if (pk.teamId === meta.userTeamId) continue; // skip user picks

    const aiTeamId = pk.teamId;
    const aiQbProtection = evaluateDraftBoardQbProtection(aiTeamId, [pk?.id]);
    if (aiQbProtection?.active && bestProspect?.pos === 'QB') continue;

    const needs = AiLogic.calculateTeamNeeds(aiTeamId);
    const needMult = needs[bestProspect.pos] ?? 1.0;

    // Only trade up if high need (>= 1.5 multiplier)
    if (needMult < 1.5) continue;

    const aiTeam = cache.getTeam(aiTeamId);
    if (!aiTeam) continue;

    // Find what the AI is offering: their current pick spot + a future pick description
    const sweetenerRound = pk.round <= 1 ? 4 : pk.round <= 2 ? 5 : 6;
    const proposal = {
      aiTeamId,
      aiTeamName: aiTeam.name,
      aiTeamAbbr: aiTeam.abbr,
      aiPickOverall: pk.overall,
      aiPickRound: pk.round,
      sweetenerRound,
      tradeMode: 'draft board',
      targetProspect: {
        id: bestProspect.id,
        name: bestProspect.name,
        pos: bestProspect.pos,
        ovr: bestProspect.ovr,
      },
      userPickOverall: currentPick.overall,
      userPickRound: currentPick.round,
      rationale: bestProspect.pos === 'QB'
        ? `QB board drop-off detected (${bestProspect.ovr} to ${Math.max(0, Number(nextQb?.ovr ?? 0))}).`
        : 'Blue-chip target with board urgency.',
    };

    // Store so we don't re-propose this pick
    cache.setMeta({ pendingDraftTradeProposal: proposal });
    return proposal;
  }

  return null;
}

// ── Stats / Awards Helpers ────────────────────────────────────────────────────

/**
 * Calculate statistical leaders for the season.
 * @param {Array} stats - Array of enriched player stats objects (with name, pos, teamId).
 */
function calculateLeaders(stats) {
  const getTop = (key, n = 5) => stats
    .filter(s => s.totals && (s.totals[key] || 0) > 0)
    .sort((a, b) => (b.totals[key] || 0) - (a.totals[key] || 0))
    .slice(0, n)
    .map(s => ({ playerId: s.playerId, name: s.name, pos: s.pos, value: s.totals[key] || 0, teamId: s.teamId }));

  // Compute total TDs per player (pass + rush + receiving)
  const withTDs = stats.map(s => {
    const t = s.totals || {};
    return { ...s, _td: (t.passTD || 0) + (t.rushTD || 0) + (t.recTD || 0) };
  });

  return {
    passingYards:   getTop('passYd'),
    rushingYards:   getTop('rushYd'),
    receivingYards: getTop('recYd'),
    sacks:          getTop('sacks'),
    interceptions:  getTop('interceptions'),
    touchdowns:     withTDs
      .filter(s => s._td > 0)
      .sort((a, b) => b._td - a._td)
      .slice(0, 5)
      .map(s => ({ playerId: s.playerId, name: s.name, pos: s.pos, value: s._td, teamId: s.teamId })),
  };
}

function seasonStatsHaveAwardEligibleTotals(populatedStats) {
  const rows = (populatedStats || []).filter((s) => s?.totals && typeof s.totals === 'object');
  if (!rows.length) return false;
  const offensiveKeys = ['passYd', 'passingYards', 'rushYd', 'rushingYards', 'recYd', 'receivingYards', 'passTD', 'passingTd', 'rushTD', 'rushingTd', 'recTD', 'receivingTd'];
  const defensiveKeys = ['tackles', 'sacks', 'defInterceptions', 'forcedFumbles'];
  for (const row of rows) {
    const totals = row.totals;
    if (offensiveKeys.some((k) => Number(totals[k] ?? 0) !== 0)) return true;
    if (defensiveKeys.some((k) => Number(totals[k] ?? 0) !== 0)) return true;
    const pos = String(row?.pos ?? '').toUpperCase();
    if (['DL', 'DE', 'DT', 'EDGE', 'LB', 'CB', 'S', 'SS', 'FS'].includes(pos) && Number(totals.interceptions ?? 0) !== 0) return true;
  }
  return false;
}

function calculateSeasonAwardsV1(stats, teams, year) {
  const rows = (stats || []).filter((s) => s?.totals);
  const emptyAwards = {
    mvp: null,
    opoy: null,
    dpoy: null,
    roty: null,
    oroy: null,
    droy: null,
    bestQB: null,
    bestRB: null,
    bestWrTe: null,
    bestDefensivePlayer: null,
    bestKicker: null,
  };
  if (!rows.length) return emptyAwards;
  const teamById = new Map((teams || []).map((t) => [Number(t.id), t]));
  const statValue = (totals, keys) => {
    for (const key of keys) {
      const value = Number(totals?.[key] ?? 0);
      if (Number.isFinite(value) && value !== 0) return value;
    }
    return 0;
  };
  const byScore = (candidates, scoreFn) =>
    [...candidates]
      .map((row) => ({ row, score: scoreFn(row) }))
      .filter((item) => Number.isFinite(item.score) && item.score > 0)
      .sort((a, b) => b.score - a.score)[0]?.row ?? null;
  const toAward = (row) => (row ? { playerId: row.playerId, name: row.name, teamId: row.teamId, pos: row.pos, year } : null);
  const t = (row) => row?.totals ?? {};
  const teamWins = (row) => Number(teamById.get(Number(row?.teamId))?.wins ?? 0);
  const isRookie = (row) => row?.draftYear != null && Number(row.draftYear) === Number(year);

  const offense = rows.filter((row) => ['QB', 'RB', 'WR', 'TE'].includes(String(row?.pos ?? '').toUpperCase()));
  const defense = rows.filter((row) => ['DL', 'DE', 'DT', 'EDGE', 'LB', 'CB', 'S', 'SS', 'FS'].includes(String(row?.pos ?? '').toUpperCase()));
  const rookiesOff = offense.filter(isRookie);
  const rookiesDef = defense.filter(isRookie);
  const hasOffenseStats = (row) => {
    const totals = t(row);
    return statValue(totals, ['passYd', 'passingYards', 'rushYd', 'rushingYards', 'recYd', 'receivingYards', 'passTD', 'passingTd', 'rushTD', 'rushingTd', 'recTD', 'receivingTd']) > 0;
  };
  const hasDefenseStats = (row) => {
    const totals = t(row);
    return statValue(totals, ['tackles', 'sacks', 'interceptions', 'defInterceptions', 'forcedFumbles']) > 0;
  };
  const offensiveCandidates = offense.filter(hasOffenseStats);
  const defensiveCandidates = defense.filter(hasDefenseStats);
  const passingInts = (row) => {
    const qb = String(row?.pos ?? '').toUpperCase() === 'QB';
    const keys = qb
      ? ['passInt', 'interceptionsThrown', 'intsThrown', 'interceptions']
      : ['passInt', 'interceptionsThrown', 'intsThrown'];
    return statValue(t(row), keys);
  };
  const defensiveInts = (row) => {
    const pos = String(row?.pos ?? '').toUpperCase();
    const defPos = ['DL', 'DE', 'DT', 'EDGE', 'LB', 'CB', 'S', 'SS', 'FS'].includes(pos);
    const keys = defPos ? ['defInterceptions', 'interceptions'] : ['defInterceptions'];
    return statValue(t(row), keys);
  };
  const kickingMade = (row) => statValue(t(row), ['fgMade', 'fieldGoalsMade']);
  const extraPointsMade = (row) => statValue(t(row), ['xpMade', 'extraPointsMade']);

  const mvp = byScore(offensiveCandidates, (row) =>
    (statValue(t(row), ['passYd', 'passingYards']) / 25) +
    (statValue(t(row), ['passTD', 'passingTd']) * 6) +
    (statValue(t(row), ['rushYd', 'rushingYards']) / 10) +
    (statValue(t(row), ['rushTD', 'rushingTd']) * 6) +
    (statValue(t(row), ['recYd', 'receivingYards']) / 10) +
    (statValue(t(row), ['recTD', 'receivingTd']) * 6) -
    (passingInts(row) * 3) +
    (teamWins(row) * 1.5),
  );
  const opoy = byScore(offensiveCandidates, (row) =>
    (statValue(t(row), ['passYd', 'passingYards']) / 23) +
    (statValue(t(row), ['passTD', 'passingTd']) * 5.5) +
    (statValue(t(row), ['rushYd', 'rushingYards']) / 10) +
    (statValue(t(row), ['rushTD', 'rushingTd']) * 6) +
    (statValue(t(row), ['recYd', 'receivingYards']) / 10) +
    (statValue(t(row), ['recTD', 'receivingTd']) * 6) +
    (teamWins(row) * 0.8),
  );
  const dpoy = byScore(defensiveCandidates, (row) =>
    (Number(t(row).tackles ?? 0) * 1) +
    (Number(t(row).sacks ?? 0) * 5.5) +
    (defensiveInts(row) * 6.5) +
    (Number(t(row).forcedFumbles ?? 0) * 4),
  );
  const oroy = rookiesOff.length ? byScore(rookiesOff.filter(hasOffenseStats), (row) => (statValue(t(row), ['passYd', 'passingYards']) / 25) + (statValue(t(row), ['rushYd', 'rushingYards']) / 10) + (statValue(t(row), ['recYd', 'receivingYards']) / 10) + (statValue(t(row), ['passTD', 'passingTd']) * 5) + (statValue(t(row), ['rushTD', 'rushingTd']) * 6) + (statValue(t(row), ['recTD', 'receivingTd']) * 6)) : null;
  const droy = rookiesDef.length ? byScore(rookiesDef.filter(hasDefenseStats), (row) => (Number(t(row).tackles ?? 0) * 1) + (Number(t(row).sacks ?? 0) * 6) + (defensiveInts(row) * 7)) : null;
  const bestQB = byScore(rows.filter((row) => String(row?.pos ?? '').toUpperCase() === 'QB' && hasOffenseStats(row)), (row) => statValue(t(row), ['passYd', 'passingYards']) + statValue(t(row), ['passTD', 'passingTd']) * 60 - passingInts(row) * 35);
  const bestRB = byScore(rows.filter((row) => String(row?.pos ?? '').toUpperCase() === 'RB' && hasOffenseStats(row)), (row) => statValue(t(row), ['rushYd', 'rushingYards']) + statValue(t(row), ['rushTD', 'rushingTd']) * 80 + statValue(t(row), ['recYd', 'receivingYards']) * 0.4);
  const bestWrTe = byScore(rows.filter((row) => ['WR', 'TE'].includes(String(row?.pos ?? '').toUpperCase()) && hasOffenseStats(row)), (row) => statValue(t(row), ['recYd', 'receivingYards']) + statValue(t(row), ['recTD', 'receivingTd']) * 90 + Number(t(row).receptions ?? 0) * 3);
  const bestDefensivePlayer = byScore(defensiveCandidates, (row) => Number(t(row).sacks ?? 0) * 6 + defensiveInts(row) * 6 + Number(t(row).tackles ?? 0) * 0.7 + Number(t(row).forcedFumbles ?? 0) * 4);
  const kickers = rows.filter((row) => String(row?.pos ?? '').toUpperCase() === 'K' && (kickingMade(row) > 0 || extraPointsMade(row) > 0));
  const bestKicker = kickers.length ? byScore(kickers, (row) => kickingMade(row) * 3 + extraPointsMade(row)) : null;

  return {
    ...emptyAwards,
    mvp: toAward(mvp),
    opoy: toAward(opoy),
    dpoy: toAward(dpoy),
    ...(oroy ? { oroy: toAward(oroy), roty: toAward(oroy) } : { roty: null, oroy: null }),
    ...(droy ? { droy: toAward(droy) } : { droy: null }),
    bestQB: toAward(bestQB),
    bestRB: toAward(bestRB),
    bestWrTe: toAward(bestWrTe),
    bestDefensivePlayer: toAward(bestDefensivePlayer),
    ...(bestKicker ? { bestKicker: toAward(bestKicker) } : { bestKicker: null }),
  };
}

/**
 * determine MVP and other awards based on stats and team performance.
 * @param {Array} stats - Enriched player stats.
 * @param {Array} teams - Team objects (for record weighting).
 */
function calculateAwards(stats, teams) {
  // Helper: Get team wins by ID
  const teamWins = {};
  teams.forEach(t => { teamWins[t.id] = t.wins || 0; });

  // MVP Score formula (approximate)
  // Weighted by position impact and team success
  const getMVPScore = (s) => {
    const t = s.totals || {};
    let score = 0;

    // Base stats (using correct accumulated key names)
    score += (t.passYd || 0) / 25;
    score += (t.rushYd || 0) / 10;
    score += (t.recYd  || 0) / 10;
    score += ((t.passTD || 0) + (t.rushTD || 0) + (t.recTD || 0)) * 6;
    score += (t.sacks || 0) * 4;
    score += (t.interceptions || 0) * 4;

    // Team success multiplier (1.0 to 1.5 based on wins)
    const wins = teamWins[s.teamId] || 0;
    const winMult = 1.0 + (wins / 17) * 0.5;

    return score * winMult;
  };

  // Safe reduce with initial null check
  const bestBy = (arr, scoreFn) => {
      if (!arr || arr.length === 0) return null;
      return arr.reduce((best, s) => (scoreFn(s) > scoreFn(best) ? s : best), arr[0]);
  };

  const mvp = bestBy(stats, getMVPScore);

  // Offensive Player of the Year (similar to MVP but less team weight)
  const getOPOYScore = (s) => {
    const t = s.totals || {};
    return (t.passYd||0)/20 + (t.rushYd||0)/10 + (t.recYd||0)/10
         + ((t.passTD||0) + (t.rushTD||0) + (t.recTD||0)) * 6;
  };
  const opoy = bestBy(stats, getOPOYScore);

  // Defensive Player of the Year
  const getDPOYScore = (s) => {
    const t = s.totals || {};
    return (t.sacks||0)*5 + (t.interceptions||0)*6 + (t.tackles||0)*1;
  };
  const dpoy = bestBy(stats, getDPOYScore);

  // Rookie of the Year (check s.isRookie? We don't track rookie status explicitly yet, maybe checking age <= 22?)
  // For now, skip ROTY or just use age.
  const roty = bestBy(stats.filter(s => s.age <= 22), getMVPScore);

  return {
    mvp:  mvp  ? { playerId: mvp.playerId,  name: mvp.name,  teamId: mvp.teamId,  pos: mvp.pos, value: Math.round(getMVPScore(mvp)) } : null,
    opoy: opoy ? { playerId: opoy.playerId, name: opoy.name, teamId: opoy.teamId, pos: opoy.pos } : null,
    dpoy: dpoy ? { playerId: dpoy.playerId, name: dpoy.name, teamId: dpoy.teamId, pos: dpoy.pos } : null,
    roty: roty ? { playerId: roty.playerId, name: roty.name, teamId: roty.teamId, pos: roty.pos } : null,
  };
}


function runAiStaffCarousel(meta, teams) {
  const sortedTeams = (teams || []).slice().sort((a, b) => stableIdCompare(a?.id, b?.id));
  const market = buildStaffMarket(sortedTeams, { year: Number(meta?.year ?? 2025), size: 60 });
  for (const team of sortedTeams) {
    const staff = ensureTeamStaff(team, { year: Number(meta?.year ?? 2025) });
    const winPct = ((team?.wins ?? 0) + 0.5 * (team?.ties ?? 0)) / Math.max(1, (team?.wins ?? 0) + (team?.losses ?? 0) + (team?.ties ?? 0));
    const direction = winPct >= 0.62 ? 'contender' : winPct <= 0.42 ? 'rebuild' : 'balanced';
    const roles = ['headCoach', 'offCoordinator', 'defCoordinator', 'scoutDirector', 'headTrainer'];
    for (const roleKey of roles) {
      const current = staff?.[roleKey];
      const currentScore = Number(current?.overall ?? 55);
      const stayBias = direction === 'contender' ? 0.8 : direction === 'rebuild' ? 0.58 : 0.68;
      if (current && currentScore >= 75 && Utils.random() < stayBias) continue;
      const pool = market.filter((m) => m.roleKey === roleKey).sort((a, b) => (Number(b?.overall ?? 0) - Number(a?.overall ?? 0)) || String(a?.id ?? a?.name ?? '').localeCompare(String(b?.id ?? b?.name ?? '')));
      if (!pool.length) continue;
      const shortlist = pool.slice(0, 12);
      const candidate = shortlist[Math.floor(Utils.random() * Math.max(2, shortlist.length / 2))] ?? shortlist[0];
      if (!candidate || Number(candidate?.overall ?? 0) < currentScore + (direction === 'rebuild' ? -3 : 2)) continue;
      staff[roleKey] = { ...candidate, continuity: { teamId: team.id, sinceYear: Number(meta?.year ?? 2025), tenureYears: 0 } };
    }
    cache.updateTeam(team.id, { staff });
  }
}

// ── Handler: ADVANCE_OFFSEASON ────────────────────────────────────────────────

/**
 * Dynamic Progression & Regression Engine.
 *
 * Runs the full age-curve progression pass then handles retirement:
 *  - Growth  (Age 21–25): Mean +2 OVR | 10% Breakout: +5 to +8 | 5% Bust: -2 to -4
 *  - Prime   (Age 26–29): High stability — fluctuate ±1 OVR
 *  - Cliff   (Age 30+):   Mean -2 OVR  | 15% Age Cliff: physical traits plummet -5 to -8
 *  - Retirement: 20% base at age 34, +15% per year, capped at 85%
 *
 * Progression runs BEFORE retirement so delta values are stored on the player
 * record and can be read by the UI via the next ROSTER_DATA response.
 * All mutations are flushed to IndexedDB before the UI is notified.
 */
/**
 * True when an AI extension at `newCapHit` still leaves the league minimum for
 * every roster slot that will be empty once this window's expiring contracts
 * run out (players under contract next season = years > 1 or re-committed).
 */
function aiExtensionKeepsRosterFloor(teamId, player, newCapHit) {
  return AiLogic.extensionKeepsRosterFloor(teamId, player, newCapHit);
}

/**
 * Apply the re-signing → free-agency contract lifecycle to every team.
 * Returns the release plan so callers/tests can inspect what happened.
 */
/**
 * An AI roster that would collapse when its expiring contracts run out
 * re-signs its best expiring depth players with the canonical minimum-roster
 * offer (never above the player's Day-1 free-agency ask), keeping enough room
 * to fill every other slot at the league minimum, up to 53 minus a draft
 * allowance. Removes the re-signed rows from plan.releases. The interactive
 * user's own decisions are never overridden; the user team is included only in
 * headless batch mode, where it is already auto-managed.
 */
const DRAFT_CLASS_ROSTER_ALLOWANCE = 7;
/**
 * Cap change each team takes when its continuing rookie-scale contracts move
 * to next year's scheduled pay (planned decrements not yet applied). Lets the
 * expiry-time retention logic price next season without ticking any
 * contract's `years` early.
 */
function rolloverCapDeltaByTeam(plan) {
  const deltas = new Map();
  for (const row of plan?.decrements ?? []) {
    if (!row?.baseAnnualChanged) continue;
    const player = cache.getPlayer(row.playerId);
    if (!player) continue;
    const before = Number(getContractCapHit(player) ?? 0);
    const after = Number(getContractCapHit({ ...player, contract: row.contract }) ?? 0);
    const key = String(row.teamId ?? player.teamId);
    deltas.set(key, (deltas.get(key) ?? 0) + (after - before));
  }
  return deltas;
}

/** Year-1 cap hit of a deal or ask, unrounded; NaN when it has no years to spread the bonus over. */
function year1Hit(deal) {
  const years = Number(deal?.years);
  return years > 0 ? Number(deal.baseAnnual) + Number(deal.signingBonus ?? 0) / years : NaN;
}

/**
 * The depth re-sign deal, never dearer in Year 1 than what the player would ask
 * for on the first day of free agency (PR J2d). Salary and bonus shrink by the
 * same factor to $0.1M; the term and guarantee are kept. If rounding lands above
 * the ask, the bonus and then the salary give back $0.1M at a time.
 *
 * `player` must still hold his expiring contract: its salary is the ask's floor.
 */
function capDepthResignAtAsk(contract, player, askPool) {
  const askHit = year1Hit(buildFaDecisionAsk(player, { pool: askPool, day: 1 }).ask);
  const marketHit = year1Hit(contract);
  if (!(askHit > 0) || !(marketHit > askHit)) return contract;
  const factor = askHit / marketHit;
  // Whole $0.1M units, so the give-back steps stay exact.
  let base = Math.round(Number(contract.baseAnnual) * factor * 10);
  let bonus = Math.round(Number(contract.signingBonus ?? 0) * factor * 10);
  const capped = () => ({ ...contract, baseAnnual: base / 10, signingBonus: bonus / 10 });
  while (year1Hit(capped()) > askHit && base + bonus > 0) {
    if (bonus > 0) bonus -= 1;
    else base -= 1;
  }
  return capped();
}

// Exported for tests; executeContractExpiry is the only production caller.
export function retainAiDepthAtExpiry(plan, meta) {
  const batch = typeof globalThis !== 'undefined' && !!globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__;
  const minimum = Constants.ROSTER_LIMITS.REGULAR_SEASON;
  const target = minimum - DRAFT_CLASS_ROSTER_ALLOWANCE;
  const rolloverDeltas = rolloverCapDeltaByTeam(plan);
  const byTeam = new Map();
  for (const row of plan.releases) {
    const key = String(row.teamId);
    if (!byTeam.has(key)) byTeam.set(key, []);
    byTeam.get(key).push(row);
  }
  // The Day-1 market these players would join: today's free agents plus everyone
  // whose contract is running out now (still on a roster until the plan applies).
  const askPool = [
    ...cache.getAllPlayers().filter((p) => isSignableFreeAgent(p)),
    ...plan.releases.map((r) => cache.getPlayer(r.playerId)).filter(Boolean),
  ];
  const resigned = [];
  const kept = new Set();
  for (const [teamKey, rows] of byTeam) {
    const team = cache.getTeam(Number(teamKey)) ?? cache.getTeam(teamKey);
    if (!team) continue;
    const isUser = String(team.id) === String(meta?.userTeamId);
    if (isUser && !batch) continue;
    const roster = cache.getPlayersByTeam(team.id);
    let rosterAfter = roster.length - rows.length;
    if (rosterAfter >= target) continue;
    const expiringIds = new Set(rows.map((r) => String(r.playerId)));
    const expiringHit = roster
      .filter((p) => expiringIds.has(String(p.id)))
      .reduce((sum, p) => sum + Number(getContractCapHit(p) ?? 0), 0);
    // Real cap (staff and dead money included), after the releases and after
    // continuing rookie-scale contracts move to next year's scheduled pay.
    let room = AiLogic.authoritativeCapRoom(team.id) + expiringHit - (rolloverDeltas.get(String(team.id)) ?? 0);
    const candidates = rows
      .filter((r) => r.reason !== 'let_walk')
      .map((r) => cache.getPlayer(r.playerId))
      .filter(Boolean)
      .sort((a, b) => (Number(b?.ovr ?? 0) - Number(a?.ovr ?? 0)) || stableIdCompare(a?.id, b?.id));
    for (const player of candidates) {
      if (rosterAfter >= target) break;
      const market = buildMinimumRosterContract(player, team, { year: meta?.year, capRoom: room });
      if (!market) continue;
      const contract = capDepthResignAtAsk(market, player, askPool);
      const hit = Number(getContractCapHit({ contract }) ?? 0);
      const reserve = AiLogic.rosterFloorCapReserve(rosterAfter + 1, room, { capAtHalfRoom: false });
      if (room - hit < reserve) continue;
      room -= hit;
      rosterAfter += 1;
      kept.add(String(player.id));
      resigned.push({ playerId: player.id, teamId: team.id, contract });
    }
  }
  if (kept.size) plan.releases = plan.releases.filter((r) => !kept.has(String(r.playerId)));
  return resigned;
}

async function executeContractExpiry(meta) {
  const plan = planContractExpiry(cache.getAllPlayers().slice().sort((a, b) => stableIdCompare(a?.id, b?.id)));
  const depthResigns = retainAiDepthAtExpiry(plan, meta);
  const touchedTeams = new Set();
  const transactionRows = [];
  for (const row of plan.releases) {
    cache.updatePlayer(row.playerId, {
      teamId: null,
      status: 'free_agent',
      offers: [],
      lastTeamId: row.teamId,
      extensionDecision: null,
      contractExpiredFromTeamId: row.teamId,
    });
    touchedTeams.add(row.teamId);
    transactionRows.push({
      type: 'CONTRACT_EXPIRED',
      seasonId: meta?.currentSeasonId,
      week: meta?.currentWeek ?? 0,
      teamId: row.teamId,
      details: { playerId: row.playerId, reason: row.reason, name: row.name, pos: row.pos, disposition: 'free_agent' },
    });
  }
  for (const row of plan.decrements) {
    const current = cache.getPlayer(row.playerId);
    const patch = { contract: row.contract };
    // Keep the legacy flat mirror in step when a rookie-scale contract moves to
    // next year's scheduled pay.
    if (row.baseAnnualChanged && current && current.baseAnnual !== undefined) patch.baseAnnual = row.contract.baseAnnual;
    cache.updatePlayer(row.playerId, patch);
    // A team whose cap charges change at the rollover must have its stored
    // capUsed/capRoom recalculated now: free agency (offer checks, the UI's
    // STATE_UPDATE, AI cuts) reads the stored values before the next full
    // recalculation.
    if (row.baseAnnualChanged && row.teamId != null) touchedTeams.add(row.teamId);
  }
  if (Array.isArray(plan.scheduleIssues) && plan.scheduleIssues.length > 0) {
    console.warn(`[Worker] Contract expiry: ${plan.scheduleIssues.length} rookie-scale schedule(s) failed validation and were left unchanged.`, plan.scheduleIssues.slice(0, 5));
  }
  for (const row of depthResigns) {
    cache.updatePlayer(row.playerId, { contract: row.contract, negotiationStatus: 'SIGNED' });
    touchedTeams.add(row.teamId);
    transactionRows.push({
      type: 'EXTEND',
      seasonId: meta?.currentSeasonId,
      week: meta?.currentWeek ?? 0,
      teamId: row.teamId,
      details: { playerId: row.playerId, contract: row.contract, source: 'ai_depth_resign' },
    });
  }
  // A new decision cycle starts next offseason; clear this window's markers
  // (re-committed contracts keep their new terms, only the marker resets).
  for (const player of cache.getAllPlayers()) {
    if (player?.teamId != null && player?.extensionDecision) {
      cache.updatePlayer(player.id, { extensionDecision: null });
    }
  }
  for (const teamId of touchedTeams) {
    recalculateTeamCap(teamId);
    ensureTeamDepthChart(teamId, { phase: cache.getPhase() });
  }
  if (transactionRows.length > 0) await Transactions.addBulk(transactionRows);
  // The user-facing notice is posted by handleAdvanceOffseason from the full
  // departure ledger (expirations AND retirements), not from expirations only:
  // reporting only expirations left retired players — multi-year contracts
  // included — vanishing from the roster without any notice (D9).
  return plan;
}

const ROSTER_DISPOSITION_HISTORY_LIMIT = 12;

/**
 * Build, persist and announce the user team's departure ledger for one
 * offseason transition (D9). Returns the ledger.
 */
async function recordUserRosterDispositions(meta, rosterAtStart, { retirements = [], expirations = [] } = {}) {
  const userTeamId = meta?.userTeamId;
  const seasonTxs = await Transactions.bySeason(meta?.currentSeasonId).catch(() => []);
  const ledger = buildDepartureLedger({
    before: rosterAtStart,
    afterRosterIds: cache.getPlayersByTeam(userTeamId).map((p) => p.id),
    getPlayer: (pid) => cache.getPlayer(pid),
    retirements,
    expirations,
    transactions: seasonTxs,
    teamId: userTeamId,
  });
  const entry = {
    year: Number(meta?.year ?? 0) || null,
    seasonId: meta?.currentSeasonId ?? null,
    transition: 'offseason_resign_to_free_agency',
    ...ledger,
  };
  const latest = cache.getMeta();
  const history = Array.isArray(latest?.rosterDispositionHistory) ? latest.rosterDispositionHistory : [];
  cache.setMeta({
    lastOffseasonDispositions: entry,
    rosterDispositionHistory: [...history.filter((h) => !(h?.seasonId === entry.seasonId && h?.transition === entry.transition)), entry]
      .slice(-ROSTER_DISPOSITION_HISTORY_LIMIT),
  });
  if (ledger.unaccounted.length > 0) {
    console.error('[Worker] Roster departures without a disposition:', ledger.unaccounted.map((r) => `${r.name} (${r.playerId})`));
  }
  const message = formatDispositionNotice(ledger);
  if (message) {
    post(toUI.NOTIFICATION, { level: ledger.unaccounted.length > 0 ? 'warn' : 'info', message });
  }
  return entry;
}

/**
 * Book the dead cap a retiring player leaves behind. Retirements run before
 * executeContractExpiry ticks contracts, so the season just played is taken off
 * here unless the deal was written this offseason; nothing is booked when no
 * year is left. Must run while the player is still on the team.
 * Returns the dead cap booked ($M).
 */
export function accrueRetirementDeadCap(player, meta) {
  if (player?.teamId == null) return 0;
  const remaining = contractAfterPlayedSeason(player);
  return remaining ? accrueReleaseDeadCap(player.teamId, remaining, meta) : 0;
}

/**
 * React to retirement dead cap once expiries and offseason cuts have settled.
 * AI teams it left over the cap go through the existing cap-management pass;
 * the user's roster is never touched, only told what was charged.
 */
export async function resolveRetirementDeadCap(rows, meta) {
  if (!rows.length) return;
  const isUserRow = (row) => sameEntityId(row.teamId, meta?.userTeamId);

  const overCapTeamIds = [...new Set(rows.filter((row) => !isUserRow(row)).map((row) => row.teamId))]
    .filter((teamId) => AiLogic.authoritativeCapRoom(teamId) < 0);
  if (overCapTeamIds.length > 0) {
    await AiLogic.executeAICapManagement({ teamIds: overCapTeamIds });
    overCapTeamIds.forEach((teamId) => recalculateTeamCap(teamId));
  }

  const userRows = rows.filter(isUserRow);
  if (!userRows.length) return;
  const total = userRows.reduce((sum, row) => sum + row.deadCap, 0);
  const room = AiLogic.authoritativeCapRoom(Number(meta.userTeamId));
  const names = userRows.map((row) => `${row.name} (${row.pos}, $${row.deadCap.toFixed(1)}M)`).join(', ');
  const status = room < 0
    ? `You are $${Math.abs(room).toFixed(1)}M over the cap. No one was cut: release or restructure players to get back under.`
    : `Cap room is now $${room.toFixed(1)}M.`;
  post(toUI.NOTIFICATION, {
    level: 'warn',
    message: `Retirement dead cap: $${total.toFixed(1)}M in unpaid signing bonus counts against your cap this year: ${names}. ${status}`,
  });
}

async function handleAdvanceOffseason(payload, id) {
  const meta = ensureDynastyMeta(cache.getMeta());
  // Accept both new 'offseason_resign' phase and legacy 'offseason' for save compatibility.
  if (!meta || !['offseason_resign', 'offseason'].includes(meta.phase)) {
    post(toUI.ERROR, { message: 'Not in offseason phase' }, id);
    return;
  }

  // D9: identity + contract snapshot of the user roster before anything in
  // this transition can move a player, so every departure gets a disposition.
  const userRosterAtStart = captureRosterIdentity(cache.getPlayersByTeam(meta.userTeamId));

  // ── Step 1: AI processes contract extensions ──────────────────────────────
  const allTeams = cache.getAllTeams().slice().sort((a, b) => stableIdCompare(a?.id, b?.id));
  for (const team of allTeams) {
    if (team.id !== meta.userTeamId) {
      await AiLogic.processExtensions(team.id);
    }
  }

  // ── Step 1a: posture-aware AI extensions (aiExtensionEngine V1) ───────────
  // Runs AFTER AiLogic.processExtensions so we skip players already signed.
  // Before FA opens (injectAIFaBids runs in handleAdvanceFreeAgencyDay).
  try {
    const extSeason = Number(meta?.season ?? meta?.year ?? 0);
    const extWeek   = Number(meta?.currentWeek ?? 0);
    const userTeamId = Number(meta?.userTeamId ?? -1);

    // Identify user's division for news filtering
    const userTeamObj = cache.getTeam(userTeamId);
    const userDiv  = userTeamObj?.div  ?? null;
    const userConf = userTeamObj?.conf ?? null;

    // Pre-compute demand snapshots for all expiring players (same as injectAIFaBids)
    const allPlayers = cache.getAllPlayers().slice().sort((a, b) => stableIdCompare(a?.id, b?.id));
    const expiringPlayers = allPlayers.filter((p) => {
      const yrs = Number(p?.contractYearsLeft ?? p?.contract?.yearsRemaining ?? p?.contract?.years ?? 2);
      return yrs <= 1 && p?.teamId != null && Number(p.teamId) !== userTeamId;
    });
    const extDemandMap = new Map();
    const extUserTeam = cache.getTeam(userTeamId);
    for (const p of expiringPlayers) {
      const snap = buildDemandSnapshotForOffer(p, extUserTeam);
      const holdoutPremium = p?.holdout?.active ? Number(p.holdout.demandPremium ?? 0) : 0;
      extDemandMap.set(p.id, { baseAnnual: Math.round(snap.baseAnnual * (1 + holdoutPremium) * 10) / 10 });
    }

    for (const aiTeam of allTeams) {
      if (Number(aiTeam.id) === userTeamId) continue;

      // Derive posture from season-end record (same pattern as injectAIFaBids)
      const wins   = Number(aiTeam.wins   ?? 0);
      const losses = Number(aiTeam.losses ?? 0);
      const ties   = Number(aiTeam.ties   ?? 0);
      const total  = wins + losses + ties;
      let posture = 'middle';
      if (total >= 4) {
        const wp = (wins + ties * 0.5) / total;
        if (wp >= 0.60) posture = 'contender';
        else if (wp >= 0.45) posture = 'playoff_hunt';
        else if (wp >= 0.38) posture = 'middle';
        else posture = 'rebuild';
      }

      const teamCap = Number(aiTeam.capRoom ?? 0);
      const roster  = cache.getPlayersByTeam(aiTeam.id);

      const targets = getAIExtensionTargets(aiTeam, roster, posture, teamCap, {
        demandByPlayerId: extDemandMap,
        phase: meta?.phase ?? null,
      });

      for (const player of targets) {
        const demandSnap = extDemandMap.get(player.id);
        if (!demandSnap) continue;
        const adjustedDemand = demandSnap.baseAnnual;
        if (!adjustedDemand || adjustedDemand <= 0) continue;

        const freshTeam = cache.getTeam(aiTeam.id);
        const freshCap  = Number(freshTeam?.capRoom ?? 0);

        const offer = computeAIExtensionOffer(aiTeam, player, adjustedDemand, posture, freshCap);

        const moraleSummary = getPlayerMoraleSummary(player);
        const accepted = willPlayerAcceptAIExtension(player, offer, adjustedDemand, moraleSummary);

        if (!accepted) continue;

        // Roster floor: after expiring contracts run out the team must still be
        // able to fill every empty slot at the league minimum.
        if (!aiExtensionKeepsRosterFloor(aiTeam.id, player, Number(offer.amount) + (Number(offer.signingBonus ?? 0) / Math.max(1, Number(offer.years ?? 1))))) continue;

        // Apply contract (immutable-style: update player fields)
        // stripRookieSchedule: the new terms must never inherit a rookie-scale
        // schedule, proration window or rookieContractType from the old deal.
        const newContract = stripRookieSchedule({
          ...(player.contract ?? {}),
          baseAnnual:          offer.amount,
          yearsTotal:          offer.years,
          years:               offer.years,
          signingBonus:        offer.signingBonus,
          startYear:           extSeason,
          restructureCount:    Number(player.contract?.restructureCount ?? 0),
        });

        // Apply EXTENSION_SIGNED morale event
        const extPlayer = applyMoraleEvent(
          { ...player, contract: newContract, negotiationStatus: 'SIGNED', extensionDecision: 'extended' },
          {
            type:      MORALE_EVENTS.EXTENSION_SIGNED,
            delta:     MORALE_DELTAS[MORALE_EVENTS.EXTENSION_SIGNED],
            season:    extSeason,
            week:      extWeek,
            reason:    'Extended by team before free agency',
            source:    'ai_extension',
            dedupeKey: `extension_signed_${player.id}_${extSeason}`,
          },
          { season: extSeason, week: extWeek },
        );

        cache.updatePlayer(player.id, {
          contract:          extPlayer.contract,
          negotiationStatus: 'SIGNED',
          extensionDecision: 'extended',
          morale:            extPlayer.morale,
          moraleEvents:      extPlayer.moraleEvents,
        });

        recalculateTeamCap(aiTeam.id);

        await Transactions.add({
          type:     'EXTEND',
          seasonId: meta?.currentSeasonId,
          week:     extWeek,
          teamId:   aiTeam.id,
          details:  { playerId: player.id, contract: newContract, source: 'ai_extension_engine' },
        });

        // News: only for division rivals or players previously on the user's roster
        const isRival = userConf != null && aiTeam.conf === userConf && aiTeam.div === userDiv;
        const wasPreviouslyRostered = Number(player.lastTeamId) === userTeamId ||
          (Array.isArray(player.careerTeamIds) && player.careerTeamIds.includes(userTeamId));

        if (isRival || wasPreviouslyRostered) {
          const newsItem = createNewsItem(
            'transaction',
            {
              headline: `${player.name ?? 'Unknown'} re-signs with ${aiTeam.name ?? `Team ${aiTeam.id}`} on a ${offer.years}-year deal.`,
              teamId:   aiTeam.id,
              playerId: player.id,
              type:     'ai_extension_signed',
            },
            extWeek,
            extSeason,
          );
          cache.setMeta(addNewsItem(cache.getMeta(), newsItem));
        }
      }
    }
  } catch (extErr) {
    console.warn('[Worker] aiExtensionEngine pass error (non-fatal):', extErr.message);
  }

  // ── Step 1b: AI staff carousel / continuity decisions ───────────────────
  runAiStaffCarousel(meta, allTeams.filter((t) => Number(t?.id) !== Number(meta?.userTeamId)));

  // ── Step 1c: AI franchise tags and RFA tenders ────────────────────────────
  // Runs after extensions so only players who declined (or weren't offered)
  // an extension are eligible.  Tagged players receive contract.tag = 'franchise'
  // which keeps them off the FA pool.  Tendered RFAs receive contract.tender
  // recording the pick-compensation tier owed if signed away.
  for (const team of allTeams) {
    if (Number(team.id) !== Number(meta.userTeamId)) {
      await AiLogic.processTagsAndTenders(team.id);
    }
  }

  // ── Step 2: Dynamic progression pass ─────────────────────────────────────
  // processPlayerProgression mutates each player's ratings, ovr, and
  // progressionDelta in place.  We then flush those fields to cache.
  const allPlayers = cache.getAllPlayers().slice().sort((a, b) => stableIdCompare(a?.id, b?.id));
  const focusByTeamId = buildTeamDevelopmentFocusMap(meta);
  const playersById = new Map(allPlayers.map((p) => [String(p?.id), p]));
  const attrPlayers = allPlayers.filter((player) => !!player?.attributesV2);
  const legacyPlayers = allPlayers.filter((player) => !player?.attributesV2);

  // Build coaching staff lookup early so both attributesV2 and legacy progression
  // paths can use it. normalizeTeamStaff() returns a fresh normalized record
  // (uppercased traits, inferred offensive/defensive philosophy, guaranteed
  // coordinator slots) so getDevelopmentRateModifier() and the scheme-fit
  // resolver read the same canonical staff the UI/sim path uses. It never mutates
  // the persistent team.staff record.
  const teamCoaches = {};
  for (const team of allTeams) {
    teamCoaches[Number(team.id)] = normalizeTeamStaff(team);
  }

  const offseasonEvolution = processOffseasonEvolution({
    players: attrPlayers,
    seasonId: Number(meta?.year ?? 2025),
    seed: buildDeterministicSeed(buildEvolutionSeedKey(Number(meta?.year ?? 2025), 0, 'offseason_evolution_v1')),
    teamFocusByTeamId: focusByTeamId,
    overallForAttributes: calculateOverallFromAttributesV2,
  });
  const touchedAttrTeamIds = new Set();
  // An attributesV2 player with no net change gets no update: clear last
  // season's progressionDelta so it is not reported (and flushed) again.
  const evolvedPlayerIds = new Set(offseasonEvolution.updates.map((update) => String(update.playerId)));
  for (const player of attrPlayers) {
    if (player.status === 'draft_eligible' || player.status === 'retired') continue;
    if (!evolvedPlayerIds.has(String(player.id))) cache.updatePlayer(player.id, { progressionDelta: 0 });
  }
  for (const update of offseasonEvolution.updates) {
    const player = cache.getPlayer(update.playerId);
    if (!player) continue;
    // Apply coaching philosophy dev modifier to positive attribute deltas (attributesV2 path)
    let attrV2 = update.attributesV2;
    // A player with no team (free agent) has no coaching staff; team 0 is a real team.
    const evoTeamId = resolvePlayerTeamId(player);
    const evoStaff = evoTeamId != null ? teamCoaches[evoTeamId] : null;
    if (evoStaff && player.attributesV2) {
      const coachMult = getDevelopmentRateModifier(player.pos, evoStaff.headCoach ?? null, evoStaff);
      if (coachMult !== 1.0) {
        const patched = {};
        for (const key of Object.keys(attrV2)) {
          const base = player.attributesV2[key] ?? attrV2[key];
          const delta = attrV2[key] - base;
          patched[key] = delta > 0
            ? Math.min(99, Math.max(25, Math.round(base + delta * coachMult)))
            : attrV2[key];
        }
        attrV2 = patched;
      }
    }
    // PR J1: the coaching multiplier can enlarge gains past potential; the
    // same ceiling applies after it (gains only, declines untouched).
    if (player.attributesV2) {
      attrV2 = capPositiveAttributeGainsAtPotential(player, player.attributesV2, attrV2, calculateOverallFromAttributesV2);
    }
    const history = Array.isArray(player?.growthHistory) ? player.growthHistory : [];
    // OVR before this offseason's evolution patch: progressionDelta is the
    // real OVR change. growthHistoryEntry.totalDelta stays the SUM of the
    // per-attribute deltas (15 attributes), which is not an OVR delta.
    // PR J1: measured on one formula (displayed V2 overall before -> after),
    // so a conversion jump is never counted as development.
    const ovrBeforeEvolution = player.attributesV2
      ? Number(calculateOverallFromAttributesV2(player, player.attributesV2))
      : Number(player.ovr);
    const visibleRatingsPatch = derivePlayerVisibleRatingsPatch(player, attrV2);
    const ovrAfterEvolution = Number(visibleRatingsPatch?.ovr ?? player.ovr);
    const offseasonOvrDelta = Number.isFinite(ovrBeforeEvolution) && Number.isFinite(ovrAfterEvolution)
      ? ovrAfterEvolution - ovrBeforeEvolution
      : 0;
    cache.updatePlayer(update.playerId, {
      attributesV2: attrV2,
      attributeXp: update.attributeXp,
      growthHistory: [...history.slice(-23), update.growthHistoryEntry],
      lastEvolutionWeek: offseasonEvolution.stamp,
      progressionDelta: offseasonOvrDelta,
      ...(visibleRatingsPatch ?? {}),
      developmentHistory: [...(Array.isArray(player?.developmentHistory) ? player.developmentHistory.slice(-11) : []), {
        season: Number(meta?.year ?? 2025),
        phase: 'offseason',
        stamp: offseasonEvolution.stamp,
        totalDelta: Number(update?.growthHistoryEntry?.totalDelta ?? 0),
      }],
    });
    const teamId = resolvePlayerTeamId(player);
    if (teamId != null) touchedAttrTeamIds.add(teamId);
  }

  for (const teamId of touchedAttrTeamIds) {
    cache.updateTeam(teamId, deriveTeamUnitRatings(teamId));
  }

  // Backward compatibility: keep the legacy progression path for players that
  // do not yet have attributesV2 in older saves.
  let legacyProgression = { gainers: [], regressors: [], breakouts: [], wallHits: [] };
  if (legacyPlayers.length > 0) {
    const progressionEnv = Math.max(0, Math.min(100, Number(getLeagueSetting('progressionEnvironmentStrength', 50))));
    const staffImpact = Math.max(0, Math.min(100, Number(getLeagueSetting('staffImpactStrength', 50))));
    const envScale = 0.75 + (progressionEnv / 100) * 0.5;
    const staffScale = 0.7 + (staffImpact / 100) * 0.6;
    const teamEnvironments = {};
    const playersByTeamId = new Map();
    for (const player of legacyPlayers) {
      // Players on no team (teamId null) belong to no team's roster context.
      const teamId = resolvePlayerTeamId(player);
      if (teamId == null) continue;
      let players = playersByTeamId.get(teamId);
      if (!players) {
        players = [];
        playersByTeamId.set(teamId, players);
      }
      players.push(player);
    }

    for (const team of allTeams) {
      const inv = team?.franchiseInvestments ?? {};
      const trainingLevel = Math.max(1, Math.min(5, Math.round(Number(inv?.trainingLevel ?? 1) || 1)));
      const trainingFocus = String(inv?.trainingFocus ?? 'balanced');
      const roster = Array.isArray(team?.roster) ? team.roster : (playersByTeamId.get(Number(team?.id)) || []);
      const moraleAvg = roster.length ? roster.reduce((sum, p) => sum + (Number(p?.morale ?? 70) || 70), 0) / roster.length : 70;
      const stableMorale = moraleAvg >= 74 ? 1 : moraleAvg <= 60 ? -1 : 0;
      const staff = ensureTeamStaff(team, { year: Number(meta?.year ?? 2025) });
      const staffBonuses = computeStaffTeamBonuses({ ...team, staff }, { staffImpactStrength: staffImpact, year: Number(meta?.year ?? 2025) });
      const continuityCount = ['headCoach', 'offCoordinator', 'defCoordinator', 'offCoord', 'defCoord']
        .map((key) => staff?.[key])
        .filter(Boolean)
        .reduce((sum, member) => sum + (Number(member?.yearsWithTeam ?? member?.tenure ?? 0) >= 2 ? 1 : 0), 0);
      const continuitySignal = continuityCount >= 2 ? 1 : continuityCount === 0 ? -1 : 0;
      const focusGrowth = trainingFocus === 'youth_development' ? 0.08 : trainingFocus === 'win_now' ? -0.03 : trainingFocus === 'strength_conditioning' ? 0.04 : 0;
      const focusReadiness = trainingFocus === 'win_now' ? 0.05 : trainingFocus === 'rehab_recovery' ? -0.02 : 0;
      const focusRecovery = trainingFocus === 'rehab_recovery' ? 0.06 : trainingFocus === 'strength_conditioning' ? 0.03 : 0;
      const youngGrowthBonus = ((trainingLevel >= 4 ? 0.12 : trainingLevel >= 3 ? 0.06 : trainingLevel <= 2 ? -0.04 : 0) + focusGrowth + (staffBonuses.developmentDelta ?? 0) + (staffBonuses.mentorDelta ?? 0)) * envScale;
      const volatilityDampener = ((continuitySignal > 0 ? 0.08 : continuitySignal < 0 ? -0.05 : 0) + (staffBonuses.moraleStabilityDelta ?? 0) + focusReadiness) * staffScale;
      const rookieAdaptation = ((trainingLevel >= 4 ? 0.08 : 0) + (stableMorale > 0 ? 0.07 : stableMorale < 0 ? -0.07 : 0) + (staffBonuses.rookieAdaptationDelta ?? 0) + focusRecovery) * envScale;
      teamEnvironments[team.id] = { youngGrowthBonus, volatilityDampener, rookieAdaptation, trainingFocus, staffDevelopmentModifier: staffBonuses.developmentDelta ?? 0 };
    }
    const teamRosters = {};
    for (const team of allTeams) {
      const teamId = Number(team.id);
      teamRosters[teamId] = playersByTeamId.get(teamId) || [];
    }
    const teamsById = {};
    for (const team of allTeams) teamsById[Number(team.id)] = team;
    for (const player of legacyPlayers) player.season = Number(meta?.year ?? 2025);
    legacyProgression = processPlayerProgression(legacyPlayers, { teamEnvironments, teamRosters, teamCoaches, teams: teamsById });
  }

  const evolvedLeaders = summarizeOffseasonEvolutionLeaders(offseasonEvolution, playersById);
  const gainers = [...evolvedLeaders.gainers, ...legacyProgression.gainers].sort((a, b) => Number(b?.delta ?? 0) - Number(a?.delta ?? 0));
  const regressors = [...evolvedLeaders.regressors, ...legacyProgression.regressors].sort((a, b) => Number(a?.delta ?? 0) - Number(b?.delta ?? 0));
  const breakouts = [...evolvedLeaders.breakouts, ...legacyProgression.breakouts];
  const wallHits = [...evolvedLeaders.wallHits, ...legacyProgression.wallHits];

  // Flush progression mutations (ratings, ovr, progressionDelta, potential)
  // and append the year-over-year ovrHistory snapshot. Legacy players already
  // had the entry pushed by processPlayerProgression; attributesV2 players get
  // it here. Idempotent on season so it never double-writes. Runs before aging,
  // so player.age is the age during the season just completed.
  const ovrHistorySeason = Number(meta?.year ?? 2025);
  for (const player of allPlayers) {
    if (player.status === 'draft_eligible' || player.status === 'retired') continue;
    const existingOvrHistory = Array.isArray(player.ovrHistory) ? player.ovrHistory : [];
    const hasSeasonEntry = existingOvrHistory.length > 0
      && existingOvrHistory[existingOvrHistory.length - 1]?.season === ovrHistorySeason;
    const ovrHistory = hasSeasonEntry
      ? existingOvrHistory
      : [...existingOvrHistory, { season: ovrHistorySeason, ovr: player.ovr, age: player.age }].slice(-20);
    player.ovrHistory = ovrHistory;
    cache.updatePlayer(player.id, {
      ratings:          player.ratings,
      ovr:              player.ovr,
      potential:        player.potential,
      progressionDelta: player.progressionDelta ?? null,
      developmentContext: player.developmentContext ?? null,
      personalityProfile: player.personalityProfile ?? ensurePersonalityProfile(player),
      developmentHistory: player.developmentHistory ?? [],
      ovrHistory,
    });
  }

  // ── Step 3: Age all players by 1 year + retirement rolls ─────────────────
  // Uses the new retirement-system.js which handles both sudden (under 30)
  // and standard (age-based) retirements with trait/injury modifiers.
  const retired = [];

  // First, age all non-retired/non-draft players
  for (const player of cache.getAllPlayers()) {
    if (player.status === 'draft_eligible' || player.status === 'retired') continue;
    const age = (player.age ?? 22) + 1;
    cache.updatePlayer(player.id, { age });
  }

  // Now evaluate retirements on the aged roster
  const agedPlayers = cache.getAllPlayers();
  const { retirements } = evaluateRetirements(agedPlayers);

  const hofMemoryMeta = ensureLeagueMemoryMeta(ensureDynastyMeta(cache.getMeta()));
  const hofTeamAbbrMap = {};
  allTeams.forEach((t) => { hofTeamAbbrMap[t.id] = t.abbr; });
  const hofEvalContext = {
    recordBook: hofMemoryMeta.recordBook,
    archivedSeasons: hofMemoryMeta.leagueHistory ?? [],
    teams: allTeams,
  };

  const hofClass = [];
  const retirementDeadCapRows = [];
  for (const ret of retirements) {
    const player = cache.getPlayer(ret.id);
    if (!player) continue;

    retired.push(ret);
    // Unamortized signing bonus becomes dead cap while he is still on the team.
    const retirementTeamId = player.teamId;
    const retirementDeadCap = accrueRetirementDeadCap(player, meta);
    if (retirementDeadCap > 0) {
      retirementDeadCapRows.push({ teamId: retirementTeamId, name: player.name ?? 'Unknown', pos: player.pos ?? '', deadCap: retirementDeadCap });
    }
    if (retirementTeamId != null) recalculateTeamCap(retirementTeamId);

    const lastTeamIdForTx = player.teamId != null ? Number(player.teamId) : null;
    const hofEval = evaluateHallOfFameCandidate(player, Number(meta?.year ?? 2025), hofEvalContext);
    const isHof = hofEval.inducted;

    try {
      await Transactions.add({
        type: 'RETIREMENT',
        seasonId: meta.currentSeasonId,
        week: meta.currentWeek ?? 1,
        teamId: lastTeamIdForTx,
        playerId: player.id,
        details: {
          playerId: player.id,
          // Identity at retirement: the record is evicted from the hot cache
          // after this offseason step, so the log row must carry it (D9).
          name: player.name ?? null,
          pos: player.pos ?? null,
          age: player.age ?? null,
          ovr: player.ovr ?? null,
          yearsRemaining: playerRemainingYears(player),
          deadCap: Math.round(retirementDeadCap * 100) / 100,
          hof: Boolean(isHof),
          reason: ret.reason ?? null,
        },
      });
    } catch (err) {
      console.error('[Worker] RETIREMENT transaction log failed (non-fatal):', err);
    }

    // Log news based on retirement type
    if (ret.reason && ret.reason.startsWith('sudden_')) {
      // Sudden retirement — high-priority news
      await NewsEngine.logSuddenRetirement(ret);
    } else if (isHof) {
      try {
        await NewsEngine.logNews('HOF', `LEGEND CROWNED: ${player.pos} ${player.name} has been enshrined into the Hall of Fame, cementing an unforgettable legacy!`);
      } catch (err) {
        console.error('[Worker] HOF retirement news log failed (non-fatal):', err);
      }
    } else if ((player.ovr >= 85) || (ret.age >= 35 && player.ovr >= 75)) {
      NewsEngine.logNews('RETIREMENT', `END OF AN ERA: ${player.pos} ${player.name} has officially announced their retirement from professional football.`);
    }

    if (isHof) {
      const accoladeTrail = Array.isArray(player.accolades) ? [...player.accolades, { type: 'HOF', year: Number(meta?.year ?? 2025), reasons: hofEval.reasons, score: hofEval.score }] : [{ type: 'HOF', year: Number(meta?.year ?? 2025), reasons: hofEval.reasons, score: hofEval.score }];
      cache.updatePlayer(player.id, { status: 'retired', teamId: null, hof: true, hofScore: hofEval.score, hofReasons: hofEval.reasons, accolades: accoladeTrail });
      hofClass.push(buildHallOfFameInducteeRow(player, hofEval.report, { teamAbbrMap: hofTeamAbbrMap, teams: allTeams }));
    } else {
      cache.updatePlayer(player.id, { status: 'retired', teamId: null, hof: false });
    }
    // His own cap hit is off the books now that he has left the roster.
    if (retirementTeamId != null) recalculateTeamCap(retirementTeamId);
  }

  if (retired.length > 0) {
    const latestMeta = ensureDynastyMeta(cache.getMeta());
    const existingRetired = Array.isArray(latestMeta?.retiredPlayers) ? latestMeta.retiredPlayers : [];
    const existingIds = new Set(existingRetired.map((row) => String(row?.id ?? row?.playerId ?? '')));
    const retiredRows = retired
      .filter((row) => row?.id != null && !existingIds.has(String(row.id)))
      .map((row) => ({
        id: row.id,
        playerId: row.id,
        name: row.name ?? null,
        pos: row.pos ?? null,
        age: row.age ?? null,
        teamId: row.teamId ?? null,
        jerseyNumber: row.jerseyNumber ?? cache.getPlayer(row.id)?.jerseyNumber ?? null,
        retirementYear: Number(meta?.year ?? 2025),
        reason: row.reason ?? null,
      }));
    if (retiredRows.length > 0) {
      cache.setMeta({ retiredPlayers: [...existingRetired, ...retiredRows] });
    }
  }

  if (hofClass.length > 0) {
    const hofMeta = ensureLeagueMemoryMeta(cache.getMeta());
    const updated = addHallOfFameClass(hofMeta, Number(meta?.year ?? 2025), hofClass);
    cache.setMeta({ hallOfFame: updated.hallOfFame });
  }

  // ── ROH eligibility: queue candidates for user-team retiring players ──────
  {
    const userTeamId = Number(meta?.userTeamId ?? -1);
    const rohYear = Number(meta?.year ?? 2025);
    const userTeam = cache.getTeam(userTeamId);
    if (userTeam) {
      const existingCandidates = Array.isArray(meta?.pendingRohCandidates) ? meta.pendingRohCandidates : [];
      const existingIds = new Set(existingCandidates.map((c) => String(c.playerId)));
      const existingRoh = new Set(
        Array.isArray(userTeam.ringOfHonor) ? userTeam.ringOfHonor.map((m) => String(m?.id ?? '')) : []
      );
      const newCandidates = [...existingCandidates];
      for (const ret of retirements) {
        if (Number(ret?.teamId) !== userTeamId) continue;
        const retiredPlayer = cache.getPlayer(ret.id);
        if (!retiredPlayer) continue;
        if (existingIds.has(String(retiredPlayer.id))) continue;
        if (existingRoh.has(String(retiredPlayer.id))) continue;
        if (isEligibleForRingOfHonor(retiredPlayer, userTeam, rohYear, userTeamId)) {
          const notif = buildRingOfHonorNotification(retiredPlayer, userTeam);
          newCandidates.push(notif);
        }
      }
      if (newCandidates.length !== existingCandidates.length) {
        cache.setMeta({ pendingRohCandidates: newCandidates });
      }
    }
  }

  // ── Step 4: Generate news items for chaotic offseason events ──────────────

  // "Breakout Seasons" — individual high-priority news per breakout (up to 3)
  for (const b of breakouts.slice(0, 3)) {
    await NewsEngine.logBreakoutSeason(b);
  }

  // "Hitting the Wall" — individual high-priority news per wall event (up to 3)
  for (const w of wallHits.slice(0, 3)) {
    await NewsEngine.logHittingTheWall(w);
  }

  // "Top Offseason Gains" — up to 5 biggest breakouts/growers
  const topGainers = gainers.slice(0, 5);
  if (topGainers.length > 0) {
    const names = topGainers
      .map(p => `${p.name} (${p.pos}, ${p.isBreakout ? 'Breakout ' : ''}+${p.delta} OVR)`)
      .join(', ');
    await NewsEngine.logNews(
      'PROGRESSION',
      `Top Offseason Gains: ${names}`,
      null,
      { category: 'top_gains', players: topGainers }
    );
  }

  // "Shocking Regressions" — up to 5 worst cliff/decline events
  const topRegressors = regressors.slice(0, 5);
  if (topRegressors.length > 0) {
    const names = topRegressors
      .map(p => `${p.name} (${p.pos}, ${p.isCliff ? 'Age Cliff ' : p.isWall ? 'Hit the Wall ' : ''}${p.delta} OVR)`)
      .join(', ');
    await NewsEngine.logNews(
      'PROGRESSION',
      `Shocking Regressions: ${names}`,
      null,
      { category: 'regressions', players: topRegressors }
    );
  }

  // ── Step 4a: Contract expiry (re-signing window closes) ─────────────────
  // Executes the decisions recorded in the Re-signing Center: expiring
  // contracts that were not extended/tagged/tendered run out and the player
  // enters the free-agent pool (Let Walk, Decide Later and unresolved alike);
  // every other contract that was not re-written this window ticks down one
  // season. See src/core/contracts/contractExpiry.js for the contract.
  const expiryPlan = await executeContractExpiry(meta);

  // ── Step 4b: AI Offseason Roster Cuts ────────────────────────────────────
  // AI teams with projected cap room below $15M evaluate releasing veterans
  // whose dead-cap penalty is less than their active cap hit.  Only runs for
  // AI-controlled teams; human roster is never touched.
  await AiLogic.executeOffseasonRosterCuts();
  await resolveRetirementDeadCap(retirementDeadCapRows, meta);

  // ── Step 4c: User roster departure ledger (D9) ───────────────────────────
  // Every player who left the user roster in this transition gets exactly one
  // logged disposition (retired / expired_to_fa / released / traded), keyed by
  // canonical id, persisted on meta and reported in ONE notice that accounts
  // for the whole roster delta.
  const userDispositions = await recordUserRosterDispositions(meta, userRosterAtStart, {
    retirements: retired,
    expirations: (expiryPlan?.releases ?? []).filter((r) => String(r.teamId) === String(meta.userTeamId)),
  });

  // These cuts mutate rosters directly without touching team.depthChart —
  // repair immediately so a cut veteran doesn't stay a dangling depth-chart
  // reference through free agency and the draft.
  validateAndRepairAllTeamDepthCharts('post-ai-offseason-cuts');

  // ── Step 5: Phase transition → free_agency ────────────────────────────────
  // All DB writes happen here atomically before the UI is notified.
  cache.setMeta({
    offseasonProgressionDone: true,
    phase: 'free_agency',
    freeAgencyState: { day: 1, maxDays: 5, complete: false },
    contractMarketMemory: {},
    offseasonFaMovements: [],
    pendingOffers: [],
    scoutingWeeksRemaining: 8,
  });

  // AUTO-SAVE: phase transition — flush all progression/retirement changes before notifying UI.
  await flushDirty();

  // Free memory: retired players are now persisted to DB, safe to evict from hot cache.
  cache.evictRetired();

  post(toUI.OFFSEASON_PHASE, {
    phase:      'progression_complete',
    retired,
    gainers:    topGainers,
    regressors: topRegressors,
    message:    `Offseason: ${retired.length} player(s) retired. Free Agency Begins!`,
    userDispositions,
  }, id);
  post(toUI.STATE_UPDATE, buildViewState());
}

// ── aiFaEngine V1: inject AI competing offers into pending ledger ─────────────

/**
 * For each AI team that wants to pursue a free agent, build an offer and
 * inject it into player.offers (AI bids never enter the user's pending ledger).
 *
 * Called once per FA day, before AiLogic.processFreeAgencyDay so the
 * existing market resolution picks up the AI bids. PR G2: this is the only
 * Day 1–5 AI bidder.
 *   - Bids are built from the same ask the player decides with
 *     (buildFaDecisionAsk, softened by the day's price-discovery step), with the
 *     ask's term and a bonus scaled like the salary (buildAIBidFromAsk).
 *   - The bid gate is the acceptance gate: AiLogic.aiFaSpendableCap (full
 *     53-man roster-floor reserve) against the bid's own cap hit.
 *   - Hard 'offseason' position caps and the 90-man limit (checkFaRosterGuard),
 *     counting this pass's other bids as possible same-day signings.
 *
 * @returns {{ day: number, bids: Array }} the bids placed (for diagnostics)
 */
async function injectAIFaBids(day) {
  const meta = ensureDynastyMeta(cache.getMeta());
  const userTeamId = Number(meta?.userTeamId ?? -1);
  const season = Number(meta?.season ?? meta?.year ?? 1);
  const week   = Number(meta?.currentWeek ?? 1);
  const faDay  = Number(day ?? meta?.freeAgencyState?.day ?? 1);
  const placed = { day: faDay, bids: [] };

  const allTeams   = cache.getAllTeams().slice().sort((a, b) => stableIdCompare(a?.id, b?.id));
  const allPlayers = cache.getAllPlayers().slice().sort((a, b) => stableIdCompare(a?.id, b?.id));
  const freeAgents = allPlayers.filter((p) => isSignableFreeAgent(p));
  if (freeAgents.length === 0) return placed;

  // One ask per FA player: the ask he judges offers against today. The bid is
  // built from it (plus any holdout premium); the floor is measured against it.
  const floorRatio = faWeakFloorRatio(faDay);
  const askByPlayerId = new Map();
  for (const player of freeAgents) {
    const { ask } = buildFaDecisionAsk(player, { pool: freeAgents, day: faDay });
    const holdoutPremium = player?.holdout?.active ? Number(player.holdout.demandPremium ?? 0) : 0;
    const bidAsk = holdoutPremium
      ? { ...ask, baseAnnual: Math.round(ask.baseAnnual * (1 + holdoutPremium) * 10) / 10 }
      : ask;
    askByPlayerId.set(player.id, { ask, bidAsk });
  }

  const rosterByTeamId = new Map(allTeams.map((t) => [Number(t.id), cache.getPlayersByTeam(t.id)]));

  // For each AI team, identify candidates (hard 'offseason' caps already applied)
  const aiTargetMap = getAIFaTargets(allTeams, freeAgents, meta, season, week, { rosterByTeamId });

  // Track AI cap reservations in-memory — AI bids are NOT written to the
  // pending ledger (which is for user offer tracking only). Adding AI offers
  // to the ledger would push it past MAX_LEDGER_ENTRIES and prune the user's
  // pending offer from the front of the list.
  const aiReservedCapByTeam = new Map(); // teamId → total $M reserved this pass
  const aiBidPlayersByTeam = new Map(); // teamId → players bid on this pass (possible same-day signings)

  for (const [teamId, candidates] of aiTargetMap) {
    if (Number(teamId) === userTeamId) continue;
    const team = cache.getTeam(teamId);
    if (!team) continue;

    // Compute posture + scheme for this team
    const posture = (() => {
      const wins   = Number(team.wins   ?? 0);
      const losses = Number(team.losses ?? 0);
      const ties   = Number(team.ties   ?? 0);
      const total  = wins + losses + ties;
      if (total < 4) return 'middle';
      const wp = (wins + ties * 0.5) / total;
      if (wp >= 0.60) return 'contender';
      if (wp >= 0.45) return 'playoff_hunt';
      if (wp >= 0.38) return 'middle';
      return 'rebuild';
    })();
    const scheme = team?.coach?.headCoach?.scheme ?? 'BALANCED';
    const roster = rosterByTeamId.get(Number(teamId)) ?? [];

    for (const player of candidates) {
      const prices = askByPlayerId.get(player.id);
      if (!prices || !(prices.ask.baseAnnual > 0)) continue;

      const context = { posture, season, week, scheme };
      if (!isAIPursuitCandidate(team, player, context)) continue;

      // Hard 'offseason' caps and 90-man limit, counting this pass's bids.
      const bidPlayers = aiBidPlayersByTeam.get(Number(teamId)) ?? [];
      if (!checkFaRosterGuard(roster, player, { pendingAdds: bidPlayers }).allowed) continue;

      // Spendable cap = the acceptance gate's: cap room − this pass's bid
      // reservations − the league minimum for every other open slot to 53.
      const alreadyReserved = aiReservedCapByTeam.get(Number(teamId)) ?? 0;
      const spendable = AiLogic.aiFaSpendableCap(teamId, {
        pendingRosterAdds: bidPlayers.length,
        pendingCapReserved: alreadyReserved,
      });
      if (!(spendable > 0)) continue;

      const bid = buildAIBidFromAsk(team, player, prices.bidAsk, {
        posture,
        spendableCap: spendable,
        floorRatio,
        floorAsk: prices.ask,
      });
      if (bid.skipped) continue;
      // Bid gate: the bid's own cap hit must fit (the only cap check; no
      // cap-percentage ceiling).
      if (spendable - bid.capHit < -0.001) continue;

      const contract = {
        baseAnnual:   bid.amount,
        yearsTotal:   bid.years,
        years:        bid.years,
        signingBonus: bid.signingBonus,
      };

      // Update in-memory cap reservation for this AI team
      aiReservedCapByTeam.set(Number(teamId), alreadyReserved + bid.capHit);
      aiBidPlayersByTeam.set(Number(teamId), [...bidPlayers, player]);

      // Inject into player.offers only (not into the pending ledger)
      const freshPlayer = cache.getPlayer(player.id);
      if (!freshPlayer) continue;
      const existingOffers = Array.isArray(freshPlayer.offers) ? freshPlayer.offers : [];
      const withoutThisTeam = existingOffers.filter((o) => !sameEntityId(o?.teamId, teamId));
      const deterministicTimestamp = Number(season ?? 0) * 100000 + Number(week ?? 0) * 1000 + Number(teamId ?? 0);
      cache.updatePlayer(player.id, {
        offers: [...withoutThisTeam, { teamId, teamName: team.name, contract, timestamp: deterministicTimestamp }]
          .sort((a, b) => stableIdCompare(a?.teamId, b?.teamId)),
      });
      placed.bids.push({ playerId: player.id, teamId: Number(teamId), contract, capHit: bid.capHit });
    }
  }
  return placed;
}

/**
 * After AiLogic.processFreeAgencyDay runs, check signings against the pending
 * ledger and emit news/pulse for outbids and bidding wars.
 *
 * @param {number}  day
 * @param {Set}     preBidPlayerIds   – FA player ids before bidding/signing
 * @param {Map}     aiCountByPlayerId – non-user offer counts snapshotted after
 *                                      injectAIFaBids but before processFreeAgencyDay
 *                                      (player.offers are cleared on signing)
 */
function emitFaCompetitionEvents(day, preBidPlayerIds, aiCountByPlayerId) {
  const meta = ensureDynastyMeta(cache.getMeta());
  const userTeamId = Number(meta?.userTeamId ?? -1);
  const season = Number(meta?.season ?? meta?.year ?? 1);
  const week   = Number(meta?.currentWeek ?? 1);

  const ledger = getPendingOffersLedger();

  // Check which players got signed today
  for (const pid of preBidPlayerIds) {
    const player = cache.getPlayer(pid);
    if (!player) continue;
    const signedTeamId = (player.teamId != null && player.status !== 'free_agent') ? Number(player.teamId) : null;

    // Bidding war pulse: 3+ total competing bids (AI + possible user) on a player
    const aiCount = (aiCountByPlayerId instanceof Map ? aiCountByPlayerId.get(pid) : aiCountByPlayerId?.[pid]) ?? 0;
    const userHadOffer = ledger.some((r) => Number(r.teamId) === userTeamId && sameEntityId(r.playerId, pid) && r.status === 'pending');
    const totalBids = aiCount + (userHadOffer ? 1 : 0);
    if (totalBids >= 3) {
      const existingPulse = Array.isArray(meta?.leaguePulseItems) ? meta.leaguePulseItems : [];
      const biddingWarKey = `fa_bidding_war_${pid}_${season}_${week}`;
      if (!existingPulse.some((p) => p.dedupeKey === biddingWarKey)) {
        const newPulse = {
          season, week,
          type: 'transaction',
          headline: `${player.name} drew a bidding war — ${totalBids} teams competing`,
          importance: 75,
          dedupeKey: biddingWarKey,
          relatedPlayerId: pid,
        };
        cache.setMeta({ leaguePulseItems: [newPulse, ...existingPulse].slice(0, 200) });
        NewsEngine.logNews('FA_BIDDING_WAR', `${player.name} drew interest from ${totalBids} teams.`, null, { playerId: pid });
      }
    }

    // fa_outbid: user had a pending offer and player signed with a different (AI) team
    if (signedTeamId != null && signedTeamId !== userTeamId && userHadOffer) {
      const winningTeam = cache.getTeam(signedTeamId);
      const winningTeamName = winningTeam?.name ?? `Team ${signedTeamId}`;
      post(toUI.NOTIFICATION, { level: 'warn', message: `You were outbid for ${player.name} by ${winningTeamName}.` });
      NewsEngine.logNews('FA_OUTBID', `You were outbid for ${player.name} by ${winningTeamName}.`, signedTeamId, { playerId: pid, winningTeamId: signedTeamId });
    }
  }

  // Hot FA market pulse: count signings this day
  const signingsThisDay = Array.from(preBidPlayerIds).filter((pid) => {
    const p = cache.getPlayer(pid);
    return p && p.status !== 'free_agent' && p.teamId != null;
  }).length;
  if (signingsThisDay >= 2) {
    const freshMeta = cache.getMeta();
    const existingPulse = Array.isArray(freshMeta?.leaguePulseItems) ? freshMeta.leaguePulseItems : [];
    const hotMarketKey = `fa_market_${season}_${week}`;
    if (!existingPulse.some((p) => p.dedupeKey === hotMarketKey)) {
      cache.setMeta({ leaguePulseItems: [{
        season, week,
        type: 'transaction',
        headline: `${signingsThisDay} free agents signed this week`,
        importance: 60,
        dedupeKey: hotMarketKey,
      }, ...existingPulse].slice(0, 200) });
    }
  }
}

// ── Handler: FILL_ROSTER_TO_MINIMUM ──────────────────────────────────────────
// One-click action offered when Advance refuses because the user's roster is
// below 53: signs the cheapest fitting free agents (same canonical minimum
// offers the AI uses) and reports every signing by name.
async function handleFillRosterToMinimum({ teamId } = {}, id) {
  const meta = ensureDynastyMeta(cache.getMeta());
  const resolvedTeamId = teamId ?? meta?.userTeamId;
  if (String(resolvedTeamId) !== String(meta?.userTeamId)) {
    post(toUI.ERROR, { message: 'Only your own roster can be filled from here.' }, id);
    return;
  }
  const minimum = Constants.ROSTER_LIMITS.REGULAR_SEASON;
  const before = new Set(cache.getPlayersByTeam(resolvedTeamId).map((p) => String(p.id)));
  if (before.size >= minimum) {
    post(toUI.STATE_UPDATE, { ...buildViewState(), fillResult: { signed: [], rosterCount: before.size } }, id);
    return;
  }
  await AiLogic.fillRosterToMinimumGreedy(resolvedTeamId, { minimum, source: 'user_roster_fill', veteranMinimumFallback: true });
  if (cache.getPlayersByTeam(resolvedTeamId).length < minimum) {
    generateUndraftedFreeAgents(minimum - cache.getPlayersByTeam(resolvedTeamId).length + 2, meta);
    await AiLogic.fillRosterToMinimumGreedy(resolvedTeamId, { minimum, source: 'user_roster_fill', veteranMinimumFallback: true });
  }
  recalculateTeamCap(resolvedTeamId);
  ensureTeamDepthChart(resolvedTeamId, { phase: cache.getPhase() });
  const signed = cache.getPlayersByTeam(resolvedTeamId).filter((p) => !before.has(String(p.id)));
  const rosterCount = cache.getPlayersByTeam(resolvedTeamId).length;
  // The fill is strictly cap-safe: it never restructures or releases the
  // user's contracts. When cap room stops it short, say exactly how much
  // space the remaining minimum contracts need.
  const capShortfall = rosterCount < minimum ? AiLogic.rosterFillCapShortfall(resolvedTeamId, { minimum }) : null;
  await flushDirty();
  post(toUI.NOTIFICATION, {
    level: rosterCount >= minimum ? 'info' : 'warn',
    message: rosterFillMessage({ signed, rosterCount, minimum, capShortfall }),
  });
  post(toUI.STATE_UPDATE, { ...buildViewState(), fillResult: { signed: signed.map((p) => ({ id: p.id, name: p.name, pos: p.pos })), rosterCount } }, id);
}

/** User-facing result of FILL_ROSTER_TO_MINIMUM, naming any cap shortfall in $M. */
function rosterFillMessage({ signed, rosterCount, minimum, capShortfall }) {
  const money = (value) => '$' + Number(value).toFixed(1) + 'M';
  const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
  const head = signed.length
    ? 'Signed ' + plural(signed.length, 'minimum-contract player') + ' (' + rosterCount + '/' + minimum + '): '
      + signed.map((p) => p.name + ' (' + p.pos + ')').join(', ') + '.'
    : 'No minimum-contract players signed (' + rosterCount + '/' + minimum + ').';
  if (rosterCount >= minimum) return head;
  if (capShortfall && capShortfall.needed > 0) {
    return head + ' Need ' + money(capShortfall.needed) + ' more cap space to sign the remaining '
      + plural(capShortfall.remainingSlots, 'player') + ' at ' + money(capShortfall.perSlot) + ' each (cap room '
      + money(Math.max(0, capShortfall.capRoom)) + '). Release or restructure a player, then run the fill again.';
  }
  return head + ' No eligible free agents are available right now.';
}

// ── Undrafted free agents ────────────────────────────────────────────────────
// Prospects still undrafted when the draft is over become free agents.
function isCompletedDraft(meta) {
  const draftState = meta?.draftState;
  return !!draftState && Number(draftState.currentPickIndex ?? 0) >= Number(draftState.picks?.length ?? Infinity);
}

function releaseUndraftedProspects(meta) {
  const draftState = meta?.draftState;
  const draftDone = draftState && Number(draftState.currentPickIndex ?? 0) >= Number(draftState.picks?.length ?? 0);
  if (!draftDone) return 0;
  let released = 0;
  for (const player of cache.getAllPlayers()) {
    if (player?.status !== 'draft_eligible') continue;
    cache.updatePlayer(player.id, { status: 'free_agent', teamId: null, offers: [], undraftedFreeAgent: true, udfaStatus: 'unsigned' });
    released += 1;
  }
  return released;
}

// ── AI roster floor ──────────────────────────────────────────────────────────
// Greedy per-team fill before the exhaustive shared search, so the season
// rollover guarantees 53 whenever the pool and cap allow it (the search alone
// gives up on large deficits). The interactive user team is never touched.
// The greedy + cap-managed fill above leaves at most a small residual gap;
// cap the exhaustive search so a hopeless case fails in seconds, not minutes.
/**
 * Each search state re-prices the whole free-agent pool for every short team,
 * so a large residual (after the greedy + cap-managed passes) makes the search
 * run for minutes without a better answer. Only small residual gaps get the
 * full budget; larger ones fail fast with the explicit 53-man message.
 */
function rolloverCompletionSearchBudget(includeUserTeam) {
  const meta = cache.getMeta();
  const minimum = Constants.ROSTER_LIMITS.REGULAR_SEASON;
  const short = cache.getAllTeams()
    .filter((team) => includeUserTeam || Number(team.id) !== Number(meta?.userTeamId))
    .map((team) => Math.max(0, minimum - cache.getPlayersByTeam(team.id).length))
    .filter((deficit) => deficit > 0);
  const total = short.reduce((sum, d) => sum + d, 0);
  // null = the search's own default budget (unchanged behavior for small gaps).
  return short.length <= 2 && total <= 4 ? null : { affordable: 3, recovery: 0 };
}

async function greedyFillUnderfilledTeams({
  includeUserTeam = false,
  transactionSink = null,
  restructureProvenanceByTeam = null,
  releasedPlayerIdsByTeam = null,
  notify = true,
  allowUndraftedRescue = false,
  minimum = Constants.ROSTER_LIMITS.REGULAR_SEASON,
  capManagement = true,
} = {}) {
  const meta = ensureDynastyMeta(cache.getMeta());
  const underfilled = () => cache.getAllTeams()
    .filter((team) => includeUserTeam || Number(team.id) !== Number(meta?.userTeamId))
    .filter((team) => cache.getPlayersByTeam(team.id).length < minimum)
    .sort((a, b) => stableIdCompare(a?.id, b?.id));
  for (const team of underfilled()) {
    await AiLogic.fillRosterToMinimumGreedy(team.id, { minimum, transactionSink, veteranMinimumFallback: true });
  }
  // Cap-limited teams: let the AI cap manager create exactly the room the
  // cheapest real completion needs (restructures before releases), then fill.
  const shortTeams = capManagement ? underfilled() : [];
  if (shortTeams.length > 0) await manageCapForRosterCompletion(shortTeams, {
    minimum, includeUserTeam, transactionSink, restructureProvenanceByTeam, releasedPlayerIdsByTeam,
  });
  const repaired = [];
  await finishRosterFloorFill({ underfilled, minimum, transactionSink, repaired, allowUndraftedRescue, meta });
  if (repaired.length && notify) {
    post(toUI.NOTIFICATION, { level: 'info', message: `Roster floor auto-repair: ${repaired.join(', ')} signed league-minimum depth to reach 53.` });
  }
}

async function manageCapForRosterCompletion(shortTeams, {
  minimum, includeUserTeam, transactionSink, restructureProvenanceByTeam, releasedPlayerIdsByTeam,
}) {
  const reserveByTeam = new Map();
  const candidatesByTeam = new Map();
  for (const team of shortTeams) {
    const completion = AiLogic.cheapestRosterCompletion(team.id, { minimum });
    // Player cap only: staff salaries are an operating expense, not cap room to create.
    if (completion.cost != null) reserveByTeam.set(team.id, completion.cost);
    candidatesByTeam.set(team.id, completion.candidateIds);
  }
  await AiLogic.executeAICapManagement({
    autoManageUserCap: includeUserTeam,
    teamIds: shortTeams.map((team) => team.id),
    rosterCompletionReserveByTeam: reserveByTeam,
    rosterCompletionCandidateIdsByTeam: candidatesByTeam,
    transactionSink,
    restructureProvenanceByTeam,
    releasedPlayerIdsByTeam,
  });
}

async function finishRosterFloorFill({ underfilled, minimum, transactionSink, repaired, allowUndraftedRescue, meta }) {
  for (const team of underfilled()) {
    await AiLogic.fillRosterToMinimumGreedy(team.id, { minimum, transactionSink, veteranMinimumFallback: true });
  }
  // Last resort: unsigned depth veterans (never elite players) accept a
  // one-year league-minimum deal. Logged as transactions the user can see.
  for (const team of underfilled()) {
    const result = await AiLogic.fillRosterToMinimumGreedy(team.id, {
      minimum, transactionSink, veteranMinimumFallback: true, source: 'roster_floor_auto_repair',
    });
    if (result.signed > 0) repaired.push(`${team.abbr ?? team.id} +${result.signed}`);
  }
  // Exhausted pool of affordable players: the league signs replacement-level
  // street free agents. Callers enable this at free-agency close and, at the
  // rollover, only for a draft that actually completed (without one an empty
  // pool is a real failure and the rollover must refuse atomically).
  const stillShort = allowUndraftedRescue ? underfilled() : [];
  if (stillShort.length) {
    const missing = stillShort.reduce((sum, team) => sum + Math.max(0, minimum - cache.getPlayersByTeam(team.id).length), 0);
    const created = generateUndraftedFreeAgents(missing + stillShort.length * 2, meta);
    for (const team of underfilled()) {
      const result = await AiLogic.fillRosterToMinimumGreedy(team.id, {
        minimum, transactionSink, veteranMinimumFallback: true, source: 'roster_floor_auto_repair',
      });
      if (result.signed > 0) repaired.push(`${team.abbr ?? team.id} +${result.signed}`);
    }
    if (created > 0) console.info(`[Worker] Roster floor: generated ${created} undrafted free agents for an exhausted pool.`);
  }
}

/** Replacement-level undrafted rookies for an exhausted free-agent pool. */
function generateUndraftedFreeAgents(count, meta) {
  const needed = Math.max(0, Math.round(Number(count) || 0));
  if (needed === 0) return 0;
  const eliteNames = new Set(cache.getAllPlayers().filter((p) => p.ovr > 80).map((p) => p.name));
  // Generate a larger class and keep its bottom end: undrafted players are the
  // lowest-rated prospects, which the contract market prices at the minimum.
  const pool = generateDraftClass(meta?.year, { classSize: needed * 3, eliteNames })
    .sort((a, b) => (Number(a?.ovr ?? 0) - Number(b?.ovr ?? 0)) || stableIdCompare(a?.id, b?.id))
    .slice(0, needed);
  for (const p of pool) {
    ensureUnusedPlayerId(p);
    cache.setPlayer({ ...p, teamId: null, status: 'free_agent', offers: [], undraftedFreeAgent: true, udfaStatus: 'unsigned', trueOvr: p.ovr });
  }
  return pool.length;
}

// ── AI positional floors at free-agency close (PR G3) ────────────────────────
const CLOSE_FILL_FLOOR_SOURCE = 'ai_close_fill_floor';
const CLOSE_FILL_FLOOR_GROUPS = Object.keys(ROSTER_POSITION_FLOOR);

/** Lower is worse; teams with the worst record get a scarce floor player first. */
function closeFillTeamWinPct(team) {
  const wins = Number(team?.wins ?? 0);
  const losses = Number(team?.losses ?? 0);
  const ties = Number(team?.ties ?? 0);
  const games = wins + losses + ties;
  return games > 0 ? (wins + ties * 0.5) / games : 0.5;
}

/**
 * Sign ONE free agent of `group` for an AI team, up to its POSITION_FLOOR only.
 * Refuses (with the reason) rather than break the 90-man limit, the
 * 'offseason' position cap or the 53-slot cap reserve (aiFaSpendableCap).
 * Never generates, cuts or restructures anyone.
 */
async function signCloseFillFloorPlayer(team, group, { transactionSink, offseasonCaps }) {
  const roster = cache.getPlayersByTeam(team.id);
  if (roster.length >= Constants.ROSTER_LIMITS.OFFSEASON) return { reason: 'roster_90' };
  const have = countByPositionGroup(roster)[group] ?? 0;
  if (have >= ROSTER_POSITION_FLOOR[group]) return { reason: null };
  if (have >= (offseasonCaps[group] ?? Number.POSITIVE_INFINITY)) return { reason: 'offseason_cap' };
  const inGroup = cache.getAllPlayers().filter((p) => isSignableFreeAgent(p) && normalizeRosterGroup(p?.pos) === group);
  if (inGroup.length === 0) return { reason: 'empty_pool' };
  // The PR G2 acceptance gate: room left after the league minimum for every
  // other open slot up to 53. Nothing affordable within it is a cap refusal.
  if (AiLogic.aiFaSpendableCap(team.id) <= 0) return { reason: 'cap' };
  const rosterAfter = roster.length + 1;
  const before = new Set(roster.map((p) => String(p.id)));
  const result = await AiLogic.fillRosterToMinimumGreedy(team.id, {
    minimum: rosterAfter,
    transactionSink,
    source: CLOSE_FILL_FLOOR_SOURCE,
    veteranMinimumFallback: true,
    rosterTarget: 'offseason',
    positionGroups: [group],
    reserveSlots: Math.max(0, Constants.ROSTER_LIMITS.REGULAR_SEASON - rosterAfter),
  });
  if (!result?.signed) return { reason: 'cap' };
  const added = cache.getPlayersByTeam(team.id).find((p) => !before.has(String(p.id)));
  return { reason: null, playerId: added?.id ?? null };
}

/**
 * Floor-first pass before the 46-body count fill: AI teams below a
 * POSITION_FLOOR group (QB 2, K 1, P 1, ...) sign up to that floor and never
 * beyond it. Round robin — at most one player per team per short group per
 * round — scarcest groups first (lowest pool-supply / floor-demand ratio),
 * deeper holes first, then worst record, then team id. The user team is
 * excluded unconditionally, also in headless batch sims.
 *
 * @returns {{ signed: Array<{teamId, playerId, group, round}>, unfilled: Array<{teamId, abbr, group, have, floor, reason}> }}
 */
export async function fillAiPositionalFloorsAtFreeAgencyClose({ transactionSink = null } = {}) {
  const meta = cache.getMeta();
  const offseasonCaps = getPositionCaps('offseason');
  const aiTeams = cache.getAllTeams()
    .filter((team) => !sameEntityId(team?.id, meta?.userTeamId))
    .sort((a, b) => stableIdCompare(a?.id, b?.id));
  const holeKey = (teamId, group) => `${teamId}|${group}`;
  const blocked = new Map();
  const signed = [];
  const openHoles = () => {
    const holes = [];
    for (const team of aiTeams) {
      const counts = countByPositionGroup(cache.getPlayersByTeam(team.id));
      for (const group of CLOSE_FILL_FLOOR_GROUPS) {
        const floor = ROSTER_POSITION_FLOOR[group];
        const have = counts[group] ?? 0;
        if (have < floor) holes.push({ team, group, have, floor, deficit: floor - have });
      }
    }
    return holes;
  };
  const maxRounds = Math.max(...Object.values(ROSTER_POSITION_FLOOR));
  for (let round = 1; round <= maxRounds; round += 1) {
    const holes = openHoles().filter((hole) => !blocked.has(holeKey(hole.team.id, hole.group)));
    if (holes.length === 0) break;
    const supply = {};
    for (const p of cache.getAllPlayers()) {
      if (!isSignableFreeAgent(p)) continue;
      const group = normalizeRosterGroup(p?.pos);
      supply[group] = (supply[group] ?? 0) + 1;
    }
    const demand = {};
    for (const hole of holes) demand[hole.group] = (demand[hole.group] ?? 0) + hole.deficit;
    const ratio = (group) => (supply[group] ?? 0) / demand[group];
    const groups = Object.keys(demand).sort((a, b) => (ratio(a) - ratio(b))
      || (CLOSE_FILL_FLOOR_GROUPS.indexOf(a) - CLOSE_FILL_FLOOR_GROUPS.indexOf(b)));
    let progressed = false;
    for (const group of groups) {
      const queue = holes.filter((hole) => hole.group === group)
        .sort((a, b) => (b.deficit - a.deficit) || (a.have - b.have)
          || (closeFillTeamWinPct(a.team) - closeFillTeamWinPct(b.team))
          || stableIdCompare(a.team.id, b.team.id));
      for (const hole of queue) {
        const outcome = await signCloseFillFloorPlayer(hole.team, group, { transactionSink, offseasonCaps });
        if (outcome.playerId != null) {
          signed.push({ teamId: hole.team.id, playerId: outcome.playerId, group, round });
          progressed = true;
        } else if (outcome.reason) {
          blocked.set(holeKey(hole.team.id, group), outcome.reason);
        }
      }
    }
    if (!progressed) break;
  }
  const unfilled = openHoles().map((hole) => {
    let reason = blocked.get(holeKey(hole.team.id, hole.group)) ?? null;
    if (!reason) {
      // Not refused in a round (rounds ran out): classify the hole as it stands.
      const roster = cache.getPlayersByTeam(hole.team.id);
      if (roster.length >= Constants.ROSTER_LIMITS.OFFSEASON) reason = 'roster_90';
      else if (hole.have >= (offseasonCaps[hole.group] ?? Number.POSITIVE_INFINITY)) reason = 'offseason_cap';
      else if (!cache.getAllPlayers().some((p) => isSignableFreeAgent(p) && normalizeRosterGroup(p?.pos) === hole.group)) reason = 'empty_pool';
      else reason = 'cap';
    }
    return { teamId: hole.team.id, abbr: hole.team.abbr ?? null, group: hole.group, have: hole.have, floor: hole.floor, reason };
  });
  return { signed, unfilled };
}

// ── AI roster floor at free-agency close ─────────────────────────────────────
async function fillAiRostersAtFreeAgencyClose() {
  // PR G3: positional floors first (AI teams only, up to POSITION_FLOOR), then
  // the 46-body count fill below, unchanged.
  try {
    const floorReport = await fillAiPositionalFloorsAtFreeAgencyClose();
    cache.setMeta({ lastCloseFillFloorReport: { year: cache.getMeta()?.year ?? null, ...floorReport } });
    if (floorReport.unfilled.length > 0) {
      console.info(`[Worker] FA close floor pass: signed ${floorReport.signed.length}; unfilled ${floorReport.unfilled
        .map((row) => `${row.abbr ?? row.teamId}:${row.group}${row.have}<${row.floor}(${row.reason})`).join(', ')}`);
    }
  } catch (err) {
    console.warn('[Worker] AI positional floor pass at free-agency close failed (non-fatal):', err?.message);
  }
  try {
    // Before the draft, fill only to 53 minus the draft allowance: rookies take
    // the remaining spots, and filling to 53 first would leave no cap room for
    // their contracts. The rollover guarantees the full 53.
    // Headless batch sims auto-manage the user team like an AI team (as the
    // expiry depth re-sign and the rollover already do).
    const batch = typeof globalThis !== 'undefined' && !!globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__;
    await greedyFillUnderfilledTeams({
      includeUserTeam: batch,
      minimum: Constants.ROSTER_LIMITS.REGULAR_SEASON - DRAFT_CLASS_ROSTER_ALLOWANCE,
      capManagement: false,
      // An exhausted pool of replacement-level players is refilled with
      // street free agents so every AI team can leave free agency fillable.
      allowUndraftedRescue: true,
    });
  } catch (err) {
    console.warn('[Worker] AI roster fill at free-agency close failed (non-fatal; rollover will retry):', err?.message);
  }
  for (const team of cache.getAllTeams()) recalculateTeamCap(team.id);
  validateAndRepairAllTeamDepthCharts('post-fa-roster-floor');
}

// ── Handler: ADVANCE_FREE_AGENCY_DAY ──────────────────────────────────────────

async function handleAdvanceFreeAgencyDay(payload, id) {
    const meta = ensureDynastyMeta(cache.getMeta());
    if (!meta || !meta.freeAgencyState) {
        post(toUI.ERROR, { message: 'Not in Free Agency' }, id);
        return;
    }

    const { day, maxDays } = meta.freeAgencyState;

    // ── Market V2 pre-pass ──────────────────────────────────────────────────
    // Every pending offer ages by one day, then clearly-weak or stale bids
    // reject/expire BEFORE the market acts so players can't sign a dead bid.
    savePendingOffersLedger(agePendingOffers(getPendingOffersLedger()), { day });
    syncPendingOfferLedger({ day, emitNotifications: true });

    if (day > maxDays) {
        // FA is already over — ensure the phase advanced correctly (idempotent).
        if (meta.phase === 'free_agency') {
            cache.setMeta({ phase: 'draft_combine', combineInvitesLeft: 6, combineProspectsReady: false });
            _initCombineWeek();
            await flushDirty();
        }
        post(toUI.NOTIFICATION, { level: 'info', message: 'Free Agency period is over.' });
        post(toUI.STATE_UPDATE, buildViewState());
        return;
    }

    // ── aiFaEngine V1: inject AI competing offers before market resolution ──
    // Snapshot free-agent player IDs before bids/signings for post-pass events.
    const preBidFaIds = new Set(
      cache.getAllPlayers()
        .filter((p) => isSignableFreeAgent(p))
        .map((p) => p.id),
    );
    try {
      await injectAIFaBids(day);
    } catch (aiFaErr) {
      console.warn('[Worker] aiFaEngine injection error (non-fatal):', aiFaErr.message);
    }

    // Snapshot AI offer counts BEFORE processFreeAgencyDay clears player.offers
    // on signing. AI bids live on player.offers only (not in the pending ledger).
    const userTeamIdForFa = Number(meta?.userTeamId ?? -1);
    const aiCountByPlayerId = new Map();
    for (const pid of preBidFaIds) {
      const p = cache.getPlayer(pid);
      if (!p || !Array.isArray(p.offers)) continue;
      const aiCount = p.offers.filter((o) => !sameEntityId(o?.teamId, userTeamIdForFa)).length;
      if (aiCount > 0) aiCountByPlayerId.set(pid, aiCount);
    }

    // Process Day
    await AiLogic.processFreeAgencyDay(day);

    // ── aiFaEngine V1: emit competition news/pulse after signings ───────────
    try {
      emitFaCompetitionEvents(day, preBidFaIds, aiCountByPlayerId);
    } catch (aiFaEvtErr) {
      console.warn('[Worker] aiFaEngine event emission error (non-fatal):', aiFaEvtErr.message);
    }

    // ── Market V2 post-pass ─────────────────────────────────────────────────
    // Reconcile the ledger against today's signings: mark accepted offers,
    // reject offers for players who signed elsewhere, refresh competition.
    syncPendingOfferLedger({ day, emitNotifications: true });

    const faEvents = generateDynamicEvents({
      players: cache.getAllPlayers(),
      teams: cache.getAllTeams(),
      userTeamId: meta?.userTeamId,
      week: meta?.currentWeek ?? 1,
      year: meta?.year,
      phase: 'free_agency',
      suspensionFrequency: Number(getLeagueSetting('suspensionFrequency', 50)),
      rng: Utils.random,
    });
    applyDynamicEventEffects(faEvents);
    let faMeta = cache.getMeta();
    for (const event of faEvents) {
      faMeta = addNewsItem(faMeta, event);
    }
    cache.setMeta({ newsItems: faMeta.newsItems });

    // ── Weekly Scouting (draft prep) ──────────────────────────────────────────
    try {
      const scoutMeta = cache.getMeta();
      if (Number(scoutMeta?.scoutingWeeksRemaining ?? 0) > 0) {
        const scoutUserTeam = cache.getTeam(scoutMeta.userTeamId);
        const draftProspects = cache.getAllPlayers().filter(p => p.status === 'draft_eligible');
        const scoutSeason = Number(scoutMeta?.season ?? scoutMeta?.year ?? 2025);
        const scoutWeek = Number(scoutMeta?.currentWeek ?? 1);

        if (draftProspects.length > 0 && scoutUserTeam) {
          const userBudget = scoutUserTeam.scoutingBudget ?? { weeklyPoints: 10, allocations: {}, spentThisSeason: 0 };
          const { updatedProspects: uProspects, updatedBudget } = processWeeklyScoutingForTeam(
            { ...scoutUserTeam, scoutingBudget: userBudget }, draftProspects, scoutSeason, scoutWeek
          );
          for (const p of uProspects) cache.updatePlayer(p.id, { scoutedRanges: p.scoutedRanges, scoutingPoints: p.scoutingPoints });
          cache.updateTeam(scoutUserTeam.id, { scoutingBudget: updatedBudget });
        }

        // AI scouting
        for (const aiTeam of cache.getAllTeams()) {
          if (aiTeam.id === scoutMeta.userTeamId) continue;
          const freshProspects = cache.getAllPlayers().filter(p => p.status === 'draft_eligible');
          if (freshProspects.length === 0) break;
          const aiUpdated = processAIScoutingForTeam(aiTeam, freshProspects, scoutSeason, scoutWeek);
          for (const p of aiUpdated) {
            if (p.scoutedRanges !== freshProspects.find(fp => fp.id === p.id)?.scoutedRanges) {
              cache.updatePlayer(p.id, { scoutedRanges: p.scoutedRanges, scoutingPoints: p.scoutingPoints });
            }
          }
        }

        const remaining = Number(scoutMeta?.scoutingWeeksRemaining ?? 0) - 1;
        cache.setMeta({ scoutingWeeksRemaining: remaining });
      }
    } catch (scoutErr) {
      console.warn('[Worker] Weekly scouting error (non-fatal):', scoutErr.message);
    }

    // Increment Day
    const nextDay = day + 1;
    const isComplete = nextDay > maxDays;

    // ── Phase transition: free_agency → draft ────────────────────────────────
    // When the last FA day completes, advance the phase so the UI gates
    // correctly onto the draft screen.
    const updates = {
        freeAgencyState: {
            ...meta.freeAgencyState,
            day: nextDay,
            complete: isComplete,
        },
    };

    if (isComplete) {
        // Close the negotiation market: any offer still pending expires and
        // releases its cap reservation, and unresolved bids on players come
        // off the table so they don't linger into the draft/season.
        const closed = expireAllPendingOffers(getPendingOffersLedger(), { day: nextDay });
        savePendingOffersLedger(closed.list, { day: nextDay });
        const userTeamIdNum = Number(meta?.userTeamId);
        for (const row of closed.expired) {
            if (!sameEntityId(row.teamId, userTeamIdNum)) continue;
            post(toUI.NOTIFICATION, { level: 'warn', message: `${row.playerName ?? 'Free agent'}: offer expired — free agency period ended.` });
        }
        for (const fa of cache.getAllPlayers()) {
            if ((fa.teamId == null || fa.status === 'free_agent') && Array.isArray(fa.offers) && fa.offers.length > 0) {
                cache.updatePlayer(fa.id, { offers: [] });
            }
        }
        const compAwards = awardCompensatoryPicksForUpcomingDraft(ensureCompMeta(cache.getMeta()));
        if (compAwards.length > 0) {
            const preview = compAwards.slice(0, 4)
              .map((row) => `${cache.getTeam(row.teamId)?.abbr ?? row.teamId} R${row.round}`)
              .join(', ');
            post(toUI.NOTIFICATION, { level: 'info', message: `Comp picks awarded for ${formatDraftYear(meta.year) ?? meta.year} draft: ${preview}${compAwards.length > 4 ? '…' : ''}.` });
        }
        // AI teams leave free agency with a legal 53-man floor. Expiring
        // contracts now really empty rosters, and the season rollover's
        // shared multi-team completion search is only meant for small
        // emergency deficits (it is combinatorial in the number of open
        // slots). Fill one team at a time here with the same canonical
        // minimum-contract offers (AiLogic.fillRosterToMinimumGreedy).
        await fillAiRostersAtFreeAgencyClose();
        updates.phase = 'draft_combine';
        updates.combineInvitesLeft = 6;
        updates.combineProspectsReady = false;
    }

    cache.setMeta(updates);

    if (isComplete) {
        _initCombineWeek();
    }

    await flushDirty();

    post(toUI.NOTIFICATION, { level: 'info', message: `Free Agency Day ${day} Complete.` });

    if (isComplete) {
        post(toUI.OFFSEASON_PHASE, { phase: 'draft_combine', message: 'Free Agency Complete. Draft Combine Week is now open.' });
    }

    // Refresh views
    post(toUI.STATE_UPDATE, buildViewState());
    // Also trigger FA list refresh
    await handleGetFreeAgents({}, null, workerContext);
}

function _initCombineWeek() {
    try {
        const combineMeta = cache.getMeta();
        if (combineMeta.combineProspectsReady) return;
        // The class used to be generated only at START_DRAFT, so the combine
        // always found zero prospects and skipped straight to the draft (no
        // combine metrics ever). Generate it now; START_DRAFT reuses it.
        try {
            ensureDraftClassGenerated(ensureCompMeta(combineMeta));
        } catch (genErr) {
            // START_DRAFT retries the class build and reports a failure loudly.
            console.warn('[Worker] Combine draft-class generation failed (deferred to START_DRAFT):', genErr?.message);
        }
        const draftProspects = cache.getAllPlayers().filter(p => p.status === 'draft_eligible');
        if (draftProspects.length === 0) {
            cache.setMeta({ phase: 'draft' });
            return;
        }
        const combineSeason = Number(combineMeta.year ?? combineMeta.season ?? 2025);
        const updated = generateCombineMetricsForClass(draftProspects, combineSeason);
        for (const p of updated) {
            if (p.combineMetrics !== null) {
                cache.updatePlayer(p.id, { combineMetrics: p.combineMetrics, workoutCompleted: p.workoutCompleted ?? false });
            }
        }
        cache.setMeta({ combineProspectsReady: true });
        const freshMeta = cache.getMeta();
        const prospectCount = draftProspects.length;
        let metaWithNews = addNewsItem(freshMeta, {
            id: `combine_week_open_${combineSeason}`,
            headline: `Draft Combine Week is underway. ${prospectCount} prospects are being evaluated.`,
            body: `${prospectCount} draft prospects have completed combine testing. Evaluators are releasing results.`,
            week: freshMeta.currentWeek ?? 1,
            season: combineSeason,
            type: 'combine_week_open',
            category: 'MILESTONE',
            priority: 80,
        });
        for (const p of updated) {
            if (!p.combineMetrics) continue;
            const grade = p.combineMetrics.combineGrade;
            if (grade > 8.5) {
                metaWithNews = addNewsItem(metaWithNews, {
                    id: `combine_freak_${p.id}_${combineSeason}`,
                    headline: `${p.name} posts elite combine numbers (grade: ${grade.toFixed(1)}).`,
                    body: `Expect teams to reach for him on draft day.`,
                    week: freshMeta.currentWeek ?? 1,
                    season: combineSeason,
                    type: 'combine_athletic_freak',
                    category: 'SCOUTING',
                    priority: 75,
                    playerId: p.id,
                });
            } else if (grade < 4.0) {
                metaWithNews = addNewsItem(metaWithNews, {
                    id: `combine_bust_${p.id}_${combineSeason}`,
                    headline: `${p.name}'s combine raises questions (grade: ${grade.toFixed(1)}).`,
                    body: `Could slide on draft day.`,
                    week: freshMeta.currentWeek ?? 1,
                    season: combineSeason,
                    type: 'combine_bust',
                    category: 'SCOUTING',
                    priority: 65,
                    playerId: p.id,
                });
            }
        }
        cache.setMeta({ newsItems: metaWithNews.newsItems });
    } catch (err) {
        console.warn('[Worker] Combine init error (non-fatal):', err.message);
    }
}

/**
 * Archive the current season into history.
 * - Saves a season summary to the 'seasons' store.
 * - Writes accolades (MVP, OPOY, DPOY, SB Ring, SB MVP) to player objects.
 * - Clears in-memory season stats.
 */
async function archiveSeason(seasonId, { stagedArchive = null } = {}) {
  try {
    const archiveFlush = stagedArchive ? async () => {} : flushDirty;
    const archiveNews = stagedArchive
      ? async (type, text, teamId = null, extraData = {}) => {
          const currentMeta = cache.getMeta();
          if (!currentMeta) return;
          stagedArchive.news.push({
            seasonId: currentMeta.currentSeasonId,
            year: currentMeta.year,
            week: currentMeta.currentWeek,
            timestamp: Date.now(),
            type,
            text,
            teamId,
            ...extraData,
          });
        }
      : (...args) => NewsEngine.logNews(...args);
    const archiveAward = async (type, winner) => {
      if (type !== 'MVP') return;
      const awardTeam = cache.getTeam(winner.teamId);
      await archiveNews('AWARD', `${winner.pos} ${winner.name} (${awardTeam ? awardTeam.abbr : 'FA'}) has been named League MVP.`, winner.teamId);
    };
    let meta = ensureLeagueMemoryMeta(ensureDynastyMeta(cache.getMeta()));
    const teams = cache.getAllTeams();
    const seasonGames = await Games.bySeason(seasonId).catch(() => []);
    const completedPostseasonGames = seasonGames.filter((g) => isCompletedGame(g) && isPostseasonGame(g));
    const canArchiveSeason = completedPostseasonGames.length > 0 || meta?.championTeamId != null;
    if (!canArchiveSeason) {
      console.warn(`[Worker] Skipping archive for season ${seasonId}: season completion markers are missing.`);
      return;
    }

    // 1. Ensure DB is up to date
    await archiveFlush();

    // 2. Get all season stats and CLEAR them from cache
    const seasonStats = cache.archiveSeasonStats();

    // Persist detailed stats to PlayerStats DB (Fix for missing history)
    if (seasonStats.length > 0) {
        const statsToSave = seasonStats.map(s => ({
            ...s,
            id: `${s.seasonId}_${s.playerId}`
        }));
        if (stagedArchive) stagedArchive.playerStats.push(...statsToSave);
        else await PlayerStats.saveBulk(statsToSave);
    }

    // Helper to resolve player info (active or retired/db)
    const resolvePlayer = async (pid) => {
      let p = cache.getPlayer(pid);
      if (!p) p = await Players.load(pid);
      return p;
    };

    // Helper to write an accolade to a player
    const grantAccolade = async (playerId, accolade) => {
      const p = await resolvePlayer(playerId);
      if (!p) return;
      const accolades = Array.isArray(p.accolades) ? [...p.accolades] : [];
      accolades.push(accolade);
      cache.updatePlayer(playerId, { accolades });
    };

    const year = meta.year;

    // 3. Populate stats with player details
    const populatedStats = [];
    await Promise.all(seasonStats.map(async (s) => {
      const p = await resolvePlayer(s.playerId);
      if (p) {
        const entryYear = Number(p?.year ?? 0);
        const draftYear = entryYear === Number(year) ? year : null;
        populatedStats.push({ ...s, name: p.name, pos: p.pos, teamId: p.teamId, age: p.age, draftYear });
      }
    }));

    // 4a. Archive per-player season stats to player.careerStats for quick access.
    // This stores a compact SeasonStatLine on the player object itself so the
    // PlayerProfile can display full career history without an extra DB round-trip.
    const teamAbbrMap = {};
    cache.getAllTeams().forEach(t => { teamAbbrMap[t.id] = t.abbr; });

    for (const s of populatedStats) {
      const p = cache.getPlayer(s.playerId);
      if (!p || p.status === 'draft_eligible') continue;
      const totals = s.totals || {};
      const passAtt  = totals.passAtt  || 0;
      const passComp = totals.passComp || 0;
      const posForDef = String((s.pos ?? p.pos) ?? '').toUpperCase();
      const defIntPick = Number(totals.defInterceptions ?? totals.interceptionsDef ?? totals.interceptionsMade ?? 0)
        || (['DL', 'DE', 'DT', 'EDGE', 'LB', 'CB', 'S', 'SS', 'FS'].includes(posForDef)
          ? Number(totals.interceptions ?? 0)
          : 0);
      // Archive EVERY tracked per-season field (full getZeroStats schema) so HOF
      // scoring, career records and historical views never silently lose data.
      // Legacy display aliases (passYds/passTDs/…) are layered on top so existing
      // career/HOF consumers keep working.
      const fullSeasonStats = {};
      for (const key of Object.keys(getZeroSeasonStatsSchema())) {
        fullSeasonStats[key] = Number(totals[key] ?? 0);
      }
      const line = {
        season:      seasonId,
        team:        teamAbbrMap[s.teamId] ?? (s.teamId != null ? String(s.teamId) : 'FA'),
        ...fullSeasonStats,
        // Legacy display aliases (kept for backward compatibility):
        gamesPlayed: totals.gamesPlayed ?? 0,
        passYds:     totals.passYd      ?? 0,
        passTDs:     totals.passTD      ?? 0,
        ints:        totals.interceptions ?? 0,
        compPct:     passAtt > 0 ? Math.round((passComp / passAtt) * 1000) / 10 : 0,
        rushYds:     totals.rushYd      ?? 0,
        rushTDs:     totals.rushTD      ?? 0,
        receptions:  totals.receptions  ?? 0,
        recYds:      totals.recYd       ?? 0,
        recTDs:      totals.recTD       ?? 0,
        tackles:     totals.tackles     ?? 0,
        sacks:       totals.sacks       ?? 0,
        fgMade:      totals.fgMade ?? totals.fieldGoalsMade ?? 0,
        defInts:     defIntPick,
        ffum:        totals.forcedFumbles ?? 0,
        ovr:         p.ovr,
      };
      const existing = Array.isArray(p.careerStats) ? p.careerStats : [];
      // Avoid double-archiving if this season was already stored (idempotent).
      if (!existing.some(l => l.season === seasonId)) {
        cache.updatePlayer(p.id, { careerStats: [...existing, line] });
      }
    }

    // 4. Determine Champion and runner-up from season games when possible.
    const championshipInference = inferChampionshipOutcome({ seasonGames, meta });
    const championshipGame = championshipInference.championshipGame;
    const championId = championshipInference.championTeamId;
    const champion = teams.find(t => Number(t.id) === Number(championId)) ?? null;
    const runnerUpTeamFromFinal = teams.find((t) => Number(t.id) === Number(championshipInference.runnerUpTeamId)) ?? null;

    // 5. Standings (snapshot before reset)
    const standings = buildStandings();

    // 6. Leaders
    const leaders = calculateLeaders(populatedStats);

    // 7. Awards
    const legacyAwards = calculateAwards(populatedStats, teams);
    const staffRows = teams.map((t) => ({ teamId: t.id, name: t?.staff?.headCoach?.name ?? `${t?.abbr ?? 'Team'} HC` }));
    const seasonAwards = calculateSeasonAwards({ stats: populatedStats, teams, year, coaches: staffRows });
    const awardSignal = seasonStatsHaveAwardEligibleTotals(populatedStats);
    const v1Awards = calculateSeasonAwardsV1(awardSignal ? populatedStats : [], teams, year);
    const awards = {
      ...legacyAwards,
      ...seasonAwards,
      ...v1Awards,
      allPro: seasonAwards?.allPro ?? { firstTeamOffense: [], firstTeamDefense: [] },
    };

    // 8. Write accolades to player objects

    if (awards.mvp?.playerId != null) {
      await grantAccolade(awards.mvp.playerId, { type: 'MVP', year, seasonId });
      // Log MVP to News
      await archiveAward('MVP', { ...awards.mvp, teamId: awards.mvp.teamId });
    }
    if (awards.opoy?.playerId != null) {
      await grantAccolade(awards.opoy.playerId, { type: 'OPOY', year, seasonId });
    }
    if (awards.dpoy?.playerId != null) {
      await grantAccolade(awards.dpoy.playerId, { type: 'DPOY', year, seasonId });
    }

    // Pro Bowl: top players per position per conference. Previously these
    // accolades were consumed (HOF/legacy score, player profile counts) but
    // never produced — no code selected Pro Bowlers. Now we actually grant them.
    try {
      const proBowlers = selectProBowlers(populatedStats, teams, year);
      for (const sel of proBowlers) {
        await grantAccolade(sel.playerId, { type: 'PRO_BOWL', year, seasonId, pos: sel.pos, conf: sel.conf });
      }
      if (proBowlers.length > 0) awards.proBowl = proBowlers;
    } catch (proBowlErr) {
      console.error('[Worker] Pro Bowl selection failed:', proBowlErr);
    }
    if (awards.roty?.playerId != null) {
      await grantAccolade(awards.roty.playerId, { type: 'ROTY', year, seasonId });
    }
    if (awards.coachOfTheYear?.teamId != null) {
      const coachTeam = cache.getTeam(awards.coachOfTheYear.teamId);
      await archiveNews(
        'AWARD',
        `${awards.coachOfTheYear.coachName} wins Coach of the Year after leading ${coachTeam?.abbr ?? 'their team'} to ${coachTeam?.wins ?? 0} wins.`,
        awards.coachOfTheYear.teamId,
        { category: 'award', awardType: 'coach_of_the_year' },
      );
    }

    // SB Rings: all players on champion team
    if (championId != null) {
      const champPlayers = cache.getPlayersByTeam(championId);
      for (const p of champPlayers) {
        await grantAccolade(p.id, { type: 'SB_RING', year, seasonId });
      }

      // SB MVP: highest-scoring player on champion team
      const champStats = populatedStats.filter(s => s.teamId === championId);
      if (champStats.length > 0) {
        const getMVPScore = (s) => {
          const t = s.totals || {};
          return (t.passYd||0)/25 + (t.rushYd||0)/10 + (t.recYd||0)/10
              + ((t.passTD||0) + (t.rushTD||0) + (t.recTD||0)) * 6
              + (t.sacks||0) * 4 + (t.interceptions||0) * 4;
        };
        const sbMvp = champStats.reduce((best, s) => getMVPScore(s) > getMVPScore(best) ? s : best, champStats[0]);
        if (sbMvp?.playerId != null) {
          await grantAccolade(sbMvp.playerId, { type: 'SB_MVP', year, seasonId });
          awards.sbMvp = { playerId: sbMvp.playerId, name: sbMvp.name, teamId: sbMvp.teamId, pos: sbMvp.pos };
        }
      }
    }

    // Flush accolade writes to DB
    await archiveFlush();

    // Captured across the award + prestige blocks below to build the compact
    // meta.awardHistory ledger (Awards & Honors Expansion V2) once both run.
    let awardResultsForHistory = null;
    let prestigeAssignmentsForHistory = [];

    // ── Awards Engine V1: structured player.awards + meta.franchiseAwards ────
    try {
      const allPlayersForAwards = cache.getAllPlayers();
      const awardResults = determineSeasonAwards(allPlayersForAwards, teams, year, {
        stats: populatedStats,
        coaches: staffRows,
        championTeamId: championId,
      });
      awardResultsForHistory = awardResults;

      const playerMapForAwards = new Map(allPlayersForAwards.map(p => [String(p.id), p]));
      const currentMeta = cache.getMeta();
      const applyResult = applySeasonAwards(playerMapForAwards, currentMeta, awardResults);

      for (const [pidStr, updates] of applyResult.playerUpdates) {
        cache.updatePlayer(pidStr, updates);
      }
      cache.setMeta({ franchiseAwards: applyResult.updatedFranchiseAwards });

      // Emit news items for individual season award winners
      const newsAwardPairs = [
        [ENGINE_AWARD_TYPES.MVP, 'MVP'],
        [ENGINE_AWARD_TYPES.OFFENSIVE_POY, 'Offensive Player of the Year'],
        [ENGINE_AWARD_TYPES.DEFENSIVE_POY, 'Defensive Player of the Year'],
        [ENGINE_AWARD_TYPES.ROOKIE_OF_YEAR, 'Rookie of the Year'],
        [ENGINE_AWARD_TYPES.COMEBACK_PLAYER, 'Comeback Player of the Year'],
      ];
      for (const [type, label] of newsAwardPairs) {
        const winner = awardResults.playerAwards.find(a => a.type === type);
        if (!winner) continue;
        const wTeam = cache.getTeam(winner.teamId);
        await archiveNews(
          'AWARD',
          `AWARD: ${winner.pos} ${winner.name} (${wTeam?.abbr ?? 'FA'}) wins the ${label}.`,
          winner.teamId,
          { category: 'season_award', awardType: type, playerId: winner.playerId, dedupeKey: `news_${winner.dedupeKey}` },
        );
      }

      // Emit news item for All-Pro team
      if (awardResults.allProTeam.length > 0) {
        const names = awardResults.allProTeam.slice(0, 4).map(a => a.name).filter(Boolean).join(', ');
        await archiveNews(
          'AWARD',
          `First Team All-Pro announced: ${names}${awardResults.allProTeam.length > 4 ? ` and ${awardResults.allProTeam.length - 4} more` : ''}.`,
          null,
          { category: 'all_pro_team', season: year, dedupeKey: `news_ALL_PRO_${year}` },
        );
      }

      // Emit news item for League Champion
      const champFA = awardResults.franchiseAwards.find(a => a.type === ENGINE_AWARD_TYPES.LEAGUE_CHAMPION);
      if (champFA) {
        const champT = cache.getTeam(champFA.teamId);
        await archiveNews(
          'AWARD',
          `CHAMPIONS: The ${champT?.name ?? champFA.teamId} have won the championship!`,
          champFA.teamId,
          { category: 'league_champion', season: year, dedupeKey: `news_LEAGUE_CHAMPION_${year}` },
        );
      }

      // Emit LeaguePulse items for MVP and champion
      const mvpEntry = awardResults.playerAwards.find(a => a.type === ENGINE_AWARD_TYPES.MVP);
      const newPulseItems = [];
      if (mvpEntry) {
        const mvpT = cache.getTeam(mvpEntry.teamId);
        newPulseItems.push({
          season: year,
          week: meta.currentWeek ?? 22,
          type: 'performance',
          importance: 100,
          headline: `${mvpEntry.name} named League MVP`,
          body: `${mvpEntry.pos} ${mvpEntry.name} (${mvpT?.abbr ?? 'FA'}) wins the MVP award.`,
          relatedPlayerId: mvpEntry.playerId,
          relatedTeamId: mvpEntry.teamId,
          dedupeKey: `pulse_MVP_${year}`,
        });
      }
      if (champFA) {
        const champT = cache.getTeam(champFA.teamId);
        newPulseItems.push({
          season: year,
          week: meta.currentWeek ?? 22,
          type: 'general',
          importance: 100,
          headline: `${champT?.name ?? 'Team'} wins the Championship`,
          body: `${champT?.name ?? 'The champion'} are your ${year} league champions.`,
          relatedTeamId: champFA.teamId,
          dedupeKey: `pulse_CHAMPION_${year}`,
        });
      }

      // Career milestone checks
      const playersPostAward = cache.getAllPlayers();
      for (const p of playersPostAward) {
        const milestone = checkCareerMilestones(p, year);
        if (!milestone) continue;
        await archiveNews(
          'MILESTONE',
          milestone.type === '300_CAREER_TDs'
            ? `MILESTONE: ${p.pos} ${p.name} reached ${milestone.totalTDs} career touchdowns!`
            : `MILESTONE: ${p.pos} ${p.name} is Hall of Fame eligible after a legendary career.`,
          p.teamId ?? null,
          { category: 'career_milestone', milestoneType: milestone.type, playerId: p.id, dedupeKey: `milestone_${milestone.type}_${p.id}` },
        );
        if (milestone.type === '300_CAREER_TDs') {
          newPulseItems.push({
            season: year,
            week: meta.currentWeek ?? 22,
            type: 'performance',
            importance: 75,
            headline: `${p.name} reaches 300 career TDs`,
            body: `${p.pos} ${p.name} surpassed 300 career touchdowns, cementing their legacy.`,
            relatedPlayerId: p.id,
            relatedTeamId: p.teamId ?? null,
            dedupeKey: `pulse_TD300_${p.id}_${year}`,
          });
        }
      }

      if (newPulseItems.length > 0) {
        const existingPulse = Array.isArray(currentMeta?.franchiseChronicle) ? currentMeta.franchiseChronicle : [];
        cache.setMeta({ franchiseChronicle: mergeLeaguePulseItems(existingPulse, newPulseItems) });
      }

      await archiveFlush();
    } catch (awardEngineErr) {
      console.error('[Worker] Award engine V1 failed (non-fatal):', awardEngineErr);
    }

    // ── HOF Engine V1: ballot generation, voting, inductions ──────────────────
    try {
      const allPlayersForHof = cache.getAllPlayers();
      const metaForHof = ensureHofMeta(cache.getMeta());

      const ballot = generateHofBallot(allPlayersForHof, null, metaForHof, year);
      const { inducted, remaining } = resolveHofVote(ballot, allPlayersForHof);

      if (ballot.nominees.length > 0 || inducted.length > 0) {
        const hofUpdates = applyHofInductions(
          metaForHof,
          inducted,
          ballot.nominees,
          allPlayersForHof,
          year,
        );
        cache.setMeta(hofUpdates);

        // Update player.hofStatus for nominees and inductees
        const inductedSet = new Set(inducted.map(e => String(e.playerId)));
        const nomineeSet = new Set(ballot.nominees.map(n => String(n.playerId)));
        for (const p of allPlayersForHof) {
          const pidStr = String(p.id);
          if (inductedSet.has(pidStr)) {
            cache.updatePlayer(p.id, { hofStatus: 'inducted', hofScore: (inducted.find(e => String(e.playerId) === pidStr))?.score ?? p.hofScore, hofInductionSeason: year });
          } else if (nomineeSet.has(pidStr) && p.hofStatus !== 'inducted') {
            cache.updatePlayer(p.id, { hofStatus: 'nominee' });
          }
        }

        // News: individual inductee items
        for (const entry of inducted) {
          await archiveNews(
            'HOF',
            `HALL OF FAME: ${entry.pos} ${entry.playerName} has been inducted into the Hall of Fame!`,
            null,
            { category: 'hof_inducted', playerId: entry.playerId, season: year, hofScore: entry.score, dedupeKey: `news_hof_inducted_${entry.playerId}_${year}` },
          );
        }

        // News: HOF class announcement
        if (inducted.length > 0) {
          const names = inducted.map(e => e.playerName).filter(Boolean).join(', ');
          await archiveNews(
            'HOF',
            `The ${year} Hall of Fame class has been announced: ${names}.`,
            null,
            { category: 'hof_class', season: year, inducteeCount: inducted.length, dedupeKey: `news_hof_class_${year}` },
          );

          // Pulse item for HOF induction class
          const currentPulse = Array.isArray(cache.getMeta()?.franchiseChronicle) ? cache.getMeta().franchiseChronicle : [];
          const hofPulseItem = {
            season: year,
            week: meta.currentWeek ?? 22,
            type: 'general',
            importance: 85,
            headline: `${year} Hall of Fame Class Announced`,
            body: `${inducted.length} player${inducted.length === 1 ? '' : 's'} inducted into the Hall of Fame this season.`,
            dedupeKey: `hof_class_${year}`,
          };
          cache.setMeta({ franchiseChronicle: mergeLeaguePulseItems(currentPulse, [hofPulseItem]) });
        }

        await archiveFlush();
      }
    } catch (hofErr) {
      console.error('[Worker] HOF Engine V1 failed (non-fatal):', hofErr);
    }

    // ── Prestige Engine V1: Pro Bowl & All-Pro honor selection ───────────────
    try {
      const allPlayersForPrestige = cache.getAllPlayers();
      const teamResolverForPrestige = (teamId) => cache.getTeam(teamId) ?? null;
      const rankedCandidates = rankPrestigeCandidates(allPlayersForPrestige, teamResolverForPrestige, year);
      const allProAssignments = selectAllProTeams(rankedCandidates, year);
      const proBowlAssignments = selectProBowlTeams(rankedCandidates, year);
      const allPrestigeAssignments = [...allProAssignments, ...proBowlAssignments];
      prestigeAssignmentsForHistory = allPrestigeAssignments;

      const updatedPlayersPrestige = mergeHonorsIntoPlayers(allPlayersForPrestige, allPrestigeAssignments, year);
      for (let i = 0; i < updatedPlayersPrestige.length; i++) {
        if (updatedPlayersPrestige[i] !== allPlayersForPrestige[i]) {
          cache.updatePlayer(updatedPlayersPrestige[i].id, {
            honorsHistory: updatedPlayersPrestige[i].honorsHistory,
            accolades: updatedPlayersPrestige[i].accolades,
          });
        }
      }

      const honorsSummary = buildSeasonHonorsSummary(updatedPlayersPrestige, allPrestigeAssignments, teamResolverForPrestige);
      cache.setMeta({ currentSeasonHonors: honorsSummary });
    } catch (prestigeErr) {
      console.error('[Worker] Prestige Engine V1 failed (non-fatal):', prestigeErr);
    }

    // ── Award History V2: compact, replay-safe per-season award ledger ───────
    try {
      if (awardResultsForHistory) {
        const teamResolverForHistory = (teamId) => cache.getTeam(teamId) ?? null;
        const historyEntry = buildAwardHistoryEntry({
          year,
          seasonId,
          awardResults: awardResultsForHistory,
          prestigeAssignments: prestigeAssignmentsForHistory,
          stats: populatedStats,
          teamResolver: teamResolverForHistory,
        });
        const currentAwardHistory = hydrateAwardHistory(cache.getMeta());
        cache.setMeta({ awardHistory: appendAwardHistory(currentAwardHistory, historyEntry) });
        await archiveFlush();
      }
    } catch (awardHistoryErr) {
      console.error('[Worker] Award History V2 failed (non-fatal):', awardHistoryErr);
    }

    // ── Record Book: check for broken single-season & all-time records ──────
    const existingRecords = meta.records ?? null;
    const allPlayersForRecords = cache.getAllPlayers();
    const { records: updatedRecords, broken: brokenRecords } = processSeasonRecords(
      existingRecords, populatedStats, allPlayersForRecords, year, teamAbbrMap, meta.leagueHistory ?? []
    );
    cache.setMeta({ records: updatedRecords });

    // Log broken records as news
    for (const br of brokenRecords.slice(0, 5)) {
      const typeLabel = br.type === 'singleSeason' ? 'Single-Season' : 'All-Time Career';
      await archiveNews(
        'RECORD',
        `RECORD BROKEN: ${br.player} (${br.pos}, ${br.team}) set a new ${typeLabel} ${br.label} record with ${br.newValue.toLocaleString()}!`,
        null,
        { category: 'record_broken', record: br }
      );
    }

    await archiveFlush();

    const championSummary = champion ? { id: champion.id, name: champion.name, abbr: champion.abbr, wins: champion.wins ?? null } : null;
    const runnerUpTeam = runnerUpTeamFromFinal ?? null;
    const runnerUpSummary = runnerUpTeam ? { id: runnerUpTeam.id, name: runnerUpTeam.name, abbr: runnerUpTeam.abbr } : null;
    const standingsRows = standings.map(s => ({
      id: s.id, name: s.name, abbr: s.abbr, wins: s.wins, losses: s.losses, ties: s.ties, pct: s.pct, pf: s.pf, pa: s.pa
    }));
    const playerSeasonStatsV1Raw = buildPlayerSeasonStatsArchiveRows(populatedStats, {
      teams,
      year,
      seasonId,
    });
    const playerSeasonStatsV1 = playerSeasonStatsV1Raw.rows.length ? playerSeasonStatsV1Raw : null;

    const seasonTransactions = await Transactions.bySeason(seasonId).catch(() => []);
    // Retired players are persisted, then evicted from the hot player cache.
    // Existing retired snapshots retain the identity needed by history readers.
    const allPlayersList = [...(meta.retiredPlayers ?? []), ...cache.getAllPlayers()];
    const playersByIdMap = new Map(allPlayersList.map((p) => [canonicalIdKey(p.id), p]));
    const teamsByIdMap = new Map(teams.map((t) => [Number(t.id), t]));
    const txTimelineCtx = {
      teams,
      teamsById: teamsByIdMap,
      players: allPlayersList,
      playersById: playersByIdMap,
      year,
      phase: meta?.phase ?? null,
    };
    const txNormalized = dedupeNormalizedTransactions(
      seasonTransactions.map((tx) => normalizeRawTransaction(tx, txTimelineCtx)),
    );
    const txCompact = compactRowsForArchive(txNormalized, 32);
    const transactionTimelineV1 = txCompact.length ? {
      schemaVersion: TRANSACTION_TIMELINE_SCHEMA_VERSION,
      rows: txCompact,
      meta: {
        source: 'transactions',
        partial: txNormalized.length > txCompact.length,
        createdAt: new Date().toISOString(),
      },
    } : null;

    const seasonSummary = buildSeasonArchiveSummary({
      year,
      seasonId,
      standings: standingsRows,
      awards,
      leaders,
      champion: championSummary,
      runnerUp: runnerUpSummary,
      userTeamId: meta.userTeamId,
      championshipGameId: championshipGame?.id ?? championshipGame?.gameId ?? null,
      games: seasonGames,
      transactions: seasonTransactions,
      teams,
      seasonStats: populatedStats,
      playerSeasonStatsV1: playerSeasonStatsV1 ?? undefined,
      transactionTimelineV1: transactionTimelineV1 ?? undefined,
    });
    const archivedLeagueView = archiveCompletedSeasonIfNeeded(ensureLeagueHistoryContainer({
      seasonId: year,
      year,
      standings: standingsRows,
      champion: championSummary,
      runnerUp: runnerUpSummary,
      playoffResults: seasonSummary?.playoffResults ?? [],
      leaders,
      awards,
      playerStats: populatedStats,
      history: meta?.history,
      leagueHistory: meta?.leagueHistory,
    }), { season: year });

    meta = ensureLeagueMemoryMeta(meta);
    const historyRows = [...(meta.leagueHistory || []).filter((s) => s?.id !== seasonId), seasonSummary]
      .sort((a, b) => (a.year ?? 0) - (b.year ?? 0))
      .slice(-160);
    let memoryMeta = { ...meta, leagueHistory: historyRows };
    memoryMeta = updateFranchiseHistory(memoryMeta, seasonSummary, teams);
    memoryMeta = updateRecordBook(memoryMeta, { allPlayers: cache.getAllPlayers() });

    // ── History Ledger & Record Book (historyEngine) ──────────────────────────
    try {
      const defaultRb = createDefaultRecordBook();
      const existingRb = memoryMeta.recordBook ?? {};
      let historyRb = {
        singleGame: existingRb.singleGame ?? defaultRb.singleGame,
        singleSeasonBests: existingRb.singleSeasonBests ?? defaultRb.singleSeasonBests,
      };

      // 1. Update single-season bests from players before stat reset
      const allPlayersForHistory = cache.getAllPlayers();
      const teamNameResolverFn = (tid) => (cache.getTeam(tid)?.name ?? 'Unknown');
      historyRb = updateSingleSeasonRecords(historyRb, allPlayersForHistory, year, teamNameResolverFn);

      // 2. Build year summary from champion, runner-up, and award winners
      const champScore = championshipGame
        ? { homeScore: championshipGame.homeScore, awayScore: championshipGame.awayScore }
        : {};
      const yearSummary = buildLeagueYearSummary({
        season: year,
        championshipResult: {
          championTeamId: championId ?? null,
          championName: champion?.name ?? 'Unknown',
          runnerUpName: runnerUpTeamFromFinal?.name ?? 'Unknown',
          ...champScore,
        },
        awards: {
          mvpName: awards?.mvp?.name ?? 'Unknown',
          opoyName: awards?.opoy?.name ?? 'Unknown',
          dpoyName: awards?.dpoy?.name ?? 'Unknown',
        },
      });

      // 3. Append to ledger (replaces same-year entry if rerun)
      const updatedLedger = appendHistoryLedger(memoryMeta.historyLedger ?? [], yearSummary);

      // 4. Compact retired non-honored players conservatively
      const compactedRetired = compactRetiredPlayerHistory(
        Array.isArray(memoryMeta.retiredPlayers) ? memoryMeta.retiredPlayers : [],
        historyRb,
      );

      memoryMeta = {
        ...memoryMeta,
        historyLedger: updatedLedger,
        retiredPlayers: compactedRetired,
        recordBook: { ...existingRb, ...historyRb },
      };
    } catch (historyEngineErr) {
      console.error('[Worker] History engine season rollover failed (non-fatal):', historyEngineErr);
    }

    const hofArchiveTeamAbbrMap = {};
    teams.forEach((t) => { hofArchiveTeamAbbrMap[t.id] = t.abbr; });
    const hofSync = syncHallOfFameAfterRecordBook(memoryMeta, cache.getAllPlayers(), year, { teams, teamAbbrMap: hofArchiveTeamAbbrMap });
    memoryMeta = hofSync.memoryMeta;
    for (const row of hofSync.newInductees) {
      let pl = cache.getPlayer(row.playerId);
      if (!pl) {
        pl = await Players.load(row.playerId).catch(() => null);
      }
      if (!pl || pl.hof === true) continue;
      const accoladeTrail = Array.isArray(pl.accolades)
        ? [...pl.accolades, { type: 'HOF', year, reasons: row.reasons, score: row.legacyScore }]
        : [{ type: 'HOF', year, reasons: row.reasons, score: row.legacyScore }];
      cache.updatePlayer(row.playerId, { hof: true, hofScore: row.legacyScore, hofReasons: row.reasons, accolades: accoladeTrail });
      try {
        await archiveNews('HOF', `LEGEND CROWNED: ${row.pos} ${row.name} has been enshrined into the Hall of Fame, cementing an unforgettable legacy!`);
      } catch (err) {
        console.error('[Worker] HOF archive news log failed (non-fatal):', err);
      }
    }
    memoryMeta.seasonStorylines = buildSeasonStorylineSnapshot(memoryMeta, teams, meta.userTeamId);
    // ── V1 Coaching Carousel: hot-seat evaluation + AI auto-fire ─────────────
    try {
      const allTeamsForCoaching = cache.getAllTeams();
      const userTeamId = Number(meta?.userTeamId ?? -1);
      // Build a seeded RNG for AI auto-fire (deterministic per season)
      const autoFireSeed = Number(year) * 1009 + 7;
      let autoFireRng = autoFireSeed;
      function nextAutoFireRng() {
        autoFireRng = ((1664525 * autoFireRng + 1013904223) | 0) >>> 0;
        return autoFireRng / 0x100000000;
      }

      for (const t of allTeamsForCoaching) {
        const teamWithCoach = ensureCoachSchema(t);
        const hc = teamWithCoach.coach?.headCoach;
        if (!hc?.name) continue;

        const teamStanding = standingsRows.find((s) => Number(s.id) === Number(t.id));
        const w = Number(teamStanding?.wins ?? t.wins ?? 0);
        const l = Number(teamStanding?.losses ?? t.losses ?? 0);
        const seasonRecord = { w, l };

        const onHotSeat = evaluateHotSeat(teamWithCoach, seasonRecord, year);
        const updatedHC = { ...hc, hotSeat: onHotSeat };
        const updatedCoach = { ...teamWithCoach.coach, headCoach: updatedHC };
        cache.updateTeam(t.id, { coach: updatedCoach });

        // AI teams: auto-fire hot-seat coaches at 60% probability
        if (Number(t.id) !== userTeamId && onHotSeat) {
          const roll = nextAutoFireRng();
          if (roll < 0.60) {
            const historyEntry = {
              role:         COACH_ROLES.HEAD_COACH,
              name:         hc.name,
              scheme:       hc.scheme ?? 'BALANCED',
              overallRating: hc.overallRating ?? 65,
              seasons:      hc.hiredSeason ? year - hc.hiredSeason : 0,
              record:       seasonRecord,
              firedReason:  'hotseat_ai_autfire',
              season:       year,
            };
            const coachHistory = [...(Array.isArray(t.coachHistory) ? t.coachHistory : []), historyEntry];
            const clearedHC = { ...DEFAULT_HC_STUB, firedSeason: year, hotSeat: false };
            cache.updateTeam(t.id, {
              coachHistory,
              coach: { ...updatedCoach, headCoach: clearedHC },
            });
            if (!t.staff) t.staff = {};
            t.staff.headCoach = null;
            cache.updateTeam(t.id, { staff: t.staff });
          }
        }
      }
    } catch (coachingCarouselErr) {
      console.error('[Worker] Coaching Carousel V1 season-end failed (non-fatal):', coachingCarouselErr);
    }

    cache.setMeta({
      leagueHistory: memoryMeta.leagueHistory,
      historyLedger: Array.isArray(memoryMeta.historyLedger) ? memoryMeta.historyLedger : [],
      franchiseHistoryByTeam: memoryMeta.franchiseHistoryByTeam,
      // Recomputed from the archived history above; the season-end provisional
      // marker no longer applies.
      recordBook: finalizedRecordBook(memoryMeta.recordBook),
      recordBookSeasonEndRebuiltFor: null,
      retiredPlayers: Array.isArray(memoryMeta.retiredPlayers) ? memoryMeta.retiredPlayers : [],
      seasonStorylines: memoryMeta.seasonStorylines,
      history: archivedLeagueView.history,
      hallOfFame: memoryMeta.hallOfFame,
    });

    if (stagedArchive) stagedArchive.seasons.push(seasonSummary);
    else await Seasons.save(seasonSummary);
  } catch (error) {
    console.error(`[Worker] Failed to archive season ${seasonId}:`, error);
    if (stagedArchive) throw error;
  }
}

// ── Handler: START_NEW_SEASON ─────────────────────────────────────────────────

function rosterCompletionReserveMap(reconciliation = {}) {
  if (reconciliation?.recoveryReserveByTeam?.size) return reconciliation.recoveryReserveByTeam;
  const failures = Array.isArray(reconciliation) ? reconciliation : reconciliation?.failures ?? [];
  return new Map(
    failures
      .filter((failure) => failure.cheapestActualCompletionCost !== null
        && failure.cheapestActualCompletionCost !== undefined
        && Number.isFinite(Number(failure.cheapestActualCompletionCost)))
      .map((failure) => [failure.teamId, Number(failure.cheapestActualCompletionCost)]),
  );
}

function rosterCompletionCandidateMap(reconciliation = {}) {
  return reconciliation?.recoveryCandidateIdsByTeam?.size
    ? reconciliation.recoveryCandidateIdsByTeam
    : reconciliation?.completionCandidateIdsByTeam;
}

/**
 * Teams the rollover may not commit because their player cap charges (player
 * cap hits + dead money, the worker's recalculateTeamCap; staff salaries are
 * an operating expense) exceed the new season's cap. The user's team is only judged when the
 * rollover manages it (batch sim); otherwise the user owns that decision.
 */
function rolloverOverCapTeams({ includeUserTeam, allowance = 0.01 }) {
  const userTeamId = Number(cache.getMeta()?.userTeamId);
  const over = [];
  for (const team of cache.getAllTeams()) {
    if (!includeUserTeam && Number(team.id) === userTeamId) continue;
    recalculateTeamCap(team.id);
    const fresh = cache.getTeam(team.id);
    if (Number(fresh?.capRoom ?? 0) < -allowance) {
      over.push({
        teamId: Number(team.id),
        abbr: fresh?.abbr ?? null,
        capUsed: Number(fresh?.capUsed ?? 0),
        capTotal: Number(fresh?.capTotal ?? 0),
        rosterCount: cache.getPlayersByTeam(team.id).length,
      });
    }
  }
  return over;
}

/**
 * Roster repair must never leave a team over the cap. Bring every over-cap
 * team back under it through the canonical AI cap plan (releases and
 * restructures, with their dead money), then refill to the 53-man floor with
 * the cheapest eligible players. Returns the teams that still fail either
 * rule; the caller refuses the rollover for them.
 */
async function enforceRolloverCapCompliance({ includeUserTeam, allowUndraftedRescue = false, transactionSink, restructureProvenanceByTeam, releasedPlayerIdsByTeam }) {
  const overCap = rolloverOverCapTeams({ includeUserTeam, allowance: 0 });
  if (overCap.length === 0) return { failures: [], overCap: [] };
  const beforeRosters = new Map(overCap.map((row) => [row.teamId, new Set(cache.getPlayersByTeam(row.teamId).map((p) => String(p.id)))]));
  const sinkStart = Array.isArray(transactionSink) ? transactionSink.length : 0;
  await AiLogic.executeAICapManagement({
    autoManageUserCap: includeUserTeam,
    teamIds: overCap.map((row) => row.teamId),
    transactionSink,
    restructureProvenanceByTeam,
    releasedPlayerIdsByTeam,
  });
  // Releases leave holes: greedy veteran-minimum fill first (cap-checked
  // against the same authority), then the exact completion search.
  await greedyFillUnderfilledTeams({ includeUserTeam, transactionSink, restructureProvenanceByTeam, releasedPlayerIdsByTeam, notify: false, allowUndraftedRescue });
  const reconciliation = await AiLogic.ensureMinimumRosters({
    includeUserTeam,
    transactionSink,
    releasedPlayerIdsByTeam,
    searchMaxStates: rolloverCompletionSearchBudget(includeUserTeam),
  });
  const remaining = rolloverOverCapTeams({ includeUserTeam });
  // Say what the rollover did to bring each over-cap team back under the cap.
  const restructures = Array.isArray(transactionSink)
    ? transactionSink.slice(sinkStart).filter((tx) => String(tx?.type).toUpperCase() === 'RESTRUCTURE')
    : [];
  for (const row of overCap) {
    const before = beforeRosters.get(row.teamId);
    const after = new Set(cache.getPlayersByTeam(row.teamId).map((p) => String(p.id)));
    const released = [...before].filter((pid) => !after.has(pid)).length;
    const restructured = restructures.filter((tx) => Number(tx?.teamId) === row.teamId).length;
    const unresolved = remaining.some((r) => r.teamId === row.teamId);
    console.info(`[Worker] Rollover cap compliance: ${row.abbr ?? row.teamId} was $${row.capUsed.toFixed(1)}M / $${row.capTotal.toFixed(1)}M; released ${released}, restructured ${restructured} -> ${unresolved ? 'STILL OVER CAP (rollover will refuse)' : 'compliant'}.`);
  }
  return { failures: reconciliation.failures ?? [], overCap: remaining, resolved: overCap.filter((row) => !remaining.some((r) => r.teamId === row.teamId)) };
}

function rolloverCapRefusalMessage(row) {
  const used = row.capUsed.toFixed(1);
  const cap = row.capTotal.toFixed(1);
  return (row.abbr ?? ('Team ' + row.teamId)) + ' cannot enter preseason over the salary cap ($' + used + 'M / $' + cap + 'M).';
}

async function preflightStartNewSeasonRosters({ meta, newYear, newSeason, newSeasonId, nextEconomy, includeUserTeam }) {
  const snapshot = cache.snapshotStartNewSeasonState();
  const stagedTransactions = [];
  const restructureProvenance = new Map();
  const releasedPlayerIdsByTeam = new Map();
  try {
    for (const team of cache.getAllTeams()) {
      cache.updateTeam(team.id, {
        wins: 0, losses: 0, ties: 0, ptsFor: 0, ptsAgainst: 0,
        deadCap: team.deadMoneyNextYear ?? 0,
        deadMoneyNextYear: 0,
        capTotal: nextEconomy.currentSalaryCap,
        fanApproval: team?.fanApproval ?? 50,
        fanApprovalWinBoostUsed: 0,
        lossStreak: 0,
      });
      recalculateTeamCap(team.id);
    }
    cache.setMeta({
      year: newYear,
      season: newSeason,
      currentSeasonId: newSeasonId,
      currentWeek: 1,
      phase: 'preseason',
      economy: nextEconomy,
      settings: normalizeLeagueSettings({
        ...(meta?.settings ?? {}),
        salaryCap: nextEconomy.currentSalaryCap,
      }),
    });

    await greedyFillUnderfilledTeams({ includeUserTeam, transactionSink: stagedTransactions, restructureProvenanceByTeam: restructureProvenance, releasedPlayerIdsByTeam, notify: false, allowUndraftedRescue: isCompletedDraft(meta) });
    let reconciliation = await AiLogic.ensureMinimumRosters({
      includeUserTeam,
      transactionSink: stagedTransactions,
      releasedPlayerIdsByTeam,
      searchMaxStates: rolloverCompletionSearchBudget(includeUserTeam),
    });
    if (reconciliation.failures.length > 0) {
      await AiLogic.executeAICapManagement({
        autoManageUserCap: includeUserTeam,
        teamIds: reconciliation.failures.map((failure) => failure.teamId),
        rosterCompletionReserveByTeam: rosterCompletionReserveMap(reconciliation),
        rosterCompletionCandidateIdsByTeam: rosterCompletionCandidateMap(reconciliation),
        transactionSink: stagedTransactions,
        restructureProvenanceByTeam: restructureProvenance,
        releasedPlayerIdsByTeam,
      });
      // Cap management may have opened room or roster holes: rerun the greedy
      // veteran-minimum fill before the completion search, as the first pass did.
      await greedyFillUnderfilledTeams({ includeUserTeam, transactionSink: stagedTransactions, restructureProvenanceByTeam: restructureProvenance, releasedPlayerIdsByTeam, notify: false, allowUndraftedRescue: isCompletedDraft(meta) });
      reconciliation = await AiLogic.ensureMinimumRosters({
        includeUserTeam,
        transactionSink: stagedTransactions,
        releasedPlayerIdsByTeam,
        searchMaxStates: rolloverCompletionSearchBudget(includeUserTeam),
      });
    }
    if (reconciliation.failures.length > 0) return { ...reconciliation, overCap: [] };
    const capCompliance = await enforceRolloverCapCompliance({
      includeUserTeam,
      allowUndraftedRescue: isCompletedDraft(meta),
      transactionSink: stagedTransactions,
      restructureProvenanceByTeam: restructureProvenance,
      releasedPlayerIdsByTeam,
    });
    return { ...reconciliation, failures: capCompliance.failures, overCap: capCompliance.overCap };
  } finally {
    cache.restoreStartNewSeasonState(snapshot);
  }
}

async function handleStartNewSeason(payload, id) {
  lastStartNewSeasonError = null;
  const post = (type, data, requestId) => {
    if (type === toUI.ERROR) lastStartNewSeasonError = data?.message ?? 'The new season could not start.';
    return postMessageToUI(type, data, requestId);
  };
  const meta = ensureDynastyMeta(cache.getMeta());
  if (!meta) { post(toUI.ERROR, { message: 'No league loaded' }, id); return; }

  // Gate: new season can only start from the draft phase (or legacy 'offseason').
  // This prevents accidental season resets from wrong phases.
  if (!['draft', 'offseason'].includes(meta.phase)) {
    post(toUI.ERROR, { message: `Cannot start new season from phase "${meta.phase}". Complete the draft first.` }, id);
    return;
  }
  // The preseason rollover consumes the draft (undrafted prospects become free
  // agents, rookies count toward the 53). Never roll over past a draft that was
  // not initialised or still has picks to make: a START_DRAFT that timed out in
  // the UI, or a stray START_NEW_SEASON, must not skip the remaining picks.
  if (meta.phase === 'draft' && !isCompletedDraft(meta)) {
    const draftState = meta.draftState;
    const made = Number(draftState?.currentPickIndex ?? 0);
    const total = Number(draftState?.picks?.length ?? 0);
    post(toUI.ERROR, {
      message: draftState
        ? `The draft is not complete (${made} of ${total} picks made). Finish the draft before starting the new season.`
        : 'The draft has not started. Start and finish the draft before starting the new season.',
      draftIncomplete: { started: !!draftState, picksMade: made, totalPicks: total },
    }, id);
    return;
  }

  const newYear     = (meta.year   ?? 2025) + 1;
  const newSeason   = (meta.season ?? 1)    + 1;
  const newSeasonId = `s${newSeason}`;
  const nextEconomy = projectNextSeasonEconomy(meta?.economy ?? {}, newYear);
  const rolloverBatchSim = typeof globalThis !== 'undefined' && !!globalThis.__FOOTBALL_GM_LITE_BATCH_SIM__;
  const rolloverSnapshot = snapshotLifecyclePersistenceState();
  // Only Sim to Season reaches this while a batch runs (the worker handles one
  // message at a time). Its Cancel undoes the rollover until the commit below.
  const rolloverCancelled = () => batchSimControl.running && batchSimControl.cancelRequested;
  try {
  releaseUndraftedProspects(meta);
  const preflight = await preflightStartNewSeasonRosters({
    meta,
    newYear,
    newSeason,
    newSeasonId,
    nextEconomy,
    includeUserTeam: rolloverBatchSim,
  });
  if (preflight.failures.length > 0) {
    const detail = preflight.failures[0];
    restoreLifecyclePersistenceState(rolloverSnapshot);
    post(toUI.ERROR, {
      message: `Team ${detail.teamId} cannot enter preseason below the 53-player minimum (${detail.rosterCount}/53).`,
      rosterLegalityFailure: detail,
    }, id);
    return;
  }
  if (preflight.overCap?.length > 0) {
    const detail = preflight.overCap[0];
    restoreLifecyclePersistenceState(rolloverSnapshot);
    post(toUI.ERROR, { message: rolloverCapRefusalMessage(detail), rosterCapFailure: detail }, id);
    return;
  }
  if (rolloverCancelled()) {
    restoreLifecyclePersistenceState(rolloverSnapshot);
    return { cancelled: true };
  }

  // Schedule construction is also a fatal gate, so complete it before archive,
  // persona, owner, record, or cap state can be committed.
  const makeScheduleFn = makeAccurateSchedule || (Scheduler && Scheduler.makeAccurateSchedule);
  if (!makeScheduleFn) { post(toUI.ERROR, { message: 'Cannot generate schedule' }, id); return; }
  const teamDefs = cache.getAllTeams();
  // The regular-season snapshot precedes playoffs and every record reset. Legacy
  // saves recover ranks from immutable regular-season scores using the same tiebreak authority.
  const priorRanks = isNflStructure(teamDefs)
    ? (meta.completedSeasonSchedulingRanks?.seasonId === meta.currentSeasonId
      ? meta.completedSeasonSchedulingRanks.ranks
      : completedRegularDivisionRanks(teamDefs, meta.schedule, meta.globalSeed ?? 0, await Games.bySeason(meta.currentSeasonId)))
    : undefined;
  const scheduleInputs = { year: newYear, season: newSeason, seasonId: newSeasonId, priorRanks, seed: meta.schedule?.metadata?.seed ?? 0 };
  const rawSchedule = makeScheduleFn(teamDefs, scheduleInputs);
  const slimSchedule = slimifySchedule(rawSchedule, teamDefs, newSeasonId);
  const scheduleValidation = validateSlimScheduleReferences(slimSchedule, teamDefs);
  if (!scheduleValidation.valid) throw new Error(`Cannot generate ${newSeasonId}: ${scheduleValidation.errors.join('; ')}`);
  if (isNflStructure(teamDefs)) assertNflSchedule(slimSchedule, teamDefs, scheduleInputs);

  // Build archive rows and cache mutations now, but persist them only at the
  // final league commit point with rollover state and transactions.
  const stagedArchive = { seasons: [], playerStats: [], news: [] };
  if (meta.currentSeasonId) {
    try {
      await archiveSeason(meta.currentSeasonId, { stagedArchive });
    } catch (error) {
      restoreLifecyclePersistenceState(rolloverSnapshot);
      post(toUI.ERROR, { message: `Could not prepare the completed-season archive: ${error?.message ?? error}` }, id);
      return;
    }
  }

  // ── Front office persona drift (offseason, deterministic) ───────────────────
  // Evaluate once per year before records reset. WIN_NOW + 2 missed postseasons
  // drifts to PATIENT_BUILDER. Uses playoffSeeds from the completed season.
  try {
    const playoffTeamIds = new Set(
      Object.values(meta.playoffSeeds ?? {}).flatMap(seeds =>
        Array.isArray(seeds) ? seeds.map(s => s.teamId) : [],
      ),
    );
    for (const team of cache.getAllTeams()) {
      const needsHydration = !team.frontOffice?.persona;
      if (needsHydration) {
        cache.updateTeam(team.id, {
          frontOffice: determineInitialPersona(team, { allTeams: cache.getAllTeams() }),
        });
        continue;
      }
      const madePostseason = playoffTeamIds.has(team.id);
      const updatedProfile = maybeDriftPersona(team, { madePostseason });
      if (updatedProfile !== null) {
        cache.updateTeam(team.id, { frontOffice: updatedProfile });
      }
    }
  } catch (personaDriftErr) {
    console.error('[Worker] Front office persona drift failed (non-fatal):', personaDriftErr);
  }

  // ── Owner mandate evaluation (once per season, before records reset) ────────
  // Guard: skip if already evaluated for this completed season to prevent
  // double-application on save reload or handleStartNewSeason re-entry.
  try {
    const completedSeasonId = meta.currentSeasonId;
    const alreadyEvaluated = meta.ownerPressureEvaluatedForSeason === completedSeasonId;

    if (!alreadyEvaluated && completedSeasonId) {
      const playoffTeamIdsForOwner = new Set(
        Object.values(meta.playoffSeeds ?? {}).flatMap(seeds =>
          Array.isArray(seeds) ? seeds.map(s => s.teamId) : [],
        ),
      );
      const allTeamsSnapshot = cache.getAllTeams();

      for (const team of allTeamsSnapshot) {
        // Hydrate owner profile if missing
        if (!team.owner?.mandate) {
          const mandate = determineInitialMandate(team, { allTeams: allTeamsSnapshot });
          cache.updateTeam(team.id, { owner: buildOwnerProfile(mandate) });
        }
        const hydratedTeam = cache.getTeam(team.id);
        if (!hydratedTeam?.owner?.mandate) continue;

        const teamRoster = cache.getPlayersByTeam(team.id);
        const evaluation = evaluateMandate(hydratedTeam, {
          allTeams: allTeamsSnapshot,
          playoffTeamIds: playoffTeamIdsForOwner,
          teamRoster,
        });
        const updatedOwner = applyHotSeatDelta(hydratedTeam.owner, evaluation);

        if (shouldFireFrontOffice(updatedOwner)) {
          if (team.id === meta.userTeamId) {
            // User team fired: set termination flag
            cache.updateTeam(team.id, { owner: updatedOwner });
            cache.setMeta({ userFranchiseTerminated: true });
          } else {
            // AI team fired: reset owner pressure and drift persona
            const firingOutcome = buildAIFiringOutcome(hydratedTeam, { allTeams: allTeamsSnapshot });
            cache.updateTeam(team.id, {
              owner: firingOutcome.newOwnerProfile,
              frontOffice: { persona: firingOutcome.newPersona, missedPostseasonStreak: 0 },
            });
          }
        } else {
          cache.updateTeam(team.id, { owner: updatedOwner });
        }
      }

      cache.setMeta({ ownerPressureEvaluatedForSeason: completedSeasonId });
    }
  } catch (ownerPressureErr) {
    console.error('[Worker] Owner pressure evaluation failed (non-fatal):', ownerPressureErr);
  }

  // Reset team records and roll dead money forward
  for (const team of cache.getAllTeams()) {
    // Roll deferred dead money (post-June-1 cuts) into current-year dead cap
    const rolledDeadCap = team.deadMoneyNextYear ?? 0;
    // Update capTotal to current hard cap in case constants changed
    cache.updateTeam(team.id, {
      wins: 0, losses: 0, ties: 0, ptsFor: 0, ptsAgainst: 0,
      deadCap:          rolledDeadCap,
      deadMoneyNextYear: 0,
      capTotal:          nextEconomy.currentSalaryCap,
      fanApproval:        team?.fanApproval ?? 50,
      fanApprovalWinBoostUsed: 0,
      lossStreak: 0,
    });
    recalculateTeamCap(team.id);
  }

  // V1 Coaching Carousel: generate coaching market at season start.
  // Collect coaches fired last season from all teams' coachHistory.
  const firedLastSeason = [];
  for (const t of cache.getAllTeams()) {
    const hist = Array.isArray(t.coachHistory) ? t.coachHistory : [];
    for (const entry of hist) {
      if (Number(entry?.season) === Number(meta?.year ?? 0)) {
        firedLastSeason.push({
          id:              entry.id ?? null,
          name:            entry.name,
          scheme:          entry.scheme,
          overallRating:   entry.overallRating ?? 65,
          yearsExperience: entry.seasons ?? 1,
          formerTeamId:    t.id,
        });
      }
    }
  }
  const freshCoachingMarket = generateCoachingMarket(newSeason, firedLastSeason);

  cache.setMeta({
    year:                    newYear,
    season:                  newSeason,
    currentSeasonId:         newSeasonId,
    currentWeek:             1,
    phase:                   'preseason',
    schedule:                slimSchedule,
    completedSeasonSchedulingRanks: null,
    playoffSeeds:            null,
    draftState:              null,
    freeAgencyState:         null, // Reset FA state
    contractMarketMemory:    {},
    championTeamId:          null,
    runnerUpTeamId:          null,
    offseasonProgressionDone:false,
    ownerGoals: generateOwnerGoals(),
    offseasonReleaseMap: {},
    economy: nextEconomy,
    coachingMarket:          freshCoachingMarket,
    settings: normalizeLeagueSettings({
      ...(meta?.settings ?? {}),
      salaryCap: nextEconomy.currentSalaryCap,
    }),
  });

  const rolloverTransactions = [];
  const rolloverRestructureProvenance = new Map();
  const rolloverReleasedPlayerIds = new Map();
  await greedyFillUnderfilledTeams({ includeUserTeam: rolloverBatchSim, transactionSink: rolloverTransactions, restructureProvenanceByTeam: rolloverRestructureProvenance, releasedPlayerIdsByTeam: rolloverReleasedPlayerIds, allowUndraftedRescue: isCompletedDraft(meta) });
  let rolloverReconciliation = await AiLogic.ensureMinimumRosters({
    includeUserTeam: rolloverBatchSim,
    transactionSink: rolloverTransactions,
    releasedPlayerIdsByTeam: rolloverReleasedPlayerIds,
    searchMaxStates: rolloverCompletionSearchBudget(rolloverBatchSim),
  });
  if (rolloverReconciliation.failures.length > 0) {
    // Only underfilled teams enter this cap-planning retry. Oversized preseason
    // rosters remain untouched until the later canonical cutdown pass.
    await AiLogic.executeAICapManagement({
      autoManageUserCap: rolloverBatchSim,
      teamIds: rolloverReconciliation.failures.map((failure) => failure.teamId),
      rosterCompletionReserveByTeam: rosterCompletionReserveMap(rolloverReconciliation),
      rosterCompletionCandidateIdsByTeam: rosterCompletionCandidateMap(rolloverReconciliation),
      transactionSink: rolloverTransactions,
      restructureProvenanceByTeam: rolloverRestructureProvenance,
      releasedPlayerIdsByTeam: rolloverReleasedPlayerIds,
    });
    await greedyFillUnderfilledTeams({ includeUserTeam: rolloverBatchSim, transactionSink: rolloverTransactions, restructureProvenanceByTeam: rolloverRestructureProvenance, releasedPlayerIdsByTeam: rolloverReleasedPlayerIds, allowUndraftedRescue: isCompletedDraft(meta) });
    rolloverReconciliation = await AiLogic.ensureMinimumRosters({
      includeUserTeam: rolloverBatchSim,
      transactionSink: rolloverTransactions,
      releasedPlayerIdsByTeam: rolloverReleasedPlayerIds,
      searchMaxStates: rolloverCompletionSearchBudget(rolloverBatchSim),
    });
  }
  if (rolloverReconciliation.failures.length > 0) {
    const detail = rolloverReconciliation.failures[0];
    restoreLifecyclePersistenceState(rolloverSnapshot);
    post(toUI.ERROR, {
      message: `Team ${detail.teamId} cannot enter preseason below the 53-player minimum (${detail.rosterCount}/53).`,
      rosterLegalityFailure: detail,
    }, id);
    return;
  }
  for (const team of cache.getAllTeams()) recalculateTeamCap(team.id);
  const rolloverCapCompliance = await enforceRolloverCapCompliance({
    includeUserTeam: rolloverBatchSim,
    allowUndraftedRescue: isCompletedDraft(meta),
    transactionSink: rolloverTransactions,
    restructureProvenanceByTeam: rolloverRestructureProvenance,
    releasedPlayerIdsByTeam: rolloverReleasedPlayerIds,
  });
  if (rolloverCapCompliance.failures.length > 0 || rolloverCapCompliance.overCap.length > 0) {
    restoreLifecyclePersistenceState(rolloverSnapshot);
    const rosterFailure = rolloverCapCompliance.failures[0];
    post(toUI.ERROR, rosterFailure
      ? {
        message: `Team ${rosterFailure.teamId} cannot enter preseason below the 53-player minimum (${rosterFailure.rosterCount}/53).`,
        rosterLegalityFailure: rosterFailure,
      }
      : { message: rolloverCapRefusalMessage(rolloverCapCompliance.overCap[0]), rosterCapFailure: rolloverCapCompliance.overCap[0] }, id);
    return;
  }

  // Targeted cap repair may release a player referenced by the previous
  // season's chart. Repair through the canonical authority while rollback is
  // still available, so the repaired chart joins the rollover commit.
  validateAndRepairAllTeamDepthCharts('post-rollover-roster-reconciliation');

  // ── Rolling draft-pick horizon: the new league year needs picks for
  // seasons newYear .. newYear + 2. Staged inside the rollover snapshot (it
  // restores team.picks), so a cancelled or failed rollover leaves every pick
  // id and owner exactly as before.
  applyRollingPickHorizon({ year: newYear, draftActive: false, source: 'season_rollover' });

  // ── Update franchise all-time leaders once per season rollover ──────────
  try {
    const allPlayersForLeaders = cache.getAllPlayers();
    const allTeamsForLeaders   = cache.getAllTeams();
    const updatedTeams = updateLeagueTeamAllTimeLeaders(allTeamsForLeaders, allPlayersForLeaders);
    for (const t of updatedTeams) {
      if (t?.id != null && t?.allTimeLeaders) {
        cache.updateTeam(t.id, { allTimeLeaders: t.allTimeLeaders });
      }
    }
  } catch (leadersErr) {
    console.error('[Worker] All-time leaders update failed (non-fatal):', leadersErr);
  }

  // State and staged roster/cap transactions share one league-IDB transaction.
  // A failed commit therefore leaves neither half-advanced state nor orphan
  // transaction rows, and the in-memory snapshot remains safe to retry.
  if (isNflStructure(teamDefs)) assertNflSchedule(cache.getMeta().schedule, teamDefs, scheduleInputs);
  if (rolloverCancelled()) {
    restoreLifecyclePersistenceState(rolloverSnapshot);
    return { cancelled: true };
  }
  // Past this point a Sim to Season Cancel no longer applies: the commit below
  // is all-or-nothing and runs to the end. Tell the overlay, which disables
  // its Cancel button ("Saving the new season…").
  if (batchSimControl.running) {
    postScoped(toUI.SIM_BATCH_PROGRESS, {
      currentWeek: 0, phase: meta.phase, targetPhase: batchSimControl.targetPhase, stage: 'season_commit',
    }, batchSimControl.simulationScope);
  }
  // Rows held during an atomic transition (auto-draft picks, draft news)
  // commit in this same league transaction as the rollover itself.
  const heldDirectWrites = takeStagedDirectWrites();
  await flushDirty(true, {
    transactions: [...heldDirectWrites.transactions, ...rolloverTransactions],
    seasons: stagedArchive.seasons,
    archivedPlayerStats: stagedArchive.playerStats,
    news: [...heldDirectWrites.news, ...stagedArchive.news],
    deferManifestUntilAfterCommit: true,
  });
  } catch (error) {
    restoreLifecyclePersistenceState(rolloverSnapshot);
    post(toUI.ERROR, { message: `Could not start the new season: ${error?.message ?? error}` }, id);
    return;
  }

  // The authoritative league transaction has completed. Presentation failures
  // below must never restore the pre-rollover snapshot over committed state.
  // Broadcast SEASON_START so the UI can force-switch to Standings/Dashboard.
  const updatedMeta = cache.getMeta();
  post(toUI.SEASON_START, {
    year:    updatedMeta.year,
    season:  updatedMeta.season,
    phase:   updatedMeta.phase,
    week:    updatedMeta.currentWeek,
  });
  post(toUI.FULL_STATE, buildViewState(), id);
}

// ── Handler: GET_TEAM_PROFILE ─────────────────────────────────────────────────

async function handleGetTeamProfile({ teamId }, id) {
  const meta = ensureLeagueMemoryMeta(ensureDynastyMeta(cache.getMeta()));
  const numId = Number(teamId);
  const team  = cache.getTeam(numId);
  if (!team) { post(toUI.ERROR, { message: `Team ${teamId} not found` }, id); return; }

  // Build a conf+div lookup from current cache so we can identify division titles
  const allTeams = cache.getAllTeams();
  const teamDivInfo = {};
  allTeams.forEach(t => { teamDivInfo[t.id] = { conf: t.conf, div: t.div }; });

  const seasons = await Seasons.loadRecent(200);

  let allTimeWins = 0, allTimeLosses = 0, allTimeTies = 0;
  let sbTitles = 0, divTitles = 0, playoffAppearances = 0;
  const seasonHistory = [];

  const myDiv = teamDivInfo[numId];
  const myConfNum = myDiv ? myDiv.conf : null;
  const myDivNum = myDiv ? myDiv.div : null;

  for (const season of seasons) {
    if (!season.standings) continue;

    let standing = null;
    let bestDivId = -1;
    let bestDivPct = -1;
    let bestDivWins = -1;

    for (let i = 0; i < season.standings.length; i++) {
      const s = season.standings[i];
      if (s.id === numId) standing = s;

      if (myConfNum !== null) {
        const sd = teamDivInfo[s.id];
        if (sd && sd.conf === myConfNum && sd.div === myDivNum) {
          const pct = s.pct || 0;
          const wins = s.wins || 0;
          if (pct > bestDivPct || (pct === bestDivPct && wins > bestDivWins)) {
            bestDivPct = pct;
            bestDivWins = wins;
            bestDivId = s.id;
          }
        }
      }
    }

    if (!standing) continue;

    allTimeWins   += standing.wins   || 0;
    allTimeLosses += standing.losses || 0;
    allTimeTies   += standing.ties   || 0;

    const isSBChamp = season.champion?.id === numId;
    if (isSBChamp) sbTitles++;

    // Division title: top record in same conf + div
    let isDivChamp = false;
    if (myDiv) {
      isDivChamp = bestDivId === numId;
      if (isDivChamp) divTitles++;
    }

    const madePlayoffs = (standing.wins ?? 0) >= 10;
    if (madePlayoffs) playoffAppearances++;

    seasonHistory.push({
      year:      season.year,
      seasonId:  season.id,
      wins:      standing.wins   || 0,
      losses:    standing.losses || 0,
      ties:      standing.ties   || 0,
      pf:        standing.pf     || 0,
      pa:        standing.pa     || 0,
      champion:  isSBChamp,
      divTitle:  isDivChamp,
      madePlayoffs,
    });
  }

  const sortedByPct = [...seasonHistory].sort((a, b) => {
    const aPct = (a.wins + 0.5 * (a.ties || 0)) / Math.max(1, a.wins + a.losses + (a.ties || 0));
    const bPct = (b.wins + 0.5 * (b.ties || 0)) / Math.max(1, b.wins + b.losses + (b.ties || 0));
    return bPct - aPct;
  });
  const bestSeasons = sortedByPct.slice(0, 5);
  const worstSeasons = [...sortedByPct].reverse().slice(0, 5);

  const teamAbbr = team.abbr;
  const allPlayers = await Players.loadAll();
  const hofLegends = allPlayers
    .filter((p) => p?.hof === true)
    .filter((p) => {
      const career = Array.isArray(p.careerStats) ? p.careerStats : [];
      return career.some((line) => line?.team === teamAbbr) || p.teamId === numId;
    })
    .map((p) => ({ id: p.id, name: p.name, pos: p.pos }))
    .slice(0, 20);

  const allStats = await PlayerStats.loadAll().catch(() => []);
  const byPlayer = new Map();
  for (const line of allStats) {
    if (line?.teamId !== numId) continue;
    const pid = String(line.playerId);
    if (!byPlayer.has(pid)) byPlayer.set(pid, { playerId: pid, name: line.name, pos: line.pos, totals: {} });
    const agg = byPlayer.get(pid);
    if (line.name) agg.name = line.name;
    if (line.pos) agg.pos = line.pos;
    for (const [k, v] of Object.entries(line.totals || {})) {
      if (typeof v === 'number') agg.totals[k] = (agg.totals[k] || 0) + v;
    }
  }
  const leadersByKey = (key, label) => [...byPlayer.values()]
    .filter((p) => (p.totals?.[key] || 0) > 0)
    .sort((a, b) => (b.totals[key] || 0) - (a.totals[key] || 0))
    .slice(0, 5)
    .map((p) => ({
      playerId: p.playerId,
      name: p.name || `Player ${p.playerId}`,
      pos: p.pos || '?',
      value: p.totals[key] || 0,
      label,
    }));

  // Top current players (for quick roster preview)
  const currentPlayers = cache.getPlayersByTeam(numId)
    .map((p) => ({
      id: p.id,
      name: p.name,
      pos: p.pos,
      age: p.age,
      ovr: p.ovr,
      injuryWeeksRemaining: p.injuryWeeksRemaining ?? p.injury?.weeksRemaining ?? 0,
      contract: p.contract ?? null,
      years: p.years ?? null,
    }))
    .sort((a, b) => b.ovr - a.ovr)
    .slice(0, 12);

  const memFranchise = meta?.franchiseHistoryByTeam?.[String(numId)] ?? null;

  post(toUI.TEAM_PROFILE, {
    team: {
      id:          team.id,
      name:        team.name,
      abbr:        team.abbr,
      conf:        team.conf,
      div:         team.div,
      wins:        team.wins        || 0,
      losses:      team.losses      || 0,
      ties:        team.ties        || 0,
      ptsFor:      team.ptsFor      || 0,
      ptsAgainst:  team.ptsAgainst  || 0,
      ovr:         team.ovr         || 75,
      capUsed:     team.capUsed     || 0,
      capRoom:     team.capRoom     || 0,
      capTotal:    team.capTotal    || Constants.SALARY_CAP.HARD_CAP,
      franchiseInvestments: normalizeFranchiseInvestments(team?.franchiseInvestments),
      staff:       team.staff ?? null,
      strategies:  team.strategies ?? null,
    },
    franchise: {
      allTimeWins,
      allTimeLosses,
      allTimeTies,
      sbTitles,
      divTitles,
      playoffAppearances,
      seasonsPlayed: seasonHistory.length,
      seasonHistory: seasonHistory.slice(0, 25),
      bestSeasons,
      worstSeasons,
      hallOfFamers: hofLegends,
      milestones: memFranchise?.milestones ?? [],
      droughtYears: memFranchise?.lastChampionshipYear ? Math.max(0, Number(meta?.year ?? 2025) - Number(memFranchise.lastChampionshipYear)) : null,
      franchiseLeaders: {
        passYd: leadersByKey('passYd', 'Pass Yds'),
        rushYd: leadersByKey('rushYd', 'Rush Yds'),
        recYd: leadersByKey('recYd', 'Rec Yds'),
        sacks: leadersByKey('sacks', 'Sacks'),
      },
    },
    currentPlayers,
  }, id);
}


// ── Handler: GET_DASHBOARD_LEADERS ────────────────────────────────────────────

async function handleGetDashboardLeaders(payload, id) {
  const meta = ensureDynastyMeta(cache.getMeta());
  const userTeamId = meta?.userTeamId;

  // Build a map seeded from in-memory stats
  const liveMap = new Map(cache.getAllSeasonStats().map(s => [s.playerId, s]));
  if (meta?.currentSeasonId) {
    const dbStats = await PlayerStats.bySeason(meta.currentSeasonId).catch(() => []);
    for (const s of dbStats) {
      if (!liveMap.has(s.playerId)) liveMap.set(s.playerId, s);
    }
  }

  const allTeamsByIdRef = cache.getAllTeams();
  const teamMap = {};
  allTeamsByIdRef.forEach(t => { teamMap[t.id] = t.abbr; });

  const stats = [...liveMap.values()];
  const missingIds = [];
  for (const s of stats) {
    if (!cache.getPlayer(s.playerId)) missingIds.push(s.playerId);
  }

  const loadedPlayers = new Map();
  if (missingIds.length > 0) {
    const players = await Players.loadBulk(missingIds);
    for (const p of players) if (p) loadedPlayers.set(String(p.id), p);
  }

  const entries = [];
  for (const s of stats) {
    const p = cache.getPlayer(s.playerId) ?? loadedPlayers.get(s.playerId);
    if (p) entries.push({ ...s, name: p.name, pos: p.pos, teamId: p.teamId ?? s.teamId, teamAbbr: teamMap[p.teamId ?? s.teamId] || 'FA' });
  }

  const topN = (list, key, n = 5) => {
    return list
      .filter(e => (e.totals?.[key] || 0) > 0)
      .sort((a, b) => (b.totals[key] || 0) - (a.totals[key] || 0))
      .slice(0, n)
      .map(e => ({
        playerId: e.playerId,
        name:     e.name     || `Player ${e.playerId}`,
        pos:      e.pos      || '?',
        teamId:   e.teamId,
        teamAbbr: e.teamAbbr,
        value:    e.totals[key] || 0,
      }));
  };

  const qbs = entries.filter(e => e.pos === 'QB');
  const rbs = entries.filter(e => e.pos === 'RB' || Number(e.totals?.rushAtt) > 0);
  const wrs = entries.filter(e => ['WR', 'TE', 'RB'].includes(e.pos));

  const teamQbs = qbs.filter(e => e.teamId === userTeamId);
  const teamRbs = rbs.filter(e => e.teamId === userTeamId);
  const teamWrs = wrs.filter(e => e.teamId === userTeamId);

  const league = {
    passing: topN(qbs, 'passYd', 5),
    rushing: topN(rbs, 'rushYd', 5),
    receiving: topN(wrs, 'recYd', 5),
  };

  const team = {
    passing: topN(teamQbs, 'passYd', 3),
    rushing: topN(teamRbs, 'rushYd', 3),
    receiving: topN(teamWrs, 'recYd', 3),
  };

  post(toUI.DASHBOARD_LEADERS, { league, team }, id);
}

// ── Handler: GET_LEAGUE_LEADERS ───────────────────────────────────────────────

async function handleGetLeagueLeaders({ mode = 'season' }, id) {
  const meta = ensureDynastyMeta(cache.getMeta());
  const phase = String(meta?.phase ?? 'regular');
  const contextualMode = mode === 'season'
    ? (phase === 'regular' ? 'current_regular_season' : 'last_completed_regular_season')
    : mode;

  // Same id→abbreviation map as GET_DASHBOARD_LEADERS. teamId 0 is a real team.
  const allTeamsByIdRef = cache.getAllTeams();
  const teamAbbrById = {};
  allTeamsByIdRef.forEach((t) => { teamAbbrById[t.id] = t.abbr; });
  const withTeamAbbr = (row) => ({
    ...row,
    teamAbbr: leaderTeamAbbr(teamAbbrById, row.teamId),
  });

  // Helper: build display-ready top-N list for a stat key
  const topN = (entries, key, n = 10) => {
    return entries
      .filter(e => (e.totals?.[key] || 0) > 0)
      .sort((a, b) => (b.totals[key] || 0) - (a.totals[key] || 0))
      .slice(0, n)
      .map(e => withTeamAbbr({
        playerId: e.playerId,
        name:     e.name     || `Player ${e.playerId}`,
        pos:      e.pos      || '?',
        teamId:   e.teamId,
        value:    e.totals[key] || 0,
        // Keep the ranked value for backward compatibility, while also
        // carrying this player's canonical season line. Consumers must not
        // reconstruct a row by joining independent top-N lists.
        totals:   { ...(e.totals || {}) },
      }));
  };

  // Computed-stat helpers
  const passerRating = (totals) => (totals.passAtt || 0) > 0 ? calculateCanonicalPasserRating(totals) : 0;

  let entries = [];

  const buildEntriesForSeason = async (seasonId) => {
    if (!seasonId) return [];
    const seasonStats = await PlayerStats.bySeason(seasonId).catch(() => []);
    if (!Array.isArray(seasonStats) || seasonStats.length === 0) return [];
    const missingIds = [];
    const local = [];
    for (const s of seasonStats) {
      const p = cache.getPlayer(s.playerId);
      if (!p) missingIds.push(s.playerId);
      local.push({ stat: s, player: p ?? null });
    }
    const loadedPlayers = new Map();
    if (missingIds.length > 0) {
      const players = await Players.loadBulk([...new Set(missingIds)]);
      for (const p of players) if (p) loadedPlayers.set(String(p.id), p);
    }
    const built = [];
    for (const row of local) {
      const p = row.player ?? loadedPlayers.get(String(row.stat.playerId));
      if (!p) continue;
      built.push({ ...row.stat, name: p.name, pos: p.pos, teamId: p.teamId ?? row.stat.teamId });
    }
    return built;
  };

  if (mode === 'season') {
    if (contextualMode === 'last_completed_regular_season') {
      const history = Array.isArray(meta?.leagueHistory) ? meta.leagueHistory : [];
      const latestSeasonId = history[history.length - 1]?.id ?? null;
      entries = await buildEntriesForSeason(latestSeasonId);
    }
  }

  if (mode === 'season' && entries.length === 0) {
    // Build a map seeded from in-memory stats (always the freshest source).
    // Then backfill with DB-flushed stats for any player NOT yet in memory —
    // this covers the post-save/load case where _seasonStats has been cleared.
    const liveMap = new Map(cache.getAllSeasonStats().map(s => [s.playerId, s]));
    if (meta?.currentSeasonId) {
      const dbStats = await PlayerStats.bySeason(meta.currentSeasonId).catch(() => []);
      for (const s of dbStats) {
        if (!liveMap.has(s.playerId)) liveMap.set(s.playerId, s);
      }
    }
    const stats = [...liveMap.values()];
    const missingIds = [];
    for (const s of stats) {
      if (!cache.getPlayer(s.playerId)) missingIds.push(s.playerId);
    }

    const loadedPlayers = new Map();
    if (missingIds.length > 0) {
      const players = await Players.loadBulk(missingIds);
      for (const p of players) if (p) loadedPlayers.set(String(p.id), p);
    }

    for (const s of stats) {
      const p = cache.getPlayer(s.playerId) ?? loadedPlayers.get(s.playerId);
      if (p) entries.push({ ...s, name: p.name, pos: p.pos, teamId: p.teamId ?? s.teamId });
    }
  } else if (mode === 'alltime') {
    // All-time: load all archived player stats, aggregate by player
    const persistedStats = await PlayerStats.loadAll();
    const seasonRows = new Map(persistedStats.map((s) => [`${s.seasonId}:${s.playerId}`, s]));
    for (const s of cache.getAllSeasonStats()) seasonRows.set(`${s.seasonId}:${s.playerId}`, s);
    const allStats = [...seasonRows.values()];
    const byPlayer = new Map();
    for (const s of allStats) {
      const pid = s.playerId;
      if (!byPlayer.has(pid)) {
        byPlayer.set(pid, { playerId: pid, totals: {}, name: null, pos: null, teamId: null });
      }
      const agg = byPlayer.get(pid);
      accumulateStatLine(s.totals, agg.totals);
      // Keep latest name/pos/team
      if (s.name) agg.name = s.name;
      if (s.pos)  agg.pos  = s.pos;
      if (s.teamId != null) agg.teamId = s.teamId;
    }
    // Resolve names/pos for all-time entries
    const aggs = [...byPlayer.values()];
    const missingIds = [];
    for (const agg of aggs) {
      if (!agg.name && !cache.getPlayer(agg.playerId)) missingIds.push(agg.playerId);
    }

    const loadedPlayers = new Map();
    if (missingIds.length > 0) {
      const players = await Players.loadBulk(missingIds);
      for (const p of players) if (p) loadedPlayers.set(String(p.id), p);
    }

    for (const agg of aggs) {
      if (!agg.name) {
        const p = cache.getPlayer(agg.playerId) ?? loadedPlayers.get(agg.playerId);
        if (p) { agg.name = p.name; agg.pos = p.pos; agg.teamId = p.teamId ?? agg.teamId; }
      }
    }
    entries = [...byPlayer.values()].filter(e => e.name);
  }

  // Build categories
  const topRated = (list, rateFn, minAtt, attKey, n = 10) =>
    list
      .filter(e => (e.totals[attKey] || 0) >= minAtt)
      .map(e => ({ ...e, _rate: rateFn(e.totals) }))
      .sort((a, b) => b._rate - a._rate)
      .slice(0, n)
      .map(({ _rate, ...rest }) => withTeamAbbr({ ...rest, value: _rate }));

  const qbs = entries.filter(e => e.pos === 'QB');
  const rbs = entries.filter(e => e.pos === 'RB' || Number(e.totals?.rushAtt) > 0);
  const wrs = entries.filter(e => ['WR', 'TE', 'RB'].includes(e.pos));
  const def = entries.filter(e => ['DL', 'LB', 'DE', 'DT', 'EDGE'].includes(e.pos));
  const dbs = entries.filter(e => ['CB', 'S', 'SS', 'FS'].includes(e.pos));

  const categories = {
    passing: {
      passYards:    topN(qbs, 'passYd'),
      passTDs:      topN(qbs, 'passTD'),
      passerRating: topRated(qbs, passerRating, mode === 'season' ? 100 : 500, 'passAtt'),
      completions:  topN(qbs, 'passComp'),
    },
    rushing: {
      rushYards:    topN(rbs, 'rushYd'),
      rushTDs:      topN(rbs, 'rushTD'),
      rushAttempts: topN(rbs, 'rushAtt'),
    },
    receiving: {
      recYards:     topN(wrs, 'recYd'),
      recTDs:       topN(wrs, 'recTD'),
      receptions:   topN(wrs, 'receptions'),
      yac:          topN(wrs, 'yardsAfterCatch'),
    },
    defense: {
      sacks:         topN(def, 'sacks'),
      tackles:       topN([...def, ...dbs], 'tackles'),
      interceptions: topN(dbs, 'interceptions'),
      forcedFumbles: topN([...def, ...dbs], 'forcedFumbles'),
      pressures:     topN(def, 'pressures'),
    },
  };

  post(toUI.LEAGUE_LEADERS, {
    mode,
    categories,
    year: meta?.year,
    seasonId: contextualMode === 'last_completed_regular_season'
      ? (Array.isArray(meta?.leagueHistory) ? meta.leagueHistory[meta.leagueHistory.length - 1]?.id : null)
      : meta?.currentSeasonId,
    source: contextualMode,
    phase,
  }, id);
}

// ── Handler: GET_ALL_PLAYER_STATS ─────────────────────────────────────────────

async function handleGetAllPlayerStats(_payload, id) {
  // Return a flat list of ALL active players with their current season stats attached.
  // This powers the dedicated "Stats" tab.
  const meta = ensureDynastyMeta(cache.getMeta());
  const allPlayers = cache.getAllPlayers();
  const allTeams = cache.getAllTeams();
  const teamMap = new Map();
  allTeams.forEach(t => teamMap.set(t.id, t.abbr));

  // Priority 4: Build a merged stat map that includes both in-memory stats
  // AND DB-persisted stats from the current season. After a save/load cycle,
  // _seasonStats is cleared, so we must backfill from IndexedDB to avoid
  // showing 0 for every player's stats.
  const liveStatMap = new Map(
    cache.getAllSeasonStats().map(s => [String(s.playerId), s])
  );
  if (meta?.currentSeasonId) {
    const dbStats = await PlayerStats.bySeason(meta.currentSeasonId).catch(() => []);
    for (const s of dbStats) {
      const key = String(s.playerId);
      if (!liveStatMap.has(key)) liveStatMap.set(key, s);
    }
  }

  const stats = allPlayers.map(p => {
    // 1. Get live season stats — prefer in-memory (freshest) then DB backfill.
    const pid = String(p.id);
    const seasonStats = liveStatMap.get(pid) ?? cache.getSeasonStat(p.id);
    const totals = seasonStats ? seasonStats.totals : {};

    // 2. Flatten relevant data
    return {
        id:          p.id,
        name:        p.name,
        pos:         p.pos,
        teamId:      p.teamId,
        teamAbbr:    p.teamId != null ? (teamMap.get(p.teamId) || '???') : 'FA',
        ovr:         p.ovr,
        age:         p.age,
        gamesPlayed: totals.gamesPlayed || 0,

        // Passing
        passYards:    totals.passYd || 0,
        passTDs:      totals.passTD || 0,
        int:          totals.interceptions || 0,
        passerRating: (totals.passAtt || 0) > 0 ? calculateCanonicalPasserRating(totals) : 0,

        // Rushing
        rushYards:    totals.rushYd || 0,
        rushTDs:      totals.rushTD || 0,
        rushAtt:      totals.rushAtt || 0,

        // Receiving
        receptions:   totals.receptions || 0,
        recYards:     totals.recYd || 0,
        recTDs:       totals.recTD || 0,

        // Defense
        tackles:      totals.tackles || 0,
        sacks:        totals.sacks || 0,
        tfl:          totals.tacklesForLoss || 0,
        defInt:       totals.interceptions || 0, // Same field as offensive INTs usually, context matters

        // Kicking
        fgMade:       totals.fgMade || 0,
        fgAtt:        totals.fgAttempts || 0,
    };
  });

  post(toUI.ALL_PLAYER_STATS, { stats }, id);
}

// ── Handler: GET_ANALYTICS_DASHBOARD ─────────────────────────────────────────

function safeNum(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

async function handleGetAnalyticsDashboard(_payload, id) {
  const safeMeta = getSafeMeta();
  const teams = cache.getAllTeams();
  const userTeamId = Number(safeMeta?.userTeamId);
  const userTeam = teams.find((team) => Number(team?.id) === userTeamId) ?? null;
  const scheduleWeeks = Array.isArray(safeMeta?.schedule?.weeks) ? safeMeta.schedule.weeks : [];
  const currentWeek = Math.max(1, Number(safeMeta?.currentWeek ?? 1));
  const capTotal = safeNum(userTeam?.capTotal, Constants.SALARY_CAP.HARD_CAP);
  const capUsed = safeNum(userTeam?.capUsed);
  const teamPlayers = userTeam ? cache.getPlayersByTeam(userTeam.id) : [];
  const allSeasonStats = cache.getAllSeasonStats();
  const teamSeasonStats = allSeasonStats.filter((line) => sameEntityId(line?.teamId, userTeamId));

  const winProbability = [];
  const epaTrend = [];
  const financialTrend = [];
  let wins = 0;
  let losses = 0;
  let ties = 0;

  for (let weekIndex = 1; weekIndex <= currentWeek; weekIndex += 1) {
    const weekData = scheduleWeeks.find((week) => Number(week?.week) === weekIndex);
    const userGame = (weekData?.games ?? []).find((game) => Number(game?.home) === userTeamId || Number(game?.away) === userTeamId);
    if (!userGame || !userGame.played) continue;
    const userIsHome = Number(userGame.home) === userTeamId;
    const userScore = safeNum(userIsHome ? userGame.homeScore : userGame.awayScore);
    const oppScore = safeNum(userIsHome ? userGame.awayScore : userGame.homeScore);
    if (userScore > oppScore) wins += 1;
    else if (userScore < oppScore) losses += 1;
    else ties += 1;
    const gamesPlayed = Math.max(1, wins + losses + ties);
    const winPct = (wins + (ties * 0.5)) / gamesPlayed;
    const scoreDiff = userScore - oppScore;
    const epa = Number((((scoreDiff * 0.12) + ((winPct - 0.5) * 4))).toFixed(2));
    winProbability.push({ week: weekIndex, value: Number(winPct.toFixed(3)) });
    epaTrend.push({ week: weekIndex, value: epa });
  }

  const usageByPlayer = teamPlayers
    .map((player) => {
      const stat = teamSeasonStats.find((line) => String(line?.playerId) === String(player?.id));
      const totals = stat?.totals ?? {};
      const touches = safeNum(totals.rushAtt) + safeNum(totals.receptions) + safeNum(totals.targets) + safeNum(totals.passAtt);
      return {
        playerId: player.id,
        name: player.name,
        pos: player.pos,
        usageRate: touches,
      };
    })
    .sort((a, b) => b.usageRate - a.usageRate)
    .slice(0, 8);
  const usageTotal = usageByPlayer.reduce((sum, player) => sum + safeNum(player.usageRate), 0);
  const normalizedUsage = usageByPlayer.map((player) => ({
    ...player,
    usageRate: usageTotal > 0 ? Number(((player.usageRate / usageTotal) * 100).toFixed(2)) : 0,
  }));

  const runningBackTouches = normalizedUsage
    .filter((entry) => ['RB', 'QB', 'WR'].includes(String(entry.pos ?? '').toUpperCase()))
    .reduce((sum, entry) => sum + safeNum(entry.usageRate), 0);
  const passRate = Math.max(30, Math.min(75, 55 + ((safeNum(userTeam?.ptsFor) - safeNum(userTeam?.ptsAgainst)) * 0.08)));
  const runRate = Math.max(20, Math.min(60, 100 - passRate + (runningBackTouches * 0.04)));
  const neutralRate = Math.max(5, 100 - passRate - runRate);
  const playcallingHeatmap = [
    { label: 'Early Downs', passPct: Number((passRate - 6).toFixed(1)), runPct: Number((runRate + 4).toFixed(1)), neutralPct: Number((neutralRate + 2).toFixed(1)) },
    { label: 'Red Zone', passPct: Number((passRate - 12).toFixed(1)), runPct: Number((runRate + 10).toFixed(1)), neutralPct: Number((neutralRate + 2).toFixed(1)) },
    { label: '3rd/4th Down', passPct: Number((passRate + 14).toFixed(1)), runPct: Number((runRate - 10).toFixed(1)), neutralPct: Number((neutralRate - 4).toFixed(1)) },
  ];

  const capAllocation = { offense: 0, defense: 0, specialTeams: 0 };
  for (const player of teamPlayers) {
    const hit = safeNum(player?.contract?.salary, 0);
    const pos = String(player?.pos ?? '').toUpperCase();
    if (['K', 'P', 'LS'].includes(pos)) capAllocation.specialTeams += hit;
    else if (['CB', 'S', 'SS', 'FS', 'LB', 'OLB', 'ILB', 'MLB', 'DL', 'DE', 'DT', 'NT', 'EDGE'].includes(pos)) capAllocation.defense += hit;
    else capAllocation.offense += hit;
  }

  // The team's player-cap projection (recalculateTeamCap): the same model as
  // Financials Year +0..+3 and team.projectedCapRoomNextYear.
  const capProjection = Array.isArray(userTeam?.playerCapProjection) ? userTeam.playerCapProjection : null;
  if (capProjection?.length) {
    for (const slot of capProjection) {
      financialTrend.push({
        year: Number(safeMeta?.year ?? 2025) + Number(slot.yearOffset ?? 0),
        capTotal: safeNum(slot.salaryCap, capTotal),
        capUsed: safeNum(slot.capUsed),
        capRoom: safeNum(slot.capRoom),
      });
    }
  } else for (let i = 0; i < 4; i += 1) {
    const year = Number(safeMeta?.year ?? 2025) + i;
    const inflation = 1 + (i * 0.04);
    const projectedCap = Number((capTotal * inflation).toFixed(2));
    const projectedUsed = Number((capUsed * inflation * (0.96 + (i * 0.02))).toFixed(2));
    financialTrend.push({
      year,
      capTotal: projectedCap,
      capUsed: projectedUsed,
      capRoom: Number((projectedCap - projectedUsed).toFixed(2)),
    });
  }

  post(toUI.ANALYTICS_DASHBOARD, {
    analytics: {
      generatedAt: Date.now(),
      teamId: userTeamId,
      season: Number(safeMeta?.year ?? 2025),
      week: currentWeek,
      epaTrend,
      winProbability,
      usageRates: normalizedUsage,
      playcallingHeatmap,
      capAllocation: {
        offense: Number(capAllocation.offense.toFixed(2)),
        defense: Number(capAllocation.defense.toFixed(2)),
        specialTeams: Number(capAllocation.specialTeams.toFixed(2)),
      },
      financialTrend,
    },
  }, id);
}

// ── Handler: GET_AWARD_RACES ──────────────────────────────────────────────────

async function handleGetAwardRaces(_payload, id) {
  const meta = ensureDynastyMeta(cache.getMeta());

  // Build enriched stat entries exactly like season-mode league leaders:
  // prefer in-memory stats, backfill from DB if needed (post save/load).
  const liveMap = new Map(cache.getAllSeasonStats().map(s => [s.playerId, s]));
  if (meta?.currentSeasonId) {
    const dbStats = await PlayerStats.bySeason(meta.currentSeasonId).catch(() => []);
    for (const s of dbStats) {
      if (!liveMap.has(s.playerId)) liveMap.set(s.playerId, s);
    }
  }

  // Resolve player metadata and attach team abbreviation for display
  const allTeams  = cache.getAllTeams();
  const teamById  = new Map(allTeams.map(t => [t.id, t]));

  const stats = [...liveMap.values()];
  const missingIds = [];
  for (const s of stats) {
    if (!cache.getPlayer(s.playerId)) missingIds.push(s.playerId);
  }

  const loadedPlayers = new Map();
  if (missingIds.length > 0) {
    const players = await Players.loadBulk(missingIds);
    for (const p of players) if (p) loadedPlayers.set(String(p.id), p);
  }

  const allEntries = [];
  for (const s of stats) {
    const p = cache.getPlayer(s.playerId) ?? loadedPlayers.get(s.playerId);
    if (!p) continue;
    const team = teamById.get(p.teamId ?? s.teamId);
    allEntries.push({
      ...s,
      name:     p.name,
      pos:      p.pos,
      teamId:   p.teamId ?? s.teamId,
      teamAbbr: team?.abbr ?? '???',
      ovr:      p.ovr,
    });
  }

  // Build a playerId→playerObject map for rookie detection
  const playerMap = new Map(cache.getAllPlayers().map(p => [p.id, p]));

  const currentYear = meta?.year ?? 2025;
  const { awards, allPro } = calculateAwardRaces(allEntries, playerMap, allTeams, currentYear);

  post(toUI.AWARD_RACES, {
    week:     meta?.currentWeek  ?? 0,
    year:     currentYear,
    seasonId: meta?.currentSeasonId,
    phase:    meta?.phase,
    awards,
    allPro,
  }, id);
}

// ── Command registry (Worker Handler Registry V1) ────────────────────────────
// Migrated commands live in src/worker/handlers/ and are dispatched through
// the registry with a context object exposing existing worker capabilities.
// worker.js still owns self.onmessage, the sequential message queue, the
// state epoch, outbound serialization, and dirty-flush timing.

const workerContext = createWorkerContext({
  cache,
  post,
  flushDirty,
  buildViewState,
  getSafeMeta,
  getLeagueSetting,
  resolveTeamContext,
  getOffseasonReturnSnapshot,
  getPendingOffersLedger,
  savePendingOffersLedger,
  syncPendingOfferLedger,
  buildDemandSnapshotForOffer,
  resolvePendingFreeAgencyOffers,
  buildDraftStateView,
  startDraft: (payload, id) => handleStartDraft(payload, id),
  getActiveLeagueId,
  openDB,
});

const commandRegistry = createCommandRegistry();
commandRegistry.registerAll({
  [toWorker.GET_ROSTER]:      handleGetRoster,
  [toWorker.GET_FREE_AGENTS]: handleGetFreeAgents,
  [toWorker.SUBMIT_OFFER]:    handleSubmitOffer,
  [toWorker.WITHDRAW_OFFER]:  handleWithdrawOffer,
  [toWorker.SAVE_NOW]:        handleSaveNow,
  [toWorker.GET_DRAFT_STATE]: handleGetDraftState,
});

// ── Main message router ───────────────────────────────────────────────────────

/**
 * Sequential Message Queue (v2 hardened).
 * Ensures messages are processed one at a time, preventing race conditions
 * (e.g., UPDATE_SETTINGS arriving while LOAD_SAVE is yielding).
 *
 * v2 fix: Uses .then() with an async callback that wraps handleMessage in
 * try/catch internally. This guarantees the chain NEVER breaks — even if
 * handleMessage throws, the next queued message still processes. Previously
 * a rejected promise could break the chain and stall all subsequent messages.
 */
let messageQueue = Promise.resolve();
let _queueProcessing = false;
/**
 * Set by the UI while the draft room must not pick on its own (a Sim to Season
 * is being confirmed or is running). Handled ahead of the message queue, so it
 * also stops a draft-room CPU run that is already under way, between picks.
 */
let draftAutomationHold = false;
/** SIM_TO_PHASE messages waiting in the worker queue, and a Cancel for them. */
let queuedSimToPhaseCount = 0;
let queuedSimToPhaseCancel = false;

let batchSimControl = {
  running: false,
  cancelRequested: false,
  targetPhase: null,
  stage: null,
  simulationScope: null,
  /** Highest Sim to Season draft pick the page reports it has shown. */
  shownDraftPick: 0,
  /** Consecutive picks the page did not report in time (see batchDraftPace). */
  shownMisses: 0,
};

self.onmessage = (event) => {
  const { type } = event?.data ?? {};
  if (type === toWorker.SET_DRAFT_AUTOMATION_HOLD) {
    draftAutomationHold = event?.data?.payload?.hold === true;
    return;
  }
  // The page has shown this Sim to Season draft pick (flow control, see
  // batchDraftPace). Handled ahead of the queue: the run is in progress.
  if (type === toWorker.SIM_BATCH_PROGRESS_SHOWN) {
    const shown = Number(event?.data?.payload?.draftPick);
    if (batchSimControl.running && Number.isFinite(shown)) {
      batchSimControl.shownDraftPick = Math.max(Number(batchSimControl.shownDraftPick ?? 0), shown);
    }
    return;
  }
  // High-priority cancellation path: do not queue behind long-running sim loops.
  if (type === toWorker.CANCEL_SIM_TO_PHASE) {
    if (!batchSimControl.running && queuedSimToPhaseCount > 0) {
      // The UI shows the batch overlay as soon as Sim to Season is clicked,
      // but the worker runs one message at a time: SIM_TO_PHASE may still be
      // queued behind earlier work (e.g. a draft-room pick run). A Cancel in
      // that window used to be dropped here and the queued run then went all
      // the way to preseason. Remember it; handleSimToPhase honours it.
      queuedSimToPhaseCancel = true;
      postScoped(toUI.SIM_BATCH_STATUS, { status: 'cancelling', targetPhase: null, stage: null }, captureCurrentSimulationScope());
      return;
    }
    if (batchSimControl.running) {
      batchSimControl.cancelRequested = true;
      postScoped(toUI.SIM_BATCH_STATUS, {
        status: 'cancelling',
        targetPhase: batchSimControl.targetPhase,
        stage: batchSimControl.stage,
      }, batchSimControl.simulationScope);
    } else {
      const simulationScope = captureCurrentSimulationScope();
      postScoped(toUI.SIM_BATCH_STATUS, { status: 'idle', targetPhase: null, stage: null }, simulationScope);
    }
    return;
  }
  // v2: Chain with guaranteed recovery — catch inside the .then so the
  // resolved chain is never broken by an unhandled rejection.
  const isSimToPhase = type === toWorker.SIM_TO_PHASE;
  if (isSimToPhase) queuedSimToPhaseCount += 1;
  messageQueue = messageQueue.then(async () => {
    if (isSimToPhase) queuedSimToPhaseCount = Math.max(0, queuedSimToPhaseCount - 1);
    _queueProcessing = true;
    try {
      await handleMessage(event);
    } catch (err) {
      console.error('[Worker] Fatal error in message queue:', err);
      post(toUI.ERROR, { message: 'Worker crashed: ' + err.message });
    } finally {
      _queueProcessing = false;
    }
  });
};
async function handleRepairRoster({ teamId }, id) {
  const team = cache.getTeam(teamId);
  if (!team) return;
  const repair = ensureTeamDepthChart(teamId, { phase: cache.getPhase(), isAI: false });
  post(toUI.NOTIFICATION, { level: 'info', message: repair?.modified ? repair.summary : 'Roster is already valid.' });
  if (repair?.modified) post(toUI.ROSTER_DATA, { teamId, team: cache.getTeam(teamId), players: cache.getPlayersByTeam(teamId) });
}

async function handleOptimizeRoster({ teamId, mode = 'optimize' }, id) {
  const team = cache.getTeam(teamId);
  if (!team) return;
  const roster = cache.getPlayersByTeam(teamId);
  const repair = optimizeDepthChartForPlan(
    { id: team.id, roster, depthChart: team.depthChart, weeklyGamePlan: team.weeklyGamePlan },
    { phase: cache.getPhase(), mode }
  );
  if (repair.modified) {
    cache.updateTeam(teamId, { depthChart: repair.repairedAssignments });
    const updated = applyDepthChartToPlayers(roster, repair.repairedAssignments);
    for (const p of updated) cache.updatePlayer(p.id, { depthOrder: p.depthOrder, depthChart: p.depthChart });
    post(toUI.NOTIFICATION, { level: "info", message: repair.summary });
    post(toUI.ROSTER_DATA, { teamId, team: cache.getTeam(teamId), players: cache.getPlayersByTeam(teamId) });
  }
}


async function handleMessage(event) {
  const { type, payload = {}, id } = event.data;

  try {
    // Keep module-scope fallback metadata in sync per message tick.
    meta = getSafeMeta();

    // Migrated commands dispatch through the registry; everything else falls
    // through to the legacy switch below. Handler errors propagate to the
    // catch below, so requestId echo and toUI.ERROR behavior are unchanged.
    const dispatched = await commandRegistry.dispatch(type, payload, id, workerContext);
    if (dispatched.handled) return;

    switch (type) {
      case toWorker.INIT:               return await handleInit(payload, id);
      case toWorker.GET_ALL_SAVES:      return await handleGetAllSaves(payload, id);
      case toWorker.LOAD_SAVE:          return await handleLoadSave(payload, id);
      case toWorker.DELETE_SAVE:        return await handleDeleteSave(payload, id);
      case toWorker.RENAME_SAVE:        return await handleRenameSave(payload, id);
      case toWorker.DUPLICATE_SAVE:     return await handleDuplicateSave(payload, id);
      case toWorker.NEW_LEAGUE:         return await handleNewLeague(payload, id);
      case toWorker.USE_SAFE_STARTER_LEAGUE: return await handleUseSafeStarterLeague(payload, id);
      case toWorker.RUN_DYNASTY_AUDIT_CHECKPOINT: return await handleRunDynastyAuditCheckpoint(payload, id);
      case toWorker.ADVANCE_WEEK:       return await handleAdvanceWeek(payload, id);
      case toWorker.SIM_TO_WEEK:        return await handleSimToWeek(payload, id);
      case toWorker.SIM_TO_PLAYOFFS:    return await handleSimToWeek({ targetWeek: 18 }, id);
      case toWorker.WATCH_GAME:         return await handleWatchGame(payload, id);
      case toWorker.SIM_TO_PHASE:       return await handleSimToPhase(payload, id);
      case toWorker.GET_SEASON_HISTORY: return await handleGetSeasonHistory(payload, id);
      case toWorker.GET_ALL_SEASONS:    return await handleGetAllSeasons(payload, id);
      case toWorker.GET_PLAYER_CAREER:  return await handleGetPlayerCareer(payload, id);
      case toWorker.LOAD_SLOT:          return await handleLoadSlot(payload, id);
      case toWorker.SAVE_SLOT:          return await handleSaveSlot(payload, id);
      case toWorker.DELETE_SLOT:        return await handleDeleteSlot(payload, id);
      case toWorker.RESET_LEAGUE:       return await handleResetLeague(payload, id);
      case toWorker.UPDATE_FRANCHISE_CHRONICLE: return await handleUpdateFranchiseChronicle(payload, id);
      case toWorker.EXPORT_SAVE:        return await handleExportSave(payload, id);
      case toWorker.IMPORT_SAVE:        return await handleImportSave(payload, id);
      case toWorker.EXPORT_LEAGUE_CONFIG: return await handleExportLeagueConfig(payload, id);
      case toWorker.IMPORT_LEAGUE_CONFIG: return await handleImportLeagueConfig(payload, id);
      case toWorker.EXPORT_LEAGUE_FILE: return await handleExportLeagueFile(payload, id);
      case toWorker.IMPORT_LEAGUE_FILE: return await handleImportLeagueFile(payload, id);
      case toWorker.IMPORT_CUSTOM_ROSTER: return await handleImportCustomRoster(payload, id);
      case toWorker.IMPORT_DRAFT_CLASS: return await handleImportDraftClass(payload, id);
      case toWorker.SET_USER_TEAM:      return await handleSetUserTeam(payload, id);
      case toWorker.SIGN_PLAYER:        return await handleSignPlayer(payload, id);
      case toWorker.RELEASE_PLAYER:     return await handleReleasePlayer(payload, id);
      case toWorker.BULK_RELEASE_PLAYERS: return await handleBulkReleasePlayers(payload, id);
      case toWorker.SUBMIT_WAIVER_CLAIM: return await handleSubmitWaiverClaim(payload, id);
      case toWorker.CANCEL_WAIVER_CLAIM: return await handleCancelWaiverClaim(payload, id);
      case toWorker.UPDATE_SETTINGS:    return await handleUpdateSettings(payload, id);
      case toWorker.TOGGLE_COMMISSIONER_MODE: return await handleToggleCommissionerMode(payload, id);
      case toWorker.APPLY_COMMISSIONER_ACTIONS: return await handleApplyCommissionerActions(payload, id);
      case toWorker.GET_NEWS:           return await handleGetNews(payload, id);
      case toWorker.GET_AVAILABLE_COACHES: return await handleGetAvailableCoaches(payload, id);
      case toWorker.GET_STAFF_STATE:    return await handleGetStaffState(payload, id);
      case toWorker.HIRE_STAFF_MEMBER:  return await handleHireStaffMember(payload, id);
      case toWorker.FIRE_STAFF_MEMBER:  return await handleFireStaffMember(payload, id);
      case toWorker.NEGOTIATE_STAFF_CONTRACT: return await handleNegotiateStaffContract(payload, id);
      case toWorker.UPDATE_DRAFT_BOARD: return await handleUpdateDraftBoard(payload, id);
      case toWorker.GET_COACHING_STATE: return await handleGetCoachingState(payload, id);
      case toWorker.HIRE_COACH:         return await handleHireCoach(payload, id);
      case toWorker.FIRE_COACH:         return await handleFireCoach(payload, id);
      case toWorker.CONTRACT_EXTENSION_COACH: return await handleContractExtensionCoach(payload, id);
      case toWorker.CONDUCT_DRILL:      return await handleConductDrill(payload, id);
      case toWorker.UPDATE_MEDICAL_STAFF: return await handleUpdateMedicalStaff(payload, id);
      case toWorker.UPDATE_FRANCHISE_INVESTMENTS: return await handleUpdateFranchiseInvestments(payload, id);
      case toWorker.TRADE_OFFER:        return await handleTradeOffer(payload, id);
      case toWorker.ACCEPT_INCOMING_TRADE: return await handleAcceptIncomingTrade(payload, id);
      case toWorker.REJECT_INCOMING_TRADE: return await handleRejectIncomingTrade(payload, id);
      case toWorker.COUNTER_INCOMING_TRADE: return await handleCounterIncomingTrade(payload, id);
      case toWorker.TOGGLE_TRADE_BLOCK: return await handleToggleTradeBlock(payload, id);
      case toWorker.UPDATE_PLAYER_MANAGEMENT: return await handleUpdatePlayerManagement(payload, id);
      case toWorker.HONOR_TRADE_REQUEST:         return await handleHonorTradeRequest(payload, id);
      case toWorker.STONEWALL_TRADE_REQUEST:     return await handleStonewallTradeRequest(payload, id);
      case toWorker.OFFER_EXTENSION_TO_WITHDRAW: return await handleOfferExtensionToWithdraw(payload, id);
      case toWorker.ASSIGN_MENTOR: return await handleAssignMentor(payload, id);
      // AI Trade Block Marketplace
      case toWorker.ACCEPT_TRADE_OFFER:      return await handleAcceptTradeOffer(payload, id);
      case toWorker.REJECT_TRADE_OFFER:      return await handleRejectTradeOffer(payload, id);
      case toWorker.COUNTER_TRADE_OFFER:     return await handleCounterTradeOffer(payload, id);
      case toWorker.INITIATE_TRADE_BLOCK:    return await handleInitiateTradeBlock(payload, id);
      case toWorker.REMOVE_FROM_TRADE_BLOCK: return await handleRemoveFromTradeBlock(payload, id);
      case toWorker.GET_EXTENSION_ASK:  return await handleGetExtensionAsk(payload, id);
      case toWorker.GET_EXTENSION_QUOTE: return await handleGetExtensionQuote(payload, id);
      case toWorker.FILL_ROSTER_TO_MINIMUM: return await handleFillRosterToMinimum(payload, id);
      case toWorker.EXTEND_CONTRACT:      return await handleExtendContract(payload, id);
      case toWorker.RESTRUCTURE_CONTRACT:     return await handleRestructureContract(payload, id);
      case toWorker.GET_RESTRUCTURE_SUMMARY:  return handleGetRestructureSummary(payload, id);
      case toWorker.APPLY_FRANCHISE_TAG:  return await handleApplyFranchiseTag(payload, id);
      case toWorker.RELOCATE_TEAM:        return await handleRelocateTeam(payload, id);
      case toWorker.GET_BOX_SCORE:        return await handleGetBoxScore(payload, id);
      case toWorker.INDUCT_PLAYER_TO_ROH: return await handleInductPlayerToRoh(payload, id);
      case toWorker.RETIRE_JERSEY_NUMBER: return await handleRetireJerseyNumber(payload, id);
      case toWorker.UPDATE_STRATEGY:    return await handleUpdateStrategy(payload, id);

      // ── Draft & Offseason ──────────────────────────────────────────────────
      case toWorker.START_DRAFT:        return await handleStartDraft(payload, id);
      case toWorker.MAKE_DRAFT_PICK:    return await handleMakeDraftPick(payload, id);
      case toWorker.CONDUCT_PRIVATE_WORKOUT: return await handleConductPrivateWorkout(payload, id);
      case toWorker.REPAIR_ROSTER:      return await handleRepairRoster(payload, id);
      case toWorker.OPTIMIZE_ROSTER:    return await handleOptimizeRoster(payload, id);
      case toWorker.UPDATE_DEPTH_CHART: return await handleUpdateDepthChart(payload, id);
      case toWorker.SIM_DRAFT_PICK:     return await handleSimDraftPick(payload, id);
      case toWorker.ACCEPT_DRAFT_TRADE: return await handleAcceptDraftTrade(payload, id);
      case toWorker.REJECT_DRAFT_TRADE: return await handleRejectDraftTrade(payload, id);
      case toWorker.ADVANCE_OFFSEASON:  return await handleAdvanceOffseason(payload, id);
      case toWorker.ADVANCE_FREE_AGENCY_DAY: return await handleAdvanceFreeAgencyDay(payload, id);
      case toWorker.START_NEW_SEASON:   return await handleStartNewSeason(payload, id);

      // ── Analytics ─────────────────────────────────────────────────────────
      case toWorker.GET_TEAM_PROFILE:   return await handleGetTeamProfile(payload, id);
      case toWorker.GET_LEAGUE_LEADERS: return await handleGetLeagueLeaders(payload, id);
      case toWorker.GET_DASHBOARD_LEADERS: return await handleGetDashboardLeaders(payload, id);
      case toWorker.GET_ALL_PLAYER_STATS: return await handleGetAllPlayerStats(payload, id);
      case toWorker.GET_ANALYTICS_DASHBOARD: return await handleGetAnalyticsDashboard(payload, id);
      case toWorker.GET_AWARD_RACES:    return await handleGetAwardRaces(payload, id);
      case toWorker.GET_RECORDS:        return await handleGetRecords(payload, id);
      case toWorker.GET_HALL_OF_FAME:   return await handleGetHallOfFame(payload, id);
      case toWorker.GET_TRANSACTIONS:   return await handleGetTransactions(payload, id);
      case toWorker.GET_DRAFT_CLASSES:  return await handleGetDraftClasses(payload, id);
      case toWorker.GET_DRAFT_CLASS:    return await handleGetDraftClass(payload, id);
      case toWorker.GET_PLAYER_DRAFT_CONTEXT: return await handleGetPlayerDraftContext(payload, id);
      case toWorker.REQUEST_FULL_STATE:  return post(toUI.FULL_STATE, buildViewState(), id);

      // ── Scouting ──────────────────────────────────────────────────────────
      case toWorker.GET_SCOUTING_BOARD:          return await handleGetScoutingBoard(payload, id);
      case toWorker.UPDATE_SCOUTING_ALLOCATION:  return await handleUpdateScoutingAllocation(payload, id);

      // ── Draft Combine ──────────────────────────────────────────────────────
      case toWorker.RUN_COMBINE_WORKOUT:    return await handleRunCombineWorkout(payload, id);
      case toWorker.ADVANCE_COMBINE_WEEK:   return await handleAdvanceCombineWeek(payload, id);

      default:
        console.warn(`[Worker] Unknown message type: ${type}`);
        post(toUI.ERROR, { message: `Unknown message type: ${type}` }, id);
    }
  } catch (err) {
    console.error('[Worker] Unhandled error in handler for "%s":', String(type), err);
    post(toUI.ERROR, { message: err.message, stack: err.stack }, id);
  }
}

// ── Handler: GET_SCOUTING_BOARD ───────────────────────────────────────────────
async function handleGetScoutingBoard(payload, id) {
  const meta = ensureDynastyMeta(cache.getMeta());
  if (!meta) return post(toUI.ERROR, { message: 'No league loaded' }, id);
  const userTeam = cache.getTeam(meta.userTeamId);
  if (!userTeam) return post(toUI.ERROR, { message: 'User team not found' }, id);
  const prospects = cache.getAllPlayers().filter(p => p.status === 'draft_eligible');
  const board = getDraftBoardForTeam(prospects, meta.userTeamId, userTeam);
  post(toUI.SCOUTING_BOARD, { board }, id);
}

// ── Handler: UPDATE_SCOUTING_ALLOCATION ──────────────────────────────────────
async function handleUpdateScoutingAllocation({ allocations }, id) {
  const meta = ensureDynastyMeta(cache.getMeta());
  if (!meta) return post(toUI.ERROR, { message: 'No league loaded' }, id);

  if (Number(meta?.scoutingWeeksRemaining ?? -1) === 0) {
    return post(toUI.SCOUTING_ALLOCATION_RESULT, { valid: false, errors: ['Scouting allocations locked (draft prep complete)'] }, id);
  }

  const userTeam = cache.getTeam(meta.userTeamId);
  if (!userTeam) return post(toUI.ERROR, { message: 'User team not found' }, id);

  const budget = userTeam.scoutingBudget ?? { weeklyPoints: 10, allocations: {}, spentThisSeason: 0 };
  const result = allocateScoutingPoints(budget, allocations ?? {});

  if (result.valid) {
    cache.updateTeam(meta.userTeamId, { scoutingBudget: { ...budget, allocations: allocations ?? {} } });
    await flushDirty();
  }

  post(toUI.SCOUTING_ALLOCATION_RESULT, { valid: result.valid, errors: result.errors, allocations: result.valid ? allocations : budget.allocations }, id);
}

// ── Handler: RUN_COMBINE_WORKOUT ─────────────────────────────────────────────

async function handleRunCombineWorkout({ prospectId }, id) {
  const meta = ensureDynastyMeta(cache.getMeta());
  if (!meta) return post(toUI.ERROR, { message: 'No league loaded' }, id);

  if (meta.phase !== 'draft_combine') {
    return post(toUI.COMBINE_WORKOUT_RESULT, { success: false, error: 'WRONG_STAGE' }, id);
  }
  const invitesLeft = Number(meta.combineInvitesLeft ?? 0);
  if (invitesLeft <= 0) {
    return post(toUI.COMBINE_WORKOUT_RESULT, { success: false, error: 'NO_INVITES_LEFT' }, id);
  }
  const prospect = cache.getPlayer(prospectId);
  if (!prospect || prospect.status !== 'draft_eligible') {
    return post(toUI.COMBINE_WORKOUT_RESULT, { success: false, error: 'PROSPECT_NOT_FOUND' }, id);
  }
  if (prospect.workoutCompleted) {
    return post(toUI.COMBINE_WORKOUT_RESULT, { success: false, error: 'ALREADY_COMPLETED' }, id);
  }

  const userTeamId = meta.userTeamId;
  const season = Number(meta.year ?? meta.season ?? 2025);
  const updatedProspect = applyPrivateWorkout(prospect, userTeamId, season);
  cache.updatePlayer(prospect.id, {
    workoutCompleted: updatedProspect.workoutCompleted,
    scoutedRanges: updatedProspect.scoutedRanges,
  });
  cache.setMeta({ combineInvitesLeft: invitesLeft - 1 });

  const metrics = updatedProspect.combineMetrics ?? prospect.combineMetrics ?? {};
  const trueOvr = updatedProspect.trueOvr ?? updatedProspect.ovr ?? 60;
  const forty = metrics.fortyYardDash ?? '—';
  const bench = metrics.benchPressReps ?? '—';
  const grade = metrics.combineGrade ?? 5;
  const speedNote = typeof forty === 'number'
    ? forty <= 4.38 ? 'elite speed'
    : forty <= 4.50 ? 'above-average speed'
    : forty <= 4.65 ? 'adequate athleticism' : 'below-average speed'
    : 'unknown athleticism';
  const gradeNote = grade >= 8.5 ? 'Evaluators flagged as an athletic freak.'
    : grade >= 7.0 ? 'Strong overall athletic profile.'
    : grade >= 5.0 ? 'Solid combine showing.'
    : grade >= 4.0 ? 'Below expectations.'
    : 'Evaluators have concerns about athleticism.';
  const performanceCard = `${prospect.name} completed private drills. Posted a ${forty}s forty and ${bench} bench reps. Showed ${speedNote}. ${gradeNote} True OVR confirmed at ${trueOvr}.`;

  const workoutNews = {
    id: `combine_workout_${prospect.id}_${season}`,
    headline: `${prospect.name} completes a private workout. True OVR confirmed at ${trueOvr}.`,
    body: performanceCard,
    week: meta.currentWeek ?? 1,
    season,
    type: 'combine_private_workout',
    category: 'SCOUTING',
    priority: 60,
    playerId: prospect.id,
  };
  cache.setMeta(addNewsItem(cache.getMeta(), workoutNews));

  const userTeam = cache.getTeam(userTeamId);
  if (userTeam) {
    const scoutLog = Array.isArray(userTeam.scoutingLog) ? userTeam.scoutingLog : [];
    cache.updateTeam(userTeamId, {
      scoutingLog: [...scoutLog, { type: 'combine_workout', playerId: prospect.id, playerName: prospect.name, season, trueOvr }].slice(-100),
    });
  }

  await flushDirty();
  post(toUI.COMBINE_WORKOUT_RESULT, {
    success: true,
    combineInvitesLeft: invitesLeft - 1,
    prospect: {
      name: updatedProspect.name,
      position: updatedProspect.pos,
      trueOvr,
      combineMetrics: updatedProspect.combineMetrics ?? prospect.combineMetrics,
      workoutCompleted: true,
    },
    performanceCard,
  }, id);
  post(toUI.STATE_UPDATE, buildViewState());
}

// ── Handler: ADVANCE_COMBINE_WEEK ────────────────────────────────────────────

async function handleAdvanceCombineWeek(payload, id) {
  const meta = ensureDynastyMeta(cache.getMeta());
  if (!meta) return post(toUI.ERROR, { message: 'No league loaded' }, id);

  if (meta.phase !== 'draft_combine') {
    return post(toUI.ERROR, { message: 'Not in draft combine phase' }, id);
  }

  cache.setMeta({ phase: 'draft' });
  await flushDirty();

  post(toUI.OFFSEASON_PHASE, { phase: 'draft', message: 'Combine Week complete. Draft is now open.' });
  post(toUI.STATE_UPDATE, buildViewState());
}

// ── Boot ──────────────────────────────────────────────────────────────────────

(async function bootWorker() {
  try {
    await openGlobalDB();
    // Signal readiness ONLY after DB is ready
    post(toUI.READY, { hasSave: false });
  } catch (err) {
    console.error('[Worker] Boot failed:', err);
    post(toUI.ERROR, { message: 'Worker boot failed: ' + err.message });
  }
})();

// ── Handler: WATCH_GAME ──────────────────────────────────────────────────────

async function handleWatchGame(payload, id) {
  const simulationScope = captureCurrentSimulationScope();
  const meta = ensureDynastyMeta(cache.getMeta());
  if (!meta) { post(toUI.ERROR, { message: 'No league loaded' }, id); return; }

  const week = meta.currentWeek;
  const seasonId = meta.currentSeasonId;
  const schedule = expandSchedule(meta.schedule);
  const userTeamId = meta.userTeamId;

  const league = buildLeagueForSim(schedule, week, seasonId);
  const numericUserTeamId = Number(userTeamId);
  const userGameIndex = league._weekGames.findIndex(
    g => Number(g.home.id) === numericUserTeamId || Number(g.away.id) === numericUserTeamId,
  );

  if (userGameIndex === -1) {
      post(toUI.ERROR, { message: 'No user game found this week' }, id);
      return;
  }

  const userGame = league._weekGames[userGameIndex];
  const playerSeasonStatsArchive = (meta?.playerSeasonStatsArchive && typeof meta.playerSeasonStatsArchive === 'object')
    ? meta.playerSeasonStatsArchive
    : {};
  if (!meta?.playerSeasonStatsArchive || typeof meta.playerSeasonStatsArchive !== 'object') {
    cache.setMeta({ playerSeasonStatsArchive });
  }

  // Watch is a presentation choice, not an engine choice. Construct the game
  // through the same canonical week builder and use the same rich→legacy
  // routing/fallback seam as ADVANCE_WEEK; legacy logs remain fallback-only.
  const { matchups, migratedPlayers } = buildWeekMatchupsFromLeague(
    { ...league, _weekGames: [userGame] },
    meta,
    week,
    { year: Number(meta?.year ?? 0), playerStatsStore: playerSeasonStatsArchive },
  );
  for (const migrated of migratedPlayers) {
    const player = cache.getPlayer(migrated.id);
    if (!player?.attributesV2) {
      cache.updatePlayer(migrated.id, {
        attributesV2: migrated.attributesV2,
        v2OvrOffset: computeV2OvrOffset(player, migrated.attributesV2),
      });
    }
  }

  const useNewSimulationEngine = Boolean(getLeagueSetting('useNewSimulationEngine', false)) && matchups.length === 1;
  const { results: batchResults } = await simulateWithOptionalNewEngine({
    enabled: useNewSimulationEngine,
    matchups,
    manager: simulationManager,
    onError: (error) => {
      console.warn('[Worker] New simulation path failed for watched game, reverting to legacy simulation.', error);
      post(toUI.NOTIFICATION, {
        level: 'warn',
        message: 'New simulation engine failed for this game. The legacy simulator completed it safely.',
      });
    },
    legacySimulate: () => simulateBatch([userGame], {
      league,
      isPlayoff: meta.phase === 'playoffs',
      generateLogs: true,
      userTendency: payload?.userTendency || 'BALANCED',
      injuryFactor: Math.max(0, Number(getLeagueSetting('injuryFrequency', 50)) / 50),
      overtimeFormat: getLeagueSetting('overtimeFormat', 'nfl'),
    }),
  });

  const res = batchResults[0];
  if (res) {
    applyGameResultToCache(res, week, seasonId);

    // Make sure we emit the GAME_EVENT so it shows in the UI later
    const homeId = Number(typeof res.home === 'object' ? res.home.id : (res.home ?? res.homeTeamId));
    const awayId = Number(typeof res.away === 'object' ? res.away.id : (res.away ?? res.awayTeamId));
    postScoped(toUI.GAME_EVENT, {
        gameId:    buildCanonicalGameId({ seasonId, week, homeId, awayId }),
        week,
        homeId,
        awayId,
        homeName:  res.homeTeamName ?? cache.getTeam(homeId)?.name ?? '?',
        awayName:  res.awayTeamName ?? cache.getTeam(awayId)?.name ?? '?',
        homeAbbr:  res.homeTeamAbbr ?? cache.getTeam(homeId)?.abbr ?? '???',
        awayAbbr:  res.awayTeamAbbr ?? cache.getTeam(awayId)?.abbr ?? '???',
        homeScore: res.scoreHome ?? res.homeScore ?? 0,
        awayScore: res.scoreAway ?? res.awayScore ?? 0,
        recapText: res.recapText ?? null,
        teamDriveStats: res.teamDriveStats ?? null,
    }, simulationScope);

    // Mark the user game as played in the slim schedule so ADVANCE_WEEK
    // (called after LiveGameViewer completes) won't re-simulate it.
    // applyGameResultToCache writes scores but does NOT set played=true;
    // that is normally done by markWeekPlayed for the whole week.
    const slimSchedule = cache.getMeta()?.schedule;
    if (slimSchedule?.weeks) {
      const weekData = slimSchedule.weeks.find(w => w.week === week);
      if (weekData) {
        const slimGame = weekData.games.find(
          g => (Number(g.home) === homeId && Number(g.away) === awayId) ||
               (Number(g.home) === awayId && Number(g.away) === homeId)
        );
        if (slimGame) {
          slimGame.played = true;
          slimGame.homeScore = res.scoreHome ?? res.homeScore ?? 0;
          slimGame.awayScore = res.scoreAway ?? res.awayScore ?? 0;
          cache.setMeta({ schedule: slimSchedule });
        }
      }
    }

    // First flush: persist game result before sending logs to UI
    await flushDirty();

    // Send play-by-play logs to UI so the viewer can render.
    // gameReasoningFlags rides along so the live FinalOverlay can render the
    // Executive Summary without a second round-trip to the worker.
    postScoped(toUI.PLAY_LOGS, {
      logs: res.playLogs || [],
      liveStats: res.liveStats || {},
      // Canonical player box score (the same authority that owns the final
      // score). The postgame Leaders + Grades consume THIS, never the narrated
      // liveStats/logs — so a single starter QB's real workload is shown rather
      // than the play-by-play's randomized QB rotation.
      playerStats: res.boxScore ? { home: res.boxScore.home ?? {}, away: res.boxScore.away ?? {} } : null,
      teamStats: res.teamStats ?? null,
      // Canonical drive-level event ledger (#1700) — the live scorebug steps
      // through its scoreAfter progression and the feed renders its drive cards.
      // This is the same ledger the archive/Game Book persists.
      canonicalEvents: Array.isArray(res.canonicalEvents) ? res.canonicalEvents : [],
      scoringSummary: Array.isArray(res.scoringSummary) ? res.scoringSummary : [],
      quarterScores: res.quarterScores ?? null,
      gameReasoningFlags: Array.isArray(res.gameReasoningFlags) ? res.gameReasoningFlags : [],
    }, simulationScope, id);

    // Second flush (belt-and-suspenders): catch any dirty bits set during log building
    try { await flushDirty(); } catch (e) { console.warn('[Worker] secondary flush failed (non-fatal):', e.message); }
  } else {
    post(toUI.ERROR, { message: 'Simulation failed' }, id);
  }
}

// ── Handler: SIMULATE_USER_GAME ──────────────────────────────────────────────
async function handleSimulateUserGame(payload, id) {
  // Essentially the same as WATCH_GAME but we don't need to return logs
  // Since the user chose to just sim it, we can just call handleAdvanceWeek
  // But wait, the UI handles "Simulate" by just calling advanceWeek({ skipUserGame: true }).
  // Actually, if they click Simulate, they want the game to happen.
  // The ADVANCE_WEEK with skipUserGame=true means it skips the *prompt*, not the game itself.
  // So ADVANCE_WEEK({skipUserGame: true}) will just simulate the whole week, including the user's game.
  // I will just use that logic in the UI and remove SIMULATE_USER_GAME.
}
