/**
 * PR G — the offer evaluator, the pending-offer ledger and the stance copy are
 * measured against the ask the user is shown (annual, term, bonus). An offer
 * at or above that ask is never weak / far_apart / "materially below target";
 * a term or signing-bonus gap is named as such, never as low annual value.
 * Also: getAIFaTargets no longer skips an AI-controlled team with id 0.
 */
import { describe, expect, it } from 'vitest';
import {
  buildOfferFeedback,
  compareOfferToAsk,
  createPendingOffer,
  reconcilePendingOffers,
  compareLedgerOfferToDisplayedAsk,
  PENDING_OFFER_STATUS,
} from '../../src/core/freeAgency/pendingOffers.js';
import { evaluateContractOffer, summarizeNegotiationStance } from '../../src/core/contracts/negotiation.js';
import { getAIFaTargets } from '../../src/core/freeAgency/aiFaEngine.js';
import { resolveDisplayedAskAnnual, resolveDisplayedAskYears, resolveOfferFormDefaults } from '../../src/ui/components/FreeAgency.jsx';

// The displayed ask (the ledger snapshot carries exactly these fields).
const ASK = { baseAnnual: 26.1, yearsTotal: 4, signingBonus: 16.7 };
const at = (mult, extra = {}) => ({
  baseAnnual: Math.round(ASK.baseAnnual * mult * 10) / 10,
  yearsTotal: ASK.yearsTotal,
  signingBonus: ASK.signingBonus,
  ...extra,
});
const BANNED = /Low annual value|well below the player|materially below target/;

// A context that alone would push the old evaluator to far_apart (normalized < 64).
const COLD_CONTEXT = { contenderScore: 10, roleOpportunityScore: 10, relationshipScore: 10, developmentScore: 10, schemeFitScore: 10, franchiseDirectionScore: 10 };
const PROFILE = { moneyPriority: 0.5, securityPriority: 0.5, contenderPriority: 0.5, rolePriority: 0.5, loyalty: 0.3, schemeFitPreference: 0.5 };
const evalAt = (contract, { askParity = true } = {}) => evaluateContractOffer(
  { id: 1, age: 27 },
  COLD_CONTEXT,
  { contract },
  {
    profile: PROFILE,
    askTotalValue: ASK.baseAnnual * ASK.yearsTotal + ASK.signingBonus,
    askAnnual: ASK.baseAnnual,
    askYears: ASK.yearsTotal,
    askBonus: ASK.signingBonus,
    askParity,
  },
);

describe('offer at or above the displayed ask (matching term and bonus)', () => {
  for (const mult of [1.0, 1.07, 1.1]) {
    it(`${mult.toFixed(2)}x ask is never weak, far_apart or "materially below target"`, () => {
      const contract = at(mult);
      const fb = buildOfferFeedback({ contract, demand: ASK, playerAge: 27 });
      expect(fb.verdict).not.toBe('weak');
      expect(fb.verdict).toBe('strong');
      expect(fb.feedback.join(' ')).not.toMatch(BANNED);
      expect(compareOfferToAsk(contract, ASK).isWeak).toBe(false);

      const stance = evalAt(contract);
      expect(stance.negotiationStance).not.toBe('far_apart');
      expect(summarizeNegotiationStance(stance)).not.toMatch(BANNED);
      expect(stance.explanationSummary).not.toMatch(BANNED);
    });
  }

  it('the ledger never rejects it as "well below the player\'s market"', () => {
    for (const mult of [1.0, 1.07, 1.1]) {
      const row = { ...createPendingOffer({ playerId: 7, teamId: 1, contract: at(mult), demandSnapshot: ASK, day: 1 }), daysPending: 4 };
      const { list, rejected } = reconcilePendingOffers({
        pendingOffers: [row],
        resolvePlayer: () => ({ id: 7, teamId: null, status: 'free_agent', offers: [{ teamId: 1 }] }),
        day: 3,
      });
      expect(rejected).toHaveLength(0);
      expect(list[0].status).toBe(PENDING_OFFER_STATUS.PENDING);
    }
  });

  it('without the FA opt-in the evaluator is unchanged (re-signing / AI callers)', () => {
    expect(evalAt(at(1.1), { askParity: false }).negotiationStance).toBe('far_apart');
  });
});

describe('annual meets the ask but term or bonus falls short', () => {
  it('a short term is named as a term shortfall, never low annual value', () => {
    // $28.7M x 3y vs $26.1M x 4y + $16.7M: total ratio ~0.71 (was "weak").
    const contract = { baseAnnual: 28.7, yearsTotal: 3, signingBonus: 0 };
    const fb = buildOfferFeedback({ contract, demand: ASK, playerAge: 27 });
    expect(fb.verdict).not.toBe('weak');
    expect(fb.shortfall).toBe('term');
    expect(fb.feedback[0]).toMatch(/^Term shortfall/);
    expect(fb.feedback[0]).toContain('4 years');
    expect(fb.feedback.join(' ')).not.toMatch(BANNED);

    const stance = evalAt(contract);
    expect(stance.negotiationStance).toBe('term_shortfall');
    expect(summarizeNegotiationStance(stance)).toMatch(/term/);

    // If it is rejected, the copy names the term.
    const row = { ...createPendingOffer({ playerId: 7, teamId: 1, contract, demandSnapshot: ASK, day: 1 }), daysPending: 2 };
    const { rejected } = reconcilePendingOffers({
      pendingOffers: [row],
      resolvePlayer: () => ({ id: 7, teamId: null, status: 'free_agent', offers: [{ teamId: 1 }] }),
      day: 3,
    });
    expect(rejected).toHaveLength(1);
    expect(rejected[0].feedback[0]).toMatch(/term/);
    expect(rejected[0].feedback[0]).not.toMatch(BANNED);
  });

  it('a missing signing bonus is named as a bonus shortfall', () => {
    const contract = { baseAnnual: 26.1, yearsTotal: 4, signingBonus: 0 };
    const fb = buildOfferFeedback({ contract, demand: ASK, playerAge: 27 });
    expect(fb.verdict).not.toBe('weak');
    expect(fb.shortfall).toBe('bonus');
    expect(fb.feedback[0]).toMatch(/^Signing bonus shortfall/);
    expect(fb.feedback.join(' ')).not.toMatch(BANNED);
    // No duplicate generic "Light guarantees" line.
    expect(fb.feedback.some((l) => l.startsWith('Light guarantees'))).toBe(false);
    expect(evalAt(contract).negotiationStance).toBe('bonus_shortfall');
  });

  it('a genuinely low annual offer still reads as low annual value', () => {
    const contract = { baseAnnual: 12, yearsTotal: 4, signingBonus: 0 };
    const fb = buildOfferFeedback({ contract, demand: ASK, playerAge: 27 });
    expect(fb.verdict).toBe('weak');
    expect(fb.shortfall).toBe('annual');
    expect(fb.feedback[0]).toMatch(/Low annual value/);
  });

  it('compareLedgerOfferToDisplayedAsk reads the submit-time snapshot of the user\'s pending row', () => {
    const row = createPendingOffer({ playerId: 7, teamId: 1, contract: at(1.07), demandSnapshot: ASK, day: 1 });
    expect(compareLedgerOfferToDisplayedAsk([row], 7, 1)?.meetsDisplayedAsk).toBe(true);
    expect(compareLedgerOfferToDisplayedAsk([row], 7, 2)).toBeNull();
  });
});

describe('FA card / offer form ask fallback', () => {
  it('uses the worker ask when finite and keeps the legacy fallback otherwise (never blank)', () => {
    const p = { ovr: 85, pos: 'QB', age: 27, demandProfile: { askAnnual: 26.1, askYears: 4, askBonus: 16.7 } };
    expect(resolveDisplayedAskAnnual(p)).toBe(26.1);
    expect(resolveDisplayedAskYears(p)).toBe(4);
    expect(resolveOfferFormDefaults(p)).toEqual({ annual: 26.1, years: 4, bonus: 16.7 });

    for (const legacy of [{ ovr: 85, pos: 'QB', age: 27 }, { ovr: 85, pos: 'QB', age: 27, demandProfile: { askAnnual: NaN, askYears: 'x' } }]) {
      const annual = resolveDisplayedAskAnnual(legacy);
      expect(Number.isFinite(annual) && annual > 0).toBe(true);
      expect(resolveDisplayedAskYears(legacy)).toBe(3); // legacy age heuristic
      const d = resolveOfferFormDefaults(legacy);
      expect(d.annual).toBe(annual);
      expect(d.years).toBe(3);
      expect(d.bonus).toBe(0);
    }
  });
});

describe('getAIFaTargets: team id 0', () => {
  const team0 = { id: 0, wins: 9, losses: 7, ties: 0, capRoom: 40 };
  const team5 = { id: 5, wins: 9, losses: 7, ties: 0, capRoom: 40 };
  const players = [{ id: 101, pos: 'WR', ovr: 80, age: 26, teamId: null, status: 'free_agent' }];

  it('includes an AI-controlled team 0 when the user is another team', () => {
    const result = getAIFaTargets([team0, team5], players, { userTeamId: 5 }, 2026, 1);
    expect(result.has(0)).toBe(true);
    expect(result.has(5)).toBe(false);
  });

  it('still skips team 0 when it is the user team', () => {
    const result = getAIFaTargets([team0, team5], players, { userTeamId: 0 }, 2026, 1);
    expect(result.has(0)).toBe(false);
    expect(result.has(5)).toBe(true);
  });
});
