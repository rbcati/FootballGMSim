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
 * Cap preview for signing one free agent, row by row. DISPLAY-ONLY: offer
 * legality stays in validateOfferAgainstReservedCap.
 *
 *   capRoom - capHit = roomAfterSigning
 *     the team's real cap room once he signs
 *   roomAfterSigning - otherPending - rookieReserve = roomAfterReserves
 *     otherPending: the team's own PENDING ledger holds, excluding `playerId`'s
 *     existing bid (this offer replaces it, so it is never counted twice)
 *     rookieReserve: projected rookie reserve, money set aside but not spent
 *
 * Give the offer as `contract` (exact cap hit) or as a ready `proposedCapHit`,
 * and pass `otherPending` when there is no ledger. Rows from other teams never
 * count. Every figure is in tenths and `capHit` is the difference between the
 * two rooms, so the rows always add up as shown.
 */
export function computeFaCapBreakdown({
  capRoom = null,
  ledger = [],
  teamId = null,
  rookieReserve = 0,
  playerId = null,
  proposedCapHit = 0,
  contract = null,
  otherPending = null,
} = {}) {
  const exactRoom = strictFinite(capRoom);
  if (exactRoom == null) return null;
  const pendingHolds = otherPending ?? (Array.isArray(ledger) ? ledger : [])
    .filter((row) => row && String(row.status ?? 'pending') === 'pending')
    .filter((row) => sameId(row.teamId, teamId))
    .filter((row) => !(playerId != null && sameId(row.playerId, playerId)))
    .reduce((sum, row) => sum + Math.max(0, finite(row.annualCapHit) ?? 0), 0);
  const exactHit = Math.max(0, finite(contract ? exactAnnualCapHit(contract) : proposedCapHit) ?? 0);

  const room = roundTenth(exactRoom);
  const roomAfterSigning = roundTenth(exactRoom - exactHit);
  const pending = roundTenth(Math.max(0, finite(pendingHolds) ?? 0));
  const rookie = roundTenth(Math.max(0, finite(rookieReserve) ?? 0));
  return {
    capRoom: room,
    capHit: roundTenth(room - roomAfterSigning),
    roomAfterSigning,
    otherPending: pending,
    rookieReserve: rookie,
    roomAfterReserves: roundTenth(roomAfterSigning - pending - rookie),
  };
}

/**
 * The bottom line of computeFaCapBreakdown — the single figure behind both the
 * FA card ("$X after signing") and the offer form ("Cap after all pending").
 */
export function computeFaCapPreview(offer = {}) {
  return computeFaCapBreakdown(offer)?.roomAfterReserves ?? null;
}

function exactAnnualCapHit({ baseAnnual = 0, yearsTotal = 1, signingBonus = 0 }) {
  const years = Math.max(1, finite(yearsTotal) ?? 1);
  return (finite(baseAnnual) ?? 0) + (finite(signingBonus) ?? 0) / years;
}

/** Annual cap hit of a contract (base + prorated bonus), one decimal. */
export function contractAnnualCapHit(contract = {}) {
  return roundTenth(exactAnnualCapHit(contract));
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

/** The player's displayed ask as a contract, or null without a finite ask. */
export function resolveFreeAgentAskContract(player) {
  const { askAnnual, askYears, askBonus } = resolveFreeAgentAskTerms(player);
  if (askAnnual == null) return null;
  return { baseAnnual: askAnnual, yearsTotal: askYears ?? 1, signingBonus: askYears != null ? (askBonus ?? 0) : 0 };
}

/**
 * Annual cap hit of the player's displayed ask (annual + bonus / years), the
 * same arithmetic the offer form uses for an offer equal to the ask. Null
 * without a finite ask.
 */
export function resolveFreeAgentAskCapHit(player) {
  const contract = resolveFreeAgentAskContract(player);
  return contract && contractAnnualCapHit(contract);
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
