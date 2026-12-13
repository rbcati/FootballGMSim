/** @vitest-environment jsdom */
/**
 * PR F — Draft Room regressions:
 *  - ScoutBadge printed "Scout range NaN–NaN OVR" (grade F) for string ids;
 *  - Auto-Pick (and search / sort) reset when league.draftStarted flipped
 *    false → true after the first pick, because the board was unmounted;
 *  - Auto-Pick stalled on a rejected pick, and an all-hiding filter looked
 *    like a stall.
 */
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { renderToString } from "react-dom/server";

vi.mock("../components/PlayerProfile", () => ({ default: () => null }));
vi.mock("../utils/playerCompare.js", () => ({
  usePlayerCompare: () => ({
    compareIds: [],
    setCompareIds: vi.fn(),
    showComparison: false,
    setShowComparison: vi.fn(),
    toggleCompare: vi.fn(),
    comparePlayerA: null,
    comparePlayerB: null,
  }),
}));

import Draft from "../components/Draft.jsx";
import { ScoutBadge } from "./ScoutBadge.jsx";
import { DraftLeftPanel } from "./DraftLeftPanel.jsx";
import { useDraftBoard } from "./useDraftBoard.js";
import { DRAFT_ROOM_PHASES } from "./draftShared.js";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

// Base-36 ids, as Utils.id() makes them.
const prospects = Array.from({ length: 6 }, (_, i) => ({
  id: `0uc1tm${i}ek12${i}`,
  name: `Prospect ${i}`,
  pos: "WR",
  age: 21 + (i % 2),
  ovr: 80 - i,
}));

const draftStateFor = ({ userOnClock, overall, remaining, completed = [] }) => ({
  notStarted: false,
  prospects: remaining,
  completedPicks: completed,
  upcomingPicks: [],
  currentPick: { overall, round: 1, pickInRound: overall, teamId: userOnClock ? 1 : 2, teamAbbr: userOnClock ? "AAA" : "BBB", isUser: userOnClock },
  isUserPick: userOnClock,
  isDraftComplete: false,
  totalPicks: 10,
  currentPickIndex: overall - 1,
  userBigBoard: [],
});

describe("ScoutBadge", () => {
  const scoutRange = () => screen.getByTestId("scout-badge").getAttribute("title");

  it("prints the worker's fogged scouting range", () => {
    render(<ScoutBadge player={{ id: "0uc1tmuek127", pos: "WR", ovr: 74, scoutingReport: { low: 68, high: 79 } }} team={{ id: 1 }} />);
    expect(scoutRange()).toContain("Scout range: 68–79 OVR");
  });

  it("never prints NaN for a string-id prospect without a worker range", () => {
    render(<ScoutBadge player={{ id: "0uc1tmuek127", pos: "WR", ovr: 74 }} team={{ id: 1 }} />);
    expect(scoutRange()).toMatch(/Scout range: \d+–\d+ OVR/);
    expect(scoutRange()).not.toContain("NaN");
    expect(screen.getByTestId("scout-badge").textContent).not.toBe("F");
  });

  it("shows — when the prospect has no overall", () => {
    render(<ScoutBadge player={{ id: "0uc1tmuek127", pos: "WR" }} team={{ id: 1 }} />);
    expect(scoutRange()).toContain("Scout range: — OVR");
    expect(screen.getByTestId("scout-badge").textContent).toBe("—");
  });
});

describe("<Draft> keeps Auto-Pick, search and sort across draftStarted false → true", () => {
  it("does not remount the board after the first pick", async () => {
    let league = { phase: "draft", draftStarted: false, userTeamId: 1, teams: [{ id: 1, abbr: "AAA" }, { id: 2, abbr: "BBB" }], franchiseChronicle: [] };
    const afterPick = draftStateFor({
      userOnClock: false,
      overall: 2,
      remaining: prospects.slice(1),
      completed: [{ overall: 1, round: 1, teamId: 1, playerId: prospects[0].id, playerName: prospects[0].name, playerOvr: 80 }],
    });
    const actions = {
      startDraft: vi.fn(async () => ({ payload: draftStateFor({ userOnClock: true, overall: 1, remaining: prospects }) })),
      getDraftState: vi.fn(async () => ({ payload: draftStateFor({ userOnClock: true, overall: 1, remaining: prospects }) })),
      makeDraftPick: vi.fn(async () => ({ payload: afterPick })),
      simDraftPick: vi.fn(async () => new Promise(() => {})),
      updateFranchiseChronicle: vi.fn(async () => ({})),
    };

    const ui = render(<Draft league={league} actions={actions} />);
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const getDraftStateCalls = actions.getDraftState.mock.calls.length;

    // Narrow the table and flip the OVR ("GRADE") sort before Auto-Pick takes the pick.
    fireEvent.change(screen.getByPlaceholderText("Search name…"), { target: { value: "Prospect" } });
    const firstRowName = () => ui.container.querySelector("tbody tr")?.textContent ?? "";
    expect(firstRowName()).toContain("Prospect 5"); // default GRADE order
    fireEvent.click(within(ui.container.querySelector("thead")).getByText("GRADE"));
    expect(firstRowName()).toContain("Prospect 0"); // flipped

    const autoPick = () => ui.container.querySelector("label input[type=checkbox]");
    await act(async () => { fireEvent.click(autoPick()); await new Promise((r) => setTimeout(r, 0)); });
    // Auto-Pick takes the best prospect on the full board, not the sorted table's first row.
    expect(actions.makeDraftPick).toHaveBeenCalledTimes(1);
    expect(actions.makeDraftPick).toHaveBeenCalledWith(prospects[0].id, { auto: true });

    // The worker's STATE_UPDATE after START_DRAFT / the pick: draftStarted flips.
    league = { ...league, draftStarted: true, franchiseChronicle: [{ id: "x" }] };
    await act(async () => { ui.rerender(<Draft league={league} actions={actions} />); await new Promise((r) => setTimeout(r, 0)); });

    expect(autoPick()).not.toBeNull();
    expect(autoPick().checked).toBe(true);
    expect(screen.getByPlaceholderText("Search name…").value).toBe("Prospect");
    // Still the flipped order (Prospect 0 is drafted); a reset would show Prospect 5.
    expect(firstRowName()).toContain("Prospect 1");
    expect(actions.getDraftState.mock.calls.length).toBe(getDraftStateCalls);
  });
});

describe("useDraftBoard Auto-Pick", () => {
  const league = { userTeamId: 1, teams: [] };
  const onClock = draftStateFor({ userOnClock: true, overall: 7, remaining: prospects });

  it("sends one pick per slot while a pick is in flight", async () => {
    const onDraftPlayer = vi.fn(() => new Promise(() => {}));
    const { result, rerender } = renderHook((props) => useDraftBoard(props), {
      initialProps: { draftState: onClock, onDraftPlayer, onSimToMyPick: vi.fn(), league },
    });
    await act(async () => { result.current.setUserAutoPick(true); });
    // Equivalent state objects (e.g. a STATE_UPDATE echo) must not re-fire it.
    rerender({ draftState: { ...onClock, prospects: [...prospects] }, onDraftPlayer, onSimToMyPick: vi.fn(), league });
    rerender({ draftState: { ...onClock, prospects: [...prospects] }, onDraftPlayer, onSimToMyPick: vi.fn(), league });
    await act(async () => { await Promise.resolve(); });
    expect(onDraftPlayer).toHaveBeenCalledTimes(1);
    expect(onDraftPlayer).toHaveBeenCalledWith(prospects[0].id, { auto: true });
  });

  it("turns itself off with the reason and resumes the pick clock when a pick is rejected", async () => {
    vi.useFakeTimers();
    const onDraftPlayer = vi.fn(async () => ({ ok: false, error: "Roster is full (90 players)" }));
    const { result } = renderHook((props) => useDraftBoard(props), {
      initialProps: { draftState: onClock, onDraftPlayer, onSimToMyPick: vi.fn(), league },
    });
    await act(async () => { result.current.setUserAutoPick(true); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(onDraftPlayer).toHaveBeenCalledTimes(1);
    expect(result.current.userAutoPick).toBe(false);
    expect(result.current.autoPickStatusMessage).toContain("pick #7");
    expect(result.current.autoPickStatusMessage).toContain("Roster is full (90 players)");
    expect(result.current.pickClock).toBe(90);
    await act(async () => { vi.advanceTimersByTime(3000); });
    expect(result.current.pickClock).toBeLessThan(90);
    // No retry storm: the rejected slot is not re-sent.
    expect(onDraftPlayer).toHaveBeenCalledTimes(1);

    // Re-enabling clears the message and tries again.
    await act(async () => { result.current.setUserAutoPick(true); });
    await act(async () => { await Promise.resolve(); });
    expect(onDraftPlayer).toHaveBeenCalledTimes(2);
  });

  it("flags a filter that hides every prospect and still picks from the full board", async () => {
    const onDraftPlayer = vi.fn(async () => ({ ok: true }));
    const { result } = renderHook((props) => useDraftBoard(props), {
      initialProps: { draftState: onClock, onDraftPlayer, onSimToMyPick: vi.fn(), league },
    });
    await act(async () => { result.current.setNameFilter("ZZZZ"); });
    expect(result.current.sortedProspects).toEqual([]);
    expect(result.current.filtersHideAllProspects).toBe(true);

    await act(async () => { result.current.setUserAutoPick(true); });
    await act(async () => { await Promise.resolve(); });
    expect(onDraftPlayer).toHaveBeenCalledWith(prospects[0].id, { auto: true });
  });
});

describe("DraftLeftPanel Auto-Pick status", () => {
  const baseProps = {
    isDraftComplete: false,
    isUserPick: true,
    currentPick: { teamAbbr: "AAA", teamName: "A Team", round: 1, overall: 7 },
    draftPhase: DRAFT_ROOM_PHASES.ON_THE_CLOCK,
    pickClock: 90,
    userAutoPick: false,
    onAutoPickChange: vi.fn(),
    simming: false,
    disabled: false,
    onSimToMyPick: vi.fn(),
    actions: {},
    showTradeUp: false,
    onShowTradeUp: vi.fn(),
    onHideTradeUp: vi.fn(),
    upcomingPicks: [],
    completedPicks: [],
    activeRound: 1,
    league: { year: 2026, userTeamId: 1, teams: [] },
  };

  it("shows why Auto-Pick paused", () => {
    const html = renderToString(<DraftLeftPanel {...baseProps} autoPickStatusMessage="Auto-Pick paused at pick #7: Roster is full." />);
    expect(html).toContain('data-testid="auto-pick-status"');
    expect(html).toContain("Auto-Pick paused at pick #7: Roster is full.");
  });

  it("explains that a ZZZZ filter does not stall Auto-Pick or the clock", () => {
    const html = renderToString(<DraftLeftPanel {...baseProps} filtersHideAllProspects />);
    expect(html).toContain('data-testid="auto-pick-filter-notice"');
    expect(html).toContain("full, unfiltered draft board");
    expect(renderToString(<DraftLeftPanel {...baseProps} />)).not.toContain("auto-pick-filter-notice");
    expect(renderToString(<DraftLeftPanel {...baseProps} isUserPick={false} filtersHideAllProspects />)).not.toContain("auto-pick-filter-notice");
  });
});
