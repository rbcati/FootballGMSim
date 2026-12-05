/**
 * useWorker.js
 *
 * React hook that owns the game Web Worker singleton for the lifetime of the app.
 *
 * Responsibilities:
 *  - Spawn the worker once on mount, terminate on unmount
 *  - Route every inbound worker message to the correct state setter
 *  - Expose a stable `send(type, payload)` function for the UI to use
 *  - Expose a `request(type, payload)` function that returns a Promise
 *    resolved when the worker echoes back the matching correlation id
 *  - Track a loading/simulating flag
 *  - Expose the latest view-state snapshot and last week's results
 *
 * The hook does NOT store the full league object.  It only stores the
 * view-model slices the worker sends back (buildViewState shape).
 */

import { useEffect, useRef, useCallback, useReducer, useMemo, useSyncExternalStore } from 'react';
import { __invalidateStableRouteRequestCache } from "./useStableRouteRequest.js";
import { buildLeagueCacheScopeKey } from "../utils/requestLoopGuard.js";
import {
  toWorker,
  toUI,
  buildMessage as buildMsg,
  WorkerMessages,
  withRequestId,
  handleWorkerMessage,
} from '../../worker/workerApi.js';
import { applyLeagueDelta, decodeWorkerPayload } from '../../worker/serialization.js';
import { getLeagueIdentity } from '../utils/leagueIdentity.js';
import { isScopedSimulationMessage, shouldAcceptSimulationScope } from '../../worker/simulationScope.js';

const WORKER_REQUEST_TIMEOUT_MS = 20000;
const WORKER_TIMEOUT_BY_TYPE = Object.freeze({
  [toWorker.GET_DRAFT_STATE]: 120000,
  // Building the draft class is several seconds of work and the request can
  // queue behind other worker jobs; 20s reported false failures on slow devices.
  [toWorker.START_DRAFT]: 120000,
  // Season rollover and the re-signing → FA transition run the whole league's
  // progression/contract lifecycle; a 20s timeout would report a false failure.
  [toWorker.START_NEW_SEASON]: 180000,
  [toWorker.ADVANCE_OFFSEASON]: 180000,
});

/**
 * A START_DRAFT that timed out in the UI may still finish in the worker (it
 * is queued behind other work on a slow machine). Once the worker shows the
 * draft started, or the league has moved past the draft, that timeout is no
 * longer true: drop it instead of leaving a stale banner up.
 */
const START_DRAFT_TIMEOUT_RE = /(Request timed out: START_DRAFT|Worker timeout while handling START_DRAFT)/;
export function clearResolvedDraftTimeout(error, league) {
  if (!error || !START_DRAFT_TIMEOUT_RE.test(String(error))) return error;
  const draftUnderway = Boolean(league?.draftStarted);
  const pastDraft = league?.phase != null && league.phase !== 'draft';
  return draftUnderway || pastDraft ? null : error;
}

// ── State shape ───────────────────────────────────────────────────────────────

/**
 * Sim to Season's per-pick draft progress ("Draft · Pick N of 224").
 *
 * Kept outside the reducer on purpose: a reducer update re-renders the whole
 * App, including the draft room under the overlay, once per pick. On a slow
 * browser that work saturated the main thread (PR #1809 round 5): the overlay
 * fell many picks behind the worker and a Cancel click waited seconds to run,
 * reaching the worker only after the new season had been saved. Only the
 * overlay's progress line subscribes to this store.
 */
const batchDraftProgressStore = (() => {
  let value = null;
  const listeners = new Set();
  return {
    get: () => value,
    set(next) {
      if (value === next) return;
      if (value && next && value.draftPick === next.draftPick && value.draftTotal === next.draftTotal && value.stage === next.stage) return;
      value = next;
      listeners.forEach((listener) => listener());
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
})();

/** `{ draftPick, draftTotal, stage }` of the running Sim to Season draft, or null. */
export function useBatchDraftProgress() {
  return useSyncExternalStore(batchDraftProgressStore.subscribe, batchDraftProgressStore.get, batchDraftProgressStore.get);
}

/** Test hook: the store's current value. */
export const __getBatchDraftProgress = () => batchDraftProgressStore.get();

/**
 * Routes SIM_BATCH_PROGRESS. Draft-pick progress goes to the progress store;
 * the reducer is only updated when the phase, week, stage or target changes.
 * Returns the reducer action to dispatch, or null.
 */
export function routeBatchSimProgress(payload = {}, lastRef = { current: null }) {
  const draftPick = payload?.draftPick ?? null;
  if (draftPick != null || payload?.stage === 'season_rollover' || payload?.stage === 'season_commit') {
    batchDraftProgressStore.set({ draftPick, draftTotal: payload?.draftTotal ?? null, stage: payload?.stage ?? null });
  }
  const key = `${payload?.phase ?? ''}|${payload?.currentWeek ?? ''}|${payload?.stage ?? ''}|${payload?.targetPhase ?? ''}`;
  if (lastRef.current === key) return null;
  lastRef.current = key;
  return {
    type: 'BATCH_SIM_PROGRESS', currentWeek: payload?.currentWeek, phase: payload?.phase,
    stage: payload?.stage ?? null,
  };
}

export const INITIAL_WORKER_STATE = {
  /** true while the worker is handling a command */
  busy:         false,
  /** true while multi-game sim is in progress */
  simulating:   false,
  /** progress 0-100 during simulation */
  simProgress:  0,
  /** batch sim state (Sim to... operations) */
  batchSim:     null,   // { currentWeek, phase, targetPhase } or null
  /** worker announced it loaded + ready */
  workerReady:  false,
  /** true if a save exists (worker confirmed on INIT) */
  hasSave:      false,
  /** true once the first FULL_STATE baseline has been committed to the active state pool */
  isHydrated:   false,
  /** the view-model slice from the worker */
  league:       null,   // { seasonId, year, week, phase, userTeamId, teams[] }
  /** results from the last simulated week */
  lastResults:  null,
  /** week number that produced lastResults */
  lastSimWeek:  null,
  /**
   * Live game events received during the current simulation.
   * Each entry: { gameId, week, homeId, awayId, homeName, awayName,
   *               homeAbbr, awayAbbr, homeScore, awayScore }
   * Cleared when a new simulation starts.
   */
  gameEvents:   [],
  /**
   * The Super Bowl's WEEK_COMPLETE results. Kept separately because the same
   * advance flips the phase to offseason_resign, which clears lastResults.
   * { seasonId, year, week, results } | null
   */
  seasonFinale: null,
  /** last error message */
  error:        null,
  /** notification queue */
  notifications:[],
  notificationMemory: {},
  promptUserGame: false,
  userGameLogs: null,
  userGameLiveStats: null,
  userGamePlayerStats: null,
  userGameTeamStats: null,
  userGameCanonicalEvents: null,
  userGameScoringSummary: null,
  userGameQuarterScores: null,
  userGameReasoningFlags: null,
  lastWorkerMessageType: null,
};

function isWeeklyResultsPhase(phase) {
  return phase === 'preseason' || phase === 'regular' || phase === 'playoffs';
}

/**
 * Returns false only when the incoming STATE_UPDATE carries a `_stateEpoch`
 * that is strictly lower than the last accepted epoch, indicating the packet
 * pre-dates the most recent FULL_STATE baseline (e.g. a delayed delta from a
 * previous load or advance-week cycle that arrived after a new FULL_STATE).
 *
 * Safety rules:
 *  - Missing epoch (legacy payload, no `_stateEpoch`) → always accepted.
 *  - No baseline yet (lastAcceptedEpoch === 0)          → always accepted.
 *  - Equal epoch                                        → accepted (same session).
 *  - Higher epoch                                       → accepted (defensive).
 *  - Strictly lower epoch                               → DROPPED (stale packet).
 *
 * @param {object} payload           Raw STATE_UPDATE payload from the worker
 * @param {number} lastAcceptedEpoch Epoch value from the last accepted FULL_STATE
 * @returns {boolean} true → accept, false → drop
 */
export function shouldAcceptStateUpdate(payload = {}, lastAcceptedEpoch = 0) {
  const incomingEpoch = payload?._stateEpoch ?? null;
  // Legacy payloads without epoch: always accept to preserve existing behaviour.
  if (incomingEpoch === null) return true;
  // No baseline established yet: accept everything.
  if (lastAcceptedEpoch <= 0) return true;
  // Drop only clearly stale packets (incoming epoch < last accepted).
  return incomingEpoch >= lastAcceptedEpoch;
}

export function shouldAcceptBootScopedPayload(payload = {}, activeBootRequestId = null, ignoredBootRequestIds = []) {
  const requestId = payload?.bootRequestId ?? null;
  if (!requestId) return true;
  const ignored = ignoredBootRequestIds instanceof Set
    ? ignoredBootRequestIds
    : new Set(Array.isArray(ignoredBootRequestIds) ? ignoredBootRequestIds : []);
  if (ignored.has(requestId)) return false;
  if (activeBootRequestId && requestId !== activeBootRequestId) return false;
  return true;
}

export function syncAcceptedSimulationScope(baseline = {}, payload = {}) {
  return {
    stateEpoch: payload?._stateEpoch != null ? payload._stateEpoch : baseline.stateEpoch,
    activeLeagueId: Object.prototype.hasOwnProperty.call(payload ?? {}, 'activeLeagueId')
      ? payload.activeLeagueId
      : baseline.activeLeagueId,
    franchiseGenerationId: Object.prototype.hasOwnProperty.call(payload ?? {}, 'franchiseGenerationId')
      ? payload.franchiseGenerationId
      : baseline.franchiseGenerationId,
  };
}

export function workerReducer(state, action) {
  switch (action.type) {
    case 'BUSY':
      return { ...state, busy: true, error: null };
    // CLEAR_BUSY is used by silent (read-only) requests so they don't
    // accidentally zero out simulating/simProgress mid-simulation.
    case 'CLEAR_BUSY':
      return { ...state, busy: false };
    case 'IDLE':
      return { ...state, busy: false, simulating: false, simProgress: 0 };
    case 'WORKER_READY':
      return { ...state, workerReady: true, hasSave: action.hasSave ?? false, busy: false, lastWorkerMessageType: action.messageType ?? state.lastWorkerMessageType };
    case 'FULL_STATE': {
      const previousLeagueId = getLeagueIdentity(state.league);
      const incomingLeagueId = getLeagueIdentity(action.payload);
      const isLeagueSwitch = previousLeagueId != null && incomingLeagueId != null && previousLeagueId !== incomingLeagueId;
      const previousGenerationId = state.league?.franchiseGenerationId ?? null;
      const incomingGenerationId = action.payload?.franchiseGenerationId ?? null;
      const isFranchiseReplacement = previousGenerationId != null
        && incomingGenerationId != null
        && String(previousGenerationId) !== String(incomingGenerationId);
      const shouldClearTransients = isLeagueSwitch || isFranchiseReplacement;
      return {
        ...state, busy: false, simulating: false,
        simProgress: shouldClearTransients ? 0 : state.simProgress,
        batchSim: null, isHydrated: true, league: action.payload,
        error: clearResolvedDraftTimeout(state.error, action.payload),
        ...(['preseason', 'regular'].includes(action.payload?.phase) ? { seasonFinale: null } : {}),
        ...(shouldClearTransients ? {
          lastResults: null, lastSimWeek: null, gameEvents: [], promptUserGame: false,
          seasonFinale: null,
          userGameLogs: null, userGameLiveStats: null, userGamePlayerStats: null,
          userGameTeamStats: null, userGameCanonicalEvents: null,
          userGameScoringSummary: null, userGameQuarterScores: null,
          userGameReasoningFlags: null, draftTradeProposal: null,
        } : {}),
        lastWorkerMessageType: action.messageType ?? state.lastWorkerMessageType,
      };
    }
    case 'STATE_UPDATE': {
      // Also clear busy: send()-based actions (releasePlayer, setUserTeam)
      // respond with STATE_UPDATE and have no other mechanism to clear the flag.
      // The payload may be a delta without `phase`; judge the MERGED league's
      // phase so weekly results never linger into the offseason.
      const league = { ...(state.league ?? {}), ...action.payload };
      return {
        ...state,
        busy: false,
        lastWorkerMessageType: action.messageType ?? state.lastWorkerMessageType,
        league,
        error: clearResolvedDraftTimeout(state.error, league),
        ...(league?.phase && !isWeeklyResultsPhase(league.phase)
          ? { lastResults: [], lastSimWeek: null, gameEvents: [] }
          : {}),
        ...(['preseason', 'regular'].includes(action.payload?.phase) ? { seasonFinale: null } : {}),
      };
    }
    case 'PROMPT_USER_GAME':
      return { ...state, busy: false, simulating: false, simProgress: 0, promptUserGame: true, userGameLogs: null };
    case 'PLAY_LOGS':
      return { ...state, busy: false, simulating: false, promptUserGame: false, userGameLogs: action.logs, userGameLiveStats: action.liveStats || null, userGamePlayerStats: action.playerStats || null, userGameTeamStats: action.teamStats || null, userGameCanonicalEvents: Array.isArray(action.canonicalEvents) ? action.canonicalEvents : null, userGameScoringSummary: Array.isArray(action.scoringSummary) ? action.scoringSummary : null, userGameQuarterScores: action.quarterScores || null, userGameReasoningFlags: action.gameReasoningFlags || [] };
    case 'CLEAR_USER_GAME':
      return { ...state, promptUserGame: false, userGameLogs: null, userGameLiveStats: null, userGamePlayerStats: null, userGameTeamStats: null, userGameCanonicalEvents: null, userGameScoringSummary: null, userGameQuarterScores: null, userGameReasoningFlags: null };
    case 'CLEAR_RESULTS':
      return { ...state, lastResults: [], lastSimWeek: null, gameEvents: [] };
    case 'SIM_START':
      return { ...state, simulating: true, simProgress: 0, gameEvents: [], promptUserGame: false, userGameLogs: null, userGamePlayerStats: null, userGameTeamStats: null, userGameCanonicalEvents: null, userGameScoringSummary: null, userGameQuarterScores: null, userGameReasoningFlags: null };
    case 'BATCH_SIM_START':
      return { ...state, busy: true, batchSim: { currentWeek: 0, phase: '', targetPhase: action.targetPhase, status: 'running' } };
    case 'BATCH_SIM_PROGRESS':
      return {
        ...state,
        batchSim: {
          ...state.batchSim, currentWeek: action.currentWeek, phase: action.phase,
          stage: action.stage ?? null,
        },
      };
    case 'BATCH_SIM_CANCEL_REQUESTED':
      // Immediate feedback on Cancel: the overlay says "Cancelling" and the
      // button disables before the worker's reply arrives.
      if (!state.batchSim || !['running', undefined, null].includes(state.batchSim.status)) return state;
      return { ...state, batchSim: { ...state.batchSim, status: 'cancelling' } };
    case 'BATCH_SIM_STATUS':
      return {
        ...state,
        busy: action.status === 'running' || action.status === 'cancelling',
        batchSim: action.status === 'idle'
          ? null
          : {
              ...(state.batchSim ?? {}),
              targetPhase: action.targetPhase ?? state.batchSim?.targetPhase ?? null,
              phase: action.stage ?? state.batchSim?.phase ?? '',
              status: action.status,
            },
      };
    case 'BATCH_SIM_DONE':
      return { ...state, busy: false, batchSim: null };
    case 'SIM_PROGRESS':
      return {
        ...state,
        simProgress: action.total > 0
          ? Math.round((action.done / action.total) * 100)
          : 0,
      };
    case 'WEEK_COMPLETE':
      return {
        ...state,
        simulating:  false,
        busy:        false,
        simProgress: 100,
        lastResults: action.results,
        lastSimWeek: action.week ?? null,
        seasonFinale: action.isSeasonOver && action.phase === 'offseason_resign' && Array.isArray(action.results) && action.results.length > 0
          ? { seasonId: state.league?.seasonId ?? null, year: state.league?.year ?? null, week: action.week ?? null, results: action.results }
          : state.seasonFinale,
        league:      {
          ...(state.league ?? {}),
          week:  action.nextWeek,
          phase: action.phase,
          teams: action.standings ?? state.league?.teams,
        },
      };
    case 'GAME_EVENT':
      return { ...state, gameEvents: [...state.gameEvents, action.event] };
    case 'DRAFT_TRADE_OFFER':
      return { ...state, draftTradeProposal: action.proposal ?? null };
    case 'ERROR':
      return { ...state, busy: false, simulating: false, error: action.message, lastWorkerMessageType: action.messageType ?? state.lastWorkerMessageType };
    case 'WORKER_MESSAGE':
      return { ...state, lastWorkerMessageType: action.messageType ?? null };
    case 'NOTIFY':
      {
        const now = Date.now();
        const message = String(action.message ?? '').trim();
        const fingerprint = message.toLowerCase();
        const prev = state.notificationMemory?.[fingerprint];
        const dedupeWindowMs = 1000 * 60 * 2;
        if (prev && (now - prev.ts) < dedupeWindowMs) {
          return state;
        }
        return {
          ...state,
          notifications: [
            ...state.notifications.slice(-9),   // keep last 10
            { id: now, level: action.level, message, retryable: action.retryable ?? false },
          ],
          notificationMemory: {
            ...(state.notificationMemory ?? {}),
            [fingerprint]: { ts: now },
          },
        };
      }
    case 'DISMISS_NOTIFY':
      return {
        ...state,
        notifications: state.notifications.filter(n => n.id !== action.id),
      };
    default:
      return state;
  }
}

// ── Hook ──────────────────────────────────────────────────────────────────────

export function useWorker() {
  const [state, dispatch] = useReducer(workerReducer, INITIAL_WORKER_STATE);
  const leagueRef = useRef(null);
  useEffect(() => {
    leagueRef.current = state.league;
  }, [state.league]);

  /** Ref to the worker instance so it can be used inside callbacks without re-renders. */
  const workerRef = useRef(null);

  /**
   * Pending promise resolvers keyed by message correlation id.
   * Map<id, { resolve, reject }>
   */
  const pendingRef = useRef(new Map());
  const depthChartSaveRef = useRef({
    timerId: null,
    latestUpdates: null,
    waiters: [],
  });
  const activeBootRequestIdRef = useRef(null);
  const ignoredBootRequestIdsRef = useRef(new Set());
  const hasFullStateBaselineRef = useRef(false);
  /**
   * Last _stateEpoch value from an accepted FULL_STATE.
   * Used by the stale-packet guard to drop STATE_UPDATE messages whose epoch
   * is lower than the most recently accepted authoritative snapshot.
   */
  const lastAcceptedEpochRef = useRef(0);
  const acceptedSimulationLeagueIdRef = useRef(null);
  const lastBatchProgressKeyRef = useRef(null);
  const acceptedFranchiseGenerationIdRef = useRef(null);

  // ── Spawn worker once ──────────────────────────────────────────────────────
  useEffect(() => {
    const worker = new Worker(
      new URL('../../worker/worker.js', import.meta.url),
      { type: 'module' }
    );
    workerRef.current = worker;

    worker.onmessage = (event) => {
      const { type, payload: rawPayload = {}, id } = event.data;
      // Large non-state replies arrive JSON-wrapped (serializePayloadForPost).
      const payload = decodeWorkerPayload(rawPayload) ?? {};
      const staleSimulationMessage = isScopedSimulationMessage(type) && !shouldAcceptSimulationScope(payload, {
        stateEpoch: lastAcceptedEpochRef.current,
        activeLeagueId: acceptedSimulationLeagueIdRef.current,
        franchiseGenerationId: acceptedFranchiseGenerationIdRef.current,
      });

      // A discarded response still settles its caller as an intentional
      // cancellation, but must not clear busy/progress owned by the new save.
      if (staleSimulationMessage) {
        if (id && pendingRef.current.has(id)) {
          const { resolve, timeoutId } = pendingRef.current.get(id);
          pendingRef.current.delete(id);
          if (timeoutId) clearTimeout(timeoutId);
          resolve({ type, payload, discarded: true });
        }
        return;
      }
      // Invalidate route-detail cache on material changes
      if (type === toUI.READY || type === toUI.FULL_STATE) {
        __invalidateStableRouteRequestCache(); // Full wipe for new saves/reset
      } else if (
        type === toUI.STATE_UPDATE ||
        type === toUI.WEEK_COMPLETE ||
        type === toUI.SEASON_START ||
        type === toUI.OFFSEASON_PHASE
      ) {
        const currentScope = buildLeagueCacheScopeKey(leagueRef.current);
        __invalidateStableRouteRequestCache(currentScope);
      }


      // Resolve/reject any waiting promise first.
      // Silent requests (getRoster, getFreeAgents, history lookups) never set
      // busy=true, so they must NOT dispatch IDLE which would zero out
      // simulating/simProgress mid-simulation.
      if (id && pendingRef.current.has(id)) {
        const { resolve, reject, silent, timeoutId } = pendingRef.current.get(id);
        pendingRef.current.delete(id);
        if (timeoutId) clearTimeout(timeoutId);
        if (type === toUI.ERROR) {
          const err = new Error(payload.message || 'Worker request failed');
          err.loadResult = payload?.loadResult ?? null;
          reject(err);
        }
        else resolve({ type, payload });
        dispatch({ type: silent ? 'CLEAR_BUSY' : 'IDLE' });
      }

      // Per-pick Sim to Season messages must not re-render the App (see
      // batchDraftProgressStore): DRAFT_PICK_MADE has no UI consumer, and
      // draft progress only updates the overlay's progress line.
      if (type === toUI.DRAFT_PICK_MADE) return;
      if (type === toUI.SIM_BATCH_PROGRESS) {
        const progressAction = routeBatchSimProgress(payload, lastBatchProgressKeyRef);
        if (progressAction) dispatch(progressAction);
        return;
      }

      dispatch({ type: 'WORKER_MESSAGE', messageType: type });

      // Result-routing for straightforward result messages is owned by workerApi.
      // Stateful messages (epoch/boot-scope guards, manifest persistence, reload)
      // fall through to the switch below.
      if (handleWorkerMessage({ type, payload, requestId: id }, dispatch)) {
        return;
      }

      // Then update React state (stateful cases only)
      switch (type) {
        case toUI.FULL_STATE:
          if (!shouldAcceptBootScopedPayload(payload, activeBootRequestIdRef.current, ignoredBootRequestIdsRef.current)) {
            break;
          }
          // Record the epoch from this authoritative snapshot.  Any subsequent
          // STATE_UPDATE with a lower epoch will be treated as stale and dropped.
          // Reset tracking on every accepted FULL_STATE (new league, load, reset).
          if (payload?._stateEpoch != null) {
            lastAcceptedEpochRef.current = payload._stateEpoch;
          }
          acceptedSimulationLeagueIdRef.current = payload?.activeLeagueId ?? null;
          acceptedFranchiseGenerationIdRef.current = payload?.franchiseGenerationId ?? null;
          if (payload?.bootRequestId && activeBootRequestIdRef.current === payload.bootRequestId) {
            activeBootRequestIdRef.current = null;
          }
          hasFullStateBaselineRef.current = true;
          dispatch({ type: 'FULL_STATE', payload, messageType: type });
          break;
        case toUI.STATE_UPDATE: {
          if (!hasFullStateBaselineRef.current) {
            worker.postMessage(withRequestId(buildMsg(toWorker.REQUEST_FULL_STATE)));
            break;
          }
          // Stale-epoch guard: drop STATE_UPDATE packets whose epoch pre-dates the
          // last accepted FULL_STATE baseline.  Triggers a fresh-state request so
          // the UI recovers to a consistent snapshot without any rollback risk.
          if (!shouldAcceptStateUpdate(payload, lastAcceptedEpochRef.current)) {
            worker.postMessage(withRequestId(buildMsg(toWorker.REQUEST_FULL_STATE)));
            break;
          }
          const merged = applyLeagueDelta(leagueRef.current ?? {}, payload);
          if (merged?._requiresFullState) {
            worker.postMessage(withRequestId(buildMsg(toWorker.REQUEST_FULL_STATE)));
            break;
          }
          // SAVE_SLOT intentionally changes only the storage identity and sends
          // it through this authoritative delta. Synchronize the ingress scope
          // before a following Week 1 event can arrive; omitted partial fields
          // retain their established baseline values.
          const acceptedScope = syncAcceptedSimulationScope({
            stateEpoch: lastAcceptedEpochRef.current,
            activeLeagueId: acceptedSimulationLeagueIdRef.current,
            franchiseGenerationId: acceptedFranchiseGenerationIdRef.current,
          }, payload);
          lastAcceptedEpochRef.current = acceptedScope.stateEpoch;
          acceptedSimulationLeagueIdRef.current = acceptedScope.activeLeagueId;
          acceptedFranchiseGenerationIdRef.current = acceptedScope.franchiseGenerationId;
          // Dispatch only the delta so the reducer merges it into the CURRENT
          // league. leagueRef is refreshed by an effect after render, so two
          // deltas arriving back-to-back (e.g. EXTEND_CONTRACT's update then the
          // chronicle save's update) used to merge the second into a stale
          // league and silently revert the first one's rosters/decisions.
          // applyLeagueDelta is a plain key replacement, so this is equivalent.
          const { _isDelta: _deltaMarker, _stateEpoch: _deltaEpoch, ...deltaFields } = payload ?? {};
          leagueRef.current = merged;
          dispatch({ type: 'STATE_UPDATE', payload: deltaFields, messageType: type });
          break;
        }
        case toUI.ERROR:
          if (!shouldAcceptBootScopedPayload(payload, activeBootRequestIdRef.current, ignoredBootRequestIdsRef.current)) {
            break;
          }
          dispatch({ type: 'ERROR', message: payload.message, messageType: type });
          break;
        case toUI.RELOAD_REQUIRED:
          // The IDB was blocked or version-changed — a page reload is the only
          // safe recovery.  We notify the user then reload after a short delay
          // so they can read the message.
          console.warn('[useWorker] RELOAD_REQUIRED received:', payload?.reason);
          dispatch({ type: 'NOTIFY', level: 'warn', message: 'Database conflict detected — reloading to recover…' });
          setTimeout(() => window.location.reload(), 2000);
          break;
        case WorkerMessages.SAVE_MANIFEST_UPDATE:
          // Mirror save metadata to localStorage so iOS Safari can recover the
          // save list even if IndexedDB is wiped while the app is backgrounded.
          try {
            const existing = JSON.parse(localStorage.getItem('gmsim_save_manifest') || '[]');
            const idx = existing.findIndex(s => s.id === payload.id);
            if (idx >= 0) existing[idx] = payload;
            else existing.push(payload);
            localStorage.setItem('gmsim_save_manifest', JSON.stringify(existing));
          } catch (_e) { /* non-fatal */ }
          break;
        case WorkerMessages.SAVE_MANIFEST_REMOVE:
          try {
            const existing = JSON.parse(localStorage.getItem('gmsim_save_manifest') || '[]');
            localStorage.setItem(
              'gmsim_save_manifest',
              JSON.stringify(existing.filter((s) => s?.id !== payload?.id)),
            );
          } catch (_e) { /* non-fatal */ }
          break;
        case WorkerMessages.SAVE_MANIFEST_REPLACE:
          try {
            const next = Array.isArray(payload?.saves) ? payload.saves : [];
            localStorage.setItem('gmsim_save_manifest', JSON.stringify(next));
          } catch (_e) { /* non-fatal */ }
          break;
        default:
          // Other message types (draft, career stats, history, box score) are handled
          // exclusively via the pending promise map — no extra dispatch needed.
          break;
      }
    };

    worker.onerror = (err) => {
      console.error('[useWorker] Worker threw:', err);
      dispatch({ type: 'ERROR', message: err.message ?? 'Unknown worker error' });
    };

    // Kick off initialization
    worker.postMessage(withRequestId(buildMsg(toWorker.INIT)));

    return () => {
      const depthSave = depthChartSaveRef.current;
      if (depthSave?.timerId) clearTimeout(depthSave.timerId);
      for (const pending of pendingRef.current.values()) {
        if (pending?.timeoutId) clearTimeout(pending.timeoutId);
      }
      pendingRef.current.clear();
      worker.terminate();
      workerRef.current = null;
    };
  }, []);

  // ── send (fire-and-forget) ─────────────────────────────────────────────────
  const send = useCallback((type, payload = {}) => {
    if (!workerRef.current) return;
    dispatch({ type: 'BUSY' });
    workerRef.current.postMessage(withRequestId(buildMsg(type, payload)));
  }, []);

  // ── request (returns a Promise resolved on worker reply) ──────────────────
  // Pass { silent: true } for read-only fetches (getRoster, getFreeAgents,
  // history queries) so they do NOT set busy=true and lock the Advance button.
  const request = useCallback((type, payload = {}, { silent = false, timeoutMs } = {}) => {
    return new Promise((resolve, reject) => {
      if (!workerRef.current) {
        reject(new Error('Worker not ready'));
        return;
      }
      const msg = withRequestId(buildMsg(type, payload));
      const effectiveTimeout = Number(timeoutMs) || WORKER_TIMEOUT_BY_TYPE[type] || WORKER_REQUEST_TIMEOUT_MS;
      const timeoutId = setTimeout(() => {
        if (!pendingRef.current.has(msg.id)) return;
        pendingRef.current.delete(msg.id);
        reject(new Error(`Worker timeout while handling ${type}`));
        if (type === toWorker.GET_DRAFT_STATE) {
          dispatch({ type: 'NOTIFY', level: 'warn', message: 'Draft state request timed out. Retry, cancel sim, or return to league screen.' });
          dispatch({ type: 'CLEAR_BUSY' });
          return;
        }
        dispatch({ type: 'ERROR', message: `Request timed out: ${type}. Please retry.` });
      }, effectiveTimeout);
      // Message IDs must be unique. If an id collision is somehow observed, warn
      // and skip rather than clobbering an in-flight request's resolver.
      if (pendingRef.current.has(msg.id)) {
        clearTimeout(timeoutId);
        console.warn(`[useWorker] Duplicate worker message id "${msg.id}" for ${type} — skipping to avoid collision.`);
        reject(new Error(`Duplicate worker message id: ${msg.id}`));
        return;
      }
      pendingRef.current.set(msg.id, { resolve, reject, silent, timeoutId });
      if (!silent) dispatch({ type: 'BUSY' });
      workerRef.current.postMessage(msg);
    });
  }, []);

  // ── Convenience action wrappers ────────────────────────────────────────────
  // IMPORTANT: wrapped in useMemo so the returned object reference is stable
  // across re-renders.  send/request are useCallback([]) and dispatch from
  // useReducer is always stable, so this object is created exactly once for the
  // lifetime of the hook.  Any child useEffect that lists `actions` as a
  // dependency will therefore NOT re-fire on ordinary state updates.

  const actions = useMemo(() => ({
    /** Load existing save or show new-league screen. */
    init: ()                   => send(toWorker.INIT),

    /** Fetch all saved leagues (returns Promise). */
    getAllSaves: ()            => request(toWorker.GET_ALL_SAVES, {}, { silent: true }),

    /** Load a specific save. */
    loadSave: (leagueId)       => request(toWorker.LOAD_SAVE, { leagueId }, { silent: false }),

    /** Delete a save (returns Promise with updated list). */
    deleteSave: (leagueId)     => request(toWorker.DELETE_SAVE, { leagueId }, { silent: true }),

    /** Rename a save (returns Promise with updated list). */
    renameSave: (leagueId, name) => request(toWorker.RENAME_SAVE, { leagueId, name }, { silent: true }),
    duplicateSave: (leagueId, name) => request(toWorker.DUPLICATE_SAVE, { leagueId, name }, { silent: true }),

    /** Generate a new league. teams = array of team definitions. */
    newLeague: (teams, options) =>
      (activeBootRequestIdRef.current = options?.bootRequestId ?? null,
      options?.bootRequestId ? ignoredBootRequestIdsRef.current.delete(options.bootRequestId) : null,
      request(toWorker.NEW_LEAGUE, { teams, options }, { silent: false })),
    setActiveBootRequestId: (requestId = null) => {
      activeBootRequestIdRef.current = requestId;
    },
    invalidateBootRequestId: (requestId = null) => {
      if (!requestId) {
        activeBootRequestIdRef.current = null;
        return;
      }
      ignoredBootRequestIdsRef.current.add(requestId);
      if (activeBootRequestIdRef.current === requestId) {
        activeBootRequestIdRef.current = null;
      }
    },
    hydrateLeagueSnapshot: (league, { bootRequestId = null } = {}) => {
      dispatch({ type: 'FULL_STATE', payload: { ...league, bootRequestId } });
    },
    useSafeStarterLeague: (slotKey, options = {}) => {
      if (options?.bootRequestId) {
        activeBootRequestIdRef.current = options.bootRequestId;
        ignoredBootRequestIdsRef.current.delete(options.bootRequestId);
      }
      return request(toWorker.USE_SAFE_STARTER_LEAGUE, { slotKey, options }, { silent: false });
    },

    /** Watch the user game (returns a Promise resolving to logs). */
    watchGame: (userTendency = 'BALANCED') => request(toWorker.WATCH_GAME, { userTendency }, { silent: false }),

    /** Simulate user game directly */
    simulateUserGame: () => {
      dispatch({ type: 'SIM_START' });
      send(toWorker.SIMULATE_USER_GAME);
    },

    clearUserGame: () => dispatch({ type: 'CLEAR_USER_GAME' }),

    /** Simulate the current week. */
    advanceWeek: (options = {}) => {
      dispatch({ type: 'SIM_START' });
      send(WorkerMessages.ADVANCE_WEEK, options);
    },

    /** Fast-forward to a specific week. */
    simToWeek: (targetWeek)    => send(toWorker.SIM_TO_WEEK, { targetWeek }),

    /** Sim all remaining regular-season weeks. */
    simToPlayoffs: ()          => send(toWorker.SIM_TO_PLAYOFFS),

    /** Batch sim to a target phase (playoffs, offseason, preseason/regular). */
    simToPhase: (targetPhase)  => {
      batchDraftProgressStore.set(null);
      lastBatchProgressKeyRef.current = null;
      dispatch({ type: 'BATCH_SIM_START', targetPhase });
      send(toWorker.SIM_TO_PHASE, { targetPhase });
    },
    cancelSimToPhase: ()       => {
      // Post first: the worker handles Cancel ahead of its queue.
      send(toWorker.CANCEL_SIM_TO_PHASE);
      dispatch({ type: 'BATCH_SIM_CANCEL_REQUESTED' });
    },
    /**
     * Tell the worker the overlay has shown Sim to Season draft pick N. The
     * worker does not make pick N+1 until then (bounded), so it cannot run
     * ahead of what the user sees. Not a request; does not set busy.
     */
    reportBatchProgressShown: (draftPick) => {
      workerRef.current?.postMessage(buildMsg(toWorker.SIM_BATCH_PROGRESS_SHOWN, { draftPick }));
    },
    /**
     * Hold / release the draft room's own CPU picks and pick clock in the
     * worker. Not a request: it is handled ahead of the worker's queue (so it
     * also stops a draft-room CPU run already under way) and does not set busy.
     */
    setDraftAutomationHold: (hold) => {
      workerRef.current?.postMessage(buildMsg(toWorker.SET_DRAFT_AUTOMATION_HOLD, { hold: !!hold }));
    },
    retrySimToPhase: (targetPhase) => {
      batchDraftProgressStore.set(null);
      lastBatchProgressKeyRef.current = null;
      dispatch({ type: 'BATCH_SIM_START', targetPhase });
      send(toWorker.SIM_TO_PHASE, { targetPhase });
    },

    /** Fetch a specific season's history (returns a Promise). */
    getSeasonHistory: (seasonId) => request(toWorker.GET_SEASON_HISTORY, { seasonId }, { silent: true }),

    /** Fetch a player's career stats (returns a Promise). */
    getPlayerCareer: (playerId)  => request(toWorker.GET_PLAYER_CAREER, { playerId }, { silent: true }),

    /** Fetch all season summaries for the history browser. */
    getAllSeasons: ()             => request(toWorker.GET_ALL_SEASONS, {}, { silent: true }),

    /** Fetch record book data. */
    getRecords: ()               => request(toWorker.GET_RECORDS, {}, { silent: true }),

    /** Fetch Hall of Fame inductees. */
    getHallOfFame: ()            => request(toWorker.GET_HALL_OF_FAME, {}, { silent: true }),

    /** Franchise Legacy mutations publish refreshed canonical state. */
    inductRingOfHonor: (payload) => send(toWorker.INDUCT_PLAYER_TO_ROH, payload),
    retireJerseyNumber: (payload) => send(toWorker.RETIRE_JERSEY_NUMBER, payload),

    /** Fetch league transaction log entries (returns a Promise). */
    getTransactions: (payload = {}) =>
      request(toWorker.GET_TRANSACTIONS, payload, { silent: true }),

    getDraftClasses: () => request(toWorker.GET_DRAFT_CLASSES, {}, { silent: true }),

    getDraftClass: (payload) => request(toWorker.GET_DRAFT_CLASS, payload, { silent: true }),

    getPlayerDraftContext: (playerId) =>
      request(toWorker.GET_PLAYER_DRAFT_CONTEXT, { playerId }, { silent: true }),

    /** Force an immediate DB flush. */
    save: ()                     => send(toWorker.SAVE_NOW),
    updateFranchiseChronicle: (entries) =>
      request(toWorker.UPDATE_FRANCHISE_CHRONICLE, { entries }, { silent: true }),

    loadSlot: (slotKey)          => request(toWorker.LOAD_SLOT, { slotKey }, { silent: false }),
    saveSlot: (slotKey, { waitForSave = false, expectedFranchiseGenerationId } = {}) => waitForSave
      ? request(toWorker.SAVE_SLOT, { slotKey, expectedFranchiseGenerationId })
      : send(toWorker.SAVE_SLOT, { slotKey }),
    exportSave: (leagueId)       => request(toWorker.EXPORT_SAVE, { leagueId }, { silent: true }),
    importSave: (data, saveName) => request(toWorker.IMPORT_SAVE, { data, saveName }),
    exportLeagueConfig: ()       => request(toWorker.EXPORT_LEAGUE_CONFIG, {}, { silent: true }),
    importLeagueConfig: (config) => request(toWorker.IMPORT_LEAGUE_CONFIG, { config }),
    exportLeagueFile: ()         => request(toWorker.EXPORT_LEAGUE_FILE, {}, { silent: true }),
    importLeagueFile: (data, saveName) => request(toWorker.IMPORT_LEAGUE_FILE, { data, saveName }),
    importCustomRoster: (roster) => request(toWorker.IMPORT_CUSTOM_ROSTER, { roster }),
    importDraftClass: (draftClass) => request(toWorker.IMPORT_DRAFT_CLASS, { draftClass }),
    deleteSlot: (slotKey)        => request(toWorker.DELETE_SLOT, { slotKey }, { silent: true }),

    /** Wipe the save and restart. */
    reset: ()                    => send(toWorker.RESET_LEAGUE),

    /** Update league rules/settings. */
    updateSettings: (settings)   => send(toWorker.UPDATE_SETTINGS, { settings }),

    /** Commissioner mode controls. */
    toggleCommissionerMode: (enabled) => send(toWorker.TOGGLE_COMMISSIONER_MODE, { enabled }),
    applyCommissionerActions: (actionsList) => send(toWorker.APPLY_COMMISSIONER_ACTIONS, { actions: actionsList }),

    /** Set which team the human manages. */
    setUserTeam: (teamId)        => send(toWorker.SET_USER_TEAM, { teamId }),

    /** Sign a free agent. */
    signPlayer: (playerId, teamId, contract) =>
      request(toWorker.SIGN_PLAYER, { playerId, teamId, contract }),

    /** Submit an offer to a free agent. */
    submitOffer: (playerId, teamId, contract) =>
      request(toWorker.SUBMIT_OFFER, { playerId, teamId, contract }),

    /** Withdraw a pending free agency offer (releases its cap reservation). */
    withdrawOffer: (playerId, teamId) =>
      request(toWorker.WITHDRAW_OFFER, { playerId, teamId }),

    /** Release a player. */
    releasePlayer: (playerId, teamId) =>
      send(toWorker.RELEASE_PLAYER, { playerId, teamId }),
    bulkReleasePlayers: (teamId, playerIds) =>
      request(toWorker.BULK_RELEASE_PLAYERS, { teamId, playerIds }),

    /** Fetch a team's roster (returns a Promise — does NOT set busy). */
    getRoster: (teamId) => request(toWorker.GET_ROSTER, { teamId }, { silent: true }),
    repairRoster: (teamId) => request(toWorker.REPAIR_ROSTER, { teamId }),
    optimizeRoster: (teamId, mode = 'optimize') => request(toWorker.OPTIMIZE_ROSTER, { teamId, mode }),

    /** Fetch the free agent pool (returns a Promise — does NOT set busy). */
    getFreeAgents: () => request(toWorker.GET_FREE_AGENTS, {}, { silent: true }),

    /** Fetch available coaches (returns a Promise — does NOT set busy). */
    getAvailableCoaches: () => request(toWorker.GET_AVAILABLE_COACHES, {}, { silent: true }),
    getStaffState: () => request(toWorker.GET_STAFF_STATE, {}, { silent: true }),
    hireStaffMember: (payload) => request(toWorker.HIRE_STAFF_MEMBER, payload, { silent: true }),
    fireStaffMember: (payload) => request(toWorker.FIRE_STAFF_MEMBER, payload, { silent: true }),
    negotiateStaffContract: (payload) => request(toWorker.NEGOTIATE_STAFF_CONTRACT, payload, { silent: true }),
    updateDraftBoard: (payload) => send(toWorker.UPDATE_DRAFT_BOARD, payload),

    /** Fetch V1 coaching state for a team (returns a Promise). */
    getCoachingState: (teamId) => request(toWorker.GET_COACHING_STATE, teamId != null ? { teamId } : {}, { silent: true }),

    /** Hire a coach (returns a Promise with COACHING_STATE payload). */
    hireCoach: (payload) => request(toWorker.HIRE_COACH, payload),

    /** Fire a coach (returns a Promise with COACHING_STATE payload). */
    fireCoach: (payload) => request(toWorker.FIRE_COACH, payload),

    /** Extend a coach's contract (returns a Promise with COACHING_STATE payload). */
    contractExtensionCoach: (payload) => request(toWorker.CONTRACT_EXTENSION_COACH, payload),

    /** Submit a trade offer to an AI team (returns a Promise). */
    submitTrade: (fromTeamId, toTeamId, offering, receiving) =>
      request(toWorker.TRADE_OFFER, { fromTeamId, toTeamId, offering, receiving }),
    acceptIncomingTrade: (offerId) =>
      request(toWorker.ACCEPT_INCOMING_TRADE, { offerId }),
    rejectIncomingTrade: (offerId) =>
      request(toWorker.REJECT_INCOMING_TRADE, { offerId }),
    counterIncomingTrade: (offerId, offering, receiving) =>
      request(toWorker.COUNTER_INCOMING_TRADE, { offerId, offering, receiving }),
    toggleTradeBlock: (playerId, teamId) =>
      request(toWorker.TOGGLE_TRADE_BLOCK, { playerId, teamId }),
    updatePlayerManagement: (playerId, teamId, updates) =>
      request(toWorker.UPDATE_PLAYER_MANAGEMENT, { playerId, teamId, updates }),
    honorTradeRequest: (playerId) =>
      request(toWorker.HONOR_TRADE_REQUEST, { playerId }),
    stonewallTradeRequest: (playerId) =>
      request(toWorker.STONEWALL_TRADE_REQUEST, { playerId }),
    offerExtensionToWithdraw: (playerId) =>
      request(toWorker.OFFER_EXTENSION_TO_WITHDRAW, { playerId }),
    // AI Trade Block Marketplace
    acceptTradeOffer: (offerId) =>
      request(toWorker.ACCEPT_TRADE_OFFER, { offerId }),
    rejectTradeOffer: (offerId) =>
      request(toWorker.REJECT_TRADE_OFFER, { offerId }),
    counterTradeOffer: (offerId, counterPlayers, counterPicks) =>
      request(toWorker.COUNTER_TRADE_OFFER, { offerId, counterPlayers, counterPicks }),
    initiateTradeBlock: (playerId) =>
      request(toWorker.INITIATE_TRADE_BLOCK, { playerId }),
    removeFromTradeBlock: (playerId) =>
      request(toWorker.REMOVE_FROM_TRADE_BLOCK, { playerId }),
    assignMentor: (mentorId, menteeId, teamId) =>
      request(toWorker.ASSIGN_MENTOR, { mentorId, menteeId, teamId }, { silent: true }),

    /** Get contract extension demand from AI (returns Promise). */
    getExtensionAsk: (playerId) =>
      request(toWorker.GET_EXTENSION_ASK, { playerId }, { silent: true }),

    /** Sign minimum-contract free agents until the user roster reaches 53. */
    fillRosterToMinimum: (teamId) =>
      request(toWorker.FILL_ROSTER_TO_MINIMUM, { teamId }, { timeoutMs: 120000 }),

    /** Worker-authoritative extension terms (or the reason none can commit). */
    getExtensionQuote: (playerId, teamId) =>
      request(toWorker.GET_EXTENSION_QUOTE, { playerId, teamId }, { silent: true }),

    /** Extend contract (returns Promise with new state). */
    extendContract: (playerId, teamId, contract) =>
      request(toWorker.EXTEND_CONTRACT, { playerId, teamId, contract }),

    /**
     * Restructure a player's contract — converts up to 50% of base salary into
     * prorated signing bonus, reducing current-year cap hit.
     * Returns a Promise resolving to the updated STATE_UPDATE payload.
     */
    restructureContract: (playerId, teamId) =>
      request(toWorker.RESTRUCTURE_CONTRACT, { playerId, teamId }),

    /** Get restructure eligibility + preview for a player (returns a Promise). */
    getRestructureSummary: (playerId, teamId) =>
      request(toWorker.GET_RESTRUCTURE_SUMMARY, { playerId, teamId }, { silent: true }),

    /** Applies the franchise tag to a pending free agent (returns a Promise) */
    applyFranchiseTag: (playerId, teamId) =>
      request(toWorker.APPLY_FRANCHISE_TAG, { playerId, teamId }),

    /** Fetch the full box score for a completed game (returns a Promise). */
    getBoxScore: (gameId) =>
      request(toWorker.GET_BOX_SCORE, { gameId }, { silent: true }),

    /** Fetch franchise history for a team (returns a Promise). */
    getTeamProfile: (teamId) =>
      request(toWorker.GET_TEAM_PROFILE, { teamId }, { silent: true }),

    /** Fetch league leaders (returns a Promise). mode: 'season' | 'alltime' */
    getLeagueLeaders: (mode = 'season') =>
      request(toWorker.GET_LEAGUE_LEADERS, { mode }, { silent: true }),

    /** Fetch dashboard leaders (returns a Promise). */
    getDashboardLeaders: () =>
      request(toWorker.GET_DASHBOARD_LEADERS, {}, { silent: true }),

    /** Fetch all player stats (returns a Promise). */
    getAllPlayerStats: (payload) =>
      request(toWorker.GET_ALL_PLAYER_STATS, payload, { silent: true }),

    /** Fetch analytics dashboard payload (returns a Promise). */
    getAnalyticsDashboard: () =>
      request(toWorker.GET_ANALYTICS_DASHBOARD, {}, { silent: true }),

    /** Fetch mid-season award races & All-Pro projections (returns a Promise). */
    getAwardRaces: () =>
      request(toWorker.GET_AWARD_RACES, {}, { silent: true }),

    /**
     * Fetch recent league news through the worker (UI never reads IndexedDB
     * directly). Resolves to an array of news items; rejects on worker error.
     */
    getNews: (limit = 10) =>
      request(toWorker.GET_NEWS, { limit }, { silent: true }).then((res) => {
        if (res?.payload?.error) throw new Error(res.payload.error);
        return Array.isArray(res?.payload?.news) ? res.payload.news : [];
      }),

    // ── Draft & Offseason ────────────────────────────────────────────────────

    /** Fetch the current draft state without initialising (returns a Promise). */
    getDraftState: () =>
      request(toWorker.GET_DRAFT_STATE, {}, { silent: true }),

    /**
     * Initialise the draft (idempotent — if already started, returns current
     * state).  Returns a Promise resolving to { type: DRAFT_STATE, payload }.
     */
    startDraft: () =>
      request(toWorker.START_DRAFT, {}, { silent: true }),

    /** User makes their draft pick.  Returns a Promise. */
    makeDraftPick: (playerId, opts = {}) =>
      request(toWorker.MAKE_DRAFT_PICK, opts?.auto ? { playerId, auto: true } : { playerId }, { silent: true }),

    /** AI auto-picks until the user's next turn (or draft ends). Returns a Promise. */
    simDraftPick: (opts = {}) =>
      request(toWorker.SIM_DRAFT_PICK, opts?.auto ? { auto: true } : {}, { silent: true }),

    /** Accept an AI draft trade-up proposal. */
    acceptDraftTrade: (proposal) =>
      request(toWorker.ACCEPT_DRAFT_TRADE, { proposal }, { silent: true }),

    /** Reject an AI draft trade-up proposal. */
    rejectDraftTrade: () =>
      request(toWorker.REJECT_DRAFT_TRADE, {}, { silent: true }),

    /**
     * Run player progression and retirements.
     * Sets busy=true so the UI can show a loading indicator.
     * Returns a Promise resolving to { type: OFFSEASON_PHASE, payload }.
     */
    advanceOffseason: () =>
      request(toWorker.ADVANCE_OFFSEASON, {}),

    /** Advance to the next day of Free Agency. */
    advanceFreeAgencyDay: () =>
      send(toWorker.ADVANCE_FREE_AGENCY_DAY),

    /** Run a private combine workout for a prospect. Returns a Promise. */
    runCombineWorkout: (prospectId) =>
      request(toWorker.RUN_COMBINE_WORKOUT, { prospectId }),

    /** Advance past combine week into the draft phase. */
    advanceCombineWeek: () =>
      send(toWorker.ADVANCE_COMBINE_WEEK),

    /** Finalise offseason → generate new schedule → Week 1. */
    // Request (not fire-and-forget) so callers can show the worker's refusal.
    startNewSeason: () => request(toWorker.START_NEW_SEASON),

    /** Update depth chart order for the user's team. */
    updateDepthChart: (updates) =>
      new Promise((resolve, reject) => {
        if (!updates) {
          resolve(null);
          return;
        }
        const depthSave = depthChartSaveRef.current;
        depthSave.latestUpdates = updates;
        depthSave.waiters.push({ resolve, reject });

        if (depthSave.timerId) clearTimeout(depthSave.timerId);
        depthSave.timerId = setTimeout(() => {
          const payloadToSend = depthSave.latestUpdates;
          const waiters = depthSave.waiters.splice(0);
          depthSave.latestUpdates = null;
          depthSave.timerId = null;

          request(toWorker.UPDATE_DEPTH_CHART, { updates: payloadToSend })
            .then((result) => waiters.forEach(({ resolve: done }) => done(result)))
            .catch((err) => waiters.forEach(({ reject: fail }) => fail(err)));
        }, 120);
      }),

    /** Update team strategy / GM decisions (fire-and-forget, non-blocking). */
    updateStrategy: (payload) =>
      send(toWorker.UPDATE_STRATEGY, payload),

    /**
     * Run a training drill for the user's team.
     * @param {string} teamId
     * @param {string} intensity - 'light' | 'normal' | 'hard'
     * @param {string} drillType - 'technique' | 'conditioning' | 'team_drills' | 'film_study'
     * @param {string[]} positionGroups - e.g. ['QB','WR'] or [] for all
     * Returns a Promise resolving to updated ROSTER_DATA.
     */
    conductDrill: (teamId, intensity, drillType, positionGroups) =>
      request(toWorker.CONDUCT_DRILL, { teamId, intensity, drillType, positionGroups }),

    /**
     * Persist hired medical/physio staff to the worker so their traits reduce
     * in-game injury chances.
     * @param {string|number} teamId
     * @param {Array} medStaff - Array of physio staff objects from StaffManagement
     */
    updateMedicalStaff: (teamId, medStaff) =>
      send(toWorker.UPDATE_MEDICAL_STAFF, { teamId, medStaff }),
    updateFranchiseInvestments: (teamId, updates) =>
      send(toWorker.UPDATE_FRANCHISE_INVESTMENTS, { teamId, updates }),

    /** Dismiss a notification. */
    dismissNotification: (id) =>
      dispatch({ type: 'DISMISS_NOTIFY', id }),
  // send/request are useCallback([]) — stable for life of hook.
  // dispatch from useReducer is guaranteed stable by React.
  }), [send, request, dispatch]);

  return { state, actions };
}
