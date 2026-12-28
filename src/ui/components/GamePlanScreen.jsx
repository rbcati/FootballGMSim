import React, { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { OFFENSIVE_SCHEMES, DEFENSIVE_SCHEMES } from "../../core/scheme-core.js";
import { buildTeamIntelligence } from "../utils/teamIntelligence.js";
import { deriveTeamCoachingIdentity } from "../utils/coachingIdentity.js";
import { markWeeklyPrepStep, getWeeklyPrepProgress, getStoredGamePlan, saveStoredGamePlan } from '../utils/weeklyPrep.js';
import { getLeagueIdentity } from '../utils/leagueIdentity.js';
import { HQIcon, TeamIdentityBadge } from './HQVisuals.jsx';
import { buildGamePlanScreenModel } from '../utils/gamePlanScreenModel.js';
import { resolveGamePlanForLeague } from '../utils/gamePlanHydration.js';
import { CONSERVATIVE_AGGRESSION_MAX, QUICK_PASS_DEPTH_MAX } from '../../core/sim/gamePlanMultipliers.ts';

const SCHEME_ACCENT = {
  WEST_COAST: "#C9A54B", VERTICAL: "#BF5AF2", SMASHMOUTH: "#FF9F0A", AIR_RAID: "#BF5AF2",
  COVER_2: "#8B9BB0", COVER2: "#8B9BB0", BLITZ_34: "#C07A66", BLITZ34: "#C07A66", MAN_COVERAGE: "#FFD60A", MAN: "#FFD60A",
};

function schemeAccent(id = "") {
  return SCHEME_ACCENT[id] || SCHEME_ACCENT[id.replace(/-/g, "_")] || "var(--accent)";
}

// These bright accents are only readable as text on dark surfaces. Light mode sets
// --accent-text-readable (mobile-shell-density.css); dark mode keeps the accent.
const readableAccent = (accent) => `var(--accent-text-readable, ${accent})`;

function SectionTitle({ label, icon = null, color = "var(--text-muted)" }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
      {icon ? <span aria-hidden>{icon}</span> : null}
      <h3 style={{ margin: 0, fontSize: "0.72rem", fontWeight: 800, color, textTransform: "uppercase", letterSpacing: "1.2px" }}>{label}</h3>
    </div>
  );
}

function SchemeSelector({ title, icon, schemes, selected, onChange }) {
  const arr = Object.values(schemes);
  return (
    <div style={{ background: "var(--surface)", border: "1.5px solid var(--hairline)", borderRadius: "var(--radius-lg)", padding: "16px", marginBottom: 14 }}>
      <SectionTitle label={title} icon={icon} />
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {arr.map((scheme) => {
          const isActive = scheme.id === selected;
          const accent = schemeAccent(scheme.id);
          return (
            <button key={scheme.id} onClick={() => onChange(scheme.id)} style={{ width: "100%", textAlign: "left", padding: "12px 14px", borderRadius: "var(--radius-md)", border: `1.5px solid ${isActive ? accent : "var(--hairline)"}`,
              background: isActive ? `${accent}16` : "transparent", cursor: "pointer", position: "relative", overflow: "hidden" }}>
              {isActive && <div style={{ position: "absolute", top: 0, left: 0, bottom: 0, width: 3, background: accent, borderRadius: "var(--radius-md) 0 0 var(--radius-md)" }} />}
              <div style={{ paddingLeft: isActive ? 8 : 0 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 3 }}>
                  <span style={{ fontSize: "0.82rem", fontWeight: 800, color: isActive ? readableAccent(accent) : "var(--text)" }}>{scheme.name}</span>
                </div>
                <div style={{ fontSize: "0.72rem", color: isActive ? "var(--text-muted)" : "var(--text-subtle)", lineHeight: 1.35 }}>{scheme.description}</div>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function PlanSlider({ label, leftLabel, rightLabel, value, onChange, color = "var(--accent)", hint = null }) {
  return (
    <div style={{ marginBottom: 16 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 6 }}>
        <span style={{ fontSize: "0.75rem", fontWeight: 700, color: "var(--text)" }}>{label}</span>
        <span style={{ fontSize: "0.68rem", fontWeight: 800, color: readableAccent(color) }}>{value}%</span>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ fontSize: "0.62rem", color: "var(--text-subtle)", width: 48, flexShrink: 0, textAlign: "right" }}>{leftLabel}</span>
        <input type="range" min={0} max={100} value={value} onChange={e => onChange(Number(e.target.value))} style={{ flex: 1, accentColor: color, height: 4, cursor: "pointer", WebkitAppearance: "none", appearance: "none" }} />
        <span style={{ fontSize: "0.62rem", color: "var(--text-subtle)", width: 48, flexShrink: 0 }}>{rightLabel}</span>
      </div>
      {hint ? <p style={{ margin: "6px 0 0", fontSize: "0.68rem", lineHeight: 1.4, color: "var(--text-muted)" }}>{hint}</p> : null}
    </div>
  );
}

export default function GamePlanScreen({ league, actions, onNavigate }) {
  const userTeam = league?.teams?.find((t) => t.id === league.userTeamId);
  const strategies = userTeam?.strategies || {};
  const teamIntel = buildTeamIntelligence(userTeam, { week: league?.week ?? 1 });
  const coachingIdentity = deriveTeamCoachingIdentity(userTeam, { intel: teamIntel, direction: teamIntel?.direction });
  const leagueId = getLeagueIdentity(league);
  const prepProgress = useMemo(() => getWeeklyPrepProgress(league), [leagueId, league?.seasonId, league?.week, league?.userTeamId]);
  const model = useMemo(() => buildGamePlanScreenModel({ league, prepProgress }), [league, prepProgress]);

  const [offScheme, setOffScheme] = useState(strategies.offSchemeId || "WEST_COAST");
  const [defScheme, setDefScheme] = useState(strategies.defSchemeId || "COVER_2");

  const initialPlan = resolveGamePlanForLeague({
    scopedPlan: getStoredGamePlan(league),
    persistedPlan: strategies.gamePlan,
    modelSummary: model?.strategySummary,
  });
  const [runPassBalance, setRunPassBalance] = useState(initialPlan.runPassBalance);
  const [aggressionLevel, setAggressionLevel] = useState(initialPlan.aggressionLevel);
  const [deepShortBalance, setDeepShortBalance] = useState(initialPlan.deepShortBalance);
  const [blitzFrequency, setBlitzFrequency] = useState(initialPlan.blitzFrequency);

  const [saveMessage, setSaveMessage] = useState('');
  const toastTimer = useRef(null);

  useEffect(() => {
    markWeeklyPrepStep(league, 'planReviewed', true);
  }, [leagueId, league?.seasonId, league?.week, league?.userTeamId]);

  useEffect(() => {
    const next = resolveGamePlanForLeague({
      scopedPlan: getStoredGamePlan(league),
      persistedPlan: strategies.gamePlan,
      modelSummary: model?.strategySummary,
    });
    setRunPassBalance(next.runPassBalance);
    setAggressionLevel(next.aggressionLevel);
    setDeepShortBalance(next.deepShortBalance);
    setBlitzFrequency(next.blitzFrequency);
  }, [leagueId]);

  useEffect(() => {
    if (strategies.offSchemeId) setOffScheme(strategies.offSchemeId);
    if (strategies.defSchemeId) setDefScheme(strategies.defSchemeId);
  }, [strategies.offSchemeId, strategies.defSchemeId]);

  const handleSave = useCallback(() => {
    // Spread first so unused keys from older saves survive untouched.
    const plan = { ...(strategies.gamePlan ?? {}), ...getStoredGamePlan(league), runPassBalance, aggressionLevel, deepShortBalance, blitzFrequency };
    saveStoredGamePlan(league, plan);
    markWeeklyPrepStep(league, 'planReviewed', true);

    // Never claim a save the worker did not receive.
    if (typeof actions?.updateStrategy !== 'function') return;
    actions.updateStrategy({
      offSchemeId: offScheme,
      defSchemeId: defScheme,
      offPlanId: strategies.offPlanId || "BALANCED",
      defPlanId: strategies.defPlanId || "BALANCED",
      riskId: strategies.riskId || "BALANCED",
      gamePlan: plan,
    });

    clearTimeout(toastTimer.current);
    setSaveMessage(`Plan saved for Week ${league?.week ?? model.week}.`);
    toastTimer.current = setTimeout(() => setSaveMessage(''), 2600);
  }, [offScheme, defScheme, runPassBalance, aggressionLevel, deepShortBalance, blitzFrequency, strategies, actions, league, model.week]);

  return (
    <div className="app-game-plan-screen" style={{ maxWidth: 680, margin: "0 auto", paddingBottom: 110 }}>
      <section className="app-game-plan-hero card" aria-label="Game plan hero">
        <div className="app-game-plan-hero__meta">Week {model.week}{model.hideOpponent ? '' : ` • ${model.homeAway}`}</div>
        <div className="app-game-plan-hero__row">
          <div className="app-game-plan-team-pill">
            <TeamIdentityBadge team={model.userTeam} size={56} emphasize />
            <div><strong>{model.userTeam?.abbr ?? 'YOU'}</strong><span>{model.userRecord}</span></div>
          </div>
          <h1>{model.hasOpponent ? `${model.isHome ? 'vs' : '@'} ${model.opponent?.abbr ?? 'TBD'}` : 'Game Plan'}</h1>
          {model.hideOpponent ? null : (
            <div className="app-game-plan-team-pill app-game-plan-team-pill--opp">
              <TeamIdentityBadge team={model.opponent} size={56} />
              <div><strong>{model.opponent?.abbr ?? 'TBD'}</strong><span>{model.opponentRecord}</span></div>
            </div>
          )}
        </div>
        <p>{model.matchupHeadline}</p>
      </section>

      <section className="card app-game-plan-card" aria-label="Tactical brief">
        <SectionTitle label="Tactical Brief" icon={<HQIcon name="clipboard" size={14} />} />
        <p className="app-game-plan-impact-summary">{model.impactSummary}</p>
        <div className="app-game-plan-brief-grid">
          {model.tacticalBrief.map((item) => (
            <article key={item.id} className="app-game-plan-brief-item">
              <strong>{item.title}</strong>
              <p>{item.explanation}</p>
            </article>
          ))}
        </div>
      </section>

      <section className="card app-game-plan-card" aria-label="Current plan summary">
        <SectionTitle label="Current Plan" icon={<HQIcon name="gamePlan" size={14} />} />
        <div className="app-hero-summary-grid">
          <div><span>Offensive Scheme</span><strong>{OFFENSIVE_SCHEMES[offScheme]?.name ?? offScheme}</strong></div>
          <div><span>Defensive Scheme</span><strong>{DEFENSIVE_SCHEMES[defScheme]?.name ?? defScheme}</strong></div>
          <div><span>Run / Pass</span><strong>{runPassBalance}% pass lean</strong></div>
          <div><span>Aggression</span><strong>{aggressionLevel}% · {aggressionLevel <= CONSERVATIVE_AGGRESSION_MAX ? 'Conservative' : 'Neutral'}</strong></div>
          <div><span>Pass Depth</span><strong>{deepShortBalance}% · {deepShortBalance <= QUICK_PASS_DEPTH_MAX ? 'Quick' : 'Neutral'}</strong></div>
          <div><span>Blitz Rate</span><strong>{blitzFrequency}%</strong></div>
        </div>
      </section>

      {coachingIdentity && (
        <div style={{ marginBottom: 12, border: "1px solid var(--hairline)", borderRadius: 10, background: "var(--surface)", padding: 10 }}>
          <div style={{ fontSize: "0.68rem", fontWeight: 800, color: "var(--text-subtle)", textTransform: "uppercase", letterSpacing: "0.8px" }}>Coaching & Scheme Identity</div>
          <div style={{ fontSize: "0.82rem", color: "var(--text)", marginTop: 4 }}>{coachingIdentity.philosophy.offSchemeName} / {coachingIdentity.philosophy.defSchemeName} · {coachingIdentity.seat.label}</div>
          <div style={{ fontSize: "0.74rem", color: "var(--text-muted)", marginTop: 3 }}>{coachingIdentity.rosterFitNotes?.[0] ?? "Current scheme fit is tied to roster composition and staff philosophy."}</div>
        </div>
      )}

      <SchemeSelector title="Offensive Scheme" icon={<HQIcon name="target" size={14} />} schemes={OFFENSIVE_SCHEMES} selected={offScheme} onChange={setOffScheme} />
      <SchemeSelector title="Defensive Scheme" icon={<HQIcon name="shield" size={14} />} schemes={DEFENSIVE_SCHEMES} selected={defScheme} onChange={setDefScheme} />

      <div style={{ background: "var(--surface)", border: "1.5px solid var(--hairline)", borderRadius: "var(--radius-lg)", padding: "16px 18px", marginBottom: 14 }}>
        <SectionTitle label="Play-Calling" icon={<HQIcon name="clipboard" size={14} />} />
        <PlanSlider label="Run / Pass Balance" leftLabel="Run Heavy" rightLabel="Pass Heavy" value={runPassBalance} onChange={setRunPassBalance} color="#FF9F0A" />
        <PlanSlider label="Aggression" leftLabel="Conservative" rightLabel="Neutral" value={aggressionLevel} onChange={setAggressionLevel} color="#FF453A"
          hint={`Only ${CONSERVATIVE_AGGRESSION_MAX}% or lower has an effect, and only when scouting flags an explosive opponent offense and Run / Pass is 55% or lower. Higher settings are neutral.`} />
        <PlanSlider label="Pass Depth" leftLabel="Short / Quick" rightLabel="Neutral" value={deepShortBalance} onChange={setDeepShortBalance} color="#BF5AF2"
          hint={`Only ${QUICK_PASS_DEPTH_MAX}% or lower has an effect, and only when scouting flags an elite opponent pass rush. Higher settings are neutral.`} />
        <PlanSlider label="Defensive Blitz Rate" leftLabel="Coverage" rightLabel="Blitz Heavy" value={blitzFrequency} onChange={setBlitzFrequency} color="#0A84FF" />
      </div>

      <div className="app-game-plan-sticky-save">
        <button onClick={handleSave} className="app-game-plan-save-btn">Save Game Plan</button>
        {onNavigate ? <button type="button" className="btn btn-secondary" onClick={() => onNavigate('HQ')}>Back to HQ</button> : null}
      </div>

      {saveMessage ? <p className="app-inline-toast" role="status" aria-live="polite">{saveMessage}</p> : null}
    </div>
  );
}
