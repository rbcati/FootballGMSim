// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import StrategyPanel from './StrategyPanel.jsx';

afterEach(cleanup);

const players = [{ id: 'qb1', name: 'Test Passer', pos: 'QB', ovr: 88 }];

function renderPanel(strategies, actionOverrides = {}) {
  const actions = {
    getRoster: vi.fn(async () => ({ payload: { players } })),
    updateStrategy: vi.fn(),
    ...actionOverrides,
  };
  const view = render(<StrategyPanel league={{ userTeamId: 1, teams: [{ id: 1, strategies }] }} actions={actions} />);
  const selectWithOption = (value) => view.container.querySelector(`option[value="${value}"]`).closest('select');
  return { view, actions, selectWithOption };
}

it('selects legacy scheme labels while leaving stored identifiers intact', async () => {
  const strategies = Object.freeze({ offSchemeId: 'Vertical', defSchemeId: '3-4 Blitz' });
  const { view, actions } = renderPanel(strategies);
  expect(view.getByRole('button', { name: /Vertical \/ Air Raid/ }).className).toContain('btn-primary');
  expect(view.getByRole('button', { name: /3-4 Blitz/ }).className).toContain('btn-primary');
  await view.findByRole('option', { name: /Test Passer/ });
  expect(actions.updateStrategy).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole('button', { name: /Smashmouth/ }));
  await waitFor(() => expect(actions.updateStrategy).toHaveBeenCalledWith(expect.objectContaining({
    offSchemeId: 'SMASHMOUTH', defSchemeId: '3-4 Blitz',
  })));
  expect(strategies).toEqual({ offSchemeId: 'Vertical', defSchemeId: '3-4 Blitz' });
});

it('sends every Strategy tab field to actions.updateStrategy', async () => {
  const strategies = {
    offPlanId: 'BALANCED', defPlanId: 'BALANCED', riskId: 'BALANCED', starTargetId: null,
    offSchemeId: 'WEST_COAST', defSchemeId: 'COVER_2',
  };
  const { view, actions, selectWithOption } = renderPanel(strategies);
  await view.findByRole('option', { name: /Test Passer/ });

  // Each edit auto-saves the full payload, carrying the earlier edits with it.
  const expected = { ...strategies };
  const expectSaved = (change) => {
    Object.assign(expected, change);
    expect(actions.updateStrategy).toHaveBeenLastCalledWith(expected);
  };

  fireEvent.click(view.getByRole('button', { name: /Smashmouth/ }));
  expectSaved({ offSchemeId: 'SMASHMOUTH' });
  fireEvent.click(view.getByRole('button', { name: /3-4 Blitz/ }));
  expectSaved({ defSchemeId: 'BLITZ_34' });
  fireEvent.change(selectWithOption('AGGRESSIVE_PASSING'), { target: { value: 'AGGRESSIVE_PASSING' } });
  expectSaved({ offPlanId: 'AGGRESSIVE_PASSING' });
  fireEvent.change(selectWithOption('BLITZ_HEAVY'), { target: { value: 'BLITZ_HEAVY' } });
  expectSaved({ defPlanId: 'BLITZ_HEAVY' });
  fireEvent.change(selectWithOption('AGGRESSIVE'), { target: { value: 'AGGRESSIVE' } });
  expectSaved({ riskId: 'AGGRESSIVE' });
  fireEvent.change(selectWithOption('qb1'), { target: { value: 'qb1' } });
  expectSaved({ starTargetId: 'qb1' });
  expect(actions.updateStrategy).toHaveBeenCalledTimes(6);

  fireEvent.click(view.getByRole('button', { name: 'Apply Changes' }));
  expect(actions.updateStrategy).toHaveBeenCalledTimes(7);
  expectSaved({});

  // The worker clears the star target only when it receives an explicit null.
  fireEvent.change(selectWithOption('qb1'), { target: { value: '' } });
  expectSaved({ starTargetId: null });
});

it('does not throw when actions.updateStrategy is unavailable', async () => {
  const { view } = renderPanel({}, { updateStrategy: undefined });
  await view.findByRole('option', { name: /Test Passer/ });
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
