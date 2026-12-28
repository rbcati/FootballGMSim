// Header action plan: the single source of truth for the app header's one
// primary CTA and its speed (long-simulation) menu, per game phase.
//
// Every action maps onto an EXISTING handler / worker command:
//   kind 'advance'    → App.handleAdvanceWeek   (ADVANCE_WEEK / advanceOffseason /
//                       advanceFreeAgencyDay / startNewSeason, with the existing
//                       re-signing gate and preseason legality checks)
//   kind 'navigate'   → dashboard navigation only (nothing is simulated)
//   kind 'draft-sim'  → the mounted draft room's own handleSimToMyPick
//                       (simDraftPick); never offered while the user is on the clock
//   kind 'combine'    → actions.advanceCombineWeek (same as "Continue to Draft →")
//   speed items       → App.handleRequestSimToPhase(target) → confirm dialog
//                       ("Confirm long simulation" / "Sim anyway" / "Cancel")
//                       → SIM_TO_PHASE; CANCEL_SIM_TO_PHASE from the overlay.

export const DRAFT_COMPLETE_STATUSES = Object.freeze(['draft_complete', 'complete', 'completed']);

export const PLAYOFF_ROUND_LABELS = Object.freeze({ 19: 'Wild Card', 20: 'Divisional', 21: 'Conf. Champ', 22: 'Super Bowl' });

export const DISABLED_REASONS = Object.freeze({
  batch: 'A long simulation is running. Cancel it or wait for it to finish.',
  simulating: 'Simulating — wait for the current step to finish.',
  busy: 'The league is processing. Wait for the current step to finish.',
  loading: 'The league is still loading.',
  cutdown: 'You must cut your roster to 53 players before advancing.',
  pendingGame: 'Play or skip your pending game first.',
  onTheClock: "You're on the clock — make your pick on the board.",
  draftLoading: 'The draft board is still loading.',
  draftSimming: 'Simulating picks…',
  draftHeld: 'The draft is paused while a long simulation is confirmed or running.',
});

function isDraftComplete({ draftLifecycleStatus, draftControls }) {
  return DRAFT_COMPLETE_STATUSES.includes(String(draftLifecycleStatus ?? '')) || Boolean(draftControls?.isDraftComplete);
}

/**
 * Dashboard tabs whose own surface (FranchiseHQ's week control,
 * `advance-week-cta`) carries the primary progression CTA.
 */
export const HQ_PROGRESSION_TABS = Object.freeze(['HQ', 'Weekly Hub', 'Home']);

/**
 * Who renders the one primary progression CTA: `'hq'` on the Dashboard, where
 * HQ's week control is the CTA and the header shows none, `'header'` on every
 * other tab. It deliberately ignores the phase: preseason, the regular season
 * and every playoff round (Wild Card → Super Bowl) follow one rule, so the
 * header and HQ never both show an advance CTA. App (header) and
 * LeagueDashboard (HQ) both read it.
 */
export function resolvePrimaryActionOwner({ activeTab } = {}) {
  return HQ_PROGRESSION_TABS.includes(activeTab) ? 'hq' : 'header';
}

/** Playoff statuses in which the user has no game to play this round. */
const IDLE_PLAYOFF_STATUSES = Object.freeze(['missed', 'eliminated', 'bye']);

/**
 * Label of the advance action for a phase (also used by HQ/mobile surfaces).
 * `playoffStatus` comes from `getUserPlayoffStatus`; when it is `'active'`,
 * `null` or omitted, the playoffs keep the round name.
 */
export function getPhaseAdvanceLabel({ phase, week, isCutdownRequired = false, playoffStatus = null }) {
  if (!phase) return 'Advance';
  if (phase === 'preseason') return isCutdownRequired ? 'Cut to 53' : '▶ Start Season';
  if (phase === 'regular') return `▶ Advance Week ${week ?? 1}`;
  if (phase === 'playoffs' && IDLE_PLAYOFF_STATUSES.includes(playoffStatus)) return '▶ Advance Playoffs';
  if (phase === 'playoffs') return `▶ ${PLAYOFF_ROUND_LABELS[week] || `Playoffs Wk ${week}`}`;
  if (phase === 'offseason_resign' || phase === 'offseason') return '▶ Advance';
  if (phase === 'free_agency') return '▶ Next FA Day';
  if (phase === 'draft') return '▶ Start Season';
  return '▶ Advance';
}

/**
 * Resolve the header's single primary CTA.
 * @returns {{ kind: 'advance'|'navigate'|'draft-sim'|'combine'|'none', label: string,
 *   disabled: boolean, reason: string, target?: string }}
 */
export function resolvePrimaryHeaderAction({
  phase,
  week,
  activeTab,
  busy = false,
  simulating = false,
  simProgress = 0,
  batchSimActive = false,
  isCutdownRequired = false,
  promptUserGame = false,
  draftLifecycleStatus = null,
  draftControls = null,
  draftAutomationPaused = false,
  playoffStatus = null,
} = {}) {
  const onDraftTab = activeTab === 'Draft';
  // Navigation never simulates anything, so it stays available while busy.
  const navigateToDraft = { kind: 'navigate', target: 'Draft', label: 'Enter Draft Room', disabled: false, reason: '' };

  let action;
  if (!phase) {
    action = { kind: 'none', label: 'Advance', disabled: true, reason: DISABLED_REASONS.loading };
  } else if (phase === 'draft_combine') {
    action = onDraftTab
      ? { kind: 'combine', label: 'Continue to Draft', disabled: false, reason: '' }
      : navigateToDraft;
  } else if (phase === 'draft' && !isDraftComplete({ draftLifecycleStatus, draftControls })) {
    if (!onDraftTab) {
      action = navigateToDraft;
    } else {
      let reason = '';
      if (!draftControls?.ready) reason = DISABLED_REASONS.draftLoading;
      else if (draftControls.isUserPick) reason = DISABLED_REASONS.onTheClock;
      else if (draftControls.simming) reason = DISABLED_REASONS.draftSimming;
      else if (draftAutomationPaused) reason = DISABLED_REASONS.draftHeld;
      action = { kind: 'draft-sim', label: 'Sim to My Pick', disabled: Boolean(reason), reason };
    }
  } else {
    const disabled = phase === 'preseason' && isCutdownRequired;
    action = {
      kind: 'advance',
      label: getPhaseAdvanceLabel({ phase, week, isCutdownRequired, playoffStatus }),
      disabled,
      reason: disabled ? DISABLED_REASONS.cutdown : '',
    };
  }

  if (action.kind === 'navigate') return action;
  // Global guards for anything that runs the simulation.
  if (batchSimActive) return { ...action, label: 'Simulating…', disabled: true, reason: DISABLED_REASONS.batch };
  if (simulating) return { ...action, label: `Simulating ${simProgress}%`, disabled: true, reason: DISABLED_REASONS.simulating };
  if (busy) return { ...action, label: 'Working…', disabled: true, reason: DISABLED_REASONS.busy };
  if (promptUserGame && action.kind === 'advance') return { ...action, disabled: true, reason: DISABLED_REASONS.pendingGame };
  return action;
}

/** Long-simulation items for the speed menu. Every one requires confirmation. */
export function resolveSpeedMenuItems({ phase, canSimulate = true } = {}) {
  const disabled = !canSimulate;
  const reason = disabled ? DISABLED_REASONS.busy : '';
  const item = (label, target, title) => ({ id: `sim-to-${target}`, label, target, title, disabled, reason, requiresConfirm: true });
  if (phase === 'regular') {
    return [
      item('Sim to Playoffs', 'playoffs', 'Simulate all remaining regular season weeks'),
      item('Sim to Offseason', 'offseason', 'Simulate through playoffs to offseason'),
    ];
  }
  if (phase === 'playoffs') return [item('Sim to Offseason', 'offseason', 'Simulate remaining playoff games to offseason')];
  if (['offseason_resign', 'offseason', 'free_agency', 'draft'].includes(phase)) {
    return [item('Sim to Season', 'preseason', 'Simulate through offseason to next preseason')];
  }
  return [];
}

/** Every phase the header knows about, for the PR decision table and tests. */
export const HEADER_PHASES = Object.freeze(['preseason', 'regular', 'playoffs', 'offseason_resign', 'offseason', 'free_agency', 'draft_combine', 'draft']);
