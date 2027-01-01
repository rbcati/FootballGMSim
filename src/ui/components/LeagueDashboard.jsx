/**
 * LeagueDashboard.jsx
 *
 * Tabbed dashboard using the legacy CSS design system (hub.css, components.css,
 * base.css).  Receives the view-model slice from the Web Worker via `league` prop.
 *
 * Tabs:
 *  - Standings   — AFC/NFC conference tables (conf/div numeric + string safe)
 *  - Schedule    — Current-week matchup cards with final scores
 *  - Leaders     — Simple per-stat top-5 tables
 *  - Roster      — Full player grid with release controls
 *  - Free Agency — FA pool with sign / filter controls
 *  - Trades      — Side-by-side roster trade interface
 */

import React, { useState, useMemo, useEffect, useLayoutEffect, Component } from "react";
import DonutChart from "./DonutChart";
import NotificationCenter from "./NotificationCenter.jsx";
import DragAndDropDepthChart from "./DragAndDropDepthChart.jsx";
import Roster from "./Roster.jsx";
import RosterHub from "./RosterHub.jsx";
import FranchiseHQ from "./FranchiseHQ.jsx";
import { resolvePrimaryActionOwner } from "../utils/headerActionPlan.js";
import CombineDashboard from "./CombineDashboard.jsx";
import FranchiseSummaryPanel from "./FranchiseSummaryPanel.jsx";
import Draft from "./Draft.jsx";
import RookieDraft from "./RookieDraft.jsx";
import Coaches from "./Coaches.jsx";
import FreeAgency from "./FreeAgency.jsx";
import GameDetailScreen from "./GameDetailScreen.jsx";
import LeagueHistory from "./LeagueHistory.jsx";
import TeamHistoryScreen from "./TeamHistoryScreen.jsx";
import AwardsRecordsScreen from "./AwardsRecordsScreen.jsx";
import HallOfFame from "./HallOfFame.jsx";
import HistoryHub from "./HistoryHub.jsx";
import AlmanacView from "./AlmanacView.tsx";
import DraftHistory from "./DraftHistory.jsx";
import TradeWorkspace from "./TradeWorkspace.jsx";
import PlayerProfile from "./PlayerProfile.jsx";
import PlayerProfileModalBoundary from "./PlayerProfileModalBoundary.jsx";
import PlayerQuickViewSheet from "./PlayerQuickViewSheet.jsx";
import TeamProfile from "./TeamProfile.jsx";
import Leaders from "./Leaders.jsx";
import LeagueLeaders from "./LeagueLeaders.jsx";
import AwardRaces from "./AwardRaces.jsx";
import LeagueStats from "./LeagueStats.jsx";
import StrategyPanel from "./StrategyPanel.jsx";
import GamePlanScreen from "./GamePlanScreen.jsx";
import WeeklyPrepScreen from "./WeeklyPrepScreen.jsx";
import WeeklyResultsCenter from "./WeeklyResultsCenter.jsx";
import NewsFeed from "./NewsFeed.jsx";
import { LeaguePulseTimeline } from "./LeaguePulseTimeline.jsx";
import RecordBook from "./RecordBook.jsx";
import StatLeadersWidget from "./StatLeadersWidget.jsx";
import FinancialsView from "./FinancialsView.jsx";
import ContractCenter from "./ContractCenter.jsx";
import PostseasonHub from "./PostseasonHub.jsx";
import TrainingCamp from "./TrainingCamp.jsx";
import StaffManagement from "./StaffManagement.jsx";
import MockDraft from "./MockDraft.jsx";
import InjuryReport from "./InjuryReport.jsx";
import GodMode from "./GodMode.jsx";
import SeasonRecap from "./SeasonRecap.jsx";
import MobileNav from "./MobileNav.jsx";
import AnalyticsHub from "./AnalyticsHub.jsx";
import GlossaryPopover from "./GlossaryPopover.jsx";
import OnboardingTour from "./OnboardingTour.jsx";
import OffseasonHub from "./OffseasonHub.jsx";
import GMAdvisor from "./GMAdvisor.jsx";
import CapManager from "./CapManager.jsx";
import DraftBigBoard from "./DraftBigBoard.jsx";
import CoachingScreen from "./CoachingScreen.jsx";
import TeamHub from "./TeamHub.jsx";
import LeagueHub from "./LeagueHub.jsx";
import FranchiseStoryHub from "./FranchiseStoryHub.jsx";
import ScheduleCenter from "./ScheduleCenter.jsx";
import StandingsCenter from "./StandingsCenter.jsx";
import SectionSubnav from "./SectionSubnav.jsx";
import { buildLatestResultsSummary } from "../utils/lastResultSummary.js";
import { getAppShellContext } from "../utils/appShellContext.js";
import { capYear, formatPhase } from "../utils/displayLabels.js";
import { TRACKED_STATS } from "../../core/awards/statLeaderboard.js";
import {
  clampPercent,
  deriveTeamCapSnapshot,
  formatMoneyM,
  formatPercent,
  safeRound,
} from "../utils/numberFormatting.js";
import { deriveFranchisePressure } from "../utils/pressureModel.js";
import { normalizeManagementDestination, parseGameBookDestination } from "../utils/managementScreenRouting.js";
import { safeGetLeagueState, getSafePhaseContext, getSafeStandingsRows } from "../../state/selectors.js";
import {
  SHELL_SECTIONS,
  SECTION_DEFAULT_TAB,
  getShellSectionForDashboardTab,
  normalizeDashboardTab,
  normalizeShellSectionId,
} from "../utils/shellNavigation.js";
import { usePhaseRouteHydration } from "../hooks/usePhaseRouteHydration.js";
import useModalLayer from "../hooks/useModalLayer.js";
import { createFocusReturn } from "../utils/focusReturn.js";
import { getPlayerProfileId, hasValidPlayerProfileId } from "../utils/playerProfileNavigation.js";
import {
  getSectionSubtitle,
  getTabLabel,
} from "../constants/navigationCopy.js";
import { NAV_GROUPS } from "../constants/primaryNav.js";
import { BASE_TABS } from "../constants/dashboardTabs.js";
import PageOrientationHeader from "./PageOrientationHeader.jsx";


// ── TabErrorBoundary ─────────────────────────────────────────────────────────
// Catches render-phase exceptions inside individual tabs.  A crash in one tab
// surfaces a localised error panel rather than tearing down the whole dashboard.

class TabErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, info) {
    console.error("[TabErrorBoundary] Tab render error:", error, info);
  }

  render() {
    // `display: contents` keeps layout unchanged; the marker records which
    // tab render block actually mounted (used by navigation audits/tests).
    if (!this.state.hasError) {
      return (
        <div className="tab-boundary" data-tab-boundary={this.props.label ?? ""} style={{ display: "contents" }}>
          {this.props.children}
        </div>
      );
    }

    const label = this.props.label ?? "This tab";
    const fallbackTab = this.props.fallbackTab ?? "HQ";
    return (
      <div
        style={{
          padding: "var(--space-8)",
          textAlign: "center",
          color: "var(--danger)",
          background: "rgba(255,69,58,0.07)",
          borderRadius: "var(--radius-md)",
          border: "1px solid var(--danger)",
        }}
      >
        <div style={{ fontSize: "1.5rem", marginBottom: "var(--space-3)" }}>
          ⚠️
        </div>
        <div style={{ fontWeight: 700, marginBottom: "var(--space-2)" }}>
          {label} encountered a render error
        </div>
        <div
          style={{
            fontSize: "var(--text-xs)",
            color: "var(--text-muted)",
            marginBottom: "var(--space-4)",
            fontFamily: "var(--font-mono)",
            maxWidth: 480,
            margin: "0 auto var(--space-4)",
          }}
        >
          {this.state.error?.message ?? String(this.state.error)}
        </div>
        <button
          className="btn"
          onClick={() => this.setState({ hasError: false, error: null })}
        >
          Retry
        </button>
        <button
          className="btn btn-secondary"
          style={{ marginLeft: "var(--space-2)" }}
          onClick={() => {
            this.setState({ hasError: false, error: null });
            this.props.onNavigate?.(fallbackTab);
          }}
        >
          Return to {fallbackTab}
        </button>
      </div>
    );
  }
}

// ── Constants ─────────────────────────────────────────────────────────────────

// BASE_TABS lives in ../constants/dashboardTabs.js (single source, audited by tests).

// `nav-hq` / `nav-league` keep their legacy test ids (same destinations).
const NAV_TEST_IDS = {
  [SHELL_SECTIONS.dashboard]: "nav-hq",
  [SHELL_SECTIONS.roster]: "nav-roster",
  [SHELL_SECTIONS.transactions]: "nav-transactions",
  [SHELL_SECTIONS.league]: "nav-league",
  [SHELL_SECTIONS.gameplan]: "nav-gameplan",
};

// Tabs whose interactive board belongs to one phase. If the phase ends while
// the user is still on the tab, the board is replaced by a read-only
// "phase ended" state instead of navigating the user away.
const PHASE_SCOPED_TABS = Object.freeze({
  draft: { tabs: ["Draft", "Draft Room"], label: "Draft" },
  offseason_resign: { tabs: ["Contract Center"], label: "Re-Signing" },
});

const TEAM_FACING_TABS = new Set(["Roster", "Depth Chart", "Roster Hub", "Weekly Prep", "Game Plan", "Training", "Injuries", "Staff", "Financials", "Contract Center"]);

const TAB_ALIASES = {
  Trades: "Transactions",
};

const MOBILE_TAB_MAP = Object.freeze({
  "League Leaders": "league-leaders",
});

const REVERSE_TAB_MAP = Object.freeze(
  Object.fromEntries(Object.entries(MOBILE_TAB_MAP).map(([tab, slug]) => [slug, tab])),
);

// Division display labels and their numeric indices (from App.jsx DEFAULT_TEAMS).
// div: 0=East  1=North  2=South  3=West
const DIVS = [
  { name: "East", idx: 0 },
  { name: "North", idx: 1 },
  { name: "South", idx: 2 },
  { name: "West", idx: 3 },
];

const CONFS = ["AFC", "NFC"];

// ── Helpers ───────────────────────────────────────────────────────────────────

// Deterministic colour from team abbreviation so logos feel branded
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

/**
 * Normalise a conf value to the 0/1 index regardless of whether teams store
 * it as a number (0=AFC, 1=NFC) or a string ('AFC'/'NFC').
 */
function confIdx(val) {
  if (typeof val === "number") return val;
  return val === "AFC" ? 0 : 1;
}

/** Normalise a div value to its 0-3 index. */
function divIdx(val) {
  if (typeof val === "number") return val;
  const map = { East: 0, North: 1, South: 2, West: 3 };
  return map[val] ?? 0;
}

function toTestId(value = "") {
  return String(value)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// Sub-tab test ids are derived from the tab id; emoji-prefixed legacy ids
// would collide with their plain counterparts ("🎓 Draft" vs "Draft").
const SUBTAB_TEST_ID_OVERRIDES = Object.freeze({
  "🎓 Draft": "draft-big-board",
  "🎙️ Coaches": "coaching",
});

export function subTabTestId(tab) {
  return `section-tab-${SUBTAB_TEST_ID_OVERRIDES[tab] ?? toTestId(tab)}`;
}

function canonicalizeMobileTab(tab) {
  if (!tab) return tab;
  return REVERSE_TAB_MAP[tab] ?? tab;
}

// ── Sub-components ─────────────────────────────────────────────────────────────

/** Circular team "logo" placeholder with first 3 chars of abbreviation. */
function TeamLogo({ abbr, size = 56, isUser = false }) {
  const color = teamColor(abbr);
  return (
    <div
      style={{
        width: size,
        height: size,
        borderRadius: "50%",
        background: `${color}22`,
        border: `3px solid ${isUser ? "var(--accent)" : color}`,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        fontWeight: 900,
        fontSize: size * 0.28,
        color: isUser ? "var(--accent)" : color,
        flexShrink: 0,
        letterSpacing: "-0.5px",
      }}
    >
      {abbr?.slice(0, 3) ?? "?"}
    </div>
  );
}

/** Win-pct helper. */
function winPct(wins, losses, ties) {
  const games = wins + losses + ties;
  if (games === 0) return ".000";
  return ((wins + ties * 0.5) / games).toFixed(3).replace(/^0/, "");
}

/** Six-tier colour-coded OVR pill (Madden-style). */
export function OvrPill({ ovr, size = "sm" }) {
  let cls = "rating-color-bad";
  let label = "";
  if (ovr >= 95)      { cls = "rating-color-goat";  label = "GOAT"; }
  else if (ovr >= 88) { cls = "rating-color-elite"; label = "ELITE"; }
  else if (ovr >= 78) { cls = "rating-color-star";  label = "STAR"; }
  else if (ovr >= 68) { cls = "rating-color-good";  label = ""; }
  else if (ovr >= 58) { cls = "rating-color-avg";   label = ""; }

  return (
    <span
      className={`ovr-pill ${cls}`}
      title={label ? `${label} (${ovr} OVR)` : `${ovr} OVR`}
      style={size === "lg" ? { minWidth: 42, fontSize: "var(--text-sm)", padding: "3px 8px" } : {}}
    >
      {ovr}
    </span>
  );
}

// ── Standings Tab ─────────────────────────────────────────────────────────────

// Helper: compute streak from recentResults array (["W","L","W",...])
function computeStreak(results = []) {
  if (!results.length) return null;
  const last = results[results.length - 1];
  let count = 0;
  for (let i = results.length - 1; i >= 0; i--) {
    if (results[i] === last) count++;
    else break;
  }
  return { type: last, count };
}

// Standings and schedule experiences now live in dedicated premium centers.

// ── Leaders Tab ───────────────────────────────────────────────────────────────

function LeadersTab({ teams }) {
  const leaders = useMemo(
    () => [
      {
        label: "Most Wins",
        rows: [...teams].sort((a, b) => b.wins - a.wins).slice(0, 5),
        value: (t) => `${t.wins}W`,
      },
      {
        label: "Top Offense (PF)",
        rows: [...teams].sort((a, b) => b.ptsFor - a.ptsFor).slice(0, 5),
        value: (t) => `${t.ptsFor} pts`,
      },
      {
        label: "Best Defense (PA)",
        rows: [...teams]
          .sort((a, b) => a.ptsAgainst - b.ptsAgainst)
          .slice(0, 5),
        value: (t) => `${t.ptsAgainst} PA`,
      },
      {
        label: "Highest Rated",
        rows: [...teams].sort((a, b) => b.ovr - a.ovr).slice(0, 5),
        value: (t) => `OVR ${t.ovr}`,
      },
    ],
    [teams],
  );

  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))",
        gap: "var(--space-6)",
      }}
    >
      {leaders.map(({ label, rows, value }) => (
        <div
          key={label}
          className="card"
          style={{ padding: 0, overflow: "hidden" }}
        >
          <div
            style={{
              padding: "var(--space-3) var(--space-5)",
              background: "var(--surface-strong)",
              borderBottom: "1px solid var(--hairline)",
            }}
          >
            <span className="hub-section-title" style={{ marginBottom: 0 }}>
              {label}
            </span>
          </div>
          <div
            className="hub-rankings-list"
            style={{ padding: "var(--space-3)" }}
          >
            {rows.map((team, i) => (
              <div key={team.id} className="hub-ranking-item">
                <span
                  className="hub-ranking-rank"
                  style={i === 0 ? { color: "var(--warning)" } : {}}
                >
                  {i + 1}
                </span>
                <TeamLogo abbr={team.abbr} size={28} />
                <span className="hub-ranking-team">{team.name}</span>
                <span
                  className="hub-ranking-record"
                  style={{ fontWeight: 600, color: "var(--text)" }}
                >
                  {value(team)}
                </span>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

// ── Main Component ─────────────────────────────────────────────────────────────

// ── Quick-Jump FAB ─────────────────────────────────────────────────────────
/** Same as .player-profile-modal in components.css. */
const GAME_BOOK_Z_INDEX = 1150;

function QuickJumpFab({ onNavigate }) {
  const [open, setOpen] = useState(false);

  const items = [
    { label: "Roster", icon: "👥", tab: "Roster" },
    { label: "Standings", icon: "📊", tab: "Standings" },
    { label: "Schedule", icon: "📅", tab: "Schedule" },
    { label: "Trades", icon: "🔄", tab: "Trades" },
  ];

  return (
    <div className="quick-jump-fab">
      {open && (
        <div className="quick-jump-menu">
          {items.map((item) => (
            <button
              key={item.tab}
              onClick={() => {
                onNavigate(item.tab);
                setOpen(false);
              }}
            >
              <span>{item.icon}</span>
              <span>{item.label}</span>
            </button>
          ))}
        </div>
      )}
      <button
        className="quick-jump-fab-btn"
        onClick={() => setOpen(!open)}
        title="Quick navigation"
      >
        {open ? "X" : "="}
      </button>
    </div>
  );
}

// Read-only state for a phase-scoped tab whose phase has ended while the user
// stayed on it (no auto-navigation). Offers explicit links instead of a stale,
// interactive board.
const PHASE_ENDED_COPY = Object.freeze({
  draft: {
    title: "The draft has ended",
    body: "Every pick is in and the league has moved on. The draft board is now read-only; your rookies are on the roster.",
    links: [["Draft History", "View Draft History"], ["Roster Hub", "Open Roster"]],
  },
  offseason_resign: {
    title: "The re-signing period has ended",
    body: "Players without an extension, tag or decision entered free agency. The re-signing board is now read-only.",
    links: [["Free Agency", "Go to Free Agency"], ["Roster Hub", "Open Roster"]],
  },
});

function PhaseEndedState({ stale, onNavigate, onContinue, continueLabel }) {
  const copy = PHASE_ENDED_COPY[stale?.endedPhase] ?? PHASE_ENDED_COPY.draft;
  return (
    <div data-testid="phase-ended-state" data-ended-phase={stale?.endedPhase} style={{ display: "grid", gap: "var(--space-3)" }}>
      <div role="status" className="action-banner action-banner-warning" data-testid="phase-ended-banner">
        ⏹️ <strong>{stale?.label ?? "This phase"} ended</strong> — {copy.title.toLowerCase()}{stale?.season ? ` (${stale.season} season)` : ""}.
      </div>
      <div className="card" data-testid="phase-ended-empty" aria-readonly="true" style={{ padding: "var(--space-5)", textAlign: "center", color: "var(--text-muted)" }}>
        <div style={{ fontWeight: 800, color: "var(--text)", marginBottom: "var(--space-2)" }}>{copy.title}</div>
        <p style={{ margin: "0 auto var(--space-3)", maxWidth: 520 }}>{copy.body}</p>
        <div style={{ display: "flex", gap: 8, justifyContent: "center", flexWrap: "wrap" }}>
          {copy.links.map(([tab, label]) => (
            <button key={tab} type="button" className="btn" style={{ minHeight: 40 }} onClick={() => onNavigate?.(tab)}>{label}</button>
          ))}
          {onContinue ? (
            <button type="button" className="btn btn-secondary" style={{ minHeight: 40 }} data-testid="phase-ended-continue" onClick={onContinue}>{continueLabel}</button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function getPhasePriorityTabs(phase) {
  if (phase === "offseason_resign") return ["HQ", "Contract Center", "Roster", "Free Agency", "Financials"];
  if (phase === "free_agency") return ["HQ", "Free Agency", "Trades", "Draft"];
  if (phase === "draft") return ["HQ", "Draft", "Mock Draft", "Transactions"];
  if (phase === "preseason") return ["HQ", "Roster Hub", "Depth Chart", "Training"];
  if (phase === "playoffs") return ["HQ", "Postseason", "Weekly Prep", "Game Plan", "Injuries"];
  return ["HQ", "Weekly Prep", "Game Plan", "Roster", "Transactions"];
}

// ── AllTimeRecordsPanel ───────────────────────────────────────────────────────

function AllTimeRecordsPanel({ league, onPlayerSelect }) {
  const [selectedStat, setSelectedStat] = React.useState(TRACKED_STATS[0].key);
  const leaderboards = league?.allTimeLeaderboards ?? {};
  const board = leaderboards[selectedStat] ?? [];
  const statDef = TRACKED_STATS.find((s) => s.key === selectedStat) ?? TRACKED_STATS[0];

  return (
    <div data-testid="all-time-records-panel" style={{ padding: 'var(--space-4)' }}>
      <div style={{ marginBottom: 'var(--space-3)' }}>
        <h2 style={{ fontSize: 'var(--text-lg)', fontWeight: 800, marginBottom: 'var(--space-1)' }}>All-Time Records</h2>
        <p style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', margin: 0 }}>
          Career totals combining Hall of Fame snapshots and active player stats.
        </p>
      </div>

      {/* Stat category selector */}
      <div
        data-testid="all-time-records-stat-selector"
        style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 'var(--space-4)' }}
      >
        {TRACKED_STATS.map((s) => (
          <button
            key={s.key}
            type="button"
            data-testid={`stat-tab-${s.key}`}
            className={`standings-tab${selectedStat === s.key ? ' active' : ''}`}
            onClick={() => setSelectedStat(s.key)}
          >
            {s.label}
          </button>
        ))}
      </div>

      {/* Leaderboard table */}
      <div style={{ border: '1px solid var(--hairline)', borderRadius: 8, overflow: 'hidden' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 'var(--text-xs)' }}>
          <thead>
            <tr style={{ background: 'var(--surface-strong)' }}>
              <th style={{ padding: '6px 10px', textAlign: 'left', color: 'var(--text-muted)', fontWeight: 700, width: 36 }}>#</th>
              <th style={{ padding: '6px 10px', textAlign: 'left', color: 'var(--text-muted)', fontWeight: 700 }}>Player</th>
              <th style={{ padding: '6px 10px', textAlign: 'left', color: 'var(--text-muted)', fontWeight: 700, width: 50 }}>POS</th>
              <th style={{ padding: '6px 10px', textAlign: 'left', color: 'var(--text-muted)', fontWeight: 700 }}>Team</th>
              <th style={{ padding: '6px 10px', textAlign: 'right', color: 'var(--text-muted)', fontWeight: 700 }}>{statDef.label.replace('Career ', '')}</th>
            </tr>
          </thead>
          <tbody>
            {board.length === 0 ? (
              <tr>
                <td colSpan={5} style={{ padding: '20px 10px', textAlign: 'center', color: 'var(--text-muted)' }}>
                  No data yet. Complete seasons to populate all-time records.
                </td>
              </tr>
            ) : board.map((entry) => (
              <tr
                key={entry.playerId}
                data-testid="all-time-leaderboard-row"
                style={{ borderTop: '1px solid var(--hairline)' }}
              >
                <td style={{ padding: '6px 10px', color: entry.rank === 1 ? 'var(--warning)' : 'var(--text-muted)', fontWeight: entry.rank === 1 ? 900 : 400 }}>
                  {entry.rank}
                </td>
                <td style={{ padding: '6px 10px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <button
                      type="button"
                      className="btn-link"
                      onClick={() => onPlayerSelect?.(entry.playerId)}
                    >
                      {entry.playerName}
                    </button>
                    {entry.isInducted && (
                      <span title="Hall of Fame inductee" style={{ color: '#b8860b', fontSize: 11 }}>★</span>
                    )}
                    {entry.isActive && !entry.isInducted && (
                      <span
                        data-testid="active-badge"
                        style={{ fontSize: 10, color: 'var(--success)', border: '1px solid var(--success)', borderRadius: 999, padding: '0 4px', lineHeight: 1.6 }}
                      >
                        Active
                      </span>
                    )}
                  </div>
                </td>
                <td style={{ padding: '6px 10px', color: 'var(--text-muted)' }}>{entry.position}</td>
                <td style={{ padding: '6px 10px', color: 'var(--text-muted)' }}>{entry.teamName}</td>
                <td style={{ padding: '6px 10px', textAlign: 'right', fontWeight: 700 }}>
                  {Number(entry.value).toLocaleString()}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/**
 * Game Book over the page. It owns focus while it is on top; while a player or
 * team surface covers it (`covered`), it lets go so that surface can hold focus.
 * The styles and stacking order are in components.css.
 */
function GameBookModal({ onClose, covered, children }) {
  const modalRef = React.useRef(null);
  const contentRef = React.useRef(null);
  const [returnFocus] = useState(() => createFocusReturn({ element: document.activeElement }));
  const { onKeyDown, zIndex } = useModalLayer(modalRef, {
    open: !covered,
    baseZIndex: GAME_BOOK_Z_INDEX,
    initialFocusRef: contentRef,
    restoreFocus: !covered,
    returnFocus,
  });
  return (
    <div ref={modalRef} className="player-profile-modal" role="dialog" aria-modal="true" aria-label="Game Book" style={{ zIndex: covered ? GAME_BOOK_Z_INDEX : zIndex }} onKeyDown={onKeyDown}>
      <button type="button" className="player-profile-modal-backdrop" onClick={onClose} aria-label="Close Game Book" tabIndex={-1} />
      <div ref={contentRef} tabIndex={-1} className="player-profile-modal-content" style={{ maxWidth: 'min(1200px, 100vw)', width: '100%', height: '100%', maxHeight: '100dvh' }}>
        {children}
      </div>
    </div>
  );
}

export default function LeagueDashboard({
  league,
  lastResults = [],
  lastSimWeek = null,
  busy,
  simulating,
  draftAutomationPaused = false,
  actions,
  onAdvanceWeek,
  notifications = [],
  onDismissNotification,
  externalBoxScoreId,
  onConsumeExternalBoxScore,
  externalDestination,
  onConsumeExternalDestination,
  onDashboardNavigation,
  onActiveTabChange,
  onGameDetailBack,
  onOpenSaves,
  advanceLabel = "Advance",
  advanceDisabled = false,
  onDraftControlsChange,
}) {
  const [activeTab, setActiveTab] = useState("HQ");
  // App decides from this tab whether the header renders its primary CTA
  // (headerActionPlan.resolvePrimaryActionOwner). Report it before paint: with
  // a passive effect, the commit that shows HQ's CTA could paint while the
  // header still showed its own, i.e. two primary CTAs on the Dashboard.
  useLayoutEffect(() => { onActiveTabChange?.(activeTab); }, [activeTab, onActiveTabChange]);
  const [weeklyResultsInitialWeek, setWeeklyResultsInitialWeek] = useState(null);
  const [selectedGameId, setSelectedGameId] = useState(null);
  const [lastGameTab, setLastGameTab] = useState("Schedule");
  // Tracks how the Game Detail screen was opened so we can show the right back label.
  const [gameDetailOpenSource, setGameDetailOpenSource] = useState(null);
  const [gameDetailModal, setGameDetailModal] = useState({ open: false, gameId: null, source: null });
  const [selectedPlayerId, setSelectedPlayerId] = useState(null);
  const [selectedPlayerContext, setSelectedPlayerContext] = useState(null);
  const [quickViewPlayerId, setQuickViewPlayerId] = useState(null);
  const handlePlayerSelect = (playerOrId, profileContext = null) => {
    const playerId = getPlayerProfileId(playerOrId);
    if (hasValidPlayerProfileId(playerId) && ['game-book', 'lineup'].includes(profileContext?.source)) {
      setQuickViewPlayerId(playerId);
      setSelectedPlayerContext(profileContext);
      return;
    }
    setSelectedPlayerId(hasValidPlayerProfileId(playerId) ? playerId : '__missing_player__');
    setSelectedPlayerContext(profileContext ?? { source: 'unknown', missingEntity: true });
  };
  const closePlayerProfile = React.useCallback(() => {
    setSelectedPlayerId(null);
    setSelectedPlayerContext(null);
  }, []);
  const gameBookOpen = gameDetailModal.open;
  const closeGameBook = React.useCallback(() => {
    onGameDetailBack?.();
    setGameDetailModal({ open: false, gameId: null, source: null });
  }, [onGameDetailBack]);
  // The Game Book covers the page, so a link that changes tab from it, or from a
  // profile opened on top of it, closes it: the new tab would open unseen.
  const navigateFromOverlay = React.useCallback((destination) => {
    if (gameBookOpen) closeGameBook();
    setActiveTab(destination);
  }, [gameBookOpen, closeGameBook]);
  const handlePlayerProfileNavigate = React.useCallback((destination) => {
    closePlayerProfile();
    navigateFromOverlay(destination);
  }, [closePlayerProfile, navigateFromOverlay]);
  const [selectedTeamId, setSelectedTeamId] = useState(null);
  const handleTeamSelect = (teamOrId) => {
    const teamId = typeof teamOrId === 'object' ? teamOrId?.id ?? teamOrId?.teamId : teamOrId;
    setSelectedTeamId(teamId != null && String(teamId).trim() !== '' && String(teamId) !== 'NaN' ? teamId : '__missing_team__');
  };
  const [comparePlayerId, setComparePlayerId] = useState(null);
  const [tradeInitialView, setTradeInitialView] = useState("Finder");
  const [tradeSeedPartnerId, setTradeSeedPartnerId] = useState(null);
  const [rosterInitialState, setRosterInitialState] = useState({ view: "table", filter: "ALL" });
  const [rosterInitialView, setRosterInitialView] = useState("table");
  const [statsInitialFamily, setStatsInitialFamily] = useState("passing");
  const [historySelectedSeasonId, setHistorySelectedSeasonId] = useState(null);

  useEffect(() => {
    if (activeTab === "History Hub") {
      setHistorySelectedSeasonId(null);
    }
  }, [activeTab]);

  const [leagueInitialSection, setLeagueInitialSection] = useState("Overview");
  const [teamInitialSection, setTeamInitialSection] = useState("Lineup");
  const [newsSubtab, setNewsSubtab] = useState("All");
  const [isMobile, setIsMobile] = useState(() => (typeof window !== "undefined" ? window.innerWidth <= 767 : false));

  // Track the previous phase so we can detect transitions.
  const prevPhaseRef = React.useRef(null);

  // Dynamic tabs: add Postseason when in playoffs (must be declared before hooks that depend on TABS)
  const TABS = useMemo(() => {
    const isPlayoffs = league?.phase === "playoffs" || league?.playoffSeeds;
    if (isPlayoffs) {
      // Insert "Postseason" after "Schedule"
      const copy = [...BASE_TABS];
      const idx = copy.indexOf("Schedule");
      copy.splice(idx + 1, 0, "Postseason");
      return copy;
    }
    return BASE_TABS;
  }, [league?.phase, league?.playoffSeeds]);

  const handleHistoryHubNavigate = React.useCallback(
    (dest) => {
      const parsed = normalizeManagementDestination(dest);
      if (parsed.tab === "Transactions" && parsed.tradeView) {
        setTradeInitialView(parsed.tradeView);
      }
      const next = parsed.tab && TABS.includes(parsed.tab) ? parsed.tab : "HQ";
      setActiveTab(next);
    },
    [TABS],
  );

  // Legacy tab alias normalization (Trades → Transactions, History → History Hub, …).
  useEffect(() => {
    const normalized = normalizeDashboardTab(activeTab);
    if (TAB_ALIASES[normalized]) {
      setActiveTab(TAB_ALIASES[normalized]);
      return;
    }
    if (normalized !== activeTab) {
      setActiveTab(normalized);
    }
  }, [activeTab]);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const mql = window.matchMedia("(max-width: 767px)");
    const onChange = (e) => setIsMobile(e.matches);
    setIsMobile(mql.matches);
    mql.addEventListener?.("change", onChange);
    return () => mql.removeEventListener?.("change", onChange);
  }, []);

  // Navigation is deterministic: a phase change never changes `activeTab`
  // (entering the Draft, the Draft → Preseason rollover and the Playoffs all
  // leave the user where they are; the header CTA offers "Enter Draft Room").
  // If the phase that owns the current tab's interactive board ends while the
  // user is on it, mark the tab stale so it renders a read-only state.
  const [stalePhaseTab, setStalePhaseTab] = useState(null);
  const activeTabRef = React.useRef(activeTab);
  activeTabRef.current = activeTab;
  // Restore landing (not a phase switch): the dashboard mounts on HQ, and a save
  // that is *loaded* mid-draft opens on the Draft Room once, as before. It only
  // applies to the first phase this dashboard observes; a later phase change
  // never moves the tab.
  const restoreLandingDoneRef = React.useRef(false);
  useEffect(() => {
    const prevPhase = prevPhaseRef.current;
    prevPhaseRef.current = league?.phase;
    if (!restoreLandingDoneRef.current && league?.phase) {
      restoreLandingDoneRef.current = true;
      if (!prevPhase && league.phase === "draft" && activeTabRef.current === "HQ") setActiveTab("Draft");
    }
    if (!prevPhase || prevPhase === league?.phase) return;
    const scoped = PHASE_SCOPED_TABS[prevPhase];
    const currentTab = activeTabRef.current;
    if (scoped && scoped.tabs.includes(currentTab)) {
      setStalePhaseTab({ tab: currentTab, endedPhase: prevPhase, label: scoped.label, season: league?.year ?? null });
    }
  }, [league?.phase, league?.year]);
  // Leaving the tab (or coming back to its phase) clears the read-only state.
  useEffect(() => {
    setStalePhaseTab((prev) => {
      if (!prev) return prev;
      if (prev.tab !== activeTab || prev.endedPhase === league?.phase) return null;
      return prev;
    });
  }, [activeTab, league?.phase]);

  // If an external box score request comes from the LiveGame scoreboard or PostGameScreen,
  // open the dedicated Game Detail screen and consume the request.
  useEffect(() => {
    if (!externalBoxScoreId) return;
    setGameDetailModal({ open: true, gameId: externalBoxScoreId, source: "postgame" });
    onConsumeExternalBoxScore?.();
  }, [externalBoxScoreId, onConsumeExternalBoxScore]);

  useEffect(() => {
    if (!externalDestination) return;
    setActiveTab(externalDestination);
    onConsumeExternalDestination?.();
  }, [externalDestination, onConsumeExternalDestination]);

  if (!league) {
    return (
      <div className="card" style={{ padding: "var(--space-5)", color: "var(--text-muted)" }}>
        Loading franchise dashboard…
      </div>
    );
  }
  const safeLeague = safeGetLeagueState(league);
  const safeTeams = safeLeague.teams;
  const phaseContext = getSafePhaseContext(safeLeague);
  const safeStandingsRows = useMemo(() => getSafeStandingsRows(safeLeague), [safeLeague]);
  const isInitialized = safeTeams.length > 0;
  const standingsContext = phaseContext?.standingsContext ?? league?.standingsContext ?? null;
  usePhaseRouteHydration({ activeTab, league: safeLeague, actions });

  // NOTE: a missing schedule only affects the Schedule tab.
  // Do NOT block the whole dashboard — all other tabs remain usable.

  const userTeam = safeTeams.find((t) => Number(t.id) === Number(league.userTeamId)) ?? safeTeams[0] ?? null;
  const userAbbr = userTeam?.abbr ?? "---";
  const userRecord = userTeam
    ? `${userTeam.wins}-${userTeam.losses}${userTeam.ties ? `-${userTeam.ties}` : ""}`
    : "0-0";

  const totalGames =
    safeTeams.reduce((s, t) => s + t.wins + t.losses + t.ties, 0) / 2;
  const avgScore = safeTeams.length
    ? Math.round(
        safeTeams.reduce((s, t) => s + t.ptsFor, 0) /
          Math.max(1, totalGames * 2),
      )
    : 0;
  const avgOvr = safeTeams.length
    ? Math.round(
        safeTeams.reduce((s, t) => s + t.ovr, 0) / safeTeams.length,
      )
    : 75;

  const cap = deriveTeamCapSnapshot(userTeam);
  const capTotal = cap.capTotal;
  const capUsed = cap.capUsed;
  const deadCap = cap.deadCap;
  const capRoom = cap.capRoom;
  const ownerApproval = clampPercent(
    safeRound(league.ownerApproval ?? league.ownerMood, 0, null),
    null,
  );
  const ownerApprovalText = formatPercent(ownerApproval, "—");
  const pressure = deriveFranchisePressure(league);
  const shell = getAppShellContext(league);
  const capSeason = capYear(shell.year);
  const capRoomText = `Cap room${capSeason ? ` ${capSeason}` : ""}: ${formatMoneyM(shell.capRoom)}`;
  const openPrimaryTeam = () => {
    setTeamInitialSection("Lineup");
    setActiveTab("Team");
  };
  const teamSummaryNav = openPrimaryTeam;
  const openGameDetail = (gameId, sourceTab = activeTab) => {
    if (!gameId) return;
    const source = sourceTab === "Weekly Results" ? "weekly-results" : "internal";
    setLastGameTab(sourceTab);
    setGameDetailOpenSource(source);
    setSelectedGameId(gameId);
    if (source === "weekly-results" || source === "postgame") {
      setGameDetailModal({ open: true, gameId, source });
      return;
    }
    setActiveTab("Game Detail");
  };
  const activeSection = getShellSectionForDashboardTab(activeTab);
  const WEEKLY_OPERATIONS_TABS = new Set(["Game Plan", "Depth Chart", "Training", "Weekly Prep"]);
  const isWeeklyOperationsTab = WEEKLY_OPERATIONS_TABS.has(activeTab);
  const handleSectionChange = (sectionId) => {
    const normalizedSection = normalizeShellSectionId(sectionId);
    const group = NAV_GROUPS.find((entry) => entry.id === normalizedSection);
    const targetTab = SECTION_DEFAULT_TAB[normalizedSection] ?? group?.tabs?.find((tab) => TABS.includes(tab)) ?? "HQ";
    if (normalizedSection === SHELL_SECTIONS.roster) setTeamInitialSection("Lineup");
    setGameDetailModal({ open: false, gameId: null, source: null });
    onDashboardNavigation?.(targetTab);
    setActiveTab(targetTab);
  };

  const handleMobileDestinationChange = (tab) => {
    const targetTab = canonicalizeMobileTab(tab);
    setGameDetailModal({ open: false, gameId: null, source: null });
    onDashboardNavigation?.(targetTab);
    setActiveTab(targetTab);
  };

  const isHqDestination = ['HQ', 'Weekly Hub', 'Home'].includes(activeTab);
  const usesPfgmDensitySurface = ['HQ', 'Weekly Hub', 'Home', 'Team', 'League', 'News', 'Weekly Results'].includes(activeTab);

  return (
    <div className={`${usesPfgmDensitySurface ? 'pfgm-density-surface' : ''} ${isHqDestination ? 'dashboard--hq' : ''} ${['League', 'Stats', 'League Leaders', 'Schedule', 'Standings'].includes(activeTab) ? 'dashboard--league-intelligence' : ''}`}>

      {/* ── Franchise shell status bar ── */}
      <div className="franchise-status-bar">
        <button
          type="button"
          className="team-summary-nav-card clickable-card"
          onClick={teamSummaryNav}
          aria-label={`Open ${userTeam?.name ?? "team"} hub`}
        >
          <TeamLogo abbr={userAbbr} size={40} isUser />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontWeight: 800, fontSize: "var(--text-base)", color: "var(--text)", lineHeight: 1.1 }}>
              {userTeam?.name ?? "No Team Selected"}
            </div>
            <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)", marginTop: 1 }}>
              <span style={{ fontWeight: 700, color: "var(--text)" }}>{userRecord}</span>
              {userTeam && <span> · {userTeam.conf} {userTeam.div}</span>}
              {league.week && <span> · Week {league.week}</span>}
              {" · "}
              <span style={{ color: ownerApproval == null ? "var(--text-muted)" : ownerApproval >= 70 ? "var(--success)" : ownerApproval >= 50 ? "var(--warning)" : "var(--danger)" }}>
                Owner {pressure?.owner?.state ?? "Stable"} {ownerApprovalText}
              </span>
              {pressure?.fans?.state ? <span>{` · Fans ${pressure.fans.state}`}</span> : null}
              {pressure?.media?.state ? <span>{` · Media ${pressure.media.state}`}</span> : null}
            </div>
          </div>
          <div style={{ fontSize: "var(--text-xs)", color: "var(--text-subtle)", textAlign: "right" }}>
            <div style={{ fontWeight: 700, color: "var(--text-muted)" }}>{league.year ?? 2025}</div>
            <div>{formatPhase(league.phase)}</div>
          </div>
          <span className="clickable-card__chevron" aria-hidden="true">›</span>
        </button>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
          <NotificationCenter
            notifications={notifications}
            onDismiss={onDismissNotification}
            onDismissAll={() => {
              notifications.forEach(n => onDismissNotification?.(n.id));
            }}
          />
        </div>
        <div className="franchise-status-pill-row">
          <span className="app-status-chip tone-team"><strong>{shell.teamAbbr}</strong></span>
          <span className="app-status-chip tone-league">Week {shell.week}</span>
          <span className="app-status-chip tone-info">{formatPhase(shell.phase)}</span>
          <span className="app-status-chip">{capRoomText}</span>
        </div>
      </div>

      {/* ── Contextual Action Banners (compact) ── */}
      {activeTab !== "HQ" && phaseContext.phase === "offseason_resign" && (
        <div onClick={() => setActiveTab("Roster")} className="action-banner action-banner-success">
          ✍️ <strong>Expiring Contracts</strong> — review before Free Agency
        </div>
      )}
      {activeTab !== "HQ" && phaseContext.phase === "preseason" && (
        <div className="action-banner action-banner-warning">
          ⚠️ <strong>Roster Cutdown:</strong>{" "}
          <span style={{ color: (userTeam?.rosterCount ?? 0) > 53 ? "var(--danger)" : "var(--success)" }}>
            {userTeam?.rosterCount ?? 0}
          </span>
          {" "}/ 53 — must release {Math.max(0, (userTeam?.rosterCount ?? 0) - 53)} players
        </div>
      )}
      {activeTab !== "HQ" && phaseContext.phase === "playoffs" && activeTab !== "Postseason" && (
        <div onClick={() => setActiveTab("Postseason")} className="action-banner action-banner-gold">
          🏆 <strong>PLAYOFFS</strong> — click to view bracket
        </div>
      )}
      {activeTab !== "HQ" && phaseContext.phase === "draft" && activeTab !== "Draft" && (league?.draftLifecycleStatus === "draft_ready" || league?.draftLifecycleStatus === "draft_generated") && (
        <div onClick={() => setActiveTab("Draft")} className="action-banner action-banner-accent">
          🏈 <strong>Draft Board is Open</strong> — click to make picks
        </div>
      )}

      {/* ── Grouped Navigation: 5 sections + the active section's sub-tabs.
            Both rows scroll horizontally. On phones the section row lives in
            the bottom bar (MobileNav), so only the sub-tab row shows here. ── */}
      <nav
        className={`dashboard-main-tabs${isMobile ? " dashboard-main-tabs--mobile" : ""}`}
        aria-label="Dashboard sections"
        data-testid="dashboard-section-nav"
        style={{
          marginBottom: "var(--space-4)",
          display: "grid",
          gap: 8,
          position: "sticky",
          top: "calc(env(safe-area-inset-top) + 4px)",
          zIndex: 10,
          background: "var(--bg)",
          padding: "var(--space-2) var(--space-1) var(--space-3)",
          borderBottom: "1px solid var(--hairline)",
          minWidth: 0,
          maxWidth: "100%",
        }}
      >
        {!isMobile && <div className="standings-tabs dashboard-section-row" data-testid="dashboard-section-row" style={{ flexWrap: "nowrap", overflowX: "auto" }}>
          {NAV_GROUPS.map((group) => (
            <button
              key={group.id}
              type="button"
              data-testid={NAV_TEST_IDS[group.id] ?? `primary-nav-${toTestId(group.title)}`}
              data-section={group.id}
              className={`standings-tab${activeSection === group.id ? " active" : ""}`}
              onClick={() => handleSectionChange(group.id)}
              aria-current={activeSection === group.id ? "page" : undefined}
              style={{ flexShrink: 0, fontWeight: 700, minHeight: 40 }}
            >
              {group.title}
            </button>
          ))}
        </div>}
        {!isMobile && getSectionSubtitle(activeSection) ? (
          <div
            data-testid="section-subtitle"
            style={{ fontSize: "11px", color: "var(--text-muted)", paddingLeft: 2, marginTop: -2 }}
          >
            {getSectionSubtitle(activeSection)}
          </div>
        ) : null}
        <div className="standings-tabs dashboard-subtab-row" data-testid="dashboard-subtab-row" style={{ flexWrap: "nowrap", overflowX: "auto", gap: 6 }}>
          {(NAV_GROUPS.find((group) => group.id === activeSection)?.tabs ?? ['HQ'])
            .filter((tab) => TABS.includes(tab))
            .map((tab) => (
              <button
                key={tab}
                type="button"
                data-testid={subTabTestId(tab)}
                className={`standings-tab${activeTab === tab ? " active" : ""}`}
                onClick={() => tab === "Team" ? openPrimaryTeam() : setActiveTab(tab)}
                aria-current={activeTab === tab ? "page" : undefined}
                style={{ flexShrink: 0, fontSize: "11px", padding: "7px 10px", minHeight: 40 }}
              >
                {getTabLabel(tab, { section: activeSection })}
              </button>
            ))}
          </div>
      </nav>

      {/* ── Page orientation: a clear "where am I / what is this page for" line.
            Rendered on both desktop and mobile so deep pages stay oriented on
            small screens too. HQ owns its own rich header, so the component
            skips it to avoid duplication. ── */}
      <PageOrientationHeader tab={activeTab} />

      {/* ── Tab Content — each tab is independently error-bounded ── */}
      <div className="fade-in" key={activeTab} data-testid="dashboard-tab-content" data-active-tab={activeTab} data-active-section={activeSection}>
        {isWeeklyOperationsTab ? (
          <div className="week-operations-shell">
            <p className="week-operations-shell__title">
              Week {league?.week ?? 1} Operations · {userRecord} · {capRoomText}
            </p>
          </div>
        ) : null}
        {TEAM_FACING_TABS.has(activeTab) ? <FranchiseSummaryPanel league={league} compact className="" /> : null}
        {resolvePrimaryActionOwner({ activeTab }) === "hq" && (
          <TabErrorBoundary label="Franchise HQ" onNavigate={setActiveTab}>
              <FranchiseHQ
                league={safeLeague}
                lastResults={lastResults}
                lastSimWeek={lastSimWeek}
                onNavigate={(tab) => {
                  const gameBookRoute = parseGameBookDestination(tab);
                  if (gameBookRoute) {
                    openGameDetail(gameBookRoute.gameId, "HQ");
                    return;
                  }

                  const destination = normalizeManagementDestination(tab);
                  if (destination.tradeView) {
                    setTradeInitialView(destination.tradeView);
                  }
                  if (destination.rosterState) {
                    setRosterInitialState(destination.rosterState);
                    setRosterInitialView(destination.rosterState.view);
                  }
                  if (destination.statsFamily) {
                    setStatsInitialFamily(destination.statsFamily);
                  }
                  if (destination.leagueSection) {
                    setLeagueInitialSection(destination.leagueSection);
                  }
                  if (destination.teamSection) {
                    setTeamInitialSection(destination.teamSection);
                  }
                  if (destination.tab === "Weekly Results") {
                    setWeeklyResultsInitialWeek(destination.initialWeek ?? null);
                  }
                  setActiveTab(destination.tab && TABS.includes(destination.tab) ? destination.tab : "HQ");
                }}
                onAdvanceWeek={onAdvanceWeek}
                advanceDisabled={advanceDisabled}
                onPlayerSelect={handlePlayerSelect}
                busy={busy}
                simulating={simulating}
                actions={actions}
                onOpenBoxScore={(gameId) => openGameDetail(gameId, "HQ")}
                onTeamSelect={handleTeamSelect}
            />
          </TabErrorBoundary>
        )}
        {activeTab === "Team" && (
          <TabErrorBoundary label="Team" onNavigate={setActiveTab}>
            <TeamHub
              league={league}
              actions={actions}
              onPlayerSelect={handlePlayerSelect}
              onTeamSelect={handleTeamSelect}
              onOpenGameDetail={openGameDetail}
              onNavigate={setActiveTab}
              initialSection={teamInitialSection}
              rosterInitialState={rosterInitialState}
              rosterInitialView={rosterInitialView}
              statsInitialFamily={statsInitialFamily}
              renderSchedule={(sourceTab = "Team") => (
                <ScheduleCenter
                  actions={actions}
                  schedule={league.schedule}
                  teams={league.teams}
                  currentWeek={league.week}
                  userTeamId={league.userTeamId}
                  nextGameStakes={league.nextGameStakes}
                  seasonId={league.seasonId}
                  onGameSelect={(gameId) => openGameDetail(gameId, sourceTab)}
                  playoffSeeds={league.playoffSeeds}
                  onTeamRoster={setSelectedTeamId}
                  league={league}
                  onPlayerSelect={handlePlayerSelect}
                />
              )}
            />
          </TabErrorBoundary>
        )}
        {activeTab === "League" && (
          <TabErrorBoundary label="League" onNavigate={setActiveTab}>
            <LeagueHub
              league={league}
              actions={actions}
              onPlayerSelect={handlePlayerSelect}
              onTeamSelect={handleTeamSelect}
              onNavigateTrade={(teamId = null) => {
                setTradeInitialView("Finder");
                setTradeSeedPartnerId(teamId != null ? Number(teamId) : null);
                setActiveTab("Transactions");
              }}
              onOpenGameDetail={openGameDetail}
              initialSection={leagueInitialSection}
              renderSchedule={(sourceTab = "League") => (
                <ScheduleCenter
                  actions={actions}
                  schedule={league.schedule}
                  teams={league.teams}
                  currentWeek={league.week}
                  userTeamId={league.userTeamId}
                  nextGameStakes={league.nextGameStakes}
                  seasonId={league.seasonId}
                  onGameSelect={(gameId) => openGameDetail(gameId, sourceTab)}
                  playoffSeeds={league.playoffSeeds}
                  onTeamRoster={setSelectedTeamId}
                  league={league}
                  onPlayerSelect={handlePlayerSelect}
                />
              )}
              renderResults={() => (
                <WeeklyResultsCenter
                  league={league}
                  initialWeek={weeklyResultsInitialWeek}
                  lastResults={lastResults}
                  lastSimWeek={lastSimWeek}
                  onNavigate={setActiveTab}
                  onGameSelect={(gameId) => openGameDetail(gameId, "League")}
                  onPlayerSelect={handlePlayerSelect}
                />
              )}
              renderStandings={() => (
                <StandingsCenter
                  teams={safeStandingsRows}
                  userTeamId={league.userTeamId}
                  onTeamSelect={handleTeamSelect}
                  leagueSettings={league.settings}
                  standingsContext={standingsContext}
                />
              )}
            />
          </TabErrorBoundary>
        )}
        {activeTab === "League" && (() => {
          const phase = league?.phase ?? 'regular';
          const isPostSeason = !['regular', 'preseason', 'playoffs'].includes(phase);
          if (!isPostSeason) return null;
          const leagueHistory = Array.isArray(league?.leagueHistory) ? league.leagueHistory : [];
          const lastSeason = leagueHistory[leagueHistory.length - 1];
          if (!lastSeason?.awards) return null;
          const aw = lastSeason.awards;
          const teams = Array.isArray(league?.teams) ? league.teams : [];
          const teamAbbrById = new Map(teams.map(t => [Number(t.id), t.abbr ?? t.name]));
          const AWARD_ROW_DEFS = [
            { key: 'mvp', label: 'MVP' },
            { key: 'opoy', label: 'OPOY' },
            { key: 'dpoy', label: 'DPOY' },
            { key: 'roty', label: 'ROTY' },
            { key: 'coachOfTheYear', label: 'Coach of Year', nameField: 'coachName' },
          ];
          const rows = AWARD_ROW_DEFS
            .map(({ key, label, nameField }) => {
              const entry = aw[key];
              if (!entry) return null;
              const name = nameField ? entry[nameField] : entry.name;
              if (!name && !entry.playerId) return null;
              const teamAbbr = teamAbbrById.get(Number(entry.teamId)) ?? null;
              return { label, name, pos: entry.pos, teamAbbr };
            })
            .filter(Boolean);
          if (!rows.length) return null;
          return (
            <div
              data-testid="season-awards-panel"
              style={{
                margin: '0 0 var(--space-4)',
                padding: 'var(--space-3) var(--space-4)',
                borderRadius: 'var(--radius-md)',
                border: '1px solid var(--hairline)',
                background: 'var(--surface-strong)',
              }}
            >
              <div style={{ fontWeight: 700, fontSize: 'var(--text-sm)', color: 'var(--warning)', marginBottom: 8 }}>
                {lastSeason.year} Season Awards
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))', gap: 6 }}>
                {rows.map(r => (
                  <div key={r.label} style={{ fontSize: 'var(--text-xs)' }}>
                    <span style={{ color: 'var(--text-muted)', fontWeight: 700 }}>{r.label} </span>
                    <span style={{ color: 'var(--text)' }}>{r.pos ? `${r.pos} ` : ''}{r.name}</span>
                    {r.teamAbbr ? <span style={{ color: 'var(--text-muted)' }}> · {r.teamAbbr}</span> : null}
                  </div>
                ))}
              </div>
            </div>
          );
        })()}
        {activeTab === "League" && (() => {
          const phase = league?.phase ?? 'regular';
          const isPostSeason = !['regular', 'preseason', 'playoffs'].includes(phase);
          if (!isPostSeason) return null;
          const hofBallot = league?.hofBallot ?? null;
          const hofRoster = Array.isArray(league?.hofRoster) ? league.hofRoster : [];
          if (!hofBallot?.resolved) return null;
          const inductedIds = new Set((hofBallot.inducted ?? []).map(String));
          const inductees = hofRoster.filter((h) => inductedIds.has(String(h.playerId)) && Number(h.inductionSeason) === Number(hofBallot.season));
          if (inductees.length === 0) return null;
          return (
            <div
              data-testid="hof-class-panel"
              style={{
                margin: '0 0 var(--space-4)',
                padding: 'var(--space-3) var(--space-4)',
                borderRadius: 'var(--radius-md)',
                border: '1px solid var(--hairline)',
                background: 'var(--surface-strong)',
              }}
            >
              <div style={{ fontWeight: 700, fontSize: 'var(--text-sm)', color: 'var(--warning)', marginBottom: 8 }}>
                ★ {hofBallot.season} Hall of Fame Class
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))', gap: 6 }}>
                {inductees.map((h) => (
                  <div key={`hof-class-${h.playerId}`} style={{ fontSize: 'var(--text-xs)' }}>
                    <span style={{ color: 'var(--text-muted)', fontWeight: 700 }}>{h.position} </span>
                    <span style={{ color: 'var(--text)' }}>{h.playerName}</span>
                    <span style={{ color: 'var(--text-muted)' }}> · {Math.round(h.hofScore ?? 0)}</span>
                  </div>
                ))}
              </div>
            </div>
          );
        })()}
        {activeTab === "League Pulse" && (
          <TabErrorBoundary label="League Pulse" onNavigate={setActiveTab} fallbackTab="League">
            <LeaguePulseTimeline
              league={league}
              currentTeamId={league?.userTeamId}
              onNavigate={setActiveTab}
            />
          </TabErrorBoundary>
        )}
        {activeTab === "News" && (
          <TabErrorBoundary label="News" onNavigate={setActiveTab}>
            <SectionSubnav items={["All", "Team", "League", "Pulse", "Transactions"]} activeItem={newsSubtab} onChange={setNewsSubtab} />
            <NewsFeed
              league={league}
              actions={actions}
              mode="full"
              segment={newsSubtab.toLowerCase()}
              onTeamSelect={handleTeamSelect}
              onPlayerSelect={handlePlayerSelect}
              onOpenBoxScore={(gameId) => openGameDetail(gameId, "News")}
              onNavigate={setActiveTab}
            />
          </TabErrorBoundary>
        )}
        {activeTab === "Story" && (
          <TabErrorBoundary label="Story" onNavigate={setActiveTab} fallbackTab="HQ">
            <FranchiseStoryHub league={league} actions={actions} />
          </TabErrorBoundary>
        )}
        {activeTab === "Standings" && (
          <TabErrorBoundary label="Standings" onNavigate={setActiveTab} fallbackTab="League">
            <StandingsCenter
              teams={safeStandingsRows}
              userTeamId={league.userTeamId}
              onTeamSelect={handleTeamSelect}
              leagueSettings={league.settings}
              standingsContext={standingsContext}
            />
          </TabErrorBoundary>
        )}
        {activeTab === "Schedule" && (
          <TabErrorBoundary label="Schedule" onNavigate={setActiveTab}>
            <ScheduleCenter
                  actions={actions}
              schedule={league.schedule}
              teams={league.teams}
              currentWeek={league.week}
              userTeamId={league.userTeamId}
              nextGameStakes={league.nextGameStakes}
              seasonId={league.seasonId}
              onGameSelect={(gameId) => openGameDetail(gameId, "Schedule")}
              playoffSeeds={league.playoffSeeds}
              onTeamRoster={(teamId) => {
                handleTeamSelect(teamId);
              }}
              league={league}
              onPlayerSelect={handlePlayerSelect}
            />
          </TabErrorBoundary>
        )}
        {activeTab === "Weekly Results" && (
          <TabErrorBoundary label="Weekly Results" onNavigate={setActiveTab} fallbackTab="League">
            <WeeklyResultsCenter
              league={league}
              initialWeek={weeklyResultsInitialWeek}
              lastResults={lastResults}
              lastSimWeek={lastSimWeek}
              onNavigate={setActiveTab}
              onGameSelect={(gameId) => openGameDetail(gameId, "Weekly Results")}
              onPlayerSelect={handlePlayerSelect}
            />
          </TabErrorBoundary>
        )}
        {activeTab === "Stats" && (
          <TabErrorBoundary label="Stats" onNavigate={setActiveTab}>
            <LeagueStats
              league={league}
              onPlayerSelect={handlePlayerSelect}
              onTeamSelect={handleTeamSelect}
            />
          </TabErrorBoundary>
        )}
        {activeTab === "Leaders" && (
          <TabErrorBoundary label="Leaders" onNavigate={setActiveTab}>
            <Leaders
              onPlayerSelect={handlePlayerSelect}
              userTeamId={league.userTeamId}
              actions={actions}
              onNavigate={setActiveTab}
              league={league}
            />
          </TabErrorBoundary>
        )}
        {isInitialized && activeTab === "League Leaders" && (
          <TabErrorBoundary label="League Leaders" onNavigate={setActiveTab} fallbackTab="League">
            <LeagueLeaders
              league={league}
              actions={actions}
              onPlayerSelect={handlePlayerSelect}
              onNavigate={setActiveTab}
            />
          </TabErrorBoundary>
        )}
        {activeTab === "Award Races" && (
          <TabErrorBoundary label="Award Races" onNavigate={setActiveTab}>
            <AwardRaces
              actions={actions}
              onPlayerSelect={handlePlayerSelect}
            />
          </TabErrorBoundary>
        )}
        {activeTab === "Strategy" && (
          <TabErrorBoundary label="Strategy" onNavigate={setActiveTab}>
            <StrategyPanel league={league} actions={actions} />
          </TabErrorBoundary>
        )}
        {activeTab === "Weekly Prep" && (
          <TabErrorBoundary label="Weekly Prep" onNavigate={setActiveTab}>
            <WeeklyPrepScreen league={league} onNavigate={setActiveTab} />
          </TabErrorBoundary>
        )}
        {activeTab === "Game Plan" && (
          <TabErrorBoundary label="Game Plan" onNavigate={setActiveTab}>
            <GamePlanScreen league={league} actions={actions} onNavigate={setActiveTab} />
          </TabErrorBoundary>
        )}
        {activeTab === "Roster" && (
          <TabErrorBoundary label="Roster" onNavigate={setActiveTab}>
            <Roster
              league={league}
              actions={actions}
              onPlayerSelect={handlePlayerSelect}
              onNavigate={setActiveTab}
              initialState={rosterInitialState}
              initialViewMode={rosterInitialView}
            />
          </TabErrorBoundary>
        )}
        {activeTab === "Depth Chart" && (
          <TabErrorBoundary label="Depth Chart" onNavigate={setActiveTab}>
            <DragAndDropDepthChart
              league={league}
              actions={actions}
              onPlayerSelect={handlePlayerSelect}
              onNavigate={setActiveTab}
            />
          </TabErrorBoundary>
        )}
        {activeTab === "Roster Hub" && (
          <TabErrorBoundary label="Roster Hub" onNavigate={setActiveTab}>
            <RosterHub
              league={league}
              actions={actions}
              onPlayerSelect={handlePlayerSelect}
              onNavigate={setActiveTab}
            />
          </TabErrorBoundary>
        )}
        {activeTab === "Financials" && (
          <TabErrorBoundary label="Financials" onNavigate={setActiveTab}>
            <FinancialsView league={league} actions={actions} />
          </TabErrorBoundary>
        )}
        {activeTab === "Contract Center" && (
          <TabErrorBoundary label="Contract Center" onNavigate={setActiveTab}>
            {stalePhaseTab?.tab === "Contract Center" ? (
              <PhaseEndedState
                stale={stalePhaseTab}
                onNavigate={setActiveTab}
                onContinue={() => setStalePhaseTab(null)}
                continueLabel="Open Contract Operations"
              />
            ) : (
              <ContractCenter league={league} actions={actions} onNavigate={setActiveTab} />
            )}
          </TabErrorBoundary>
        )}
        {activeTab === "Draft" && (
          <TabErrorBoundary label="Draft" onNavigate={setActiveTab} fallbackTab="League">
            {stalePhaseTab?.tab === "Draft" ? (
              <PhaseEndedState stale={stalePhaseTab} onNavigate={setActiveTab} />
            ) : league?.phase === 'draft_combine' ? <>
              <CombineDashboard prospects={league.combineProspects ?? []} combineInvitesLeft={league.combineInvitesLeft ?? 0} actions={actions} />
              <button type="button" className="btn" disabled={busy || simulating || typeof actions?.advanceCombineWeek !== 'function'} onClick={() => actions?.advanceCombineWeek?.()}>Continue to Draft →</button>
            </> : <Draft
              league={league}
              actions={actions}
              busy={busy}
              automationPaused={draftAutomationPaused}
              onNavigate={setActiveTab}
              onPlayerSelect={handlePlayerSelect}
              onControlsChange={onDraftControlsChange}
            />}
          </TabErrorBoundary>
        )}
        {isInitialized && activeTab === "💰 Cap" && (
          <TabErrorBoundary label="Cap">
            <CapManager league={league} actions={actions} />
          </TabErrorBoundary>
        )}
        {isInitialized && activeTab === "🎓 Draft" && (
          <TabErrorBoundary label="Draft Big Board">
            <DraftBigBoard league={league} actions={actions} onPlayerSelect={handlePlayerSelect} onNavigate={setActiveTab} />
          </TabErrorBoundary>
        )}
        {activeTab === "Draft Room" && (
          <TabErrorBoundary label="Draft Room">
            {stalePhaseTab?.tab === "Draft Room" ? (
              <PhaseEndedState stale={stalePhaseTab} onNavigate={setActiveTab} />
            ) : (
              <RookieDraft
                league={league}
                actions={actions}
                onPlayerSelect={handlePlayerSelect}
                onNavigate={setActiveTab}
              />
            )}
          </TabErrorBoundary>
        )}
        {isInitialized && activeTab === "🎙️ Coaches" && (
          <TabErrorBoundary label="Coaching">
            <CoachingScreen league={league} actions={actions} />
          </TabErrorBoundary>
        )}
        {activeTab === "Coaches" && (
          <TabErrorBoundary label="Coaches">
            <Coaches league={league} actions={actions} />
          </TabErrorBoundary>
        )}
        {activeTab === "Free Agency" && (
          <TabErrorBoundary label="Free Agency">
            <FreeAgency
              userTeamId={league.userTeamId}
              league={league}
              actions={actions}
              onPlayerSelect={handlePlayerSelect}
              onNavigate={setActiveTab}
            />
          </TabErrorBoundary>
        )}
        {(activeTab === "Transactions" || activeTab === "Trades") && (
          <TabErrorBoundary label="Transactions">
            <TradeWorkspace
              league={league}
              actions={actions}
              onPlayerSelect={handlePlayerSelect}
              onTeamSelect={handleTeamSelect}
              onNavigate={setActiveTab}
              initialView={tradeInitialView}
              initialPartnerTeamId={tradeSeedPartnerId}
            />
          </TabErrorBoundary>
        )}
                {isInitialized && activeTab === "📰 News" && (
          <TabErrorBoundary label="News">
            <NewsFeed
              league={league}
              actions={actions}
              mode="full"
              onTeamSelect={handleTeamSelect}
              onPlayerSelect={handlePlayerSelect}
              onOpenBoxScore={(gameId) => openGameDetail(gameId, "News")}
              onNavigate={setActiveTab}
            />
          </TabErrorBoundary>
        )}

        {activeTab === "Game Detail" && !gameDetailModal.open && (
          <TabErrorBoundary label="Game Detail">
            <GameDetailScreen
              gameId={selectedGameId}
              league={league}
              actions={actions}
              onBack={() => {
                onGameDetailBack?.();
                setActiveTab(lastGameTab || "HQ");
              }}
              onNavigate={setActiveTab}
              onPlayerSelect={handlePlayerSelect}
              onTeamSelect={handleTeamSelect}
              backLabel={
                gameDetailOpenSource === "weekly-results"
                  ? "Back to Weekly Results"
                  : undefined
              }
            />
          </TabErrorBoundary>
        )}
        {activeTab === "History Hub" && (
          <TabErrorBoundary label="History Hub">
            <HistoryHub onNavigate={handleHistoryHubNavigate} actions={actions} onSelectSeason={setHistorySelectedSeasonId} league={league} />
          </TabErrorBoundary>
        )}
        {activeTab === "Almanac" && (
          <TabErrorBoundary label="Almanac">
            <AlmanacView
              league={league}
              champions={league?.historyRecords ?? []}
              awards={league?.awardHistory ?? []}
              hallOfFame={league?.hallOfFame ?? []}
              rawHofPlayers={league?.hallOfFamePlayers ?? []}
              onNavigate={setActiveTab}
            />
          </TabErrorBoundary>
        )}
        {activeTab === "Draft History" && (
          <TabErrorBoundary label="Draft History">
            <DraftHistory league={league} actions={actions} onPlayerSelect={handlePlayerSelect} onNavigate={setActiveTab} />
          </TabErrorBoundary>
        )}
        {activeTab === "History" && (
          <TabErrorBoundary label="History">
            <LeagueHistory
              league={league}
              actions={actions}
              initialSelectedSeasonId={historySelectedSeasonId}
              onPlayerSelect={handlePlayerSelect}
              onOpenBoxScore={(gameId) => openGameDetail(gameId, "History")}
            />
          </TabErrorBoundary>
        )}
        {activeTab === "Team History" && (
          <TabErrorBoundary label="Team History">
            <TeamHistoryScreen
              league={league}
              actions={actions}
              onPlayerSelect={handlePlayerSelect}
              onBack={() => setActiveTab("History Hub")}
              teamId={selectedTeamId ?? league?.userTeamId}
              onOpenBoxScore={(gameId) => openGameDetail(gameId, "Team History")}
              onOpenDraftHistory={() => setActiveTab("Draft History")}
            />
          </TabErrorBoundary>
        )}
        {activeTab === "Hall of Fame" && (
          <TabErrorBoundary label="Hall of Fame">
            <HallOfFame onPlayerSelect={handlePlayerSelect} actions={actions} />
          </TabErrorBoundary>
        )}
        {activeTab === "Awards & Records" && (
          <TabErrorBoundary label="Awards & Records">
            <AwardsRecordsScreen actions={actions} league={league} onPlayerSelect={handlePlayerSelect} onTeamSelect={handleTeamSelect} onBack={() => setActiveTab("History Hub")} />
          </TabErrorBoundary>
        )}
        {activeTab === "All-Time Records" && (
          <TabErrorBoundary label="All-Time Records">
            <AllTimeRecordsPanel league={league} onPlayerSelect={handlePlayerSelect} />
          </TabErrorBoundary>
        )}
        {activeTab === "Postseason" && (
          <TabErrorBoundary label="Postseason">
            <PostseasonHub league={league} onOpenBoxScore={(gameId) => openGameDetail(gameId, "Postseason")} />
          </TabErrorBoundary>
        )}
        {activeTab === "Training" && (
          <TabErrorBoundary label="Training">
            <TrainingCamp
              league={league}
              actions={actions}
              onPlayerSelect={handlePlayerSelect}
              onNavigate={setActiveTab}
            />
          </TabErrorBoundary>
        )}
        {activeTab === "Staff" && (
          <TabErrorBoundary label="Staff">
            <StaffManagement league={league} actions={actions} />
          </TabErrorBoundary>
        )}
        {activeTab === "Mock Draft" && (
          <TabErrorBoundary label="Mock Draft">
            <MockDraft
              league={league}
              actions={actions}
              onPlayerSelect={handlePlayerSelect}
            />
          </TabErrorBoundary>
        )}
        {activeTab === "Injuries" && (
          <TabErrorBoundary label="Injuries">
            <InjuryReport
              league={league}
              onPlayerSelect={handlePlayerSelect}
              onNavigate={setActiveTab}
            />
          </TabErrorBoundary>
        )}
        {activeTab === "God Mode" && (
          <TabErrorBoundary label="God Mode">
            <GodMode league={league} actions={actions} />
          </TabErrorBoundary>
        )}
        {activeTab === "Analytics" && (
          <TabErrorBoundary label="Analytics">
            <AnalyticsHub
              league={league}
              actions={actions}
              onPlayerSelect={handlePlayerSelect}
              onTeamSelect={handleTeamSelect}
              onNavigate={setActiveTab}
            />
          </TabErrorBoundary>
        )}
        {activeTab === "Offseason" && (
          <TabErrorBoundary label="Offseason">
            <OffseasonHub league={league} onNavigate={setActiveTab} />
          </TabErrorBoundary>
        )}
        {activeTab === "Season Recap" && (
          <TabErrorBoundary label="Season Recap">
            <SeasonRecap
              league={league}
              onPlayerSelect={handlePlayerSelect}
              onTeamSelect={handleTeamSelect}
              onNavigate={setActiveTab}
              onOpenBoxScore={(gameId) => openGameDetail(gameId, "Season Recap")}
            />
          </TabErrorBoundary>
        )}
        {isInitialized && activeTab === "🤖 GM Advisor" && (
          <TabErrorBoundary label="GM Advisor">
            <GMAdvisor
              league={league}
              leagueState={league}
              currentSeason={league?.year}
              currentWeek={league?.week}
            />
          </TabErrorBoundary>
        )}
      </div>

      {/* ── Quick-Jump FAB (mobile) ── */}
      {!isMobile && <QuickJumpFab onNavigate={setActiveTab} />}

      {/* ── Mobile Navigation (bottom bar + slide-in) ── */}
      <MobileNav
        activeSection={activeSection}
        activeTab={activeTab}
        onSectionChange={handleSectionChange}
        onDestinationChange={handleMobileDestinationChange}
        onAppAction={(action) => {
          if (action === "saves") {
            onDashboardNavigation?.('Saves');
            onOpenSaves?.();
          }
        }}
        onAdvance={onAdvanceWeek}
        advanceLabel={advanceLabel}
        advanceDisabled={advanceDisabled}
        league={league}
        collapsed={false}
      />


      {gameDetailModal.open && gameDetailModal.gameId && (
        <GameBookModal
          onClose={closeGameBook}
          covered={quickViewPlayerId != null || selectedPlayerId != null || selectedTeamId != null}
        >
          <GameDetailScreen
            gameId={gameDetailModal.gameId}
            league={league}
            actions={actions}
            onBack={closeGameBook}
            onNavigate={navigateFromOverlay}
            onPlayerSelect={handlePlayerSelect}
            onTeamSelect={handleTeamSelect}
            backLabel={gameDetailModal.source === 'weekly-results' ? 'Back to Weekly Results' : gameDetailModal.source === 'postgame' ? 'Back to Weekly Briefing' : 'Return to HQ'}
          />
        </GameBookModal>
      )}

      {/* ── Player Profile modal ── */}
      {quickViewPlayerId && <PlayerQuickViewSheet
        playerId={quickViewPlayerId}
        context={selectedPlayerContext}
        league={league}
        onClose={() => { setQuickViewPlayerId(null); setSelectedPlayerContext(null); }}
        onViewFullProfile={() => { setSelectedPlayerId(quickViewPlayerId); setQuickViewPlayerId(null); }}
      />}
      {selectedPlayerId && (
        <TabErrorBoundary label="Player Profile">
          <PlayerProfileModalBoundary playerId={selectedPlayerId} onClose={closePlayerProfile}>
            <PlayerProfile
              playerId={selectedPlayerId}
              onClose={closePlayerProfile}
              actions={actions}
              teams={league.teams}
              league={league}
              onNavigate={handlePlayerProfileNavigate}
              profileContext={selectedPlayerContext}
              onOpenBoxScore={(gameId) => openGameDetail(gameId, selectedPlayerContext?.source === 'weekly-results' ? 'Weekly Results' : 'Game Detail')}
              onFocusLeagueHistorySeason={(seasonId) => {
                setHistorySelectedSeasonId(seasonId);
                navigateFromOverlay('History');
              }}
            />
          </PlayerProfileModalBoundary>
        </TabErrorBoundary>
      )}

      {/* ── Team Profile modal ── */}
      {selectedTeamId != null && (
        <TabErrorBoundary label="Team Profile">
          <TeamProfile
            teamId={selectedTeamId}
            onClose={() => setSelectedTeamId(null)}
            onPlayerSelect={(id) => {
              setSelectedTeamId(null);
              handlePlayerSelect(id);
            }}
            actions={actions}
            league={league}
            onNavigate={navigateFromOverlay}
          />
        </TabErrorBoundary>
      )}

      {/* ── Global utilities (always mounted, visually minimal) ── */}
      {!isMobile && <GlossaryPopover />}
      <OnboardingTour league={league} />

    </div>
  );
}
