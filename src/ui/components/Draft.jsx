/**
 * Draft.jsx
 *
 * Thin orchestrator for the offseason NFL Draft interface. All state/effects
 * live in useDraftState; presentation is split across the src/ui/draft module
 * (DraftControls, ProspectTable, PreDraftPanel, DraftCompletePanel,
 * PickGradeModal, ScoutBadge). Behavior is unchanged from the former monolith.
 *
 * Receives { league, actions } from LeagueDashboard (same shape as other tabs).
 */

import React, { useEffect, useMemo, useRef } from "react";
import PlayerProfile from "./PlayerProfile";
import PlayerProfileModalBoundary from "./PlayerProfileModalBoundary.jsx";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";

import { prepareDraftView } from "../../views/draftView.js";
import { useDraftState } from "../draft/useDraftState.js";
import DraftControls from "../draft/DraftControls.jsx";
import ProspectTable from "../draft/ProspectTable.jsx";
import PreDraftPanel from "../draft/PreDraftPanel.jsx";
import DraftCompletePanel from "../draft/DraftCompletePanel.jsx";
import { PickGradeModal } from "../draft/PickGradeModal.jsx";

// Re-exported for tests and other modules that imported them from Draft.jsx.
export { normalizeIncomingDraftState, filterDraftProspectsForView } from "../draft/draftShared.js";

export default function Draft({ league, actions, onNavigate = null, busy = false, automationPaused = false, onControlsChange = null }) {
  const {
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
  } = useDraftState({ league, actions });

  // The draft room reads its state once on mount. A Sim to Season run from
  // here changes the draft under it (picks made, or a cancel that pauses it),
  // so re-read it when the run ends; otherwise the room shows a stale pick and
  // its pick clock resumes on a pick that is no longer current.
  const wasAutomationPausedRef = useRef(automationPaused);
  useEffect(() => {
    const wasPaused = wasAutomationPausedRef.current;
    wasAutomationPausedRef.current = automationPaused;
    if (wasPaused && !automationPaused) loadDraftState({ silent: true });
  }, [automationPaused, loadDraftState]);

  // Publish the draft room's own "Sim to My Pick" handler (and the state that
  // gates it) so the header CTA can offer the same action while this room is
  // mounted. No new worker command: the header calls this exact handler.
  const simToMyPickRef = useRef(handleSimToMyPick);
  simToMyPickRef.current = handleSimToMyPick;
  const isUserPickNow = Boolean(draftState?.isUserPick);
  const isDraftCompleteNow = Boolean(draftState?.isDraftComplete);
  const hasDraftBoard = Boolean(draftState) && !isLoading;
  useEffect(() => {
    if (typeof onControlsChange !== "function") return undefined;
    onControlsChange({
      ready: hasDraftBoard,
      isUserPick: isUserPickNow,
      isDraftComplete: isDraftCompleteNow,
      simming,
      simToMyPick: () => simToMyPickRef.current?.(),
    });
    return undefined;
  }, [onControlsChange, hasDraftBoard, isUserPickNow, isDraftCompleteNow, simming]);
  useEffect(() => () => { if (typeof onControlsChange === "function") onControlsChange(null); }, [onControlsChange]);

  // prepareDraftView is expensive — memoized to prevent re-running on unrelated re-renders
  const draftView = useMemo(() => prepareDraftView(league), [league]);

  const actionsDisabled = isLoading || busy;

  return (
    <div>
      <DraftControls
        league={league}
        draftState={draftState}
        isLoading={isLoading}
        busy={busy}
        draftError={draftError}
        onNavigate={onNavigate}
        onRetry={loadDraftState}
        onDismissError={() => setDraftError(null)}
      />

      {/* Pre-draft: no draft started yet */}
      {!isLoading && !draftState && !draftView.isDraftPhase && (
        <PreDraftPanel
          league={league}
          actions={actions}
          onDraftStarted={handleDraftStarted}
          disabled={actionsDisabled}
        />
      )}

      {/* Draft phase recovery: entered draft but state is missing/unhydrated */}
      {!isLoading && !draftState && draftView.isDraftPhase && (
        <Card className="card-premium">
          <CardHeader>
            <CardTitle>Draft data is still initializing</CardTitle>
          </CardHeader>
          <CardContent style={{ display: "grid", gap: "var(--space-3)" }}>
            <div style={{ color: "var(--text-muted)", fontSize: "var(--text-sm)" }}>
              {draftView.isDraftGenerationPending
                ? "Draft generation is pending. Starting draft setup now."
                : "The draft is active, but board data has not been hydrated yet. Retry loading or return to League HQ."}
            </div>
            <div style={{ display: "flex", gap: "var(--space-2)" }}>
              <Button className="btn" disabled={actionsDisabled} onClick={loadDraftState}>Retry Draft Load</Button>
              <Button className="btn btn-secondary" onClick={() => onNavigate?.(draftView.returnDestination)}>
                Return to {draftView.returnLabel}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {!isLoading && draftState?.pausedByCancel && (
        <div className="card" role="status" data-testid="draft-paused-banner" style={{ padding: "var(--space-3)", marginBottom: "var(--space-3)" }}>
          {draftState.isDraftComplete
            ? "Sim cancelled before the new season started. Every pick is in; start the season when you're ready."
            : "Draft paused where you cancelled the sim. Use “Sim to my pick” or make a pick to continue."}
        </div>
      )}

      {/* Draft board: draft in progress. Once loaded it stays mounted through
          background refreshes so Auto-Pick, search, sort and board order survive. */}
      {draftState && !draftState.isDraftComplete && (
        <ProspectTable
          draftState={enrichedDraftState}
          userTeamId={draftView.userTeamId}
          onSimToMyPick={handleSimToMyPick}
          onDraftPlayer={handleDraftPlayer}
          onPlayerClick={setProfilePlayerId}
          simming={simming}
          league={league}
          actions={actions}
          disabled={actionsDisabled}
          automationPaused={automationPaused}
        />
      )}

      {/* Pick Grade modal */}
      {pickGrade && (
        <PickGradeModal
          pick={pickGrade.pick}
          grade={pickGrade.grade}
          onDismiss={() => setPickGrade(null)}
        />
      )}

      {/* Draft complete */}
      {!isLoading && draftState && draftState.isDraftComplete && (
        <DraftCompletePanel actions={actions} draftState={enrichedDraftState} />
      )}

      {/* Player profile modal — opened by clicking a prospect's name */}
      {profilePlayerId && (
        <PlayerProfileModalBoundary playerId={profilePlayerId} onClose={() => setProfilePlayerId(null)}>
          <PlayerProfile
            playerId={profilePlayerId}
            onClose={() => setProfilePlayerId(null)}
            actions={actions}
            league={league}
            isUserOnClock={
              enrichedDraftState?.isUserPick &&
              !enrichedDraftState?.isDraftComplete
            }
            onDraftPlayer={(pid) => {
              handleDraftPlayer(pid);
              setProfilePlayerId(null);
            }}
          />
        </PlayerProfileModalBoundary>
      )}
    </div>
  );
}
