/**
 * Current free-agency day for the Free Agency screen.
 *
 * The authoritative counter is the league's `freeAgencyState` (worker meta),
 * which every STATE_UPDATE carries. The screen's own GET_FREE_AGENTS reply
 * (`faDay` / `faMaxDays`) is only a fallback for the moment before the league
 * state has hydrated: it is refetched after a day advance, so preferring it
 * would leave the label one day behind until that reply lands.
 *
 * After the final day the worker stores `day = maxDays + 1`; the label never
 * reads past the last day.
 *
 * @param {{ leagueFaState?: { day?: number, maxDays?: number } | null,
 *           faState?: { faDay?: number, faMaxDays?: number } | null }} input
 * @returns {{ day: number, maxDays: number }}
 */
export function resolveFreeAgencyDayView({ leagueFaState = null, faState = null } = {}) {
  const positive = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : null;
  };
  const maxDays = positive(leagueFaState?.maxDays) ?? positive(faState?.faMaxDays) ?? 5;
  const rawDay = positive(leagueFaState?.day) ?? positive(faState?.faDay) ?? 1;
  return { day: Math.min(rawDay, maxDays), maxDays };
}
