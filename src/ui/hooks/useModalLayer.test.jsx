/** @vitest-environment jsdom */
import React, { useRef, useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import useModalLayer from './useModalLayer.js';
import { canLaunchFrom, isModalLayerActive, resetModalLayers } from '../utils/modalLayers.js';
import { createFocusReturn } from '../utils/focusReturn.js';

function Layer({ label, baseZIndex = 10000, onEscape, children }) {
  const ref = useRef(null);
  const layer = useModalLayer(ref, { baseZIndex, onEscape });
  return (
    <div ref={ref} role="dialog" aria-label={label} tabIndex={-1} onKeyDown={layer.onKeyDown} data-z={layer.zIndex} data-top={String(layer.isTop)}>
      {children}
    </div>
  );
}

/** A modal that stays mounted and renders only while `open`. */
function ReturnModal({ label, open = true, restoreFocus = true, returnFocus = null, buttons }) {
  const ref = useRef(null);
  const layer = useModalLayer(ref, { open, restoreFocus, returnFocus });
  if (!open) return null;
  return (
    <div ref={ref} role="dialog" aria-label={label} tabIndex={-1} onKeyDown={layer.onKeyDown}>
      {buttons.map(([name, onClick]) => <button key={name} type="button" onClick={onClick}>{name}</button>)}
    </div>
  );
}

function Harness({ initialOpen = false, extra = false, disableMiddle = false }) {
  const [open, setOpen] = useState(initialOpen);
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>Open</button>
      <button type="button">Background</button>
      {open && (
        <Layer label="Modal" onEscape={() => setOpen(false)}>
          <button type="button">First</button>
          <button type="button" disabled={disableMiddle}>Middle</button>
          {extra && <button type="button">Added</button>}
          <button type="button" onClick={() => setOpen(false)}>Last</button>
        </Layer>
      )}
    </div>
  );
}

const btn = (name) => screen.getByRole('button', { name });
const tab = (shiftKey = false) => fireEvent.keyDown(document.activeElement, { key: 'Tab', shiftKey });

describe('useModalLayer', () => {
  afterEach(() => {
    cleanup();
    resetModalLayers();
  });

  it('focuses the first control, wraps Tab forward and Shift+Tab backward', () => {
    render(<Harness />);
    btn('Open').focus();
    fireEvent.click(btn('Open'));
    expect(document.activeElement).toBe(btn('First'));
    tab();
    expect(document.activeElement).toBe(btn('Middle'));
    tab();
    expect(document.activeElement).toBe(btn('Last'));
    tab();
    expect(document.activeElement, 'Tab wraps from last to first').toBe(btn('First'));
    tab(true);
    expect(document.activeElement, 'Shift+Tab wraps from first to last').toBe(btn('Last'));
    tab(true);
    expect(document.activeElement).toBe(btn('Middle'));
  });

  it('never lets focus reach the background', () => {
    render(<Harness />);
    fireEvent.click(btn('Open'));
    for (let i = 0; i < 7; i += 1) {
      tab(i % 2 === 1);
      expect(screen.getByRole('dialog', { name: 'Modal' }).contains(document.activeElement)).toBe(true);
    }
    // Programmatic focus on a background control is pulled back inside.
    act(() => btn('Background').focus());
    expect(screen.getByRole('dialog', { name: 'Modal' }).contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(btn('Background'));
  });

  it('skips disabled controls and picks up controls added while open', () => {
    const { rerender } = render(<Harness initialOpen disableMiddle />);
    expect(document.activeElement).toBe(btn('First'));
    tab();
    expect(document.activeElement, 'disabled Middle is skipped').toBe(btn('Last'));
    rerender(<Harness initialOpen extra />);
    btn('First').focus();
    tab();
    expect(document.activeElement).toBe(btn('Middle'));
    tab();
    expect(document.activeElement, 'newly added control is in the cycle').toBe(btn('Added'));
    tab();
    tab();
    expect(document.activeElement).toBe(btn('First'));
  });

  it('restores focus to the opener on close (button or Escape)', () => {
    render(<Harness />);
    btn('Open').focus();
    fireEvent.click(btn('Open'));
    expect(isModalLayerActive()).toBe(true);
    fireEvent.click(btn('Last'));
    expect(isModalLayerActive()).toBe(false);
    expect(document.activeElement).toBe(btn('Open'));

    btn('Open').focus();
    fireEvent.click(btn('Open'));
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Modal' })).toBeNull();
    expect(document.activeElement).toBe(btn('Open'));
  });

  it('an auto-opened modal returns focus to the explicit target recorded where the user acted', () => {
    // E.g. the bracket opens when a simulation reaches the playoffs: the control
    // the user used was disabled while it ran, so focus sat on <body> when the
    // modal opened. The target was recorded at click time and handed over.
    function AutoOpen() {
      const [busy, setBusy] = useState(false);
      const [open, setOpen] = useState(false);
      const [focusReturn, setFocusReturn] = useState(null);
      return (
        <div>
          <button type="button">Toggle sound effects</button>
          <button type="button" disabled={busy} onClick={(e) => { setFocusReturn(createFocusReturn({ element: e.currentTarget })); setBusy(true); }}>Sim</button>
          <button type="button" onClick={() => { setBusy(false); setOpen(true); }}>Finish</button>
          {open && <ReturnModal label="Auto" returnFocus={focusReturn} buttons={[['Done', () => setOpen(false)]]} />}
        </div>
      );
    }
    render(<AutoOpen />);
    btn('Sim').focus();
    // Browsers blur a control when it is disabled; jsdom does not, so blur first.
    act(() => btn('Sim').blur());
    fireEvent.click(btn('Sim'));
    expect(btn('Sim').disabled).toBe(true);
    expect(document.activeElement).toBe(document.body);
    fireEvent.click(btn('Finish')); // programmatic: focus stays on <body>
    expect(document.activeElement).toBe(btn('Done'));
    fireEvent.click(btn('Done'));
    expect(document.activeElement, 'focus returns to the recorded control').toBe(btn('Sim'));
  });

  it('with no usable return target, falls back to the phase-aware primary action, then the Sim menu, never <body>', () => {
    function Fallback({ primaryDisabled = false }) {
      const [open, setOpen] = useState(true);
      return (
        <div>
          <button type="button">Toggle sound effects</button>
          <button type="button" data-focus-target="sim-menu">Sim</button>
          <button type="button" data-focus-target="primary-action" disabled={primaryDisabled}>Advance</button>
          {open && <ReturnModal label="Modal" returnFocus={null} buttons={[['Close', () => setOpen(false)]]} />}
        </div>
      );
    }
    const { unmount } = render(<Fallback />);
    // Opened with nothing focused (auto-open): no opener at all.
    fireEvent.click(btn('Close'));
    expect(document.activeElement, 'primary action first').toBe(btn('Advance'));
    unmount();
    resetModalLayers();
    render(<Fallback primaryDisabled />);
    fireEvent.click(btn('Close'));
    expect(document.activeElement, 'disabled primary action: the Sim menu').toBe(btn('Sim'));
    expect(document.activeElement).not.toBe(document.body);
  });

  it('a replaced layer (restoreFocus false) leaves focus for the modal that replaces it', () => {
    function Replace() {
      const [phase, setPhase] = useState('first');
      return (
        <div>
          <button type="button" data-focus-target="sim-menu">Sim</button>
          {/* Stays mounted; its last render says it is being replaced. */}
          <ReturnModal label="First" open={phase === 'first'} restoreFocus={phase !== 'second'} returnFocus={createFocusReturn({ target: 'sim-menu' })} buttons={[['Replace', () => setPhase('second')]]} />
          <ReturnModal label="Second" open={phase === 'second'} buttons={[['Proceed', () => {}]]} />
        </div>
      );
    }
    render(<Replace />);
    const sim = btn('Sim');
    const focusedSim = [];
    sim.addEventListener('focus', () => focusedSim.push(true));
    expect(document.activeElement).toBe(btn('Replace'));
    fireEvent.click(btn('Replace'));
    expect(screen.queryByRole('dialog', { name: 'First' })).toBeNull();
    expect(document.activeElement).toBe(btn('Proceed'));
    expect(focusedSim, 'focus never went behind the new modal').toEqual([]);
  });

  it('does not restore focus to an opener that is gone or disabled', () => {
    function Gone() {
      const [opener, setOpener] = useState(true);
      const [open, setOpen] = useState(false);
      return (
        <div>
          {opener && <button type="button" onClick={() => setOpen(true)}>Opener</button>}
          {open && (
            <Layer label="Modal">
              <button type="button" onClick={() => setOpener(false)}>Remove opener</button>
              <button type="button" onClick={() => setOpen(false)}>Close</button>
            </Layer>
          )}
        </div>
      );
    }
    render(<Gone />);
    btn('Opener').focus();
    fireEvent.click(btn('Opener'));
    fireEvent.click(btn('Remove opener'));
    fireEvent.click(btn('Close'));
    expect(screen.queryByRole('button', { name: 'Opener' })).toBeNull();
    expect(document.activeElement === document.body || document.activeElement == null).toBe(true);
  });

  it('stacks layers: the later one is above, owns Tab/Escape, and gives focus back to the one below', () => {
    function Stack() {
      const [upper, setUpper] = useState(false);
      const [lower, setLower] = useState(true);
      return (
        <div>
          <button type="button">Background</button>
          {lower && (
            <Layer label="Lower" baseZIndex={9600} onEscape={() => setLower(false)}>
              <button type="button" onClick={() => setUpper(true)}>Open upper</button>
              <button type="button">Lower other</button>
            </Layer>
          )}
          {upper && (
            <Layer label="Upper" baseZIndex={9000} onEscape={() => setUpper(false)}>
              <button type="button">Upper only</button>
            </Layer>
          )}
        </div>
      );
    }
    render(<Stack />);
    const lower = screen.getByRole('dialog', { name: 'Lower' });
    expect(document.activeElement).toBe(btn('Open upper'));
    expect(canLaunchFrom(btn('Open upper')), 'the owner may launch').toBe(true);
    expect(canLaunchFrom(btn('Background')), 'the background may not').toBe(false);
    fireEvent.click(btn('Open upper'));
    const upper = screen.getByRole('dialog', { name: 'Upper' });
    // Rendered above the layer it was launched from, despite a lower base.
    expect(Number(upper.dataset.z)).toBeGreaterThan(Number(lower.dataset.z));
    expect(upper.dataset.top).toBe('true');
    expect(lower.dataset.top).toBe('false');
    expect(document.activeElement).toBe(btn('Upper only'));
    tab();
    expect(document.activeElement, 'single control: Tab stays on it').toBe(btn('Upper only'));
    act(() => btn('Lower other').focus());
    expect(upper.contains(document.activeElement), 'lower layer cannot take focus').toBe(true);
    // Escape inside the lower layer's DOM does nothing while it is not on top.
    fireEvent.keyDown(lower, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Lower' })).not.toBeNull();
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Upper' })).toBeNull();
    expect(screen.queryByRole('dialog', { name: 'Lower' }), 'Escape closes only the top layer').not.toBeNull();
    expect(document.activeElement, 'focus returns to the opener in the lower layer').toBe(btn('Open upper'));
  });

  it('keys pressed with focus outside every layer still go to the top layer', () => {
    function Stray() {
      const [lower, setLower] = useState(true);
      const [upper, setUpper] = useState(true);
      return (
        <div>
          {lower && (
            <Layer label="Lower" onEscape={() => setLower(false)}>
              <button type="button">Lower button</button>
            </Layer>
          )}
          {upper && (
            <Layer label="Upper" onEscape={() => setUpper(false)}>
              <button type="button">Upper button</button>
            </Layer>
          )}
        </div>
      );
    }
    render(<Stray />);
    act(() => document.activeElement.blur());
    expect(document.activeElement).toBe(document.body);
    // Tab from <body> lands inside the top layer, not the background.
    fireEvent.keyDown(document.body, { key: 'Tab' });
    expect(document.activeElement).toBe(btn('Upper button'));
    act(() => document.activeElement.blur());
    // Escape from <body> (or the document) dismisses only the top layer.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Upper' })).toBeNull();
    expect(screen.queryByRole('dialog', { name: 'Lower' })).not.toBeNull();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Lower' })).toBeNull();
    expect(isModalLayerActive()).toBe(false);
  });

  it('a layer without an Escape exit ignores Escape from anywhere', () => {
    function NoEscape() {
      const ref = useRef(null);
      const layer = useModalLayer(ref);
      return (
        <div ref={ref} role="dialog" aria-label="Locked" tabIndex={-1} onKeyDown={layer.onKeyDown}>
          <button type="button">Only</button>
        </div>
      );
    }
    render(<NoEscape />);
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    act(() => document.activeElement.blur());
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Locked' })).not.toBeNull();
    expect(isModalLayerActive()).toBe(true);
  });
});
