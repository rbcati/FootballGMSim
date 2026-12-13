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
} = {}) {
  const capRoom = finite(currentCapRoom) ?? finite(capSummary?.capRoom);
  if (!Array.isArray(ledger)) {
    return { team, freeAgents, teamId, currentCapRoom: capRoom };
  }
  const pendingOffers = ledger
    .filter((row) => row && String(row.status ?? 'pending') === 'pending')
    .map((row) => ({
      ...row,
      player: { id: row.playerId, name: row.playerName ?? null },
    }));
  return { team, freeAgents: [], players: [], pendingOffers, teamId, currentCapRoom: capRoom };
}
