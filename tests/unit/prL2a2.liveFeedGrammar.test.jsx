/** @vitest-environment jsdom */
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import LiveGameViewer from '../../src/ui/components/LiveGameViewer.jsx';

afterEach(cleanup);

const teams = { homeTeam: { id: 1, abbr: 'MIA' }, awayTeam: { id: 0, abbr: 'BUF' }, finalScore: { home: 7, away: 0 } };

describe('PR L2a-2 live play-by-play grammar', () => {
  it.each([
    ['canonical ledger', { canonicalEvents: [{ id: 'e1', eventType: 'turnover', text: 'BUF drive ends with a interception.', driveNumber: 1, scoreAfter: { home: 0, away: 0 } }] }],
    ['legacy narration', { logs: [{ type: 'interception', text: 'BUF drive ends with a interception.', quarter: 1 }] }],
  ])('reads "an interception" from the %s and keeps the INT tag', (_label, feed) => {
    render(<LiveGameViewer {...teams} {...feed} initialMode="pause" />);
    const log = screen.getByRole('log');
    expect(log.textContent).toContain('BUF drive ends with an interception.');
    expect(log.textContent).not.toMatch(/\ba interception/);
    expect(log.querySelector('.feed-tag-turnover').textContent).toBe('INT');
  });
});
