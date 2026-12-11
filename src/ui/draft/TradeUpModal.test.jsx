import React from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToString } from "react-dom/server";
import { TradeUpModal } from "./TradeUpModal.jsx";

const currentPick = { overall: 12, teamAbbr: "SF", teamId: 2, round: 1 };
const league = { year: 2025, userTeamId: 1 };
const actions = { getRoster: vi.fn(async () => ({ payload: { players: [] } })), submitTrade: vi.fn() };

describe("TradeUpModal", () => {
  it("renders trade modal header without crashing", () => {
    const html = renderToString(
      <TradeUpModal currentPick={currentPick} league={league} actions={actions} onClose={() => {}} onTradeComplete={() => {}} />,
    );
    // React 18 SSR adds <!-- --> between adjacent text and expression nodes
    expect(html).toContain("Trade for Pick");
    expect(html).toContain("SF");
    expect(html).toContain("Propose Trade");
    expect(html).toContain("Offer Draft Picks");
  });

  it("offers only the user's real tradable picks (no fabricated ids) and shows an empty state", () => {
    const withPicks = {
      ...league,
      teams: [{
        id: 1,
        picks: [
          { id: "pk-2026-r1", season: 2026, round: 1, tradable: true },
          { id: "pk-2025-r2", season: 2025, round: 2, tradable: false, untradableReason: "past_season" },
          { id: "pk-2025-r3", season: 2025, round: 3, tradable: false, untradableReason: "used_in_draft" },
        ],
      }],
    };
    const html = renderToString(
      <TradeUpModal currentPick={{ ...currentPick, inventoryPickId: "sf-r1" }} league={withPicks} actions={actions} onClose={() => {}} />,
    );
    expect(html).toContain("trade-up-pick-pk-2026-r1");
    expect(html).not.toContain("pk-2025-r2");
    expect(html).not.toContain("pk-2025-r3");
    expect(html).not.toContain("up_");
    expect(html).toContain("Offer Players");

    const empty = renderToString(
      <TradeUpModal currentPick={{ ...currentPick, inventoryPickId: "sf-r1" }} league={{ ...league, teams: [{ id: 1, picks: [{ id: "x", season: 2024, round: 1, tradable: false }] }] }} actions={actions} onClose={() => {}} />,
    );
    expect(empty).toContain("trade-up-no-tradable-picks");
    expect(empty).toContain("used and past-season picks can");
  });
});
