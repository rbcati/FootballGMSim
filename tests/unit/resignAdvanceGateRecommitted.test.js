/**
 * Advance gate vs. actual offseason disposition (follow-up to PR #1809, Codex
 * P2 on offseasonActionCenter.js).
 *
 * Contract expiry keeps franchise-tagged and RFA-tendered players under
 * contract (RECOMMITTED_DECISIONS). The Advance gate must agree: it names
 * exactly the players expiry will release as unresolved, never a player whose
 * tag or tender keeps him.
 */
import { describe, expect, it } from 'vitest';
import { planContractExpiry, RECOMMITTED_DECISIONS } from '../../src/core/contracts/contractExpiry.js';
import {
  buildResignAdvanceGate,
  isUnresolvedExpiringDecision,
  isResolvedExpiringDecision,
} from '../../src/ui/utils/offseasonActionCenter.js';

const player = (id, decision, patch = {}) => ({
  id, name: `P-${id}`, pos: 'WR', ovr: 70, teamId: 0, status: 'active',
  contract: { years: 1, yearsTotal: 1, baseAnnual: 3 },
  ...(decision ? { extensionDecision: decision } : {}),
  ...patch,
});

const STATUSES = ['franchise_tagged', 'rfa_tendered', 'tagged', 'extended', 'let_walk', 'deferred', null];

describe('Advance gate treats franchise tags and RFA tenders as resolved', () => {
  it('derives "resolved" from the same RECOMMITTED_DECISIONS set contract expiry uses', () => {
    for (const decision of RECOMMITTED_DECISIONS) expect(isResolvedExpiringDecision(decision)).toBe(true);
    expect(isResolvedExpiringDecision('let_walk')).toBe(true);
    for (const decision of ['deferred', 'pending', null, undefined]) expect(isResolvedExpiringDecision(decision)).toBe(false);
    expect(isUnresolvedExpiringDecision(player(1, 'franchise_tagged'))).toBe(false);
    expect(isUnresolvedExpiringDecision(player(2, 'rfa_tendered'))).toBe(false);
  });

  for (const key of [true, false]) {
    it(`does not name franchise-tagged or RFA-tendered ${key ? 'key' : 'non-key'} players as leaving`, () => {
      const patch = key ? { pos: 'QB', ovr: 85 } : { pos: 'WR', ovr: 60 };
      const roster = STATUSES.map((decision, i) => player(`${decision ?? 'pending'}-${i}`, decision, patch));
      const gate = buildResignAdvanceGate({ userTeamId: 0, teams: [{ id: 0, roster }] });
      const named = [...gate.key, ...gate.other].map((p) => p.extensionDecision ?? null);
      expect(named.sort()).toEqual(['deferred', null].sort());
      expect(gate.total).toBe(2);
      const names = [...gate.keyNames, ...gate.otherNames].join(' | ');
      expect(names).not.toContain('franchise_tagged');
      expect(names).not.toContain('rfa_tendered');
      expect((key ? gate.key : gate.other).length).toBe(2);
    });
  }

  it('names exactly the players contract expiry releases as unresolved', () => {
    const roster = STATUSES.map((decision, i) => player(`id-${i}`, decision));
    const gate = buildResignAdvanceGate({ userTeamId: 0, teams: [{ id: 0, roster }] });
    const plan = planContractExpiry(roster);
    const releasedWithoutLetWalk = plan.releases.filter((r) => r.reason !== 'let_walk').map((r) => r.playerId).sort();
    expect([...gate.key, ...gate.other].map((p) => p.id).sort()).toEqual(releasedWithoutLetWalk);
    // Tags and tenders are kept by expiry, so the gate must never list them.
    const kept = new Set(plan.retained.map(String));
    for (const p of roster.filter((r) => ['franchise_tagged', 'rfa_tendered'].includes(r.extensionDecision))) {
      expect(kept.has(String(p.id))).toBe(true);
    }
  });
});
