import React, { useEffect, useMemo, useState } from 'react';
import Roster from './Roster.jsx';
import ContractCenter from './ContractCenter.jsx';
import SectionSubnav from './SectionSubnav.jsx';
import InjuryReport from './InjuryReport.jsx';
import LineupCommandCenter from './LineupCommandCenter.jsx';
import { SectionCard, CtaRow, StatusChip, CompactListRow, HeroCard, StatStrip, SectionHeader, CompactInsightCard } from './ScreenSystem.jsx';
import { derivePlayerContractFinancials } from '../utils/contractFormatting.js';
import { deriveTeamCapSnapshot, formatMoneyM } from '../utils/numberFormatting.js';
import { summarizeRosterDevelopment } from '../utils/playerDevelopmentSignals.js';
import { TeamIdentityBadge } from './HQVisuals.jsx';
import { buildStaffPhilosophySummary } from '../../core/staff/staffPhilosophy.js';
import { buildGameDayReadinessModel } from '../utils/gameDayReadinessModel.js';
import { getNextUserGame, getPreviousUserGame } from '../utils/userWeeklyGames.js';
import FranchiseLegacyView from './FranchiseLegacyView.jsx';
import { getPlayerRookieLockout } from '../utils/rookieLockoutView.js';
import { formatPhase } from '../utils/displayLabels.js';

export const TEAM_SECTIONS = ['Lineup', 'Overview', 'Roster / Depth', 'Contracts', 'Development', 'Injuries'];
const CRITICAL_POSITION_MIN = { QB: 2, RB: 3, WR: 5, TE: 3, OL: 8, DL: 8, LB: 6, CB: 5, S: 4, K: 1, P: 1 };

function normalizeSection(section) {
  if (typeof section !== 'string') return 'Lineup';
  return TEAM_SECTIONS.find((entry) => entry.toLowerCase() === section.toLowerCase()) ?? 'Lineup';
}

function getGameId(game) {
  return game?.id ?? game?.gameId ?? game?.gid ?? null;
}

function getPositionGroupPressure(roster = []) {
  const byPos = new Map();
  for (const player of roster) {
    const pos = String(player?.pos ?? player?.position ?? 'UNK').toUpperCase();
    if (!byPos.has(pos)) byPos.set(pos, { pos, total: 0, injured: 0, starterHealthy: false });
    const row = byPos.get(pos);
    row.total += 1;
    const injured = Number(player?.injury?.gamesRemaining ?? player?.injuryWeeksRemaining ?? 0) > 0;
    if (injured) row.injured += 1;
    const depthOrder = Number(player?.depthChart?.order ?? player?.depthOrder ?? 99);
    if (depthOrder === 1 && !injured) row.starterHealthy = true;
  }
  return [...byPos.values()]
    .map((row) => {
      const min = CRITICAL_POSITION_MIN[row.pos] ?? 2;
      const healthy = row.total - row.injured;
      const thin = healthy < min;
      const starterGap = !row.starterHealthy && row.total > 0;
      const severity = thin && starterGap ? 3 : thin ? 2 : starterGap ? 1 : 0;
      return { ...row, healthy, thin, starterGap, severity };
    })
    .filter((row) => row.severity > 0)
    .sort((a, b) => b.severity - a.severity || a.healthy - b.healthy)
    .slice(0, 3);
}

function makeMatchupLabel(game, team, currentSeason) {
  if (!game || !team) return '—';
  const homeId = Number(game.homeId ?? game.home);
  const isHome = homeId === Number(team.id);
  const oppAbbr = game?.opp?.abbr ?? (isHome ? game.awayAbbr : game.homeAbbr) ?? 'Team';
  const historicalSeason = Number.isFinite(Number(game?.season)) && Number(game.season) !== Number(currentSeason)
    ? `${game.season} ` : '';
  return `${isHome ? 'vs' : '@'} ${oppAbbr} · ${historicalSeason}Week ${game.week ?? '—'}`;
}

export default function TeamHub({ league, actions, onOpenGameDetail, onPlayerSelect, onNavigate = null, initialSection = 'Lineup' }) {
  const [subtab, setSubtab] = useState(() => normalizeSection(initialSection));
  const [rosterMode, setRosterMode] = useState('roster');
  const team = useMemo(() => (league?.teams ?? []).find((t) => Number(t.id) === Number(league?.userTeamId)) ?? null, [league]);
  const roster = Array.isArray(team?.roster) ? team.roster : [];
  const tradeRequests = Array.isArray(team?.tradeRequestAlerts) ? team.tradeRequestAlerts : [];
  const capSnapshot = deriveTeamCapSnapshot(team);

  const expiringPlayers = useMemo(() => roster.filter((p) => Number(derivePlayerContractFinancials(p).yearsRemaining ?? 0) <= 1), [roster]);
  const injuredPlayers = useMemo(() => roster.filter((p) => Number(p?.injury?.gamesRemaining ?? p?.injuryWeeksRemaining ?? 0) > 0), [roster]);
  const developmentSummary = useMemo(() => summarizeRosterDevelopment(roster, new Map()), [roster]);
  const pressureGroups = useMemo(() => getPositionGroupPressure(roster), [roster]);
  const staffPhilosophy = useMemo(() => buildStaffPhilosophySummary(team ?? {}), [team]);
  const gameDayReadiness = useMemo(
    () => buildGameDayReadinessModel({ roster, teamId: team?.id }),
    [roster, team?.id],
  );

  useEffect(() => {
    const next = normalizeSection(initialSection);
    setSubtab(next);
    if (next === 'Roster / Depth') setRosterMode('depth');
  }, [initialSection]);

  const latestGame = useMemo(() => getPreviousUserGame(league), [league]);
  const upcomingGame = useMemo(() => getNextUserGame(league), [league]);

  // Memoize initialState objects so Roster's prop-sync effects receive a stable
  // reference across parent re-renders (prevents the cascade where a new object
  // literal triggers the effect even when view/filter values haven't changed).
  // Keys are `view` / `filter` as expected by normalizeInitialRosterState.
  const rosterTableInitialState = useMemo(
    () => ({ view: rosterMode === 'depth' ? 'depth' : 'table', filter: 'ALL' }),
    [rosterMode],
  );
  const rosterDevInitialState = useMemo(() => ({ view: 'table', filter: 'DEVELOPMENT' }), []);

  const urgentActions = useMemo(() => {
    const flags = [];
    if (capSnapshot.capRoom != null && capSnapshot.capRoom < 10) flags.push({ tone: 'danger', label: `Cap room low (${formatMoneyM(capSnapshot.capRoom)})`, target: 'Financials' });
    if (expiringPlayers.length > 8) flags.push({ tone: 'warning', label: `${expiringPlayers.length} contracts need attention`, target: 'Contracts' });
    if (injuredPlayers.length > 0) flags.push({ tone: 'warning', label: `${injuredPlayers.length} injured players impact depth`, target: 'Injuries' });
    if (pressureGroups.length > 0) flags.push({ tone: 'warning', label: `${pressureGroups.length} position groups under pressure`, target: 'Roster / Depth' });
    if (roster.length > 53 && league?.phase === 'preseason') flags.push({ tone: 'danger', label: `Roster cutdown required (${roster.length}/53)`, target: 'Roster / Depth' });
    return flags.slice(0, 3);
  }, [capSnapshot.capRoom, expiringPlayers.length, injuredPlayers.length, pressureGroups.length, roster.length, league?.phase]);
  const blockingIssues = useMemo(() => pressureGroups.filter((group) => group.severity >= 2), [pressureGroups]);

  return (
    <div className={`app-screen-stack team-hub-mobile-surface pfgm-density-surface ${subtab === 'Lineup' ? 'team-hub--lineup' : ''}`}>
      {subtab !== 'Lineup' && <HeroCard
        eyebrow={`${league?.year ?? 'Season'} · Week ${league?.week ?? '—'} · ${formatPhase(league?.phase, 'Regular Season')}`}
        title="Lineup Check Before Kickoff"
        subtitle={`${team?.name ?? 'Team'} · ${team?.wins ?? 0}-${team?.losses ?? 0}${team?.ties ? `-${team.ties}` : ''}`}
        rightMeta={<StatusChip label={gameDayReadiness.status === 'ready' ? 'Ready' : `${gameDayReadiness.unavailableCount} unavailable`} tone={gameDayReadiness.status === 'ready' ? 'ok' : 'warning'} />}
      >
        <div className="team-hub-lineup-frame" data-testid="team-hub-gameday-readiness">
          <TeamIdentityBadge team={team} size={44} emphasize />
          <div>
            <strong>{gameDayReadiness.blockingLineupIssue ? 'Lineup action required' : `${gameDayReadiness.availableCount} available · ${gameDayReadiness.unavailableCount} unavailable`}</strong>
            <small>{gameDayReadiness.unavailableStarterCount
              ? `${gameDayReadiness.unavailableStarterCount} starter${gameDayReadiness.unavailableStarterCount === 1 ? '' : 's'} unavailable: ${gameDayReadiness.unavailableStarters.map((player) => `${player.position} ${player.name}`).join(', ')}`
              : 'No unavailable starters detected.'}</small>
          </div>
          {gameDayReadiness.blockingLineupIssue && (
            <button type="button" className="btn btn-sm btn-secondary" onClick={() => setSubtab('Lineup')}>
              Review lineup
            </button>
          )}
        </div>
        <div className="app-hero-summary-grid">
          <div><span>Last game</span><strong>{latestGame ? makeMatchupLabel(latestGame, team, league?.year) : 'No completed game yet'}</strong></div>
          <div><span>Next game</span><strong>{upcomingGame ? makeMatchupLabel(upcomingGame, team, league?.year) : 'No upcoming matchup'}</strong></div>
        </div>
      </HeroCard>}

      {subtab === 'Lineup' && <SectionHeader title={`${team?.name ?? 'Team'} · Lineup`} subtitle={`Week ${league?.week ?? '—'} · ${upcomingGame ? makeMatchupLabel(upcomingGame, team, league?.year) : 'Set your starters'}`} />}
      <SectionSubnav items={TEAM_SECTIONS} activeItem={subtab} onChange={setSubtab} sticky />

      {subtab === 'Lineup' && (
        <LineupCommandCenter
          league={league}
          team={team}
          roster={roster}
          actions={actions}
          onPlayerSelect={onPlayerSelect}
          onNavigate={onNavigate}
        />
      )}

      {subtab === 'Overview' && (
        <div className="app-screen-stack">
          <SectionHeader eyebrow="Operations" title="Roster Status" subtitle="High-impact team signals." />
          <StatStrip items={[
            { label: 'Cap Room', value: formatMoneyM(capSnapshot.capRoom), tone: capSnapshot.capRoom == null ? 'neutral' : capSnapshot.capRoom < 10 ? 'warning' : 'ok' },
            { label: 'Roster', value: `${roster.length}/53`, tone: roster.length > 53 ? 'danger' : 'neutral' },
            { label: 'Expiring', value: `${expiringPlayers.length}`, tone: expiringPlayers.length > 8 ? 'warning' : 'neutral' },
            { label: 'Development', value: `+${developmentSummary.rising.length} / -${developmentSummary.slipping.length}`, tone: 'team' },
          ]} />

          <SectionCard title="Priority queue" subtitle="Top actions to keep operations healthy." variant="compact">
            {urgentActions.length > 0 ? urgentActions.map((item) => (
              <CompactInsightCard
                key={item.label}
                title={item.label}
                tone={item.tone}
                ctaLabel="Open"
                onCta={() => setSubtab(item.target)}
              />
            )) : <CompactInsightCard title="No urgent team issues" subtitle="Use this week to improve depth and scouting." tone="info" ctaLabel="Open Roster" onCta={() => setSubtab('Roster / Depth')} />}
          </SectionCard>

          {tradeRequests.length > 0 && <SectionCard title="Player trade requests" subtitle="Respond to pending player decisions." variant="compact">
            {tradeRequests.map((request) => {
              // ROOKIE_LOCKOUT: a locked rookie cannot be extended, so an
              // extension offer cannot settle his request (the worker refuses it).
              const requestPlayer = roster.find((p) => String(p?.id) === String(request.playerId)) ?? null;
              const rookieLock = getPlayerRookieLockout(requestPlayer ?? { name: request.playerName }, league?.phase);
              return <article key={request.playerId} data-testid={`trade-request-alert-${request.playerId}`} className="app-row-stack">
              <strong>{request.playerName} · {request.pos} · {request.ovr} OVR</strong>
              <p>Reason: {String(request.reason ?? 'undisclosed').replaceAll('_', ' ')}{request.stonewalledWeeks > 0 ? ` · ${request.stonewalledWeeks} weeks unresolved` : ''}</p>
              {request.stonewalledWeeks >= 4 && <StatusChip label="Locker room morale at risk" tone="warning" />}
              <CtaRow actions={[
                { label: 'Honor — List on Block', compact: true, disabled: typeof actions?.honorTradeRequest !== 'function', onClick: () => actions?.honorTradeRequest?.(request.playerId) },
                {
                  label: 'Offer Extension',
                  compact: true,
                  disabled: typeof actions?.offerExtensionToWithdraw !== 'function' || rookieLock.locked,
                  title: rookieLock.locked ? rookieLock.message ?? undefined : undefined,
                  testId: `trade-request-offer-extension-${request.playerId}`,
                  onClick: () => { if (!rookieLock.locked) actions?.offerExtensionToWithdraw?.(request.playerId); },
                },
                { label: 'Stonewall', compact: true, disabled: typeof actions?.stonewallTradeRequest !== 'function', onClick: () => actions?.stonewallTradeRequest?.(request.playerId) },
              ]} />
              {rookieLock.locked ? <p data-testid={`trade-request-rookie-lockout-${request.playerId}`} style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{rookieLock.message}</p> : null}
            </article>;
            })}
          </SectionCard>}

          <SectionCard title="Position pressure" subtitle="Where your depth chart is currently stressed." variant="compact">
            <div className="app-row-stack">
              {pressureGroups.length === 0 ? <CompactInsightCard title="No major weak spots" subtitle="Current healthy depth clears critical thresholds." tone="ok" /> : pressureGroups.map((group) => (
                <CompactListRow
                  key={group.pos}
                  title={group.pos}
                  subtitle={`${group.healthy}/${group.total} healthy · ${group.starterGap ? 'starter unavailable' : 'starter active'}`}
                  meta={<StatusChip label={group.thin ? 'Thin' : 'Watch'} tone={group.thin ? 'warning' : 'info'} />}
                >
                  <button type="button" className="btn btn-sm btn-secondary" onClick={() => setSubtab('Roster / Depth')}>Open depth</button>
                </CompactListRow>
              ))}
            </div>
          </SectionCard>


          <SectionCard title="Staff philosophy" subtitle="Read-only coaching identity snapshot." variant="compact">
            <div className="app-row-stack">
              <CompactListRow
                title={staffPhilosophy.headCoachName}
                subtitle={`${staffPhilosophy.offensiveLabel} · ${staffPhilosophy.defensiveLabel}`}
                meta={<StatusChip label="Read-only" tone="info" />}
              />
              <CompactInsightCard
                title={staffPhilosophy.traitLabels.length ? staffPhilosophy.traitLabels.join(' · ') : 'No tagged traits'}
                subtitle={staffPhilosophy.flavor}
                tone="team"
              />
            </div>
          </SectionCard>

          <SectionCard title="Game context" variant="compact">
            <CtaRow actions={[
              { label: 'Open last result', compact: true, onClick: () => { const gameId = getGameId(latestGame); if (gameId != null) onOpenGameDetail?.(gameId, 'Team'); } },
              { label: 'Open next matchup', compact: true, onClick: () => { const gameId = getGameId(upcomingGame); if (gameId != null) onOpenGameDetail?.(gameId, 'Team'); } },
              { label: 'Free Agency', compact: true, onClick: () => onNavigate?.('Free Agency') },
            ]} />
          </SectionCard>
          <details>
            <summary>Franchise Legacy</summary>
            <FranchiseLegacyView
              ringOfHonor={league?.ringOfHonor ?? []}
              allTimeLeaders={league?.allTimeLeaders}
              pendingRohCandidates={league?.pendingRohCandidates ?? []}
              retiredNumbers={league?.retiredNumbers ?? []}
              retiredNumberDisplay={league?.retiredNumberDisplay ?? []}
              awardHistory={league?.awardHistory ?? []}
              onInduct={(playerId, teamId) => actions?.inductRingOfHonor?.({ playerId, teamId })}
              onRetireNumber={(playerId) => actions?.retireJerseyNumber?.({ teamId: team?.id, playerId })}
            />
          </details>
        </div>
      )}

      {subtab === 'Roster / Depth' && (
        <div className="app-screen-stack">
          <SectionCard title="Weekly lineup decisions" subtitle="Confirm starters, depth insurance, and injury contingencies." variant="compact">
            {gameDayReadiness.blockingLineupIssue ? (
              <div className="team-hub-alert-list" data-testid="team-hub-unavailable-starters">
                <div className="team-hub-alert">
                  <div>
                    <strong>{gameDayReadiness.unavailableStarterCount} starters unavailable</strong>
                    <span>Game-day availability requires lineup review.</span>
                  </div>
                  <StatusChip label="Action required" tone="warning" />
                </div>
                {gameDayReadiness.unavailableStarters.map((player) => (
                  <div key={player.id} className="team-hub-alert">
                    <div>
                      <strong>{player.position} {player.name}</strong>
                      <span>Unavailable for game day</span>
                    </div>
                    <StatusChip label="Unavailable" tone="warning" />
                  </div>
                ))}
              </div>
            ) : blockingIssues.length > 0 ? (
              <div className="team-hub-alert-list">
                {blockingIssues.map((issue) => (
                  <div key={issue.pos} className="team-hub-alert">
                    <div>
                      <strong>{issue.pos} pressure</strong>
                      <span>{issue.healthy}/{issue.total} healthy · {issue.starterGap ? 'Starter out' : 'Depth thin'}</span>
                    </div>
                    <StatusChip label={issue.starterGap ? 'Starter missing' : 'Thin depth'} tone="warning" />
                  </div>
                ))}
              </div>
            ) : (
              <div className="team-hub-alert team-hub-alert--ok">
                <div>
                  <strong>Lineup passes readiness check</strong>
                  <span>No starter gaps and critical positions are staffed.</span>
                </div>
                <StatusChip label="Ready" tone="ok" />
              </div>
            )}
            <CtaRow actions={[
              { label: 'Roster table', compact: true, onClick: () => setRosterMode('roster') },
              { label: 'Depth chart', compact: true, onClick: () => setRosterMode('depth') },
              { label: 'Open injuries', compact: true, onClick: () => setSubtab('Injuries') },
            ]} />
          </SectionCard>
          <Roster
            league={league}
            actions={actions}
            onPlayerSelect={onPlayerSelect}
            onNavigate={onNavigate}
            initialState={rosterTableInitialState}
            initialViewMode={rosterMode === 'depth' ? 'depth' : 'table'}
          />
        </div>
      )}
      {subtab === 'Contracts' && <ContractCenter league={league} actions={actions} compact onNavigate={onNavigate} />}
      {subtab === 'Development' && (
        <div className="app-screen-stack">
          <SectionCard title="Development board" subtitle="Risers, fallers, and blocked prospects." variant="compact">
            <StatStrip items={[
              { label: 'Rising', value: `${developmentSummary.rising.length}`, tone: 'ok' },
              { label: 'Slipping', value: `${developmentSummary.slipping.length}`, tone: developmentSummary.slipping.length ? 'warning' : 'neutral' },
              { label: 'Blocked', value: `${developmentSummary.blocked.length}`, tone: developmentSummary.blocked.length ? 'warning' : 'neutral' },
              { label: 'Contract Pressure', value: `${developmentSummary.contractPressure.length}`, tone: 'info' },
            ]} />
          </SectionCard>
          <Roster
            league={league}
            actions={actions}
            onPlayerSelect={onPlayerSelect}
            onNavigate={onNavigate}
            initialState={rosterDevInitialState}
            initialViewMode="table"
          />
        </div>
      )}
      {subtab === 'Injuries' && <InjuryReport league={league} onPlayerSelect={onPlayerSelect} onNavigate={onNavigate} />}
    </div>
  );
}
