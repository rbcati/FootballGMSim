/**
 * MilestoneModal.jsx
 *
 * Visual milestone modals for key league transitions:
 *  1. Playoff Bracket Reveal — shows the 14-team bracket (7 per conference)
 *  2. Season Complete Splash — shows the champion after the Super Bowl
 *
 * Both are blocking modal layers (hooks/useModalLayer.js): focus stays inside
 * the one on top, closing returns focus to its opener, and background
 * controls cannot launch other surfaces while one is open. The bracket closes
 * on its button, a backdrop click or Escape; Season Complete only on Proceed.
 */

import React, { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { teamColor } from "../../data/team-utils.js";
import { deriveFranchisePressure } from "../utils/pressureModel.js";
import { buildCoachingNarrativeCards } from "../utils/coachingIdentity.js";
import { buildTeamIntelligence } from "../utils/teamIntelligence.js";
import { franchiseInvestmentSummary } from "../utils/franchiseInvestments.js";
import { deriveSuperBowlResult } from "../utils/superBowlResult.js";
import { getLeagueIdentity } from "../utils/leagueIdentity.js";
import { isDismissed, markDismissed, seasonCompleteDismissalKey } from "../utils/dismissalStore.js";
import useModalLayer from "../hooks/useModalLayer.js";

// Modal layers render into <body>: inside the app shell an ancestor keeps a
// `transform` from its entrance animation, which would make these "fixed"
// overlays position against that ancestor (moving with the page) and trap
// their z-index in its stacking context.
function renderModalLayer(node) {
  return typeof document !== "undefined" ? createPortal(node, document.body) : node;
}

// ── Playoff Bracket Modal ────────────────────────────────────────────────────

function PlayoffBracketModal({ playoffSeeds, teams, onDismiss, open: requested = true, replaced = false, returnFocus = null }) {
  const dialogRef = useRef(null);
  const goRef = useRef(null);
  const open = requested && Boolean(playoffSeeds && teams?.length);
  // Closing hands focus back to the explicit return target (the control that
  // started the simulation that opened the bracket) or the phase-aware primary
  // action. When Season Complete replaces the bracket, focus is left for the
  // new modal instead of being sent behind it.
  const layer = useModalLayer(dialogRef, { open, initialFocusRef: goRef, onEscape: onDismiss, returnFocus, restoreFocus: !replaced });
  if (!open) return null;

  const teamMap = {};
  teams.forEach((t) => {
    teamMap[t.id] = t;
  });

  // Resolve conference keys (could be 0/1 or 'AFC'/'NFC')
  const confKeys = Object.keys(playoffSeeds);
  const confLabels = { 0: "AFC", 1: "NFC", AFC: "AFC", NFC: "NFC" };

  return renderModalLayer(
    <div
      data-testid="playoff-bracket-backdrop"
      onClick={onDismiss}
      style={{
        position: "fixed",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        background: "rgba(0,0,0,0.85)",
        zIndex: layer.zIndex,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        cursor: "pointer",
        padding: "var(--space-6)",
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Playoff Bracket"
        data-testid="playoff-bracket-dialog"
        tabIndex={-1}
        onKeyDown={layer.onKeyDown}
        onClick={(e) => e.stopPropagation()}
        style={{
          outline: "none",
          background: "var(--surface)",
          borderRadius: "var(--radius-lg)",
          padding: "var(--space-8)",
          maxWidth: 700,
          width: "100%",
          maxHeight: "90vh",
          overflowY: "auto",
          cursor: "default",
        }}
      >
        <div
          style={{
            textAlign: "center",
            fontSize: "var(--text-2xl)",
            fontWeight: 900,
            marginBottom: "var(--space-6)",
            letterSpacing: "-0.5px",
          }}
        >
          PLAYOFF BRACKET
        </div>

        <div style={{ marginBottom: "var(--space-4)", display: "grid", gap: 6 }}>
          {confKeys.map((confKey) => {
            const seeds = playoffSeeds[confKey] || [];
            const top = seeds[0];
            const bubble = seeds[6];
            const topTeam = top ? teamMap[top.teamId] : null;
            const bubbleTeam = bubble ? teamMap[bubble.teamId] : null;
            return (
              <div key={`story-${confKey}`} style={{ fontSize: 12, color: "var(--text-muted)", border: "1px solid var(--hairline)", borderRadius: 8, padding: "6px 8px" }}>
                <strong style={{ color: "var(--text)" }}>{confLabels[confKey] || confKey}:</strong>{" "}
                {topTeam ? `${topTeam.abbr} secured the #1 seed.` : "Top seed set."}{" "}
                {bubbleTeam ? `${bubbleTeam.abbr} grabbed the final playoff slot.` : "Final berth locked."}
              </div>
            );
          })}
        </div>

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "1fr 1fr",
            gap: "var(--space-6)",
          }}
        >
          {confKeys.map((confKey) => {
            const seeds = playoffSeeds[confKey] || [];
            const label = confLabels[confKey] || `Conf ${confKey}`;

            return (
              <div key={confKey}>
                <div
                  style={{
                    textAlign: "center",
                    fontSize: "var(--text-lg)",
                    fontWeight: 800,
                    marginBottom: "var(--space-4)",
                    textTransform: "uppercase",
                    letterSpacing: "2px",
                    color: "var(--accent)",
                  }}
                >
                  {label}
                </div>

                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "var(--space-2)",
                  }}
                >
                  {seeds.map((entry, idx) => {
                    const team = teamMap[entry.teamId];
                    const color = teamColor(team?.abbr ?? "");
                    const isBye = idx === 0;

                    return (
                      <div
                        key={entry.teamId}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: "var(--space-3)",
                          padding: "var(--space-2) var(--space-3)",
                          background: isBye
                            ? `${color}22`
                            : "var(--surface-strong)",
                          border: `2px solid ${isBye ? color : "var(--hairline)"}`,
                          borderRadius: "var(--radius-md)",
                        }}
                      >
                        <span
                          style={{
                            width: 24,
                            height: 24,
                            borderRadius: "50%",
                            background: color,
                            color: "#fff",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            fontWeight: 900,
                            fontSize: 12,
                            flexShrink: 0,
                          }}
                        >
                          {entry.seed}
                        </span>
                        <span
                          style={{
                            fontWeight: 700,
                            fontSize: "var(--text-sm)",
                            color: "var(--text)",
                            flex: 1,
                          }}
                        >
                          {team?.name ?? `Team ${entry.teamId}`}
                        </span>
                        <span
                          style={{
                            fontSize: "var(--text-xs)",
                            color: "var(--text-muted)",
                            fontWeight: 600,
                          }}
                        >
                          {team ? `${team.wins}-${team.losses}` : ""}
                        </span>
                        {isBye && (
                          <span
                            style={{
                              fontSize: 10,
                              fontWeight: 800,
                              color: color,
                              textTransform: "uppercase",
                              letterSpacing: "1px",
                            }}
                          >
                            BYE
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>

                {/* Wildcard matchups */}
                <div
                  style={{
                    marginTop: "var(--space-4)",
                    fontSize: "var(--text-xs)",
                    color: "var(--text-muted)",
                    textAlign: "center",
                    fontWeight: 600,
                  }}
                >
                  Wildcard Round
                </div>
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "var(--space-2)",
                    marginTop: "var(--space-2)",
                  }}
                >
                  {seeds.length >= 7 &&
                    [
                      [seeds[1], seeds[6]],
                      [seeds[2], seeds[5]],
                      [seeds[3], seeds[4]],
                    ].map(([high, low], i) => {
                      const hTeam = teamMap[high.teamId];
                      const lTeam = teamMap[low.teamId];
                      return (
                        <div
                          key={i}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            gap: "var(--space-2)",
                            fontSize: "var(--text-xs)",
                            fontWeight: 700,
                            color: "var(--text)",
                          }}
                        >
                          <span style={{ color: teamColor(hTeam?.abbr) }}>
                            #{high.seed} {hTeam?.abbr ?? "?"}
                          </span>
                          <span style={{ color: "var(--text-subtle)" }}>
                            vs
                          </span>
                          <span style={{ color: teamColor(lTeam?.abbr) }}>
                            #{low.seed} {lTeam?.abbr ?? "?"}
                          </span>
                        </div>
                      );
                    })}
                </div>
              </div>
            );
          })}
        </div>

        <div style={{ textAlign: "center", marginTop: "var(--space-6)" }}>
          <button
            ref={goRef}
            className="btn btn-primary"
            onClick={onDismiss}
            style={{ minWidth: 200 }}
          >
            Let's Go!
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Season Complete Splash ──────────────────────────────────────────────────

function SeasonCompleteSplash({ championTeamId, teams, onProceed, league, superBowl = null, returnFocus = null }) {
  const dialogRef = useRef(null);
  const proceedRef = useRef(null);
  const ready = championTeamId != null && Boolean(teams?.length) && teams.some((t) => t.id === championTeamId);
  // A blocking layer: keyboard users land on the primary action and Tab stays
  // inside. No Escape: leaving requires the explicit (persisted) Proceed.
  const layer = useModalLayer(dialogRef, { open: ready, initialFocusRef: proceedRef, returnFocus });
  if (championTeamId == null || !teams?.length) return null;

  const champ = teams.find((t) => t.id === championTeamId);
  if (!champ) return null;
  const pressure = deriveFranchisePressure(league);
  const coachingMoment = buildCoachingNarrativeCards(league, { limit: 1 })[0] ?? null;
  const userTeam = teams.find((t) => t.id === league?.userTeamId) ?? null;
  const intel = buildTeamIntelligence(userTeam, { week: league?.week ?? 1 });
  const chemistry = intel?.chemistry;
  const organization = intel?.organization;
  const investments = franchiseInvestmentSummary(userTeam);

  const color = teamColor(champ.abbr ?? "");
  const winPct = (champ.wins + champ.losses) > 0 ? champ.wins / (champ.wins + champ.losses) : null;
  let recap = null;
  if (winPct != null) {
    recap = `${champ.wins}-${champ.losses} (${(winPct * 100).toFixed(1)}% win rate) and finished on top.`;
  } else if (Number.isFinite(champ.ovr)) {
    recap = `Closed the year with a ${champ.ovr} OVR title run.`;
  }

  return renderModalLayer(
    // Opaque backdrop: nothing underneath (e.g. the Playoff Bracket or the
    // page) shows through or takes pointer input. The bottom padding keeps the
    // dialog, and so its footer, well clear of the screen edge and of anything
    // docked there (mobile bottom nav, home indicator, preview toolbars).
    <div
      data-testid="season-complete-backdrop"
      style={{
        position: "fixed",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        backgroundColor: "#06080d",
        backgroundImage: "radial-gradient(circle at top, rgba(214,178,94,0.16), rgba(6,8,13,0) 55%)",
        zIndex: layer.zIndex,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        boxSizing: "border-box",
        padding: "max(16px, var(--safe-top, 0px)) 16px 72px",
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Season Complete"
        data-testid="season-complete-dialog"
        tabIndex={-1}
        onKeyDown={layer.onKeyDown}
        style={{
          // Bounded flex column: the body scrolls, the footer never does.
          display: "flex",
          flexDirection: "column",
          flex: "0 1 auto",
          minHeight: 0,
          width: "min(560px, 100%)",
          maxHeight: "min(85dvh, 760px)",
          boxSizing: "border-box",
          overflow: "hidden",
          outline: "none",
          backgroundColor: "#0b1018",
          border: "1px solid rgba(214,178,94,0.35)",
          borderRadius: 16,
          boxShadow: "0 24px 60px rgba(0,0,0,0.6)",
        }}
      >
      <div
        data-testid="season-complete-body"
        style={{
          flex: "1 1 auto",
          minHeight: 0,
          overflowY: "auto",
          overscrollBehavior: "contain",
          WebkitOverflowScrolling: "touch",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: "var(--space-3)",
          padding: "var(--space-5) var(--space-4)",
        }}
      >
      <div
        style={{
          fontSize: 58,
          lineHeight: 1,
          filter: "drop-shadow(0 0 16px rgba(214,178,94,0.4))",
        }}
      >
        🏆
      </div>
      <div
        style={{
          fontSize: "var(--text-2xl)",
          fontWeight: 900,
          color: "#fff",
          textTransform: "uppercase",
          letterSpacing: "2px",
          textAlign: "center",
        }}
      >
        Season Complete
      </div>
      {superBowl ? (
        <div
          data-testid="super-bowl-score"
          aria-label={`Super Bowl final: ${superBowl.awayName} ${superBowl.awayScore}, ${superBowl.homeName} ${superBowl.homeScore}`}
          style={{
            minWidth: 280,
            maxWidth: 440,
            background: "rgba(17,24,39,0.82)",
            border: "1px solid rgba(255,255,255,0.18)",
            borderRadius: 12,
            padding: "10px 14px",
            textAlign: "center",
          }}
        >
          <div style={{ fontSize: "0.72rem", color: "var(--text-subtle)", textTransform: "uppercase", letterSpacing: "1.5px" }}>Super Bowl · Final</div>
          <div style={{ display: "flex", justifyContent: "center", alignItems: "baseline", gap: 10, marginTop: 4, color: "#fff", fontWeight: 800, fontSize: "1.25rem" }}>
            <span style={{ opacity: superBowl.winnerId === superBowl.awayId ? 1 : 0.65 }}>{superBowl.awayAbbr} {superBowl.awayScore}</span>
            <span style={{ color: "var(--text-subtle)", fontWeight: 600 }}>—</span>
            <span style={{ opacity: superBowl.winnerId === superBowl.homeId ? 1 : 0.65 }}>{superBowl.homeScore} {superBowl.homeAbbr}</span>
          </div>
          <div style={{ fontSize: "0.75rem", color: "var(--text-muted)", marginTop: 2 }}>{superBowl.awayName} at {superBowl.homeName}</div>
        </div>
      ) : null}
      <div
        style={{
          width: 88,
          height: 88,
          borderRadius: "50%",
          background: `${color}28`,
          border: `4px solid ${color}`,
          boxShadow: `0 0 0 6px ${color}22, 0 18px 45px rgba(0,0,0,0.45)`,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          fontWeight: 900,
          fontSize: 24,
          color: color,
        }}
      >
        {champ.abbr?.slice(0, 3) ?? "?"}
      </div>
      <div
        style={{
          fontSize: "var(--text-lg)",
          fontWeight: 800,
          color: color,
          textAlign: "center",
        }}
      >
        {champ.name}
      </div>
      <div
        style={{
          fontSize: "var(--text-sm)",
          color: "#fff",
          fontWeight: 700,
          textAlign: "center",
        }}
      >
        Super Bowl Champions
      </div>
      <div
        style={{
          fontSize: "var(--text-sm)",
          color: "var(--text-muted)",
          textAlign: "center",
        }}
      >
        {champ.wins}-{champ.losses} Record · Championship clinched
      </div>
      {recap && (
        <div style={{
          minWidth: 280,
          maxWidth: 440,
          background: "rgba(17,24,39,0.72)",
          border: "1px solid rgba(255,255,255,0.12)",
          borderRadius: 12,
          padding: "10px 12px",
        }}>
          <div style={{ fontSize: "0.82rem", fontWeight: 700, color: "var(--text)" }}>
            {recap}
          </div>
        </div>
      )}
      {pressure && (
        <div style={{
          minWidth: 280,
          maxWidth: 440,
          background: "rgba(17,24,39,0.72)",
          border: "1px solid rgba(255,255,255,0.12)",
          borderRadius: 12,
          padding: "10px 12px",
        }}>
          <div style={{ fontSize: "0.75rem", color: "var(--text-subtle)", marginBottom: 4 }}>Franchise pressure context</div>
          <div style={{ fontSize: "0.82rem", color: "var(--text-muted)" }}>
            Owner {pressure.owner.state} · Fans {pressure.fans.state} · Media {pressure.media.state}
          </div>
          <div style={{ fontSize: "0.78rem", color: "var(--text-subtle)", marginTop: 4 }}>
            {pressure.consequence}
          </div>
        </div>
      )}

      {chemistry && (
        <div style={{
          minWidth: 280,
          maxWidth: 440,
          background: "rgba(17,24,39,0.72)",
          border: "1px solid rgba(255,255,255,0.12)",
          borderRadius: 12,
          padding: "10px 12px",
        }}>
          <div style={{ fontSize: "0.75rem", color: "var(--text-subtle)", marginBottom: 4 }}>Locker-room recap</div>
          <div style={{ fontSize: "0.82rem", color: "var(--text)" }}>{chemistry.state} ({chemistry.score}/100)</div>
          <div style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginTop: 4 }}>{chemistry.reasons?.[0] ?? "Chemistry held steady."}</div>
        </div>
      )}
      {investments && (
        <div style={{
          minWidth: 280,
          maxWidth: 440,
          background: "rgba(17,24,39,0.72)",
          border: "1px solid rgba(255,255,255,0.12)",
          borderRadius: 12,
          padding: "10px 12px",
        }}>
          <div style={{ fontSize: "0.75rem", color: "var(--text-subtle)", marginBottom: 4 }}>Organizational investment recap</div>
          <div style={{ fontSize: "0.82rem", color: "var(--text-muted)" }}>
            {investments.stadiumLabel} · {investments.concessionsLabel}
          </div>
          <div style={{ fontSize: "0.78rem", color: "var(--text-subtle)", marginTop: 4 }}>
            Training and facilities shifted free-agent appeal by {investments.freeAgentAppealDelta >= 0 ? "+" : ""}{investments.freeAgentAppealDelta}; scouting confidence shifted by {investments.scoutingConfidenceDelta >= 0 ? "+" : ""}{investments.scoutingConfidenceDelta}.
          </div>
        </div>
      )}
      {organization && (
        <div
          style={{
            width: "min(540px, 92vw)",
            borderRadius: 12,
            border: "1px solid var(--hairline)",
            background: "rgba(12,18,31,0.72)",
            padding: "12px 14px",
          }}
        >
          <div style={{ fontSize: "0.68rem", letterSpacing: "0.16em", textTransform: "uppercase", color: "var(--text-subtle)" }}>
            Organization quality
          </div>
          <div style={{ fontSize: "0.82rem", color: "var(--text)" }}>Development {organization.developmentEnvironment.state} · Recovery {organization.recoveryEnvironment.state}</div>
          <div style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginTop: 4 }}>{organization.developmentEnvironment.reasons?.[0] ?? "Development context remained stable."}</div>
        </div>
      )}

      {coachingMoment && (
        <div style={{
          minWidth: 280,
          maxWidth: 440,
          background: "rgba(17,24,39,0.72)",
          border: "1px solid rgba(255,255,255,0.12)",
          borderRadius: 12,
          padding: "10px 12px",
        }}>
          <div style={{ fontSize: "0.75rem", color: "var(--text-subtle)", marginBottom: 4 }}>Coaching carousel watch</div>
          <div style={{ fontSize: "0.82rem", color: "var(--text)" }}>{coachingMoment.title}</div>
          <div style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginTop: 4 }}>{coachingMoment.detail}</div>
        </div>
      )}
      </div>
      {/* The primary action is outside the scrolling body: always visible,
          never overlapping the content, padded past the safe-area inset. */}
      <div
        data-testid="season-complete-actions"
        style={{
          flexShrink: 0,
          display: "flex",
          justifyContent: "center",
          padding: "var(--space-3) var(--space-4) calc(var(--space-4) + var(--safe-bottom, env(safe-area-inset-bottom, 0px)))",
          backgroundColor: "#0b1018",
          borderTop: "1px solid rgba(255,255,255,0.10)",
        }}
      >
        <button
          ref={proceedRef}
          className="btn btn-primary"
          data-testid="season-complete-proceed"
          onClick={onProceed}
          style={{
            minWidth: 220,
            minHeight: 44,
            fontSize: "var(--text-base)",
            fontWeight: 800,
          }}
        >
          Proceed to Offseason
        </button>
      </div>
      </div>
    </div>
  );
}

// ── Wrapper Component ────────────────────────────────────────────────────────

export default function MilestoneModal({
  league,
  seasonFinale = null,
  onDismissPlayoffs,
  onDismissChampion,
  // Explicit focus return target from the action that started the simulation
  // these milestones appear after (see utils/focusReturn.js).
  returnFocus = null,
}) {
  const [showPlayoffs, setShowPlayoffs] = useState(false);
  const [showChampion, setShowChampion] = useState(false);

  // Track seen milestones to prevent re-showing
  const [seenPlayoffSeeds, setSeenPlayoffSeeds] = useState(null);
  // The Season Complete splash is scoped to (league, season), not to the
  // champion: a repeat champion next season, or another league at the same
  // season number, still gets its splash. `shownSeasonKey` stops re-opening it
  // within this session; an explicit "Proceed" persists the dismissal.
  const [shownSeasonKey, setShownSeasonKey] = useState(null);
  const leagueIdentity = getLeagueIdentity(league);
  const seasonLabel = league?.year ?? league?.seasonId ?? null;
  const seasonCompleteKey = seasonCompleteDismissalKey(leagueIdentity, seasonLabel);
  // Unscoped fallback (missing league id/season): in-session only, never persisted.
  const sessionSeasonKey = seasonCompleteKey ?? `session:${String(leagueIdentity ?? "?")}:${String(seasonLabel ?? "?")}:${String(league?.championTeamId ?? "?")}`;

  // Detect playoff phase entry
  useEffect(() => {
    if (
      league?.phase === "playoffs" &&
      league?.playoffSeeds &&
      JSON.stringify(league.playoffSeeds) !== JSON.stringify(seenPlayoffSeeds)
    ) {
      setShowPlayoffs(true);
      setSeenPlayoffSeeds(league.playoffSeeds);
    }
  }, [league?.phase, league?.playoffSeeds]);

  // Detect season complete (transition to offseason_resign with a champion)
  useEffect(() => {
    if (
      league?.phase === "offseason_resign" &&
      league?.championTeamId != null &&
      sessionSeasonKey !== shownSeasonKey &&
      !isDismissed(seasonCompleteKey)
    ) {
      setShowChampion(true);
      setShownSeasonKey(sessionSeasonKey);
    }
  }, [league?.phase, league?.championTeamId, sessionSeasonKey, seasonCompleteKey]);

  // The splash belongs to the re-signing window; once the offseason moves on
  // (e.g. advanced without pressing "Proceed"), it must not cover later screens.
  useEffect(() => {
    if (showChampion && league?.phase && league.phase !== "offseason_resign") setShowChampion(false);
  }, [league?.phase, showChampion]);

  // The bracket belongs to the playoffs. When the phase moves on (e.g. Sim to
  // Offseason finishes with the bracket still open) it closes, so the Season
  // Complete splash owns the screen alone. The worker reports the re-signing
  // phase before the champion; while the splash is still due, the bracket
  // stays up until the splash replaces it, so focus never drops behind the
  // modals in that gap (it would land on the page, then jump to the splash).
  const seasonCompleteDue = league?.phase === "offseason_resign"
    && sessionSeasonKey !== shownSeasonKey
    && !isDismissed(seasonCompleteKey);
  useEffect(() => {
    if (showPlayoffs && league?.phase && league.phase !== "playoffs" && !seasonCompleteDue) setShowPlayoffs(false);
  }, [league?.phase, showPlayoffs, seasonCompleteDue]);
  // Season Complete is exclusive: opening it closes the bracket.
  useEffect(() => {
    if (showChampion && showPlayoffs) setShowPlayoffs(false);
  }, [showChampion, showPlayoffs]);

  return (
    <>
      {/* Stays mounted so its last render knows why it closes: dismissed
          (focus returns) or replaced by Season Complete (focus moves on).
          Never both open, even in the render before the effects settle. */}
      <PlayoffBracketModal
        open={showPlayoffs && !showChampion}
        replaced={showChampion}
        returnFocus={returnFocus}
        playoffSeeds={league?.playoffSeeds}
        teams={league?.teams}
        onDismiss={() => {
          setShowPlayoffs(false);
          onDismissPlayoffs?.();
        }}
      />
      {showChampion && (
        <SeasonCompleteSplash
          championTeamId={league?.championTeamId}
          teams={league?.teams}
          league={league}
          superBowl={deriveSuperBowlResult(league, seasonFinale)}
          returnFocus={returnFocus}
          onProceed={() => {
            // Explicit user dismissal: persist it for this league + season.
            markDismissed(seasonCompleteKey);
            setShowChampion(false);
            onDismissChampion?.();
          }}
        />
      )}
    </>
  );
}

export { PlayoffBracketModal, SeasonCompleteSplash };
