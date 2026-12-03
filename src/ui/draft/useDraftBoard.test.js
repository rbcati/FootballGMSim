/** @vitest-environment jsdom */
import { describe, expect, it, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useDraftBoard } from "./useDraftBoard.js";
import { DRAFT_ROOM_PHASES } from "./draftShared.js";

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

const emptyDraftState = {
  currentPick: null,
  isUserPick: false,
  isDraftComplete: false,
  prospects: [],
  completedPicks: [],
  upcomingPicks: [],
  pendingTradeProposal: null,
  recommendedPick: null,
  userBigBoard: [],
};

describe("useDraftBoard", () => {
  it("initializes with PRE_DRAFT phase when no currentPick", () => {
    const { result } = renderHook(() =>
      useDraftBoard({
        draftState: emptyDraftState,
        onDraftPlayer: vi.fn(),
        onSimToMyPick: vi.fn(),
        league: { userTeamId: 1, teams: [] },
      }),
    );
    expect(result.current.draftPhase).toBe(DRAFT_ROOM_PHASES.PRE_DRAFT);
  });

  it("returns empty sortedProspects when prospects array is empty", () => {
    const { result } = renderHook(() =>
      useDraftBoard({
        draftState: emptyDraftState,
        onDraftPlayer: vi.fn(),
        onSimToMyPick: vi.fn(),
        league: { userTeamId: 1, teams: [] },
      }),
    );
    expect(result.current.sortedProspects).toEqual([]);
  });

  it("toggleSort flips sortDir when called with the same key twice", () => {
    const { result } = renderHook(() =>
      useDraftBoard({
        draftState: emptyDraftState,
        onDraftPlayer: vi.fn(),
        onSimToMyPick: vi.fn(),
        league: { userTeamId: 1, teams: [] },
      }),
    );
    const initialDir = result.current.sortDir; // -1
    act(() => { result.current.toggleSort("ovr"); });
    expect(result.current.sortDir).toBe(-initialDir); // 1
  });

  it("initializes with DRAFT_COMPLETE phase when isDraftComplete is true", () => {
    const { result } = renderHook(() =>
      useDraftBoard({
        draftState: { ...emptyDraftState, isDraftComplete: true },
        onDraftPlayer: vi.fn(),
        onSimToMyPick: vi.fn(),
        league: { userTeamId: 1, teams: [] },
      }),
    );
    expect(result.current.draftPhase).toBe(DRAFT_ROOM_PHASES.DRAFT_COMPLETE);
  });

  it("returns to ON_THE_CLOCK after the pick flash (no stuck PICK_MADE)", () => {
    vi.useFakeTimers();
    try {
      const state = {
        ...emptyDraftState,
        currentPick: { overall: 8, round: 1, teamId: 1 },
        isUserPick: true,
        completedPicks: [{ overall: 7, round: 1, teamId: 3, playerName: "A", playerOvr: 70 }],
      };
      const { result, rerender } = renderHook((props) => useDraftBoard(props), {
        initialProps: { draftState: state, onDraftPlayer: vi.fn(), onSimToMyPick: vi.fn(), league: { userTeamId: 1, teams: [] } },
      });
      expect(result.current.draftPhase).toBe(DRAFT_ROOM_PHASES.PICK_MADE);
      // A re-render with an equivalent state must not cancel the flash timer.
      rerender({ draftState: { ...state, completedPicks: [...state.completedPicks] }, onDraftPlayer: vi.fn(), onSimToMyPick: vi.fn(), league: { userTeamId: 1, teams: [] } });
      act(() => { vi.advanceTimersByTime(800); });
      expect(result.current.draftPhase).toBe(DRAFT_ROOM_PHASES.ON_THE_CLOCK);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts CPU picking on its own when the draft opens on a CPU pick", async () => {
    vi.useFakeTimers();
    try {
      const onSimToMyPick = vi.fn(async () => {});
      const state = { ...emptyDraftState, currentPick: { overall: 1, round: 1, teamId: 9 }, isUserPick: false };
      renderHook((props) => useDraftBoard(props), {
        initialProps: { draftState: state, onDraftPlayer: vi.fn(), onSimToMyPick, league: { userTeamId: 1, teams: [] } },
      });
      await act(async () => { vi.advanceTimersByTime(1500); });
      expect(onSimToMyPick).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // PR #1809 re-audit: while the "Sim to Season" confirm sat open, the draft
  // clock kept ticking and picks auto-advanced (54 -> 85). The draft room
  // waits while a Sim to Season is being confirmed or is running.
  it("makes no CPU pick while Sim to Season is being confirmed or running, and resumes after", async () => {
    vi.useFakeTimers();
    try {
      const onSimToMyPick = vi.fn(async () => {});
      const state = { ...emptyDraftState, currentPick: { overall: 54, round: 2, teamId: 9 }, isUserPick: false };
      const props = { draftState: state, onDraftPlayer: vi.fn(), onSimToMyPick, league: { userTeamId: 1, teams: [] }, automationPaused: true };
      const { rerender } = renderHook((p) => useDraftBoard(p), { initialProps: props });
      await act(async () => { vi.advanceTimersByTime(10_000); });
      expect(onSimToMyPick).not.toHaveBeenCalled();
      rerender({ ...props, automationPaused: false });
      await act(async () => { vi.advanceTimersByTime(1500); });
      expect(onSimToMyPick).toHaveBeenCalledTimes(1);
      expect(onSimToMyPick).toHaveBeenCalledWith({ auto: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a CPU pick already scheduled when the pause starts", async () => {
    vi.useFakeTimers();
    try {
      const onSimToMyPick = vi.fn(async () => {});
      const state = { ...emptyDraftState, currentPick: { overall: 54, round: 2, teamId: 9 }, isUserPick: false };
      const props = { draftState: state, onDraftPlayer: vi.fn(), onSimToMyPick, league: { userTeamId: 1, teams: [] } };
      const { rerender } = renderHook((p) => useDraftBoard(p), { initialProps: props });
      await act(async () => { vi.advanceTimersByTime(100); }); // timer scheduled (>= 400ms)
      rerender({ ...props, automationPaused: true });
      await act(async () => { vi.advanceTimersByTime(10_000); });
      expect(onSimToMyPick).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the user's pick clock does not run down or auto-pick while paused", async () => {
    vi.useFakeTimers();
    try {
      const onDraftPlayer = vi.fn();
      const state = {
        ...emptyDraftState,
        currentPick: { overall: 86, round: 3, teamId: 1 },
        isUserPick: true,
        prospects: [{ id: "p1", ovr: 70, pos: "QB" }],
      };
      const props = { draftState: state, onDraftPlayer, onSimToMyPick: vi.fn(), league: { userTeamId: 1, teams: [] }, automationPaused: true };
      const { result } = renderHook((p) => useDraftBoard(p), { initialProps: props });
      await act(async () => { vi.advanceTimersByTime(120_000); });
      expect(result.current.pickClock).toBe(90);
      expect(onDraftPlayer).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
