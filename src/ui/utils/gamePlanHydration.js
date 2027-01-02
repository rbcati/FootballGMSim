import { normalizeBlitzFrequency } from '../../core/sim/gamePlanMultipliers.ts';

const GAME_PLAN_DEFAULTS = Object.freeze({
  runPassBalance: 50,
  aggressionLevel: 50,
  deepShortBalance: 50,
  blitzFrequency: 30,
  kickReturn: 'balanced',
  puntReturn: 'balanced',
  coverage: 'balanced',
});

/**
 * The plan to show for a league, field by field. The worker's saved plan is the
 * one games use, so it always wins; the local copy only fills fields the save
 * does not have.
 */
export function resolveGamePlanForLeague({ scopedPlan, persistedPlan, modelSummary } = {}) {
  const scoped = scopedPlan && typeof scopedPlan === 'object' ? scopedPlan : {};
  const persisted = persistedPlan && typeof persistedPlan === 'object' ? persistedPlan : {};
  const model = modelSummary && typeof modelSummary === 'object' ? modelSummary : {};
  const resolve = (field) => persisted[field] ?? scoped[field] ?? model[field] ?? GAME_PLAN_DEFAULTS[field];

  return {
    runPassBalance: resolve('runPassBalance'),
    aggressionLevel: resolve('aggressionLevel'),
    deepShortBalance: resolve('deepShortBalance'),
    blitzFrequency: normalizeBlitzFrequency(resolve('blitzFrequency')),
    kickReturn: resolve('kickReturn'),
    puntReturn: resolve('puntReturn'),
    coverage: resolve('coverage'),
  };
}
