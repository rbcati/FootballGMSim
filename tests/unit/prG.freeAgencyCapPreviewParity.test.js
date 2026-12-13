/**
 * PR G — one Free Agency cap preview for the FA card and the offer form.
 *
 *   computeFaCapPreview = capRoom
 *                       - the user team's OWN pending holds, excluding this
 *                         player's existing bid (replaced, never double-counted)
 *                       - display-only rookie reserve
 *                       - proposed cap hit (ask on the card, edited offer in the form)
 *
 * Offer legality (validateOfferAgainstReservedCap) and the market analysis'
 * capFit / costSource / fitScore stay untouched.
 */
import { describe, expect, it } from 'vitest';
import {
  computeFaCapPreview,
  contractAnnualCapHit,
  resolveFreeAgencyRookieReserve,
  resolveFreeAgentAskCapHit,
  resolveFreeAgentAskCost,
  resolveFreeAgentAskTerms,
  buildFreeAgencyPendingCapContext,
} from '../../src/ui/utils/freeAgencyCapContext.js';
import { buildFreeAgencyMarketAnalysis } from '../../src/core/freeAgency/freeAgencyMarketAnalysis.js';
import { validateOfferAgainstReservedCap } from '../../src/core/freeAgency/pendingOffers.js';

const USER = 4;
const ledger = [
  { playerId: 11, teamId: USER, status: 'pending', annualCapHit: 8 },
  { playerId: 12, teamId: USER, status: 'pending', annualCapHit: 3.5 },
  { playerId: 13, teamId: USER, status: 'rejected', annualCapHit: 20 },
  // Other teams' bids — on the same player (11) and on another player.
  { playerId: 11, teamId: 9, status: 'pending', annualCapHit: 40 },
  { playerId: 14, teamId: 9, status: 'pending', annualCapHit: 12 },
];

describe('computeFaCapPreview', () => {
  it('subtracts only the user team\'s own pending holds, the rookie reserve and the proposed hit', () => {
    // 100 - (8 + 3.5) - 9.3 - 10
    expect(computeFaCapPreview({ capRoom: 100, ledger, teamId: USER, rookieReserve: 9.3, playerId: 99, proposedCapHit: 10 })).toBe(69.2);
  });

  it('another team\'s bid (same player or another player) never reduces the preview', () => {
    const own = ledger.filter((r) => r.teamId === USER);
    const withOthers = computeFaCapPreview({ capRoom: 100, ledger, teamId: USER, rookieReserve: 0, playerId: 99, proposedCapHit: 5 });
    const ownOnly = computeFaCapPreview({ capRoom: 100, ledger: own, teamId: USER, rookieReserve: 0, playerId: 99, proposedCapHit: 5 });
    expect(withOthers).toBe(ownOnly);
    expect(withOthers).toBe(83.5);
  });

  it('excludes the player\'s own existing pending bid (replaced by the proposed hit, not counted twice)', () => {
    // Player 11 already holds 8: only player 12's 3.5 stays reserved.
    expect(computeFaCapPreview({ capRoom: 100, ledger, teamId: USER, rookieReserve: 0, playerId: 11, proposedCapHit: 8 })).toBe(88.5);
    // String / number ids match.
    expect(computeFaCapPreview({ capRoom: 100, ledger, teamId: String(USER), rookieReserve: 0, playerId: '11', proposedCapHit: 8 })).toBe(88.5);
  });

  it('deducts the display-only rookie reserve; unknown cap room is null', () => {
    expect(computeFaCapPreview({ capRoom: 50, ledger: [], teamId: USER, rookieReserve: 7.4, proposedCapHit: 0 })).toBe(42.6);
    expect(computeFaCapPreview({ capRoom: null, ledger, teamId: USER })).toBeNull();
  });

  it('card (ask cap hit) equals the offer form (offer equal to the ask)', () => {
    const player = { id: 11, demandProfile: { askAnnual: 26.1, askYears: 4, askBonus: 16.7 } };
    const askCapHit = resolveFreeAgentAskCapHit(player);
    const offerCapHit = contractAnnualCapHit({ baseAnnual: 26.1, yearsTotal: 4, signingBonus: 16.7 });
    expect(askCapHit).toBe(offerCapHit);
    const common = { capRoom: 120, ledger, teamId: USER, rookieReserve: 9.3, playerId: 11 };
    expect(computeFaCapPreview({ ...common, proposedCapHit: askCapHit }))
      .toBe(computeFaCapPreview({ ...common, proposedCapHit: offerCapHit }));
  });

  it('the pending cap context carries the rookie reserve for the offer form', () => {
    const ctx = buildFreeAgencyPendingCapContext({ teamId: USER, currentCapRoom: 30, ledger, rookieReserve: 9.3 });
    expect(ctx.rookieReserve).toBe(9.3);
    expect(resolveFreeAgencyRookieReserve({ userRookieCapReserve: 9.3 })).toBe(9.3);
    expect(resolveFreeAgencyRookieReserve({ capSummary: { userRookieCapReserve: 2 } })).toBe(2);
    expect(resolveFreeAgencyRookieReserve(null)).toBe(0);
  });
});

describe('ask terms from the FA payload', () => {
  it('reads finite askAnnual / askYears / askBonus; anything else is null (caller keeps its fallback)', () => {
    expect(resolveFreeAgentAskTerms({ demandProfile: { askAnnual: 12, askYears: 3, askBonus: 4.2 } }))
      .toEqual({ askAnnual: 12, askYears: 3, askBonus: 4.2 });
    expect(resolveFreeAgentAskTerms({})).toEqual({ askAnnual: null, askYears: null, askBonus: null });
    expect(resolveFreeAgentAskTerms({ demandProfile: { askAnnual: 'n/a', askYears: NaN, askBonus: null } }))
      .toEqual({ askAnnual: null, askYears: null, askBonus: null });
    expect(resolveFreeAgentAskCapHit({ demandProfile: { askAnnual: Infinity } })).toBeNull();
  });
});

describe('PR E contracts are unchanged', () => {
  it('validateOfferAgainstReservedCap still ignores the rookie reserve and other teams', () => {
    const res = validateOfferAgainstReservedCap({ capRoom: 30, annualCapHit: 10, pendingOffers: ledger, teamId: USER, playerId: 11 });
    // Reserved = player 12's 3.5 only (11 is the replacement, 13 rejected, team 9 ignored).
    expect(res).toEqual({ ok: true, reserved: 3.5, effectiveCapRoom: 26.5, roomAfter: 16.5, message: null });
    const over = validateOfferAgainstReservedCap({ capRoom: 30, annualCapHit: 28, pendingOffers: ledger, teamId: USER, playerId: 99 });
    expect(over.ok).toBe(false);
    expect(over.reserved).toBe(11.5);
  });

  it('capFit, costSource, fitScore and rankings are byte-identical with the capPreview resolver', () => {
    const team = { id: USER, capRoom: 40 };
    const roster = [{ id: 'r1', pos: 'QB', ovr: 70, age: 29 }, { id: 'r2', pos: 'WR', ovr: 66, age: 27 }];
    const freeAgents = [
      { id: 'f1', pos: 'QB', ovr: 82, age: 28, potential: 84, schemeFit: 70, contract: { baseAnnual: 25 }, demandProfile: { askAnnual: 31, askYears: 3, askBonus: 9 } },
      { id: 'f2', pos: 'WR', ovr: 75, age: 24, potential: 82, schemeFit: 55, contract: { baseAnnual: 4 }, demandProfile: { askAnnual: 6.5, askYears: 4, askBonus: 2 } },
      { id: 'f3', pos: 'K', ovr: 70, age: 33, potential: 70, schemeFit: 50 },
    ];
    const invariant = (a) => a.marketRows.map((r) => ({
      playerId: r.playerId, capFit: r.capFit, costSource: r.costSource, fitScore: r.fitScore,
      recommendation: r.recommendation, baseAnnual: r.baseAnnual, estimatedCost: r.estimatedCost, sortKeys: r.sortKeys,
    }));
    const plain = buildFreeAgencyMarketAnalysis({ team, roster, freeAgents, cap: { capRoom: 40 } });
    const capPreview = (p) => computeFaCapPreview({
      capRoom: 40, ledger, teamId: USER, rookieReserve: 9.3, playerId: p.id, proposedCapHit: resolveFreeAgentAskCapHit(p),
    });
    const display = buildFreeAgencyMarketAnalysis({
      team, roster, freeAgents, cap: { capRoom: 40, reservedCap: 21 }, costOverride: resolveFreeAgentAskCost, capPreview,
    });
    expect(JSON.stringify(invariant(display))).toBe(JSON.stringify(invariant(plain)));
    expect(display.topFits.map((r) => r.playerId)).toEqual(plain.topFits.map((r) => r.playerId));
    expect(display.bargainOptions.map((r) => r.playerId)).toEqual(plain.bargainOptions.map((r) => r.playerId));

    // The card copy is the shared preview: 40 - 11.5 - 9.3 - (31 + 9/3) = -14.8
    const f1 = display.marketRows.find((r) => r.playerId === 'f1');
    expect(f1.projectedCapRoomAfterSigning).toBe(-14.8);
    expect(f1.capImpactLabel).toBe('$-14.8M after signing at ask');
    // No ask -> no cost -> unchanged "cost unknown".
    expect(display.marketRows.find((r) => r.playerId === 'f3').capImpactLabel).toBe('cost unknown');
  });
});
