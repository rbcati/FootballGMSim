/**
 * Fast, focused regressions for the dynasty defects D1, D4/D14 and D9.
 * The full three-season worker run lives in
 * tests/durability/dynastyThreeSeasonIdentity.worker.test.js.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { serializePayloadForPost, decodeWorkerPayload, JSON_SERIALIZATION_THRESHOLD } from '../../src/worker/serialization.js';
import { isFreeAgentPoolMember } from '../../src/core/freeAgency/membership.js';
import {
  derivePlayerContractFinancials,
  contractYearsRemaining,
} from '../../src/ui/utils/contractFormatting.js';
import { normalizeContractDetails } from '../../src/core/contracts/realisticContracts.js';
import {
  buildDepartureLedger,
  captureRosterIdentity,
  formatDispositionNotice,
} from '../../src/core/roster/rosterDispositions.js';

describe('D1 — large worker replies reach the UI decoded', () => {
  it('a >2 MB GET_FREE_AGENTS reply is JSON-wrapped and decodes back to the pool', () => {
    const freeAgents = Array.from({ length: 900 }, (_, i) => ({
      id: `fa${i}`, name: `Free Agent ${i}`, pos: 'WR', status: 'free_agent', teamId: null,
      blurb: 'x'.repeat(1400),
    }));
    const payload = { phase: 'free_agency', freeAgents };
    const { data, isJson } = serializePayloadForPost(payload);
    expect(isJson).toBe(true);
    expect(JSON.stringify(payload).length * 2).toBeGreaterThan(JSON_SERIALIZATION_THRESHOLD);
    const wire = { _jsonPayload: data };
    // Reading the wrapper directly is exactly the "Pool 0 / Phase: loading" bug.
    expect(wire.freeAgents).toBeUndefined();
    const decoded = decodeWorkerPayload(wire);
    expect(decoded.phase).toBe('free_agency');
    expect(decoded.freeAgents).toHaveLength(900);
  });

  it('small replies and non-wrappers pass through unchanged', () => {
    const small = { phase: 'free_agency', freeAgents: [{ id: 1 }] };
    expect(decodeWorkerPayload(small)).toBe(small);
    expect(decodeWorkerPayload(null)).toBe(null);
    const broken = { _jsonPayload: '{not json' };
    expect(decodeWorkerPayload(broken)).toBe(broken);
  });

  it('the UI worker hook decodes every reply before reading it', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/ui/hooks/useWorker.js'), 'utf8');
    const start = src.indexOf('worker.onmessage = (event) => {');
    expect(start).toBeGreaterThan(-1);
    const head = src.slice(start, start + 400);
    expect(head).toContain('decodeWorkerPayload(rawPayload)');
  });

  it('the FA pool excludes retirees and prospects hydrated back with teamId null', () => {
    expect(isFreeAgentPoolMember({ teamId: null, status: 'free_agent' })).toBe(true);
    expect(isFreeAgentPoolMember({ teamId: 'FA', status: 'free_agent' })).toBe(true);
    expect(isFreeAgentPoolMember({ teamId: 0, status: 'active' })).toBe(false);
    expect(isFreeAgentPoolMember({ teamId: null, status: 'retired' })).toBe(false);
    expect(isFreeAgentPoolMember({ teamId: null, status: 'free_agent', retired: true })).toBe(false);
    expect(isFreeAgentPoolMember({ teamId: null, status: 'draft_eligible' })).toBe(false);
  });
});

describe('D4/D14 — remaining contract years shown everywhere are contract.years', () => {
  const deal = (years, yearsTotal, extra = {}) => ({ contract: { years, yearsRemaining: years, yearsTotal, baseAnnual: 1.8, signingBonus: 0.6, ...extra } });

  it('a 3-year deal reads 3 → 2 → 1, never its original length', () => {
    expect([3, 2, 1].map((y) => derivePlayerContractFinancials(deal(y, 3)).yearsRemaining)).toEqual([3, 2, 1]);
  });

  it('a 4-year rookie deal reads 4 → 3 → 2 → 1', () => {
    expect([4, 3, 2, 1].map((y) => derivePlayerContractFinancials(deal(y, 4)).yearsRemaining)).toEqual([4, 3, 2, 1]);
  });

  it('a traded player with 1 year left on a 3-year deal shows 1 year (not 3)', () => {
    const traded = deal(1, 3);
    expect(derivePlayerContractFinancials(traded).yearsRemaining).toBe(1);
    expect(contractYearsRemaining(traded)).toBe(1);
    // Bonus proration still uses the full deal length.
    expect(derivePlayerContractFinancials(traded).yearsTotal).toBe(3);
    expect(derivePlayerContractFinancials(traded).capHit).toBeCloseTo(1.8 + 0.6 / 3, 5);
  });

  it('contract.years wins over a stale legacy mirror or yearsRemaining copy', () => {
    expect(contractYearsRemaining({ years: 4, contract: { years: 2, yearsTotal: 4 } })).toBe(2);
    expect(normalizeContractDetails({ years: 1, yearsRemaining: 2, yearsTotal: 3, baseAnnual: 1 }).yearsRemaining).toBe(1);
  });

  it('legacy players without a contract object fall back to their own remaining years', () => {
    expect(contractYearsRemaining({ years: 2, yearsTotal: 5 })).toBe(2);
    expect(contractYearsRemaining({ contractYearsLeft: 1 })).toBe(1);
  });
});

describe('D9 — every roster departure gets exactly one disposition', () => {
  const roster = [
    { id: 'a1', name: 'Anthony Rogers', pos: 'TE', age: 23, ovr: 99, contract: { years: 2, yearsTotal: 3, baseAnnual: 9.6 } },
    { id: 'b2', name: 'Expiring Guy', pos: 'WR', age: 29, ovr: 70, contract: { years: 1, yearsTotal: 2, baseAnnual: 2 } },
    { id: 'c3', name: 'Stayer', pos: 'QB', age: 27, ovr: 80, contract: { years: 3, yearsTotal: 4, baseAnnual: 20 } },
    { id: 'd4', name: 'Ghost', pos: 'LB', age: 26, ovr: 66, contract: { years: 2, yearsTotal: 2, baseAnnual: 1 } },
    { id: 5, name: 'Numeric Id', pos: 'CB', age: 25, ovr: 68, contract: { years: 1, yearsTotal: 1, baseAnnual: 1 } },
  ];

  it('classifies retirements, expirations, and flags unexplained departures by id', () => {
    const before = captureRosterIdentity(roster);
    const live = new Map([
      ['b2', { id: 'b2', status: 'free_agent', teamId: null }],
      ['c3', { id: 'c3', status: 'active', teamId: 0 }],
      ['d4', { id: 'd4', status: 'free_agent', teamId: null }],
      ['5', { id: 5, status: 'free_agent', teamId: null }],
    ]);
    const ledger = buildDepartureLedger({
      before,
      afterRosterIds: ['c3'],
      getPlayer: (id) => live.get(String(id)) ?? null, // 'a1' evicted after retiring
      retirements: [{ id: 'a1', reason: 'sudden_injury' }],
      expirations: [{ playerId: 'b2' }, { playerId: '5' }],
      transactions: [],
      teamId: 0,
    });
    const by = Object.fromEntries(ledger.rows.map((r) => [String(r.playerId), r.disposition]));
    expect(by).toEqual({ a1: 'retired', b2: 'expired_to_fa', 5: 'expired_to_fa', d4: 'unaccounted' });
    expect(ledger.departures).toBe(4);
    expect(ledger.unaccounted.map((r) => r.name)).toEqual(['Ghost']);
    const rogers = ledger.rows.find((r) => r.playerId === 'a1');
    expect(rogers).toMatchObject({ name: 'Anthony Rogers', pos: 'TE', yearsRemaining: 2, currentStatus: 'retired' });
  });

  it('released and traded departures come from their transactions', () => {
    const before = captureRosterIdentity(roster.slice(0, 2));
    const ledger = buildDepartureLedger({
      before,
      afterRosterIds: [],
      getPlayer: (id) => (String(id) === 'b2' ? { id: 'b2', status: 'active', teamId: 7 } : { id, status: 'free_agent', teamId: null }),
      transactions: [{ type: 'RELEASE', details: { playerId: 'a1' } }, { type: 'TRADE', details: { playerId: 'b2' } }],
      teamId: 0,
    });
    expect(Object.fromEntries(ledger.rows.map((r) => [r.playerId, r.disposition]))).toEqual({ a1: 'released', b2: 'traded' });
  });

  it('the notice reports the full roster delta and names multi-year retirees', () => {
    const before = captureRosterIdentity(roster);
    const ledger = buildDepartureLedger({
      before,
      afterRosterIds: ['c3', 'd4'],
      getPlayer: () => null,
      retirements: [{ id: 'a1' }],
      expirations: [{ playerId: 'b2' }, { playerId: 5 }],
      teamId: 0,
    });
    const text = formatDispositionNotice(ledger);
    expect(text).toContain('Roster 5 → 2 (3 departures)');
    expect(text).toContain('2 expiring contracts ran out and entered free agency');
    expect(text).toContain('1 player retired: Anthony Rogers (TE, 2 yrs left)');
    expect(formatDispositionNotice({ departures: 0, rows: [] })).toBeNull();
  });
});
