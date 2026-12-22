import { canonicalIdKey, sameEntityId } from '../../core/referenceIntegrity.js';
/**
 * TradeCenter.jsx — Full premium trade interface
 * Zen GM + Pocket GM 3 + Madden 26 mobile style
 * All original helpers preserved + drag-and-drop + real-time cap/value
 */

import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import PlayerCard from "./PlayerCard.jsx";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import TradeBlockPanel from "./TradeBlockPanel.jsx";
import { computeTeamNeedsSummary, formatNeedsLine } from "../utils/marketSignals.js";
import { buildTeamIntelligence, summarizeTradeImpact } from "../utils/teamIntelligence.js";
import { buildIncomingOfferPresentation, getOfferIdentity } from "../utils/tradeOfferPresentation.js";
import { ScreenHeader, EmptyState, StickySubnav } from "./ScreenSystem.jsx";
import { isTradeWindowOpen, getTradeWindowSnapshot } from "../../core/tradeWindow.js";
import { DeadlineBanner } from "./common/UiPrimitives.jsx";
import {
  classifyDeadlinePosture,
  getTradeDeadlinePressure,
  DEADLINE_POSTURE,
} from "../../core/trades/tradeDeadlinePressure.js";
import { isDeadlineWindow } from "../../core/trades/aiToAiTradeEngine.js";
import { buildTradeAssetDisplay } from "../utils/tradeAssetDisplay.js";
import { getTradeLockReason } from "../utils/tradeLockReason.js";
import { getBudgetLabel, toneToCssColor } from "../utils/transactionMarket.js";
import { logCompletedTradeAction, persistFranchiseChronicle } from "../utils/franchiseChronicle.js";
import { getPickBaseValueFromMatrix } from "../../core/trades/tradeValuationModifiers.js";
import FrontOfficeBadge from "./FrontOfficeBadge.jsx";
import { getHotSeatStatus } from "../../core/meta/ownerPressureEngine.js";
import CapImpactSummary from "./common/CapImpactSummary.jsx";
import TradeValueSummary from "./common/TradeValueSummary.jsx";
import { deriveTradeContext } from "../selectors/deriveTradeContext.js";
import { deriveTeamCapSnapshot, formatMoneyM } from "../utils/numberFormatting.js";

// ── Original helpers (kept exactly as you had) ─────────────────────────────────

function ovrColor(ovr) {
  if (ovr >= 90) return "#34C759";
  if (ovr >= 80) return "#30D158";
  if (ovr >= 70) return "#0A84FF";
  if (ovr >= 60) return "#FF9F0A";
  return "#FF453A";
}

const POS_MULT = { QB: 2.0, WR: 1.2, RB: 0.9, TE: 1.1, OL: 1.0, DL: 1.0, LB: 0.95, CB: 1.05, S: 0.9 };

function playerTradeValue(player) {
  if (!player) return 0;
  const ovr = player.ovr ?? 70;
  const age = player.age ?? 27;
  const pMult = POS_MULT[player.pos] ?? 1.0;
  const ageF = age <= 26 ? 1 + (26 - age) * 0.02 : age <= 30 ? 1.0 : Math.max(0.5, 1 - (age - 30) * 0.06);
  return Math.round(Math.pow(ovr, 1.8) * pMult * ageF);
}


function fmtSalary(annual) {
  if (annual == null) return "—";
  return `$${Number(annual).toFixed(1)}M`;
}

function OvrBadge({ ovr }) {
  const col = ovrColor(ovr);
  return (
    <Badge variant="outline" style={{ color: col, borderColor: col + '44', background: col + '22', fontWeight: 800, minWidth: 28, textAlign: 'center' }}>
      {ovr}
    </Badge>
  );
}

function PlayerCheckRow({ player, checked, onChange, onNameClick }) {
  const asset = buildTradeAssetDisplay(player, { type: 'player' });
  return (
    <label className={`trade-asset-row ${checked ? "is-selected" : ""}`}>
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(player.id, e.target.checked)}
        aria-label={`${checked ? "Remove" : "Add to Trade"} ${asset.title}`}
        title={checked ? "Remove from trade" : "Add to Trade"}
        style={{ accentColor: "var(--accent)", width: 18, height: 18 }}
      />
      <OvrBadge ovr={player.ovr} />
      <span className="trade-asset-row__pos">{player.pos}</span>
      <button
        type="button"
        className="trade-asset-row__name"
        aria-label={`View Player ${asset.title}`}
        title="View Player"
        onClick={(e) => { e.preventDefault(); onNameClick?.(player.id); }}
        style={{ background: "none", border: "none", padding: 0, textAlign: "left", cursor: "pointer", color: "inherit", font: "inherit" }}
      >
        <strong>{asset.title}</strong>
        <small>{asset.subtitle}</small>
      </button>
      <span className="trade-asset-row__salary">{asset.meta}</span>
    </label>
  );
}

function ValueBar({ myValue, theirValue }) {
  const total = myValue + theirValue || 1;
  const myPct = Math.round((myValue / total) * 100);
  const diff = myValue - theirValue;
  const fairnessColor = Math.abs(diff) < total * 0.15 ? "var(--success)" : diff > 0 ? "var(--accent)" : "var(--danger)";
  const label = Math.abs(diff) < total * 0.15 ? "Estimate: balanced" : diff > 0 ? "Estimate favors you" : "Estimate favors them";
  const pulse = Math.abs(diff) < total * 0.15
    ? "Directional estimate only — final AI evaluation includes team needs, contracts, picks, and difficulty."
    : diff > 0
      ? "Your local estimate says you are asking for more value than you're sending."
      : "Your local estimate says you are paying a premium. Final AI evaluation may differ.";
  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4, fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>
        <span>Your estimate: <strong style={{ color: "var(--text)" }}>{myValue.toLocaleString()}</strong></span>
        <span style={{ fontWeight: 700, color: fairnessColor }}>{label}</span>
        <span>Their estimate: <strong style={{ color: "var(--text)" }}>{theirValue.toLocaleString()}</strong></span>
      </div>
      <div style={{ height: 8, borderRadius: 4, background: "var(--hairline)", display: "flex", overflow: "hidden" }}>
        <div style={{ width: `${myPct}%`, background: fairnessColor, transition: "width .3s" }} />
        <div style={{ flex: 1, background: "var(--surface-strong)" }} />
      </div>
      <div style={{ marginTop: 8, fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>{pulse}</div>
    </div>
  );
}

function pickLabel(pk) {
  const display = buildTradeAssetDisplay(pk, { type: 'pick' });
  return `${display.title}${display.subtitle ? ` · ${display.subtitle}` : ''}`;
}

function findLeaguePlayer(league, playerId) {
  for (const team of league?.teams ?? []) {
    const found = (team?.roster ?? []).find((player) => String(player?.id) === String(playerId));
    if (found) return found;
  }
  return null;
}

/**
 * Picks a trade can use: the worker stamps `tradable` on every view-state pick
 * (spent, past-season and off-board picks are false). Records without the
 * flag (older view states) are left to the worker's own validation.
 */
export function selectTradablePicks(picks) {
  return (Array.isArray(picks) ? picks : []).filter((pk) => pk != null && pk.tradable !== false);
}

/**
 * Rebuild a pick list from ids (counter offers, saved trade context): keep only
 * picks still tradable for that team. While the team's inventory is not loaded
 * yet the ids pass through as stubs; the worker validates them on submit.
 */
export function pickStubsFromIds(ids, tradableMap, inventoryKnown) {
  return (Array.isArray(ids) ? ids : [])
    .map((id) => tradableMap.get(String(id)) ?? (inventoryKnown ? null : { id }))
    .filter(Boolean);
}

export const NO_TRADABLE_PICKS_COPY = "No tradable picks — used and past-season picks can't be traded.";

function PickSelector({ side, picks, onChange, availablePicks = [] }) {
  const [selectedPickId, setSelectedPickId] = useState("");
  const selectedIds = useMemo(() => new Set(picks.map(p => String(p.id))), [picks]);
  const available = useMemo(
    () => availablePicks.filter((pk) => !selectedIds.has(String(pk.id))),
    [availablePicks, selectedIds],
  );
  const addPick = () => {
    if (!selectedPickId) return;
    const chosen = available.find((pk) => String(pk.id) === String(selectedPickId));
    if (!chosen) return;
    onChange(side, chosen);
    setSelectedPickId("");
  };
  return (
    <div className="trade-pick-controls">
      <div className="trade-pick-controls__inputs">
        <span style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>Add owned pick:</span>
        <select value={selectedPickId} onChange={(e) => setSelectedPickId(e.target.value)} style={{ background: "var(--surface)", border: "1px solid var(--hairline)", color: "var(--text)", borderRadius: "var(--radius-sm)", padding: "4px 6px", fontSize: "var(--text-xs)", minWidth: 148 }}>
          <option value="">{available.length > 0 ? "Select pick…" : "No tradable picks"}</option>
          {available.map((pk) => <option key={pk.id} value={pk.id}>{pickLabel(pk)}</option>)}
        </select>
        <Button className="btn" style={{ fontSize: "var(--text-xs)", padding: "4px 10px" }} onClick={addPick} disabled={!selectedPickId}>+ Add</Button>
      </div>
      {availablePicks.length === 0 && (
        <div data-testid={`trade-pick-empty-${side}`} style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)", marginTop: 4 }}>
          {NO_TRADABLE_PICKS_COPY}
        </div>
      )}
      {picks.length > 0 && (
        <div className="trade-pick-controls__chips">
          {picks.map(pk => (
            <span key={pk.id} className="trade-pick-chip">
              🏷️ {pickLabel(pk)}
              <Button style={{ background: "none", border: "none", color: "inherit", padding: 0, fontSize: 12, minHeight: 0 }} onClick={() => onChange(side, pk, true)}>×</Button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function TradeResult({ result, onDismiss }) {
  if (!result) return null;
  // Hard-failure path (e.g. engine threw): surface a clear, assertive error.
  if (result.error) {
    return (
      <div
        role="alert"
        style={{ borderRadius: "var(--radius-md)", border: "1.5px solid var(--danger)", background: "rgba(255,69,58,0.08)", padding: "var(--space-4) var(--space-5)", display: "flex", alignItems: "center", gap: "var(--space-4)" }}
      >
        <div style={{ fontSize: "1.8rem" }}>⚠️</div>
        <div style={{ flex: 1 }}>
          <div style={{ fontWeight: 800, fontSize: "var(--text-base)", color: "var(--danger)" }}>Trade Failed</div>
          <div style={{ fontSize: "var(--text-sm)", color: "var(--text-muted)" }}>{result.error}</div>
        </div>
        {onDismiss && <Button size="sm" variant="outline" onClick={onDismiss}>Dismiss</Button>}
      </div>
    );
  }
  const valueDiff = (result.receiveValue ?? 0) - (result.offerValue ?? 0);
  const reasonText = String(result?.reason ?? "").toLowerCase();
  const reasonType = result?.rejectionType
    ?? (reasonText.includes("cap")
      ? "cap"
      : reasonText.includes("need") || reasonText.includes("position")
        ? "fit"
        : reasonText.includes("timeline") || reasonText.includes("rebuild") || reasonText.includes("contend")
          ? "direction"
          : "value");
  const askHint = result?.askHint;
  const reasonDetail = result?.reasonDetail ?? null;
  const counterHint = !result.accepted
    ? askHint === "add_pick"
      ? "Add draft pick compensation to close the gap."
      : askHint === "add_depth_piece"
        ? "Add one depth piece to move this into range."
        : askHint === "major_upgrade"
          ? "This is far off market. Add a premium asset."
          : reasonType === "cap"
            ? "Adjust salary coming in/out so both teams remain cap compliant."
            : valueDiff > 2000
              ? "Add a top player or multiple assets."
              : valueDiff > 800
                ? "Add a 1st-round pick or equivalent value."
                : valueDiff > 300
                  ? "Add a 2nd-round pick or similar depth value."
                  : "Slightly increase your offer value."
    : null;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ borderRadius: "var(--radius-md)", border: `1.5px solid ${result.accepted ? "var(--success)" : "var(--danger)"}`, background: result.accepted ? "rgba(52,199,89,0.08)" : "rgba(255,69,58,0.08)", padding: "var(--space-4) var(--space-5)", display: "flex", alignItems: "center", gap: "var(--space-4)" }}>
        <div style={{ fontSize: "1.8rem" }}>{result.accepted ? "✅" : "❌"}</div>
        <div style={{ flex: 1 }}>
          <div style={{ fontWeight: 800, fontSize: "var(--text-base)", color: result.accepted ? "var(--success)" : "var(--danger)" }}>{result.accepted ? "Trade Accepted!" : "Trade Rejected"}</div>
          <div style={{ fontSize: "var(--text-sm)", color: "var(--text-muted)" }}>{result.reason}</div>
          {!result.accepted && (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 6 }}>
              <Badge variant={reasonType === "cap" ? "destructive" : "outline"}>
                {reasonType === "cap" ? "Cap issue" : reasonType === "fit" ? "Roster fit issue" : reasonType === "direction" ? "Team direction issue" : "Value issue"}
              </Badge>
              <Badge variant="outline">Model estimate: {reasonDetail?.model ?? "asset value heuristic"}</Badge>
              {Array.isArray(reasonDetail?.aiNeeds) && reasonDetail.aiNeeds.length > 0 && (
                <Badge variant="outline">Need: {reasonDetail.aiNeeds.join(", ")}</Badge>
              )}
              {Array.isArray(reasonDetail?.aiSurplus) && reasonDetail.aiSurplus.length > 0 && (
                <Badge variant="outline">Surplus: {reasonDetail.aiSurplus.join(", ")}</Badge>
              )}
            </div>
          )}
        </div>
        <Button onClick={onDismiss} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 20, color: "var(--text-muted)" }}>×</Button>
      </div>
      {counterHint && (
        <div style={{ borderRadius: "var(--radius-md)", border: "1px solid #FF9F0A44", background: "rgba(255,159,10,0.07)", padding: "10px 14px", display: "flex", alignItems: "flex-start", gap: 10 }}>
          <span style={{ fontSize: "1rem" }}>💡</span>
          <div>
            <div style={{ fontSize: "0.78rem", fontWeight: 800, color: "#FF9F0A" }}>Counter-Offer Suggestion</div>
            <div style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>{counterHint}</div>
          </div>
        </div>
      )}
    </div>
  );
}

function TradeBlockSummary({ myRosterMap, theirRosterMap, offering, receiving, myPicks, theirPicks }) {
  const hasAnything = offering.size > 0 || receiving.size > 0 || myPicks.length > 0 || theirPicks.length > 0;
  if (!hasAnything) return null;
  const offeredPlayers = [...offering].map(id => myRosterMap.get(id)).filter(Boolean);
  const receivedPlayers = [...receiving].map(id => theirRosterMap.get(id)).filter(Boolean);
  return (
    <div className="card" style={{ padding: "var(--space-4) var(--space-5)", marginTop: "var(--space-4)" }}>
      <div style={{ fontSize: "var(--text-xs)", fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.5px", color: "var(--text-muted)", marginBottom: "var(--space-3)" }}>Trade Block Summary</div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr auto 1fr", gap: "var(--space-4)" }}>
        <div>
          <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)", marginBottom: "var(--space-2)" }}>You Give</div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "var(--space-1)" }}>
            {offeredPlayers.map(p => <span key={p.id} style={{ padding: "2px 8px", borderRadius: "var(--radius-pill)", background: "var(--surface-strong)", fontSize: "var(--text-xs)" }}>{p.pos} {p.name}</span>)}
            {myPicks.map(pk => <span key={pk.id} style={{ padding: "2px 8px", borderRadius: "var(--radius-pill)", background: "var(--accent)11", color: "var(--accent)" }}>{pickLabel(pk)}</span>)}
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "center" }}>⇄</div>
        <div>
          <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)", marginBottom: "var(--space-2)" }}>You Receive</div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "var(--space-1)" }}>
            {receivedPlayers.map(p => <span key={p.id} style={{ padding: "2px 8px", borderRadius: "var(--radius-pill)", background: "var(--surface-strong)", fontSize: "var(--text-xs)" }}>{p.pos} {p.name}</span>)}
            {theirPicks.map(pk => <span key={pk.id} style={{ padding: "2px 8px", borderRadius: "var(--radius-pill)", background: "var(--accent)11", color: "var(--accent)" }}>{pickLabel(pk)}</span>)}
          </div>
        </div>
      </div>
    </div>
  );
}

function TradeSubmissionSummary({
  liveMyTeam,
  liveTheirTeam,
  outgoingCount,
  incomingCount,
  myPicksCount,
  theirPicksCount,
  myCapAfter,
  theirCapAfter,
  tradeImpact,
}) {
  return (
    <div className="card" style={{ padding: "var(--space-3)", display: "grid", gap: 6 }}>
      <div style={{ fontSize: "11px", textTransform: "uppercase", letterSpacing: ".08em", color: "var(--text-subtle)", fontWeight: 700 }}>Trade Summary Before Submit</div>
      <div style={{ fontSize: "var(--text-xs)" }}>
        <strong>{liveMyTeam?.abbr ?? "You"} send:</strong> {outgoingCount} player(s), {myPicksCount} pick(s) ·
        <strong> receive:</strong> {incomingCount} player(s), {theirPicksCount} pick(s)
      </div>
      <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>
        Cap after trade: {liveMyTeam?.abbr ?? "You"} ${myCapAfter.toFixed(1)}M · {liveTheirTeam?.abbr ?? "Them"} ${theirCapAfter.toFixed(1)}M
      </div>
      <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>
        Roster/fit: {tradeImpact.needHits.length ? `addresses ${tradeImpact.needHits.join(", ")}` : "no top-need hit yet"} · {tradeImpact.timeline}
      </div>
    </div>
  );
}

function TradeConsequenceStrip({ myTeam, offeringCount, receivingCount, myCapAfter, tradeImpact }) {
  const rosterBefore = Array.isArray(myTeam?.roster) ? myTeam.roster.length : 0;
  const rosterAfter = rosterBefore - offeringCount + receivingCount;
  const budget = getBudgetLabel({ askAnnual: Math.max(0, (myTeam?.capRoom ?? 0) - myCapAfter), capRoom: myTeam?.capRoom ?? 0 });
  return (
    <div className="card" style={{ marginBottom: "var(--space-3)", padding: "10px 12px", display: "grid", gap: 5 }}>
      <div style={{ fontSize: "11px", textTransform: "uppercase", letterSpacing: ".08em", color: "var(--text-subtle)", fontWeight: 700 }}>Roster impact preview</div>
      <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>
        {/* Baseline (canonical snapshot) → projected preview, kept separate. */}
        Cap room: <strong style={{ color: myCapAfter < 0 ? "var(--danger)" : "var(--text)" }}>{formatMoneyM(deriveTeamCapSnapshot(myTeam).capRoom)} → {deriveTeamCapSnapshot(myTeam).capRoom == null ? "—" : formatMoneyM(myCapAfter)}</strong> ·
        Roster spots: <strong style={{ color: rosterAfter > 53 ? "var(--warning)" : "var(--text)" }}> {rosterBefore}/53 → {rosterAfter}/53</strong>
      </div>
      <div style={{ fontSize: "var(--text-xs)", color: toneToCssColor(budget.tone) }}>
        {budget.label} cap movement · {tradeImpact.needHits.length ? `Need coverage: ${tradeImpact.needHits.join(", ")}` : "No top need addressed yet"}
      </div>
    </div>
  );
}

const POSTURE_LABEL = {
  contender:    { label: "Contender",    color: "var(--success)" },
  playoff_hunt: { label: "Playoff Push", color: "#30D158" },
  middle:       { label: "Middle",       color: "var(--text-muted)" },
  rebuild:      { label: "Rebuilding",   color: "var(--accent)" },
  seller:       { label: "Seller",       color: "#FF9F0A" },
};

function DeadlinePressureBadge({ pressure, myPosture, theirPosture, myAbbr, theirAbbr }) {
  if (!pressure?.active) return null;
  const isDeadlineWeek = pressure.phase === "deadline_week";
  const borderColor = isDeadlineWeek ? "var(--danger)" : "#FF9F0A";
  const bg = isDeadlineWeek ? "rgba(255,69,58,0.07)" : "rgba(255,159,10,0.07)";
  const myLabel   = POSTURE_LABEL[myPosture]    ?? POSTURE_LABEL.middle;
  const theirLabel = POSTURE_LABEL[theirPosture] ?? POSTURE_LABEL.middle;

  return (
    <div style={{ marginTop: "var(--space-2)", borderRadius: "var(--radius-md)", border: `1px solid ${borderColor}`, background: bg, padding: "8px 12px", display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ fontSize: "var(--text-xs)", fontWeight: 800, color: borderColor, textTransform: "uppercase", letterSpacing: ".06em" }}>
          {isDeadlineWeek ? "Deadline Pressure Active" : "Deadline Approaching"}
        </span>
        <span style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>
          {pressure.weeksToDeadline === 0 ? "Last chance to trade" : `${pressure.weeksToDeadline} wk${pressure.weeksToDeadline !== 1 ? "s" : ""} remaining`}
        </span>
      </div>
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
        <span style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>
          <strong style={{ color: "var(--text)" }}>{myAbbr}</strong>:&nbsp;
          <span style={{ color: myLabel.color, fontWeight: 700 }}>{myLabel.label}</span>
        </span>
        <span style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>
          <strong style={{ color: "var(--text)" }}>{theirAbbr}</strong>:&nbsp;
          <span style={{ color: theirLabel.color, fontWeight: 700 }}>{theirLabel.label}</span>
        </span>
      </div>
      <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)", fontStyle: "italic" }}>
        {pressure.explanation}
      </div>
    </div>
  );
}

function TradePlayerSheet({ player, onClose }) {
  if (!player) return null;
  return (
    <>
      <div onClick={onClose} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.6)", zIndex: 1000, backdropFilter: "blur(4px)" }} />
      <div style={{ position: "fixed", bottom: 0, left: 0, right: 0, maxHeight: "80vh", background: "var(--bg-secondary)", borderRadius: "20px 20px 0 0", zIndex: 1001, overflow: "auto", padding: "8px 16px 32px", boxShadow: "0 -8px 40px rgba(0,0,0,0.5)" }}>
        <div style={{ width: 40, height: 4, borderRadius: 2, background: "var(--hairline-strong)", margin: "0 auto 16px" }} />
        <PlayerCard player={player} variant="hero" onClose={onClose} />
      </div>
    </>
  );
}

// ── Main TradeCenter (drag-and-drop + all original features) ───────────────────

export default function TradeCenter({ league, actions, initialTradeContext = null, onTradeContextChange }) {
  const myTeamId = league?.userTeamId;
  const toAssetId = canonicalIdKey;

  const [targetId, setTargetId] = useState(initialTradeContext?.partnerTeamId ?? null);
  // Team id 0 is a real partner; only null/undefined means none is chosen.
  const hasPartner = targetId !== null && targetId !== undefined;
  const targetIdRef = useRef(targetId);
  targetIdRef.current = targetId;
  const rosterRequestRef = useRef(0);
  const [myRoster, setMyRoster] = useState([]);
  const [theirRoster, setTheirRoster] = useState([]);
  const [myTeam, setMyTeam] = useState(null);
  const [theirTeam, setTheirTeam] = useState(null);

  // Restore selections before publishing context; an empty first render can
  // otherwise overwrite the parent package when Builder is remounted.
  const [offering, setOffering] = useState(() => new Set((initialTradeContext?.outgoingPlayerIds ?? []).map(toAssetId)));
  const [receiving, setReceiving] = useState(() => new Set((initialTradeContext?.incomingPlayerIds ?? []).map(toAssetId)));
  const [myPicks, setMyPicks] = useState(() => (initialTradeContext?.outgoingPickIds ?? []).map(id => ({ id })));
  const [theirPicks, setTheirPicks] = useState([]);

  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [isAccepting, setIsAccepting] = useState(false);
  const [tradeResult, setTradeResult] = useState(null);
  const [postCommitWarning, setPostCommitWarning] = useState(null);
  const [counterOfferId, setCounterOfferId] = useState(null);
  const [previewPlayer, setPreviewPlayer] = useState(null);
  const [showSavedToast, setShowSavedToast] = useState(false);
  const incomingOffers = useMemo(() => Array.isArray(league?.incomingTradeOffers) ? league.incomingTradeOffers : [], [league?.incomingTradeOffers]);
  const inboundOffers  = useMemo(() => Array.isArray(league?.inboundTradeOffers)  ? league.inboundTradeOffers  : [], [league?.inboundTradeOffers]);
  const [blockCounterOfferId, setBlockCounterOfferId] = useState(null);
  const [blockCounterResult, setBlockCounterResult]   = useState(null);
  const [blockAction, setBlockAction]                 = useState(null); // 'accepting' | 'countering' | null
  const lastAppliedSeedRef = useRef(null);

  const otherTeams = useMemo(() => (league?.teams ?? []).filter(t => t.id !== myTeamId).sort((a, b) => a.name.localeCompare(b.name)), [league?.teams, myTeamId]);

  useEffect(() => {
    if (targetId != null) return;
    if (otherTeams.length > 0) setTargetId(Number(otherTeams[0].id));
  }, [otherTeams, targetId]);

  const myRosterMap = useMemo(() => new Map(myRoster.map((p) => [toAssetId(p.id), p])), [myRoster]);
  const theirRosterMap = useMemo(() => new Map(theirRoster.map((p) => [toAssetId(p.id), p])), [theirRoster]);

  const fetchRosters = useCallback(async (tId) => {
    if (!actions?.getRoster || myTeamId == null) return;
    const requestId = ++rosterRequestRef.current;
    setLoading(true);
    try {
      const [myResp, theirResp] = await Promise.all([actions.getRoster(myTeamId), tId != null ? actions.getRoster(tId) : Promise.resolve(null)]);
      if (myResp?.payload) { setMyRoster(myResp.payload.players ?? []); setMyTeam(myResp.payload.team); }
      // A slow reply for a team the user has since left must not replace the current partner.
      if (theirResp?.payload && sameEntityId(tId, targetIdRef.current)) { setTheirRoster(theirResp.payload.players ?? []); setTheirTeam(theirResp.payload.team); }
    } catch (e) { console.error(e); } finally { if (requestId === rosterRequestRef.current) setLoading(false); }
  }, [myTeamId, actions]);

  // Never show the previous partner's players under a new partner.
  useEffect(() => {
    setTheirRoster((prev) => (prev.length > 0 ? [] : prev));
    setTheirTeam(null);
  }, [targetId]);
  useEffect(() => { if (hasPartner) fetchRosters(targetId); }, [hasPartner, targetId, fetchRosters]);

  const openTeam = (teamId) => {
    if (!sameEntityId(teamId, targetId)) {
      setReceiving(new Set()); setTheirPicks([]); setCounterOfferId(null); setTradeResult(null);
    }
    setTargetId(Number(teamId));
  };

  const liveMyTeam = useMemo(() => league?.teams?.find(t => t.id === myTeamId) ?? myTeam, [league?.teams, myTeamId, myTeam]);
  const liveTheirTeam = useMemo(() => targetId != null ? (league?.teams?.find(t => t.id === targetId) ?? theirTeam) : theirTeam, [league?.teams, targetId, theirTeam]);
  const myNeedsSummary = useMemo(() => computeTeamNeedsSummary({ ...liveMyTeam, roster: myRoster }), [liveMyTeam, myRoster]);
  const theirNeedsSummary = useMemo(() => computeTeamNeedsSummary({ ...liveTheirTeam, roster: theirRoster }), [liveTheirTeam, theirRoster]);
  const myPickInventoryKnown = Array.isArray(liveMyTeam?.picks);
  const theirPickInventoryKnown = Array.isArray(liveTheirTeam?.picks);
  const myAvailablePicks = useMemo(() => selectTradablePicks(liveMyTeam?.picks), [liveMyTeam?.picks]);
  const theirAvailablePicks = useMemo(() => selectTradablePicks(liveTheirTeam?.picks), [liveTheirTeam?.picks]);
  const myAvailablePicksMap = useMemo(() => new Map(myAvailablePicks.map(pk => [String(pk.id), pk])), [myAvailablePicks]);
  const theirAvailablePicksMap = useMemo(() => new Map(theirAvailablePicks.map(pk => [String(pk.id), pk])), [theirAvailablePicks]);
  // Every pick record (tradable or not), for labelling a trade that already happened.
  const allLeaguePicksMap = useMemo(() => new Map((league?.teams ?? []).flatMap((t) => (t?.picks ?? []).map((pk) => [String(pk.id), pk]))), [league?.teams]);
  const myIntel = useMemo(() => buildTeamIntelligence({ ...liveMyTeam, roster: myRoster }, { week: league?.week ?? 1 }), [liveMyTeam, myRoster, league?.week]);

  useEffect(() => {
    if (!counterOfferId) return;
    const source = incomingOffers.find((offer) => offer.id === counterOfferId);
    if (!source) return;
    setMyPicks(pickStubsFromIds(source?.receiving?.pickIds, myAvailablePicksMap, myPickInventoryKnown));
    setTheirPicks(pickStubsFromIds(source?.offering?.pickIds, theirAvailablePicksMap, theirPickInventoryKnown));
  }, [counterOfferId, incomingOffers, myAvailablePicksMap, theirAvailablePicksMap, myPickInventoryKnown, theirPickInventoryKnown]);

  const myOfferValue = useMemo(() => [...offering].reduce((s, id) => s + playerTradeValue(myRosterMap.get(toAssetId(id))), 0) + selectTradablePicks(myPicks).reduce((s, pk) => s + getPickBaseValueFromMatrix(pk.round), 0), [offering, myRosterMap, myPicks]);
  const theirOfferValue = useMemo(() => [...receiving].reduce((s, id) => s + playerTradeValue(theirRosterMap.get(toAssetId(id))), 0) + selectTradablePicks(theirPicks).reduce((s, pk) => s + getPickBaseValueFromMatrix(pk.round), 0), [receiving, theirRosterMap, theirPicks]);

  const myCapAfter = useMemo(() => {
    const base = liveMyTeam?.capRoom ?? 0;
    const freed = [...offering].reduce((s, id) => s + (myRosterMap.get(toAssetId(id))?.contract?.baseAnnual ?? 0), 0);
    const absorbed = [...receiving].reduce((s, id) => s + (theirRosterMap.get(toAssetId(id))?.contract?.baseAnnual ?? 0), 0);
    return Math.round((base + freed - absorbed) * 10) / 10;
  }, [offering, receiving, myRosterMap, theirRosterMap, liveMyTeam]);

  const theirCapAfter = useMemo(() => {
    const base = liveTheirTeam?.capRoom ?? 0;
    const freed = [...receiving].reduce((s, id) => s + (theirRosterMap.get(toAssetId(id))?.contract?.baseAnnual ?? 0), 0);
    const absorbed = [...offering].reduce((s, id) => s + (myRosterMap.get(toAssetId(id))?.contract?.baseAnnual ?? 0), 0);
    return Math.round((base + freed - absorbed) * 10) / 10;
  }, [offering, receiving, myRosterMap, theirRosterMap, liveTheirTeam]);

  // Salary moving in/out of the user's books — surfaced in the cap breakdown so
  // the user sees incoming vs outgoing money before proposing. Pure display
  // figures; they do not feed the acceptance/valuation engine.
  const myIncomingSalary = useMemo(
    () => [...receiving].reduce((s, id) => s + (theirRosterMap.get(toAssetId(id))?.contract?.baseAnnual ?? 0), 0),
    [receiving, theirRosterMap],
  );
  const myOutgoingSalary = useMemo(
    () => [...offering].reduce((s, id) => s + (myRosterMap.get(toAssetId(id))?.contract?.baseAnnual ?? 0), 0),
    [offering, myRosterMap],
  );

  const tradeImpact = useMemo(() => {
    const incomingPositions = [...receiving].map((id) => theirRosterMap.get(toAssetId(id))?.pos).filter(Boolean);
    const outgoingPositions = [...offering].map((id) => myRosterMap.get(toAssetId(id))?.pos).filter(Boolean);
    return summarizeTradeImpact({
      intel: myIntel,
      incomingPositions,
      outgoingPositions,
      capBefore: liveMyTeam?.capRoom ?? 0,
      capAfter: myCapAfter,
    });
  }, [receiving, offering, theirRosterMap, myRosterMap, myIntel, liveMyTeam?.capRoom, myCapAfter]);

  // DisplayedEstimateValue only: this local heuristic is not the worker acceptance value.
  // Interprets numbers this screen already renders (offer estimates, projected cap room, visible needs) via the
  // pure deriveTradeContext selector — it feeds nothing back into the engine.
  const tradeContext = useMemo(() => deriveTradeContext({
    userGivesPlayers: [...offering].map((id) => myRosterMap.get(toAssetId(id))).filter(Boolean),
    userGetsPlayers: [...receiving].map((id) => theirRosterMap.get(toAssetId(id))).filter(Boolean),
    userGivesPicks: myPicks,
    userGetsPicks: theirPicks,
    userOfferValue: myOfferValue,
    otherOfferValue: theirOfferValue,
    otherTeam: liveTheirTeam,
    otherTeamNeeds: theirNeedsSummary?.needs ?? [],
    userCapRoomBefore: liveMyTeam?.capRoom,
    userCapRoomAfter: myCapAfter,
  }), [offering, receiving, myRosterMap, theirRosterMap, myPicks, theirPicks, myOfferValue, theirOfferValue, liveTheirTeam, theirNeedsSummary, liveMyTeam?.capRoom, myCapAfter]);

  const toggleOffering = (id, checked) => setOffering(prev => { const s = new Set(prev); const normalizedId = toAssetId(id); checked ? s.add(normalizedId) : s.delete(normalizedId); return s; });
  const toggleReceiving = (id, checked) => setReceiving(prev => { const s = new Set(prev); const normalizedId = toAssetId(id); checked ? s.add(normalizedId) : s.delete(normalizedId); return s; });

  const handlePickChange = (side, pick, remove = false) => {
    const setter = side === "my" ? setMyPicks : setTheirPicks;
    if (remove) setter(prev => prev.filter((p) => String(p.id) !== String(pick.id)));
    else setter(prev => [...prev, pick]);
  };

  const startCounterOffer = (offer) => {
    const aiTeamId = Number(offer?.offeringTeamId);
    if (!Number.isFinite(aiTeamId)) return;
    setCounterOfferId(offer.id);
    setTargetId(aiTeamId);
    setOffering(new Set((offer?.receiving?.playerIds ?? []).map(toAssetId)));
    setReceiving(new Set((offer?.offering?.playerIds ?? []).map(toAssetId)));
    setMyPicks(pickStubsFromIds(offer?.receiving?.pickIds, myAvailablePicksMap, myPickInventoryKnown));
    setTheirPicks(pickStubsFromIds(offer?.offering?.pickIds, theirAvailablePicksMap, theirPickInventoryKnown));
    setTradeResult(null);
  };

  const onDragStart = (e, player) => { e.dataTransfer.setData("playerId", player.id); };
  const onDrop = (e, side) => {
    e.preventDefault();
    const id = e.dataTransfer.getData("playerId");
    if (side === "offering") toggleOffering(id, true);
    else toggleReceiving(id, true);
  };

  const hasSelection = offering.size > 0 || receiving.size > 0 || myPicks.length > 0 || theirPicks.length > 0;
  const outgoingCount = offering.size;
  const incomingCount = receiving.size;

  // Deadline pressure — classify user team and selected partner for UI labels.
  const myDeadlinePosture = useMemo(() => classifyDeadlinePosture(
    { ...(liveMyTeam ?? {}), roster: myRoster },
    { currentSeason: league?.year ?? league?.season },
  ), [liveMyTeam, myRoster, league?.year, league?.season]);

  const theirDeadlinePosture = useMemo(() => liveTheirTeam
    ? classifyDeadlinePosture(
        { ...(liveTheirTeam ?? {}), roster: theirRoster },
        { currentSeason: league?.year ?? league?.season },
      )
    : DEADLINE_POSTURE.MIDDLE,
  [liveTheirTeam, theirRoster, league?.year, league?.season]);

  const tradeDeadline = getTradeWindowSnapshot({
    week: league?.week,
    phase: league?.phase,
    settings: league?.settings,
    commissionerMode: league?.commissionerMode,
  });
  const tradeLocked = !isTradeWindowOpen({
    week: league?.week,
    phase: league?.phase,
    settings: league?.settings,
    commissionerMode: league?.commissionerMode,
  });
  const lockReason = getTradeLockReason({ tradeLocked, tradeDeadline, phase: league?.phase });

  const deadlinePressure = useMemo(() => getTradeDeadlinePressure({
    currentWeek:  tradeDeadline.currentWeek,
    deadlineWeek: tradeDeadline.deadlineWeek,
    teamPosture:  myDeadlinePosture,
  }), [tradeDeadline.currentWeek, tradeDeadline.deadlineWeek, myDeadlinePosture]);
  const tradeBlockers = useMemo(() => {
    const blockers = [];
    if (targetId == null) blockers.push("Choose a trade partner.");
    if (!hasSelection) blockers.push("Add at least one asset on either side.");
    if (tradeLocked) blockers.push(lockReason || "Trading is locked for this phase.");
    if (myCapAfter < 0) blockers.push("Your team would be over the cap after this package.");
    if (theirCapAfter < 0) blockers.push("Their team would be over the cap after this package.");
    return blockers;
  }, [targetId, hasSelection, tradeLocked, lockReason, myCapAfter, theirCapAfter]);

  // Single, explicit package status so the user always knows what state the
  // builder is in. Derived from existing data only — no logic change.
  const tradeStatus = useMemo(() => {
    if (tradeResult?.error) return { tone: "danger", label: "Trade action failed", detail: "The request did not complete. Review the message below and try again." };
    if (tradeResult?.accepted) return { tone: "success", label: "Trade accepted", detail: "The deal went through. Build another package or switch partners." };
    if (tradeResult) return { tone: "danger", label: "Trade rejected", detail: "See the response below, then adjust your package and try again." };
    if (!hasSelection) return { tone: "muted", label: "No assets selected", detail: "Add at least one player or pick on either side to start a package." };
    if (tradeBlockers.length) return { tone: "warning", label: "Not ready to propose", detail: "Resolve the issue(s) below before sending this package." };
    return { tone: "success", label: "Package ready to propose", detail: "Review the cap impact, then Propose Trade." };
  }, [tradeResult, hasSelection, tradeBlockers.length]);


  useEffect(() => {
    if (!initialTradeContext) return;
    const seedSignature = JSON.stringify({
      partnerTeamId: initialTradeContext.partnerTeamId ?? null,
      outgoingPlayerIds: Array.isArray(initialTradeContext.outgoingPlayerIds) ? initialTradeContext.outgoingPlayerIds : [],
      outgoingPickIds: Array.isArray(initialTradeContext.outgoingPickIds) ? initialTradeContext.outgoingPickIds : [],
      incomingPlayerIds: Array.isArray(initialTradeContext.incomingPlayerIds) ? initialTradeContext.incomingPlayerIds : [],
    });
    if (lastAppliedSeedRef.current === seedSignature) return;
    lastAppliedSeedRef.current = seedSignature;

    if (initialTradeContext.partnerTeamId != null) setTargetId(Number(initialTradeContext.partnerTeamId));
    if (Array.isArray(initialTradeContext.outgoingPlayerIds)) setOffering(new Set(initialTradeContext.outgoingPlayerIds.map(toAssetId)));
    if (Array.isArray(initialTradeContext.incomingPlayerIds)) setReceiving(new Set(initialTradeContext.incomingPlayerIds.map(toAssetId)));
    if (Array.isArray(initialTradeContext.outgoingPickIds)) {
      setMyPicks(pickStubsFromIds(initialTradeContext.outgoingPickIds, myAvailablePicksMap, myPickInventoryKnown));
    }
  }, [initialTradeContext, myAvailablePicksMap, myPickInventoryKnown]);

  useEffect(() => {
    onTradeContextChange?.({
      partnerTeamId: targetId,
      outgoingPlayerIds: [...offering].map((id) => myRosterMap.get(toAssetId(id))?.id ?? id),
      outgoingPickIds: myPicks.map((p) => p.id),
      incomingPlayerIds: [...receiving].map((id) => theirRosterMap.get(toAssetId(id))?.id ?? id),
      helperReason: tradeResult?.reason ?? '',
    });
  }, [targetId, offering, myPicks, receiving, tradeResult, onTradeContextChange, myRosterMap, theirRosterMap]);

  useEffect(() => {
    if (!showSavedToast) return undefined;
    const timer = setTimeout(() => setShowSavedToast(false), 1800);
    return () => clearTimeout(timer);
  }, [showSavedToast]);

  const handlePropose = async () => {
    if (!hasSelection || targetId == null || tradeLocked) return;
    setSubmitting(true);
    setTradeResult(null);
    try {
      const outgoing = { playerIds: [...offering].map((id) => myRosterMap.get(toAssetId(id))?.id ?? id), pickIds: myPicks.map(p => p.id) };
      const incoming = { playerIds: [...receiving].map((id) => theirRosterMap.get(toAssetId(id))?.id ?? id), pickIds: theirPicks.map(p => p.id) };
      const outgoingPlayers = [...offering].map((id) => myRosterMap.get(toAssetId(id))).filter(Boolean);
      const incomingPlayers = [...receiving].map((id) => theirRosterMap.get(toAssetId(id))).filter(Boolean);
      const resp = counterOfferId
        ? await actions.counterIncomingTrade(counterOfferId, outgoing, incoming)
        : await actions.submitTrade(myTeamId, targetId, outgoing, incoming);
      if (resp?.payload) setTradeResult(resp.payload);
      if (resp?.payload?.accepted) {
        logCompletedTradeAction(league, {
          id: `trade-${league?.seasonId ?? league?.year}-wk${league?.week ?? 1}-${counterOfferId ? `counter-${counterOfferId}` : `${myTeamId}-${targetId}`}-${outgoing.playerIds.join('.') || 'none'}-${incoming.playerIds.join('.') || 'none'}-${outgoing.pickIds.join('.') || 'none'}-${incoming.pickIds.join('.') || 'none'}`,
          fromTeamId: myTeamId,
          toTeamId: targetId,
          userTeam: liveMyTeam,
          partnerTeam: liveTheirTeam,
          outgoingPlayers,
          incomingPlayers,
          outgoingPicks: myPicks,
          incomingPicks: theirPicks,
          source: counterOfferId ? 'counter_trade' : 'trade_builder',
        });
        setOffering(new Set()); setReceiving(new Set()); setMyPicks([]); setTheirPicks([]);
        setCounterOfferId(null);
        await fetchRosters(targetId);
        await persistFranchiseChronicle(actions, league);
        setShowSavedToast(true);
      }
    } catch (e) {
      console.error(e);
      setTradeResult({ accepted: false, reason: "Trade failed – engine error." });
    } finally { setSubmitting(false); }
  };

  const handleAcceptIncomingTrade = async (offer) => {
    if (!offer?.id || tradeLocked || !actions?.acceptIncomingTrade) return;
    // Submit-lock prevents a double-fire on rapid taps.
    if (isAccepting) return;
    setIsAccepting(true);
    setTradeResult(null);
    setPostCommitWarning(null);
    try {
      let resp;
      try {
        resp = await actions.acceptIncomingTrade(offer.id);
      } catch (e) {
        console.error(e);
        setTradeResult({ accepted: false, error: 'Trade outcome could not be confirmed. Reload before retrying to verify your roster.' });
        return;
      }
      // A usable result must carry a boolean `accepted` flag. Anything else —
      // missing payload, `{}` payload, etc. — is a malformed transport/contract
      // result, not a legitimate trade rejection.
      if (typeof resp?.payload?.accepted !== 'boolean') {
        setTradeResult({ accepted: false, error: 'Trade outcome could not be confirmed. Reload before retrying to verify your roster.' });
        return;
      }
      // The trade request itself has settled with a real answer — commit it to
      // the UI now. Everything below is post-commit follow-up, so a failure
      // there must never relabel an already-completed trade as failed.
      setTradeResult(resp.payload);
      if (!resp.payload.accepted) return;

      try {
        const partnerTeam = league?.teams?.find((team) => Number(team?.id) === Number(offer.offeringTeamId)) ?? { id: offer.offeringTeamId, abbr: offer.offeringTeamAbbr };
        const incomingPlayerIds = offer?.offering?.playerIds ?? [offer?.offeringPlayerId].filter(Boolean);
        const outgoingPlayerIds = offer?.receiving?.playerIds ?? [offer?.receivingPlayerId].filter(Boolean);
        logCompletedTradeAction(league, {
          id: `trade-${league?.seasonId ?? league?.year}-wk${league?.week ?? 1}-incoming-${offer.id}`,
          fromTeamId: myTeamId,
          toTeamId: offer.offeringTeamId,
          userTeam: liveMyTeam,
          partnerTeam,
          incomingPlayers: incomingPlayerIds.map((playerId) => findLeaguePlayer(league, playerId)).filter(Boolean),
          outgoingPlayers: outgoingPlayerIds.map((playerId) => findLeaguePlayer(league, playerId)).filter(Boolean),
          incomingPicks: (offer?.offering?.pickIds ?? []).map((id) => allLeaguePicksMap.get(String(id)) ?? { id }),
          outgoingPicks: (offer?.receiving?.pickIds ?? []).map((id) => allLeaguePicksMap.get(String(id)) ?? { id }),
          source: 'incoming_trade',
        });
        await persistFranchiseChronicle(actions, league);
        await fetchRosters(Number(offer.offeringTeamId));
        setShowSavedToast(true);
      } catch (e) {
        // The trade already committed on the worker side. Do not re-run it and
        // do not report it as failed — just flag that the screen may be stale.
        console.warn('Post-commit trade follow-up failed:', e);
        setPostCommitWarning('Trade completed, but some screen data could not refresh. Reload to verify the latest roster.');
      }
    } finally {
      setIsAccepting(false);
    }
  };

  const handleTradeBlockRemove = async (playerId) => {
    if (!actions?.toggleTradeBlock) return;
    await actions.toggleTradeBlock(playerId, myTeamId);
    actions.save();
    await fetchRosters(targetId);
  };

  const handleAcceptBlockOffer = async (offer) => {
    if (!offer?.offerId || tradeLocked || !actions?.acceptTradeOffer) return;
    if (blockAction) return;
    setBlockAction('accepting');
    try {
      const resp = await actions.acceptTradeOffer(offer.offerId);
      setBlockCounterResult(resp?.payload ?? { accepted: true });
      setBlockCounterOfferId(null);
    } catch (e) {
      console.error(e);
      setBlockCounterResult({ accepted: false, reason: 'Trade failed.' });
    } finally {
      setBlockAction(null);
    }
  };

  const handleRejectBlockOffer = async (offer) => {
    if (!offer?.offerId || !actions?.rejectTradeOffer) return;
    setBlockAction('rejecting_' + offer.offerId);
    try {
      await actions.rejectTradeOffer(offer.offerId);
    } catch (e) {
      console.error(e);
    } finally {
      setBlockAction(null);
    }
  };

  const handleCounterBlockOffer = async (offer) => {
    if (!offer?.offerId || tradeLocked) return;
    setBlockCounterOfferId(offer.offerId);
    setBlockCounterResult(null);
  };

  const handleSubmitBlockCounter = async (offer) => {
    if (!offer?.offerId || !actions?.counterTradeOffer) return;
    setBlockAction('countering');
    try {
      // Counter: user keeps target player, but offers a different bundle
      // For simplicity in the counter flow we send the same original bundle back
      // (the full counter UI with asset pickers is in the dedicated counter modal)
      const counterPlayerIds = [offer.targetPlayerId];
      const resp = await actions.counterTradeOffer(offer.offerId, counterPlayerIds, []);
      setBlockCounterResult(resp?.payload ?? { accepted: false, counterStatus: 'unknown' });
      setBlockCounterOfferId(null);
    } catch (e) {
      console.error(e);
      setBlockCounterResult({ accepted: false, reason: 'Counter failed.' });
    } finally {
      setBlockAction(null);
    }
  };

  return (
    <div className="app-screen-stack">
    <ScreenHeader
      eyebrow="Operations"
      title="Trade Builder"
      subtitle="Build and evaluate offers with clearer asset, fit, and cap context."
      metadata={[
        { label: "Partner", value: liveTheirTeam?.abbr ?? "None" },
        { label: "Outgoing", value: offering.size + myPicks.length },
        { label: "Incoming", value: receiving.size + theirPicks.length },
      ]}
    />
    <StickySubnav title="Package actions">
      {hasPartner && <Button className="btn btn-primary" onClick={handlePropose} disabled={!hasSelection || submitting || tradeLocked}>{submitting ? "Evaluating…" : counterOfferId ? "Send Counter" : "Propose Trade"}</Button>}
      <Button className="btn" onClick={() => { setOffering(new Set()); setReceiving(new Set()); setMyPicks([]); setTheirPicks([]); setTradeResult(null); }}>Clear Trade</Button>
    </StickySubnav>
    <Card className="card-premium"><CardContent className="p-4 trade-center-v2">
      <div style={{ marginBottom: 'var(--space-4)' }}>
        <DeadlineBanner
          locked={tradeLocked}
          message={tradeLocked
            ? `Trade deadline passed after Week ${tradeDeadline?.deadlineWeek}. Normal trading unlocks in offseason.`
            : `Week ${tradeDeadline?.deadlineWeek} deadline · ${Math.max(0, tradeDeadline?.weeksRemaining ?? 0)} week(s) remaining.`}
        />
        {deadlinePressure.active && (
          <DeadlinePressureBadge
            pressure={deadlinePressure}
            myPosture={myDeadlinePosture}
            theirPosture={theirDeadlinePosture}
            myAbbr={liveMyTeam?.abbr ?? "You"}
            theirAbbr={liveTheirTeam?.abbr ?? "Them"}
          />
        )}
      </div>
      {showSavedToast && (
        <div style={{
          position: "fixed",
          right: 16,
          bottom: 86,
          zIndex: 3000,
          background: "rgba(52,199,89,0.15)",
          color: "var(--success)",
          border: "1px solid rgba(52,199,89,0.5)",
          borderRadius: "var(--radius-md)",
          padding: "8px 12px",
          fontSize: "var(--text-xs)",
          fontWeight: 700,
        }}>
          Game Saved
        </div>
      )}
      {/* Header + propose button (original) */}
      {lockReason ? (
        <div className="card" style={{ padding: 'var(--space-3)', borderColor: 'var(--danger)', background: 'rgba(255,69,58,0.08)', marginBottom: 'var(--space-2)' }}>
          <strong style={{ display: 'block', marginBottom: 4 }}>Trading actions are locked</strong>
          <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{lockReason}</span>
        </div>
      ) : null}
      {incomingOffers.length > 0 && (
        <div className="card" style={{ marginBottom: "var(--space-4)", padding: "var(--space-4) var(--space-5)" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
            <strong style={{ fontSize: "var(--text-sm)" }}>Incoming trade offers</strong>
            <Badge variant="outline">{incomingOffers.length} pending</Badge>
          </div>
          <div style={{ display: "grid", gap: 8 }}>
            {incomingOffers.slice(0, 3).map((offer) => (
              (() => {
                const summary = buildIncomingOfferPresentation({ offer, league, userTeamId: myTeamId });
                const receiveItems = [...summary.receive.players, ...summary.receive.picks];
                const giveItems = [...summary.give.players, ...summary.give.picks];
                const identity = getOfferIdentity(offer);
                return (
                  <div key={identity.id} style={{ border: "1px solid var(--hairline)", borderRadius: "var(--radius-md)", padding: "10px 12px", display: "grid", gap: 8 }}>
                    <div style={{ fontWeight: 700, fontSize: "var(--text-sm)" }}>
                      {offer.offeringTeamAbbr} offered a deal
                    </div>
                    <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>Offer ref: {identity.label}</div>
                    <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>{offer.reason}</div>

                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                      <div>
                        <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)", marginBottom: 2 }}>You Receive</div>
                        {(receiveItems.length ? receiveItems : [{ key: "none-r", label: "No listed assets" }]).map((item) => (
                          <div key={item.key} style={{ fontSize: "var(--text-xs)", color: "var(--text-subtle)" }}>• {item.label}</div>
                        ))}
                      </div>
                      <div>
                        <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)", marginBottom: 2 }}>You Give</div>
                        {(giveItems.length ? giveItems : [{ key: "none-g", label: "No listed assets" }]).map((item) => (
                          <div key={item.key} style={{ fontSize: "var(--text-xs)", color: "var(--text-subtle)" }}>• {item.label}</div>
                        ))}
                      </div>
                    </div>

                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                      <div style={{ fontSize: "var(--text-xs)", color: "var(--text-subtle)" }}>
                        <strong style={{ color: "var(--text)" }}>{summary.userImpact.abbr}</strong> OVR {summary.userImpact.ovr.before} → {summary.userImpact.ovr.after} · {summary.userImpact.capLine}
                        {summary.userImpact.helps.length ? <div>Helps: {summary.userImpact.helps.join(", ")}</div> : null}
                        {summary.userImpact.weakens.length ? <div>Weakens: {summary.userImpact.weakens.join(", ")}</div> : null}
                        {summary.userImpact.rankImpact.lines.length ? <div>Depth: {summary.userImpact.rankImpact.lines.join(" · ")}</div> : null}
                      </div>
                      <div style={{ fontSize: "var(--text-xs)", color: "var(--text-subtle)" }}>
                        <strong style={{ color: "var(--text)" }}>{summary.offeringImpact.abbr}</strong> OVR {summary.offeringImpact.ovr.before} → {summary.offeringImpact.ovr.after} · {summary.offeringImpact.capLine}
                        {summary.offeringImpact.helps.length ? <div>Helps: {summary.offeringImpact.helps.join(", ")}</div> : null}
                        {summary.offeringImpact.weakens.length ? <div>Weakens: {summary.offeringImpact.weakens.join(", ")}</div> : null}
                        {summary.offeringImpact.rankImpact.lines.length ? <div>Depth: {summary.offeringImpact.rankImpact.lines.join(" · ")}</div> : null}
                      </div>
                    </div>

                    <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>
                      <strong style={{ color: "var(--text)" }}>GM read:</strong> {summary.recommendation}
                    </div>

                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      {summary.tags.slice(0, 4).map((tag) => <Badge key={`${identity.id}-${tag}`} variant="outline">{tag}</Badge>)}
                      <Badge variant="secondary">{offer.offerType?.replaceAll("_", " ") ?? "market offer"}</Badge>
                      <Badge variant={offer.urgency === "high" ? "destructive" : "outline"}>{offer.urgency ?? "standard"}</Badge>
                      {offer.stance ? <Badge variant="outline">{offer.stance}</Badge> : null}
                    </div>
                    <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>{summary.estimateLabel}</div>
                    {offer?.lastCounter?.reason ? (
                      <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>
                        {offer.lastCounter.reason}
                      </div>
                    ) : null}
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <Button size="sm" disabled={tradeLocked || isAccepting} title={tradeLocked ? "Trades locked until the offseason." : undefined} onClick={() => handleAcceptIncomingTrade(offer)}>{isAccepting ? "Accepting…" : "Accept"}</Button>
                      <Button size="sm" variant="secondary" disabled={tradeLocked} title={tradeLocked ? "Trades locked until the offseason." : undefined} onClick={() => actions?.rejectIncomingTrade?.(offer.id)}>Reject</Button>
                      <Button size="sm" variant="outline" disabled={tradeLocked} title={tradeLocked ? "Trades locked until the offseason." : undefined} onClick={() => startCounterOffer(offer)}>Counter</Button>
                      <Button size="sm" variant="outline" onClick={() => openTeam(offer.offeringTeamId)}>Open Team</Button>
                    </div>
                  </div>
                );
              })()
            ))}
          </div>
        </div>
      )}
      {/* ── Inbound Trade Block Offers ── */}
      {inboundOffers.length > 0 && (
        <div className="card" style={{ marginBottom: "var(--space-4)", padding: "var(--space-4) var(--space-5)" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
            <strong style={{ fontSize: "var(--text-sm)" }}>Trade block offers</strong>
            <Badge variant="outline" style={{ background: "rgba(10,132,255,0.12)", borderColor: "rgba(10,132,255,0.4)", color: "var(--accent)" }}>
              {inboundOffers.length} inbound
            </Badge>
          </div>
          {blockCounterResult && (
            <div style={{ marginBottom: 8, padding: "8px 10px", borderRadius: "var(--radius-md)", fontSize: "var(--text-xs)", background: blockCounterResult.accepted ? "rgba(52,199,89,0.1)" : "rgba(255,69,58,0.08)", border: `1px solid ${blockCounterResult.accepted ? "rgba(52,199,89,0.4)" : "rgba(255,69,58,0.4)"}`, color: blockCounterResult.accepted ? "var(--success)" : "var(--danger)" }}>
              {blockCounterResult.accepted
                ? `Trade completed! ${blockCounterResult.reason ?? ''}`
                : `${blockCounterResult.counterStatus === 'counter' ? 'Team improved their offer — check below.' : blockCounterResult.reason ?? 'Offer rejected.'}`}
              <button style={{ marginLeft: 8, background: "none", border: "none", cursor: "pointer", color: "var(--text-muted)", fontSize: "var(--text-xs)" }} onClick={() => setBlockCounterResult(null)}>✕</button>
            </div>
          )}
          <div style={{ display: "grid", gap: 8 }}>
            {inboundOffers.slice(0, 5).map(offer => {
              const isCountering = blockCounterOfferId === offer.offerId;
              return (
                <div key={offer.offerId} style={{ border: "1px solid var(--hairline)", borderRadius: "var(--radius-md)", padding: "10px 12px", display: "grid", gap: 6 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <strong style={{ fontSize: "var(--text-sm)" }}>
                      {offer.aiTeamName} — {offer.targetPlayerName}
                      {offer.targetPlayerOvr >= 82 && isDeadlineWindow(league?.week ?? 1) && (
                        <span style={{ display: "inline-block", marginLeft: 6, padding: "1px 6px", borderRadius: "9999px", background: "rgba(255,159,10,0.15)", border: "1px solid rgba(255,159,10,0.4)", color: "#FF9F0A", fontSize: "var(--text-xs)", fontWeight: 700, whiteSpace: "nowrap" }}>🔥 +25% Deadline Demand</span>
                      )}
                      {" "}({offer.targetPlayerPos}, {offer.targetPlayerOvr} OVR)
                    </strong>
                    <Badge variant="outline" style={{ fontSize: 10 }}>{offer.aggression}</Badge>
                  </div>
                  <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>
                    They offer: {[
                      ...(offer.offerPlayers ?? []).map(p => `${p.name ?? 'Player'} (${p.pos ?? '?'}, ${p.ovr ?? '?'})`),
                      ...(offer.offerPicks ?? []).map(pk => `Rd ${pk.round ?? '?'} pick`),
                    ].join(', ') || 'No assets listed'}
                  </div>
                  <div style={{ display: "flex", gap: "var(--space-2)", fontSize: "var(--text-xs)", color: "var(--text-subtle)" }}>
                    <span>Bundle value: <strong>{(offer.bundleValue ?? 0).toLocaleString()}</strong></span>
                    <span>·</span>
                    <span>Offer value: <strong>{(offer.acquisitionValue ?? 0).toLocaleString()}</strong></span>
                    <span>·</span>
                    <span>Wk {offer.createdWeek} → Wk {offer.expiresWeek}</span>
                  </div>
                  {isCountering && (
                    <div style={{ padding: "8px 10px", border: "1px solid var(--accent)", borderRadius: "var(--radius-md)", background: "rgba(10,132,255,0.06)", fontSize: "var(--text-xs)" }}>
                      <div style={{ marginBottom: 6, color: "var(--text-muted)" }}>Counter mode — submit with current target player for a quick counter, or open Trade Builder to customize your bundle.</div>
                      <div style={{ display: "flex", gap: 6 }}>
                        <Button size="sm" disabled={blockAction === 'countering'} onClick={() => handleSubmitBlockCounter(offer)}>{blockAction === 'countering' ? "Sending…" : "Quick Counter"}</Button>
                        <Button size="sm" variant="outline" onClick={() => { openTeam(offer.aiTeamId); setBlockCounterOfferId(null); }}>Open Builder</Button>
                        <Button size="sm" variant="ghost" onClick={() => setBlockCounterOfferId(null)}>Cancel</Button>
                      </div>
                    </div>
                  )}
                  {!isCountering && (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <Button size="sm" disabled={tradeLocked || blockAction === 'accepting'} title={tradeLocked ? "Trades locked until the offseason." : undefined} onClick={() => handleAcceptBlockOffer(offer)}>{blockAction === 'accepting' ? "Accepting…" : "Accept"}</Button>
                      <Button size="sm" variant="secondary" disabled={!!blockAction} onClick={() => handleRejectBlockOffer(offer)}>Reject</Button>
                      <Button size="sm" variant="outline" disabled={tradeLocked} title={tradeLocked ? "Trades locked until the offseason." : undefined} onClick={() => handleCounterBlockOffer(offer)}>Counter</Button>
                      <Button size="sm" variant="outline" onClick={() => openTeam(offer.aiTeamId)}>Open Team</Button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
      <div className="card trade-header-card" style={{ marginBottom: "var(--space-4)", padding: "var(--space-4) var(--space-5)" }}>
        <div style={{ display: "flex", alignItems: "flex-end", gap: "var(--space-4)", flexWrap: "wrap" }}>
          <div>
          <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "0.5px", marginBottom: 4 }}>Trade Partner</div>
            <select value={targetId ?? ""} onChange={e => {
              setTargetId(e.target.value ? Number(e.target.value) : null);
              setCounterOfferId(null);
              setOffering(new Set()); setReceiving(new Set()); setMyPicks([]); setTheirPicks([]); setTradeResult(null);
            }} style={{ background: "var(--surface)", border: "1px solid var(--hairline)", color: "var(--text)", borderRadius: "var(--radius-md)", padding: "var(--space-2) var(--space-3)", minWidth: 220, width: "100%" }}>
              <option value="">Select a team…</option>
              {otherTeams.map(t => {
                const intel = buildTeamIntelligence(t, { week: league?.week ?? 1 });
                return <option key={t.id} value={t.id}>{t.name} ({t.wins}–{t.losses}) · {intel.direction}</option>;
              })}
            </select>
          </div>
          {hasPartner && liveTheirTeam && (
            <div className="trade-target-pill">
              <span className="trade-target-pill__label">Working with</span>
              <strong>{liveTheirTeam.name}</strong>
              <span>{liveTheirTeam.wins ?? 0}-{liveTheirTeam.losses ?? 0}{(liveTheirTeam.ties ?? 0) ? `-${liveTheirTeam.ties}` : ""} · OVR {liveTheirTeam.ovr ?? "—"}</span>
              {liveTheirTeam.frontOffice?.persona && (
                <FrontOfficeBadge persona={liveTheirTeam.frontOffice.persona} />
              )}
              {liveTheirTeam.owner && getHotSeatStatus(liveTheirTeam.owner) === 'high-risk' && (
                <span
                  data-testid="trade-opponent-pressure-hint"
                  style={{ fontSize: 'var(--text-xs)', color: 'var(--danger, #FF453A)', fontWeight: 600 }}
                >
                  🔥 Front Office Pressure: High
                </span>
              )}
            </div>
          )}
          {hasPartner && <Button className="btn btn-primary" onClick={handlePropose} disabled={!hasSelection || submitting || tradeLocked}>{submitting ? "Evaluating…" : counterOfferId ? "Send Counter" : "Propose Trade"}</Button>}
        </div>
        <div style={{ marginTop: 8, display: "grid", gap: 4 }}>
          <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>{liveMyTeam?.abbr ?? "You"} · {formatNeedsLine(myNeedsSummary)}</div>
          {liveTheirTeam && <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>{liveTheirTeam?.abbr ?? "Them"} · {formatNeedsLine(theirNeedsSummary)}</div>}
          {liveTheirTeam && <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>Direction: {buildTeamIntelligence(liveTheirTeam, { week: league?.week ?? 1 }).direction} · Preferred package based on needs/age curve.</div>}
          {!incomingOffers.length && (
            <div style={{ fontSize: "var(--text-xs)", color: "var(--text-subtle)" }}>
              No offers yet. Tip: start with teams showing a complementary need/surplus profile.
            </div>
          )}
        </div>
      </div>
      {counterOfferId && (
        <div className="card" style={{ marginBottom: "var(--space-3)", padding: "10px 12px", border: "1px solid var(--accent)" }}>
          <strong style={{ fontSize: "var(--text-xs)" }}>Counter mode: one response round</strong>
          <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>Adjust assets, then send your counter. The AI will accept, ask for more, or pass.</div>
        </div>
      )}

      {/* Explicit package status — always tells the user where they stand. */}
      {(() => {
        const toneColor = tradeStatus.tone === "success"
          ? "var(--success)"
          : tradeStatus.tone === "danger"
            ? "var(--danger)"
            : tradeStatus.tone === "warning"
              ? "var(--warning)"
              : "var(--text-muted)";
        return (
          <div
            data-testid="trade-status-banner"
            data-tone={tradeStatus.tone}
            role={tradeStatus.tone === "danger" ? "alert" : "status"}
            className="card"
            style={{ padding: "var(--space-3)", marginBottom: "var(--space-3)", display: "grid", gap: 2, borderLeft: `3px solid ${toneColor}` }}
          >
            <strong style={{ fontSize: "var(--text-sm)", color: toneColor }}>{tradeStatus.label}</strong>
            <span style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>{tradeStatus.detail}</span>
          </div>
        );
      })()}

      {/* Trade result (original) */}
      {tradeResult && <TradeResult result={tradeResult} onDismiss={() => setTradeResult(null)} />}
      {postCommitWarning && (
        <div
          role="status"
          style={{ marginTop: "var(--space-2)", borderRadius: "var(--radius-md)", border: "1px solid #FF9F0A44", background: "rgba(255,159,10,0.08)", padding: "10px 14px", display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10, fontSize: "var(--text-xs)", color: "var(--text-muted)" }}
        >
          <span>{postCommitWarning}</span>
          <Button size="sm" variant="outline" onClick={() => setPostCommitWarning(null)}>Dismiss</Button>
        </div>
      )}
      {tradeBlockers.length > 0 && (
        <div className="card" style={{ padding: "var(--space-3)", borderColor: "rgba(255,159,10,.45)", background: "rgba(255,159,10,.08)", display: "grid", gap: 4 }}>
          <strong style={{ fontSize: "var(--text-xs)" }}>Before you submit</strong>
          <ul style={{ margin: 0, paddingLeft: 16, fontSize: "var(--text-xs)", color: "var(--text-muted)", display: "grid", gap: 3 }}>
            {tradeBlockers.slice(0, 4).map((reason) => <li key={reason}>{reason}</li>)}
          </ul>
        </div>
      )}

      {targetId == null ? (
        <EmptyState title="Select a trade partner" body="Choose another team to load available assets and package controls." />
      ) : loading ? (
        <div style={{ textAlign: "center", padding: "var(--space-8)", color: "var(--text-muted)" }}>Loading rosters…</div>
      ) : (
        <>
          {Array.isArray(myRoster) && myRoster.length > 0 && (
            <TradeBlockPanel roster={myRoster} onRemove={handleTradeBlockRemove} league={league} userTeamId={myTeamId} />
          )}
          {/* Value + cap panel (original) */}
          {hasSelection && (
            <div className="card" style={{ marginBottom: "var(--space-4)", padding: "var(--space-4) var(--space-5)" }}>
              <ValueBar myValue={myOfferValue} theirValue={theirOfferValue} />
              <div style={{ marginTop: "var(--space-3)" }}>
                <CapImpactSummary
                  title={`${liveMyTeam?.abbr ?? "Your"} cap impact`}
                  currentRoom={liveMyTeam?.capRoom ?? 0}
                  incoming={myIncomingSalary}
                  outgoing={myOutgoingSalary}
                  projectedRoom={myCapAfter}
                  incomingLabel="Salary coming in"
                  outgoingLabel="Salary going out"
                />
              </div>
              <div style={{ marginTop: 10, display: "grid", gap: 4, fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>
                <div>{tradeImpact.needHits.length ? `Addresses needs: ${tradeImpact.needHits.join(", ")}` : "Does not directly hit a top need yet."}</div>
                <div>{tradeImpact.surplusMoved.length ? `Moves surplus from: ${tradeImpact.surplusMoved.join(", ")}` : "Not moving a clear surplus group."}</div>
                <div>{tradeImpact.capDelta >= 0 ? `Improves cap by $${tradeImpact.capDelta.toFixed(1)}M` : `Uses $${Math.abs(tradeImpact.capDelta).toFixed(1)}M of cap flexibility`}</div>
                <div>{tradeImpact.timeline}</div>
              </div>
            </div>
          )}
          {/* Trade Breakdown — display-only readability layer (deriveTradeContext). */}
          <TradeValueSummary context={tradeContext} hasSelection={hasSelection} />
          {hasSelection && (
            <TradeConsequenceStrip
              myTeam={liveMyTeam}
              offeringCount={offering.size}
              receivingCount={receiving.size}
              myCapAfter={myCapAfter}
              tradeImpact={tradeImpact}
            />
          )}
          {hasSelection && (
            <TradeSubmissionSummary
              liveMyTeam={liveMyTeam}
              liveTheirTeam={liveTheirTeam}
              outgoingCount={outgoingCount}
              incomingCount={incomingCount}
              myPicksCount={myPicks.length}
              theirPicksCount={theirPicks.length}
              myCapAfter={myCapAfter}
              theirCapAfter={theirCapAfter}
              tradeImpact={tradeImpact}
            />
          )}

          {/* Drag-and-drop panels */}
          <div className="trade-panels-grid">
            {/* You Give */}
            <div className="card trade-panel-card" style={{ padding: 0, overflow: "hidden" }}>
              <div className="trade-panel-card__head">
                <span>Your Assets · You Give</span>
                <span className={`trade-panel-card__count ${offering.size > 0 || myPicks.length > 0 ? "is-active" : ""}`}>{offering.size + myPicks.length} selected</span>
              </div>
              <div style={{ maxHeight: 360, overflowY: "auto" }}>
                {myRoster.map(p => (
                  <PlayerCheckRow key={p.id} player={p} checked={offering.has(toAssetId(p.id))} onChange={toggleOffering} onNameClick={() => setPreviewPlayer(p)} />
                ))}
              </div>
              <PickSelector side="my" picks={myPicks} onChange={handlePickChange} availablePicks={myAvailablePicks} />
            </div>

            {/* You Receive */}
            <div className="card trade-panel-card" style={{ padding: 0, overflow: "hidden" }}>
              <div className="trade-panel-card__head">
                <span>Their Assets · You Receive</span>
                <span className={`trade-panel-card__count ${receiving.size > 0 || theirPicks.length > 0 ? "is-active" : ""}`}>{receiving.size + theirPicks.length} selected</span>
              </div>
              <div style={{ maxHeight: 360, overflowY: "auto" }}>
                {theirRoster.map(p => (
                  <PlayerCheckRow key={p.id} player={p} checked={receiving.has(toAssetId(p.id))} onChange={toggleReceiving} onNameClick={() => setPreviewPlayer(p)} />
                ))}
              </div>
              <PickSelector side="their" picks={theirPicks} onChange={handlePickChange} availablePicks={theirAvailablePicks} />
            </div>
          </div>

          {/* Trade block summary (original) */}
          <div className="trade-offer-review">
            <div className="trade-offer-review__col">
              <h4>You Give</h4>
              {[...offering].map((id) => myRosterMap.get(id)).filter(Boolean).map((player) => {
                const display = buildTradeAssetDisplay(player, { type: 'player' });
                return <div key={`give-${player.id}`} className="trade-offer-review__item"><strong>{display.title}</strong><span>{display.subtitle}</span></div>;
              })}
              {myPicks.map((pick) => {
                const display = buildTradeAssetDisplay(pick, { type: 'pick' });
                return <div key={`give-p-${pick.id}`} className="trade-offer-review__item pick"><strong>{display.title}</strong><span>{display.subtitle || 'Draft pick'}</span></div>;
              })}
            </div>
            <div className="trade-offer-review__col">
              <h4>You Receive</h4>
              {[...receiving].map((id) => theirRosterMap.get(id)).filter(Boolean).map((player) => {
                const display = buildTradeAssetDisplay(player, { type: 'player' });
                return <div key={`recv-${player.id}`} className="trade-offer-review__item"><strong>{display.title}</strong><span>{display.subtitle}</span></div>;
              })}
              {theirPicks.map((pick) => {
                const display = buildTradeAssetDisplay(pick, { type: 'pick' });
                return <div key={`recv-p-${pick.id}`} className="trade-offer-review__item pick"><strong>{display.title}</strong><span>{display.subtitle || 'Draft pick'}</span></div>;
              })}
            </div>
          </div>

          <TradeBlockSummary myRosterMap={myRosterMap} theirRosterMap={theirRosterMap} offering={offering} receiving={receiving} myPicks={myPicks} theirPicks={theirPicks} />

          {/* Player preview sheet (original) */}
          {previewPlayer && <TradePlayerSheet player={previewPlayer} onClose={() => setPreviewPlayer(null)} />}
        </>
      )}
    </CardContent></Card>
    </div>
  );
}
