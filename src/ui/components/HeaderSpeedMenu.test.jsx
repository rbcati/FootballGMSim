/** @vitest-environment jsdom */
import React, { useRef, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import HeaderSpeedMenu, { computeSpeedMenuPosition } from './HeaderSpeedMenu.jsx';

const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });

describe('computeSpeedMenuPosition', () => {
  it('stays inside a 375px viewport and below the trigger and CTA', () => {
    const pos = computeSpeedMenuPosition({
      trigger: rect(300, 10, 64, 44),
      avoid: rect(12, 10, 280, 44),
      menu: { width: 260, height: 300 },
      viewport: { width: 375, height: 667 },
    });
    expect(pos.left).toBeGreaterThanOrEqual(8);
    expect(pos.left + pos.width).toBeLessThanOrEqual(375 - 8);
    expect(pos.top).toBeGreaterThanOrEqual(54); // below CTA bottom
  });

  it('clamps a menu wider than the viewport', () => {
    const pos = computeSpeedMenuPosition({ trigger: rect(250, 10, 60, 44), menu: { width: 600, height: 200 }, viewport: { width: 320, height: 600 } });
    expect(pos.left).toBe(8);
    expect(pos.width).toBe(304);
  });

  it('limits height and keeps the menu on screen when space below is short', () => {
    const pos = computeSpeedMenuPosition({ trigger: rect(300, 560, 60, 44), menu: { width: 260, height: 400 }, viewport: { width: 375, height: 667 } });
    expect(pos.top).toBeGreaterThanOrEqual(8);
    expect(pos.top + pos.maxHeight).toBeLessThanOrEqual(667 - 8);
    // Opened above: does not overlap the trigger.
    expect(pos.top + Math.min(400, pos.maxHeight)).toBeLessThanOrEqual(560);
  });
});

function Harness({ onSimItem, initialTab = 'Roster' }) {
  const [tab, setTab] = useState(initialTab);
  const [phase, setPhase] = useState('draft');
  const ctaRef = useRef(null);
  return (
    <div>
      <button ref={ctaRef} type="button">Primary</button>
      <button type="button" onClick={() => setTab('Standings')}>Change tab</button>
      <button type="button" onClick={() => setPhase('preseason')}>Change phase</button>
      <HeaderSpeedMenu
        triggerLabel="⏩ Sim"
        avoidRef={ctaRef}
        activeTab={tab}
        phase={phase}
        simItems={[
          { id: 'sim-to-playoffs', label: 'Sim to Playoffs', target: 'playoffs', disabled: false },
          { id: 'sim-to-offseason', label: 'Sim to Offseason', target: 'offseason', disabled: false },
        ]}
        utilityItems={[{ id: 'quick-save', label: 'Quick Save', onSelect: vi.fn() }]}
        onSimItem={onSimItem}
      />
    </div>
  );
}

describe('HeaderSpeedMenu', () => {
  afterEach(() => cleanup());

  it('renders its menu in a portal on document.body with ARIA menu roles', () => {
    const { container } = render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Action menu' });
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    fireEvent.click(trigger);
    const menu = screen.getByRole('menu');
    expect(container.contains(menu)).toBe(false);
    expect(menu.parentElement).toBe(document.body);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getAllByRole('menuitem').map((el) => el.textContent)).toEqual(expect.arrayContaining([expect.stringContaining('Sim to Playoffs')]));
  });

  it('moves focus with ArrowDown/ArrowUp and closes on Escape returning focus to the trigger', () => {
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Action menu' });
    fireEvent.click(trigger);
    const items = screen.getAllByRole('menuitem');
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'ArrowUp' });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'ArrowUp' });
    expect(document.activeElement).toBe(items[items.length - 1]);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('closes on outside pointerdown and on tab change', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Action menu' }));
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Action menu' }));
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Change tab' }));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('closes on selection and hands the item to the confirm flow', () => {
    const onSimItem = vi.fn();
    render(<Harness onSimItem={onSimItem} />);
    fireEvent.click(screen.getByRole('button', { name: 'Action menu' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Sim to Offseason/ }));
    const trigger = screen.getByRole('button', { name: 'Action menu' });
    // The trigger is handed over so focus can return to it after the confirm
    // flow and the simulation it starts (utils/focusReturn.js).
    expect(onSimItem).toHaveBeenCalledWith(expect.objectContaining({ target: 'offseason' }), { trigger });
    expect(trigger.isConnected).toBe(true);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('closes when the phase changes (e.g. draft → preseason) on the same tab', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Action menu' }));
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Change phase' }));
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
