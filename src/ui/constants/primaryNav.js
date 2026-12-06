import { SHELL_SECTIONS } from '../utils/shellNavigation.js';

// The five primary nav sections. Each section lists every sub-tab it owns, so
// no existing screen is left reachable only through a side door. Tab ids are
// unchanged from the legacy nav (only their grouping moved), so routing and
// `section-tab-*` test ids stay stable. A tab id appears in exactly one group.
//
// Not listed on purpose: 'Game Detail' (a contextual box-score screen that
// needs a game id; opened from scores) and the legacy aliases in
// shellNavigation.js (Trades, History, 📰 News, ...), which render the same
// content as their canonical tab.
export const NAV_GROUPS = [
  {
    id: SHELL_SECTIONS.dashboard,
    title: 'Dashboard',
    tabs: ['HQ', 'Offseason', '🤖 GM Advisor', 'God Mode'],
  },
  {
    id: SHELL_SECTIONS.roster,
    title: 'Roster',
    tabs: ['Team', 'Roster Hub', 'Roster', 'Injuries', 'Staff', 'Coaches', '🎙️ Coaches', 'Financials', '💰 Cap'],
  },
  {
    id: SHELL_SECTIONS.transactions,
    title: 'Transactions',
    tabs: ['Transactions', 'Free Agency', 'Contract Center', 'Draft', 'Draft Room', '🎓 Draft', 'Mock Draft'],
  },
  {
    id: SHELL_SECTIONS.league,
    title: 'League',
    tabs: [
      'League', 'News', 'Story', 'League Pulse',
      'Weekly Results', 'Schedule', 'Standings', 'Postseason', 'Stats', 'League Leaders', 'Leaders', 'Award Races', 'Analytics',
      'History Hub', 'Season Recap', 'Awards & Records', 'All-Time Records', 'Draft History', 'Team History', 'Hall of Fame', 'Almanac',
    ],
  },
  {
    id: SHELL_SECTIONS.gameplan,
    title: 'Game Plan',
    tabs: ['Game Plan', 'Weekly Prep', 'Depth Chart', 'Training', 'Strategy'],
  },
];

// Legacy export: the weekly-loop destinations HQ surfaces as next actions.
// Each must exist in the dashboard's BASE_TABS.
export const HQ_QUICK_TABS = ['Weekly Results', 'Schedule', 'Roster Hub', 'Standings', 'Free Agency', 'Transactions'];
