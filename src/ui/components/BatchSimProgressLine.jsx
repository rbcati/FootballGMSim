import { useEffect } from 'react';
import { useBatchDraftProgress } from '../hooks/useWorker.js';

/**
 * The batch-sim overlay's progress line. During Sim to Season's draft it
 * subscribes to the per-pick progress store (not the App reducer, so a pick
 * re-renders only this line) and tells the worker each pick it has shown; the
 * worker does not run ahead of it, so a Cancel clicked at "Pick N" stops the
 * draft at about pick N.
 */
export default function BatchSimProgressLine({ batchSim, onDraftPickShown }) {
  const progress = useBatchDraftProgress();
  const inDraft = batchSim?.phase === 'draft';
  const draftPick = inDraft ? progress?.draftPick ?? null : null;
  useEffect(() => {
    if (draftPick != null) onDraftPickShown?.(draftPick);
  }, [draftPick, onDraftPickShown]);

  const stage = progress?.stage ?? batchSim?.stage ?? null;
  let text;
  if (stage === 'season_commit') {
    text = 'Saving the new season…';
  } else if (inDraft && stage === 'season_rollover') {
    text = 'Draft complete · setting up the new season';
  } else if (inDraft && progress?.draftTotal) {
    text = `Draft · Pick ${progress.draftPick} of ${progress.draftTotal}`;
  } else if (batchSim?.phase === 'regular') {
    text = `Regular Season · Week ${batchSim.currentWeek}`;
  } else if (batchSim?.phase === 'playoffs') {
    text = `Playoffs · Week ${batchSim.currentWeek}`;
  } else {
    text = batchSim?.phase || 'Starting up…';
  }
  return (
    <div className="app-batch-detail" data-testid="batch-sim-progress">
      {text}
    </div>
  );
}
