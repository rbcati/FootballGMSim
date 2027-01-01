/**
 * LiveGame.jsx
 *
 * Phase-4 live game viewer.  Shown as a panel when the worker is
 * simulating a week; stays visible after simulation ends to show results.
 *
 * Architecture:
 *  - Receives `gameEvents` — an array of GAME_EVENT payloads emitted by the
 *    worker after each individual game finishes.  One entry per game.
 *  - Each event: { gameId, week, homeId, awayId, homeName, awayName,
 *                  homeAbbr, awayAbbr, homeScore, awayScore }
 *  - The user's own game is identified via `league.userTeamId`.
 *  - Synthetic play-by-play runs on an interval while simulating; text is
 *    generated from team abbreviations so it's always plausible.
 *  - "Skip to End" sets a local flag that suppresses new play lines and
 *    waits quietly for WEEK_COMPLETE.
 *
 * Layout:
 *   ┌──────────────── Header (LIVE dot / title / Skip button) ──────────────┐
 *   │ Progress bar                                                           │
 *   ├───────────────────────────────┬───────────────────────────────────────┤
 *   │  Scoreboard (left column)     │  Play-by-play log (right column)      │
 *   │  • All matchup cards          │  • Scrolling text for user's game     │
 *   │  • User game highlighted      │  • Auto-scroll to bottom              │
 *   └───────────────────────────────┴───────────────────────────────────────┘
 */

import React, {
  useState,
  useEffect,
  useRef,
  useMemo,
  useCallback,
} from "react";
import { getClickableCardProps } from "../utils/clickableCard.js";
import { buildCompletedGamePresentation, openResolvedBoxScore } from "../utils/boxScoreAccess.js";
import { buildWeeklyRecapMetrics } from "../utils/weeklyRecapMetrics.js";
import { getUserPlayoffStatus } from "../utils/userWeeklyGames.js";

// ── Momentum Bar ───────────────────────────────────────────────────────────────
// Shows which team has the momentum based on recent plays.

function MomentumBar({ homeAbbr, awayAbbr, momentum }) {
  // momentum: -100 (all away) to +100 (all home). 0 = neutral.
  const clampedMom = Math.max(-100, Math.min(100, momentum));
  const homeColor = teamColor(homeAbbr);
  const awayColor = teamColor(awayAbbr);
  // Map -100..+100 to left%: 0%=all away, 50%=neutral, 100%=all home
  const filledPct = (clampedMom + 100) / 2; // 0-100

  return (
    <div style={{ padding: "var(--space-2) var(--space-4)", borderBottom: "1px solid var(--hairline)" }}>
      <div style={{ display: "flex", alignItems: "center", gap: "var(--space-2)", marginBottom: 4 }}>
        <span style={{ fontSize: 10, fontWeight: 700, color: awayColor, minWidth: 28 }}>{awayAbbr}</span>
        <div style={{ flex: 1, height: 6, background: "var(--surface-strong)", borderRadius: "var(--radius-pill)", overflow: "hidden", position: "relative" }}>
          {/* Away momentum (red side) */}
          <div style={{
            position: "absolute", top: 0, left: 0, bottom: 0,
            width: `${Math.max(0, 50 - filledPct)}%`,
            background: awayColor, opacity: 0.7,
            borderRadius: "var(--radius-pill)",
            transition: "width 0.8s cubic-bezier(0.2,0.8,0.2,1)",
          }} />
          {/* Home momentum (blue side) */}
          <div style={{
            position: "absolute", top: 0, right: 0, bottom: 0,
            width: `${Math.max(0, filledPct - 50)}%`,
            background: homeColor, opacity: 0.7,
            borderRadius: "var(--radius-pill)",
            transition: "width 0.8s cubic-bezier(0.2,0.8,0.2,1)",
          }} />
          {/* Center marker */}
          <div style={{ position: "absolute", top: -1, bottom: -1, left: "50%", width: 2, background: "var(--hairline-strong)", transform: "translateX(-50%)" }} />
        </div>
        <span style={{ fontSize: 10, fontWeight: 700, color: homeColor, minWidth: 28, textAlign: "right" }}>{homeAbbr}</span>
      </div>
      <div style={{ textAlign: "center", fontSize: 9, color: "var(--text-subtle)", textTransform: "uppercase", letterSpacing: "0.5px" }}>
        Momentum
        {Math.abs(clampedMom) > 25 && (
          <span style={{ marginLeft: 4, color: clampedMom > 0 ? homeColor : awayColor }}>
            → {clampedMom > 0 ? homeAbbr : awayAbbr}
          </span>
        )}
      </div>
    </div>
  );
}

// ── Quarter Score Display ──────────────────────────────────────────────────────

function QuarterScores({ homeAbbr, awayAbbr, quarterScores }) {
  // quarterScores: { home: [q1,q2,q3,q4], away: [q1,q2,q3,q4] }
  const { home = [], away = [] } = quarterScores ?? {};
  const labels = ["Q1","Q2","Q3","Q4","OT"];

  const maxQ = Math.max(home.length, away.length, 4);
  const cols = Array.from({ length: maxQ }, (_, i) => i);

  return (
    <div style={{
      padding: "var(--space-2) var(--space-4)",
      borderBottom: "1px solid var(--hairline)",
      overflowX: "auto",
    }}>
      <div className="quarter-scores">
        {/* Header */}
        <div className="q-cell q-header" />
        {cols.map(i => (
          <div key={i} className="q-cell q-header">{labels[i] ?? `Q${i+1}`}</div>
        ))}
        <div className="q-cell q-header">T</div>

        {/* Away row */}
        <div className="q-cell q-team" style={{ color: "var(--text)", fontWeight: 700, fontSize: "var(--text-xs)" }}>{awayAbbr}</div>
        {cols.map(i => (
          <div key={i} className="q-cell q-score" style={{ fontSize: "var(--text-xs)", color: "var(--text)" }}>
            {away[i] ?? (i < maxQ ? "—" : "")}
          </div>
        ))}
        <div className="q-cell q-total" style={{ fontSize: "var(--text-xs)", color: "var(--text)" }}>
          {away.reduce((s, v) => s + v, 0)}
        </div>

        {/* Home row */}
        <div className="q-cell q-team" style={{ color: "var(--accent)", fontWeight: 700, fontSize: "var(--text-xs)" }}>{homeAbbr}</div>
        {cols.map(i => (
          <div key={i} className="q-cell q-score" style={{ fontSize: "var(--text-xs)", color: "var(--text)" }}>
            {home[i] ?? (i < maxQ ? "—" : "")}
          </div>
        ))}
        <div className="q-cell q-total" style={{ fontSize: "var(--text-xs)", color: "var(--accent)" }}>
          {home.reduce((s, v) => s + v, 0)}
        </div>
      </div>
    </div>
  );
}

// ── Idle-team copy ────────────────────────────────────────────────────────────

/** Why the user has no game: a real bye, or a postseason the team is not playing in. */
function getIdleTeamLabel(league) {
  const status = getUserPlayoffStatus(league);
  if (status === "missed") return "Your team missed the playoffs";
  if (status === "eliminated") return "Your team is out of the playoffs";
  if (status === "bye") return "Your team has a first-round bye";
  const phase = league?.phase;
  return !phase || phase === "regular" || phase === "preseason"
    ? "Your team is on a bye this week"
    : "Your team has no game this week";
}

// ── Numeric helper ─────────────────────────────────────────────────────────────

function safeScore(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

// ── Palette helper ─────────────────────────────────────────────────────────────

function teamColor(abbr = "") {
  const palette = [
    "#0A84FF",
    "#34C759",
    "#FF9F0A",
    "#FF453A",
    "#5E5CE6",
    "#64D2FF",
    "#FFD60A",
    "#30D158",
    "#FF6961",
    "#AEC6CF",
    "#FF6B35",
    "#B4A0E5",
  ];
  let hash = 0;
  for (let i = 0; i < abbr.length; i++)
    hash = abbr.charCodeAt(i) + ((hash << 5) - hash);
  return palette[Math.abs(hash) % palette.length];
}

// ── Animated "LIVE" indicator ─────────────────────────────────────────────────

function LiveDot() {
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
      <span
        style={{
          width: 8,
          height: 8,
          borderRadius: "50%",
          background: "var(--danger)",
          display: "inline-block",
          animation: "lgLivePulse 1.1s ease-in-out infinite",
        }}
      />
      <style>{`@keyframes lgLivePulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.85)}}`}</style>
    </span>
  );
}

// ── Team badge (circular) ─────────────────────────────────────────────────────

function TeamBadge({ abbr, size = 36, isUser = false }) {
  const color = teamColor(abbr);
  return (
    <div
      style={{
        width: size,
        height: size,
        borderRadius: "50%",
        background: `${color}22`,
        border: `2px solid ${isUser ? "var(--accent)" : color}`,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        fontWeight: 900,
        fontSize: size * 0.3,
        color: isUser ? "var(--accent)" : color,
        flexShrink: 0,
        letterSpacing: "-0.5px",
      }}
    >
      {abbr?.slice(0, 3) ?? "?"}
    </div>
  );
}

// ── Scoreboard card (one per matchup) ────────────────────────────────────────

function MatchupCard({ event, userTeamId, pending, onOpenBoxScore }) {
  const { homeId, awayId, homeAbbr, awayAbbr, homeScore, awayScore } = event;
  const numericUserTeamId = Number(userTeamId);
  const isUser = Number(homeId) === numericUserTeamId || Number(awayId) === numericUserTeamId;
  const finished = !pending;
  const presentation = buildCompletedGamePresentation(event, { source: "live_game_matchup" });
  const handleClick = () => openResolvedBoxScore(event, { source: "live_game_matchup" }, onOpenBoxScore);
  const interactive = finished && Boolean(onOpenBoxScore && presentation.canOpen);
  const interactiveProps = getClickableCardProps({
    onOpen: handleClick,
    disabled: !interactive,
    ariaLabel: interactive ? `Open box score for ${awayAbbr} at ${homeAbbr}` : undefined,
  });

  return (
    <div
      className={`matchup-card ${isUser ? "user-game" : ""} ${interactive ? "clickable-card" : ""}`}
      style={{
        padding: "var(--space-3) var(--space-4)",
        minWidth: 0,
        display: "flex",
        alignItems: "center",
        gap: "var(--space-3)",
        ...(isUser
          ? {
              borderColor: "var(--accent)",
              boxShadow: "0 0 0 1px var(--accent)",
            }
          : {}),
        cursor: interactive ? "pointer" : "default",
      }}
      {...interactiveProps}
      {...(interactive ? { "data-testid": "completed-game-link" } : {})}
    >
      {/* Away team */}
      <TeamBadge abbr={awayAbbr} size={32} isUser={Number(awayId) === numericUserTeamId} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div
          style={{
            fontSize: "var(--text-xs)",
            fontWeight: 700,
            color:
              Number(awayId) === numericUserTeamId ? "var(--accent)" : "var(--text-muted)",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {awayAbbr}
        </div>
        <div
          style={{
            fontSize: "var(--text-xl)",
            fontWeight: 800,
            lineHeight: 1.1,
            color:
              finished && awayScore > homeScore
                ? "var(--text)"
                : "var(--text-muted)",
          }}
        >
          {awayScore}
        </div>
      </div>

      <div style={{ textAlign: "center", flexShrink: 0, minWidth: 40 }}>
        {finished ? (
          <span
            style={{
              fontSize: "var(--text-xs)",
              color: "var(--success)",
              fontWeight: 700,
            }}
          >
            FINAL
          </span>
        ) : (
          <span
            style={{
              fontSize: "var(--text-xs)",
              color: "var(--accent)",
              fontWeight: 600,
            }}
          >
            LIVE
          </span>
        )}
      </div>

      {/* Home team */}
      <div style={{ flex: 1, minWidth: 0, textAlign: "right" }}>
        <div
          style={{
            fontSize: "var(--text-xs)",
            fontWeight: 700,
            color:
              Number(homeId) === numericUserTeamId ? "var(--accent)" : "var(--text-muted)",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {homeAbbr}
        </div>
        <div
          style={{
            fontSize: "var(--text-xl)",
            fontWeight: 800,
            lineHeight: 1.1,
            color:
              finished && homeScore > awayScore
                ? "var(--text)"
                : "var(--text-muted)",
          }}
        >
          {homeScore}
        </div>
      </div>
      <TeamBadge abbr={homeAbbr} size={32} isUser={Number(homeId) === numericUserTeamId} />
      {interactive ? <span className="clickable-card__chevron" aria-hidden="true">›</span> : null}
    </div>
  );
}

// ── Pending (not-yet-resolved) game placeholder ───────────────────────────────

function PendingCard({ game, teamById, userTeamId }) {
  const home = teamById[game.home] ?? { abbr: "???", id: game.home };
  const away = teamById[game.away] ?? { abbr: "???", id: game.away };
  const numericUserTeamId = Number(userTeamId);
  const isUser = Number(home.id) === numericUserTeamId || Number(away.id) === numericUserTeamId;
  return (
    <div
      className={`matchup-card pending ${isUser ? "user-game" : ""}`}
      style={{
        padding: "var(--space-3) var(--space-4)",
        display: "flex",
        alignItems: "center",
        gap: "var(--space-3)",
        opacity: 0.6,
        ...(isUser ? { borderColor: "var(--accent)" } : {}),
      }}
    >
      <TeamBadge abbr={away.abbr} size={32} isUser={Number(away.id) === numericUserTeamId} />
      <div
        style={{
          flex: 1,
          textAlign: "center",
          fontSize: "var(--text-xs)",
          color: "var(--text-subtle)",
        }}
      >
        {away.abbr} @ {home.abbr}
      </div>
      <TeamBadge abbr={home.abbr} size={32} isUser={Number(home.id) === numericUserTeamId} />
    </div>
  );
}

// ── Mobile sticky scorebug ────────────────────────────────────────────────────
// Compact broadcast-style score strip for the user's in-progress game.

function MobileScorebug({ awayAbbr, homeAbbr, awayScore, homeScore, quarter, homeHasBall }) {
  const awayColor = teamColor(awayAbbr);
  const homeColor = teamColor(homeAbbr);
  const possessor = homeHasBall ? homeAbbr : awayAbbr;
  return (
    <div className="lg-scorebug" data-testid="live-scorebug">
      <div className={`lg-scorebug__team${homeHasBall ? '' : ' has-ball'}`}>
        <span className="lg-scorebug__abbr" style={{ color: awayColor }}>{awayAbbr}</span>
        <span className="lg-scorebug__score">{awayScore}</span>
      </div>
      <div className="lg-scorebug__center">
        <span className="lg-scorebug__clock">Q{quarter}</span>
        <span className="lg-scorebug__poss" aria-label={`Possession: ${possessor}`}>
          {homeHasBall ? '◄' : '►'} {possessor} ball
        </span>
      </div>
      <div className={`lg-scorebug__team${homeHasBall ? ' has-ball' : ''}`}>
        <span className="lg-scorebug__score">{homeScore}</span>
        <span className="lg-scorebug__abbr" style={{ color: homeColor }}>{homeAbbr}</span>
      </div>
    </div>
  );
}

// ── Final result card (broadcast "FINAL" framing) ─────────────────────────────

function LiveFinalCard({ framing, recapGame, recapText, onOpenBoxScore }) {
  if (!framing) return null;
  const toneColor =
    framing.tone === 'win' ? 'var(--success)' : framing.tone === 'loss' ? 'var(--danger)' : 'var(--warning)';
  const awayWinner = !framing.tied && !framing.homeWon;
  const homeWinner = !framing.tied && framing.homeWon;
  return (
    <div className="lg-final-card" data-testid="live-final-card" style={{ borderColor: `${toneColor}55` }}>
      <div className="lg-final-card__badge" style={{ color: toneColor, borderColor: `${toneColor}66` }}>
        {framing.label}
      </div>
      <div className="lg-final-card__score">
        <div className={`lg-final-card__team${awayWinner ? ' is-winner' : ''}`}>
          <span className="lg-final-card__abbr">{recapGame.awayAbbr}</span>
          <span className="lg-final-card__pts">{framing.awayScore}</span>
        </div>
        <span className="lg-final-card__sep">–</span>
        <div className={`lg-final-card__team${homeWinner ? ' is-winner' : ''}`}>
          <span className="lg-final-card__pts">{framing.homeScore}</span>
          <span className="lg-final-card__abbr">{recapGame.homeAbbr}</span>
        </div>
      </div>
      {recapText ? <div className="lg-final-card__recap">{recapText}</div> : null}
      {framing.gameId != null ? (
        <button
          type="button"
          className="lg-final-card__cta"
          data-testid="live-final-boxscore"
          onClick={() => onOpenBoxScore?.(framing.gameId)}
        >
          View Game Book ›
        </button>
      ) : null}
    </div>
  );
}

// ── Key moments strip ─────────────────────────────────────────────────────────

function KeyMomentsStrip({ moments }) {
  if (!moments?.length) return null;
  return (
    <div className="lg-key-moments" data-testid="live-key-moments">
      <div className="lg-key-moments__label">Key Moments</div>
      <div className="lg-key-moments__list">
        {moments.map((m) => (
          <span key={m.id} className={`lg-key-moments__item lg-key-moments__item--${m.tone}`}>
            {m.quarter ? `Q${m.quarter} ` : ''}{m.text}
          </span>
        ))}
      </div>
    </div>
  );
}

// ── Synthetic play-by-play generator ─────────────────────────────────────────
// Generates believable play descriptions from team abbreviations.
// These are entirely synthetic — the simulator doesn't produce play logs.

const PLAY_POOL = [
  (o, d, g) =>
    `${o} — ${g >= 15 ? "deep pass complete" : "short pass complete"} for ${g} yds`,
  (o, d, g) => `${o} — QB scrambles for ${g} yds`,
  (o, d, g) => `${o} — run up the middle, ${g} yds`,
  (o, d, g) => `${o} — stretch run to the outside, ${g} yds`,
  (o, d, g) => `${d} — sack! QB brought down, loss of ${(g % 8) + 1} yds`,
  (o, d, g) => `${o} — pass incomplete, ${d} breaks it up`,
  (o, d, g) => `${o} — TOUCHDOWN! 6 pts`,
  (o, d, g) => `${o} — field goal attempt... GOOD! 3 pts`,
  (o, d, g) => `${d} — INTERCEPTION! Ball at the ${g} yd line`,
  (o, d, g) => `${o} — punt, ${d} fair catch at their ${g} yd line`,
  (o, d, g) => `${o} — penalty: false start, 5 yd loss`,
  (o, d, g) => `${o} — 4th-and-short: QB sneak, 1st down`,
  (o, d, g) => `${d} — pass interference called, ${g} yds`,
  (o, d, g) => `${o} — play-action fake, ${g} yd gain`,
  (o, d, g) => `${o} — screen pass, ${g} yds after catch`,
  (o, d, g) => `${o} — FUMBLE recovered by ${d}!`,
  (o, d, g) => `${o} — 3rd-and-long conversion, ${g} yds`,
  (o, d, g) => `${d} — safety! 2 pts`,
];

function generatePlay(homeAbbr, awayAbbr, seed = 0) {
  const isHome = (seed ^ 0x5f) % 3 !== 0;
  const off = isHome ? homeAbbr : awayAbbr;
  const def = isHome ? awayAbbr : homeAbbr;
  const gain = ((seed * 13 + 7) % 28) + 1;
  const tplIdx = (seed * 7 + 3) % PLAY_POOL.length;
  return PLAY_POOL[tplIdx](off, def, gain);
}

// ── Main component ────────────────────────────────────────────────────────────

export default function LiveGame({
  simulating,
  simProgress,
  league,
  lastResults,
  simulatedWeek,
  gameEvents,
  onOpenBoxScore,
  error,
  busy,
}) {
  const [visible, setVisible] = useState(false);
  const [plays, setPlays] = useState([]);
  const [skipping, setSkipping] = useState(false);
  const [prevSim, setPrevSim] = useState(false);
  const [overlayEvent, setOverlayEvent] = useState(null);
  const [momentum, setMomentum] = useState(0); // -100 to +100 (positive = home momentum)
  const [quarterScores, setQuarterScores] = useState({ home: [], away: [] });
  const [driveCount, setDriveCount] = useState(0);
  const [logCollapsed, setLogCollapsed] = useState(false);
  const playLogRef = useRef(null);
  const intervalRef = useRef(null);
  const playCountRef = useRef(0);

  // ── Build fast-lookup maps ───────────────────────────────────────────────

  const teamById = useMemo(() => {
    const map = {};
    (league?.teams ?? []).forEach((t) => {
      map[t.id] = t;
    });
    return map;
  }, [league?.teams]);

  const toId = (value) => {
    if (value && typeof value === "object") return Number(value.id);
    return Number(value);
  };

  const simContextWeek = useMemo(() => {
    if (simulating) return league?.week ?? null;
    if (simulatedWeek != null) return simulatedWeek;
    if ((lastResults?.length ?? 0) > 0 && league?.week != null) {
      return Math.max(1, Number(league.week) - 1);
    }
    return league?.week ?? null;
  }, [simulating, simulatedWeek, lastResults, league?.week]);

  // Games currently scheduled for this week that haven't resolved yet
  const weekGames = useMemo(() => {
    if (!league?.schedule?.weeks || !simContextWeek) return [];
    const wd = league.schedule.weeks.find((w) => w.week === simContextWeek);
    return wd?.games ?? [];
  }, [league?.schedule, simContextWeek]);

  // The user's team's game from the current week schedule
  const userGame = useMemo(() => {
    if (league?.userTeamId == null) return null;
    return (
      weekGames.find(
        (g) =>
          toId(g.home) === Number(league.userTeamId) ||
          toId(g.away) === Number(league.userTeamId),
      ) ?? null
    );
  }, [weekGames, league?.userTeamId]);

  // Resolved GAME_EVENT for the user's game (if simulation already finished it)
  const userEvent = useMemo(() => {
    if (league?.userTeamId == null) return null;
    return (
      (gameEvents ?? []).find(
        (e) => Number(e.homeId) === Number(league.userTeamId) || Number(e.awayId) === Number(league.userTeamId),
      ) ?? null
    );
  }, [gameEvents, league?.userTeamId]);

  const userHomeAbbr =
    userEvent?.homeAbbr ??
    (userGame ? teamById[toId(userGame.home)]?.abbr : null) ??
    "???";
  const userAwayAbbr =
    userEvent?.awayAbbr ??
    (userGame ? teamById[toId(userGame.away)]?.abbr : null) ??
    "???";

  // ── Show / hide logic ────────────────────────────────────────────────────

  useEffect(() => {
    if (simulating && !prevSim) {
      // Simulation just started
      setVisible(true);
      setPlays([]);
      setSkipping(false);
      setMomentum(0);
      setQuarterScores({ home: [], away: [] });
      setDriveCount(0);
      playCountRef.current = 0;
    }
    setPrevSim(simulating);
  }, [simulating]);

  // ── Synthetic play ticker ────────────────────────────────────────────────

  const addPlay = useCallback(() => {
    if (skipping) return;
    const n = playCountRef.current++;
    const text = generatePlay(userHomeAbbr, userAwayAbbr, n);

    const lowerText = text.toLowerCase();
    const isHomePossession = lowerText.startsWith(userHomeAbbr.toLowerCase());

    // Update momentum: positive plays shift momentum toward the offensive team
    setMomentum(prev => {
      let delta = 0;
      if (lowerText.includes("touchdown"))      delta = isHomePossession ? 30 : -30;
      else if (lowerText.includes("field goal attempt... good")) delta = isHomePossession ? 15 : -15;
      else if (lowerText.includes("interception") || lowerText.includes("fumble")) delta = isHomePossession ? -25 : 25;
      else if (lowerText.includes("sack"))      delta = isHomePossession ? -10 : 10;
      else if (lowerText.includes("deep pass")) delta = isHomePossession ? 12 : -12;
      else if (lowerText.includes("safety"))    delta = isHomePossession ? -20 : 20;
      else                                      delta = isHomePossession ? 3 : -3;
      // Decay toward 0 (regression to mean)
      return Math.max(-100, Math.min(100, prev * 0.88 + delta));
    });

    // Simulate quarter score progression (roughly every 8 plays = 1 quarter)
    const quarterIdx = Math.floor(n / 8);
    if (lowerText.includes("touchdown") || lowerText.includes("field goal attempt... good")) {
      const pts = lowerText.includes("touchdown") ? 7 : 3;
      setQuarterScores(prev => {
        const q = Math.min(quarterIdx, 3);
        const newHome = [...prev.home];
        const newAway = [...prev.away];
        while (newHome.length <= q) newHome.push(0);
        while (newAway.length <= q) newAway.push(0);
        if (isHomePossession) newHome[q] += pts;
        else newAway[q] += pts;
        return { home: newHome, away: newAway };
      });
    }

    // Add drive summary every ~6 plays
    let entry = { id: n, text, isDrive: false, driveType: null };
    if (n > 0 && n % 6 === 0) {
      const driveTypes = [
        { type: "td", label: "Drive: TOUCHDOWN! 6+1 pts" },
        { type: "fg", label: "Drive: Field Goal. 3 pts" },
        { type: "punt", label: "Drive: 3-and-out. Punt." },
        { type: "to",  label: "Drive: Turnover on downs." },
      ];
      const dtIdx = (n * 3 + driveCount) % driveTypes.length;
      entry = { id: n, text, isDrive: true, ...driveTypes[dtIdx] };
      setDriveCount(c => c + 1);
    }

    setPlays((prev) => [...prev.slice(-59), entry]); // keep last 60 entries

    if (lowerText.includes("touchdown")) {
      setOverlayEvent({ type: "goal touchdown", text: "TOUCHDOWN" });
    } else if (lowerText.includes("field goal attempt... good")) {
      setOverlayEvent({ type: "goal field-goal-made", text: "FIELD GOAL" });
    } else if (
      lowerText.includes("interception") ||
      lowerText.includes("fumble")
    ) {
      setOverlayEvent({ type: "save turnover", text: "TURNOVER" });
    } else if (lowerText.includes("sack")) {
      setOverlayEvent({ type: "save sack", text: "SACK" });
    } else if (lowerText.includes("safety")) {
      setOverlayEvent({ type: "save safety", text: "SAFETY" });
    } else if (lowerText.includes("deep pass complete")) {
      setOverlayEvent({ type: "big-play", text: "BIG PLAY" });
    } else if (lowerText.includes("punt") || lowerText.includes("kick")) {
      setOverlayEvent({ type: "kick punt", text: "KICK" });
    } else {
      setOverlayEvent(null);
    }
  }, [skipping, userHomeAbbr, userAwayAbbr, driveCount]);

  useEffect(() => {
    if (!simulating || skipping) {
      clearInterval(intervalRef.current);
      return;
    }
    // Only generate plays when the user has a game this week
    if (!userGame && !userEvent) {
      clearInterval(intervalRef.current);
      return;
    }
    intervalRef.current = setInterval(addPlay, 700);
    return () => clearInterval(intervalRef.current);
  }, [simulating, skipping, addPlay, userGame, userEvent]);

  // Stop ticker when simulation finishes
  useEffect(() => {
    if (!simulating) clearInterval(intervalRef.current);
  }, [simulating]);

  // ── Auto-scroll play log ─────────────────────────────────────────────────

  useEffect(() => {
    if (playLogRef.current) {
      playLogRef.current.scrollTop = playLogRef.current.scrollHeight;
    }
  }, [plays]);

  // ── Skip to End ──────────────────────────────────────────────────────────

  const handleSkip = () => {
    setSkipping(true);
    clearInterval(intervalRef.current);
  };

  // ── Build scoreboard data ────────────────────────────────────────────────

  const userTeamId = league?.userTeamId;
  const numericUserTeamId = Number(userTeamId);

  // All resolved game events — then filtered to user's game only for the scoreboard.
  const liveEvents = gameEvents ?? [];
  // When live events were not retained (e.g. the Super Bowl advance also flips
  // the phase, which clears them), fall back to the authoritative WEEK_COMPLETE
  // results so the panel reports the games that actually resolved.
  const teamAbbrById = (id) => (league?.teams ?? []).find((t) => Number(t?.id) === Number(id))?.abbr;
  const resolvedEvents = liveEvents.length > 0 ? liveEvents : (!simulating ? (lastResults ?? []).map((r) => ({
    gameId: r.gameId,
    homeId: r.homeId,
    awayId: r.awayId,
    homeAbbr: teamAbbrById(r.homeId) ?? r.homeName?.slice(0, 3) ?? '???',
    awayAbbr: teamAbbrById(r.awayId) ?? r.awayName?.slice(0, 3) ?? '???',
    homeScore: r.homeScore,
    awayScore: r.awayScore,
    recapText: r.recapText ?? null,
  })) : []);
  const userResolvedEvents = resolvedEvents.filter(
    (e) => Number(e.homeId) === numericUserTeamId || Number(e.awayId) === numericUserTeamId,
  );
  const isFinished = !simulating && (lastResults?.length ?? 0) > 0;
  const totalWeekGames = Math.max(weekGames.length, simulating ? 0 : resolvedEvents.length);
  const resolvedCount = resolvedEvents.length;
  const simStatusLabel = simulating
    ? skipping
      ? 'Fast forwarding to final results…'
      : `Simulating week ${simContextWeek ?? ''} · ${simProgress}%`
    : isFinished
      ? `Week ${simContextWeek ?? ''} complete`
      : busy
        ? 'Processing game state…'
        : 'Awaiting next simulation';

  // Games still pending (not yet in gameEvents) — show only user's game.
  const resolvedGameIds = new Set(resolvedEvents.map((e) => e.gameId));
  const pendingGames = weekGames.filter((g) => {
    const id = `${league?.seasonId}_w${simContextWeek}_${toId(g.home)}_${toId(g.away)}`;
    return !resolvedGameIds.has(id);
  });
  const userPendingGames = pendingGames.filter(
    (g) => toId(g.home) === Number(userTeamId) || toId(g.away) === Number(userTeamId),
  );

  // Final results to show when sim is done — user's game only.
  const userLastResults = (lastResults ?? []).filter(
    (r) => Number(r.homeId) === Number(userTeamId) || Number(r.awayId) === Number(userTeamId),
  );
  const recapGame = userResolvedEvents[0] ?? (userLastResults[0] ? {
    homeId: userLastResults[0].homeId,
    awayId: userLastResults[0].awayId,
    homeAbbr: userLastResults[0].homeName?.slice(0, 3) ?? "???",
    awayAbbr: userLastResults[0].awayName?.slice(0, 3) ?? "???",
    homeScore: userLastResults[0].homeScore,
    awayScore: userLastResults[0].awayScore,
    recapText: userLastResults[0].recapText ?? null,
    teamDriveStats: userLastResults[0].teamDriveStats ?? null,
    teamStats: userLastResults[0].teamStats ?? userLastResults[0].teamDriveStats ?? null,
    simFactors: userLastResults[0].simFactors ?? null,
    scoringSummary: userLastResults[0].scoringSummary ?? [],
    driveSummary: userLastResults[0].driveSummary ?? [],
    quarterScores: userLastResults[0].quarterScores ?? null,
  } : null);
  const recapText = (() => {
    if (recapGame?.recapText) return recapGame.recapText;
    if (!recapGame) return null;
    const homeScore = recapGame.homeScore ?? 0;
    const awayScore = recapGame.awayScore ?? 0;
    if (homeScore === awayScore) {
      return "Dead even at the final whistle. Tough one to split.";
    }
    const homeWin = (recapGame.homeScore ?? 0) > (recapGame.awayScore ?? 0);
    const userIsHome = Number(recapGame.homeId) === numericUserTeamId;
    const userWon = userIsHome ? homeWin : !homeWin;
    const margin = Math.abs(homeScore - awayScore);
    if (userWon) {
      if (margin <= 3) return "Narrow win. You closed it out in the final stretch.";
      if (margin <= 10) return "Solid win. A clean result on both sides of the ball.";
      return "Statement win. Total control from kickoff to finish.";
    }
    if (margin <= 3) return "Heartbreaker. One possession away from flipping it.";
    if (margin <= 10) return "Competitive loss. You were in it, but couldn't finish.";
    return "Rough day. Regroup and reset before next week.";
  })();
  const statGridRows = buildWeeklyRecapMetrics(recapGame, userLastResults).map((row) => ({
    ...row,
    value: `${recapGame.awayAbbr} ${row.away.toFixed(row.digits)} · ${recapGame.homeAbbr} ${row.home.toFixed(row.digits)}`,
  }));
  const recapScoring = Array.isArray(recapGame?.scoringSummary) ? recapGame.scoringSummary.slice(-2) : [];
  const recapDrives = Array.isArray(recapGame?.driveSummary) ? recapGame.driveSummary.slice(-2) : [];

  // ── Week-results integrity ────────────────────────────────────────────────
  // Critical fix: the header counts ALL resolved games, but the scoreboard only
  // rendered the user's own game. When the user's game had no event/result (bye
  // week, late skip, or a data mismatch) the panel showed "No games to display"
  // even though other games had resolved. We now surface the resolved games we
  // DO have so the count and the scoreboard never contradict each other.
  const userHasResolved = userResolvedEvents.length > 0;
  const userHasLastResult = userLastResults.length > 0;
  const otherResolvedEvents = resolvedEvents.filter(
    (e) => Number(e.homeId) !== numericUserTeamId && Number(e.awayId) !== numericUserTeamId,
  );
  // Only fall back to league-wide results when the user has nothing of their own.
  const showOtherResolvedFallback =
    !simulating && !userHasResolved && !userHasLastResult && otherResolvedEvents.length > 0;
  const hasAnyResults = userHasResolved || userHasLastResult || showOtherResolvedFallback;
  const showEmptyState =
    !simulating && !hasAnyResults && userPendingGames.length === 0 && resolvedCount === 0;
  // Partial completion: some — but not all — of the week's games have resolved.
  const partialResults =
    !simulating && totalWeekGames > 0 && resolvedCount > 0 && resolvedCount < totalWeekGames;

  // ── Final-result framing for the user's game ──────────────────────────────
  const finalFraming = (() => {
    if (simulating || !recapGame) return null;
    const homeScore = safeScore(recapGame.homeScore);
    const awayScore = safeScore(recapGame.awayScore);
    const tied = homeScore === awayScore;
    const homeWon = homeScore > awayScore;
    const userIsHome = Number(recapGame.homeId) === numericUserTeamId;
    const userInGame = userIsHome || Number(recapGame.awayId) === numericUserTeamId;
    const userWon = userInGame && !tied && (userIsHome ? homeWon : !homeWon);
    const userLost = userInGame && !tied && !userWon;
    return {
      homeScore,
      awayScore,
      tied,
      homeWon,
      userWon,
      userLost,
      tone: userWon ? 'win' : userLost ? 'loss' : 'neutral',
      label: userWon ? 'FINAL · W' : userLost ? 'FINAL · L' : tied ? 'FINAL · T' : 'FINAL',
      gameId: recapGame.gameId ?? recapGame.id ?? null,
      winnerAbbr: tied ? null : homeWon ? recapGame.homeAbbr : recapGame.awayAbbr,
    };
  })();

  // ── Key Moments — distilled from the synthetic scoring run or recap data ──
  const keyMoments = (() => {
    const fromRecap = Array.isArray(recapGame?.scoringSummary) ? recapGame.scoringSummary : [];
    if (fromRecap.length) {
      return fromRecap.slice(-4).map((s, i) => ({
        id: `recap-${i}`,
        quarter: s.quarter ?? null,
        text: `${s.teamId === recapGame.homeId ? recapGame.homeAbbr : recapGame.awayAbbr} ${s.type ?? s.scoreType ?? 'Score'}`,
        tone: 'score',
      }));
    }
    // Live fallback: pull the scoring drive lines we already rendered in the feed.
    return plays
      .filter((p) => p.isDrive && (p.driveType === 'td' || p.driveType === 'fg'))
      .slice(-4)
      .map((p) => ({ id: `live-${p.id}`, quarter: null, text: p.label.replace(/^Drive:\s*/, ''), tone: 'score' }));
  })();

  // ── Live scorebug state (synthetic, mobile-first) ─────────────────────────
  const liveHomeScore = quarterScores.home.reduce((s, v) => s + v, 0);
  const liveAwayScore = quarterScores.away.reduce((s, v) => s + v, 0);
  const liveQuarter = Math.min(4, Math.floor(playCountRef.current / 8) + 1);
  const lastPlayText = plays.length ? plays[plays.length - 1].text : '';
  const homeHasBall = lastPlayText.toLowerCase().startsWith((userHomeAbbr || '').toLowerCase());
  const showScorebug =
    simulating && !skipping && (userGame || userEvent) && userHomeAbbr !== '???';

  if (!visible) return null;

  return (
    <div
      style={{
        background: "var(--surface)",
        border: "1px solid var(--hairline)",
        borderRadius: "var(--radius-lg)",
        marginBottom: "var(--space-6)",
        overflow: "hidden",
      }}
    >
      {/* ── Header ── */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "var(--space-3)",
          padding: "var(--space-3) var(--space-5)",
          background: "var(--surface-strong)",
          borderBottom: "1px solid var(--hairline)",
        }}
      >
        {simulating && <LiveDot />}
        <span
          style={{
            fontWeight: 700,
            fontSize: "var(--text-sm)",
            color: "var(--text)",
          }}
        >
          {simulating ? `Week ${simContextWeek ?? ""} · Live Simulation` : `Week ${simContextWeek ?? ""} · Final Results`}
        </span>
        <span style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>
          {simStatusLabel}
        </span>

        {simulating && !skipping && (
          <>
            <span
              style={{
                fontSize: "var(--text-xs)",
                color: "var(--text-muted)",
                marginLeft: 8,
              }}
            >
              {simProgress}%
            </span>
            <button
              className="btn"
              onClick={handleSkip}
              style={{
                marginLeft: "auto",
                background: "var(--surface-strong)",
                border: "1px solid var(--hairline)",
                borderRadius: "var(--radius-sm)",
                cursor: "pointer",
                fontSize: "var(--text-xs)",
                color: "var(--text-muted)",
                padding: "3px 10px",
                fontWeight: 600,
              }}
            >
              Skip to End
            </button>
          </>
        )}

        {simulating && skipping && (
          <span
            style={{
              marginLeft: "auto",
              fontSize: "var(--text-xs)",
              color: "var(--text-subtle)",
              fontStyle: "italic",
            }}
          >
            Waiting for results…
          </span>
        )}

        {!simulating && (
          <button
            className="btn"
            onClick={() => setVisible(false)}
            style={{
              marginLeft: "auto",
              background: "none",
              border: "none",
              cursor: "pointer",
              fontSize: 20,
              color: "var(--text-muted)",
              padding: "0 var(--space-1)",
              lineHeight: 1,
            }}
            aria-label="Close live game viewer"
          >
            ×
          </button>
        )}
      </div>
      <div style={{
        borderBottom: "1px solid var(--hairline)",
        background: "linear-gradient(180deg, rgba(255,255,255,0.04), transparent)",
        padding: "6px var(--space-5)",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
        flexWrap: "wrap",
      }}>
        <div style={{ fontSize: "var(--text-xs)", color: "var(--text-subtle)" }}>
          Games resolved: <strong style={{ color: "var(--text)" }}>{resolvedCount}</strong> / {totalWeekGames || "—"}
        </div>
        {partialResults ? (
          <div
            data-testid="live-partial-results"
            style={{ fontSize: "var(--text-xs)", color: "var(--warning)", fontWeight: 600 }}
          >
            ⚠ {totalWeekGames - resolvedCount} game{totalWeekGames - resolvedCount === 1 ? '' : 's'} still finishing — showing completed results.
          </div>
        ) : null}
        {error ? (
          <div style={{ fontSize: "var(--text-xs)", color: "var(--danger)" }}>
            Sim warning: {error}
          </div>
        ) : null}
      </div>

      {/* ── Sticky mobile scorebug (user's live game) ── */}
      {showScorebug && (
        <MobileScorebug
          awayAbbr={userAwayAbbr}
          homeAbbr={userHomeAbbr}
          awayScore={liveAwayScore}
          homeScore={liveHomeScore}
          quarter={liveQuarter}
          homeHasBall={homeHasBall}
        />
      )}

      {/* ── Progress bar ── */}
      {simulating && (
        <div style={{ height: 3, background: "var(--hairline)" }}>
          <div
            style={{
              height: "100%",
              width: `${simProgress}%`,
              background: skipping ? "var(--text-muted)" : "var(--accent)",
              transition: "width 0.2s ease",
            }}
          />
        </div>
      )}

      {/* ── Momentum Bar (only shown when user has a game) ── */}
      {simulating && !skipping && (userGame || userEvent) && userHomeAbbr !== "???" && (
        <MomentumBar
          homeAbbr={userHomeAbbr}
          awayAbbr={userAwayAbbr}
          momentum={momentum}
        />
      )}

      {/* ── Quarter Scores (shown when scores have started accumulating) ── */}
      {simulating && !skipping && (userGame || userEvent) && (quarterScores.home.length > 0 || quarterScores.away.length > 0) && (
        <QuarterScores
          homeAbbr={userHomeAbbr}
          awayAbbr={userAwayAbbr}
          quarterScores={quarterScores}
        />
      )}

      {/* ── Body: split scoreboard / play-by-play ── */}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 0,
          minHeight: 200,
        }}
      >
        {/* ── Left: Scoreboard ── */}
        <div
          style={{
            flex: "999 1 300px",
            padding: "var(--space-4)",
            borderRight: "1px solid var(--hairline)",
            borderBottom: "1px solid var(--hairline)", // fallback for wrapping
          }}
        >
          <div
            style={{
              fontSize: "var(--text-xs)",
              fontWeight: 700,
              textTransform: "uppercase",
              letterSpacing: "0.8px",
              color: "var(--text-muted)",
              marginBottom: "var(--space-3)",
            }}
          >
            Scoreboard — Week {simContextWeek ?? ""}
          </div>

          {/* Prominent FINAL framing for the user's completed game */}
          <LiveFinalCard
            framing={finalFraming}
            recapGame={recapGame}
            recapText={recapText}
            onOpenBoxScore={onOpenBoxScore}
          />

          {/* Key moments distilled from the game's scoring */}
          {!simulating && <KeyMomentsStrip moments={keyMoments} />}

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))",
              gap: "var(--space-2)",
            }}
          >
            {/* User's finished game (GAME_EVENT received) */}
            {!finalFraming && userResolvedEvents.map((ev, i) => (
              <MatchupCard
                key={ev.gameId ?? i}
                event={ev}
                userTeamId={userTeamId}
                pending={false}
                onOpenBoxScore={onOpenBoxScore}
              />
            ))}

            {/* User's pending game (still in progress during sim) */}
            {simulating &&
              userPendingGames.map((g, i) => (
                <PendingCard
                  key={i}
                  game={g}
                  teamById={teamById}
                  userTeamId={userTeamId}
                />
              ))}

            {/* Post-sim fallback: show user's lastResult if no events (e.g. skip was used) */}
            {isFinished &&
              userResolvedEvents.length === 0 &&
              !finalFraming && userLastResults.map((r, i) => (
                <MatchupCard
                  key={i}
                  event={{
                    gameId: `fallback_${i}`,
                    homeId: r.homeId,
                    awayId: r.awayId,
                    homeAbbr: r.homeName?.slice(0, 3) ?? "???",
                    awayAbbr: r.awayName?.slice(0, 3) ?? "???",
                    homeScore: r.homeScore,
                    awayScore: r.awayScore,
                  }}
                  userTeamId={userTeamId}
                  pending={false}
                />
              ))}

            {/* Bug fix: the user has no game data this week (bye / skip / mismatch)
                but other games resolved — surface those so the panel never reads
                "No games to display" while completed games exist. */}
            {showOtherResolvedFallback &&
              otherResolvedEvents.slice(0, 8).map((ev, i) => (
                <MatchupCard
                  key={ev.gameId ?? `other_${i}`}
                  event={ev}
                  userTeamId={userTeamId}
                  pending={false}
                  onOpenBoxScore={onOpenBoxScore}
                />
              ))}

            {showEmptyState && (
              <p
                data-testid="live-scoreboard-empty"
                style={{
                  color: "var(--text-subtle)",
                  fontSize: "var(--text-xs)",
                  margin: 0,
                }}
              >
                {userPendingGames.length === 0 && (userGame || userEvent)
                  ? "Waiting for this week's results…"
                  : `${getIdleTeamLabel(league)} — no game to display.`}
              </p>
            )}
          </div>
        </div>

        {/* ── Right: Play-by-play log ── */}
        <div
          style={{
            flex: "1 1 280px",
            display: "flex",
            flexDirection: "column",
            borderTop: "1px solid var(--hairline)", // for wrapping
            marginTop: -1, // collapse double border if wrapped
          }}
        >
          <div
            style={{
              padding: "var(--space-3) var(--space-4)",
              borderBottom: "1px solid var(--hairline)",
              fontSize: "var(--text-xs)",
              fontWeight: 700,
              textTransform: "uppercase",
              letterSpacing: "0.8px",
              color: "var(--text-muted)",
              display: "flex",
              alignItems: "center",
              gap: "var(--space-2)",
            }}
          >
            {userHomeAbbr !== "???"
              ? `${userAwayAbbr} @ ${userHomeAbbr}`
              : "Play-by-play"}
            <button
              className="btn"
              onClick={() => setLogCollapsed((v) => !v)}
              style={{
                marginLeft: "auto",
                background: "var(--surface)",
                border: "1px solid var(--hairline)",
                borderRadius: "var(--radius-pill)",
                cursor: "pointer",
                fontSize: "var(--text-xs)",
                color: "var(--text-muted)",
                padding: "4px 10px",
                fontWeight: 700,
              }}
              aria-expanded={!logCollapsed}
            >
              {logCollapsed ? "▾ Expand recap" : "▴ Collapse recap"}
            </button>
          </div>
          {!logCollapsed && (
            <div
              ref={playLogRef}
              style={{
                flex: 1,
                overflowY: "auto",
                maxHeight: 280,
                minHeight: 150,
                padding: "var(--space-2) var(--space-3)",
                display: "flex",
                flexDirection: "column",
                gap: "var(--space-1)",
                position: "relative",
              }}
            >
            {!simulating && recapGame && (
              <div style={{
                border: "1px solid var(--hairline)",
                background: "linear-gradient(160deg, rgba(255,255,255,0.04), rgba(255,255,255,0.01))",
                borderRadius: "var(--radius-md)",
                padding: "var(--space-2) var(--space-3)",
                marginBottom: "var(--space-2)",
              }}>
                <div style={{ fontSize: "var(--text-xs)", textTransform: "uppercase", letterSpacing: ".06em", color: "var(--text-subtle)", marginBottom: 2 }}>
                  Week Recap
                </div>
                {statGridRows.length > 0 && (
                  <div style={{
                    display: "grid",
                    gridTemplateColumns: "1fr 1fr",
                    gap: "var(--space-1) var(--space-2)",
                    marginBottom: "var(--space-2)",
                  }}>
                    {statGridRows.map((row) => (
                      <div key={row.label} style={{ padding: "4px 6px", border: "1px solid var(--hairline)", borderRadius: "var(--radius-sm)" }}>
                        <div style={{ fontSize: "10px", color: "var(--text-subtle)", textTransform: "uppercase" }}>{row.label}</div>
                        <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>{row.value}</div>
                      </div>
                    ))}
                  </div>
                )}
                <div style={{ fontSize: "var(--text-sm)", fontWeight: 700, color: "var(--text)", fontStyle: "italic" }}>{recapText}</div>
                {!finalFraming ? <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>
                  {recapGame.awayAbbr} {recapGame.awayScore} - {recapGame.homeScore} {recapGame.homeAbbr}
                </div> : null}
                {!!recapScoring.length && (
                  <div style={{ fontSize: "var(--text-xs)", color: "var(--text-subtle)", marginTop: 6 }}>
                    Recent scores: {recapScoring.map((s) => `Q${s.quarter} ${s.teamId === recapGame.homeId ? recapGame.homeAbbr : recapGame.awayAbbr} ${s.type ?? s.scoreType ?? 'Score'}`).join(" · ")}
                  </div>
                )}
                {!!recapDrives.length && (
                  <div style={{ fontSize: "var(--text-xs)", color: "var(--text-subtle)", marginTop: 4 }}>
                    Key drives: {recapDrives.map((d) => `${d.teamAbbr ?? "Drive"} ${(d.result === "MissedFG" ? "Missed FG" : d.result) ?? d.summary ?? `${d.plays ?? 0}p/${d.yards ?? 0}y`}`).join(" · ")}
                  </div>
                )}
              </div>
            )}
            {overlayEvent && (
              <div
                className={`game-event-overlay ${overlayEvent.type}`}
                key={Date.now()}
              >
                <span className="event-text">{overlayEvent.text}</span>
              </div>
            )}
            {plays.length === 0 && simulating && !skipping && (
              <p
                style={{
                  color: "var(--text-subtle)",
                  fontSize: "var(--text-xs)",
                  margin: 0,
                  padding: "var(--space-2) 0",
                }}
              >
                {userGame || userEvent
                  ? "Simulation starting…"
                  : `${getIdleTeamLabel(league)}.`}
              </p>
            )}
            {skipping && (
              <p
                style={{
                  color: "var(--text-subtle)",
                  fontSize: "var(--text-xs)",
                  margin: 0,
                  padding: "var(--space-2) 0",
                  fontStyle: "italic",
                }}
              >
                Skipping to final results…
              </p>
            )}
            {!simulating && plays.length === 0 && (
              <p
                style={{
                  color: "var(--text-subtle)",
                  fontSize: "var(--text-xs)",
                  margin: 0,
                  padding: "var(--space-2) 0",
                }}
              >
                Simulation complete. Open the week recap above for final notes.
              </p>
            )}
            {plays.map((p) => {
              const isLatest = p.id === plays[plays.length - 1]?.id;
              if (p.isDrive) {
                return (
                  <div
                    key={p.id}
                    className={`drive-summary ${p.driveType ?? ""}`}
                    data-testid="live-play"
                    data-play-kind="drive"
                    style={{
                      animation: isLatest ? "lgFadeIn 0.22s ease" : "none",
                    }}
                  >
                    {p.label}
                  </div>
                );
              }
              // Classify the play so scoring / sacks / turnovers stand out without chips.
              const lower = p.text.toLowerCase();
              let kind = "routine";
              if (/touchdown|field goal|safety/.test(lower)) kind = "scoring";
              else if (/interception|fumble/.test(lower)) kind = "turnover";
              else if (/sack/.test(lower)) kind = "sack";
              const highlighted = kind !== "routine";
              return (
                <div
                  key={p.id}
                  data-testid="live-play"
                  data-play-kind={kind}
                  className={`lg-play lg-play--${kind}${isLatest ? " lg-play--latest" : ""}`}
                  style={{
                    fontSize: isLatest ? "var(--text-sm)" : "var(--text-xs)",
                    color: highlighted || isLatest ? "var(--text)" : "var(--text-muted)",
                    lineHeight: 1.4,
                    borderBottom: "1px solid var(--hairline)",
                    paddingBottom: "var(--space-1)",
                    fontWeight: highlighted ? 700 : isLatest ? 600 : 500,
                    opacity: highlighted || isLatest ? 1 : 0.82,
                    animation: isLatest ? "lgFadeIn 0.22s ease" : "none",
                  }}
                >
                  {p.text}
                </div>
              );
            })}
            <style>{`@keyframes lgFadeIn{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:translateY(0)}}`}</style>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
