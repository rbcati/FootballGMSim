import { useEffect, useState } from 'react';
import { sameEntityId } from '../../core/referenceIntegrity.js';

const LOAD_FAILED = 'Could not load extension terms. Close and retry.';

/**
 * The worker's verdict on extending one player: the terms his agent will sign,
 * or why no deal can be committed right now (GET_EXTENSION_QUOTE).
 *
 * `quote` is only ever for the current player, and `loading` stays true until
 * it arrives. A failed request counts as blocked. Change `refreshKey` to ask
 * again. Without a worker quote action both stay empty.
 */
export default function useExtensionQuote({ actions, playerId, teamId, refreshKey = 0 }) {
  const enabled = playerId != null && teamId != null && typeof actions?.getExtensionQuote === 'function';
  const [result, setResult] = useState(null);

  useEffect(() => {
    if (!enabled) {
      setResult(null);
      return undefined;
    }
    let live = true;
    const settle = (quote) => { if (live) setResult({ playerId, refreshKey, quote }); };
    const block = (message) => settle({ canCommit: false, blockReason: message ?? LOAD_FAILED });
    Promise.resolve(actions.getExtensionQuote(playerId, teamId))
      .then((response) => {
        if (response?.type === 'ERROR' || !response?.payload) block(response?.payload?.message);
        else settle(response.payload);
      })
      .catch((err) => block(err?.message));
    return () => { live = false; };
  }, [enabled, actions, playerId, teamId, refreshKey]);

  const current = enabled && result != null && sameEntityId(result.playerId, playerId) && result.refreshKey === refreshKey;
  return { quote: current ? result.quote : null, loading: enabled && !current };
}
