/** @vitest-environment jsdom */
/**
 * PR C — every screen shows the draft year (stored pick.season / draftYear
 * + 1) through one helper, and the draft headers use getDraftLeagueYear
 * (meta.year + 1) without a second shift.
 *
 * Fixture: league year 2026. The current draft's picks are stored season 2026
 * and display "2027"; a future pick stored 2027 displays "2028".
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import TradeCenter from '../TradeCenter.jsx';
import TradeFinder from '../TradeFinder.jsx';
import RookieDraft from '../RookieDraft.jsx';
import MockDraft from '../MockDraft.jsx';
import DraftHistory from '../DraftHistory.jsx';
import PlayerProfile from '../PlayerProfile.jsx';
import { TradeUpModal } from '../../draft/TradeUpModal.jsx';
import { buildIncomingOfferPresentation } from '../../utils/tradeOfferPresentation.js';
import { buildOffseasonActionCenter } from '../../utils/offseasonActionCenter.js';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const pick = (id, season, round, extra = {}) => ({ id, season, round, originalOwner: 0, currentOwner: 0, tradable: true, untradableReason: null, ...extra });
const player = (id, name, teamId = 0) => ({ id, name, pos: 'WR', ovr: 75, age: 26, teamId, contract: { baseAnnual: 4, years: 2 } });

describe('trade screens', () => {
  const USER = { id: 0, name: 'Team 0', abbr: 'USR', wins: 4, losses: 4, ties: 0, capRoom: 30, roster: [player(1, 'Mine Guy')], picks: [pick('u-2027-r1', 2027, 1), pick('u-2026-r2', 2026, 2)] };
  const AI = { id: 1, name: 'Team 1', abbr: 'OPP', wins: 4, losses: 4, ties: 0, capRoom: 30, roster: [player(2, 'Their Guy', 1)], picks: [pick('o-2028-r3', 2028, 3, { originalOwner: 1, currentOwner: 1 })] };
  const league = { year: 2026, season: 2026, week: 3, phase: 'regular', userTeamId: 0, teams: [USER, AI], incomingTradeOffers: [], inboundTradeOffers: [], settings: { tradeDeadlineWeek: 9 } };
  const actions = {
    getRoster: vi.fn(async (tid) => { const t = Number(tid) === 0 ? USER : AI; return { payload: { team: t, players: t.roster } }; }),
    submitTrade: vi.fn(async () => ({ payload: { accepted: false } })),
    acceptIncomingTrade: vi.fn(), counterIncomingTrade: vi.fn(), toggleTradeBlock: vi.fn(async () => ({})), save: vi.fn(),
  };

  it('Trade Center pick options show the draft year', async () => {
    const { container, findByText } = render(<TradeCenter league={league} actions={actions} />);
    expect(await findByText('Their Assets · You Receive')).toBeTruthy();
    await waitFor(() => {
      const labels = [...container.querySelectorAll('option')].map((o) => o.textContent);
      expect(labels.some((l) => l.startsWith('2028 Round 1'))).toBe(true);
    });
    const labels = [...container.querySelectorAll('option')].map((o) => o.textContent);
    expect(labels.some((l) => l.startsWith('2027 Round 2'))).toBe(true);
    expect(labels.some((l) => l.startsWith('2029 Round 3'))).toBe(true);
    expect(labels.some((l) => /^2026 Round/.test(l))).toBe(false);
  });

  it('pending offer cards show the draft year', () => {
    const offer = { id: 'o1', offeringTeamId: 1, week: 3, offering: { playerIds: [], pickIds: ['o-2028-r3'] }, receiving: { playerIds: [1], pickIds: ['u-2027-r1'] } };
    const summary = buildIncomingOfferPresentation({ offer, league, userTeamId: 0 });
    expect(summary.receive.picks.map((p) => p.label)).toEqual(['2029 3rd (OPP)']);
    expect(summary.give.picks.map((p) => p.label)).toEqual(['2028 1st (USR)']);
  });

  it('Trade-Up Modal pick buttons show the draft year', () => {
    const html = renderToString(
      <TradeUpModal currentPick={{ overall: 12, teamAbbr: 'OPP', teamId: 1, round: 1, inventoryPickId: 'x' }} league={{ year: 2026, userTeamId: 0, teams: [USER] }} actions={actions} onClose={() => {}} />,
    );
    expect(html).toMatch(/2028(<!-- -->)? R1/);
    expect(html).toMatch(/2027(<!-- -->)? R2/);
    expect(html).not.toMatch(/2026(<!-- -->)? R2/);
  });

  it('Trade Finder outgoing picks show the draft year', () => {
    render(<TradeFinder league={league} workspace={{ partnerTeamId: 1 }} />);
    expect(screen.getByRole('button', { name: '2028 R1 pick' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '2027 R2 pick' })).toBeTruthy();
  });
});

describe('draft headers use getDraftLeagueYear (no double shift)', () => {
  it('Draft Room header names the meta.year + 1 draft', () => {
    const html = renderToString(<RookieDraft league={{ year: 2026, phase: 'draft', userTeamId: 0, teams: [], draftState: { picks: [], currentPickIndex: 0 }, draftProspects: [] }} actions={{}} />);
    expect(html).toContain('2027 NFL Draft');
    expect(html).not.toContain('2028 NFL Draft');
    expect(html).not.toContain('2026 NFL Draft');
  });

  it('Mock Draft header names the meta.year + 1 draft', () => {
    const html = renderToString(<MockDraft league={{ year: 2026, week: 1, teams: [], players: [] }} />);
    expect(html).toMatch(/2027(<!-- -->)? Draft · Uses live class/);
    expect(html).not.toMatch(/2028(<!-- -->)? Draft/);
  });
});

describe('Draft History', () => {
  it('class selector shows the draft year of the class; the league-year header stays the league year', async () => {
    const actions = {
      getDraftClasses: vi.fn(async () => ({ payload: { classes: [{ seasonId: 's4', year: 2029, pickCount: 224, teamIds: [1] }] } })),
      getDraftClass: vi.fn(async () => ({ payload: { model: { year: 2029, picks: [], summary: {}, meta: {} } } })),
    };
    render(<DraftHistory league={{ year: 2033, teams: [] }} actions={actions} />);
    const chip = await screen.findByTestId('draft-history-season-s4');
    expect(chip.textContent).toBe('2030 Draft · 224 picks');
    expect(screen.getByText('2033')).toBeTruthy(); // "League year" metadata: the league clock, not shifted
  });
});

describe('Player Profile draft badge', () => {
  beforeEach(() => {
    global.IntersectionObserver = vi.fn(function () { return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() }; });
  });

  it('shows the draft year of player.draftYear (meta.year clock + 1)', async () => {
    const rookie = { id: 11, name: 'Avery Fields', pos: 'QB', age: 22, ovr: 70, potential: 85, teamId: 1, status: 'active', contract: { years: 4, baseAnnual: 1 }, traits: [], accolades: [], ratings: {}, draftYear: 2026, draftRound: 1, draftPick: 5 };
    const league = { year: 2026, seasonId: 's1', week: 2, teams: [{ id: 1, name: 'Dallas', abbr: 'DAL', roster: [rookie] }], schedule: { weeks: [] } };
    const actions = {
      getPlayerCareer: vi.fn(async () => ({ payload: { player: rookie } })),
      getAllSeasons: vi.fn(async () => ({ payload: { seasons: [] } })),
      getPlayerDraftContext: vi.fn(async () => ({ payload: { context: { known: false } } })),
      getRecords: vi.fn(async () => ({ payload: { recordBook: null } })),
      getTransactions: vi.fn(async () => ({ payload: { transactions: [] } })),
    };
    render(<PlayerProfile playerId={11} onClose={vi.fn()} actions={actions} teams={league.teams} league={league} />);
    const careerTab = await screen.findByRole('button', { name: 'Career' });
    fireEvent.click(careerTab);
    await waitFor(() => expect(screen.getByText(/Draft: 2027 R1 P5/)).toBeTruthy());
    expect(screen.queryByText(/Draft: 2026 R1/)).toBeNull();
  });
});

describe('Offseason Action Center draft capital', () => {
  it('counts only picks the team can still use (spent / past-season picks excluded)', () => {
    const userTeam = {
      id: 0, abbr: 'USR', capRoom: 20, roster: [],
      picks: [
        pick('a', 2027, 1), pick('b', 2027, 2), pick('c', 2028, 1),
        pick('spent-1', 2025, 1, { tradable: false, untradableReason: 'past_season' }),
        pick('spent-2', 2026, 1, { tradable: false, untradableReason: 'used_in_draft' }),
        { id: 'legacy-unflagged', season: 2027, round: 3 },
      ],
    };
    const center = buildOffseasonActionCenter({ year: 2026, phase: 'offseason_resign', userTeamId: 0, teams: [userTeam] });
    expect(center.metrics.draftPickCount).toBe(4);
  });
});
