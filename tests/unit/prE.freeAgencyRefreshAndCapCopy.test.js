/**
 * PR E — Free Agency day refresh, pending-offer delta, and the display-only
 * "$X after signing" cap copy.
 */
import { describe, expect, it } from 'vitest';
import { resolveFreeAgencyDayView } from '../../src/ui/utils/freeAgencyDayView.js';
import {
  buildFreeAgencyPendingCapContext,
  resolveFreeAgencyReservedCap,
  resolveFreeAgentAskCost,
} from '../../src/ui/utils/freeAgencyCapContext.js';
import { serializeLeagueDelta, recordSentObjectFingerprints, applyLeagueDelta } from '../../src/worker/serialization.js';
import { buildFreeAgencyMarketAnalysis } from '../../src/core/freeAgency/freeAgencyMarketAnalysis.js';
import { evaluatePendingOfferCapReservation } from '../../src/core/pendingOfferCapModel.js';
import { computeReservedPendingCap } from '../../src/core/freeAgency/pendingOffers.js';

describe('resolveFreeAgencyDayView', () => {
  it('prefers the league freeAgencyState over the stale GET_FREE_AGENTS reply', () => {
    expect(resolveFreeAgencyDayView({
      leagueFaState: { day: 3, maxDays: 5 },
      faState: { faDay: 2, faMaxDays: 5 },
    })).toEqual({ day: 3, maxDays: 5 });
  });

  it('falls back to the FA reply, then to day 1 of 5', () => {
    expect(resolveFreeAgencyDayView({ leagueFaState: null, faState: { faDay: 4, faMaxDays: 6 } })).toEqual({ day: 4, maxDays: 6 });
    expect(resolveFreeAgencyDayView({})).toEqual({ day: 1, maxDays: 5 });
  });

  it('never reads past the last day (worker stores maxDays + 1 when complete)', () => {
    expect(resolveFreeAgencyDayView({ leagueFaState: { day: 6, maxDays: 5, complete: true } })).toEqual({ day: 5, maxDays: 5 });
  });
});

describe('pendingOffers STATE_UPDATE delta (content fingerprint)', () => {
  const base = (pendingOffers) => ({
    week: 0, phase: 'free_agency', year: 2026, teams: [],
    freeAgencyState: { day: 1, maxDays: 5 },
    pendingOffers,
  });
  const offerA = { playerId: 1, teamId: 0, status: 'pending', annualCapHit: 10 };
  const offerB = { playerId: 2, teamId: 0, status: 'pending', annualCapHit: 5 };

  it('ships a status change on a NON-last row (length and tail unchanged)', () => {
    const sent = base([offerA, offerB]);
    recordSentObjectFingerprints(sent);
    const next = base([{ ...offerA, status: 'rejected' }, offerB]);
    const { delta } = serializeLeagueDelta(next, sent);
    expect(delta.pendingOffers).toEqual(next.pendingOffers);
    const merged = applyLeagueDelta(sent, delta);
    expect(merged.pendingOffers[0].status).toBe('rejected');
  });

  it('omits pendingOffers when nothing changed', () => {
    const sent = base([offerA, offerB]);
    recordSentObjectFingerprints(sent);
    const { delta } = serializeLeagueDelta(base([{ ...offerA }, { ...offerB }]), sent);
    expect('pendingOffers' in delta).toBe(false);
  });

  it('ships freeAgencyState when only the FA day advances (week and phase unchanged)', () => {
    const sent = base([]);
    recordSentObjectFingerprints(sent);
    const next = { ...base([]), freeAgencyState: { day: 2, maxDays: 5 } };
    const { delta } = serializeLeagueDelta(next, sent);
    expect(delta.freeAgencyState).toEqual({ day: 2, maxDays: 5 });
    expect('week' in delta).toBe(false);
    expect('phase' in delta).toBe(false);
  });
});

describe('buildFreeAgencyMarketAnalysis display-only cap inputs', () => {
  const team = { id: 4, capRoom: 40 };
  const roster = [
    { id: 'r1', pos: 'QB', ovr: 70, age: 29 },
    { id: 'r2', pos: 'WR', ovr: 66, age: 27 },
  ];
  // contract.baseAnnual is the player's OLD (expired) contract: the only cost
  // key the worker's FA payload carries, so the analysis cost is "staleContract".
  const freeAgents = [
    { id: 'f1', pos: 'QB', ovr: 82, age: 28, potential: 84, schemeFit: 70, contract: { baseAnnual: 25 }, demandProfile: { askAnnual: 31 } },
    { id: 'f2', pos: 'WR', ovr: 75, age: 24, potential: 82, schemeFit: 55, contract: { baseAnnual: 4 }, demandProfile: { askAnnual: 6.5 } },
    { id: 'f3', pos: 'K', ovr: 70, age: 33, potential: 70, schemeFit: 50 },
  ];

  const invariant = (analysis) => analysis.marketRows.map((r) => ({
    playerId: r.playerId, capFit: r.capFit, costSource: r.costSource, fitScore: r.fitScore,
    recommendation: r.recommendation, baseAnnual: r.baseAnnual, estimatedCost: r.estimatedCost, sortKeys: r.sortKeys,
  }));

  it('capFit, costSource, fitScore and rankings are byte-identical with and without reservedCap / costOverride (AI guard)', () => {
    const plain = buildFreeAgencyMarketAnalysis({ team, roster, freeAgents, cap: { capRoom: 40 } });
    const display = buildFreeAgencyMarketAnalysis({
      team, roster, freeAgents,
      cap: { capRoom: 40, reservedCap: 18 },
      costOverride: resolveFreeAgentAskCost,
    });
    expect(JSON.stringify(invariant(display))).toBe(JSON.stringify(invariant(plain)));
    expect(display.marketRows.map((r) => r.playerId)).toEqual(plain.marketRows.map((r) => r.playerId));
    const decisionSummary = (sum) => ({
      capRoom: sum.capRoom, capPressure: sum.capPressure, biggestNeed: sum.biggestNeed,
      topFit: sum.topFit?.playerId ?? null, bargainOption: sum.bargainOption?.playerId ?? null, totalFreeAgents: sum.totalFreeAgents,
    });
    expect(JSON.stringify(decisionSummary(display.summary))).toBe(JSON.stringify(decisionSummary(plain.summary)));
    expect(display.topFits.map((r) => r.playerId)).toEqual(plain.topFits.map((r) => r.playerId));
    expect(display.bargainOptions.map((r) => r.playerId)).toEqual(plain.bargainOptions.map((r) => r.playerId));
  });

  it('without the new inputs the copy is unchanged (capRoom - stale contract)', () => {
    const plain = buildFreeAgencyMarketAnalysis({ team, roster, freeAgents, cap: { capRoom: 40 } });
    const f1 = plain.marketRows.find((r) => r.playerId === 'f1');
    expect(f1.costSource).toBe('staleContract');
    expect(f1.projectedCapRoomAfterSigning).toBe(15);
    expect(f1.capImpactLabel).toBe('$15.0M after signing');
  });

  it('subtracts the reservation and uses the current ask, labelled "at ask"', () => {
    const display = buildFreeAgencyMarketAnalysis({
      team, roster, freeAgents,
      cap: { capRoom: 40, reservedCap: 18 },
      costOverride: resolveFreeAgentAskCost,
    });
    const f1 = display.marketRows.find((r) => r.playerId === 'f1');
    expect(f1.projectedCapRoomAfterSigning).toBe(-9); // 40 - 18 - 31
    expect(f1.capImpactLabel).toBe('$-9.0M after signing at ask');
    expect(f1.displayCostSource).toBe('ask');
    const f3 = display.marketRows.find((r) => r.playerId === 'f3');
    expect(f3.capImpactLabel).toBe('cost unknown');
  });

  it('a numeric costOverride applies to every row; non-positive overrides fall back', () => {
    const fixed = buildFreeAgencyMarketAnalysis({ team, roster, freeAgents, cap: { capRoom: 40 }, costOverride: 2 });
    expect(fixed.marketRows.find((r) => r.playerId === 'f2').projectedCapRoomAfterSigning).toBe(38);
    const zero = buildFreeAgencyMarketAnalysis({ team, roster, freeAgents, cap: { capRoom: 40 }, costOverride: () => 0 });
    expect(zero.marketRows.find((r) => r.playerId === 'f2').projectedCapRoomAfterSigning).toBe(36);
  });
});

describe('Free Agency cap context helpers', () => {
  it('reservedCap = worker pending reservation + projected rookie reserve', () => {
    expect(resolveFreeAgencyReservedCap({ capSummary: { reservedPendingCap: 12.25 }, userRookieCapReserve: 9.3 })).toBe(21.6);
    expect(resolveFreeAgencyReservedCap({ capSummary: { reservedPendingCap: 4, userRookieCapReserve: 2 } })).toBe(6);
    expect(resolveFreeAgencyReservedCap(null)).toBe(0);
  });

  it('ask cost reads demandProfile.askAnnual, then _ask', () => {
    expect(resolveFreeAgentAskCost({ demandProfile: { askAnnual: 7 }, _ask: 3 })).toBe(7);
    expect(resolveFreeAgentAskCost({ _ask: 3 })).toBe(3);
    expect(resolveFreeAgentAskCost({})).toBe(null);
  });

  it('"Cap after all pending" uses only the ledger\'s pending rows and matches the worker reservation', () => {
    const ledger = [
      { playerId: 11, playerName: 'A', teamId: 4, status: 'pending', annualCapHit: 8 },
      { playerId: 12, playerName: 'B', teamId: 4, status: 'pending', annualCapHit: 3.5 },
      { playerId: 13, playerName: 'C', teamId: 4, status: 'rejected', annualCapHit: 20 },
    ];
    // The per-player summaries describe the same offers; they must not be counted again.
    const freeAgents = [
      { id: 11, offers: { userOffered: true, userBidAnnual: 8, userBidAnnualCapHit: 8 } },
      { id: 12, offers: { userOffered: true, userBidAnnual: 3.5, userBidAnnualCapHit: 3.5 } },
    ];
    const ctx = buildFreeAgencyPendingCapContext({ team: { id: 4 }, freeAgents, teamId: 4, currentCapRoom: 30, ledger, capSummary: { capRoom: 30 } });
    const reservation = evaluatePendingOfferCapReservation(ctx);
    const workerReserved = computeReservedPendingCap(ledger, 4);
    expect(reservation.pendingAnnualCommitment).toBe(workerReserved);
    expect(reservation.estimatedCapRoomAfterPending).toBe(30 - workerReserved);

    // A proposed bid on a player who already has a pending offer replaces it.
    const proposed = evaluatePendingOfferCapReservation({
      ...ctx,
      proposedOffer: { player: { id: 11 }, replaceExisting: true, offer: { contract: { baseAnnual: 10, yearsTotal: 1, signingBonus: 0 } } },
    });
    expect(proposed.estimatedCapRoomAfterPending).toBe(30 - 3.5 - 10);
  });

  it('without a ledger (older payloads) the per-player summaries are used as before', () => {
    const freeAgents = [{ id: 11, offers: { userOffered: true, userBidAnnual: 8, userBidAnnualCapHit: 8 } }];
    const ctx = buildFreeAgencyPendingCapContext({ team: { id: 4 }, freeAgents, teamId: 4, currentCapRoom: 30 });
    expect(evaluatePendingOfferCapReservation(ctx).pendingAnnualCommitment).toBe(8);
  });
});
