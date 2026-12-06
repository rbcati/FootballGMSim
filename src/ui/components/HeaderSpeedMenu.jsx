/**
 * HeaderSpeedMenu.jsx
 *
 * The header's secondary dropdown: long-simulation ("speed") items plus the
 * game utilities that used to live in the old overflow/Action menu.
 *
 * The menu renders through a portal into document.body so ancestor
 * `overflow: hidden` rules can never clip it. Its position is computed from the
 * trigger on open, on viewport resize and on scroll, clamped inside the
 * viewport, and kept clear of the primary CTA.
 *
 * Closes on Escape (focus returns to the trigger), outside pointerdown, item
 * selection, tab change, phase change and when a modal layer opens; it does not
 * open while one owns the screen. ArrowUp/ArrowDown/Home/End move between items.
 */

import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { canLaunchFrom, getModalLayersVersion, isModalLayerActive, subscribeModalLayers } from "../utils/modalLayers.js";
import { createPortal } from "react-dom";

const VIEWPORT_MARGIN = 8;
const GAP = 6;

/**
 * Compute fixed coordinates for the menu. Pure, so it can be unit tested.
 * @param {{ trigger: DOMRect, menu: {width:number,height:number}, viewport: {width:number,height:number}, avoid?: DOMRect|null }} input
 */
export function computeSpeedMenuPosition({ trigger, menu, viewport, avoid = null }) {
  const margin = VIEWPORT_MARGIN;
  const width = Math.min(menu.width, Math.max(0, viewport.width - margin * 2));
  // Right-align with the trigger, then clamp horizontally.
  let left = trigger.right - width;
  left = Math.max(margin, Math.min(left, viewport.width - width - margin));

  // Open below the trigger (and below the primary CTA when it shares the row),
  // so the menu never covers the CTA.
  const belowAnchor = Math.max(trigger.bottom, avoid ? avoid.bottom : -Infinity);
  let top = belowAnchor + GAP;
  let maxHeight = viewport.height - top - margin;
  const minUsable = Math.min(menu.height, 160);
  if (maxHeight < minUsable) {
    // Not enough room below: open above, still clear of the CTA.
    const aboveAnchor = Math.min(trigger.top, avoid ? avoid.top : Infinity);
    const spaceAbove = aboveAnchor - GAP - margin;
    if (spaceAbove > maxHeight) {
      const height = Math.min(menu.height, spaceAbove);
      top = aboveAnchor - GAP - height;
      maxHeight = spaceAbove;
    }
  }
  top = Math.max(margin, top);
  maxHeight = Math.max(80, Math.min(maxHeight, viewport.height - top - margin));
  return { top: Math.round(top), left: Math.round(left), width: Math.round(width), maxHeight: Math.round(maxHeight) };
}

function enabledItems(menuEl) {
  if (!menuEl) return [];
  return [...menuEl.querySelectorAll('[role="menuitem"],[role="menuitemcheckbox"]')].filter((el) => !el.disabled);
}

export default function HeaderSpeedMenu({
  triggerLabel = "More",
  simItems = [],
  utilityItems = [],
  onSimItem,
  activeTab,
  phase = null,
  avoidRef = null,
  renderInlineUtilities = null,
}) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState(null);
  const triggerRef = useRef(null);
  const menuRef = useRef(null);
  const menuId = useId();

  const close = useCallback(({ restoreFocus = false } = {}) => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current?.getBoundingClientRect();
    const menuEl = menuRef.current;
    if (!trigger || !menuEl) return;
    const avoid = avoidRef?.current ? avoidRef.current.getBoundingClientRect() : null;
    // Measure natural size, unconstrained by a previous maxHeight.
    const prevMax = menuEl.style.maxHeight;
    menuEl.style.maxHeight = "none";
    const menu = { width: menuEl.offsetWidth || 260, height: menuEl.scrollHeight || menuEl.offsetHeight || 200 };
    menuEl.style.maxHeight = prevMax;
    const viewport = { width: document.documentElement.clientWidth || window.innerWidth, height: window.innerHeight };
    const avoidUsable = avoid && avoid.width > 0 && avoid.height > 0 ? avoid : null;
    setPosition(computeSpeedMenuPosition({ trigger, menu, viewport, avoid: avoidUsable }));
  }, [avoidRef]);

  useLayoutEffect(() => {
    if (!open) return undefined;
    updatePosition();
    const onScroll = () => updatePosition();
    window.addEventListener("resize", onScroll);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("resize", onScroll);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open, updatePosition]);

  // Focus the first item once the menu is open and positioned (on screen).
  const focusedOnOpenRef = useRef(false);
  const positioned = Boolean(position);
  useEffect(() => {
    if (!open) {
      focusedOnOpenRef.current = false;
      return;
    }
    if (!positioned || focusedOnOpenRef.current) return;
    focusedOnOpenRef.current = true;
    const first = enabledItems(menuRef.current)[0];
    first?.focus({ preventScroll: true });
  }, [open, positioned]);

  // Outside pointerdown closes (without stealing focus from where the user tapped).
  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event) => {
      const target = event.target;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      close();
    };
    const onKeyDown = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close({ restoreFocus: true });
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, close]);

  // Tab change closes, and so does a phase change (its items are phase-specific,
  // e.g. it must not stay open across draft → preseason).
  const lastTabRef = useRef(activeTab);
  const lastPhaseRef = useRef(phase);
  useEffect(() => {
    if (lastTabRef.current !== activeTab || lastPhaseRef.current !== phase) {
      lastTabRef.current = activeTab;
      lastPhaseRef.current = phase;
      setOpen(false);
    }
  }, [activeTab, phase]);

  const onMenuKeyDown = (event) => {
    const items = enabledItems(menuRef.current);
    if (!items.length) return;
    const index = items.indexOf(document.activeElement);
    let next = null;
    if (event.key === "ArrowDown") next = items[(index + 1 + items.length) % items.length];
    else if (event.key === "ArrowUp") next = items[(index - 1 + items.length) % items.length];
    else if (event.key === "Home") next = items[0];
    else if (event.key === "End") next = items[items.length - 1];
    else if (event.key === "Tab") { close(); return; }
    if (next) {
      event.preventDefault();
      next.focus();
    }
  };

  // A background control: while a modal layer (Playoff Bracket, Season
  // Complete, …) owns the screen the menu neither opens nor launches anything,
  // and an open menu closes when such a layer appears.
  const modalLayersVersion = useSyncExternalStore(subscribeModalLayers, getModalLayersVersion, getModalLayersVersion);
  useEffect(() => {
    if (open && isModalLayerActive()) setOpen(false);
  }, [open, modalLayersVersion]);
  const canOpen = () => canLaunchFrom(triggerRef.current);

  const onTriggerKeyDown = (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (canOpen()) setOpen(true);
    }
  };

  const selectSim = (item) => {
    if (item.disabled) return;
    if (!canLaunchFrom(menuRef.current)) return;
    close({ restoreFocus: true });
    // Hand the caller the trigger, which outlives this menu, so focus can come
    // back to it after whatever this item starts (see utils/focusReturn.js).
    onSimItem?.(item, { trigger: triggerRef.current });
  };

  const selectUtility = (item) => {
    if (item.disabled) return;
    if (item.keepOpen) {
      item.onSelect?.();
      return;
    }
    close({ restoreFocus: true });
    item.onSelect?.();
  };

  const menu = open ? (
    <div
      ref={menuRef}
      id={menuId}
      role="menu"
      aria-label="Speed and game actions"
      data-testid="header-speed-menu"
      className="header-speed-menu"
      onKeyDown={onMenuKeyDown}
      style={{
        position: "fixed",
        top: position?.top ?? -9999,
        left: position?.left ?? -9999,
        width: position?.width ?? undefined,
        maxHeight: position?.maxHeight ?? undefined,
        // Unpositioned, the menu sits off-screen. No `visibility` toggle: the
        // global `button { transition: all }` would also transition the
        // inherited visibility, keeping items unfocusable for ~200ms.
      }}
    >
      {simItems.length > 0 && (
        <div role="group" aria-label="Simulate ahead" className="header-speed-menu__group">
          <div className="header-speed-menu__heading" aria-hidden="true">Simulate ahead</div>
          {simItems.map((item) => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              className="header-speed-menu__item"
              data-testid={`speed-menu-${item.id}`}
              disabled={item.disabled}
              title={item.disabled ? item.reason : item.title}
              aria-describedby={`${menuId}-confirm-note`}
              onClick={() => selectSim(item)}
            >
              <span>{item.label}</span>
              <span className="header-speed-menu__hint" aria-hidden="true">confirm</span>
            </button>
          ))}
          <span id={`${menuId}-confirm-note`} className="header-speed-menu__sr">Asks for confirmation before simulating.</span>
        </div>
      )}
      {renderInlineUtilities ? (
        <div role="none" className="header-speed-menu__utilities app-hq-menu-utilities">{renderInlineUtilities()}</div>
      ) : null}
      {utilityItems.length > 0 && (
        <div role="group" aria-label="Game" className="header-speed-menu__group">
          <div className="header-speed-menu__heading" aria-hidden="true">Game</div>
          {utilityItems.map((item) => (
            <button
              key={item.id ?? item.label}
              type="button"
              role="menuitem"
              className={`header-speed-menu__item app-overflow-item${item.danger ? " danger" : ""}`}
              disabled={item.disabled}
              title={item.title || item.label}
              onClick={() => selectUtility(item)}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  ) : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="btn app-overflow-trigger header-speed-trigger"
        data-testid="header-speed-trigger"
        data-focus-target="sim-menu"
        aria-label="Action menu"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((prev) => (prev ? false : canOpen()))}
        onKeyDown={onTriggerKeyDown}
      >
        <span aria-hidden="true">{triggerLabel}</span>
        <span aria-hidden="true" className="header-speed-trigger__caret">▾</span>
      </button>
      {menu && typeof document !== "undefined" ? createPortal(menu, document.body) : null}
    </>
  );
}
