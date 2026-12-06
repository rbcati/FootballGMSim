// Shell navigation model: five primary sections. Every dashboard tab id (the
// string stored in LeagueDashboard's `activeTab`) belongs to exactly one
// section. Tab ids themselves are unchanged from the legacy nav, so deep links,
// `section-tab-*` test ids and the per-tab render blocks stay stable — only the
// grouping changed.
export const SHELL_SECTIONS = Object.freeze({
  dashboard: 'dashboard',
  roster: 'roster',
  transactions: 'transactions',
  league: 'league',
  gameplan: 'gameplan',
});

export const SECTION_DEFAULT_TAB = Object.freeze({
  [SHELL_SECTIONS.dashboard]: 'HQ',
  [SHELL_SECTIONS.roster]: 'Team',
  [SHELL_SECTIONS.transactions]: 'Transactions',
  [SHELL_SECTIONS.league]: 'League',
  [SHELL_SECTIONS.gameplan]: 'Game Plan',
});

// Legacy tab ids that render the same content as a canonical tab. They are
// normalized on navigation, so they never appear as separate destinations.
const DASHBOARD_TAB_ALIASES = Object.freeze({
  'Weekly Hub': 'HQ',
  Home: 'HQ',
  'Trade Center': 'Transactions',
  'Trade Finder': 'Transactions',
  Trades: 'Transactions',
  'FA Hub': 'Free Agency',
  '📰 News': 'News',
  History: 'History Hub',
});

export const DASHBOARD_TAB_ALIAS_ENTRIES = DASHBOARD_TAB_ALIASES;

// Canonical tab id -> section. Exactly one section per tab.
const TAB_TO_SECTION = Object.freeze({
  // Dashboard
  HQ: SHELL_SECTIONS.dashboard,
  Offseason: SHELL_SECTIONS.dashboard,
  '🤖 GM Advisor': SHELL_SECTIONS.dashboard,
  'God Mode': SHELL_SECTIONS.dashboard,

  // Roster
  Team: SHELL_SECTIONS.roster,
  'Roster Hub': SHELL_SECTIONS.roster,
  Roster: SHELL_SECTIONS.roster,
  Injuries: SHELL_SECTIONS.roster,
  Staff: SHELL_SECTIONS.roster,
  Coaches: SHELL_SECTIONS.roster,
  '🎙️ Coaches': SHELL_SECTIONS.roster,
  Financials: SHELL_SECTIONS.roster,
  '💰 Cap': SHELL_SECTIONS.roster,

  // Transactions
  Transactions: SHELL_SECTIONS.transactions,
  'Free Agency': SHELL_SECTIONS.transactions,
  'Contract Center': SHELL_SECTIONS.transactions,
  Draft: SHELL_SECTIONS.transactions,
  'Draft Room': SHELL_SECTIONS.transactions,
  '🎓 Draft': SHELL_SECTIONS.transactions,
  'Mock Draft': SHELL_SECTIONS.transactions,

  // League (news, story and league pulse live here)
  League: SHELL_SECTIONS.league,
  News: SHELL_SECTIONS.league,
  Story: SHELL_SECTIONS.league,
  'League Pulse': SHELL_SECTIONS.league,
  Standings: SHELL_SECTIONS.league,
  Schedule: SHELL_SECTIONS.league,
  'Weekly Results': SHELL_SECTIONS.league,
  Postseason: SHELL_SECTIONS.league,
  Stats: SHELL_SECTIONS.league,
  'League Leaders': SHELL_SECTIONS.league,
  Leaders: SHELL_SECTIONS.league,
  'Award Races': SHELL_SECTIONS.league,
  Analytics: SHELL_SECTIONS.league,
  'History Hub': SHELL_SECTIONS.league,
  Almanac: SHELL_SECTIONS.league,
  'Draft History': SHELL_SECTIONS.league,
  'Team History': SHELL_SECTIONS.league,
  'Hall of Fame': SHELL_SECTIONS.league,
  'Awards & Records': SHELL_SECTIONS.league,
  'All-Time Records': SHELL_SECTIONS.league,
  'Season Recap': SHELL_SECTIONS.league,
  'Game Detail': SHELL_SECTIONS.league,

  // Game Plan
  'Game Plan': SHELL_SECTIONS.gameplan,
  'Weekly Prep': SHELL_SECTIONS.gameplan,
  'Depth Chart': SHELL_SECTIONS.gameplan,
  Training: SHELL_SECTIONS.gameplan,
  Strategy: SHELL_SECTIONS.gameplan,
});

export function isKnownDashboardTab(tab) {
  const normalized = normalizeDashboardTab(tab);
  return Object.prototype.hasOwnProperty.call(TAB_TO_SECTION, normalized);
}

// Section ids from the previous four-section shell (and older mobile ids) map
// onto the new five sections so persisted or external section ids still work.
const LEGACY_SECTION_ID_TO_SECTION = Object.freeze({
  hq: SHELL_SECTIONS.dashboard,
  team: SHELL_SECTIONS.roster,
  news: SHELL_SECTIONS.league,
  weekly: SHELL_SECTIONS.dashboard,
  home: SHELL_SECTIONS.dashboard,
  roster: SHELL_SECTIONS.roster,
  standings: SHELL_SECTIONS.league,
  schedule: SHELL_SECTIONS.league,
  leaders: SHELL_SECTIONS.league,
  trade: SHELL_SECTIONS.transactions,
  freeagency: SHELL_SECTIONS.transactions,
  draft: SHELL_SECTIONS.transactions,
  history: SHELL_SECTIONS.league,
});

export function normalizeDashboardTab(tab) {
  return DASHBOARD_TAB_ALIASES[tab] ?? tab;
}

export function getShellSectionForDashboardTab(tab) {
  const normalized = normalizeDashboardTab(tab);
  return TAB_TO_SECTION[normalized] ?? SHELL_SECTIONS.dashboard;
}

export function normalizeShellSectionId(input) {
  if (!input) return SHELL_SECTIONS.dashboard;
  if (Object.values(SHELL_SECTIONS).includes(input)) return input;
  return LEGACY_SECTION_ID_TO_SECTION[input] ?? SHELL_SECTIONS.dashboard;
}

/** Every canonical tab id with its section (for audits and tests). */
export function listCanonicalDashboardTabs() {
  return Object.entries(TAB_TO_SECTION).map(([tab, section]) => ({ tab, section }));
}
