import React, { useMemo } from "react";
import { deriveTeamCapSnapshot, formatMoneyM, formatPercent } from "../utils/numberFormatting.js";
import { deriveFranchisePressure } from "../utils/pressureModel.js";
import { formatPhase } from "../utils/displayLabels.js";
import { deriveTeamDisplayRatings } from "../utils/hqCommandCenterV2.js";
import { deriveExpiringContractCount, deriveNextDraftPickCount } from "../utils/franchiseSummaryCounters.js";

function safeNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** Prefer the hydrated roster over the summary count; "—" when neither is known. */
function rosterSpotCount(team) {
  if (Array.isArray(team?.roster)) return team.roster.length;
  return team?.rosterCount == null ? "—" : safeNumber(team.rosterCount, "—");
}

function conferenceRank(league, userTeam) {
  if (!league?.teams?.length || !userTeam) return null;
  const pct = (team) => {
    const g = safeNumber(team.wins) + safeNumber(team.losses) + safeNumber(team.ties);
    return g ? (safeNumber(team.wins) + 0.5 * safeNumber(team.ties)) / g : 0;
  };
  const confTeams = league.teams
    .filter((t) => Number(t.conf) === Number(userTeam.conf))
    .sort((a, b) => pct(b) - pct(a));
  const idx = confTeams.findIndex((t) => Number(t.id) === Number(userTeam.id));
  const playoffLine = confTeams[6];
  return {
    confRank: idx >= 0 ? idx + 1 : null,
    playoffLineRecord: playoffLine ? `${safeNumber(playoffLine.wins)}-${safeNumber(playoffLine.losses)}` : "—",
  };
}

function Tile({ label, value, quiet = false, testId }) {
  return (
    <div className={`franchise-summary-tile${quiet ? " is-quiet" : ""}`}>
      <span>{label}</span>
      <div data-testid={testId}>{value}</div>
    </div>
  );
}

export default function FranchiseSummaryPanel({ league, compact = false, className = "" }) {
  const userTeam = useMemo(
    () => (league?.teams ?? []).find((t) => Number(t.id) === Number(league?.userTeamId)),
    [league],
  );
  // Same canonical lineup ratings as the Dashboard and Team Hub.
  const ratings = useMemo(() => (userTeam ? deriveTeamDisplayRatings(userTeam) : null), [userTeam]);
  if (!league || !userTeam) return null;

  // Baseline cap snapshot: canonical worker fields, "—" when unavailable.
  const cap = deriveTeamCapSnapshot(userTeam);
  const pressure = deriveFranchisePressure(league);
  const rank = conferenceRank(league, userTeam);
  const recent = Array.isArray(userTeam.recentResults) ? userTeam.recentResults.slice(-5) : [];
  const expiring = deriveExpiringContractCount(league, userTeam);
  const nextDraftPicks = deriveNextDraftPickCount(league, userTeam);

  const record = `${safeNumber(userTeam.wins)}-${safeNumber(userTeam.losses)}${safeNumber(userTeam.ties) ? `-${safeNumber(userTeam.ties)}` : ""}`;

  return (
    <section className={`card franchise-summary-panel ${className}`.trim()} style={{ padding: compact ? "10px" : "var(--space-3)" }}>
      <div className="franchise-summary-header">
        <strong style={{ fontSize: compact ? "var(--text-sm)" : "var(--text-base)" }}>Franchise Summary</strong>
        <span style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>{league.year} · Week {league.week ?? 1}</span>
      </div>

      <div className="franchise-summary-tier">
        <p className="franchise-summary-tier__label">Primary</p>
        <div className="franchise-summary-grid primary">
          <Tile label="Record" value={record} />
          <Tile label="Conf / Playoff line" value={`#${rank?.confRank ?? "—"} conf · line ${rank?.playoffLineRecord ?? "—"}`} />
          <Tile label="Team OVR" value={`${ratings.overall ?? "—"} (O ${ratings.offense ?? "—"} / D ${ratings.defense ?? "—"})`} testId="franchise-summary-team-ovr" />
          <Tile label="Cap Room" value={formatMoneyM(cap.capRoom)} testId="franchise-summary-cap-room" />
          <Tile label="Owner / Fans / Media" value={`${formatPercent(league.ownerApproval ?? league.ownerMood, "—", { digits: 0 })} · ${pressure?.fans?.state ?? "Steady"} · ${pressure?.media?.state ?? "Neutral"}`} />
        </div>
      </div>

      <div className="franchise-summary-tier">
        <p className="franchise-summary-tier__label">Secondary</p>
        <div className="franchise-summary-grid secondary">
          <Tile label="Payroll" value={formatMoneyM(cap.capUsed)} quiet testId="franchise-summary-payroll" />
          <Tile label="Dead Money" value={formatMoneyM(cap.deadCap)} quiet testId="franchise-summary-dead-money" />
          <Tile label="Expiring" value={expiring.isAvailable ? String(expiring.count) : "—"} quiet testId="franchise-summary-expiring" />
          <Tile label="Roster Spots" value={`${rosterSpotCount(userTeam)}/53`} quiet testId="franchise-summary-roster-spots" />
          <Tile label="Next Draft Picks" value={nextDraftPicks.isAvailable ? String(nextDraftPicks.count) : "—"} quiet testId="franchise-summary-next-draft-picks" />
          <Tile label="Last 5" value={recent.length ? recent.join(" · ") : "No recent form"} quiet />
        </div>
      </div>

      <div className="franchise-summary-metadata">
        <span data-testid="franchise-summary-phase">Phase: {formatPhase(league.phase, "Regular Season")}</span>
        <span>Owner state: {pressure?.owner?.state ?? "Stable"}</span>
      </div>
    </section>
  );
}
