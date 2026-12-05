/**
 * The Live Game View can be left without a page reload (PR #1809 playtest
 * item 6): after Quick Sim the overlay had no close control and Escape did
 * nothing. Close and Escape now finish the game through the normal
 * completion path with the league-recorded final score.
 */
// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import LiveGameView from '../LiveGameView.jsx';

afterEach(cleanup);

const props = (onComplete) => ({
  logs: [],
  homeTeam: { id: 0, abbr: 'BUF', name: 'Buffalo' },
  awayTeam: { id: 26, abbr: 'NO', name: 'New Orleans' },
  initialMode: 'quick',
  finalScore: { home: 35, away: 14 },
  onComplete,
});

describe('Live Game View dismiss', () => {
  it('Close finishes the game with the canonical final score', () => {
    const onComplete = vi.fn();
    render(<LiveGameView {...props(onComplete)} />);
    fireEvent.click(screen.getByTestId('live-game-close'));
    expect(onComplete).toHaveBeenCalledWith({ home: 35, away: 14 });
  });

  it('Escape does the same', () => {
    const onComplete = vi.fn();
    render(<LiveGameView {...props(onComplete)} />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onComplete).toHaveBeenCalledWith({ home: 35, away: 14 });
  });

  it('Escape dismisses through onDismiss (no recap) when the app provides it', () => {
    const onComplete = vi.fn();
    const onDismiss = vi.fn();
    render(<LiveGameView {...props(onComplete)} onDismiss={onDismiss} />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onDismiss).toHaveBeenCalledWith({ home: 35, away: 14 });
    expect(onComplete).not.toHaveBeenCalled();
    // Close ✕ is unchanged: it still completes into the recap.
    fireEvent.click(screen.getByTestId('live-game-close'));
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('handles one Escape per game, ignores keys another handler consumed, and starts fresh for the next game', () => {
    const onDismiss = vi.fn();
    const { unmount } = render(<LiveGameView {...props(vi.fn())} onDismiss={onDismiss} />);
    const consumed = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    consumed.preventDefault();
    window.dispatchEvent(consumed);
    expect(onDismiss).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onDismiss).toHaveBeenCalledTimes(1);
    unmount();
    render(<LiveGameView {...props(vi.fn())} onDismiss={onDismiss} />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onDismiss).toHaveBeenCalledTimes(2);
  });
});
