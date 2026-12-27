import { sameEntityId } from '../../core/referenceIntegrity.js';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import TradeFinder from './TradeFinder.jsx';
import TradeCenter from './TradeCenter.jsx';
import TradeBlockPanel from './TradeBlockPanel.jsx';
import { computeTeamNeedsSummary } from '../utils/marketSignals.js';
import { mergeTradeWorkspaceState } from '../utils/tradeWorkspaceState.js';
import { buildTeamIntelligence } from '../utils/teamIntelligence.js';
import { ScreenHeader, SectionCard, StickySubnav } from './ScreenSystem.jsx';
import { getStickyTopOffset } from '../utils/screenSystem.js';
import { Badge } from '@/components/ui/badge';
import { buildIncomingOfferPresentation } from '../utils/tradeOfferPresentation.js';
import { buildNewsDeskModel } from '../utils/newsDesk.js';
import LeagueActivityLog from './LeagueActivityLog.jsx';
import { deriveTeamCapSnapshot, formatMoneyM } from '../utils/numberFormatting.js';

const VIEWS = ['Activity', 'Block', 'Finder', 'Builder', 'Offers', 'Summary'];

export default function TradeWorkspace({ league, actions, onPlayerSelect, onNavigate = null, onTeamSelect = null, initialView = 'Finder', initialPartnerTeamId = null }) {
  const normalizedInitialView = typeof initialView === 'string' && initialView.includes(':')
    ? (initialView.split(':')[1] || 'Finder')
    : initialView;
  const safeInitialView = VIEWS.includes(normalizedInitialView) ? normalizedInitialView : 'Finder';
  const [view, setView] = useState(safeInitialView);
  const [workspace, setWorkspace] = useState({
    partnerTeamId: null,
    outgoingPlayerIds: [],
    outgoingPickIds: [],
    incomingPlayerIds: [],
    helperReason: '',
    helperContext: null,
  });

  const handleWorkspaceChange = useCallback((patch) => {
    setWorkspace((prev) => mergeTradeWorkspaceState(prev, patch));
  }, []);

  // Trade Finder hands over a full package; Builder must open with exactly that.
  const openBuilderWithPackage = useCallback((payload = null) => {
    if (payload?.targetTeamId != null) {
      setWorkspace((prev) => ({
        partnerTeamId: Number(payload.targetTeamId),
        outgoingPlayerIds: payload.outgoingPlayerIds ?? [],
        outgoingPickIds: payload.outgoingPickIds ?? [],
        incomingPlayerIds: payload.targetPlayerIds ?? [],
        helperReason: '',
        helperContext: sameEntityId(prev.partnerTeamId, payload.targetTeamId) ? prev.helperContext : null,
      }));
    }
    setView('Builder');
  }, []);

  const myTeam = useMemo(
    () => (league?.teams ?? []).find((t) => Number(t.id) === Number(league?.userTeamId)),
    [league?.teams, league?.userTeamId],
  );
  const partnerTeam = useMemo(
    () => (league?.teams ?? []).find((t) => sameEntityId(t.id, workspace.partnerTeamId)),
    [league?.teams, workspace.partnerTeamId],
  );
  // Baseline cap snapshots (canonical worker fields; "—" when unavailable).
  // Trade previews keep their projected deltas separately in TradeCenter.
  const myCap = useMemo(() => deriveTeamCapSnapshot(myTeam), [myTeam]);
  const partnerCap = useMemo(() => deriveTeamCapSnapshot(partnerTeam), [partnerTeam]);
  const partnerNeeds = useMemo(() => partnerTeam ? computeTeamNeedsSummary(partnerTeam) : null, [partnerTeam]);
  const partnerIntel = useMemo(() => partnerTeam ? buildTeamIntelligence(partnerTeam, { week: league?.week ?? 1 }) : null, [partnerTeam, league?.week]);
  const incomingOffers = Array.isArray(league?.incomingTradeOffers) ? league.incomingTradeOffers : [];
  const offerSummaries = useMemo(
    () => incomingOffers.map((offer) => ({ offer, summary: buildIncomingOfferPresentation({ offer, league, userTeamId: league?.userTeamId }) })),
    [incomingOffers, league],
  );
  const marketTransactions = useMemo(() => {
    const desk = buildNewsDeskModel(league, { segment: 'transactions', limit: 80 });
    return (desk.transactions ?? []).slice(0, 6);
  }, [league]);

  useEffect(() => {
    if (!safeInitialView) return;
    setView(safeInitialView);
  }, [safeInitialView]);

  useEffect(() => {
    if (initialPartnerTeamId == null) return;
    setWorkspace((prev) => mergeTradeWorkspaceState(prev, {
      partnerTeamId: Number(initialPartnerTeamId),
      ...(sameEntityId(prev.partnerTeamId, initialPartnerTeamId) ? {} : { incomingPlayerIds: [] }),
    }));
  }, [initialPartnerTeamId]);

  return (
    <div className="trade-workspace app-screen-stack" style={{ '--screen-sticky-top': getStickyTopOffset('default') }}>
      <ScreenHeader
        title="Trade Workspace"
        subtitle="Finder, Builder, block, and summary with one shared trade context."
        metadata={[
          { label: 'Record', value: `${myTeam?.wins ?? 0}-${myTeam?.losses ?? 0}` },
          { label: 'Cap', value: formatMoneyM(myCap.capRoom) },
          { label: 'Partner', value: partnerTeam?.abbr ?? 'None' },
        ]}
      />
      <StickySubnav title="Trade views">
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <button className="btn btn-secondary" onClick={() => onNavigate?.('Team')}>Back to Team</button>
          {VIEWS.map((v) => (
            <button key={v} className={`standings-tab${view === v ? ' active' : ''}`} onClick={() => setView(v)}>{v}</button>
          ))}
        </div>
      </StickySubnav>
      <SectionCard title="Main trade path" subtitle="Fast workflow for every negotiation.">
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, fontSize: 'var(--text-xs)' }}>
          <Badge variant={view === 'Finder' ? 'default' : 'outline'}>1) Identify partner</Badge>
          <Badge variant={view === 'Builder' ? 'default' : 'outline'}>2) Compare assets</Badge>
          <Badge variant={view === 'Builder' ? 'default' : 'outline'}>3) Propose package</Badge>
          <Badge variant={view === 'Offers' ? 'default' : 'outline'}>4) Review response</Badge>
        </div>
      </SectionCard>

      {view === 'Activity' && (
        <SectionCard title="League activity" subtitle="Signings, trades, draft picks, releases, and retirements across your save.">
          <LeagueActivityLog league={league} actions={actions} onPlayerSelect={onPlayerSelect} onTeamSelect={onTeamSelect} />
        </SectionCard>
      )}

      {view === 'Finder' && (
        <>
          <TradeFinder
            league={league}
            actions={actions}
            onPlayerSelect={onPlayerSelect}
            workspace={workspace}
            onWorkspaceChange={handleWorkspaceChange}
            onOpenTradeCenter={openBuilderWithPackage}
          />
          <SectionCard title="Recent Market Activity" subtitle="Use live league deals to pick your next call list.">
            <div style={{ display: 'grid', gap: 7 }}>
              {marketTransactions.map((item, idx) => (
                <div key={item?.id ?? idx} style={{ border: '1px solid var(--hairline)', borderRadius: 8, padding: '8px 10px', display: 'grid', gap: 4 }}>
                  <strong style={{ fontSize: 13 }}>{item?.headline ?? 'League move'}</strong>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{item?.body ?? 'No detail available.'}</div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button className="btn btn-sm" onClick={() => setView('Builder')}>Open Builder</button>
                  </div>
                </div>
              ))}
              {!marketTransactions.length ? <div style={{ color: 'var(--text-muted)', fontSize: 12 }}>No recent transaction signals yet.</div> : null}
            </div>
          </SectionCard>
        </>
      )}

      {view === 'Builder' && (
        <TradeCenter
          league={league}
          actions={actions}
          initialTradeContext={workspace}
          onTradeContextChange={handleWorkspaceChange}
        />
      )}

      {view === 'Block' && (
        <SectionCard title="Trading Block" subtitle="Mark who you are willing to move before entering builder negotiations.">
          <TradeBlockPanel roster={myTeam?.roster ?? []} onRemove={(playerId) => actions?.toggleTradeBlock?.(playerId, myTeam?.id)} />
        </SectionCard>
      )}

      {view === 'Offers' && (
        <SectionCard title="Incoming Offers" subtitle="Review active trade calls and jump into Builder fast.">
          {!incomingOffers.length ? (
            <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', display: 'grid', gap: 6 }}>
              <div>No offers right now. Open Finder to target a partner team, then request a counter package.</div>
              <div style={{ fontSize: 'var(--text-xs)' }}>
                Next step: start in <strong>Finder</strong>, shortlist 2-3 partners, then move to <strong>Builder</strong> when one responds.
              </div>
              <button className="btn" style={{ width: 'fit-content' }} onClick={() => setView('Finder')}>Go to Finder</button>
            </div>
          ) : (
            <div style={{ display: 'grid', gap: 8 }}>
              {offerSummaries.slice(0, 8).map(({ offer, summary }, idx) => (
                <div key={offer?.id ?? idx} className="card" style={{ padding: 'var(--space-3)', display: 'grid', gap: 7 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                    <div style={{ fontWeight: 700 }}>Offer from {offer?.offeringTeamAbbr ?? offer?.offeringTeamName ?? `Team ${offer?.offeringTeamId ?? '—'}`}</div>
                    <Badge variant={offer?.urgency === 'high' ? 'destructive' : 'outline'}>{offer?.urgency ?? 'standard'}</Badge>
                  </div>
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                    Expires after week {offer?.expiresAfterWeek ?? '—'} · Sending {(offer?.offering?.playerIds ?? []).length} player(s), requesting {(offer?.receiving?.playerIds ?? []).length} player(s)
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                    <Badge variant="secondary">AI assets {(offer?.offering?.playerIds ?? []).length + (offer?.offering?.pickIds ?? []).length}</Badge>
                    <Badge variant="secondary">Your assets {(offer?.receiving?.playerIds ?? []).length + (offer?.receiving?.pickIds ?? []).length}</Badge>
                  </div>
                  <div style={{ fontSize: 'var(--text-xs)' }}>
                    <strong>You receive:</strong> {[...summary.receive.players, ...summary.receive.picks].slice(0, 3).map((item) => item.label).join(', ') || 'No assets listed'}
                  </div>
                  <div style={{ fontSize: 'var(--text-xs)' }}>
                    <strong>You send:</strong> {[...summary.give.players, ...summary.give.picks].slice(0, 3).map((item) => item.label).join(', ') || 'No assets listed'}
                  </div>
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                    {offer?.reason || summary?.recommendation || 'No scouting reason provided.'}
                  </div>
                  <button className="btn" style={{ marginTop: 2 }} onClick={() => setView('Builder')}>Open Builder</button>
                </div>
              ))}
            </div>
          )}
        </SectionCard>
      )}

      {view === 'Summary' && (
        <SectionCard title="Front Office Summary" subtitle="Live trade context from Finder + Builder.">
          <div style={{ color: 'var(--text-muted)', fontSize: 'var(--text-sm)' }}>
            Decision support for your current package and partner.
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(180px,1fr))', gap: 10 }}>
            <div className="stat-box"><div className="stat-label">Record</div><div className="stat-value-large">{myTeam?.wins ?? 0}-{myTeam?.losses ?? 0}</div></div>
            <div className="stat-box"><div className="stat-label">Cap Room</div><div className="stat-value-large" data-testid="trade-summary-cap-room">{formatMoneyM(myCap.capRoom)}</div></div>
            <div className="stat-box"><div className="stat-label">Working Partner</div><div className="stat-value-large">{partnerTeam?.abbr ?? '—'}</div></div>
          </div>
          <div className="card" style={{ padding: 'var(--space-3)' }}>
            <div style={{ fontWeight: 700, marginBottom: 4 }}>Live Package</div>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
              Sending {workspace.outgoingPlayerIds.length} player(s) + {workspace.outgoingPickIds.length} pick(s), targeting {workspace.incomingPlayerIds.length} player(s).
            </div>
            {workspace.helperReason ? <div style={{ marginTop: 6, fontSize: 'var(--text-xs)' }}>{workspace.helperReason}</div> : null}
          </div>
          {partnerTeam && (
            <div className="card" style={{ padding: 'var(--space-3)', display: 'grid', gap: 4 }}>
              <div style={{ fontWeight: 700 }}>{partnerTeam.name} context</div>
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                {partnerTeam.wins ?? 0}-{partnerTeam.losses ?? 0}{partnerTeam.ties ? `-${partnerTeam.ties}` : ''} · {partnerIntel?.direction ?? 'balanced'} · cap {formatMoneyM(partnerCap.capRoom)}
              </div>
              <div style={{ fontSize: 'var(--text-xs)' }}>Needs now: {(partnerIntel?.needsNow?.slice(0, 3) ?? []).map((n) => n.pos).join(', ') || 'No urgent needs flagged'}.</div>
              <div style={{ fontSize: 'var(--text-xs)' }}>Surplus groups: {(partnerNeeds?.surplus?.slice(0, 3) ?? []).join(', ') || 'No surplus flagged'}.</div>
            </div>
          )}
        </SectionCard>
      )}
    </div>
  );
}
