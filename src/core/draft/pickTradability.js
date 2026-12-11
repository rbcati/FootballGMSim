/**
 * Draft pick tradability: can this pick record still be traded or valued?
 *
 * Pure / stateless: no cache, no I/O, no mutation of its inputs.
 *
 * Spent picks stay in the league pick inventory (`team.picks`) after they are
 * used, so every trade, valuation and offer path filters them out with this
 * one predicate. A pick is tradable only while it can still become a
 * selection:
 *
 *   - season missing / not a number     → not tradable ('missing_season')
 *   - season unknown league year        → not tradable ('unknown_league_year')
 *   - season  < league year             → not tradable ('past_season')
 *   - season  > league year             → tradable
 *   - season === league year:
 *       no active draft (draftState null, not started) → tradable
 *       active draft → the pick must map to exactly ONE board slot:
 *         0 slots        → not tradable ('unmatched_in_draft')
 *         2+ slots       → not tradable ('ambiguous_in_draft')
 *         slot is used   → not tradable ('used_in_draft')
 *         slot is unused → tradable
 *
 * The season-Y draft runs inside league year Y; the final pick rolls the
 * year forward (handleStartNewSeason), so a completed draft always shows up as
 * every season-Y slot having a playerId (or, after rollover, as past_season).
 *
 * Board slots are matched by `slot.inventoryPickId` (the canonical pick id).
 * Slots from saves that predate that field are matched deterministically:
 * compensatory slots by their own id (always the pick id), regular slots by
 * (season, round, originalTeamId) — unique by the inventory invariant.
 */

export const PICK_UNTRADABLE_REASONS = Object.freeze({
  MISSING_SEASON: 'missing_season',
  UNKNOWN_LEAGUE_YEAR: 'unknown_league_year',
  PAST_SEASON: 'past_season',
  UNMATCHED_IN_DRAFT: 'unmatched_in_draft',
  AMBIGUOUS_IN_DRAFT: 'ambiguous_in_draft',
  USED_IN_DRAFT: 'used_in_draft',
});

const PICK_UNTRADABLE_LABELS = Object.freeze({
  missing_season: 'has no draft season on record',
  unknown_league_year: 'cannot be checked against the league year',
  past_season: 'belongs to a draft that has already happened',
  unmatched_in_draft: 'is not on the current draft board',
  ambiguous_in_draft: 'matches more than one slot on the current draft board',
  used_in_draft: 'has already been used in this draft',
});

/** Short user-facing explanation for an untradable reason code. */
export function describeUntradablePickReason(reason) {
  return PICK_UNTRADABLE_LABELS[reason] ?? 'is not tradable';
}

function toFiniteNumber(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Canonical team key so 3 and "3" compare equal. */
function teamKey(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && String(n) === String(v).trim() ? String(n) : String(v);
}

/** The pick's draft season (`season`, else the legacy `year`), or null. */
export function resolvePickSeason(pick) {
  return toFiniteNumber(pick?.season ?? pick?.year);
}

function legacyRegularKey(season, round, originalTeam) {
  if (season == null || round == null || originalTeam == null) return null;
  return `${season}|${round}|${originalTeam}`;
}

function pushTo(map, key, value) {
  if (key == null) return;
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
}

/**
 * Build the context getPickTradability reads: the league year and an index of
 * the active draft board (if any). Build it once per pass over many picks.
 *
 * @param {object|null} meta  league meta ({ year, draftState })
 * @param {{ currentYear?: number|null }} [options]  override the league year
 *        (pure callers that only know a season number pass it here)
 */
export function buildPickTradabilityContext(meta, options = {}) {
  const currentYear = toFiniteNumber(
    Object.prototype.hasOwnProperty.call(options, 'currentYear') ? options.currentYear : meta?.year,
  );
  const draftState = meta?.draftState ?? null;
  const slots = Array.isArray(draftState?.picks) ? draftState.picks : [];
  const draftActive = slots.length > 0;
  const firstSlotSeason = toFiniteNumber(slots.find((s) => s?.season != null)?.season);
  // The draft always runs for the league year; a slot's own season is
  // authoritative when present.
  const draftSeason = draftActive ? (firstSlotSeason ?? currentYear) : null;

  const slotsByPickId = new Map();
  const slotsByLegacyKey = new Map();
  if (draftActive) {
    for (const slot of slots) {
      if (!slot) continue;
      if (slot.inventoryPickId != null && slot.inventoryPickId !== '') {
        pushTo(slotsByPickId, String(slot.inventoryPickId), slot);
      } else if (slot.isCompensatory) {
        // Compensatory slot ids have always been the pick id.
        if (slot.id != null) pushTo(slotsByPickId, String(slot.id), slot);
      } else {
        const season = toFiniteNumber(slot.season) ?? draftSeason;
        pushTo(slotsByLegacyKey, legacyRegularKey(season, toFiniteNumber(slot.round), teamKey(slot.originalTeamId ?? slot.teamId)), slot);
      }
    }
  }

  return { currentYear, draftActive, draftSeason, slotsByPickId, slotsByLegacyKey };
}

function matchDraftSlots(pick, season, ctx) {
  const matches = [];
  if (pick?.id != null && pick.id !== '') {
    for (const slot of ctx.slotsByPickId.get(String(pick.id)) ?? []) matches.push(slot);
  }
  if (!pick?.isCompensatory) {
    const original = teamKey(pick?.originalOwner ?? pick?.currentOwner);
    const key = legacyRegularKey(season, toFiniteNumber(pick?.round), original);
    for (const slot of ctx.slotsByLegacyKey.get(key) ?? []) {
      if (!matches.includes(slot)) matches.push(slot);
    }
  }
  return matches;
}

const TRADABLE = Object.freeze({ tradable: true, reason: null });
const untradable = (reason) => ({ tradable: false, reason });

/**
 * @param {object} pick
 * @param {ReturnType<typeof buildPickTradabilityContext>} ctx
 * @returns {{ tradable: boolean, reason: string|null }}
 */
export function getPickTradability(pick, ctx) {
  const season = resolvePickSeason(pick);
  if (season == null) return untradable(PICK_UNTRADABLE_REASONS.MISSING_SEASON);
  const year = toFiniteNumber(ctx?.currentYear);
  if (year == null) return untradable(PICK_UNTRADABLE_REASONS.UNKNOWN_LEAGUE_YEAR);
  if (season < year) return untradable(PICK_UNTRADABLE_REASONS.PAST_SEASON);
  if (season > year) return TRADABLE;

  // season === league year
  if (!ctx?.draftActive || ctx.draftSeason !== season) return TRADABLE;
  const matches = matchDraftSlots(pick, season, ctx);
  if (matches.length === 0) return untradable(PICK_UNTRADABLE_REASONS.UNMATCHED_IN_DRAFT);
  if (matches.length > 1) return untradable(PICK_UNTRADABLE_REASONS.AMBIGUOUS_IN_DRAFT);
  if (matches[0].playerId != null) return untradable(PICK_UNTRADABLE_REASONS.USED_IN_DRAFT);
  return TRADABLE;
}

export function isPickTradable(pick, ctx) {
  return getPickTradability(pick, ctx).tradable;
}

/** The tradable subset of `picks` (order preserved). */
export function filterTradablePicks(picks, ctx) {
  return (Array.isArray(picks) ? picks : []).filter((pick) => pick != null && isPickTradable(pick, ctx));
}

/**
 * Validate the draft-pick side of a proposed trade against the league pick
 * inventory. The record's HOLDER (the team whose `picks` array contains it)
 * is the owner, as every trade path moves records between arrays; stale
 * `currentOwner` / `teamId` fields are not trusted.
 *
 * Checks, in order: null ids, duplicates within a side, the same id on both
 * sides, the pick exists, the sending team holds it, the pick is tradable.
 *
 * @param {{
 *   teams: Array<{ id: any, picks?: object[] }>,
 *   fromTeamId: any, toTeamId: any,
 *   offeringPickIds?: any[], receivingPickIds?: any[],
 *   tradabilityContext: object,
 * }} input
 * @returns {{ ok: boolean, code: string|null, reason: string|null, pickId: string|null }}
 */
export function validateTradePickSides({
  teams = [],
  fromTeamId,
  toTeamId,
  offeringPickIds = [],
  receivingPickIds = [],
  tradabilityContext,
  describePick = null,
} = {}) {
  const fail = (code, reason, pickId = null) => ({ ok: false, code, reason, pickId: pickId == null ? null : String(pickId) });
  const offering = Array.isArray(offeringPickIds) ? offeringPickIds : [];
  const receiving = Array.isArray(receivingPickIds) ? receivingPickIds : [];

  for (const side of [offering, receiving]) {
    const seen = new Set();
    for (const raw of side) {
      if (raw == null || raw === '') return fail('pick_null_id', 'Trade blocked: a draft pick in the package has no id.');
      const key = String(raw);
      if (seen.has(key)) return fail('pick_duplicate', 'Trade blocked: the same draft pick is listed more than once.', key);
      seen.add(key);
    }
  }
  const offeringSet = new Set(offering.map(String));
  const overlap = receiving.map(String).find((id) => offeringSet.has(id));
  if (overlap != null) return fail('pick_both_sides', 'Trade blocked: the same draft pick appears on both sides of the trade.', overlap);

  const holderById = new Map();
  for (const team of Array.isArray(teams) ? teams : []) {
    for (const pk of Array.isArray(team?.picks) ? team.picks : []) {
      if (pk?.id == null || pk.id === '') continue;
      const key = String(pk.id);
      if (!holderById.has(key)) holderById.set(key, { pick: pk, holder: team.id });
    }
  }

  const checkSide = (ids, senderId) => {
    for (const raw of ids) {
      const key = String(raw);
      const entry = holderById.get(key);
      const label = (pk) => (typeof describePick === 'function' ? describePick(pk) : `Draft pick ${key}`);
      if (!entry) return fail('pick_not_found', `Trade blocked: draft pick ${key} no longer exists in any team's pick inventory.`, key);
      if (teamKey(entry.holder) !== teamKey(senderId)) {
        return fail('pick_not_owned', `Trade blocked: ${label(entry.pick)} is not owned by the team sending it.`, key);
      }
      const status = getPickTradability(entry.pick, tradabilityContext);
      if (!status.tradable) {
        return fail(`pick_${status.reason}`, `Trade blocked: ${label(entry.pick)} ${describeUntradablePickReason(status.reason)}.`, key);
      }
    }
    return null;
  };

  return checkSide(offering, fromTeamId)
    ?? checkSide(receiving, toTeamId)
    ?? { ok: true, code: null, reason: null, pickId: null };
}

/**
 * Round-1 trade-up sweeteners (draftTradeEngine.buildTradeUpPackage's
 * `futurePicks`): the real league inventory (`team.picks`), limited to
 * tradable round 2–3 picks of a LATER draft than the league year. Each copy's
 * owner fields are set to the team HOLDING the record — stale currentOwner /
 * teamId fields are not trusted — so a package can only name a pick its buyer
 * actually holds. The current draft's own board picks are never returned here
 * (round 2/3 trade-ups use those through the board, not this list).
 *
 * @param {Array<{ id: any, picks?: object[] }>} teams
 * @param {object} meta  league meta ({ year, draftState })
 * @returns {object[]}   copies of the qualifying pick records
 */
export function selectTradeUpFuturePicks(teams = [], meta = null) {
  const ctx = buildPickTradabilityContext(meta);
  const year = toFiniteNumber(meta?.year);
  if (year == null) return [];
  const out = [];
  for (const team of Array.isArray(teams) ? teams : []) {
    for (const pk of filterTradablePicks(team?.picks, ctx)) {
      const round = toFiniteNumber(pk?.round);
      if (round !== 2 && round !== 3) continue;
      const season = resolvePickSeason(pk);
      if (season == null || season <= year) continue;
      out.push({ ...pk, currentOwner: team.id, teamId: team.id, currentTeamId: team.id });
    }
  }
  return out;
}
