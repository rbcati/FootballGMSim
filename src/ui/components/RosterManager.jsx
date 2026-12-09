/**
 * RosterManager.jsx
 *
 * ZenGM-style dense roster data-grid for the user's controlled team.
 *
 * Features:
 *  - Position filter pills (ALL / QB / WR / RB / TE / OL / DL / LB / CB / S)
 *  - Column sort (OVR, Age, Salary, Name)
 *  - Contract details inline: Annual + Years remaining
 *  - Release button with single-click confirmation
 *  - Cap summary bar at the top
 *
 * Data flow:
 *  On mount / teamId change → actions.getRoster(teamId) → ROSTER_DATA response
 *  Release → actions.releasePlayer() → STATE_UPDATE → re-fetch roster
 */

import React, { useState, useEffect, useMemo, useCallback } from "react";
import { getRestructureSummaryForUI } from "../../core/contracts/restructureEngine.js";
import { contractYearsRemainingOf } from "../utils/contractFormatting.js";
import { deriveTeamCapSnapshot, formatMoneyM } from "../utils/numberFormatting.js";

// ── Constants ─────────────────────────────────────────────────────────────────

const POSITIONS = ["ALL", "QB", "WR", "RB", "TE", "OL", "DL", "LB", "CB", "S"];

const SORT_OPTIONS = [
  { key: "ovr", label: "OVR" },
  { key: "age", label: "Age" },
  { key: "salary", label: "Salary" },
  { key: "name", label: "Name" },
];

// ── Helpers ───────────────────────────────────────────────────────────────────

function ovrColor(ovr) {
  if (ovr >= 85) return "#34C759";
  if (ovr >= 75) return "#0A84FF";
  if (ovr >= 65) return "#FF9F0A";
  return "#FF453A";
}

function fmtSalary(annual) {
  if (!annual && annual !== 0) return "—";
  return `$${annual.toFixed(1)}M`;
}

function fmtYears(contract) {
  if (!contract) return "—";
  const rem = contractYearsRemainingOf(contract) ?? 1;
  return `${rem}yr`;
}

function sortPlayers(players, sortKey, sortDir) {
  return [...players].sort((a, b) => {
    let va, vb;
    switch (sortKey) {
      case "ovr":
        va = a.ovr ?? 0;
        vb = b.ovr ?? 0;
        break;
      case "age":
        va = a.age ?? 0;
        vb = b.age ?? 0;
        break;
      case "salary":
        va = a.contract?.baseAnnual ?? 0;
        vb = b.contract?.baseAnnual ?? 0;
        break;
      case "name":
        va = a.name ?? "";
        vb = b.name ?? "";
        break;
      default:
        va = 0;
        vb = 0;
    }
    if (va < vb) return sortDir === "asc" ? -1 : 1;
    if (va > vb) return sortDir === "asc" ? 1 : -1;
    return 0;
  });
}

// ── Sub-components ────────────────────────────────────────────────────────────

function CapBar({ capUsed, capTotal }) {
  const pct = capTotal != null && capTotal > 0 && capUsed != null ? Math.min(100, (capUsed / capTotal) * 100) : 0;
  const color =
    pct > 90 ? "var(--danger)" : pct > 75 ? "var(--warning)" : "var(--success)";
  return (
    <div
      style={{ display: "flex", alignItems: "center", gap: "var(--space-3)" }}
    >
      <div
        style={{
          flex: 1,
          height: 6,
          background: "var(--hairline)",
          borderRadius: 3,
          overflow: "hidden",
        }}
      >
        <div
          style={{
            height: "100%",
            width: `${pct}%`,
            background: color,
            transition: "width .3s",
          }}
        />
      </div>
      <span
        style={{
          fontSize: "var(--text-xs)",
          color,
          fontWeight: 700,
          whiteSpace: "nowrap",
        }}
      >
        {formatMoneyM(capUsed)} / {formatMoneyM(capTotal, "—", { digits: 0 })}
      </span>
    </div>
  );
}

function SortHeader({ label, sortKey, currentSort, currentDir, onSort }) {
  const active = currentSort === sortKey;
  return (
    <th
      onClick={() => onSort(sortKey)}
      style={{
        textAlign: "right",
        paddingRight: "var(--space-4)",
        cursor: "pointer",
        userSelect: "none",
        color: active ? "var(--accent)" : "var(--text-muted)",
        fontWeight: active ? 700 : 600,
        fontSize: "var(--text-xs)",
        textTransform: "uppercase",
        letterSpacing: "0.5px",
      }}
    >
      {label} {active ? (currentDir === "asc" ? "▲" : "▼") : ""}
    </th>
  );
}

// ── RestructureModal ──────────────────────────────────────────────────────────

function RestructureModal({ player, team, season, phase, onConfirm, onClose }) {
  const summary = useMemo(
    () => getRestructureSummaryForUI(player, team, season, { phase }),
    [player, team, season, phase],
  );

  if (!summary.eligible) {
    return (
      <div
        data-testid="restructure-modal"
        style={{
          position: "fixed", inset: 0, zIndex: 9999,
          background: "rgba(0,0,0,0.75)", display: "flex", alignItems: "center", justifyContent: "center",
        }}
        onClick={onClose}
      >
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            background: "var(--surface-elevated)", borderRadius: 14,
            padding: 24, maxWidth: 360, width: "90%",
          }}
        >
          <div style={{ fontWeight: 800, fontSize: "var(--text-lg)", marginBottom: 12 }}>
            Cannot Restructure
          </div>
          <p style={{ color: "var(--text-muted)", fontSize: "var(--text-sm)", marginBottom: 20 }}>
            {summary.reason}
          </p>
          <button className="btn" style={{ width: "100%" }} onClick={onClose}>Close</button>
        </div>
      </div>
    );
  }

  const { preview } = summary;
  const isHoldout = Boolean(player?.holdout?.active);

  return (
    <div
      data-testid="restructure-modal"
      style={{
        position: "fixed", inset: 0, zIndex: 9999,
        background: "rgba(0,0,0,0.75)", display: "flex", alignItems: "center", justifyContent: "center",
      }}
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "var(--surface-elevated)", borderRadius: 14,
          padding: 24, maxWidth: 400, width: "92%",
        }}
      >
        <div style={{ fontWeight: 800, fontSize: "var(--text-lg)", marginBottom: 4 }}>
          {isHoldout ? "Restructure to Resolve Holdout" : "Restructure Contract"}
        </div>
        {isHoldout && (
          <div
            data-testid="restructure-modal-holdout-context"
            style={{
              fontSize: "var(--text-xs)", color: "#FF9F0A", fontWeight: 600,
              background: "#FF9F0A18", border: "1px solid #FF9F0A44",
              borderRadius: 6, padding: "4px 10px", marginBottom: 10,
            }}
          >
            Player is on active holdout — restructuring will resolve the dispute.
          </div>
        )}
        <p style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)", marginBottom: 16 }}>
          {player.name} · {player.pos} · OVR {player.ovr}
        </p>

        <div style={{ display: "grid", gap: 8, fontSize: "var(--text-sm)" }}>
          {[
            ["Current cap hit", `$${(preview?.currentCapHit ?? 0).toFixed(1)}M`],
            ["New cap hit", `$${(preview?.newCapHit ?? 0).toFixed(1)}M`],
            ["Saving this year", `$${(preview?.currentYearSaving ?? 0).toFixed(1)}M`],
            ["Dead cap per future year", `$${(preview?.deadCapPerFutureYear ?? 0).toFixed(1)}M`],
            ["Void year dead cap", `$${(preview?.voidYearDeadCap ?? 0).toFixed(1)}M`],
            ["Expires after season", preview?.expiresAfterSeason ?? "—"],
            ["Restructures remaining", preview?.restructuresRemaining ?? 0],
          ].map(([label, value]) => (
            <div key={label} style={{ display: "flex", justifyContent: "space-between" }}>
              <span style={{ color: "var(--text-muted)" }}>{label}</span>
              <span style={{ fontWeight: 700 }}>{value}</span>
            </div>
          ))}
        </div>

        <div style={{ display: "flex", gap: 10, marginTop: 20 }}>
          <button
            className="btn"
            style={{ flex: 1, background: "var(--surface-strong)" }}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            data-testid="restructure-confirm-button"
            className="btn btn-primary"
            style={{ flex: 2 }}
            onClick={() => onConfirm(player)}
          >
            {isHoldout ? "Restructure & Resolve Holdout" : "Confirm Restructure"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Main Component ────────────────────────────────────────────────────────────

export default function RosterManager({ league, actions }) {
  const teamId = league?.userTeamId;

  const [loading, setLoading] = useState(false);
  const [team, setTeam] = useState(null);
  const [players, setPlayers] = useState([]);
  const [posFilter, setPosFilter] = useState("ALL");
  const [sortKey, setSortKey] = useState("ovr");
  const [sortDir, setSortDir] = useState("desc");
  const [releasing, setReleasing] = useState(null); // playerId pending confirm
  const [restructureTarget, setRestructureTarget] = useState(null); // player to restructure
  const [error, setError] = useState(null);

  const fetchRoster = useCallback(async () => {
    if (teamId == null || !actions?.getRoster) return;
    setLoading(true);
    try {
      const resp = await actions.getRoster(teamId);
      if (resp?.payload) {
        setTeam(resp.payload.team);
        setPlayers(resp.payload.players ?? []);
      }
      setError(null);
    } catch (e) {
      console.error("getRoster failed:", e);
      setError(e?.message ?? "Could not load the roster. Please try again.");
    } finally {
      setLoading(false);
    }
  }, [teamId, actions]);

  useEffect(() => {
    fetchRoster();
  }, [fetchRoster]);

  // Re-fetch after a league state update (sign/release completed)
  useEffect(() => {
    fetchRoster();
  }, [league?.teams]);

  // Filter + sort
  const displayed = useMemo(() => {
    const filtered =
      posFilter === "ALL"
        ? players
        : players.filter((p) => p.pos === posFilter);
    return sortPlayers(filtered, sortKey, sortDir);
  }, [players, posFilter, sortKey, sortDir]);

  const handleSort = (key) => {
    if (sortKey === key) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else {
      setSortKey(key);
      setSortDir("desc");
    }
  };

  const handleRelease = async (player) => {
    if (releasing !== player.id) {
      setReleasing(player.id); // first click: enter confirm mode
      return;
    }
    // second click: execute
    setReleasing(null);
    try {
      await actions.releasePlayer(player.id, teamId);
      // Optimistic update only after the release actually succeeds.
      setPlayers((prev) => prev.filter((p) => p.id !== player.id));
      setError(null);
    } catch (e) {
      console.error("releasePlayer failed:", e);
      setError(e?.message ?? `Could not release ${player?.name ?? "player"}. Please try again.`);
      // Re-sync so the optimistic removal can't leave a stale roster on screen.
      fetchRoster();
    }
  };

  const handleRestructureConfirm = async (player) => {
    setRestructureTarget(null);
    try {
      await actions.restructureContract(player.id, teamId);
      setError(null);
      fetchRoster();
    } catch (e) {
      console.error("restructureContract failed:", e);
      setError(e?.message ?? `Could not restructure ${player?.name ?? "player"}'s contract.`);
    }
  };

  if (teamId == null) {
    return (
      <div
        style={{
          padding: "var(--space-8)",
          textAlign: "center",
          color: "var(--text-muted)",
        }}
      >
        No team selected.
      </div>
    );
  }

  // Baseline snapshot: canonical worker fields; "—" when unavailable.
  const { capUsed, capTotal, capRoom } = deriveTeamCapSnapshot(team);
  const currentSeason = Number(league?.season ?? league?.year ?? 0);

  return (
    <div>
      {restructureTarget && (
        <RestructureModal
          player={restructureTarget}
          team={team}
          season={currentSeason}
          phase={league?.phase}
          onConfirm={handleRestructureConfirm}
          onClose={() => setRestructureTarget(null)}
        />
      )}
      {error && (
        <div
          role="alert"
          className="card"
          style={{
            marginBottom: "var(--space-4)",
            padding: "var(--space-3) var(--space-4)",
            border: "1.5px solid var(--danger)",
            color: "var(--danger)",
          }}
        >
          {error}
        </div>
      )}
      {/* Team cap header */}
      <div
        className="card"
        style={{
          marginBottom: "var(--space-4)",
          padding: "var(--space-4) var(--space-5)",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            marginBottom: "var(--space-2)",
            gap: "var(--space-4)",
            flexWrap: "wrap",
          }}
        >
          <div>
            <span
              style={{
                fontWeight: 800,
                fontSize: "var(--text-lg)",
                color: "var(--text)",
              }}
            >
              {team?.name ?? "Roster"}
            </span>
            <span
              style={{
                marginLeft: "var(--space-3)",
                fontSize: "var(--text-sm)",
                color: "var(--text-muted)",
              }}
            >
              {players.length} players · {displayed.length} shown
            </span>
          </div>
          <div style={{ textAlign: "right" }}>
            <div
              style={{
                fontSize: "var(--text-xs)",
                color: "var(--text-muted)",
                marginBottom: 2,
              }}
            >
              CAP ROOM
            </div>
            <div
              style={{
                fontSize: "var(--text-xl)",
                fontWeight: 800,
                color:
                  capRoom == null
                    ? "var(--text-muted)"
                    : capRoom < 5
                    ? "var(--danger)"
                    : capRoom < 15
                      ? "var(--warning)"
                      : "var(--success)",
              }}
            >
              {formatMoneyM(capRoom)}
            </div>
          </div>
        </div>
        <CapBar capUsed={capUsed} capTotal={capTotal} />
      </div>

      {/* Controls */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "var(--space-3)",
          marginBottom: "var(--space-4)",
          flexWrap: "wrap",
        }}
      >
        {/* Position filter */}
        <div className="standings-tabs" style={{ flexWrap: "wrap" }}>
          {POSITIONS.map((pos) => (
            <button
              key={pos}
              className={`standings-tab${posFilter === pos ? " active" : ""}`}
              onClick={() => setPosFilter(pos)}
              style={{ minWidth: 36, padding: "4px 10px" }}
            >
              {pos}
            </button>
          ))}
        </div>
      </div>

      {/* Roster table */}
      <div className="card" style={{ padding: 0, overflow: "hidden" }}>
        {loading ? (
          <div
            style={{
              padding: "var(--space-8)",
              textAlign: "center",
              color: "var(--text-muted)",
            }}
          >
            Loading roster…
          </div>
        ) : (
          <div className="table-wrapper">
            <table className="standings-table" style={{ width: "100%" }}>
              <thead>
                <tr>
                  <th
                    style={{
                      paddingLeft: "var(--space-5)",
                      textAlign: "left",
                      width: 40,
                    }}
                  >
                    #
                  </th>
                  <th style={{ textAlign: "left" }}>POS</th>
                  <th style={{ textAlign: "left" }}>Name</th>
                  <SortHeader
                    label="OVR"
                    sortKey="ovr"
                    currentSort={sortKey}
                    currentDir={sortDir}
                    onSort={handleSort}
                  />
                  <SortHeader
                    label="Age"
                    sortKey="age"
                    currentSort={sortKey}
                    currentDir={sortDir}
                    onSort={handleSort}
                  />
                  <SortHeader
                    label="$/yr"
                    sortKey="salary"
                    currentSort={sortKey}
                    currentDir={sortDir}
                    onSort={handleSort}
                  />
                  <th
                    style={{
                      textAlign: "right",
                      paddingRight: "var(--space-5)",
                    }}
                  >
                    Yrs
                  </th>
                  <th style={{ textAlign: "center" }}>Action</th>
                </tr>
              </thead>
              <tbody>
                {displayed.length === 0 && (
                  <tr>
                    <td
                      colSpan={8}
                      style={{
                        textAlign: "center",
                        padding: "var(--space-8)",
                        color: "var(--text-muted)",
                      }}
                    >
                      No players found.
                    </td>
                  </tr>
                )}
                {displayed.map((player, idx) => {
                  const isReleasing = releasing === player.id;
                  return (
                    <tr
                      key={player.id}
                      style={
                        isReleasing
                          ? { background: "rgba(255,69,58,0.07)" }
                          : {}
                      }
                    >
                      <td
                        style={{
                          paddingLeft: "var(--space-5)",
                          color: "var(--text-subtle)",
                          fontSize: "var(--text-xs)",
                          fontWeight: 700,
                        }}
                      >
                        {idx + 1}
                      </td>
                      <td>
                        <span
                          style={{
                            display: "inline-block",
                            minWidth: 30,
                            padding: "1px 6px",
                            borderRadius: "var(--radius-pill)",
                            background: "var(--surface-strong)",
                            fontSize: "var(--text-xs)",
                            fontWeight: 700,
                            color: "var(--text-muted)",
                            textAlign: "center",
                          }}
                        >
                          {player.pos}
                        </span>
                      </td>
                      <td
                        style={{
                          fontWeight: 600,
                          color: "var(--text)",
                          fontSize: "var(--text-sm)",
                        }}
                      >
                        {player.name}
                        {player.onTradeBlock && (
                          <span
                            data-testid={`trade-block-badge-${player.id}`}
                            style={{
                              marginLeft: 5,
                              display: 'inline-block',
                              padding: '1px 6px',
                              borderRadius: 'var(--radius-pill)',
                              background: '#0A84FF22',
                              color: '#0A84FF',
                              fontWeight: 700,
                              fontSize: '0.7em',
                              textTransform: 'uppercase',
                              letterSpacing: '.05em',
                              verticalAlign: 'middle',
                            }}
                          >
                            Block
                          </span>
                        )}
                        {player.tradeRequest?.status === 'pending' && (
                          <span
                            data-testid={`trade-request-badge-${player.id}`}
                            style={{
                              marginLeft: 5,
                              display: 'inline-block',
                              padding: '1px 6px',
                              borderRadius: 'var(--radius-pill)',
                              background: '#FF9F0A22',
                              color: '#FF9F0A',
                              fontWeight: 700,
                              fontSize: '0.7em',
                              textTransform: 'uppercase',
                              letterSpacing: '.05em',
                              verticalAlign: 'middle',
                            }}
                          >
                            Wants Out
                          </span>
                        )}
                      </td>
                      <td
                        style={{
                          textAlign: "right",
                          paddingRight: "var(--space-4)",
                        }}
                      >
                        <span
                          style={{
                            display: "inline-block",
                            width: 32,
                            padding: "2px 0",
                            borderRadius: "var(--radius-pill)",
                            background: ovrColor(player.ovr) + "22",
                            color: ovrColor(player.ovr),
                            fontWeight: 800,
                            fontSize: "var(--text-xs)",
                            textAlign: "center",
                          }}
                        >
                          {player.ovr}
                        </span>
                      </td>
                      <td
                        style={{
                          textAlign: "right",
                          paddingRight: "var(--space-4)",
                          color: "var(--text-muted)",
                          fontSize: "var(--text-sm)",
                        }}
                      >
                        {player.age}
                      </td>
                      <td
                        style={{
                          textAlign: "right",
                          paddingRight: "var(--space-4)",
                          fontSize: "var(--text-sm)",
                          color: "var(--text)",
                        }}
                      >
                        {fmtSalary(player.contract?.baseAnnual)}
                      </td>
                      <td
                        style={{
                          textAlign: "right",
                          paddingRight: "var(--space-5)",
                          fontSize: "var(--text-xs)",
                          color: "var(--text-muted)",
                        }}
                      >
                        {fmtYears(player.contract)}
                      </td>
                      <td
                        style={{
                          textAlign: "center",
                          paddingRight: "var(--space-3)",
                        }}
                      >
                        <div style={{ display: "flex", gap: 4, justifyContent: "center" }}>
                          {(() => {
                            const { eligible: canRe } = getRestructureSummaryForUI(player, team, currentSeason, { phase: league?.phase });
                            if (!canRe) return null;
                            return (
                              <button
                                data-testid={`restructure-btn-${player.id}`}
                                className="btn"
                                style={{
                                  fontSize: "var(--text-xs)",
                                  padding: "2px 8px",
                                  color: "var(--accent)",
                                  borderColor: "var(--accent)",
                                }}
                                onClick={() => setRestructureTarget(player)}
                              >
                                Restructure
                              </button>
                            );
                          })()}
                          {isReleasing ? (
                            <div
                              style={{
                                display: "flex",
                                gap: "var(--space-1)",
                                justifyContent: "center",
                              }}
                            >
                              <button
                                className="btn btn-danger"
                                style={{
                                  fontSize: "var(--text-xs)",
                                  padding: "2px 10px",
                                }}
                                onClick={() => handleRelease(player)}
                              >
                                Confirm
                              </button>
                              <button
                                className="btn"
                                style={{
                                  fontSize: "var(--text-xs)",
                                  padding: "2px 8px",
                                }}
                                onClick={() => setReleasing(null)}
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              className="btn"
                              style={{
                                fontSize: "var(--text-xs)",
                                padding: "2px 10px",
                                color: "var(--danger)",
                                borderColor: "var(--danger)",
                              }}
                              onClick={() => handleRelease(player)}
                            >
                              Release
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
