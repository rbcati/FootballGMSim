import { describe, it, expect } from 'vitest';
import { NAV_GROUPS } from './primaryNav.js';
import { BASE_TABS, DYNAMIC_TABS, DASHBOARD_TAB_COMPONENTS, CONTEXTUAL_TABS } from './dashboardTabs.js';
import {
  SHELL_SECTIONS,
  SECTION_DEFAULT_TAB,
  getShellSectionForDashboardTab,
  normalizeDashboardTab,
  isKnownDashboardTab,
} from '../utils/shellNavigation.js';

const flatTabs = NAV_GROUPS.flatMap((group) => group.tabs);
const tabsFor = (sectionId) => NAV_GROUPS.find((g) => g.id === sectionId)?.tabs ?? [];

describe('five-section primary navigation', () => {
  it('exposes exactly the five shell sections in order', () => {
    expect(NAV_GROUPS.map((g) => g.id)).toEqual([
      SHELL_SECTIONS.dashboard,
      SHELL_SECTIONS.roster,
      SHELL_SECTIONS.transactions,
      SHELL_SECTIONS.league,
      SHELL_SECTIONS.gameplan,
    ]);
    expect(NAV_GROUPS.map((g) => g.title)).toEqual(['Dashboard', 'Roster', 'Transactions', 'League', 'Game Plan']);
  });

  it('houses News, Story and League Pulse under League', () => {
    for (const tab of ['News', 'Story', 'League Pulse']) expect(tabsFor(SHELL_SECTIONS.league)).toContain(tab);
  });

  it('keeps the Draft Room under Transactions (never hidden out of phase)', () => {
    expect(tabsFor(SHELL_SECTIONS.transactions)).toContain('Draft');
    expect(tabsFor(SHELL_SECTIONS.transactions)).toContain('Contract Center');
  });

  it('lists every sub-tab exactly once (no duplicate destinations)', () => {
    expect(new Set(flatTabs).size).toBe(flatTabs.length);
  });

  it('each section default tab belongs to that section', () => {
    for (const group of NAV_GROUPS) {
      expect(group.tabs).toContain(SECTION_DEFAULT_TAB[group.id]);
      expect(getShellSectionForDashboardTab(SECTION_DEFAULT_TAB[group.id])).toBe(group.id);
    }
  });
});

describe('exhaustive BASE_TABS mapping', () => {
  it('every BASE_TABS entry resolves to exactly one known destination', () => {
    for (const tab of BASE_TABS) {
      expect(isKnownDashboardTab(tab), `unknown tab ${tab}`).toBe(true);
      const canonical = normalizeDashboardTab(tab);
      expect(BASE_TABS, `${tab} aliases to ${canonical}, which is not a dashboard tab`).toContain(canonical);
      expect(Object.values(SHELL_SECTIONS)).toContain(getShellSectionForDashboardTab(tab));
    }
  });

  it('every canonical tab is reachable from its own section row (zero orphans)', () => {
    for (const tab of [...BASE_TABS, ...DYNAMIC_TABS]) {
      const canonical = normalizeDashboardTab(tab);
      if (CONTEXTUAL_TABS.includes(canonical)) continue;
      const section = getShellSectionForDashboardTab(canonical);
      expect(tabsFor(section), `${tab} → ${canonical} missing from ${section}`).toContain(canonical);
    }
  });

  it('only aliases are absent from the sub-tab rows', () => {
    const missing = BASE_TABS.filter((tab) => !flatTabs.includes(tab) && !CONTEXTUAL_TABS.includes(tab));
    expect(missing.sort()).toEqual(['History', 'Trades'].sort());
    for (const tab of missing) expect(normalizeDashboardTab(tab)).not.toBe(tab);
  });

  it('nav rows only list real tabs, and every tab names the component it renders', () => {
    for (const tab of flatTabs) expect([...BASE_TABS, ...DYNAMIC_TABS], tab).toContain(tab);
    for (const tab of [...BASE_TABS, ...DYNAMIC_TABS]) {
      const canonical = normalizeDashboardTab(tab);
      expect(DASHBOARD_TAB_COMPONENTS[canonical], `no component recorded for ${tab}`).toBeTruthy();
    }
  });
});
