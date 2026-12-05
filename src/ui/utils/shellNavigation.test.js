import { describe, it, expect } from 'vitest';
import {
  SHELL_SECTIONS,
  getShellSectionForDashboardTab,
  normalizeDashboardTab,
  normalizeShellSectionId,
  isKnownDashboardTab,
} from './shellNavigation.js';

describe('shell navigation mapping', () => {
  it('normalizes legacy aliases to canonical dashboard tabs', () => {
    expect(normalizeDashboardTab('Weekly Hub')).toBe('HQ');
    expect(normalizeDashboardTab('📰 News')).toBe('News');
    expect(normalizeDashboardTab('History')).toBe('History Hub');
    expect(normalizeDashboardTab('Trades')).toBe('Transactions');
    expect(normalizeDashboardTab('FA Hub')).toBe('Free Agency');
  });

  it('maps dashboard tabs into the five shell sections', () => {
    expect(getShellSectionForDashboardTab('HQ')).toBe('dashboard');
    expect(getShellSectionForDashboardTab('Roster')).toBe('roster');
    expect(getShellSectionForDashboardTab('Transactions')).toBe('transactions');
    expect(getShellSectionForDashboardTab('Draft')).toBe('transactions');
    expect(getShellSectionForDashboardTab('Contract Center')).toBe('transactions');
    expect(getShellSectionForDashboardTab('Standings')).toBe('league');
    expect(getShellSectionForDashboardTab('News')).toBe('league');
    expect(getShellSectionForDashboardTab('Story')).toBe('league');
    expect(getShellSectionForDashboardTab('League Pulse')).toBe('league');
    expect(getShellSectionForDashboardTab('Season Recap')).toBe('league');
    expect(getShellSectionForDashboardTab('Game Plan')).toBe('gameplan');
    expect(getShellSectionForDashboardTab('Depth Chart')).toBe('gameplan');
    // Aliases resolve through their canonical tab.
    expect(getShellSectionForDashboardTab('Trades')).toBe('transactions');
    expect(getShellSectionForDashboardTab('📰 News')).toBe('league');
  });

  it('accepts legacy section and mobile ids as section inputs', () => {
    expect(normalizeShellSectionId('hq')).toBe('dashboard');
    expect(normalizeShellSectionId('team')).toBe('roster');
    expect(normalizeShellSectionId('news')).toBe('league');
    expect(normalizeShellSectionId('weekly')).toBe('dashboard');
    expect(normalizeShellSectionId('trade')).toBe('transactions');
    expect(normalizeShellSectionId('history')).toBe('league');
    expect(normalizeShellSectionId(undefined)).toBe('dashboard');
    for (const id of Object.values(SHELL_SECTIONS)) expect(normalizeShellSectionId(id)).toBe(id);
  });

  it('knows every canonical tab and rejects unknown ids', () => {
    expect(isKnownDashboardTab('Trades')).toBe(true);
    expect(isKnownDashboardTab('Not A Tab')).toBe(false);
  });
});
