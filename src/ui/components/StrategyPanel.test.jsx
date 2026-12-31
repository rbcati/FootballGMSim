// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { subTabTestId } from './LeagueDashboard.jsx';
import StrategyPanel from './StrategyPanel.jsx';

afterEach(cleanup);

function renderPanel(strategies, actionOverrides = {}) {
  const actions = {
    updateStrategy: vi.fn(),
    ...actionOverrides,
  };
  const view = render(<StrategyPanel league={{ userTeamId: 1, teams: [{ id: 1, strategies }] }} actions={actions} />);
  return { view, actions };
}

it('selects legacy scheme labels while leaving stored identifiers intact', async () => {
  const strategies = Object.freeze({ offSchemeId: 'Vertical', defSchemeId: '3-4 Blitz' });
  const { view, actions } = renderPanel(strategies);
  expect(view.getByRole('button', { name: /Vertical \/ Air Raid/ }).className).toContain('btn-primary');
  expect(view.getByRole('button', { name: /3-4 Blitz/ }).className).toContain('btn-primary');
  expect(actions.updateStrategy).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole('button', { name: /Smashmouth/ }));
  await waitFor(() => expect(actions.updateStrategy).toHaveBeenCalledWith(expect.objectContaining({
    offSchemeId: 'SMASHMOUTH', defSchemeId: '3-4 Blitz',
  })));
  expect(strategies).toEqual({ offSchemeId: 'Vertical', defSchemeId: '3-4 Blitz' });
});

it('auto-saves and applies only the two schemes, never the legacy plan keys', () => {
  const { view, actions } = renderPanel({
    offSchemeId: 'WEST_COAST', defSchemeId: 'COVER_2',
    offPlanId: 'AGGRESSIVE_PASSING', defPlanId: 'BLITZ_HEAVY', riskId: 'AGGRESSIVE', starTargetId: 'qb1',
  });

  fireEvent.click(view.getByRole('button', { name: /Smashmouth/ }));
  expect(actions.updateStrategy).toHaveBeenLastCalledWith({ offSchemeId: 'SMASHMOUTH', defSchemeId: 'COVER_2' });
  fireEvent.click(view.getByRole('button', { name: /3-4 Blitz/ }));
  expect(actions.updateStrategy).toHaveBeenLastCalledWith({ offSchemeId: 'SMASHMOUTH', defSchemeId: 'BLITZ_34' });
  expect(actions.updateStrategy).toHaveBeenCalledTimes(2);

  fireEvent.click(view.getByRole('button', { name: 'Apply Changes' }));
  expect(actions.updateStrategy).toHaveBeenCalledTimes(3);
  expect(actions.updateStrategy).toHaveBeenLastCalledWith({ offSchemeId: 'SMASHMOUTH', defSchemeId: 'BLITZ_34' });
});

it('drops the Plan, Risk and Star controls', () => {
  const { view } = renderPanel({});
  expect(view.container.querySelectorAll('select')).toHaveLength(0);
  expect(view.container.textContent).not.toMatch(/Offensive Plan|Defensive Plan|Risk Profile|Focal Point|target share/i);
});

it('links to the Game Plan tab through the dashboard sub-tab', () => {
  const openTab = vi.fn();
  const actions = { updateStrategy: vi.fn() };
  const view = render(
    <>
      <button type="button" data-testid={subTabTestId('Game Plan')} onClick={openTab}>Plan</button>
      <StrategyPanel league={{ userTeamId: 1, teams: [{ id: 1, strategies: {} }] }} actions={actions} />
    </>,
  );
  expect(view.getByTestId('strategy-game-plan-callout').textContent).toMatch(/run \/ pass balance, aggression, pass depth and blitz rate/);
  fireEvent.click(view.getByRole('button', { name: 'Open Game Plan' }));
  expect(openTab).toHaveBeenCalledTimes(1);
  expect(actions.updateStrategy).not.toHaveBeenCalled();
});

it('does not throw when actions.updateStrategy is unavailable', () => {
  const { view } = renderPanel({}, { updateStrategy: undefined });
  // React reports uncaught handler/effect errors to window rather than to fireEvent.
  const onError = vi.fn((event) => event.preventDefault());
  window.addEventListener('error', onError);
  try {
    expect(() => {
      fireEvent.click(view.getByRole('button', { name: /Smashmouth/ }));
      fireEvent.click(view.getByRole('button', { name: 'Apply Changes' }));
    }).not.toThrow();
  } finally {
    window.removeEventListener('error', onError);
  }
  expect(onError).not.toHaveBeenCalled();
  expect(view.getByRole('button', { name: /Smashmouth/ }).className).toContain('btn-primary');
});
