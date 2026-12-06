/**
 * useModalLayer — register a blocking modal surface with the modal layer stack
 * (see utils/modalLayers.js).
 *
 * While `open`, the element in `ref` is a layer: it gets initial focus
 * (`initialFocusRef`, else its first tabbable control, else itself) and keeps
 * focus while it is the top layer. When it closes, focus goes to:
 *   1. `returnFocus` — an explicit target recorded where the user acted
 *      (utils/focusReturn.js: `createFocusReturn`), for modals that open on
 *      their own after the control that caused them has unmounted;
 *   2. else the element that was focused when the layer opened;
 *   3. else the phase-aware primary action (header CTA / HQ CTA / Sim menu).
 * Each is used only if still connected, visible and enabled. `restoreFocus`
 * is read when the layer closes: pass `false` in the last render of a modal
 * that another modal is replacing, so focus is not sent behind the new one.
 *
 * Spread `onKeyDown` on the container and apply `zIndex` to the surface that
 * should stack.
 */
import { useCallback, useId, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import {
  getModalLayerZIndex,
  getModalLayersVersion,
  getTabbables,
  handleModalLayerKeyDown,
  isTopModalLayer,
  pushModalLayer,
  removeModalLayer,
  resolveOpener,
  subscribeModalLayers,
} from '../utils/modalLayers.js';
import { resolveFocusReturn } from '../utils/focusReturn.js';

export default function useModalLayer(ref, {
  open = true,
  baseZIndex = 10000,
  initialFocusRef = null,
  restoreFocus = true,
  returnFocus = null,
  onEscape = null,
} = {}) {
  const id = useId();
  useSyncExternalStore(subscribeModalLayers, getModalLayersVersion, getModalLayersVersion);
  // Read at the moment they are needed, from the latest render.
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  const returnFocusRef = useRef(returnFocus);
  returnFocusRef.current = returnFocus;
  const restoreFocusRef = useRef(restoreFocus);
  restoreFocusRef.current = restoreFocus;

  useLayoutEffect(() => {
    if (!open) return undefined;
    const node = ref.current;
    const opener = resolveOpener(node);
    pushModalLayer({
      id,
      getNode: () => ref.current,
      baseZIndex,
      opener,
      getReturnFocus: () => resolveFocusReturn(returnFocusRef.current, opener),
      getOnEscape: () => onEscapeRef.current,
    });
    if (node && !node.contains(document.activeElement)) {
      const target = initialFocusRef?.current ?? getTabbables(node)[0] ?? node;
      target.focus({ preventScroll: true });
    }
    return () => removeModalLayer(id, { restoreFocus: restoreFocusRef.current !== false });
    // The layer lives exactly as long as `open`; refs are read lazily.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, id]);

  const onKeyDown = useCallback((event) => {
    handleModalLayerKeyDown(id, event, { onEscape: onEscapeRef.current ? () => onEscapeRef.current?.() : null });
  }, [id]);

  return {
    onKeyDown,
    zIndex: getModalLayerZIndex(id, baseZIndex),
    isTop: isTopModalLayer(id),
  };
}
