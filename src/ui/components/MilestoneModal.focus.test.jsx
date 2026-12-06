/** @vitest-environment jsdom */
import React, { useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import MilestoneModal from './MilestoneModal.jsx';
import PostGameSummary from './PostGameSummary.jsx';
import HeaderSpeedMenu from './HeaderSpeedMenu.jsx';
import { resetMemoryDismissals } from '../utils/dismissalStore.js';
import { isModalLayerActive, resetModalLayers } from '../utils/modalLayers.js';
import { createFocusReturn, FOCUS_TARGETS } from '../utils/focusReturn.js';

const teams = Array.from({ length: 8 }, (_, i) => ({ id: i + 1, abbr: `T${i + 1}`, name: `Team ${i + 1}`, wins: 12 - i, losses: 5 + i }));
const playoffSeeds = {
  AFC: [1, 2, 3, 4].map((teamId, i) => ({ teamId, seed: i + 1 })),
  NFC: [5, 6, 7, 8].map((teamId, i) => ({ teamId, seed: i + 1 })),
};
const league = (overrides = {}) => ({
  activeLeagueId: 'lg_focus', year: 2026, userTeamId: 1, teams, playoffSeeds, phase: 'regular', championTeamId: null, week: 18, ...overrides,
});

/** A page with background header controls, the speed menu and the milestone modals. */
function Page({ phase = 'regular', onSimItem = () => {}, briefing = false }) {
  const [current, setCurrent] = useState(phase);
  return (
    <div>
      <header>
        <button type="button" data-testid="bg-cta" onClick={() => setCurrent('playoffs')}>Advance</button>
        <HeaderSpeedMenu
          triggerLabel="Sim"
          simItems={[{ id: 'sim-to-offseason', label: 'Sim to Offseason', target: 'offseason', requiresConfirm: true }]}
          onSimItem={onSimItem}
          activeTab="Roster"
        />
      </header>
      {briefing && (
        <PostGameSummary
          gameResult={{ homeId: 1, awayId: 2, homeScore: 21, awayScore: 14, week: 18, userTeamId: 1, homeAbbr: 'T1', awayAbbr: 'T2' }}
          league={league({ phase: current })}
          onClose={() => {}}
        />
      )}
      <MilestoneModal league={league({ phase: current })} />
    </div>
  );
}

const bracket = () => screen.queryByRole('dialog', { name: 'Playoff Bracket' });
const letsGo = () => screen.getByRole('button', { name: "Let's Go!" });
const tab = (shiftKey = false) => fireEvent.keyDown(document.activeElement, { key: 'Tab', shiftKey });

describe('Playoff Bracket focus management and modal ownership', () => {
  beforeEach(() => {
    localStorage.clear();
    resetMemoryDismissals();
  });
  afterEach(() => {
    cleanup();
    resetModalLayers();
    vi.restoreAllMocks();
  });

  it('opens with focus on "Let\'s Go!" and keeps Tab / Shift+Tab inside', () => {
    render(<Page />);
    const opener = screen.getByTestId('bg-cta');
    opener.focus();
    fireEvent.click(opener); // phase → playoffs: the bracket opens
    expect(bracket()).not.toBeNull();
    expect(screen.getByTestId('playoff-bracket-backdrop').parentElement, 'portaled into <body>').toBe(document.body);
    expect(document.activeElement).toBe(letsGo());
    for (let i = 0; i < 6; i += 1) {
      tab(i % 2 === 0);
      expect(bracket().contains(document.activeElement), `press ${i + 1}`).toBe(true);
    }
    expect(screen.getByTestId('header-speed-trigger')).not.toBe(document.activeElement);
  });

  it('background header controls cannot take focus or launch anything', () => {
    const onSimItem = vi.fn();
    render(<Page phase="playoffs" onSimItem={onSimItem} />);
    const trigger = screen.getByTestId('header-speed-trigger');
    act(() => trigger.focus());
    expect(bracket().contains(document.activeElement), 'focus pulled back into the bracket').toBe(true);
    // Even a direct activation of the trigger does not open the menu.
    fireEvent.click(trigger);
    expect(screen.queryByTestId('header-speed-menu')).toBeNull();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    expect(screen.queryByTestId('header-speed-menu')).toBeNull();
    expect(onSimItem).not.toHaveBeenCalled();
  });

  it('closing with "Let\'s Go!" restores focus to the opener', () => {
    render(<Page />);
    const opener = screen.getByTestId('bg-cta');
    opener.focus();
    fireEvent.click(opener);
    expect(document.activeElement, 'focus moved into the bracket while open').toBe(letsGo());
    fireEvent.click(letsGo());
    expect(bracket()).toBeNull();
    expect(isModalLayerActive()).toBe(false);
    expect(document.activeElement).toBe(opener);
  });

  it('Escape closes the bracket and returns focus', () => {
    render(<Page />);
    const opener = screen.getByTestId('bg-cta');
    opener.focus();
    fireEvent.click(opener);
    expect(document.activeElement).toBe(letsGo());
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    expect(bracket()).toBeNull();
    expect(document.activeElement).toBe(opener);
    // Once closed, the background works again.
    fireEvent.click(screen.getByTestId('header-speed-trigger'));
    expect(screen.queryByTestId('header-speed-menu')).not.toBeNull();
  });

  it('an open speed menu closes when the bracket takes over', () => {
    render(<Page />);
    fireEvent.click(screen.getByTestId('header-speed-trigger'));
    expect(screen.queryByTestId('header-speed-menu')).not.toBeNull();
    fireEvent.click(screen.getByTestId('bg-cta'));
    expect(bracket()).not.toBeNull();
    expect(screen.queryByTestId('header-speed-menu')).toBeNull();
  });

  it('over an open GM briefing: the bracket is on top, Escape closes only the bracket, focus returns to the briefing', () => {
    render(<Page briefing />);
    const briefing = screen.getByRole('dialog', { name: 'Weekly GM briefing' });
    expect(briefing.contains(document.activeElement)).toBe(true);
    const briefingFocus = document.activeElement;
    fireEvent.click(screen.getByTestId('bg-cta')); // programmatic: the phase flips under the briefing
    const dialog = bracket();
    expect(dialog).not.toBeNull();
    const zOf = (el) => Number(el.closest('[style*="z-index"]').style.zIndex);
    expect(zOf(dialog)).toBeGreaterThan(zOf(briefing));
    expect(document.activeElement).toBe(letsGo());
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    expect(bracket()).toBeNull();
    expect(screen.queryByRole('dialog', { name: 'Weekly GM briefing' }), 'background briefing not dismissed').not.toBeNull();
    expect(document.activeElement).toBe(briefingFocus);
  });

  it('Season Complete replaces the bracket and owns focus', () => {
    const { rerender } = render(<MilestoneModal league={league({ phase: 'playoffs' })} />);
    expect(document.activeElement).toBe(letsGo());
    rerender(<MilestoneModal league={league({ phase: 'offseason_resign', championTeamId: 1 })} />);
    expect(bracket()).toBeNull();
    const proceed = screen.getByRole('button', { name: 'Proceed to Offseason' });
    expect(document.activeElement).toBe(proceed);
    tab();
    expect(document.activeElement, 'single action: Tab stays on Proceed').toBe(proceed);
    tab(true);
    expect(document.activeElement).toBe(proceed);
    // No Escape exit: dismissal requires the explicit, persisted Proceed.
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Season Complete' })).not.toBeNull();
  });
});

/**
 * The App's real sequence, end to end: Sim menu → "Sim to Playoffs" →
 * "Confirm long simulation" → "Sim anyway" (the menu and the confirmation
 * unmount, the primary action is disabled while the simulation runs) → the
 * simulation lands in the playoffs and the bracket opens on its own.
 */
function AsyncFlow({ withMenu = true }) {
  const [phase, setPhase] = useState('regular');
  const [champion, setChampion] = useState(null);
  const [confirmTarget, setConfirmTarget] = useState(null);
  const [busy, setBusy] = useState(false);
  const [menuMounted, setMenuMounted] = useState(withMenu);
  const [focusReturn, setFocusReturn] = useState(null);
  const pendingReturn = useRef(null);
  return (
    <div>
      <header>
        <button type="button">Toggle sound effects</button>
        <button type="button" data-testid="primary" data-focus-target={FOCUS_TARGETS.primaryAction} disabled={busy}>Advance Week</button>
        {menuMounted && (
          <HeaderSpeedMenu
            triggerLabel="Sim"
            phase={phase}
            simItems={[{ id: 'sim-to-playoffs', label: 'Sim to Playoffs', target: 'playoffs', requiresConfirm: true }]}
            onSimItem={(item, origin) => {
              pendingReturn.current = createFocusReturn({ element: origin?.trigger, target: FOCUS_TARGETS.simMenu });
              setConfirmTarget(item.target);
            }}
            activeTab="HQ"
          />
        )}
      </header>
      {confirmTarget && (
        <div role="dialog" aria-label="Confirm long simulation">
          <button type="button" onClick={() => { setFocusReturn(pendingReturn.current); setConfirmTarget(null); setBusy(true); }}>Sim anyway</button>
        </div>
      )}
      {/* Test controls standing in for the worker. */}
      <div hidden>
        <button type="button" data-testid="sim-lands" onClick={() => { setBusy(false); setPhase('playoffs'); }}>lands</button>
        <button type="button" data-testid="remove-menu" onClick={() => setMenuMounted(false)}>remove</button>
        <button type="button" data-testid="season-ends" onClick={() => { setPhase('offseason_resign'); setChampion(1); }}>ends</button>
      </div>
      <MilestoneModal league={league({ phase, championTeamId: champion })} returnFocus={focusReturn} />
    </div>
  );
}

const fire = (testId) => act(() => { screen.getByTestId(testId).click(); });

/** Run the menu → confirm → Sim anyway → bracket sequence; returns the trigger. */
function runToBracket() {
  render(<AsyncFlow />);
  const trigger = screen.getByTestId('header-speed-trigger');
  // A mouse click focuses the control it lands on, as browsers do.
  const press = (el) => { act(() => el.focus()); fireEvent.click(el); };
  press(trigger);
  press(screen.getByRole('menuitem', { name: /Sim to Playoffs/ }));
  expect(screen.queryByTestId('header-speed-menu'), 'menu unmounted').toBeNull();
  press(screen.getByRole('button', { name: 'Sim anyway' }));
  expect(screen.queryByRole('dialog', { name: 'Confirm long simulation' }), 'confirmation unmounted').toBeNull();
  // The simulation runs; whatever was focused is gone or disabled.
  act(() => document.activeElement?.blur());
  expect(document.activeElement).toBe(document.body);
  fire('sim-lands');
  expect(bracket()).not.toBeNull();
  expect(document.activeElement).toBe(letsGo());
  return trigger;
}

describe('Playoff Bracket focus return across the async Sim flow', () => {
  beforeEach(() => {
    localStorage.clear();
    resetMemoryDismissals();
  });
  afterEach(() => {
    cleanup();
    resetModalLayers();
    vi.restoreAllMocks();
  });

  it('1. menu → confirm → Sim anyway → bracket auto-opens → close: focus returns to the Sim trigger, never body or the sound toggle', () => {
    const trigger = runToBracket();
    fireEvent.keyDown(document.activeElement, { key: 'Enter' });
    fireEvent.click(letsGo()); // Enter on a button activates it
    expect(bracket()).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).not.toBe(screen.getByRole('button', { name: 'Toggle sound effects' }));
  });

  it('2. "Let\'s Go!" restores focus to the opener', () => {
    const trigger = runToBracket();
    fireEvent.click(letsGo());
    expect(document.activeElement).toBe(trigger);
    expect(isModalLayerActive()).toBe(false);
  });

  it('3. Escape restores focus to the opener', () => {
    const trigger = runToBracket();
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    expect(bracket()).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('4. a removed opener falls back to the phase-aware primary action', () => {
    const trigger = runToBracket();
    fire('remove-menu');
    expect(trigger.isConnected).toBe(false);
    fireEvent.click(letsGo());
    expect(document.activeElement).toBe(screen.getByTestId('primary'));
  });

  it('5. a disabled opener falls back to the phase-aware primary action', () => {
    const trigger = runToBracket();
    act(() => { trigger.disabled = true; });
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    expect(document.activeElement).toBe(screen.getByTestId('primary'));
  });

  it('6. Season Complete replacing the bracket keeps focus in the new modal, never behind it; Proceed then returns to the opener', () => {
    const trigger = runToBracket();
    const behind = [];
    const record = (event) => { if (!event.target.closest?.('[aria-modal="true"]')) behind.push(event.target); };
    document.addEventListener('focusin', record, true);
    fire('season-ends');
    document.removeEventListener('focusin', record, true);
    expect(bracket()).toBeNull();
    const proceed = screen.getByRole('button', { name: 'Proceed to Offseason' });
    expect(document.activeElement).toBe(proceed);
    expect(behind, 'nothing behind the new modal took focus').toEqual([]);
    fireEvent.click(proceed);
    expect(document.activeElement).toBe(trigger);
  });

  it('7. Tab and Shift+Tab stay trapped while the auto-opened bracket is open', () => {
    runToBracket();
    for (let i = 0; i < 8; i += 1) {
      tab(i % 2 === 1);
      expect(bracket().contains(document.activeElement), `press ${i + 1}`).toBe(true);
    }
    act(() => screen.getByRole('button', { name: 'Toggle sound effects' }).focus());
    expect(bracket().contains(document.activeElement), 'background focus is pulled back').toBe(true);
  });
});
