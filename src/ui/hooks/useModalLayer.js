/**
 * useModalLayer — register a blocking modal surface with the modal layer stack
 * (see utils/modalLayers.js).
 *
 * While `open`, the element in `ref` is a layer: it gets initial focus
 * (`initialFocusRef`, else its first tabbable control, else itself), keeps
 * focus while it is the top layer, and gives focus back to its opener when it
 * closes. Spread `onKeyDown` on the container and apply `zIndex` to the
 * surface that should stack.
 */
import { useCallback, useId, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import {
  getModalLayerZIndex,
  getModalLayersVersion,
  getTabbables,
  handleModalLayerKeyDown,
  installFocusTracking,
  isTopModalLayer,
  pushModalLayer,
  removeModalLayer,
  resolveOpener,
  subscribeModalLayers,
} from '../utils/modalLayers.js';

export default function useModalLayer(ref, {
  open = true,
  baseZIndex = 10000,
  initialFocusRef = null,
  restoreFocus = true,
  onEscape = null,
} = {}) {
  const id = useId();
  useSyncExternalStore(subscribeModalLayers, getModalLayersVersion, getModalLayersVersion);
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;

  // Remember where the user was, even before any modal opens.
  useLayoutEffect(() => { installFocusTracking(); }, []);

  useLayoutEffect(() => {
    if (!open) return undefined;
    const node = ref.current;
    const opener = resolveOpener(node);
    pushModalLayer({ id, getNode: () => ref.current, baseZIndex, opener, getOnEscape: () => onEscapeRef.current });
    if (node && !node.contains(document.activeElement)) {
      const target = initialFocusRef?.current ?? getTabbables(node)[0] ?? node;
      target.focus({ preventScroll: true });
    }
    return () => removeModalLayer(id, { restoreFocus });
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
