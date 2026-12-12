import { describeRookieLockout, getRookieLockoutDetail } from '../../core/contracts/rookieContractRules.js';

/**
 * Rookie-lockout state for a UI surface rendering in `phase`.
 *
 * The worker attaches contract.rookieLockout (computed from the raw contract
 * and meta.phase) to view-state contracts. It is used when it was computed for
 * the phase being rendered (viewPhase); otherwise — a roster fetched before a
 * phase change, or a contract with no attached detail — the lockout is
 * computed here from the player's contract and `phase`, exactly as the worker
 * would.
 *
 * Only says whether the rookie lockout blocks an extension/restructure; other
 * eligibility (cap room, years left, restructure count) is not covered.
 *
 * @returns {{ locked: boolean, detail: object, message: string|null }}
 */
export function getPlayerRookieLockout(player, phase) {
  const attached = player?.contract?.rookieLockout;
  const detail = attached && typeof attached.locked === 'boolean' && attached.viewPhase === phase
    ? attached
    : getRookieLockoutDetail(player, { phase });
  return {
    locked: !!detail.locked,
    detail,
    message: describeRookieLockout(detail, player?.name ?? 'This player'),
  };
}
