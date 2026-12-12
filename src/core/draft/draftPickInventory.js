/**
 * Draft pick inventory → draft board slot resolution.
 *
 * Pure / stateless: no cache, no I/O, no mutation of its inputs.
 *
 * ── Canonical pick identity ──────────────────────────────────────────────────
 * The league pick inventory lives on `team.picks`. Every record carries a
 * unique `id` that is the pick's canonical identity across trades, the draft
 * board and Draft History:
 *
 *   { id, season, round, originalOwner, currentOwner, isCompensatory? }
 *
 * - `id` never changes. Trades move the record between `team.picks` arrays
 *   (by id) and set `currentOwner`; they never mint a new id.
 * - A regular (non-compensatory) pick's draft-order position is decided by its
 *   ORIGINAL team's standing, so each regular board slot (season, round,
 *   draft-order team T) is filled by the single inventory record whose
 *   `(season, round, originalOwner = T, !isCompensatory)` matches. That key is
 *   unique by the inventory invariant (see validatePickOwnership's
 *   `duplicate_pick_identity` check); a second match is an error, never a
 *   tie-break. Two picks held by one team in one round have different
 *   original owners, so they never collide.
 * - Compensatory picks are not in the draft order; each is slotted by its own
 *   id at the end of its round.
 *
 * Every board slot carries `inventoryPickId` = the inventory record id (its
 * canonical identity), `teamId` = `currentOwner` (the drafting franchise) and
 * `originalTeamId` (provenance, e.g. "via BUF"). The slot's own `id` keeps its
 * established form (`${season}-${round}-${originalTeam}-${pickInRound}` for
 * regular slots, the pick id for compensatory ones).
 */

export class DraftPickInventoryError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {object} [context]
   */
  constructor(code, message, context = {}) {
    super(message);
    this.name = 'DraftPickInventoryError';
    this.code = code;
    this.context = context;
  }
}

function toNum(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Team ids are compared by canonical string key so numeric ids (3 vs "3") and
 * opaque ids ("opaque-afc") both resolve; the slot carries the team's own id.
 */
function teamKey(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && String(n) === String(v).trim() ? String(n) : String(v);
}

function pickSeason(pick) {
  return toNum(pick?.season ?? pick?.year);
}

/**
 * Flatten every inventory record for `season` with its holder team.
 * @returns {Array<{ pick: object, pickId: string, holderTeamId: number }>}
 */
export function collectSeasonInventory(teams = [], season) {
  const rows = [];
  for (const team of Array.isArray(teams) ? teams : []) {
    const holderTeamId = team?.id ?? null;
    for (const pick of Array.isArray(team?.picks) ? team.picks : []) {
      if (pickSeason(pick) !== Number(season)) continue;
      rows.push({ pick, pickId: pick?.id == null ? null : String(pick.id), holderTeamId });
    }
  }
  return rows;
}

/**
 * The pick's drafting owner: `currentOwner`; when a legacy record has none,
 * the team HOLDING the record (every trade path moves the record, so the
 * holder is where its last transfer put it), and only then `originalOwner`.
 */
export function resolvePickOwner(pick, holderTeamId = null) {
  return teamKey(pick?.currentOwner) ?? teamKey(holderTeamId) ?? teamKey(pick?.originalOwner);
}

/**
 * The pick's original team: `originalOwner`, else (records that never carried
 * one, e.g. legacy compensatory awards) the owner. A traded regular pick that
 * lost its `originalOwner` cannot be mis-slotted silently: it then collides
 * with its new owner's own pick (`duplicate_regular_pick`) and leaves its
 * original team's slot empty (`missing_regular_pick`).
 */
export function resolvePickOriginalTeam(pick, holderTeamId = null) {
  return teamKey(pick?.originalOwner) ?? resolvePickOwner(pick, holderTeamId);
}

/**
 * Legacy pick records whose ownership field and storage disagree, each with the
 * owner it resolves to and the code path that produced it:
 *
 * - `missing_current_owner`: no `currentOwner` at all (legacy records that
 *   predate the field; the AI-to-AI path moved such records, keyed by their
 *   legacy `teamId`, without adding one). Resolved to the holding team.
 * - `stale_current_owner`: `currentOwner` names another team but the record
 *   carries the AI-to-AI move marker (`currentTeamId`/`teamId` = the holding
 *   team): that path moved the record without rewriting `currentOwner`.
 *   Resolved to the holding team.
 * - `unmoved_owner_reassignment`: `currentOwner` names another team and the
 *   record has no move marker: the commissioner draft-pick edit rewrote
 *   `currentOwner` in place without moving the record. Resolved to
 *   `currentOwner` (the record is moved there), when that is a league team;
 *   otherwise it is left for resolveDraftSlotsFromInventory to reject.
 *
 * @returns {Array<{ pickId: string, holderTeamId: number|string, currentOwner: number|string|null,
 *   reason: string, resolvedOwner: number|string|null }>}
 */
export function findPickOwnershipRepairs(teams = []) {
  const list = Array.isArray(teams) ? teams : [];
  const teamByKey = new Map(list.map((t) => [teamKey(t?.id), t]));
  const out = [];
  for (const team of list) {
    const holderKey = teamKey(team?.id);
    if (holderKey == null) continue;
    for (const pick of Array.isArray(team?.picks) ? team.picks : []) {
      if (pick?.id == null || pick.id === '') continue;
      const ownerKey = teamKey(pick?.currentOwner);
      const base = { pickId: String(pick.id), holderTeamId: team.id, currentOwner: pick?.currentOwner ?? null };
      if (ownerKey == null) {
        out.push({ ...base, reason: 'missing_current_owner', resolvedOwner: team.id });
        continue;
      }
      if (ownerKey === holderKey) continue;
      const marker = teamKey(pick?.currentTeamId ?? pick?.teamId);
      if (marker === holderKey) {
        out.push({ ...base, reason: 'stale_current_owner', resolvedOwner: team.id });
      } else if (teamByKey.has(ownerKey)) {
        out.push({ ...base, reason: 'unmoved_owner_reassignment', resolvedOwner: teamByKey.get(ownerKey).id });
      }
    }
  }
  return out;
}

/**
 * Apply findPickOwnershipRepairs to copies of the teams (inputs are not
 * mutated): each repaired record ends up in its resolved owner's array with
 * `currentOwner` set to that owner.
 *
 * @returns {{ teams: object[], repairs: object[], changedTeamIds: Set<string> }}
 */
export function applyPickOwnershipRepairs(teams = []) {
  const repairs = findPickOwnershipRepairs(teams);
  const byId = new Map(repairs.map((r) => [r.pickId, r]));
  const out = (Array.isArray(teams) ? teams : []).map((t) => ({ ...t, picks: Array.isArray(t?.picks) ? [...t.picks] : [] }));
  const byKey = new Map(out.map((t) => [teamKey(t.id), t]));
  const changedTeamIds = new Set();
  const moving = [];
  for (const team of out) {
    const kept = [];
    for (const pk of team.picks) {
      const repair = byId.get(String(pk?.id));
      if (!repair) { kept.push(pk); continue; }
      changedTeamIds.add(String(team.id));
      if (teamKey(repair.resolvedOwner) === teamKey(team.id)) kept.push({ ...pk, currentOwner: team.id });
      else moving.push({ pick: pk, repair });
    }
    team.picks = kept;
  }
  for (const { pick, repair } of moving) {
    const owner = byKey.get(teamKey(repair.resolvedOwner));
    owner.picks.push({ ...pick, currentOwner: owner.id });
    changedTeamIds.add(String(owner.id));
  }
  return { teams: out, repairs, changedTeamIds };
}

/**
 * Regular picks that were never generated for `season`: a round for which NO
 * team in the league holds any regular record. The default league generates
 * three seasons of picks at creation, so a dynasty's later drafts (and leagues
 * whose `draftRounds` setting exceeds the generated rounds) have no inventory
 * for those rounds at all. Such picks were never tradeable, so they belong to
 * their original team. A round that is only PARTIALLY present is not
 * ungenerated: it is corrupt, and resolveDraftSlotsFromInventory rejects it.
 *
 * @returns {Array<object>} new inventory records (not yet attached to teams)
 */
export function buildUngeneratedRegularPicks({ teams = [], season, rounds, draftOrder = [] } = {}) {
  const inventory = collectSeasonInventory(teams, season);
  const existingIds = new Set();
  for (const team of Array.isArray(teams) ? teams : []) {
    for (const pick of Array.isArray(team?.picks) ? team.picks : []) {
      if (pick?.id != null) existingIds.add(String(pick.id));
    }
  }
  const roundsPresent = new Set(
    inventory.filter((row) => !row.pick?.isCompensatory).map((row) => toNum(row.pick?.round)),
  );
  const created = [];
  for (let round = 1; round <= Number(rounds); round++) {
    if (roundsPresent.has(round)) continue;
    for (const teamId of draftOrder) {
      let id = `pick-${season}-r${round}-t${teamId}`;
      for (let n = 2; existingIds.has(id); n++) id = `pick-${season}-r${round}-t${teamId}-${n}`;
      existingIds.add(id);
      created.push({
        id,
        season: Number(season),
        round,
        originalOwner: teamId,
        currentOwner: teamId,
        isCompensatory: false,
      });
    }
  }
  return created;
}

/** A compensatory award (canonical `isCompensatory`, legacy `compensatory`). */
export function isCompensatoryPick(pick) {
  return Boolean(pick?.isCompensatory || pick?.compensatory);
}

/**
 * Explicit original-team provenance of a pick record: `originalOwner`, else
 * the legacy `originalTeamId` alias. Never falls back to the holder or the
 * current owner — a record without provenance is ambiguous, not guessed.
 */
function explicitOriginalTeam(pick) {
  return teamKey(pick?.originalOwner ?? pick?.originalTeamId);
}

/**
 * Plan the rolling draft-pick horizon: every team holds one regular pick per
 * round for the draft seasons `year .. year + horizon - 1` (when a draft is
 * running, `year` is skipped so its board is never altered).
 *
 * Pure: inputs are not mutated and nothing is written. The caller attaches
 * `created` to each record's `originalOwner` team.
 *
 * Pick `id` is the authoritative identity. `(season, round, originalOwner)`
 * over REGULAR records only (compensatory awards excluded) is the secondary
 * existence key. Per (season, round):
 *   - no regular record at all      → one new record per team
 *   - exactly one per league team   → nothing (traded and spent records kept)
 *   - anything else                 → fail closed: an ambiguity is reported
 *     and NO record is created for that (season, round):
 *       `missing_original_owner`  a regular record with no original team
 *       `unknown_original_owner`  original team not in the league
 *       `duplicate_regular_pick`  two regular records for one original team
 *       `partial_round`           some teams have no record
 *
 * New ids are `pick-${season}-r${round}-t${teamId}`, suffixed `-n` when any
 * existing record (spent ones included) or earlier new record holds the id.
 *
 * @param {{ teams: object[], year: number, rounds: number, horizon?: number, draftActive?: boolean }} input
 * @returns {{ created: object[], ambiguities: object[], seasons: number[] }}
 */
export function planRollingPickHorizon({ teams = [], year, rounds, horizon = 3, draftActive = false } = {}) {
  const baseYear = toNum(year);
  const roundCount = toNum(rounds);
  const span = toNum(horizon);
  if (baseYear == null || roundCount == null || roundCount < 1 || span == null || span < 1) {
    return { created: [], ambiguities: [], seasons: [] };
  }
  // Normalize legacy ownership fields first (on copies), exactly as the draft
  // start does; existence below reads only explicit original-team provenance.
  const { teams: repaired } = applyPickOwnershipRepairs(teams);
  const leagueTeams = repaired.filter((t) => teamKey(t?.id) != null);
  const leagueKeys = new Set(leagueTeams.map((t) => teamKey(t.id)));

  const existingIds = new Set();
  for (const team of repaired) {
    for (const pick of Array.isArray(team?.picks) ? team.picks : []) {
      if (pick?.id != null && pick.id !== '') existingIds.add(String(pick.id));
    }
  }

  const seasons = [];
  for (let offset = draftActive ? 1 : 0; offset < span; offset++) seasons.push(baseYear + offset);

  const created = [];
  const ambiguities = [];
  for (const season of seasons) {
    const byRound = new Map(); // round → regular rows
    for (const row of collectSeasonInventory(repaired, season)) {
      if (isCompensatoryPick(row.pick)) continue;
      const round = toNum(row.pick?.round);
      if (round == null || round < 1 || round > roundCount) continue;
      if (!byRound.has(round)) byRound.set(round, []);
      byRound.get(round).push(row);
    }
    for (let round = 1; round <= roundCount; round++) {
      const rows = byRound.get(round) ?? [];
      if (rows.length === 0) {
        for (const team of leagueTeams) {
          let id = `pick-${season}-r${round}-t${team.id}`;
          for (let n = 2; existingIds.has(id); n++) id = `pick-${season}-r${round}-t${team.id}-${n}`;
          existingIds.add(id);
          created.push({
            id,
            season,
            round,
            originalOwner: team.id,
            currentOwner: team.id,
            isCompensatory: false,
          });
        }
        continue;
      }
      const pickIds = rows.map((r) => r.pickId);
      const missingProvenance = rows.filter((r) => explicitOriginalTeam(r.pick) == null);
      if (missingProvenance.length) {
        ambiguities.push({ season, round, reason: 'missing_original_owner', pickIds: missingProvenance.map((r) => r.pickId) });
        continue;
      }
      const unknown = rows.filter((r) => !leagueKeys.has(explicitOriginalTeam(r.pick)));
      if (unknown.length) {
        ambiguities.push({ season, round, reason: 'unknown_original_owner', pickIds: unknown.map((r) => r.pickId) });
        continue;
      }
      const byOriginal = new Map();
      for (const r of rows) {
        const key = explicitOriginalTeam(r.pick);
        if (!byOriginal.has(key)) byOriginal.set(key, []);
        byOriginal.get(key).push(r.pickId);
      }
      const duplicated = [...byOriginal.entries()].filter(([, ids]) => ids.length > 1);
      if (duplicated.length) {
        ambiguities.push({
          season, round, reason: 'duplicate_regular_pick',
          pickIds: duplicated.flatMap(([, ids]) => ids),
          originalTeamIds: duplicated.map(([key]) => key),
        });
        continue;
      }
      const missingTeams = leagueTeams.filter((t) => !byOriginal.has(teamKey(t.id))).map((t) => t.id);
      if (missingTeams.length) {
        ambiguities.push({ season, round, reason: 'partial_round', pickIds, missingOriginalTeamIds: missingTeams });
      }
    }
  }
  return { created, ambiguities, seasons };
}

/**
 * Map the authoritative pick inventory for `season` onto draft board slots.
 *
 * Throws DraftPickInventoryError (never guesses an owner) on:
 *  - `missing_pick_id`          an in-season record without an id
 *  - `duplicate_pick_id`        one id held twice (across or within teams)
 *  - `pick_owner_mismatch`      currentOwner ≠ the team holding the record
 *  - `duplicate_regular_pick`   two regular records for one (round, original team)
 *  - `missing_regular_pick`     a draft-order slot with no record, in a round
 *                               other teams' records show was generated
 *  - `unmatched_regular_pick`   a regular record whose original team is not in
 *                               the draft order
 *  - `unknown_pick_owner`       a record owned by a team not in the league
 *  - `slot_inventory_mismatch`  the final bijection check failed
 *
 * Records whose round lies outside 1..rounds (the league runs fewer rounds than
 * were generated) are not drafted; they are returned in `audit.voided`.
 *
 * @param {{ teams: object[], season: number, rounds: number, draftOrder: Array<number|string> }} input
 * @returns {{ slots: object[], audit: object }}
 */
export function resolveDraftSlotsFromInventory({ teams = [], season, rounds, draftOrder = [] } = {}) {
  const teamByKey = new Map((Array.isArray(teams) ? teams : []).map((t) => [teamKey(t?.id), t]));
  const teamIdOf = (key) => teamByKey.get(key)?.id ?? key;
  const inventory = collectSeasonInventory(teams, season);

  const byId = new Map();
  for (const row of inventory) {
    if (row.pickId == null || row.pickId === '') {
      throw new DraftPickInventoryError('missing_pick_id',
        `Draft ${season}: a round ${row.pick?.round ?? '?'} pick held by team ${row.holderTeamId} has no id`,
        { holderTeamId: row.holderTeamId, round: row.pick?.round ?? null });
    }
    if (byId.has(row.pickId)) {
      throw new DraftPickInventoryError('duplicate_pick_id',
        `Draft ${season}: pick ${row.pickId} is held by team ${byId.get(row.pickId).holderTeamId} and team ${row.holderTeamId}`,
        { pickId: row.pickId, holderTeamIds: [byId.get(row.pickId).holderTeamId, row.holderTeamId] });
    }
    const declared = teamKey(row.pick?.currentOwner);
    if (declared != null && declared !== teamKey(row.holderTeamId)) {
      throw new DraftPickInventoryError('pick_owner_mismatch',
        `Draft ${season}: pick ${row.pickId} names currentOwner ${declared} but is held by team ${row.holderTeamId}`,
        { pickId: row.pickId, currentOwner: row.pick.currentOwner, holderTeamId: row.holderTeamId });
    }
    const owner = resolvePickOwner(row.pick, row.holderTeamId);
    if (!teamByKey.has(owner)) {
      throw new DraftPickInventoryError('unknown_pick_owner',
        `Draft ${season}: pick ${row.pickId} is owned by team ${owner}, which is not in the league`,
        { pickId: row.pickId, owner });
    }
    byId.set(row.pickId, row);
  }

  const order = draftOrder.map((t) => teamKey(t));
  const orderSet = new Set(order);
  const regularByKey = new Map(); // `${round}|${originalTeamId}` → row
  const compByRound = new Map();  // round → rows
  const voided = [];
  const valid = [];

  for (const row of byId.values()) {
    const round = toNum(row.pick?.round);
    if (round == null || round < 1 || round > Number(rounds)) {
      voided.push({ pickId: row.pickId, round, reason: 'round_outside_draft', owner: teamIdOf(resolvePickOwner(row.pick, row.holderTeamId)) });
      continue;
    }
    valid.push(row);
    const original = resolvePickOriginalTeam(row.pick, row.holderTeamId);
    if (row.pick?.isCompensatory) {
      if (!compByRound.has(round)) compByRound.set(round, []);
      compByRound.get(round).push(row);
      continue;
    }
    if (!orderSet.has(original)) {
      throw new DraftPickInventoryError('unmatched_regular_pick',
        `Draft ${season}: round ${round} pick ${row.pickId} originates from team ${original}, which is not in the draft order`,
        { pickId: row.pickId, round, originalTeamId: teamIdOf(original) });
    }
    const key = `${round}|${original}`;
    if (regularByKey.has(key)) {
      throw new DraftPickInventoryError('duplicate_regular_pick',
        `Draft ${season}: round ${round} pick originating from team ${original} exists twice (${regularByKey.get(key).pickId}, ${row.pickId})`,
        { round, originalTeamId: teamIdOf(original), pickIds: [regularByKey.get(key).pickId, row.pickId] });
    }
    regularByKey.set(key, row);
  }

  const toSlot = (row, overall, round, pickInRound) => {
    const owner = resolvePickOwner(row.pick, row.holderTeamId);
    const original = resolvePickOriginalTeam(row.pick, row.holderTeamId);
    return {
      // Board slot id: the established `${season}-${round}-${team}-${n}` form
      // for regular slots, the pick's own id for compensatory slots (as
      // before). Pick identity is `inventoryPickId`; match on that.
      id: row.pick?.isCompensatory
        ? row.pickId
        : `${season}-${round}-${teamIdOf(original)}-${pickInRound}`,
      inventoryPickId: row.pickId,
      season: Number(season),
      overall,
      round,
      pickInRound,
      teamId: teamIdOf(owner),
      currentOwner: teamIdOf(owner),
      originalTeamId: teamIdOf(original),
      isTraded: owner !== original,
      playerId: null,
      playerName: null,
      playerPos: null,
      playerOvr: null,
      ...(row.pick?.isCompensatory
        ? { isCompensatory: true, compensatoryForName: row.pick?.compensatoryForName ?? null }
        : {}),
    };
  };

  const slots = [];
  let overall = 1;
  for (let round = 1; round <= Number(rounds); round++) {
    let pickInRound = 1;
    for (const teamId of order) {
      const row = regularByKey.get(`${round}|${teamId}`);
      if (!row) {
        throw new DraftPickInventoryError('missing_regular_pick',
          `Draft ${season}: no round ${round} pick originating from team ${teamId} exists in the pick inventory`,
          { round, originalTeamId: teamIdOf(teamId) });
      }
      slots.push(toSlot(row, overall++, round, pickInRound++));
    }
    const comps = (compByRound.get(round) ?? []).slice().sort((a, b) => {
      const oa = resolvePickOriginalTeam(a.pick, a.holderTeamId);
      const ob = resolvePickOriginalTeam(b.pick, b.holderTeamId);
      if (oa !== ob) {
        const na = Number(oa);
        const nb = Number(ob);
        if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
        return oa < ob ? -1 : 1;
      }
      return a.pickId < b.pickId ? -1 : a.pickId > b.pickId ? 1 : 0;
    });
    for (const row of comps) slots.push(toSlot(row, overall++, round, pickInRound++));
  }

  const conservation = verifyDraftSlotConservation(valid.map((r) => r.pickId), slots);
  if (!conservation.ok) {
    throw new DraftPickInventoryError('slot_inventory_mismatch',
      `Draft ${season}: draft board does not match the pick inventory (${conservation.problems.join('; ')})`,
      { problems: conservation.problems });
  }

  return {
    slots,
    audit: {
      season: Number(season),
      rounds: Number(rounds),
      inventoryCount: valid.length,
      slotCount: slots.length,
      tradedSlotCount: slots.filter((s) => s.isTraded).length,
      compensatoryCount: slots.filter((s) => s.isCompensatory).length,
      voided,
    },
  };
}

/**
 * 1:1 check between valid inventory pick ids and board slots: every inventory
 * pick produces exactly one slot and every slot maps back to exactly one
 * inventory pick.
 *
 * @param {string[]} inventoryPickIds
 * @param {Array<{ inventoryPickId?: string, id?: string }>} slots
 */
export function verifyDraftSlotConservation(inventoryPickIds = [], slots = []) {
  const problems = [];
  const inv = new Map();
  for (const id of inventoryPickIds) inv.set(String(id), (inv.get(String(id)) ?? 0) + 1);
  for (const [id, n] of inv) if (n > 1) problems.push(`inventory pick ${id} listed ${n} times`);
  const slotCounts = new Map();
  for (const slot of slots) {
    const id = slot?.inventoryPickId ?? slot?.id;
    if (id == null) { problems.push(`slot #${slot?.overall ?? '?'} has no inventory pick id`); continue; }
    slotCounts.set(String(id), (slotCounts.get(String(id)) ?? 0) + 1);
  }
  for (const [id, n] of slotCounts) {
    if (n > 1) problems.push(`inventory pick ${id} fills ${n} slots`);
    if (!inv.has(id)) problems.push(`slot for ${id} has no inventory pick`);
  }
  for (const id of inv.keys()) if (!slotCounts.has(id)) problems.push(`inventory pick ${id} has no slot`);
  return { ok: problems.length === 0, problems };
}
