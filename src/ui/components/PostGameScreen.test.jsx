/** @vitest-environment jsdom */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderToString } from 'react-dom/server';
import { cleanup, fireEvent, render, act, screen } from '@testing-library/react';
import PostGameScreen from './PostGameScreen.jsx';

describe('PostGameScreen resilience', () => {
  it('renders without crashing when logs are missing', () => {
    const html = renderToString(
      <PostGameScreen
        homeTeam={{ id: 1, abbr: 'HME', name: 'Home' }}
        awayTeam={{ id: 2, abbr: 'AWY', name: 'Away' }}
        homeScore={21}
        awayScore={14}
        userTeamId={1}
        onContinue={() => {}}
      />,
    );

    expect(html).toContain('Back to Hub');
  });
});

describe('PostGameScreen onArchiveReady payload', () => {
  beforeEach(() => { cleanup(); });

  it('persists the canonical playerStats (not narration logs) in the archive payload', async () => {
    const archiveSpy = vi.fn();
    // Canonical box score is the authority; narration logs must NOT be the
    // source of archived player totals.
    const playerStats = {
      home: {
        10: { name: 'Home QB', pos: 'QB', stats: { passComp: 24, passAtt: 34, passYd: 288, passTD: 3 } },
        30: { name: 'Home RB', pos: 'RB', stats: { rushAtt: 18, rushYd: 92, rushTD: 1 } },
      },
      away: {
        20: { name: 'Away QB', pos: 'QB', stats: { passComp: 19, passAtt: 30, passYd: 205 } },
      },
    };
    const logs = [
      { teamId: 1, passer: { id: 99, name: 'Narration Ghost QB', pos: 'QB' }, passYds: 15, completed: true },
    ];

    await act(async () => {
      render(
        <PostGameScreen
          homeTeam={{ id: 1, abbr: 'HME', name: 'Home' }}
          awayTeam={{ id: 2, abbr: 'AWY', name: 'Away' }}
          homeScore={28}
          awayScore={21}
          userTeamId={1}
          boxScoreGameId="test-game-123"
          logs={logs}
          playerStats={playerStats}
          week={3}
          onArchiveReady={archiveSpy}
          onContinue={() => {}}
        />,
      );
    });

    expect(archiveSpy).toHaveBeenCalledOnce();
    const payload = archiveSpy.mock.calls[0][0];
    expect(payload.playerStats).toEqual(playerStats);
    // The narration-only "ghost" passer never leaks into archived player stats.
    const allNames = [...Object.values(payload.playerStats.home), ...Object.values(payload.playerStats.away)].map((r) => r.name);
    expect(allNames).not.toContain('Narration Ghost QB');
  });

  it('persists canonical teamStats unchanged when supplied', async () => {
    const archiveSpy = vi.fn();
    const playerStats = { home: { 10: { name: 'Home QB', pos: 'QB', stats: { passAtt: 1, passComp: 1, passYd: 12 } } }, away: {} };
    const teamStats = {
      home: { passYards: 12, rushYards: 90, totalYards: 102, firstDowns: 11, thirdDownMade: 4, thirdDownAtt: 9, redZoneMade: 1, redZoneAtt: 2, turnovers: 0, plays: 55, yardsPerPlay: 1.85 },
      away: { passYards: 0, rushYards: 80, totalYards: 80, firstDowns: 8, thirdDownMade: 2, thirdDownAtt: 8, redZoneMade: 0, redZoneAtt: 1, turnovers: 1, plays: 50, yardsPerPlay: 1.6 },
    };

    await act(async () => {
      render(
        <PostGameScreen
          homeTeam={{ id: 1, abbr: 'HME', name: 'Home' }}
          awayTeam={{ id: 2, abbr: 'AWY', name: 'Away' }}
          homeScore={10}
          awayScore={7}
          userTeamId={1}
          boxScoreGameId="team-stats-game"
          playerStats={playerStats}
          teamStats={teamStats}
          week={1}
          onArchiveReady={archiveSpy}
          onContinue={() => {}}
        />,
      );
    });

    expect(archiveSpy).toHaveBeenCalledOnce();
    expect(archiveSpy.mock.calls[0][0].teamStats).toBe(teamStats);
  });

  it('preserves player names in canonical playerStats', async () => {
    const archiveSpy = vi.fn();
    const playerStats = {
      home: { 10: { name: 'Home QB', pos: 'QB', stats: { passComp: 18, passAtt: 27, passYd: 210 } } },
      away: { 20: { name: 'Away QB', pos: 'QB', stats: { passComp: 14, passAtt: 24, passYd: 160 } } },
    };

    await act(async () => {
      render(
        <PostGameScreen
          homeTeam={{ id: 1, abbr: 'HME', name: 'Home' }}
          awayTeam={{ id: 2, abbr: 'AWY', name: 'Away' }}
          homeScore={17}
          awayScore={14}
          userTeamId={1}
          boxScoreGameId="test-game-456"
          playerStats={playerStats}
          week={1}
          onArchiveReady={archiveSpy}
          onContinue={() => {}}
        />,
      );
    });

    expect(archiveSpy).toHaveBeenCalledOnce();
    const payload = archiveSpy.mock.calls[0][0];
    const homeQB = Object.values(payload.playerStats.home).find((r) => r.name === 'Home QB');
    const awayQB = Object.values(payload.playerStats.away).find((r) => r.name === 'Away QB');
    expect(homeQB).toBeDefined();
    expect(awayQB).toBeDefined();
    expect(homeQB.stats.passAtt).toBeGreaterThanOrEqual(1);
    expect(awayQB.stats.passAtt).toBeGreaterThanOrEqual(1);
  });

  it('does not crash when canonical stats are absent and still archives empty playerStats', async () => {
    const archiveSpy = vi.fn();
    await act(async () => {
      render(
        <PostGameScreen
          homeTeam={{ id: 1, abbr: 'HME', name: 'Home' }}
          awayTeam={{ id: 2, abbr: 'AWY', name: 'Away' }}
          homeScore={3}
          awayScore={0}
          userTeamId={1}
          boxScoreGameId="empty-game"
          logs={[]}
          week={2}
          onArchiveReady={archiveSpy}
          onContinue={() => {}}
        />,
      );
    });
    expect(archiveSpy).toHaveBeenCalledOnce();
    const payload = archiveSpy.mock.calls[0][0];
    expect(payload.playerStats).toBeDefined();
    expect(payload.playerStats.home).toEqual({});
    expect(payload.playerStats.away).toEqual({});
  });

  it('does not persist archives or allow Game Book navigation when the strict final is missing', async () => {
    const archiveSpy = vi.fn();
    const openSpy = vi.fn();
    await act(async () => {
      render(
        <PostGameScreen
          homeTeam={{ id: 1, abbr: 'HME', name: 'Home' }}
          awayTeam={{ id: 2, abbr: 'AWY', name: 'Away' }}
          homeScore={null}
          awayScore={null}
          userTeamId={1}
          boxScoreGameId="pending-game"
          logs={[]}
          week={2}
          onArchiveReady={archiveSpy}
          onOpenBoxScore={openSpy}
          onContinue={() => {}}
        />,
      );
    });

    expect(document.body.textContent).not.toMatch(/VICTORY|DEFEAT|\\bTIE\\b|Game saved/i);
    expect(archiveSpy).not.toHaveBeenCalled();
    const cta = screen.getByTestId('box-score-trigger');
    expect(cta.disabled).toBe(true);
    fireEvent.click(cta);
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('archives the CANONICAL scoring summary / quarter scores / event ledger, not narration moments (#1700)', async () => {
    const archiveSpy = vi.fn();
    // Narration logs that would otherwise seed a narration-derived scoring
    // summary via notableMoments — these must NOT win over the canonical ledger.
    const logs = [
      { text: 'TOUCHDOWN narration', isTouchdown: true, quarter: 1 },
      { text: 'field goal narration', quarter: 2 },
    ];
    const canonicalScoringSummary = [
      { id: 'g-evt-1', quarter: 1, teamId: 1, scoreType: 'touchdown', type: 'Touchdown', points: 7, scoreAfter: { home: 7, away: 0 } },
      { id: 'g-evt-2', quarter: 3, teamId: 2, scoreType: 'field_goal', type: 'Field Goal', points: 3, scoreAfter: { home: 7, away: 3 } },
    ];
    const canonicalQuarterScores = { home: [7, 0, 0, 0], away: [0, 0, 3, 0] };
    const canonicalEvents = [
      { eventId: 'g-evt-1', sequence: 1, quarter: 1, isScore: true, scoringTeamId: 1, points: 7, scoreAfter: { home: 7, away: 0 } },
      { eventId: 'g-evt-2', sequence: 2, quarter: 3, isScore: true, scoringTeamId: 2, points: 3, scoreAfter: { home: 7, away: 3 } },
    ];

    await act(async () => {
      render(
        <PostGameScreen
          homeTeam={{ id: 1, abbr: 'HME', name: 'Home' }}
          awayTeam={{ id: 2, abbr: 'AWY', name: 'Away' }}
          homeScore={7}
          awayScore={3}
          userTeamId={1}
          boxScoreGameId="canonical-ledger-game"
          logs={logs}
          scoringSummary={canonicalScoringSummary}
          quarterScores={canonicalQuarterScores}
          canonicalEvents={canonicalEvents}
          week={4}
          onArchiveReady={archiveSpy}
          onContinue={() => {}}
        />,
      );
    });

    expect(archiveSpy).toHaveBeenCalledOnce();
    const payload = archiveSpy.mock.calls[0][0];
    // Canonical ledger wins — not the narration notableMoments.
    expect(payload.scoringSummary).toBe(canonicalScoringSummary);
    expect(payload.quarterScores).toEqual(canonicalQuarterScores);
    expect(payload.canonicalEvents).toBe(canonicalEvents);
    // Quarter totals reconcile to the final score.
    const total = (a) => a.reduce((x, y) => x + y, 0);
    expect(total(payload.quarterScores.home)).toBe(7);
    expect(total(payload.quarterScores.away)).toBe(3);
  });

  it('treats a genuine 0-0 canonical result as a real tie', async () => {
    const archiveSpy = vi.fn();
    await act(async () => {
      render(
        <PostGameScreen
          homeTeam={{ id: 1, abbr: 'HME', name: 'Home' }}
          awayTeam={{ id: 2, abbr: 'AWY', name: 'Away' }}
          homeScore={0}
          awayScore={0}
          userTeamId={1}
          boxScoreGameId="zero-zero-game"
          logs={[]}
          week={2}
          onArchiveReady={archiveSpy}
          onContinue={() => {}}
        />,
      );
    });

    expect(screen.getByTestId('postgame-result-banner').textContent).toContain('TIE');
    expect(screen.getByTestId('box-score-trigger').disabled).toBe(false);
    expect(archiveSpy).toHaveBeenCalledOnce();
    expect(archiveSpy.mock.calls[0][0]).toMatchObject({ homeScore: 0, awayScore: 0 });
  });
});

describe('PostGameScreen Escape', () => {
  beforeEach(() => { cleanup(); });
  const base = {
    homeTeam: { id: 1, abbr: 'HME', name: 'Home' },
    awayTeam: { id: 2, abbr: 'AWY', name: 'Away' },
    homeScore: 24,
    awayScore: 17,
    userTeamId: 1,
  };

  it('leaves the recap like "Back to Hub →", once', () => {
    const onContinue = vi.fn();
    render(<PostGameScreen {...base} onContinue={onContinue} />);
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it('ignores Escape another handler already consumed, and other keys', () => {
    const onContinue = vi.fn();
    render(<PostGameScreen {...base} onContinue={onContinue} />);
    fireEvent.keyDown(document, { key: 'Enter' });
    const consumed = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    consumed.preventDefault();
    document.dispatchEvent(consumed);
    expect(onContinue).not.toHaveBeenCalled();
  });

  it('"Back to Hub →" still continues', () => {
    const onContinue = vi.fn();
    render(<PostGameScreen {...base} onContinue={onContinue} />);
    fireEvent.click(screen.getByRole('button', { name: /Back to Hub/ }));
    expect(onContinue).toHaveBeenCalledTimes(1);
  });
});

describe('buildPostGameArchivePayload', () => {
  beforeEach(() => { cleanup(); });

  it('is exactly what the recap archives on mount (so Escape-dismissed games archive the same)', async () => {
    const { buildPostGameArchivePayload } = await import('./PostGameScreen.jsx');
    const input = {
      boxScoreGameId: 'g-esc-1',
      week: 4,
      homeTeam: { id: 1, abbr: 'HME', name: 'Home' },
      awayTeam: { id: 2, abbr: 'AWY', name: 'Away' },
      homeScore: 31,
      awayScore: 10,
      logs: [{ text: 'Touchdown run', isTouchdown: true, quarter: 2, clock: '4:11' }],
      playerStats: { home: { 7: { name: 'QB', pos: 'QB', stats: { passYd: 250 } } }, away: {} },
      scoringSummary: [{ quarter: 2, team: 'HME', points: 7 }],
      quarterScores: { home: [7, 7, 10, 7], away: [3, 0, 7, 0] },
    };
    const archiveSpy = vi.fn();
    await act(async () => {
      render(
        <PostGameScreen
          {...input}
          boxScoreGameId={input.boxScoreGameId}
          userTeamId={1}
          onArchiveReady={archiveSpy}
          onContinue={() => {}}
        />,
      );
    });
    expect(archiveSpy).toHaveBeenCalledTimes(1);
    expect(buildPostGameArchivePayload(input)).toEqual(archiveSpy.mock.calls[0][0]);
  });

  it('returns null without a game id or a strict final', async () => {
    const { buildPostGameArchivePayload } = await import('./PostGameScreen.jsx');
    expect(buildPostGameArchivePayload({ boxScoreGameId: null, homeScore: 1, awayScore: 0 })).toBeNull();
    expect(buildPostGameArchivePayload({ boxScoreGameId: 'g', homeScore: null, awayScore: 0 })).toBeNull();
  });
});
