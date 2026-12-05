/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isDismissed,
  markDismissed,
  normalizeKeyPart,
  resetMemoryDismissals,
  seasonCompleteDismissalKey,
  updateNotesDismissalKey,
} from './dismissalStore.js';

describe('dismissal keys', () => {
  it('builds the documented key shapes', () => {
    expect(seasonCompleteDismissalKey('lg_1', 2026)).toBe('dismissed:season-complete:lg_1:2026');
    expect(updateNotesDismissalKey('1.2.1')).toBe('dismissed:update-notes:1.2.1');
  });

  it('never produces keys from missing or invalid parts', () => {
    for (const bad of [undefined, null, '', '  ', 'undefined', 'null', 'NaN', Number.NaN]) {
      expect(normalizeKeyPart(bad)).toBeNull();
      expect(seasonCompleteDismissalKey(bad, 2026)).toBeNull();
      expect(seasonCompleteDismissalKey('lg_1', bad)).toBeNull();
      expect(updateNotesDismissalKey(bad)).toBeNull();
    }
  });

  it('separates leagues at the same season, and seasons in the same league', () => {
    const a = seasonCompleteDismissalKey('lg_a', 2026);
    expect(a).not.toBe(seasonCompleteDismissalKey('lg_b', 2026));
    expect(a).not.toBe(seasonCompleteDismissalKey('lg_a', 2027));
  });

  it('escapes key separators inside ids', () => {
    expect(seasonCompleteDismissalKey('a:b', 1)).toBe('dismissed:season-complete:a%3Ab:1');
  });
});

describe('dismissal persistence', () => {
  beforeEach(() => {
    localStorage.clear();
    resetMemoryDismissals();
  });
  afterEach(() => vi.restoreAllMocks());

  it('is durable through localStorage (survives a new page session)', () => {
    const key = seasonCompleteDismissalKey('lg_1', 2026);
    expect(isDismissed(key)).toBe(false);
    expect(markDismissed(key)).toBe('storage');
    resetMemoryDismissals(); // simulate reload
    expect(isDismissed(key)).toBe(true);
    expect(localStorage.getItem(key)).toBe('1');
  });

  it('falls back to session-only memory when localStorage throws', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('QuotaExceeded'); });
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('SecurityError'); });
    const key = updateNotesDismissalKey('9.9.9');
    expect(isDismissed(key)).toBe(false);
    expect(markDismissed(key)).toBe('memory');
    expect(isDismissed(key)).toBe(true); // same session
    resetMemoryDismissals(); // reload: memory fallback is not durable
    expect(isDismissed(key)).toBe(false);
  });

  it('ignores null keys', () => {
    expect(markDismissed(null)).toBeNull();
    expect(isDismissed(null)).toBe(false);
  });
});
