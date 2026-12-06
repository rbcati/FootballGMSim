/**
 * focusReturn.js — where focus goes back to when a blocking modal closes.
 *
 * Some modals open long after the control that caused them is gone. The
 * Playoff Bracket opens when a simulation reaches the playoffs: by then the
 * "Sim" menu item and the "Confirm long simulation" dialog the user went
 * through have unmounted, and the header CTA was disabled while the
 * simulation ran. Reading `document.activeElement` when the bracket mounts
 * finds `<body>`.
 *
 * So the control that starts an action records a focus return target *before*
 * its transient UI unmounts, and that target is handed explicitly through the
 * simulation lifecycle to the modal that ends up opening. A target is:
 *   - `element`: the control the user actually used (kept only while usable), and
 *   - `target`:  a logical place (FOCUS_TARGETS) that resolves to whatever
 *                live element currently fills that role.
 * Both are validated when the modal closes. When neither resolves, focus falls
 * back to the phase-aware primary action plan: the primary progression CTA
 * that is rendered for the current phase and tab (the header CTA, or HQ's
 * week-control CTA where HQ owns progression), then the header "Sim" menu
 * trigger. Never `<body>` or a detached element.
 */

import { isUsableFocusTarget } from './modalLayers.js';

/** Logical focus targets. Elements opt in with `data-focus-target`. */
export const FOCUS_TARGETS = Object.freeze({
  primaryAction: 'primary-action',
  simMenu: 'sim-menu',
});

/** The deterministic fallback order, from the phase-aware action plan. */
export const FALLBACK_FOCUS_ORDER = Object.freeze([FOCUS_TARGETS.primaryAction, FOCUS_TARGETS.simMenu]);

function isOutsideOpenModal(el) {
  // A logical target inside a modal that is closing is not a place to return to.
  return !el.closest('[aria-modal="true"]');
}

/** The live element filling a logical role, if one is usable. */
export function resolveLogicalFocusTarget(target) {
  if (!target || typeof document === 'undefined') return null;
  const candidates = document.querySelectorAll(`[data-focus-target~="${target}"]`);
  for (const el of candidates) {
    if (isUsableFocusTarget(el) && isOutsideOpenModal(el)) return el;
  }
  return null;
}

/** First usable element in the phase-aware fallback order. */
export function resolveFallbackFocusTarget() {
  for (const target of FALLBACK_FOCUS_ORDER) {
    const el = resolveLogicalFocusTarget(target);
    if (el) return el;
  }
  return null;
}

/**
 * Record a focus return target. Call it where the user acts, while the
 * control still exists.
 */
export function createFocusReturn({ element = null, target = null } = {}) {
  const usable = element && typeof element.focus === 'function' ? element : null;
  return Object.freeze({ element: usable, target: target ?? null });
}

/**
 * Resolve where focus goes now: the recorded element if still usable, else
 * its logical target, else `opener` (the element focused when the modal
 * opened, if it was a real control), else the phase-aware fallback.
 */
export function resolveFocusReturn(focusReturn, opener = null) {
  if (focusReturn?.element && isUsableFocusTarget(focusReturn.element)) return focusReturn.element;
  const logical = resolveLogicalFocusTarget(focusReturn?.target);
  if (logical) return logical;
  if (opener && isUsableFocusTarget(opener)) return opener;
  return resolveFallbackFocusTarget();
}
