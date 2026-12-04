/**
 * A START_DRAFT timeout banner does not outlive the draft (PR #1809 playtest
 * item 3): the UI request can time out while the worker still builds the
 * draft; once the league shows the draft started or the phase moved on, the
 * "Request timed out: START_DRAFT" error is stale and is cleared.
 */
import { describe, expect, it } from 'vitest';
import { workerReducer, INITIAL_WORKER_STATE, clearResolvedDraftTimeout } from '../../src/ui/hooks/useWorker.js';

const TIMEOUT = 'Request timed out: START_DRAFT. Please retry.';

describe('START_DRAFT timeout banner', () => {
  it('stays while the draft has not started', () => {
    expect(clearResolvedDraftTimeout(TIMEOUT, { phase: 'draft', draftStarted: false })).toBe(TIMEOUT);
  });

  it('clears once the worker shows the draft started or the league moved past it', () => {
    expect(clearResolvedDraftTimeout(TIMEOUT, { phase: 'draft', draftStarted: true })).toBeNull();
    expect(clearResolvedDraftTimeout(TIMEOUT, { phase: 'preseason', draftStarted: false })).toBeNull();
    expect(clearResolvedDraftTimeout('Worker timeout while handling START_DRAFT', { phase: 'draft', draftStarted: true })).toBeNull();
  });

  it('never clears an unrelated error', () => {
    expect(clearResolvedDraftTimeout('Roster minimum not met (52/53).', { phase: 'preseason' })).toBe('Roster minimum not met (52/53).');
    expect(clearResolvedDraftTimeout('Request timed out: SIM_TO_PHASE. Please retry.', { phase: 'preseason' })).toBe('Request timed out: SIM_TO_PHASE. Please retry.');
  });

  it('the reducer drops the stale banner on the next state from the worker', () => {
    const base = { ...INITIAL_WORKER_STATE, league: { phase: 'draft', draftStarted: false }, error: TIMEOUT };
    const stillPending = workerReducer(base, { type: 'STATE_UPDATE', payload: { week: 1 } });
    expect(stillPending.error).toBe(TIMEOUT);
    const started = workerReducer(base, { type: 'STATE_UPDATE', payload: { draftStarted: true } });
    expect(started.error).toBeNull();
    const rolled = workerReducer(base, { type: 'FULL_STATE', payload: { phase: 'preseason', draftStarted: false } });
    expect(rolled.error).toBeNull();
  });
});
