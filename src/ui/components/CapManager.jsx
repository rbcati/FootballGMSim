import React, { useMemo, useState } from 'react';
import { deriveTeamCapSnapshot, formatMoneyM } from '../utils/numberFormatting.js';
import { capHitDisplayDigits, contractYearsRemaining, playerCurrentCapHit } from '../utils/contractFormatting.js';
import { describeRookieLockout, getRookieLockoutDetail } from '../../core/contracts/rookieContractRules.js';

const formatCapHit = (value, digits = 1) => (value == null ? '—' : Number(value).toFixed(digits));

function marketRate(pos, ovr) {
  const byOvr = (elite, star, depth) => {
    if ((ovr ?? 0) >= 90) return elite;
    if ((ovr ?? 0) >= 80) return star;
    return depth;
  };
  if (pos === 'QB') return byOvr(40, 27, 6);
  if (pos === 'WR' || pos === 'CB') return byOvr(24, 16, 7);
  if (pos === 'RB') return byOvr(14, 9, 4);
  if (pos === 'OL' || pos === 'DL') return byOvr(21, 13, 6);
  if (pos === 'LB' || pos === 'TE') return byOvr(17, 10, 5);
  if (pos === 'K' || pos === 'P') return 2;
  return byOvr(16, 10, 5);
}

export default function CapManager({ league, actions }) {
  const userTeam = (Array.isArray(league?.teams) ? league?.teams : []).find((t) => t?.id === league?.userTeamId) ?? null;
  const roster = Array.isArray(userTeam?.roster) ? userTeam?.roster : [];
  // Baseline: the worker's canonical cap fields, read verbatim (never re-summed
  // from the roster; capUsed already includes dead money).
  const cap = useMemo(() => deriveTeamCapSnapshot(userTeam), [userTeam]);
  const capSpace = cap.capRoom;
  // Pending free agency offers reserve cap room until they resolve. This is a
  // projection, shown separately from the baseline snapshot.
  const reservedPendingCap = useMemo(
    () => (Array.isArray(league?.pendingOffers) ? league.pendingOffers : [])
      .filter((row) => row?.status === 'pending')
      .reduce((sum, row) => sum + (Number(row?.annualCapHit) || 0), 0),
    [league?.pendingOffers],
  );
  const effectiveCapSpace = capSpace == null ? null : capSpace - reservedPendingCap;
  const [ext, setExt] = useState(null);
  const [offer, setOffer] = useState({ years: 3, salary: 8, guaranteedPct: 50 });

  const usedPct = cap.usedPct;
  const usageColor = usedPct == null ? '#6b7280' : usedPct < 75 ? '#34C759' : usedPct <= 92.5 ? '#FF9F0A' : '#FF453A';

  return (
    <div className="card-premium" style={{ padding: 16 }}>
      <h3>
        Cap Space: <span data-testid="cap-manager-room">{formatMoneyM(capSpace)}</span> remaining of{' '}
        <span data-testid="cap-manager-total">{formatMoneyM(cap.capTotal)}</span>
      </h3>
      <div style={{ height: 10, background: '#1f2937', borderRadius: 999, overflow: 'hidden', marginBottom: 8 }}>
        <div style={{ width: `${usedPct == null ? 0 : Math.min(100, usedPct)}%`, height: '100%', background: usageColor }} />
      </div>
      <div style={{ marginBottom: 4 }}>Cap Used: <span data-testid="cap-manager-used">{formatMoneyM(cap.capUsed)}</span> (includes dead money)</div>
      <div style={{ marginBottom: reservedPendingCap > 0 ? 4 : 16 }}>Dead Cap: <span data-testid="cap-manager-dead">{formatMoneyM(cap.deadCap)}</span></div>
      {reservedPendingCap > 0 && (
        <div style={{ marginBottom: 16 }}>
          Pending FA offers reserve ${reservedPendingCap.toFixed(1)}M · Effective cap space: {formatMoneyM(effectiveCapSpace)}
        </div>
      )}

      <table style={{ width: '100%', fontSize: 13 }}>
        <thead><tr><th>Name</th><th>Pos</th><th>OVR</th><th>Age</th><th>Cap Hit ($M)</th><th>Yrs</th><th>Actions</th></tr></thead>
        <tbody>
          {roster.map((p) => {
            const capHit = playerCurrentCapHit(p);
            const years = p?.contract ? contractYearsRemaining(p) : null;
            // ROOKIE_LOCKOUT: the worker refuses these for a locked rookie, so
            // the buttons are disabled with the reason instead of erroring.
            const rookieLock = getRookieLockoutDetail(p, { phase: league?.phase });
            const lockReason = rookieLock.locked ? describeRookieLockout(rookieLock, p?.name ?? 'This player') : undefined;
            return (
              <tr key={p?.id}>
                <td>{p?.name}</td><td>{p?.pos}</td><td>{p?.ovr ?? 0}</td><td>{p?.age ?? 0}</td>
                <td data-testid="cap-manager-cap-hit">{formatCapHit(capHit, capHitDisplayDigits(p))}</td><td data-testid="cap-manager-years">{years == null ? '—' : years}</td>
                <td style={{ display: 'flex', gap: 6 }}>
                  <button disabled={rookieLock.locked} title={lockReason} data-testid={`cap-manager-restructure-${p?.id}`} onClick={() => actions?.restructureContract?.(p?.id, userTeam?.id)}>Restructure</button>
                  <button onClick={() => actions?.releasePlayer?.(p?.id, userTeam?.id)}>Release</button>
                  <button disabled={rookieLock.locked} title={lockReason} onClick={() => { setExt(p); setOffer({ years: 3, salary: Number((capHit ?? 8).toFixed(1)), guaranteedPct: 50 }); }}>Extend</button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      {ext && (
        <div style={{ marginTop: 12, padding: 12, border: '1px solid #374151', borderRadius: 8 }}>
          <strong>Contract Offer: {ext?.name}</strong>
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <input type="range" min="1" max="5" value={offer.years} onChange={(e) => setOffer((o) => ({ ...o, years: Number(e.target.value) }))} />
            <input type="range" min="1" max="45" value={offer.salary} onChange={(e) => setOffer((o) => ({ ...o, salary: Number(e.target.value) }))} />
            <input type="range" min="0" max="100" value={offer.guaranteedPct} onChange={(e) => setOffer((o) => ({ ...o, guaranteedPct: Number(e.target.value) }))} />
          </div>
          <div>New cap hit: ${offer.salary.toFixed(1)}M/yr</div>
          <button
            disabled={capSpace == null || offer.salary > capSpace || offer.salary < (marketRate(ext?.pos, ext?.ovr) * 0.9)}
            onClick={() => {
              actions?.extendContract?.(ext?.id, userTeam?.id, {
                years: offer.years,
                baseAnnual: offer.salary,
                salary: offer.salary,
                guaranteedPct: offer.guaranteedPct / 100,
                guaranteed: Number((offer.salary * offer.years * (offer.guaranteedPct / 100)).toFixed(1)),
              });
              setExt(null);
            }}
          >
            Sign
          </button>
          <button onClick={() => setExt(null)}>Cancel</button>
        </div>
      )}
    </div>
  );
}
