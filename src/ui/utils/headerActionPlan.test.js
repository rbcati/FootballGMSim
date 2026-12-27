import { describe, it, expect } from 'vitest';
import {
  resolvePrimaryHeaderAction,
  resolvePrimaryActionOwner,
  HQ_PROGRESSION_TABS,
  resolveSpeedMenuItems,
  getPhaseAdvanceLabel,
  HEADER_PHASES,
  DISABLED_REASONS,
} from './headerActionPlan.js';

const base = { busy: false, simulating: false, batchSimActive: false };

describe('primary header CTA decision table', () => {
  it.each([
    ['preseason', 1, 'Roster', '▶ Start Season', 'advance'],
    ['regular', 5, 'Roster', '▶ Advance Week 5', 'advance'],
    ['playoffs', 19, 'Standings', '▶ Wild Card', 'advance'],
    ['playoffs', 22, 'Standings', '▶ Super Bowl', 'advance'],
    ['offseason_resign', null, 'Roster', '▶ Advance', 'advance'],
    ['offseason', null, 'Roster', '▶ Advance', 'advance'],
    ['free_agency', null, 'Free Agency', '▶ Next FA Day', 'advance'],
    ['draft_combine', null, 'Roster', 'Enter Draft Room', 'navigate'],
    ['draft_combine', null, 'Draft', 'Continue to Draft', 'combine'],
    ['draft', null, 'Roster', 'Enter Draft Room', 'navigate'],
  ])('%s week %s on %s → %s (%s)', (phase, week, activeTab, label, kind) => {
    const action = resolvePrimaryHeaderAction({ ...base, phase, week, activeTab });
    expect(action.label).toBe(label);
    expect(action.kind).toBe(kind);
    expect(action.disabled).toBe(false);
  });

  it('covers every known phase', () => {
    for (const phase of HEADER_PHASES) {
      expect(resolvePrimaryHeaderAction({ ...base, phase, week: 1, activeTab: 'Roster' }).kind).not.toBe('none');
    }
  });

  it('keeps "Enter Draft Room" (navigation) separate from "Sim to My Pick" (simulation)', () => {
    const off = resolvePrimaryHeaderAction({ ...base, phase: 'draft', activeTab: 'Standings' });
    expect(off).toMatchObject({ kind: 'navigate', target: 'Draft', label: 'Enter Draft Room', disabled: false });

    const controls = { ready: true, isUserPick: false, isDraftComplete: false, simming: false };
    const on = resolvePrimaryHeaderAction({ ...base, phase: 'draft', activeTab: 'Draft', draftControls: controls });
    expect(on).toMatchObject({ kind: 'draft-sim', label: 'Sim to My Pick', disabled: false });
  });

  it('disables Sim to My Pick while the user is on the clock, loading, simming or held', () => {
    const cases = [
      [{ ready: false }, false, DISABLED_REASONS.draftLoading],
      [{ ready: true, isUserPick: true }, false, DISABLED_REASONS.onTheClock],
      [{ ready: true, simming: true }, false, DISABLED_REASONS.draftSimming],
      [{ ready: true }, true, DISABLED_REASONS.draftHeld],
    ];
    for (const [draftControls, draftAutomationPaused, reason] of cases) {
      const action = resolvePrimaryHeaderAction({ ...base, phase: 'draft', activeTab: 'Draft', draftControls, draftAutomationPaused });
      expect(action).toMatchObject({ kind: 'draft-sim', disabled: true, reason });
    }
  });

  it('offers Start Season once the draft is complete', () => {
    for (const draftLifecycleStatus of ['draft_complete', 'complete', 'completed']) {
      const action = resolvePrimaryHeaderAction({ ...base, phase: 'draft', activeTab: 'Draft', draftLifecycleStatus });
      expect(action).toMatchObject({ kind: 'advance', label: '▶ Start Season' });
    }
    const viaBoard = resolvePrimaryHeaderAction({ ...base, phase: 'draft', activeTab: 'Draft', draftControls: { ready: true, isDraftComplete: true } });
    expect(viaBoard.kind).toBe('advance');
  });

  it('blocks Start Season until the roster is cut to 53 (existing rule)', () => {
    const action = resolvePrimaryHeaderAction({ ...base, phase: 'preseason', activeTab: 'Roster', isCutdownRequired: true });
    expect(action).toMatchObject({ kind: 'advance', label: 'Cut to 53', disabled: true, reason: DISABLED_REASONS.cutdown });
  });

  it('disables simulation while busy, simulating, batch-simming or a game prompt is pending', () => {
    expect(resolvePrimaryHeaderAction({ ...base, phase: 'regular', week: 2, busy: true })).toMatchObject({ disabled: true, label: 'Working…' });
    expect(resolvePrimaryHeaderAction({ ...base, phase: 'regular', week: 2, simulating: true, simProgress: 40 })).toMatchObject({ disabled: true, label: 'Simulating 40%' });
    expect(resolvePrimaryHeaderAction({ ...base, phase: 'regular', week: 2, batchSimActive: true })).toMatchObject({ disabled: true, label: 'Simulating…' });
    expect(resolvePrimaryHeaderAction({ ...base, phase: 'regular', week: 2, promptUserGame: true })).toMatchObject({ disabled: true, reason: DISABLED_REASONS.pendingGame });
  });

  it('navigation stays available while busy (it simulates nothing)', () => {
    expect(resolvePrimaryHeaderAction({ ...base, phase: 'draft', activeTab: 'HQ', busy: true })).toMatchObject({ kind: 'navigate', disabled: false });
  });

  it('is disabled with a reason before the league loads', () => {
    expect(resolvePrimaryHeaderAction({ ...base, phase: null })).toMatchObject({ kind: 'none', disabled: true, reason: DISABLED_REASONS.loading });
    expect(getPhaseAdvanceLabel({ phase: null })).toBe('Advance');
  });
});

describe('speed menu items', () => {
  it.each([
    ['preseason', []],
    ['regular', ['Sim to Playoffs', 'Sim to Offseason']],
    ['playoffs', ['Sim to Offseason']],
    ['offseason_resign', ['Sim to Season']],
    ['offseason', ['Sim to Season']],
    ['free_agency', ['Sim to Season']],
    ['draft_combine', []],
    ['draft', ['Sim to Season']],
  ])('%s → %j', (phase, labels) => {
    const items = resolveSpeedMenuItems({ phase });
    expect(items.map((i) => i.label)).toEqual(labels);
    for (const item of items) expect(item.requiresConfirm).toBe(true);
  });

  it('maps each item to an existing SIM_TO_PHASE target', () => {
    const targets = Object.fromEntries(resolveSpeedMenuItems({ phase: 'regular' }).map((i) => [i.label, i.target]));
    expect(targets).toEqual({ 'Sim to Playoffs': 'playoffs', 'Sim to Offseason': 'offseason' });
    expect(resolveSpeedMenuItems({ phase: 'draft' })[0].target).toBe('preseason');
  });

  it('disables items when simulation is unavailable', () => {
    expect(resolveSpeedMenuItems({ phase: 'regular', canSimulate: false }).every((i) => i.disabled)).toBe(true);
  });
});

describe('primary CTA ownership (one CTA on screen)', () => {
  const tabs = ['HQ', 'Weekly Hub', 'Home', 'Roster', 'Transactions', 'League', 'Game Plan', 'Standings'];
  const cases = [
    ['preseason', 1], ['regular', 1], ['regular', 18],
    ['playoffs', 19], ['playoffs', 20], ['playoffs', 21], ['playoffs', 22],
  ];
  it.each(cases)('%s week %s: HQ owns progression on the Dashboard, the header everywhere else', (phase, week) => {
    for (const activeTab of tabs) {
      const owner = resolvePrimaryActionOwner({ phase, week, activeTab });
      expect(owner, `${phase} ${week} ${activeTab}`).toBe(HQ_PROGRESSION_TABS.includes(activeTab) ? 'hq' : 'header');
    }
  });

  it('playoff rounds follow exactly the regular-season rule', () => {
    for (const activeTab of tabs) {
      const regular = resolvePrimaryActionOwner({ phase: 'regular', week: 1, activeTab });
      for (const week of [19, 20, 21, 22]) {
        expect(resolvePrimaryActionOwner({ phase: 'playoffs', week, activeTab })).toBe(regular);
      }
    }
  });

  it('the Dashboard tabs are exactly the ones LeagueDashboard renders FranchiseHQ on', () => {
    expect([...HQ_PROGRESSION_TABS]).toEqual(['HQ', 'Weekly Hub', 'Home']);
    expect(resolvePrimaryActionOwner({})).toBe('header');
  });
});

describe('playoff CTA by the user team\'s playoff status', () => {
  const rounds = [[19, '▶ Wild Card'], [20, '▶ Divisional'], [21, '▶ Conf. Champ'], [22, '▶ Super Bowl']];

  it.each(['missed', 'eliminated', 'bye'])('%s → Advance Playoffs, still the advance action', (playoffStatus) => {
    for (const [week] of rounds) {
      expect(resolvePrimaryHeaderAction({ ...base, phase: 'playoffs', week, activeTab: 'Roster', playoffStatus }))
        .toMatchObject({ kind: 'advance', label: '▶ Advance Playoffs', disabled: false });
    }
  });

  it.each(['active', null, undefined])('%s → the round name', (playoffStatus) => {
    for (const [week, label] of rounds) {
      expect(resolvePrimaryHeaderAction({ ...base, phase: 'playoffs', week, activeTab: 'Roster', playoffStatus }).label).toBe(label);
    }
  });

  it('does not affect other phases', () => {
    expect(getPhaseAdvanceLabel({ phase: 'regular', week: 5, playoffStatus: 'missed' })).toBe('▶ Advance Week 5');
  });
});
