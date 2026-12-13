/**
 * Cap inputs for the Free Agency screen's display copy ("$X after signing",
 * "Cap after all pending"). Display-only: offer legality stays in the worker
 * (validateOfferAgainstReservedCap).
 */

const finite = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

/**
 * Cap already spoken for before a new signing: the worker's pending-offer
 * reservation plus the projected rookie reserve (both from GET_FREE_AGENTS).
 */
export function resolveFreeAgencyReservedCap(faState) {
  const pending = Math.max(0, finite(faState?.capSummary?.reservedPendingCap) ?? 0);
  const rookie = Math.max(0, finite(faState?.userRookieCapReserve ?? faState?.capSummary?.userRookieCapReserve) ?? 0);
  return Math.round((pending + rookie) * 10) / 10;
}

/** The projected rookie cap reserve ($M, display-only) from GET_FREE_AGENTS. */
export function resolveFreeAgencyRookieReserve(faState) {
  return Math.max(0, finite(faState?.userRookieCapReserve ?? faState?.capSummary?.userRookieCapReserve) ?? 0);
}

const roundTenth = (value) => Math.round(value * 10) / 10;
/** Like `finite`, but null / undefined / '' are missing (Number(null) is 0). */
const strictFinite = (value) => (value == null || value === '' ? null : finite(value));
const sameId = (a, b) => a != null && b != null && String(a) === String(b);

/**
 * Projected cap room for one free agent — the single figure behind both the
 * FA card ("$X after signing") and the offer form ("Cap after all pending").
 * DISPLAY-ONLY: offer legality stays in validateOfferAgainstReservedCap.
 *
 *   capRoom
 *   - the team's own PENDING ledger holds, excluding `playerId`'s existing
 *     bid (it is replaced by `proposedCapHit`, never counted twice)
 *   - rookieReserve (display-only projected rookie reserve)
 *   - proposedCapHit (the ask on a card, the edited offer in the form)
 *
 * Rows from other teams never reduce the preview.
 */
export function computeFaCapPreview({
  capRoom = null,
  ledger = [],
  teamId = null,
  rookieReserve = 0,
  playerId = null,
  proposedCapHit = 0,
} = {}) {
  const room = strictFinite(capRoom);
  if (room == null) return null;
  const pending = (Array.isArray(ledger) ? ledger : [])
    .filter((row) => row && String(row.status ?? 'pending') === 'pending')
    .filter((row) => sameId(row.teamId, teamId))
    .filter((row) => !(playerId != null && sameId(row.playerId, playerId)))
    .reduce((sum, row) => sum + Math.max(0, finite(row.annualCapHit) ?? 0), 0);
  const rookie = Math.max(0, finite(rookieReserve) ?? 0);
  const proposed = Math.max(0, finite(proposedCapHit) ?? 0);
  return roundTenth(room - pending - rookie - proposed);
}

/** Annual cap hit of a contract (base + prorated bonus), one decimal. */
export function contractAnnualCapHit({ baseAnnual = 0, yearsTotal = 1, signingBonus = 0 } = {}) {
  const years = Math.max(1, finite(yearsTotal) ?? 1);
  return roundTenth((finite(baseAnnual) ?? 0) + (finite(signingBonus) ?? 0) / years);
}

/**
 * The worker's displayed ask terms from the FA payload. Each field is null
 * when the payload does not carry a finite value, so callers keep their own
 * fallbacks (nothing is blanked).
 */
export function resolveFreeAgentAskTerms(player) {
  const annual = strictFinite(player?.demandProfile?.askAnnual);
  const years = strictFinite(player?.demandProfile?.askYears);
  const bonus = strictFinite(player?.demandProfile?.askBonus);
  return {
    askAnnual: annual != null && annual > 0 ? annual : null,
    askYears: years != null && years >= 1 ? Math.round(years) : null,
    askBonus: bonus != null && bonus >= 0 ? bonus : null,
  };
}

/**
 * Annual cap hit of the player's displayed ask (annual + bonus / years), the
 * same arithmetic the offer form uses for an offer equal to the ask. Null
 * without a finite ask.
 */
export function resolveFreeAgentAskCapHit(player) {
  const { askAnnual, askYears, askBonus } = resolveFreeAgentAskTerms(player);
  if (askAnnual == null) return null;
  return contractAnnualCapHit({ baseAnnual: askAnnual, yearsTotal: askYears ?? 1, signingBonus: askYears != null ? (askBonus ?? 0) : 0 });
}

/** The player's current ask (annual $M) from the FA payload, or null. */
export function resolveFreeAgentAskCost(player) {
  const ask = finite(player?.demandProfile?.askAnnual) ?? finite(player?._ask);
  return ask != null && ask > 0 ? ask : null;
}

/**
 * Context for evaluatePendingOfferCapReservation. When the worker's offer
 * ledger is present it is the ONLY source of pending offers (the per-player
 * offer summaries in the pool describe the same offers, so using both would
 * double-count). Only rows still pending hold cap. Without a ledger (older
 * payloads) the per-player summaries are used as before.
 */
export function buildFreeAgencyPendingCapContext({
  team = null,
  freeAgents = [],
  teamId = null,
  currentCapRoom = null,
  ledger = null,
  capSummary = null,
  rookieReserve = 0,
} = {}) {
  const capRoom = finite(currentCapRoom) ?? finite(capSummary?.capRoom);
  const reserve = Math.max(0, finite(rookieReserve) ?? 0);
  if (!Array.isArray(ledger)) {
    return { team, freeAgents, teamId, currentCapRoom: capRoom, rookieReserve: reserve };
  }
  const pendingOffers = ledger
    .filter((row) => row && String(row.status ?? 'pending') === 'pending')
    .map((row) => ({
      ...row,
      player: { id: row.playerId, name: row.playerName ?? null },
    }));
  return { team, freeAgents: [], players: [], pendingOffers, teamId, currentCapRoom: capRoom, rookieReserve: reserve };
}
