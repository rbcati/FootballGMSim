import { formatAdvice, formatRoleFit, formatValueMatch } from './displayLabels.js';

// A missing token stays missing: clean() drops it instead of showing a placeholder.
const label = (format, token) => (token ? format(token) : undefined);

const clean = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v != null && v !== '' && !(Array.isArray(v) && v.length === 0)));

export function buildFreeAgencyProfileContext(row = {}) {
  return clean({
    source: 'free_agency',
    sourceLabel: 'Free Agency fit',
    action: 'sign_candidate',
    reason: row.reason ?? label(formatRoleFit, row.roleFit) ?? label(formatAdvice, row.recommendation),
    comparisonReceipt: row.comparisonReceipt ?? row.upgradeReceipt,
    recommendation: label(formatAdvice, row.recommendation),
    roleFit: row.roleFit,
    needFit: row.needFit,
    fitScore: row.fitScore,
    capImpactLabel: row.capImpactLabel ?? row.projectedCapLabel,
    valueLabel: row.valueLabel ?? label(formatValueMatch, row.valueMatch),
    riskFlags: Array.isArray(row.riskFlags) ? row.riskFlags : undefined,
    warnings: Array.isArray(row.warnings) ? row.warnings : undefined,
  });
}

export function buildTradeFinderProfileContext(idea = {}, playerRole = 'target') {
  return clean({
    source: 'trade_finder',
    sourceLabel: playerRole === 'outgoing' ? 'Trade package context' : 'Trade Finder target',
    action: playerRole === 'outgoing' ? 'package_candidate' : 'trade_target',
    reason: idea.reason,
    comparisonReceipt: idea.comparisonReceipt ?? idea.outgoingSummary,
    recommendation: idea.recommendation ? `${formatAdvice(idea.recommendation)} (possible framework, AI acceptance not guaranteed)` : 'Possible framework, AI acceptance not guaranteed',
    roleFit: idea.roleFit,
    needFit: idea.targetPos,
    fitScore: idea.fitScore,
    capImpactLabel: idea.capImpactLabel,
    valueLabel: label(formatValueMatch, idea.valueMatch),
    riskFlags: Array.isArray(idea.riskFlags) ? idea.riskFlags : undefined,
    warnings: Array.isArray(idea.warnings) ? idea.warnings : undefined,
  });
}

export function buildDraftProfileContext(row = {}) {
  return clean({
    source: 'draft_board',
    sourceLabel: 'Draft Board target',
    action: 'draft_fit',
    reason: row.reason,
    comparisonReceipt: row.comparisonReceipt,
    recommendation: label(formatAdvice, row.recommendation),
    roleFit: row.roleProjection,
    needFit: row.currentTeamNeedLevel,
    fitScore: row.fitScore,
    valueLabel: label(formatValueMatch, row.pickValueFit),
    riskFlags: Array.isArray(row.riskFlags) ? row.riskFlags : undefined,
  });
}

export function buildRosterProfileContext(player = {}, row = {}) {
  return clean({
    source: 'roster',
    sourceLabel: 'Current roster role',
    action: 'roster_evaluation',
    reason: row.reason ?? player.role,
    roleFit: player.role,
    fitScore: row.fitScore,
  });
}
