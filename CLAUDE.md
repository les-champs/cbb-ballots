# Userpoll — CBB Poll Voter Visualizer

Scraper + static site generator for college basketball poll ballots. `userpoll.py` scrapes voter ballots (r/CollegeBasketball userpoll from cbbpoll.net / legacy cbbpoll.com, plus AP Top 25 from collegepolltracker.com) and generates `index.html` and `ap-ballots.html`, inlining `style.css` and `script.js` at build time.

- **Live:** https://www.userpoll-landscape.com/ (custom domain via `CNAME`; `les-champs.github.io/cbb-ballots/` redirects there)
- **Repo:** `les-champs/cbb-ballots`, branch `main` only. Push to `main` → `.github/workflows/pages.yml` ("Deploy Pages") publishes `*.html`, `cbb-logos/`, `thumbnail.png` and `CNAME` to GitHub Pages (deploy timeout 30 min). Add any new runtime asset to its "Assemble site" step.
- **Deploys:** Pages source must stay **GitHub Actions** (Settings → Pages). Do not switch back to "Deploy from a branch": the legacy `pages-build-deployment` pipeline timed out at `syncing_files` on every deploy on 2026-11-10 and left uncancellable "queued" runs (#218, #222, #224; ignore them). If a deploy fails, start a fresh run with `gh workflow run pages.yml -R les-champs/cbb-ballots` (or Actions → Deploy Pages → Run workflow) rather than pushing an empty commit or using "Re-run jobs". `pages.yml` keeps upload (`build` job) and `deploy-pages` (`deploy` job, `needs: build`) in separate jobs: in one job, deploy-pages found no artifact ("No artifacts named github-pages") on every run from 2026-11-23 ~22:00 UTC. Pushing workflow changes needs the `workflow` token scope (`gh auth refresh -h github.com -s workflow`).
- No build tooling, no tests, no package manager. Python 3 stdlib + PIL; vanilla JS.
- **`script.js` is minified at build** by `minify_js()` in `userpoll.py` (stdlib-only: strips comments, indentation and spaces next to punctuation; keeps line breaks and names; falls back to unminified with a ⚠ warning if its token check fails). So the inlined JS in generated HTML has no comments — read `script.js`, not `index.html`, for code. If a JS change makes the minify warning appear, fix the tokenizer rather than ignoring it.
- `_config.yml` only matters to the old Jekyll Pages build (unused since the switch to the Actions workflow); html2canvas is loaded on demand by `loadHtml2canvas()` (Save as PNG), not by a `<script>` tag.

## Golden rules

1. **Edit only source files:** `script.js`, `style.css`, `userpoll.py`, and the Python modules it imports (`conferences.py`, `nond1_logos.py`, `net_rankings.py`, `quads.py`, `bpi_history.py`, `profiles.py`, `team_colors.py`). Everything else at the root is generated or scraped data (incl. `net-*.json` / `quads-*.json` / `bpi-*.json` / `games-*.json`, written by `--net` / `--quads` / `--bpi` / `--games`, and `profiles-*.json`, written by every rebuild).
2. **After any change to `script.js`, `style.css`, or HTML templates in `userpoll.py`, run `python3 userpoll.py --rebuild`.** This regenerates `index.html`, `ap-ballots.html`, and all fragment files. Commit source + regenerated output together.
3. **Never read generated or data files whole.** They are huge (`index.html` ≈ 0.8 MB, each `data-*.html` 3–5 MB, `cbbpoll-*.json`/`ap25-*.json` ~1–2 MB, `ballots.json` 2 MB). Use `grep -n`/`grep -c`, `head`, or `python3 -c` with `json` to inspect specific pieces. Do not open `ballots.json` at all.
4. **`script.js` is ~4,700 lines and `userpoll.py` ~2,000.** Locate code with `grep -n "function name"` and read targeted ranges rather than the whole file.
5. Features automatically appear on both `index.html` and `ap-ballots.html` (same inlined CSS/JS). Always consider both pages, and AP mode on `index.html`, when changing JS.
6. **Keep tooltips bare-bones, and skip them when they aren't needed.** Don't add a tooltip that repeats visible text, labels an obvious icon or button (arrows, ✕, ⋯, lock), or explains a click. Use short data (`#12`, `Nov 24, 2026`, a game line) or a definition of a few words (`Avg spots from consensus`). Leave out color legends, formulas, "lower is better" and similar asides. Icon-only buttons keep their `aria-label`. When an optional tooltip is empty, emit no `title` at all. Ranking Tool team names have no tooltip (removed 2026-12-05 at the owner's request; don't add it back).
7. **Wrap every new text `<input>` in its own `<form class="input-form">`.** Without it, Safari freezes ~0.6 s on the first click into the field: its AutoFill script scans the whole page for a form-less field (even with AutoFill off). See **Safari AutoFill and text boxes** under script.js layout. Also don't re-render a focused text input; keep the element and update around it.
8. **Rank sources (2026-12-05):** Userpoll ranks appear only with Userpoll ballot stats (Week stats, Year stats and reports, Data Ballots). Team views (Team Stats, Ranking Tool) show the **AP** rank via `teamApPoll()` / `loadTeamApPoll()` (AP weeks: their own ballots via `reportPoll()`; Userpoll weeks: the ESPN AP poll matched by `espnApPollForWeek()`, cached in `_teamApPolls`). Opponent ranks in game lists are ESPN's AP rank at game time or NET/BPI. Compare shows no AP rank beside team names (removed 2026-12-06; its heads show the BPI score, not rank); it uses the AP poll only for the empty list's quick adds.

## Files

```
userpoll.py            # Scrapers + HTML generator + CLI (source)
script.js              # All client-side JS (source, inlined at build)
style.css              # All CSS (source, inlined at build)
nond1_logos.py         # NCAA.com logos for non-D1 opponents ESPN has none for: NCAA_SLUGS (ESPN id → NCAA.com slug) + downloader (--ncaa-logos)
quads.py               # Computed Q1–Q4 records (ESPN schedules + BPI or NET ranks → quads-YEAR.json, --quads); stopgap before NET is released
bpi_history.py         # Weekly ESPN BPI + SOR snapshots (ESPN keeps no BPI history) → bpi-YEAR.json (--bpi); one kept per poll week, plus each past season's final
profiles.py            # Voter profiles (2025+): per-voter measures (dist, lead, loss, vol, mid, lean, homer; see its docstring) → profiles-YEAR.json, computed in write_index() on every rebuild/scrape; game results → games-YEAR.json (--games)
net_rankings.py        # NCAA NET rankings + quadrant records scraper (NCAA.com → net-YEAR.json, --net); NCAA_NAME_OVERRIDES
team_colors.py         # Team colours (primary, secondary, tertiary) keyed like ESPN_IDS, from Wikipedia's Module:College color/data checked against ESPN + teamcolorcodes (2026-12-01); injected as TEAM_COLORS
conferences.py         # Season-dependent D1 conference + Power/Mid-Major mapping (2025+) and ESPN_IDS (team → ESPN id); injected as CONFERENCE_DATA
index.html             # GENERATED — main site; only the current year's weeks are inline
ap-ballots.html        # GENERATED — standalone AP page
data-YEAR.html         # GENERATED — userpoll fragments for prior years
data-ap-YEAR.html      # GENERATED — AP fragments for index.html (IDs week-ap-YEAR-N, data-poll="ap")
data-appage-YEAR.html  # GENERATED — AP fragments for ap-ballots.html (IDs week-YEAR-N, no data-poll)
data-2026.html etc.    # (userpoll fragments exist for 2016–2022, 2024–2026; index.html holds 2027 inline)
cbbpoll-YEAR.json      # Cached legacy cbbpoll.com scrapes (2016–2022)
ap25-YEAR.json         # Cached AP25 scrapes (2022–2027)
quads-YEAR.json        # Computed quadrant records + per-game quads from --quads (not deployed or used by the site yet)
bpi-YEAR.json          # BPI (+ SOR, 2025+) snapshots from --bpi (Data Ballots BPI and SOR rows; deployed)
games-YEAR.json        # Completed games (start time + W/L) of every team on a season's official ballots, from --games (profiles' loss penalty; not deployed)
profiles-YEAR.json     # Voter profile measures per season (2025+), written by every rebuild (Profile window; deployed)
net-YEAR.json          # NET + quadrant records snapshot from --net (not deployed or used by the site yet)
cbbpoll-2024-recovery.json  # Output of the removed one-off 2024 Wayback recovery (in git history)
ballots.json           # Browser-exported poll data, unused (do not read)
.github/workflows/pages.yml  # GitHub Pages deploy (source)
.github/workflows/refresh-quads.yml  # Daily NET/quads refresh (source)
_config.yml            # Unused (legacy Jekyll excludes); safe to delete
cbb-logos/             # Team logos: Team.webp + Team-dark.webp (dark-mode variants from ESPN, except the NCAA_LOGO_PICKS teams); ncaa-{espnId}.webp + -dark.webp (non-D1, rendered from NCAA.com SVGs); alt/{Team}-{variant}.webp = share-image-only flair logos (`get_alt_flair_logos()` → `ALT_FLAIR_LOGOS`): `-white` = ESPN's brand-kit `primary_logo_white` (500 px, from `--white-flair`), `-alt` = UCLA's gold NCAA.com bgd SVG (from `--ncaa-picks`)
logos voters(png)/     # Untracked, not used by the build
thumbnail.png          # OG/Twitter card image
```

## CLI (`userpoll.py`)

```bash
python3 userpoll.py --rebuild                          # Regenerate all HTML from existing data (use after code changes)
python3 userpoll.py --week 18 --year 2026              # Scrape a cbbpoll.net week and add/replace it
python3 userpoll.py --week Pre-Season --year 2027 --store-week 0 --label Pre-Season   # Week slug ≠ stored number
python3 userpoll.py --week Pre-Season --year 2027 --store-week 0 --label Pre-Season --official-only   # Skip the Provisional section
python3 userpoll.py --week 8 --year 2027 --by-history  # Ignore the site's Official/Provisional split; classify by earlier weeks this season
python3 userpoll.py --delete --week 18 --year 2026     # Remove a week
python3 userpoll.py --ap25 --year 2027                 # Scrape AP25 season → ap25-YEAR.json (0 = all seasons)
python3 userpoll.py --ap25-build --year 2027           # Build AP fragments + update both pages (0 = all)
python3 userpoll.py --cbbpoll --year 2022              # Scrape legacy cbbpoll.com season (or --year all)
python3 userpoll.py --cbbpoll-build --year 2022        # Build legacy season HTML from cached JSON
python3 userpoll.py --net                              # Fetch NCAA NET + Q1–Q4 records → net-YEAR.json (YEAR from the page's "Through Games" date)
python3 userpoll.py --quads [--year 2027] [--rank-source auto|bpi|net] [--check]   # Compute Q1–Q4 from ESPN schedules → quads-YEAR.json (~3 min; auto = NET if net-YEAR.json exists, else BPI; --check compares with net-YEAR.json)
python3 userpoll.py --bpi [--year 2027]              # Record today's ESPN BPI top 100 into bpi-YEAR.json (latest per poll week kept); past season = its final BPI; --year 0 = all shown seasons. Run daily by refresh-quads.yml
python3 userpoll.py --games [--year 2027]            # ESPN results of every team on a season's official ballots → games-YEAR.json (~1 min; --year 0 = 2025+). Run daily by refresh-quads.yml; past seasons are fetched once
python3 userpoll.py --to-webp                          # Convert PNG logos → WebP
python3 userpoll.py --dark-logos                       # Download ESPN dark-mode logos (ESPN_NAME_OVERRIDES)
python3 userpoll.py --ncaa-picks                       # Render NCAA_LOGO_PICKS: NCAA.com bgd SVGs used instead of ESPN (AlabamaState, Gonzaga, KansasState, Nevada, NorthernArizona, Pepperdine -dark.webp; alt/UCLA-alt.webp), ®/™ paths removed, 500 px
python3 userpoll.py --white-flair [--force]            # ESPN all-white logos → cbb-logos/alt/{Team}-white.webp (share White flair); skipped for WHITE_FLAIR_SKIP and when the dark flair (or another alt) is already a white-only version of the same logo (_same_white_logo: <2% coloured pixels and mean diff < 14 on #1a1a1a)
python3 userpoll.py --missing-logos                    # Download ESPN logos (+dark) for conferences.py schools with no logo (ESPN_ID_OVERRIDES)
python3 userpoll.py --ncaa-logos [--year 0] [--force]  # Download + rasterize NCAA.com logos for non-D1 opponents ESPN has no logo for (nond1_logos.NCAA_SLUGS); prints match suggestions for unmapped ones. --year 0 = all shown seasons, default current
```

Local testing: `python3 -m http.server 8000` → http://localhost:8000. Opening via `file://` breaks prior-year and AP loading (fetch blocked).

`DEBUG_LIMIT` at the top of `userpoll.py` caps ballot fetches during development.

## userpoll.py layout (search by function name)

- **cbbpoll.net scraping:** `fetch_page_html`, `split_voter_sections`, `extract_next_data`, `fetch_ballot_url_for_week`, `process_voters`. Fallback chain: seasons page (`/seasons/YEAR/WEEK`, ballot IDs from `__NEXT_DATA__`) → homepage (only if the seasons page has no voters yet) → user profile pages. The seasons page goes first because the homepage links ballots for the same week *number* from any season: for 2027 Week 2, 90 of its 129 ballots were from earlier seasons, and dropping them as stale lost 39 real voters. Regex-based parsing via `urllib.request`.
- **Ballot cleanup in `main()` (every cbbpoll.net scrape):** (1) provisional voters whose username (case-insensitive) is also listed as official are dropped — the official entry wins; (2) `drop_stale_ballots()` drops any ballot created before `season_start(year)` (July 1 of year−1). Ballot IDs are MongoDB ObjectIds, so `ballot_created_at()` reads the creation time from the first 8 hex chars. `process_voters()` repeats the stale check on URLs found via fallbacks. Both steps print what they dropped. Background: on the 2027 pre-season page, cbbpoll.net's Provisional list held only prior seasons' (2022–2025) ballots, 44 of them duplicating official voters.
- **`--by-history`:** for weeks when cbbpoll.net mislabels its sections. Official = anyone official in an earlier week of the season (weeks 1…N−1, `get_official_voters_from_html`); everyone else, incl. voters new this season, is provisional. Officials have never switched panels mid-season, but returning officials do skip weeks. Profile pages' `pollVoter` flag is no help: on 2027 Week 8 the site listed 1 official + 64 provisional and every profile said `pollVoter: false`. 2027 Week 8 was scraped this way (49 official + 16 provisional).
- **`--official-only`:** skips the Provisional section entirely (stores 0 provisional ballots for that week). 2027 Pre-Season was scraped this way.
- **Logos:** `LOGO_NAME_MAP`, `canonical_logo_name`, `download_logos`, `download_dark_logos`, `download_missing_logos`, `convert_all_to_webp`.
- **Legacy cbbpoll.com:** `CBBPOLL_SEASONS`, `CBBPOLL_NAME_OVERRIDES`, `CBBPOLL_ALT_OVERRIDES`, `cbbpoll_scrape_season`, `cbbpoll_build_season`.
- **AP25:** `AP25_SITE_YEARS`, `AP25_NAME_OVERRIDES`, `_normalize_ap_team_name`, `ap25_fetch_grid`, `ap25_scrape_season`, `ap25_build_season`, `build_ap_week_block`, `build_appage_week_block`, `_update_ap_in_index`.
- **HTML generation:** `build_week_block` (Official / Provisional / Aggregate sections; one `<tr>` per voter, 25 logo `<td>`s), `THEAD_HTML` (only the Menu toggle + rank headers), `APP_MENU_HTML` (the Menu dropdown `#app-menu`, emitted once per page; items built with `_menu_item()` — add menu items here, not to `THEAD_HTML`), `build_full_html` (the main page template, incl. keybind legend modal), `build_ap_html`, `save_html`, `load_existing_weeks`, `split_data_by_year`, `write_year_fragments`.
- **Rebuild:** `rebuild_html` (also patches legacy markup via regex migrations, preserves AP tabs via `get_ap_info`, calls `rebuild_ap_html`).
- **Markers in index.html:** `<!-- WEEK-TABS -->`, `<!-- WEEK-DATA -->`, `<!-- AP-TABS --> … <!-- /AP-TABS -->`.
- Team logos are referenced by name only (`data-src="Duke"`); JS resolves to `cbb-logos/Duke.webp` or `Duke-dark.webp` (`logoSrc()`).

## script.js layout (search by function name)

**Full notes: `docs/script-js.md`.** Before changing a feature in `script.js`, `grep` that file for its function or feature name (its lines are long; don't read it whole). When a feature changes, update its notes there, not here. Rules that always apply:

- All year-navigation paths must `await loadYear()` before `showWeek()`.
- **Safari AutoFill and text boxes:** every text `<input>` (text, search, password, number…) must sit alone in a `<form class="input-form">`. Checkboxes, radios and `<select>`s don't need it.
- Pre-season is stored as week 0 but shown as **Week 1** everywhere. Use the week-label helpers (see the notes) for user-facing week text, never `dataset.weeknum`/`dataset.weeklabel` directly.
- `buildDeltaData(officialOnly)`: pass `true` for any aggregate/consensus calculation (provisional ballots must never affect aggregates).
- Voter filters (outliers, veterans) never hide ranking rows, Data Ballots rows or the Aggregate section.
- Don't add filters, blend modes or per-logo effects to rules that apply to every ballot logo.
- Don't rewrite a `<style>` element per click (slow in Safari).
- Share: Secondary is never white or black.
- Team codes must stay unique among teams on 2025+ ballots.
- Many things were removed on purpose. Check the notes for "removed" before adding a feature back, and don't restore one unless asked.

### Keyboard shortcuts (all Shift+key unless noted)

| Key | Action | Key | Action |
|---|---|---|---|
| ←/→ | Prev/next week | ↑/↓ | Prev/next year |
| A | Sort alphabetic | Z | Sort zétabétique |
| C | Sort consensus | D | Aggregate ("Data Ballots") view |
| E | Changes: Off → Movement → vs Consensus | 1–9 | Changes: compare with 1–9 polls back |
| O | Outlier highlighting | L | Overall ranking row |
| W | Week (Menu › Stats › Week) | Y | Year page |
| T | Team Stats (Year window) | R | Ranking Tool (2025+ Userpoll only) |
| V | Voters page | M | Reports menu |
| I | Share image | B | Bump/dot chart |
| X | Enter/exit AP mode | U | Tenure leaderboard |
| H | Season heatmap | K | Conference table |
| S | Ballot submission times (2027+) | P | Save PNG |
| N | Toggle veteran tags | ? | Legend |
| Cmd+0 | Jump to Week 1 (pre-season) | Esc | Close modal |

The Menu › Stats items (W / Y / T / R / V) call `handlePickerAction()` with the same action as their menu item, and the menu shows their hints (`hint=` in `APP_MENU_HTML`).

**Locked keybinds:** Shift+D/X/U/H/K/P/S/? require a 9-digit PIN (`LOCKED_KEYS` / `PIN_HASH` above the `keydown` handler; `#pin-modal` in `build_full_html()`). **The PIN prompt opens only from Menu › Settings › Dev** (`data-action='devPin'` → `openPinModal()`); while locked, locked keybinds silently do nothing (no prompt). An unlock lasts for the viewer's local calendar day (`localStorage.keybindsUnlockedDate`, checked by `isKeybindsUnlocked()` on every locked action, so an open tab re-locks after midnight); the old `keybindsUnlocked` flag is removed on load. Only a salted PBKDF2 hash of the PIN (`PIN_SALT`/`PIN_HASH`, checked by `_pinMatches()` via `crypto.subtle`, which needs https or localhost) is in the page; the comment above it shows how to hash a new PIN. One wrong PIN closes the PIN window and makes Dev inert for 10 minutes (clicks ignored in the menu's `mousedown` handler). The keybind legend's Locked section (`#keybind-locked-section`) is hidden unless unlocked today; `toggleKeybindLegend()` checks on every open (Shift+? and Menu › Legend). Dev is dimmed (`.settings-item.dimmed`, set in `refreshSettingsLabels()`) whenever the keybinds aren't unlocked today, lockout or not (`PIN_LOCKOUT_MS`, `localStorage.pinLockedUntil`, read by `_pinLockedOut()`). Other menu/click paths are not locked.

### Toggle states (`#toggle-text`)

- Userpoll on index.html: **Official Ballots ↔ Provisional Ballots**.
- AP mode on index.html (Shift+X / toggle): **Associated Press ↔ Associated Press Data**. Week/year navigation still runs on userpoll tabs; AP blocks ride along.
- ap-ballots.html: **Associated Press ↔ Data Ballots**.
- AP-aware functions detect AP mode via `weekId.startsWith("week-ap-")` or `_apCurrentYear !== null` and use `getSortedApTabs()` instead of `getSortedTabs()`.

### Design foundation (style.css, 2026-12-01)

- **Font:** `--font-ui` (system-ui stack: SF Pro / Segoe UI) on `body`, the N/A overlay and the favicon canvas. Share images keep Barlow.
- **Type scale for UI chrome:** `--text-xs` 11 / `--text-sm` 12 / `--text-md` 13 / `--text-lg` 15 / `--text-xl` 18 px. Every former 11px/12px size uses the tokens; the ballot table keeps its own literal sizes (13px names, 22px logos, 180px first column).
- **State and shape tokens** (light in `:root`, dark in `body.dark`): `--color-ink`, `--color-muted`, `--color-hover`, `--color-pressed`, `--color-field`, `--color-hairline` (8%), `--color-edge` (12%), `--color-focus`, `--color-cell-hover`; `--radius-sm/item/md/menu/lg` (4/6/8/10/12); `--shadow-popover` (menus, voter menu, Records conference dropdown) and `--shadow-window` (all windows). Grayscale only: the highlight colors and green/red carry meaning, so no accent color.
- **Hover = background, never scaling text.** Title parts, year/week picker buttons, the Menu toggle and voter name cells get a soft pill drawn with `background` + a `box-shadow` spread, so nothing changes width (fitPicker() measures the h1). Only `.team-logo` still scales on hover. One `:focus-visible` ring for all controls; `prefers-reduced-motion` turns transitions off.
- Voter names are weight 600 (was bold).
- **Ballot table refresh (2026-12-04):** inside `.ballot-section` only (window tables keep the global rules): header rule `--color-ballot-rule`, seed-line dividers (after ranks 4/8/12/16/20) `--color-ballot-divider`, even-row stripes `--color-ballot-stripe` (also used by the Filter stripe rules), rank numbers `--text-lg` 600 `--color-ballot-rank` tabular-nums (a highlight's inline consensus color still wins). The veteran tag is a 10×10 basketball SVG (`VETERAN_MARK_SVG`, `title` = ballot count) in `--color-veteran` / `--color-veteran-elite` (200+); the name outline (`-webkit-text-stroke`) and the "veteran" / "(v)" text are gone.
- **Menu-style rows:** inside `.menu-popover`, `#voter-menu` and `#settings-box`, `.settings-item`s are flat 30px rows with a hover fill (style.css, after the `.settings-item.dimmed` comment); flyout items show a ✓ (`::before` mask) for `.active` instead of a filled background. The Share window keeps the bordered buttons.
- **Meta tags** (`build_full_html()`): `lang="en"`, description, canonical, `og:url`, theme-color (light / dark) and og/twitter image at `https://www.userpoll-landscape.com/thumbnail.png`; `build_ap_html()` swaps the title, descriptions and the canonical / og:url to `/ap-ballots.html`.
- **Window frame (Phase 2):** every modal backdrop has class `window-modal` and its box `window`, its h2 `window-title` (set in `build_full_html()`). Shared rules (`.window-modal` backdrop `--color-backdrop`, `.window` radius 12 + `--color-edge` border + `--shadow-window`, `.window-title` 15px bold) live in style.css's "Window frame" section; per-window rules only set size and padding. `initWindowClose()` in script.js adds a ✕ (`.window-close`, a sticky zero-height float in the title row) to every window except the PIN prompt; it calls `closeWindow(modal)` (Share → `closeShareImage()`, else removes `.open`). **New windows:** give them these three classes and they get the frame and ✕ for free. **Window width (2026-12-05):** content windows share `--stats-w` (`min(860px, 90vw)`, the Week / Year stats width; `:root` in style.css, also used by the inline chart SVGs in script.js) with 24px side padding, so their boxes match: Week Stats, Year, team charts, Ballot times, voter Profile / Ballot (`.pf-view`; `.pf-week` no longer narrower), Voters page (`.vp-view`), Conferences (`#conference-box`), and the Year window (`#season-stats-box`, `min-width`, so Records and reports are at least that wide). Ranking Tool: 860px fixed table (4 recent games in 69px chips; Recent Games column 300px), max-height 88vh, min-height 600px. Wider by design, still allowed through `min-width`: Voter history. Not normalized: Tenure (440), Share, Heatmap, Settings / Reports menus, ⌘K, PIN. New content windows: use `var(--stats-w)`.

### ap-ballots.html differences

- AP weeks are the primary `.week-tab`s (IDs `week-YEAR-N`, no `data-poll`), so standard JS paths work with `_apCurrentYear === null`.
- Injected constants: `IS_AP_PAGE = true`, `FRAG_PATH_PREFIX = 'data-appage-'`; `FRAGMENT_YEARS` = AP page years; `AP_FRAGMENT_YEARS = []`. `isHiddenYear()` applies here too.
- Header shows "← Userpoll" link instead of "AP Ballots →".

## ESPN data (W-L records and game results)

Live team records and game-by-game results come from ESPN's public, **undocumented** site APIs: no key needed, CORS open, called **from the browser at view time** (W-L records and schedules are never stored in the repo). Exception: `quads.py` (`--quads`) pulls every team's schedule + BPI rank at build time into `quads-YEAR.json`; see **NET rankings and quadrants**. First used by the Year window's **Records** tab; the data layer is built to be reused anywhere else.

### Endpoints (verified 2026-11-12)

| Purpose | URL | Notes |
|---|---|---|
| Every D1 team's record for a season | `https://site.web.api.espn.com/apis/v2/sports/basketball/mens-college-basketball/standings?group=50&season=YYYY` | One call, ~6 MB raw / ~170 KB gzipped, ~365 teams in 32 conference nodes (`children[]`, each with `standings.entries[]`; a conference may nest more `children`). Per team `stats[]` keyed by `type`: `wins`, `losses`, `total` ("3-1"), `vsconf`, `home`, `road`, `streak` ("W3"), `winpercent`, points for/against, `vsaprankedteams`. Works for past seasons (2020 checked) |
| One team's games | `https://site.web.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball/teams/{espnId}/schedule?season=YYYY&seasontype=2` (and `=3`) | `seasontype=2` = regular season **including conference tournaments**; `seasontype=3` = NCAA/NIT/other postseason. Omitting it returns only type 2. `events[].competitions[0]` has `neutralSite`, `competitors[]` (`homeAway`, `winner`, `score.value`, `curatedRank.current`, `team.id`/`logos`), `status.type` (`state` pre/in/post, `completed`, `shortDetail`), `notes[0].headline` ("SEC Tournament - Final") |
| All D1 games on a date | `https://site.web.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball/scoreboard?dates=YYYYMMDD&groups=50&limit=1000` | `fetchScoreboardDay()`. `dates` is a US **Eastern** date; one date per request (`YYYYMMDD-YYYYMMDD` ranges return 400). `groups=50` is required (without it only a handful of games). ~100–220 KB gzipped per day. `events[].season.type` 2/3, `competitions[0].competitors[]` like the schedule (`score` is a string). Verified 2026-11-15: Nov 2–9, 2026 matched every D1 team's schedule |
| BPI, every team, as of now | `https://site.web.api.espn.com/apis/fitt/v3/sports/basketball/mens-college-basketball/powerindex?region=us&lang=en&limit=500&season=YYYY` | `bpi_history.py`. `teams[].categories[name=bpi].values` aligned with `categories[0].names` (`bpi`, `bpirank`, …, `wins`, `losses`); `categories[name=resume]` has `sorrank` (rank only), `sospastrank`; top-level `lastUpdated` (~09:00 UTC daily). Past seasons return their final BPI (2016+). **No history**: the core API's by-week powerindex returns 400 "not supported" |
| AP poll for one week | `https://sports.core.api.espn.com/v2/sports/basketball/leagues/mens-college-basketball/seasons/YYYY/types/T/weeks/N/rankings/1` (`/2` = Coaches) | CORS open, ~34 KB, history back to at least 2017. `ranks[]`: `current`, `previous` (0 = unranked/pre-season), `points`, `firstPlaceVotes`, `team.$ref` (ESPN id in the URL); top-level `date` (Monday 07:00/08:00 UTC). Type 2 week N = userpoll week N (pre-season = week 1; verified by ranking similarity 2017/2020/2022 and by date 2026); type 3 = postseason/final polls. Holes: 2026 week 9 missing, 2026 week 2 holds the final poll (dated Apr 7), the 2026 final is type 3 week 3. So weeks with a `pollDeadline()` must match within `ESPN_AP_MATCH_MS` (3 days), else type 3 weeks 1–3 are tried; legacy weeks trust the number. The `site.web.api.espn.com/.../rankings` endpoint only serves the current week (ignores `season`/`week`) |
| Team list (used by the Python logo tools) | `https://site.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball/teams?limit=1000` | `--dark-logos`, `--missing-logos` |
| Logos | `https://a.espncdn.com/i/teamlogos/ncaa/500/{espnId}.png` (`500-dark/` for dark) | `espnLogoUrl()` |

### Gotchas (learned the hard way)

- **Use the `site.web.api.espn.com` host from the browser.** `site.api.espn.com` returns **403 with no CORS header** to some user agents (e.g. `HeadlessChrome`), which the browser reports as a CORS failure. curl hides this because it sends no `Origin`/browser UA. Both hosts serve the same `/apis/site/v2/...` paths.
- **Records are overall records**: they include non-D1 opponents and the postseason (Florida 2025 = 36-4). NET team sheets (Warren Nolan) count **D1 games only**, so they'll show fewer wins for teams with non-D1 games. Use `summarizeGames(...).D1` for a D1-only record.
- **`curatedRank` means different things:** the opponent's **AP rank at game time** in regular-season games (99 = unranked), but its **tournament seed** in postseason games. `fetchTeamSchedule()` splits it into `oppRank` / `oppSeed`; never count seeds as rankings.
- Standings `home`/`road` exclude **neutral-site** games, so home + road ≠ total. The neutral split only exists in the schedule (`summarizeGames().neutral`).
- Standings `vsconf` excludes conference-tournament games; `summarizeGames().conf` matches it (same ESPN conference, not postseason, note without "Tournament"). Verified: Florida 2025 14-4 both ways.
- ESPN conference names (`shortName`) mostly differ from ours (e.g. "Am. East", "A-10", "Metro" vs our "MAAC"); for 2025+ group by `conferences.py`, not ESPN.
- Undocumented API: it can change without notice. All callers must handle failure (the data layer keeps the last good data and marks it `stale`; the UI shows an error + Retry).

### Team ID mapping

- `ESPN_IDS` in `conferences.py`: our canonical team name (the `data-src` logo name) → ESPN id, for **every school in every season** of `_BASE_2025`/`_MOVES` (366 schools). Shipped to the page as `CONFERENCE_DATA.espn`. IDs never change for a school.
- **New D1 school → add it to `ESPN_IDS` too.** `python3 conferences.py` exits non-zero and prints `NO ESPN ID` for any missing one. Find IDs in the standings JSON (`entries[].team.id`) or the team-list endpoint above.
- Ballot names that differ from canonical keys go through `CONFERENCE_DATA.aliases` (`ALIASES` in conferences.py); `espnIdFor()` applies them. Pre-2025 ballots use the same logo-name keys, so lookups mostly work for old seasons too (one 2020 week checked: all 108 vote-getters mapped); a school no longer in D1 since 2025 may be missing and shows "No ESPN ID".
- Separate, older mappings in `userpoll.py` (`ESPN_NAME_OVERRIDES`, `ESPN_ID_OVERRIDES`) only serve the logo download tools. `ESPN_IDS` is the source of truth for data.

### JS data layer (`script.js`, section "ESPN data layer", above the Records tab)

The full contract is in the comment block at the top of that section. Summary:

- `espnIdFor(team)` → ESPN id or null; `espnTeamKey(id)` → our canonical name or null (non-D1/unknown); `espnLogoUrl(id)`.
- `fetchSeasonRecords(season)` → `{byId: {id: {id, name, conf, wins, losses, pct, confRecord, home, road, streak}}, confs: [{name, ids}], at, stale?}`. A team missing from `byId` is not D1 that season.
- `fetchTeamSchedule(id, season)` → `{games: [{id, date, site H|A|N, opp: {id, name, key, logo}, oppRank, oppSeed, us, them, result W|L|null, state, status, postseason, note}], at, stale?}`, sorted by date; makes two requests (types 2 and 3; a type-3 failure is ignored).
- `recordAsOf(games, date)` → `{wins, losses}` from completed games before `date`.
- `summarizeGames(games, {teamId, records})` → `{overall, home, away, neutral, conf, vsTop25, nonD1, D1}`, each `{wins, losses}`; `conf`/`nonD1`/`D1` need the `records` context.
- `fetchScoreboardDay(day)` (one ET date) and `fetchResultsBetween(startMs, endMs)` → `{byTeam: {espnId: [game]}}` (completed games started in (start, end], schedule-game shape).
- Caching: `_espnCached(key, load)` memoizes per key (`records:YEAR`, `schedule:YEAR:ID`, `scoreboard:YYYYMMDD`) for `ESPN_TTL_MS` (10 min), dedupes in-flight calls, returns the last good data with `stale: message` on failure. `espnCachedData(key)` reads the cache without fetching. Add new endpoints through `_espnCached` + `_espnJson`, not raw `fetch`.
- Seasons use the project convention (2027 = 2026-27), which is also ESPN's `season` parameter.

### Poll windows (Week Stats Games)

- Week tabs carry no dates, but cbbpoll.net ballot ids are MongoDB ObjectIds: `pollDeadline(weekId)` = the week's latest ballot creation time. In-season polls close **Mondays 10 AM ET** (2025–2027: latest ballot within minutes of 15:00 UTC, 14:00 during DST, every week).
- `pollResultsWindow(weekId)` → `{start, end}` = previous week's deadline → this week's (falls back to 21 days before when the previous deadline is missing or later, e.g. 2025 pre-season ballots were created in Feb). null for pre-season, AP, and legacy 2016–2022 (numeric ballot ids).
- **AP weeks can't borrow userpoll dates:** AP numbering drifts (AP 2026 week 18 = Mar 9, userpoll week 19; checked via ESPN `curatedRank`). AP Games would need release dates stored at scrape time.

### Records tab (Year window, Shift+T › Records)

**Full notes: `docs/records-tab.md`.** Read the matching part before changing the Records tab, Picker, Tool game lists or non-D1 logos, and update it there when they change. Rules that always apply:

- Don't add back the Team Stats **Next** column or the Tool game list's key-numbers strip unless asked (removed at the owner's request).
- Picker rows: use inset `box-shadow`s for row lines, not `border-bottom` in `tbody.tp-body`, and don't use `offsetTop` for drag geometry.
- Non-D1 logos are downloaded at build time, never fetched from NCAA.com at view time.
- Records' own border rules use `> tbody > tr > td` so they don't hit the nested game table.

### Limitations and ideas for reuse

- **Records are "as of now," not "as of the poll week."** Week tabs carry no dates (`data-week`, `data-weeknum`, `data-year` only). To show the record each team had when a ballot was cast, store each week's release date at scrape time (cbbpoll.net / collegepolltracker pages), then use `recordAsOf(games, weekDate)`. That needs one schedule request per team, so batch it (or switch to scoreboard-by-date for a whole week).
- Other places this data could go: a record under logos in the Week Stats table or the Shift+click team chart; a "ranked with N losses" / "unbeaten but unranked" outlier view; quality wins (W vs AP Top 25) alongside poll points; the weekly results of every ranked team (scoreboard endpoint).
- If a feature must work without ESPN (offline or for an archive), add a build-time snapshot in `userpoll.py` (stdlib `urllib`, same URLs) and inline it like `CONFERENCE_DATA`, then prefer live data when it loads.
- Headless browser testing: ESPN blocks the `HeadlessChrome` UA on `site.api.espn.com` (another reason for the web host). puppeteer-core with the system Chrome works (`executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'`). The user's `~/.npm` cache has root-owned files, so `npm i` needs `--cache <tmp dir>`.

## NET rankings and quadrants (`net_rankings.py`)

- Source: the NCAA.com NET page (`NET_URL`), one HTML table with every D1 team: Rank, School, Record, Conf, Road, Neutral, Home, Non-Div I, Prev, Quad 1–4. **Current season only** (no archive), and **no CORS header**, so it's fetched at build time (`--net`), never from the browser. ESPN has no NET or quadrant data (its power-index endpoint has BPI/SOR/SOS only).
- Output `net-YEAR.json`: `{season, through (ISO date), fetched, source, teams: {ourKey: {rank, prev, record, road, neutral, home, nonD1, q1, q2, q3, q4}}}`, in rank order. W-L strings are D1 games only, so they can differ from ESPN's overall records. Each run overwrites that season's file (a snapshot, not a history).
- Season comes from the page's "Through Games <date>" line (`season_of()`), not today's date: until the first NET release (usually early December) the page still shows last season's final rankings.
- Names: `to_key()` checks `NCAA_NAME_OVERRIDES` first, then an exact (normalized) match against `ESPN_IDS` keys / `ALIASES` / `DISPLAY_NAMES`, then the same with "St." → "State" and a trailing "(XX)" dropped. An unmapped or duplicate name, a changed column list, or < 300 rows aborts without writing; teams missing vs. `conferences.py` are only printed.
- Shown on the site in the Records tab (see **Quadrants on the site** below). `pages.yml` deploys every `net-*.json` / `quads-*.json`; after `--net` or `--quads`, run `--rebuild` so `QUAD_FILES` picks up a new season's file, then commit the JSON with the pages.

### Computed quadrants (`quads.py`)

- NET (and so official quads) only exists from about early December. Until then `--quads` computes quadrants itself: for every D1 school in `conferences.SEASONS[year]`, fetch its ESPN schedule (seasontype 2 + 3) and classify each game by the opponent's **current** rank and the site with the official cutoffs (`CUTOFFS`: upper rank bounds H / N / A: Q1 = 30 / 50 / 75; Q2 = 75 / 100 / 135; Q3 = 160 / 200 / 240; Q4 above). Non-D1 opponents count as `nonD1`, not a quadrant. All completed games count, incl. conference tournaments and postseason.
- Ranks: `bpi` = ESPN BPI rank from `sports.core.api.espn.com/v2/sports/basketball/leagues/mens-college-basketball/seasons/YYYY/powerindex/{espnId}` (`stats[]` `name == "bpirank"`, `value`; one request per team; the list form of that endpoint returns only the top 25; BPI exists from the first week of the season). `net` = ranks from `net-YEAR.json`. `auto` (default) picks NET once `--net` has written that season's file, so the same command switches over in December.
- Output `quads-YEAR.json` (compact, ~1.4 MB): `{season, rankSource, ranksAsOf, bpiAsOf, fetched, cutoffs, teams: {ourKey: {rank, bpi, off, def, sor, sos, q1, q2, q3, q4, nonD1, games: [{date, site H|A|N, opp (our key or null), oppId, oppRank, quad, result W|L|null, us, them, start?, oppName?}]}}}`. `date` is the UTC day. Upcoming games carry a quad too (null result) plus `start` (full ISO start time, since the UTC day is a day late for US evening games); non-D1 opponents carry `oppName`.
- Validated 2026-11-12 on 2026 with `--rank-source net --check`: **357/365 teams match the NCAA's official Q1–Q4 exactly**; each of the other 8 has one game one quadrant off, from ESPN's site label differing from the NCAA's (e.g. St. John's vs Providence in the Big East tournament at MSG: ESPN home, NCAA neutral). BPI-based quads will differ more, since BPI ≠ NET near the cutoffs; label them as unofficial.
- `sor` / `sos` are ESPN's own Strength of Record rank (`sorrank`: chance a typical Top 25 team has this record or better vs. this schedule; the SOR on NCAA team sheets) and Strength of Schedule rank to date (`sospastrank`), from the same powerindex request as BPI. Use ESPN's values rather than computing our own: a rebuild from BPI + schedules (top-25 BPI reference, σ ≈ 10 pts, home edge ≈ 3.5) matched ESPN's final 2026 SOR ranks within 0.8 / 1.2 / 1.4 spots on average for ranks 1–25 / 26–50 / 51–68 (checked 2026-11-13). Past ~#100 SOR saturates: ESPN tied 171 teams at #195 in 2026.
- ~1,100 requests, 8 at a time (`WORKERS`), ~3 min. Fails without writing if a schedule fetch fails or < 95% of teams get a rank.

### Quadrants on the site (Records tab)

- `get_quad_files()` (userpoll.py) scans for `net-YEAR.json` / `quads-YEAR.json` (skipping `EXCLUDED_YEARS`) and `build_full_html()` injects `QUAD_FILES = {year: {net, quads}}` on both pages. The files are fetched same-origin at view time, only when the Records tab opens.
- JS (section "Quadrant data (NET / BPI)" above the Records tab): `quadsAvailable(season)` → `"net"` | `"bpi"` | null; `fetchQuads(season)` → totals from `net-YEAR.json` if present (official), else `quads-YEAR.json` (unofficial); per-game quads from `quads-YEAR.json` only when its `rankSource` matches the totals' source. The result is also stored in `_quadsData[season]` (`{error}` on failure) so renders stay synchronous; `showSeasonRecords()` re-renders once it arrives. `quadOfGame(season, key, game)` matches games by `date.slice(0, 10)` + opponent ESPN id.
- **Live results until the next refresh (2026-12-22):** the files are rebuilt once a day, so `fetchQuads()` fills in games finished since from ESPN's scoreboard (`addLiveResults()`, before anything is derived): Q1–Q4 totals, per-game quads, ★, W / L marks, `played` / `upcoming`, for every window at once. Quads use the files' latest NET (BPI) ranks, so they're temporary; NET, BPI, SOR and SOS stay as published. Totals only add games after NET's `through` date (`quadsTotalsEnd()`: 09:00 UTC the next day), so nothing counts twice; the next files replace them. Files over `QUADS_LIVE_MAX_DAYS` (7) old get none (past seasons). A scoreboard slower than `QUADS_LIVE_WAIT_MS` (1.5 s) shows the file data first, then `refreshTeamWindows()` redraws the open window; if it fails, the file data stays and the next open after a minute retries. Windows check `quadsDue(season)` when they open (10-min refresh); use it, not `!_quadsData[season]`. Backtest on the Dec 12–19, 2026 files + ESPN games vs the next day's official NET: D1 game counts matched for every team on 7 of 8 days (LSU one off on the other); 80–93% of quad cells matched, the rest from ranks moving.
- Records table (Team Stats), after Conf: **SOR / SOS** ranks (from `quads-YEAR.json`, only seasons ≥ `RESUME_FROM_SEASON` = 2027; `records-resume`; the vertical line after Conf moves to after SOS), **NET** rank (once NET is out), **BPI / Off / Def** (when `quads-YEAR.json` exists), then **Q1–Q4** columns (`records-quad-rank`, `records-quad`; Q1 bold), then **W** (best win) and **L** (worst loss) when `quads-YEAR.json` exists (see below). Cells show "…" while loading and "—" if a team has no entry. Expanded game lists get a `Q1`–`Q4` tag column (`.rg-quad-tag`, strength by weight/opacity). The title note adds "Quads: BPI-based, unofficial (date)" or "Quads: NCAA NET through date", or "quads unavailable (…)".
- Seasons without a file show no quad columns. Currently: 2027 (BPI, computed), 2026 (official NET totals, no per-game tags, so no W / L or game-list ★).

### Star wins, win quality and loss severity (Records / Tool, game lists)

- Computed in the browser by `resumeMarks()` (called from `fetchQuads()`) from the completed games in `quads-YEAR.json`, so any season with that file gets them and nothing is stored. Adds `losses` (worst first) / `bestWins` (best first) to `_quadsData[season].teams[key]` and per-game `marks[key]["YYYY-MM-DD:oppEspnId"]` (`{qual, star?}` for wins / `{sev}` for losses, looked up by `markOfGame()` like `quadOfGame()`).
- **★ Star win** = a win over a **Quad 1A** opponent (the NCAA's top Q1 tier: rank ≤ 15 home / 25 neutral / 40 away, `STAR_CUTOFFS`), ranked by the same NET or BPI ranking as Q1–Q4. Only when `quads-YEAR.json`'s `rankSource` matches the totals' source (like per-game quads); otherwise the game lists show no ★. Shown only as the game-list ★ (the ★ count column was removed 2026-11-29).
- **Severity** of a loss = how far the team played below a typical #25 team in it, in BPI points: `ref − (opponent BPI − 3.5 if we were home / + 3.5 if away + 0.5 × margin, margin capped at −10, so it's worth at most 5)` (`lossSeverity()`, `SEV_*` constants). `ref` is the 25th-best BPI in the file (`SEV_REF_RANK`). Opponent quality dominates and the margin counts for half, so a 21-point home loss to #1 (≈ −2, forgivable) rates far milder than a 1-point home loss to #53 (≈ 8.5). The cap was 20 until 2026-11-29: blowouts then swamped who you played (Louisville by 20 over #18 Tennessee out-rated Michigan State by 6 over #2 Duke). Rough lines (2027 BPI): 0 ≈ beating #41 by 5 on a neutral court or #21 at home; W 10 ≈ beating #4 by 10 neutral; L 10 ≈ a 1-point home loss to #72. Below 0 is forgivable (`.sev-fine`, dimmed), `SEV_BAD` (10)+ is a bad loss (`.sev-bad`, red, bold). Non-D1 opponents count as `NON_D1_BPI` (−25; worst D1 BPI ≈ −20), so those losses rate ~44–49. Shown as a rounded number. BPI ratings are used even after NET is out (NET has no points scale).
- **Win quality** = the inverse: how far the team played *above* a typical #25 team in a win, `(opponent BPI ∓ 3.5 + 0.5 × margin, capped at +10) − ref` (`winQuality()`; both share `gamePerformance()`). 0+ is a good win, `WIN_GREAT` (10)+ is a great win (`.win-great`, green, bold); below 0 dimmed (`.sev-fine`). Cupcake wins land far below 0 (≈ −15 to −35), so only wins rated 0+ get pips/tooltip lines.
- Records (Voted / All) and Tool show **W** (best win: the best win's quality, then one bar per win rated 0+, best first (`winPipsHtml()`: green at `WIN_GREAT`+, faded green at `SEV_PIP_MID`+, gray from 0; same cap / "+N"); "—" with no wins; tooltip lists every 0+ win (at least the best) plus a count of the rest) and **L** (worst loss: the worst loss's severity, then one bar per loss, worst first, so several losses show too (`sevPipsHtml()`: full-height bars, shading only: red at `SEV_BAD`+, faded red at `SEV_PIP_MID` (5)+, gray from 0, faint for forgivable losses; at most `SEV_PIPS_MAX` (8), then "+N"); "—" with no losses; tooltip lists every loss's severity plus a total in which forgivable losses count 0), built by `resumeMarkHeads()` / `resumeMarkCells()`. Expanded game lists get a mark column after the Q tag (`rg-mark`): the win quality on wins (★ before it on star wins), the severity on losses. Not used by `pickerCandidates()`. The MM + P12 report has no such columns (its expanded game lists do get the marks).

## AP25 (collegepolltracker.com)

- Grid: `https://collegepolltracker.com/basketball/grid/{site_year}/{week_slug}`; voter: `/basketball/pollster/{slug}/{site_year}/{week_slug}`.
- `site_year` = our year − 1. **New season → add `site_year: our_year` to `AP25_SITE_YEARS`.**
- Week slugs: `pre-season` (stored as 0), `week-2`…`week-19`, `final-rankings` (stored as 20). Week 1 doesn't exist; invalid weeks redirect to homepage.
- **Site year 2026 (our 2027) starts at `week-1`:** the first poll after pre-season is `week-1` (`week-2` 302s to it). Site years listed in `AP25_WEEK1_SITE_YEARS` shift slugs so `week-N` is stored as week N+1, which keeps our week numbering unchanged. Add new seasons there if the site keeps this scheme.
- Seasons: 2022–2026 complete; 2027 in progress.
- `ap25_build_season` writes both fragment files and updates both pages **in one pass per year**. Do not reintroduce per-week `save_ap_html` — it caused O(n²) memory blowup.
- Team names: `_normalize_ap_team_name()` → PascalCase, then `AP25_NAME_OVERRIDES` (e.g. "Pittsburgh" → "Pitt").

## Legacy cbbpoll.com (complete — 2016–2022 scraped and built)

Different site from cbbpoll.net. Only needed if re-scraping.
- Pages: `/poll/YEAR/WEEK` (voter list split into Official / Provisional / "Voters who failed to submit a ballot"), `/ballot/ID` (25 teams; display name follows the logo `</span>`). `/overview/` is useless (always shows 2022).
- Week 1 never exists; invalid weeks and years < 2016 302-redirect. Valid weeks per year in `CBBPOLL_SEASONS`.
- Name mapping: strip spaces/periods/apostrophes/hyphens → PascalCase, then `CBBPOLL_NAME_OVERRIDES`; voter flair alt text ("University of Virginia Logo") via `CBBPOLL_ALT_OVERRIDES`.
- JSON cache: `{"year", "weeks": {"0": {"official": [{username, flair_alt, ballot_id, teams[]}], "provisional": [...]}}}`; resumable, 0.3 s rate limit.

## Common workflows

- **Weekly update:** `python3 userpoll.py --week N --year YYYY` (and `--ap25 --year YYYY` + `--ap25-build --year YYYY` for AP), spot-check locally, commit, push.
- **Quadrant refresh (automatic):** `.github/workflows/refresh-quads.yml` ("Refresh quads") runs daily at 10:00 UTC and on demand (`gh workflow run refresh-quads.yml -R les-champs/cbb-ballots`): `--net` (failure tolerated), `--quads`, `--bpi` and `--games` (both tolerated), drops files whose only change is `fetched`, `--rebuild` (which also rewrites `profiles-*.json`), commits as github-actions[bot] if anything changed, then starts Deploy Pages via `gh workflow run` (pushes made with GITHUB_TOKEN don't trigger workflows). `git pull` before committing locally. Rebuilds must be byte-identical on Linux and macOS, or every run commits HTML: sort any `os.listdir()` whose order reaches the output.
- **Quadrant refresh (manual):** `python3 userpoll.py --net` (once NET is out, ~December), then `--quads`, then `--rebuild`; commit `net-YEAR.json` / `quads-YEAR.json` with the pages. Before NET exists `--net` just rewrites last season's final file, which is harmless.
- **New season:** add to `AP25_SITE_YEARS`; first userpoll week of the new year becomes the inline year in `index.html` and the previous year is split to `data-YEAR.html` automatically.
- **UI/JS change:** edit `script.js`/`style.css` → `--rebuild` → test at localhost:8000 on both `index.html` and `ap-ballots.html` (incl. AP mode, prior year, dark mode, mobile width) → commit.

## Planned work

- Minor UI/layout polish
- More analysis functions, graphs, and data analysis
- More uses of ESPN records/game data (see **ESPN data › Limitations and ideas for reuse**), incl. record-as-of-poll-week
