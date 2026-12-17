import { describe, it, expect } from 'vitest';
import { buildCanonicalEventsFromRichSummary } from '../weekSimulationBridge.ts';

describe('canonical drive events for missed field goals', () => {
  it('emits an explicit missed field goal event without consuming a scoring entry', () => {
    const events = buildCanonicalEventsFromRichSummary({
      gameId: 'g-missed', homeTeamId: 1, awayTeamId: 2, homeScore: 3, awayScore: 0,
      driveSummary: [
        { drive: 1, team: 'home', result: 'MissedFG', yards: 40, plays: 8, topSeconds: 240 },
        { drive: 2, team: 'away', result: 'Punt', yards: 3, plays: 3, topSeconds: 90 },
        { drive: 3, team: 'home', result: 'FG', yards: 45, plays: 9, topSeconds: 260 },
      ],
      scoringSummary: [
        { id: 's0', quarter: 2, clock: '1:00', teamId: 1, teamAbbr: 'Home', type: 'Field Goal', scoreType: 'field_goal', points: 3, text: 'Home cashes in a field goal.', scoreAfter: { home: 3, away: 0 } },
      ],
    } as any);
    const drives = events.filter((e: any) => String(e.eventId).includes(':drive:'));
    expect(drives[0]).toMatchObject({ eventType: 'missed_field_goal', points: 0, scoringTeamId: null, text: 'Home drive ends with a missed field goal.' });
    expect(drives[0].eventType).not.toBe('punt');
    expect(drives[0].eventType).not.toBe('failed_conversion');
    expect(drives[1]).toMatchObject({ eventType: 'punt' });
    // The later made FG still receives the only scoring entry.
    expect(drives[2]).toMatchObject({ eventType: 'field_goal', points: 3, scoreAfter: { home: 3, away: 0 } });
  });
});
