import { sameEntityId } from '../../core/referenceIntegrity.js';
import { isKeyExpiringPlayer } from '../utils/offseasonActionCenter.js';
import { buildLeagueCacheScopeKey } from "../utils/requestLoopGuard.js";
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import ExtensionNegotiationModal from './ExtensionNegotiationModal.jsx';
import useExtensionQuote from '../hooks/useExtensionQuote.js';
import FaceAvatar from './FaceAvatar.jsx';
import { TeamWorkspaceHeader, TeamCapSummaryStrip, ContractStatusChip } from './TeamWorkspacePrimitives.jsx';
import {
  buildRetentionBoard,
  summarizeRetentionRecommendation,
} from '../../core/retention/reSigning.js';
import { summarizeNegotiationStance } from '../../core/contracts/negotiation.js';
import { derivePlayerContractFinancials, playerCurrentCapHit } from '../utils/contractFormatting.js';
import { deriveTeamCapSnapshot } from '../utils/numberFormatting.js';
import { capYear } from '../utils/displayLabels.js';
import { deriveExpiringContracts, teamRosterPlayers } from '../utils/contractExpiryView.js';
import { evaluateResignRecommendation } from '../utils/contractInsights.js';
import { buildContractOfferInsight, toneToContractInsightColor } from '../utils/contractOfferInsights.js';
import { logCompletedContractAction, persistFranchiseChronicle } from '../utils/franchiseChronicle.js';
import { getPlayerRookieLockout } from '../utils/rookieLockoutView.js';

const PREMIUM_POSITIONS = new Set(['QB', 'LT', 'EDGE', 'CB']);
const SORT_PRESETS = [
  { id: 'priority', label: 'Highest priority' },
  { id: 'young_core', label: 'Youngest core piece' },
  { id: 'cheap_keep', label: 'Cheapest to keep' },
  { id: 'expensive', label: 'Most expensive' },
  { id: 'replaceability', label: 'Hardest to replace' },
  { id: 'premium_pos', label: 'Premium position first' },
];

function money(v) {
  // Missing values render "—", never "$0.0M" (Number(null) === 0).
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return `$${n.toFixed(1)}M`;
}

function toNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function toneForRecommendation(key) {
  if (['cornerstone_priority', 'strong_keep', 'extension_candidate'].includes(key)) return 'ok';
  if (['keep_if_price_is_right', 'franchise_tag_candidate'].includes(key)) return 'warning';
  return 'danger';
}

function prettify(v = '') {
  return String(v).replace(/_/g, ' ');
}

function groupRows(board = []) {
  return {
    'Expiring now': board.filter((r) => r.priority.expiring),
    'High cap hits': board
      .filter((r) => Number(derivePlayerContractFinancials(r.player).annualSalary ?? 0) >= 18)
      .sort((a, b) => Number(derivePlayerContractFinancials(b.player).annualSalary ?? 0) - Number(derivePlayerContractFinancials(a.player).annualSalary ?? 0)),
    'Extension candidates': board.filter((r) => ['extension_candidate', 'strong_keep', 'cornerstone_priority'].includes(r.section) || ['cornerstone_priority', 'strong_keep'].includes(r.priority.recommendation)),
    'Move on / restructure': board.filter((r) => ['let_walk_candidate', 'depth_low_urgency'].includes(r.section) || ['let_walk', 'move_on'].includes(r.priority.recommendation)),
  };
}

/**
 * The worker's ask for an expiring player (`extensionAsk`): the same terms the
 * extension modal shows and the offer check uses. The numbers below it are a
 * stand-in, labelled as an estimate, for a snapshot that carries no ask.
 */
function resolveDemand(player) {
  const baseAnnual = toNumber(
    player?.extensionAsk?.baseAnnual,
    Math.max(
      toNumber(player?.contract?.baseAnnual, 2) * 1.15,
      (toNumber(player?.ovr, 68) - 58) * 0.38 + (PREMIUM_POSITIONS.has(String(player?.pos ?? '').toUpperCase()) ? 3 : 0),
    ),
  );
  const yearsTotal = toNumber(player?.extensionAsk?.yearsTotal ?? player?.extensionAsk?.years, player?.age <= 27 ? 4 : 3);
  const signingBonus = toNumber(player?.extensionAsk?.signingBonus, Math.max(1, baseAnnual * 0.35));
  return {
    baseAnnual: Math.max(1, Math.round(baseAnnual * 10) / 10),
    yearsTotal: Math.max(1, Math.round(yearsTotal)),
    signingBonus: Math.round(signingBonus * 10) / 10,
    guaranteedPct: Math.min(0.95, Math.max(0.45, toNumber(player?.extensionAsk?.guaranteedPct, 0.55))),
  };
}

function decisionLabel(decision) {
  if (decision === 'extended') return 'Extended';
  if (decision === 'let_walk') return 'Let Walk';
  if (decision === 'deferred') return 'Decide Later';
  if (decision === 'tagged') return 'Tagged';
  return 'Pending';
}

// Same predicate the Advance gate uses, so the "Unresolved key expirings"
// count is exactly what Advance will ask about.
function isKeyPlayer(player) {
  return isKeyExpiringPlayer(player);
}

function replacementHint(player, roster) {
  const pos = String(player?.pos ?? '').toUpperCase();
  const samePos = (roster ?? []).filter((p) => String(p?.pos ?? '').toUpperCase() === pos).length;
  if (isKeyPlayer(player) && samePos <= 2) return 'Hard to replace';
  if (samePos <= 3) return 'Thin depth';
  return 'Replaceable';
}

function starterHint(player) {
  if (player?.depthOrder === 1) return 'Starter';
  if (player?.depthOrder === 2) return 'Rotation';
  return 'Depth';
}

function PlayerRow({ row, onOpenTalks, onTag, phase }) {
  const { player, priority, plan, negotiation } = row;
  // ROOKIE_LOCKOUT: the worker refuses these talks for a locked rookie, so
  // the action is disabled with the reason (same rule as CapManager).
  const rookieLock = getPlayerRookieLockout(player, phase);
  const contract = derivePlayerContractFinancials(player);
  const yearsLeft = Number(contract.yearsRemaining ?? 0);
  const salary = Number(contract.annualSalary ?? 0);

  return (
    <div data-testid={`contract-center-row-${player.id}`} style={{ borderBottom: '1px solid var(--hairline)', padding: '10px 0', display: 'grid', gap: 6 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'center' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <FaceAvatar face={player?.face} seed={player?.id ?? player?.name} size={28} />
          <div>
            <div style={{ fontWeight: 700, fontSize: 13 }}>{player.name} · {player.pos}</div>
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Age {player.age} · OVR {player.ovr} · {money(contract.annualSalary)} · {yearsLeft}y left</div>
          </div>
        </div>
        <ContractStatusChip
          label={rookieLock.locked ? 'Rookie lockout' : prettify(priority.recommendation)}
          tone={rookieLock.locked ? 'warning' : toneForRecommendation(priority.recommendation)}
        />
      </div>

      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {priority.expiring ? <ContractStatusChip label="Expiring soon" tone="warning" /> : null}
        {salary >= 18 ? <ContractStatusChip label="Expensive" tone="danger" /> : <ContractStatusChip label="Affordable" tone="ok" />}
        {!rookieLock.locked && ['cornerstone_priority', 'strong_keep', 'extension_candidate'].includes(priority.recommendation) ? <ContractStatusChip label="Extension candidate" tone="ok" /> : null}
        {['let_walk', 'move_on'].includes(priority.recommendation) ? <ContractStatusChip label="Cut candidate" tone="danger" /> : null}
        {Number(plan?.risk?.deadCapImpact ?? 0) > 0 ? <ContractStatusChip label={`Dead cap risk ${money(plan.risk.deadCapImpact)}`} tone="warning" /> : null}
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, fontSize: 11, color: 'var(--text-subtle)' }}>
        <span>{rookieLock.locked ? rookieLock.message : summarizeRetentionRecommendation(priority.recommendation)}</span>
        <span>·</span>
        <span>{summarizeNegotiationStance({ negotiationStance: negotiation.negotiationStance })}</span>
      </div>
      <div style={{ display: 'flex', gap: 6, marginTop: 2, flexWrap: 'wrap' }}>
        <Button
          size="sm"
          variant="outline"
          disabled={rookieLock.locked}
          title={rookieLock.message ?? undefined}
          data-testid={`contract-center-open-talks-${player.id}`}
          onClick={() => { if (!rookieLock.locked) onOpenTalks(player); }}
        >
          Open extension talks
        </Button>
        {rookieLock.locked ? (
          <span data-testid={`contract-center-rookie-lockout-${player.id}`} style={{ fontSize: 10, color: 'var(--text-muted)', alignSelf: 'center' }}>
            {rookieLock.message}
          </span>
        ) : null}
        {priority.expiring ? <Button size="sm" variant="outline" onClick={() => onTag(player)}>Use franchise tag</Button> : null}
        {!rookieLock.locked && plan?.risk?.summary ? <span style={{ marginLeft: 'auto', fontSize: 10, color: 'var(--text-muted)' }}>{plan.risk.summary}</span> : null}
      </div>
    </div>
  );
}

function ReSigningCenter({ league, team, actions, onNavigate, statusMessage, setStatusMessage, onTag }) {
  const [sortPreset, setSortPreset] = useState('priority');
  const [previewPlayerId, setPreviewPlayerId] = useState(null);
  const [busyPlayerId, setBusyPlayerId] = useState(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const { quote: previewQuote, loading: previewQuoteLoading } = useExtensionQuote({ actions, playerId: previewPlayerId, teamId: team?.id });
  const previewRef = useRef(null);

  useEffect(() => {
    if (previewPlayerId != null) previewRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [previewPlayerId]);

  const capSnapshot = useMemo(() => deriveTeamCapSnapshot(team), [team]);
  const roster = Array.isArray(team?.roster) ? team.roster : [];
  const expiringPlayers = useMemo(() => roster.filter((p) => toNumber(p?.contract?.years, 0) <= 1), [roster]);

  const rows = useMemo(() => {
    return expiringPlayers.map((player) => {
      const demand = resolveDemand(player);
      // Current-year cap hit exactly as the worker counts it in capUsed.
      const currentCapHit = playerCurrentCapHit(player);
      const projectedCapHit = demand.baseAnnual + (demand.signingBonus / Math.max(1, demand.yearsTotal));
      const rec = evaluateResignRecommendation(player, { team, roster });
      const decision = String(player?.extensionDecision ?? 'pending');
      const premium = PREMIUM_POSITIONS.has(String(player?.pos ?? '').toUpperCase());
      const unresolved = !['extended', 'let_walk', 'tagged'].includes(decision);
      const insight = buildContractOfferInsight(player, { capRoom: capSnapshot.capRoom, team }, { contract: demand });
      return {
        player,
        demand,
        insight,
        decision,
        decisionLabel: decisionLabel(decision),
        currentCapHit,
        projectedCapHit,
        rec,
        premium,
        unresolved,
        starter: starterHint(player),
        replaceability: replacementHint(player, roster),
        sortPriorityScore: (isKeyPlayer(player) ? 150 : 0) + (rec.tier === 'priority_resign' ? 80 : rec.tier === 'resign_if_price' ? 40 : 0) + (unresolved ? 20 : -15) + toNumber(player?.ovr, 60),
      };
    });
  }, [expiringPlayers, roster, team, capSnapshot.capRoom]);

  const sortedRows = useMemo(() => {
    const clone = [...rows];
    const byReplaceability = (row) => row.replaceability === 'Hard to replace' ? 3 : row.replaceability === 'Thin depth' ? 2 : 1;
    clone.sort((a, b) => {
      if (sortPreset === 'young_core') return (a.player.age - b.player.age) || (b.player.ovr - a.player.ovr);
      if (sortPreset === 'cheap_keep') return (a.demand.baseAnnual - b.demand.baseAnnual) || (b.player.ovr - a.player.ovr);
      if (sortPreset === 'expensive') return (b.demand.baseAnnual - a.demand.baseAnnual) || (b.player.ovr - a.player.ovr);
      if (sortPreset === 'replaceability') return (byReplaceability(b) - byReplaceability(a)) || (b.player.ovr - a.player.ovr);
      if (sortPreset === 'premium_pos') return (Number(b.premium) - Number(a.premium)) || (b.player.ovr - a.player.ovr);
      return (b.sortPriorityScore - a.sortPriorityScore);
    });
    return clone;
  }, [rows, sortPreset]);

  const hasWorkerAsks = rows.every((row) => row.player?.extensionAsk?.baseAnnual != null);
  const estimateSuffix = hasWorkerAsks ? '' : ' (estimate)';
  // Re-Signing is checked against the current season's cap, not next season's.
  const season = capYear(league?.year);
  const capRoomLabel = season ? `${season} cap room` : 'Cap room';
  const unresolvedKey = rows.filter((row) => row.unresolved && isKeyPlayer(row.player)).length;
  const premiumAtRisk = rows.filter((row) => row.premium && row.decision !== 'extended' && row.decision !== 'tagged').length;
  // Only committed extensions change the cap; they are already in capRoom.
  // Deferred/Pending players enter free agency when the window closes, so they
  // must not reserve projected room (they previously did, forever).
  const projectedCapRoom = capSnapshot.capRoom;
  const carryIntoFreeAgency = rows.filter((row) => row.decision !== 'extended' && row.decision !== 'tagged' && row.decision !== 'let_walk');
  const recommendedNextMove = sortedRows.find((row) => row.unresolved)
    ? `Decide ${sortedRows.find((row) => row.unresolved)?.player?.name} (${sortedRows.find((row) => row.unresolved)?.player?.pos})`
    : 'All expiring decisions are resolved.';

  const previewRow = sortedRows.find((row) => sameEntityId(row.player.id, previewPlayerId)) ?? null;
  // With a worker quote available, nothing is confirmable until the quote for
  // THIS player has arrived (prevents a flash of client-estimated terms), and a
  // deal the worker would refuse is not confirmable at all.
  const previewBlocked = previewQuote != null && !previewQuote.canCommit;
  const previewTerms = previewQuote?.terms ?? (previewRow ? previewRow.demand : null);
  const previewCapDelta = previewQuote?.capHitDelta != null
    ? Number(previewQuote.capHitDelta)
    : (previewRow ? Math.max(0, previewRow.projectedCapHit - (previewRow.currentCapHit ?? 0)) : 0);
  // Projection only: the baseline snapshot (capSnapshot) is never modified.
  const capRoomAfterPreview = capSnapshot.capRoom == null ? null : capSnapshot.capRoom - previewCapDelta;

  const resolveAllRemaining = async () => {
    const targets = carryIntoFreeAgency;
    if (!targets.length) return;
    if (!actions?.updatePlayerManagement || team?.id == null) {
      setStatusMessage('Unable to update decisions. Reload the franchise and retry.');
      return;
    }
    setBulkBusy(true);
    setStatusMessage('');
    const failed = [];
    for (const row of targets) {
      try {
        const response = await actions.updatePlayerManagement(row.player.id, team.id, { extensionDecision: 'let_walk' });
        if (response?.type !== 'STATE_UPDATE') failed.push(row.player.name);
      } catch {
        failed.push(row.player.name);
      }
    }
    setBulkBusy(false);
    setStatusMessage(failed.length
      ? `Could not record Let Walk for: ${failed.join(', ')}. Reload and retry.`
      : `Let Walk recorded for ${targets.length} player${targets.length === 1 ? '' : 's'}: ${targets.map((row) => row.player.name).join(', ')}.`);
  };

  const applyDecision = async (row, decision) => {
    if (!actions?.updatePlayerManagement || team?.id == null || row.player?.id == null) {
      setStatusMessage('Unable to update decision. Reload the franchise and retry.');
      return;
    }
    setStatusMessage('');
    setBusyPlayerId(row.player.id);
    try {
      const response = await actions.updatePlayerManagement(row.player.id, team.id, { extensionDecision: decision });
      if (response?.type !== 'STATE_UPDATE') throw new Error(response?.payload?.message || 'Decision was not confirmed. Reload and retry.');
      setStatusMessage(`${row.player.name}: ${decisionLabel(decision)}.`);
    } catch (err) {
      setStatusMessage(err?.message ?? 'Unable to update contract decision.');
    } finally {
      setBusyPlayerId(null);
    }
  };

  const confirmExtension = async () => {
    if (!previewRow || !actions?.extendContract || team?.id == null) {
      setStatusMessage('Unable to submit extension. Reload the franchise and retry.');
      return;
    }
    const quoted = previewQuote;
    if (quoted && !quoted.canCommit) {
      setStatusMessage(quoted.blockReason || `${previewRow.player.name} cannot be extended right now.`);
      return;
    }
    setStatusMessage('');
    setBusyPlayerId(previewRow.player.id);
    const contract = quoted?.terms ? { ...quoted.terms } : {
      years: previewRow.demand.yearsTotal,
      yearsTotal: previewRow.demand.yearsTotal,
      baseAnnual: previewRow.demand.baseAnnual,
      signingBonus: previewRow.demand.signingBonus,
      guaranteedPct: previewRow.demand.guaranteedPct,
    };
    try {
      const response = await actions.extendContract(previewRow.player.id, team.id, contract);
      if (response?.type === 'ERROR') throw new Error(response?.payload?.message || 'Extension was not confirmed. Reload and retry.');
      const status = response?.payload?.status;
      if (status === 'accepted') {
        setPreviewPlayerId(null);
        logCompletedContractAction(league, {
          id: `contract-${league?.seasonId ?? league?.year}-wk${league?.week ?? 1}-resign-${team.id}-${previewRow.player.id}`,
          player: previewRow.player,
          contract,
          team,
          source: 'resigning_center',
          headline: `${previewRow.player.name} signs extension`,
        });
        try {
          await persistFranchiseChronicle(actions, league);
          setStatusMessage(`${previewRow.player.name} extension accepted: ${money(contract.baseAnnual)} AAV · ${contract.yearsTotal ?? contract.years} years.`);
        } catch (err) {
          setStatusMessage(`${previewRow.player.name} extension accepted, but history could not be saved. Reload before retrying: ${err?.message ?? 'History save failed'}`);
        }
      } else if (status === 'counter') {
        setStatusMessage(`${previewRow.player.name} countered. Ask increased to ${money(response?.payload?.counter?.baseAnnual)}.`);
      } else {
        setStatusMessage(response?.payload?.reason || `${previewRow.player.name} declined extension.`);
      }
    } catch (err) {
      setStatusMessage(err?.message ?? 'Extension attempt failed.');
    } finally {
      setBusyPlayerId(null);
    }
  };

  return (
    <div className="app-screen-stack" style={{ display: 'grid', gap: 'var(--space-3)' }}>
      {statusMessage && !previewRow ? <div role="status" aria-live="polite" data-testid="resign-status" className="card" style={{ padding: 10, fontWeight: 700, position: 'sticky', top: 0, zIndex: 5 }}>{statusMessage}</div> : null}
      <TeamWorkspaceHeader
        title="Re-signing Center"
        subtitle="Lock in core players with clear cap and roster impact before free agency opens."
        eyebrow={team?.name ?? 'Contract Center'}
        metadata={[
          { label: 'Total expirings', value: rows.length },
          { label: 'Key unresolved', value: unresolvedKey },
          { label: capRoomLabel, value: money(capSnapshot.capRoom) },
        ]}
        actions={[
          { label: 'Financials', onClick: () => onNavigate?.('Financials') },
          { label: 'Roster', onClick: () => onNavigate?.('Roster:EXPIRING') },
          { label: 'Free Agency', onClick: () => onNavigate?.('Free Agency') },
        ]}
      />

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 8 }}>
        <div className="card" style={{ padding: 10 }}><div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Total expirings</div><div style={{ fontWeight: 800 }}>{rows.length}</div></div>
        <div className="card" style={{ padding: 10 }}><div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Unresolved key expirings</div><div data-testid="unresolved-key-expirings" style={{ fontWeight: 800, color: unresolvedKey ? 'var(--warning)' : 'var(--success)' }}>{unresolvedKey}</div></div>
        <div className="card" style={{ padding: 10 }}><div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{`${capRoomLabel} (committed)`}</div><div style={{ fontWeight: 800, color: projectedCapRoom != null && projectedCapRoom < 8 ? 'var(--warning)' : 'var(--text)' }}>{money(projectedCapRoom)}</div></div>
        <div className="card" style={{ padding: 10 }}><div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Premium positions at risk</div><div style={{ fontWeight: 800, color: premiumAtRisk ? 'var(--warning)' : 'var(--success)' }}>{premiumAtRisk}</div></div>
      </div>

      <section className="card" style={{ padding: 10, display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <div style={{ fontSize: 12 }}><strong>Recommended next move:</strong> {recommendedNextMove}</div>
        <label style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          Sort:
          <select value={sortPreset} onChange={(e) => setSortPreset(e.target.value)} style={{ padding: '4px 6px' }}>
            {SORT_PRESETS.map((preset) => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
          </select>
        </label>
      </section>

      <section className="card" data-testid="resign-advance-gate" style={{ padding: 10, display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, fontSize: 12 }}>
        {carryIntoFreeAgency.length ? (
          <>
            <div>
              <strong>When you advance to Free Agency</strong>, {carryIntoFreeAgency.length} player{carryIntoFreeAgency.length === 1 ? '' : 's'} without an extension or tag will leave the roster and enter the free-agent pool: {carryIntoFreeAgency.map((row) => `${row.player.name} (${row.decisionLabel})`).join(', ')}.
            </div>
            <Button size="sm" variant="outline" disabled={bulkBusy || busyPlayerId != null} onClick={resolveAllRemaining} data-testid="resign-let-all-walk">
              {bulkBusy ? 'Recording…' : `Let all remaining walk (${carryIntoFreeAgency.length})`}
            </Button>
          </>
        ) : (
          <div>All expiring decisions are committed. Let Walk players enter free agency when you advance.</div>
        )}
      </section>

      {previewRow ? (
        <section className="card" style={{ padding: 12 }} ref={previewRef} data-testid="extension-preview">
          {statusMessage ? <div role="status" aria-live="polite" data-testid="resign-status" style={{ marginBottom: 8, fontWeight: 700 }}>{statusMessage}</div> : null}
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ fontWeight: 800 }}>Extension preview · {previewRow.player.name}</div>
            <div style={{ fontSize: 12, color: capRoomAfterPreview != null && capRoomAfterPreview < 5 ? 'var(--danger)' : 'var(--text-muted)' }}>
              {capRoomLabel} after signing: {money(capRoomAfterPreview)}
            </div>
          </div>
          <div style={{ marginTop: 6, fontSize: 12, color: 'var(--text-muted)' }} data-testid="extension-preview-terms">
            {previewQuoteLoading ? 'Getting terms from the player\'s agent…' : (
              <>{money(previewTerms.baseAnnual)} AAV · {previewTerms.yearsTotal ?? previewTerms.years} years · Total {money(previewTerms.baseAnnual * (previewTerms.yearsTotal ?? previewTerms.years))}.{previewQuote?.canCommit ? ' These are the terms his agent will sign.' : ''}</>
            )}
          </div>
          {previewBlocked ? (
            <div role="alert" style={{ marginTop: 6, fontSize: 12, color: 'var(--danger)', fontWeight: 700 }}>
              Cannot extend: {previewQuote.blockReason}
            </div>
          ) : null}
          <div style={{ marginTop: 6, display: 'flex', gap: 4, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 11, border: '1px solid var(--hairline)', borderRadius: 999, padding: '2px 8px', color: 'var(--text-subtle)' }}>Market estimate: {previewRow.insight.marketTierLabel}</span>
            <span style={{ fontSize: 11, border: `1px solid ${toneToContractInsightColor(previewRow.insight.capFitTone)}`, borderRadius: 999, padding: '2px 8px', color: toneToContractInsightColor(previewRow.insight.capFitTone) }}>{previewRow.insight.capFitLabel}</span>
            {previewRow.insight.riskTags.slice(0, 2).map((tag) => <span key={`preview-${tag}`} style={{ fontSize: 11, border: '1px solid var(--hairline)', borderRadius: 999, padding: '2px 8px', color: 'var(--text-subtle)' }}>{tag}</span>)}
          </div>
          {capRoomAfterPreview != null && capRoomAfterPreview < 5 ? (
            <div style={{ marginTop: 6, fontSize: 12, color: 'var(--warning)' }}>Warning: this creates cap stress heading into free agency.</div>
          ) : null}
          {isKeyPlayer(previewRow.player) ? null : (
            <div style={{ marginTop: 4, fontSize: 12, color: 'var(--warning)' }}>Warning: letting this player walk could create a depth hole at {previewRow.player.pos}.</div>
          )}
          <div style={{ marginTop: 8, display: 'flex', gap: 6 }}>
            <Button size="sm" disabled={busyPlayerId === previewRow.player.id || previewQuoteLoading || previewBlocked} onClick={confirmExtension}>{busyPlayerId === previewRow.player.id ? 'Submitting…' : 'Confirm extension'}</Button>
            <Button size="sm" variant="outline" onClick={() => setPreviewPlayerId(null)}>Close preview</Button>
          </div>
        </section>
      ) : null}

      <section className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
          <thead>
            <tr style={{ background: 'var(--surface)', textAlign: 'left' }}>
              <th style={{ padding: 8 }}>Player</th><th style={{ padding: 8 }}>Age</th><th style={{ padding: 8 }}>OVR</th><th style={{ padding: 8 }}>Status</th><th style={{ padding: 8 }}>{`Ask${estimateSuffix}`}</th><th style={{ padding: 8 }}>Current hit</th><th style={{ padding: 8 }}>{`Projected hit${estimateSuffix}`}</th><th style={{ padding: 8 }}>Scheme</th><th style={{ padding: 8 }}>Role</th><th style={{ padding: 8 }}>Replaceability</th><th style={{ padding: 8 }}>Decision</th><th style={{ padding: 8 }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {sortedRows.map((row) => (
              <tr key={row.player.id} style={{ borderTop: '1px solid var(--hairline)' }}>
                <td style={{ padding: 8, fontWeight: 700 }}>
                  {row.player.name} <span style={{ color: 'var(--text-muted)' }}>({row.player.pos})</span>
                  {row.premium ? <span style={{ marginLeft: 6, fontSize: 10, border: '1px solid var(--warning)', borderRadius: 10, padding: '1px 6px', color: 'var(--warning)' }}>Key</span> : null}
                  <div style={{ marginTop: 3, display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 10, border: '1px solid var(--hairline)', borderRadius: 999, padding: '1px 6px', color: 'var(--text-subtle)' }}>{row.insight.marketTierLabel}</span>
                    <span style={{ fontSize: 10, border: `1px solid ${toneToContractInsightColor(row.insight.capFitTone)}`, borderRadius: 999, padding: '1px 6px', color: toneToContractInsightColor(row.insight.capFitTone) }}>{row.insight.capFitLabel}</span>
                  </div>
                </td>
                <td style={{ padding: 8 }}>{row.player.age ?? '—'}</td>
                <td style={{ padding: 8 }}>{row.player.ovr ?? '—'}</td>
                <td style={{ padding: 8 }}>{toNumber(row.player?.contract?.years, 0)}y remaining</td>
                <td style={{ padding: 8 }}>{money(row.demand.baseAnnual)}</td>
                <td style={{ padding: 8 }}>{money(row.currentCapHit)}</td>
                <td style={{ padding: 8 }}>{money(row.projectedCapHit)}</td>
                <td style={{ padding: 8 }}>{row.player.schemeFit == null ? '—' : `${Math.round(toNumber(row.player.schemeFit, 0))}%`}</td>
                <td style={{ padding: 8 }}>{row.starter}</td>
                <td style={{ padding: 8 }}>{row.replaceability}</td>
                <td style={{ padding: 8 }}>{row.decisionLabel}</td>
                <td style={{ padding: 8 }}>
                  <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                    <Button size="sm" variant="outline" disabled={busyPlayerId === row.player.id} onClick={() => setPreviewPlayerId(row.player.id)}>Extend</Button>
                    <Button size="sm" variant="outline" disabled={busyPlayerId === row.player.id} onClick={() => applyDecision(row, 'let_walk')}>Let Walk</Button>
                    <Button size="sm" variant="outline" disabled={busyPlayerId === row.player.id} onClick={() => applyDecision(row, 'deferred')}>Defer</Button>
                    <Button size="sm" variant="outline" disabled={busyPlayerId != null} onClick={() => onTag(row.player)}>Use franchise tag</Button>
                  </div>
                </td>
              </tr>
            ))}
            {sortedRows.length === 0 ? (
              <tr><td style={{ padding: 10, color: 'var(--text-muted)' }} colSpan={12}>No expiring players found.</td></tr>
            ) : null}
          </tbody>
        </table>
        <div data-testid="resign-estimate-note" style={{ padding: 8, fontSize: 11, color: 'var(--text-muted)' }}>
          {hasWorkerAsks
            ? 'Ask and projected hit are the agent\'s current terms. Choose Extend to check them against your cap and sign.'
            : 'Ask and projected hit are estimates. Choose Extend to get the exact terms from the player\'s agent.'}
        </div>
      </section>
    </div>
  );
}

export default function ContractCenter({ league, actions, compact = false, onNavigate = null }) {
  const [extensionPlayer, setExtensionPlayer] = useState(null);
  const [statusMessage, setStatusMessage] = useState('');

  const team = useMemo(() => (league?.teams ?? []).find((t) => Number(t.id) === Number(league?.userTeamId)) ?? null, [league]);
  // buildRetentionBoard reads the team's players from league.players, which the
  // worker view state never sends: hydrate it from the team's own roster. Its
  // candidate selection (active-status players of this team) is unchanged.
  const retentionLeague = useMemo(() => (Array.isArray(league?.players)
    ? league
    : { ...(league ?? {}), players: teamRosterPlayers(team) ?? [] }), [league, team]);
  const { board, capOutlook } = useMemo(() => buildRetentionBoard(team ?? {}, retentionLeague), [team, retentionLeague]);
  // Expiring count: the same engine-backed count as the Franchise Summary.
  const expiring = useMemo(() => deriveExpiringContracts(team), [team]);
  const expiringLabel = expiring.isAvailable ? expiring.count : '—';
  const capSnapshot = useMemo(() => deriveTeamCapSnapshot(team), [team]);
  const grouped = useMemo(() => groupRows(board), [board]);

  const recentActivity = useMemo(() => {
    return board
      .filter((r) => ['counter', 'reject'].includes(r.negotiation.tendency) || r.priority.expiring)
      .slice(0, 4)
      .map((r) => `${r.player.name}: ${summarizeNegotiationStance({ negotiationStance: r.negotiation.negotiationStance })}`);
  }, [board]);

  const handleTag = async (player) => {
    if (!actions?.applyFranchiseTag || team?.id == null) {
      setStatusMessage('Special retention tool not yet available in this build.');
      return;
    }
    try {
      setStatusMessage('');
      const response = await actions.applyFranchiseTag(player.id, team.id);
      if (response?.type !== 'STATE_UPDATE') throw new Error(response?.payload?.message || 'Franchise tag was not confirmed. Reload and retry.');
      logCompletedContractAction(league, {
        id: `contract-${league?.seasonId ?? league?.year}-wk${league?.week ?? 1}-tag-${team.id}-${player.id}`,
        player,
        team,
        source: 'franchise_tag',
        headline: `${player.name} receives franchise tag`,
        summary: 'Franchise tag applied.',
      });
      try {
        await persistFranchiseChronicle(actions, league);
        setStatusMessage(`Tagged ${player.name}.`);
      } catch (err) {
        setStatusMessage(`Tagged ${player.name}, but history could not be saved. Reload before retrying: ${err?.message ?? 'History save failed'}`);
      }
    } catch (err) {
      setStatusMessage(err?.message || 'Special retention tool not yet available.');
    }
  };

  if (league?.phase === 'offseason_resign') {
    return <ReSigningCenter league={league} team={team} actions={actions} onNavigate={onNavigate} statusMessage={statusMessage} setStatusMessage={setStatusMessage} onTag={handleTag} />;
  }

  const season = capYear(league?.year);
  const nextSeason = capYear(league?.year, 1);

  return (
    <div className="app-screen-stack" style={{ display: 'grid', gap: compact ? 'var(--space-2)' : 'var(--space-3)' }}>
      <TeamWorkspaceHeader
        title="Contract Operations"
        subtitle="Prioritize extensions, identify inefficient deals, and protect future cap flexibility."
        eyebrow={team?.name ?? 'Contract Center'}
        metadata={[
          { label: 'Expiring', value: expiringLabel, testId: 'contract-center-expiring' },
          { label: season ? `${season} cap room` : 'Cap room', value: money(capSnapshot.capRoom) },
          { label: nextSeason ? `Projected ${nextSeason} cap room` : 'Projected next-year cap room', value: money(capOutlook.projectedCapRoomNextYear) },
        ]}
        actions={[
          { label: 'Back to Team Hub', onClick: () => onNavigate?.('Team') },
          { label: 'Roster', onClick: () => onNavigate?.('Roster') },
          { label: 'Financials', onClick: () => onNavigate?.('Financials') },
          { label: 'Free Agency', onClick: () => onNavigate?.('Free Agency') },
          { label: 'Transactions', onClick: () => onNavigate?.('Transactions') },
        ]}
        quickContext={[
          { label: `${capOutlook.likelyRetentionCount} likely keeps`, tone: 'league' },
          capSnapshot.capRoom == null
            ? { label: 'Cap data loading', tone: 'league' }
            : { label: capSnapshot.capRoom < 10 ? 'Cap pressure high' : 'Cap room workable', tone: capSnapshot.capRoom < 10 ? 'warning' : 'ok' },
        ]}
      />

      <TeamCapSummaryStrip capSnapshot={capSnapshot} rosterCount={team?.roster?.length ?? 0} expiringCount={expiringLabel} />

      <section className="card" style={{ padding: compact ? '10px' : 'var(--space-3)' }}>
        <div style={{ marginTop: 6, color: 'var(--text-subtle)', fontSize: 12 }}>{capOutlook.summary}</div>
        {statusMessage ? <div role="status" aria-live="polite" style={{ marginTop: 4, fontSize: 11, color: 'var(--accent)' }}>{statusMessage}</div> : null}
      </section>

      {Object.entries(grouped).map(([title, rows]) => (
        <section key={title} className="card" style={{ padding: compact ? '10px' : 'var(--space-3)' }}>
          <h3 style={{ margin: 0, fontSize: 14 }}>{title} ({rows.length})</h3>
          <div style={{ marginTop: 6 }}>
            {rows.slice(0, 10).map((row) => (
              <PlayerRow
                key={row.player.id}
                row={row}
                onOpenTalks={(player) => setExtensionPlayer(player)}
                onTag={handleTag}
                phase={league?.phase}
              />
            ))}
            {rows.length === 0 ? <div style={{ color: 'var(--text-muted)', fontSize: 12, marginTop: 6 }}>No players in this bucket.</div> : null}
          </div>
        </section>
      ))}

      <section className="card" style={{ padding: compact ? '10px' : 'var(--space-3)' }}>
        <h3 style={{ margin: 0, fontSize: 14 }}>Recent negotiation activity</h3>
        <ul style={{ margin: '6px 0 0', paddingLeft: 18, color: 'var(--text-subtle)', fontSize: 12 }}>
          {recentActivity.map((line, idx) => <li key={`${line}-${idx}`}>{line}</li>)}
          {recentActivity.length === 0 ? <li>No active internal negotiation signals this week.</li> : null}
        </ul>
      </section>

      {extensionPlayer ? (
        <ExtensionNegotiationModal
          player={extensionPlayer}
          teamId={team?.id}
          team={team}
          league={league}
          actions={actions}
          currentSeason={league?.seasonId ?? league?.year ?? null}
          cacheScopeKey={buildLeagueCacheScopeKey(league)}
          onClose={() => setExtensionPlayer(null)}
          onComplete={async (_payload, signedContract) => {
            logCompletedContractAction(league, {
              id: `contract-${league?.seasonId ?? league?.year}-wk${league?.week ?? 1}-extension-${team?.id}-${extensionPlayer.id}`,
              player: extensionPlayer,
              contract: signedContract,
              team,
              source: 'extension_modal',
              headline: `${extensionPlayer.name} signs extension`,
            });
            await persistFranchiseChronicle(actions, league);
            setStatusMessage(`${extensionPlayer.name} extension signed.`);
            setExtensionPlayer(null);
          }}
          statusNode={<div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 6 }}>Front-office read: {board.find((r) => r.player.id === extensionPlayer.id)?.plan?.recommendationSummary}</div>}
        />
      ) : null}
    </div>
  );
}
