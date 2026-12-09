/** @vitest-environment jsdom */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import FinancialsView from '../FinancialsView.jsx';
import {
  financialsCurrentCapHit,
  projectCommittedCapByYear,
  usesScheduledCapPath,
} from '../../utils/capProjection.js';
import { generateSlottedRookieContract } from '../../../core/contracts/rookieWageScale.js';
import { calculateContractCapHit, calculateTeamPayroll } from '../../../core/contracts/realisticContracts.js';

// ── Verbatim copies of the pre-fix FinancialsView math (the veteran baseline) ──
function legacyCapHitOf(player) {
  const c = player.contract;
  if (!c) return 0;
  return (c.baseAnnual ?? 0) + (c.signingBonus ?? 0) / (c.yearsTotal || 1);
}
function legacyEnrich(players) {
  return players.map((p) => ({
    ...p,
    capHit: legacyCapHitOf(p),
    yearsRemaining: p.contract?.years ?? p.years ?? 0,
    baseAnnual: p.contract?.baseAnnual ?? p.baseAnnual ?? 0,
    signingBonus: p.contract?.signingBonus ?? 0,
    yearsTotal: p.contract?.yearsTotal ?? 1,
  }));
}
function legacyCapByYear(enriched) {
  const years = [1, 2, 3, 4];
  return years.map((yr) => {
    const committed = enriched.reduce((sum, p) => {
      const rem = Number(p.yearsRemaining ?? 0);
      if (rem < yr) return sum;
      const bonusYears = Math.max(Number(p.yearsTotal ?? 1), 1);
      return sum + Number(p.baseAnnual ?? 0) + (Number(p.signingBonus ?? 0) / bonusYears);
    }, 0);
    return { yearOffset: yr, committed };
  });
}
/** FinancialsView's enrichment, with the fixed current-year cap hit. */
function enrich(players) {
  return legacyEnrich(players).map((row) => ({ ...row, capHit: financialsCurrentCapHit(row) }));
}

function fmt(val) {
  const sign = val < 0 ? '-' : '';
  return `${sign}$${Math.abs(val).toFixed(2)}M`;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A rookie `elapsed` contract years in: years ticked down, baseAnnual = current entry. */
function advanceRookie(contract, elapsed) {
  const years = contract.yearsTotal - elapsed;
  return { ...contract, years, yearsRemaining: years, baseAnnual: contract.nonProratedSalaryByYear[elapsed] };
}

const PICK1_HITS = [10.412836, 13.016045, 15.619254, 18.222463];
const PICK17_HITS = [3.990706, 4.988382, 5.986058, 6.983734];

function rookiePlayer(id, overallPick, name) {
  return { id, name, pos: 'QB', ovr: 70, potential: 80, age: 22, contract: generateSlottedRookieContract(overallPick) };
}

function veteranPlayer(id, contract, name = `Vet ${id}`) {
  return { id, name, pos: 'WR', ovr: 75, potential: 75, age: 28, contract };
}

describe('Financials cap projection: scheduled rookies', () => {
  it('pick #1 projects the exact whole-dollar schedule, then $0 after expiry', () => {
    const contract = generateSlottedRookieContract(1);
    expect(contract.nonProratedSalaryByYear).toEqual([0.885, 3.488209, 6.091418, 8.694627]);
    expect(contract.signingBonus).toBe(38.111344);
    const [row] = enrich([{ id: 1, contract }]);
    const byYear = projectCommittedCapByYear([row], 5).map((slot) => slot.committed);
    expect(byYear).toEqual([...PICK1_HITS, 0]);
    // $10,412,836 / $13,016,045 / $15,619,254 / $18,222,463 in whole dollars
    expect(byYear.slice(0, 4).map((v) => Math.round(v * 1e6))).toEqual([10412836, 13016045, 15619254, 18222463]);
  });

  it('pick #17 projects its actual scheduled contract values', () => {
    const contract = generateSlottedRookieContract(17);
    const proration = contract.signingBonus / contract.bonusProrationYears;
    const fromSchedule = contract.nonProratedSalaryByYear.map((salary) => Math.round((salary + proration) * 1e6) / 1e6);
    expect(fromSchedule).toEqual(PICK17_HITS);
    const byYear = projectCommittedCapByYear(enrich([{ id: 17, contract }]), 5).map((slot) => slot.committed);
    expect(byYear).toEqual([...PICK17_HITS, 0]);
  });

  it('each projected year uses its own contract-year offset, from any point in the deal', () => {
    const fresh = generateSlottedRookieContract(1);
    for (let elapsed = 0; elapsed < 4; elapsed += 1) {
      const contract = advanceRookie(fresh, elapsed);
      const byYear = projectCommittedCapByYear(enrich([{ id: 1, contract }]), 4).map((slot) => slot.committed);
      const expected = [0, 1, 2, 3].map((offset) => (elapsed + offset < 4 ? PICK1_HITS[elapsed + offset] : 0));
      expect(byYear).toEqual(expected);
      for (let offset = 0; offset < 4; offset += 1) {
        expect(byYear[offset]).toBe(calculateContractCapHit(contract, { yearOffset: offset }) ?? 0);
      }
    }
  });

  it('never repeats Year 1 for an expired or invalid scheduled year', () => {
    const broken = { ...generateSlottedRookieContract(1), nonProratedSalaryByYear: [0.885, 3.488209] };
    expect(usesScheduledCapPath(broken)).toBe(true);
    const byYear = projectCommittedCapByYear(enrich([{ id: 1, contract: broken }]), 4).map((slot) => slot.committed);
    expect(byYear.slice(1)).toEqual([0, 0, 0]);
  });

  it('current-year display value equals the engine cap hit and the payroll contribution', () => {
    for (const pick of [1, 17, 100, 257]) {
      for (let elapsed = 0; elapsed < 4; elapsed += 1) {
        const contract = advanceRookie(generateSlottedRookieContract(pick), elapsed);
        const hit = financialsCurrentCapHit({ contract });
        expect(hit).toBe(calculateContractCapHit(contract));
        expect(hit).toBe(calculateTeamPayroll({ roster: [{ contract }] }).playerPayroll);
      }
    }
    expect(financialsCurrentCapHit({ contract: generateSlottedRookieContract(1) })).toBe(10.412836);
  });
});

describe('Financials cap projection: veterans and legacy contracts are unchanged', () => {
  function randomVeteranContract(rand) {
    const yearsTotal = 1 + Math.floor(rand() * 6);
    const years = 1 + Math.floor(rand() * yearsTotal);
    return {
      years,
      yearsRemaining: years,
      yearsTotal,
      baseAnnual: Math.round(rand() * 4000) / 100 + rand() * 1e-3,
      signingBonus: rand() < 0.4 ? 0 : Math.round(rand() * 3000) / 100 + rand() * 1e-3,
      guaranteedPct: rand(),
    };
  }

  it('veteran rosters match the pre-fix projection and cap hit bit for bit', () => {
    const rand = mulberry32(0xF1A7);
    for (let r = 0; r < 300; r += 1) {
      const players = Array.from({ length: 1 + Math.floor(rand() * 60) }, (_, i) => veteranPlayer(i, randomVeteranContract(rand)));
      const before = legacyEnrich(players);
      const after = enrich(players);
      after.forEach((row, i) => expect(Object.is(row.capHit, before[i].capHit)).toBe(true));
      const legacy = legacyCapByYear(before);
      const fixed = projectCommittedCapByYear(after);
      fixed.forEach((slot, i) => {
        expect(slot.yearOffset).toBe(legacy[i].yearOffset);
        expect(Object.is(slot.committed, legacy[i].committed)).toBe(true);
      });
    }
  });

  it('legacy unscheduled shapes (missing fields, top-level mirrors, null rookie type) are unchanged', () => {
    const players = [
      { id: 1, contract: { baseAnnual: 5.55, signingBonus: 1.1 } },
      { id: 2, contract: { years: 3, baseAnnual: 2.2 } },
      { id: 3, years: 2, contract: { baseAnnual: 1.05, signingBonus: 0.3, yearsTotal: 0 } },
      { id: 4, contract: { years: 4, yearsTotal: 5, baseAnnual: 7.123456, signingBonus: 2.000001, rookieContractType: null } },
      { id: 5, contract: null },
      { id: 6 },
      { id: 7, contract: { years: '2', yearsTotal: '3', baseAnnual: '4.4', signingBonus: '0.9' } },
    ];
    players.forEach((p) => expect(usesScheduledCapPath(p.contract)).toBe(false));
    const before = legacyEnrich(players);
    const after = enrich(players);
    after.forEach((row, i) => expect(Object.is(row.capHit, before[i].capHit)).toBe(true));
    const legacy = legacyCapByYear(before);
    projectCommittedCapByYear(after).forEach((slot, i) => expect(Object.is(slot.committed, legacy[i].committed)).toBe(true));
  });
});

describe('FinancialsView renders scheduled rookies with veterans', () => {
  afterEach(cleanup);

  it('shows each projected year from the rookie schedules plus the unchanged veteran commitments', async () => {
    const veteranA = veteranPlayer(201, { years: 3, yearsRemaining: 3, yearsTotal: 4, baseAnnual: 12.5, signingBonus: 6, guaranteedPct: 0.5 }, 'Vet Three Years');
    const veteranB = veteranPlayer(202, { years: 1, yearsRemaining: 1, yearsTotal: 2, baseAnnual: 4.25, signingBonus: 1, guaranteedPct: 0.2 }, 'Vet One Year');
    const players = [rookiePlayer(1, 1, 'Rookie Pick One'), rookiePlayer(17, 17, 'Rookie Pick Seventeen'), veteranA, veteranB];
    const actions = { getRoster: vi.fn(async () => ({ payload: { team: { id: 1, capTotal: 301.2, capUsed: 120, deadCap: 0 }, players } })) };
    const league = { userTeamId: 1, week: 3, year: 2026, phase: 'regular', teams: [{ id: 1, name: 'Sharks', wins: 1, losses: 1 }] };

    const { findByText, getByText, getAllByText } = render(<FinancialsView league={league} actions={actions} />);
    await waitFor(() => expect(actions.getRoster).toHaveBeenCalledWith(1));
    await findByText('Year +0');

    const vetA = 12.5 + 6 / 4;
    const vetB = 4.25 + 1 / 2;
    const expected = [
      PICK1_HITS[0] + PICK17_HITS[0] + vetA + vetB,
      PICK1_HITS[1] + PICK17_HITS[1] + vetA,
      PICK1_HITS[2] + PICK17_HITS[2] + vetA,
      PICK1_HITS[3] + PICK17_HITS[3],
    ];
    expected.forEach((value, offset) => {
      const card = getByText(`Year +${offset}`).parentElement;
      expect(card.textContent).toContain(fmt(value));
    });
    // The pre-fix screen showed the Year-1 total in every later year.
    const yearOneRepeat = fmt(PICK1_HITS[0] + PICK17_HITS[0] + vetA);
    expect(getByText('Year +2').parentElement.textContent).not.toContain(yearOneRepeat);

    // Current-year cap hits in the player table and top-hit list.
    expect(getAllByText(fmt(PICK1_HITS[0])).length).toBeGreaterThan(0);
    expect(getAllByText(fmt(PICK17_HITS[0])).length).toBeGreaterThan(0);
    expect(getAllByText(fmt(vetA)).length).toBeGreaterThan(0);
  });
});
