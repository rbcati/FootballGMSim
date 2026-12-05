// Scoped persistence for explicit user dismissals of one-time modals.
//
// Keys:
//   dismissed:season-complete:<leagueId>:<season>
//   dismissed:update-notes:<appVersion>
//
// A dismissal is recorded ONLY when the user dismisses (never on mount/open).
// localStorage gives durable persistence across reloads; when it is missing or
// throws (private mode, quota, sandboxed iframe), an in-memory Set keeps the
// dismissal for the rest of this page session only.

const memoryDismissals = new Set();

export const DISMISSAL_PREFIX = 'dismissed';

/** Normalize one key part; null for missing/invalid values ("undefined", "", NaN…). */
export function normalizeKeyPart(value) {
  if (value == null) return null;
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  const text = String(value).trim();
  if (!text || ['undefined', 'null', 'nan'].includes(text.toLowerCase())) return null;
  return encodeURIComponent(text);
}

/** Key for a league's Season Complete splash, or null when it cannot be scoped. */
export function seasonCompleteDismissalKey(leagueId, season) {
  const league = normalizeKeyPart(leagueId);
  const seasonPart = normalizeKeyPart(season);
  if (!league || !seasonPart) return null;
  return `${DISMISSAL_PREFIX}:season-complete:${league}:${seasonPart}`;
}

/** Key for an app version's Update Notes, or null for a missing version. */
export function updateNotesDismissalKey(appVersion) {
  const version = normalizeKeyPart(appVersion);
  if (!version) return null;
  return `${DISMISSAL_PREFIX}:update-notes:${version}`;
}

function getStorage() {
  try {
    const storage = globalThis.localStorage;
    return storage ?? null;
  } catch {
    return null;
  }
}

export function isDismissed(key) {
  if (!key) return false;
  if (memoryDismissals.has(key)) return true;
  const storage = getStorage();
  if (!storage) return false;
  try {
    return storage.getItem(key) === '1';
  } catch {
    return false;
  }
}

/** Record an explicit dismissal. Returns 'storage' or 'memory' (where it was kept). */
export function markDismissed(key) {
  if (!key) return null;
  memoryDismissals.add(key);
  const storage = getStorage();
  if (!storage) return 'memory';
  try {
    storage.setItem(key, '1');
    return 'storage';
  } catch {
    return 'memory';
  }
}

/** Test helper: forget in-memory dismissals (simulates a fresh page session). */
export function resetMemoryDismissals() {
  memoryDismissals.clear();
}
