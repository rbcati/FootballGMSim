import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { optimizeAiDepthChart, repairDepthChart } from '../../src/core/roster/depthChartManager.ts';
import { cache } from '../../src/db/cache.js';

const mk = (id, pos, ovr, extra = {}) => ({ id, pos, ovr, name: `p${id}`, teamId: 1, ...extra });

describe('PR H: AI depth-chart optimization', () => {
  it('repair alone never re-ranks (the defect): the 85 QB stays off the chart', () => {
    const roster = [mk(1, 'QB', 69), mk(2, 'QB', 55), mk(3, 'QB', 85), mk(4, 'K', 70), mk(5, 'P', 70)];
    const repaired = repairDepthChart({ id: 1, roster, depthChart: { QB: [1, 2] } }, { isAI: true, phase: 'regular' });
    expect(repaired.repairedAssignments.QB).toEqual([1, 2]);
  });

  it('promotes the 85 OVR QB over the 69 OVR incumbent (Probe 3 roster)', () => {
    const roster = [mk(1, 'QB', 69), mk(2, 'QB', 55), mk(3, 'QB', 85), mk(4, 'K', 70), mk(5, 'P', 70)];
    const result = optimizeAiDepthChart({ id: 1, roster, depthChart: { QB: [1, 2] } });
    expect(result.modified).toBe(true);
    expect(result.assignments.QB[0]).toBe(3);
    expect(result.promotions[0]).toMatchObject({ rowKey: 'QB', playerId: 3, displacedId: 1 });
  });

  it('a 71 OVR challenger does NOT unseat a 69 OVR incumbent (< 3 margin)', () => {
    const roster = [mk(1, 'QB', 69), mk(2, 'QB', 55), mk(3, 'QB', 71)];
    const result = optimizeAiDepthChart({ id: 1, roster, depthChart: { QB: [1, 2] } });
    expect(result.assignments.QB[0]).toBe(1);
  });

  it('a challenger exactly 3 OVR better does take over', () => {
    const roster = [mk(1, 'QB', 69), mk(2, 'QB', 55), mk(3, 'QB', 72)];
    expect(optimizeAiDepthChart({ id: 1, roster, depthChart: { QB: [1, 2] } }).assignments.QB[0]).toBe(3);
  });

  it('demotes an injured starter immediately, whatever the OVR gap', () => {
    const roster = [mk(1, 'QB', 80, { injuryWeeksRemaining: 4 }), mk(2, 'QB', 70), mk(3, 'QB', 60)];
    const result = optimizeAiDepthChart({ id: 1, roster, depthChart: { QB: [1, 2, 3] } });
    expect(result.assignments.QB[0]).toBe(2);
    expect(result.assignments.QB.at(-1)).toBe(1);
  });

  it('does not raid players assigned to another row', () => {
    const roster = [mk(1, 'QB', 60), mk(2, 'QB', 90), mk(3, 'WR', 70)];
    // QB 2 sits in an unrelated row entry; the QB row must not steal him
    const result = optimizeAiDepthChart({ id: 1, roster, depthChart: { QB: [1], RS: [2] } });
    expect(result.assignments.QB).toEqual([1]);
  });

  it('is a no-op for an already-optimal chart', () => {
    const roster = [mk(1, 'QB', 85), mk(2, 'QB', 70)];
    expect(optimizeAiDepthChart({ id: 1, roster, depthChart: { QB: [1, 2] } }).modified).toBe(false);
  });
});

describe('PR H: stale depth slots clear on a team change', () => {
  const seed = (extra = {}) => cache.setPlayer({ id: 'qb-x', teamId: 5, pos: 'QB', ovr: 88, depthOrder: 1, depthChart: { rowKey: 'QB', order: 1, role: 'starter' }, status: 'active', ...extra });

  it('clears depthOrder/depthChart when a player signs elsewhere', () => {
    seed();
    cache.updatePlayer('qb-x', { teamId: 9 });
    expect(cache.getPlayer('qb-x')).toMatchObject({ teamId: 9, depthOrder: 0, depthChart: null });
  });

  it('clears on release to free agency', () => {
    seed();
    cache.updatePlayer('qb-x', { teamId: null, status: 'free_agent' });
    expect(cache.getPlayer('qb-x')).toMatchObject({ depthOrder: 0, depthChart: null });
  });

  it('keeps the slot when the team does not change', () => {
    seed();
    cache.updatePlayer('qb-x', { ovr: 90 });
    cache.updatePlayer('qb-x', { teamId: '5' });
    expect(cache.getPlayer('qb-x')).toMatchObject({ depthOrder: 1 });
  });

  it('honours an explicit depth assignment written with the move', () => {
    seed();
    cache.updatePlayer('qb-x', { teamId: 9, depthOrder: 2, depthChart: { rowKey: 'QB', order: 2, role: 'backup' } });
    expect(cache.getPlayer('qb-x')).toMatchObject({ teamId: 9, depthOrder: 2 });
  });
});
