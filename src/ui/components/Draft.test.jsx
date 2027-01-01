import React from "react";
import { describe, expect, it } from "vitest";
import { renderToString } from "react-dom/server";
import Draft, { normalizeIncomingDraftState } from "./Draft.jsx";
import DraftBigBoard from "./DraftBigBoard.jsx";

describe("Draft safeguards", () => {
  it("normalizes incomplete draft payloads", () => {
    const normalized = normalizeIncomingDraftState({ currentPickIndex: 1, notStarted: false });
    expect(normalized.prospects).toEqual([]);
    expect(normalized.completedPicks).toEqual([]);
    expect(normalized.upcomingPicks).toEqual([]);
    expect(normalized.totalPicks).toBe(0);
  });

  it("renders draft shell without crashing for offseason flow", () => {
    const html = renderToString(
      <Draft
        league={{ year: 2026, userTeamId: 1, teams: [] }}
        actions={{ getDraftState: async () => ({ payload: null }) }}
        onNavigate={() => {}}
      />,
    );
    expect(html).toContain("NFL Draft");
  });
});

describe("DraftBigBoard", () => {
  it("renders board controls and class identity", () => {
    const html = renderToString(
      <DraftBigBoard
        league={{ userTeamId: 1, teams: [{ id: 1, roster: [] }], draftClass: [{ id: 1, name: 'A', pos: 'QB' }], draftState: { picks: [] } }}
      />,
    );
    expect(html).toContain("Board Controls");
    expect(html).toContain("Class:");
    expect(html).toContain("draft-board-scouting-inline");
  });

  describe('pick assets and labels (Buffalo, team 0)', () => {
    const pick = (id, round, season, currentOwner = 0, originalOwner = 0) => ({ id, round, season, currentOwner, originalOwner });
    const board = (extra = {}) => renderToString(
      <DraftBigBoard
        league={{
          year: 2026, userTeamId: 0, phase: 'regular', draftClass: [{ id: 1, name: 'A', pos: 'QB', ovr: 90, potential: 95, projectedRound: 1 }],
          teams: [{ id: 0, roster: [], picks: [pick('a', 1, 2026), pick('b', 3, 2026, 0, 5), pick('c', 2, 2027), pick('d', 4, 2026, 7)] }],
          ...extra,
        }}
      />,
    ).replaceAll('<!-- -->', '');
    const assets = (html) => html.slice(html.indexOf('Pick Assets'));

    it.each([['no draft state', {}], ['an empty draft state', { draftState: { picks: [] } }]])('lists only the picks owned this season with %s', (_label, extra) => {
      const html = board(extra);
      expect(html).not.toContain('No user picks');
      expect(assets(html).match(/R\d[^·]*·/g)).toEqual(['R1 ·', 'R3 ·']);
      expect(html).toContain('<div>Next pick</div><strong>R1</strong>');
    });

    it('uses the live draft picks, with their slots, once the draft has them', () => {
      const html = board({ draftState: { picks: [{ id: 'x', round: 1, pick: 12, teamId: 0 }, { id: 'y', round: 1, pick: 13, teamId: 1 }] } });
      expect(assets(html)).toContain('R1 Pick 12');
      expect(assets(html)).not.toContain('Pick 13');
    });

    it('shows readable filter and sort names, never the raw keys', () => {
      const text = board().replace(/<[^>]+>/g, ' ');
      for (const label of ['Starter path', 'Team need', 'Board rank', 'Scouting confidence']) expect(text).toContain(label);
      expect(text).not.toMatch(/\b[a-z]+_[a-z]+\b/);
    });
  });
});
