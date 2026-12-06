/** @vitest-environment jsdom */
import React, { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import MilestoneModal from './MilestoneModal.jsx';
import PostGameSummary from './PostGameSummary.jsx';
import HeaderSpeedMenu from './HeaderSpeedMenu.jsx';
import { resetMemoryDismissals } from '../utils/dismissalStore.js';
import { isModalLayerActive, resetModalLayers } from '../utils/modalLayers.js';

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
