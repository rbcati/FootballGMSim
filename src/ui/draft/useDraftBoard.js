import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { applyAdvancedPlayerFilters, allFilters } from "../../core/footballAdvancedFilters";
import { usePlayerCompare } from "../utils/playerCompare.js";
import { DRAFT_ROOM_PHASES, buildPickOrder, filterDraftProspectsForView } from "./draftShared.js";

/**
 * Owns all DraftBoard display state, effects, and derived data.
 * Extracted from ProspectTable.jsx (DraftBoard) — behavior unchanged.
 */
export function useDraftBoard({ draftState, onDraftPlayer, onSimToMyPick, league, automationPaused = false }) {
  const [sortKey, setSortKey] = useState("ovr");
  const [sortDir, setSortDir] = useState(-1);
  const [filterPos, setFilterPos] = useState("");
  const [nameFilter, setNameFilter] = useState("");
  const [advancedFilters, setAdvancedFilters] = useState([]);
  const [showAdvancedFilters, setShowAdvancedFilters] = useState(false);
  const [showTradeUp, setShowTradeUp] = useState(false);
  const [showTradeDown, setShowTradeDown] = useState(false);
  const [tradeDownProcessing, setTradeDownProcessing] = useState(false);
  const [manualBoard, setManualBoard] = useState([]);
  const [pickClock, setPickClock] = useState(90);
  const [userAutoPick, setUserAutoPick] = useState(false);
  const [draftPhase, setDraftPhase] = useState(DRAFT_ROOM_PHASES.PRE_DRAFT);
  const [pickFlash, setPickFlash] = useState(null);
  const [cpuPending, setCpuPending] = useState(false);
  const [activeRound, setActiveRound] = useState(1);

  const {
    currentPick,
    isUserPick,
    isDraftComplete,
    prospects = [],
    completedPicks = [],
    upcomingPicks = [],
    pendingTradeProposal = null,
    recommendedPick = null,
    userBigBoard = [],
    lastTradeUpTicker = null,
    // Set when the user cancelled Sim to Season mid-draft: nothing runs on its
    // own until the user sims or picks again.
    pausedByCancel = false,
  } = draftState ?? {};
  // Nothing in the draft room runs on its own while the user's cancel holds
  // the draft, or while a Sim to Season is being confirmed or is running.
  const autoPaused = pausedByCancel || automationPaused;

  useEffect(() => {
    setManualBoard((userBigBoard ?? []).map((entry) => String(entry.playerId)));
  }, [userBigBoard]);

  useEffect(() => {
    setPickClock(90);
  }, [currentPick?.overall]);

  useEffect(() => {
    if (currentPick?.round) setActiveRound(currentPick.round);
  }, [currentPick?.round]);

  useEffect(() => {
    if (isDraftComplete) { setDraftPhase(DRAFT_ROOM_PHASES.DRAFT_COMPLETE); return; }
    if (!currentPick) { setDraftPhase(DRAFT_ROOM_PHASES.PRE_DRAFT); return; }
    if (isUserPick) setDraftPhase(DRAFT_ROOM_PHASES.ON_THE_CLOCK);
    else setDraftPhase(DRAFT_ROOM_PHASES.CPU_PICKING);
  }, [currentPick, isUserPick, isDraftComplete]);

  // The pick flash shows PICK_MADE for 700ms, then returns to the live phase.
  // Previously `pickFlash?.overall` was a dependency: setting the flash re-ran
  // the effect, whose cleanup cancelled the timer, so the room stayed in
  // PICK_MADE forever (Draft buttons disabled, CPU picks stalled). The timer
  // now survives re-renders and reads the latest pick state when it fires.
  const lastFlashedOverallRef = useRef(null);
  const flashTimerRef = useRef(null);
  const liveRoomRef = useRef({ isDraftComplete, isUserPick });
  liveRoomRef.current = { isDraftComplete, isUserPick };
  useEffect(() => () => { if (flashTimerRef.current) clearTimeout(flashTimerRef.current); }, []);
  useEffect(() => {
    if (!completedPicks.length) return;
    const lastPick = completedPicks[completedPicks.length - 1];
    if (!lastPick || lastPick.overall === lastFlashedOverallRef.current) return;
    lastFlashedOverallRef.current = lastPick.overall;
    setPickFlash(lastPick);
    setDraftPhase(DRAFT_ROOM_PHASES.PICK_MADE);
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    flashTimerRef.current = setTimeout(() => {
      flashTimerRef.current = null;
      setPickFlash(null);
      const live = liveRoomRef.current;
      if (live.isDraftComplete) setDraftPhase(DRAFT_ROOM_PHASES.DRAFT_COMPLETE);
      else if (live.isUserPick) setDraftPhase(DRAFT_ROOM_PHASES.ON_THE_CLOCK);
      else setDraftPhase(DRAFT_ROOM_PHASES.CPU_PICKING);
    }, 700);
  }, [completedPicks]);

  const sortedByOvr = useMemo(
    () => [...prospects].sort((a, b) => (b?.ovr ?? 0) - (a?.ovr ?? 0)),
    [prospects],
  );

  useEffect(() => {
    if (autoPaused || draftPhase !== DRAFT_ROOM_PHASES.ON_THE_CLOCK || !isUserPick || isDraftComplete) return undefined;
    if (!userAutoPick) return undefined;
    const bestProspect = sortedByOvr[0];
    if (bestProspect) onDraftPlayer(bestProspect.id, { auto: true });
    return undefined;
  }, [autoPaused, draftPhase, isUserPick, isDraftComplete, userAutoPick, sortedByOvr, onDraftPlayer]);

  useEffect(() => {
    if (autoPaused || draftPhase !== DRAFT_ROOM_PHASES.ON_THE_CLOCK || !isUserPick || userAutoPick || isDraftComplete) return undefined;
    const timer = setInterval(() => {
      setPickClock((prev) => {
        if (prev <= 1) {
          const bestProspect = sortedByOvr[0];
          if (bestProspect) onDraftPlayer(bestProspect.id, { auto: true });
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [autoPaused, draftPhase, isUserPick, isDraftComplete, userAutoPick, sortedByOvr, onDraftPlayer]);

  // CPU picks on the clock. Same stale-effect trap as the pick flash: with
  // `cpuPending` in the deps, setting it re-ran the effect and the cleanup
  // cancelled the timer before it fired, so the draft never started on its own.
  const cpuTimerRef = useRef(null);
  const cpuInFlightRef = useRef(false);
  const simToMyPickRef = useRef(onSimToMyPick);
  simToMyPickRef.current = onSimToMyPick;
  useEffect(() => () => { if (cpuTimerRef.current) clearTimeout(cpuTimerRef.current); }, []);
  // A CPU pick already scheduled when the pause starts never fires.
  useEffect(() => {
    if (!autoPaused || !cpuTimerRef.current) return;
    clearTimeout(cpuTimerRef.current);
    cpuTimerRef.current = null;
    setCpuPending(false);
  }, [autoPaused]);
  useEffect(() => {
    if (autoPaused || draftPhase !== DRAFT_ROOM_PHASES.CPU_PICKING || isUserPick || isDraftComplete) return;
    if (cpuInFlightRef.current || cpuTimerRef.current) return;
    setCpuPending(true);
    const delay = 400 + Math.random() * 800;
    cpuTimerRef.current = setTimeout(async () => {
      cpuTimerRef.current = null;
      cpuInFlightRef.current = true;
      try { await simToMyPickRef.current?.({ auto: true }); } finally {
        cpuInFlightRef.current = false;
        setCpuPending(false);
      }
    }, delay);
  }, [draftPhase, isUserPick, isDraftComplete, cpuPending, autoPaused]);

  const toggleSort = useCallback((key) => {
    if (sortKey === key) setSortDir((d) => -d);
    else { setSortKey(key); setSortDir(-1); }
  }, [sortKey]);

  const draftAdvancedFields = useMemo(() => allFilters.filter((field) => {
    if (field.category === "bio") return !["contractAmount", "contractExp"].includes(field.key);
    if (field.category === "stats") return ["passing", "rushing", "receiving", "defense"].includes(field.statGroup ?? "");
    return true;
  }), []);

  const sortedProspects = useMemo(() => {
    const filtered = filterDraftProspectsForView(prospects, { filterPos, nameFilter, advancedFilters });
    const list = [...filtered];
    list.sort((a, b) => {
      const av = a[sortKey] ?? 0;
      const bv = b[sortKey] ?? 0;
      if (typeof av === "string") return sortDir * av.localeCompare(bv);
      return sortDir * ((bv ?? 0) - (av ?? 0));
    });
    if (sortKey === "boardRank" && manualBoard.length) {
      const orderMap = new Map(manualBoard.map((id, idx) => [String(id), idx + 1]));
      list.sort((a, b) => ((orderMap.get(String(a.id)) ?? 999) - (orderMap.get(String(b.id)) ?? 999)) * (sortDir === -1 ? 1 : -1));
    }
    return list;
  }, [prospects, filterPos, nameFilter, sortKey, sortDir, advancedFilters, manualBoard]);

  const { compareIds, setCompareIds, showComparison, setShowComparison, toggleCompare, comparePlayerA, comparePlayerB } = usePlayerCompare(sortedProspects, 2);

  const posOptions = useMemo(() => [...new Set(prospects.map((p) => p.pos))].sort(), [prospects]);

  const pickOrder = useMemo(
    () => buildPickOrder(league?.teams ?? [], 7, league?.userTeamId),
    [league?.teams, league?.userTeamId],
  );

  const topProspectByPos = useMemo(() => {
    const map = new Map();
    sortedByOvr.forEach((prospect) => {
      if (!map.has(prospect.pos)) map.set(prospect.pos, String(prospect.id));
    });
    return map;
  }, [sortedByOvr]);

  const userPickCountsByRound = useMemo(() => {
    const counts = new Map();
    completedPicks.forEach((pk) => {
      if (pk.teamId !== (league?.userTeamId)) return;
      counts.set(pk.round, (counts.get(pk.round) ?? 0) + 1);
    });
    return counts;
  }, [completedPicks, league?.userTeamId]);

  return {
    sortKey, setSortKey, sortDir, setSortDir, toggleSort,
    filterPos, setFilterPos,
    nameFilter, setNameFilter,
    advancedFilters, setAdvancedFilters,
    showAdvancedFilters, setShowAdvancedFilters,
    showTradeUp, setShowTradeUp,
    showTradeDown, setShowTradeDown,
    tradeDownProcessing, setTradeDownProcessing,
    manualBoard, setManualBoard,
    pickClock,
    userAutoPick, setUserAutoPick,
    draftPhase,
    pickFlash,
    activeRound, setActiveRound,
    currentPick, isUserPick, isDraftComplete,
    prospects, completedPicks, upcomingPicks,
    pendingTradeProposal, recommendedPick,
    lastTradeUpTicker,
    sortedByOvr, sortedProspects,
    compareIds, setCompareIds, showComparison, setShowComparison,
    toggleCompare, comparePlayerA, comparePlayerB,
    posOptions, pickOrder, topProspectByPos, userPickCountsByRound,
    draftAdvancedFields,
  };
}

export default useDraftBoard;
