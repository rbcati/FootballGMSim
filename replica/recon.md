# Recon map: Pocket Football GM 3 + ZenGM Football (Football GM)

Scope: Core American-football GM loop — new league, staff/roster building, contracts & cap, trades, draft/scouting, free agency, season sim (including watch/box score), standings/playoffs, and dynasty persistence. Not: play-calling micromanagement as a coach, multiplayer leagues, or licensed NFL IP.
For: FootballGMSim (this repo) — clean-room feature/UX reference to close gaps and differentiate, not to ship a look-alike or fork.
Date: 2026-12-13

## Scope assumptions (proposed; correct if wrong)

| Question | Assumed answer |
| --- | --- |
| Apps / platforms | **Pocket GM 3: Football Sim** (iPhone, paid one-time ~$2.99) and **ZenGM Football / Football GM** (web, free, `play.football-gm.com`) |
| Slice | Core dynasty GM loop + season calendar; include staff (Pocket) and God Mode / league files (ZenGM) as *should* / *could* where they define the product |
| Audience | This project's own Football GM SPA |

## Terms & clean-room constraints

- **ZenGM source is not open source.** Viewing is allowed; hosting a playable fork or competing by redistributing their software is forbidden ([LICENSE.md](https://github.com/zengm-games/zengm/blob/master/LICENSE.md)). This recon uses **public UI, manuals, changelog, and marketing only** — no reading of their JS bundles or repo for implementation.
- **Pocket GM:** public App Store / marketing / community guides only. No paid-app account was available in this environment. Dev has publicly said they welcome competition but not plagiarism (UI/layout clones). Prefer **patterns and mechanics**, not pixel-matched UI.
- Screenshots under `replica/screens/` are **reference only** and must never ship in the product.

## Sources

| # | source | URL | notes |
| --- | --- | --- | --- |
| 1 | ZenGM Football marketing | https://football-gm.com/ | Positioning, free promise, screenshots |
| 2 | ZenGM Football play app | https://play.football-gm.com/ | Live UI walkthrough 2026-12-13 (create league → FA) |
| 3 | Football GM Manual | https://football-gm.com/manual/ | Phases, cap, contracts, ratings, depth chart |
| 4 | Customization / league files | https://football-gm.com/manual/customization/ | Export sections, God Mode, custom rosters |
| 5 | ZenGM homepage | https://zengm.com/ | Product family principles |
| 6 | ZenGM changelog | https://zengm.com/changelog/ | Recent feature priority signals |
| 7 | Welcome to Football GM (blog) | https://zengm.com/blog/2019/04/welcome/ | Hard cap vs basketball soft cap; design intent |
| 8 | Pocket GM 3 App Store | https://apps.apple.com/us/app/pocket-gm-3-football-sim/id1645791169 | Pitch, version history, reviews |
| 9 | Pocket GM marketing | https://pocketgm.io/ | Principles (buy once, no P2W), feature pillars |
| 10 | Pocket GM privacy | https://pocketgm.io/privacy-notice | App collects little; offline-first orientation |
| 11 | r/pocketGM new-player guide | https://www.reddit.com/r/pocketGM/comments/15t2vtt/pocketgm3_guide_for_new_players_1st_edition/ | Offseason weeks, staff, FA rounds, draft combine heuristics |
| 12 | Comparative review | https://www.onpapersports.com/blog/best-nfl-gm-games | Pocket = pure front office; iPhone only |
| 13 | ZenGM live screenshots | `replica/screens/zengm/` | Captured during recon |
| 14 | Pocket screens | `replica/screens/pocket-gm/` | Placeholder — needs user device/App Store captures |

## Core loop

**Shared (both):** Be the GM of one franchise — build a roster through draft, free agency, and trades under a salary cap; advance a season calendar; win a championship; repeat for decades of dynasty.

**Pocket emphasis:** Staff (HC/coordinators/scouts/physios) with schemes & traits; opaque scouting; multi-week offseason FA; immersive play-by-play gameday; community roster import; paid one-time unlock.

**ZenGM emphasis:** Phase-driven **Play menu**; deep tables/stats; scout-noise ratings tied to scouting budget; hard cap + mood traits; God Mode + JSON league files; free browser SPA with optional login; minimal mandatory micromanagement.

---

## Screens — ZenGM Football (Z)

Evidence: live UI 2026-12-13 unless noted. Paths relative to `play.football-gm.com`.

| ID | screen | route / how to reach | purpose | key components | states seen |
| --- | --- | --- | --- | --- | --- |
| Z01 | Marketing landing | football-gm.com | Convert visitors | Hero carousel, Start Playing Now, free pitch | filled |
| Z02 | Leagues dashboard | play…/ | Manage leagues | Create new league, Exhibition, Tools, Help; empty list | empty, filled |
| Z03 | New League | Create new league | Pick team & difficulty | Team carousel, Difficulty, Customize settings, Upload league file | default |
| Z04 | Customize Settings | Customize settings | Pre-league rules | Filterable settings sections, God Mode toggle, Create league | god-mode fields muted |
| Z05 | League Dashboard | /l/{id} | Season hub | Standings snippet, leaders, inbox, finances, headlines, team switcher | preseason, in-season |
| Z06 | Roster | Team > Roster | Manage contracts/roster | Composition bars, injury sliders, player table, Release/Trade | filled |
| Z07 | Depth Chart | Team > Depth Chart | Set starters | Pos tabs, drag rows, auto-sort | filled |
| Z08 | Team Schedule | Team > Schedule | Upcoming/completed games | Win% cards, Sim/Watch, Trade Deadline marker | empty preseason, filled |
| Z09 | Team Finances | Team > Finances | Budget & spending | Cap/min payroll, expense ± for Scouting/Coaching/Health/Facilities, ticket price, charts | filled |
| Z10 | Free Agents | Players > Free Agents | Sign FAs | Filters, Mood, Asking For, Negotiate/Sign | large pool |
| Z11 | Contract modal | Negotiate | Pick contract length/price | 1–5 year options, cap space | re-sign & FA variants |
| Z12 | Player page | click name | Evaluate player | Face, ratings groups, skills tags, mood, Awards/Injuries/Transactions | filled |
| Z13 | Trade | Players > Trade | Build a trade | Dual asset tables, picks, “What would make this deal work?”, Propose | accepted toast + Undo |
| Z14 | Draft Scouting | Players > Draft (offseason) | Preview classes | 3 future classes, Import/Export class | projections |
| Z15 | Live Draft | same URL in draft phase | Make picks | Undrafted table, Draft Results, sim-to-pick, Trade for pick | your pick badge |
| Z16 | Standings | League > Standings | Seeds | Div/Conf/League views | filled |
| Z17 | Playoffs | League > Playoffs | Bracket | Projected then real bracket | projected, live |
| Z18 | Weekly Schedule | League > Weekly Schedule | League slate | Conf filter | empty / filled |
| Z19 | Inbox | Inbox / Play | Owner messages | Message list | empty, annual review |
| Z20 | League Settings | Tools > League Settings | Edit rules mid-league | Same as Z04 + Save | GM fields locked |
| Z21 | God Mode | Tools > God Mode | Unlock cheats/customization | Enable warning (forfeits Achievements) | disabled observed |
| Z22 | Danger Zone | Tools > Danger Zone | Skip phases | Skip-to buttons (God Mode) | locked without GM |
| Z23 | Power Rankings | League > Power Rankings | Team strength | Ovr, odds, positional ranks | filled |
| Z24 | League Finances | League > Finances | Compare teams | Payroll, expenses, Trade With | filled |
| Z25 | Trading Block | Players > Trading Block | Solicit offers | Select assets → AI offers | filled |
| Z26 | Trade Proposals | Players > Trade Proposals | Incoming AI deals | Refresh every ~10 games | list/table |
| Z27 | News Feed | League > News Feed | Narrative events | Filters by size/category | filled |
| Z28 | Frivolities | Tools > Frivolities | Fun stats menu | Link grid | menu |
| Z29 | Box score | completed game | Postgame detail | Linescore, scoring, tables | filled |
| Z30 | Live Game | Watch game | Play-by-play watch | Field graphic, PBP, win%, speed controls | live in progress |
| Z31 | Season History | after playoffs | Awards/champions | MVP, All-League, retirees | filled |
| Z32 | Re-sign | phase negotiation | Re-sign + rookies | Sign all / Sign rookies, Negotiate | cap warning |
| Z33 | Watch List | Players > Watch List | Track players | Empty table | empty |
| Z34 | Mobile shell | narrow viewport | Responsive | Hamburger overlay nav | 390px |

**Also listed in nav (not fully opened):** Game Log, League Leaders, Player Ratings/Stats/Bios/Graphs, Advanced Player Search, Team Stats/Graphs, Injuries, Statistical Feats, Award Races, Achievements, Auto Play, Export League/Stats, Expansion/Fantasy Draft, Manage Teams/Confs, Schedule Editor, Saved Trades, Hall of Fame, Notes, Transactions, GM History, Compare Players.

---

## Screens — Pocket GM 3 (P)

Evidence: App Store copy + version notes + community guide. **Confidence lower** than ZenGM (no device session). IDs reserved for layout when screenshots land.

| ID | screen | route / how to reach | purpose | key components | states seen |
| --- | --- | --- | --- | --- | --- |
| P01 | Home / saves | launch | Pick save / new franchise | Multiple save slots, difficulty | empty, filled (reviews/guide) |
| P02 | New franchise setup | new game | Team, difficulty, roster mode, GM archetype | Default / random / import roster; GM archetype (scout/negotiator/…) locked for save | setup |
| P03 | Offseason hub | calendar week advance | Week-based offseason | Progress week CTA | staff week, FA weeks, draft |
| P04 | Office / Staff | Office → Coaches/Scouts/Physios | Hire 9 staff | Ovr, schemes, traits (playcalling, evaluators, prevent physios), contracts toggle | hiring |
| P05 | Roster | Team tab | View/cut/sign context | Ovr by position groups, scheme-required slots | filled |
| P06 | Player card | player tap | Evaluate / develop | Develop tab: progression chart, injury history, scouted potential; character traits (work ethic, personality) | difficulty toggles |
| P07 | Free agency | FA weeks | Offer contracts | Filters; multi-week offer → resolve next week; ambition gates | week 1 resign vs later FA |
| P08 | Contract offer | negotiate | Structure deal | Years, salary, guaranteed % | demands |
| P09 | Trade | trade flow | Swap players/picks | Trade value; demand trade flags | filled |
| P10 | Draft board | draft phase | Pick prospects | Combine relative scores, interviews, college stats, scout reports, recommended pick, filters | draft day |
| P11 | Prospect profile | from board | Deep scout | Stars/potential stars, combine vs class | scout noise |
| P12 | Minicamp review | post-draft | Reveal early true ratings | Actual vs scouted step-change emails | post-draft |
| P13 | Gameday / PBP | sim/watch game | Watch plays | Live down/distance, momentum, score | immersion updates |
| P14 | League / standings | League tab | Context | Standings, stats | filled |
| P15 | Inbox / email | inbox | Events | Minicamp step-change mail, etc. | filled |
| P16 | Bottom nav shell | always | Primary IA | ~5 tabs (Team, center tab unlabeled in VoiceOver report, League, …) | a11y note |
| P17 | Settings / difficulty | settings | Cap, staff salary, roster min size, etc. | Toggles from guide | optional rules |

---

## Flows

```
F01 Create a league / franchise
    ZenGM: Z01 → Z02 → Z03 → (Z04) → Z05
    Pocket: P01 → P02 → P03
    happy path clicks: ZenGM ~4–6; Pocket ~3–5
    edge: upload custom league/roster file; worst-roster challenge; difficulty text

F02 Advance preseason → regular season → playoffs
    ZenGM: Z05 Play menu "Until regular season" → "One week" / "Until playoffs" → Z17
    Pocket: P03 week advance through preseason/season; P13 for watch
    happy path clicks: ZenGM 2–4 phase actions to finish regular season
    edge: trade deadline marker; live vs instant sim; injuries

F03 Watch a game
    ZenGM: Z08 → Z30 → Z29
    Pocket: P13 (primary product fantasy)
    edge: navigate away loses ZenGM live PBP; Pocket penalties/AI playcalling complaints historically

F04 Propose a trade
    ZenGM: Z13 (assets) → AI counter → Propose → toast Undo; or Z25/Z26
    Pocket: P09
    happy path clicks: ZenGM ~5–8
    edge: rejected deals; picks included; deadline closed

F05 Draft a prospect
    ZenGM: Play until draft → Z15 → Draft / and sim → (AI finish modal)
    Pocket: P10 → P11 → pick → P12 minicamp
    edge: trade for pick on the clock; bust vs combine; scout recommend

F06 Re-sign then free agency
    ZenGM: Z32 → Z11 → Until free agency confirm → Z10
    Pocket: P07 week 1 resign → 3 FA offer weeks → draft
    edge: mood/ambition refusal; hard cap; ZenGM always allow min contracts; Pocket guaranteed % / cut tricks

F07 Hire staff (Pocket-primary)
    P03 → P04 fill 9 roles → progress week
    edge: scheme alignment HC↔coordinators; staff salary cap; evaluator scouts

F08 Tune finances / scouting accuracy (ZenGM-primary)
    Z09 raise Scouting → ratings noise falls over ~3 seasons (manual)
    edge: facilities/mood; min payroll penalty
```

---

## Components

| component | variants | states | used on |
| --- | --- | --- | --- |
| Play menu (ZenGM) | phase-specific actions + Alt hotkeys | Idle, sim in progress, live game | Z05+ |
| Week advance CTA (Pocket) | offseason/season | processing | P03 |
| Sortable data table | paging, search, column menu, color ovr/pot | empty, loading, filled | Z06 Z10 Z15… |
| Filter chip / filter panel | position, affordability, available/signed | applied | Z10 P07 P10 |
| Contract negotiation modal | FA vs re-sign | cap warning | Z11 Z32 P08 |
| Mood badge | trait letters F/W/L/$ | refuse / ask more | Z10 Z12 |
| Depth chart board | pos tabs, drag handles, auto-sort | locked AI sort | Z07 |
| Trade builder | dual lists, picks, AI “make it work” | accepted/rejected + Undo | Z13 |
| Trading block / proposals | solicit vs inbound | refresh cadence | Z25 Z26 |
| Live PBP viewer | field + feed + speed | playing, paused | Z30 P13 |
| Box score | linescore + skill tables | final | Z29 |
| Player rating blocks | physical/pass/rush/block/def/kick | scouted vs true (hidden) | Z12 P06 |
| Skill tags | Pa Pd Ps A X H Bp Br PR RS L | tooltip | Z12 |
| Staff card (Pocket) | coach/scout/physio | scheme, trait, ovr | P04 |
| Expense stepper (ZenGM) | Scouting Coaching Health Facilities | ± levels | Z09 |
| God Mode gate | purple disabled fields | achievements forfeited | Z04 Z20 Z21 |
| Toast + Undo | trade accept | transient | Z13 |
| Confirm modal | leave unsigned, AI finish draft | Cancel/Proceed | Z15 Z32 |
| Bottom tab bar (Pocket) | ~5 tabs | VoiceOver gaps | P16 |
| Team switcher | dropdown + arrows | multi-team view | Z05 |

---

## Inferred data model

```
League  id, name, season, phase, difficulty, settings(json), godMode
        evidence: Z03 Z04 Z20; manual phases
        confidence: high

Team  id, leagueId, region/name, conf/div, pop, strategy, hype, cash,
      expenses{scouting,coaching,health,facilities}, ticketPrice, userControl
      evidence: Z09 Z24; manual
      confidence: high

Player  id, teamId|FA, name, pos, age, hgt, ratings{}, ovr, pot,
        skills[], injury, moodTraits[], watchFlag
        evidence: Z12 manual ratings; Pocket develop tab + character traits
        confidence: high (ZenGM); medium (Pocket trait names)

Contract  playerId, amount, years, expYear, guaranteedAmount|pct, rookieFlag
          evidence: manual min/max; Pocket guaranteed % (guide/changelogs)
          confidence: high

DraftPick  teamId, season, round, pick, originalTeamId
           evidence: Z13 Z15 Z14; tradable future picks
           confidence: high

DraftProspect  classYear, combine{}, collegeStats, interviews, scoutStars
               evidence: Pocket 1.6.x notes; ZenGM draft scouting ovr/pot
               confidence: high (Pocket combine); medium (ZenGM prospect detail)

StaffMember (Pocket)  role(HC|OC|DC|scout|physio|…), ovr, scheme, traits[], contract
            evidence: App Store + guide (9 office seats)
            confidence: medium

Game  season, week, homeId, awayId, score, boxScore, plays[]
      evidence: Z29 Z30 P13
      confidence: high

Message  leagueId, from(owner|system), body, season, read
         evidence: Z19 Z31; Pocket inbox/email
         confidence: high

TradeProposal  sideA[], sideB[], status
               evidence: Z13 Z25 Z26
               confidence: high

LeagueFile (ZenGM)  version, players, teams, gameAttributes, draftPicks,
                    schedule, playoffSeries, negotiations, messages, games…
                    evidence: customization manual
                    confidence: high

SaveSlot (Pocket)  slotIndex, franchiseBlob
                   evidence: guide “multiple save slots”
                   confidence: medium
```

Relationships: League 1–n Team; Team 1–n Player (roster); Player 1–1 Contract; Team 1–n DraftPick; League 1–n Game; Pocket Team 1–n StaffMember; ZenGM League settings drive generation.

---

## Feature matrix

See `features.csv`. Counts: **must 28**, **should 18**, **could 12**, **skip 6**.

`clone` is `no` everywhere pending build; FootballGMSim already implements many musts architecturally — treat matrix as product parity vs these two references, not a claim of absence in-repo.

## Out of scope (cannot or should not be cloned)

- **ZenGM source code / hosting their fork** — license forbids competing deployments of their software; clean-room only.
- **Pixel-identical Pocket GM UI** — plagiarism risk called out by Pocket’s own developer community discourse; clone mechanics, not chrome.
- **Official NFL / NCAA licensed names, logos, likenesses** — unless separately licensed; both products lean fictional/random or community imports.
- **Their user communities, Reddit, Discord, existing custom roster economies** — network effects aren’t portable.
- **App Store listing / Pocket paid binary** — platform presence isn’t a feature to copy.
- **ZenGM Achievements cloud identity** — optional login/achievements are their service.

## Size

Screens ~35 ZenGM mapped + ~17 Pocket inferred; flows 8; entities ~12. Hard parts: (1) credible football sim + PBP, (2) noisy scouting / staff / development systems players trust, (3) cap + trade AI that feels fair, (4) phase UX that stays fast. Size: **L** for full dual-parity dynasty; **M** if scoped to closing gaps vs current FootballGMSim core loop only.

## Gap signals (for architect)

| Pocket-shaped gaps to consider | ZenGM-shaped gaps to consider |
| --- | --- |
| Staff office with schemes/traits | Play-menu phase machine polish + hotkeys |
| Multi-week FA offer rounds | Trading block + rotating AI proposals |
| Combine-led draft UX + minicamp reveal | Scouting budget → rating accuracy over seasons |
| Develop tab / progression charts | God Mode + league file import/export depth |
| GM archetype | Challenge modes / frivolities |
| Immersive gameday PBP as a first-class mode | Dense stats/search/graphs suite |
