import React, { useEffect, useMemo, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { formatMoneyM, safeRound, toFiniteNumber } from "../utils/numberFormatting.js";
import { buildRouteRequestKey } from "../utils/requestLoopGuard.js";
import useStableRouteRequest from "../hooks/useStableRouteRequest.js";
import useExtensionQuote from "../hooks/useExtensionQuote.js";
import { getAgentBadgeMeta, hydratePlayerAgent } from "../../core/contracts/agentNegotiationEngine.js";
import { deriveNegotiationContext, NEGOTIATION_STANCES } from "../selectors/deriveNegotiationContext.js";
import { evaluateReSignPriority, inferTeamDirection } from "../../core/contract-market.js";
import NegotiationContextPanel from "./contracts/NegotiationContextPanel.jsx";

const STANCE_TEXT_TONE = {
  [NEGOTIATION_STANCES.EAGER]: 'var(--success)',
  [NEGOTIATION_STANCES.RELUCTANT]: 'var(--warning)',
  [NEGOTIATION_STANCES.NEUTRAL]: 'var(--text)',
  [NEGOTIATION_STANCES.UNAVAILABLE]: 'var(--text-muted)',
};

const AGENT_TONE_CLASSES = {
  shark:       'bg-red-100 text-red-800 dark:bg-red-950/40 dark:text-red-400',
  loyalist:    'bg-green-100 text-green-800 dark:bg-green-950/40 dark:text-green-400',
  ring_chaser: 'bg-amber-100 text-amber-800 dark:bg-amber-950/40 dark:text-amber-400',
};

const annualCapHit = (contract) => toFiniteNumber(contract?.baseAnnual, 0)
  + toFiniteNumber(contract?.signingBonus, 0) / Math.max(1, toFiniteNumber(contract?.yearsTotal ?? contract?.years, 1));

/**
 * Why the worker would refuse `offer`, or null. The quote says whether any deal
 * can be committed; the offer on screen can still cost more than the quoted
 * terms, so its extra cap hit is checked against the quote's cap room.
 */
function describeOfferBlock(quote, offer) {
  if (!quote) return null;
  if (!quote.canCommit) return quote.blockReason ?? 'The player will not extend right now.';
  if (quote.capHitDelta == null || quote.capRoom == null || !quote.terms || !offer) return null;
  const added = quote.capHitDelta + annualCapHit(offer) - annualCapHit(quote.terms);
  const short = added - quote.capRoom;
  const label = quote.capYear ? `Current-season (${quote.capYear}) cap room` : 'Cap room';
  return short > 1e-6 ? `${label} short by $${short.toFixed(1)}M (extension adds $${added.toFixed(1)}M, room is $${quote.capRoom.toFixed(1)}M)` : null;
}

export default function ExtensionNegotiationModal({
  player,
  actions,
  teamId,
  team = null,
  league = null,
  currentSeason = null,
  cacheScopeKey = "global",
  onClose,
  onComplete,
  statusNode = null,
}) {
  const [ask, setAsk] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [offer, setOffer] = useState(null);
  const [response, setResponse] = useState(null);
  const [submitCount, setSubmitCount] = useState(0);
  // Asked again after each submission: a refusal can freeze negotiations.
  const { quote, loading: quoteLoading } = useExtensionQuote({ actions, playerId: player?.id, teamId, refreshKey: submitCount });
  // The cache lasts all week, so the key also carries what reprices an ask: a
  // new table ask, rating or phase fetches again instead of showing the old one.
  const tableAsk = player?.extensionAsk;
  const askVersion = [league?.phase, player?.ovr, tableAsk?.years, tableAsk?.baseAnnual, tableAsk?.signingBonus].map((part) => part ?? "").join("|");
  const requestKey = useMemo(
    () => (buildRouteRequestKey("extension-ask", player?.id) ? `${buildRouteRequestKey("extension-ask", player.id)}|${askVersion}` : null),
    [player?.id, askVersion],
  );
  const fetchExtensionAsk = React.useCallback(async () => {
    const resp = await actions?.getExtensionAsk?.(player?.id);
    return resp?.payload?.ask ?? null;
  }, [actions, player?.id]);
  const { data: askData, loading } = useStableRouteRequest({
    requestKey,
    cacheScopeKey,
    enabled: player?.id != null,
    fetcher: fetchExtensionAsk,
    warnLabel: "ExtensionNegotiationModal",
    clearDataOnLoad: true,
  });

  useEffect(() => {
    setAsk(askData ?? null);
    setOffer(askData ?? null);
  }, [askData]);

  const agentHydrated = useMemo(() => hydratePlayerAgent(player), [player]);
  const agentBadge    = useMemo(() => getAgentBadgeMeta(agentHydrated), [agentHydrated]);
  const isFrozen      = useMemo(
    () => currentSeason != null &&
          agentHydrated?.negotiationState?.negotiationsFrozenUntilSeason === currentSeason,
    [agentHydrated, currentSeason],
  );

  // Display-only negotiation stance (no economics; derived at render time).
  const resolvedTeam = useMemo(
    () => team ?? league?.teams?.find((t) => t.id === teamId) ?? null,
    [team, league, teamId],
  );
  const resolvedLeague = useMemo(
    () => league ?? (currentSeason != null ? { seasonId: currentSeason } : null),
    [league, currentSeason],
  );
  const negotiationStance = useMemo(
    () => deriveNegotiationContext({ player, team: resolvedTeam, league: resolvedLeague }),
    [player, resolvedTeam, resolvedLeague],
  );

  // Display-only scouting intel (existing contract-market intelligence; no
  // economics computed here). Uses the worker-provided ask as the demand so
  // the recommendation matches the numbers on screen. Decision timing inputs
  // (offerCount, phase, waitCycles) are not available at this surface — the
  // Decision row is a V2 follow-up.
  const priorityContext = useMemo(() => {
    if (!player || ask == null) return null;
    try {
      return evaluateReSignPriority(player, {
        teamDirection: inferTeamDirection(resolvedTeam ?? {}, toFiniteNumber(resolvedLeague?.week, 1)),
        marketHeat: toFiniteNumber(ask?.marketHeat, 1),
        demand: ask,
      });
    } catch {
      return null;
    }
  }, [player, ask, resolvedTeam, resolvedLeague]);

  const askYears = toFiniteNumber(ask?.years, null);
  const askBaseAnnual = toFiniteNumber(ask?.baseAnnual, null);
  const askSigningBonus = toFiniteNumber(ask?.signingBonus, null);
  const isAskValid = useMemo(
    () =>
      askYears != null &&
      askBaseAnnual != null &&
      askSigningBonus != null &&
      askYears > 0 &&
      askBaseAnnual >= 0 &&
      askSigningBonus >= 0,
    [askYears, askBaseAnnual, askSigningBonus],
  );

  const isAccepted = response?.status === 'accepted';
  const blockReason = isAccepted ? null : describeOfferBlock(quote, offer);
  const canSubmit = isAskValid && !!offer && !submitting && !quoteLoading && !isFrozen && !isAccepted && !blockReason;

  const handleAccept = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setResponse(null);
    try {
      const resp = await actions.extendContract(player.id, teamId, offer);
      const payload = resp?.payload || {};
      setResponse(payload);
      if (payload.status === 'accepted') await onComplete?.(payload, offer);
      if (payload.status === 'counter' && payload.counter) setOffer(payload.counter);
    } finally {
      setSubmitting(false);
      setSubmitCount((count) => count + 1);
    }
  };

  return (
    <div
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0,0,0,0.62)",
        display: "flex",
        alignItems: "flex-end",
        justifyContent: "center",
        zIndex: 10000,
        backdropFilter: "blur(4px)",
      }}
    >
      <Card
        className="card-premium"
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "min(480px, 100vw)",
          borderBottomLeftRadius: 0,
          borderBottomRightRadius: 0,
          maxHeight: "90vh",
          overflowY: "auto",
          padding: "var(--space-5)",
          boxShadow: "var(--shadow-xl)",
          background: "var(--surface-elevated)",
          border: "1px solid var(--hairline-strong)",
        }}
      >
        <CardContent>
          <div
            style={{
              width: 40,
              height: 4,
              borderRadius: 999,
              background: "var(--hairline-strong)",
              margin: "0 auto var(--space-4)",
            }}
          />
          <h3 style={{ marginTop: 0, marginBottom: "var(--space-2)" }}>
            Extend {player.name}
          </h3>
          <span
            className={`text-xs font-semibold px-2 py-0.5 rounded ${AGENT_TONE_CLASSES[agentBadge.tone] ?? ''}`}
            style={{ display: 'inline-block', marginBottom: 'var(--space-2)' }}
          >
            {agentBadge.label}
          </span>

          {/* Negotiation Stance — display only; does not affect terms or acceptance. */}
          <div
            data-testid="negotiation-stance-section"
            data-stance={negotiationStance.stance}
            style={{
              border: '1px solid var(--hairline)',
              borderRadius: 'var(--radius-md)',
              padding: 'var(--space-3)',
              margin: 'var(--space-2) 0 var(--space-3)',
              background: 'var(--surface)',
              display: 'grid',
              gap: 4,
            }}
          >
            <div style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: '.08em', color: 'var(--text-subtle)', fontWeight: 700 }}>
              Negotiation Stance
            </div>
            {negotiationStance.stance === NEGOTIATION_STANCES.UNAVAILABLE ? (
              <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
                Player is not available to re-sign.
              </div>
            ) : (
              <>
                <div style={{ fontSize: 'var(--text-sm)', fontWeight: 700, color: STANCE_TEXT_TONE[negotiationStance.stance] ?? 'var(--text)' }}>
                  {negotiationStance.stanceLabel}
                </div>
                {negotiationStance.reasonLabels.slice(0, 2).map((label) => (
                  <div key={label} style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                    {label}
                  </div>
                ))}
              </>
            )}
          </div>

          {/* Scouting Intel — display-only contract-market intelligence. */}
          <NegotiationContextPanel priorityContext={priorityContext} />

          {isFrozen && (
            <div
              style={{
                border: '1px solid rgba(239,68,68,0.5)',
                background: 'rgba(239,68,68,0.10)',
                borderRadius: 'var(--radius-md)',
                padding: 'var(--space-3) var(--space-4)',
                marginBottom: 'var(--space-3)',
                fontSize: 'var(--text-sm)',
                color: 'var(--text)',
                fontWeight: 600,
              }}
            >
              🚨 Negotiations Frozen: This agent has locked down talks after an insulting opening offer.
            </div>
          )}
          {statusNode}

          {loading ? (
            <div
              style={{
                padding: "var(--space-4)",
                textAlign: "center",
                color: "var(--text-muted)",
              }}
            >
              Negotiating…
            </div>
          ) : isAskValid ? (
            <div>
              <p style={{ color: "var(--text-muted)", fontSize: "var(--text-sm)", marginBottom: 8 }}>
                Agent demand
              </p>
              <div
                style={{
                  fontSize: "1.4em",
                  fontWeight: 800,
                  margin: "var(--space-3) 0",
                  color: "var(--accent)",
                  textAlign: "center",
                  background: "var(--surface-strong)",
                  padding: "var(--space-4)",
                  borderRadius: "var(--radius-md)",
                }}
              >
                {safeRound(toFiniteNumber(offer?.yearsTotal ?? offer?.years, askYears), 0)} Years
                <br />
                <span style={{ fontSize: "0.62em", color: "var(--text)" }}>
                  Base/yr: {formatMoneyM(toFiniteNumber(offer?.baseAnnual, askBaseAnnual))}
                </span>
                <br />
                <span data-testid="extension-cap-hit" style={{ fontSize: "0.62em", color: "var(--text)" }}>
                  Cap hit/yr: {formatMoneyM(annualCapHit(offer ?? ask))}
                </span>
              </div>
              <div
                style={{
                  fontSize: "var(--text-sm)",
                  color: "var(--text-subtle)",
                  textAlign: "center",
                  marginBottom: "var(--space-5)",
                }}
              >
                Includes {formatMoneyM(toFiniteNumber(offer?.signingBonus, askSigningBonus))} signing bonus
                {quote?.capYear && quote.capRoom != null ? (
                  <div data-testid="extension-cap-year">
                    Checked against current-season ({quote.capYear}) cap room: {formatMoneyM(quote.capRoom)}
                  </div>
                ) : null}
              </div>
              {response?.rejectionCode === 'NEGOTIATIONS_FROZEN' && (
                <div
                  style={{
                    marginBottom: 10,
                    fontSize: 12,
                    fontWeight: 600,
                    border: '1px solid rgba(239,68,68,0.5)',
                    background: 'rgba(239,68,68,0.10)',
                    borderRadius: 'var(--radius-md)',
                    padding: 'var(--space-2) var(--space-3)',
                  }}
                >
                  🚨 Negotiations Frozen: This agent has locked down talks after an insulting opening offer.
                </div>
              )}
              {response?.reason && response?.rejectionCode !== 'NEGOTIATIONS_FROZEN' && (
                <div style={{ marginBottom: 10, fontSize: 12, color: response.status === 'accepted' ? 'var(--success)' : 'var(--warning)' }}>
                  {response.agentFeedback ?? response.reason}
                  {Array.isArray(response.reasons) && response.reasons.length > 0 ? ` · ${response.reasons.join(', ')}` : ''}
                </div>
              )}
              {blockReason && (
                <div role="alert" style={{ marginBottom: 10, fontSize: 12, fontWeight: 700, color: 'var(--danger)' }}>
                  Cannot extend: {blockReason}
                </div>
              )}
              <div style={{ display: "flex", gap: "var(--space-3)" }}>

                <Button className="btn" onClick={onClose} style={{ flex: 1 }}>
                  Close offer
                </Button>
                <Button
                  className="btn btn-primary"
                  disabled={!canSubmit}
                  onClick={handleAccept}
                  style={{
                    flex: 1,
                    background: "var(--success)",
                    borderColor: "var(--success)",
                    color: "#fff",
                  }}
                >
                  {submitting ? "Negotiating..." : "Submit Offer"}
                </Button>
              </div>
            </div>
          ) : (
            <div style={{ display: "grid", gap: "var(--space-4)" }}>
              <div
                style={{
                  border: "1px solid rgba(255,159,10,0.45)",
                  background: "rgba(255,159,10,0.10)",
                  borderRadius: "var(--radius-md)",
                  padding: "var(--space-3) var(--space-4)",
                }}
              >
                <p style={{ margin: 0, fontWeight: 700 }}>Negotiation unavailable</p>
                <p style={{ margin: "6px 0 0", color: "var(--text-muted)", fontSize: "var(--text-sm)" }}>
                  Contract terms could not be loaded right now.
                </p>
              </div>
              <Button className="btn" onClick={onClose}>
                Close
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
