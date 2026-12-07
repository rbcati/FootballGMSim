import { describe, it, expect } from 'vitest';
import { deriveTeamCapSnapshot } from './numberFormatting.js';

describe('deriveTeamCapSnapshot', () => {
  it('derives stable cap totals from shared fields', () => {
    // Canonical worker fields: capRoom = capTotal - capUsed, dead money inside capUsed.
    const team = { capTotal: 300, capUsed: 248.6, capRoom: 51.4, deadCap: 12.4 };
    const snap = deriveTeamCapSnapshot(team);
    expect(snap.isAvailable).toBe(true);
    expect(snap.capTotal).toBe(300);
    expect(snap.capUsed).toBe(248.6);
    expect(snap.capRoom).toBeCloseTo(51.4, 4);
    expect(snap.activeCap).toBeCloseTo(236.2, 4);
  });

  it('does not fabricate capUsed from capRoom when capUsed is missing', () => {
    // Previously capUsed was back-filled as capTotal - capRoom; a partial
    // snapshot is now reported as unavailable instead.
    const team = { capTotal: 300, capRoom: 24.2, deadCap: 5 };
    const snap = deriveTeamCapSnapshot(team);
    expect(snap.isAvailable).toBe(false);
    expect(snap.capUsed).toBeNull();
    expect(snap.capRoom).toBeCloseTo(24.2, 4);
  });
});
