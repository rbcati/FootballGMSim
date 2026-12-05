import { Constants } from '../../core/constants.js';
import { normalizeLeagueEconomy } from '../../core/economy.js';
import { normalizeLeagueSettings } from '../../core/leagueSettings.js';
import { validateLeagueTeamLegality } from '../../core/teamValidation.js';
import { RECOMMITTED_DECISIONS } from '../../core/contracts/contractExpiry.js';

const PHASE_SEQUENCE = ['offseason_resign', 'free_agency', 'trades', 'draft', 'post_draft', 'preseason'];

const PHASE_LABELS = {
  offseason_resign: 'Re-signing',
  free_agency: 'Free Agency',
  trades: 'Trades',
  draft: 'Draft',
  post_draft: 'Post-Draft',
  preseason: 'Preseason',
};

const PHASE_ACTIONS = {
  offseason_resign: [
    { label: 'Open Re-signing Center', tab: 'Contract Center' },
    { label: 'Review cap outlook', tab: 'Financials' },
  ],
  free_agency: [
    { label: 'Open market board', tab: 'Free Agency' },
    { label: 'Review roster needs', tab: 'Roster:EXPIRING' },
  ],
  trades: [
    { label: 'Open Trade Workspace', tab: 'Transactions:Builder' },
    { label: 'Review roster surplus', tab: 'Roster' },
  ],
  draft: [
    { label: 'Open Draft Room', tab: 'Draft Room' },
    { label: 'Open Mock Draft', tab: 'Mock Draft' },
  ],
  post_draft: [
    { label: 'Review Draft Class', tab: '🎓 Draft' },
    { label: 'Open Roster', tab: 'Roster' },
    { label: 'Open Depth Chart', tab: 'Roster:depth|ALL' },
  ],
  preseason: [
    { label: 'Run final cuts', tab: 'Roster' },
    { label: 'Set depth chart', tab: 'Roster:depth|ALL' },
  ],
};

function toNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function summarizePerformanceNeeds(userTeam) {
  const summary = [];
  const offense = toNumber(userTeam?.seasonTeamStats?.offenseYardsPerPlay ?? userTeam?.offenseYardsPerPlay, 0);
  const defense = toNumber(userTeam?.seasonTeamStats?.defenseYardsPerPlayAllowed ?? userTeam?.defenseYardsPerPlayAllowed, 0);
  const rushRate = toNumber(userTeam?.seasonTeamStats?.rushRate, 0);
  const passSuccess = toNumber(userTeam?.seasonTeamStats?.passSuccessRate, 0);

  if (offense > 0 && offense < 5.2) summary.push('Offense lacked efficient drive production');
  if (defense > 6.0) summary.push('Defense allowed explosive drives');
  if (rushRate > 0 && rushRate < 0.38) summary.push('Rushing identity was too one-dimensional');
  if (passSuccess > 0 && passSuccess < 0.45) summary.push('Passing game efficiency lagged league pace');

  const digest = Array.isArray(userTeam?.seasonEventDigest) ? userTeam.seasonEventDigest : [];
  if (digest.length) {
    const weakness = digest.find((item) => String(item?.tone ?? '').toLowerCase() === 'warning' || /allowed|struggled|weak/i.test(String(item?.summary ?? '')));
    if (weakness?.summary) summary.push(String(weakness.summary));
  }

  return summary.slice(0, 3);
}

/**
 * Canonical "key expiring player" predicate. The Advance gate, the Re-signing
 * Center's "Unresolved key expirings" card and the Offseason hub must all use
 * this one definition; they previously disagreed (OVR 74 vs 82), so the center
 * could read 0 while Advance still refused.
 */
export function isKeyExpiringPlayer(p) {
  return toNumber(p?.ovr, 0) >= 74 || ['QB', 'LT', 'EDGE', 'CB'].includes(String(p?.pos ?? '').toUpperCase());
}

/**
 * An expiring decision is resolved when contract expiry will act on it
 * deterministically: a re-commitment the expiry step keeps (extension, tag,
 * franchise tag, RFA tender — the same RECOMMITTED_DECISIONS set it uses) or an
 * explicit Let Walk. Everything else (Pending, Decide Later) carries into free
 * agency and is named by the Advance gate.
 */
export function isResolvedExpiringDecision(decision) {
  const value = String(decision ?? 'pending');
  return RECOMMITTED_DECISIONS.has(value) || value === 'let_walk';
}

/** True when the re-commitment keeps the player under contract past expiry. */
export function isRecommittedExpiringDecision(decision) {
  return RECOMMITTED_DECISIONS.has(String(decision ?? ''));
}

export function isUnresolvedExpiringDecision(p) {
  return !isResolvedExpiringDecision(p?.extensionDecision);
}

/**
 * Names every user expiring player the re-signing → free-agency transition
 * will release because no extension/tag/Let Walk was committed.
 */
export function buildResignAdvanceGate(league) {
  const userTeam = (league?.teams ?? []).find((t) => String(t?.id) === String(league?.userTeamId));
  const roster = Array.isArray(userTeam?.roster) ? userTeam.roster : [];
  const unresolved = roster.filter((p) => toNumber(p?.contract?.years, 0) <= 1 && isUnresolvedExpiringDecision(p));
  const describe = (p) => `${p?.name ?? 'Unknown'} (${p?.pos ?? '?'}${String(p?.extensionDecision ?? '') === 'deferred' ? ', Decide Later' : ''})`;
  const key = unresolved.filter(isKeyExpiringPlayer);
  const other = unresolved.filter((p) => !isKeyExpiringPlayer(p));
  return {
    key,
    other,
    total: unresolved.length,
    keyNames: key.map(describe),
    otherNames: other.map(describe),
  };
}

function deriveExpiringPriority(expiring = []) {
  const unresolved = expiring.filter(isUnresolvedExpiringDecision);
  const key = unresolved.filter(isKeyExpiringPlayer);
  const premiumUnresolved = unresolved.filter((p) => ['QB', 'LT', 'EDGE', 'CB'].includes(String(p?.pos ?? '').toUpperCase()));
  const projectedCapDelta = unresolved
    .filter((p) => String(p?.extensionDecision ?? '') === 'deferred')
    .reduce((sum, p) => sum + Math.max(0, toNumber(p?.extensionAsk?.baseAnnual, toNumber(p?.contract?.baseAnnual, 0) * 1.15) - toNumber(p?.contract?.baseAnnual, 0)), 0);
  return {
    total: expiring.length,
    unresolved: unresolved.length,
    keyUnresolved: key.length,
    premiumUnresolved: premiumUnresolved.length,
    projectedCapDelta,
  };
}

function deriveDraftPickCount(userTeam) {
  const picks = userTeam?.picksOwned ?? userTeam?.draftPicks ?? userTeam?.picks ?? [];
  return Array.isArray(picks) ? picks.length : toNumber(userTeam?.numDraftPicks, 0);
}

export function buildOffseasonActionCenter(league) {
  const phase = String(league?.phase ?? 'regular');
  const userTeam = (league?.teams ?? []).find((team) => Number(team?.id) === Number(league?.userTeamId));
  if (!userTeam) {
    return {
      phase,
      phaseLabel: PHASE_LABELS[phase] ?? phase,
      isOffseasonLoop: false,
      blockers: ['User team context is still loading.'],
      priorities: [],
      actions: [],
      metrics: { capRoom: 0, rosterCount: 0, draftPickCount: 0, expiringContracts: 0 },
    };
  }

  const capRoom = toNumber(userTeam?.capRoom, toNumber(userTeam?.capTotal, 255) - toNumber(userTeam?.capUsed, 0) - toNumber(userTeam?.deadCap, 0));
  const rosterCount = Array.isArray(userTeam?.roster) ? userTeam.roster.length : toNumber(userTeam?.rosterCount, 0);
  const expiring = Array.isArray(userTeam?.roster)
    ? userTeam.roster.filter((p) => toNumber(p?.contract?.years, 0) <= 1)
    : [];
  const expiringPriority = deriveExpiringPriority(expiring);
  const draftPickCount = deriveDraftPickCount(userTeam);
  const phaseIndex = PHASE_SEQUENCE.indexOf(phase);

  const priorities = [];
  const blockers = [];

  if (phase === 'offseason_resign' && expiringPriority.keyUnresolved > 0) {
    blockers.push(`${expiringPriority.keyUnresolved} key expiring contracts still unresolved.`);
    priorities.push('Resolve core re-sign decisions before market opens.');
  }
  if (phase === 'offseason_resign' && expiringPriority.premiumUnresolved > 0) {
    blockers.push(`${expiringPriority.premiumUnresolved} premium position decisions are still pending.`);
  }
  if (phase === 'free_agency' && capRoom <= 0) {
    blockers.push('No cap room remaining for competitive offers.');
  }
  if (capRoom < 5) {
    const capAdvice = 'Cap room is below safe operating threshold ($5M).';
    (phase === 'preseason' ? priorities : blockers).push(capAdvice);
  }
  if (phase === 'preseason') {
    // Match the worker's live economy/settings normalization and cap validator.
    // Display capRoom is advice only; contracts and dead money determine legality.
    const economy = normalizeLeagueEconomy(league?.economy ?? {}, { year: league?.year });
    const settings = normalizeLeagueSettings({ ...league?.settings, salaryCap: economy.currentSalaryCap });
    const capIssues = validateLeagueTeamLegality({
      teams: [userTeam], players: userTeam.roster ?? [], phase, hardCap: settings.salaryCap,
    }).issues.filter((issue) => issue.code === 'cap_limit' && issue.severity === 'error');
    blockers.push(...capIssues.map((issue) => issue.message));
  }
  if (phase === 'draft' && !Array.isArray(league?.draftClass)) {
    blockers.push('Draft board is not hydrated yet.');
  }
  // Present the same regular-season roster requirement enforced at transition.
  const rosterLimit = Constants.ROSTER_LIMITS.REGULAR_SEASON;
  const preseasonRosterAction = phase !== 'preseason' || rosterCount === rosterLimit ? null
    : rosterCount > rosterLimit
      ? { title: `Roster cutdown required (${rosterCount}/${rosterLimit}).`, label: 'Run Final Cuts', tab: PHASE_ACTIONS.preseason[0].tab }
      : { title: `Roster minimum not met (${rosterCount}/${rosterLimit}).`, label: 'Sign Players', tab: PHASE_ACTIONS.free_agency[0].tab };
  if (preseasonRosterAction) blockers.push(preseasonRosterAction.title);

  if (phase === 'offseason_resign') {
    const premiumShortages = ['QB', 'LT', 'EDGE', 'CB'].filter((pos) => !expiring.some((p) => String(p?.pos ?? '').toUpperCase() === pos && ['extended', 'tagged', 'deferred', 'pending'].includes(String(p?.extensionDecision ?? 'pending'))) && !(userTeam?.roster ?? []).some((p) => String(p?.pos ?? '').toUpperCase() === pos && toNumber(p?.contract?.years, 0) > 1));
    if (premiumShortages.length > 0) {
      blockers.push(`No starter security at premium spots: ${premiumShortages.join(', ')}.`);
    }
  }

  const depthByPos = (userTeam?.roster ?? []).reduce((acc, p) => {
    const pos = String(p?.pos ?? '').toUpperCase();
    if (!pos) return acc;
    acc[pos] = (acc[pos] ?? 0) + 1;
    return acc;
  }, {});
  const thinGroups = ['OL', 'CB', 'DL', 'LB']
    .filter((group) => {
      const count = Object.entries(depthByPos)
        .filter(([pos]) => pos.includes(group) || (group === 'OL' && ['LT', 'LG', 'C', 'RG', 'RT'].includes(pos)) || (group === 'DL' && ['DT', 'DE', 'EDGE'].includes(pos)))
        .reduce((sum, [, count]) => sum + count, 0);
      return count > 0 && count < 4;
    });
  if (thinGroups.length > 0) priorities.push(`Depth is thin in ${thinGroups.join(', ')}.`);

  if (capRoom < 8) priorities.push('Cap flexibility is thin; focus on value signings or restructures.');
  if (draftPickCount < 5) priorities.push('Limited draft capital; prioritize trade-back opportunities.');

  const productionNeeds = summarizePerformanceNeeds(userTeam);
  for (const need of productionNeeds) priorities.push(need);

  return {
    phase,
    phaseLabel: PHASE_LABELS[phase] ?? phase,
    isOffseasonLoop: phaseIndex >= 0,
    blockers,
    priorities: priorities.slice(0, 6),
    unresolved: {
      expiringContracts: expiringPriority.unresolved,
      keyExpiringContracts: expiringPriority.keyUnresolved,
    },
    metrics: {
      capRoom,
      projectedCapRoom: Math.round((capRoom - expiringPriority.projectedCapDelta) * 10) / 10,
      rosterCount,
      draftPickCount,
      expiringContracts: expiringPriority.total,
    },
    preseasonRosterAction,
    actions: preseasonRosterAction ? [preseasonRosterAction, ...PHASE_ACTIONS.preseason.slice(1)] : PHASE_ACTIONS[phase] ?? [],
    canSkipPhase: blockers.length === 0,
    nextPhaseLabel: PHASE_LABELS[PHASE_SEQUENCE[phaseIndex + 1]] ?? 'Regular Season',
  };
}

export function formatDemandTier(player) {
  const ask = toNumber(player?.demandProfile?.askAnnual ?? player?.askingPrice, 0);
  if (ask >= 18) return 'premium';
  if (ask >= 8) return 'starter';
  return 'value';
}
