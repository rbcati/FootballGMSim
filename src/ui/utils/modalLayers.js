/**
 * modalLayers.js — one ownership model for blocking modal surfaces.
 *
 * Every blocking modal (Playoff Bracket, Season Complete, Weekly GM briefing)
 * registers a layer while it is open. Layers form a stack in the order they
 * opened, and the top layer owns the screen:
 *  - it is drawn above every layer below it (its z-index is derived from the
 *    stack, never lower than the layer underneath), so the surface that owns
 *    focus is always the one on top;
 *  - focus stays inside it (Tab / Shift+Tab wrap, and focus that lands
 *    anywhere else is pulled back);
 *  - background controls (header, nav, global hotkeys) must not launch
 *    anything while a layer is active: callers check `isModalLayerActive()` /
 *    `canLaunchFrom(node)` before opening a confirmation or other surface.
 *
 * When a layer closes, focus returns to the element that had it when the layer
 * opened, if that element is still connected and usable; otherwise to the new
 * top layer.
 */

const layers = []; // { id, getNode, baseZIndex, opener, lastFocused, getOnEscape }
const listeners = new Set();
let version = 0;

const TABBABLE = [
  'a[href]',
  'area[href]',
  'button',
  'input:not([type="hidden"])',
  'select',
  'textarea',
  'summary',
  'iframe',
  '[contenteditable="true"]',
  '[tabindex]',
].join(',');

function emit() {
  version += 1;
  listeners.forEach((fn) => fn());
}

export function subscribeModalLayers(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getModalLayersVersion() {
  return version;
}

function isHiddenByStyle(el) {
  if (typeof window === 'undefined' || !window.getComputedStyle) return false;
  const cs = window.getComputedStyle(el);
  return cs.display === 'none' || cs.visibility === 'hidden';
}

/** Elements Tab can reach inside `container`, in DOM order, read fresh each time. */
export function getTabbables(container) {
  if (!container) return [];
  return Array.from(container.querySelectorAll(TABBABLE)).filter((el) => {
    if (el.disabled) return false;
    if (el.getAttribute('tabindex') === '-1') return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    if (el.closest('[hidden],[inert]')) return false;
    // Only the summary of a closed <details> is reachable.
    const details = el.closest('details');
    if (details && !details.open && el.tagName !== 'SUMMARY' && !el.closest('summary')) return false;
    return !isHiddenByStyle(el);
  });
}

/** An element focus can usefully go back to. */
export function isUsableFocusTarget(el) {
  if (!el || typeof el.focus !== 'function' || !el.isConnected) return false;
  if (el === document.body || el === document.documentElement) return false;
  if (el.disabled) return false;
  if (el.closest('[hidden],[inert]')) return false;
  return !isHiddenByStyle(el);
}

function topEntry() {
  return layers[layers.length - 1] ?? null;
}

export function isModalLayerActive() {
  return layers.length > 0;
}

export function isTopModalLayer(id) {
  return topEntry()?.id === id;
}

/** z-index for a layer: its own base, but always above the layer below it. */
export function getModalLayerZIndex(id, fallback = 10000) {
  let z = null;
  for (const entry of layers) {
    z = z == null ? entry.baseZIndex : Math.max(entry.baseZIndex, z + 1);
    if (entry.id === id) return z;
  }
  return fallback;
}

/**
 * May an interaction that starts at `node` open a new surface? Only when no
 * layer is active, or when `node` belongs to the top layer (the modal that
 * owns the interaction).
 */
export function canLaunchFrom(node) {
  const top = topEntry();
  if (!top) return true;
  const container = top.getNode();
  return Boolean(node && container && container.contains(node));
}

function focusInto(entry) {
  const node = entry?.getNode();
  if (!node) return;
  const target = (entry.lastFocused && node.contains(entry.lastFocused) && isUsableFocusTarget(entry.lastFocused))
    ? entry.lastFocused
    : getTabbables(node)[0] ?? node;
  target.focus({ preventScroll: true });
}

// The last element focused outside every layer. A modal that opens on its own
// (e.g. the bracket when the playoffs start) often finds focus on <body>: the
// control the user was on was disabled or re-rendered while the simulation
// ran. That control is still the opener focus should go back to.
let lastFocusedOutside = null;
let trackingInstalled = false;

function onTrackFocus(event) {
  if (layers.length === 0 && event.target instanceof Element) lastFocusedOutside = event.target;
}

export function installFocusTracking() {
  if (trackingInstalled || typeof document === 'undefined') return;
  trackingInstalled = true;
  if (document.activeElement && document.activeElement !== document.body) lastFocusedOutside = document.activeElement;
  document.addEventListener('focusin', onTrackFocus, true);
}

/** The element a layer opening now should return focus to. */
export function resolveOpener(container) {
  if (typeof document === 'undefined') return null;
  const active = document.activeElement;
  if (active && active !== document.body && !(container && container.contains(active))) return active;
  const remembered = lastFocusedOutside;
  if (remembered && remembered.isConnected && !(container && container.contains(remembered))) return remembered;
  return null;
}

function onFocusIn(event) {
  const top = topEntry();
  const node = top?.getNode();
  if (!node) return;
  if (node.contains(event.target)) {
    top.lastFocused = event.target;
    return;
  }
  // Focus escaped the modal that owns the screen: bring it back.
  focusInto(top);
}

// Keys pressed while focus is outside every layer (on <body>, e.g. after the
// focused control was removed) still belong to the top layer: Tab moves focus
// into it and Escape dismisses it when it allows that. Keys from inside a layer
// are handled by that layer's own onKeyDown, so a lower layer never acts.
function onStrayKeyDown(event) {
  if (event.defaultPrevented) return;
  if (event.key !== 'Tab' && event.key !== 'Escape') return;
  const target = event.target;
  const insideLayer = target instanceof Node && layers.some((entry) => entry.getNode()?.contains(target));
  if (insideLayer) return;
  const top = topEntry();
  if (!top) return;
  if (event.key === 'Tab') {
    event.preventDefault();
    focusInto(top);
    return;
  }
  const onEscape = top.getOnEscape?.();
  if (typeof onEscape === 'function') {
    event.preventDefault();
    onEscape();
  }
}

function syncFocusGuard(wasActive) {
  if (typeof document === 'undefined') return;
  const active = layers.length > 0;
  if (active && !wasActive) {
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('keydown', onStrayKeyDown);
  }
  if (!active && wasActive) {
    document.removeEventListener('focusin', onFocusIn, true);
    document.removeEventListener('keydown', onStrayKeyDown);
  }
}

export function pushModalLayer({ id, getNode, baseZIndex = 10000, opener = null, getOnEscape = null }) {
  const wasActive = layers.length > 0;
  layers.push({ id, getNode, baseZIndex, opener, lastFocused: null, getOnEscape });
  syncFocusGuard(wasActive);
  emit();
}

/**
 * Remove a layer. With `restoreFocus`, focus goes back to the layer's opener
 * when usable (and not inside a layer that is no longer on top), else to the
 * new top layer.
 */
export function removeModalLayer(id, { restoreFocus = true } = {}) {
  const index = layers.findIndex((entry) => entry.id === id);
  if (index === -1) return;
  const wasTop = index === layers.length - 1;
  const [entry] = layers.splice(index, 1);
  syncFocusGuard(true);
  emit();
  if (!restoreFocus || !wasTop || typeof document === 'undefined') return;
  const top = topEntry();
  const topNode = top?.getNode() ?? null;
  const opener = entry.opener;
  const openerAllowed = isUsableFocusTarget(opener) && (!topNode || topNode.contains(opener));
  if (openerAllowed) opener.focus({ preventScroll: true });
  else if (top) focusInto(top);
}

/**
 * Keyboard handling for the top layer's container: Tab / Shift+Tab wrap inside
 * it (controls are re-read on every press, so disabled or re-rendered controls
 * never break the cycle) and Escape calls `onEscape` when given.
 * Returns true when it handled the event.
 */
export function handleModalLayerKeyDown(id, event, { onEscape = null } = {}) {
  if (!isTopModalLayer(id)) return false;
  const top = topEntry();
  const node = top.getNode();
  if (!node) return false;
  if (event.key === 'Tab') {
    const items = getTabbables(node);
    event.preventDefault();
    if (!items.length) {
      node.focus({ preventScroll: true });
      return true;
    }
    const current = items.indexOf(document.activeElement);
    let next;
    if (current === -1) next = event.shiftKey ? items.length - 1 : 0;
    else next = (current + (event.shiftKey ? -1 : 1) + items.length) % items.length;
    items[next].focus({ preventScroll: true });
    return true;
  }
  if (event.key === 'Escape' && typeof onEscape === 'function') {
    event.preventDefault();
    onEscape();
    return true;
  }
  return false;
}

/** Test-only: drop every layer and listener. */
export function resetModalLayers() {
  const wasActive = layers.length > 0;
  layers.length = 0;
  lastFocusedOutside = null;
  syncFocusGuard(wasActive);
  emit();
}

// Track from app start: a layer's opener may have been focused long before the
// layer's component mounted.
installFocusTracking();
