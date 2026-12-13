/**
 * useDraftState.js
 *
 * Custom hook holding all of the Draft screen's state and side effects.
 * Extracted verbatim from the former monolithic Draft.jsx so the main
 * component can stay a thin orchestrator (behavior unchanged).
 */

import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { normalizeIncomingDraftState, calculatePickGrade } from "./draftShared.js";
import { logCompletedDraftAction, persistFranchiseChronicle } from "../utils/franchiseChronicle.js";

export function useDraftState({ league, actions }) {
  const [draftState, setDraftState] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [draftError, setDraftError] = useState(null);
  const [simming, setSimming] = useState(false);
  const [profilePlayerId, setProfilePlayerId] = useState(null);
  const [pickGrade, setPickGrade] = useState(null); // { pick, grade }

  const normalizeDraftState = useCallback((incoming) => normalizeIncomingDraftState(incoming), []);

  // Read through refs: league.draftStarted flips false→true once the draft
  // starts, and having it (or phase) in loadDraftState's deps re-ran the mount
  // load with the loading state, unmounting the board and resetting Auto-Pick,
  // search, sort and the custom board order.
  const leaguePhaseRef = useRef(league?.phase);
  leaguePhaseRef.current = league?.phase;
  const draftStartedRef = useRef(league?.draftStarted);
  draftStartedRef.current = league?.draftStarted;

  // `silent` refreshes in place (no loading state), so the board, its sort,
  // filters and pick clock stay mounted.
  const loadDraftState = useCallback(async ({ silent = false } = {}) => {
    if (!actions?.getDraftState) {
      setIsLoading(false);
      setDraftError("Draft service unavailable for this save.");
      setDraftState(null);
      return;
    }
    if (!silent) setIsLoading(true);
    setDraftError(null);
    try {
      // A START_DRAFT timeout is not proof the draft failed: the worker may
      // still have built it. Read the draft state either way and only report
      // the start error when no draft exists.
      let startError = null;
      if (leaguePhaseRef.current === "draft" && !draftStartedRef.current) {
        try {
          await actions.startDraft?.();
        } catch (err) {
          startError = err;
        }
      }
      const res = await actions.getDraftState();
      const next = normalizeDraftState(res?.payload);
      setDraftState(next);
      if (startError && !(next?.picks?.length || next?.completedPicks?.length)) {
        setDraftError(startError?.message ?? 'Unable to start the draft');
      }
    } catch (err) {
      setDraftError(err?.message ?? 'Unable to load draft state');
    } finally {
      setIsLoading(false);
    }
  }, [actions, normalizeDraftState]);

  // Enrich each pick with isUser flag for the completed-picks panel
  const enrichedDraftState = useMemo(() => {
    if (!draftState) return null;
    return {
      ...draftState,
      completedPicks: (draftState.completedPicks ?? []).map((pk) => ({
        ...pk,
        isUser: pk.teamId === league?.userTeamId,
      })),
    };
  }, [draftState, league?.userTeamId]);

  // Load draft state on mount
  useEffect(() => {
    (async () => {
      try {
        await loadDraftState();
      } catch {
        // handled in loadDraftState
      }
    })();
    return undefined;
  }, [loadDraftState]);

  const handleDraftStarted = useCallback((state) => {
      setDraftState(normalizeDraftState(state));
  }, [normalizeDraftState]);

  const handleSimToMyPick = useCallback(async (opts) => {
    setSimming(true);
    setDraftError(null);
    try {
      // `opts.auto` marks the draft room's own CPU auto-advance: the worker
      // ignores it while the draft is paused by a cancelled Sim to Season.
      const res = await actions.simDraftPick(opts?.auto ? { auto: true } : undefined);
      if (res?.payload) setDraftState(normalizeDraftState(res.payload));
    } catch (err) {
      setDraftError(err.message);
    } finally {
      setSimming(false);
    }
  }, [actions, normalizeDraftState]);

  // Resolves { ok: true } when the worker returned a draft state, or
  // { ok: false, error } when the pick was refused (e.g. the 90-man roster
  // limit), so Auto-Pick can pause itself instead of stalling.
  const handleDraftPlayer = useCallback(
    async (playerId, opts) => {
      setDraftError(null);
      let res;
      try {
        // `opts.auto` marks the pick clock / auto-pick (not a user click): the
        // worker ignores it while the draft is paused by a cancelled sim.
        res = await actions.makeDraftPick(playerId, opts?.auto ? { auto: true } : undefined);
      } catch (err) {
        setDraftError(err.message);
        return { ok: false, error: err?.message ?? "The pick was not accepted" };
      }
      try {
        if (res?.payload) {
          setDraftState(normalizeDraftState(res.payload));

          // Show pick grade for the user's pick
          const picks = res.payload.completedPicks ?? [];
          const lastUserPick = [...picks]
            .reverse()
            .find(
              (pk) => pk.teamId === league?.userTeamId && pk.playerOvr != null,
            );
          if (lastUserPick) {
            logCompletedDraftAction(league, {
              id: `draft-${league?.seasonId ?? league?.year}-${lastUserPick.overall ?? lastUserPick.pickInRound}-${lastUserPick.playerId}`,
              pick: lastUserPick,
              source: 'draft_room',
            });
            await persistFranchiseChronicle(actions, league);
            const grade = calculatePickGrade(
              lastUserPick.playerOvr,
              lastUserPick.overall,
              res.payload.totalPicks ?? 160,
            );
            setPickGrade({ pick: lastUserPick, grade });
          }
          return { ok: true };
        }
        return { ok: false, error: "No draft state was returned for the pick" };
      } catch (err) {
        // The pick itself was made; only the chronicle/pick-grade follow-up failed.
        setDraftError(err.message);
        return { ok: true };
      }
    },
    [actions, league, normalizeDraftState],
  );

  return {
    draftState,
    enrichedDraftState,
    isLoading,
    draftError,
    setDraftError,
    simming,
    profilePlayerId,
    setProfilePlayerId,
    pickGrade,
    setPickGrade,
    loadDraftState,
    handleDraftStarted,
    handleSimToMyPick,
    handleDraftPlayer,
  };
}

export default useDraftState;
