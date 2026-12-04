/**
 * protocol.js
 *
 * Single source of truth for all message types exchanged between
 * the UI thread and the game worker.
 *
 * Usage pattern:
 *   import { toWorker, toUI } from '../worker/protocol.js';
 *   worker.postMessage({ type: toWorker.ADVANCE_WEEK, payload: { ... } });
 *
 * Every message carries:
 *   { type: string, payload: any, id?: string }
 *
 * `id` is a correlation token so the UI can match responses to requests.
 * The worker always echoes back the same `id` it received.
 */

// ─────────────────────────────────────────────
// Messages that the UI sends TO the worker
// ─────────────────────────────────────────────
export const toWorker = Object.freeze({
  /** Bootstrap: load an existing save or create a fresh league */
  INIT:               'INIT',
  NEW_LEAGUE:         'NEW_LEAGUE',
  USE_SAFE_STARTER_LEAGUE: 'USE_SAFE_STARTER_LEAGUE',
  RUN_DYNASTY_AUDIT_CHECKPOINT: 'RUN_DYNASTY_AUDIT_CHECKPOINT', // audit harness only; never used by normal UI
  RELOCATE_TEAM:      'RELOCATE_TEAM',

  /** Regular-season flow */
  ADVANCE_WEEK:       'ADVANCE_WEEK',      // simulate the current week
  SIM_TO_WEEK:        'SIM_TO_WEEK',       // fast-forward to a specific week
  SIM_TO_PLAYOFFS:    'SIM_TO_PLAYOFFS',
  WATCH_GAME:         'WATCH_GAME',
  SIMULATE_USER_GAME: 'SIMULATE_USER_GAME',   // sim all remaining reg-season weeks

  /** Batch simulation to a target phase */
  SIM_TO_PHASE:       'SIM_TO_PHASE',      // { targetPhase: 'playoffs'|'offseason'|'preseason' }
  CANCEL_SIM_TO_PHASE:'CANCEL_SIM_TO_PHASE', // { }
  /** Draft room: hold its own CPU picks / pick clock (Sim to Season confirm open or running). */
  SET_DRAFT_AUTOMATION_HOLD: 'SET_DRAFT_AUTOMATION_HOLD', // { hold: boolean }
  SIM_BATCH_PROGRESS_SHOWN: 'SIM_BATCH_PROGRESS_SHOWN', // { draftPick } the page has shown this Sim to Season draft pick

  /** Playoffs */
  ADVANCE_PLAYOFFS:   'ADVANCE_PLAYOFFS',  // simulate the next playoff round

  /** Draft */
  GET_DRAFT_STATE:    'GET_DRAFT_STATE',   // fetch current draft state (silent)
  START_DRAFT:        'START_DRAFT',       // initialise draft (idempotent)
  MAKE_DRAFT_PICK:    'MAKE_DRAFT_PICK',   // { playerId }
  CONDUCT_PRIVATE_WORKOUT: 'CONDUCT_PRIVATE_WORKOUT', // { playerId }
  UPDATE_DEPTH_CHART: 'UPDATE_DEPTH_CHART', // [ { playerId, newOrder } ]
  SIM_DRAFT_PICK:     'SIM_DRAFT_PICK',    // AI picks until user's turn
  ACCEPT_DRAFT_TRADE: 'ACCEPT_DRAFT_TRADE', // { tradeProposal } — accept an AI trade-up offer
  REJECT_DRAFT_TRADE: 'REJECT_DRAFT_TRADE', // {} — dismiss AI trade-up offer

  /** Free agency */
  SIGN_PLAYER:        'SIGN_PLAYER',       // { playerId, teamId, contract }
  SUBMIT_OFFER:       'SUBMIT_OFFER',      // { playerId, teamId, contract }
  WITHDRAW_OFFER:     'WITHDRAW_OFFER',    // { playerId, teamId }
  ADVANCE_FREE_AGENCY_DAY: 'ADVANCE_FREE_AGENCY_DAY', // {}
  RELEASE_PLAYER:     'RELEASE_PLAYER',    // { playerId, teamId }
  BULK_RELEASE_PLAYERS: 'BULK_RELEASE_PLAYERS', // { teamId, playerIds: number[] }
  PROCESS_FA_WAVE:    'PROCESS_FA_WAVE',   // AI teams act in FA

  /** Trades */
  TRADE_OFFER:        'TRADE_OFFER',       // { fromTeamId, toTeamId, offering, receiving }
  ACCEPT_INCOMING_TRADE: 'ACCEPT_INCOMING_TRADE', // { offerId }
  REJECT_INCOMING_TRADE: 'REJECT_INCOMING_TRADE', // { offerId }
  COUNTER_INCOMING_TRADE: 'COUNTER_INCOMING_TRADE', // { offerId, offering, receiving }
  RESPOND_TRADE:      'RESPOND_TRADE',     // { tradeId, accepted }
  TOGGLE_TRADE_BLOCK: 'TOGGLE_TRADE_BLOCK', // { playerId, teamId }
  UPDATE_PLAYER_MANAGEMENT: 'UPDATE_PLAYER_MANAGEMENT', // { playerId, teamId, updates }
  // Trade Requests V1
  HONOR_TRADE_REQUEST:          'HONOR_TRADE_REQUEST',          // { playerId }
  STONEWALL_TRADE_REQUEST:      'STONEWALL_TRADE_REQUEST',      // { playerId }
  OFFER_EXTENSION_TO_WITHDRAW:  'OFFER_EXTENSION_TO_WITHDRAW',  // { playerId }
  ASSIGN_MENTOR: 'ASSIGN_MENTOR', // { mentorId, menteeId, teamId }
  // AI Trade Block Marketplace
  ACCEPT_TRADE_OFFER:      'ACCEPT_TRADE_OFFER',      // { offerId }
  REJECT_TRADE_OFFER:      'REJECT_TRADE_OFFER',      // { offerId }
  COUNTER_TRADE_OFFER:     'COUNTER_TRADE_OFFER',     // { offerId, counterPlayers, counterPicks }
  INITIATE_TRADE_BLOCK:    'INITIATE_TRADE_BLOCK',    // { playerId }
  REMOVE_FROM_TRADE_BLOCK: 'REMOVE_FROM_TRADE_BLOCK', // { playerId }

  /** Contracts */
  GET_EXTENSION_ASK:  'GET_EXTENSION_ASK', // { playerId }
  GET_EXTENSION_QUOTE: 'GET_EXTENSION_QUOTE', // { playerId, teamId } → committable terms or block reason
  FILL_ROSTER_TO_MINIMUM: 'FILL_ROSTER_TO_MINIMUM', // { teamId } user-requested minimum-contract fill to 53
  EXTEND_CONTRACT:    'EXTEND_CONTRACT',   // { playerId, teamId, contract }
  RESTRUCTURE_CONTRACT: 'RESTRUCTURE_CONTRACT',
  GET_RESTRUCTURE_SUMMARY: 'GET_RESTRUCTURE_SUMMARY', // { playerId, teamId }
  APPLY_FRANCHISE_TAG: 'APPLY_FRANCHISE_TAG',

  /** Strategy */
  UPDATE_STRATEGY:    'UPDATE_STRATEGY',   // { offPlanId, defPlanId, riskId, starTargetId }

  /** Offseason */
  ADVANCE_OFFSEASON:  'ADVANCE_OFFSEASON', // move through offseason phases
  START_NEW_SEASON:   'START_NEW_SEASON',  // finalize offseason → week 1

  /** Historical data (lazy-loaded on demand) */
  GET_SEASON_HISTORY: 'GET_SEASON_HISTORY',   // { seasonId }
  GET_PLAYER_CAREER:  'GET_PLAYER_CAREER',    // { playerId }
  GET_ALL_SEASONS:    'GET_ALL_SEASONS',      // summary list for history browser
  GET_GAME_LOG:       'GET_GAME_LOG',         // { seasonId, teamId? }

  /** Save management */
  GET_ALL_SAVES:      'GET_ALL_SAVES',        // list all available leagues
  LOAD_SAVE:          'LOAD_SAVE',            // { leagueId }
  DELETE_SAVE:        'DELETE_SAVE',          // { leagueId }
  RENAME_SAVE:        'RENAME_SAVE',          // { leagueId, name }
  DUPLICATE_SAVE:     'DUPLICATE_SAVE',       // { leagueId, name? }
  SAVE_NOW:           'SAVE_NOW',             // force immediate DB flush
  LOAD_SLOT:          'LOAD_SLOT',            // { slotKey }
  SAVE_SLOT:          'SAVE_SLOT',            // { slotKey }
  DELETE_SLOT:        'DELETE_SLOT',          // { slotKey }
  RESET_LEAGUE:       'RESET_LEAGUE',         // wipe everything
  UPDATE_FRANCHISE_CHRONICLE: 'UPDATE_FRANCHISE_CHRONICLE', // { entries }
  EXPORT_SAVE:        'EXPORT_SAVE',          // { leagueId? }
  IMPORT_SAVE:        'IMPORT_SAVE',          // { data, saveName? }
  EXPORT_LEAGUE_CONFIG: 'EXPORT_LEAGUE_CONFIG', // {}
  IMPORT_LEAGUE_CONFIG: 'IMPORT_LEAGUE_CONFIG', // { config }
  EXPORT_LEAGUE_FILE: 'EXPORT_LEAGUE_FILE', // {}
  IMPORT_LEAGUE_FILE: 'IMPORT_LEAGUE_FILE', // { data, saveName? }
  IMPORT_CUSTOM_ROSTER: 'IMPORT_CUSTOM_ROSTER', // { roster }
  IMPORT_DRAFT_CLASS: 'IMPORT_DRAFT_CLASS', // { draftClass }

  /** Settings */
  SET_USER_TEAM:      'SET_USER_TEAM',        // { teamId }
  UPDATE_SETTINGS:    'UPDATE_SETTINGS',      // { settings }
  TOGGLE_COMMISSIONER_MODE: 'TOGGLE_COMMISSIONER_MODE', // { enabled }
  APPLY_COMMISSIONER_ACTIONS: 'APPLY_COMMISSIONER_ACTIONS', // { actions: [] }

  /** Roster / Free Agency */
  GET_ROSTER:         'GET_ROSTER',           // { teamId }
  GET_FREE_AGENTS:    'GET_FREE_AGENTS',      // {}

  /** Coaching */
  REPAIR_ROSTER:      'REPAIR_ROSTER',    // { teamId }
  OPTIMIZE_ROSTER:    'OPTIMIZE_ROSTER',  // { teamId, mode?: 'optimize'|'best_available' }
  HIRE_COACH:         'HIRE_COACH',           // { teamId, coachId, role }
  FIRE_COACH:         'FIRE_COACH',           // { teamId, role }
  CONTRACT_EXTENSION_COACH: 'CONTRACT_EXTENSION_COACH', // { teamId, role, years }
  GET_COACHING_STATE: 'GET_COACHING_STATE',   // { teamId? } — fetch V1 coaching state
  GET_AVAILABLE_COACHES: 'GET_AVAILABLE_COACHES', // {}
  GET_STAFF_STATE: 'GET_STAFF_STATE',
  HIRE_STAFF_MEMBER: 'HIRE_STAFF_MEMBER',
  FIRE_STAFF_MEMBER: 'FIRE_STAFF_MEMBER',
  NEGOTIATE_STAFF_CONTRACT: 'NEGOTIATE_STAFF_CONTRACT',
  UPDATE_DRAFT_BOARD: 'UPDATE_DRAFT_BOARD',

  /** Training Camp / Weekly Practice */
  CONDUCT_DRILL:      'CONDUCT_DRILL',        // { teamId, intensity, drillType, positionGroups }

  /** Medical Staff */
  UPDATE_MEDICAL_STAFF: 'UPDATE_MEDICAL_STAFF', // { teamId, medStaff: [...] }
  UPDATE_FRANCHISE_INVESTMENTS: 'UPDATE_FRANCHISE_INVESTMENTS', // { teamId, updates }

  /** Box score retrieval */
  GET_BOX_SCORE:      'GET_BOX_SCORE',        // { gameId }

  /** Franchise / analytics data */
  GET_TEAM_PROFILE:   'GET_TEAM_PROFILE',     // { teamId }
  GET_LEAGUE_LEADERS: 'GET_LEAGUE_LEADERS',   // { mode: 'season'|'alltime' }
  GET_DASHBOARD_LEADERS: 'GET_DASHBOARD_LEADERS', // { }
  GET_ALL_PLAYER_STATS: 'GET_ALL_PLAYER_STATS', // {}
  GET_ANALYTICS_DASHBOARD: 'GET_ANALYTICS_DASHBOARD', // {}

  /** Mid-season award races & All-Pro projections */
  GET_AWARD_RACES:    'GET_AWARD_RACES',      // {}

  /** Record Book & Hall of Fame */
  GET_RECORDS:        'GET_RECORDS',          // {} — fetch all-time and single-season records
  GET_HALL_OF_FAME:   'GET_HALL_OF_FAME',     // {} — fetch all HOF inductees
  GET_TRANSACTIONS:   'GET_TRANSACTIONS',     // { seasonId?, teamId?, playerId?, type?, year?, limit?, mode?: 'auto'|'recent', search? } — normalized move log; empty array on failure

  /** Draft class memory (compact, safe on old saves) */
  GET_DRAFT_CLASSES:    'GET_DRAFT_CLASSES',    // {} — seasons with logged DRAFT picks
  GET_DRAFT_CLASS:      'GET_DRAFT_CLASS',      // { seasonId } — full redraft model for one class
  GET_PLAYER_DRAFT_CONTEXT: 'GET_PLAYER_DRAFT_CONTEXT', // { playerId } — profile strip + optional class hook

  /** League news (read-through the worker; UI never touches IndexedDB directly) */
  GET_NEWS:           'GET_NEWS',           // { limit?: number } — recent news items

  /** Recovery */
  REQUEST_FULL_STATE: 'REQUEST_FULL_STATE', // {} — force full hydration snapshot

  /** Scouting */
  GET_SCOUTING_BOARD:           'GET_SCOUTING_BOARD',           // {} — get team-specific draft board
  UPDATE_SCOUTING_ALLOCATION:   'UPDATE_SCOUTING_ALLOCATION',   // { allocations: { [target]: points } }

  /** Draft Combine */
  RUN_COMBINE_WORKOUT:          'RUN_COMBINE_WORKOUT',          // { prospectId }
  ADVANCE_COMBINE_WEEK:         'ADVANCE_COMBINE_WEEK',         // {} — transition draft_combine → draft

  /** Waiver Wire */
  SUBMIT_WAIVER_CLAIM:          'SUBMIT_WAIVER_CLAIM',          // { playerId }
  CANCEL_WAIVER_CLAIM:          'CANCEL_WAIVER_CLAIM',          // { playerId }

  /** Franchise Legacy — Ring of Honor */
  INDUCT_PLAYER_TO_ROH:         'INDUCT_PLAYER_TO_ROH',         // { playerId, teamId }

  /** Franchise Legacy — Jersey Retirement */
  RETIRE_JERSEY_NUMBER:         'RETIRE_JERSEY_NUMBER',         // { teamId, playerId }
});

// ─────────────────────────────────────────────
// Messages the worker sends TO the UI
// ─────────────────────────────────────────────
export const toUI = Object.freeze({
  /** Sent after any mutation – contains only the slice of state that changed */
  STATE_UPDATE:       'STATE_UPDATE',

  /**
   * Full snapshot of the "view state" the UI needs to render.
   * Sent once after INIT/NEW_LEAGUE and after phase transitions.
   */
  FULL_STATE:         'FULL_STATE',

  /** Simulation progress (for multi-game batch operations) */
  SIM_PROGRESS:       'SIM_PROGRESS',         // { done, total, currentGame }

  /** Batch sim progress (Sim to... operations) */
  SIM_BATCH_PROGRESS: 'SIM_BATCH_PROGRESS',   // { currentWeek, targetPhase, phase, draftPick?, draftTotal?, stage? }
  SIM_BATCH_STATUS:   'SIM_BATCH_STATUS',     // { status: 'running'|'cancelled'|'completed', targetPhase, stage }

  /** A single game result (live ticker feed) */
  GAME_EVENT:         'GAME_EVENT',           // { gameId, event }

  /** Simulation of a week is fully done */
  WEEK_COMPLETE:      'WEEK_COMPLETE',
  PROMPT_USER_GAME:   'PROMPT_USER_GAME',
  PLAY_LOGS:          'PLAY_LOGS',        // { week, results, standings }

  /** Playoffs round done */
  PLAYOFFS_ROUND_COMPLETE: 'PLAYOFFS_ROUND_COMPLETE',

  /** Offseason phase advanced */
  OFFSEASON_PHASE:    'OFFSEASON_PHASE',      // { phase }

  /** Draft state */
  DRAFT_STATE:        'DRAFT_STATE',          // { picks, currentPick, available }
  DRAFT_PICK_MADE:    'DRAFT_PICK_MADE',      // { pick }
  DRAFT_TRADE_OFFER:  'DRAFT_TRADE_OFFER',    // { proposal } — AI trade-up proposal for user
  DRAFT_TRADE_RESULT: 'DRAFT_TRADE_RESULT',   // { accepted, newPickTeamId }

  /** Async data responses (lazy history) */
  SEASON_HISTORY:     'SEASON_HISTORY',       // { seasonId, data }
  PLAYER_CAREER:      'PLAYER_CAREER',        // { playerId, data }
  ALL_SEASONS:        'ALL_SEASONS',          // { seasons[] }
  DYNASTY_AUDIT_CHECKPOINT: 'DYNASTY_AUDIT_CHECKPOINT', // { ok, auditOnly, archiveType, completedSeason, ... }
  GAME_LOG:           'GAME_LOG',             // { games[] }
  ALL_SAVES:          'ALL_SAVES',            // { saves[] }

  /** Trade response from AI */
  TRADE_RESPONSE:     'TRADE_RESPONSE',       // { accepted, offerValue, receiveValue, reason }

  /** Extension response */
  EXTENSION_ASK:      'EXTENSION_ASK',        // { ask }
  EXTENSION_QUOTE:    'EXTENSION_QUOTE',      // { playerId, canCommit, terms, capHitDelta, capRoom, blockReason }
  EXTENSION_RESPONSE: 'EXTENSION_RESPONSE',   // { status, reason, counter? }

  /** Roster / FA data responses */
  ROSTER_DATA:        'ROSTER_DATA',          // { teamId, team, players[] }
  FREE_AGENT_DATA:    'FREE_AGENT_DATA',      // { freeAgents[] }

  /** Coaching Data */
  AVAILABLE_COACHES:  'AVAILABLE_COACHES',    // { coaches[] }
  STAFF_STATE: 'STAFF_STATE',
  COACHING_STATE: 'COACHING_STATE',           // { team.coach, coachHistory, coachingMarket }

  /** Box score response */
  BOX_SCORE:          'BOX_SCORE',            // { gameId, game }

  /** Franchise / analytics responses */
  TEAM_PROFILE:       'TEAM_PROFILE',         // { team, franchise, currentPlayers }
  LEAGUE_LEADERS:     'LEAGUE_LEADERS',       // { mode, categories }
  DASHBOARD_LEADERS:  'DASHBOARD_LEADERS',    // { league, team }
  ALL_PLAYER_STATS:   'ALL_PLAYER_STATS',     // { stats[] }
  ANALYTICS_DASHBOARD: 'ANALYTICS_DASHBOARD', // { analytics }
  AWARD_RACES:        'AWARD_RACES',          // { week, year, awards, allPro }

  /** Record Book & Hall of Fame */
  RECORDS:            'RECORDS',              // { records }
  HALL_OF_FAME:       'HALL_OF_FAME',         // { players[] }
  TRANSACTIONS:       'TRANSACTIONS',         // { transactions[] }
  DRAFT_CLASSES:        'DRAFT_CLASSES',        // { classes: [{ seasonId, year, pickCount, teamIds }] }
  DRAFT_CLASS:          'DRAFT_CLASS',          // { model } — buildDraftClassModel payload
  PLAYER_DRAFT_CONTEXT: 'PLAYER_DRAFT_CONTEXT', // { context, classModel? }

  /** Season lifecycle */
  SEASON_START:       'SEASON_START',         // { year, season, phase } — forces UI to Standings tab

  /** Non-fatal notices */
  NOTIFICATION:       'NOTIFICATION',         // { level: 'info'|'warn', message }

  /** Worker is ready after startup */
  READY:              'READY',

  /** Save completed */
  SAVED:              'SAVED',

  /**
   * Generic mutation outcome for request-based bulk actions.
   * Posted with the request id BEFORE any follow-up STATE_UPDATE so the
   * caller's promise resolves with this payload (the pending-promise map in
   * useWorker resolves on the FIRST message carrying the request id).
   * Previously worker.js posted `toUI.SUCCESS` without this key existing,
   * which serialized messages with `type: undefined`.
   */
  SUCCESS:            'SUCCESS',              // { ok, ... }

  /** Fatal worker error */
  ERROR:              'ERROR',               // { message, stack? }
  SAVE_EXPORT:        'SAVE_EXPORT',          // { data }
  SAVE_IMPORT_RESULT: 'SAVE_IMPORT_RESULT',   // { ok, leagueId }
  LEAGUE_CONFIG_EXPORT: 'LEAGUE_CONFIG_EXPORT', // { data }
  LEAGUE_FILE_EXPORT: 'LEAGUE_FILE_EXPORT', // { data }
  MOD_IMPORT_RESULT: 'MOD_IMPORT_RESULT', // { ok, kind, message }

  /** League news response */
  NEWS_DATA:          'NEWS_DATA',           // { news: [], error?: string }

  /** Scouting */
  SCOUTING_BOARD:               'SCOUTING_BOARD',               // { board: RankedProspect[] }
  SCOUTING_ALLOCATION_RESULT:   'SCOUTING_ALLOCATION_RESULT',   // { valid, errors, allocations }

  /** Draft Combine */
  COMBINE_WORKOUT_RESULT:       'COMBINE_WORKOUT_RESULT',       // { success, combineInvitesLeft, prospect, performanceCard }
  COMBINE_WEEK_OPEN:            'COMBINE_WEEK_OPEN',            // { prospectCount }

  /**
   * IndexedDB version conflict / blocked event — the UI must reload the page
   * to allow the new DB version to take effect.  Workers cannot call
   * window.location.reload() directly, so they post this message instead.
   */
  RELOAD_REQUIRED:    'RELOAD_REQUIRED',     // { reason }

  /** Waiver Wire */
  WAIVER_DATA:        'WAIVER_DATA',         // { waiverPlayers, userWaiverClaims, waiverWindowOpen, waiverPriorityPosition }
});

/**
 * Lightweight helper to create a typed worker message with an auto-incremented
 * correlation id.  Import and use instead of writing raw objects.
 *
 *   send(toWorker.ADVANCE_WEEK)
 *   send(toWorker.MAKE_DRAFT_PICK, { pickIndex: 0, playerId: 'abc' })
 */
let _seq = 0;
export function send(type, payload = {}) {
  return { type, payload, id: `msg_${++_seq}` };
}
