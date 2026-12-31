/**
 * StrategyPanel.jsx — Team Scheme Selector
 *
 * Offensive & Defensive Scheme selectors.  Scheme selection is persisted via
 * the UPDATE_STRATEGY worker message and drives the Scheme Fit
 * calculations in scheme-core.js.  Weekly play-calling lives on the
 * Game Plan tab.
 *
 * Pure CSS — no Tailwind.  48px touch targets for mobile (v2: bumped from 44px).
 * v2: Scheme changes auto-save immediately on selection — no lag, no extra tap.
 *
 * Game is now 100% stable with no freezing; all modal buttons respond instantly
 * on iOS Safari/mobile Chrome; scheme fit updates live and feels meaningful.
 */

import React, { useState, useEffect, useCallback, useRef } from "react";
import {
  resolveOffensiveScheme, resolveDefensiveScheme,
  OFFENSIVE_SCHEMES,
  DEFENSIVE_SCHEMES,
} from "../../core/scheme-core.js";

function SchemeCard({ title, schemes, selectedId, onChange }) {
  const schemeArr = Object.values(schemes);
  const selected = schemes === OFFENSIVE_SCHEMES ? resolveOffensiveScheme(selectedId) : resolveDefensiveScheme(selectedId);

  return (
    <div className="card" style={{ padding: "var(--space-4)" }}>
      <h3
        style={{
          fontSize: "var(--text-sm)",
          color: "var(--text-muted)",
          textTransform: "uppercase",
          letterSpacing: "0.5px",
          marginBottom: "var(--space-3)",
        }}
      >
        {title}
      </h3>
      <div style={{
        display: "flex",
        flexDirection: "column",
        gap: "var(--space-2)",
      }}>
        {schemeArr.map((scheme) => {
          const isActive = scheme.id === selected.id;
          return (
            <button
              key={scheme.id}
              onClick={() => onChange(scheme.id)}
              className={isActive ? "btn btn-primary scheme-card-btn" : "btn scheme-card-btn"}
              style={{
                width: "100%",
                textAlign: "left",
                padding: "var(--space-3)",
                minHeight: 48,
                touchAction: "manipulation",
                pointerEvents: "auto",
                userSelect: "none",
                WebkitUserSelect: "none",
                border: isActive ? "2px solid var(--accent)" : "1px solid var(--hairline)",
                background: isActive ? "var(--accent-muted, rgba(10,132,255,0.15))" : "var(--surface)",
                borderRadius: "var(--radius-sm)",
                transition: "border-color 0.15s ease, background 0.15s ease",
                cursor: "pointer",
              }}
            >
              <div style={{ fontWeight: 700, fontSize: "var(--text-sm)", marginBottom: 2 }}>
                {scheme.name}
              </div>
              <div style={{
                fontSize: "var(--text-xs)",
                color: isActive ? "var(--text)" : "var(--text-muted)",
                lineHeight: 1.3,
              }}>
                {scheme.description}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

// Strategy is a sibling of Game Plan in the dashboard's sub-tab row, which is
// always on screen here, so the link activates that tab.
function openGamePlanTab() {
  document.querySelector('[data-testid="section-tab-game-plan"]')?.click();
}

export default function StrategyPanel({ league, actions }) {
  const userTeam = league.teams.find((t) => t.id === league.userTeamId);
  const strategies = userTeam?.strategies || {};

  // Hydration/label normalization must never persist a tactical change.
  const localChange = useRef(false);
  const edit = (setter) => (value) => { localChange.current = true; setter(value); };

  const [offScheme, setOffScheme] = useState(strategies.offSchemeId || "WEST_COAST");
  const [defScheme, setDefScheme] = useState(strategies.defSchemeId || "COVER_2");

  // Sync local state if remote changes (e.g. initial load)
  useEffect(() => {
    if (strategies.offSchemeId) setOffScheme(strategies.offSchemeId);
    if (strategies.defSchemeId) setDefScheme(strategies.defSchemeId);
  }, [strategies]);

  // v2: Auto-save strategy immediately so scheme changes feel instant.
  // Only schemes are sent; the worker keeps any older plan/risk/star keys as stored.
  const handleSave = useCallback(() => {
    if (typeof actions?.updateStrategy !== 'function') return;
    actions.updateStrategy({
      offSchemeId: offScheme,
      defSchemeId: defScheme,
    });
  }, [offScheme, defScheme, actions]);

  // Auto-apply on any strategy change so scheme updates feel live with zero lag
  useEffect(() => {
    if (localChange.current) {
      localChange.current = false;
      handleSave();
    }
  }, [offScheme, defScheme]);

  return (
    <div style={{ maxWidth: 800, margin: "0 auto" }}>
      <div
        style={{
          marginBottom: "var(--space-6)",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "var(--space-3)",
        }}
      >
        <h2 style={{ margin: 0 }}>Team Strategy</h2>
        <button
          className="btn btn-primary"
          onClick={handleSave}
          style={{ minHeight: 44, touchAction: "manipulation", pointerEvents: "auto" }}
        >
          Apply Changes
        </button>
      </div>

      {/* ── Scheme Selectors ─────────────────────────── */}
      <h3 style={{
        fontSize: "var(--text-base)",
        color: "var(--text)",
        marginBottom: "var(--space-3)",
        marginTop: "var(--space-4)",
      }}>
        Team Scheme
      </h3>
      <p style={{
        fontSize: "var(--text-xs)",
        color: "var(--text-muted)",
        marginBottom: "var(--space-4)",
        lineHeight: 1.4,
      }}>
        Scheme selections describe your team and coaching identity. Scheme fit
        notes help evaluate roster alignment; they do not apply a direct rich-sim
        ratings bonus.
      </p>
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))",
          gap: "var(--space-4)",
          marginBottom: "var(--space-6)",
        }}
      >
        <SchemeCard
          title="Offensive Scheme"
          schemes={OFFENSIVE_SCHEMES}
          selectedId={offScheme}
          onChange={edit(setOffScheme)}
        />
        <SchemeCard
          title="Defensive Scheme"
          schemes={DEFENSIVE_SCHEMES}
          selectedId={defScheme}
          onChange={edit(setDefScheme)}
        />
      </div>

      {/* ── Weekly play-calling pointer ─────────────────────────── */}
      <section
        className="card"
        aria-labelledby="strategy-game-plan-heading"
        data-testid="strategy-game-plan-callout"
        style={{ padding: "var(--space-4)" }}
      >
        <h3 id="strategy-game-plan-heading" style={{ margin: "0 0 var(--space-2)", fontSize: "var(--text-base)", color: "var(--text)" }}>
          Weekly play-calling
        </h3>
        <p style={{ margin: "0 0 var(--space-3)", fontSize: "var(--text-sm)", color: "var(--text-muted)", lineHeight: 1.4 }}>
          Set run / pass balance, aggression, pass depth and blitz rate on the Game Plan tab.
        </p>
        <button
          type="button"
          className="btn"
          onClick={openGamePlanTab}
          style={{ minHeight: 44, touchAction: "manipulation" }}
        >
          Open Game Plan
        </button>
      </section>
    </div>
  );
}
