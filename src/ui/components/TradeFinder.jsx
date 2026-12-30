import { canonicalIdKey, sameEntityId } from '../../core/referenceIntegrity.js';
import React, { useMemo, useState, useEffect, useCallback } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { computeTeamNeedsSummary } from '../utils/marketSignals.js';
import { buildTeamIntelligence } from '../utils/teamIntelligence.js';
import { rankTradePartners, playerAssetValue, pickAssetValue, buildCounterAdjustment } from '../utils/tradeFinder.js';
import { normalizeManagement, CONTRACT_PLAN_LABELS, TRADE_STATUS_LABELS } from '../utils/playerManagement.js';
import { buildAskOfferOutcome } from '../utils/tradeFinderOffers.js';
import { buildTradeFinderAnalysis } from '../../core/trades/tradeFinderAnalysis.js';
import { getPickDraftYear } from '../../core/contracts/leagueYear.js';
import { buildTradeFinderProfileContext } from '../utils/playerProfileContext.js';
import { getTradeWindowSnapshot, isTradeWindowOpen } from '../../core/tradeWindow.js';
import { getTradeLockReason } from '../utils/tradeLockReason.js';
import {
  formatAdvice, formatDirection, formatFeasibility, formatPackageType, formatRoleFit, formatTradeFilter, formatValueMatch,
} from '../utils/displayLabels.js';
import TradeExplanationPanel from './TradeExplanationPanel.jsx';

function money(v) { return `$${Number(v ?? 0).toFixed(1)}M`; }

const prefLabel = {
  starter_now: 'Prefers starter-now package',
  pick_or_youth: 'Prefers pick/youth value',
  future_control: 'Prefers future-control assets',
  balanced_package: 'Prefers balanced package',
};

function PlayerAssetRow({ p, selected, onToggle }) {
  const mgmt = normalizeManagement(p);
  return (
    <button onClick={onToggle} style={{ textAlign: 'left', border: '1px solid var(--hairline)', background: selected ? 'var(--accent-muted)' : 'var(--surface)', borderRadius: 8, padding: '8px 10px' }}>
      <div style={{ fontWeight: 700 }}>{p.pos} {p.name}</div>
      <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
        Age {p.age ?? '—'} · OVR {p.ovr ?? '—'} · POT {p.potential ?? p.ovr ?? '—'} · {money(p?.contract?.baseAnnual)} · {p?.contract?.yearsRemaining ?? p?.contract?.years ?? '—'}y · Cap {money(p?.contract?.capHit ?? p?.contract?.baseAnnual)}
      </div>
      <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
        Morale {p?.morale ?? '—'}{p?.injury ? ` · ${p.injury}` : ''} · {TRADE_STATUS_LABELS[mgmt.tradeStatus]}{mgmt.contractPlan[0] ? ` · ${CONTRACT_PLAN_LABELS[mgmt.contractPlan[0]]}` : ''}
      </div>
    </button>
  );
}

/** The package a framework hands to Trade Center: partner, target, outgoing players and picks. */
function buildFrameworkPayload(idea) {
  return {
    targetTeamId: idea.targetTeamId,
    targetPlayerIds: [idea.targetPlayerId],
    outgoingPlayerIds: idea.outgoingPlayerIds ?? [],
    outgoingPickIds: idea.outgoingPickIds ?? [],
    outgoingAssets: idea.outgoingAssets ?? [],
    source: 'tradeFinder',
  };
}

/** Cap figures are in $M. Compare whole cents so float residue never flips a sign; null means unknown. */
const capCents = (value) => (value == null ? null : Math.round(Number(value) * 100));

/** Safe only when the cap room after the trade is known and not negative. */
const isCapSafe = (idea) => {
  const room = capCents(idea?.projectedCapRoomAfterTrade);
  return room != null && room >= 0;
};

/** A framework is only unbuildable when it leaves the user over the cap. Unknown cap room does not block. */
const breaksUserCap = (idea) => {
  const room = capCents(idea?.projectedCapRoomAfterTrade);
  return room != null && room < 0;
};

/** A team already over the cap is not "put" over it by the deal. */
const overCapMessage = (idea, currentCapRoom) => (capCents(idea?.capImpact) < 0 || capCents(currentCapRoom) < 0
  ? 'You would still be over the cap.'
  : 'This deal would put you over the cap.');

function classifyContractType(player) {
  const years = Number(player?.contract?.yearsRemaining ?? player?.contract?.years ?? 0);
  const annual = Number(player?.contract?.baseAnnual ?? 0);
  if (years <= 1) return 'expiring';
  if (annual >= 16) return 'premium';
  if (annual <= 4) return 'cheap';
  return 'mid';
}

export default function TradeFinder({ league, actions, onPlayerSelect, onOpenTradeCenter, workspace, onWorkspaceChange }) {
  const teams = league?.teams ?? [];
  const userTeam = teams.find((t) => Number(t.id) === Number(league?.userTeamId));
  const week = Number(league?.week ?? 1);

  // Same window check as Trade Center and the worker. Browsing stays available while locked.
  const tradeWindow = { week: league?.week, phase: league?.phase, settings: league?.settings, commissionerMode: league?.commissionerMode };
  const tradeLocked = !isTradeWindowOpen(tradeWindow);
  const lockReason = getTradeLockReason({ tradeLocked, tradeDeadline: getTradeWindowSnapshot(tradeWindow), phase: league?.phase });

  const [selectedPartnerId, setSelectedPartnerId] = useState(workspace?.partnerTeamId ?? null);
  const [outgoingPlayers, setOutgoingPlayers] = useState(workspace?.outgoingPlayerIds ?? []);
  const [outgoingPicks, setOutgoingPicks] = useState(workspace?.outgoingPickIds ?? []);
  const [incomingPlayers, setIncomingPlayers] = useState(workspace?.incomingPlayerIds ?? []);
  const [helperReason, setHelperReason] = useState(workspace?.helperReason ?? '');
  const [helperContext, setHelperContext] = useState(workspace?.helperContext ?? null);
  const [targetPosFilter, setTargetPosFilter] = useState('ALL');
  const [targetTeamFilter, setTargetTeamFilter] = useState('ALL');
  const [targetContractFilter, setTargetContractFilter] = useState('ALL');
  const [targetAvailabilityFilter, setTargetAvailabilityFilter] = useState('ALL');
  const [targetAgeMin, setTargetAgeMin] = useState(21);
  const [targetAgeMax, setTargetAgeMax] = useState(35);

  useEffect(() => {
    if (workspace?.partnerTeamId !== undefined && canonicalIdKey(workspace.partnerTeamId) !== canonicalIdKey(selectedPartnerId)) {
      setSelectedPartnerId(workspace?.partnerTeamId ?? null);
    }
    if (Array.isArray(workspace?.outgoingPlayerIds) && JSON.stringify(workspace.outgoingPlayerIds) !== JSON.stringify(outgoingPlayers)) {
      setOutgoingPlayers(workspace.outgoingPlayerIds);
    }
    if (Array.isArray(workspace?.outgoingPickIds) && JSON.stringify(workspace.outgoingPickIds) !== JSON.stringify(outgoingPicks)) {
      setOutgoingPicks(workspace.outgoingPickIds);
    }
    if (Array.isArray(workspace?.incomingPlayerIds) && JSON.stringify(workspace.incomingPlayerIds) !== JSON.stringify(incomingPlayers)) {
      setIncomingPlayers(workspace.incomingPlayerIds);
    }
    if ((workspace?.helperReason ?? '') !== helperReason) {
      setHelperReason(workspace?.helperReason ?? '');
    }
    if ((workspace?.helperContext ?? null) !== helperContext) {
      setHelperContext(workspace?.helperContext ?? null);
    }
  }, [workspace]);

  useEffect(() => {
    onWorkspaceChange?.({
      partnerTeamId: selectedPartnerId,
      outgoingPlayerIds: outgoingPlayers,
      outgoingPickIds: outgoingPicks,
      incomingPlayerIds: incomingPlayers,
      helperReason,
      helperContext,
    });
  }, [selectedPartnerId, outgoingPlayers, outgoingPicks, incomingPlayers, helperReason, helperContext, onWorkspaceChange]);

  const userRoster = useMemo(() => [...(userTeam?.roster ?? [])].sort((a, b) => (b.ovr ?? 0) - (a.ovr ?? 0),), [userTeam]);
  // Only picks a trade can still use (the worker flags spent / past-season picks).
  const userPicks = useMemo(() => [...(userTeam?.picks ?? [])]
    .filter((pk) => pk != null && pk.tradable !== false)
    .sort((a, b) => Number(a.round ?? 7) - Number(b.round ?? 7)).slice(0, 8), [userTeam]);

  const teamsWithIntel = useMemo(() => teams.map((t) => ({
    ...t,
    teamIntel: buildTeamIntelligence(t, { week }),
    needsSummary: computeTeamNeedsSummary(t),
  })), [teams, week]);

  const selectedPartner = useMemo(() => teams.find((t) => sameEntityId(t.id, selectedPartnerId)), [teams, selectedPartnerId]);

  const selectedOutgoingPlayers = useMemo(() => outgoingPlayers.map((id) => userRoster.find((p) => sameEntityId(p.id, id))).filter(Boolean), [outgoingPlayers, userRoster]);
  const selectedOutgoingPicks = useMemo(() => outgoingPicks.map((id) => userPicks.find((p) => String(p.id) === String(id))).filter(Boolean), [outgoingPicks, userPicks]);

  const partnerRanks = useMemo(() => rankTradePartners({
    teams: teamsWithIntel,
    userTeamId: league?.userTeamId,
    outgoingPlayers: selectedOutgoingPlayers,
    outgoingPicks: selectedOutgoingPicks,
    week,
  }), [teamsWithIntel, league?.userTeamId, selectedOutgoingPlayers, selectedOutgoingPicks, week]);

  const outgoingValue = selectedOutgoingPlayers.reduce((sum, p) => sum + playerAssetValue(p, { direction: 'balanced' }), 0)
    + selectedOutgoingPicks.reduce((sum, p) => sum + pickAssetValue(p, { week, direction: 'balanced' }), 0);
  const marketSignals = useMemo(() => {
    const needs = {};
    const buyers = [];
    const sellers = [];
    for (const team of teamsWithIntel) {
      const intel = team?.teamIntel ?? {};
      const topNeed = intel?.needsNow?.[0]?.pos;
      if (topNeed) needs[topNeed] = (needs[topNeed] ?? 0) + 1;
      if (intel?.direction === 'contender' && Number(team?.capRoom ?? 0) >= 6) buyers.push(team);
      if (intel?.direction === 'rebuilding' || Number(team?.capRoom ?? 0) < 0) sellers.push(team);
    }
    const hotNeeds = Object.entries(needs).sort((a, b) => b[1] - a[1]).slice(0, 6);
    return { hotNeeds, buyers: buyers.slice(0, 8), sellers: sellers.slice(0, 8) };
  }, [teamsWithIntel]);

  const tradeTargets = useMemo(() => {
    const rows = [];
    for (const team of teamsWithIntel) {
      if (Number(team.id) === Number(league?.userTeamId)) continue;
      const intel = team?.teamIntel ?? {};
      const needText = (intel?.needsNow ?? []).slice(0, 2).map((n) => n.pos).join(', ') || 'No urgent needs';
      for (const player of (team?.roster ?? [])) {
        const management = normalizeManagement(player);
        const availability = management.tradeStatus === 'actively_shopping'
          ? 'block'
          : management.tradeStatus === 'available'
            ? 'available'
            : (management.contractPlan ?? []).includes('trade_candidate')
              ? 'expendable'
              : 'normal';
        rows.push({
          id: `${team.id}-${player.id}`,
          teamId: team.id,
          teamAbbr: team.abbr,
          teamName: team.name,
          name: player.name,
          pos: player.pos,
          age: player.age ?? 0,
          ovr: player.ovr ?? 0,
          pot: player.potential ?? player.ovr ?? 0,
          annual: Number(player?.contract?.baseAnnual ?? 0),
          years: Number(player?.contract?.yearsRemaining ?? player?.contract?.years ?? 0),
          contractType: classifyContractType(player),
          availability,
          fitHint: `${formatDirection(intel.direction)} · Need: ${needText}`,
          playerId: player.id,
        });
      }
    }
    return rows.sort((a, b) => (b.ovr - a.ovr) || (a.age - b.age));
  }, [teamsWithIntel, league?.userTeamId]);

  const filteredTargets = useMemo(() => tradeTargets
    .filter((row) => targetPosFilter === 'ALL' ? true : row.pos === targetPosFilter)
    .filter((row) => targetTeamFilter === 'ALL' ? true : String(row.teamId) === targetTeamFilter)
    .filter((row) => targetContractFilter === 'ALL' ? true : row.contractType === targetContractFilter)
    .filter((row) => targetAvailabilityFilter === 'ALL' ? true : row.availability === targetAvailabilityFilter)
    .filter((row) => row.age >= targetAgeMin && row.age <= targetAgeMax), [tradeTargets, targetPosFilter, targetTeamFilter, targetContractFilter, targetAvailabilityFilter, targetAgeMin, targetAgeMax]);
  const tradeFinderAnalysis = useMemo(() => buildTradeFinderAnalysis({
    userTeam,
    teams,
    userRoster: userTeam?.roster ?? [],
    leaguePlayers: teams.flatMap((t) => (t?.roster ?? []).map((p) => ({ ...p, teamId: t.id }))),
    cap: { capRoom: userTeam?.capRoom },
  }), [userTeam, teams]);
  const [finderFilter, setFinderFilter] = useState('all');
  const [selectedFrameworkId, setSelectedFrameworkId] = useState(null);
  const visibleIdeas = useMemo(() => (tradeFinderAnalysis.tradeIdeas ?? []).filter((idea) => {
    if (finderFilter === 'all') return true;
    if (finderFilter === 'team_need') return ['urgent_need', 'team_need'].includes(idea.needFitTag);
    if (finderFilter === 'starter_upgrade') return idea.roleFit === 'starter_upgrade';
    if (finderFilter === 'youth_upside') return idea.roleFit === 'youth_upside';
    if (finderFilter === 'fair_value') return idea.valueMatch === 'fair';
    // capImpact = incoming - outgoing salary: positive costs cap, negative frees it.
    if (finderFilter === 'cap_relief') return capCents(idea.capImpact ?? 0) < 0;
    if (finderFilter === 'high_confidence') return idea.confidence === 'high';
    if (finderFilter === 'needs_more_value') return idea.feasibilityLabel === 'needs_more_value';
    if (finderFilter === 'cap_safe') return isCapSafe(idea);
    if (finderFilter === 'long_shot') return idea.feasibilityLabel === 'long_shot';
    if (finderFilter === 'selected') return idea.id === selectedFrameworkId;
    if (finderFilter === 'avoid_risks') return (idea.riskFlags ?? []).length === 0;
    if (finderFilter === 'player_plus_pick') return idea.packageType === 'player_plus_pick';
    if (finderFilter === 'pick_included') return (idea.outgoingPickIds ?? []).length > 0;
    if (finderFilter === 'multi_asset') return (idea.packageAssetCount ?? 1) > 1;
    if (finderFilter === 'overpay_risk') return idea.feasibilityLabel === 'overpay_risk' || (idea.warnings ?? []).some((w) => String(w).toLowerCase().includes('overpay'));
    if (finderFilter === 'premium_pick') return (idea.outgoingAssets ?? []).some((a) => a.assetType === 'pick' && a.valueTier === 'premium');
    return true;
  }), [tradeFinderAnalysis.tradeIdeas, finderFilter, selectedFrameworkId]);


  const selectedFramework = useMemo(() => (tradeFinderAnalysis.tradeIdeas ?? []).find((idea) => idea.id === selectedFrameworkId) ?? null, [tradeFinderAnalysis.tradeIdeas, selectedFrameworkId]);

  const handleUseFramework = useCallback((idea) => {
    if (tradeLocked || breaksUserCap(idea)) return;
    setSelectedFrameworkId(idea.id);
    onOpenTradeCenter?.(buildFrameworkPayload(idea));
  }, [onOpenTradeCenter, tradeLocked]);

  // Incoming players belong to the current partner: a new partner starts empty.
  const selectPartner = (teamId, incoming = []) => {
    const kept = sameEntityId(teamId, selectedPartnerId) ? incomingPlayers : [];
    const nextIncoming = [...kept, ...incoming.filter((id) => !kept.some((keptId) => sameEntityId(keptId, id)))];
    setSelectedPartnerId(teamId);
    setIncomingPlayers(nextIncoming);
    return nextIncoming;
  };

  // Opening Builder unmounts this screen before its workspace-sync effect can
  // run, so the package has to travel with the call.
  const openPartnerInBuilder = (teamId, incoming = []) => {
    const targetPlayerIds = selectPartner(teamId, incoming);
    onOpenTradeCenter?.({ targetTeamId: teamId, targetPlayerIds, outgoingPlayerIds: outgoingPlayers, outgoingPickIds: outgoingPicks, source: 'tradeFinder' });
  };

  const askWhatTheyOffer = useCallback((partnerId = selectedPartnerId) => {
    const partner = teams.find((t) => sameEntityId(t.id, partnerId));
    if (!partner) {
      setHelperReason('Select a partner team before requesting an offer.');
      setHelperContext({ status: 'error', reasons: ['No trade partner selected.'] });
      return;
    }
    const partnerIntel = teamsWithIntel.find((t) => Number(t.id) === Number(partner.id))?.teamIntel ?? {};
    const outcome = buildAskOfferOutcome({ partnerTeam: partner, partnerIntel, outgoingValue });
    setSelectedPartnerId(partner.id);
    setIncomingPlayers(outcome.incomingPlayerIds ?? []);
    setHelperReason(outcome.helperReason);
    setHelperContext({
      status: outcome.status,
      partnerId: partner.id,
      offerPlayerId: outcome?.context?.candidateId ?? null,
      reasons: outcome.reasons ?? [],
    });
  }, [selectedPartnerId, teams, teamsWithIntel, outgoingValue]);

  const makeDealWork = (partnerId) => {
    const partner = teams.find((t) => sameEntityId(t.id, partnerId));
    if (!partner) return;
    selectPartner(partner.id);
    const theirRoster = [...(partner.roster ?? [])].sort((a, b) => (b.ovr ?? 0) - (a.ovr ?? 0));
    const incoming = incomingPlayers.map((id) => theirRoster.find((p) => sameEntityId(p.id, id))).filter(Boolean);
    const adjustment = buildCounterAdjustment({
      partnerTeam: teamsWithIntel.find((t) => sameEntityId(t.id, partner.id)) ?? partner,
      outgoingPlayers: selectedOutgoingPlayers,
      outgoingPicks: selectedOutgoingPicks,
      incomingPlayers: incoming,
      week,
    });

    if (adjustment.type === 'add_pick' && userPicks[0]) {
      setOutgoingPicks((prev) => prev.includes(userPicks[0].id) ? prev : [...prev, userPicks[0].id]);
    } else if (canonicalIdKey(adjustment.playerId) !== null) {
      setIncomingPlayers((prev) => prev.some(id => sameEntityId(id, adjustment.playerId)) ? prev : [...prev, adjustment.playerId]);
    }
    setHelperReason(adjustment.explain);
  };

  // A zero score is a tie: every position is fine and the first in list order would "win".
  const biggestNeed = tradeFinderAnalysis.summary?.biggestNeed;
  const biggestNeedLabel = biggestNeed?.needScore === 0 ? 'None pressing' : (biggestNeed?.pos ?? '—');
  const lockTitle = lockReason ?? undefined;

  return (
    <div className="fade-in" style={{ display: 'grid', gap: 12 }}>
      {tradeLocked ? (
        <div role="status" className="action-banner action-banner-warning" data-testid="trade-finder-lock-banner" style={{ cursor: 'default' }}>
          <span><strong>Trades are closed.</strong> {lockReason} You can still browse players and teams.</span>
        </div>
      ) : null}
      <Card className="card-premium">
        <CardHeader><CardTitle>Trade Finder</CardTitle></CardHeader>
        <CardContent style={{ display: 'grid', gap: 10 }}>
          <div className="card" style={{ padding: '10px 12px', display: 'grid', gap: 6 }}>
            <div style={{ fontWeight: 700 }}>Trade Snapshot</div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              Biggest Need: {biggestNeedLabel} · Strongest Surplus: {tradeFinderAnalysis.summary?.strongestSurplus?.pos ?? '—'} · Best Chip: {tradeFinderAnalysis.summary?.bestTradeChip?.name ?? '—'} · Top Target: {tradeFinderAnalysis.summary?.topTarget?.targetPlayerName ?? '—'}
            </div>
            {tradeFinderAnalysis.summary?.capWarning ? <Badge variant="destructive">{tradeFinderAnalysis.summary.capWarning}</Badge> : null}
          </div>
          <div className="card" style={{ padding: '10px 12px', display: 'grid', gap: 8 }}>
            <div style={{ fontWeight: 700 }}>Suggested Frameworks</div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {['all','team_need','starter_upgrade','youth_upside','fair_value','high_confidence','needs_more_value','cap_safe','long_shot','selected','cap_relief','avoid_risks','player_plus_pick','pick_included','multi_asset','overpay_risk','premium_pick'].map((f) => <button key={f} className={`standings-tab${finderFilter===f?' active':''}`} onClick={() => setFinderFilter(f)}>{formatTradeFilter(f)}</button>)}
            </div>
            {visibleIdeas.length === 0 ? (
              <div role="status" data-testid="trade-finder-empty" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--text-muted)' }}>
                <span>{finderFilter === 'all' ? 'No trade frameworks right now.' : 'No frameworks match this filter.'}</span>
                {finderFilter !== 'all' ? <Button className="btn" onClick={() => setFinderFilter('all')}>Show all</Button> : null}
              </div>
            ) : null}
            {/* One package can appear as both 1-for-1 and cap relief, so the id alone is not unique. */}
            {visibleIdeas.slice(0, 10).map((idea) => (
              <div key={`${idea.id}-${idea.packageType}`} style={{ border: '1px solid var(--hairline)', borderRadius: 8, padding: 8, display: 'grid', gap: 4 }}>
                <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 8 }}><strong>{idea.targetPos} {idea.targetPlayerName} ({idea.targetTeamAbbr})</strong><Badge variant="outline">Package score {idea.fitScore}</Badge></div>
                <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>Package: {formatPackageType(idea.packageType)} · Send: {idea.outgoingSummary}</div>
                <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{formatValueMatch(idea.valueMatch)} · {idea.capImpactLabel}{idea.projectedCapLabel ? ` · ${idea.projectedCapLabel}` : ''}</div>
                <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>OVR {idea.targetOVR} · Age {idea.targetAge ?? '—'} · Role: {formatRoleFit(idea.roleFit)}</div>
                <div style={{ fontSize: 12 }}>Confidence: <strong>{idea.confidence}</strong> · Feasibility: <strong>{formatFeasibility(idea.feasibilityLabel)}</strong></div>
                {Array.isArray(idea.confidenceReasons) && idea.confidenceReasons.length ? <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{idea.confidenceReasons.join(' · ')}</div> : null}
                <div style={{ fontSize: 12 }}>{formatAdvice(idea.recommendation)}: {idea.reason}</div>
                {Array.isArray(idea.warnings) && idea.warnings.length ? <div style={{ fontSize: 12, color: 'var(--warning)' }}>Warnings: {idea.warnings.join(' · ')}</div> : null}
                <TradeExplanationPanel idea={idea} />
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  <Button className="btn" onClick={() => onPlayerSelect?.(idea.targetPlayerId, buildTradeFinderProfileContext(idea, 'target'))}>Open Player</Button>
                  <Button className="btn" style={{ minHeight: 44 }} disabled={tradeLocked || breaksUserCap(idea)} title={lockTitle} onClick={() => handleUseFramework(idea)}>Use Framework</Button>
                </div>
                {breaksUserCap(idea) ? <div style={{ fontSize: 12, color: 'var(--warning)' }}>{overCapMessage(idea, userTeam?.capRoom)}</div> : null}
              </div>
            ))}
          </div>
          {selectedFramework ? <div className="card" style={{ padding: '10px 12px', display: 'grid', gap: 6 }}>
            <div style={{ fontWeight: 700 }}>Selected Framework</div>
            <div style={{ fontSize: 12 }}>{selectedFramework.targetPos} {selectedFramework.targetPlayerName} ({selectedFramework.targetTeamAbbr}) for {selectedFramework.outgoingSummary}</div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{formatValueMatch(selectedFramework.valueMatch)} · {selectedFramework.capImpactLabel} · {formatFeasibility(selectedFramework.feasibilityLabel)}</div>
            {selectedFramework.warnings?.length ? <div style={{ fontSize: 12, color: 'var(--warning)' }}>{selectedFramework.warnings.join(' · ')}</div> : null}
            <div><Button className="btn" style={{ minHeight: 44 }} disabled={tradeLocked || breaksUserCap(selectedFramework)} title={lockTitle} onClick={() => onOpenTradeCenter?.(buildFrameworkPayload(selectedFramework))}>Open Trade Center</Button></div>
          </div> : null}
          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>Select outgoing assets, rank partners, then open Builder with this exact context.</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%, 260px), 1fr))', gap: 10 }}>
            <div>
              <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>Outgoing Players</div>
              <div style={{ maxHeight: 250, overflow: 'auto', display: 'grid', gap: 6 }}>
                {userRoster.slice(0, 32).map((p) => (
                  <PlayerAssetRow key={p.id} p={p} selected={outgoingPlayers.some(id => sameEntityId(id, p.id))} onToggle={() => setOutgoingPlayers((prev) => prev.some(id => sameEntityId(id, p.id)) ? prev.filter((id) => !sameEntityId(id, p.id)) : [...prev, p.id])} />
                ))}
              </div>
            </div>
            <div>
              <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>Outgoing Picks</div>
              <div style={{ maxHeight: 250, overflow: 'auto', display: 'grid', gap: 4 }}>
                {userPicks.length === 0 && (
                  <div data-testid="trade-finder-no-tradable-picks" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    No tradable picks — used and past-season picks can't be traded.
                  </div>
                )}
                {userPicks.map((pk) => (
                  <button key={pk.id} onClick={() => setOutgoingPicks((prev) => prev.includes(pk.id) ? prev.filter((id) => id !== pk.id) : [...prev, pk.id])} style={{ textAlign: 'left', border: '1px solid var(--hairline)', background: outgoingPicks.includes(pk.id) ? 'var(--accent-muted)' : 'var(--surface)', borderRadius: 8, padding: '8px 10px' }}>
                    {getPickDraftYear(pk) ?? "Future"} R{pk.round} pick
                  </button>
                ))}
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      <Card className="card-premium">
        <CardHeader><CardTitle>Likely Trade Partners</CardTitle></CardHeader>
        <CardContent style={{ display: 'grid', gap: 8 }}>
          {partnerRanks.slice(0, 8).map((row) => (
            <div key={row.teamId} style={{ border: '1px solid var(--hairline)', borderRadius: 8, padding: 8, background: sameEntityId(selectedPartnerId, row.teamId) ? 'var(--accent-muted)' : 'var(--surface)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}><strong>{row.teamName}</strong><Badge variant="outline">Partner match {row.fitScore}</Badge></div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{formatDirection(row.direction)} · Record {(teams.find((t) => Number(t.id) === Number(row.teamId))?.wins ?? 0)}-{(teams.find((t) => Number(t.id) === Number(row.teamId))?.losses ?? 0)} · Need: {row.positionNeed} · Cap: {row.capAbility}</div>
              <div style={{ fontSize: 12 }}>{prefLabel[row.preference]}. {row.reasons[0] ?? 'Contextual fit available after selecting package.'}</div>
              <div style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
                <Button className="btn" disabled={tradeLocked} title={lockTitle} onClick={() => openPartnerInBuilder(row.teamId)}>Open in Builder</Button>
                <Button className="btn" disabled={tradeLocked} title={lockTitle} onClick={() => askWhatTheyOffer(row.teamId)}>Ask what they would offer</Button>
                <Button className="btn" disabled={tradeLocked} title={lockTitle} onClick={() => makeDealWork(row.teamId)}>Make this deal work</Button>
              </div>
            </div>
          ))}
        </CardContent>
      </Card>

      <Card className="card-premium">
        <CardHeader><CardTitle>Market Signals</CardTitle></CardHeader>
        <CardContent style={{ display: 'grid', gap: 8 }}>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {marketSignals.hotNeeds.map(([pos, count]) => <Badge key={pos} variant="outline">{pos} need: {count} teams</Badge>)}
            {!marketSignals.hotNeeds.length ? <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>No strong need cluster yet.</span> : null}
          </div>
          <div style={{ fontSize: 12 }}>
            <strong>Buyers:</strong> {marketSignals.buyers.map((t) => t.abbr).join(', ') || 'none flagged'} · <strong>Sellers:</strong> {marketSignals.sellers.map((t) => t.abbr).join(', ') || 'none flagged'}
          </div>
        </CardContent>
      </Card>

      <Card className="card-premium">
        <CardHeader><CardTitle>Trade Targets Browser</CardTitle></CardHeader>
        <CardContent style={{ display: 'grid', gap: 8 }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(130px,1fr))', gap: 6 }}>
            <select value={targetPosFilter} onChange={(e) => setTargetPosFilter(e.target.value)}>
              <option value="ALL">All positions</option>
              {Array.from(new Set(tradeTargets.map((r) => r.pos))).sort().map((pos) => <option key={pos} value={pos}>{pos}</option>)}
            </select>
            <select value={targetTeamFilter} onChange={(e) => setTargetTeamFilter(e.target.value)}>
              <option value="ALL">All teams</option>
              {Array.from(new Set(tradeTargets.map((r) => `${r.teamId}|${r.teamAbbr}`))).map((key) => {
                const [teamId, abbr] = key.split('|');
                return <option key={key} value={teamId}>{abbr}</option>;
              })}
            </select>
            <select value={targetContractFilter} onChange={(e) => setTargetContractFilter(e.target.value)}>
              <option value="ALL">All contracts</option>
              <option value="expiring">Expiring</option>
              <option value="cheap">Cheap</option>
              <option value="mid">Mid</option>
              <option value="premium">Premium</option>
            </select>
            <select value={targetAvailabilityFilter} onChange={(e) => setTargetAvailabilityFilter(e.target.value)}>
              <option value="ALL">All availability</option>
              <option value="block">Trade block</option>
              <option value="available">Available</option>
              <option value="expendable">Expendable</option>
              <option value="normal">Normal</option>
            </select>
            <label style={{ fontSize: 11, color: 'var(--text-muted)' }}>Age min
              <input type="number" min={20} max={38} value={targetAgeMin} onChange={(e) => setTargetAgeMin(Number(e.target.value || 20))} style={{ width: '100%' }} />
            </label>
            <label style={{ fontSize: 11, color: 'var(--text-muted)' }}>Age max
              <input type="number" min={20} max={40} value={targetAgeMax} onChange={(e) => setTargetAgeMax(Number(e.target.value || 40))} style={{ width: '100%' }} />
            </label>
          </div>
          <div style={{ maxHeight: 320, overflow: 'auto', display: 'grid', gap: 6 }}>
            {filteredTargets.slice(0, 80).map((row) => (
              <div key={row.id} style={{ border: '1px solid var(--hairline)', borderRadius: 8, padding: '7px 8px', display: 'grid', gap: 3 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6, alignItems: 'center' }}>
                  <strong style={{ fontSize: 13 }}>{row.pos} {row.name}</strong>
                  <Badge variant="outline">{row.teamAbbr}</Badge>
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  Age {row.age} · OVR {row.ovr} / POT {row.pot} · ${row.annual.toFixed(1)}M · {row.years}y · {row.availability}
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{row.fitHint}</div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <Button className="btn" disabled={tradeLocked} title={lockTitle} onClick={() => openPartnerInBuilder(row.teamId, [row.playerId])}>Prefill in Builder</Button>
                  <Button className="btn" onClick={() => onPlayerSelect?.(row.playerId)}>Player</Button>
                </div>
              </div>
            ))}
            {!filteredTargets.length ? <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>No targets match these filters.</div> : null}
          </div>
        </CardContent>
      </Card>

      {helperContext && (
        <Card className="card-premium">
          <CardHeader><CardTitle>Offer response</CardTitle></CardHeader>
          <CardContent style={{ display: 'grid', gap: 8 }}>
            <div style={{ fontSize: 12, color: helperContext.status === 'ok' ? 'var(--text)' : 'var(--warning)' }}>{helperReason}</div>
            <ul style={{ margin: 0, paddingLeft: 16, display: 'grid', gap: 4, color: 'var(--text-muted)', fontSize: 12 }}>
              {(helperContext.reasons ?? []).map((reason) => <li key={reason}>{reason}</li>)}
            </ul>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <Button className="btn btn-primary" disabled={tradeLocked} title={lockTitle} onClick={() => onOpenTradeCenter?.()}>Open in Builder</Button>
              <Button className="btn" disabled={tradeLocked} title={lockTitle} onClick={() => askWhatTheyOffer(helperContext.partnerId)}>Refresh offer</Button>
            </div>
          </CardContent>
        </Card>
      )}

      {selectedPartner && (
        <Card className="card-premium">
          <CardHeader><CardTitle>Active Package vs {selectedPartner.abbr}</CardTitle></CardHeader>
          <CardContent style={{ display: 'grid', gap: 8 }}>
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>Incoming players</div>
            <div style={{ display: 'grid', gap: 4, maxHeight: 180, overflow: 'auto' }}>
              {(selectedPartner.roster ?? []).slice(0, 28).map((p) => (
                <button key={p.id} onClick={() => setIncomingPlayers((prev) => prev.some(id => sameEntityId(id, p.id)) ? prev.filter((id) => !sameEntityId(id, p.id)) : [...prev, p.id])} style={{ textAlign: 'left', border: '1px solid var(--hairline)', background: incomingPlayers.some(id => sameEntityId(id, p.id)) ? 'var(--accent-muted)' : 'var(--surface)', borderRadius: 8, padding: '8px 10px' }}>
                  <span onClick={(e) => { e.stopPropagation(); onPlayerSelect?.(p.id); }}>{p.pos} {p.name}</span> · OVR {p.ovr} · Age {p.age}
                </button>
              ))}
            </div>
            {helperReason ? <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>Package note: {helperReason}</div> : null}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
