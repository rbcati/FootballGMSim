import React, { useState, useEffect } from 'react';
import { SHELL_SECTIONS } from '../utils/shellNavigation.js';
import { formatPhase } from '../utils/displayLabels.js';
import GlossaryPopover from './GlossaryPopover.jsx';

// More-drawer destinations, grouped by the five primary sections. Entries are
// canonical dashboard tab ids unless explicitly marked as an App-owned action
// (currently Saves). Each section's full sub-tab list is also reachable from
// the scrollable sub-tab row at the top of the dashboard.
export const MORE_GROUPS = [
  {
    title: 'Dashboard',
    items: [
      { id: 'HQ', label: 'Franchise HQ', icon: HomeIcon },
      { id: 'Offseason', label: 'Offseason', icon: HomeIcon },
      { id: '🤖 GM Advisor', label: 'GM Advisor', icon: AdvisorIcon },
      { id: 'God Mode', label: 'God Mode', icon: GodModeIcon },
    ],
  },
  {
    title: 'Roster',
    items: [
      { id: 'Roster Hub', label: 'Roster Hub', icon: RosterIcon },
      { id: 'Injuries', label: 'Injuries', icon: InjuryIcon },
      { id: 'Staff', label: 'Staff', icon: StaffIcon },
      { id: '💰 Cap', label: 'Salary Cap', icon: FinancesIcon },
      { id: 'Financials', label: 'Finances', icon: FinancesIcon },
    ],
  },
  {
    title: 'Transactions',
    items: [
      { id: 'Transactions', label: 'Trade', icon: TradesIcon },
      { id: 'Free Agency', label: 'Free Agency', icon: FAIcon },
      { id: 'Contract Center', label: 'Contracts', icon: ContractIcon },
      { id: 'Draft', label: 'Draft Room', icon: DraftIcon },
    ],
  },
  {
    title: 'League',
    items: [
      { id: 'News', label: 'News', icon: NewsIcon },
      { id: 'Weekly Results', label: 'Weekly Results', icon: StandingsIcon },
      { id: 'Schedule', label: 'Schedule', icon: DraftIcon },
      { id: 'Standings', label: 'Standings', icon: StandingsIcon },
      { id: 'Stats', label: 'League Stats', icon: AnalyticsIcon },
      { id: 'Analytics', label: 'Analytics', icon: AnalyticsIcon },
      { id: 'History Hub', label: 'History', icon: HomeIcon },
      { id: 'Awards & Records', label: 'Awards & Records', icon: StandingsIcon },
    ],
  },
  {
    title: 'Game Plan',
    items: [
      { id: 'Game Plan', label: 'Game Plan', icon: TrainingIcon },
      { id: 'Weekly Prep', label: 'Weekly Prep', icon: TrainingIcon },
      { id: 'Depth Chart', label: 'Depth Chart', icon: RosterIcon },
      { id: 'Training', label: 'Training', icon: TrainingIcon },
    ],
  },
  {
    title: 'Game',
    items: [
      { id: 'Saves', label: 'Saves', icon: SaveIcon, action: 'app', value: 'saves' },
    ],
  },
];

// Bottom bar: the five primary sections (horizontally scrollable on narrow
// phones) plus the More drawer.
export const BOTTOM_TABS = [
  { id: 'Dashboard', label: 'Dashboard', icon: HomeIcon, action: 'section', value: SHELL_SECTIONS.dashboard },
  { id: 'Roster', label: 'Roster', icon: RosterIcon, action: 'section', value: SHELL_SECTIONS.roster },
  { id: 'Transactions', label: 'Transactions', icon: TradesIcon, action: 'section', value: SHELL_SECTIONS.transactions },
  { id: 'League', label: 'League', icon: StandingsIcon, action: 'section', value: SHELL_SECTIONS.league },
  { id: 'Game Plan', label: 'Game Plan', icon: TrainingIcon, action: 'section', value: SHELL_SECTIONS.gameplan },
  { id: 'More', label: 'More', icon: MoreIcon, action: 'menu', value: 'more' },
];

export default function MobileNav({ activeSection, activeTab, onSectionChange, onDestinationChange, onAppAction, league, collapsed = false }) {
  const [menuOpen, setMenuOpen] = useState(false);

  // Route-change cleanup: any navigation — section OR tab — closes the More
  // drawer, so returning from game-day surfaces (postgame, Game Book) can
  // never land on HQ with a stale drawer still open or mid-transition.
  useEffect(() => setMenuOpen(false), [activeSection, activeTab]);

  // When the navigation chrome is collapsed (e.g. focused Game Book review),
  // close any open More drawer so it cannot linger over the review surface.
  useEffect(() => {
    if (collapsed) setMenuOpen(false);
  }, [collapsed]);

  useEffect(() => {
    const handleKey = (e) => e.key === 'Escape' && setMenuOpen(false);
    if (menuOpen) {
      document.addEventListener('keydown', handleKey);
      document.body.style.overflow = 'hidden';
    }
    return () => {
      document.removeEventListener('keydown', handleKey);
      document.body.style.overflow = '';
    };
  }, [menuOpen]);

  const handleSectionClick = (sectionId) => {
    onSectionChange?.(sectionId);
    setMenuOpen(false);
    window.scrollTo(0, 0);
  };

  const handleDestinationClick = (tab) => {
    onDestinationChange?.(tab);
    setMenuOpen(false);
    window.scrollTo(0, 0);
  };

  const handleMenuItemClick = (item) => {
    if (item.action === 'app') {
      onAppAction?.(item.value);
      setMenuOpen(false);
      window.scrollTo(0, 0);
      return;
    }
    handleDestinationClick(item.id);
  };

  const hasTeamAlerts = Boolean((league?.incomingTradeOffers ?? []).length) || Boolean((league?.teams ?? []).find((team) => Number(team?.id) === Number(league?.userTeamId))?.roster?.some((player) => Number(player?.injuryWeeksRemaining ?? player?.injuredWeeks ?? player?.injury?.gamesRemaining ?? 0) > 0));
  const hasLeagueAlerts = Boolean((league?.newsItems ?? []).length);

  return (
    <>
      {menuOpen && <div className="mobile-nav-backdrop" onClick={() => setMenuOpen(false)} aria-hidden="true" />}

      <nav className={`mobile-nav-panel mobile-nav-panel-premium ${menuOpen ? 'open' : ''}`} aria-label="More navigation">
        <div className="mobile-nav-header">
          <h2 className="mobile-nav-title">Command Menu</h2>
          {league && <p className="mobile-nav-subtitle">{league.year ?? league.seasonId} · {formatPhase(league.phase)}</p>}
        </div>

        <div className="mobile-nav-items grouped">
          {MORE_GROUPS.map((group) => (
            <section key={group.title} className="mobile-nav-group">
              <h3 className="mobile-nav-group-title">{group.title}</h3>
              {group.items.map((item) => {
                const Icon = item.icon;
                return (
                  <button key={item.id} className="mobile-nav-item mobile-nav-item-premium" onClick={() => handleMenuItemClick(item)}>
                    <Icon size={20} />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </section>
          ))}
          <section className="mobile-nav-group" aria-labelledby="mobile-help-heading">
            <h3 id="mobile-help-heading" className="mobile-nav-group-title">Help</h3>
            <GlossaryPopover embedded />
          </section>
        </div>
      </nav>

      <div
        className={`mobile-bottom-bar premium-bottom-nav${collapsed ? ' is-collapsed' : ''}`}
        data-layout-owner="global-app-navigation"
        data-collapsed={collapsed ? 'true' : 'false'}
        aria-hidden={collapsed || undefined}
      >
        {BOTTOM_TABS.map((tab) => {
          const Icon = tab.icon;
          const isActive = (tab.action === 'section' && activeSection === tab.value)
            || (tab.action === 'destination' && activeTab === tab.value)
            || (tab.action === 'menu' && menuOpen);
          const onClick = () => {
            if (tab.action === 'section') return handleSectionClick(tab.value);
            if (tab.action === 'destination') return handleDestinationClick(tab.value);
            return setMenuOpen((prev) => !prev);
          };
          return (
            <button
              key={tab.id}
              className={`mobile-bottom-tab premium-bottom-tab ${isActive ? 'active' : ''}`}
              onClick={onClick}
              aria-label={tab.ariaLabel ?? tab.label}
              data-testid={`mobile-nav-${tab.value}`}
              aria-current={tab.action !== 'menu' && isActive ? 'page' : undefined}
              aria-expanded={tab.action === 'menu' ? menuOpen : undefined}
            >
              <Icon size={20} />
              <span className="mobile-bottom-label">{tab.label}</span>
              {(tab.id === 'Roster' && hasTeamAlerts) || (tab.id === 'League' && hasLeagueAlerts) ? <span className="mobile-bottom-tab__badge" aria-hidden /> : null}
            </button>
          );
        })}
      </div>
    </>
  );
}

function HomeIcon({ size = 24 }) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M3 10.5 12 3l9 7.5V21H3z" /><path d="M9 21v-6h6v6" /></svg>; }
function StandingsIcon({ size = 24 }) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M5 6h14M5 12h14M5 18h14" /></svg>; }
function RosterIcon({ size = 24 }) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="9" cy="7" r="4" /><path d="M2 21v-2a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v2" /></svg>; }
function NewsIcon({ size = 24 }) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M4 5h14a2 2 0 0 1 2 2v12H6a2 2 0 0 1-2-2z" /><path d="M8 9h8M8 13h8M8 17h5" /></svg>; }
function FAIcon({ size = 24 }) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M16 4v8M20 8h-8" /><circle cx="8" cy="8" r="4" /><path d="M2 21v-1a5 5 0 0 1 5-5h2" /></svg>; }
function TradesIcon({ size = 24 }) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="m17 1 4 4-4 4" /><path d="M3 11V9a4 4 0 0 1 4-4h14" /><path d="m7 23-4-4 4-4" /><path d="M21 13v2a4 4 0 0 1-4 4H3" /></svg>; }
function DraftIcon({ size = 24 }) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M14 2H6a2 2 0 0 0-2 2v16h16V8z" /><path d="M14 2v6h6" /></svg>; }
function StaffIcon({ size = 24 }) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5" /><circle cx="9" cy="7" r="4" /><path d="M23 21v-2a4 4 0 0 0-3-3.87" /></svg>; }
function TrainingIcon({ size = 24 }) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="m2 12 5-5 4 4 6-6 5 5" /><path d="M2 20h20" /></svg>; }
function InjuryIcon({ size = 24 }) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M10 2v7l-2 2 8 8 2-2-8-8 2-2h7" /></svg>; }
function FinancesIcon({ size = 24 }) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M12 2v20" /><path d="M17 6H9a3 3 0 1 0 0 6h6a3 3 0 1 1 0 6H6" /></svg>; }
function AdvisorIcon({ size = 24 }) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="3" y="4" width="18" height="13" rx="2" /><path d="M8 21h8M12 17v4" /></svg>; }
function ContractIcon({ size = 24 }) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M8 3h8l5 5v13H3V3z" /><path d="M8 3v5h5" /></svg>; }
function SaveIcon({ size = 24 }) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z" /><path d="M17 21v-8H7v8" /></svg>; }
function GodModeIcon({ size = 24 }) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M12 2 4 7v10l8 5 8-5V7z" /><path d="M12 22V12" /></svg>; }
function AnalyticsIcon({ size = 24 }) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M3 3v18h18" /><path d="m7 15 4-4 3 3 5-6" /></svg>; }
function MoreIcon({ size = 24 }) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="5" cy="12" r="1.5" /><circle cx="12" cy="12" r="1.5" /><circle cx="19" cy="12" r="1.5" /></svg>; }
