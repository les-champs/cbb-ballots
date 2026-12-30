const isDarkMode = () => document.body.classList.contains('dark');
const SVG_NS = "http://www.w3.org/2000/svg";

let _sortedTabsCache = null;
let _leaderboardDataCache = null;
let _deltaDataCache = null;
let _deltaDataCacheIsProvisional = null;
let _officialDeltaDataCache = null;  // official ballots only, regardless of toggle
let _apDeltaDataCache = {};
let _apCurrentYear = null;
let _apCurrentWeekNum = null;
let _hideVeteranTagsOverride = false;

const _loadedYears = new Set();
const _loadingYears = {};
// Seasons before FIRST_SHOWN_YEAR stay in the data (fragments still load for tenure etc.) but are
// hidden from navigation: year picker, ←/→ and ↑/↓, for Userpoll and AP on both pages.
// Analysis exclusions are separate: EXCLUDED_YEARS in userpoll.py.
const FIRST_SHOWN_YEAR = 2025;
function isHiddenYear(y) { return parseInt(y) < FIRST_SHOWN_YEAR; }
// True on ap-ballots.html (IS_AP_PAGE is injected there only).
const ON_AP_PAGE = typeof IS_AP_PAGE !== "undefined" && IS_AP_PAGE;

const OUTLIER_OMISSION_TOP_N = 15;
const OUTLIER_HIGH_MAX_RANK = 20;
const OUTLIER_SD_THRESHOLD = 2.5;
// A ballot is an outlier ballot (Table › Filter) at this many flags: outlier teams
// (outlierKind()) plus consensus top-15 teams left off. A team outside the consensus
// top 25 that the voter has at #OUTLIER_FRINGE_FROM_RANK or lower counts
// OUTLIER_FRINGE_WEIGHT of a flag: it's only a few spots from unranked, and at full
// weight four such picks alone made an outlier ballot that the Consensus sort scored
// as ordinary (68th–80th percentile distance). ~5% of 2025–27 official ballots
// (2026-11-25 tuning; was ~7%). Cell highlighting (applyOutliers()) is unchanged.
const OUTLIER_BALLOT_MIN_FLAGS = 4;
const OUTLIER_FRINGE_FROM_RANK = 16;
const OUTLIER_FRINGE_WEIGHT = 0.5;
let _outliersMode = false;
let _ballotFilter = "all";  // "all" | "exclude" | "only" | "veterans" (Table › Filter)

function svgColors() {
    const dark = isDarkMode();
    return {
        axisColor:   dark ? "#888" : "#999",
        gridColor:   dark ? "#383838" : "#e8e8e8",
        borderColor: dark ? "#444" : "#ddd",
        nrLineColor: dark ? "#444" : "#eee",
        nrGridColor: dark ? "#3a3a3a" : "#d8d8d8",
        nrTextColor: dark ? "#666" : "#ccc",
        circleStroke: dark ? "#1a1a1a" : "#fff",
    };
}

// Settings items live in the Settings window (#settings-modal, opened from Menu › Settings).
// Settings › Display switches: refresh their on/off state (aria-checked) whenever a setting changes.
function refreshSettingsLabels(root = document) {
    // Display switches: constant labels, state in aria-checked (the switch's look follows it)
    const on = c => document.body.classList.contains(c);
    const states = {
        avgLines: on('show-avg-lines'),
        compactTable: on('compact-table'),
        darkMode: isDarkMode(),
        pngColumns: !on('png-one-column'),  // "Side-by-Side PNG": on unless one column was picked
        highlightMode: !on('highlight-dim'),  // "Glow Highlights": on when not dimmed
        rowHover: on('row-hover'),
        weekArrows: on('show-week-arrows'),
        weightedConsensus: on('weighted-consensus'),
    };
    Object.entries(states).forEach(([action, isOn]) => {
        root.querySelectorAll(`.settings-switch[data-action="${action}"]`).forEach(o => o.setAttribute('aria-checked', isOn ? 'true' : 'false'));
    });
    // Dev is dimmed unless the locked keybinds are unlocked today. Reads storage directly
    // because this can run before the PIN-lock section (and its `let`s) near the end of the file.
    let devUnlocked = false;
    try {
        const d = new Date();
        const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        devUnlocked = localStorage.getItem('keybindsUnlockedDate') === today;
    } catch (e) {}
    root.querySelectorAll('.settings-item[data-action="devPin"]').forEach(o => o.classList.toggle('dimmed', !devUnlocked));
}
function updateDarkModeLabel() {
    refreshSettingsLabels();
}

function logoSrc(team) {
    const dark = isDarkMode();
    const suffix = (dark && DARK_LOGO_TEAMS.has(team)) ? '-dark' : '';
    return `cbb-logos/${team}${suffix}.webp`;
}

// Sets img.src via logoSrc and adds a one-shot onerror fallback to the
// light-mode logo so dark logo 404s (e.g. CDN propagation lag) degrade
// gracefully instead of showing broken-image icons.
function setLogoSrc(img, team) {
    const src = logoSrc(team);
    img.src = src;
    const dark = isDarkMode();
    if (dark && DARK_LOGO_TEAMS.has(team)) {
        img.addEventListener('error', () => {
            img.src = `cbb-logos/${team}.webp`;
        }, { once: true });
    }
}

// ─── CSS logos (Safari performance) ─────────────────────────
// Safari spends ~1.1–1.4 ms of main-thread time starting every <img> load of an
// http(s) URL (Chrome ~0.01 ms), even cached/cloned/lazy/blob: ones (measured
// 2026-11-22, Safari 26.2), and the page assigns ~6,600 ballot logos, so loading
// them froze clicks for seconds. data: URLs avoid that but make every style recalc
// ~5× slower (long attribute values). So in Safari, bulk ballot logos get no src:
// a per-team class whose rule sets `content: url(...)` (one load per team, shared
// by every img; dark variants via body.dark rules, so Dark Mode needs no per-img
// work). Such imgs carry data-css-logo and have naturalWidth 0;
// materializeCssLogos() gives them a real src where one is needed (Save as PNG).
// Other browsers keep plain src (Firefox's support for content on <img> is unsure).
const CSS_LOGOS = /AppleWebKit/.test(navigator.userAgent) && !/Chrome|Chromium|Edg|Android/.test(navigator.userAgent);
const _cssLogoTeams = new Set();
let _cssLogoStyle = null;

function cssLogoClass(team) { return `lg-${team.replace(/[^A-Za-z0-9_-]/g, c => "_" + c.charCodeAt(0).toString(16))}`; }

// Adds the content rules for any team in `teams` that doesn't have them yet.
function ensureCssLogoRules(teams) {
    const add = [];
    for (const t of new Set(teams)) if (t && !_cssLogoTeams.has(t)) { _cssLogoTeams.add(t); add.push(t); }
    if (!add.length) return;
    if (!_cssLogoStyle) {
        _cssLogoStyle = document.createElement("style");
        _cssLogoStyle.id = "css-logo-styles";
        document.head.appendChild(_cssLogoStyle);
    }
    const url = f => `url("cbb-logos/${f.replace(/["\\]/g, "\\$&")}.webp")`;
    _cssLogoStyle.appendChild(document.createTextNode(add.map(t => {
        const c = cssLogoClass(t);
        const light = `img.${c}{content:${url(t)}}`;
        return DARK_LOGO_TEAMS.has(t) ? `${light}body.dark img.${c}{content:${url(t + "-dark")}}` : light;
    }).join("")));
}

// Shows `team`'s logo on a bulk ballot img: CSS logo in Safari, else setLogoSrc().
function setBallotLogo(img, team) {
    if (!CSS_LOGOS) { setLogoSrc(img, team); return; }
    ensureCssLogoRules([team]);
    img.classList.add(cssLogoClass(team));
    img.dataset.cssLogo = "1";
}

// Sets every pending img's logo (team = data-src) in chunks, so clicks get through.
const LOGO_ASSIGN_CHUNK = 500;
async function assignBallotLogos(imgs) {
    imgs = Array.from(imgs);
    if (CSS_LOGOS) ensureCssLogoRules(imgs.map(img => img.dataset.src));
    for (let i = 0; i < imgs.length; i += LOGO_ASSIGN_CHUNK) {
        if (i) await new Promise(r => setTimeout(r, 0));
        imgs.slice(i, i + LOGO_ASSIGN_CHUNK).forEach(img => {
            const team = img.dataset.src;
            if (!team) return;  // done meanwhile by another path
            setBallotLogo(img, team);
            img.removeAttribute("data-src");
        });
    }
}

// Gives CSS-logo imgs under `root` a real src (current mode) and waits for them.
function materializeCssLogos(root) {
    const loads = [];
    root.querySelectorAll("img[data-css-logo]").forEach(img => {
        const src = logoSrc(img.dataset.team);
        if (img.getAttribute("src") === src && img.complete) return;
        img.src = src;
        loads.push(img.decode().catch(() => {}));
    });
    return Promise.all(loads);
}

function refreshBlockLogos(block) {
    // Update already-loaded logos in a single block to the current dark/light mode.
    // Images still pending lazy-load (data-src present) are skipped — they call
    // setLogoSrc() themselves when loaded and pick up the current mode automatically.
    // CSS logos follow body.dark by themselves (their content rule wins over any src).
    if (!block) return;
    block.querySelectorAll('img[data-team]:not([data-src]):not([data-css-logo])').forEach(img => {
        const team = img.dataset.team;
        if (DARK_LOGO_TEAMS.has(team)) setLogoSrc(img, team);
    });
}

function refreshLogos() {
    // Only refresh the visible block(s) — scanning the entire DOM for every toggle
    // is far too expensive once background loading has populated all week blocks.
    // Blocks that are currently hidden get refreshed on demand in showWeek/showApWeek.
    const activeTab = document.querySelector('.week-tab.active');
    if (activeTab) refreshBlockLogos(document.getElementById(activeTab.dataset.week));
    if (_apCurrentYear && _apCurrentWeekNum)
        refreshBlockLogos(document.getElementById(`week-ap-${_apCurrentYear}-${_apCurrentWeekNum}`));
}

function toggleDarkMode() {
    document.body.classList.toggle('dark');
    localStorage.setItem('darkMode', isDarkMode() ? '1' : '0');
    updateDarkModeLabel();
    refreshLogos();
    applyHighlightStyles();
    updateAvgRankLines();
}

(function() {
    const stored = localStorage.getItem('darkMode');
    const prefersDark = stored !== null
        ? stored === '1'
        : window.matchMedia('(prefers-color-scheme: dark)').matches;
    if (prefersDark) document.body.classList.add('dark');
    updateDarkModeLabel();
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', e => {
        if (localStorage.getItem('darkMode') === null) {
            document.body.classList.toggle('dark', e.matches);
            updateDarkModeLabel();
        }
    });
})();

const TEAM_NAME_OVERRIDES = {
    TexasAM: "Texas A&M",
    TexasAMCommerce: "East Texas A&M",
};

function formatTeamName(team) {
    if (TEAM_NAME_OVERRIDES[team]) return TEAM_NAME_OVERRIDES[team];
    // Always insert space before "State"
    let name = team.replace(/State/g, " State");
    // Insert space before uppercase letter when preceded by lowercase (camelCase boundary)
    name = name.replace(/([a-z])([A-Z])/g, "$1 $2");
    return name.replace(/  +/g, " ").trim();
}

// Basketball (style.css "Veteran mark"); no text, so the name's textContent stays the name
const VETERAN_MARK_SVG = '<svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1" stroke-linecap="round" stroke-linejoin="round" role="img" aria-label="Veteran"><circle cx="5" cy="5" r="4"/><path d="M5 1V9M1 5H9M2.3 2.2Q5 5 2.3 7.8M7.7 2.2Q5 5 7.7 7.8"/></svg>';
function injectVeteranTags(root) {
    root.querySelectorAll(".voter-name").forEach(nameSpan => {
        if (nameSpan.querySelector(".veteran-tag")) return;
        const name = nameSpan.textContent.trim();
        const count = TENURE_COUNTS[name] ?? 0;
        if (count > 100) {
            const tag = document.createElement("span");
            tag.className = "veteran-tag" + (count >= 200 ? " veteran-elite" : "");
            tag.title = `Veteran: ${count} ballots`;
            tag.innerHTML = VETERAN_MARK_SVG;
            nameSpan.appendChild(tag);
        }
    });
}

// INPUT_FORM: every text <input> sits alone in a <form class="input-form"> (style.css: display: contents).
// The first time a person focuses a text field, Safari runs its AutoFill script
// (__InjectedScript_FormMetadata.js, even with AutoFill off), and for a field outside any <form> it
// queries every element on the page: ~0.6 s here, with thousands of ballot rows; inside a form ~0.04 s.
// These forms never submit (Enter in a lone text field would otherwise reload the page).
document.addEventListener("submit", e => { if (e.target.matches?.(".input-form")) e.preventDefault(); });

async function loadYear(year) {
    if (_loadedYears.has(year)) return;
    if (_loadingYears[year]) return _loadingYears[year];
    if (!FRAGMENT_YEARS.includes(year)) {
        _loadedYears.add(year);
        return;
    }
    _loadingYears[year] = (async () => {
        try {
            document.body.classList.add('year-loading');
            const resp = await fetch(`${typeof FRAG_PATH_PREFIX !== 'undefined' ? FRAG_PATH_PREFIX : 'data-'}${year}.html`, { cache: "no-cache" });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const html = await resp.text();
            const container = document.getElementById('year-data-container');
            container.insertAdjacentHTML('beforeend', html);
            injectVeteranTags(container);
            _loadedYears.add(year);
            _sortedTabsCache = null;
            _leaderboardDataCache = null;
            _deltaDataCache = null;
            _officialDeltaDataCache = null;
        } catch (e) {
            console.error(`Failed to load year ${year}:`, e);
            throw e;
        } finally {
            delete _loadingYears[year];
            document.body.classList.remove('year-loading');
        }
    })();
    return _loadingYears[year];
}

async function loadApYear(year) {
    const key = `ap-${year}`;
    if (_loadedYears.has(key)) return;
    if (_loadingYears[key]) return _loadingYears[key];
    if (!AP_FRAGMENT_YEARS.includes(year)) {
        _loadedYears.add(key);
        return;
    }
    _loadingYears[key] = (async () => {
        try {
            const resp = await fetch(`data-ap-${year}.html`, { cache: "no-cache" });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const html = await resp.text();
            const container = document.getElementById('year-data-container');
            container.insertAdjacentHTML('beforeend', html);
            _loadedYears.add(key);
            _deltaDataCache = null;
            _officialDeltaDataCache = null;
            _apDeltaDataCache = {};
        } catch (e) {
            console.error(`Failed to load AP year ${year}:`, e);
        } finally {
            delete _loadingYears[key];
        }
    })();
    return _loadingYears[key];
}

const highlightClasses = [
    "team-highlight-1","team-highlight-2","team-highlight-3",
    "team-highlight-4","team-highlight-5"
];
// Same colours as --hl-c1…5 in style.css (the avg-rank lines and consensus header numbers read them here).
const highlightColorSets = {
    light: {
        "team-highlight-1": "#0077cc",
        "team-highlight-2": "#ffcc00",
        "team-highlight-3": "#ff6666",
        "team-highlight-4": "#33cc33",
        "team-highlight-5": "#cc66ff"
    },
    dark: {
        "team-highlight-1": "#ffffff",
        "team-highlight-2": "#0099ff",
        "team-highlight-3": "#ff6666",
        "team-highlight-4": "#33cc33",
        "team-highlight-5": "#ffcc00"
    }
};
function getHighlightColors() {
    return isDarkMode() ? highlightColorSets.dark : highlightColorSets.light;
}

const highlightedTeams = {}; // "team-highlight-1" → team name, etc.

// Team highlights are classes on the matching elements, styled by static rules in style.css
// (.team-hl + slot class team-hl-1…5, which sets --hl): highlighted .team-logo, the ballot
// cell holding it (.team-hl-cell), and Week Stats rows. body.team-hl-on drives Dim mode.
// Don't go back to rewriting a <style> element per click: Safari recalculated the style of the
// whole page (~30k elements) on every stylesheet change, ~30-50 ms per click (Chrome <1 ms).
const _hlSlotClasses = ["team-hl", "team-hl-cell", ...highlightClasses.map((c, i) => `team-hl-${i + 1}`)];
const _hlSelector = team => {
    const t = CSS.escape(team);
    return `.team-logo[data-team="${t}"], #voter-history-table .week-stats-table tr[data-team="${t}"]`;
};

function _hlMark(el, slot) {
    el.classList.add("team-hl", `team-hl-${slot}`);
    const cell = el.parentElement;
    if (el.classList.contains("team-logo") && cell?.matches("td.logo-cell")) {
        cell.classList.add("team-hl-cell", `team-hl-${slot}`);
    }
}

// Mark highlighted teams inside root (root included).
function markTeamHighlights(root) {
    highlightClasses.forEach((cls, i) => {
        const team = highlightedTeams[cls];
        if (!team) return;
        const sel = _hlSelector(team);
        if (root.matches?.(sel)) _hlMark(root, i + 1);
        root.querySelectorAll?.(sel).forEach(el => _hlMark(el, i + 1));
    });
}

function applyHighlightStyles() {
    document.querySelectorAll(".team-hl, .team-hl-cell").forEach(el => el.classList.remove(..._hlSlotClasses));
    markTeamHighlights(document.body);
    document.body.classList.toggle("team-hl-on", highlightClasses.some(c => highlightedTeams[c]));
}

// Content rendered later (week switches, year fragments, windows, Week Stats rows) picks up
// the current highlights. A ballot cell whose logo is swapped is re-checked.
new MutationObserver(muts => {
    if (!document.body.classList.contains("team-hl-on")) return;
    for (const m of muts) {
        // A changed data-team, or a ballot cell's children changing (logo swap, outlier tag):
        // re-mark the element, or the whole cell.
        const cell = m.target.matches?.("td.logo-cell") ? m.target
            : m.type === "attributes" && m.target.parentElement?.matches("td.logo-cell") ? m.target.parentElement : null;
        if (cell || m.type === "attributes") {
            const el = cell || m.target;
            [el, ...el.querySelectorAll(".team-hl")].forEach(e => e.classList.remove(..._hlSlotClasses));
            markTeamHighlights(el);
            continue;
        }
        m.addedNodes.forEach(n => { if (n.nodeType === 1) markTeamHighlights(n); });
    }
}).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-team"] });

// Shared toggle used by ballot logos, rank headers, and the Week Stats table
function toggleTeamHighlight(team) {
    const isHighlighted = highlightClasses.some(c => highlightedTeams[c] === team);
    if (isHighlighted) {
        highlightClasses.forEach(c => { if (highlightedTeams[c] === team) delete highlightedTeams[c]; });
    } else {
        const availableColor = highlightClasses.find(c => !highlightedTeams[c]);
        if (availableColor) highlightedTeams[availableColor] = team;
    }
    applyHighlightStyles();
    updateAvgRankLines();
}

function getOffsetLeftInContainer(el, container) {
    let x = 0;
    while (el && el !== container) {
        x += el.offsetLeft;
        el = el.offsetParent;
    }
    return x;
}

function updateAvgRankLines() {
    document.querySelectorAll(".avg-rank-line").forEach(el => el.remove());
    // Clear previous consensus header highlights
    document.querySelectorAll("th[data-consensus-highlight]").forEach(th => {
        th.style.color = "";
        delete th.dataset.consensusHighlight;
        delete th.dataset.consensusColor;
    });
    const activeTab = document.querySelector(".week-tab.active");
    if (!activeTab) return;
    const blockId = (_apCurrentYear && _apCurrentWeekNum)
        ? `week-ap-${_apCurrentYear}-${_apCurrentWeekNum}`
        : activeTab.dataset.week;
    const block = document.getElementById(blockId);
    if (!block) return;
    const officialSection = block.querySelectorAll(".ballot-section")[0];
    if (!officialSection || officialSection.style.display === "none") return;
    const container = officialSection.querySelector(".table-container");
    if (!container) return;
    const voterRows = Array.from(officialSection.querySelectorAll(".voter-row"))
        .filter(r => !r.classList.contains("row-pinned-agg") && !r.classList.contains("row-weighted-ranking"));
    if (voterRows.length === 0) return;
    const sampleCells = voterRows[0].querySelectorAll("td");

    // Get the aggregate row for consensus rank lookup
    const aggSection = block.querySelectorAll(".ballot-section")[2];
    const aggRow = aggSection ? aggSection.querySelector(".voter-row") : null;

    // Official table header ths: th[0]=voter, th[1..25]=ranks
    const headerThs = officialSection.querySelectorAll("thead th");

    highlightClasses.forEach(cls => {
        const team = highlightedTeams[cls];
        if (!team) return;
        const color = getHighlightColors()[cls];
        const ranks = [];
        voterRows.forEach(row => {
            let found = false;
            row.querySelectorAll("td.logo-cell").forEach((cell, idx) => {
                if (cell.querySelector(`.team-logo[data-team="${team}"]`)) { ranks.push(idx + 1); found = true; }
            });
            if (!found) ranks.push(26);
        });
        const avg = ranks.reduce((a, b) => a + b, 0) / ranks.length;
        if (avg > 25) return;
        const floorR = Math.floor(avg);
        const ceilR = Math.ceil(avg);
        const frac = avg - floorR;
        const getX = r => {
            const cell = sampleCells[r];
            if (!cell) return 0;
            return getOffsetLeftInContainer(cell, container) + cell.offsetWidth / 2;
        };
        const x = floorR === ceilR ? getX(floorR) : getX(floorR) + (getX(ceilR) - getX(floorR)) * frac;
        const line = document.createElement("div");
        line.className = "avg-rank-line";
        line.style.left = x + "px";
        line.style.background = color;
        container.appendChild(line);

        // Color the consensus rank header number
        if (aggRow) {
            let consensusRank = -1;
            aggRow.querySelectorAll("td.logo-cell").forEach((cell, idx) => {
                if (cell.querySelector(`.team-logo[data-team="${team}"]`)) consensusRank = idx + 1;
            });
            if (consensusRank >= 1 && consensusRank <= 25 && headerThs[consensusRank]) {
                const th = headerThs[consensusRank];
                th.style.color = color;
                th.dataset.consensusHighlight = "1";
                th.dataset.consensusColor = color;
            }
        }
    });
}

function lazyLoadWeek(block) {
    if (!block) return;
    assignBallotLogos(block.querySelectorAll("img[data-src]"));
}

function getSortedTabs() {
    if (_sortedTabsCache) return _sortedTabsCache;
    _sortedTabsCache = Array.from(document.querySelectorAll(".week-tab"))
        .filter(t => t.dataset.poll !== "ap")
        .sort((a, b) => parseInt(b.dataset.year) - parseInt(a.dataset.year) || parseInt(b.dataset.weeknum) - parseInt(a.dataset.weeknum));
    return _sortedTabsCache;
}

let _sortedApTabsCache = null;
function getSortedApTabs() {
    if (_sortedApTabsCache) return _sortedApTabsCache;
    _sortedApTabsCache = Array.from(document.querySelectorAll(".week-tab[data-poll='ap']"))
        .sort((a, b) => parseInt(b.dataset.year) - parseInt(a.dataset.year) || parseInt(b.dataset.weeknum) - parseInt(a.dataset.weeknum));
    return _sortedApTabsCache;
}

function getVoterName(row) {
    // The injected "Overall" row stands in for the aggregate row (Official/AP Overall)
    if (row?.dataset?.voterAlias) return row.dataset.voterAlias;
    // Read from text nodes only to avoid label contamination
    const el = row?.querySelector(".voter-name");
    if (!el) return null;
    return Array.from(el.childNodes)
        .filter(n => n.nodeType === Node.TEXT_NODE)
        .map(n => n.textContent.trim())
        .join("") || el.textContent.trim();
}

function getRowsByUsername(username) {
    return Array.from(document.querySelectorAll(".voter-row"))
        .filter(r => getVoterName(r) === username);
}

function syncPinnedToAggregate(username, isPinning) {
    const tabs = Array.from(document.querySelectorAll(".week-tab"));

    function processChunk(startIdx) {
        const end = Math.min(startIdx + 5, tabs.length);
        for (let i = startIdx; i < end; i++) {
            const tab = tabs[i];
            const weekId = tab.dataset.week;
            const block = document.getElementById(weekId);
            if (!block) continue;
            const sections = block.querySelectorAll(".ballot-section");
            const officialSection = sections[0];
            const aggSection = sections[2];
            if (!officialSection || !aggSection) continue;
            const aggTbody = aggSection.querySelector("tbody");
            if (!aggTbody) continue;

            if (isPinning) {
                const officialRow = Array.from(officialSection.querySelectorAll(".voter-row"))
                    .find(r => getVoterName(r) === username);
                if (!officialRow) continue;
                const clone = officialRow.cloneNode(true);
                clone.dataset.pinnedUser = username;
                clone.classList.add("row-pinned-agg");
                clone.querySelectorAll(".pin-btn, .similar-btn, .voter-menu-btn").forEach(el => el.remove());
                clone.querySelectorAll(".voter-cell").forEach(el => el.dataset.bound = "");
                clone.querySelectorAll(".team-logo").forEach(el => el.dataset.bound = "");
                aggTbody.appendChild(clone);
                bindVoterCells(clone);
                bindTeamLogos(clone);
                clone.querySelector(".pin-btn")?.classList.add("pinned");
                if (officialRow.classList.contains("row-delta")) {
                    clone.classList.add("row-delta");
                    const deltaData = buildDeltaData();
                    applyDeltaToRow(clone, weekId, deltaData, getSortedTabs());
                }
            } else {
                aggTbody.querySelectorAll(`[data-pinned-user="${username}"]`).forEach(r => r.remove());
            }
        }
        if (end < tabs.length) {
            requestAnimationFrame(() => processChunk(end));
        }
    }

    requestAnimationFrame(() => processChunk(0));
}

// Pinned usernames, in pin order. Source of truth for pin state so rows in
// lazily-loaded weeks/years pick up the pin when they are sorted.
const pinnedUsers = new Set();

function pinRow(row, tbody) {
    const username = getVoterName(row);
    // Skip aggregate-section clones: syncPinnedToAggregate adds/removes those.
    // Moving them here can push a clone above the Official Overall row.
    const allRows = getRowsByUsername(username).filter(r => !r.classList.contains("row-pinned-agg"));
    const isPinned = pinnedUsers.has(username) || row.classList.contains("row-pinned");

    if (isPinned) pinnedUsers.delete(username);
    else pinnedUsers.add(username);

    allRows.forEach(r => {
        const rTbody = r.closest("tbody");
        if (isPinned) {
            r.classList.remove("row-pinned");
            r.querySelector(".pin-btn")?.classList.remove("pinned");
            // Return to alphabetical position (non-visible weeks are re-sorted
            // with the current sort when they are shown)
            const siblings = Array.from(rTbody.querySelectorAll("tr"));
            const uname = username.toLowerCase();
            let insertBefore = null;
            for (const s of siblings) {
                if (s === r) continue;
                if (s.classList.contains("row-pinned") || s.classList.contains("overall-row")) continue;
                const sName = (getVoterName(s) || "").toLowerCase();
                if (sName > uname) { insertBefore = s; break; }
            }
            rTbody.insertBefore(r, insertBefore);
        } else {
            r.classList.add("row-pinned");
            r.querySelector(".pin-btn")?.classList.add("pinned");
            const siblings = Array.from(rTbody.querySelectorAll("tr"));
            const lastPinned = siblings.filter(s => s !== r && s.classList.contains("row-pinned")).pop();
            const rankingRows = rTbody.querySelectorAll(":scope > .overall-row");
            const overallRow = rankingRows[rankingRows.length - 1];
            if (lastPinned) lastPinned.after(r);
            else if (overallRow) overallRow.after(r);
            else rTbody.prepend(r);
        }
    });
    syncPinnedToAggregate(username, !isPinned);
    // Hide the pin/calendar/ballot-link menu immediately on both pin and unpin.
    // The row is moved in the DOM, so mouseleave never fires to clear it.
    allRows.forEach(r => r.classList.remove("voter-cell-hover"));
    // Unpinning the Similar sort's reference voter ends that sort.
    if (isPinned && currentSort === "similar" && username === similarTo) {
        applyTableSort(sortBeforeSimilar);
        return;
    }
    // Re-apply the active sort so an unpinned voter returns to their sorted
    // spot (e.g. consensus order) and pinned voters stay on top.
    applyTableSort(currentSort);
}
// ── Changes (deltas) ─────────────────────────────────────────────────────────
// One label under each logo, chosen in the Values popover (#values-menu, Menu › Table › Values):
//   off  — no labels, except rows opened one at a time by clicking a voter's name
//   move — places moved since the comparison poll (deltaWeeksBack polls back); a team
//          unranked in that poll counts as coming from #26
//   cons — voter rank vs this week's consensus (+ = voter ranks the team higher); the
//          Overall and Data Ballots rows show points instead
// applyDeltaToRow() builds both labels (.delta-label = movement, .avg-label = consensus or
// points); the body classes delta-move / delta-cons decide what CSS shows, so a mode
// switch only recomputes rows that have no labels yet. Small changes (1–2) are always
// grayed. The mode is saved per viewer in localStorage; the lookback (Shift+1–9 or Compare With) is not.
let deltaWeeksBack = 1;
const DELTA_MODES = [["off", "Off"], ["move", "Movement"], ["cons", "vs Consensus"]];
let deltaMode = "off";
let _lastOnDeltaMode = "move";
try {
    const m = localStorage.getItem("deltaMode");
    if (DELTA_MODES.some(([id]) => id === m)) deltaMode = m;
} catch (e) {}
// Phones always start with Changes off (labels crowd the narrow table).
if (isMobileScreen()) deltaMode = "off";
if (deltaMode !== "off") _lastOnDeltaMode = deltaMode;

function isMobileScreen() { return screen.width <= 768; }

function applyDeltaBodyClasses() {
    document.body.classList.toggle("delta-move", deltaMode === "move");
    document.body.classList.toggle("delta-cons", deltaMode === "cons");
}

// Ballot rows that get computed labels (Data Ballots ranking rows build their own).
function deltaRows(root) {
    return Array.from(root.querySelectorAll(".voter-row:not(.row-weighted-ranking), .overall-row:not(.ranking-row)"));
}

function activeWeekBlock() {
    if (_apCurrentYear !== null) return document.getElementById(`week-ap-${_apCurrentYear}-${_apCurrentWeekNum}`);
    const id = document.querySelector(".week-tab.active")?.dataset.week;
    return id ? document.getElementById(id) : null;
}

// While a mode is on, give every ballot row in the shown week its labels.
function ensureDeltaLabels(block = activeWeekBlock()) {
    if (!block || deltaMode === "off") return;
    const rows = deltaRows(block).filter(r => r._deltaBack !== deltaWeeksBack || !r.querySelector(".delta-label"));
    if (!rows.length) return;
    const deltaData = buildDeltaData();
    const sortedTabs = getSortedTabs();
    rows.forEach(r => {
        r._deltaBack = deltaWeeksBack;
        applyDeltaToRow(r, block.id, deltaData, sortedTabs);
    });
}

function setDeltaMode(mode) {
    deltaMode = mode;
    if (mode !== "off") _lastOnDeltaMode = mode;
    try { localStorage.setItem("deltaMode", mode); } catch (e) {}
    // Rows opened one at a time belong to Off; any mode switch starts from a clean table.
    document.querySelectorAll(".row-delta, .row-cons").forEach(r => r.classList.remove("row-delta", "row-cons"));
    applyDeltaBodyClasses();
    ensureDeltaLabels();
    syncDeltaControls();
}

// Shift+E: Off → Movement → vs Consensus → Off.
function cycleDeltaMode() {
    const i = DELTA_MODES.findIndex(([id]) => id === deltaMode);
    setDeltaMode(DELTA_MODES[(i + 1) % DELTA_MODES.length][0]);
}

function setDeltaWeeksBack(n) {
    deltaWeeksBack = n;
    const open = deltaRows(document).filter(r => r.classList.contains("row-delta") || r.classList.contains("row-cons"));
    deltaRows(document).forEach(r => {
        r._deltaBack = undefined;
        r.querySelectorAll(".delta-label, .avg-label").forEach(el => el.remove());
    });
    if (open.length) {
        const deltaData = buildDeltaData();
        const sortedTabs = getSortedTabs();
        open.forEach(r => {
            const wid = r.closest(".week-block")?.id;
            if (wid) { r._deltaBack = n; applyDeltaToRow(r, wid, deltaData, sortedTabs); }
        });
    }
    ensureDeltaLabels();
    syncDeltaControls();
}

// [[polls back, label], …] for the Values popover's Compare With dropdown: earlier polls of the shown week's season.
function deltaSinceOptions() {
    const isAp = _apCurrentYear !== null;
    const tabs = isAp ? getSortedApTabs() : getSortedTabs();
    const curId = isAp ? `week-ap-${_apCurrentYear}-${_apCurrentWeekNum}`
        : document.querySelector(".week-tab.active")?.dataset.week;
    const i = tabs.findIndex(t => t.dataset.week === curId);
    const opts = [];
    if (i < 0) return opts;
    for (let k = 1; k <= 9; k++) {
        const t = tabs[i + k];
        if (!t || t.dataset.year !== tabs[i].dataset.year) break;
        opts.push([k, `Week ${displayWeekNum(t)}` + (k === 1 ? " (last poll)" : "")]);
    }
    return opts;
}

// Values popover (Menu › Table › Values; markup in build_full_html(); see openMenuPopover()).
// Mode items and the Compare With dropdown act in place and keep it open. Compare With
// shows only in Movement (Off and vs Consensus have no lookback) and lists earlier polls of this season.
function showChangesModal() {
    syncDeltaControls();
    openMenuPopover(document.getElementById("values-menu"));
}

function initChangesModal() {
    const modal = document.getElementById("values-menu");
    if (!modal) return;
    modal.addEventListener("click", e => {
        const b = e.target.closest(".settings-item");
        if (!b || b.disabled) return;
        if (b.dataset.deltaMode) setDeltaMode(b.dataset.deltaMode);
        // Mode buttons are relabelled above; keep focus on the clicked choice.
        modal.querySelector(`.settings-item[data-delta-mode="${b.dataset.deltaMode}"]`)?.focus();
    });
    modal.querySelector("#changes-since-select")?.addEventListener("change", e => {
        const n = parseInt(e.target.value, 10);
        if (n > 0) setDeltaWeeksBack(n);
    });
    syncDeltaControls();
}

function syncDeltaControls() {
    const modal = document.getElementById("values-menu");
    if (modal) {
        modal.querySelectorAll("[data-delta-mode]").forEach(b => {
            const on = b.dataset.deltaMode === deltaMode;
            b.classList.toggle("active", on);
            b.setAttribute("aria-pressed", on ? "true" : "false");
        });
        const hideSince = deltaMode !== "move";
        modal.querySelector("#changes-since-group").hidden = hideSince;
        const sel = modal.querySelector("#changes-since-select");
        sel.hidden = hideSince;
        const opts = deltaSinceOptions();
        const cur = Math.min(deltaWeeksBack, Math.max(opts.length, 1));
        sel.innerHTML = opts.length
            ? opts.map(([k, label]) => `<option value="${k}"${k === cur ? " selected" : ""}>${label}</option>`).join("")
            : `<option value="0">No earlier poll this season</option>`;
        sel.disabled = !opts.length;
    }
    syncDeltasMenu();
}

// Underline Menu › Table › Values while a mode is on.
function syncDeltasMenu(root = document) {
    root.querySelectorAll("[data-action='expandDeltas']").forEach(el => el.classList.toggle("active", deltaMode !== "off"));
    syncAppMenu();
}

function initDeltaControls() {
    applyDeltaBodyClasses();
    initChangesModal();
}
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initDeltaControls);
else initDeltaControls();

// ── Distance from consensus (shared) ──────────────────────────────────────────
// One measure used everywhere a ballot is compared to its week's consensus: the
// homepage Consensus sort and the Year window's Voters tab.

// Leave-one-out consensus: an official voter is scored against the consensus of every
// *other* official ballot, so their own ballot doesn't pull the target toward them.
// Points mirror _compute_aggregate_points() (rank 1 = 25 … rank 25 = 1); ties keep the
// rendered aggregate order (aggOrder), then fall back to name. Voters not in
// officialBallots (provisional) get the full aggregate order.
//   officialBallots: { voter: [team, …] }   aggOrder: rendered Official Overall teams
function makeLooConsensus(officialBallots, aggOrder) {
    const totalPts = {};
    Object.values(officialBallots).forEach(teams =>
        teams.slice(0, 25).forEach((t, i) => { totalPts[t] = (totalPts[t] || 0) + (25 - i); }));
    const aggIdx = {};
    aggOrder.forEach((t, i) => { aggIdx[t] = i; });
    const cache = {};
    return name => {
        const own = officialBallots[name];
        if (!own) return aggOrder;
        if (cache[name]) return cache[name];
        const pts = { ...totalPts };
        own.slice(0, 25).forEach((t, i) => { pts[t] -= 25 - i; });
        const order = Object.keys(pts).filter(t => pts[t] > 0).sort((a, b) =>
            (pts[b] - pts[a]) || ((aggIdx[a] ?? 99) - (aggIdx[b] ?? 99)) || a.localeCompare(b));
        return (cache[name] = order.length ? order.slice(0, 25) : aggOrder);
    };
}

// Signed per-team gaps between a ballot and its consensus top 25 (cons), counted both ways:
// (1) each consensus team vs. where the voter has it (unranked = #26), then
// (2) each team the voter ranks that's outside the consensus top 25, treated as
//     consensus #26. The cap means an off-consensus pick never costs more than a
//     ranked team moving up from #26 would; without (2) it was nearly free.
// gap = consensus rank − voter rank, so positive = the voter has the team higher.
function consensusTeamGaps(teams, cons) {
    const out = [];
    for (let i = 0; i < cons.length; i++) {
        const vr = teams.indexOf(cons[i]);
        out.push({ team: cons[i], gap: i - (vr === -1 ? 25 : vr) });
    }
    const consSet = new Set(cons);
    teams.slice(0, 25).forEach((t, p) => { if (!consSet.has(t)) out.push({ team: t, gap: 25 - p }); });
    return out;
}
function consensusGaps(teams, cons) {
    return consensusTeamGaps(teams, cons).map(g => Math.abs(g.gap));
}

// Halved so a swap of two adjacent teams counts as 1, not 2. Every place a team
// moves up is matched by one moving down (omitted and off-consensus teams both
// sit at #26), so the raw sum is always even and the half is a whole number:
// "how many places this ballot's teams moved up vs. consensus".
function consensusDistance(teams, cons) {
    if (!teams?.length) return Infinity;
    return consensusGaps(teams, cons).reduce((s, g) => s + g, 0) / 2;
}

// ── Ballot-to-ballot distance (Similar sort) ──────────────────────────────────
// Like consensusDistance() but between two voters, and ranking a team the other voter
// leaves unranked costs an extra SIMILAR_UNSHARED_PENALTY places: "would rank them" vs
// "wouldn't" counts for more than a shuffle inside the top 25.
//
// Weighted, tuned to what voters notice: (1) do we agree on the top teams, (2) do we
// rank the same teams. r = where the higher of the two voters has the team.
// One weight curve, w(r) = 4·0.8^r + 0.5 (×4.5 at #1, ×2.1 at #5, ×1.0 at #10, ×0.7 at
// #15, ×0.56 at #20): the top order dominates, but every place moved costs at least 0.5,
// so #10–#20 shuffles still count.
// Teams both rank: gap × w(r).
// Teams only one ranks: (gap + SIMILAR_UNSHARED_PENALTY) × max(w(r), 1), so a different
// #25 team costs 2 in total (about a #4/#5 swap). Their weight is never below the shared
// weight and their gap is always larger, so leaving a team off always costs at least as
// much as ranking it anywhere (with separate curves, ranking a #1 team #16 cost more
// than omitting it).
// Totals are fractional; labels round to whole numbers.
const SIMILAR_UNSHARED_PENALTY = 1;
function similarWeight(r) { return 4 * 0.8 ** r + 0.5; }
function ballotGaps(a, b) {
    const ra = {}, rb = {};
    a.slice(0, 25).forEach((t, i) => { ra[t] = i; });
    b.slice(0, 25).forEach((t, i) => { rb[t] = i; });
    return [...new Set([...Object.keys(ra), ...Object.keys(rb)])].map(t => {
        const pa = ra[t] ?? 25, pb = rb[t] ?? 25;
        const shared = t in ra && t in rb;
        const gap = Math.abs(pa - pb) + (shared ? 0 : SIMILAR_UNSHARED_PENALTY);
        const r = Math.min(pa, pb);
        return gap * (shared ? similarWeight(r) : Math.max(similarWeight(r), 1));
    });
}
function ballotDistance(a, b) {
    if (!a?.length || !b?.length) return Infinity;
    return ballotGaps(a, b).reduce((s, g) => s + g, 0) / 2;
}

// Rendered Official Overall order from a week block's aggregate section.
function renderedConsensusOrder(sections) {
    const aggRow = sections[2]?.querySelector(".voter-row:not(.row-weighted-ranking):not(.row-pinned-agg)");
    return aggRow ? Array.from(aggRow.querySelectorAll(".team-logo")).map(img => img.dataset.team) : null;
}

// ── Outlier highlighting ──────────────────────────────────────────────────────

function getConsensusOrder(weekBlock) {
    const sections = weekBlock.querySelectorAll(".ballot-section");
    const aggRow = sections[2]?.querySelector(".voter-row:not(.row-weighted-ranking)");
    return aggRow
        ? Array.from(aggRow.querySelectorAll(".team-logo")).map(img => img.dataset.team)
        : null;
}

// Compute per-team mean rank and standard deviation across all voter rows in a section.
// Voters who left a team unranked count as rank 26, so omissions widen the spread
// instead of being ignored (matches the consensus side, which also treats missing as 26).
function computeTeamStats(section) {
    const teamRanks = {};
    let voterCount = 0;
    section.querySelectorAll(".voter-row").forEach(row => {
        if (row.classList.contains("row-weighted-ranking")) return;
        voterCount++;
        row.querySelectorAll(".logo-cell .team-logo").forEach((logo, idx) => {
            const team = logo.dataset.team;
            if (!teamRanks[team]) teamRanks[team] = [];
            teamRanks[team].push(idx + 1);
        });
    });
    const stats = {};
    for (const [team, rankedOnly] of Object.entries(teamRanks)) {
        const ranks = rankedOnly.concat(Array(Math.max(0, voterCount - rankedOnly.length)).fill(26));
        const n = ranks.length;
        const avg = ranks.reduce((s, r) => s + r, 0) / n;
        const sd = n >= 2
            ? Math.sqrt(ranks.reduce((s, r) => s + (r - avg) ** 2, 0) / n)
            : 0;
        stats[team] = { avg, sd };
    }
    return stats;
}

// The outlier test, shared by applyOutliers() and the vs Consensus labels:
// "high" / "low" / null for a team at voterRank on a ballot, given its consensus
// rank (26 = unranked) and its section stats from computeTeamStats().
function outlierKind(voterRank, cRank, stat) {
    const deviation = cRank - voterRank;
    if (!stat || !(stat.sd > 0) || Math.abs(deviation) < 3) return null;
    if (Math.abs(voterRank - stat.avg) / stat.sd < OUTLIER_SD_THRESHOLD) return null;
    // High outliers only count in the top 20; #21-25 is ordinary ballot filler.
    if (deviation > 0 && voterRank > OUTLIER_HIGH_MAX_RANK) return null;
    return deviation > 0 ? "high" : "low";
}

// computeTeamStats() per ballot section, cached (ballots in a section don't change).
const _sectionStatsCache = new WeakMap();
function sectionTeamStats(section) {
    if (!_sectionStatsCache.has(section)) _sectionStatsCache.set(section, computeTeamStats(section));
    return _sectionStatsCache.get(section);
}

function applyOutliers(weekBlock) {
    const consensus = getConsensusOrder(weekBlock);
    if (!consensus || consensus.length === 0) return;

    const consensusRankMap = {};
    consensus.forEach((team, i) => { consensusRankMap[team] = i + 1; });

    const sections = weekBlock.querySelectorAll(".ballot-section");
    // Target the visible voter section (Official or Provisional), not Aggregate
    const targetSection = Array.from(sections).find((s, i) => i < 2 && s.style.display !== "none")
        ?? (sections.length === 1 ? sections[0] : null);
    if (!targetSection) return;

    const teamStats = computeTeamStats(targetSection);

    targetSection.querySelectorAll(".voter-row").forEach(row => {
        if (row.classList.contains("row-weighted-ranking")) return;
        const logos = row.querySelectorAll(".logo-cell .team-logo");
        const voterTeams = new Set(Array.from(logos).map(img => img.dataset.team));
        let omitCount = 0;

        logos.forEach((logo, idx) => {
            const team = logo.dataset.team;
            const cell = logo.closest(".logo-cell");
            if (!cell) return;
            const voterRank = idx + 1;
            const cRank = consensusRankMap[team] ?? 26;
            const deviation = cRank - voterRank;
            const stat = teamStats[team];
            clearOutlierCell(cell);
            const kind = outlierKind(voterRank, cRank, stat);
            if (!kind) return;
            const z = Math.abs(voterRank - stat.avg) / stat.sd;
            const high = kind === "high";
            cell.classList.add(high ? "outlier-high" : "outlier-low");
            // Both modes show this tag plus a full-width bar (CSS).
            const tag = document.createElement("span");
            tag.className = "outlier-tag";
            // Unranked-by-consensus teams count as #26, so the number is the gap to unranked.
            tag.textContent = (high ? "+" : "−") + Math.abs(deviation);
            cell.appendChild(tag);
            cell.title = `${team} · consensus ${cRank === 26 ? "NR" : "#" + cRank} · ${z.toFixed(1)}σ`;
        });

        const omittedTeams = [];
        for (let i = 0; i < Math.min(OUTLIER_OMISSION_TOP_N, consensus.length); i++) {
            if (consensus[i] && !voterTeams.has(consensus[i])) omittedTeams.push(consensus[i]);
        }
        omitCount = omittedTeams.length;

        let badge = row.querySelector(".voter-omission-badge");
        if (omitCount > 0) {
            if (!badge) {
                badge = document.createElement("span");
                badge.className = "voter-omission-badge";
                const nameEl = row.querySelector(".voter-name");
                if (nameEl) nameEl.after(badge);
            }
            badge.textContent = `⚠${omitCount}`;
            badge.title = omittedTeams.join(", ");
        } else if (badge) {
            badge.remove();
        }
    });
}

// ── Outlier ballot filter (Menu › Table › Filter) ────────────────────────
// Marks every real ballot row in a block's voter sections (Official / Provisional, or
// the single AP section) with .ballot-checked, and outlier ballots with .ballot-outlier
// too (OUTLIER_BALLOT_MIN_FLAGS). CSS hides rows per body class filter-exclude-outliers /
// filter-only-outliers. Veteran ballots (RANKING_TENURE Veterans: 100+ career ballots,
// AP_TENURE_COUNTS on AP tables) get .ballot-veteran for filter-veterans.
// Ranking rows, Data Ballots rows and the Aggregate section stay.
// Ballots and consensus don't change, so each section is marked once.
function markOutlierBallots(weekBlock) {
    if (!weekBlock) return;
    const consensus = getConsensusOrder(weekBlock);
    if (!consensus || !consensus.length) return;
    const cRank = {};
    consensus.forEach((t, i) => { cRank[t] = i + 1; });
    const sections = Array.from(weekBlock.querySelectorAll(".ballot-section"));
    const voterSections = sections.length === 1 ? sections : sections.slice(0, 2);
    const careerBallots = ON_AP_PAGE || weekBlock.id.startsWith("week-ap-") ? AP_TENURE_COUNTS : TENURE_COUNTS;
    voterSections.forEach(section => {
        if (section._outlierBallotsMarked) return;
        section._outlierBallotsMarked = true;
        const stats = sectionTeamStats(section);
        section.querySelectorAll(".voter-row").forEach(row => {
            if (row.matches(".row-weighted-ranking, .row-pinned-agg")) return;
            const name = getVoterName(row);
            if (name === "Official Overall" || name === "AP Overall" || name === "Recency") return;
            const teams = Array.from(row.querySelectorAll(".logo-cell .team-logo")).map(l => l.dataset.team);
            if (!teams.length) return;
            const onBallot = new Set(teams);
            let flags = 0;
            teams.forEach((t, i) => {
                const cr = cRank[t] ?? 26;
                if (!outlierKind(i + 1, cr, stats[t])) return;
                flags += cr === 26 && i + 1 >= OUTLIER_FRINGE_FROM_RANK ? OUTLIER_FRINGE_WEIGHT : 1;
            });
            flags += consensus.slice(0, OUTLIER_OMISSION_TOP_N).filter(t => !onBallot.has(t)).length;
            row.classList.add("ballot-checked");
            row.classList.toggle("ballot-veteran", RANKING_TENURE.Veterans.test(careerBallots[name] ?? 0));
            row.classList.toggle("ballot-outlier", flags >= OUTLIER_BALLOT_MIN_FLAGS);
        });
    });
}

function activeWeekBlock() {
    if (_apCurrentYear && _apCurrentWeekNum) return document.getElementById(`week-ap-${_apCurrentYear}-${_apCurrentWeekNum}`);
    const tab = document.querySelector(".week-tab.active");
    return tab ? document.getElementById(tab.dataset.week) : null;
}

// Picking the active filter again turns it off.
function setBallotFilter(mode) {
    _ballotFilter = mode === _ballotFilter ? "all" : mode;
    document.body.classList.toggle("filter-exclude-outliers", _ballotFilter === "exclude");
    document.body.classList.toggle("filter-only-outliers", _ballotFilter === "only");
    document.body.classList.toggle("filter-veterans", _ballotFilter === "veterans");
    if (_ballotFilter !== "all") markOutlierBallots(activeWeekBlock());
    syncFilterRankingRow(activeWeekBlock());
    syncFilterMenu();
}

// ── Filter consensus row (Table › Filter) ───────────────────────────────────
// While a filter is on, the Official and Provisional tables get a ranking row at the
// top: Overall points from only the official ballots the filter keeps (provisional
// ballots never count). Movement compares with the same filter's row the week before.
// Shown seasons only (2025+). The row is .overall-row.ranking-row.filter-ranking-row;
// syncRankingRows() leaves it alone and places the Rankings rows below it.
const FILTER_RANKING = {
    exclude: { label: "Normpoll",  tip: n => `${n} non-outlier ballots` },
    only:    { label: "Unusupoll", tip: n => `${n} outlier ballots`,
               keep: r => r.classList.contains("ballot-outlier") },
    veterans: { label: "Vetpoll",  tip: n => `${n} veteran ballots`,
               keep: r => r.classList.contains("ballot-veteran") },
};
FILTER_RANKING.exclude.keep = r => !r.classList.contains("ballot-outlier");

// {pts, voters} over the block's official ballots that the filter mode keeps.
function filteredBallotPoints(block, mode) {
    markOutlierBallots(block);
    const pts = {};
    let voters = 0;
    block.querySelector(".ballot-section")?.querySelectorAll(".voter-row.ballot-checked").forEach(row => {
        if (!FILTER_RANKING[mode].keep(row)) return;
        const teams = Array.from(row.querySelectorAll(".logo-cell .team-logo")).slice(0, 25).map(l => l.dataset.team);
        if (!teams.length) return;
        voters++;
        teams.forEach((t, i) => { pts[t] = (pts[t] || 0) + (25 - i); });
    });
    return { pts, voters };
}

// Teams by points; ties go to the week's consensus order.
function _rankByPoints(pts, consensus) {
    const cRank = {};
    (consensus || []).forEach((t, i) => { cRank[t] = i; });
    return Object.keys(pts).sort((a, b) => pts[b] - pts[a] || (cRank[a] ?? 99) - (cRank[b] ?? 99)).slice(0, 25);
}

function _blockTabs(block) {
    const tabs = block.id.startsWith("week-ap-") ? getSortedApTabs() : getSortedTabs();
    const i = tabs.findIndex(t => t.dataset.week === block.id);
    return { tab: tabs[i], prev: i >= 0 && tabs[i + 1]?.dataset.year === tabs[i].dataset.year ? tabs[i + 1] : null };
}

// Template row for a block and filter mode (null when no ballot passes), cached per block.
function _filterRankingTemplate(block, mode) {
    const cache = block._filterRankingTpl || (block._filterRankingTpl = {});
    if (mode in cache) return cache[mode];
    const { pts, voters } = filteredBallotPoints(block, mode);
    if (!voters) return cache[mode] = null;
    const ranked = _rankByPoints(pts, getConsensusOrder(block));
    const prevBlock = (() => { const p = _blockTabs(block).prev; return p ? document.getElementById(p.dataset.week) : null; })();
    const prevRankOf = {};
    let hasPrev = false;
    if (prevBlock) {
        const prev = filteredBallotPoints(prevBlock, mode);
        hasPrev = prev.voters > 0;
        _rankByPoints(prev.pts, getConsensusOrder(prevBlock)).forEach((t, i) => { prevRankOf[t] = i + 1; });
    }
    const { label, tip } = FILTER_RANKING[mode];
    const tr = _buildPointsRankingRow(label, ranked, pts, prevRankOf, hasPrev);
    tr.querySelector(".voter-name").title = tip(voters);
    return cache[mode] = tr;
}

function syncFilterRankingRow(block) {
    if (!block) return;
    const sections = block.querySelectorAll(".ballot-section");
    const tbodies = [sections[0], sections[1]].map(s => s?.querySelector("tbody"))
        .filter(tb => tb && tb.querySelector(".voter-row"));
    const conf = FILTER_RANKING[_ballotFilter];
    tbodies.forEach(tb => tb.querySelectorAll(":scope > .filter-ranking-row").forEach(r => {
        if (r.dataset.ranking !== conf?.label) r.remove();
    }));
    if (!conf) return;
    const year = _blockTabs(block).tab?.dataset.year;
    if (!year || isHiddenYear(year)) return;
    const missing = tbodies.filter(tb => !tb.querySelector(":scope > .filter-ranking-row"));
    if (!missing.length) return;
    const tpl = _filterRankingTemplate(block, _ballotFilter);
    if (!tpl) return;
    missing.forEach(tb => {
        const row = _sourceRankingRow(tpl, conf.label);
        row.classList.add("filter-ranking-row");
        tb.prepend(row);
    });
    bindTeamLogos(block);
}

function syncFilterMenu(root = document) {
    root.querySelectorAll(".settings-item[data-ballot-filter]").forEach(el => {
        const on = el.dataset.ballotFilter === _ballotFilter;
        el.classList.toggle("active", on);
        el.setAttribute("aria-pressed", on ? "true" : "false");
    });
    root.querySelectorAll("[data-action='filter']").forEach(el => el.classList.toggle("active", _ballotFilter !== "all"));
    syncAppMenu();
}

function showFilterModal() {
    syncFilterMenu();
    openMenuPopover(document.getElementById("filter-menu"));
}

document.getElementById("filter-menu")?.addEventListener("click", e => {
    const b = e.target.closest(".settings-item[data-ballot-filter]");
    if (!b) return;
    closeMenuPopover();
    setBallotFilter(b.dataset.ballotFilter);
});

function clearOutlierCell(cell) {
    if (!cell.classList.contains("outlier-high") && !cell.classList.contains("outlier-low")) return;
    cell.classList.remove("outlier-high", "outlier-low");
    cell.removeAttribute("title");
    cell.querySelector(".outlier-tag")?.remove();
}

function clearOutliers(weekBlock) {
    weekBlock.querySelectorAll(".outlier-high, .outlier-low").forEach(clearOutlierCell);
    weekBlock.querySelectorAll(".voter-omission-badge").forEach(el => el.remove());
}

function toggleOutliers() {
    _outliersMode = !_outliersMode;
    document.body.classList.toggle("outliers-on", _outliersMode);
    applyHighlightStyles();
    syncAppMenu();
    const activeTab = document.querySelector(".week-tab.active");
    let block = null;
    if (_apCurrentYear && _apCurrentWeekNum) {
        block = document.getElementById(`week-ap-${_apCurrentYear}-${_apCurrentWeekNum}`);
    } else if (activeTab) {
        block = document.getElementById(activeTab.dataset.week);
    }
    if (block) {
        if (_outliersMode) applyOutliers(block);
        else clearOutliers(block);
    }
}

function showRankHeaders(block) {
    if (!block) return;
    block.querySelectorAll("table thead th:not(:first-child)").forEach(th => { th.style.color = th.dataset.consensusColor || ""; th.style.borderRight = ""; });
}

// ── The Menu (#app-menu) ─────────────────────────────────────────────────
// One dropdown per page (markup: APP_MENU_HTML in userpoll.py), opened under whichever
// table's Menu toggle (.voters-toggle, a <button> in every table's corner) was clicked.
// Sort / Filter / Rankings / Values open their popovers (#sort-menu etc.) beside the item
// as flyouts (openMenuPopover(menu, {side: "right"})). Outliers toggles in place; items
// that open a window close the menu first. Keyboard: Enter / Space / ↓ on the toggle opens
// it; ↑ ↓ Home End move; → opens a flyout and ← (or Esc) returns from it; Esc closes the
// menu and gives focus back to the toggle. Closes on an outside click, resize, or a page
// scroll (scrolls within SCROLL_GRACE_MS of a click inside are ignored).
const APP_MENU_FLYOUTS = { sortMenu: "sort-menu", filter: "filter-menu", rankings: "rankings-menu", expandDeltas: "values-menu" };
let _appMenuToggle = null;
let _appMenuClickAt = 0;

function appMenu() { return document.getElementById("app-menu"); }
function appMenuOpen() { return !!appMenu()?.classList.contains("open"); }

// Values shown at the right of each flyout item, the Outliers check, and aria-expanded
function syncAppMenu() {
    const menu = appMenu();
    if (!menu) return;
    const val = (k, text) => { const el = menu.querySelector(`.ami-value[data-value='${k}']`); if (el) el.textContent = text; };
    val("sortMenu", currentSort === "consensus" ? "Consensus" : currentSort === "zetabetique" ? "Zétabétique"
        : currentSort === "similar" ? "Similar" : "Alphabetical");
    val("filter", { exclude: "Exclude outliers", only: "Only outliers", veterans: "Only veterans" }[_ballotFilter] || "Off");
    val("rankings", _shownRankings.size ? `${_shownRankings.size} shown` : "None");
    val("expandDeltas", { move: "Movement", cons: "vs Consensus" }[deltaMode] || "Off");
    menu.querySelector("[data-action='toggleOutliers']")?.setAttribute("aria-checked", _outliersMode ? "true" : "false");
    const ur = menu.querySelector("[data-action='userRank']");
    if (ur) ur.hidden = !pickerAvailable(_apCurrentYear !== null ? _apCurrentYear : document.querySelector(".week-tab.active")?.dataset.year);
    const cmp = menu.querySelector("[data-action='compare']");
    if (cmp) cmp.hidden = !compareSeason();
    menu.querySelectorAll("[aria-haspopup='menu']").forEach(el => {
        el.setAttribute("aria-expanded", _openPopover?.id === APP_MENU_FLYOUTS[el.dataset.action] ? "true" : "false");
    });
}

function openAppMenu(toggle) {
    const menu = appMenu();
    if (!menu || !toggle) return;
    closeMenuPopover();
    closeVoterMenu();
    if (_appMenuToggle) _appMenuToggle.setAttribute("aria-expanded", "false");
    _appMenuToggle = toggle;
    toggle.setAttribute("aria-expanded", "true");
    toggle.classList.add("open");
    syncAppMenu();
    menu.classList.add("open");
    const a = toggle.getBoundingClientRect();
    const m = menu.getBoundingClientRect();
    let top = a.bottom + 6;
    if (top + m.height > window.innerHeight - 8) top = Math.max(8, window.innerHeight - m.height - 8);
    menu.style.left = `${Math.max(8, Math.min(a.left - 6, window.innerWidth - m.width - 8))}px`;
    menu.style.top = `${top}px`;
    menu.focus({ preventScroll: true });
}

function closeAppMenu(refocus = false) {
    const menu = appMenu();
    if (!menu?.classList.contains("open")) return;
    closeMenuPopover();
    menu.classList.remove("open");
    if (_appMenuToggle) {
        _appMenuToggle.setAttribute("aria-expanded", "false");
        _appMenuToggle.classList.remove("open");
        if (refocus) _appMenuToggle.focus({ preventScroll: true });
    }
    _appMenuToggle = null;
}

function appMenuItems() {
    return [...appMenu().querySelectorAll(".app-menu-item")].filter(el => el.offsetParent);
}

function openAppMenuFlyout(item, focusFirst = false) {
    const id = APP_MENU_FLYOUTS[item.dataset.action];
    if (!id) return;
    if (_openPopover?.id === id) { closeMenuPopover(); syncAppMenu(); return; }
    _popoverAnchorRect = item.getBoundingClientRect();
    _popoverSide = "right";
    _flyoutParent = item;
    handlePickerAction(item.dataset.action);
    syncAppMenu();
    if (focusFirst) _openPopover?.querySelector(".settings-item:not(:disabled)")?.focus();
}

function runAppMenuItem(item) {
    const action = item.dataset.action;
    _appMenuClickAt = Date.now();
    if (APP_MENU_FLYOUTS[action]) { openAppMenuFlyout(item); return; }
    if (action === "toggleOutliers") { closeMenuPopover(); handlePickerAction(action); syncAppMenu(); return; }
    closeAppMenu();
    handlePickerAction(action);
}

document.addEventListener("click", e => {
    const toggle = e.target.closest?.(".voters-toggle");
    if (toggle) {
        e.stopPropagation();
        if (appMenuOpen() && _appMenuToggle === toggle) closeAppMenu();
        else openAppMenu(toggle);
        return;
    }
    const item = e.target.closest?.("#app-menu .app-menu-item");
    if (item) { e.stopPropagation(); runAppMenuItem(item); }
}, true);

document.addEventListener("keydown", e => {
    const toggle = e.target.closest?.(".voters-toggle");
    if (toggle && e.key === "ArrowDown" && !e.shiftKey) {
        e.preventDefault();
        openAppMenu(toggle);
        appMenuItems()[0]?.focus();
    }
});

appMenu()?.addEventListener("keydown", e => {
    if (e.key === "Escape") { e.stopPropagation(); closeAppMenu(true); return; }
    if (e.shiftKey) return;
    const items = appMenuItems();
    const i = items.indexOf(document.activeElement);
    let next = null;
    if (e.key === "ArrowDown") next = i < 0 ? 0 : (i + 1) % items.length;
    else if (e.key === "ArrowUp") next = i < 0 ? items.length - 1 : (i + items.length - 1) % items.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    else if (e.key === "ArrowRight" && i >= 0 && APP_MENU_FLYOUTS[items[i].dataset.action]) {
        e.preventDefault();
        if (_openPopover?.id !== APP_MENU_FLYOUTS[items[i].dataset.action]) openAppMenuFlyout(items[i], true);
        else _openPopover.querySelector(".settings-item:not(:disabled)")?.focus();
        return;
    }
    if (next === null) return;
    e.preventDefault();
    items[next]?.focus();
});

const _outsideAppMenu = t => appMenuOpen() && !appMenu().contains(t) && !t.closest?.(".menu-popover, .voters-toggle");
document.addEventListener("mousedown", e => { if (_outsideAppMenu(e.target)) closeAppMenu(); }, true);
document.addEventListener("touchstart", e => { if (_outsideAppMenu(e.target)) closeAppMenu(); }, { capture: true, passive: true });
window.addEventListener("scroll", e => {
    if (!appMenuOpen() || appMenu().contains(e.target) || _openPopover?.contains(e.target)) return;
    if (Date.now() - Math.max(_appMenuClickAt, _popoverClickAt) < SCROLL_GRACE_MS) return;
    closeAppMenu();
}, true);
window.addEventListener("resize", () => closeAppMenu());

function handlePickerAction(action) {
    const activeTab = document.querySelector(".week-tab.active");
    const weekId = _apCurrentYear !== null
        ? `week-ap-${_apCurrentYear}-${_apCurrentWeekNum}`
        : activeTab?.dataset.week;
    switch (action) {
        case "yearlyStats":
            showSeasonStatsModal();
            break;
        case "userRank":
            showSeasonStatsModal("userrank");
            break;
        case "compare":
            showCompare();
            break;
        case "dotPlot":
            if (weekId) showWeekHighLowChart(weekId, "dots");
            break;
        case "highLow":
            if (weekId) showWeekHighLowChart(weekId, "highlow");
            break;
        case "heatmap":
            showHeatmapModal();
            break;
        case "year":
            showYearPage();
            break;
        case "voters":
        case "voterMaps":
            _votersPage.page = action === "voterMaps" ? "maps" : "list";
            _votersPage.view = "list";
            showSeasonStatsModal("voters");
            break;
        case "expandDeltas":
            showChangesModal();
            break;
        case "rankings":
            showRankingsModal();
            break;
        case "sortMenu":
            showSortModal();
            break;
        case "filter":
            showFilterModal();
            break;
        case "toggleOutliers":
            toggleOutliers();
            break;
        case "reports":
            showReportsModal();
            break;
        case "settings":
            showSettingsModal();
            break;
        case "palette":
            openPalette();
            break;
    }
}

// Settings window (Menu › Settings): display toggles act in place and keep it open;
// the Other items close it first, then open their own window or run.
function showSettingsModal() {
    const modal = document.getElementById("settings-modal");
    refreshSettingsLabels(modal);
    modal.classList.add("open");
    modal.querySelector(".settings-item")?.focus();
}

document.getElementById("settings-modal").addEventListener("click", e => {
    const btn = e.target.closest(".settings-item");
    if (!btn) return;
    const action = btn.dataset.action;
    const close = () => document.getElementById("settings-modal").classList.remove("open");
    switch (action) {
        case "darkMode": toggleDarkMode(); break;
        case "weekArrows": setWeekArrowsVisible(!_showWeekArrows); break;
        case "highlightMode": setHighlightDim(!_highlightDim); break;
        case "avgLines": setAvgLinesVisible(!_showAvgLines); break;
        case "rowHover": setRowHover(!_rowHover); break;
        case "compactTable": setCompactTable(!_compactTable); break;
        case "weightedConsensus": setWeightedConsensus(!_weightedConsensus); break;
        case "pngColumns": setPngOneColumn(!_pngOneColumn); break;
        case "savePng": close(); saveTableAsPng(); break;
        case "legend": close(); toggleKeybindLegend(); break;
        case "devPin":
            if (_pinLockedOut()) return;  // inert during the PIN lockout
            close(); openPinModal(); break;
    }
});

// Plain ↑/↓ move between items while the window is open (Enter/Space click the focused one).
// (The Menu popovers have their own handler, see openMenuPopover().)
["settings-modal"].forEach(id => document.getElementById(id).addEventListener("keydown", e => {
    if (e.shiftKey || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    const items = [...e.currentTarget.querySelectorAll(".settings-item:not(:disabled)")].filter(el => el.offsetParent);
    const i = items.indexOf(document.activeElement);
    if (i < 0) return;
    e.preventDefault();
    items[(i + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length].focus();
}));

let currentSort = "alphabetic";
// Weighted consensus setting (see setWeightedConsensus()); declared here because
// setGlobalSort() reads it and can run before that section.
let _weightedConsensus = false;
try { _weightedConsensus = localStorage.getItem("weightedConsensus") === "1"; } catch (e) {}
// Similar sort: every ballot ordered by its distance to one voter's ballot (similarTo),
// started from that voter's ≈ button. sortBeforeSimilar is restored when it ends.
let similarTo = null;
let sortBeforeSimilar = "alphabetic";

const SORT_LABELS = { alphabetic: "Menu", zetabetique: "Zétabétique", consensus: "Consensus" };

function setGlobalSort(sort) {
    currentSort = sort;
    if (sort !== "similar") similarTo = null;
    const label = sort === "similar" ? `≈ ${similarTo}`
        : sort === "consensus" && _weightedConsensus ? "Consensus (W)"
        : SORT_LABELS[sort] || (sort.charAt(0).toUpperCase() + sort.slice(1));
    document.querySelectorAll(".voters-toggle-label").forEach(t => { t.textContent = label; });
    syncSortMenu();
    document.body.classList.toggle("sort-similar", sort === "similar");
    document.querySelectorAll(".similar-btn").forEach(b => {
        b.classList.toggle("active", sort === "similar" && getVoterName(b.closest("tr")) === similarTo);
    });
    document.body.classList.toggle("hide-veteran-tags", (sort !== "alphabetic" && sort !== "zetabetique") || _hideVeteranTagsOverride);
}


// Sort popover (Menu › Table › Sort; markup in build_full_html(); see openMenuPopover()).
// Picking a sort applies it and closes the popover. Zétabétique (Shift+Z) and Similar
// (voter menu) have no item here; the Table › Sort entry is underlined whenever the
// sort isn't the default alphabetic one.
function showSortModal() {
    syncSortMenu();
    openMenuPopover(document.getElementById("sort-menu"));
}

document.getElementById("sort-menu")?.addEventListener("click", e => {
    const b = e.target.closest(".settings-item[data-sort]");
    if (!b) return;
    closeMenuPopover();
    applyTableSort(b.dataset.sort, true);
});

function syncSortMenu(root = document) {
    root.querySelectorAll(".settings-item[data-sort]").forEach(el => {
        const on = el.dataset.sort === currentSort;
        el.classList.toggle("active", on);
        el.setAttribute("aria-pressed", on ? "true" : "false");
    });
    root.querySelectorAll("[data-action='sortMenu']").forEach(el => {
        el.classList.toggle("active", currentSort !== "alphabetic");
    });
    syncAppMenu();
}

// keepPicker: leave the Menus open (a pick from the Sort popover).
function applyTableSort(sort, keepPicker = false) {
    setGlobalSort(sort);
    if (!keepPicker) closeAppMenu();
    const activeTab = document.querySelector(".week-tab.active");
    if (!activeTab) return;
    const blockId = _apCurrentYear !== null
        ? `week-ap-${_apCurrentYear}-${_apCurrentWeekNum}`
        : activeTab.dataset.week;
    const block = document.getElementById(blockId);
    if (!block) return;
    if (_ballotFilter !== "all") markOutlierBallots(block);

    document.querySelectorAll(".ballot-section").forEach(section => {
        if (section.style.display === "none") return;
        showRankHeaders(section.closest(".week-block"));
    });

    const sections = block.querySelectorAll(".ballot-section");
    const visibleSection = Array.from(sections).find(s => s.style.display !== "none") || sections[0];
    const tbody = visibleSection?.querySelector("tbody");
    if (!tbody) return;

    const allRows = Array.from(tbody.querySelectorAll(".voter-row"));

    // Separate fixed-position rows (always shown first) from sortable voter rows
    const pinnedFirst = allRows.filter(r => {
        const n = getVoterName(r);
        return n === "Official Overall" || n === "AP Overall" || n === "Recency" || r.classList.contains("row-weighted-ranking");
    });
    // User-pinned voters stay directly below the fixed rows, in pin order
    const pinOrder = Array.from(pinnedUsers);
    const userPinned = allRows
        .filter(r => !pinnedFirst.includes(r) && pinnedUsers.has(getVoterName(r)))
        .sort((a, b) => pinOrder.indexOf(getVoterName(a)) - pinOrder.indexOf(getVoterName(b)));
    userPinned.forEach(r => {
        if (r.classList.contains("row-pinned-agg")) return;
        r.classList.add("row-pinned");
        r.querySelector(".pin-btn")?.classList.add("pinned");
    });
    pinnedFirst.push(...userPinned);
    const rows = allRows.filter(r => !pinnedFirst.includes(r));

    // Clear any existing consensus distance labels
    document.querySelectorAll(".consensus-dist").forEach(el => el.remove());

    const addVoterLabel = (row, text) => {
        const cell = row.querySelector(".voter-cell");
        if (!cell) return;
        const label = document.createElement("span");
        label.className = "consensus-dist";
        label.textContent = text;
        cell.appendChild(label);
    };

    if (sort === "alphabetic") {
        rows.sort((a, b) => getVoterName(a).localeCompare(getVoterName(b)));
        [...pinnedFirst, ...rows].forEach(r => tbody.appendChild(r));
        return;
    }

    if (sort === "zetabetique") {
        rows.sort((a, b) => getVoterName(b).localeCompare(getVoterName(a)));
        [...pinnedFirst, ...rows].forEach(r => tbody.appendChild(r));
        return;
    }

    if (sort === "consensus") {
        // Sort by deviation from official consensus (most conformist first)
        // Read consensus directly from the rendered aggregate row so it always
        // matches the Official Overall row exactly (avoids recompute divergence).
        const consensus = renderedConsensusOrder(sections);
        if (!consensus || !consensus.length) return;
        const rowTeams = r => Array.from(r.querySelectorAll(".team-logo")).map(img => img.dataset.team);

        // Leave-one-out consensus per official voter (see makeLooConsensus()).
        const officialBallots = {};
        sections[0]?.querySelectorAll("tbody .voter-row").forEach(r => {
            if (r.classList.contains("row-weighted-ranking") || r.classList.contains("row-pinned-agg") ||
                r.classList.contains("overall-row") || r.dataset.voterAlias) return;
            const teams = rowTeams(r);
            const u = getVoterName(r);
            if (u && teams.length) officialBallots[u] = teams;
        });
        const consensusFor = makeLooConsensus(officialBallots, consensus);
        // Weighted consensus (Settings): the Similar sort's ballotGaps()/ballotDistance(),
        // with the leave-one-out consensus as the other ballot. Fractional, so labels round.
        const weighted = _weightedConsensus;
        const gapsFn = weighted ? ballotGaps : consensusGaps;
        const scoreFn = (teams, name) => weighted
            ? (teams?.length ? ballotDistance(teams, consensusFor(name)) : Infinity)
            : consensusDistance(teams, consensusFor(name));
        // Get voter teams directly from visible rows
        const voterTeams = {};
        rows.forEach(r => { voterTeams[getVoterName(r)] = rowTeams(r); });
        const tiebreakFn = (ua, ub) => {
            const ta = voterTeams[ua], tb = voterTeams[ub];
            if (!ta?.length || !tb?.length) return 0;
            const ga = consensusGaps(ta, consensusFor(ua)), gb = consensusGaps(tb, consensusFor(ub));
            for (let i = 0; i < Math.min(ga.length, gb.length); i++) {
                if (ga[i] !== gb[i]) return ga[i] - gb[i];
            }
            return 0;
        };
        // Total for sorting, plus a trimmed per-team average in parentheses: drop the
        // ballot's two largest gaps, halve the rest like the total, divide by 25. Forgives one or two big
        // swings without hiding a ballot that differs from consensus everywhere.
        const TRIM_TOP_GAPS = 2;
        const distLabel = (dist, teams, name) => {
            const gaps = gapsFn(teams, consensusFor(name)).sort((a, b) => b - a);
            const trimmed = gaps.slice(TRIM_TOP_GAPS).reduce((s, g) => s + g, 0) / 2 / 25;
            return `${weighted ? Math.round(dist) : dist} (${trimmed.toFixed(2)})`;
        };
        const scores = {};
        rows.forEach(r => { const u = getVoterName(r); scores[u] = scoreFn(voterTeams[u], u); });
        rows.sort((a, b) => {
            const ua = getVoterName(a), ub = getVoterName(b);
            const sa = scores[ua], sb = scores[ub];
            return sa !== sb ? sa - sb : tiebreakFn(ua, ub);
        });
        pinnedFirst.forEach(r => {
            tbody.appendChild(r);
            if (userPinned.includes(r)) {
                const teams = rowTeams(r), name = getVoterName(r);
                const dist = scoreFn(teams, name);
                if (dist !== Infinity) addVoterLabel(r, distLabel(dist, teams, name));
            }
        });
        rows.forEach(r => {
            tbody.appendChild(r);
            const name = getVoterName(r);
            const dist = scores[name];
            if (dist !== Infinity) addVoterLabel(r, distLabel(dist, voterTeams[name], name));
        });
        return;
    }

    if (sort === "similar") {
        // Distance to the reference voter's ballot (ballotDistance()).
        const rowTeams = r => Array.from(r.querySelectorAll(".team-logo")).map(img => img.dataset.team);
        const refRow = allRows.find(r => getVoterName(r) === similarTo && !r.classList.contains("row-pinned-agg"))
            || allRows.find(r => getVoterName(r) === similarTo);
        const ref = refRow ? rowTeams(refRow) : [];
        if (!ref.length) {
            // No ballot from this voter here: list alphabetically, keep the mode for other weeks.
            rows.sort((a, b) => getVoterName(a).localeCompare(getVoterName(b)));
            [...pinnedFirst, ...rows].forEach(r => tbody.appendChild(r));
            return;
        }
        const teamsOf = {};
        allRows.forEach(r => { teamsOf[getVoterName(r)] = rowTeams(r); });
        const scores = {};
        rows.forEach(r => { const u = getVoterName(r); scores[u] = ballotDistance(teamsOf[u], ref); });
        rows.sort((a, b) => {
            const ua = getVoterName(a), ub = getVoterName(b);
            if (scores[ua] !== scores[ub]) return scores[ua] - scores[ub];
            const ga = ballotGaps(teamsOf[ua], ref).sort((x, y) => y - x), gb = ballotGaps(teamsOf[ub], ref).sort((x, y) => y - x);
            for (let i = 0; i < Math.min(ga.length, gb.length); i++) if (ga[i] !== gb[i]) return ga[i] - gb[i];
            return ua.localeCompare(ub);
        });
        pinnedFirst.forEach(r => {
            tbody.appendChild(r);
            if (!userPinned.includes(r)) return;
            const name = getVoterName(r);
            if (name === similarTo) {
                addVoterLabel(r, "ref");
            } else { const d = ballotDistance(teamsOf[name], ref); if (d !== Infinity) addVoterLabel(r, `${Math.round(d)}`); }
        });
        rows.forEach(r => {
            tbody.appendChild(r);
            const d = scores[getVoterName(r)];
            if (d !== Infinity) addVoterLabel(r, `${Math.round(d)}`);
        });
        return;
    }

}

// Small inline SVG icons (currentColor), used by bindVoterCells()
const ICONS = {
    pin: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path class="icon-fill" d="M6 2h4l-.5 4 2.5 2.5v1H4v-1L6.5 6z"/><path d="M8 9.5V14"/></svg>',
    more: '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="8" r="1.4"/><circle cx="8" cy="8" r="1.4"/><circle cx="12.5" cy="8" r="1.4"/></svg>',
    similar: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M2.5 6.2c1.6-1.6 3.4-1.6 5.5 0s3.9 1.6 5.5 0M2.5 10.6c1.6-1.6 3.4-1.6 5.5 0s3.9 1.6 5.5 0"/></svg>',
};

function bindVoterCells(root) {
    (root || document).querySelectorAll(".voter-cell").forEach(cell => {
        if (cell.dataset.bound) return;
        cell.dataset.bound = "1";

        // Add pin button if not already present
        if (!cell.querySelector(".pin-btn")) {
            const pin = document.createElement("span");
            pin.className = "pin-btn";
            pin.innerHTML = ICONS.pin;
            pin.addEventListener("click", e => {
                e.stopPropagation();
                const row = cell.closest("tr");
                const tbody = row.closest("tbody");
                if (row && tbody) pinRow(row, tbody);
            });
            cell.appendChild(pin);
        }

        // Similarity marker: shown only on the reference voter while the Similar sort is on
        // (setGlobalSort toggles .active); clicking it ends the sort. Started from the ⋯ menu.
        const simRow = cell.closest("tr");
        if (!cell.querySelector(".similar-btn") && voterMenuCanSimilar(simRow)) {
            const sim = document.createElement("span");
            sim.className = "similar-btn";
            sim.innerHTML = ICONS.similar;
            sim.title = "Stop similarity sort";
            sim.addEventListener("click", e => {
                e.stopPropagation();
                toggleSimilarTo(cell.closest("tr"));
            });
            cell.appendChild(sim);
        }

        // ⋯ opens the voter menu (Show movement, Show consensus, Profile, Sort by similarity, Open ballot; Pin on touch screens)
        if (!cell.querySelector(".voter-menu-btn")) {
            const more = document.createElement("span");
            more.className = "voter-menu-btn";
            more.innerHTML = ICONS.more;
            more.addEventListener("click", e => {
                e.stopPropagation();
                toggleVoterMenu(more);
            });
            cell.appendChild(more);
        }

        cell.addEventListener("mouseenter", () => {
            cell.closest("tr")?.classList.add("voter-cell-hover");
        });
        cell.addEventListener("mouseleave", () => {
            cell.closest("tr")?.classList.remove("voter-cell-hover");
        });

        // Clicking anywhere in the name cell opens the voter menu, anchored to the name
        cell.addEventListener("click", () => {
            toggleVoterMenu(cell.querySelector(".voter-name") || cell);
        });
    });
}

// Show / hide one voter's movement labels (all their rows), only while Changes is Off.
// Ranking rows (Recency etc.) toggle just that row.
function isRowMovementShown(row) { return row.classList.contains("row-delta"); }
function toggleRowMovement(row) {
    if (deltaMode !== "off") return;
    if (row.classList.contains("row-weighted-ranking")) {
        row.classList.toggle("row-delta");
        return;
    }
    const allUserRows = getRowsByUsername(getVoterName(row));
    if (isRowMovementShown(row)) {
        allUserRows.forEach(r => {
            r.classList.remove("row-delta");
            r.querySelectorAll(".delta-label, .avg-label").forEach(el => el.remove());
        });
    } else {
        const deltaData = buildDeltaData();
        const sortedTabs = getSortedTabs();
        allUserRows.forEach(r => {
            r.classList.remove("row-cons");
            r.classList.add("row-delta");
            const weekId = r.closest(".week-block")?.id;
            if (weekId) applyDeltaToRow(r, weekId, deltaData, sortedTabs);
        });
    }
}

// Show / hide one voter's vs Consensus labels (all their rows), only while Changes is Off.
// One label line per row: opening consensus closes that voter's movement, and vice versa.
function isRowConsensusShown(row) { return row.classList.contains("row-cons"); }
function toggleRowConsensus(row) {
    if (deltaMode !== "off") return;
    const allUserRows = getRowsByUsername(getVoterName(row));
    if (isRowConsensusShown(row)) {
        allUserRows.forEach(r => {
            r.classList.remove("row-cons");
            r.querySelectorAll(".delta-label, .avg-label").forEach(el => el.remove());
        });
    } else {
        const deltaData = buildDeltaData();
        const sortedTabs = getSortedTabs();
        allUserRows.forEach(r => {
            r.classList.remove("row-delta");
            r.classList.add("row-cons");
            const weekId = r.closest(".week-block")?.id;
            if (weekId) applyDeltaToRow(r, weekId, deltaData, sortedTabs);
        });
    }
}

// Similar sort is offered for real ballots only (not Overall / ranking / aggregate rows)
function voterMenuCanSimilar(row) {
    return !!row && !row.matches(".overall-row, .row-weighted-ranking") &&
        !["Official Overall", "AP Overall", "Recency"].includes(getVoterName(row));
}

// Share image: real ballots (Official / Provisional) of Userpoll seasons ≥ SHARE_FIRST_YEAR, outside AP mode.
function voterMenuCanShare(row) {
    if (ON_AP_PAGE || _apCurrentYear !== null || !voterMenuCanSimilar(row) || !row.classList.contains("voter-row")) return false;
    const sec = row.closest(".ballot-section");
    if (!sec || sec.id.endsWith("-aggregate")) return false;
    return Number(row.closest(".week-block")?.id.split("-")[1]) >= SHARE_FIRST_YEAR;
}

// Sort everyone by closeness to this row's ballot; again on the same voter undoes it
function toggleSimilarTo(row) {
    const username = getVoterName(row);
    if (!username) return;
    if (currentSort === "similar" && similarTo === username) {
        applyTableSort(sortBeforeSimilar);
        return;
    }
    if (currentSort !== "similar") sortBeforeSimilar = currentSort;
    const tbody = row.closest("tbody");
    if (!pinnedUsers.has(username) && tbody) pinRow(row, tbody);
    similarTo = username;
    applyTableSort("similar");
}

// ── Voter menu (⋯ beside a voter's name) ─────────────────────────────────────
// One #voter-menu popover (markup in build_full_html()), anchored under the clicked name or ⋯ and
// styled like the Menu popovers. Items are rebuilt on every open from VOTER_MENU_ITEMS;
// each closes the menu and runs. ↑/↓ move focus, Esc / outside click / scroll close it.
const TOUCH_UI = window.matchMedia?.("(hover: none)").matches;
let _voterMenuAnchor = null;
const VOTER_MENU_ITEMS = [
    {   // Touch screens can't reach the hover-only 📌, so Pin is offered here too
        id: "pin", show: row => TOUCH_UI && !!row.closest("tbody") && !row.classList.contains("row-pinned-agg"),
        label: row => pinnedUsers.has(getVoterName(row)) ? "Unpin" : "Pin",
        run: row => pinRow(row, row.closest("tbody")),
    },
    {   // Movement labels are already on every row while Changes is on
        id: "movement", show: () => deltaMode === "off",
        label: row => isRowMovementShown(row) ? "Hide movement" : "Show movement",
        active: isRowMovementShown,
        run: toggleRowMovement,
    },
    {   // Same, for the vs Consensus labels; only real ballots have them (not Overall / Data Ballots / ranking rows)
        id: "consensus", show: row => deltaMode === "off" && row.classList.contains("voter-row")
            && !row.classList.contains("row-weighted-ranking") && !row.closest(".ballot-section")?.id?.endsWith("-aggregate"),
        label: row => isRowConsensusShown(row) ? "Hide consensus" : "Show consensus",
        active: isRowConsensusShown,
        run: toggleRowConsensus,
    },
    {
        id: "profile", show: voterMenuCanProfile, label: () => "Ballot",
        run: row => showVoterProfile(getVoterName(row)),
    },
    {
        id: "similar", show: voterMenuCanSimilar,
        label: row => currentSort === "similar" && similarTo === getVoterName(row)
            ? "Stop sorting by similarity" : "Sort by similarity",
        active: row => currentSort === "similar" && similarTo === getVoterName(row),
        run: toggleSimilarTo,
    },
    {
        id: "share", show: voterMenuCanShare, label: () => "Share ballot",
        run: row => showShareImage({ weekId: row.closest(".week-block")?.id, voter: getVoterName(row) }),
    },
    {
        id: "ballot", show: row => !!row.querySelector(".voter-cell")?.dataset.ballotUrl,
        label: () => "Open ballot ↗",
        run: row => window.open(row.querySelector(".voter-cell").dataset.ballotUrl, "_blank", "noopener,noreferrer"),
    },
];

function closeVoterMenu() {
    const menu = document.getElementById("voter-menu");
    if (!menu?.classList.contains("open")) return;
    menu.classList.remove("open");
    _voterMenuAnchor?.closest("tr")?.classList.remove("voter-menu-open");
    _voterMenuAnchor = null;
}

function toggleVoterMenu(anchor) {
    const menu = document.getElementById("voter-menu");
    if (!menu) return;
    if (_voterMenuAnchor === anchor) { closeVoterMenu(); return; }
    closeVoterMenu();
    closeMenuPopover();
    const row = anchor.closest("tr");
    const username = getVoterName(row);
    if (!row || !username) return;
    menu.querySelector("#voter-menu-title").textContent = username;
    const list = menu.querySelector(".settings-list");
    list.textContent = "";
    VOTER_MENU_ITEMS.filter(it => it.show(row)).forEach(it => {
        const li = document.createElement("li");
        const b = document.createElement("button");
        b.type = "button";
        b.className = "settings-item";
        b.dataset.voterAction = it.id;
        b.textContent = it.label(row);
        if (it.active?.(row)) b.classList.add("active");
        b.addEventListener("click", () => { closeVoterMenu(); it.run(row); });
        li.appendChild(b);
        list.appendChild(li);
    });
    _voterMenuAnchor = anchor;
    row.classList.add("voter-menu-open");   // keeps the ⋯ visible while the menu is open
    menu.classList.add("open");
    // Under the name / ⋯, left-aligned with it; flipped above / pulled left to stay on screen
    const a = anchor.getBoundingClientRect();
    const m = menu.getBoundingClientRect();
    let left = Math.min(a.left - 8, window.innerWidth - m.width - 8);
    let top = a.bottom + 4;
    if (top + m.height > window.innerHeight - 8) top = Math.max(8, a.top - m.height - 4);
    menu.style.left = `${Math.max(8, left)}px`;
    menu.style.top = `${top}px`;
    // Focus the box, not an item: a focused item shows the hover gray until ↑/↓ is used
    menu.focus({ preventScroll: true });
}

document.addEventListener("mousedown", e => {
    if (!_voterMenuAnchor) return;
    if (e.target.closest("#voter-menu") || _voterMenuAnchor.contains(e.target)) return;
    closeVoterMenu();
}, true);
document.addEventListener("touchstart", e => {
    if (_voterMenuAnchor && !e.target.closest("#voter-menu") && !_voterMenuAnchor.contains(e.target)) closeVoterMenu();
}, { capture: true, passive: true });
window.addEventListener("scroll", closeVoterMenu, true);
window.addEventListener("resize", closeVoterMenu);
document.getElementById("voter-menu")?.addEventListener("keydown", e => {
    if (e.key === "Escape") { e.stopPropagation(); closeVoterMenu(); return; }
    if (e.shiftKey || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    const items = [...e.currentTarget.querySelectorAll(".settings-item")];
    if (!items.length) return;
    e.preventDefault();
    const i = items.indexOf(document.activeElement);
    // Nothing focused yet (just opened): ↓ goes to the first item, ↑ to the last
    const next = i < 0 ? (e.key === "ArrowDown" ? 0 : items.length - 1)
        : (i + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
    items[next].focus();
});

// ── Menu popovers (Table › Sort / Filter / Rankings / Values) ───────
// Built like the voter menu: no backdrop, so the table stays visible while toggles act in
// place. openMenuPopover() places one under the Menu item that was clicked
// (_popoverAnchorRect, recorded by the picker's mousedown handler before the menu closes),
// else under the visible Menu toggle; flipped above / pulled left to stay on screen.
// ↑/↓ move focus; Esc, an outside click, resize, or a page scroll close it. Scrolls within
// SCROLL_GRACE_MS of a click inside it are ignored: adding a Rankings row can make the
// browser's scroll anchoring scroll the page.
let _openPopover = null;
let _popoverAnchorRect = null;
let _popoverSide = null;    // "right": a flyout beside its Menu item (openAppMenuFlyout())
let _flyoutParent = null;   // that Menu item, focused again by ← / Esc
let _popoverClickAt = 0;
const SCROLL_GRACE_MS = 400;

function closeMenuPopover(refocusParent = false) {
    if (!_openPopover) return;
    // A flyout that held focus (a pick from it) hands focus back to its Menu item
    const hadFocus = _openPopover.contains(document.activeElement);
    _openPopover.classList.remove("open");
    _openPopover = null;
    const parent = _flyoutParent;
    _flyoutParent = null;
    if ((refocusParent || hadFocus) && parent?.offsetParent) parent.focus({ preventScroll: true });
    syncAppMenu();
}

function openMenuPopover(menu) {
    if (!menu) return;
    closeMenuPopover();
    closeVoterMenu();
    let a = _popoverAnchorRect;
    const side = _popoverSide;
    _popoverAnchorRect = null;
    _popoverSide = null;
    if (!a || !a.width) {
        const toggle = [...document.querySelectorAll(".voters-toggle")].find(t => t.offsetParent);
        a = toggle?.getBoundingClientRect() || { left: 16, top: 16, bottom: 16 };
    }
    menu.classList.add("open");
    _openPopover = menu;
    const m = menu.getBoundingClientRect();
    if (side === "right") {
        // Flyout beside its Menu item: just past the Menu's right edge, flipped to the
        // left of the Menu when there's no room; top row lines up with the item.
        const box = appMenu()?.getBoundingClientRect() || a;
        let left = box.right + 4;
        if (left + m.width > window.innerWidth - 8) left = box.left - m.width - 4;
        const top = Math.min(a.top - 7, window.innerHeight - m.height - 8);
        menu.style.left = `${Math.max(8, left)}px`;
        menu.style.top = `${Math.max(8, top)}px`;
    } else {
        _flyoutParent = null;
        const left = Math.min(a.left - 8, window.innerWidth - m.width - 8);
        let top = a.bottom + 4;
        if (top + m.height > window.innerHeight - 8) top = Math.max(8, a.top - m.height - 4);
        menu.style.left = `${Math.max(8, left)}px`;
        menu.style.top = `${top}px`;
    }
    // Focus the box, not an item: a focused item shows the hover gray until ↑/↓ is used
    menu.focus({ preventScroll: true });
}

// The Menu's own items are skipped: clicking Sort / Rankings / Values opens (or closes) one.
const _outsidePopover = t => _openPopover && !_openPopover.contains(t) && !t.closest?.("#app-menu");
document.addEventListener("mousedown", e => { if (_outsidePopover(e.target)) closeMenuPopover(); }, true);
document.addEventListener("touchstart", e => { if (_outsidePopover(e.target)) closeMenuPopover(); }, { capture: true, passive: true });
window.addEventListener("scroll", e => {
    if (!_openPopover || _openPopover.contains(e.target)) return;
    if (Date.now() - _popoverClickAt < SCROLL_GRACE_MS) return;
    closeMenuPopover();
}, true);
window.addEventListener("resize", () => closeMenuPopover());
document.querySelectorAll(".menu-popover").forEach(menu => {
    menu.addEventListener("click", () => { _popoverClickAt = Date.now(); });
    menu.addEventListener("change", () => { _popoverClickAt = Date.now(); });
    menu.addEventListener("keydown", e => {
        if (e.key === "Escape" || (e.key === "ArrowLeft" && _flyoutParent && e.target.tagName !== "SELECT")) {
            e.stopPropagation();
            e.preventDefault();
            closeMenuPopover(true);
            return;
        }
        if (e.shiftKey || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
        if (e.target.tagName === "SELECT") return;  // ↑/↓ change Compare With
        const items = [...menu.querySelectorAll(".settings-item:not(:disabled)")].filter(el => el.offsetParent);
        if (!items.length) return;
        e.preventDefault();
        const i = items.indexOf(document.activeElement);
        const next = i < 0 ? (e.key === "ArrowDown" ? 0 : items.length - 1)
            : (i + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
        items[next].focus();
    });
});

// Compute the Recency top-25 teams for a given week.
// Accepts pre-built deltaData and the year's tabs (sorted oldest-last, i.e. getSortedTabs() order).
// Returns { ranked, teamAvgRankSum, totalVoters } or null if no data.
function compute5WeekWeighted(weekId, deltaData, yearTabs) {
    const currIdx = yearTabs.findIndex(t => t.dataset.week === weekId);
    if (currIdx === -1) return null;
    const last5WeekIds = [];
    for (let i = currIdx; i < yearTabs.length && last5WeekIds.length < 5; i++) {
        last5WeekIds.push(yearTabs[i].dataset.week);
    }
    if (last5WeekIds.length === 0) return null;
    const currentVoters = Object.keys(deltaData[weekId] || {}).filter(u => u !== "Official Overall");
    if (currentVoters.length === 0) return null;
    const allTeamsSeen = new Set();
    last5WeekIds.forEach(wid => {
        Object.entries(deltaData[wid] || {}).forEach(([u, ballot]) => {
            if (u !== "Official Overall" && ballot?.length) ballot.forEach(t => allTeamsSeen.add(t));
        });
    });
    const teamAvgRankSum = {};
    currentVoters.forEach(username => {
        const voterLast5 = last5WeekIds.map(wid => deltaData[wid]?.[username] || null);
        allTeamsSeen.forEach(team => {
            let weightedSum = 0, totalWeight = 0;
            voterLast5.forEach((ballot, wi) => {
                if (!ballot) return;
                const weight = last5WeekIds.length - wi;
                const pos = ballot.indexOf(team);
                weightedSum += (pos === -1 ? 26 : pos + 1) * weight;
                totalWeight += weight;
            });
            if (totalWeight > 0) teamAvgRankSum[team] = (teamAvgRankSum[team] || 0) + weightedSum / totalWeight;
        });
    });
    const ranked = Object.entries(teamAvgRankSum).sort((a, b) => a[1] - b[1]).slice(0, 25).map(([team]) => team);
    return ranked.length > 0 ? { ranked, teamAvgRankSum, totalVoters: currentVoters.length } : null;
}

// Build a map of { weekId -> teams[] | null } for the given username across all loaded weeks.
// Works for regular voters, "Official Overall" (aggregate row), and "Recency" (computed).
// Pass `tabs` to override which tabs (and their blocks) are scanned — used for AP mode.
function buildSeasonDataForUser(username, tabs) {
    const result = {};
    const allTabsSorted = tabs || getSortedTabs();
    if (username === "Recency") {
        const deltaData = buildDeltaData(true);
        const yearGroups = {};
        allTabsSorted.forEach(tab => {
            if (!yearGroups[tab.dataset.year]) yearGroups[tab.dataset.year] = [];
            yearGroups[tab.dataset.year].push(tab);
        });
        allTabsSorted.forEach(tab => {
            const w = compute5WeekWeighted(tab.dataset.week, deltaData, yearGroups[tab.dataset.year]);
            result[tab.dataset.week] = w ? w.ranked : null;
        });
        return result;
    }
    // For all named rows (regular voters and "Official Overall"):
    allTabsSorted.forEach(tab => {
        const weekId = tab.dataset.week;
        const block = document.getElementById(weekId);
        result[weekId] = null;
        if (!block) return;
        outer: for (const section of block.querySelectorAll(".ballot-section")) {
            for (const row of section.querySelectorAll(".voter-row")) {
                if (getVoterName(row) !== username) continue;
                result[weekId] = Array.from(row.querySelectorAll(".team-logo")).map(img => img.dataset.team);
                break outer;
            }
        }
    });
    return result;
}

function renderVoterHistoryTable(mergedData, yearTabs, container) {
    container.innerHTML = "";
    container.style.cssText = "";

    const thead = document.createElement("thead");
    const headerRow = document.createElement("tr");
    const weekTh = document.createElement("th");
    weekTh.className = "week-label";
    weekTh.textContent = "Week";
    weekTh.style.cssText = "white-space:nowrap; padding-right:16px; width:1px; min-width:0;";
    headerRow.appendChild(weekTh);
    for (let i = 1; i <= 25; i++) {
        const th = document.createElement("th");
        th.textContent = i;
        headerRow.appendChild(th);
    }
    thead.appendChild(headerRow);
    container.appendChild(thead);

    const tbody = document.createElement("tbody");
    yearTabs.forEach(tab => {
        const weekId = tab.dataset.week;
        const teams = mergedData[weekId];
        if (!teams || teams.length === 0) return;
        const tr = document.createElement("tr");

        const weekTd = document.createElement("td");
        weekTd.className = "week-label";
        weekTd.textContent = weekTextLabel(tab) || ("Week " + displayWeekNum(tab));
        weekTd.style.cssText = "white-space:nowrap; padding-right:16px; width:1px; min-width:0;";
        tr.appendChild(weekTd);

        teams.slice(0, 25).forEach(team => {
            const td = document.createElement("td");
            const img = document.createElement("img");
            img.className = "logo team-logo";
            setLogoSrc(img, team);
            img.alt = team;
            img.dataset.team = team;
            td.appendChild(img);
            tr.appendChild(td);
        });
        tbody.appendChild(tr);
    });
    container.appendChild(tbody);
}


function showVoterHistory(username) {
    const isAp = _apCurrentYear !== null;
    const allTabsSorted = isAp ? getSortedApTabs() : getSortedTabs();

    // Build ballot data for all weeks
    const mergedData = buildSeasonDataForUser(username, allTabsSorted);

    // Use the active week's year
    const activeTab = document.querySelector(".week-tab.active");
    const currentYear = isAp ? _apCurrentYear : (activeTab?.dataset.year || allTabsSorted[0]?.dataset.year);
    const yearTabs = allTabsSorted
        .filter(t => t.dataset.year === currentYear)
        .reverse();

    const modal = document.getElementById("voter-history-modal");
    const title = document.getElementById("voter-history-title");
    const table = document.getElementById("voter-history-table");
    table.classList.remove("week-stats-table");

    title.textContent = username + " \u2013 " + currentYear + " Ballots";

    renderVoterHistoryTable(mergedData, yearTabs, table);
    modal.dataset.chartType = "history";
    modal.classList.add("open");
    bindTeamLogos();
}

// Menu › Year: the season's per-team table (buildYearTeamTableHtml()) in #year-team-stats, shown
// only while chartType is "year". Since 2026-12-03 the page is the table alone: the Official / AP
// Overall grid that used to sit above it isn't drawn (renderVoterHistoryTable() /
// buildSeasonDataForUser(), still used by voter History, can draw it again).
// Year navigation (Shift+↑/↓) re-renders it.
function showYearPage() {
    const activeTab = document.querySelector(".week-tab.active");
    const isApMode = _apCurrentYear !== null;
    const year = isApMode ? _apCurrentYear : activeTab?.dataset.year;
    const yearTabs = (isApMode ? getSortedApTabs() : getSortedTabs()).filter(t => t.dataset.year === year).reverse();
    const modal = document.getElementById("voter-history-modal");
    const grid = document.getElementById("voter-history-table");
    grid.classList.remove("week-stats-table");
    grid.innerHTML = "";
    grid.style.cssText = "";
    document.getElementById("voter-history-title").textContent = `${year}${isApMode ? " AP" : ""} Year`;
    const statsTable = document.getElementById("year-team-stats");
    const expandable = parseInt(year) >= FIRST_SHOWN_YEAR;
    const s = yearTabs.length ? seasonBallotStats(yearTabs) : null;
    statsTable.innerHTML = s ? buildYearTeamTableHtml(s, { expandable }) : "";
    statsTable._yearStats = expandable ? s : null;
    setYearMoreOpen(statsTable, _yearMoreOpen);
    if (expandable) statsTable.querySelectorAll("tr.ys-row").forEach(tr => {
        if (_yearExpanded.has(tr.dataset.team)) toggleYearTeamDetail(tr, true);
    });
    initRecordsLogos(statsTable);
    fillYearRecords(statsTable, parseInt(year));
    modal.dataset.chartType = "year";
    modal.classList.add("open");
}

document.getElementById("voter-history-modal").addEventListener("click", e => {
    if (e.target === e.currentTarget) e.currentTarget.classList.remove("open");
});

// ── Voter profile (voter menu › Profile) ─────────────────────────
// One official voter's season: their ballots week by week (the Menu › Year grid), then the active
// week's ballot team by team next to the consensus / BPI / SOR. (The six measure strips, compass
// and distance-by-week chart are no longer shown here; the helpers stay for the Voters tab.) The field-wide view (every profiled
// voter at once) is the Year window's Voters tab (showVotersPage()). Numbers come from profiles-YEAR.json (profiles.py, written by every
// --rebuild; PROFILE_FILES lists the seasons); the team-by-team part reads the active week's
// ballots from the DOM and its BPI/SOR snapshot via bpiSnapshotForTab(). Opens in
// #voter-history-modal (chartType "profile"); week/year navigation re-renders it.
// Userpoll only (not AP mode or ap-ballots.html), seasons >= PROFILE_FIRST_YEAR.
const PROFILE_FIRST_YEAR = 2025;
const PF_OUTLIER_MAX_LEVEL = 3;      // outlier zoom levels 0..3, see _pfOutlierSd()
const _profileFiles = {};            // season → Promise<profiles payload>
// compare = a voter clicked on the strips / compass, tagged beside the profile voter (cleared on voter change)
const PF_LENS_IDS = ["field", "bvs"];
const _profile = { name: null, compare: null, token: 0, ctx: null, open: null,
    lens: PF_LENS_IDS.includes(localStorage.getItem("pfLens")) ? localStorage.getItem("pfLens") : "field",
    outlierLevel: Math.max(0, Math.min(PF_OUTLIER_MAX_LEVEL, parseInt(localStorage.getItem("pfHideOutliers") ?? "1", 10) || 0)) };

const _pfEsc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// Fixed decimals without a "−0.00": values that round to zero print unsigned
const _pfFixed = (v, d) => (Math.abs(v) < 0.5 * 10 ** -d ? 0 : v).toFixed(d).replace("-", "−");
const _pfSigned = (v, d) => (Math.abs(v) < 0.5 * 10 ** -d ? "" : v > 0 ? "+" : "−") + Math.abs(Math.abs(v) < 0.5 * 10 ** -d ? 0 : v).toFixed(d);

const PROFILE_METRICS = [
    { k: "lean", label: "Résumé vs predictive", short: "Lean", col: "Lean", lo: "Closer to BPI", hi: "Closer to SOR",
      desc: "BPI (−1) ↔ SOR (+1)",
      fmt: v => _pfSigned(v, 2) },
    { k: "dist", label: "Distance from consensus", short: "Cons. dist", col: "Dist", lo: "With the crowd", hi: "Contrarian",
      desc: "Avg spots from consensus",
      fmt: v => _pfFixed(v, 1), unit: "spots" },
    { k: "lead", label: "Ahead of the poll", short: "Ahead", col: "Ahead", lo: "Follows", hi: "Leads",
      desc: "Predicts next week's poll",
      fmt: v => _pfFixed(v, 2), unit: "correlation", zero: "0 = no signal" },
    { k: "loss", label: "Loss penalty", short: "Loss pen.", col: "Penalty", lo: "Patient", hi: "Punishing",
      desc: "Extra spots dropped after a loss",
      fmt: v => _pfFixed(v, 1), unit: "spots" },
    { k: "vol", label: "Weekly movement", short: "Movement", col: "Move", lo: "Steady", hi: "Restless",
      desc: "Avg weekly spots moved per slot",
      fmt: v => _pfFixed(v, 1), unit: "spots per slot" },
    { k: "mid", label: "Mid-major lean", short: "Mid-major", col: "Mids", lo: "Fewer", hi: "More",
      desc: "Mid-majors vs consensus top 25",
      fmt: v => _pfSigned(v, 1), unit: "teams" },
    // Own flair team's spots above the poll + conference-mates' (per team), profiles.py
    { k: "homer", label: "Homer", short: "Homer", col: "Homer", lo: "Tough on home", hi: "Homer",
      desc: "Spots above the poll for own team + conference",
      fmt: v => _pfSigned(v, 1), unit: "spots", zero: "The poll" },
];

function fetchProfiles(season) {
    if (typeof PROFILE_FILES === "undefined" || !PROFILE_FILES.includes(Number(season))) return Promise.resolve(null);
    if (!_profileFiles[season]) {
        _profileFiles[season] = fetch(`profiles-${season}.json`)
            .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
            .catch(e => { delete _profileFiles[season]; throw e; });
    }
    return _profileFiles[season];
}

function profileSeasonAvailable(year) {
    return !ON_AP_PAGE && _apCurrentYear === null && Number(year) >= PROFILE_FIRST_YEAR
        && typeof PROFILE_FILES !== "undefined" && PROFILE_FILES.includes(Number(year));
}

// Voter menu: real ballots only (not Overall / Data Ballots / ranking rows)
function voterMenuCanProfile(row) {
    if (!voterMenuCanSimilar(row) || !row.classList.contains("voter-row")
        || row.classList.contains("row-weighted-ranking")
        || row.closest(".ballot-section")?.id?.endsWith("-aggregate")) return false;
    return profileSeasonAvailable(document.querySelector(".week-tab.active")?.dataset.year);
}

// name = voter to show; omitted = re-render the current one (week/year navigation, resize)
async function showVoterProfile(name) {
    const activeTab = document.querySelector(".week-tab.active");
    if (!activeTab || !profileSeasonAvailable(activeTab.dataset.year)) return;
    if (name) { if (name !== _profile.name) _profile.open = null; _profile.name = name; _profile.compare = null; }
    if (!_profile.name) return;
    const year = activeTab.dataset.year;
    const token = ++_profile.token;
    const modal = document.getElementById("voter-history-modal");
    const title = document.getElementById("voter-history-title");
    const table = document.getElementById("voter-history-table");
    const wasOpen = modal.classList.contains("open") && modal.dataset.chartType === "profile";
    table.classList.remove("week-stats-table");
    table.style.cssText = "display:block; white-space:normal; width:100%;";
    modal.dataset.chartType = "profile";
    title.innerHTML = `${modalWeekArrowsHtml()}${year} #${String(displayWeekNum(activeTab)).padStart(2, "0")} Ballot — ${_pfEsc(_profile.name)}`;
    if (!wasOpen || !table.querySelector(".pf-view")) table.innerHTML = `<div class="pf-view"><div class="pf-empty">Loading…</div></div>`;
    modal.classList.add("open");

    let data, snaps;
    try { data = await fetchProfiles(year); }
    catch (e) {
        if (token === _profile.token) table.innerHTML = `<div class="pf-view"><div class="pf-empty">Couldn't load the ${year} profiles (${_pfEsc(e.message)}).</div></div>`;
        return;
    }
    try { snaps = await fetchBpiHistory(year); } catch { snaps = []; }
    if (token !== _profile.token || modal.dataset.chartType !== "profile" || !modal.classList.contains("open")) return;
    if (!data) { table.innerHTML = `<div class="pf-view"><div class="pf-empty">No profiles for ${year}.</div></div>`; return; }
    renderVoterProfile(table, data, snaps, activeTab);
}

function _pfPct(values, v) {
    const below = values.filter(x => x < v).length;
    return Math.round(100 * below / Math.max(1, values.length - 1));
}
const _pfOrdinal = n => n + (n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th");
const _pfScale = (d0, d1, r0, r1) => v => r0 + (v - d0) / ((d1 - d0) || 1) * (r1 - r0);
const _pfMedian = xs => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
// Deterministic vertical jitter for strip dots
const _pfJitter = s => { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return ((h >>> 0) % 1000) / 1000 - 0.5; };
// Outlier zoom (_profile.outlierLevel, localStorage pfHideOutliers; Voters page Zoom − / +):
// 0 = keep everything; 1 (default) = the same test as outlierKind(), a value OUTLIER_SD_THRESHOLD (2.5) population
// SDs or more from the field mean is an outlier; 2 = 1.5 SDs; 3 = 1 SD.
// (2 SD often hid no one beyond 2.5 SD; 1.5 trims a few more voters per axis, 2025–2027;
// 1 SD hides up to a third of an axis, by the user's choice over 1.25.)
const PF_OUTLIER_SDS = [Infinity, OUTLIER_SD_THRESHOLD, 1.5, 1];
const _pfOutlierSd = level => PF_OUTLIER_SDS[level];
function _pfFence(xs) {
    if (!_profile.outlierLevel || xs.length < 8) return () => true;
    const avg = xs.reduce((a, b) => a + b, 0) / xs.length;
    const sd = Math.sqrt(xs.reduce((a, x) => a + (x - avg) ** 2, 0) / xs.length);
    const lim = _pfOutlierSd(_profile.outlierLevel);
    return v => !(sd > 0) || Math.abs(v - avg) / sd < lim;
}
function _pfTicks(a, b, n) {
    const step0 = (b - a) / n || 1, mag = 10 ** Math.floor(Math.log10(step0));
    const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => s >= step0);
    const out = [];
    for (let t = Math.ceil(a / step) * step; t <= b + 1e-9; t += step) out.push(+t.toFixed(6));
    return out;
}
function _pfWeekLabel(year, week) {
    const tab = getSortedTabs().find(t => t.dataset.week === `week-${year}-${week}`);
    return tab ? String(displayWeekNum(tab)) : String(week);
}

// Distance from consensus follows the Weighted consensus setting, like the Consensus sort:
// swap in the weighted numbers (distW, fieldDistW, weekly[3]) when it's on.
function _pfDistView(data) {
    if (!_weightedConsensus || !data.fieldDistW || data._weighted) return data;
    return { ...data, _weighted: true, fieldDist: data.fieldDistW,
        voters: data.voters.map(v => ({ ...v, dist: v.distW, weekly: v.weekly.map(r => [r[0], r[3], r[2]]) })) };
}
const _pfDistFmt = v => Number.isInteger(v) ? String(v) : v.toFixed(1);

function renderVoterProfile(table, data, snaps, activeTab) {
    // One poll at a time (2026-12-03, from the "Userpoll Voter Profile — idea mockups" canvas,
    // boards 1–3): a changes bar, then the ballot against one lens with
    // team rows that open to what moved and the team's results. The season grid is History's.
    const view = document.createElement("div");
    view.className = "pf-view pf-week";
    table.innerHTML = "";
    table.appendChild(view);
    const ctx = _pfSeasonCtx(activeTab.dataset.year);
    const pi = ctx.polls.findIndex(p => p.weekId === activeTab.dataset.week);
    if (pi === -1) { view.innerHTML = `<div class="pf-empty">This poll's ballots aren't loaded.</div>`; return; }
    const W = _pfWeekModel(ctx, pi, snaps);
    view.innerHTML = _pfWeekHtml(W, ctx);
    view.addEventListener("click", e => _pfWeekClick(e, view, W));
    _pfFillGames(view, W);
    initRecordsLogos(view);
}

// The ballot list's two views, in ballot order: Field (where the field and the poll had each team)
// and BPI v SOR (the snapshot matched to this poll)
const PF_LENSES = [
    { id: "field", label: "Field" },
    { id: "bvs", label: "BPI v SOR" },
];
const PF_NR = 26;          // unranked counts as #26 in gaps
const PF_BVS_MAX = 35;     // BPI v SOR axis: #1–#35, then NR (ranks past 35 sit at NR)

// The season's polls from the DOM (official ballots, published order), cached per year / poll set
function _pfSeasonCtx(year) {
    const tabs = getSortedTabs().filter(t => t.dataset.year === String(year)).reverse();
    const key = `${year}|${tabs.map(t => t.dataset.week).join(",")}`;
    if (_profile.ctx?.key === key) return _profile.ctx;
    const polls = seasonBallotStats(tabs).weekBallots.map(w => {
        const official = {};
        w.ballots.forEach(b => { if (b.teams.length) official[b.voter] = b.teams.slice(0, 25).filter(Boolean); });
        let order = (w.consensusOrder || []).slice(0, 25);
        if (!order.length) {
            const pts = weekBallotPoints(official);
            order = Object.keys(pts).sort((a, b) => pts[b] - pts[a]).slice(0, 25);
        }
        return { tab: w.tab, weekId: w.tab.dataset.week, official, order,
            poll: Object.fromEntries(order.map((t, i) => [t, i + 1])), n: Object.keys(official).length };
    });
    return (_profile.ctx = { key, year: Number(year), polls, tabsDesc: tabs.slice().reverse() });
}
// The voter's career ballot number at poll pi: career ballots (TENURE_COUNTS, the Tenure leaderboard's
// count) minus their ballots in later seasons (TENURE_BY_YEAR) and in this season's later polls
function _pfBallotNumber(ctx, pi, name) {
    const total = TENURE_COUNTS[name];
    if (total == null) return null;
    let later = Object.entries(TENURE_BY_YEAR[name] || {}).reduce((s, [y, n]) => s + (Number(y) > ctx.year ? n : 0), 0);
    for (let j = pi + 1; j < ctx.polls.length; j++) if (_pfBallotIn(ctx.polls[j], name)) later++;
    return total - later;
}
// The voter's ballot in a poll: official, else provisional (sections[1])
function _pfBallotIn(p, name) {
    const lower = name.toLowerCase();
    const k = Object.keys(p.official).find(v => v.toLowerCase() === lower);
    if (k) return { teams: p.official[k], key: k };
    const sec = document.getElementById(p.weekId)?.querySelectorAll(".ballot-section")[1];
    const row = sec && Array.from(sec.querySelectorAll(".voter-row")).find(r => getVoterName(r)?.toLowerCase() === lower);
    return row ? { teams: Array.from(row.querySelectorAll(".team-logo")).map(i => i.dataset.team).slice(0, 25).filter(Boolean), key: null } : null;
}

function _pfWeekModel(ctx, pi, snaps) {
    const p = ctx.polls[pi], name = _profile.name;
    const mine = _pfBallotIn(p, name);
    let prev = null, prevPoll = pi > 0 ? ctx.polls[pi - 1] : null;
    for (let j = pi - 1; j >= 0 && !prev; j--) {
        const b = _pfBallotIn(ctx.polls[j], name);
        if (b) prev = { teams: b.teams, poll: ctx.polls[j] };
    }
    let snap = null;
    try { snap = bpiSnapshotForTab(snaps || [], ctx.tabsDesc, ctx.tabsDesc.indexOf(p.tab)); } catch { snap = null; }
    if (!snap?.sor?.length) snap = null;
    const bpi = snap ? Object.fromEntries(snap.teams.map(t => [t[0], t[1]])) : null;
    const sor = snap ? Object.fromEntries(snap.sor.map(t => [t[0], t[1]])) : null;
    const W = { p, pi, name, mine, prev, prevPoll, bpi, sor, year: ctx.year };
    if (!mine) return W;
    const me = Object.fromEntries(mine.teams.map((t, i) => [t, i + 1]));
    const last = prev ? Object.fromEntries(prev.teams.map((t, i) => [t, i + 1])) : null;
    // Field: ballots per team, best / worst rank and the middle 50% / 80% of ballots (P25–P75 /
    // P10–P90, unranked = NR, as on the Year page's team detail)
    const ballots = Object.values(p.official), cnt = {}, best = {}, worst = {}, mid = {};
    const teams = new Set([...mine.teams, ...p.order]);
    teams.forEach(t => {
        const rs = ballots.map(bb => bb.indexOf(t) + 1 || PF_NR).sort((a, b) => a - b);
        cnt[t] = rs.filter(r => r < PF_NR).length; best[t] = rs[0] ?? PF_NR; worst[t] = rs[rs.length - 1] ?? PF_NR;
        mid[t] = { p10: _wsPercentile(rs, 0.1), p25: _wsPercentile(rs, 0.25), p75: _wsPercentile(rs, 0.75), p90: _wsPercentile(rs, 0.9) };
    });
    Object.assign(W, { me, last, cnt, best, worst, mid,
        moved: last ? mine.teams.filter(t => last[t] && last[t] !== me[t]).length : null,
        newIn: last ? mine.teams.filter(t => !last[t]) : null,
        out: last ? prev.teams.filter(t => !me[t]) : null });
    W.ballotNo = _pfBallotNumber(ctx, pi, name);
    return W;
}

function _pfWeekHtml(W, ctx) {
    const esc = _pfEsc, rk = v => v == null || v >= PF_NR ? "NR" : `#${v}`;
    if (!W.mine) return `<div class="pf-note">${esc(W.name)} has no ballot this poll.</div>`;
    // Ballot bar (like Week Stats' poll bar): the voter's career ballot number, then the In / Out
    // logos since their last ballot. In teams are on this ballot, so their logos open the team's row below.
    let html = `<div class="ws-pollbar pf-changes"><span><b>Ballot${W.ballotNo ? ` #${W.ballotNo}` : ""}</b></span><span class="ws-pb-fill"></span>`;
    if (W.moved != null) {
        const logos = (ts, open) => ts.map(t => open
            ? `<button type="button" class="ws-pb-team" data-pf-team="${esc(t)}" title="${esc(shortTeamName(t))}">${_vpLogo(t, "records-logo ws-pb-logo")}</button>`
            : `<span class="ws-pb-team" title="${esc(shortTeamName(t))}">${_vpLogo(t, "records-logo ws-pb-logo")}</span>`).join("");
        if (W.newIn.length) html += `<span class="ws-pb-io"><span class="ws-pb-tag ws-pos">In</span>${logos(W.newIn, true)}</span>`;
        if (W.out.length) html += `<span class="ws-pb-io"><span class="ws-pb-tag ws-neg">Out</span>${logos(W.out, false)}</span>`;
    }
    html += `</div>`;
    html += `<div class="pf-list-slot">${_pfListHtml(W)}</div>`;
    return html;
}

// The ballot in ballot order, as Field (each team's middle 80% (light) and 50% (dark) of the official
// ballots, the ballot's dot, the poll rank as a number; vs poll = poll rank − ballot rank, unranked = #26) or BPI v SOR
// (BPI and SOR numbers joined by a bar on a #1–#35 axis, the poll tick, the ballot's dot)
function _pfListHtml(W) {
    const esc = _pfEsc, rk = v => v == null || v >= PF_NR ? "NR" : `#${v}`;
    const bvs = _profile.lens === "bvs", noSnap = bvs && !W.bpi;
    const capB = v => Math.min(v ?? PF_BVS_MAX + 1, PF_BVS_MAX + 1);
    const X = r => ((Math.min(r ?? PF_NR, PF_NR) - 1) / (PF_NR - 1) * 100).toFixed(1);
    const XB = r => ((capB(r) - 1) / PF_BVS_MAX * 100).toFixed(1);
    // One header row: the open view's name and its legend on the left, the view switch on the right
    const legend = noSnap ? `<span class="pf-cap">No BPI/SOR snapshot for this poll.</span>` : `<span class="pf-legend">` + (bvs
        ? `<span><b class="pf-poll-key pf-num-bpi">#</b>BPI</span><span><b class="pf-poll-key pf-num-sor">#</b>SOR</span>`
        : `<span><i class="pf-fr-key pf-fr-b50"></i>Middle 50%</span><span><i class="pf-fr-key pf-fr-b80"></i>Middle 80%</span>`)
        + `<span><i class="pf-bs-key pf-bs-me"></i>This ballot</span>${bvs ? `<span><i class="pf-sw-poll"></i>Poll</span>` : `<span><b class="pf-poll-key">#</b>Poll rank</span>`}</span>`;
    let h = `<div class="pf-bd-head"><span class="pf-bd-title"><span class="pf-sub">${(PF_LENSES.find(l => l.id === _profile.lens) || PF_LENSES[0]).label}</span>${legend}</span>`
        + `<span class="pf-seg" role="group">${PF_LENSES.map(l => `<button type="button" data-pf-lens="${l.id}" aria-pressed="${_profile.lens === l.id}">${l.label}</button>`).join("")}</span></div>`;
    // No number columns beside the plot: Field draws the poll rank as a number on it, BPI v SOR the
    // BPI and SOR ranks (Field keeps its vs poll column)
    h += `<div class="pf-ls ${bvs ? "pf-ls-bvs" : "pf-ls-field"}"><div class="pf-lr pf-lr-head"><span>#</span><span>Team</span><span>#1 → ${bvs ? `${PF_BVS_MAX}+` : "NR"}</span>${bvs ? "" : "<span>vs poll</span>"}</div>`;
    W.mine.teams.forEach(t => {
        const me = W.me[t], poll = W.p.poll[t], open = _profile.open === t;
        let cmp, plot, end, tone = "";
        if (bvs) {
            const b = W.bpi?.[t], so = W.sor?.[t];
            cmp = null; end = null;
            // BPI and SOR as their numbers (ranks past PF_BVS_MAX at the right end); within a rank of
            // each other they stack, BPI above SOR
            const stack = Math.abs(capB(b) - capB(so)) <= 1, num = (v, cls, pos) =>
                `<b class="pf-bs-num ${cls}${stack ? ` pf-bs-${pos}` : ""}" style="left:${XB(v)}%">${v ?? "—"}</b>`;
            plot = noSnap ? "" : `<i class="pf-bs-span" style="left:${Math.min(XB(b), XB(so))}%;right:${(100 - Math.max(XB(b), XB(so))).toFixed(1)}%"></i>`
                + (poll ? `<i class="pf-fr-tick" style="left:${XB(poll)}%"></i>` : "")
                + `<i class="pf-fr-dot" style="left:${XB(me)}%"></i>` + num(b, "pf-num-bpi", "hi") + num(so, "pf-num-sor", "lo");
        } else {
            const g = (poll ?? PF_NR) - me;
            tone = g > 0 ? " vp-pos" : g < 0 ? " vp-neg" : "";
            cmp = null;
            end = g === 0 ? "0" : `${g > 0 ? "▲" : "▼"}${Math.abs(g)}`;
            const q = W.mid[t], band = (a, b, cls) => a > 25 ? "" : `<i class="pf-fr-band ${cls}" style="left:${X(Math.round(a))}%;right:${(100 - X(Math.round(b))).toFixed(1)}%"></i>`;
            plot = band(q.p10, q.p90, "pf-fr-b80") + band(q.p25, q.p75, "pf-fr-b50")
                + `<i class="pf-fr-dot" style="left:${X(me)}%"></i>` + (poll ? `<b class="pf-fr-poll" style="left:${X(poll)}%">${poll}</b>` : "");
        }
        h += `<button type="button" class="pf-lr${open ? " pf-lr-open" : ""}" data-pf-team="${esc(t)}" aria-expanded="${open}">`
            + `<span class="pf-lr-rk">${me}</span><span class="pf-lr-team">${_vpLogo(t)}<span>${esc(shortTeamName(t))}</span></span>`
            + (cmp == null ? "" : `<span class="pf-lr-cmp">${cmp}</span>`) + `<span class="pf-lr-plot">${plot}</span>`
            + (end == null ? "" : `<span class="pf-lr-gap${tone}">${end}</span>`) + `</button>`;
        if (open) h += _pfTeamDetailHtml(W, t);
    });
    return h + `</div>`;
}

// A team row opened: what moved on this ballot and in the poll, the other lenses' numbers, and
// the team's results since the last poll (pollResultsWindow(), filled by _pfFillGames())
function _pfTeamDetailHtml(W, t) {
    const rk = v => v == null || v >= PF_NR ? "NR" : `#${v}`;
    const me = W.me[t], was = W.last?.[t], pw = W.prevPoll?.poll[t], pn = W.p.poll[t];
    const mv = (a, b) => { const d = (a ?? PF_NR) - (b ?? PF_NR); return d ? ` <span class="${d > 0 ? "vp-pos" : "vp-neg"}">${d > 0 ? "▲" : "▼"}${Math.abs(d)}</span>` : ""; };
    const d = (was ?? PF_NR) - me, dp = (pw ?? PF_NR) - (pn ?? PF_NR);
    const read = !W.last ? "" : d === 0 ? "Held in place." : Math.sign(d) !== Math.sign(dp) && dp !== 0 ? "Against the way the poll moved."
        : Math.abs(d) >= Math.abs(dp) + 5 ? "A bigger move than the poll's." : "In step with the poll.";
    return `<div class="pf-lr-detail">`
        + `<div class="pf-lr-moves"><span>Voter: <b>${W.last ? `${rk(was)} → ` : ""}${rk(me)}</b>${W.last ? mv(was, me) : ""}</span>`
        + `<span>Poll <b>${W.prevPoll ? `${rk(pw)} → ` : ""}${rk(pn)}</b>${W.prevPoll ? mv(pw, pn) : ""}</span>`
        + (read ? `<span class="vp-h-dim">${read}</span>` : "") + `</div>`
        + `<div class="pf-lr-facts">${W.bpi ? `<span class="pf-num-bpi">BPI <b>${W.bpi[t] ?? "—"}</b></span><span class="pf-num-sor">SOR <b>${W.sor[t] ?? "—"}</b></span>` : ""}`
        + `<span>Field <b>${rk(W.best[t])}–${rk(W.worst[t])}</b> · on ${W.cnt[t]} of ${W.p.n} ballots</span></div>`
        + `<div class="pf-lr-games" data-team="${_pfEsc(t)}"></div></div>`;
}

function _pfWeekClick(e, view, W) {
    const t = e.target.closest("[data-pf-lens], [data-pf-team]");
    if (!t) return;
    const d = t.dataset;
    if (d.pfLens) { _profile.lens = d.pfLens; localStorage.setItem("pfLens", d.pfLens); }
    else if (d.pfTeam) _profile.open = _profile.open === d.pfTeam ? null : d.pfTeam;
    const slot = view.querySelector(".pf-list-slot");
    slot.innerHTML = _pfListHtml(W);
    _pfFillGames(slot, W);
    initRecordsLogos(slot);
    const again = d.pfLens ? slot.querySelector(`[data-pf-lens="${d.pfLens}"]`)
        : slot.querySelector(`[data-pf-team="${CSS.escape(d.pfTeam)}"]`);
    again?.focus();
}

// Results since the last poll for an opened row. fetchTeamSchedule(), memo _pfGameMemo.
const _pfGameMemo = {};
function _pfGames(W, team) {
    const id = espnIdFor(team), win = pollResultsWindow(W.p.weekId);
    if (!id) return Promise.resolve(null);
    if (!win) return Promise.resolve([]);   // the preseason poll has no results window
    return (_pfGameMemo[`${W.p.weekId}|${team}`] ||= fetchTeamSchedule(id, W.year).then(s => s.games.filter(g => {
        const t = Date.parse(g.date);
        return g.result && t > win.start && t <= win.end;
    }), () => null));
}
function _pfFillGames(root, W) {
    const opp = g => `${g.oppRank ? `#${g.oppRank} ` : ""}${_pfEsc(g.opp.key ? shortTeamName(g.opp.key) : g.opp.name || "?")}`;
    const score = g => `${Math.max(g.us, g.them)}–${Math.min(g.us, g.them)}`;
    root.querySelectorAll(".pf-lr-games:not([data-done])").forEach(el => {
        el.dataset.done = "1";
        el.innerHTML = `<span class="vp-h-dim">Loading results…</span>`;
        _pfGames(W, el.dataset.team).then(games => {
            if (!el.isConnected) return;
            if (!games) { el.innerHTML = `<span class="vp-h-dim">Results unavailable.</span>`; return; }
            el.innerHTML = games.length ? games.map(g => `<span class="pf-gm"><b class="pf-gm-r ${g.result === "W" ? "vp-pos" : "vp-neg"}">${g.result}</b>`
                + `${g.site === "A" ? "@" : "vs"} ${opp(g)} ${score(g)}</span>`).join("")
                : `<span class="vp-h-dim">No games since the last poll.</span>`;
        });
    });
}

// Value tag: "Name value" pill on a stem over a dot at cx. Clicking it clears the comparison.
let _pfMeasureCtx = null;
function _pfTextW(t) {
    _pfMeasureCtx ||= document.createElement("canvas").getContext("2d");
    _pfMeasureCtx.font = `600 8px ${getComputedStyle(document.body).fontFamily}`;
    return _pfMeasureCtx.measureText(t).width;
}
function _pfTagSvg(cx, mid, W, text, title, off) {
    const top = mid - 14, w = _pfTextW(text) + 8, px = Math.min(W - w / 2 - 1, Math.max(w / 2 + 1, cx));
    return `<g class="pf-tag${off ? " pf-tag-off" : ""}" data-pf-compare=""><title>${title}</title>`
        + `<line class="pf-tag-stem" x1="${cx}" x2="${cx}" y1="${top + 2}" y2="${mid - 3}"/>`
        + `<circle class="pf-tag-dot" cx="${cx}" cy="${mid}" r="3"/>`
        + `<rect class="pf-tag-box" x="${(px - w / 2).toFixed(1)}" y="${top - 9}" width="${w.toFixed(1)}" height="11" rx="5.5"/>`
        + `<text class="pf-tag-text" x="${px.toFixed(1)}" y="${top - 0.8}" text-anchor="middle">${_pfEsc(text)}</text></g>`;
}
// Profile voter: a dark dot in a soft halo
function _pfHaloSvg(cx, cy, title, off) {
    return `<g class="pf-halo-mark${off ? " pf-halo-off" : ""}" data-pf-compare=""><title>${title}</title>`
        + `<circle class="pf-halo-bg" cx="${cx}" cy="${cy}" r="11"/><circle class="pf-halo-dot" cx="${cx}" cy="${cy}" r="5"/></g>`;
}

// me = profile voter (halo dot); other = compared voter (value tag)
function _pfStripSvg(m, voters, me, ref, W, other) {
    const esc = _pfEsc, H = 40, pad = 9, mid = 20;
    const all = voters.filter(v => v[m.k] != null);
    if (!all.length) return "";
    const med = _pfMedian(all.map(v => v[m.k]));
    const keep = _pfFence(all.map(v => v[m.k]));
    const pts = all.filter(v => keep(v[m.k]));
    let lo = Math.min(...pts.map(v => v[m.k])), hi = Math.max(...pts.map(v => v[m.k]));
    if (ref != null) { lo = Math.min(lo, ref); hi = Math.max(hi, ref); }
    const span = hi - lo || 1;
    const x0 = _pfScale(lo - span * 0.04, hi + span * 0.04, pad, W - pad);
    const x = v => Math.min(W - pad, Math.max(pad, x0(v)));   // a hidden outlier (the selected voter) sits at the edge
    const offTxt = v => keep(v) ? "" : " (off scale)";
    let s = `<svg class="pf-strip-svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`;
    s += `<line class="pf-grid" x1="${pad}" x2="${W - pad}" y1="${mid}" y2="${mid}"/>`;
    s += `<line class="pf-median" x1="${x(med)}" x2="${x(med)}" y1="${mid - 14}" y2="${mid + 14}"><title>Field median: ${m.fmt(med)}</title></line>`;
    for (const v of pts) {
        if (v === me || v === other) continue;
        s += `<circle class="pf-dot" data-pf-compare="${esc(v.name)}" cx="${x(v[m.k]).toFixed(1)}" cy="${(mid + _pfJitter(v.name + m.k) * 20).toFixed(1)}" r="3.5"><title>${esc(v.name)}: ${m.fmt(v[m.k])}</title></circle>`;
    }
    if (ref != null) {
        const cx = x(ref);
        s += `<path class="pf-ref" d="M${cx} ${mid - 7}L${cx + 7} ${mid}L${cx} ${mid + 7}L${cx - 7} ${mid}Z"><title>Poll consensus: ${m.fmt(ref)}</title></path>`;
    }
    if (me && me[m.k] != null) {
        const title = `${esc(me.name)}: ${m.fmt(me[m.k])}${offTxt(me[m.k])}`;
        s += _pfHaloSvg(x(me[m.k]), mid, title, !keep(me[m.k]));
    }
    if (other && other[m.k] != null)
        s += _pfTagSvg(x(other[m.k]), mid, W, `${other.name} ${m.fmt(other[m.k])}`,
            `${esc(other.name)}: ${m.fmt(other[m.k])}${offTxt(other[m.k])}`, !keep(other[m.k]));
    return s + `</svg>`;
}

// Voters page compasses: each voter is marked by the first three letters/digits of their name,
// capitalised (Les-Champs → LES), centred on their point. Where a code would overlap (or come within
// CLUSTER_PAD px of) another voter's, the point becomes a small dot labelled with its code in a smaller size, placed beside
// the dot where it collides least with the other marks. Clicking a code tags the voter: their
// code expands to the full name (focus, clamped inside the plot; italic if an off-scale outlier)
// and any code it would cover is hidden. Clicking the name clears the tag.
// items = [{ v, x, y, title }], focus = { v, x, y, title, off, text? (shown instead of the name), cls?, clear? }
// (or an array of them: the Voters page shows the tagged and the compared voter), W = svg width.
// clear = the attribute whose click clears that name (default data-pf-compare, i.e. untag).
function _vpVoterCodes(items, focus, W) {
    const esc = _pfEsc, CW = 14, CH = 8;           // a three-letter code's box at 7px bold
    const DW = 13, DH = 7.5;                        // a dot's three-letter box at 6.5px bold (.pf-voter-dot)
    const code = v => (v.name.replace(/[^A-Za-z0-9]/g, "").slice(0, 3) || "?").toUpperCase();
    // The thin halo is a stroke-only copy behind the text: a stroke + paint-order on the text
    // itself is painted letter by letter in Safari, each letter's halo covering its neighbours.
    const label = (x, y, c, dy = 2.6) => {
        const at = `x="${x.toFixed(1)}" y="${(y + dy).toFixed(1)}" text-anchor="middle"`;
        return `<text class="pf-voter-code-halo" ${at} aria-hidden="true">${c}</text><text ${at}>${c}</text>`;
    };
    const mark = (cls, name, title, inner, attr = "data-pf-compare") => `<g class="${cls}" ${attr}="${esc(name)}"><title>${esc(title)}</title>${inner}</g>`;
    // Codes this close count as a cluster and turn into dots: a little more than an actual overlap
    // (CLUSTER_PAD px on each axis), so codes that would nearly touch also give way.
    const CLUSTER_PAD = 2;
    const near = (a, b, w) => Math.abs(a.x - b.x) < w + CLUSTER_PAD && Math.abs(a.y - b.y) < CH + CLUSTER_PAD;
    let out = "";
    const boxes = [];   // occupied rects { x, y, w, h } (centre + size) for placing dot labels
    const tags = [];    // the full-name labels
    (Array.isArray(focus) ? focus : [focus]).filter(Boolean).forEach(f => {
        const text = f.text ?? f.v.name;
        const fw = _pfTextW(text) * 1.25 + 4;   // measured at 600 8px; drawn at 700 9px
        const fx = Math.min(W - fw / 2 - 1, Math.max(fw / 2 + 1, f.x));
        let fy = f.y;
        // A second name that would sit on the first moves just below it
        if (tags.some(t => Math.abs(t.x - fx) < (t.w + fw) / 2 && Math.abs(t.y - fy) < CH + 2)) fy += CH + 3;
        out += mark(`pf-voter-code pf-voter-focus${f.off ? " pf-voter-off" : ""}${f.cls ? " " + f.cls : ""}`, "", f.title, label(fx, fy, esc(text)), f.clear);
        tags.push({ x: fx, y: fy, w: fw });
        boxes.push({ x: fx, y: fy, w: fw, h: CH + 1 });
    });
    const shown = items.filter(a => tags.every(t => Math.abs(a.x - t.x) >= (t.w + CW) / 2 || Math.abs(a.y - t.y) >= CH + 1));
    const kind = shown.map((a, i) => shown.some((b, j) => j !== i && near(a, b, CW)) ? "dot" : "code");
    let s = "";
    shown.forEach((a, i) => {
        if (kind[i] === "dot") { boxes.push({ x: a.x, y: a.y, w: 4, h: 4 }); return; }
        boxes.push({ x: a.x, y: a.y, w: CW, h: CH });
        s += mark("pf-voter-code", a.v.name, a.title, label(a.x, a.y, esc(code(a.v))));
    });
    // Dot labels (full code, small): try eight spots around the dot, keep the one overlapping the fewest marks
    const spots = [[9.5, 0], [-9.5, 0], [0, -6.5], [0, 6.5], [9.5, -5.5], [-9.5, -5.5], [9.5, 5.5], [-9.5, 5.5]];
    const hit = (p, b) => Math.max(0, Math.min(p.x + DW / 2, b.x + b.w / 2) - Math.max(p.x - DW / 2, b.x - b.w / 2))
        * Math.max(0, Math.min(p.y + DH / 2, b.y + b.h / 2) - Math.max(p.y - DH / 2, b.y - b.h / 2));
    shown.forEach((a, i) => {
        if (kind[i] !== "dot") return;
        let best = null, bestCost = Infinity;
        for (const [dx, dy] of spots) {
            const p = { x: Math.min(W - DW / 2, Math.max(DW / 2, a.x + dx)), y: a.y + dy };
            const cost = boxes.reduce((t, b) => t + hit(p, b), 0);
            if (cost < bestCost) { best = p; bestCost = cost; }
            if (!cost) break;
        }
        boxes.push({ ...best, w: DW, h: DH });
        s += mark("pf-voter-code pf-voter-dot", a.v.name, a.title,
            `<circle cx="${a.x.toFixed(1)}" cy="${a.y.toFixed(1)}" r="2"/>${label(best.x, best.y, esc(code(a.v)), 2.4)}`);
    });
    return s + out;
}

function _pfWeeklySvg(data, me, W) {
    const esc = _pfEsc, H = 240, mg = { l: 32, r: 12, t: 12, b: 28 };
    const weeks = data.weeks;
    const field = data.fieldDist;
    const mine = Object.fromEntries((me?.weekly || []).map(r => [r[0], r[1]]));
    const vals = [...Object.values(field), ...Object.values(mine)];
    if (!vals.length) return "";
    const ymax = Math.max(...vals) * 1.1;
    const X = _pfScale(0, Math.max(1, weeks.length - 1), mg.l, W - mg.r), Y = _pfScale(0, ymax, H - mg.b, mg.t);
    let s = `<svg class="pf-weekly-svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`;
    for (const t of _pfTicks(0, ymax, 4)) s += `<line class="pf-grid" x1="${mg.l}" x2="${W - mg.r}" y1="${Y(t)}" y2="${Y(t)}"/><text class="pf-tick" x="${mg.l - 6}" y="${Y(t) + 4}" text-anchor="end">${t}</text>`;
    const every = Math.max(1, Math.ceil(weeks.length / Math.max(2, Math.floor((W - mg.l - mg.r) / 34))));
    weeks.forEach((w, i) => {
        if (i % every === 0 || i === weeks.length - 1) s += `<text class="pf-tick" x="${X(i)}" y="${H - mg.b + 15}" text-anchor="middle">${_pfWeekLabel(data.season, w)}</text>`;
    });
    s += `<line class="pf-axis" x1="${mg.l}" x2="${W - mg.r}" y1="${H - mg.b}" y2="${H - mg.b}"/>`;
    const fieldPts = weeks.map((w, i) => field[w] != null ? `${X(i).toFixed(1)} ${Y(field[w]).toFixed(1)}` : null);
    s += `<path class="pf-field-line" d="${fieldPts.filter(Boolean).map((p, j) => (j ? "L" : "M") + p).join("")}"/>`;
    let d = "", prev = false;
    weeks.forEach((w, i) => {
        if (mine[w] != null) { d += (prev ? "L" : "M") + X(i).toFixed(1) + " " + Y(mine[w]).toFixed(1); prev = true; }
        else prev = false;
    });
    if (d) s += `<path class="pf-me-line" d="${d}"/>`;
    weeks.forEach((w, i) => {
        const label = `Week ${_pfWeekLabel(data.season, w)}: ${me ? `${esc(me.name)} ${mine[w] != null ? _pfDistFmt(mine[w]) : "no ballot"}, ` : ""}field median ${field[w] != null ? _pfDistFmt(field[w]) : "—"}`;
        if (mine[w] != null) s += `<circle class="pf-me-pt" cx="${X(i).toFixed(1)}" cy="${Y(mine[w]).toFixed(1)}" r="4"/>`;
        // full-height hover column per week (tooltip only, no highlight)
        const half = (W - mg.l - mg.r) / Math.max(1, weeks.length - 1) / 2;
        s += `<rect class="pf-hit pf-hit-quiet" x="${(X(i) - half).toFixed(1)}" y="${mg.t}" width="${(2 * half).toFixed(1)}" height="${H - mg.t - mg.b}"><title>${label}</title></rect>`;
    });
    return s + `</svg>`;
}

// ── Voters page (Year window › Voters, Shift+V) ──────────────────────────────
// Layout chosen 2026-12-03 from the facelift mockups (A with the voter map in place of the
// storylines, B detail row, D compare):
// - Voter Maps page: one of the fixed maps in VP_MAPS, picked with tabs (_votersPage.map,
//   localStorage vpMap; chosen 2026-12-05 in place of free Across / Up menus, since most measure
//   pairs just redrew Distance). Scatter maps (_vpMapSvg()): every voter a three-letter code
//   (_vpVoterCodes()), dashed field-median lines splitting four named quadrants, a labelled line
//   at 0 for a measure with `zero` and at the poll's own lean for lean. Homer (_vpHomerSvg()):
//   a beeswarm of flair logos. Zoom (outlier levels) fences every axis. Below: Consensus Distance
//   by Week and (2027+) Lean by Week (_vpFieldSvg() with VP_FIELD_DIST / VP_FIELD_LEAN).
// - Scorecard table (_vpBodyHtml()): Ballots (x/y); Dist with a bar; Ahead; Move / Penalty / Mids /
//   Lean as numbers; High / Low. A Find a voter box
//   (_vpSearchForm(), one element kept across renders; typing re-renders the body only, Enter
//   tags and opens the first match), Active (VP_ACTIVE_RATE of polls) / Veterans / All filters,
//   default Active sorted by Voter A–Z; All shows the first VP_TABLE_SHOWN rows then "Show N more voters".
//   While a search is typed the window keeps its unsearched height (_votersPage.listH). Rows with the season's minimum ballot count are faded.
// - Clicking a row opens its detail row (_vpDetailHtml(), _votersPage.open): season headlines
//   (_vpVoterSeason()) with the teams furthest above / below the poll, conference tilt, ballot
//   twin (_vpTwins(): avg spots apart per team over shared polls), and Tag / Compare /
//   Profile buttons. The name opens the profile.
// - Tagging (map codes, strip dots, the Tag button) marks a voter on every chart
//   (_votersPage.focus). "Compare with <tagged>" opens the compare view (_vpCompareHtml(),
//   _votersPage.cmp): both voters on the strips, how far apart their ballots were each poll, the
//   latest shared poll's biggest splits and the teams within a spot.
// Userpoll 2025+ with profiles-YEAR.json; elsewhere Shift+V keeps the old table.
const VP_TABLE_SHOWN = 25;
// Active voters: ballots in at least this share of the season's polls so far
const VP_ACTIVE_RATE = 0.8;
const _vpIsActive = (M, r) => r.v.ballots >= Math.ceil(VP_ACTIVE_RATE * M.weeks.length - 1e-9);
const _votersPage = { ctx: null, model: null, token: 0, page: "list", focus: null, cmp: null, view: "list",
    sort: "name", dir: "asc", filter: "active", listH: null, find: null, query: "", more: false, open: new Set(), searchForm: null,
    map: localStorage.getItem("vpMap") || "contrarian" };
// Voter Maps: the fixed maps, in tab order. x / y = PROFILE_METRICS keys; quads = quadrant names
// [top left, top right, bottom left, bottom right]; note = the line under the tabs; lean = needs lean weeks (2027+);
// homer = the flair-logo beeswarm instead of a scatter.
const VP_MAPS = [
    { k: "contrarian", label: "Contrarian", note: "Distance from consensus against how well a ballot anticipates the next poll", x: "dist", y: "lead",
      quads: ["Crowd, ahead", "Contrarian, early", "Crowd, following", "Contrarian, not followed"] },
    { k: "restless", label: "Restless", note: "Weekly movement against how well a ballot anticipates the next poll", x: "vol", y: "lead",
      quads: ["Steady, ahead", "Restless, ahead", "Steady, following", "Restless, churning"] },
    { k: "philosophy", label: "Résumé vs predictive", note: "Lean toward SOR or BPI against the extra spots a team drops after a loss", x: "lean", y: "loss", lean: true,
      quads: ["Predictive, punishing", "Résumé, punishing", "Predictive, patient", "Résumé, patient"] },
    { k: "homer", label: "Homer", note: "Spots above the poll for each voter's own team, plus the average for its conference-mates", homer: true },
];

async function showVotersPage(year, weekBallots, voterWeeksVoted, totalWeeks) {
    const modal = document.getElementById("season-stats-modal");
    const table = document.getElementById("season-stats-table");
    const token = ++_votersPage.token;
    if (_votersPage.ctx?.year !== year) {
        Object.assign(_votersPage, { focus: null, cmp: null, view: "list", more: false });
        _votersPage.open.clear();
    }
    table.classList.add("season-vp");
    if (!table.querySelector(".pf-view")) table.innerHTML = `<div class="pf-view vp-view"><div class="pf-empty">Loading…</div></div>`;
    modal.classList.add("open");
    let data;
    try { data = await fetchProfiles(year); }
    catch (e) {
        if (token === _votersPage.token) table.innerHTML = `<div class="pf-view vp-view"><div class="pf-empty">Couldn't load the ${year} profiles (${_pfEsc(e.message)}).</div></div>`;
        return;
    }
    if (token !== _votersPage.token || !table.classList.contains("season-vp") || !modal.classList.contains("open")) return;
    if (!data) { table.innerHTML = `<div class="pf-view vp-view"><div class="pf-empty">No profiles for ${year}.</div></div>`; return; }
    _votersPage.ctx = { year, data, weekBallots, voterWeeksVoted, totalWeeks,
        extras: seasonVoterExtras(weekBallots, voterWeeksVoted) };
    renderVotersPage();
}

// From the ⌘K palette: Voters (list) on All, no search, every row shown, with this voter's row
// expanded, scrolled near the top of the window and flashed (renderVotersPage() handles _votersPage.find)
function showVoterInVotersPage(name) {
    Object.assign(_votersPage, { page: "list", view: "list", filter: "all", query: "", more: true, find: name });
    showSeasonStatsModal("voters");
}

function _vpOpen() {
    const modal = document.getElementById("season-stats-modal");
    const table = document.getElementById("season-stats-table");
    return modal.classList.contains("open") && table.classList.contains("season-vp") && _votersPage.ctx ? table : null;
}

const _vpQuantile = (sorted, q) => {
    if (!sorted.length) return null;
    const i = (sorted.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
};
// Ballots apart: average spots per team between two top 25s (unranked = 26)
function _vpApart(a, b) {
    let s = 0;
    new Set([...Object.keys(a), ...Object.keys(b)]).forEach(t => { s += Math.abs((a[t] ?? 26) - (b[t] ?? 26)); });
    return s / 25;
}

// Everything the page draws, rebuilt on each renderVotersPage() (a few dozen voters, cheap)
function _vpModel() {
    const ctx = _votersPage.ctx;
    const data = _pfDistView(ctx.data);
    const hasLean = data.leanWeeks.length > 0;
    const metrics = PROFILE_METRICS.filter(m => m.k !== "lean" || hasLean);
    const lower = s => s.toLowerCase();
    const extraKeys = Object.fromEntries(Object.keys(ctx.extras).map(k => [lower(k), k]));
    const extra = name => ctx.extras[name] || ctx.extras[extraKeys[lower(name)]] || {};
    // Official ballots by voter and poll (stored week number), as rank maps
    const pollTab = {}, ballotsBy = {};
    ctx.weekBallots.forEach(w => {
        if (!w.tab) return;
        const wk = parseInt(w.tab.dataset.week.split("-").pop(), 10);
        pollTab[wk] = w.tab;
        w.ballots.forEach(b => {
            if (!b.teams.length) return;
            (ballotsBy[lower(b.voter)] ||= {})[wk] = Object.fromEntries(b.teams.slice(0, 25).map((t, i) => [t, i + 1]));
        });
    });
    const weeks = data.weeks;
    const pollLabel = (w, short) => pollTab[w] ? yearPollLabel(pollTab[w], short) : (short ? "" : "Week ") + _pfWeekLabel(data.season, w);
    const rows = data.voters.map(v => {
        const x = extra(v.name);
        const ballots = ballotsBy[lower(v.name)] || {};
        return { v, name: v.name, flair: x.flair || null, fav: x.fav || null, hate: x.hate || null,
            one: x.onePick || null, oneN: x.oneCount || 0, teamDev: x.teamDev || {},
            seasonBallots: ctx.voterWeeksVoted[v.name] ?? v.ballots,
            career: TENURE_COUNTS[v.name] ?? 0, ballots, weekly: Object.fromEntries(v.weekly.map(r => [r[0], r[1]])),
            pct: {}, rank: {} };
    });
    const count = {};
    metrics.forEach(m => {
        const vals = rows.map(r => r.v[m.k]).filter(x => x != null).sort((a, b) => a - b);
        count[m.k] = vals.length;
        rows.forEach(r => {
            const x = r.v[m.k];
            if (x == null) return;
            r.pct[m.k] = _pfPct(vals, x);
            r.rank[m.k] = 1 + vals.filter(z => z < x).length;
        });
    });
    const byLower = Object.fromEntries(rows.map(r => [lower(r.name), r]));
    const maxDist = Math.max(1, ...rows.map(r => r.v.dist ?? 0));
    return { data, hasLean, metrics, weeks, pollTab, pollLabel, rows, count, maxDist,
        find: name => name ? byLower[lower(name)] || null : null,
        unprofiled: Math.max(0, Object.keys(ctx.voterWeeksVoted).length - rows.length),
        lowSample: data.minBallots < weeks.length ? data.minBallots : null };
}

function _vpFilteredRows(M) {
    const S = _votersPage, q = S.query.toLowerCase();
    let rows = M.rows;
    if (S.filter === "active") rows = rows.filter(r => _vpIsActive(M, r));
    else if (S.filter === "vets") rows = rows.filter(r => RANKING_TENURE.Veterans.test(r.career));
    if (q) rows = rows.filter(r => r.name.toLowerCase().includes(q));
    const k = S.sort;
    const val = r => k === "name" ? r.name : k === "polls" ? r.v.ballots
        : k === "fav" ? r.fav?.d ?? null : k === "hate" ? (r.hate ? -r.hate.d : null) : r.v[k];
    const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    return [...rows].sort((a, b) => {
        const A = val(a), B = val(b);
        if (A == null && B == null) return byName(a, b);
        if (A == null) return 1; if (B == null) return -1;
        const c = typeof A === "string" ? A.localeCompare(B, undefined, { sensitivity: "base" }) : A - B;
        return (S.dir === "asc" ? c : -c) || byName(a, b);
    });
}

// Closest ballots among the other profiled voters, over polls both voted in
// (at least 3, or every poll so far early on)
function _vpTwins(M, r) {
    const need = Math.min(3, M.weeks.length);
    let twin = null;
    M.rows.forEach(o => {
        if (o === r) return;
        const common = Object.keys(r.ballots).filter(w => o.ballots[w]);
        if (common.length < need) return;
        const d = common.reduce((s, w) => s + _vpApart(r.ballots[w], o.ballots[w]), 0) / common.length;
        if (!twin || d < twin.d) twin = { r: o, d };
    });
    return { twin };
}

const _vpLogo = (team, cls = "records-logo") => team ? `<img class="${cls}" data-team="${_pfEsc(team)}" alt="">` : `<i class="vp-nologo"></i>`;
const _vpDev = d => `<span class="fan-dev">${d > 0 ? "+" : "−"}${Math.abs(d).toFixed(1)}</span>`;
// Profiles and tagging sit behind the dev PIN (isKeybindsUnlocked()): locked, names are plain text
const _vpNameBtn = (name, txt) => isKeybindsUnlocked()
    ? `<button type="button" class="pf-link vp-name" data-vp-open="${_pfEsc(name)}">${_pfEsc(txt ?? name)}</button>`
    : `<span class="vp-name">${_pfEsc(txt ?? name)}</span>`;

const VP_STYLE_KEYS = ["vol", "loss", "mid", "lean", "homer"];
function _vpCols(M) {
    const m = k => M.metrics.find(x => x.k === k);
    return { style: VP_STYLE_KEYS.map(m).filter(Boolean), dist: m("dist"), lead: m("lead") };
}

function _vpTableHeadHtml(M) {
    const S = _votersPage, esc = _pfEsc, { style, dist, lead } = _vpCols(M);
    const th = (k, label, cls, title) => `<th${cls ? ` class="${cls}"` : ""}>${k ? `<button type="button" data-vp-sort="${k}"${k === S.sort ? ` data-dir="${S.dir}"` : ""}${title ? ` title="${esc(title)}"` : ""}>${esc(label)}</button>` : esc(label)}</th>`;
    return `<thead><tr>`
        + th(null, "#", "vp-num") + th("name", "Voter", "vp-voter") + th("polls", "Ballots")
        + th("dist", dist.col, "", dist.desc) + th("lead", lead.col, "", lead.desc)
        + style.map(m => th(m.k, m.col || m.short, "", m.desc)).join("")
        + th("fav", "High", "vp-team", "Furthest above consensus (avg spots)")
        + th("hate", "Low", "vp-team", "Furthest below consensus (avg spots)") + `</tr></thead>`;
}

function _vpBodyHtml(M) {
    const S = _votersPage, esc = _pfEsc, { style } = _vpCols(M);
    const COLS = 7 + style.length;
    const rows = _vpFilteredRows(M);
    const narrowed = !!S.query || S.filter !== "all";
    const shown = narrowed || S.more ? rows : rows.slice(0, VP_TABLE_SHOWN);
    const teamCell = t => {
        if (!t) return `<td class="pf-na vp-team">—</td>`;
        const full = formatTeamName(t.team), short = teamAbbr(t.team);
        return `<td class="vp-team"${short !== full ? ` title="${esc(full)}"` : ""}>${_vpLogo(t.team)}${esc(short)} ${_vpDev(t.d)}</td>`;
    };
    let html = "";
    shown.forEach((r, i) => {
        const v = r.v, open = S.open.has(r.name);
        const cls = ["vp-row", open ? "expanded" : "", S.focus === r.name ? "pf-on" : "", S.cmp === r.name ? "vp-cmp-on" : "",
            M.lowSample != null && v.ballots <= M.lowSample ? "vp-low" : "", (i + 1) % 5 === 0 ? "vp-five" : ""].filter(Boolean).join(" ");
        const vet = RANKING_TENURE.Veterans.test(r.career) ? `<span class="vp-vet">vet</span>` : "";
        html += `<tr class="${cls}" data-vp-row="${esc(r.name)}">`
            + `<td class="vp-num">${i + 1}</td>`
            + `<td class="vp-voter">${_vpLogo(r.flair)}${_vpNameBtn(r.name)}${vet}</td>`
            + `<td>${v.ballots}/${M.weeks.length}</td>`
            + `<td class="vp-dist"><span class="ws-share-bar"><span style="width:${(100 * (v.dist ?? 0) / M.maxDist).toFixed(1)}%"></span></span><span>${v.dist == null ? "—" : PROFILE_METRICS[1].fmt(v.dist)}</span></td>`
            + (v.lead == null ? `<td class="pf-na">—</td>` : `<td>${PROFILE_METRICS[2].fmt(v.lead)}</td>`)
            + style.map(m => v[m.k] == null ? `<td class="pf-na">—</td>` : `<td>${m.fmt(v[m.k])}</td>`).join("")
            + teamCell(r.fav) + teamCell(r.hate) + `</tr>`;
        if (open) html += `<tr class="vp-detail-row" data-vp-name="${esc(r.name)}"><td colspan="${COLS}">${_vpDetailHtml(M, r)}</td></tr>`;
    });
    if (!rows.length) html += `<tr class="vp-empty-row"><td colspan="${COLS}">No voters match.</td></tr>`;
    const hidden = rows.length - VP_TABLE_SHOWN;
    if (!narrowed && hidden > 0)
        html += `<tr class="vp-more-row"><td colspan="${COLS}"><button type="button" class="ws-rv-toggle" data-vp-more>${S.more ? "Show fewer voters" : `Show ${hidden} more voters`}</button></td></tr>`;
    return `<tbody>${html}</tbody>`;
}

// ── Detail row: the voter's season ───────────────────────────────
// _vpSeason(): every poll's official ballots, the published poll order and per-team
// counts, built once per season (cached on _votersPage.ctx). _vpVoterSeason(): one voter's
// headlines and conference tilt (cached per voter). "The poll" = the published consensus top 25 (consensusOrder);
// the conference tilt uses the leave-one-out consensus, like the High / Low columns.
// Headlines are only the findings that clear each kind's bar (up to VP_HEADLINES, one per team);
// later polls weigh slightly more (VP_HEAD_RECENT: the latest poll's boost over the first).
const VP_HEADLINES = 6, VP_HEAD_RECENT = 0.15;
const _vpWk = l => /^\d+$/.test(l) ? `Wk ${l}` : l;
function _vpSeason(M) {
    const ctx = _votersPage.ctx;
    if (ctx.season) return ctx.season;
    const lower = s => s.toLowerCase();
    const polls = ctx.weekBallots.filter(w => w.tab && w.ballots.some(b => b.teams.length)).map(w => {
        const wk = parseInt(w.tab.dataset.week.split("-").pop(), 10);
        const official = {};
        w.ballots.forEach(b => { if (b.teams.length) official[b.voter] = b.teams.slice(0, 25).filter(Boolean); });
        let order = (w.consensusOrder || []).slice(0, 25);
        if (!order.length) {
            const pts = weekBallotPoints(official);
            order = Object.keys(pts).sort((a, b) => pts[b] - pts[a]).slice(0, 25);
        }
        const by = {}, cnt = {}, ones = {}, ranks = {};
        Object.entries(official).forEach(([v, teams]) => {
            const m = {};
            teams.forEach((t, i) => { m[t] = i + 1; cnt[t] = (cnt[t] || 0) + 1; });
            by[lower(v)] = { name: v, m };
            if (teams[0]) ones[teams[0]] = (ones[teams[0]] || 0) + 1;
        });
        // Every ballot's rank of each poll team (unranked = 26), for highest / lowest in the field
        order.forEach(t => { ranks[t] = Object.values(by).map(b => b.m[t] ?? 26); });
        return { wk, weekId: w.tab.dataset.week, order, rank: Object.fromEntries(order.map((t, i) => [t, i + 1])),
            official, by, cnt, ones, ranks, n: Object.keys(official).length, loo: makeLooConsensus(official, order) };
    }).sort((a, b) => a.wk - b.wk);
    const confOf = shareConference(ctx.year);
    const table = conferenceTable(ctx.year) || {};
    const power = (CONFERENCE_DATA.power || []).filter(c => (table[c] || []).length);
    const confGroup = t => { const c = confOf(t); return !c ? null : power.includes(c) ? c : "Mid-majors"; };
    const S = { polls, confGroup, groups: [...power, "Mid-majors"], voter: {} };
    ctx.season = S;
    return S;
}

function _vpVoterSeason(M, r) {
    const S = _votersPage.ctx.season, key = r.name.toLowerCase();
    const memo = S.voter[key];
    if (memo) return memo;
    const esc = _pfEsc, name = t => `<b>${esc(shortTeamName(t))}</b>`;
    const lbl = wk => _vpWk(M.pollLabel(wk, true));
    const mine = S.polls.map((p, i) => ({ p, i, b: p.by[key] })).filter(x => x.b);
    const out = { tilt: {} };
    {
        const sums = {};
        mine.forEach(({ p, b }) => {
            const teams = p.official[b.name];
            consensusTeamGaps(teams, p.loo(b.name)).forEach(({ team, gap }) => {
                const g = S.confGroup(team);
                if (g) sums[g] = (sums[g] || 0) + gap;
            });
        });
        // Groups with no team on the voter's ballots or the poll are left out
        if (mine.length) S.groups.forEach(g => { if (g in sums) out.tilt[g] = sums[g] / mine.length; });
        S.voter[key] = out;
    }

    // pri = how notable; wk = the headline's latest poll (recency boost)
    const heads = [];
    const pollIdx = Object.fromEntries(S.polls.map((p, i) => [p.wk, i]));
    const recent = wk => 1 + VP_HEAD_RECENT * (pollIdx[wk] ?? 0) / Math.max(1, S.polls.length - 1);
    const add = (tag, tone, team, html, pri, wk) => heads.push({ tag, tone, team, html, pri: pri * recent(wk) });
    const list = ws => ws.length > 3 ? `${ws.length} polls` : ws.map(lbl).join(", ");
    const latest = ws => Math.max(...ws);
    const rk = x => x > 25 ? "NR" : `#${x}`;
    // "Few" others: at most 2, or 15% of a poll's ballots
    const few = (k, n) => k <= Math.max(2, Math.round(0.15 * n));

    // Lone picks: teams on at most one other ballot (one of 2 only if it's above #21 or repeated)
    const lone = {};
    mine.forEach(({ p, b }) => Object.entries(b.m).forEach(([t, x]) => {
        if (p.cnt[t] > 2) return;
        const e = lone[t] ||= { t, wks: [], n: 1, best: 26 };
        e.wks.push(p.wk); e.n = Math.max(e.n, p.cnt[t]); e.best = Math.min(e.best, x);
    }));
    Object.values(lone).filter(e => e.n === 1 || e.wks.length > 1 || e.best <= 20)
        .sort((a, b) => b.wks.length - a.wks.length || a.best - b.best).slice(0, 2).forEach(e => add(
        "Lone pick", "", e.t, `${e.n === 1 ? "Only voter" : "One of 2 voters"} to rank ${name(e.t)} <span class="vp-h-dim">${e.wks.length > 1 ? `best #${e.best}` : `#${e.best}`} · ${list(e.wks)}</span>`,
        30 + 6 * e.wks.length + (26 - e.best) / 2 + (e.n === 1 ? 5 : 0), latest(e.wks)));

    // Highest / lowest on a poll team in the whole field (alone, 4+ spots from the poll)
    const ext = { hi: {}, lo: {} };
    mine.forEach(({ p, b }) => p.order.forEach(t => {
        if (p.n < 3) return;
        const x = b.m[t] ?? 26, pr = p.rank[t], others = [...p.ranks[t]];
        others.splice(others.indexOf(x), 1);
        const side = x < Math.min(...others) && pr - x >= 4 ? "hi" : x > Math.max(...others) && x - pr >= 4 ? "lo" : null;
        if (!side) return;
        const e = ext[side][t] ||= { t, wks: [], top: null };
        e.wks.push(p.wk);
        if (!e.top || Math.abs(x - pr) > Math.abs(e.top.x - e.top.pr)) e.top = { x, pr, wk: p.wk };
    }));
    [["hi", "Highest", "pos"], ["lo", "Lowest", "neg"]].forEach(([side, tag, tone]) => {
        Object.values(ext[side]).sort((a, b) => b.wks.length - a.wks.length || Math.abs(b.top.x - b.top.pr) - Math.abs(a.top.x - a.top.pr)).slice(0, 1).forEach(e => {
            const { x, pr, wk } = e.top, many = e.wks.length > 1;
            const html = side === "lo" && x > 25 && !many
                ? `Only voter to leave #${pr} ${name(e.t)} unranked <span class="vp-h-dim">${lbl(wk)}</span>`
                : `${tag} in the field on ${name(e.t)}${many ? ` in ${e.wks.length} polls` : ""} <span class="vp-h-dim">${rk(x)}, poll #${pr} · ${lbl(wk)}</span>`;
            add(tag, tone, e.t, html, 28 + 5 * e.wks.length + Math.min(Math.abs(x - pr), 20) / 2, latest(e.wks));
        });
    });

    // Early calls and holdouts: ranked before the poll took a team in / after it dropped one.
    // Kept when it lasted 2+ polls or few others did the same.
    const early = [], hold = [];
    const has = (i, t) => S.polls[i].by[key]?.m[t];
    S.polls.forEach((p, i) => {
        if (!i) return;
        const prev = S.polls[i - 1];
        p.order.forEach(t => {
            if (prev.rank[t]) return;
            let n = 0;
            for (let j = i - 1; j >= 0 && has(j, t) && !S.polls[j].rank[t]; j--) n++;
            const others = (prev.cnt[t] || 1) - 1;
            if (n && (n > 1 || few(others, prev.n))) early.push({ t, n, wk: p.wk, at: p.rank[t], with: others, of: prev.n });
        });
        prev.order.forEach(t => {
            if (p.rank[t]) return;
            let n = 0;
            for (let j = i; j < S.polls.length && has(j, t) && !S.polls[j].rank[t]; j++) n++;
            const others = (p.cnt[t] || 1) - 1;
            if (n && (n > 1 || few(others, p.n))) hold.push({ t, n, wk: p.wk, last: S.polls[i + n - 1].wk, with: others });
        });
    });
    const withTxt = k => k ? `${k} other${k === 1 ? "" : "s"} had them` : "the only one";
    early.sort((a, b) => b.n - a.n || a.with - b.with).slice(0, 2).forEach(e => add("Early", "pos", e.t,
        `Ranked ${name(e.t)} ${e.n === 1 ? "a poll" : `${e.n} polls`} before the poll did <span class="vp-h-dim">in at #${e.at} · ${lbl(e.wk)}${e.n === 1 ? ` · ${withTxt(e.with)}` : ""}</span>`,
        32 + 8 * e.n + Math.max(0, 10 - e.with), e.wk));
    hold.sort((a, b) => b.n - a.n || a.with - b.with).slice(0, 1).forEach(e => add("Holdout", "neg", e.t,
        `Kept ${name(e.t)} ranked ${e.n === 1 ? "a poll" : `${e.n} polls`} after the poll dropped them <span class="vp-h-dim">out ${lbl(e.wk)}${e.n === 1 ? ` · ${withTxt(e.with)}` : ""}</span>`,
        22 + 6 * e.n + Math.max(0, 6 - e.with), e.last));

    // #1 votes against the poll: the only #1 vote for a team, else a #1 few others shared
    const alone = {}, against = {}, pollOne = {};
    mine.forEach(({ p, b }) => {
        const t = Object.keys(b.m).find(x => b.m[x] === 1);
        if (!t || p.n < 3 || t === p.order[0]) return;
        if (p.ones[t] === 1) (alone[t] ||= []).push(p.wk);
        else if (few(p.ones[t] - 1, p.n)) { (against[t] ||= []).push(p.wk); pollOne[t] = p.order[0]; }
    });
    const topOne = o => Object.entries(o).sort((a, b) => b[1].length - a[1].length || latest(b[1]) - latest(a[1]))[0];
    const one = topOne(alone), shared = topOne(against);
    if (one) add("#1 vote", "", one[0], `The only #1 vote for ${name(one[0])} <span class="vp-h-dim">${list(one[1])}</span>`, 45 + 4 * one[1].length, latest(one[1]));
    else if (shared) add("#1 vote", "", shared[0], `Had ${name(shared[0])} #1 over the poll's ${name(pollOne[shared[0]])} <span class="vp-h-dim">${list(shared[1])}</span>`, 30 + 4 * shared[1].length, latest(shared[1]));

    // Closest / furthest from the poll: a ballot in the field's top or bottom 3 (or 5%) by distance
    // from consensus, among the profiled voters (10+ ballots that poll)
    const edge = { near: [], far: [] };
    M.weeks.forEach(w => {
        const d = r.weekly[w];
        if (d == null) return;
        const vals = M.rows.map(o => o.weekly[w]).filter(x => x != null), n = vals.length;
        if (n < 10) return;
        const near = 1 + vals.filter(x => x < d).length, far = 1 + vals.filter(x => x > d).length;
        if (near <= Math.max(3, 0.05 * n)) edge.near.push({ w: +w, d, at: near, n });
        if (far <= Math.max(3, 0.05 * n)) edge.far.push({ w: +w, d, at: far, n });
    });
    [["near", "Closest", "closest", "to"], ["far", "Furthest", "furthest", "from"]].forEach(([k, tag, word, prep]) => {
        const xs = edge[k];
        if (!xs.length) return;
        const top = xs.reduce((a, b) => b.at < a.at || (b.at === a.at && b.w > a.w) ? b : a), wks = xs.map(x => x.w);
        const nth = x => x.at === 1 ? word : `${_pfOrdinal(x.at)}-${word}`;
        const html = xs.length === 1
            ? `${nth(top).replace(/^./, c => c.toUpperCase())} ballot ${prep} the poll <span class="vp-h-dim">of ${top.n} · ${lbl(top.w)} · ${_pfFixed(top.d, 0)} spots off</span>`
            : `Among the ${word} ballots ${prep} the poll in ${xs.length} polls <span class="vp-h-dim">${xs.length <= 3 ? xs.map(x => `${_pfOrdinal(x.at)} ${lbl(x.w)}`).join(", ") : `${nth(top)} ${lbl(top.w)}`}</span>`;
        add(tag, "", null, html, (k === "near" ? 30 : 26) + 6 * xs.length + (top.at === 1 ? 6 : 0), latest(wks));
    });

    // Biggest swing between two ballots in a row (a team in either one's top 20) beyond the poll's:
    // 6+ spots, and 5+ more than the poll moved that way (or against the poll's move)
    let swing = null;
    mine.forEach(({ p, i, b }) => {
        const prev = S.polls[i - 1]?.by[key];
        if (!prev) return;
        new Set([...Object.keys(b.m), ...Object.keys(prev.m)]).forEach(t => {
            const a = prev.m[t] ?? 26, c = b.m[t] ?? 26;
            if (Math.min(a, c) > 20 || Math.abs(c - a) < 6) return;
            const pa = S.polls[i - 1].rank[t] ?? 26, pc = p.rank[t] ?? 26;
            const off = Math.sign(c - a) === Math.sign(pc - pa) ? Math.abs(c - a) - Math.abs(pc - pa) : Math.abs(c - a) + Math.abs(pc - pa);
            if (off >= 5 && (!swing || off > swing.off)) swing = { t, a, c, wk: p.wk, weekId: p.weekId, pa, pc, off };
        });
    });
    if (swing) {
        const s = swing;
        add("Swing", s.c < s.a ? "pos" : "neg", s.t,
            `Moved ${name(s.t)} ${rk(s.a)} → ${rk(s.c)}<span class="vp-h-game" data-team="${esc(s.t)}" data-week="${esc(s.weekId)}"${s.c < s.a ? " data-rise" : ""}></span> <span class="vp-h-dim">${lbl(s.wk)} · poll ${rk(s.pa)} → ${rk(s.pc)}</span>`,
            18 + Math.abs(s.c - s.a) / 2 + s.off, s.wk);
    }
    // One headline per team
    const seen = new Set();
    out.heads = heads.sort((a, b) => b.pri - a.pri).filter(h => !h.team || !seen.has(h.team) && seen.add(h.team)).slice(0, VP_HEADLINES);
    return out;
}

// The swing headline's games: losses (for a drop) or wins over poll teams (for a rise) in that poll's window
const _vpGameMemo = {};
function _vpFillSwingGames(root) {
    root.querySelectorAll(".vp-h-game:not([data-done])").forEach(el => {
        el.dataset.done = "1";
        const team = el.dataset.team, weekId = el.dataset.week, id = espnIdFor(team), win = pollResultsWindow(weekId);
        if (!id || !win) return;
        const k = `${weekId}|${team}`;
        const rise = "rise" in el.dataset;
        (_vpGameMemo[k] ||= fetchTeamSchedule(id, _votersPage.ctx.year).then(s => s.games.filter(g => {
            const t = Date.parse(g.date);
            return g.result && t > win.start && t <= win.end;
        }), () => [])).then(games => {
            const pick = games.filter(g => g.result === (rise ? "W" : "L") && (!rise || (g.opp.key && g.oppRank)));
            if (!pick.length || !el.isConnected) return;
            const opp = g => `${g.oppRank ? `#${g.oppRank} ` : ""}${_pfEsc(g.opp.key ? shortTeamName(g.opp.key) : g.opp.name || "?")}`;
            const score = g => `${Math.max(g.us, g.them)}–${Math.min(g.us, g.them)}`;
            el.innerHTML = rise ? ` after beating ${pick.slice(0, 2).map(opp).join(" and ")}`
                : pick.length === 1 ? ` after losing ${score(pick[0])} to ${opp(pick[0])}` : ` after losses to ${pick.slice(0, 2).map(opp).join(" and ")}`;
        });
    });
}

// Conference tilt: spots above (+) / below (−) the consensus per ballot, summed over each group's
// teams; most favoured group first, scale labelled under the bars
function _vpTiltHtml(S, x) {
    const groups = S.groups.filter(g => x.tilt[g] != null).sort((a, b) => x.tilt[b] - x.tilt[a]);
    if (!groups.length) return `<div class="pf-na">—</div>`;
    const max = Math.ceil(Math.max(3, ...groups.map(g => Math.abs(x.tilt[g]))));
    const pct = v => 50 + 50 * v / max;
    const rows = groups.map(g => {
        const v = x.tilt[g], tiny = Math.abs(v) < 0.05;
        const l = Math.min(pct(v), 50), w = Math.max(tiny ? 0 : 1, Math.abs(pct(v) - 50));
        return `<div class="vp-tilt-row"><span class="vp-tilt-lbl">${_pfEsc(g)}</span>`
            + `<span class="vp-tilt-track"><span class="vp-tilt-bar ${v >= 0 ? "vp-pos" : "vp-neg"}" style="left:${l.toFixed(1)}%;width:${w.toFixed(1)}%"></span></span>`
            + `<span class="vp-tilt-val${tiny ? " vp-tilt-zero" : v > 0 ? " vp-pos" : " vp-neg"}">${_pfSigned(v, 1) || "0.0"}</span></div>`;
    }).join("");
    return `<div class="vp-tilt">${rows}<div class="vp-tilt-row vp-tilt-axis"><span></span>`
        + `<span class="vp-tilt-scale"><span>−${max}</span><span>0</span><span>+${max}</span></span><span></span></div>`
        + `<div class="vp-tilt-row vp-tilt-axis"><span></span><span class="vp-tilt-ends"><span>← below the poll</span><span>above →</span></span><span></span></div></div>`;
}

function _vpDetailHtml(M, r) {
    const esc = _pfEsc, S = _votersPage;
    const season = _vpSeason(M), x = _vpVoterSeason(M, r);
    const days = Math.max(1, r.seasonBallots);
    const devs = Object.entries(r.teamDev).map(([t, s]) => [t, s / days]);
    const above = devs.filter(e => e[1] > 0).sort((a, b) => b[1] - a[1]).slice(0, 3);
    const below = devs.filter(e => e[1] < 0).sort((a, b) => a[1] - b[1]).slice(0, 3);
    const teamsLine = (label, items) => `<div class="vp-x-tline"><span class="vp-x-lbl">${label}</span>`
        + (items.length ? items.map(([t, d]) => `<span class="vp-x-tchip">${_vpLogo(t)}${esc(shortTeamName(t))} ${_vpDev(d)}</span>`).join("") : `<span class="pf-na">—</span>`) + `</div>`;
    const heads = x.heads.length ? x.heads.map(h => `<div class="vp-h-row"><span class="vp-h-tag${h.tone ? ` vp-t-${h.tone}` : ""}">${esc(h.tag)}</span>`
        + `${_vpLogo(h.team)}<span class="vp-h-text">${h.html}</span></div>`).join("") : `<div class="pf-na">Nothing stands out yet.</div>`;
    const { twin } = _vpTwins(M, r);
    const pal = (label, p) => p ? `<span class="vp-x-lbl">${label}</span>${_vpLogo(p.r.flair)}${_vpNameBtn(p.r.name)}<span class="vp-x-muted">${p.d.toFixed(1)} spots apart per team</span>` : "";
    const tagged = S.focus === r.name, dev = isKeybindsUnlocked();
    const focus = M.find(S.focus);
    return `<div class="vp-x">`
        + `<div class="vp-x-cols"><div class="vp-x-sec vp-x-news"><div class="vp-x-lbl">Season headlines</div><div class="vp-h">${heads}</div>${teamsLine("Above the poll", above)}${teamsLine("Below the poll", below)}</div>`
        + `<div class="vp-x-sec vp-x-tilt"><div class="vp-x-lbl">Conference tilt <span class="vp-x-note">spots per ballot vs the poll</span></div>${_vpTiltHtml(season, x)}</div></div>`
        + `<div class="vp-x-foot">${pal("Ballot twin", twin)}<span class="vp-x-gap"></span>`
        + (dev ? `<button type="button" class="vp-btn" data-vp-tag="${esc(r.name)}">${tagged ? "Untag" : "Tag"}</button>` : "")
        + (focus && !tagged ? `<button type="button" class="vp-btn" data-vp-cmp="${esc(r.name)}">Compare with ${esc(focus.name)}</button>` : "")
        + `<button type="button" class="vp-btn" data-vp-hist="${esc(r.name)}">History</button>`
        + (dev ? `<button type="button" class="vp-btn vp-btn-main" data-vp-open="${esc(r.name)}">Profile</button>` : "") + `</div></div>`;
}

// The detail stays in view in narrow windows (its width follows the table's scroll box); the
// swing headline's games arrive later
function _vpFillDetails(root) {
    const wrap = root.closest(".vp-table-wrap") || root.querySelector(".vp-table-wrap");
    if (wrap) wrap.style.setProperty("--vp-wrap-w", `${wrap.clientWidth}px`);
    _vpFillSwingGames(root);
}

// Compare: the tagged voter (a, halo dot) against b (value tag)
function _vpCompareHtml(M, a, b) {
    const esc = _pfEsc;
    const common = M.weeks.filter(w => a.ballots[w] && b.ballots[w]);
    const apart = common.map(w => ({ w, d: _vpApart(a.ballots[w], b.ballots[w]) }));
    const avg = apart.length ? apart.reduce((s, x) => s + x.d, 0) / apart.length : null;
    const head = (r, mark) => `<div class="vp-c-head"><i class="vp-mk vp-mk-${mark}"></i>${_vpLogo(r.flair)}<div><div class="vp-c-name">${_vpNameBtn(r.name)}</div>`
        + `<div class="vp-x-muted">${r.v.ballots}/${M.weeks.length} polls · ${r.career} career ballots</div></div></div>`;
    const strips = M.metrics.map(m => `<div class="vp-x-strip"><div class="pf-lbl"><b>${esc(m.label)}</b><span>${esc(m.lo)} ↔ ${esc(m.hi)}</span></div>`
        + `<div class="vp-x-plot" data-k="${m.k}"></div><div class="vp-x-val">${a.v[m.k] == null ? "—" : m.fmt(a.v[m.k])}<br><span class="vp-x-muted">${b.v[m.k] == null ? "—" : m.fmt(b.v[m.k])}</span></div></div>`).join("");
    // Apart by poll: one bar per shared poll
    let bars = "";
    if (apart.length) {
        const W = 240, H = 120, top = 14, base = H - 18, bw = Math.min(26, (W - 8) / apart.length - 6), max = Math.max(...apart.map(x => x.d));
        const X = i => 4 + (i + 0.5) * (W - 8) / apart.length;
        bars = `<svg class="vp-c-bars" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Ballots apart by poll">`
            + apart.map((x, i) => { const h = (base - top) * x.d / max; return `<rect class="vp-c-bar" x="${(X(i) - bw / 2).toFixed(1)}" y="${(base - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="2"/>`
                + `<text class="pf-tick" x="${X(i).toFixed(1)}" y="${(base - h - 4).toFixed(1)}" text-anchor="middle">${x.d.toFixed(1)}</text>`
                + `<text class="pf-tick" x="${X(i).toFixed(1)}" y="${H - 4}" text-anchor="middle">${esc(M.pollLabel(x.w, true))}</text>`; }).join("") + `</svg>`;
    }
    // Biggest splits and the teams within a spot, latest shared poll
    let splits = "", agree = "";
    const last = common[common.length - 1];
    if (last != null) {
        const ra = a.ballots[last], rb = b.ballots[last], rk = x => x >= 26 ? "NR" : `#${x}`;
        const teams = [...new Set([...Object.keys(ra), ...Object.keys(rb)])];
        const W = 170, X = x => 5 + (W - 10) * (Math.min(x, 26) - 1) / 25;
        splits = teams.map(t => [t, ra[t] ?? 26, rb[t] ?? 26]).sort((p, q) => Math.abs(q[1] - q[2]) - Math.abs(p[1] - p[2]) || Math.min(p[1], p[2]) - Math.min(q[1], q[2])).slice(0, 8)
            .map(([t, x, y]) => `<div class="vp-c-split">${_vpLogo(t)}<span>${esc(shortTeamName(t))}</span>`
                + `<svg width="${W}" height="14" viewBox="0 0 ${W} 14" aria-hidden="true"><line class="vp-c-track" x1="5" x2="${W - 5}" y1="7" y2="7"/><line class="vp-c-gap" x1="${X(x)}" x2="${X(y)}" y1="7" y2="7"/>`
                + `<circle class="vp-mk-a" cx="${X(x)}" cy="7" r="4.5"/><circle class="vp-mk-b" cx="${X(y)}" cy="7" r="4"/></svg>`
                + `<span class="vp-c-ranks"><b>${rk(x)}</b> · ${rk(y)}</span></div>`).join("");
        const close = Object.keys(ra).filter(t => rb[t] && Math.abs(ra[t] - rb[t]) <= 1).sort((p, q) => ra[p] - ra[q]);
        agree = close.length ? close.map(t => `<span class="vp-c-agree" title="${esc(formatTeamName(t))}">${_vpLogo(t)}#${ra[t]}</span>`).join("") : `<span class="vp-x-muted">None</span>`;
        agree = `<div class="vp-x-lbl">Within a spot (${close.length})</div><div class="vp-c-agrees">${agree}</div>`;
        splits = `<div class="pf-sub">Biggest splits <span class="vp-x-muted">${esc(M.pollLabel(last))}</span></div>${splits}`;
    }
    return `<div class="vp-cmp">`
        + `<div class="vp-c-top"><button type="button" class="vp-btn" data-vp-view="list">← All voters</button>${head(a, "a")}<span class="vp-x-muted">vs</span>${head(b, "b")}<span class="vp-x-gap"></span>`
        + (avg == null ? `<div class="vp-x-muted">No polls in common</div>` : `<div class="vp-x-kv vp-c-avg"><span class="vp-x-lbl">Ballots apart</span><b>${avg.toFixed(1)}</b><span>spots per team, ${apart.length} poll${apart.length === 1 ? "" : "s"}</span></div>`) + `</div>`
        + `<div class="vp-x-body"><div class="vp-x-strips">${strips}</div><div class="vp-x-side"><div class="vp-x-lbl">Apart by poll</div>${bars}</div></div>`
        + `<div class="vp-x-body"><div class="vp-c-splits">${splits}</div><div class="vp-x-side">${agree}</div></div></div>`;
}

// Voter map: a VP_MAPS scatter, its two PROFILE_METRICS measures as x and y, every profiled voter a
// three-letter code (_vpVoterCodes()); dashed field-median lines split the map's four named quadrants;
// a measure with `zero` (lead) gets a labelled line at 0, and lean one at the poll's own lean
// (data.consLean). The tagged voter (and the compared one) show their full name. Outlier Zoom fences both axes.
function _vpMapSvg(M, map, W, tags) {
    const esc = _pfEsc, voters = M.data.voters;
    const mx = M.metrics.find(m => m.k === map.x), my = M.metrics.find(m => m.k === map.y);
    const H = Math.round(Math.min(420, Math.max(280, W * 0.44)));
    const mg = { l: 40, r: 12, t: 22, b: 36 };
    const both = voters.filter(v => v[mx.k] != null && v[my.k] != null);
    if (both.length < 3) return `<div class="pf-empty">Not enough voters yet.</div>`;
    const keepX = _pfFence(both.map(v => v[mx.k])), keepY = _pfFence(both.map(v => v[my.k]));
    const pts = both.filter(v => keepX(v[mx.k]) && keepY(v[my.k]));
    const ref = m => m.k === "lean" && M.data.consLean != null ? { at: M.data.consLean, label: "Poll consensus" } : m.zero ? { at: 0, label: m.zero } : null;
    const rx = ref(mx), ry = ref(my);
    const xs = pts.map(v => v[mx.k]), ys = pts.map(v => v[my.k]);
    const padX = (Math.max(...xs) - Math.min(...xs)) * 0.05 || 0.1, padY = (Math.max(...ys) - Math.min(...ys)) * 0.12 || 0.1;
    const x0 = Math.min(...xs) - padX, x1 = Math.max(...xs) + padX, y0 = Math.min(...ys) - padY, y1 = Math.max(...ys) + padY;
    const X = _pfScale(x0, x1, mg.l, W - mg.r), Y = _pfScale(y0, y1, H - mg.b, mg.t);
    const xMed = _pfMedian(both.map(v => v[mx.k])), yMed = _pfMedian(both.map(v => v[my.k]));
    const tick = t => String(+t.toFixed(3)).replace("-", "−");
    const val = (m, v) => `${m.short} ${m.fmt(v[m.k])}${m.unit ? " " + m.unit : ""}`;
    let s = `<svg class="pf-compass-svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`;
    for (const t of _pfTicks(y0, y1, 5)) s += `<line class="pf-grid" x1="${mg.l}" x2="${W - mg.r}" y1="${Y(t)}" y2="${Y(t)}"/><text class="pf-tick" x="${mg.l - 6}" y="${Y(t) + 4}" text-anchor="end">${tick(t)}</text>`;
    for (const t of _pfTicks(x0, x1, 8)) s += `<text class="pf-tick" x="${X(t)}" y="${H - mg.b + 15}" text-anchor="middle">${tick(t)}</text>`;
    s += `<line class="pf-axis" x1="${mg.l}" x2="${W - mg.r}" y1="${H - mg.b}" y2="${H - mg.b}"/>`;
    const lean = mx.k === "lean";
    s += `<text class="pf-end${lean ? " pf-end-bpi" : ""}" x="${mg.l}" y="${H - 5}">← ${esc(mx.lo)}</text>`;
    s += `<text class="pf-end${lean ? " pf-end-sor" : ""}" x="${W - mg.r}" y="${H - 5}" text-anchor="end">${esc(mx.hi)} →</text>`;
    s += `<text class="pf-tick vp-axis-y" x="${mg.l - 6}" y="${mg.t - 10}" text-anchor="start">↑ ${esc(my.hi)}</text>`;
    if (rx && rx.at > x0 && rx.at < x1)
        s += `<line class="pf-refline" x1="${X(rx.at)}" x2="${X(rx.at)}" y1="${mg.t}" y2="${H - mg.b}"/><text class="pf-tick pf-halo" x="${X(rx.at) + 5}" y="${H - mg.b - 18}">${esc(rx.label)}</text>`;
    const medUp = !(ry && ry.at > y0 && ry.at < y1) || Math.abs(Y(ry.at) - Y(yMed)) >= 14;
    if (ry && ry.at > y0 && ry.at < y1)
        s += `<line class="pf-refline" x1="${mg.l}" x2="${W - mg.r}" y1="${Y(ry.at)}" y2="${Y(ry.at)}"/><text class="pf-tick pf-halo" x="${W - mg.r}" y="${Y(ry.at) + (medUp ? -5 : 13)}" text-anchor="end">${esc(ry.label)}</text>`;
    s += `<line class="pf-medline" x1="${X(xMed)}" x2="${X(xMed)}" y1="${mg.t}" y2="${H - mg.b}"><title>Field median ${esc(mx.short)}: ${mx.fmt(xMed)}</title></line>`;
    s += `<line class="pf-medline" x1="${mg.l}" x2="${W - mg.r}" y1="${Y(yMed)}" y2="${Y(yMed)}"><title>Field median ${esc(my.short)}: ${my.fmt(yMed)}</title></line>`;
    s += `<text class="pf-tick pf-halo" x="${W - mg.r}" y="${Y(yMed) - 5}" text-anchor="end">Field median</text>`;
    const quads = map.quads;
    const qx = [mg.l + 6, W - mg.r - 6], qy = [mg.t + 12, H - mg.b - 6];
    quads.forEach((q, i) => s += `<text class="pf-tick pf-halo vp-quad" x="${qx[i % 2]}" y="${qy[i >> 1]}" text-anchor="${i % 2 ? "end" : "start"}">${esc(q)}</text>`);
    const tagged = tags.filter(t => t.v && t.v[mx.k] != null && t.v[my.k] != null).map(t => {
        const v = t.v, off = !keepX(v[mx.k]) || !keepY(v[my.k]);
        return { ...t, off, x: Math.min(W - mg.r, Math.max(mg.l, X(v[mx.k]))), y: Math.min(H - mg.b, Math.max(mg.t, Y(v[my.k]))),
            title: `${v.name}: ${val(mx, v)}, ${val(my, v)}${off ? " (off scale)" : ""}`,
            text: `${v.name}: ${mx.fmt(v[mx.k])}, ${my.fmt(v[my.k])}` };
    });
    const skip = new Set(tags.map(t => t.v));
    s += _vpVoterCodes(pts.filter(v => !skip.has(v)).map(v => ({ v, x: X(v[mx.k]), y: Y(v[my.k]),
        title: `${v.name}: ${val(mx, v)}, ${val(my, v)}` })), tagged, W);
    return s + `</svg>`;
}

// Homer map: a beeswarm of every voter with a Homer value, each drawn as their flair logo (the
// profile's season flair, else the table's) at their value, with a line at 0 (the poll) and a dashed
// field median. Logos go left to right, each at the free spot nearest the centre line. Clicking a
// logo tags the voter (ring + name); Zoom hides outliers (a tagged one sits at the edge, faded).
function _vpHomerSvg(M, W, tags) {
    const esc = _pfEsc, m = M.metrics.find(x => x.k === "homer");
    const all = M.data.voters.filter(v => v.homer != null);
    if (all.length < 3) return `<div class="pf-empty">Not enough voters yet.</div>`;
    const keep = _pfFence(all.map(v => v.homer));
    const pts = all.filter(v => keep(v.homer));
    const L = W < 560 ? 16 : 20, D = L + 2;          // logo size; centre-to-centre gap
    const mg = { l: 14, r: 14, t: 26, b: 36 };
    const xs = pts.map(v => v.homer);
    const lo = Math.min(0, ...xs), hi = Math.max(0, ...xs), pad = (hi - lo) * 0.04 || 0.5;
    const X = _pfScale(lo - pad, hi + pad, mg.l + L / 2, W - mg.r - L / 2);
    const placed = [];
    [...pts].sort((a, b) => a.homer - b.homer || a.name.localeCompare(b.name)).forEach(v => {
        const x = X(v.homer), near = placed.filter(p => Math.abs(p.x - x) < D);
        const free = y => near.every(p => (p.x - x) ** 2 + (p.y - y) ** 2 >= D * D - 0.01);
        const cands = [0, ...near.flatMap(p => { const h = Math.sqrt(D * D - (p.x - x) ** 2); return [p.y + h, p.y - h]; })]
            .sort((a, b) => Math.abs(a) - Math.abs(b) || a - b);
        placed.push({ v, x, y: cands.find(free) ?? 0 });
    });
    const reach = Math.max(0, ...placed.map(p => Math.abs(p.y)));
    const H = Math.round(Math.max(150, mg.t + 2 * reach + L + 16 + mg.b));
    const mid = mg.t + (H - mg.t - mg.b) / 2;
    const tick = t => (t > 0 ? "+" : "") + String(+t.toFixed(3)).replace("-", "−");
    const med = _pfMedian(all.map(v => v.homer));
    let s = `<svg class="vp-homer-svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`;
    for (const t of _pfTicks(lo - pad, hi + pad, 8)) s += `<text class="pf-tick" x="${X(t)}" y="${H - mg.b + 15}" text-anchor="middle">${tick(t)}</text>`;
    s += `<line class="pf-axis" x1="${mg.l}" x2="${W - mg.r}" y1="${H - mg.b}" y2="${H - mg.b}"/>`;
    s += `<text class="pf-end" x="${mg.l}" y="${H - 5}">← ${esc(m.lo)}</text>`;
    s += `<text class="pf-end" x="${W - mg.r}" y="${H - 5}" text-anchor="end">${esc(m.hi)} →</text>`;
    // The poll's line and the field median, each labelled on the side away from the other
    const right = med >= 0;
    s += `<line class="pf-refline" x1="${X(0)}" x2="${X(0)}" y1="${mg.t - 4}" y2="${H - mg.b}"/>`
        + `<text class="pf-tick pf-halo" x="${X(0) + (right ? -5 : 5)}" y="${mg.t - 10}" text-anchor="${right ? "end" : "start"}">${esc(m.zero)}</text>`;
    s += `<line class="pf-medline" x1="${X(med)}" x2="${X(med)}" y1="${mg.t - 4}" y2="${H - mg.b}"><title>Field median: ${m.fmt(med)}</title></line>`
        + `<text class="pf-tick pf-halo" x="${X(med) + (right ? 5 : -5)}" y="${mg.t - 10}" text-anchor="${right ? "start" : "end"}">Field median</text>`;
    const flair = v => v.flair || M.find(v.name)?.flair || null;
    const tip = v => {
        const parts = [v.homerTeam != null ? `own team ${m.fmt(v.homerTeam)}` : "",
            v.homerConf != null ? `${v.flairConf || "conference"} ${m.fmt(v.homerConf)}` : ""].filter(Boolean);
        return `${v.name}: ${m.fmt(v.homer)}${parts.length ? ` (${parts.join(", ")})` : ""}`;
    };
    const mark = (v, x, y, cls, attr) => {
        const f = flair(v);
        return `<g class="vp-homer-pt${cls}" ${attr}><title>${esc(tip(v))}</title>`
            + `<circle class="vp-homer-disc" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${L / 2 + 1}"/>`
            + (f ? `<image href="${logoSrc(f)}" x="${(x - L / 2).toFixed(1)}" y="${(y - L / 2).toFixed(1)}" width="${L}" height="${L}"/>`
                : `<circle class="pf-dot" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.5"/>`) + `</g>`;
    };
    const tagged = tags.filter(t => t.v && t.v.homer != null);
    const skip = new Set(tagged.map(t => t.v));
    placed.forEach(p => { if (!skip.has(p.v)) s += mark(p.v, p.x, mid + p.y, "", `data-pf-compare="${esc(p.v.name)}"`); });
    tagged.forEach(t => {
        const p = placed.find(q => q.v === t.v);
        const x = p ? p.x : Math.min(W - mg.r - L / 2, Math.max(mg.l + L / 2, X(t.v.homer))), y = mid + (p ? p.y : 0);
        const attr = `${t.clear || "data-pf-compare"}=""`, cls = ` vp-homer-on${p ? "" : " vp-homer-off"}${t.cls ? " " + t.cls : ""}`;
        const w = _pfTextW(t.v.name) * 1.25 + 4, tx = Math.min(W - w / 2 - 1, Math.max(w / 2 + 1, x));
        s += mark(t.v, x, y, cls, attr).replace("</g>", `<circle class="vp-homer-ring" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${L / 2 + 3}"/>`
            + `<text class="vp-homer-name pf-halo" x="${tx.toFixed(1)}" y="${(y - L / 2 - 6).toFixed(1)}" text-anchor="middle">${esc(t.v.name)}</text></g>`);
    });
    const missing = M.data.voters.length - all.length;
    return s + `</svg>` + (missing ? `<div class="pf-cap">Not shown: ${missing} voter${missing === 1 ? " whose" : "s whose"} teams were never near the top 25.</div>` : "");
}

// Voters page Zoom glyph, between − and +: ten fixed dots and a dashed fence ring that shrinks
// with the outlier level; dots outside the ring fade. Radii are in the 32×32 viewBox, level 0 = the ring at the edge.
const VP_ZOOM_RADII = [14, 10.4, 7.5, 5];
const VP_ZOOM_DOTS = [[0, 0], [3, -2], [-3, 2], [-2, -4], [5, 3], [-6, -1], [1, 7], [8, -6], [-9, 6], [10, 4]];
let _vpZoomShown = null;   // level the glyph last showed (animates from it on the next render)
const _vpZoomTip = level => level ? `Hiding ${_pfOutlierSd(level)}+ SD` : "All voters";
function _vpZoomGlyph(level) {
    const dots = VP_ZOOM_DOTS.map(([dx, dy]) => `<circle class="vp-zoom-dot" cx="${16 + dx}" cy="${16 + dy}" r="1.6"></circle>`).join("");
    const svg = `<svg class="vp-zoom-glyph" width="32" height="32" viewBox="0 0 32 32" role="img"><title></title>${dots}` +
        `<circle class="vp-zoom-fence" cx="16" cy="16" r="14" vector-effect="non-scaling-stroke"></circle></svg>`;
    const tmp = document.createElement("span");
    tmp.innerHTML = svg;
    _vpZoomGlyphSet(tmp.firstChild, level);
    return tmp.innerHTML;
}
function _vpZoomGlyphSet(svg, level) {
    const r = VP_ZOOM_RADII[level], tip = _vpZoomTip(level);
    svg.setAttribute("aria-label", tip);
    svg.querySelector("title").textContent = tip;
    const fence = svg.querySelector(".vp-zoom-fence");
    fence.style.transform = `scale(${(r / VP_ZOOM_RADII[0]).toFixed(3)})`;
    fence.classList.toggle("vp-zoom-off", !level);
    svg.querySelectorAll(".vp-zoom-dot").forEach((c, i) => c.classList.toggle("vp-zoom-out", Math.hypot(...VP_ZOOM_DOTS[i]) >= r));
}

// The Find a voter box: one element for the page's life, moved into each render (re-rendering a
// focused text box loses the caret; see Safari AutoFill and text boxes). Typing re-renders the
// table body only; Enter tags the first match and opens its row.
function _vpSearchForm() {
    let f = _votersPage.searchForm;
    if (!f) {
        f = document.createElement("form");
        f.className = "input-form vp-search";
        f.setAttribute("role", "search");
        f.innerHTML = `<input type="search" placeholder="Find a voter" aria-label="Find a voter" autocomplete="off" spellcheck="false">`;
        const input = f.querySelector("input");
        input.addEventListener("input", () => { _votersPage.query = input.value.trim(); _vpRenderBody(); _vpHoldHeight(); });
        f.addEventListener("submit", e => {
            e.preventDefault();
            const M = _votersPage.model, r = M && _vpFilteredRows(M)[0];
            if (!r) return;
            _votersPage.focus = r.name;
            _votersPage.open.add(r.name);
            renderVotersPage();
            input.focus();
        });
        _votersPage.searchForm = f;
    }
    const input = f.querySelector("input");
    if (input.value.trim() !== _votersPage.query) input.value = _votersPage.query;
    return f;
}

// Searching narrows the table: keep the window at the height it had without a search (listH,
// measured after each unsearched render of the list) so it doesn't shrink and jump around.
function _vpHoldHeight() {
    const S = _votersPage, box = document.getElementById("season-stats-box");
    const listing = S.page !== "maps" && S.view === "list" && !!_vpOpen();
    box.style.minHeight = "";
    if (!listing) return;
    if (!S.query) S.listH = parseFloat(getComputedStyle(box).height);
    else if (S.listH) box.style.minHeight = `${S.listH}px`;
}

function _vpRenderBody() {
    const table = _vpOpen(), M = _votersPage.model;
    const t = table?.querySelector(".vp-table");
    if (!t || !M) return;
    t.querySelector("tbody").outerHTML = _vpBodyHtml(M);
    _vpFillDetails(t);
    initRecordsLogos(t);
}

function renderVotersPage() {
    const table = _vpOpen();
    if (!table) return;
    const S = _votersPage, esc = _pfEsc;
    const M = S.model = _vpModel();
    const focus = M.find(S.focus);
    if (!focus) S.focus = null;
    const found = S.page === "list" && S.view === "list" ? M.find(S.find) : null;
    S.find = null;
    if (found) S.open.add(found.name);
    let cmp = focus ? M.find(S.cmp) : null;
    if (!cmp || cmp === focus) { S.cmp = null; cmp = null; }
    if (S.view === "compare" && !cmp) S.view = "list";
    if (S.page === "maps" && S.view === "compare") S.view = "list";
    // Maps this season can draw; a saved one it can't (Résumé vs predictive before 2027) falls back
    // to the first for now, without changing the saved choice
    const maps = VP_MAPS.filter(m => !m.lean || M.hasLean);
    const mapDef = maps.find(m => m.k === S.map) || maps[0];
    if (!["name", "polls", "fav", "hate", ...M.metrics.map(m => m.k)].includes(S.sort)) { S.sort = "name"; S.dir = "asc"; }

    const lvl = _profile.outlierLevel;
    const zoomBtn = (step, sym, dir, off) => `<button type="button" class="vp-zoom-btn" data-pf-outliers="${lvl + step}" data-vp-zoom="${dir}" aria-label="Zoom ${dir}"${off ? " disabled" : ""}>${sym}</button>`;
    // The glyph is drawn at the level it showed last, then moved to the new one below, so the fence animates
    const outlierToggle = `<span class="vp-zoom" role="group" aria-label="Zoom">${zoomBtn(-1, "−", "out", lvl === 0)}${_vpZoomGlyph(_vpZoomShown ?? lvl)}${zoomBtn(1, "+", "in", lvl === PF_OUTLIER_MAX_LEVEL)}</span>`;
    // Tagged / compared voters + the Zoom − / + sit at the right end of the window title (outside the view, so they get the click handler too)
    const title = document.getElementById("season-stats-title");
    title.querySelector(".vp-title-controls")?.remove();
    const controls = document.createElement("span");
    controls.className = "records-title-note vp-title-controls";
    controls.innerHTML = (focus ? `<span>Tagged: ${_vpNameBtn(focus.name)} <button type="button" class="pf-link" data-pf-compare="" aria-label="Untag">✕</button></span>` : "")
        + (cmp ? `<span>vs ${_vpNameBtn(cmp.name)} <button type="button" class="pf-link" data-vp-cmp="" aria-label="Stop comparing">✕</button></span>` : "")
        + outlierToggle;
    title.appendChild(controls);
    const glyph = controls.querySelector(".vp-zoom-glyph");
    if (_vpZoomShown !== null && _vpZoomShown !== lvl) glyph.getBoundingClientRect();   // commit the old state so the change transitions
    _vpZoomGlyphSet(glyph, lvl);
    _vpZoomShown = lvl;

    let html;
    if (S.page === "maps") {
        // Voter Maps page (Menu › Stats › Voter Maps): the picked map, then the field by week
        const tab = m => `<button type="button" data-vp-map="${m.k}" aria-pressed="${m === mapDef}">${esc(m.label)}</button>`;
        const legend = poll => `<div class="pf-legend"><span><i class="vp-sw-med"></i>Field median</span><span><i class="vp-sw-band"></i>Middle 50%</span><span><i class="vp-sw-band vp-sw-outer"></i>10th–90th</span>`
            + (poll ? `<span><i class="vp-sw-poll"></i>The poll</span>` : "") + (focus ? `<span><i class="pf-sw-line"></i>${esc(focus.name)}</span>` : "") + `</div>`;
        html = `<div class="vp-map-head"><span class="pf-sub">Voter map</span><span class="pf-seg" role="group" aria-label="Map">${maps.map(tab).join("")}</span></div>`
            + `<div class="pf-cap vp-map-note">${esc(mapDef.note)}</div><div class="vp-map"></div>`
            + `<div class="pf-sub">Consensus Distance by Week</div>${legend(false)}<div class="vp-field" data-vp-field="dist"></div>`
            + (M.hasLean ? `<div class="pf-sub">Lean by Week</div>${legend(true)}<div class="vp-field" data-vp-field="lean"></div>` : "");
    } else if (S.view === "compare") html = _vpCompareHtml(M, focus, cmp);
    else {
        const n = { all: M.rows.length, active: M.rows.filter(r => _vpIsActive(M, r)).length,
            vets: M.rows.filter(r => RANKING_TENURE.Veterans.test(r.career)).length };
        const chip = (k, label) => `<button type="button" data-vp-filter="${k}" aria-pressed="${S.filter === k}">${label} ${n[k]}</button>`;
        const notes = [M.unprofiled ? `${M.unprofiled} more voter${M.unprofiled === 1 ? " has" : "s have"} fewer than ${M.data.minBallots} ballots` : "",
            M.lowSample != null ? `faded rows have ${M.lowSample}` : ""].filter(Boolean).join(" · ");
        html = `<div class="vp-bar"><span class="vp-search-slot"></span><span class="pf-seg" role="group" aria-label="Show">${chip("active", "Active")}${chip("vets", "Veterans")}${chip("all", "All")}</span></div>`
            + `<div class="vp-table-wrap"><table class="pf-table vp-table">${_vpTableHeadHtml(M)}${_vpBodyHtml(M)}</table></div>`
            + (notes ? `<div class="pf-cap">${notes[0].toUpperCase()}${notes.slice(1)}.</div>` : "");
    }

    const box = document.getElementById("season-stats-box"), scroll = box.scrollTop;
    const searchFocused = document.activeElement === S.searchForm?.querySelector("input");
    const view = document.createElement("div");
    view.className = "pf-view vp-view";
    view.innerHTML = html;
    view.querySelector(".vp-search-slot")?.replaceWith(_vpSearchForm());
    table.innerHTML = "";
    table.appendChild(view);
    if (searchFocused) S.searchForm.querySelector("input").focus();
    _vpHoldHeight();

    const mapEl = view.querySelector(".vp-map");
    if (mapEl) {
        const W = Math.max(300, mapEl.clientWidth);
        const tags = [focus && { v: focus.v }, cmp && { v: cmp.v, cls: "vp-voter-cmp", clear: "data-vp-cmp" }].filter(Boolean);
        mapEl.innerHTML = mapDef.homer ? _vpHomerSvg(M, W, tags) : _vpMapSvg(M, mapDef, W, tags);
    }
    view.querySelectorAll(".vp-field").forEach(field => {
        const lean = field.dataset.vpField === "lean";
        field.innerHTML = _vpFieldSvg(M.data, focus?.v, Math.max(260, field.clientWidth), lean ? 190 : 204, VP_FIELD_WEEKS, lean ? VP_FIELD_LEAN : VP_FIELD_DIST);
    });
    _vpFillDetails(view);
    if (S.view === "compare" && S.page !== "maps") {
        view.querySelectorAll(".vp-x-plot").forEach(host => {
            const mm = M.metrics.find(x => x.k === host.dataset.k);
            host.innerHTML = _pfStripSvg(mm, M.data.voters, focus.v, mm.k === "lean" ? M.data.consLean ?? null : null, Math.max(160, host.clientWidth), cmp.v);
        });
    }
    // Restore the scroll only once the charts are back: before that the page is shorter
    // and the browser clamps it (tagging a voter jumped the window)
    box.scrollTop = scroll;
    if (found) {
        const tr = [...view.querySelectorAll("tr.vp-row")].find(t => t.dataset.vpRow === found.name);
        if (tr) {
            box.scrollTop += tr.getBoundingClientRect().top - box.getBoundingClientRect().top - 48;
            tr.classList.add("records-found");
        }
    }
    initRecordsLogos(view);

    const onClick = e => {
        const zoomBtn = e.target.closest("[data-pf-outliers]");
        if (zoomBtn) {
            const dir = zoomBtn.dataset.vpZoom, hadFocus = document.activeElement === zoomBtn;
            _profile.outlierLevel = +zoomBtn.dataset.pfOutliers;
            localStorage.setItem("pfHideOutliers", String(_profile.outlierLevel));
            renderVotersPage();
            // The controls are rebuilt: keep keyboard focus on the same button (or its partner once this one hits the end)
            if (hadFocus) {
                const btns = [...document.querySelectorAll("#season-stats-title .vp-zoom-btn")].filter(b => !b.disabled);
                (btns.find(b => b.dataset.vpZoom === dir) || btns[0])?.focus();
            }
            return;
        }
        const t = e.target.closest("[data-vp-sort], [data-vp-open], [data-vp-hist], [data-vp-cmp], [data-vp-tag], [data-pf-compare], [data-vp-more], [data-vp-filter], [data-vp-view], [data-vp-map], [data-vp-row]");
        if (!t) return;
        const d = t.dataset;
        if (d.vpSort != null) {
            const k = d.vpSort;
            if (k === S.sort) S.dir = S.dir === "asc" ? "desc" : "asc";
            else { S.sort = k; S.dir = k === "name" || k === "dist" ? "asc" : "desc"; }
        } else if (d.vpOpen != null) {
            showVoterProfile(d.vpOpen);
            document.getElementById("voter-history-box").scrollTop = 0;
            return;
        } else if (d.vpHist != null) {
            showVoterHistory(d.vpHist);
            document.getElementById("voter-history-box").scrollTop = 0;
            return;
        } else if (d.vpCmp != null) {
            S.cmp = d.vpCmp || null;
            S.view = S.cmp ? "compare" : "list";
            if (S.cmp) box.scrollTop = 0;
        } else if (d.vpTag != null) {
            S.focus = d.vpTag === S.focus ? null : d.vpTag;
        } else if (d.pfCompare != null) {
            const n = d.pfCompare;
            S.focus = n && n !== S.focus ? n : null;
        } else if (d.vpMore != null) {
            S.more = !S.more;
        } else if (d.vpFilter != null) {
            S.filter = d.vpFilter;
        } else if (d.vpView != null) {
            S.view = d.vpView;
        } else if (d.vpMap != null) {
            const hadFocus = document.activeElement === t;
            S.map = d.vpMap;
            localStorage.setItem("vpMap", S.map);
            renderVotersPage();
            if (hadFocus) document.querySelector(`#season-stats-table [data-vp-map="${S.map}"]`)?.focus();
            return;
        } else if (d.vpRow != null) {
            const n = d.vpRow;
            if (S.open.has(n)) S.open.delete(n); else S.open.add(n);
        }
        renderVotersPage();
    };
    view.addEventListener("click", onClick);
    controls.addEventListener("click", onClick);
}

// Polls in a full season (Pre-Season + weeks 2–21): the Voter Maps charts' fixed x-axis length.
const VP_FIELD_WEEKS = 21;
// What a by-poll chart draws: i = the index in each voter's weekly rows, field = the median by
// week, poll = the published poll's own value by week (a diamond per poll), signed = centred on 0
// with BPI / SOR end labels (lean) instead of starting at 0 (distance).
const VP_FIELD_DIST = { i: 1, field: "fieldDist", fmt: v => _pfDistFmt(+v.toFixed(1)) };
const VP_FIELD_LEAN = { i: 2, field: "fieldLean", poll: "pollLean", signed: true, fmt: v => _pfSigned(v, 2) };

// The field by poll: median (data[spec.field]) with the profiled voters' 25–75% and 10–90% bands;
// focus = a voter drawn as a line; spec.poll adds the poll's own value. The x-axis spans at
// least minSlots polls (Voter Maps passes a full season, VP_FIELD_WEEKS, so a season in
// progress fills in left to right and the distance and lean charts line up).
function _vpFieldSvg(data, focus, W, H = 204, minSlots = 0, spec = VP_FIELD_DIST) {
    const esc = _pfEsc, mg = { l: 32, r: 12, t: spec.signed ? 22 : 12, b: 28 };
    const weeks = data.weeks, field = data[spec.field] || {}, poll = spec.poll ? data[spec.poll] || {} : {};
    const q = weeks.map(w => {
        const xs = data.voters.map(v => v.weekly.find(r => r[0] === w)?.[spec.i]).filter(x => x != null).sort((a, b) => a - b);
        return { n: xs.length, p10: _vpQuantile(xs, 0.1), p25: _vpQuantile(xs, 0.25), p75: _vpQuantile(xs, 0.75), p90: _vpQuantile(xs, 0.9) };
    });
    const mine = Object.fromEntries((focus?.weekly || []).filter(r => r[spec.i] != null).map(r => [r[0], r[spec.i]]));
    const vals = [...q.flatMap(r => [r.p10, r.p90]), ...Object.values(field), ...Object.values(poll), ...Object.values(mine)].filter(x => x != null);
    if (!vals.length) return "";
    let y0 = 0, y1 = Math.max(...vals) * 1.1;
    if (spec.signed) {
        const lo = Math.min(0, ...vals), hi = Math.max(0, ...vals), pad = (hi - lo) * 0.1 || 0.1;
        y0 = lo - pad; y1 = hi + pad;
    }
    const tick = t => spec.signed ? (t > 0 ? "+" : "") + String(+t.toFixed(3)).replace("-", "−") : t;
    const slots = Math.max(minSlots, weeks.length);
    const X = _pfScale(0, Math.max(1, slots - 1), mg.l, W - mg.r), Y = _pfScale(y0, y1, H - mg.b, mg.t);
    let s = `<svg class="pf-weekly-svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`;
    for (const t of _pfTicks(y0, y1, 4)) s += `<line class="pf-grid" x1="${mg.l}" x2="${W - mg.r}" y1="${Y(t)}" y2="${Y(t)}"/><text class="pf-tick" x="${mg.l - 6}" y="${Y(t) + 4}" text-anchor="end">${tick(t)}</text>`;
    const every = Math.max(1, Math.ceil(slots / Math.max(2, Math.floor((W - mg.l - mg.r) / 34))));
    const lastLabel = weeks.length ? parseInt(_pfWeekLabel(data.season, weeks[weeks.length - 1])) : 0;
    for (let i = 0; i < slots; i++) {
        // Future slots continue the numbering from the latest poll's label
        const label = i < weeks.length ? _pfWeekLabel(data.season, weeks[i]) : String((lastLabel || weeks.length) + i - weeks.length + 1);
        if (i % every === 0 || i === slots - 1) s += `<text class="pf-tick" x="${X(i)}" y="${H - mg.b + 15}" text-anchor="middle">${label}</text>`;
    }
    s += `<line class="pf-axis" x1="${mg.l}" x2="${W - mg.r}" y1="${H - mg.b}" y2="${H - mg.b}"/>`;
    if (spec.signed) {
        s += `<text class="pf-tick vp-axis-y pf-end-sor" x="${mg.l - 6}" y="${mg.t - 10}">↑ Closer to SOR</text>`;
        s += `<text class="pf-tick vp-axis-y pf-end-bpi pf-halo" x="${mg.l + 4}" y="${H - mg.b - 6}">↓ Closer to BPI</text>`;
    }
    const band = (a, b, cls) => {
        const idx = q.map((r, i) => r[a] != null ? i : null).filter(i => i != null);
        if (!idx.length) return "";
        const top = idx.map(i => `${X(i).toFixed(1)} ${Y(q[i][b]).toFixed(1)}`);
        const bot = idx.reverse().map(i => `${X(i).toFixed(1)} ${Y(q[i][a]).toFixed(1)}`);
        return `<path class="${cls}" d="M${[...top, ...bot].join("L")}Z"/>`;
    };
    s += band("p10", "p90", "vp-band-outer") + band("p25", "p75", "vp-band-inner");
    const line = (vals, cls) => {
        let d = "", prev = false;
        weeks.forEach((w, i) => {
            if (vals[w] != null) { d += (prev ? "L" : "M") + X(i).toFixed(1) + " " + Y(vals[w]).toFixed(1); prev = true; }
            else prev = false;
        });
        return d ? `<path class="${cls}" d="${d}"/>` : "";
    };
    const med = weeks.map((w, i) => field[w] != null ? `${X(i).toFixed(1)} ${Y(field[w]).toFixed(1)}` : null).filter(Boolean);
    if (med.length) s += `<path class="vp-med-line" d="M${med.join("L")}"/>`;
    if (spec.poll) {
        s += line(poll, "vp-poll-line");
        weeks.forEach((w, i) => {
            if (poll[w] == null) return;
            const cx = X(i), cy = Y(poll[w]);
            s += `<path class="pf-ref" d="M${cx.toFixed(1)} ${(cy - 4.5).toFixed(1)}L${(cx + 4.5).toFixed(1)} ${cy.toFixed(1)}L${cx.toFixed(1)} ${(cy + 4.5).toFixed(1)}L${(cx - 4.5).toFixed(1)} ${cy.toFixed(1)}Z"/>`;
        });
    }
    s += line(mine, "pf-me-line");
    const half = (W - mg.l - mg.r) / Math.max(1, slots - 1) / 2, to = spec.signed ? " to " : "–";
    weeks.forEach((w, i) => {
        const r = q[i], f = v => v == null ? "—" : spec.fmt(v);
        if (!r.n && field[w] == null && poll[w] == null) return;
        const label = `Week ${_pfWeekLabel(data.season, w)}: median ${f(field[w])}, middle 50% ${f(r.p25)}${to}${f(r.p75)}, 10th–90th ${f(r.p10)}${to}${f(r.p90)}`
            + (spec.poll ? `, poll ${f(poll[w])}` : "")
            + (focus ? `; ${esc(focus.name)} ${mine[w] != null ? spec.fmt(mine[w]) : "no ballot"}` : "");
        if (mine[w] != null) s += `<circle class="pf-me-pt" cx="${X(i).toFixed(1)}" cy="${Y(mine[w]).toFixed(1)}" r="4"/>`;
        s += `<rect class="pf-hit pf-hit-quiet" x="${(X(i) - half).toFixed(1)}" y="${mg.t}" width="${(2 * half).toFixed(1)}" height="${H - mg.t - mg.b}"><title>${label}</title></rect>`;
    });
    return s + `</svg>`;
}

let _vpResizeRaf = 0;
window.addEventListener("resize", () => {
    if (!_vpOpen()) return;
    cancelAnimationFrame(_vpResizeRaf);
    _vpResizeRaf = requestAnimationFrame(renderVotersPage);
});

let _pfResizeRaf = 0;
window.addEventListener("resize", () => {
    const modal = document.getElementById("voter-history-modal");
    if (!modal?.classList.contains("open") || modal.dataset.chartType !== "profile") return;
    cancelAnimationFrame(_pfResizeRaf);
    _pfResizeRaf = requestAnimationFrame(() => showVoterProfile());
});


function bindTeamLogos(root) {
    (root || document).querySelectorAll(".team-logo").forEach(logo => {
        if (logo.dataset.bound) return;
        logo.dataset.bound = "1";
        logo.addEventListener("click", (e) => {
            if (e.altKey) {
                e.stopPropagation();
                e.preventDefault();
                showTeamSeasonDotPlot(logo.dataset.team);
                return;
            }
            if (e.shiftKey) {
                e.stopPropagation();
                const team = logo.dataset.team;
                const row = logo.closest(".voter-row, .overall-row");
                const username = row ? getVoterName(row) : null;
                showTeamRankChart(team, username);
                return;
            }
            const team = logo.dataset.team;
            toggleTeamHighlight(team);
        });
    });
}

function bindRankHeaders() {
    const activeTab = document.querySelector(".week-tab.active");
    if (!activeTab) return;
    const block = document.getElementById(activeTab.dataset.week);
    if (!block) return;
    const officialSection = block.querySelectorAll(".ballot-section")[0];
    if (!officialSection) return;
    officialSection.querySelectorAll("thead .rank-header-num").forEach((span, i) => {
        if (span.dataset.rankBound) return;
        span.dataset.rankBound = "1";
        const rank = i + 1;
        span.addEventListener("click", () => {
            const aggSection = block.querySelectorAll(".ballot-section")[2];
            if (!aggSection) return;
            const aggRow = aggSection.querySelector(".voter-row:not(.row-weighted-ranking)");
            if (!aggRow) return;
            const logo = aggRow.querySelectorAll("td.logo-cell")[rank - 1]?.querySelector(".team-logo");
            if (!logo) return;
            const team = logo.dataset.team;
            toggleTeamHighlight(team);
        });
    });
}

function showTeamRankChart(team, username) {
    const isAp = _apCurrentYear !== null;
    const allTabsSorted = isAp ? getSortedApTabs() : getSortedTabs();

    // Build ballot data for all weeks (works for all row types)
    const mergedData = username ? buildSeasonDataForUser(username, allTabsSorted) : {};

    // Current year's weeks in chronological order
    const activeTab = document.querySelector(".week-tab.active");
    const currentYear = isAp ? _apCurrentYear : (activeTab?.dataset.year || allTabsSorted[0]?.dataset.year);
    const yearTabs = allTabsSorted.filter(t => t.dataset.year === currentYear).reverse();

    // Build data points: rank per week (null = not ranked, hasBallot = submitted a ballot that week)
    const dataPoints = yearTabs.map(tab => {
        const weekId = tab.dataset.week;
        const weekNum = parseInt(tab.dataset.weeknum);
        let rank = null;
        const teams = username ? mergedData[weekId] : null;
        const hasBallot = !!teams;
        if (teams) {
            const idx = teams.indexOf(team);
            if (idx !== -1) rank = idx + 1;
        }
        return { weekNum, rank, hasBallot };
    });

    const modal = document.getElementById("voter-history-modal");
    const title = document.getElementById("voter-history-title");
    const table = document.getElementById("voter-history-table");
    table.classList.remove("week-stats-table");

    title.innerHTML = `<img class="logo" src="${logoSrc(team)}" style="height:22px;vertical-align:middle;margin-right:6px;">${formatTeamName(team)} — ${username || "Unknown"}`;
    table.innerHTML = "";
    table.style.cssText = "display:block; white-space:normal; width:100%;";

    // SVG chart
    const svgNS = SVG_NS;
    const W = 900, H = 500;
    const mL = 44, mR = 20, mT = 28, mB = 40;
    const cW = W - mL - mR, cH = H - mT - mB;

    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.style.cssText = "width:var(--stats-w);display:block;margin:0 auto;";

    const weeks = dataPoints.map(d => d.weekNum);
    const minW = Math.min(...weeks), maxW = Math.max(...weeks);
    const wRange = Math.max(maxW - minW, 1);
    const xPos = w => mL + ((w - minW) / wRange) * cW;
    const yPos = r => mT + ((r - 1) / 24) * cH;  // rank 1 at top

    const { axisColor, gridColor, borderColor, nrLineColor, nrTextColor, circleStroke } = svgColors();

    // Rank gridlines + y-axis labels
    [1, 5, 10, 15, 20, 25].forEach(r => {
        const y = yPos(r);
        const line = document.createElementNS(svgNS, "line");
        line.setAttribute("x1", mL); line.setAttribute("x2", mL + cW);
        line.setAttribute("y1", y); line.setAttribute("y2", y);
        line.setAttribute("stroke", gridColor); line.setAttribute("stroke-width", "1");
        svg.appendChild(line);
        const txt = document.createElementNS(svgNS, "text");
        txt.setAttribute("x", mL - 6); txt.setAttribute("y", y + 4);
        txt.setAttribute("text-anchor", "end"); txt.setAttribute("font-size", "11");
        txt.setAttribute("fill", axisColor);
        txt.textContent = r;
        svg.appendChild(txt);
    });

    // Chart border
    const border = document.createElementNS(svgNS, "rect");
    border.setAttribute("x", mL); border.setAttribute("y", mT);
    border.setAttribute("width", cW); border.setAttribute("height", cH);
    border.setAttribute("fill", "none"); border.setAttribute("stroke", borderColor);
    border.setAttribute("stroke-width", "1");
    svg.appendChild(border);

    // Y-axis label
    const yLbl = document.createElementNS(svgNS, "text");
    yLbl.setAttribute("x", 10); yLbl.setAttribute("y", mT + cH / 2);
    yLbl.setAttribute("text-anchor", "middle"); yLbl.setAttribute("font-size", "11");
    yLbl.setAttribute("fill", axisColor);
    yLbl.setAttribute("transform", `rotate(-90,10,${mT + cH / 2})`);
    yLbl.textContent = "Rank";
    svg.appendChild(yLbl);

    // X-axis ticks + week labels
    dataPoints.forEach(d => {
        const x = xPos(d.weekNum);
        const tick = document.createElementNS(svgNS, "line");
        tick.setAttribute("x1", x); tick.setAttribute("x2", x);
        tick.setAttribute("y1", mT + cH); tick.setAttribute("y2", mT + cH + 4);
        tick.setAttribute("stroke", axisColor);
        svg.appendChild(tick);
        const txt = document.createElementNS(svgNS, "text");
        txt.setAttribute("x", x); txt.setAttribute("y", mT + cH + 15);
        txt.setAttribute("text-anchor", "middle"); txt.setAttribute("font-size", "11");
        txt.setAttribute("fill", axisColor);
        txt.textContent = d.weekNum;
        svg.appendChild(txt);
    });

    // X-axis label
    const xLbl = document.createElementNS(svgNS, "text");
    xLbl.setAttribute("x", mL + cW / 2); xLbl.setAttribute("y", H - 4);
    xLbl.setAttribute("text-anchor", "middle"); xLbl.setAttribute("font-size", "11");
    xLbl.setAttribute("fill", axisColor);
    xLbl.textContent = "Week";
    svg.appendChild(xLbl);

    // Dashed vertical line for NR weeks (only when ballot was submitted but team not ranked)
    dataPoints.filter(d => d.rank === null && d.hasBallot).forEach(d => {
        const x = xPos(d.weekNum);
        const nrLine = document.createElementNS(svgNS, "line");
        nrLine.setAttribute("x1", x); nrLine.setAttribute("x2", x);
        nrLine.setAttribute("y1", mT); nrLine.setAttribute("y2", mT + cH);
        nrLine.setAttribute("stroke", nrLineColor); nrLine.setAttribute("stroke-width", "1");
        nrLine.setAttribute("stroke-dasharray", "3,3");
        svg.appendChild(nrLine);
        const nrTxt = document.createElementNS(svgNS, "text");
        nrTxt.setAttribute("x", x); nrTxt.setAttribute("y", mT + cH - 5);
        nrTxt.setAttribute("text-anchor", "middle"); nrTxt.setAttribute("font-size", "9");
        nrTxt.setAttribute("fill", nrTextColor);
        nrTxt.textContent = "NR";
        svg.appendChild(nrTxt);
    });

    // Line connecting ranked weeks
    const ranked = dataPoints.filter(d => d.rank !== null);
    if (ranked.length >= 2) {
        const poly = document.createElementNS(svgNS, "polyline");
        poly.setAttribute("points", ranked.map(d => `${xPos(d.weekNum)},${yPos(d.rank)}`).join(" "));
        poly.setAttribute("fill", "none"); poly.setAttribute("stroke", "#2277cc");
        poly.setAttribute("stroke-width", "2.5"); poly.setAttribute("stroke-linejoin", "round");
        poly.setAttribute("stroke-linecap", "round");
        svg.appendChild(poly);
    }

    // Data point circles + rank labels
    ranked.forEach(d => {
        const x = xPos(d.weekNum), y = yPos(d.rank);
        const circle = document.createElementNS(svgNS, "circle");
        circle.setAttribute("cx", x); circle.setAttribute("cy", y);
        circle.setAttribute("r", "5"); circle.setAttribute("fill", "#2277cc");
        circle.setAttribute("stroke", circleStroke); circle.setAttribute("stroke-width", "2");
        svg.appendChild(circle);
        const lbl = document.createElementNS(svgNS, "text");
        lbl.setAttribute("x", x); lbl.setAttribute("y", y - 9);
        lbl.setAttribute("text-anchor", "middle"); lbl.setAttribute("font-size", "11");
        lbl.setAttribute("fill", "#2277cc"); lbl.setAttribute("font-weight", "bold");
        lbl.textContent = d.rank;
        svg.appendChild(lbl);
    });

    // Message if never ranked
    if (ranked.length === 0) {
        const msg = document.createElementNS(svgNS, "text");
        msg.setAttribute("x", mL + cW / 2); msg.setAttribute("y", mT + cH / 2);
        msg.setAttribute("text-anchor", "middle"); msg.setAttribute("font-size", "14");
        msg.setAttribute("fill", "#999");
        msg.textContent = `${formatTeamName(team)} not ranked by ${username || "this voter"} this season`;
        svg.appendChild(msg);
    }

    table.appendChild(svg);
    modal.dataset.chartType = "teamrank";
    modal.classList.add("open");
}


function showTeamSeasonDotPlot(team, mode = "dots") {
    const isAp = _apCurrentYear !== null;
    const allTabsSorted = isAp ? getSortedApTabs() : getSortedTabs();
    const activeTab = document.querySelector(".week-tab.active");
    const currentYear = isAp ? _apCurrentYear : (activeTab?.dataset.year || allTabsSorted[0]?.dataset.year);
    if (!currentYear) return;

    // Chronological order (ascending weeknum)
    const yearTabs = allTabsSorted.filter(t => t.dataset.year === currentYear).reverse();
    if (yearTabs.length === 0) return;

    // For each week, collect per-rank voter lists for this team
    const weekData = yearTabs.map(tab => {
        const weekId = tab.dataset.week;
        const block = document.getElementById(weekId);
        const rankVoters = {};
        let totalBallots = 0;
        if (block) {
            const officialSection = block.querySelectorAll(".ballot-section")[0];
            if (officialSection) {
                const voterRows = Array.from(officialSection.querySelectorAll(".voter-row"))
                    .filter(r => getVoterName(r) !== "Official Overall");
                totalBallots = voterRows.length;
                voterRows.forEach(row => {
                    const voterName = getVoterName(row);
                    const teams = Array.from(row.querySelectorAll(".team-logo")).map(img => img.dataset.team);
                    const idx = teams.indexOf(team);
                    if (idx !== -1) {
                        const rank = idx + 1;
                        if (!rankVoters[rank]) rankVoters[rank] = [];
                        rankVoters[rank].push(voterName);
                    }
                });
            }
        }
        return {
            weekNum: parseInt(tab.dataset.weeknum),
            weekLabel: weekTextLabel(tab),
            displayNum: displayWeekNum(tab),
            rankVoters,
            totalBallots,
        };
    }).filter(w => w.totalBallots > 0);

    if (weekData.length === 0) return;

    const modal = document.getElementById("voter-history-modal");
    const title = document.getElementById("voter-history-title");
    const table = document.getElementById("voter-history-table");
    table.classList.remove("week-stats-table");

    title.innerHTML = `<img class="logo" src="${logoSrc(team)}" style="height:22px;vertical-align:middle;margin-right:6px;">${formatTeamName(team)} \u2013 ${currentYear} Season`;
    table.innerHTML = "";
    table.style.cssText = "display:block; white-space:normal; width:100%;";

    // Toggle buttons
    const escapedTeam = team.replace(/'/g, "\\'");
    const toggleDiv = document.createElement("div");
    toggleDiv.style.cssText = "text-align:center;margin-bottom:10px;";
    toggleDiv.innerHTML = `
        <button class="spread-toggle${mode === 'dots' ? ' active' : ''}"
                onclick="showTeamSeasonDotPlot('${escapedTeam}', 'dots')">Dot Plot</button>
        <button class="spread-toggle${mode === 'count' ? ' active' : ''}"
                onclick="showTeamSeasonDotPlot('${escapedTeam}', 'count')">Vote Count</button>`;
    table.appendChild(toggleDiv);

    const svgNS = SVG_NS;
    const W = 900, H = 460;
    const mL = 44, mR = 16, mT = 28, mB = 52;
    const cW = W - mL - mR, cH = H - mT - mB;

    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.style.cssText = "width:var(--stats-w);display:block;margin:0 auto;";

    const n = weekData.length;
    const slotW = cW / n;
    const xPos = i => mL + (i + 0.5) * slotW;
    const yPos = r => mT + ((r - 1) / 24) * cH;
    const maxR = Math.min(slotW * 0.46, 13);

    const { axisColor, gridColor, borderColor } = svgColors();
    const dotFill = "#4488cc";

    // Y gridlines + labels
    [1, 5, 10, 15, 20, 25].forEach(r => {
        const y = yPos(r);
        const line = document.createElementNS(svgNS, "line");
        line.setAttribute("x1", mL); line.setAttribute("x2", mL + cW);
        line.setAttribute("y1", y); line.setAttribute("y2", y);
        line.setAttribute("stroke", gridColor);
        line.setAttribute("stroke-width", "1");
        svg.appendChild(line);
        const txt = document.createElementNS(svgNS, "text");
        txt.setAttribute("x", mL - 6); txt.setAttribute("y", y + 4);
        txt.setAttribute("text-anchor", "end"); txt.setAttribute("font-size", "11");
        txt.setAttribute("fill", axisColor);
        txt.textContent = r;
        svg.appendChild(txt);
    });

    // Chart border
    const border = document.createElementNS(svgNS, "rect");
    border.setAttribute("x", mL); border.setAttribute("y", mT);
    border.setAttribute("width", cW); border.setAttribute("height", cH);
    border.setAttribute("fill", "none"); border.setAttribute("stroke", borderColor);
    border.setAttribute("stroke-width", "1");
    svg.appendChild(border);

    // Y-axis label
    const yLbl = document.createElementNS(svgNS, "text");
    yLbl.setAttribute("x", 10); yLbl.setAttribute("y", mT + cH / 2);
    yLbl.setAttribute("text-anchor", "middle"); yLbl.setAttribute("font-size", "11");
    yLbl.setAttribute("fill", axisColor);
    yLbl.setAttribute("transform", `rotate(-90,10,${mT + cH / 2})`);
    yLbl.textContent = "Rank";
    svg.appendChild(yLbl);

    // Tooltip group
    const tipG = document.createElementNS(svgNS, "g");
    tipG.setAttribute("pointer-events", "none");
    tipG.style.display = "none";
    const tipRect = document.createElementNS(svgNS, "rect");
    tipRect.setAttribute("rx", "4"); tipRect.setAttribute("ry", "4");
    tipRect.setAttribute("fill", "#1a1a2e"); tipRect.setAttribute("fill-opacity", "0.92");
    tipRect.setAttribute("stroke", "#4488cc"); tipRect.setAttribute("stroke-width", "1");
    tipG.appendChild(tipRect);
    svg.appendChild(tipG);

    // Dots or count labels + X-axis week labels
    weekData.forEach((w, i) => {
        const x = xPos(i);

        Object.entries(w.rankVoters).forEach(([r, voters]) => {
            const cnt = voters.length;
            const cy = yPos(Number(r));

            if (mode === "count") {
                const txt = document.createElementNS(svgNS, "text");
                txt.setAttribute("x", x);
                txt.setAttribute("y", cy);
                txt.setAttribute("text-anchor", "middle");
                txt.setAttribute("dominant-baseline", "middle");
                txt.setAttribute("font-size", Math.min(Math.min(20, slotW * 0.45), 7 + Math.sqrt(cnt) * 1.7));
                txt.setAttribute("fill", dotFill);
                txt.setAttribute("font-weight", cnt >= 10 ? "700" : "400");
                txt.textContent = cnt;
                svg.insertBefore(txt, tipG);
            } else {
                const radius = Math.min(maxR, 2 + Math.sqrt(cnt) * 1.5);
                const circle = document.createElementNS(svgNS, "circle");
                circle.setAttribute("cx", x);
                circle.setAttribute("cy", cy);
                circle.setAttribute("r", radius);
                circle.setAttribute("fill", dotFill);
                circle.setAttribute("fill-opacity", "0.7");
                circle.style.cursor = "default";

                circle.addEventListener("mouseenter", () => {
                    const lines = voters.length <= 3 ? voters : [`${voters.length} voters`];
                    const pad = 8, lineH = 14, fontSize = 11;
                    const maxW = Math.max(...lines.map(l => l.length)) * fontSize * 0.6 + pad * 2;
                    const boxH = lines.length * lineH + pad * 1.5;
                    const cx = Number(circle.getAttribute("cx"));
                    const cr = Number(circle.getAttribute("r"));
                    let tx = cx - maxW / 2;
                    let ty = cy - cr - boxH - 4;
                    if (ty < mT) ty = cy + cr + 4;
                    tx = Math.max(2, Math.min(tx, W - maxW - 2));
                    tipRect.setAttribute("x", tx); tipRect.setAttribute("y", ty);
                    tipRect.setAttribute("width", maxW); tipRect.setAttribute("height", boxH);
                    while (tipG.childNodes.length > 1) tipG.removeChild(tipG.lastChild);
                    lines.forEach((line, li) => {
                        const t = document.createElementNS(svgNS, "text");
                        t.setAttribute("x", tx + maxW / 2);
                        t.setAttribute("y", ty + pad + li * lineH + lineH * 0.4);
                        t.setAttribute("text-anchor", "middle");
                        t.setAttribute("dominant-baseline", "middle");
                        t.setAttribute("font-size", fontSize);
                        t.setAttribute("fill", "#e0e8ff");
                        t.textContent = line;
                        tipG.appendChild(t);
                    });
                    tipG.style.display = "";
                });
                circle.addEventListener("mouseleave", () => { tipG.style.display = "none"; });
                svg.insertBefore(circle, tipG);

                if (radius >= 8) {
                    const lbl = document.createElementNS(svgNS, "text");
                    lbl.setAttribute("x", x);
                    lbl.setAttribute("y", cy);
                    lbl.setAttribute("text-anchor", "middle");
                    lbl.setAttribute("dominant-baseline", "middle");
                    lbl.setAttribute("font-size", Math.min(radius * 1.1, 11));
                    lbl.setAttribute("fill", "white");
                    lbl.setAttribute("font-weight", "600");
                    lbl.setAttribute("pointer-events", "none");
                    lbl.textContent = cnt;
                    svg.insertBefore(lbl, tipG);
                }
            }
        });

        // X-axis week label
        const wl = w.weekLabel || "";
        const lbl = document.createElementNS(svgNS, "text");
        lbl.setAttribute("x", x);
        lbl.setAttribute("y", mT + cH + 16);
        lbl.setAttribute("text-anchor", "middle");
        lbl.setAttribute("font-size", "9");
        lbl.setAttribute("fill", axisColor);
        lbl.textContent = wl.toLowerCase().includes("final") ? "Fin"
            : String(w.displayNum);
        svg.appendChild(lbl);
    });

    table.appendChild(svg);
    modal.dataset.chartType = "teamseason";
    modal.classList.add("open");
}


// Outlook bands for `teams` in week `weekId` (official ballots only). Returns an array
// sorted by this week's mean voter rank: { team, avg, hi, lo, innerHi, innerLo } where
// hi/lo = outer (~75%) band and innerHi/innerLo = inner (~50%) band, or null if no history.
// Used by the Outlook graph and the Week Stats tab. See notes in showWeekHighLowChart.
function computeOutlookBands(weekId, teams) {
    const percentileRank = (sortedArr, p) => {
        if (sortedArr.length === 1) return sortedArr[0];
        const idx = p * (sortedArr.length - 1);
        const lo = Math.floor(idx);
        const hi = Math.ceil(idx);
        return sortedArr[lo] + (idx - lo) * (sortedArr[hi] - sortedArr[lo]);
    };
    const wDelta = buildDeltaData(true);
    const wTab = document.querySelector(`.week-tab[data-week="${weekId}"]`);
    const wYear = wTab?.dataset.year || "";
    const isApWeek = weekId.startsWith("week-ap-");
    const wAllTabs = isApWeek ? getSortedApTabs() : getSortedTabs();
    const wYearTabs = wAllTabs.filter(t => t.dataset.year === wYear);
    const wCurrIdx = wYearTabs.findIndex(t => t.dataset.week === weekId);
    const wLast5 = [];
    for (let i = wCurrIdx; i < wYearTabs.length && wLast5.length < 5; i++) {
        wLast5.push(wYearTabs[i].dataset.week);
    }
    if (wLast5.length === 0) return null;
    const wVoters = Object.keys(wDelta[weekId] || {}).filter(u => u !== "Official Overall");
    const thisWeekRanks = team => wVoters.map(u => wDelta[weekId]?.[u]).filter(b => b?.length)
        .map(b => { const p = b.indexOf(team); return p === -1 ? 26 : p + 1; })
        .sort((a, b) => a - b);
    const twAvg = {};
    teams.forEach(t => {
        const r = thisWeekRanks(t);
        twAvg[t] = r.length ? r.reduce((a, b) => a + b, 0) / r.length : 26;
    });
    // Sorted by this week's avg so the graph's tier colors follow it.
    const wTeams = [...teams].sort((a, b) => twAvg[a] - twAvg[b]);
    // Each current voter's best and worst rank for a team across the last 5 weeks
    // (unranked = 26; weeks the voter skipped are left out). Unweighted on purpose:
    // the band is a ceiling/floor, so one big week counts in full.
    const voterBestWorst = (u, team) => {
        let best = null, worst = null;
        wLast5.forEach(wid => {
            const ballot = wDelta[wid]?.[u];
            if (!ballot?.length) return;
            const pos = ballot.indexOf(team);
            const r = pos === -1 ? 26 : pos + 1;
            if (best === null || r < best) best = r;
            if (worst === null || r > worst) worst = r;
        });
        return best === null ? null : { best, worst };
    };
    // Floor cap: the outer floor may sit at most FLOOR_CAP spots below this week's 90th
    // percentile ballot rank. Stops a rising team's old unranked weeks from forcing
    // an NR floor once this week's voters clearly rank it.
    const FLOOR_CAP = 5;
    const OUTER_MARGIN = [3.5, 3.0, 2.0, 1.5, 0][wLast5.length - 1];
    // Band-edge percentiles per rank tier (#1-5, 6-10, 11-15, 16-20, 21-25 by this week's avg):
    //   oh/ol = Outlook ceiling/floor, ih/il = Likely ceiling/floor (floor uses 1 - pct).
    // Each edge was fit so that ~11.25% (Outlook) or ~25% (Likely) of outcomes miss on its
    // side, so Likely holds ~50% and Outlook ~77.5% in every tier with misses split evenly.
    // Top teams get low floor percentiles because they fall further than they rise; bubble
    // teams get high ones because their old 26s otherwise pin every floor to NR.
    // AP has its own table: AP ballots are ~20-25% more tightly grouped than userpoll ballots
    // while AP consensus moves as much week to week, so userpoll-sized bands run narrow on AP.
    const BAND_PCT = (isApWeek || ON_AP_PAGE) ? [
        { oh: 0.28, ol: 0.02, ih: 0.25, il: 0.00 },
        { oh: 0.25, ol: 0.00, ih: 0.17, il: 0.03 },
        { oh: 0.11, ol: 0.01, ih: 0.17, il: 0.05 },
        { oh: 0.08, ol: 0.20, ih: 0.13, il: 0.11 },
        { oh: 0.08, ol: 0.53, ih: 0.12, il: 0.34 },
    ] : [
        { oh: 0.26, ol: 0.01, ih: 0.34, il: 0.02 },
        { oh: 0.22, ol: 0.03, ih: 0.19, il: 0.05 },
        { oh: 0.18, ol: 0.09, ih: 0.19, il: 0.09 },
        { oh: 0.13, ol: 0.27, ih: 0.18, il: 0.15 },
        { oh: 0.14, ol: 0.57, ih: 0.16, il: 0.36 },
    ];
    return wTeams.map((team, idx) => {
        const pc = BAND_PCT[Math.min(4, Math.floor(idx / 5))];
        const perVoter = wVoters.map(u => voterBestWorst(u, team)).filter(v => v !== null);
        const bests = perVoter.map(v => v.best).sort((a, b) => a - b);
        const worsts = perVoter.map(v => v.worst).sort((a, b) => a - b);
        const thisWeek = thisWeekRanks(team);
        const hi = Math.max(1, (bests.length > 0 ? percentileRank(bests, pc.oh) : 26) - OUTER_MARGIN);
        let lo = worsts.length > 0 ? percentileRank(worsts, 1 - pc.ol) : 26;
        if (thisWeek.length > 0) lo = Math.min(lo, percentileRank(thisWeek, 0.90) + FLOOR_CAP);
        lo = Math.min(26, Math.max(lo + OUTER_MARGIN, hi));
        let innerHi = hi, innerLo = lo;
        if (thisWeek.length > 0) {
            innerHi = Math.max(percentileRank(thisWeek, pc.ih), hi);
            innerLo = Math.max(Math.min(percentileRank(thisWeek, 1 - pc.il), lo), innerHi);
        }
        return { team, avg: twAvg[team], hi, lo, innerHi, innerLo };
    });
}

// Title (week label + Stats / Range / Spread / Outlook / Conference tabs) of the Stats > Week window.
function renderWeekChartTitle(weekId, mode) {
    const modal = document.getElementById("voter-history-modal");
    const title = document.getElementById("voter-history-title");
    const table = document.getElementById("voter-history-table");

    const titleTab = (_apCurrentYear !== null
        ? document.querySelector(`.week-tab[data-poll="ap"][data-year="${_apCurrentYear}"][data-weeknum="${_apCurrentWeekNum}"]`)
        : null) || document.querySelector(".week-tab.active");
    const weekNum = titleTab ? displayWeekNum(titleTab) : "";
    const year = titleTab?.dataset.year || "";
    const weekLabel = weekTextLabel(titleTab);
    const weekLabelText = weekLabel
        ? `${year} ${weekLabel}`
        : `${year} ${String(weekNum).padStart(2, "0")}`;
    const escapedId = weekId.replace(/'/g, "\\'");
    const modeTabs = [
        { key: 'stats', label: 'Stats' },
        { key: 'conf', label: 'Conferences' },
    ].map(m =>
        `<span class="modal-mode-tab${mode === m.key ? ' active' : ''}"
               onclick="showWeekHighLowChart('${escapedId}', '${m.key}')">${m.label}</span>`
    ).join('');
    title.innerHTML = `${modalWeekArrowsHtml()}${weekLabelText} — ${modeTabs}`;
    return { modal, table };
}

// ── Stats › Week › Stats tab ────────────────────────────────────────────────
// A storylines strip (buildWeekStorylines()) above one table (buildWeekStatsTableHtml()) whose
// Ballots column is a small histogram of every official ballot's rank for the team
// (weekHistSvg()). Clicking a row opens its detail row (toggleWeekTeamDetail()): the team's
// ballot numbers, a large histogram with last week's overlay, and the voters at a rank on hover. The logo and the
// histogram toggle the team highlight instead. (The Range / Spread / Outlook charts that used to
// sit above the table were removed on 2026-12-02; computeOutlookBands() is kept for later.)

// Team keys whose detail row is open, kept across week navigation and re-renders.
const _weekStatsExpanded = new Set();
try {
    localStorage.removeItem("weekStatsChart");      // from the removed chart switcher
    localStorage.removeItem("weekStatsChartOpen");  // from the removed collapse control
} catch (e) {}

const _wsEsc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const _wsRankText = r => (r > 25 ? "NR" : `#${r}`);
const _wsFmtRank = v => (Number.isInteger(v) ? `${v}` : v.toFixed(1));
// "#4–#19", or "#1" when both ends match (hi / lo are fractional percentile ranks)
const _wsRangeText = (hi, lo) => {
    const a = _wsRankText(Math.round(hi)), b = _wsRankText(Math.round(lo));
    return a === b ? a : `${a}–${b}`;
};
const _wsPercentile = (sortedArr, p) => {
    if (sortedArr.length === 1) return sortedArr[0];
    const idx = p * (sortedArr.length - 1);
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    return sortedArr[lo] + (idx - lo) * (sortedArr[hi] - sortedArr[lo]);
};

// Every number the Stats tab shows for one week (official ballots only; unranked = 26), or null
// without official ballots. stats[team]: rank (points order), pts, firsts, count (ballots
// ranking it), byRank {rank: [voters]}, nrVoters, avg / median / sd over the ballots that rank
// it (sd only when 85%+ of ballots do, like the old Dev column), avgAll / sdAll with unranked as
// 26 (for outlierKind()), hi / lo = 10th / 90th percentile rank.
function weekBallotData(weekId) {
    const block = document.getElementById(weekId);
    const officialSection = block?.querySelectorAll(".ballot-section")[0];
    if (!officialSection) return null;
    const skip = ["Official Overall", "AP Overall", "Recency"];
    const ballots = Array.from(officialSection.querySelectorAll(".voter-row"))
        .filter(r => !r.classList.contains("row-weighted-ranking") && !r.classList.contains("row-pinned-agg")
            && !skip.includes(getVoterName(r)))
        .map(r => ({
            voter: getVoterName(r) || "?",
            teams: Array.from(r.querySelectorAll(".team-logo")).map(img => img.dataset.team).slice(0, 25),
        }))
        .filter(b => b.teams.length);
    const total = ballots.length;
    if (!total) return null;

    const stats = {};
    ballots.forEach(({ voter, teams }) => teams.forEach((team, i) => {
        const r = i + 1;
        const s = stats[team] || (stats[team] = { team, ranked: [], byRank: {}, pts: 0, firsts: 0 });
        s.ranked.push(r);
        if (!s.byRank[r]) s.byRank[r] = [];
        s.byRank[r].push(voter);
        s.pts += 26 - r;
        if (r === 1) s.firsts++;
    }));
    // Points order, ties in first-seen order (same as Official Overall and the old table)
    const order = Object.values(stats).sort((a, b) => b.pts - a.pts).map(s => s.team);
    const ballotSets = ballots.map(b => new Set(b.teams));
    order.forEach((team, i) => {
        const s = stats[team];
        s.rank = i + 1;
        s.count = s.ranked.length;
        const sortedRanked = [...s.ranked].sort((a, b) => a - b);
        const mid = Math.floor(sortedRanked.length / 2);
        s.median = sortedRanked.length % 2 ? sortedRanked[mid] : (sortedRanked[mid - 1] + sortedRanked[mid]) / 2;
        s.avg = s.ranked.reduce((a, b) => a + b, 0) / s.count;
        s.sd = s.count / total > 0.84
            ? Math.sqrt(s.ranked.reduce((a, r) => a + (r - s.avg) ** 2, 0) / s.count)
            : null;
        s.nrVoters = ballots.filter((b, j) => !ballotSets[j].has(team)).map(b => b.voter);
        const all = [...sortedRanked, ...Array(total - s.count).fill(26)];
        s.avgAll = all.reduce((a, b) => a + b, 0) / total;
        s.sdAll = Math.sqrt(all.reduce((a, r) => a + (r - s.avgAll) ** 2, 0) / total);
        s.hi = _wsPercentile(all, 0.10);
        s.lo = _wsPercentile(all, 0.90);
    });

    // Previous poll of the same season: its Official Overall order and its points
    const isAp = weekId.startsWith("week-ap-");
    const tabs = isAp ? getSortedApTabs() : getSortedTabs();
    const idx = tabs.findIndex(t => t.dataset.week === weekId);
    const year = tabs[idx]?.dataset.year;
    const prevTab = tabs[idx + 1];
    const prevRank = {};
    const prevPts = {};
    let prevVoters = 0;
    const prevBallots = {};   // voter → their previous-poll ballot (team keys), for the detail rows
    if (prevTab && prevTab.dataset.year === year) {
        const prevWeek = buildDeltaData(true)[prevTab.dataset.week];
        (prevWeek?.["Official Overall"] || []).forEach((t, i) => { prevRank[t] = i + 1; });
        Object.entries(prevWeek || {}).forEach(([voter, teams]) => {
            if (voter === "Official Overall") return;
            if (voter !== "AP Overall") prevBallots[voter] = teams.slice(0, 25);
            prevVoters++;
            teams.slice(0, 25).forEach((t, i) => { prevPts[t] = (prevPts[t] || 0) + (25 - i); });
        });
    }
    return {
        weekId, isAp, tabs, idx, year, ballots, total, stats, order,
        top25: order.slice(0, 25), receivingVotes: order.slice(25),
        prevRank, prevPts, prevVoters, prevBallots, hasPrev: Object.keys(prevRank).length > 0,
    };
}

// Ballot histogram for one team: a bar per rank 1–25 plus an NR bar set apart, heights scaled
// to the tallest ranked bar (NR capped at full height, so a mostly-unranked team still shows
// its ranked votes). Bars outside the middle 80% of ballots (P10–P90) are faded; a mark under
// the axis shows the team's consensus rank. Bars use currentColor, so the team highlight
// recolors them (applyHighlightStyles()).
function weekHistSvg(s, { bw = 4, gap = 1, h = 16, labels = false, mark = "cons" } = {}) {
    const nrGap = Math.max(4, bw);
    const x = r => (r - 1) * (bw + gap) + (r === 26 ? nrGap : 0);
    const W = x(26) + bw;
    const tickH = Math.max(2, Math.round(bw / 3));
    const markH = mark === "avg" ? 4 : tickH;
    const H = h + 2 + markH + (labels ? 13 : 0);
    const countAt = r => (r === 26 ? s.nrVoters.length : (s.byRank[r] || []).length);
    let maxRanked = 1;
    for (let r = 1; r <= 25; r++) maxRanked = Math.max(maxRanked, countAt(r));
    const loR = Math.floor(s.hi), hiR = Math.ceil(s.lo);
    let out = "";
    for (let r = 1; r <= 26; r++) {
        const c = countAt(r);
        if (!c) continue;
        const bh = Math.max(1.5, Math.min(1, c / maxRanked) * h);
        const cls = r === 26 ? "ws-hist-nr" : (r < loR || r > hiR ? "ws-hist-tail" : "ws-hist-bar");
        out += `<rect class="${cls}" x="${x(r)}" y="${(h - bh).toFixed(1)}" width="${bw}" height="${bh.toFixed(1)}"/>`;
    }
    out += `<rect class="ws-hist-axis" x="0" y="${h}" width="${x(25) + bw}" height="1"/>`;
    out += `<rect class="ws-hist-axis" x="${x(26)}" y="${h}" width="${bw}" height="1"/>`;
    if (mark === "avg") {
        // ▲ under the axis at the average rank (over the ballots that rank the team)
        const cx = (s.avg - 1) * (bw + gap) + bw / 2;
        out += `<path class="ws-hist-avg" d="M${(cx - 3).toFixed(1)} ${h + 2 + markH} L${cx.toFixed(1)} ${h + 1.5} L${(cx + 3).toFixed(1)} ${h + 2 + markH} Z"/>`;
    } else if (s.rank <= 25) {
        out += `<rect class="ws-hist-tick" x="${x(s.rank)}" y="${h + 2}" width="${bw}" height="${tickH}"/>`;
    }
    if (labels) {
        [1, 5, 10, 15, 20, 25, 26].forEach(r => {
            out += `<text class="ws-hist-label" x="${x(r) + bw / 2}" y="${H - 1}" text-anchor="middle">${r === 26 ? "NR" : r}</text>`;
        });
    }
    return `<svg class="ws-hist" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" aria-hidden="true">${out}</svg>`;
}

// One game chip in the Games column: site (vs home / @ away / N neutral), opponent
// logo, score (ours first). Opponent's AP rank (or seed), name and date are in the tooltip.
function weekGameChipHtml(g) {
    const esc = _wsEsc;
    const siteWord = g.site === "H" ? "vs" : g.site === "A" ? "@" : "neutral vs";
    const name = g.opp.key ? conferenceDisplayName(g.opp.key) : g.opp.name || "?";
    const rank = g.oppRank ? `${g.oppRank}` : g.oppSeed ? `(${g.oppSeed})` : "";
    const day = new Date(g.date).toLocaleDateString([], { month: "short", day: "numeric" });
    const tip = esc(`${g.result} ${g.us}-${g.them} ${siteWord} ${g.oppRank ? `#${rank} ` : rank ? rank + " " : ""}${name} · ${day}${g.note ? ` · ${g.note}` : ""}`);
    const src = g.opp.key ? null : oppLogoSrc(g.opp) || (g.opp.id ? espnLogoUrl(g.opp.id) : null);
    const logo = g.opp.key
        ? `<img class="records-opp-logo records-logo" data-team="${esc(g.opp.key)}" data-espn="${g.opp.id}" alt="">`
        : src ? `<img class="records-opp-logo" src="${esc(src)}" data-filler="${esc(name)}" alt="">`
        : logoFillerHtml("records-opp-logo", name, "");
    return `<span class="ws-opp ${g.result === "W" ? "ws-win" : "ws-loss"}"${g.opp.key ? ` data-team="${esc(g.opp.key)}"` : ""} title="${tip}"><span class="ws-opp-site">${g.site === "H" ? "vs" : g.site === "A" ? "@" : "N"}</span>${logo}<span class="ws-opp-score">${g.us}-${g.them}</span></span>`;
}

// Opens the Stats › Week window. mode: "stats" (storylines + table) or "conf". The old chart
// keys ("highlow" / "dots" / "outlook") open Stats.
// The Stats tab is drawn once, after its games and records have loaded (loadWeekGames()), so
// nothing shifts in after it appears: a first open shows "Loading…" until then, and week
// navigation keeps the previous week on screen, dimmed (.ws-pending), until the new one is
// ready. _weekStatsToken drops a load that a newer call (another week, the Conferences tab)
// replaced; the window being closed or showing another chart drops it too.
let _weekStatsToken = 0;
function showWeekHighLowChart(weekId, mode = "stats") {
    const token = ++_weekStatsToken;
    if (mode !== "conf") mode = "stats";
    // Conference tab: charts + per-conference stats table (2025+)
    if (mode === "conf") {
        const view = buildConferenceView(weekId);
        if (view === null) return;
        const { modal, table } = renderWeekChartTitle(weekId, mode);
        table.classList.remove("week-stats-table");
        table.style.cssText = "display:block; white-space:normal; width:100%;";
        table.innerHTML = "";
        table.appendChild(view);
        initRecordsLogos(view);
        modal.dataset.chartType = "highlow";
        modal.dataset.chartMode = mode;
        modal.classList.add("open");
        return;
    }
    const data = weekBallotData(weekId);
    if (!data) return;
    const modal = document.getElementById("voter-history-modal");
    const host = document.getElementById("voter-history-table");
    if (modal.classList.contains("open") && modal.dataset.chartType === "highlow") {
        host.querySelectorAll(":scope > *").forEach(el => el.classList.add("ws-pending"));
    } else {
        const { table } = renderWeekChartTitle(weekId, "stats");
        table.classList.remove("week-stats-table");
        table.style.cssText = "display:block; white-space:normal; width:100%;";
        table.innerHTML = `<div class="ws-loading">Loading…</div>`;
        modal.dataset.chartType = "highlow";
        modal.dataset.chartMode = "stats";
        modal.classList.add("open");
    }

    const draw = res => {
        if (token !== _weekStatsToken || !modal.classList.contains("open") || modal.dataset.chartType !== "highlow") return null;
        const { table } = renderWeekChartTitle(weekId, "stats");
        table.classList.remove("week-stats-table");
        table.style.cssText = "display:block; white-space:normal; width:100%;";

        const statsTable = document.createElement("table");
        statsTable.className = "week-stats-table";
        statsTable.classList.toggle("ws-ghost-off", !_weekGhost);
        statsTable.innerHTML = buildWeekStatsTableHtml(weekId, data);
        statsTable._data = data;
        statsTable.addEventListener("click", e => {
            if (e.target.closest(".ws-rv-toggle")) { setWeekRvOpen(statsTable, !statsTable.classList.contains("ws-rv-open")); return; }
            // Game chips highlight the opponent, not the row's team.
            const opp = e.target.closest(".ws-opp[data-team]");
            if (opp) { toggleTeamHighlight(opp.dataset.team); return; }
            if (e.target.closest(".ws-detail-row")) return;
            const row = e.target.closest("tr[data-team]");
            if (!row) return;
            if (e.target.closest(".ws-logo-cell")) toggleTeamHighlight(row.dataset.team);
            else toggleWeekTeamDetail(row);
        });
        if (_weekRvOpen) setWeekRvOpen(statsTable, true);

        const stories = buildWeekStorylines(data, statsTable, res.byTeam);
        table.innerHTML = "";
        table.append(stories, statsTable);
        // Records first: the Games column's width (how many chips fit) depends on Team's.
        fillWeekRecords(statsTable, res);
        fillWeekResults(statsTable, res);
        initRecordsLogos(statsTable);
        statsTable.querySelectorAll("tr[data-team]").forEach(tr => {
            if (_weekStatsExpanded.has(tr.dataset.team)) toggleWeekTeamDetail(tr, true);
        });
        modal.dataset.chartType = "highlow";
        modal.dataset.chartMode = "stats";
        // Data that arrives after the WEEK_LOAD_TIMEOUT_MS fallback draw
        return late => {
            if (!statsTable.isConnected) return;
            fillWeekRecords(statsTable, late);
            fillWeekResults(statsTable, late);
            initRecordsLogos(statsTable);
            stories.update?.(late.byTeam);
        };
    };
    const games = loadWeekGames(weekId, data);
    const timeout = new Promise(resolve => setTimeout(resolve, WEEK_LOAD_TIMEOUT_MS, null));
    Promise.race([games, timeout]).then(res => {
        if (res) { draw(res); return; }
        // ESPN is slow: show the table now, games and records fill in when they arrive
        const fill = draw({ win: pollResultsWindow(weekId), pending: true });
        if (fill) games.then(fill);
    });
}

// Detail row "Last week" overlay (dashed outline of the previous poll's ballots for the team,
// scaled to this week's voter count). On by default; saved in localStorage weekStatsGhost.
let _weekGhost = (() => { try { return localStorage.getItem("weekStatsGhost") !== "0"; } catch (e) { return true; } })();
const WEEK_DETAIL_BAR_H = 128;   // px, tallest bar in the detail histogram

// A voter's move for the team since their own previous ballot (unranked = #26).
// p = their previous rank (26 = left off), or null when they had no ballot last week.
function _wsVoterMove(p, r) {
    if (p == null) return { cls: "", txt: "new" };
    if (p === r) return { cls: "", txt: "=" };
    if (p >= 26) return { cls: "ws-up", txt: "from NR" };
    return p > r ? { cls: "ws-up", txt: `▲${p - r}` } : { cls: "ws-down", txt: `▼${r - p}` };
}

// Opens (or, without forceOpen, toggles) a Stats-tab row's detail row: the team's ballot
// numbers, a large histogram (counts on every bar, the consensus rank marked under the axis,
// last week's ballots as dashed outlines) and a readout that lists the voters at a rank on
// hover (click a bar to keep it), each with their own move since last week.
function toggleWeekTeamDetail(tr, forceOpen = false) {
    const team = tr.dataset.team;
    const next = tr.nextElementSibling;
    if (next?.classList.contains("ws-detail-row")) {
        if (forceOpen) return next;
        next.remove();
        tr.classList.remove("expanded");
        _weekStatsExpanded.delete(team);
        return null;
    }
    const statsTable = tr.closest("table.week-stats-table");
    const data = statsTable?._data;
    const s = data?.stats[team];
    if (!s) return null;
    _weekStatsExpanded.add(team);
    tr.classList.add("expanded");
    const esc = _wsEsc;

    // This week's and (scaled) last week's ballot counts per rank, 1–25 + NR
    const countAt = r => (r === 26 ? s.nrVoters.length : (s.byRank[r] || []).length);
    const prevRankOf = {};   // voter → their rank for the team last week (26 = left off)
    const prevCount = Array(27).fill(0);
    Object.entries(data.prevBallots).forEach(([voter, teams]) => {
        const i = teams.indexOf(team);
        const r = i === -1 ? 26 : i + 1;
        prevRankOf[voter] = r;
        prevCount[r]++;
    });
    const prevN = Object.keys(data.prevBallots).length;
    const scale = prevN ? data.total / prevN : 0;
    let max = 1;
    for (let r = 1; r <= 25; r++) max = Math.max(max, countAt(r), prevCount[r] * scale);
    const px = c => (c ? Math.max(2, Math.min(1, c / max) * WEEK_DETAIL_BAR_H) : 0);
    const loR = Math.floor(s.hi), hiR = Math.ceil(s.lo);
    let cols = "", axis = "";
    for (let r = 1; r <= 26; r++) {
        const c = countAt(r);
        const cls = "ws-x-col" + (r === 26 ? " ws-x-nr" : r < loR || r > hiR ? " ws-x-tail" : "") + (c ? "" : " ws-x-empty");
        const ghost = data.hasPrev && prevCount[r] ? `<div class="ws-x-ghost" style="height:${px(prevCount[r] * scale).toFixed(1)}px"></div>` : "";
        cols += `<div class="${cls}" data-r="${r}">${ghost}<span class="ws-x-cnt">${c || ""}</span><div class="ws-x-bar" style="height:${px(c).toFixed(1)}px"></div></div>`;
        const minor = r === 26 || r === 1 || r % 5 === 0 ? "" : " ws-x-minor";
        axis += `<div class="ws-x-lab${r === 26 ? " ws-x-nr" : ""}${r === s.rank ? " ws-x-cons" : ""}${minor}">${r === 26 ? "NR" : r}</div>`;
    }

    // Middle half of all ballots (unranked = 26), for the default readout
    const all = [];
    for (let r = 1; r <= 26; r++) for (let k = countAt(r); k > 0; k--) all.push(r);
    const q = f => _wsRankText(Math.round(_wsPercentile(all, f)));
    const half = q(0.25) === q(0.75) ? q(0.25) : `${q(0.25)}–${q(0.75)}`;
    const kpi = (v, l) => `<div class="ws-x-kpi"><span class="ws-x-kpi-v">${v}</span><span class="ws-x-kpi-l">${l}</span></div>`;
    const kpis = kpi(`${s.count}/${data.total}`, "ballots")
        + kpi(`#${_wsFmtRank(s.median)}`, "median")
        + kpi(s.avg.toFixed(1), "average")
        + kpi(_wsRangeText(s.hi, s.lo), "middle 80%")
        + kpi(s.sd != null ? s.sd.toFixed(1) : "—", "deviation")
        + kpi(s.pts.toLocaleString(), "points")
        + (s.firsts ? kpi(s.firsts, `#1 vote${s.firsts === 1 ? "" : "s"}`) : "");
    const ghostBtn = data.hasPrev
        ? `<button type="button" class="ws-x-ghost-btn" aria-pressed="${_weekGhost}"><span class="ws-x-ghost-sw"></span>Last week</button>` : "";
    const defaultReadout = `<div class="ws-x-sum">${esc(shortTeamName(team))} is ${_wsRankText(s.rank)} on points; the middle half of ballots have them ${half}.</div>`
        + `<div class="ws-x-hint">Hover a bar to see who voted there${data.hasPrev ? " and where each had them last week" : ""} · click to keep it open</div>`;

    const row = document.createElement("tr");
    row.className = "ws-detail-row";
    row.innerHTML = `<td colspan="${tr.children.length}"><div class="ws-detail">
        <div class="ws-x-top"><div class="ws-x-kpis">${kpis}</div>${ghostBtn}</div>
        <div class="ws-x-hist">${cols}</div>
        <div class="ws-x-axis">${axis}</div>
        <div class="ws-x-readout">${defaultReadout}</div>
    </div></td>`;
    tr.after(row);
    if (tr.classList.contains("ws-rv-more")) setWeekRvOpen(statsTable, true);

    const hist = row.querySelector(".ws-x-hist");
    const readout = row.querySelector(".ws-x-readout");
    let pinned = null;
    const show = r => {
        hist.querySelectorAll(".ws-x-col").forEach(el => {
            el.classList.toggle("ws-x-on", +el.dataset.r === r);
            el.classList.toggle("ws-x-pinned", +el.dataset.r === pinned);
        });
        if (r == null) { readout.innerHTML = defaultReadout; return; }
        const voters = (r === 26 ? s.nrVoters : s.byRank[r] || []).slice()
            .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
        const pct = Math.round(100 * voters.length / data.total);
        const last = data.hasPrev ? ` · last week ${prevCount[r]} at ${_wsRankText(r)}` : "";
        const chips = voters.map(v => {
            const mv = data.hasPrev ? _wsVoterMove(prevRankOf[v] ?? null, r) : null;
            return `<span class="ws-x-voter">${esc(v)}${mv ? ` <span class="ws-x-mv ${mv.cls}">${mv.txt}</span>` : ""}</span>`;
        }).join("");
        readout.innerHTML = `<div class="ws-x-head"><span class="ws-x-head-r">${_wsRankText(r)} · ${voters.length} ballot${voters.length === 1 ? "" : "s"}</span>`
            + `<span class="ws-x-head-sub">${pct}% of voters${last}</span></div><div class="ws-x-voters">${chips}</div>`;
    };
    hist.addEventListener("mouseover", e => {
        const col = e.target.closest(".ws-x-col:not(.ws-x-empty)");
        if (col) show(+col.dataset.r);
    });
    hist.addEventListener("mouseleave", () => show(pinned));
    hist.addEventListener("click", e => {
        const col = e.target.closest(".ws-x-col:not(.ws-x-empty)");
        if (!col) return;
        const r = +col.dataset.r;
        pinned = pinned === r ? null : r;
        show(pinned ?? r);
    });
    row.querySelector(".ws-x-ghost-btn")?.addEventListener("click", () => {
        _weekGhost = !_weekGhost;
        try { localStorage.setItem("weekStatsGhost", _weekGhost ? "1" : "0"); } catch (e) {}
        statsTable.classList.toggle("ws-ghost-off", !_weekGhost);
        statsTable.querySelectorAll(".ws-x-ghost-btn").forEach(b => b.setAttribute("aria-pressed", String(_weekGhost)));
    });
    return row;
}

// Storylines above the Stats table, in three parts:
//  - a poll bar (.ws-pollbar): the #1 team and its first-place votes, and logos of the teams
//    entering (In) and leaving (Out) the top 25;
//  - up to two headline cards (.ws-lead) on the left, the same height: the highest-priority
//    team stories, each a big rank move, logo, name and one line saying why;
//  - a ranked list on the right (.ws-wire), one tagged line per story in priority order, the
//    first WEEK_WIRE_ROWS only.
// A team story joins a team's rank move with the games that explain it (losses for a drop,
// ranked wins for a rise) and any upset loss, so one team is one line. byTeam = the poll
// window's games by ESPN id (loadWeekGames()), or null; wrap.update(byTeam) rebuilds the strip
// when they arrive after the window was drawn. Clicking a card, line or logo opens the
// team's detail row.
const WEEK_WIRE_ROWS = 7;
function buildWeekStorylines(data, statsTable, byTeam = null) {
    const wrap = document.createElement("div");
    wrap.className = "ws-stories";
    const esc = _wsEsc;
    const S = data.stats;
    const name = t => esc(shortTeamName(t));
    const currRank = t => Math.min(26, S[t]?.rank || 26);
    const prevRankOf = t => Math.min(26, data.prevRank[t] || 26);
    const rankText = r => (r > 25 ? "NR" : `#${r}`);
    const up = n => `<span class="ws-up">▲${n}</span>`;
    const down = n => `<span class="ws-down">▼${n}</span>`;
    const pts = n => `${n} pt${n === 1 ? "" : "s"}`;
    const andList = xs => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
    const capital = s => s.charAt(0).toUpperCase() + s.slice(1);
    const logoImg = (t, cls) => `<img class="records-logo ${cls}" data-team="${esc(t)}" alt="">`;
    const prevTop = data.hasPrev ? Object.keys(data.prevRank).find(k => data.prevRank[k] === 1) : null;
    const newTop = prevTop && prevTop !== data.order[0] ? data.order[0] : null;
    const firstOut = data.receivingVotes[0];
    const firstOutGap = firstOut && data.top25.length === 25 ? S[data.top25[24]].pts - S[firstOut].pts : null;

    // Poll bar: #1 and its first-place votes (plus the runner-up's when it has 10%+), In / Out logos
    const pollBar = () => {
        const bar = document.createElement("div");
        bar.className = "ws-pollbar";
        const top = data.order[0];
        const fv = t => S[t]?.firsts || 0;
        const rival = data.order.slice(1).filter(fv).sort((a, b) => fv(b) - fv(a))[0];
        const votes = fv(top) === data.total ? `unanimous (${data.total} first-place votes)`
            : `${fv(top)} of ${data.total} first-place votes`
              + (rival && fv(rival) >= Math.max(3, Math.round(data.total * 0.1)) ? ` · ${name(rival)} ${fv(rival)}` : "");
        let html = `<button type="button" class="ws-pb-top ws-open" data-team="${esc(top)}">${logoImg(top, "ws-pb-logo")}`
            + `<span><b>${name(top)}</b> ${newTop ? `new #1 over ${name(prevTop)}` : "#1"} · ${votes}</span></button>`
            + `<span class="ws-pb-fill"></span>`;
        if (data.hasPrev) {
            const ins = data.top25.filter(t => !(data.prevRank[t] <= 25));
            const outs = Object.keys(data.prevRank).filter(t => data.prevRank[t] <= 25 && currRank(t) > 25)
                .sort((a, b) => data.prevRank[a] - data.prevRank[b]);
            const logos = ts => ts.map(t => `<button type="button" class="ws-pb-team ws-open" data-team="${esc(t)}" title="${name(t)}">${logoImg(t, "ws-pb-logo")}</button>`).join("");
            if (ins.length) html += `<span class="ws-pb-io"><span class="ws-pb-tag ws-pos">In</span>${logos(ins)}</span>`;
            if (outs.length) html += `<span class="ws-pb-io"><span class="ws-pb-tag ws-neg">Out</span>${logos(outs)}</span>`;
        }
        bar.innerHTML = html;
        return bar;
    };

    // story = { tag, tone ("pos" | "neg" | ""), team, html (list line), pri,
    //           lead?: { num, cls, title, text } }
    const compose = byTeam => {
        const stories = [];
        const final = g => `${Math.max(g.us, g.them)}–${Math.min(g.us, g.them)}`;
        const opp = g => {
            const r = g.opp.key ? prevRankOf(g.opp.key) : 26;
            return `${r <= 25 ? `#${r} ` : ""}${esc(g.opp.key ? shortTeamName(g.opp.key) : g.opp.name || "?")}`;
        };
        const gamesOf = t => {
            const id = byTeam && espnIdFor(t);
            return id ? (byTeam[id] || []).filter(g => g.result === "W" || g.result === "L") : [];
        };

        // Team stories: a rank move of 5+, of 3+ with a game behind it, an upset loss, or a new #1
        if (data.hasPrev) {
            const teams = new Set([...data.top25, ...Object.keys(data.prevRank).filter(t => data.prevRank[t] <= 25)]);
            teams.forEach(t => {
                const prev = prevRankOf(t), curr = currRank(t);
                if (prev > 25 && curr > 25) return;
                const d = prev - curr;
                const games = gamesOf(t);
                const losses = games.filter(g => g.result === "L");
                const rankedWins = games.filter(g => g.result === "W" && g.opp.key && prevRankOf(g.opp.key) <= 25)
                    .sort((a, b) => prevRankOf(a.opp.key) - prevRankOf(b.opp.key));
                // An upset: a top-10 team's loss to a team ranked 8+ spots lower (unranked = #26)
                const upset = prev <= 10 ? losses.map(g => ({ g, gap: (g.opp.key ? prevRankOf(g.opp.key) : 26) - prev }))
                    .filter(u => u.gap >= 8).sort((a, b) => b.gap - a.gap)[0] : null;
                // The games that explain the move
                let cause = "";
                if (d < 0 && losses.length) {
                    cause = losses.length === 1 ? `lost ${final(losses[0])} to ${opp(losses[0])}`
                        : `lost to ${andList(losses.slice(0, 3).map(opp))}`;
                } else if (d > 0 && rankedWins.length) {
                    cause = `beat ${andList(rankedWins.slice(0, 3).map(opp))}`;
                    if (!losses.length && games.length > 1) cause = `went ${games.length}–0, ${cause}`;
                } else if (d > 0 && !losses.length && games.length >= 3) {
                    cause = `went ${games.length}–0`;
                } else if (upset) {
                    cause = `lost ${final(upset.g)} to ${opp(upset.g)}`;
                }
                const isNew = t === newTop;
                if (!isNew && !(upset && d < 0) && Math.abs(d) < 5 && !(Math.abs(d) >= 3 && cause)) return;
                // Teams entering or leaving the top 25 are in the poll bar: a line only for an upset
                // loss, or for a team entering straight into the top 10
                if (!upset && (curr > 25 || (prev > 25 && curr > 10))) return;

                const move = curr > 25 ? "falls out" : prev > 25 ? `enters at #${curr}`
                    : d > 0 ? `up to #${curr} ${up(d)}` : d < 0 ? `down to #${curr} ${down(-d)}` : `holds at #${curr}`;
                let html = isNew ? `<b>${name(t)}</b> takes #1 from ${name(prevTop)}`
                    : `${prev <= 25 ? `#${prev} ` : ""}<b>${name(t)}</b> ${cause ? `${cause}, ` : ""}${move}`;
                if (t === firstOut && firstOutGap != null) html += ` · first out, ${pts(firstOutGap)} behind #25`;
                const weight = Math.min(Math.abs(d), 25) + (upset ? Math.min(upset.gap / 2, 10) : 0)
                    + 2 * Math.min(rankedWins.length, 3) + (Math.min(prev, curr) <= 10 ? 3 : 0);
                stories.push({
                    tag: isNew ? "New #1" : upset ? "Upset" : d > 0 ? "Riser" : "Drop",
                    tone: isNew || d > 0 ? "pos" : "neg",
                    team: t, html, pri: isNew ? 99 : 40 + weight,
                    lead: {
                        num: isNew ? "#1" : d > 0 ? `+${d}` : d < 0 ? `−${-d}` : rankText(curr),
                        cls: isNew || d > 0 ? "ws-pos" : d < 0 ? "ws-neg" : "",
                        title: `<b>${name(t)}</b><span class="ws-lead-move">${rankText(prev)} → ${rankText(curr)}</span>`,
                        text: isNew ? `Takes #1 from ${name(prevTop)}` : capital(cause),
                    },
                });
            });
        }

        // Most divided: largest spread among teams on 85%+ of ballots
        const divided = data.top25.filter(t => S[t].sd != null).sort((a, b) => S[b].sd - S[a].sd)[0];
        if (divided) stories.push({
            tag: "Divided", tone: "", team: divided, pri: 30,
            html: `Voters split on #${S[divided].rank} <b>${name(divided)}</b>: middle 80% of ballots ${_wsRangeText(S[divided].hi, S[divided].lo)}`,
        });

        // Photo finish: the closest points gap between neighbours in the top 25 (a tie or nearly)
        let close = null;
        for (let i = 0; i < Math.min(24, data.top25.length - 1); i++) {
            const a = data.top25[i], b = data.top25[i + 1];
            const gap = S[a].pts - S[b].pts;
            if (!close || gap < close.gap) close = { a, b, gap };
        }
        if (close && close.gap <= Math.max(1, Math.round(data.total / 40))) stories.push({
            tag: "Close", tone: "", team: close.a, pri: 24,
            html: close.gap === 0
                ? `#${S[close.a].rank} <b>${name(close.a)}</b> and #${S[close.b].rank} <b>${name(close.b)}</b> tied at ${S[close.a].pts.toLocaleString()} pts`
                : `#${S[close.a].rank} <b>${name(close.a)}</b> ${pts(close.gap)} ahead of #${S[close.b].rank} <b>${name(close.b)}</b>`,
        });

        // First out: only when it is close, and not already on a team story
        if (firstOutGap != null && firstOutGap <= Math.max(3, Math.round(data.total / 8))
            && !stories.some(st => st.team === firstOut && st.lead)) {
            stories.push({
                tag: "Bubble", tone: "", team: firstOut, pri: 22,
                html: `<b>${name(firstOut)}</b> first out, ${pts(firstOutGap)} behind #25 ${name(data.top25[24])}`,
            });
        }

        // Top 25 by conference (2025+): the conferences with the most ranked teams, with the change
        const confs = conferenceTable(data.year);
        if (confs) {
            const aliases = CONFERENCE_DATA.aliases || {};
            const confOfTeam = {};
            Object.entries(confs).forEach(([c, ts]) => ts.forEach(t => { confOfTeam[t] = c; }));
            const confOf = t => confOfTeam[aliases[t] || t];
            const now = {}, before = {};
            data.top25.forEach(t => { const c = confOf(t); if (c) now[c] = (now[c] || 0) + 1; });
            Object.entries(data.prevRank).forEach(([t, r]) => { const c = r <= 25 && confOf(t); if (c) before[c] = (before[c] || 0) + 1; });
            const topC = Object.entries(now).sort((a, b) => b[1] - a[1]).slice(0, 3);
            if (topC.length && topC[0][1] >= 3) stories.push({
                tag: "Leagues", tone: "", team: null, pri: 15,
                html: "Most ranked teams: " + topC.map(([c, n], i) => {
                    const d = data.hasPrev ? n - (before[c] || 0) : 0;
                    return `${i ? esc(c) : `<b>${esc(c)}</b>`} ${n}${d > 0 ? ` ${up(d)}` : d < 0 ? ` ${down(-d)}` : ""}`;
                }).join(" · "),
            });
        }
        return stories.sort((a, b) => b.pri - a.pri);
    };

    const leadEl = st => {
        const L = st.lead;
        const node = document.createElement("button");
        node.type = "button";
        node.className = "ws-lead ws-open";
        node.dataset.team = st.team;
        node.innerHTML = `<span class="ws-lead-row"><span class="ws-lead-num ${L.cls}">${L.num}</span>${logoImg(st.team, "ws-lead-logo")}`
            + `<span class="ws-lead-title">${L.title}</span></span>`
            + (L.text ? `<span class="ws-lead-text">${L.text}</span>` : "");
        return node;
    };
    const rowEl = st => {
        const node = document.createElement(st.team ? "button" : "div");
        node.className = "ws-wire-row" + (st.team ? " ws-open" : "");
        if (st.team) { node.type = "button"; node.dataset.team = st.team; }
        node.innerHTML = `<span class="ws-wire-tag${st.tone ? ` ws-t-${st.tone}` : ""}">${st.tag}</span>`
            + (st.team ? logoImg(st.team, "ws-wire-logo") : `<span class="ws-wire-logo"></span>`)
            + `<span class="ws-wire-text">${st.html}</span>`;
        return node;
    };
    const render = byTeam => {
        const stories = compose(byTeam);
        const leads = stories.filter(st => st.lead).slice(0, 2);
        const rest = stories.filter(st => !leads.includes(st));
        wrap.innerHTML = "";
        wrap.appendChild(pollBar());
        const body = document.createElement("div");
        body.className = "ws-stories-body" + (leads.length ? "" : " ws-no-lead");
        if (leads.length) {
            const col = document.createElement("div");
            col.className = "ws-leads";
            leads.forEach(st => col.appendChild(leadEl(st)));
            body.appendChild(col);
        }
        const list = document.createElement("div");
        list.className = "ws-wire";
        rest.slice(0, WEEK_WIRE_ROWS).forEach(st => list.appendChild(rowEl(st)));
        body.appendChild(list);
        wrap.appendChild(body);
        initRecordsLogos(wrap);
    };

    render(byTeam);
    wrap.update = games => { if (games && data.hasPrev && wrap.isConnected) render(games); };

    // A card, line or logo opens its team's detail row and brings it into view
    wrap.addEventListener("click", e => {
        const card = e.target.closest(".ws-open[data-team]");
        if (!card) return;
        const tr = Array.from(statsTable.querySelectorAll("tr[data-team]")).find(r => r.dataset.team === card.dataset.team);
        if (!tr) return;
        if (tr.classList.contains("ws-rv-more") && !statsTable.classList.contains("ws-rv-open")) setWeekRvOpen(statsTable, true);
        toggleWeekTeamDetail(tr, true);
        tr.scrollIntoView({ block: "center", behavior: "smooth" });
        tr.classList.remove("ws-flash");
        void tr.offsetWidth;
        tr.classList.add("ws-flash");
    });
    return wrap;
}

let weekPickerPinned = false;
const isMobile = () => screen.width <= 768;

let _lastFaviconWeek = null;
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (_lastFaviconWeek !== null) updateFavicon(_lastFaviconWeek);
});

function updateFavicon(n) {
    _lastFaviconWeek = n;
    const size = 64;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');

    // Match the browser chrome (OS scheme), not the site's theme toggle: a dark
    // number on Safari's dark tab bar makes Safari add a white tile behind it.
    const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;

    const label = String(n);
    let fontSize = size;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    do {
        ctx.font = `bold ${fontSize}px system-ui, -apple-system, sans-serif`;
        fontSize--;
    } while (ctx.measureText(label).width > size * 0.88 && fontSize > 4);

    ctx.fillStyle = dark ? '#ffffff' : '#222222';
    ctx.fillText(label, size / 2, size / 2);

    const url = canvas.toDataURL('image/png');
    const old = document.getElementById('favicon');
    if (old) old.parentNode.removeChild(old);
    const link = document.createElement('link');
    link.id = 'favicon';
    link.rel = 'icon';
    link.type = 'image/png';
    link.href = url;
    document.head.appendChild(link);
}

function closeAllPickers(forceCloseYear = false) {
    if (weekPickerPinned && !forceCloseYear) return;
    if (!weekPickerPinned) {
        document.getElementById("week-picker").classList.remove("open");
        if (!isMobile()) document.getElementById("week-text").style.display = "";
    }
    document.getElementById("year-picker").classList.remove("open");
    if (!isMobile()) document.getElementById("year-text").style.display = "";
}

function rebuildYearPicker() {
    const isAp = _apCurrentYear !== null;
    const allTabs = isAp ? getSortedApTabs() : Array.from(document.querySelectorAll(".week-tab")).filter(t => t.dataset.poll !== "ap");
    const byYear = {};
    allTabs.forEach(t => {
        const y = t.dataset.year;
        if (!byYear[y]) byYear[y] = [];
        byYear[y].push(t);
    });
    const years = Object.keys(byYear).filter(y => !isHiddenYear(y)).sort();

    const yearPicker = document.getElementById("year-picker");
    yearPicker.innerHTML = "";
    const activeYear = isAp ? _apCurrentYear : (document.querySelector(".week-tab.active")?.dataset.year ?? null);
    years.forEach(y => {
        const btn = document.createElement("button");
        btn.className = "picker-btn";
        btn.textContent = y;
        btn.dataset.year = y;
        if (y === activeYear) btn.style.textDecoration = "underline";
        btn.addEventListener("click", async e => {
            e.stopPropagation();
            const weekWasPinned = weekPickerPinned;
            const yearPicker = document.getElementById("year-picker");
            yearPicker.classList.remove("open");
            document.getElementById("year-text").style.display = "";

            if (isAp) {
                await loadApYear(y);
                const apTabsForYear = getSortedApTabs().filter(t => t.dataset.year === y);
                const sameWeek = apTabsForYear.find(t => t.dataset.weeknum === _apCurrentWeekNum);
                const target = sameWeek || apTabsForYear[0];
                if (target) await showApWeek(target.dataset.year, target.dataset.weeknum);
            } else {
                try { await loadYear(y); } catch { return; }
                const activeTab = document.querySelector(".week-tab.active");
                const currentWeekNum = activeTab ? parseInt(activeTab.dataset.weeknum) : null;
                const sameWeek = currentWeekNum !== null ? byYear[y].find(t => parseInt(t.dataset.weeknum) === currentWeekNum) : null;
                const target = sameWeek || byYear[y][byYear[y].length - 1];
                showWeek(target.dataset.week);
                backgroundLoad();
            }

            if (weekWasPinned) {
                weekPickerPinned = true;
                const weekPicker = document.getElementById("week-picker");
                rebuildWeekPicker();
                weekPicker.classList.add("open");
                document.getElementById("week-text").style.display = "none";
            } else {
                closeAllPickers();
            }
        });
        yearPicker.appendChild(btn);
    });
}

// Pre-Season ballots are stored as week 0 (older seasons have no label, newer ones
// are labelled "Pre-Season"); everywhere in the UI they are shown as Week 1.
function isPreseasonTab(tab) {
    return !!tab && (parseInt(tab.dataset.weeknum) === 0 || /pre/i.test(tab.dataset.weeklabel || ""));
}

// Text label for a week, or undefined when it should be shown by number. Pre-Season → undefined (shown as 1).
function weekTextLabel(tab) {
    return isPreseasonTab(tab) ? undefined : tab?.dataset.weeklabel;
}

// Number shown for a week in the picker/header. Pre-Season (stored as week 0) shows
// as 1; Final (stored as week 20) shows as one past the season's last regular week,
// so the numbers run in order (e.g. 02 … 18 19 for an 18-week season).
function displayWeekNum(tab) {
    const label = (tab.dataset.weeklabel || "").toLowerCase();
    const wn = parseInt(tab.dataset.weeknum);
    if (isPreseasonTab(tab)) return 1;
    if (label.includes("final")) {
        const pollSel = tab.dataset.poll === "ap" ? '[data-poll="ap"]' : ':not([data-poll="ap"])';
        const regular = Array.from(document.querySelectorAll(`.week-tab[data-year="${tab.dataset.year}"]${pollSel}`))
            .filter(t => !/final/i.test(t.dataset.weeklabel || ""))
            .map(t => parseInt(t.dataset.weeknum));
        return regular.length ? Math.max(...regular) + 1 : wn;
    }
    return wn;
}

const padWeekNum = n => (n < 10 ? "0" : "") + n;

function rebuildWeekPicker() {
    const isAp = _apCurrentYear !== null;
    const currentYear = isAp ? _apCurrentYear : document.getElementById("year-text").innerText;
    const weekPicker = document.getElementById("week-picker");
    weekPicker.innerHTML = "";

    if (isAp) {
        const tabs = getSortedApTabs()
            .filter(t => t.dataset.year === currentYear)
            .sort((a, b) => parseInt(a.dataset.weeknum) - parseInt(b.dataset.weeknum));
        tabs.forEach(t => {
            const btn = document.createElement("button");
            btn.className = "picker-btn";
            btn.textContent = padWeekNum(displayWeekNum(t));
            if (t.dataset.weeknum === _apCurrentWeekNum) btn.style.textDecoration = "underline";
            btn.addEventListener("click", async e => {
                e.stopPropagation();
                if (weekPickerPinned) {
                    if (t.dataset.weeknum === _apCurrentWeekNum) {
                        weekPickerPinned = false;
                        closeAllPickers();
                    } else {
                        await showApWeek(t.dataset.year, t.dataset.weeknum);
                        rebuildWeekPicker();
                    }
                } else {
                    await showApWeek(t.dataset.year, t.dataset.weeknum);
                    closeAllPickers();
                }
            });
            weekPicker.appendChild(btn);
        });
    } else {
        const activeTab = document.querySelector(".week-tab.active");
        const tabs = Array.from(document.querySelectorAll(`.week-tab[data-year="${currentYear}"]`))
            .filter(t => t.dataset.poll !== "ap")
            .sort((a, b) => parseInt(a.dataset.weeknum) - parseInt(b.dataset.weeknum));
        tabs.forEach(t => {
            const btn = document.createElement("button");
            btn.className = "picker-btn";
            btn.textContent = padWeekNum(displayWeekNum(t));
            btn.dataset.week = t.dataset.week;
            if (activeTab && t.dataset.week === activeTab.dataset.week) btn.style.textDecoration = "underline";
            btn.addEventListener("click", e => {
                e.stopPropagation();
                if (weekPickerPinned) {
                    if (activeTab && activeTab.dataset.week === t.dataset.week) {
                        weekPickerPinned = false;
                        closeAllPickers();
                    } else {
                        showWeek(t.dataset.week);
                        rebuildWeekPicker();
                    }
                } else {
                    showWeek(t.dataset.week);
                    closeAllPickers();
                }
            });
            weekPicker.appendChild(btn);
        });
    }
}

// ── Rankings rows (Menu › Table › Rankings) ─────────────────────────────
// Ranking rows the viewer picks to show at the top of the Official and
// Provisional tables, above pinned voters, in RANKING_ROWS order. They have no
// .voter-row class so voter scans (stats, sorting, caches) ignore them.
// "Overall" is a copy of the week's aggregate row (Official Overall / AP
// Overall) with computed deltas; the others are built like their Data Ballots
// rows and keep those rows' own labels (.ranking-row). Only Overall exists on
// AP tables; the others are Userpoll-only and 2025+ (hidden seasons get none).
// The choice is remembered in localStorage; nothing is shown by default.
const RANKING_ROWS = ["Overall", "AP 25", "BPI", "SOR", ">20 Ballots", "Veterans"];
const RANKINGS_KEY = "shownRankings";
const RANKING_TENURE = {
    ">20 Ballots": { key: ">20 Ballots", label: ">20 Ballots", test: n => n > 20 },
    "Veterans":    { key: "Veterans",    label: "Veterans",    test: n => n >= 100, tip: "100+ career ballots" },
};
let _shownRankings = new Set();
try {
    const saved = JSON.parse(localStorage.getItem(RANKINGS_KEY));
    if (Array.isArray(saved)) {
        _shownRankings = new Set(saved.filter(k => RANKING_ROWS.includes(k)));
    } else if (localStorage.getItem("showOverallRow") === "1") {
        // Carry over the old single Overall toggle
        _shownRankings.add("Overall");
        localStorage.setItem(RANKINGS_KEY, JSON.stringify([..._shownRankings]));
    }
    localStorage.removeItem("showOverallRow");
} catch (e) {}

// Rankings popover (Menu › Table › Rankings; markup in build_full_html(); see
// openMenuPopover()). Each item toggles one row in place and keeps the popover open.
function showRankingsModal() {
    syncRankingsMenu();
    openMenuPopover(document.getElementById("rankings-menu"));
}

document.getElementById("rankings-menu")?.addEventListener("click", e => {
    const b = e.target.closest(".settings-item[data-ranking]");
    if (b) toggleRanking(b.dataset.ranking);
});

// Display name of the "Overall" ranking (the key stays "Overall" for saved choices):
// "Official RCBB" on Userpoll tables, "Overall" on AP tables (it copies AP Overall).
function overallRankingLabel(block = activeWeekBlock()) {
    const isAp = ON_AP_PAGE || !!block?.id.startsWith("week-ap-");
    return isAp ? "Overall" : "Official RCBB";
}

function syncRankingsMenu(root = document) {
    root.querySelectorAll(".settings-item[data-ranking='Overall']").forEach(el => {
        el.textContent = overallRankingLabel();
    });
    root.querySelectorAll("[data-ranking]").forEach(el => {
        const on = _shownRankings.has(el.dataset.ranking);
        el.classList.toggle("active", on);
        el.setAttribute("aria-pressed", on ? "true" : "false");
    });
    root.querySelectorAll("[data-action='rankings']").forEach(el => {
        el.classList.toggle("active", _shownRankings.size > 0);
    });
    syncAppMenu();
}

function toggleRanking(key) {
    if (!RANKING_ROWS.includes(key)) return;
    if (!_shownRankings.delete(key)) _shownRankings.add(key);
    try { localStorage.setItem(RANKINGS_KEY, JSON.stringify(RANKING_ROWS.filter(k => _shownRankings.has(k)))); } catch (e) {}
    syncRankingsMenu();
    // Other weeks catch up when shown (showWeek / showApWeek call syncRankingRows)
    syncRankingRows(activeWeekBlock());
}

// L keybind
function toggleOverallRow() { toggleRanking("Overall"); }

// After the last shown ranking row that comes before it in RANKING_ROWS, else first.
function _placeRankingRow(tbody, row) {
    const idx = RANKING_ROWS.indexOf(row.dataset.ranking);
    const before = Array.from(tbody.querySelectorAll(":scope > .overall-row"))
        .filter(r => RANKING_ROWS.indexOf(r.dataset.ranking) < idx);
    const anchor = before[before.length - 1];
    if (anchor) anchor.after(row); else tbody.prepend(row);
}

function _overallRankingRow(block, aggRow) {
    const row = aggRow.cloneNode(true);
    row.className = "overall-row";
    row.dataset.ranking = "Overall";
    row.dataset.voterAlias = getVoterName(aggRow);
    row.querySelectorAll(".pin-btn, .similar-btn, .voter-menu-btn, .delta-label, .avg-label, .consensus-dist")
        .forEach(el => el.remove());
    row.querySelectorAll(".team-logo").forEach(img => { img.dataset.bound = ""; });
    const nameEl = row.querySelector(".voter-name");
    if (nameEl) nameEl.textContent = overallRankingLabel(block);
    const cell = row.querySelector(".voter-cell");
    if (cell) {
        cell.dataset.bound = "1"; // skip bindVoterCells (no pin/history buttons)
        cell.addEventListener("click", () => {
            if (deltaMode !== "off") return;
            if (row.classList.toggle("row-delta")) {
                applyDeltaToRow(row, block.id, buildDeltaData(), getSortedTabs());
            } else {
                row.querySelectorAll(".delta-label, .avg-label").forEach(el => el.remove());
            }
        });
    }
    return row;
}

// A Data Ballots-style ranking row (tpl) turned into a top-of-table ranking row.
function _sourceRankingRow(tpl, key) {
    const row = tpl.cloneNode(true);
    row.className = "overall-row ranking-row";
    row.dataset.ranking = key;
    delete row.dataset.group;
    row.querySelectorAll(".team-logo").forEach(img => { img.dataset.bound = ""; });
    const cell = row.querySelector(".voter-cell");
    if (cell) {
        cell.dataset.bound = "1";
        // Labels are prebuilt: in Off, clicking the name opens the row's movement
        cell.addEventListener("click", () => { if (deltaMode === "off") row.classList.toggle("row-delta"); });
    }
    return row;
}

// Template row for a non-Overall ranking (Promise<tr|null>), cached per block.
function _rankingTemplate(block, key) {
    const cache = block._rankingTpl || (block._rankingTpl = {});
    if (cache[key]) return cache[key];
    const weekId = block.id;
    let p;
    if (key === "AP 25") p = buildEspnApRow(weekId);
    else if (key === "BPI" || key === "SOR") p = buildSnapshotRow(weekId, key);
    else if (RANKING_TENURE[key]) {
        const tabs = getSortedTabs();
        const i = tabs.findIndex(t => t.dataset.week === weekId);
        const prev = tabs[i + 1]?.dataset.year === tabs[i]?.dataset.year ? tabs[i + 1].dataset.week : null;
        p = Promise.resolve(buildTenureRow(RANKING_TENURE[key], weekId, prev, buildDeltaData(true)));
    } else p = Promise.resolve(null);
    p = p.then(tr => {
        if (!tr) { delete cache[key]; return null; } // retry on the next show
        const name = tr.querySelector(".voter-name");
        if (RANKING_TENURE[key]?.tip) name.title = RANKING_TENURE[key].tip; // label is already "key (N)"
        else name.textContent = key;
        return tr;
    }, () => { delete cache[key]; return null; });
    return cache[key] = p;
}

function syncRankingRows(block) {
    if (!block) return;
    const sections = block.querySelectorAll(".ballot-section");
    const tbodies = [sections[0], sections[1]].map(s => s?.querySelector("tbody"))
        .filter(tb => tb && tb.querySelector(".voter-row")); // skip sections with no ballots
    if (!tbodies.length) return;
    tbodies.forEach(tb => tb.querySelectorAll(":scope > .overall-row:not(.filter-ranking-row)").forEach(r => {
        if (!_shownRankings.has(r.dataset.ranking)) r.remove();
    }));
    syncFilterRankingRow(block);
    const isAp = ON_AP_PAGE || block.id.startsWith("week-ap-");
    const year = getSortedTabs().find(t => t.dataset.week === block.id)?.dataset.year;
    const userpollOnly = !isAp && year && !isHiddenYear(year);
    const missing = key => tbodies.filter(tb => !tb.querySelector(`:scope > .overall-row[data-ranking="${CSS.escape(key)}"]`));

    RANKING_ROWS.forEach(key => {
        if (!_shownRankings.has(key) || !missing(key).length) return;
        if (key === "Overall") {
            const aggRow = sections[2]?.querySelector(".voter-row:not(.row-weighted-ranking):not(.row-pinned-agg)");
            if (aggRow) missing(key).forEach(tb => _placeRankingRow(tb, _overallRankingRow(block, aggRow)));
            return;
        }
        if (!userpollOnly) return;
        _rankingTemplate(block, key).then(tpl => {
            if (!tpl || !_shownRankings.has(key)) return;
            missing(key).forEach(tb => _placeRankingRow(tb, _sourceRankingRow(tpl, key)));
            bindTeamLogos(block);
        });
    });
}

async function showWeek(weekId) {
    document.querySelectorAll(".week-block").forEach(b => b.style.display = "none");
    document.querySelectorAll(".week-tab").forEach(t => t.classList.remove("active"));
    const block = document.getElementById(weekId);
    if (block) block.style.display = "block";
    const tab = document.querySelector(`.week-tab[data-week="${weekId}"]`);
    if (tab) tab.classList.add("active");

    if (tab) {
        const wn = parseInt(tab.dataset.weeknum);
        if (!isMobile()) {
            document.getElementById("week-text").innerText = "#" + padWeekNum(displayWeekNum(tab));
            document.getElementById("year-text").innerText = tab.dataset.year;
            rebuildWeekPicker();
        }
        updateFavicon(wn);
    }

    const toggleText = document.getElementById("toggle-text").innerText;
    const isProvisional = !isMobile() && toggleText === "Provisional Ballots";
    const isAggregate = !isMobile() && toggleText === "Data Ballots";
    if (block) {
        block.querySelectorAll(".ballot-section").forEach(s => s.style.display = "none");
        const sections = block.querySelectorAll(".ballot-section");
        let targetSection;
        if (isAggregate && sections[2]) targetSection = sections[2];
        else if (isProvisional) targetSection = sections[1];
        else targetSection = sections[0];
        if (targetSection) targetSection.style.display = "block";
        else if (sections[0]) sections[0].style.display = "block";
        syncRankingRows(block);
        lazyLoadWeek(block);
        refreshBlockLogos(block);
        if (isAggregate) {
            const newActiveTab = document.querySelector(".week-tab.active");
            if (newActiveTab) {
                if (ON_AP_PAGE) {
                    injectApWeightedRankingRow(block, newActiveTab.dataset.week, newActiveTab.dataset.year);
                } else {
                    injectWeightedRankingRow(newActiveTab, block);
                }
            }
        }
    }

    bindTeamLogos();
    bindRankHeaders();
    bindVoterCells();
    applyTableSort(currentSort);
    updateAvgRankLines();
    if (block) { if (_outliersMode) applyOutliers(block); else clearOutliers(block); }
    ensureDeltaLabels(block);
    syncDeltaControls();
}

// Show a specific AP week — the AP-mode equivalent of showWeek().
// Updates _apCurrentYear/_apCurrentWeekNum, hides the previous AP block,
// loads the year fragment if needed, shows the new block, and rebuilds pickers.
async function showApWeek(year, weekNum) {
    year = String(year);
    weekNum = String(weekNum);

    // Hide previous AP block
    if (_apCurrentYear && _apCurrentWeekNum) {
        const prev = document.getElementById(`week-ap-${_apCurrentYear}-${_apCurrentWeekNum}`);
        if (prev) prev.style.display = "none";
    }
    _apCurrentYear = year;
    _apCurrentWeekNum = weekNum;

    await loadApYear(year);
    const apBlock = document.getElementById(`week-ap-${year}-${weekNum}`);
    if (apBlock) {
        apBlock.style.display = "";
        apBlock.querySelectorAll(".ballot-section").forEach(s => s.style.display = "none");
        const apSections = apBlock.querySelectorAll(".ballot-section");
        const apToggleText = document.getElementById("toggle-text").innerText;
        const showApAggregate = !isMobile() && apToggleText === "Associated Press Data";
        if (showApAggregate && apSections[2]) {
            apSections[2].style.display = "block";
        } else if (apSections[0]) {
            apSections[0].style.display = "block";
        }
        syncRankingRows(apBlock);
        lazyLoadWeek(apBlock);
        refreshBlockLogos(apBlock);
        if (showApAggregate) injectApWeightedRankingRow(apBlock, `week-ap-${year}-${weekNum}`, year);
        ensureDeltaLabels(apBlock);
    }
    syncDeltaControls();

    if (!isMobile()) {
        const apTab = document.querySelector(`.week-tab[data-poll="ap"][data-year="${year}"][data-weeknum="${weekNum}"]`);
        const wn = parseInt(weekNum);
        const weekDisplay = "#" + padWeekNum(apTab ? displayWeekNum(apTab) : wn);
        document.getElementById("week-text").innerText = weekDisplay;
        document.getElementById("year-text").innerText = year;
        rebuildYearPicker();
        rebuildWeekPicker();
    }

    bindTeamLogos();
    bindRankHeaders();
    bindVoterCells();
    applyTableSort(currentSort);
    updateAvgRankLines();
    if (apBlock && _outliersMode) applyOutliers(apBlock);
}

// Enter Associated Press mode from whatever userpoll week is currently active.
async function switchToApBallots() {
    const activeTab = document.querySelector(".week-tab.active");
    if (!activeTab || activeTab.dataset.poll === "ap") return;
    const year = activeTab.dataset.year;
    const weekNum = activeTab.dataset.weeknum;

    document.getElementById("toggle-text").innerText = "Associated Press";

    // Hide userpoll block
    const activeBlock = document.getElementById(activeTab.dataset.week);
    if (activeBlock) activeBlock.style.display = "none";

    // Load AP year so we can find which weeks exist
    await loadApYear(year);
    let targetWeekNum = weekNum;
    const apTabsForYear = getSortedApTabs().filter(t => t.dataset.year === year);
    const exactMatch = apTabsForYear.find(t => t.dataset.weeknum === weekNum);
    if (!exactMatch && apTabsForYear.length > 0) {
        // Find the closest available AP week
        const closest = apTabsForYear.reduce((best, t) =>
            Math.abs(parseInt(t.dataset.weeknum) - parseInt(weekNum)) <
            Math.abs(parseInt(best.dataset.weeknum) - parseInt(weekNum)) ? t : best
        );
        targetWeekNum = closest.dataset.weeknum;
    }

    await showApWeek(year, targetWeekNum);
}

// Exit Associated Press mode and restore the userpoll view.
function exitApBallots() {
    if (!_apCurrentYear || !_apCurrentWeekNum) return;

    // Hide current AP block
    const apBlock = document.getElementById(`week-ap-${_apCurrentYear}-${_apCurrentWeekNum}`);
    if (apBlock) apBlock.style.display = "none";

    _apCurrentYear = null;
    _apCurrentWeekNum = null;

    document.getElementById("toggle-text").innerText = "Official Ballots";

    // Restore userpoll block for the current userpoll active tab
    const activeTab = document.querySelector(".week-tab.active");
    if (activeTab && activeTab.dataset.poll !== "ap") {
        const activeBlock = document.getElementById(activeTab.dataset.week);
        if (activeBlock) {
            activeBlock.style.display = "";
            activeBlock.querySelectorAll(".ballot-section").forEach(s => s.style.display = "none");
            const sections = activeBlock.querySelectorAll(".ballot-section");
            if (sections[0]) sections[0].style.display = "block";
        }
        if (!isMobile()) {
            document.getElementById("week-text").innerText = "#" + padWeekNum(displayWeekNum(activeTab));
            document.getElementById("year-text").innerText = activeTab.dataset.year;
            rebuildYearPicker();
            rebuildWeekPicker();
        }
    }

    _deltaDataCache = null;
    applyTableSort(currentSort);
    updateAvgRankLines();
    if (_outliersMode) {
        const curTab = document.querySelector(".week-tab.active");
        if (curTab) { const b = document.getElementById(curTab.dataset.week); if (b) applyOutliers(b); }
    }
}

// Toggle: Official ↔ Provisional (userpoll), Associated Press ↔ Associated Press Data (AP index mode), Associated Press ↔ Data Ballots (ap-ballots.html)
document.getElementById("toggle-text").addEventListener("click", async () => {
    const current = document.getElementById("toggle-text").innerText;

    // AP mode on index.html: cycle Associated Press ↔ Associated Press Data
    if (_apCurrentYear && _apCurrentWeekNum) {
        if (current === "Associated Press") {
            showAggregateSection();
        } else if (current === "Associated Press Data") {
            const apBlock = document.getElementById(`week-ap-${_apCurrentYear}-${_apCurrentWeekNum}`);
            if (!apBlock) return;
            const sections = apBlock.querySelectorAll(".ballot-section");
            sections.forEach(s => s.style.display = "none");
            if (sections[0]) sections[0].style.display = "block";
            document.getElementById("toggle-text").innerText = "Associated Press";
            _deltaDataCache = null;
            applyTableSort(currentSort);
            updateAvgRankLines();
            if (_outliersMode) applyOutliers(apBlock);
        }
        return;
    }

    // ap-ballots.html: cycle Associated Press ↔ Data Ballots
    if (ON_AP_PAGE) {
        if (current === "Associated Press") {
            showAggregateSection();
        } else {
            // Data Ballots → Associated Press
            const activeTab = document.querySelector(".week-tab.active");
            if (!activeTab) return;
            const activeBlock = document.getElementById(activeTab.dataset.week);
            if (!activeBlock) return;
            const sections = activeBlock.querySelectorAll(".ballot-section");
            sections.forEach(s => s.style.display = "none");
            if (sections[0]) sections[0].style.display = "block";
            document.getElementById("toggle-text").innerText = "Associated Press";
            _deltaDataCache = null;
            applyTableSort(currentSort);
            updateAvgRankLines();
            if (_outliersMode) applyOutliers(activeBlock);
        }
        return;
    }

    // Normal userpoll toggle: Official ↔ Provisional
    const activeTab = document.querySelector(".week-tab.active");
    if (!activeTab) return;
    const activeBlock = document.getElementById(activeTab.dataset.week);
    if (!activeBlock) return;
    const sections = activeBlock.querySelectorAll(".ballot-section");
    sections.forEach(s => s.style.display = "none");

    if (current === "Official Ballots") {
        if (sections[1]) sections[1].style.display = "block";
        document.getElementById("toggle-text").innerText = "Provisional Ballots";
    } else {
        // Provisional → Official
        if (sections[0]) sections[0].style.display = "block";
        document.getElementById("toggle-text").innerText = "Official Ballots";
    }
    _deltaDataCache = null;
    applyTableSort(currentSort);
    updateAvgRankLines();
    if (_outliersMode) applyOutliers(activeBlock);
});


function injectWeightedRankingRow(activeTab, activeBlock) {
    const activeYear = activeTab.dataset.year;
    const yearTabs = getSortedTabs().filter(t => t.dataset.year === activeYear);
    const deltaData = buildDeltaData(true);
    _injectTenureRows(activeBlock, activeTab.dataset.week, yearTabs, deltaData);
    applyDataBallotOrder(activeBlock);
    injectEspnApRow(activeBlock, activeTab.dataset.week);
    injectBpiRow(activeBlock, activeTab.dataset.week);
    injectSorRow(activeBlock, activeTab.dataset.week);
}

// {conf: [teams]} for a season (later seasons reuse the last defined one), or null before 2025.
function conferenceTable(year) {
    if (typeof CONFERENCE_DATA === "undefined") return null;
    const seasons = Object.keys(CONFERENCE_DATA.seasons).map(Number).sort((a, b) => a - b);
    year = Number(year);
    if (!seasons.length || year < seasons[0]) return null;
    return CONFERENCE_DATA.seasons[Math.min(year, seasons[seasons.length - 1])];
}

// Overall points for one week's official ballots: {team: pts}.
function weekBallotPoints(weekBallots) {
    const pts = {};
    Object.entries(weekBallots || {}).forEach(([user, teams]) => {
        if (user === "Official Overall" || user === "AP Overall") return;
        teams.slice(0, 25).forEach((t, i) => { pts[t] = (pts[t] || 0) + (25 - i); });
    });
    return pts;
}

// One ranking row (name cell + 25 logo cells with delta and points labels).
// pts = {team: points}; prevRankOf = {team: last week's rank in the same ranking}.
// key = the row's id for the saved drag order (defaults to the label).
function _buildPointsRankingRow(label, ranked, pts, prevRankOf, hasPrev, key = label) {
    const tr = document.createElement("tr");
    tr.className = "voter-row row-weighted-ranking";
    tr.dataset.group = key;
    const nameTd = document.createElement("td");
    nameTd.innerHTML = `<div class="voter-cell"><span class="voter-name"></span></div>`;
    nameTd.querySelector(".voter-name").textContent = label;
    tr.appendChild(nameTd);

    for (let i = 0; i < 25; i++) {
        const td = document.createElement("td");
        td.className = "logo-cell";
        const team = ranked[i];
        if (team) {
            const img = document.createElement("img");
            img.className = "logo team-logo";
            img.dataset.team = team;
            setBallotLogo(img, team);
            td.appendChild(img);

            const delta = document.createElement("span");
            delta.className = "delta-label";
            if (!hasPrev) { delta.textContent = "—"; delta.classList.add("delta-same"); }
            else setDeltaLabel(delta, (prevRankOf[team] || 26) - (i + 1)); // unranked = #26
            td.appendChild(delta);

            const ptsLabel = document.createElement("span");
            ptsLabel.className = "avg-label";
            ptsLabel.textContent = pts[team];
            ptsLabel.title = "Points";
            td.appendChild(ptsLabel);
        }
        tr.appendChild(td);
    }
    return tr;
}

// ── Tenure rankings (Data Ballots, Userpoll only) ────────────────────────────
// Overall points from only the official ballots of voters in a tenure band
// (TENURE_COUNTS = career ballots, the same numbers as the Tenure leaderboard).
const TENURE_GROUPS = [
    // Non-overlapping bands; a season is roughly 18–20 ballots. `key` is the old label,
    // kept as the drag-order id so saved orders (localStorage dataBallotOrder) still apply.
    { key: "Rookies",     label: "20- Ballots",   test: n => n <= 20 },
    { key: "2–5 Seasons", label: "21-99 Ballots", test: n => n > 20 && n < 100 },
    { key: "Veterans",    label: "100+ Ballots",  test: n => n >= 100 },
];

function tenureBallots(weekBallots, test) {
    const out = {};
    Object.entries(weekBallots || {}).forEach(([user, teams]) => {
        if (user === "Official Overall" || user === "AP Overall") return;
        if (test(TENURE_COUNTS[user] ?? 0)) out[user] = teams;
    });
    return out;
}

function _injectTenureRows(block, weekId, yearTabs, deltaData) {
    const aggTbody = block.querySelectorAll(".ballot-section")[2]?.querySelector("tbody");
    if (!aggTbody) return;
    const expanded = new Set();
    aggTbody.querySelectorAll(".row-tenure-ranking").forEach(r => {
        if (r.classList.contains("row-delta")) expanded.add(r.dataset.group);
        r.remove();
    });

    const currIdx = yearTabs.findIndex(t => t.dataset.week === weekId);
    const prevWeekId = currIdx + 1 < yearTabs.length ? yearTabs[currIdx + 1].dataset.week : null;

    // After the last ranking row (else Overall)
    const rankRows = aggTbody.querySelectorAll(".row-weighted-ranking");
    let anchor = rankRows[rankRows.length - 1] || aggTbody.querySelector(".voter-row:not(.row-pinned-agg)");
    TENURE_GROUPS.forEach(group => {
        const tr = buildTenureRow(group, weekId, prevWeekId, deltaData);
        if (!tr) return;
        if (expanded.has(group.key)) tr.classList.add("row-delta");
        if (anchor) anchor.after(tr); else aggTbody.appendChild(tr);
        anchor = tr;
    });
    bindTeamLogos();
}

// One tenure-band row ({key, label, test}), or null when no ballot in the band that week.
function buildTenureRow(group, weekId, prevWeekId, deltaData) {
    const ballots = tenureBallots(deltaData[weekId], group.test);
    const pts = weekBallotPoints(ballots);
    if (!Object.keys(pts).length) return null;
    const voters = Object.values(ballots).filter(t => t && t.length).length;
    const ranked = Object.keys(pts).sort((a, b) => pts[b] - pts[a]).slice(0, 25);
    const prevPts = prevWeekId ? weekBallotPoints(tenureBallots(deltaData[prevWeekId], group.test)) : {};
    const hasPrev = Object.keys(prevPts).length > 0;
    const prevRankOf = {};
    Object.keys(prevPts).sort((a, b) => prevPts[b] - prevPts[a]).slice(0, 25)
        .forEach((t, i) => { prevRankOf[t] = i + 1; });
    const tr = _buildPointsRankingRow(`${group.label} (${voters})`, ranked, pts, prevRankOf, hasPrev, group.key);
    tr.classList.add("row-tenure-ranking");
    return tr;
}

// ── AP Top 25 row (Data Ballots, Userpoll only) ─────────────────────────────
// The official AP poll for the same week, live from ESPN's core API (CORS open, history back
// to at least 2017). ESPN AP week N = userpoll week N (pre-season = ESPN week 1); checked by
// ranking similarity for 2017/2020/2022 and by date for 2026. ESPN's numbering has holes and
// misfiled weeks (2026: week 9 missing, week 2 holds the final poll dated Apr 7), so weeks with
// a poll deadline must also match by date (ESPN dates AP polls Monday 07:00/08:00 UTC, our
// deadline is the same Monday 10 AM ET); if type-2 week N misses, the postseason (type 3) polls
// are tried. Legacy weeks (no deadline) trust the number and never use postseason polls.
const ESPN_CORE_BASE = "https://sports.core.api.espn.com/v2/sports/basketball/leagues/mens-college-basketball";
const ESPN_AP_MATCH_MS = 3 * 86400000;
const ESPN_AP_LABEL = "AP Top 25";

// {date, ranks: [{id, rank, prev, pts, fpv}]}, or {missing: true} when ESPN has no such poll.
function fetchEspnApPoll(season, type, week) {
    return _espnCached(`ap:${season}:${type}:${week}`, async () => {
        let json;
        try { json = await _espnJson(`${ESPN_CORE_BASE}/seasons/${season}/types/${type}/weeks/${week}/rankings/1`); }
        catch (e) { if (/HTTP 404\b/.test(e.message)) return { missing: true }; throw e; }
        const ranks = (json.ranks || []).map(e => ({
            id: (/teams\/(\d+)/.exec(e.team?.$ref || "") || [])[1] || null,
            rank: e.current, prev: e.previous || 0,
            pts: Math.round(e.points || 0), fpv: e.firstPlaceVotes || 0,
        })).filter(e => e.id && e.rank).sort((a, b) => a.rank - b.rank);
        // Others receiving votes, by points.
        const others = (json.others || []).map(e => ({
            id: (/teams\/(\d+)/.exec(e.team?.$ref || "") || [])[1] || null,
            pts: Math.round(e.points || 0),
        })).filter(e => e.id && e.pts > 0).sort((a, b) => b.pts - a.pts);
        return { date: json.date, ranks, others };
    });
}

async function espnApPollForWeek(weekId) {
    const tab = getSortedTabs().find(t => t.dataset.week === weekId);
    if (!tab) return null;
    const season = tab.dataset.year;
    const pre = isPreseasonTab(tab);
    // Pre-season ballots can be saved long after the poll (2025's were re-saved in Feb): no date check.
    const deadline = pre ? null : pollDeadline(weekId);
    const ok = p => p && !p.missing && p.ranks.length &&
        (!deadline || Math.abs(Date.parse(p.date) - deadline) <= ESPN_AP_MATCH_MS);
    const first = await fetchEspnApPoll(season, 2, pre ? 1 : Number(tab.dataset.weeknum));
    if (ok(first)) return first;
    if (!deadline) return null;
    for (const w of [1, 2, 3]) {
        const p = await fetchEspnApPoll(season, 3, w);
        if (ok(p)) return p;   // no early exit on 404: 2026 has only type-3 week 3
    }
    return null;
}

// The AP poll behind team views (Team Stats, Compare): Userpoll ranks stay on ballot stats (Week /
// Year stats, reports), team views show the AP rank. AP weeks (AP mode, the AP page) use their own
// ballots (reportPoll()); Userpoll weeks the ESPN AP poll matched to the week (espnApPollForWeek()).
// → {rows: [{key, id}] in poll order (top 25, then others receiving votes), rankK: key → rank (1–25)}
//   | null when there is no matching AP poll. Cached per week in _teamApPolls once loaded.
const _teamApPolls = {};
const teamApIsAp = weekId => _apCurrentYear !== null || ON_AP_PAGE || String(weekId).startsWith("week-ap-");
// Sync: the poll, null (none), or undefined while it still has to load (then use loadTeamApPoll()).
function teamApPoll(weekId) {
    if (!weekId) return null;
    if (teamApIsAp(weekId)) {
        const p = reportPoll(weekId);
        const rankK = {};
        Object.entries(p.rankK).forEach(([k, r]) => { if (r <= 25) rankK[k] = r; });
        return { rows: p.order.map(t => ({ key: t, id: espnIdFor(t) || null })), rankK };
    }
    return _teamApPolls[weekId];
}
async function loadTeamApPoll(weekId) {
    const have = teamApPoll(weekId);
    if (have !== undefined) return have;
    let poll;
    try { poll = await espnApPollForWeek(weekId); } catch { return null; }   // not cached: retried next time
    if (!poll) return (_teamApPolls[weekId] = null);
    const rankK = {};
    const rows = [...poll.ranks.slice(0, 25), ...(poll.others || [])].map(e => {
        const key = espnTeamKey(e.id) || null;
        if (key && e.rank && e.rank <= 25) rankK[key] = e.rank;
        return { key, id: e.id };
    });
    return (_teamApPolls[weekId] = { rows, rankK });
}

async function injectEspnApRow(block, weekId) {
    if (ON_AP_PAGE || !block || weekId.startsWith("week-ap-")) return;
    const token = block._espnApToken = {};
    const tr = await buildEspnApRow(weekId);
    if (block._espnApToken !== token) return;
    const aggTbody = block.querySelectorAll(".ballot-section")[2]?.querySelector("tbody");
    if (!aggTbody) return;
    const old = aggTbody.querySelector(".row-espn-ap");
    const expanded = old?.classList.contains("row-delta");
    old?.remove();
    if (!tr) return;
    if (expanded) tr.classList.add("row-delta");
    _insertSourceRow(block, aggTbody, tr);
}

// The ESPN AP poll row for a userpoll week, or null when ESPN has no matching poll.
async function buildEspnApRow(weekId) {
    let poll;
    try { poll = await espnApPollForWeek(weekId); } catch { poll = null; }
    if (!poll) return null;

    // Teams missing from ESPN_IDS get a placeholder key, then ESPN's logo below.
    const keyOf = e => espnTeamKey(e.id) || `espn:${e.id}`;
    const ranked = poll.ranks.slice(0, 25).map(keyOf);
    const pts = {}, prevRankOf = {};
    poll.ranks.forEach(e => { pts[keyOf(e)] = e.pts; if (e.prev) prevRankOf[keyOf(e)] = e.prev; });
    const hasPrev = poll.ranks.some(e => e.prev);
    const tr = _buildPointsRankingRow(ESPN_AP_LABEL, ranked, pts, prevRankOf, hasPrev);
    tr.classList.add("row-espn-ap");
    const nameCell = tr.querySelector(".voter-name");
    nameCell.title = `ESPN, ${new Date(poll.date).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}`;
    tr.querySelectorAll("img.team-logo").forEach((img, i) => {
        const e = poll.ranks[i];
        const ptsLabel = img.parentElement.querySelector(".avg-label");
        if (ptsLabel && e.fpv) ptsLabel.title = `${e.fpv} first-place`;
        if (img.dataset.team.startsWith("espn:")) {
            img.classList.remove("team-logo");
            delete img.dataset.team;
            img.src = espnLogoUrl(e.id);
        }
    });
    return tr;
}

// Rows from outside sources (ESPN AP poll, BPI, SOR) go right after Overall, in this order,
// whichever arrives first; the saved drag order then applies.
const SOURCE_ROW_ORDER = ["Overall", "AP Top 25", "BPI", "SOR"];
function _insertSourceRow(block, aggTbody, tr) {
    const mine = SOURCE_ROW_ORDER.indexOf(tr.dataset.group);
    const rows = Array.from(aggTbody.querySelectorAll(":scope > .voter-row:not(.row-pinned-agg)"));
    const before = rows.filter(r => { const i = SOURCE_ROW_ORDER.indexOf(dataBallotRowKey(r)); return i !== -1 && i < mine; });
    const anchor = before[before.length - 1];
    if (anchor) anchor.after(tr); else aggTbody.prepend(tr);
    applyDataBallotOrder(block);
    bindVoterCells(block);
    bindTeamLogos(block);
}

// ── BPI row (Data Ballots, Userpoll only) ───────────────────────────────────
// ESPN's BPI top 25 as of the poll, from bpi-YEAR.json (bpi_history.py, --bpi; same origin,
// BPI_FILES lists the seasons). ESPN keeps no BPI history, so the daily refresh workflow
// records one snapshot per poll week (Monday morning, after ESPN's overnight update).
// A week with a deadline uses the latest snapshot within BPI_MATCH_BEFORE_MS before to
// BPI_MATCH_AFTER_MS after it; a week without one (legacy 2016–2022) only gets the season's
// final snapshot, and only if it is the season's last week (those are post-tournament polls).
const BPI_MATCH_BEFORE_MS = 4 * 86400000;
const BPI_MATCH_AFTER_MS = 12 * 3600000;
const _bpiHistory = {};   // season → Promise<snapshots[]>

function fetchBpiHistory(season) {
    if (typeof BPI_FILES === "undefined" || !BPI_FILES.includes(Number(season))) return Promise.resolve([]);
    if (!_bpiHistory[season]) {
        _bpiHistory[season] = fetch(`bpi-${season}.json`)
            .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
            .then(d => (d.snapshots || []).map(s => ({ ...s, at: Date.parse(s.asOf) })))
            .catch(e => { delete _bpiHistory[season]; throw e; });
    }
    return _bpiHistory[season];
}

// tabs = the season's tabs, newest first (getSortedTabs order).
function bpiSnapshotForTab(snaps, tabs, i) {
    const tab = tabs[i];
    if (!tab) return null;
    const deadline = isPreseasonTab(tab) ? null : pollDeadline(tab.dataset.week);
    if (!deadline) return i === 0 ? snaps.find(s => s.final) || null : null;
    const fit = snaps.filter(s => s.at >= deadline - BPI_MATCH_BEFORE_MS && s.at <= deadline + BPI_MATCH_AFTER_MS);
    return fit[fit.length - 1] || null;
}

// BPI and SOR rows share the snapshots: `teams` = [key, rank, bpi] by BPI rank, `sor` =
// [key, sorrank, wins, losses] by SOR rank (2025+ only; older snapshots have none, so no row).
const SNAPSHOT_ROWS = {
    BPI: {
        cls: "row-bpi", tokenKey: "_bpiToken", list: s => s.teams,
        title: "ESPN Basketball Power Index",
        label: t => t[2].toFixed(1), tip: t => `#${t[1]}`,
    },
    SOR: {
        cls: "row-sor", tokenKey: "_sorToken", list: s => s.sor,
        title: "ESPN Strength of Record",
        label: t => `${t[2]}-${t[3]}`, tip: t => `#${t[1]}`,
    },
};

function injectBpiRow(block, weekId) { return _injectSnapshotRow(block, weekId, "BPI"); }
function injectSorRow(block, weekId) { return _injectSnapshotRow(block, weekId, "SOR"); }

async function _injectSnapshotRow(block, weekId, kind) {
    if (ON_AP_PAGE || !block || weekId.startsWith("week-ap-")) return;
    const cfg = SNAPSHOT_ROWS[kind];
    const token = block[cfg.tokenKey] = {};
    const tr = await buildSnapshotRow(weekId, kind);
    if (block[cfg.tokenKey] !== token) return;
    const aggTbody = block.querySelectorAll(".ballot-section")[2]?.querySelector("tbody");
    if (!aggTbody) return;
    const old = aggTbody.querySelector("." + cfg.cls);
    const expanded = old?.classList.contains("row-delta");
    old?.remove();
    if (!tr) return;
    if (expanded) tr.classList.add("row-delta");
    _insertSourceRow(block, aggTbody, tr);
}

// The BPI or SOR row ("BPI" | "SOR") for a userpoll week, or null when no snapshot fits it.
async function buildSnapshotRow(weekId, kind) {
    const cfg = SNAPSHOT_ROWS[kind];
    const season = getSortedTabs().find(t => t.dataset.week === weekId)?.dataset.year;
    let snaps;
    try { snaps = season ? await fetchBpiHistory(season) : []; } catch { snaps = []; }

    const tabs = getSortedTabs().filter(t => t.dataset.year === season);
    const i = tabs.findIndex(t => t.dataset.week === weekId);
    const snap = bpiSnapshotForTab(snaps, tabs, i);
    const list = snap && cfg.list(snap);
    if (!list?.length) return null;
    const prevSnap = bpiSnapshotForTab(snaps, tabs, i + 1);
    const prevList = prevSnap && cfg.list(prevSnap);
    const top = list.slice(0, 25);
    const ranked = top.map(t => t[0]);
    const pts = {}, prevRankOf = {};
    top.forEach(t => { pts[t[0]] = cfg.label(t); });
    (prevList || []).forEach(t => { prevRankOf[t[0]] = t[1]; });
    const tr = _buildPointsRankingRow(kind, ranked, pts, prevRankOf, !!prevList?.length);
    tr.classList.add(cfg.cls);
    const when = new Date(snap.at).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
    tr.querySelector(".voter-name").title = `${cfg.title}${snap.final ? " (final)" : ""}, ${when}`;
    tr.querySelectorAll("img.team-logo").forEach((img, j) => {
        const t = top[j];
        const label = img.parentElement.querySelector(".avg-label");
        if (label) label.title = cfg.tip(t);
        if (t[0].startsWith("espn:")) {
            img.classList.remove("team-logo");
            delete img.dataset.team;
            img.src = espnLogoUrl(t[0].slice(5));
        }
    });
    return tr;
}

// ── Data Ballots row order (drag to reorder) ────────────────────────────────
// The Overall row and the tenure ranking rows can be dragged up and down by
// their name cell. The order is a per-viewer preference saved in localStorage
// (by row label) and re-applied whenever the rows are rebuilt.
const DATA_BALLOT_ORDER_KEY = "dataBallotOrder";

function dataBallotRowKey(row) {
    if (row.classList.contains("row-weighted-ranking")) return row.dataset.group || null;
    const n = getVoterName(row);
    return n === "Official Overall" || n === "AP Overall" ? "Overall" : null;
}

// The reorderable rows of an aggregate tbody, in DOM order.
function dataBallotRows(tbody) {
    return Array.from(tbody?.querySelectorAll(":scope > .voter-row:not(.row-pinned-agg)") || [])
        .filter(r => dataBallotRowKey(r));
}

function loadDataBallotOrder() {
    try { return JSON.parse(localStorage.getItem(DATA_BALLOT_ORDER_KEY)) || []; } catch { return []; }
}

function applyDataBallotOrder(block) {
    const tbody = block?.querySelectorAll(".ballot-section")[2]?.querySelector("tbody");
    const rows = dataBallotRows(tbody);
    rows.forEach(r => r.classList.add("row-data-draggable"));
    const order = loadDataBallotOrder();
    if (rows.length < 2 || !order.length) return;
    const pos = r => { const i = order.indexOf(dataBallotRowKey(r)); return i === -1 ? order.length + rows.indexOf(r) : i; };
    const sorted = rows.slice().sort((a, b) => pos(a) - pos(b));
    if (sorted.every((r, i) => r === rows[i])) return;
    const marker = document.createComment("");
    rows[0].before(marker);
    sorted.forEach(r => marker.before(r));
    marker.remove();
}

(function initDataBallotDrag() {
    let drag = null;
    document.addEventListener("pointerdown", e => {
        if (e.button !== 0 || e.shiftKey || e.metaKey || e.ctrlKey) return;
        const cell = e.target.closest?.("td:first-child");
        const row = cell?.closest("tr.row-data-draggable");
        if (!row || !row.closest('.ballot-section[id$="-aggregate"]')) return;
        const tbody = row.parentElement;
        if (dataBallotRows(tbody).length < 2) return;
        drag = { row, tbody, startY: e.clientY, active: false };
    });
    document.addEventListener("pointermove", e => {
        if (!drag) return;
        if (!drag.active) {
            if (Math.abs(e.clientY - drag.startY) < 5) return;
            drag.active = true;
            drag.row.classList.add("row-dragging");
            document.body.classList.add("data-ballot-dragging");
        }
        e.preventDefault();
        const others = dataBallotRows(drag.tbody).filter(r => r !== drag.row);
        const mid = r => { const b = r.getBoundingClientRect(); return b.top + b.height / 2; };
        const before = others.find(r => e.clientY < mid(r));
        if (before) {
            if (drag.row.nextElementSibling !== before) before.before(drag.row);
        } else {
            const last = others[others.length - 1];
            if (last && last.nextElementSibling !== drag.row) last.after(drag.row);
        }
    });
    const end = () => {
        if (!drag) return;
        const { active, row, tbody } = drag;
        drag = null;
        if (!active) return;
        row.classList.remove("row-dragging");
        document.body.classList.remove("data-ballot-dragging");
        // Swallow the click that follows the drop so the row doesn't toggle its deltas
        const swallow = ev => { ev.stopPropagation(); ev.preventDefault(); };
        window.addEventListener("click", swallow, true);
        setTimeout(() => window.removeEventListener("click", swallow, true), 0);
        const order = dataBallotRows(tbody).map(dataBallotRowKey);
        const saved = loadDataBallotOrder().filter(k => !order.includes(k));
        try { localStorage.setItem(DATA_BALLOT_ORDER_KEY, JSON.stringify([...order, ...saved])); } catch {}
        document.querySelectorAll(".week-block").forEach(b => { if (b !== tbody.closest(".week-block")) applyDataBallotOrder(b); });
    };
    document.addEventListener("pointerup", end);
    document.addEventListener("pointercancel", end);
})();

// Movement text for a rank change (positive diff = moved up): ▲3 / ▼3, blank for no
// change. Moves of 1–4 get delta-small, which are always grayed out.
function setDeltaLabel(label, diff) {
    if (diff > 0) {
        label.textContent = "▲" + diff;
        label.classList.add("delta-up");
    } else if (diff < 0) {
        label.textContent = "▼" + -diff;
        label.classList.add("delta-down");
    } else {
        label.textContent = "";
        label.classList.add("delta-same");
    }
    if (diff !== 0 && Math.abs(diff) <= 4) label.classList.add("delta-small");
}

function apYearTabs(year) {
    const tabs = ON_AP_PAGE ? getSortedTabs() : getSortedApTabs();
    return tabs.filter(t => t.dataset.year === String(year));
}

function buildApDeltaData(year) {
    if (_apDeltaDataCache[year]) return _apDeltaDataCache[year];
    const data = {};
    apYearTabs(year).forEach(tab => {
        const weekId = tab.dataset.week;
        const block = document.getElementById(weekId);
        if (!block) return;
        data[weekId] = {};
        const section = block.querySelectorAll(".ballot-section")[0];
        if (!section) return;
        section.querySelectorAll(".voter-row").forEach(row => {
            const username = getVoterName(row);
            if (!username) return;
            data[weekId][username] = Array.from(row.querySelectorAll(".team-logo")).map(img => img.dataset.team);
        });
    });
    _apDeltaDataCache[year] = data;
    return data;
}

// AP Data Ballots has only the AP Overall row now (Recency and conference rows were removed).
function injectApWeightedRankingRow(apBlock, apWeekId, year) {
    const aggTbody = apBlock?.querySelectorAll(".ballot-section")[2]?.querySelector("tbody");
    aggTbody?.querySelectorAll(".row-weighted-ranking").forEach(r => r.remove());
    applyDataBallotOrder(apBlock);
}

// Week Stats table (the "Stats" tab of the Stats > Week window). Returns the
// table's inner HTML, or null when the week has no official ballots.
function buildWeekStatsTableHtml(weekId, data = weekBallotData(weekId)) {
    if (!data) return null;
    const { stats, top25, receivingVotes, total, prevRank, prevPts, prevVoters, hasPrev } = data;
    const COLS = 9;

    const buildRow = (team, rank, cls = "") => {
        const s = stats[team];
        // Rank change: ▲3 / ▼3 (arrow via CSS); 1–4 grayed like the Movement labels
        let rankDelta = `<span class="delta-same">—</span>`;
        if (hasPrev && rank <= 25) {
            const diff = (prevRank[team] || 26) - rank;  // unranked = #26
            const small = Math.abs(diff) <= 4 ? " ws-mv-small" : "";
            if (diff > 0) rankDelta = `<span class="delta-up${small}">${diff}</span>`;
            else if (diff < 0) rankDelta = `<span class="delta-down${small}">${-diff}</span>`;
        }
        // Share of points available (25 per voter), and its change in percentage points,
        // since voter counts vary week to week
        const share = s.pts / (25 * total);
        let shareDelta = `<span class="delta-same">—</span>`;
        let shareTip = `${(100 * share).toFixed(1)}% of max points`;
        if (prevVoters) {
            const d = Math.round(1000 * (share - (prevPts[team] || 0) / (25 * prevVoters))) / 10;
            if (d > 0) shareDelta = `<span class="delta-up">+${d.toFixed(1)}</span>`;
            else if (d < 0) shareDelta = `<span class="delta-down">\u2212${(-d).toFixed(1)}</span>`;
            shareTip += ` (${d > 0 ? "+" : d < 0 ? "\u2212" : "\u00b1"}${Math.abs(d).toFixed(1)})`;
        }
        const histTip = `On ${s.count} of ${total} ballots · Avg ${s.avg.toFixed(1)} · Middle 80% ${_wsRangeText(s.hi, s.lo)}`;
        const teamAttr = _wsEsc(team);
        const espnId = espnIdFor(team);
        const espnAttr = espnId ? ` data-espn="${espnId}"` : "";
        return `<tr data-team="${teamAttr}"${cls ? ` class="${cls}"` : ""}>
            <td class="ws-rank">${rank}</td>
            <td class="ws-mv">${rankDelta}</td>
            <td class="ws-logo-cell"><img class="logo-sm records-logo" data-team="${teamAttr}"${espnAttr} alt=""></td>
            <td class="team-col">${_wsEsc(formatTeamName(team))}<span class="ws-rec"></span></td>
            <td class="ws-pts">${s.pts.toLocaleString()}</td>
            <td class="ws-share" title="${shareTip}"><span class="ws-share-bar"><span style="width:${(100 * Math.min(1, share)).toFixed(1)}%"></span></span>${shareDelta}</td>
            <td class="ws-dev">${s.sd != null ? s.sd.toFixed(1) : "—"}</td>
            <td class="ws-hist-col" title="${histTip}">${weekHistSvg(s, { bw: 6, gap: 1, h: 20, mark: "avg" })}</td>
            <td class="ws-res"${espnAttr}></td>
        </tr>`;
    };

    // No fixed column widths: columns fit their content, like the Records table.
    let html = `<thead><tr>
        <th class="ws-rank">#</th>
        <th class="ws-mv" title="Rank change">Δ</th>
        <th></th>
        <th class="team-col">Team</th>
        <th class="ws-pts">Pts</th>
        <th class="ws-share" title="Share of max points · change">Share · ±</th>
        <th class="ws-dev" title="Std. dev. of ranks">Dev</th>
        <th class="ws-hist-col" title="Ballots at each rank">#1 → #25 · NR</th>
        <th class="ws-res">Since last poll</th>
    </tr></thead><tbody>`;
    top25.forEach((team, i) => { html += buildRow(team, i + 1, (i + 1) % 5 === 0 && i < 24 ? "ws-five" : ""); });
    if (receivingVotes.length > 0) {
        html += `<tr class="rv-divider"><td colspan="${COLS}">Receiving votes</td></tr>`;
        receivingVotes.forEach((team, i) => { html += buildRow(team, 26 + i, i >= WEEK_RV_SHOWN ? "ws-rv-more" : ""); });
        const more = receivingVotes.length - WEEK_RV_SHOWN;
        if (more > 0) {
            html += `<tr class="ws-rv-toggle-row"><td colspan="${COLS}"><button type="button" class="ws-rv-toggle"`
                + ` data-more="${more}">Show ${more} more receiving votes</button></td></tr>`;
        }
    }
    html += "</tbody>";
    return html;
}

// Receiving-votes rows shown before "Show N more"; the rest are .ws-rv-more, revealed by
// .ws-rv-open on the table (setWeekRvOpen()), which persists across week navigation.
const WEEK_RV_SHOWN = 5;
let _weekRvOpen = false;
function setWeekRvOpen(statsTable, open) {
    _weekRvOpen = open;
    statsTable.classList.toggle("ws-rv-open", open);
    const btn = statsTable.querySelector(".ws-rv-toggle");
    if (btn) btn.textContent = open ? "Show fewer" : `Show ${btn.dataset.more} more receiving votes`;
}

// Games and records for the Week Stats tab, loaded before the window is drawn.
// → Promise<res>, never rejecting: res = {win (pollResultsWindow() or null), byTeam ({espnId:
// [game]}: each team's completed games in the window, fetchTeamSchedule()'s game shape, or
// null), records ({espnId: [wins, losses]} or null), recTip, failed (Set of ESPN ids whose
// schedule didn't load), quads (fetchQuads() data or null, for trimWeekGames())}.
// With a window, one fetchTeamSchedule() per team (every table team plus last poll's top 25,
// which the storylines need) gives both the record as of the poll deadline (recordAsOf()) and
// the window's games, so the Stats tab needs no scoreboard requests (8 days of
// fetchScoreboardDay() was ~12 MB of JSON). Weeks without a window (AP, legacy 2016–2022) get
// the live standings record, latest week only; pre-season gets nothing.
// Weeks whose deadline is WEEK_GAMES_FINAL_MS past are final, so their records and games are
// kept in localStorage (WEEK_GAMES_CACHE + weekId, the WEEK_GAMES_CACHE_MAX newest) and open
// without any ESPN request.
const WEEK_LOAD_TIMEOUT_MS = 10000;   // draw without games past this; they fill in on arrival
const WEEK_GAMES_CACHE = "weekStatsGames:v1:";
const WEEK_GAMES_CACHE_MAX = 40;
const WEEK_GAMES_FINAL_MS = 12 * 3600 * 1000;
function loadWeekGames(weekId, data) {
    const isAp = weekId.startsWith("week-ap-");
    const tabs = isAp ? getSortedApTabs() : getSortedTabs();
    const i = tabs.findIndex(t => t.dataset.week === weekId);
    const none = { win: null, byTeam: null, records: null };
    if (i === -1 || tabs[i].dataset.weeknum === "0") return Promise.resolve(none);
    const season = tabs[i].dataset.year;
    const win = pollResultsWindow(weekId);
    if (!win) {
        if (i !== 0) return Promise.resolve(none);
        return fetchSeasonRecords(season).then(({ byId }) => {
            const records = {};
            Object.values(byId).forEach(t => { records[t.id] = [t.wins, t.losses]; });
            return { ...none, records, recTip: "Current record" };
        }, () => none);
    }
    const asOf = new Date(win.end).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    const recTip = `Record as of ${asOf}`;
    const quadsP = quadsAvailable(season) ? fetchQuads(season).catch(() => null) : Promise.resolve(null);
    const teams = new Set([...data.top25, ...data.receivingVotes,
        ...Object.keys(data.prevRank).filter(t => data.prevRank[t] <= 25)]);
    const ids = [...new Set([...teams].map(espnIdFor).filter(Boolean))];

    const key = WEEK_GAMES_CACHE + weekId;
    const saved = _weekGamesCacheGet(key, ids);
    if (saved) return quadsP.then(quads => ({ win, recTip, failed: new Set(), quads, ...saved }));

    const schedules = Promise.all(ids.map(id => fetchTeamSchedule(id, season).then(s => [id, s.games], () => [id, null])));
    return Promise.all([schedules, quadsP]).then(([list, quads]) => {
        const byTeam = {}, records = {}, failed = new Set();
        list.forEach(([id, games]) => {
            if (!games) { failed.add(id); return; }
            const { wins, losses } = recordAsOf(games, win.end);
            records[id] = [wins, losses];
            byTeam[id] = games.filter(g => {
                const t = Date.parse(g.date);
                return g.result && t > win.start && t <= win.end;
            });
        });
        if (!failed.size && Date.now() - win.end > WEEK_GAMES_FINAL_MS) _weekGamesCacheSet(key, { byTeam, records });
        return { win, byTeam, records, recTip, failed, quads };
    });
}

// Saved week games: null unless every id has an entry. Opponent keys are re-derived, since
// CONFERENCE_DATA can change between builds.
function _weekGamesCacheGet(key, ids) {
    try {
        const v = JSON.parse(localStorage.getItem(key) || "null");
        if (!v || !ids.every(id => v.records[id] && v.byTeam[id])) return null;
        Object.values(v.byTeam).forEach(gs => gs.forEach(g => { g.opp.key = g.opp.id ? espnTeamKey(g.opp.id) : null; }));
        return { byTeam: v.byTeam, records: v.records };
    } catch (e) { return null; }
}
function _weekGamesCacheSet(key, { byTeam, records }) {
    const slim = {};
    Object.entries(byTeam).forEach(([id, gs]) => {
        slim[id] = gs.map(g => ({ id: g.id, date: g.date, site: g.site,
            opp: { id: g.opp.id, name: g.opp.name, logo: g.opp.logo },
            oppRank: g.oppRank, oppSeed: g.oppSeed, us: g.us, them: g.them, result: g.result,
            postseason: g.postseason, note: g.note }));
    });
    try {
        localStorage.setItem(key, JSON.stringify({ at: Date.now(), byTeam: slim, records }));
        const keys = [];
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k.startsWith(WEEK_GAMES_CACHE)) keys.push(k);
        }
        if (keys.length > WEEK_GAMES_CACHE_MAX) {
            const at = k => { try { return JSON.parse(localStorage.getItem(k)).at || 0; } catch (e) { return 0; } };
            keys.map(k => [k, at(k)]).sort((a, b) => a[1] - b[1])
                .slice(0, keys.length - WEEK_GAMES_CACHE_MAX).forEach(([k]) => localStorage.removeItem(k));
        }
    } catch (e) {}
}

// "W-L" after each team name in the Week Stats table from loadWeekGames()'s records: the team's
// overall record (ESPN, incl. non-D1 and postseason) as of the poll's deadline (what voters had
// seen), or the live record for weeks without a deadline (latest week only).
function fillWeekRecords(statsTable, res) {
    if (!res.records) return;
    statsTable.querySelectorAll("tr[data-team]").forEach(tr => {
        const id = tr.querySelector("td.ws-res")?.dataset.espn;
        const span = tr.querySelector(".ws-rec");
        const r = id && res.records[id];
        if (!r || !span) return;
        span.textContent = `${r[0]}-${r[1]}`;
        span.title = res.recTip;
    });
}

// Games column of the Week Stats table: every game each team played, in date order, each as
// site (vs / @ / N) + opponent logo + score (opponent's AP rank at game time, or seed in the postseason, and name only in the tooltip),
// as many per team as fit on one line of the column (see trimWeekGames()),
// wins in green and losses in red, between the previous poll's deadline and this poll's (pollResultsWindow()),
// i.e. the results voters had seen since their last ballot, from loadWeekGames().
// Weeks without a window (pre-season, AP, pre-2025) hide the column via .ws-no-results.
// res.pending (ESPN slower than WEEK_LOAD_TIMEOUT_MS) shows "…" until the games arrive.
function fillWeekResults(statsTable, res) {
    const win = res.win;
    statsTable.classList.toggle("ws-no-results", !win);
    if (!win) return;
    const fmt = ms => new Date(ms).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    const span = `${fmt(win.start)} – ${fmt(win.end)}`;
    statsTable.querySelectorAll("th.ws-res").forEach(th => { th.title = `Games since last poll (${span})`; });
    const cells = statsTable.querySelectorAll("td.ws-res");
    if (res.pending) {
        cells.forEach(td => { td.innerHTML = `<span class="ws-res-msg">…</span>`; });
        return;
    }
    // As many chips as fit on one line of the Games column (the table is in the page by now)
    let max = WEEK_RESULTS_MAX;
    if (cells[0]?.isConnected) {
        const cs = getComputedStyle(cells[0]);
        const w = cells[0].clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
        max = Math.max(WEEK_RESULTS_MAX, Math.floor((w + WEEK_CHIP_GAP) / (WEEK_CHIP_W + WEEK_CHIP_GAP)));
    }
    cells.forEach(td => {
        const id = td.dataset.espn;
        if (!id) { td.innerHTML = `<span class="ws-res-msg" title="No ESPN id">?</span>`; return; }
        if (res.failed?.has(id) || !res.byTeam?.[id]) { td.innerHTML = `<span class="ws-res-msg" title="ESPN schedule didn't load">!</span>`; return; }
        const games = trimWeekGames(res.byTeam[id], res.quads?.teams, max);
        td.innerHTML = games.length ? `<div class="ws-res-list">${games.map(weekGameChipHtml).join("")}</div>` : "—";
    });
}

// Games column cap: with more than `max` games (as many as fit the column, at least
// WEEK_RESULTS_MAX), drop wins over the lowest-rated
// opponents until it fits (losses are always kept, so a team with 3+ losses shows them all).
// Rating = the opponent's NET / BPI rank from quads-YEAR.json / net-YEAR.json (current, not at
// game time) when the season has one, else its AP rank at game time; unrated and non-D1
// opponents rate lowest. Ties drop the later game. Keeps date order.
const WEEK_RESULTS_MAX = 2;
const WEEK_CHIP_W = 74, WEEK_CHIP_GAP = 9;  // .ws-opp width and .ws-res-list column gap in style.css
function trimWeekGames(games, quadTeams, max = WEEK_RESULTS_MAX) {
    if (games.length <= max) return games;
    const rating = g => quadTeams?.[g.opp.key]?.rank ?? (quadTeams ? null : g.oppRank) ?? Infinity;
    const drop = new Set(games.map((g, i) => ({ g, i })).filter(x => x.g.result === "W")
        .sort((a, b) => rating(b.g) - rating(a.g) || b.i - a.i)
        .slice(0, games.length - max).map(x => x.g));
    return games.filter(g => !drop.has(g));
}

// ── Stats › Week › Conference tab (2025+) ────────────────────────────────────
// One stats row per conference that received votes.
// Official ballots only. Points: rank 1 = 25 … rank 25 = 1 (same as Overall).

// Every number the Conference tab shows for one week, or {year, noData: true} before 2025.
function computeConferenceWeekStats(weekId) {
    const isApWeek = weekId.startsWith("week-ap-");
    const tabs = isApWeek ? getSortedApTabs() : getSortedTabs();
    const idx = tabs.findIndex(t => t.dataset.week === weekId);
    if (idx === -1) return null;
    const year = tabs[idx].dataset.year;
    const table = conferenceTable(year);
    if (!table) return { year, noData: true };

    const aliases = CONFERENCE_DATA.aliases || {};
    const confOfTeam = {};
    Object.entries(table).forEach(([c, ts]) => ts.forEach(t => { confOfTeam[t] = c; }));
    const confOf = t => confOfTeam[aliases[t] || t] || "Unmapped";

    const deltaData = buildDeltaData(true);
    const ballotsOf = wid => Object.entries(deltaData[wid] || {})
        .filter(([u]) => u !== "Official Overall" && u !== "AP Overall")
        .map(([, ts]) => ts.slice(0, 25));
    const ballots = ballotsOf(weekId);
    if (!ballots.length) return null;
    const pointsOf = bs => {
        const pts = {};
        bs.forEach(b => b.forEach((t, i) => { pts[t] = (pts[t] || 0) + (25 - i); }));
        return pts;
    };
    // Same order as Official Overall / the Stats tab (points desc, ties in ballot order)
    const orderOf = pts => Object.entries(pts).sort((a, b) => b[1] - a[1]).map(([t]) => t);

    const pts = pointsOf(ballots);
    const order = orderOf(pts);
    const rankOf = {};
    order.forEach((t, i) => { rankOf[t] = i + 1; });
    const totalPts = Object.values(pts).reduce((s, p) => s + p, 0);

    const prevTab = tabs[idx + 1];
    const prevBallots = prevTab && prevTab.dataset.year === year ? ballotsOf(prevTab.dataset.week) : [];
    const hasPrev = prevBallots.length > 0;
    const prevPts = hasPrev ? pointsOf(prevBallots) : {};
    const prevTotal = Object.values(prevPts).reduce((s, p) => s + p, 0);

    const groupStats = (label, isMember) => {
        const teams = order.filter(t => isMember(confOf(t)));
        const ranked = teams.filter(t => rankOf[t] <= 25);
        const gPts = teams.reduce((s, t) => s + pts[t], 0);
        const share = totalPts ? gPts / totalPts : 0;
        let prevShare = null;
        if (hasPrev) {
            const pPts = Object.entries(prevPts).filter(([t]) => isMember(confOf(t))).reduce((s, [, p]) => s + p, 0);
            prevShare = prevTotal ? pPts / prevTotal : 0;
        }
        return {
            label, teams,
            t25: ranked.length,
            pts: gPts, share, prevShare,
        };
    };

    const confs = Object.keys(table).map(c => groupStats(c, x => x === c));
    if (order.some(t => confOf(t) === "Unmapped")) confs.push(groupStats("Unmapped", x => x === "Unmapped"));
    const voted = confs.filter(c => c.pts > 0).sort((a, b) => b.pts - a.pts);
    return { year, voted, rankOf, totalVoters: ballots.length };
}

// The Conference tab's content as a DOM node.
function buildConferenceView(weekId) {
    const root = document.createElement("div");
    root.className = "conf-view";
    const stats = computeConferenceWeekStats(weekId);
    if (!stats) return null;
    if (stats.noData) {
        root.innerHTML = `<div class="conf-empty">Conference data starts with the 2025 season.</div>`;
        return root;
    }
    const pct = x => (x > 0 && x < 0.0005 ? "<0.1" : (x * 100).toFixed(1)) + "%";

    // ── Stats table (layout "A · Matched to Stats", chosen 2026-12-04) ───────
    // Same width, header style and Share · ± cell as the Stats tab. Every conference with a vote;
    // one Teams column of every vote-getting team's logo by points, ranked ones with a rank badge
    // on the logo's top-left corner.
    const maxShare = Math.max(...stats.voted.map(g => g.share), 0) || 1;
    const shareCell = g => {
        let d = `<span class="delta-same">\u2014</span>`, tip = `${pct(g.share)} of all points`;
        if (g.prevShare !== null) {
            const pp = Math.round(1000 * (g.share - g.prevShare)) / 10;
            if (pp > 0) d = `<span class="delta-up">+${pp.toFixed(1)}</span>`;
            else if (pp < 0) d = `<span class="delta-down">\u2212${(-pp).toFixed(1)}</span>`;
            tip += ` (${pp > 0 ? "+" : pp < 0 ? "\u2212" : "\u00b1"}${Math.abs(pp).toFixed(1)} since last poll)`;
        }
        return `<td class="conf-share" title="${tip}"><span class="ws-share-bar"><span style="width:${(100 * g.share / maxShare).toFixed(1)}%"></span></span>`
            + `<span class="conf-pct">${pct(g.share)}</span><span class="conf-d">${d}</span></td>`;
    };
    const logo = (t, title) => `<img class="logo-sm records-logo" data-team="${_wsEsc(t)}" title="${_wsEsc(title)}" alt="">`;
    const row = (g, i) => `<tr>
            <td class="conf-rank">${i + 1}</td>
            <td class="team-col">${_wsEsc(g.label)}</td>
            <td>${g.t25 || ""}</td>
            <td class="conf-pts">${g.pts.toLocaleString()}</td>
            ${shareCell(g)}
            <td class="conf-teams">${g.teams.map(t => {
                const r = stats.rankOf[t];
                return `<span class="conf-team">${r <= 25 ? `<span class="conf-team-rank">${r}</span>` : ""}${logo(t, `${formatTeamName(t)}${r <= 25 ? ` (#${r})` : ""}`)}</span>`;
            }).join("")}</td>
        </tr>`;
    const tbl = document.createElement("table");
    tbl.className = "conf-stats-table";
    tbl.innerHTML = `<colgroup><col style="width:28px"><col style="width:118px"><col style="width:40px"><col style="width:56px"><col style="width:150px"><col></colgroup><thead><tr>
        <th class="conf-rank">#</th>
        <th class="team-col">Conference</th>
        <th title="Teams in the Top 25">T25</th>
        <th class="conf-pts" title="Ballot points">Pts</th>
        <th class="conf-share" title="Share of all points · change">Share · ±</th>
        <th class="conf-teams" title="Teams with votes">Teams</th>
    </tr></thead><tbody>
        ${stats.voted.map(row).join("")}
    </tbody>`;
    tbl.querySelectorAll("img[data-team]").forEach(img =>
        img.addEventListener("click", () => toggleTeamHighlight(img.dataset.team)));
    root.append(tbl);
    return root;
}

function showAggregateSection() {
    // AP mode on index.html: operate on the current AP block
    if (_apCurrentYear && _apCurrentWeekNum) {
        const apBlock = document.getElementById(`week-ap-${_apCurrentYear}-${_apCurrentWeekNum}`);
        if (!apBlock) return;
        const sections = apBlock.querySelectorAll(".ballot-section");
        if (!sections[2]) return;
        sections.forEach(s => s.style.display = "none");
        sections[2].style.display = "block";
        document.getElementById("toggle-text").innerText = "Associated Press Data";
        _deltaDataCache = null;
        injectApWeightedRankingRow(apBlock, `week-ap-${_apCurrentYear}-${_apCurrentWeekNum}`, _apCurrentYear);
        bindVoterCells();
        bindTeamLogos();
        applyTableSort(currentSort);
        if (_outliersMode) applyOutliers(apBlock); else clearOutliers(apBlock);
        return;
    }
    const activeTab = document.querySelector(".week-tab.active");
    if (!activeTab) return;
    const activeBlock = document.getElementById(activeTab.dataset.week);
    if (!activeBlock) return;
    const sections = activeBlock.querySelectorAll(".ballot-section");
    if (!sections[2]) return;
    sections.forEach(s => s.style.display = "none");
    sections[2].style.display = "block";
    document.getElementById("toggle-text").innerText = "Data Ballots";
    _deltaDataCache = null;
    if (ON_AP_PAGE) {
        injectApWeightedRankingRow(activeBlock, activeTab.dataset.week, activeTab.dataset.year);
    } else {
        injectWeightedRankingRow(activeTab, activeBlock);
    }
    bindVoterCells();
    bindTeamLogos();
    applyTableSort(currentSort);
    if (_outliersMode) applyOutliers(activeBlock); else clearOutliers(activeBlock);
}

// Year picker toggle — hide year text, show all years inline
document.getElementById("year-text").addEventListener("click", e => {
    e.stopPropagation();
    const picker = document.getElementById("year-picker");
    const yearText = document.getElementById("year-text");
    const isOpen = picker.classList.contains("open");
    const weekPicker = document.getElementById("week-picker");
    const weekText = document.getElementById("week-text");
    closeAllPickers();
    if (!isOpen) {
        rebuildYearPicker();
        picker.classList.add("open");
        yearText.style.display = "none";
        // Temporarily hide week picker while year picker is open (pin state preserved)
        weekPicker.classList.remove("open");
        weekText.style.display = "";
    }
});

// Week picker toggle — hide week number, show all weeks inline
document.getElementById("week-text").addEventListener("click", e => {
    e.stopPropagation();
    rebuildWeekPicker();
    const picker = document.getElementById("week-picker");
    const weekText = document.getElementById("week-text");
    const isOpen = picker.classList.contains("open");
    if (e.altKey) {
        weekPickerPinned = true;
        picker.classList.add("open");
        weekText.style.display = "none";
    } else {
        weekPickerPinned = false;
        closeAllPickers();
        if (!isOpen) {
            picker.classList.add("open");
            weekText.style.display = "none";
        }
    }
});

// ─── Picker fitting ─────────────────────────────────────────
// Keeps the inline year/week pickers from extending past the right edge of the
// visible ballot table. Spacing and font shrink together, continuously, by just
// enough to fit — so the picker tracks the table edge smoothly as the window
// narrows. Past the floor it collapses to a window around the active item with "…".
const PICKER_FONT_MAX = 1.5, PICKER_FONT_MIN = 1.1;   // rem
const PICKER_GAP_MAX = 0.4, PICKER_GAP_MIN = 0.15;    // em

// t = 0 → full size, t = 1 → most condensed
function setPickerCondense(picker, t) {
    const font = PICKER_FONT_MAX - (PICKER_FONT_MAX - PICKER_FONT_MIN) * t;
    const gap = PICKER_GAP_MAX - (PICKER_GAP_MAX - PICKER_GAP_MIN) * t;
    picker.style.setProperty("--picker-font", font.toFixed(4) + "rem");
    picker.style.setProperty("--picker-gap", gap.toFixed(4) + "em");
}

function pickerLimitRight() {
    let right = 0;
    document.querySelectorAll(".week-block .table-container table").forEach(t => {
        if (t.offsetParent === null) return;
        right = Math.max(right, t.getBoundingClientRect().right);
    });
    return right;
}

function headerContentRight() {
    let right = 0;
    document.querySelectorAll(".header h1 #toggle-text, .header h1 #year-text, .header h1 #week-text, .header h1 .picker-btn")
        .forEach(el => { right = Math.max(right, el.getBoundingClientRect().right); });
    return right;
}

function pickerButtons(picker) {
    return Array.from(picker.querySelectorAll(".picker-btn:not(.picker-ellipsis)"));
}

function renderPickerWindow(picker, center, r) {
    picker.querySelectorAll(".picker-ellipsis").forEach(b => b.remove());
    const btns = pickerButtons(picker);
    const n = btns.length;
    const w = 2 * r + 1;
    if (n <= w + 2) { btns.forEach(b => b.style.display = ""); return; }
    let start = Math.max(1, Math.min(center - r, n - 1 - w));
    let end = start + w - 1;
    // An ellipsis standing in for a single item is pointless — show the item instead
    if (start === 2) start = 1;
    if (end === n - 3) end = n - 2;
    btns.forEach((b, i) => {
        b.style.display = (i === 0 || i === n - 1 || (i >= start && i <= end)) ? "" : "none";
    });
    const makeEllipsis = dir => {
        const el = document.createElement("button");
        el.className = "picker-btn picker-ellipsis";
        el.textContent = "…";
        el.title = dir < 0 ? "Earlier" : "Later";
        el.addEventListener("click", e => {
            e.stopPropagation();
            picker._center = Math.max(0, Math.min(n - 1, picker._center + dir * w));
            renderPickerWindow(picker, picker._center, picker._radius);
            _pickerObserver.takeRecords();
        });
        return el;
    };
    if (start > 1) picker.insertBefore(makeEllipsis(-1), btns[start]);
    if (end < n - 2) picker.insertBefore(makeEllipsis(1), btns[n - 1]);
}

function fitPicker(picker) {
    picker.querySelectorAll(".picker-ellipsis").forEach(b => b.remove());
    const btns = pickerButtons(picker);
    btns.forEach(b => b.style.display = "");
    picker.style.removeProperty("--picker-font");
    picker.style.removeProperty("--picker-gap");
    if (!picker.classList.contains("open") || !btns.length) return;

    const limit = pickerLimitRight();
    if (!limit) return;
    const fits = () => headerContentRight() <= limit + 0.5;
    if (fits()) return;

    // 1. Condense continuously: binary-search the smallest amount that fits
    setPickerCondense(picker, 1);
    if (fits()) {
        let lo = 0, hi = 1;
        for (let i = 0; i < 12; i++) {
            const mid = (lo + hi) / 2;
            setPickerCondense(picker, mid);
            if (fits()) hi = mid; else lo = mid;
        }
        setPickerCondense(picker, hi);
        return;
    }

    // 2. Still too wide at the floor — collapse to a window around the active item
    const active = btns.findIndex(b => b.style.textDecoration === "underline");
    picker._center = active >= 0 ? active : btns.length - 1;
    for (let r = Math.ceil(btns.length / 2); r >= 0; r--) {
        picker._radius = r;
        renderPickerWindow(picker, picker._center, r);
        if (fits()) return;
    }
}

function refitOpenPickers() {
    ["year-picker", "week-picker"].forEach(id => {
        const picker = document.getElementById(id);
        if (picker) fitPicker(picker);
    });
    _pickerObserver.takeRecords(); // discard mutations made by fitting itself
}

// Refit whenever a picker opens/closes or is rebuilt, or the header text changes
// (week/year switch, Official/Provisional/AP toggle).
const _pickerObserver = new MutationObserver(refitOpenPickers);
["year-picker", "week-picker"].forEach(id => {
    const el = document.getElementById(id);
    if (el) _pickerObserver.observe(el, { attributes: true, attributeFilter: ["class"], childList: true });
});
["toggle-text", "year-text", "week-text"].forEach(id => {
    const el = document.getElementById(id);
    if (el) _pickerObserver.observe(el, { childList: true, characterData: true, subtree: true });
});
let _pickerResizeRaf = 0;
window.addEventListener("resize", () => {
    cancelAnimationFrame(_pickerResizeRaf);
    _pickerResizeRaf = requestAnimationFrame(refitOpenPickers);
});

// Keep open sort pickers pinned to their header cell. The picker is
// position:fixed on <body> and its toggle is hidden, so track the toggle's
// <th> (sticky) using the offset recorded when it opened. Runs on scroll and
// every frame while a picker is open, so it also follows the table when the

// Close pickers when clicking elsewhere (respects pinned state)
document.addEventListener("click", e => {
    const yearPickerOpen = document.getElementById("year-picker").classList.contains("open");
    closeAllPickers(true); // always close year picker on outside click
    // If year picker was open and week picker is pinned, restore week picker
    if (yearPickerOpen && weekPickerPinned) {
        const weekPicker = document.getElementById("week-picker");
        const weekText = document.getElementById("week-text");
        rebuildWeekPicker();
        weekPicker.classList.add("open");
        weekText.style.display = "none";
    }
});

function getBackgroundImageQueue() {
    const allTabs = Array.from(document.querySelectorAll(".week-tab"));
    const activeTab = document.querySelector(".week-tab.active");
    if (!activeTab) return [];

    const currentYear = activeTab.dataset.year;

    const sameYear = allTabs
        .filter(t => t.dataset.year === currentYear && t !== activeTab)
        .sort((a, b) => parseInt(b.dataset.weeknum) - parseInt(a.dataset.weeknum));

    const otherYears = allTabs
        .filter(t => t.dataset.year !== currentYear)
        .sort((a, b) => parseInt(b.dataset.year) - parseInt(a.dataset.year) || parseInt(b.dataset.weeknum) - parseInt(a.dataset.weeknum));

    // Build a flat queue of individual img elements across all weeks
    const imgs = [];
    for (const tab of [...sameYear, ...otherYears]) {
        const block = document.getElementById(tab.dataset.week);
        if (block) {
            block.querySelectorAll("img[data-src]").forEach(img => imgs.push(img));
        }
    }
    return imgs;
}

function loadImageQueue(queue) {
    if (queue.length === 0) return Promise.resolve();
    // Safari: no per-img loads to throttle (see "CSS logos"), just chunked assignment.
    if (CSS_LOGOS) return assignBallotLogos(queue);
    return new Promise(resolve => {
        let index = 0;
        const CONCURRENCY = 16;
        let active = 0;
        let resolved = false;
        function loadNext() {
            while (active < CONCURRENCY && index < queue.length) {
                while (index < queue.length && !queue[index].dataset.src) index++;
                if (index >= queue.length) break;
                const img = queue[index++];
                active++;
                const team = img.dataset.src;
                setLogoSrc(img, team);
                img.removeAttribute("data-src");
                const onDone = () => {
                    active--;
                    loadNext();
                };
                img.addEventListener("load", onDone, { once: true });
                img.addEventListener("error", onDone, { once: true });
            }
            if (active === 0 && !resolved) { resolved = true; resolve(); }
        }
        loadNext();
    });
}

function backgroundLoad() {
    // Load images for the current year (already in DOM) only.
    // Prior-year fragments are loaded on demand when the user navigates to them.
    // Eagerly preloading all fragments caused a ~30s DOM explosion that trashed
    // all three caches and stalled the main thread.
    const queue = getBackgroundImageQueue();
    if (queue.length > 0) {
        setTimeout(() => loadImageQueue(queue), 1000);
    }
}

// Save as PNG lays a long table out as side-by-side panels so the image is
// roughly screen-shaped (Reddit/Discord shrink tall images until logos are
// unreadable). Each panel repeats the rank header. The first panel shows the
// Overall row (if shown); later panels repeat it only when that keeps every
// panel the same height, otherwise they leave it out (see pngPanelSplit).
// Settings › Side-by-Side PNG off (_pngOneColumn) keeps the table in one column.
const PNG_TARGET_ASPECT = 16 / 9;
const PNG_MAX_PANELS = 4;
const PNG_PANEL_GAP = 16;       // between panels, and as the image's right margin
// Capture scale: as sharp as possible while keeping the canvas under Safari's
// 16.7 MP limit (also keeps the PNG small enough for Discord/Reddit uploads).
const PNG_MAX_PIXELS = 16e6;
const PNG_MIN_SCALE = 2;
const PNG_MAX_SCALE = 4;

// Width the voter-name column needs in the image: the widest visible flair +
// name (veteran tags and hover buttons are hidden in the image), plus the
// sort label when it is shown. Never wider than the column already is.
function pngNameColumnWidth(table, rowIdx) {
    const rows = table.tBodies[0].rows;
    const firstTh = table.tHead?.rows[0]?.cells[0];
    const current = parseFloat(getComputedStyle(firstTh || rows[0].cells[0]).width);
    let max = 0;
    // Measure text and image boxes directly: veteran tags sit inside the name
    // span, and a range's box isn't clipped by the cell's overflow.
    // Consensus-sort distances are dropped from the image (preparePngClone).
    const skip = ".veteran-tag, .pin-btn, .similar-btn, .voter-menu-btn, .consensus-dist";
    const range = document.createRange();
    const measure = (cell, root) => {
        const left = cell.getBoundingClientRect().left + parseFloat(getComputedStyle(cell).paddingLeft);
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
        for (let n = walker.currentNode; n; n = walker.nextNode()) {
            let r;
            if (n.nodeType === Node.TEXT_NODE) {
                if (!n.textContent.trim() || n.parentElement.closest(skip)) continue;
                range.selectNodeContents(n);
                r = range.getBoundingClientRect();
            } else if (n.tagName === "IMG" && !n.closest(skip)) {
                r = n.getBoundingClientRect();
            } else continue;
            if (r.width) max = Math.max(max, r.right - left);
        }
    };
    rowIdx.forEach(i => {
        const cell = rows[i].cells[0];
        const vc = cell.querySelector(".voter-cell");
        if (vc) measure(cell, vc);
    });
    const label = firstTh?.querySelector(".voters-toggle");
    if (label && label.textContent.trim() !== SORT_LABELS.alphabetic) measure(firstTh, label);
    return { current, width: max ? Math.min(current, Math.ceil(max) + 2) : current };
}

// Split bodyLen ranking rows across n panels. The first panel holds the
// repeated (Overall) rows. Later panels repeat them only if every panel then
// has the same number of rows (bodyLen divisible by n); otherwise they drop
// them and the rows are balanced counting the Overall row once, e.g. 25 voters
// in 2 panels → Overall + 12 | 13, while 24 voters → Overall + 12 | Overall + 12.
// Returns per-panel { count (ranking rows), repeat (show Overall rows) }.
function pngPanelSplit(bodyLen, repeatLen, n) {
    if (n < 2 || !repeatLen || bodyLen % n === 0) {
        const per = Math.ceil(bodyLen / n);
        return Array.from({ length: n }, (_, p) => ({
            count: Math.max(0, Math.min(per, bodyLen - p * per)),
            repeat: true,
        }));
    }
    const per = Math.ceil((bodyLen + repeatLen) / n);
    let left = bodyLen;
    return Array.from({ length: n }, (_, p) => {
        const count = Math.max(0, Math.min(p === 0 ? per - repeatLen : per, left));
        left -= count;
        return { count, repeat: p === 0 };
    });
}

// Measure the live table and pick the panel count whose image aspect ratio is
// closest to PNG_TARGET_ASPECT (at least 2 for a long table; 1 if _pngOneColumn). Rows are given as tbody indices so the same
// split can be applied to html2canvas's structurally identical clone.
function pngPanelPlan(table) {
    const rows = Array.from(table.tBodies[0]?.rows || []);
    const repeat = [], body = [];
    let bodyHeight = 0;
    rows.forEach((r, i) => {
        if (r.offsetParent === null) return; // hidden row
        if (r.classList.contains("overall-row")) repeat.push(i);
        else { body.push(i); bodyHeight += r.offsetHeight; }
    });
    const nameCol = rows.length ? pngNameColumnWidth(table, repeat.concat(body)) : { current: 0, width: 0 };
    const tableWidth = table.offsetWidth - (nameCol.current - nameCol.width);
    const headHeight = table.tHead?.offsetHeight || 0;
    const repeatHeight = repeat.reduce((h, i) => h + rows[i].offsetHeight, 0);
    const rowHeight = body.length ? bodyHeight / body.length : 1;
    const size = n => ({
        w: n * tableWidth + n * PNG_PANEL_GAP, // gaps between panels + right margin
        h: headHeight + Math.max(...pngPanelSplit(body.length, repeat.length, n)
            .map(s => (s.repeat ? repeatHeight : 0) + s.count * rowHeight)),
    });
    let panels = 1, best = Infinity;
    // Side by side always splits a table taller than the target shape, even when one
    // column would be slightly closer to it (wide windows); short tables stay whole.
    const one = size(1);
    const minPanels = !_pngOneColumn && body.length > 1 && one.w / one.h < PNG_TARGET_ASPECT ? 2 : 1;
    const maxPanels = _pngOneColumn ? 1 : PNG_MAX_PANELS;
    for (let n = minPanels; n <= Math.min(maxPanels, body.length); n++) {
        const { w, h } = size(n);
        const miss = Math.abs(Math.log((w / h) / PNG_TARGET_ASPECT));
        if (miss < best) { best = miss; panels = n; }
    }
    const { w, h } = size(panels);
    const fit = Math.floor(Math.sqrt(PNG_MAX_PIXELS / (w * h)) * 4) / 4;
    const scale = Math.max(PNG_MIN_SCALE, Math.min(PNG_MAX_SCALE, fit));
    return { panels, repeat, body, nameWidth: nameCol.width, width: w, scale };
}

// Downscale an image to w×h by repeated halving with high-quality smoothing.
// html2canvas draws a 500 px logo straight into a ~50 px box, which aliases
// ("grainy" logos); handing it a pre-resampled copy at the exact pixel size avoids that.
function resampleImage(img, w, h) {
    let src = img, cw = img.naturalWidth, ch = img.naturalHeight;
    const step = (nw, nh) => {
        const c = document.createElement("canvas");
        c.width = nw; c.height = nh;
        const ctx = c.getContext("2d");
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(src, 0, 0, nw, nh);
        src = c; cw = nw; ch = nh;
    };
    while (cw / 2 >= w && ch / 2 >= h) step(Math.round(cw / 2), Math.round(ch / 2));
    step(w, h);
    return src.toDataURL("image/png");
}

// src → resampled data URL for every loaded logo in the table, at its displayed
// size × scale. Logos that fail (e.g. tainted canvas) keep their original src.
function pngSharpLogos(table, scale) {
    const out = new Map();
    table.querySelectorAll("img.logo").forEach(img => {
        const src = img.currentSrc || img.src;
        if (!src || out.has(src) || !img.complete || !img.naturalWidth || !img.offsetWidth) return;
        try {
            out.set(src, resampleImage(img, Math.round(img.offsetWidth * scale), Math.round(img.offsetHeight * scale)));
        } catch (e) { /* leave as is */ }
    });
    return out;
}

// onclone step: size the capture to the content, narrow the name column, swap
// in the resampled logos, and replace the table with plan.panels tables in a row.
function preparePngClone(doc, plan, logos) {
    const container = doc.querySelector("[data-png-target]");
    const table = container?.querySelector("table");
    if (!table || !table.tBodies[0]) return;
    // Let the panels overflow the page width instead of being clipped/squeezed,
    // and capture only the content plus a right margin.
    const scroll = container.closest(".table-scroll");
    if (scroll) scroll.style.overflow = "visible";
    container.style.width = "max-content";
    container.style.paddingRight = `${PNG_PANEL_GAP}px`;
    // Positioned for the on-screen table; wrong once the columns move.
    container.querySelectorAll(".avg-rank-line").forEach(el => el.remove());
    // Consensus-sort distances: the row order already shows the sort, and
    // dropping them lets the name column shrink.
    container.querySelectorAll(".consensus-dist").forEach(el => el.remove());
    const nw = `${plan.nameWidth}px`;
    const style = doc.createElement("style");
    style.textContent = `[data-png-target] th:first-child, [data-png-target] td:first-child { width: ${nw} !important; min-width: ${nw} !important; max-width: ${nw} !important; }`;
    doc.head.appendChild(style);
    // html2canvas reads each image's naturalWidth/currentSrc, which stay 0/old
    // until the new src decodes, so the caller must wait for these loads.
    const loads = [];
    container.querySelectorAll("img.logo").forEach(img => {
        const sharp = logos.get(img.currentSrc || img.src);
        if (!sharp) return;
        img.removeAttribute("srcset");
        img.src = sharp;
        loads.push(img.decode().catch(() => {}));
    });
    splitPngTable(doc, table, plan);
    return Promise.all(loads);
}

function splitPngTable(doc, table, plan) {
    if (plan.panels < 2) return;
    const rows = Array.from(table.tBodies[0].rows);
    const split = pngPanelSplit(plan.body.length, plan.repeat.length, plan.panels);
    let start = 0;
    const wrap = doc.createElement("div");
    wrap.style.cssText = `display:flex;align-items:flex-start;gap:${PNG_PANEL_GAP}px`;
    for (let p = 0; p < plan.panels; p++) {
        const panel = table.cloneNode(false);
        panel.style.minWidth = "0";
        const head = table.tHead.cloneNode(true);
        head.querySelectorAll("th").forEach(th => { th.style.position = "static"; });
        // Only the first panel keeps the Menu/sort label.
        head.querySelectorAll(".voters-toggle-chevron").forEach(el => el.remove());
        if (p > 0) head.querySelectorAll(".voters-toggle").forEach(el => { el.style.visibility = "hidden"; });
        const tbody = doc.createElement("tbody");
        if (split[p].repeat) plan.repeat.forEach(i => tbody.appendChild(rows[i].cloneNode(true)));
        plan.body.slice(start, start + split[p].count).forEach(i => tbody.appendChild(rows[i]));
        start += split[p].count;
        panel.append(head, tbody);
        wrap.appendChild(panel);
    }
    table.replaceWith(wrap);
}

// Save table as PNG (Shift+P)
function saveTableAsPng() {
    // In AP mode on index.html the visible table lives in the AP block, not the
    // active userpoll tab's block (which is hidden while AP mode is on).
    const inApMode = _apCurrentYear !== null;
    const tab = inApMode
        ? document.querySelector(`.week-tab[data-poll="ap"][data-year="${_apCurrentYear}"][data-weeknum="${_apCurrentWeekNum}"]`)
        : document.querySelector(".week-tab.active");
    const blockId = inApMode ? `week-ap-${_apCurrentYear}-${_apCurrentWeekNum}` : tab?.dataset.week;
    const block = blockId ? document.getElementById(blockId) : null;
    if (!block) return;
    const section = block.querySelector(".ballot-section[style*='block'], .ballot-section:not([style])");
    const table = section ? section.querySelector("table") : null;
    if (!table) return;
    const container = table.closest(".table-container") || table;
    const plan = pngPanelPlan(table);
    container.dataset.pngTarget = "1";
    // CSS logos (Safari) have no src for html2canvas or resampling: give them one first.
    let logos;
    Promise.all([loadHtml2canvas(), materializeCssLogos(table)]).then(() => {
        logos = pngSharpLogos(table, plan.scale);
    }).then(() => html2canvas(container, {
        useCORS: true,
        scale: plan.scale,
        // The clone's iframe must be wide enough to lay the panels out side by side.
        windowWidth: Math.max(window.innerWidth, plan.width + 100),
        // Even rows are transparent; html2canvas fills those with white by default,
        // which leaves dark-mode text unreadable. Use the page background instead.
        backgroundColor: getComputedStyle(document.body).backgroundColor,
        // Edit only the clone: hide veteran tags, blank the header's default
        // "Menu" label (other sort labels stay, so the image says how it's sorted),
        // and drop the hover state so the row under the cursor doesn't show its
        // pin/history buttons.
        onclone: doc => {
            doc.body.classList.add("hide-veteran-tags");
            doc.querySelectorAll(".voters-toggle-chevron").forEach(el => el.remove());
            doc.querySelectorAll(".voters-toggle").forEach(el => {
                if (el.textContent.trim() === SORT_LABELS.alphabetic) el.style.visibility = "hidden";
            });
            doc.querySelectorAll(".voter-cell-hover").forEach(el => el.classList.remove("voter-cell-hover"));
            return preparePngClone(doc, plan, logos);
        },
    })).finally(() => {
        delete container.dataset.pngTarget;
    }).then(canvas => {
        const link = document.createElement("a");
        const week = tab ? (weekTextLabel(tab) || padWeekNum(displayWeekNum(tab))) : _apCurrentWeekNum;
        const year = tab ? tab.dataset.year : _apCurrentYear;
        const toggleText = document.getElementById("toggle-text").innerText;
        const isAp = inApMode || ON_AP_PAGE;
        const label = isAp
            ? (toggleText.includes("Data") ? "data" : "ballots")
            : (toggleText.includes("Provisional") ? "provisional" : "official");
        link.download = `${isAp ? "ap" : "cbb-poll"}-${year}-week${week}-${label}.png`;
        link.href = canvas.toDataURL("image/png");
        link.click();
    }).catch(e => console.error("Save as PNG failed:", e));
}

// html2canvas (~200 KB) is only needed for Save as PNG, so fetch it on first
// use instead of blocking page load with a <script> tag.
let _html2canvasPromise = null;
function loadHtml2canvas() {
    if (typeof html2canvas !== "undefined") return Promise.resolve();
    if (!_html2canvasPromise) {
        _html2canvasPromise = new Promise((resolve, reject) => {
            const s = document.createElement("script");
            s.src = "https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js";
            s.onload = resolve;
            s.onerror = () => { _html2canvasPromise = null; reject(new Error("html2canvas failed to load")); };
            document.head.appendChild(s);
        });
    }
    return _html2canvasPromise;
}

// ─── Share image ────────────────────────────────────────────
// A Top 25 drawn as a PNG to save, copy or link (#share-modal). Opened from the voter menu's
// Share image (that ballot), Ranking Tool's "Share" link (the viewer's draft) or Shift+I.
// Userpoll seasons ≥ SHARE_FIRST_YEAR only; not in AP mode or on ap-ballots.html.
// Source: a published ballot (any voter / week of the season) or the Tool draft (pickerTop25(),
// current season only). Drawn with Canvas 2D, not html2canvas (fixed layouts, same in every
// browser, no CDN script): layouts Grid (default) / List, sizes 4:5 / 1:1,
// themes Light (pale gray, white Grid tiles), Gray / Slate / Deep (SHARE_GRAYS: white text, white Grid tiles), Dark (black), Team 1–4 (a scale
// on the flair team's ESPN colour, white Grid tiles: Team 1 an 8% tint, Team 2 / Team 3 30% / 65% of the Team 4 colour,
// Team 4 that colour darkened for white text; Team 3 takes white text from 3:1 contrast, else dark, see sharePalette),
// Team 5–8 the same scale on the team's secondary colour (only when it has one that isn't white / black / gray). Look options are saved in localStorage shareImage;
// the viewer's own voter name (the Tool draft's flair + previous ballot) in shareMe.
// Name, Flair, Show and Layout / size stay hidden (.share-adv) until the Customize button (off on every open; not saved).
// A Tool draft with tiers (Ranking Tool › Add tier) gets a Tiers switch: Side (label blocks at the left of
// each tier's tiles), Above (labels over them), List (the List layout with a heading per tier) or Off
// (Layout as usual). Teams past #25 can be named, without logos, in a "Looking In" strip at the bottom.
// Movement has no Show checkbox: Change Since › Nothing turns it off (old links without "move" in s= open as Nothing).
// Movement follows the site's rule: a team missing from the compared ballot counts from #26 (NEW).
// Copy link puts the ballot (or the Tool draft's 25 teams) and options in the URL hash
// (#share&y=…); shareOpenFromHash() opens it on load.
const SHARE_FIRST_YEAR = 2025;
const SHARE_SIZES = { portrait: [1080, 1350, "4:5"], square: [1080, 1080, "1:1"] };
const SHARE_LAYOUTS = [["grid", "Grid"], ["list", "List"]];
const SHARE_THEMES = [["light", "Light"], ["gray", "Gray"], ["slate", "Slate"], ["deep", "Deep"], ["dark", "Dark"], ["team1", "Team 1"], ["team2", "Team 2"], ["team3", "Team 3"], ["team4", "Team 4"],
    ["team5", "Team 5"], ["team6", "Team 6"], ["team7", "Team 7"], ["team8", "Team 8"]];
const SHARE_ALT_THEMES = ["team5", "team6", "team7", "team8"];   // secondary-colour scale (Team 1–4 on color.alt)
// → [palette theme, colour] for a theme: Team 5–8 use Team 1–4 on the secondary scale, or the primary's if the team has none.
function shareThemeColor(theme, teamColor) {
    const i = SHARE_ALT_THEMES.indexOf(theme);
    if (i < 0) return [theme, teamColor?.rgb ? teamColor : null];
    return [`team${i + 1}`, teamColor?.alt || (teamColor?.rgb ? teamColor : null)];
}
const shareThemeKey = v => v === "team" ? "team4" : v;   // links / saved looks from before Team 1
// "out" (Dropped teams) is drawn under Change Since, not in Show; it only applies to a ballot comparison.
// "pts" (Total points) only applies to the official poll (SHARE_POLL): its checkbox shows only for it.
const SHARE_SHOW = [["name", "Team name"], ["rec", "Record"], ["conf", "Conference"], ["pts", "Total points"], ["past", "Looking In"], ["out", "Dropped teams"], ["tally", "Conference count"], ["brand", "Site name"]];
const SHARE_EXPORT_SCALE = 2;
const SHARE_SMALL_SCALE = 0.5;    // Copy small: half native (540 wide), under Discord's display cap so it shows smaller
const SHARE_RADIUS = 56;
const SHARE_SITE = "userpoll-landscape.com";
const SHARE_FONT_URL = "https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@600;700;800&family=Barlow:wght@500;600;700&display=swap";
const SHARE_COND = '"Barlow Condensed", "Arial Narrow", sans-serif';
const SHARE_TEXT = 'Barlow, "Helvetica Neue", Arial, sans-serif';
// Header (name) text colour; Primary / Secondary are the flair team's colours; Default when missing.
const SHARE_HEAD_COLORS = [["default", "Default"], ["white", "White"], ["black", "Black"], ["primary", "Primary"], ["secondary", "Secondary"]];
// Flair logo variant: Auto follows the theme (sharePalette flairDark); Light / Dark force it;
// White / Alt use the flair team's extra logos (ALT_FLAIR_LOGOS, cbb-logos/alt/{team}-{variant}.webp,
// built from the files by userpoll.py) and show only for teams that have them.
const SHARE_FLAIR_MODES = [["auto", "Auto"], ["light", "Light"], ["dark", "Dark"], ["white", "White"], ["alt", "Alt"]];
const SHARE_FLAIR_ALTS = ["white", "alt"];
// Auto flair exceptions: team → themes where Auto uses the light flair even though the theme asks for dark.
const SHARE_AUTO_LIGHT_FLAIR = { Virginia: ["team8"] };
// Movement label colour: green / red, small moves (1–SHARE_SMALL_MOVE spots) gray, or all gray. NEW keeps its colour.
const SHARE_MOVE_COLORS = [["color", "Green / red"], ["small", "Gray for 1–3"], ["gray", "All gray"]];
const SHARE_SMALL_MOVE = 3;
// Subheading place: below the name, beside it (on the name line), or Auto = beside only when no flair logo is drawn.
const SHARE_SUB_POS = [["auto", "Auto"], ["below", "Below"], ["beside", "Beside"]];
const SHARE_TIER_LOOKS = [["side", "Side"], ["above", "Above"], ["list", "List"], ["off", "Off"]];
const SHARE_TIER_LABELS = [["plain", "Plain"], ["color", "Colors"]];
const SHARE_TIER_COLORS = ["#e5484d", "#f0883e", "#e9b824", "#5fae57", "#3f8fd2", "#8b6fc9"];   // by tier position; dark text on all
const SHARE_LOOK_DEFAULTS = { layout: "grid", tiers: "side", tierLabels: "plain", theme: "light", size: "portrait", sub: true, subPos: "auto", flair: true, headColor: "default", flairMode: "auto", moveColor: "color",
    show: { name: true, rec: true, conf: false, pts: false, past: false, out: true, tally: false, brand: true } };
let _share = null;                 // the open window's state
let _shareLast = null;             // {weekId, voter} last shared, for Shift+I
let _shareRenderToken = 0;
let _shareFromHash = false;
const _shareBallotCache = new Map();
const _shareImgCache = new Map();
const _shareColors = {};           // team → palette | null (ESPN team colour)
const _shareRecords = {};          // weekId → {team: "W-L"} at the poll deadline

const shareEsc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const shareByName = (a, b) => a.localeCompare(b, undefined, { sensitivity: "base" });

function shareLoadLook() {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem("shareImage") || "{}") || {}; } catch { }
    const pick = (v, list, d) => list.some(([k]) => k === v) ? v : d;
    return {
        layout: pick(saved.layout, SHARE_LAYOUTS, SHARE_LOOK_DEFAULTS.layout),
        tiers: pick(saved.tiers, SHARE_TIER_LOOKS, SHARE_LOOK_DEFAULTS.tiers),
        tierLabels: pick(saved.tierLabels, SHARE_TIER_LABELS, SHARE_LOOK_DEFAULTS.tierLabels),
        theme: pick(shareThemeKey(saved.theme), SHARE_THEMES, SHARE_LOOK_DEFAULTS.theme),
        size: SHARE_SIZES[saved.size] ? saved.size : SHARE_LOOK_DEFAULTS.size,
        sub: saved.sub !== false, flair: saved.flair !== false,
        subPos: pick(saved.subPos, SHARE_SUB_POS, SHARE_LOOK_DEFAULTS.subPos),
        headColor: pick(saved.headColor, SHARE_HEAD_COLORS, SHARE_LOOK_DEFAULTS.headColor),
        flairMode: pick(saved.flairMode, SHARE_FLAIR_MODES, SHARE_LOOK_DEFAULTS.flairMode),
        moveColor: pick(saved.moveColor, SHARE_MOVE_COLORS, SHARE_LOOK_DEFAULTS.moveColor),
        show: Object.fromEntries(SHARE_SHOW.map(([k]) => [k, (saved.show || {})[k] ?? SHARE_LOOK_DEFAULTS.show[k]])),
        more: false,
    };
}
function shareSaveLook() {
    const { layout, tiers, tierLabels, theme, size, sub, subPos, flair, headColor, flairMode, moveColor, show } = _share;
    try { localStorage.setItem("shareImage", JSON.stringify({ layout, tiers, tierLabels, theme, size, sub, subPos, flair, headColor, flairMode, moveColor, show })); } catch { }
}
function shareMe() { try { return localStorage.getItem("shareMe") || ""; } catch { return ""; } }
function setShareMe(v) { try { v ? localStorage.setItem("shareMe", v) : localStorage.removeItem("shareMe"); } catch { } }

// ── Data ──
function shareSeasonTabs(season) {   // oldest first
    return getSortedTabs().filter(t => t.dataset.year === String(season)).slice().reverse();
}
function shareTab(weekId) { return getSortedTabs().find(t => t.dataset.week === weekId) || null; }
function shareWeekLabel(tab) { return weekTextLabel(tab) || `Week ${displayWeekNum(tab)}`; }
function shareSeasonLabel(season) { return `${Number(season) - 1}–${String(season).slice(-2)}`; }

// The official r/CBB poll as a Share "ballot": listed first in the Ballot and compare-voter lists.
const SHARE_POLL = "r/CBB Poll";
const shareVoterSort = (a, b) => (b === SHARE_POLL) - (a === SHARE_POLL) || shareByName(a, b);
// {voter: {teams, flair, official}} for a week's Official + Provisional ballots (block must be loaded),
// plus SHARE_POLL (poll: true) = the week's Official Overall order.
function shareWeekBallots(weekId) {
    if (_shareBallotCache.has(weekId)) return _shareBallotCache.get(weekId);
    const out = {};
    [["official", true], ["provisional", false]].forEach(([sec, official]) => {
        document.getElementById(`${weekId}-${sec}`)?.querySelectorAll("tr.voter-row").forEach(row => {
            if (row.matches(".overall-row, .row-weighted-ranking")) return;
            const name = getVoterName(row);
            if (!name || out[name] || name === "Official Overall") return;
            const teams = [...row.querySelectorAll(".team-logo")].map(img => img.dataset.team).filter(Boolean);
            if (!teams.length) return;
            const flair = row.querySelector(".voter-cell img.logo:not(.team-logo)")?.dataset.team || null;
            out[name] = { teams: teams.slice(0, 25), flair, official };
        });
    });
    const poll = sharePollTeams(weekId, out);
    if (poll.length) {
        const pts = weekBallotPoints(Object.fromEntries(Object.entries(out).filter(([, b]) => b.official).map(([v, b]) => [v, b.teams])));
        out[SHARE_POLL] = { teams: poll, flair: null, official: false, poll: true, pts };
    }
    if (Object.keys(out).length) _shareBallotCache.set(weekId, out);
    return out;
}
function shareSeasonVoters(season) {
    const set = new Set();
    shareSeasonTabs(season).forEach(t => Object.keys(shareWeekBallots(t.dataset.week)).forEach(v => { if (v !== SHARE_POLL) set.add(v); }));
    return [...set].sort(shareByName);
}
// D1 teams to pick as the share image's flair team (the voter's own flair stays the default), by display name.
let _shareFlairTeams = null;
function shareFlairTeams() {
    if (!_shareFlairTeams) {
        const espn = typeof CONFERENCE_DATA !== "undefined" ? CONFERENCE_DATA.espn || {} : {};
        _shareFlairTeams = Object.keys(espn).sort((a, b) => shareByName(conferenceDisplayName(a), conferenceDisplayName(b)));
    }
    return _shareFlairTeams;
}
// The Official Overall row of a week (its aggregate section), else official points of `ballots`.
function sharePollTeams(weekId, ballots) {
    const sec = document.getElementById(`${weekId}-aggregate`);
    const row = sec && [...sec.querySelectorAll("tr.voter-row")].find(r => getVoterName(r) === "Official Overall");
    const teams = row ? [...row.querySelectorAll(".team-logo")].map(i => i.dataset.team).filter(Boolean) : [];
    if (teams.length) return teams.slice(0, 25);
    const official = Object.fromEntries(Object.entries(ballots).filter(([, b]) => b.official).map(([v, b]) => [v, b.teams]));
    return Object.entries(weekBallotPoints(official)).sort((a, b) => b[1] - a[1]).slice(0, 25).map(([t]) => t);
}
function shareConsensus(weekId) { return shareWeekBallots(weekId)[SHARE_POLL]?.teams || []; }
// A voter's latest ballot of the season before weekId (any week when weekId is null).
function sharePrevBallot(season, voter, beforeWeekId) {
    if (!voter) return null;
    const tabs = shareSeasonTabs(season);
    let i = beforeWeekId ? tabs.findIndex(t => t.dataset.week === beforeWeekId) : tabs.length;
    for (i--; i >= 0; i--) {
        const b = shareWeekBallots(tabs[i].dataset.week)[voter];
        if (b) return { teams: b.teams, flair: b.flair, weekId: tabs[i].dataset.week, label: `${voter}'s ${shareWeekLabel(tabs[i])} ballot`, short: shareWeekLabel(tabs[i]) };
    }
    return null;
}
function shareConference(season) {
    const table = conferenceTable(season), out = {};
    if (table) Object.entries(table).forEach(([conf, teams]) => teams.forEach(t => { out[t] = conf; }));
    return t => out[CONFERENCE_DATA.aliases?.[t] || t] || out[t] || null;
}

// The viewer's Tool list in their order: the saved team keys that have data (cands).
function pickerOrder(season, cands) {
    const byKey = new Map(cands.map(c => [c.key, c]));
    return [...new Set(pickerSavedOrder(season))].filter(k => byKey.has(k));
}
// The Tool draft (same order as Ranking Tool): {top: [{team, rec}] (25 at most), past: teams after #25, tiers}.
async function pickerTop25(season) {
    const [records] = await Promise.all([fetchSeasonRecords(season), fetchQuads(season)]);
    const cands = pickerCandidates(season, records);
    if (!cands.length) throw new Error("No Ranking Tool data yet");
    if (!pickerOrder(season, cands).length) throw new Error("no teams added yet");
    const byKey = new Map(cands.map(c => [c.key, c]));
    const order = pickerOrder(season, cands);
    return {
        top: order.slice(0, 25).map(k => byKey.get(k)).map(c => ({ team: c.key, rec: `${c.r.wins}-${c.r.losses}` })),
        past: order.slice(25), tiers: pickerSavedTiers(season, order.length),
    };
}

// W-L at the poll deadline for a ballot's teams (live standings for a week without one,
// if it's the season's latest; none for pre-season). Fills _shareRecords[weekId], then re-renders.
function shareEnsureRecords(season, weekId, teams) {
    const have = _shareRecords[weekId] || (_shareRecords[weekId] = {});
    const tab = shareTab(weekId);
    if (!tab || isPreseasonTab(tab)) return;
    const todo = teams.filter(t => !(t in have));
    if (!todo.length) return;
    todo.forEach(t => { have[t] = null; });
    const deadline = pollDeadline(weekId);
    const done = () => { if (_share) shareRender(); };
    if (!deadline) {
        if (getSortedTabs()[0] !== tab) return;
        fetchSeasonRecords(season).then(({ byId }) => {
            todo.forEach(t => { const r = byId[espnIdFor(t)]; if (r) have[t] = `${r.wins}-${r.losses}`; });
            done();
        }, () => {});
        return;
    }
    Promise.all(todo.map(t => {
        const id = espnIdFor(t);
        if (!id) return null;
        return fetchTeamSchedule(id, season).then(({ games }) => {
            const { wins, losses } = recordAsOf(games, deadline);
            have[t] = `${wins}-${losses}`;
        }, () => {});
    })).then(done);
}
// Live W-L (Tool drafts opened from a link).
function shareLiveRecords(season, teams) {
    return fetchSeasonRecords(season).then(({ byId }) => Object.fromEntries(teams.map(t => {
        const r = byId[espnIdFor(t)];
        return [t, r ? `${r.wins}-${r.losses}` : null];
    })), () => ({}));
}

// ESPN team colour → {rgb, deep}: the primary unless it's near white (then the alternate);
// deep = darkened until white text reads on it. null when ESPN has none.
function shareLum(hex) { const n = parseInt(hex, 16); return 0.2126 * (n >> 16) + 0.7152 * (n >> 8 & 255) + 0.0722 * (n & 255); }
function shareEnsureColor(team) {
    if (!team || team in _shareColors) return;
    _shareColors[team] = null;
    // Brand-guide colours from team_colors.py; ESPN's only for teams it lacks.
    const key = (typeof CONFERENCE_DATA !== "undefined" && CONFERENCE_DATA.aliases?.[team]) || team;
    const known = typeof TEAM_COLORS !== "undefined" && (TEAM_COLORS[key] || TEAM_COLORS[team]);
    if (known) { shareSetColor(team, { color: known[0], alt: known[1], third: known[2] }); return; }
    const id = espnIdFor(team);
    if (!id) return;
    _espnCached(`teamcolor:${id}`, async () => {
        // The core API sends CORS headers; site.web.api's team endpoint doesn't.
        const j = await _espnJson(`${ESPN_CORE_BASE}/teams/${id}`);
        return { color: j.color || null, alt: j.alternateColor || null };
    }).then(c => { shareSetColor(team, c); if (_share) shareRender(); }, () => {});
}
function shareSetColor(team, c) {
    const hex = h => /^[0-9a-f]{6}$/i.test(h || "");
    const ok = h => hex(h) && shareLum(h) < 235;
    // Secondary as offered: never white or black (a school's own secondary often is); its third colour then, if any.
    const plain = h => { const n = parseInt(h, 16), v = [n >> 16, n >> 8 & 255, n & 255], hi = Math.max(...v), lo = Math.min(...v);
        return lo > 225 || (hi < 60 && hi - lo < 20); };
    const offer = h => hex(h) && !plain(h);
    const primary = hex(c.color) ? `#${c.color}` : null;
    const secondary = offer(c.alt) ? `#${c.alt}` : offer(c.third) ? `#${c.third}` : null;
    const base = ok(c.color) ? c.color : ok(c.alt) ? c.alt : null;
    const scale = h => { const n = parseInt(h, 16), rgb = [n >> 16, n >> 8 & 255, n & 255], l = shareLum(h), k = l > 110 ? 110 / l : 1;
        const deepRgb = rgb.map(v => Math.round(v * k));
        return { rgb, deepRgb, deep: `rgb(${deepRgb.join(",")})` }; };
    // Team 5–8 scale: the offered secondary, unless it's the colour Team 1–4 already use.
    const altHex = secondary && secondary.slice(1).toLowerCase() !== (base || "").toLowerCase() ? secondary.slice(1) : null;
    const alt = altHex ? scale(altHex) : null;
    if (!base) { if (primary || secondary) _shareColors[team] = { primary, secondary, alt }; return; }
    _shareColors[team] = { ...scale(base), primary, secondary, alt };
}

// Logo image for the canvas: cbb-logos file (dark variant if asked and present), else ESPN's.
function shareLoadImage(src) {
    return new Promise(res => {
        const img = new Image();
        img.crossOrigin = "anonymous";
        img.onload = () => res(img);
        img.onerror = () => res(null);
        img.src = src;
    });
}
// dark: true = the -dark variant; a variant name ("white", "alt") = that share-only logo from
// cbb-logos/alt/, falling back to -dark when the team has none.
function shareLogo(team, dark) {
    const key = `${team}|${typeof dark === "string" ? dark : dark ? 1 : 0}`;
    if (_shareImgCache.has(key)) return _shareImgCache.get(key);
    const srcs = [];
    if (typeof dark === "string" && ALT_FLAIR_LOGOS[team]?.includes(dark)) srcs.push(`cbb-logos/alt/${team}-${dark}.webp`);
    if (typeof LOGO_TEAMS === "undefined" || LOGO_TEAMS.has(team)) {
        if (dark && DARK_LOGO_TEAMS.has(team)) srcs.push(`cbb-logos/${team}-dark.webp`);
        srcs.push(`cbb-logos/${team}.webp`);
    }
    const id = espnIdFor(team);
    if (id) srcs.push(espnLogoUrl(id));
    const p = (async () => {
        for (const src of srcs) { const img = await shareLoadImage(src); if (img) return img; }
        return null;
    })();
    _shareImgCache.set(key, p);
    return p;
}

// Barlow / Barlow Condensed from Google Fonts, loaded on first open (system fonts until then).
let _shareFontsPromise = null;
function shareLoadFonts() {
    if (_shareFontsPromise) return _shareFontsPromise;
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = SHARE_FONT_URL;
    const css = new Promise(res => { link.onload = res; link.onerror = res; });
    document.head.appendChild(link);
    const faces = ['800 40px "Barlow Condensed"', '700 40px "Barlow Condensed"', '600 40px "Barlow Condensed"', "500 20px Barlow", "600 20px Barlow", "700 20px Barlow"];
    const all = css.then(() => Promise.all(faces.map(f => document.fonts?.load(f).catch(() => {}))));
    _shareFontsPromise = Promise.race([all, new Promise(r => setTimeout(r, 4000))]);
    return _shareFontsPromise;
}

// ── Model ──
const shareTiersOn = s => s.src === "tool" && !!s.toolTiers?.length && s.tiers !== "off";
const shareListOn = s => shareTiersOn(s) ? s.tiers === "list" : s.layout === "list";
// Tiers with a team in the top 25: [{name, i (position, its colour), from, to (ranks), items}].
function shareTierGroups(tiers, items) {
    const groups = tiers.map(([at, name], i) => ({ name: name || `Tier ${i + 1}`, i, items: items.slice(at, tiers[i + 1]?.[0] ?? items.length) }))
        .filter(g => g.items.length);
    groups.forEach(g => { g.from = g.items[0].r; g.to = g.items.at(-1).r; g.range = pickerTierRange(g.from - 1, g.to); });
    return groups;
}
function shareModel() {
    const s = _share;
    const season = s.season;
    let teams, voter, flair, recs, weekNum, consWeekId, pts = null;
    const latest = shareSeasonTabs(season).slice(-1)[0];
    if (s.src === "tool") {
        if (!s.tool) return null;
        teams = s.tool.map(x => x.team);
        voter = s.me || "";
        flair = voter ? sharePrevBallot(season, voter, null)?.flair || null : null;
        recs = Object.fromEntries(s.tool.map(x => [x.team, x.rec]));
        weekNum = latest ? displayWeekNum(latest) + 1 : 1;
        consWeekId = latest?.dataset.week;
    } else {
        const b = shareWeekBallots(s.weekId)[s.voter];
        if (!b) return null;
        teams = b.teams;
        voter = s.voter;
        flair = b.flair;
        pts = b.pts || null;
        shareEnsureRecords(season, s.weekId, teams);
        recs = _shareRecords[s.weekId] || {};
        weekNum = displayWeekNum(shareTab(s.weekId));
        consWeekId = s.weekId;
    }
    let cmp = null;
    if (s.cmp === "prev") cmp = sharePrevBallot(season, voter, s.src === "tool" ? null : s.weekId);
    else if (s.cmp === "cons" && consWeekId) cmp = { teams: shareConsensus(consWeekId), label: `${shareWeekLabel(shareTab(consWeekId))} consensus`, cons: true };
    else if (s.cmp === "other") {
        const b = shareWeekBallots(s.cmpWeekId)[s.cmpVoter];
        if (b) cmp = { teams: b.teams, label: `${s.cmpVoter}'s ${shareWeekLabel(shareTab(s.cmpWeekId))} ballot` };
    }
    const confOf = shareConference(season);
    const items = teams.map((t, i) => {
        const r = i + 1, was = cmp ? (cmp.teams.indexOf(t) + 1 || 26) : null;
        return { t, r, d: was == null ? null : was - r, isNew: !!cmp && !cmp.cons && was === 26, rec: recs[t] || null, conf: confOf(t), pts: pts ? pts[t] || 0 : null };
    });
    const tally = {};
    items.forEach(x => { if (x.conf) tally[x.conf] = (tally[x.conf] || 0) + 1; });
    // Flair team: the voter's own flair unless another team is picked for this image (Customize › Flair).
    const ownFlair = flair;
    if (s.flairTeam) flair = s.flairTeam;
    const defaultName = voter || "My Top 25", name = s.custom.trim() || defaultName;
    // Subheading: "Week #04 · 2026-27" by default; the textbox replaces all of it.
    const weekLabel = `Week #${String(weekNum).padStart(2, "0")}`;
    const defaultSub = `${weekLabel} · ${Number(season) - 1}-${String(season).slice(-2)}`;
    return {
        season, voter, flair, ownFlair, items, cmp,
        tiers: shareTiersOn(s) ? shareTierGroups(s.toolTiers, items) : null,
        past: s.src === "tool" && s.show.past ? s.toolPast || [] : [], name, defaultName, weekLabel, defaultSub,
        sub: s.title.trim() || defaultSub,
        dropped: cmp && !cmp.cons ? cmp.teams.filter(t => !teams.includes(t)) : [],
        tally: Object.entries(tally).sort((a, b) => b[1] - a[1] || shareByName(a[0], b[0])),
    };
}

// ── Drawing ──
function shareRoundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    if (ctx.roundRect) { ctx.roundRect(x, y, w, h, r); return; }
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
}
function shareFit(ctx, text, maxW) {
    if (maxW <= 0) return "";
    if (ctx.measureText(text).width <= maxW) return text;
    let t = text;
    while (t.length > 1 && ctx.measureText(t + "…").width > maxW) t = t.slice(0, -1);
    return t.trimEnd() + "…";
}
// Full name if it fits, else the short name ("Michigan ST"), else that cut with "…".
function shareTeamLabel(ctx, team, maxW) {
    const full = conferenceDisplayName(team);
    return ctx.measureText(full).width <= maxW ? full : shareFit(ctx, shortTeamName(team), maxW);
}
function shareDrawLogo(ctx, img, x, y, w, h) {
    if (!img || !img.naturalWidth) return;
    const k = Math.min(w / img.naturalWidth, h / img.naturalHeight);
    const dw = img.naturalWidth * k, dh = img.naturalHeight * k;
    ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
}
// Visible (non-transparent) rows of a logo as fractions of its height, [top, bottom]; cached per image.
// Sampled at ≤128 px; [0, 1] when the pixels can't be read.
const _shareLogoRows = new WeakMap();
function shareLogoRows(img) {
    if (_shareLogoRows.has(img)) return _shareLogoRows.get(img);
    let rows = [0, 1];
    try {
        const k = Math.min(1, 128 / Math.max(img.naturalWidth, img.naturalHeight));
        const w = Math.max(1, Math.round(img.naturalWidth * k)), h = Math.max(1, Math.round(img.naturalHeight * k));
        const c = document.createElement("canvas");
        c.width = w; c.height = h;
        const x = c.getContext("2d", { willReadFrequently: true });
        x.drawImage(img, 0, 0, w, h);
        const d = x.getImageData(0, 0, w, h).data;
        let t = h, b = -1;
        for (let y = 0; y < h; y++) for (let i = 0; i < w; i++) if (d[(y * w + i) * 4 + 3] > 24) { if (y < t) t = y; b = y; }
        if (b >= 0) rows = [t / h, (b + 1) / h];
    } catch (e) { /* tainted canvas: keep the whole box */ }
    _shareLogoRows.set(img, rows);
    return rows;
}
// Gray themes: white text and white Grid tiles on these grounds (the rest is in sharePalette).
const SHARE_GRAYS = {
    gray: { bg: "#7a7c83", mute: "rgba(255,255,255,0.9)", soft: "rgba(255,255,255,0.28)", tierBg: "#4f5157", tierLine: "#ffffff" },
    slate: { bg: "#667383", mute: "rgba(255,255,255,0.88)", soft: "rgba(255,255,255,0.26)", tierBg: "#414c5a", tierLine: "#ffffff" },
    deep: { bg: "#63656c", mute: "rgba(255,255,255,0.86)", soft: "rgba(255,255,255,0.24)", tierBg: "#3d3f45", tierLine: "#e4e5e8" },
};
// Every palette sets tierLine (the line after a tier heading) and tierBg (Side
// label block). Team themes use see-through black / white, so they suit any team colour.
function sharePalette(theme, color) {
    const mix = (rgb, p) => `rgb(${rgb.map(v => Math.round(255 + (v - 255) * p)).join(",")})`;
    // moveGray = grayed movement labels (Change Since colour): darker than mute on light grounds, lighter on dark.
    const light = { ink: "#111111", mute: "#6b6b6b", moveGray: "#454545", up: "#1f8f1f", dn: "#c40000", acc: "#111111" };
    if (theme === "dark") return { bg: "#000000", ink: "#f3f3f3", mute: "#a0a3a9", moveGray: "#c8cbd0", soft: "#2a2b2f", tile: "#1f2024", up: "#59d659", dn: "#ff6060", acc: "#f3f3f3", tierLine: "#85888f", tierBg: "#3a3c42", tileInk: null, logoDark: true, flairDark: true };
    if (SHARE_GRAYS[theme]) return { ink: "#ffffff", tile: "#ffffff", up: "#d2ffd4", dn: "#ffe2e2", acc: "#ffffff", ...SHARE_GRAYS[theme], tileInk: light, logoBox: true, logoDark: false, flairDark: true };
    if (theme === "team2" || theme === "team3") {
        // Steps between Team 1 and Team 4 on the white → Team 4 colour line. Ink (and the Auto flair)
        // flips to white once white text reaches 3:1 WCAG contrast (large-text AA; luminance ≤ 0.3),
        // favouring white on saturated mid-tones; only light colours keep black. Team 2 stays black in practice.
        const p = theme === "team2" ? 0.3 : 0.65;
        const rgb = color ? color.deepRgb.map(v => Math.round(255 + (v - 255) * p)) : theme === "team2" ? [214, 215, 218] : [150, 152, 158];
        const lin = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
        const lum = 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
        const bg = `rgb(${rgb.join(",")})`;
        if (1.05 / (lum + 0.05) >= 3) return { bg, tierLine: "#ffffff", tierBg: "rgba(0,0,0,0.36)", ink: "#ffffff", mute: "rgba(255,255,255,0.82)", moveGray: "rgba(255,255,255,0.92)", soft: "rgba(255,255,255,0.18)", tile: "#ffffff", up: "#c4ffc6", dn: "#ffe0e0", acc: "#ffffff", tileInk: light, logoBox: true, logoDark: false, flairDark: true };
        const soft = `rgb(${rgb.map(v => Math.round(v * 0.88)).join(",")})`;
        return { ...light, bg, soft, tierLine: "rgba(17,17,17,0.68)", tierBg: "rgba(0,0,0,0.2)", mute: theme === "team2" ? "#4a4a4a" : "#2e2e2e", up: "#0f6b0f", dn: "#9a0000", tile: "#ffffff", tileInk: theme === "team2" ? null : light, logoDark: false, flairDark: false };
    }
    // Team 4's label block is darker than the ground, or lighter on grounds too dark for that to show.
    const deepLum = color ? 0.2126 * color.deepRgb[0] + 0.7152 * color.deepRgb[1] + 0.0722 * color.deepRgb[2] : 0;
    if (theme === "team4") return { bg: color?.deep || "#2b2f36", tierLine: "#ffffff", tierBg: deepLum > 45 ? "rgba(0,0,0,0.36)" : "rgba(255,255,255,0.2)", ink: "#ffffff", mute: "rgba(255,255,255,0.72)", moveGray: "rgba(255,255,255,0.9)", soft: "rgba(255,255,255,0.14)", tile: "#ffffff", up: "#9dffa0", dn: "#ffd0d0", acc: "#ffffff", tileInk: light, logoBox: true, logoDark: false, flairDark: true };
    if (theme === "light") return { ...light, ink: "#1d1d1f", acc: "#1d1d1f", mute: "#636368", moveGray: "#3d3d42", up: "#2a9d2a", dn: "#cc0000", bg: "#f0f0f2", soft: "#dcdce0", tile: "#ffffff", tierLine: "#85858b", tierBg: "#d3d3d8", tileInk: null, logoDark: false, flairDark: false };
    return { ...light, tierLine: "rgba(17,17,17,0.55)", tierBg: "rgba(17,17,17,0.17)", bg: color ? mix(color.rgb, 0.08) : "#ffffff", soft: color ? mix(color.rgb, 0.16) : "#ececec", tile: "#ffffff", tileInk: null, logoDark: false, flairDark: false };
}
// Movement / vs-consensus label: {text, color, boxed, arrow (1 up / −1 down)}.
// _share.moveColor grays small moves (1–SHARE_SMALL_MOVE) or all of them; NEW keeps its colour.
function shareMove(x, m, P) {
    if (x.d == null) return null;
    const mc = _share.moveColor, n = Math.abs(x.d);
    const color = mc === "gray" || (mc === "small" && n <= SHARE_SMALL_MOVE) ? P.moveGray || P.mute : x.d > 0 ? P.up : P.dn;
    if (m.cmp.cons) return x.d === 0 ? { text: "=", color: P.mute } : { text: `${x.d > 0 ? "+" : "−"}${n}`, color };
    if (x.isNew) return { text: "NEW", color: P.acc, boxed: true };
    if (x.d === 0) return { text: "–", color: P.mute };
    return { text: String(n), arrow: Math.sign(x.d), color };
}
// Line arrow (stroked shaft + open head, like ↑ / ↓) in the current fill colour, pointing up (dir 1)
// or down (−1), centred on (cx, cy); sized for a label `size` px tall. Drawn on a 100-unit grid
// (shaft 8–94, head ±34 wide), u px per unit; about 0.44 × size wide with the stroke.
function shareDrawArrow(ctx, cx, cy, size, dir) {
    const u = size * 0.0053, x = v => cx + (v - 50) * u, y = v => cy + dir * (v - 51) * u;
    ctx.save();
    ctx.strokeStyle = ctx.fillStyle; ctx.lineWidth = 14 * u; ctx.lineCap = ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(x(50), y(94)); ctx.lineTo(x(50), y(8));
    ctx.moveTo(x(16), y(42)); ctx.lineTo(x(50), y(8)); ctx.lineTo(x(84), y(42));
    ctx.stroke();
    ctx.restore();
}
// Draws a movement label right-aligned at xr, centred on yc; returns its width.
function shareDrawMove(ctx, mv, xr, yc, size) {
    if (!mv) return 0;
    ctx.font = `700 ${mv.boxed ? Math.round(size * 0.8) : size}px ${SHARE_COND}`;
    ctx.textAlign = "right";
    ctx.fillStyle = mv.color;
    if (mv.arrow) {
        const tw = ctx.measureText(mv.text).width, aw = size * 0.44, gap = size * 0.14;
        ctx.fillText(mv.text, xr, yc);
        shareDrawArrow(ctx, xr - tw - gap - aw / 2, yc - size * 0.03, size, mv.arrow);
        return tw + gap + aw;
    }
    if (!mv.boxed) { ctx.fillText(mv.text, xr, yc); return ctx.measureText(mv.text).width; }
    const pad = 6, w = ctx.measureText(mv.text).width + pad * 2, h = size * 0.95;
    ctx.fillText(mv.text, xr - pad, yc);
    ctx.strokeStyle = mv.color; ctx.lineWidth = 2;
    shareRoundRect(ctx, xr - w, yc - h / 2, w, h, 4); ctx.stroke();
    return w;
}
const sharePts = n => `${n.toLocaleString("en-US")} pts`;
function shareMeta(x) {
    const p = [];
    if (_share.show.pts && x.pts != null) p.push(sharePts(x.pts));
    if (_share.show.rec && x.rec) p.push(x.rec);
    if (_share.show.conf && x.conf) p.push(x.conf);
    return p.join(" · ");
}

function shareDraw(ctx, m, imgs) {
    const s = _share;
    const [W, H] = SHARE_SIZES[s.size];
    const compact = s.size === "square";
    const teamColor = m.flair ? _shareColors[m.flair] : null;
    const P = sharePalette(...shareThemeColor(s.theme, teamColor));
    const headInk = { white: "#ffffff", black: "#111111", primary: teamColor?.primary, secondary: teamColor?.secondary }[s.headColor] || null;
    // The subheading follows a chosen name colour, a little faded (the theme's mute otherwise).
    const subInk = headInk ? `rgba(${[1, 3, 5].map(i => parseInt(headInk.slice(i, i + 2), 16)).join(",")},${headInk === "#111111" ? 0.68 : 0.8})` : P.mute;
    ctx.save();
    ctx.clearRect(0, 0, W, H);
    shareRoundRect(ctx, 0, 0, W, H, SHARE_RADIUS);
    ctx.clip();
    ctx.fillStyle = P.bg;
    ctx.fillRect(0, 0, W, H);
    ctx.textBaseline = "middle";
    ctx.imageSmoothingQuality = "high";
    const padX = compact ? 32 : 40;

    // Header: flair logo, name, subheading
    const top = compact ? 30 : 44;
    const nameS = compact ? 62 : 78, subS = compact ? 26 : 30;
    const flairImg = s.flair ? imgs.flair : null;
    // Beside (or Auto with no logo): the subheading sits on the name line, to its right, so the header is one line.
    const subInline = s.sub && (s.subPos === "beside" || (s.subPos === "auto" && !flairImg));
    const nameH = nameS * 0.95, subH = s.sub && !subInline ? 8 + subS * 1.2 : 0, textH = nameH + subH;
    // Flair spans name + subheading; with the subheading off or beside the name it shrinks to the name line.
    const flairS = s.sub && !subInline ? (compact ? 84 : 110) : Math.round(nameS * 1.05);
    const headH = Math.max(flairImg ? flairS : 0, textH);
    const ty = top + (headH - textH) / 2, nameY = ty + nameH / 2 + nameS * 0.04;
    ctx.textAlign = "left";
    ctx.font = `800 ${nameS}px ${SHARE_COND}`;
    let tx = padX;
    if (flairImg) {
        // Name only: centre the flair on the drawn capitals (they sit below the em box's middle).
        let fy = top + (headH - flairS) / 2;
        // A logo taller than the capitals overhangs them evenly, which reads as sitting low: lift it by
        // a quarter of the overhang (shorter logos stay centred). Height as drawn by shareDrawLogo().
        if (!s.sub || subInline) {
            const cap = ctx.measureText("H"), capH = cap.actualBoundingBoxAscent + cap.actualBoundingBoxDescent;
            const [rt, rb] = shareLogoRows(flairImg);
            const visH = (rb - rt) * flairImg.naturalHeight * Math.min(flairS / flairImg.naturalWidth, flairS / flairImg.naturalHeight);
            fy = nameY + (cap.actualBoundingBoxDescent - cap.actualBoundingBoxAscent) / 2 - flairS / 2 - 0.25 * Math.max(0, visH - capH);
        }
        shareDrawLogo(ctx, flairImg, padX, fy, flairS, flairS);
        tx += flairS + (s.sub && !subInline ? 24 : 18);
    }
    ctx.fillStyle = headInk || P.ink;
    if (subInline) {
        // Name first; the subheading (up to 40% of the line, cut with … past that) follows on its baseline.
        const gap = compact ? 16 : 20, avail = W - padX - tx;
        const baseline = nameY + ctx.measureText("H").actualBoundingBoxDescent;
        ctx.font = `600 ${subS}px ${SHARE_TEXT}`;
        const subW = Math.min(ctx.measureText(m.sub).width, avail * 0.4);
        ctx.font = `800 ${nameS}px ${SHARE_COND}`;
        const name = shareFit(ctx, m.name.toUpperCase(), avail - gap - subW);
        ctx.fillText(name, tx, nameY);
        const sx = tx + ctx.measureText(name).width + gap;
        ctx.fillStyle = subInk;
        ctx.font = `600 ${subS}px ${SHARE_TEXT}`;
        ctx.textBaseline = "alphabetic";
        ctx.fillText(shareFit(ctx, m.sub, W - padX - sx), sx, baseline);
        ctx.textBaseline = "middle";
    } else ctx.fillText(shareFit(ctx, m.name.toUpperCase(), W - padX - tx), tx, nameY);
    if (s.sub && !subInline) {
        ctx.fillStyle = subInk;
        ctx.font = `600 ${subS}px ${SHARE_TEXT}`;
        ctx.fillText(shareFit(ctx, m.sub, W - padX - tx), tx, ty + nameH + 8 + subS * 0.6);
    }
    const bodyTop = top + headH + (compact ? 6 : 10) + (compact ? 6 : 8);

    // Footer: dropped teams / conference count, site name
    const notes = [];
    if (m.cmp && !m.cmp.cons && s.show.out && m.dropped.length) notes.push([["Dropped: ", false], [m.dropped.map(shortTeamName).join(", "), true]]);
    if (s.show.tally && m.tally.length) notes.push(m.tally.slice(0, 7).flatMap(([c, n], i) => [[(i ? "  ·  " : "") + c + " ", true], [String(n), false]]));
    const fs = compact ? 18 : 20, lineH = fs * 1.4, footPadT = compact ? 10 : 12, footPadB = compact ? 22 : 30;
    const brand = s.show.brand;
    let footH = 0;
    if (notes.length || brand) footH = 2 + footPadT + Math.max(notes.length * lineH + Math.max(0, notes.length - 1) * 6, lineH) + footPadB;
    if (footH) {
        const fy = H - footH;
        ctx.fillStyle = P.soft;
        ctx.fillRect(0, fy, W, 2);
        let brandW = 0;
        if (brand) {
            ctx.font = `700 ${fs + 1}px ${SHARE_COND}`;
            ctx.textAlign = "right";
            ctx.fillStyle = P.ink;
            ctx.fillText(SHARE_SITE, W - padX, H - footPadB - lineH / 2);
            brandW = ctx.measureText(SHARE_SITE).width + 24;
        }
        ctx.textAlign = "left";
        notes.forEach((segs, i) => {
            let x = padX;
            const xMax = W - padX - brandW, yc = fy + 2 + footPadT + i * (lineH + 6) + lineH / 2;
            for (const [text, bold] of segs) {
                ctx.font = `${bold ? 700 : 500} ${fs}px ${SHARE_TEXT}`;
                ctx.fillStyle = bold ? P.ink : P.mute;
                const t = shareFit(ctx, text, xMax - x);
                ctx.fillText(t, x, yc);
                x += ctx.measureText(t).width;
                if (t !== text) break;
            }
        });
    }
    let bodyBottom = H - (footH ? footH + (compact ? 10 : 14) : footPadB);
    const bodyW = W - padX * 2, sideTiers = !!m.tiers && s.tiers === "side";
    if (m.past.length) bodyBottom -= shareDrawPast(ctx, m, P, { x: padX, w: bodyW, bottom: bodyBottom, side: sideTiers, list: shareListOn(s), compact });
    const bodyH = bodyBottom - bodyTop;

    if (m.tiers && s.tiers !== "list") {
        shareDrawTiers(ctx, m, imgs, P, { x: padX, y: bodyTop, w: bodyW, h: bodyH, side: sideTiers, compact });
    } else if (!shareListOn(s)) {
        const gap = 12, tw = (bodyW - gap * 4) / 5, th = (bodyH - gap * 4) / 5;
        const z = { padT: compact ? 38 : 46, rkS: compact ? 32 : 40, mvS: compact ? 21 : 26, nmS: compact ? 22 : 28, mtS: compact ? 17 : 21 };
        m.items.forEach((x, i) => shareDrawTile(ctx, m, x, imgs.teams[i],
            padX + (i % 5) * (tw + gap), bodyTop + Math.floor(i / 5) * (th + gap), tw, th, P, z));
    } else {
        // Tier headings take part of a row; the two columns split where they come out most even.
        const heads = m.tiers || [], headU = 0.82, seq = heads.length
            ? heads.flatMap(g => [{ g, u: headU }, ...g.items.map(x => ({ x, u: 1 }))]) : m.items.map(x => ({ x, u: 1 }));
        const units = a => a.reduce((n, e) => n + e.u, 0);
        let cut = Math.min(13, seq.length);
        if (heads.length) {
            let best = Infinity;
            for (let i = 1; i <= seq.length; i++) {
                if (seq[i - 1].g) continue;                    // a heading never ends a column
                const n = Math.max(units(seq.slice(0, i)), units(seq.slice(i))) - (seq[i]?.g ? 0.6 : 0);   // rather between tiers
                if (n < best) { best = n; cut = i; }
            }
        }
        const cols = [seq.slice(0, cut), seq.slice(cut)];
        const colGap = 36, colW = (bodyW - colGap) / 2, rowH = bodyH / Math.max(13, ...cols.map(units));
        const rankW = compact ? 48 : 62, gap = compact ? 14 : 18;
        const logoS = Math.min(compact ? 38 : 58, rowH - 8);
        // Rows squeezed by tier headings or Looking In shrink their text to fit.
        const twoLines = s.show.name && m.items.some(x => shareMeta(x));
        const need = twoLines ? (compact ? 30 : 38) + (compact ? 19 : 24) * 1.15 + (heads.length || m.past.length ? 14 : 6) : 38;
        const fit = Math.min(1, rowH / need);
        const rkS = (compact ? 34 : 46) * fit, nmS = (compact ? 30 : 38) * fit, mtS = (compact ? 19 : 24) * fit, mvS = (compact ? 24 : 30) * fit;
        cols.forEach((entries, col) => { let y = bodyTop; entries.forEach((e, r) => {
            const X = padX + col * (colW + colGap), yc = y + e.u * rowH / 2;
            y += e.u * rowH;
            if (e.g) {
                shareDrawHeading(ctx, e.g.name, X, yc + 2, colW, compact ? 28 : 34, P, shareTierColor(e.g));
                ctx.fillStyle = P.ink; ctx.fillRect(X, y - 3, colW, 3);
                return;
            }
            const x = e.x, i = x.r - 1;
            if (heads.length ? entries[r + 1] && !entries[r + 1].g : r < 12) { ctx.fillStyle = P.soft; ctx.fillRect(X, y - 1, colW, 2); }
            ctx.textAlign = "right"; ctx.fillStyle = P.ink;
            ctx.font = `800 ${rkS}px ${SHARE_COND}`;
            ctx.fillText(String(x.r), X + rankW, yc);
            const lx = X + rankW + gap;
            if (P.logoBox) {
                const pad = Math.round(logoS * 0.14);
                ctx.fillStyle = "#ffffff";
                shareRoundRect(ctx, lx, yc - logoS / 2, logoS, logoS, Math.round(logoS * 0.24)); ctx.fill();
                shareDrawLogo(ctx, imgs.teams[i], lx + pad, yc - logoS / 2 + pad, logoS - pad * 2, logoS - pad * 2);
            } else shareDrawLogo(ctx, imgs.teams[i], lx, yc - logoS / 2, logoS, logoS);
            const mvW = shareDrawMove(ctx, shareMove(x, m, P), X + colW, yc, mvS);
            const nx = lx + logoS + gap, nMax = X + colW - nx - (mvW ? mvW + gap : 0);
            const meta = shareMeta(x);
            ctx.textAlign = "left";
            ctx.font = `700 ${nmS}px ${SHARE_COND}`;
            ctx.fillStyle = P.ink;
            if (!s.show.name) {
                if (meta) { ctx.font = `500 ${mtS}px ${SHARE_TEXT}`; ctx.fillStyle = P.mute; ctx.fillText(shareFit(ctx, meta, nMax), nx, yc + 1); }
            } else if (!meta) {
                ctx.fillText(shareTeamLabel(ctx, x.t, nMax), nx, yc);
            } else {
                const blockH = nmS + 4 + mtS * 1.15;
                ctx.fillText(shareTeamLabel(ctx, x.t, nMax), nx, yc - blockH / 2 + nmS / 2);
                ctx.font = `500 ${mtS}px ${SHARE_TEXT}`; ctx.fillStyle = P.mute;
                ctx.fillText(shareFit(ctx, meta, nMax), nx, yc + blockH / 2 - mtS * 0.55);
            }
        }); });
    }
    ctx.restore();
}
// One Grid / tier tile. z = text sizes: padT (top of the logo area), rank, movement, name, meta;
// tier tiles also have shrink (a long name gets smaller before it's cut) and maybe logoMax, gap (logo to text), padB.
function shareDrawTile(ctx, m, x, img, X, Y, tw, th, P, z) {
    const { padT, rkS, mvS, nmS, mtS, gap = 8, padB = 10 } = z, show = _share.show, T = P.tileInk ? { ...P, ...P.tileInk } : P;
    ctx.fillStyle = P.tile;
    shareRoundRect(ctx, X, Y, tw, th, 10); ctx.fill();
    ctx.save();
    shareRoundRect(ctx, X, Y, tw, th, 10); ctx.clip();
    ctx.textAlign = "left"; ctx.fillStyle = T.ink;
    ctx.font = `800 ${rkS}px ${SHARE_COND}`;
    ctx.fillText(String(x.r), X + 12, Y + 6 + rkS * 0.6);
    shareDrawMove(ctx, shareMove(x, m, T), X + tw - 12, Y + 10 + mvS * 0.6, mvS);
    const meta = shareMeta(x), metaH = meta ? mtS * 1.25 : 0, showName = show.name, nmH = showName ? nmS * 1.1 : 0;
    const areaTop = Y + padT, areaH = th - padT - padB;
    const logoS = Math.max(0, Math.min(areaH - gap - nmH - metaH, z.logoMax ?? tw * 0.66));
    const y0 = areaTop + (areaH - (logoS + gap + nmH + metaH)) / 2;
    shareDrawLogo(ctx, img, X + (tw - logoS) / 2, y0, logoS, logoS);
    ctx.textAlign = "center"; ctx.fillStyle = T.ink;
    if (showName) {
        const name = shortTeamName(x.t), nameW = tw - (z.shrink ? 10 : 20);
        ctx.font = `700 ${nmS}px ${SHARE_COND}`;
        if (z.shrink) ctx.font = `700 ${nmS * Math.max(0.7, Math.min(1, nameW / ctx.measureText(name).width))}px ${SHARE_COND}`;
        ctx.fillText(shareFit(ctx, name, nameW), X + tw / 2, y0 + logoS + gap + nmH / 2);
    }
    if (meta) {
        ctx.fillStyle = T.mute;
        ctx.font = `500 ${mtS}px ${SHARE_TEXT}`;
        ctx.fillText(shareFit(ctx, meta, tw - 16), X + tw / 2, y0 + logoS + gap + nmH + metaH / 2);
    }
    ctx.restore();
}

// ── Tiers ──
const shareTierColor = g => _share.tierLabels === "color" ? SHARE_TIER_COLORS[g.i] : null;
const shareSideW = compact => compact ? 142 : 168;   // label blocks (Side)
// Tier heading (its name), vertically centred on yc; returns where it ends.
function shareDrawHeading(ctx, name, X, yc, w, size, P, color) {
    let x = X;
    if (color) { ctx.fillStyle = color; shareRoundRect(ctx, x, yc - size * 0.38, size * 0.27, size * 0.72, 4); ctx.fill(); x += size * 0.5; }
    ctx.textAlign = "left"; ctx.fillStyle = P.ink;
    ctx.font = `800 ${size}px ${SHARE_COND}`;
    const t = shareFit(ctx, name, w - (x - X) - size);
    ctx.fillText(t, x, yc);
    return x + ctx.measureText(t).width;
}
// Label block at the left of a tier (Side): the name wrapped and shrunk to fit.
function shareDrawLabel(ctx, name, X, Y, w, h, compact, P, color) {
    ctx.fillStyle = color || P.tierBg;
    shareRoundRect(ctx, X, Y, w, h, 10); ctx.fill();
    ctx.textAlign = "center"; ctx.fillStyle = color ? "#111111" : P.ink;
    const words = name.split(/\s+/);
    let size = compact ? 32 : 38, lines;
    for (; ; size--) {
        ctx.font = `800 ${size}px ${SHARE_COND}`;
        lines = [];
        words.forEach(v => {
            const l = lines.at(-1);
            if (l && ctx.measureText(`${l} ${v}`).width <= w - 20) lines[lines.length - 1] = `${l} ${v}`; else lines.push(v);
        });
        if (size <= 14 || (lines.every(l => ctx.measureText(l).width <= w - 20) && lines.length * size * 1.05 <= h - 12)) break;
    }
    let y = Y + (h - lines.length * size * 1.05) / 2 + size * 0.55;
    lines.forEach(l => { ctx.fillText(shareFit(ctx, l, w - 12), X + w / 2, y); y += size * 1.05; });
}
// Side / Above: every tier's tiles are the same size, with the tiles-per-row that makes them largest
// (avoiding rows with a single leftover team); spare height goes between the tiers.
function shareDrawTiers(ctx, m, imgs, P, { x, y, w, h, side, compact }) {
    const gs = m.tiers, gap = 10, sideW = side ? shareSideW(compact) + 12 : 0, headH = side ? 0 : compact ? 38 : 48;
    const minGap = side ? (compact ? 12 : 16) : (compact ? 8 : 12), tilesW = w - sideW;
    let best = null;
    for (let n = 4; n <= 9; n++) {
        const rows = gs.reduce((a, g) => a + Math.ceil(g.items.length / n), 0), tw = (tilesW - gap * (n - 1)) / n;
        const th = Math.min((h - headH * gs.length - minGap * (gs.length - 1) - gap * (rows - gs.length)) / rows, tw * 1.4);
        const lone = gs.filter(g => g.items.length > 1 && g.items.length % n === 1).length;
        const score = Math.min(tw, th / 1.05) * 0.88 ** lone;
        if (!best || score > best.score) best = { n, rows, tw, th, score };
    }
    const { n, rows, tw, th } = best, spare = h - headH * gs.length - gap * (rows - gs.length) - th * rows;
    const tierGap = gs.length > 1 ? Math.min(spare / (gs.length - 1), minGap * 2.2) : 0;
    y += Math.max(0, (spare - tierGap * (gs.length - 1)) / 2);
    const k = Math.min(tw / 190, th / 215), rkS = Math.max(26, 40 * k);
    const z = { padT: rkS + 8, rkS, mvS: Math.max(19, 26 * k), nmS: Math.max(20, 28 * k), mtS: Math.max(16, 21 * k), shrink: true };
    // Short tiles: the logo starts beside the lower part of the rank (narrow enough to clear it and the movement
    // label) and the text sits closer to it and to the edge, when that makes the logo larger.
    const text = (_share.show.name ? z.nmS * 1.1 : 0) + (m.items.some(t => shareMeta(t)) ? z.mtS * 1.25 : 0);
    const low = { padT: rkS * 0.8, gap: text ? 4 : 0, padB: text ? 7 : 12 };
    const lowLogo = Math.min(th - low.padT - low.gap - low.padB - text, tw - 2 * (14 + rkS * 0.85), tw * 0.66);
    if (lowLogo > Math.min(th - z.padT - 18 - text, tw * 0.66)) Object.assign(z, low, { logoMax: lowLogo });
    gs.forEach(g => {
        const r = Math.ceil(g.items.length / n), blockH = r * th + (r - 1) * gap;
        if (side) shareDrawLabel(ctx, g.name, x, y, shareSideW(compact), blockH, compact, P, shareTierColor(g));
        else {
            const yc = y + headH / 2 - 3, end = shareDrawHeading(ctx, g.name, x, yc, w, compact ? 32 : 38, P, shareTierColor(g)) + 18;
            ctx.fillStyle = P.tierLine; ctx.fillRect(end, yc - 0.5, Math.max(0, x + w - end), 3);
        }
        g.items.forEach((t, i) => shareDrawTile(ctx, m, t, imgs.teams[t.r - 1],
            x + sideW + (i % n) * (tw + gap), y + headH + Math.floor(i / n) * (th + gap), tw, th, P, z));
        y += headH + blockH + tierGap;
    });
}
// "Looking In": the Tool list's teams past #25, names only, on up to two lines ("+N more" past that),
// drawn up from `bottom` in the tiers' label style; returns the height it takes, gap included.
function shareDrawPast(ctx, m, P, { x, w, bottom, side, list, compact }) {
    const size = compact ? 21 : 26, lineH = size * 1.35, sep = "  ·  ", labelW = side ? shareSideW(compact) + 12 : 0;
    const avail = w - labelW - (side ? 8 : 0), names = m.past.map(shortTeamName);
    ctx.font = `600 ${size}px ${SHARE_TEXT}`;
    const width = t => ctx.measureText(t).width;
    const lines = [];
    let i = 0;
    while (i < names.length && lines.length < 2) {
        const last = lines.length === 1;
        let line = "";
        for (; i < names.length; i++) {
            const next = line ? line + sep + names[i] : names[i], left = names.length - i - 1;
            if (line && width(next + (last && left ? `${sep}+${left} more` : "")) > avail) break;
            line = next;
        }
        if (last && i < names.length) line += `${sep}+${names.length - i} more`;
        lines.push(line);
    }
    const headH = side ? 0 : compact ? 38 : 48, textH = lines.length * lineH;
    const blockH = side ? Math.max(textH + 16, compact ? 48 : 60) : headH + textH, top = bottom - blockH;
    if (side) shareDrawLabel(ctx, "Looking In", x, top, shareSideW(compact), blockH, compact, P, null);
    else {
        const yc = top + headH / 2 - 3, end = shareDrawHeading(ctx, "Looking In", x, yc, w, compact ? (list ? 28 : 32) : list ? 34 : 38, P, null) + 18;
        ctx.fillStyle = P.tierLine; ctx.fillRect(end, yc - 0.5, Math.max(0, x + w - end), 3);
    }
    ctx.textAlign = "left"; ctx.fillStyle = P.ink;
    ctx.font = `600 ${size}px ${SHARE_TEXT}`;
    const y0 = side ? top + (blockH - textH) / 2 : top + headH;
    lines.forEach((l, j) => ctx.fillText(shareFit(ctx, l, avail), x + labelW, y0 + (j + 0.5) * lineH));
    return blockH + (compact ? 12 : 16);
}

async function shareImages(m) {
    // Same palette as shareDraw (team colour included), so Auto flair flips light → dark exactly
    // where the header ink flips black → white (Team 2 / Team 3 luminance threshold).
    const teamColor = m.flair ? _shareColors[m.flair] : null;
    const P = sharePalette(...shareThemeColor(_share.theme, teamColor)), fm = _share.flairMode;
    const [teams, flair] = await Promise.all([
        Promise.all(m.items.map(x => shareLogo(x.t, P.logoDark))),
        m.flair ? shareLogo(m.flair, fm === "auto" ? P.flairDark && !SHARE_AUTO_LIGHT_FLAIR[m.flair]?.includes(_share.theme)
            : SHARE_FLAIR_ALTS.includes(fm) ? fm : fm === "dark") : null,
    ]);
    return { teams, flair };
}
function shareTextBallot(m) {
    const lines = [`**${m.name}: ${m.sub}**`, ""];
    m.items.forEach(x => {
        const g = m.tiers?.find(t => t.from === x.r);
        if (g) lines.push(...(x.r > 1 ? [""] : []), `**${g.name} (#${g.range})**`, "");
        let mv = "";
        if (m.cmp && x.d != null) {
            mv = m.cmp.cons ? (x.d ? ` (${x.d > 0 ? "+" : "−"}${Math.abs(x.d)} vs consensus)` : "")
                : x.isNew ? " (NEW)" : x.d ? ` (${x.d > 0 ? "▲" : "▼"}${Math.abs(x.d)})` : "";
        }
        lines.push(`${x.r}. ${conferenceDisplayName(x.t)}${_share.show.rec && x.rec ? ` ${x.rec}` : ""}${_share.show.pts && x.pts != null ? ` (${sharePts(x.pts)})` : ""}${mv}`);
    });
    if (m.past.length) lines.push("", `Looking In: ${m.past.map(conferenceDisplayName).join(", ")}`);
    if (m.cmp && !m.cmp.cons && _share.show.out && m.dropped.length) lines.push("", `Dropped: ${m.dropped.map(conferenceDisplayName).join(", ")}`);
    if (_share.show.brand) lines.push("", `Made with ${SHARE_SITE}`);
    return lines.join("\n");
}
function shareFileName(m) {
    const slug = m.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "ballot";
    const wk = (m.weekLabel.match(/\d+/) || ["0"])[0].padStart(2, "0");
    return `cbb-poll-${m.season}-week${wk}-${_share.src === "tool" ? "ranking-tool-" : ""}${slug}.png`;
}

// ── Window ──
function shareOptionsHtml() {
    const seg = (k, list, cls = "") => `<div class="share-seg${cls}" data-k="${k}">${list.map(([v, l]) => `<button type="button" data-v="${v}">${l}</button>`).join("")}</div>`;
    // Team themes as colour swatches ("Aa" in the theme's ink); colours set by shareSyncOptions().
    const swatches = (keys, id = "") => `<div class="share-seg share-swatches" data-k="theme"${id ? ` id="${id}"` : ""}>${keys.map(k =>
        `<button type="button" data-v="${k}" aria-label="${SHARE_THEMES.find(([v]) => v === k)[1]}">Aa</button>`).join("")}</div>`;
    const teamThemes = SHARE_THEMES.map(([k]) => k).filter(k => k.startsWith("team"));
    return `
    <button type="button" id="share-more-btn" class="settings-item share-more-btn" aria-controls="share-opts">Customize</button>
    <div class="share-group"><h3 class="settings-group">Ballot</h3>
      ${seg("src", [["ballot", "Ballot"], ["tool", "Ranking Tool"]])}
      <div class="share-row"><select id="share-voter" class="settings-select" aria-label="Voter"></select><select id="share-week" class="settings-select" aria-label="Week"></select></div>
      <div class="share-hint" id="share-tool-hint">Your Ranking Tool order</div>
      <label class="share-ck" id="share-past"><input type="checkbox" data-s="past"> Looking In (past #25)</label>
    </div>
    <div class="share-group" id="share-tiers"><h3 class="settings-group">Tiers</h3>
      ${seg("tiers", SHARE_TIER_LOOKS)}
      <select id="share-tier-labels" class="settings-select share-adv" aria-label="Tier labels">${SHARE_TIER_LABELS.map(([v, l]) => `<option value="${v}">Labels: ${l}</option>`).join("")}</select>
    </div>
    <div class="share-group share-adv"><h3 class="settings-group"><label for="share-custom">Name</label></h3>
      <form class="input-form"><input type="text" id="share-custom" class="share-input" maxlength="28"></form>
      <label class="share-ck"><input type="checkbox" data-o="sub"> Subheading</label>
      <form class="input-form"><input type="text" id="share-title-input" class="share-input" maxlength="40" aria-label="Subheading"></form>
      <select id="share-sub-pos" class="settings-select" aria-label="Subheading place">${SHARE_SUB_POS.map(([v, l]) => `<option value="${v}">Subheading: ${l}</option>`).join("")}</select>
      <select id="share-head-color" class="settings-select" aria-label="Name color">${SHARE_HEAD_COLORS.map(([v, l]) => `<option value="${v}">Color: ${l}</option>`).join("")}</select>
    </div>
    <div class="share-group share-adv"><h3 class="settings-group">Flair</h3>
      <div class="share-row"><select id="share-flair-team" class="settings-select" aria-label="Flair team"></select>
      <select id="share-flair-mode" class="settings-select" aria-label="Flair style">${SHARE_FLAIR_MODES.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}</select></div>
      <label class="share-ck"><input type="checkbox" data-o="flair"> Show logo</label>
    </div>
    <div class="share-group"><h3 class="settings-group"><label for="share-cmp">Change Since</label></h3>
      <select id="share-cmp" class="settings-select"></select>
      <div class="share-row" id="share-cmp-other"><select id="share-cmp-voter" class="settings-select" aria-label="Compare voter"></select><select id="share-cmp-week" class="settings-select" aria-label="Compare week"></select></div>
      <select id="share-move-color" class="settings-select share-adv" aria-label="Movement color">${SHARE_MOVE_COLORS.map(([v, l]) => `<option value="${v}">Color: ${l}</option>`).join("")}</select>
      <label class="share-ck share-adv" id="share-out"><input type="checkbox" data-s="out"> Dropped teams</label>
    </div>
    <div class="share-group share-adv"><h3 class="settings-group">Show</h3>
      ${SHARE_SHOW.filter(([k]) => k !== "out" && k !== "past").map(([k, l]) => `<label class="share-ck"${k === "pts" ? ' id="share-pts"' : ""}><input type="checkbox" data-s="${k}"> ${l}</label>`).join("")}
    </div>
    <div class="share-group"><h3 class="settings-group">Look</h3>
      <div class="share-row share-adv">${seg("layout", SHARE_LAYOUTS)}${seg("size", Object.entries(SHARE_SIZES).map(([k, v]) => [k, v[2]]))}</div>
      ${seg("theme", SHARE_THEMES.filter(([k]) => !k.startsWith("team")))}
      <div class="share-swatch-row">${swatches(teamThemes.filter(k => !SHARE_ALT_THEMES.includes(k)))}${swatches(SHARE_ALT_THEMES, "share-alt-themes")}</div>
    </div>
    <div class="share-foot">
      <div class="share-actions">
        <button type="button" class="settings-item" data-act="copy">Copy image</button>
        <button type="button" class="settings-item" data-act="copySmall">Copy small</button>
        <button type="button" class="settings-item" data-act="png">Save PNG</button>
        <button type="button" class="settings-item" data-act="text">Copy as text</button>
        <button type="button" class="settings-item" data-act="link">Copy link</button>
      </div>
      <div id="share-status" role="status"></div>
    </div>`;
}

function shareSyncOptions() {
    const s = _share, opts = document.getElementById("share-opts");
    if (!opts) return;
    const $ = id => document.getElementById(id);
    const options = (list, cur) => list.map(([v, l]) => `<option value="${shareEsc(v)}"${v === cur ? " selected" : ""}>${shareEsc(l)}</option>`).join("");
    opts.querySelectorAll(".share-seg").forEach(g => g.querySelectorAll("button").forEach(b =>
        b.classList.toggle("active", s[g.dataset.k] === b.dataset.v)));
    // White / Alt flair only for teams that have that logo; a saved one the team lacks shows (and draws) as Dark.
    const alts = ALT_FLAIR_LOGOS[s.model?.flair] || [];
    $("share-flair-mode").querySelectorAll("option").forEach(o => {
        if (SHARE_FLAIR_ALTS.includes(o.value)) o.hidden = o.disabled = !alts.includes(o.value); });
    $("share-flair-mode").value = SHARE_FLAIR_ALTS.includes(s.flairMode) && !alts.includes(s.flairMode) ? "dark" : s.flairMode;
    $("share-flair-mode").disabled = !s.flair || !s.model?.flair;
    opts.querySelector('.share-seg[data-k="src"]').hidden = !s.toolAvailable;
    // Tiers picks the layout of a draft with tiers (Off = the Layout buttons).
    $("share-tiers").hidden = s.src !== "tool" || !s.toolTiers?.length;
    $("share-tier-labels").hidden = !shareTiersOn(s);
    $("share-tier-labels").value = s.tierLabels;
    $("share-past").hidden = s.src !== "tool" || !s.toolPast?.length;
    opts.querySelector('.share-seg[data-k="layout"]').hidden = shareTiersOn(s);
    opts.querySelectorAll("[data-s]").forEach(c => { c.checked = !!s.show[c.dataset.s]; });
    opts.querySelector('[data-o="sub"]').checked = s.sub;
    opts.querySelector('[data-o="flair"]').checked = s.flair;
    opts.querySelector('[data-o="flair"]').disabled = !s.model?.flair;
    $("share-head-color").value = s.headColor;
    $("share-move-color").value = s.moveColor;
    // Flair team list: built once per voter flair (367 options), then only its value follows s.flairTeam.
    // "" = the voter's own flair. Showing the logo is the separate Show logo box (s.flair, saved with the look),
    // so a team's colours can be used without its logo.
    const own = s.model?.ownFlair || "", ftSel = $("share-flair-team");
    if (ftSel.dataset.own !== own || !ftSel.options.length) {
        ftSel.dataset.own = own;
        ftSel.innerHTML = options([["", own ? `${conferenceDisplayName(own)} (voter's)` : "Voter's (none)"],
            ...shareFlairTeams().map(t => [t, conferenceDisplayName(t)])], s.flairTeam);
    }
    ftSel.value = s.flairTeam;
    const flairColors = s.model?.flair ? _shareColors[s.model.flair] : null;
    $("share-head-color").querySelectorAll("option").forEach(o => {
        if (o.value === "primary" || o.value === "secondary") o.disabled = !flairColors?.[o.value]; });
    $("share-alt-themes").hidden = !flairColors?.alt;
    opts.querySelectorAll(".share-swatches button").forEach(b => {
        const P = sharePalette(...shareThemeColor(b.dataset.v, flairColors));
        b.style.background = P.bg; b.style.color = P.ink; });
    opts.classList.toggle("share-more", s.more);
    $("share-more-btn").classList.toggle("active", s.more);
    $("share-more-btn").setAttribute("aria-expanded", s.more);
    $("share-title-input").hidden = !s.sub;
    $("share-sub-pos").hidden = !s.sub;
    $("share-sub-pos").value = s.subPos;
    const tabs = shareSeasonTabs(s.season);
    if (s.src === "tool") {
        $("share-voter").innerHTML = options([["", "Your voter name…"], ...shareSeasonVoters(s.season).map(v => [v, v])], s.me);
        $("share-week").hidden = true;
        $("share-tool-hint").hidden = false;
    } else {
        $("share-voter").innerHTML = options(Object.keys(shareWeekBallots(s.weekId)).sort(shareVoterSort).map(v => [v, v === SHARE_POLL ? `${v} (official)` : v]), s.voter);
        $("share-week").hidden = false;
        $("share-week").innerHTML = options(tabs.filter(t => shareWeekBallots(t.dataset.week)[s.voter]).map(t => [t.dataset.week, shareWeekLabel(t)]), s.weekId);
        $("share-tool-hint").hidden = true;
    }
    const m = s.model;
    const prev = sharePrevBallot(s.season, s.src === "tool" ? s.me : s.voter, s.src === "tool" ? null : s.weekId);
    $("share-cmp").innerHTML = options([
        ["prev", `Previous ${s.src !== "tool" && s.voter === SHARE_POLL ? "poll" : "ballot"} (${prev ? prev.short : "none"})`],
        ["other", "Another ballot…"], ["cons", "Consensus"], ["none", "Nothing"]], s.cmp);
    $("share-cmp-other").hidden = s.cmp !== "other";
    $("share-out").hidden = s.cmp === "none" || s.cmp === "cons";
    $("share-pts").hidden = !m?.items.some(x => x.pts != null);   // official poll only   // dropped teams only against a ballot
    $("share-move-color").hidden = s.cmp === "none";
    if (s.cmp === "other") {
        $("share-cmp-week").innerHTML = options(tabs.map(t => [t.dataset.week, shareWeekLabel(t)]), s.cmpWeekId);
        const voters = Object.keys(shareWeekBallots(s.cmpWeekId)).sort(shareVoterSort);
        if (!voters.includes(s.cmpVoter)) s.cmpVoter = voters[0] || "";
        $("share-cmp-voter").innerHTML = options(voters.map(v => [v, v]), s.cmpVoter);
    }
    if (m) { $("share-title-input").placeholder = m.defaultSub; $("share-custom").placeholder = m.defaultName; }
}

async function shareRender() {
    const s = _share;
    if (!s) return;
    if (s.src === "ballot" && !shareWeekBallots(s.weekId)[s.voter]) {
        const tab = shareSeasonTabs(s.season).reverse().find(t => shareWeekBallots(t.dataset.week)[s.voter]);
        if (tab) s.weekId = tab.dataset.week;
    }
    const m = shareModel();
    s.model = m;
    if (m?.flair) shareEnsureColor(m.flair);
    shareSyncOptions();
    const cap = document.getElementById("share-caption");
    if (!m) {
        cap.textContent = s.src === "tool" ? (s.toolError ? `Couldn't load the Ranking Tool order (${s.toolError}).` : "Loading the Ranking Tool order…") : "No ballot.";
        return;
    }
    const token = ++_shareRenderToken;
    const imgs = await shareImages(m);
    if (token !== _shareRenderToken || _share !== s) return;
    s.imgs = imgs;
    const [W, H, ratio] = SHARE_SIZES[s.size];
    const canvas = document.getElementById("share-canvas");
    canvas.width = W; canvas.height = H;
    shareDraw(canvas.getContext("2d"), m, imgs);
    cap.textContent = `${ratio} · ${W * SHARE_EXPORT_SCALE}×${H * SHARE_EXPORT_SCALE} · ${shareFileName(m)}`;
}

function shareExportCanvas(scale = SHARE_EXPORT_SCALE) {
    const s = _share, [W, H] = SHARE_SIZES[s.size];
    const c = document.createElement("canvas");
    c.width = W * scale; c.height = H * scale;
    const ctx = c.getContext("2d");
    ctx.scale(scale, scale);
    shareDraw(ctx, s.model, s.imgs);
    return c;
}
function shareSay(text) { const el = document.getElementById("share-status"); if (el) el.textContent = text; }

function shareLink() {
    const s = _share, p = new URLSearchParams();
    p.set("y", s.season);
    if (s.src === "tool") { 
        p.set("tool", s.tool.map(x => x.team).join(","));
        if (s.me) p.set("v", s.me);
        if (s.model?.past.length) p.set("more", s.model.past.join(","));
        // Tier starts and names: ti=0.5.13&tn1=…&tn2=… (only named tiers); tv = Side / Above / List, tl = label style.
        if (shareTiersOn(s)) {
            p.set("ti", s.toolTiers.map(t => t[0]).join("."));
            s.toolTiers.forEach(([, name], i) => { if (name) p.set(`tn${i + 1}`, name); });
            p.set("tv", s.tiers);
            if (s.tierLabels !== "plain") p.set("tl", s.tierLabels);
        }
    }
    else { p.set("w", shareTab(s.weekId).dataset.weeknum); p.set("v", s.voter); }
    p.set("l", s.layout); p.set("th", s.theme); p.set("sz", s.size);
    // "move" is always written: links from before Change Since › Nothing replaced the Movement checkbox lack it and open as Nothing.
    p.set("s", ["move", ...SHARE_SHOW.filter(([k]) => k !== "name" && s.show[k]).map(([k]) => k)].join("."));
    if (!s.show.name) p.set("tn", "0");
    if (!s.sub) p.set("sub", "0");
    if (s.subPos !== "auto") p.set("sp", s.subPos);
    if (!s.flair) p.set("fl", "0");
    if (s.headColor !== "default") p.set("hc", s.headColor);
    if (s.flairMode !== "auto") p.set("fm", s.flairMode);
    if (s.moveColor !== "color") p.set("mc", s.moveColor);
    if (s.flairTeam) p.set("ft", s.flairTeam);
    p.set("c", s.cmp);
    if (s.cmp === "other") { p.set("cw", shareTab(s.cmpWeekId).dataset.weeknum); p.set("cv", s.cmpVoter); }
    if (s.custom.trim()) p.set("n", s.custom.trim());
    if (s.title.trim()) p.set("t", s.title.trim());
    return `${location.origin}${location.pathname}#share&${p.toString()}`;
}

async function shareAction(act) {
    const s = _share;
    if (!s?.model || !s.imgs) return;
    const m = s.model;
    if (act === "png") {
        shareExportCanvas().toBlob(blob => {
            if (!blob) { shareSay("Couldn't make the image."); return; }
            const a = document.createElement("a");
            a.href = URL.createObjectURL(blob);
            a.download = shareFileName(m);
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 4000);
            shareSay(`Saved ${a.download}.`);
        }, "image/png");
    } else if (act === "copy" || act === "copySmall") {
        try {
            const c = shareExportCanvas(act === "copySmall" ? SHARE_SMALL_SCALE : SHARE_EXPORT_SCALE);
            const blob = new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error("no image")), "image/png"));
            await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
            shareSay(`Copied the image (${c.width}×${c.height}).`);
        } catch { shareSay("This browser can't copy images. Use Save PNG."); }
    } else {
        const text = act === "text" ? shareTextBallot(m) : shareLink();
        try { await navigator.clipboard.writeText(text); shareSay(act === "text" ? "Copied the ballot as text." : "Copied the link."); }
        catch { shareSay("Couldn't reach the clipboard."); }
    }
}

function shareLoadTool() {
    const s = _share;
    if (s.tool || s.toolLoading) return;
    s.toolLoading = true;
    pickerTop25(s.season).then(list => {
        if (_share !== s) return;
        s.tool = list.top; s.toolPast = list.past; s.toolTiers = list.tiers; s.toolLoading = false; s.toolError = null; shareRender();
    }, err => {
        if (_share !== s) return;
        s.toolLoading = false; s.toolError = err.message; shareRender();
    });
}

function closeShareImage() {
    document.getElementById("share-modal")?.classList.remove("open");
    if (_share?.src === "ballot") _shareLast = { weekId: _share.weekId, voter: _share.voter };
    _share = null;
    if (_shareFromHash) {
        _shareFromHash = false;
        history.replaceState(null, "", location.pathname + location.search);
    }
}

// opts: {weekId, voter} (a published ballot), {src: "tool"}, or {} (Shift+I: last voter, your name, or the first voter);
// extra fields override the saved look (links).
async function showShareImage(opts = {}) {
    const modal = document.getElementById("share-modal");
    if (!modal || ON_AP_PAGE || _apCurrentYear !== null) return;
    const active = document.querySelector(".week-tab.active");
    const weekId = opts.weekId || active?.dataset.week;
    const tab = shareTab(weekId);
    const season = Number(opts.season || tab?.dataset.year);
    if (!season || season < SHARE_FIRST_YEAR || isHiddenYear(season)) return;
    await loadYear(String(season));
    const tabs = shareSeasonTabs(season);
    let voter = opts.voter;
    if (!voter && opts.src !== "tool") {
        const ballots = shareWeekBallots(weekId);
        voter = [_shareLast?.voter, shareMe()].find(v => v && ballots[v])
            || Object.keys(ballots).filter(v => ballots[v].official).sort(shareByName)[0];
        if (!voter) return;
    }
    const look = shareLoadLook();
    const prevWeek = tabs[Math.max(0, tabs.findIndex(t => t.dataset.week === weekId) - 1)]?.dataset.week || weekId;
    _share = {
        ...look, season, src: opts.src === "tool" ? "tool" : "ballot", weekId, voter: voter || "",
        me: opts.me ?? shareMe(), flairTeam: opts.flairTeam || "", custom: opts.custom || "", title: opts.title || "",
        cmp: "prev", cmpWeekId: prevWeek, cmpVoter: voter || "", tool: opts.tool || null,
        toolPast: opts.toolPast || [], toolTiers: opts.toolTiers || [],
        toolAvailable: pickerAvailable(season), model: null, imgs: null,
        ...(opts.look || {}),
    };
    if (opts.tool) _share.toolAvailable = true;
    const box = document.getElementById("share-opts");
    box.innerHTML = shareOptionsHtml();
    document.getElementById("share-custom").value = _share.custom;
    document.getElementById("share-title-input").value = _share.title;
    document.getElementById("share-title").textContent = `${shareSeasonLabel(season)} Share ballot`;
    modal.classList.add("open");
    if (_share.src === "tool") shareLoadTool();
    shareRender();
    shareLoadFonts().then(() => { if (_share) shareRender(); });
}

// #share&y=2027&w=4&v=… (or &tool=team,team,…) from Copy link.
async function shareOpenFromHash() {
    if (!/^#share(&|$)/.test(location.hash)) return;
    const p = new URLSearchParams(location.hash.slice(7));
    const season = p.get("y");
    if (!season) return;
    await loadYear(season);
    // Team names have their own param (tn=0 hides them), so links from before the toggle keep them.
    const show = p.has("s") ? { ...Object.fromEntries(SHARE_SHOW.map(([k]) => [k, p.get("s").split(".").includes(k)])), name: p.get("tn") !== "0" } : undefined;
    const look = {};
    if (SHARE_LAYOUTS.some(([k]) => k === p.get("l"))) look.layout = p.get("l");
    const th = shareThemeKey(p.get("th"));
    if (SHARE_THEMES.some(([k]) => k === th)) look.theme = th;
    if (SHARE_TIER_LOOKS.some(([k]) => k === p.get("tv"))) look.tiers = p.get("tv");
    if (p.has("tv")) look.tierLabels = p.get("tl") === "color" ? "color" : "plain";
    if (SHARE_SIZES[p.get("sz")]) look.size = p.get("sz");
    if (show) look.show = show;
    if (p.get("sub") === "0") look.sub = false;
    if (SHARE_SUB_POS.some(([k]) => k === p.get("sp"))) look.subPos = p.get("sp");
    if (p.get("fl") === "0") look.flair = false;
    if (SHARE_HEAD_COLORS.some(([k]) => k === p.get("hc"))) look.headColor = p.get("hc");
    if (SHARE_FLAIR_MODES.some(([k]) => k === p.get("fm"))) look.flairMode = p.get("fm");
    if (SHARE_MOVE_COLORS.some(([k]) => k === p.get("mc"))) look.moveColor = p.get("mc");
    if (["prev", "other", "cons", "none"].includes(p.get("c"))) look.cmp = p.get("c");
    if (p.has("s") && !p.get("s").split(".").includes("move")) look.cmp = "none";   // Movement unchecked (old links)
    if (p.get("cw")) { look.cmpWeekId = `week-${season}-${p.get("cw")}`; look.cmpVoter = p.get("cv") || ""; }
    const ft = p.get("ft"), flairTeam = ft && shareFlairTeams().includes(ft) ? ft : "";
    const base = { season, custom: p.get("n") || "", title: p.get("t") || "", flairTeam, look };
    _shareFromHash = true;
    if (p.get("tool")) {
        const teams = p.get("tool").split(",").filter(Boolean).slice(0, 25);
        const recs = await shareLiveRecords(season, teams);
        await showShareImage({ ...base, src: "tool", me: p.get("v") || "", weekId: getSortedTabs().find(t => t.dataset.year === season)?.dataset.week,
            tool: teams.map(t => ({ team: t, rec: recs[t] || null })),
            toolPast: (p.get("more") || "").split(",").filter(t => CONFERENCE_DATA.espn?.[t]),
            toolTiers: pickerCleanTiers((p.get("ti") || "").split(".").filter(Boolean).map((v, i) => [Number(v), p.get(`tn${i + 1}`) || ""]), teams.length) });
    } else {
        await showShareImage({ ...base, weekId: `week-${season}-${p.get("w")}`, voter: p.get("v") || "" });
    }
    if (!_share) _shareFromHash = false;
}

(() => {
    const modal = document.getElementById("share-modal");
    if (!modal) return;
    modal.addEventListener("click", e => {
        if (e.target === modal) { closeShareImage(); return; }
        const s = _share;
        if (!s) return;
        const seg = e.target.closest(".share-seg button");
        if (seg) {
            const k = seg.parentElement.dataset.k;
            s[k] = seg.dataset.v;
            if (k === "src" && s.src === "tool") shareLoadTool();
            if (k === "src" && s.src === "ballot" && !shareWeekBallots(s.weekId)[s.voter]) {
                const ballots = shareWeekBallots(s.weekId);
                s.voter = ballots[s.me] ? s.me : Object.keys(ballots).filter(v => ballots[v].official).sort(shareByName)[0] || "";
            }
            if (["layout", "tiers", "theme", "size"].includes(k)) shareSaveLook();
            shareRender();
            return;
        }
        if (e.target.closest("#share-more-btn")) { s.more = !s.more; shareSyncOptions(); return; }
        const act = e.target.closest("[data-act]");
        if (act) shareAction(act.dataset.act);
    });
    modal.addEventListener("change", e => {
        const s = _share, t = e.target;
        if (!s) return;
        if (t.dataset.s) { s.show[t.dataset.s] = t.checked; shareSaveLook(); }
        else if (t.dataset.o) { s[t.dataset.o] = t.checked; shareSaveLook(); }
        else if (t.id === "share-voter") {
            if (s.src === "tool") { s.me = t.value; setShareMe(t.value); }
            else { s.voter = t.value; s.cmpVoter = s.cmpVoter || t.value; }
            s.flairTeam = "";   // a new voter brings their own flair
        }
        else if (t.id === "share-flair-team") {
            s.flairTeam = t.value;
        }
        else if (t.id === "share-head-color") { s.headColor = t.value; shareSaveLook(); }
        else if (t.id === "share-flair-mode") { s.flairMode = t.value; shareSaveLook(); }
        else if (t.id === "share-tier-labels") { s.tierLabels = t.value; shareSaveLook(); }
        else if (t.id === "share-move-color") { s.moveColor = t.value; shareSaveLook(); }
        else if (t.id === "share-sub-pos") { s.subPos = t.value; shareSaveLook(); }
        else if (t.id === "share-week") s.weekId = t.value;
        else if (t.id === "share-cmp") s.cmp = t.value;
        else if (t.id === "share-cmp-week") s.cmpWeekId = t.value;
        else if (t.id === "share-cmp-voter") s.cmpVoter = t.value;
        else return;
        shareRender();
    });
    modal.addEventListener("input", e => {
        if (!_share) return;
        if (e.target.id === "share-custom") _share.custom = e.target.value;
        else if (e.target.id === "share-title-input") _share.title = e.target.value;
        else return;
        shareRender();
    });
})();

// Delta feature

function buildLeaderboardData() {
    if (_leaderboardDataCache) return _leaderboardDataCache;
    // Build a map: { weekId -> { username -> { teams: [...], isOfficial: bool } } }
    // Reads both official (sections[0]) and provisional (sections[1]) independently.
    const data = {};
    document.querySelectorAll(".week-tab").forEach(tab => {
        const weekId = tab.dataset.week;
        const block = document.getElementById(weekId);
        if (!block) return;
        data[weekId] = {};
        const sections = block.querySelectorAll(".ballot-section");

        const readSection = (section, isOfficial) => {
            if (!section) return;
            section.querySelectorAll(".voter-row").forEach(row => {
                const username = getVoterName(row);
                if (!username || username === "Official Overall") return;
                if (data[weekId][username]) {
                    // Appears in both sections — data error, prefer official
                    console.warn("Voter " + username + " in both sections for " + weekId);
                    if (isOfficial) data[weekId][username].isOfficial = true;
                    return;
                }
                const teams = Array.from(row.querySelectorAll(".team-logo")).map(img => img.dataset.team);
                data[weekId][username] = { teams, isOfficial };
            });
        };

        readSection(sections[0], true);
        readSection(sections[1], false);

        // Index Official Overall by computing points from official section rows
        if (sections[0]) {
            const points = {};
            sections[0].querySelectorAll(".voter-row").forEach(row => {
                const logos = Array.from(row.querySelectorAll(".team-logo")).map(img => img.dataset.team);
                logos.slice(0, 25).forEach((team, i) => {
                    points[team] = (points[team] || 0) + (25 - i);
                });
            });
            const ranked = Object.entries(points)
                .sort((a, b) => b[1] - a[1])
                .slice(0, 25)
                .map(([team]) => team);
            if (ranked.length > 0) {
                data[weekId]["Official Overall"] = { teams: ranked, isOfficial: true };
            }
        }
    });
    _leaderboardDataCache = data;
    return data;
}

// officialOnly = true always reads official ballots (for aggregate calculations, which
// provisional ballots must never affect); otherwise follows the Official/Provisional toggle
// (for per-voter deltas, so provisional voters' rows can show their own changes).
function buildDeltaData(officialOnly = false) {
    if (officialOnly) {
        if (_officialDeltaDataCache === null) _officialDeltaDataCache = _readDeltaData(false);
        return _officialDeltaDataCache;
    }
    const isProvisional = document.getElementById("toggle-text")?.innerText === "Provisional Ballots";
    if (_deltaDataCache !== null && _deltaDataCacheIsProvisional === isProvisional) return _deltaDataCache;
    _deltaDataCache = _readDeltaData(isProvisional);
    _deltaDataCacheIsProvisional = isProvisional;
    return _deltaDataCache;
}

function _readDeltaData(isProvisional) {
    const data = {};
    document.querySelectorAll(".week-tab").forEach(tab => {
        const weekId = tab.dataset.week;
        const block = document.getElementById(weekId);
        if (!block) return;
        data[weekId] = {};
        const sections = block.querySelectorAll(".ballot-section");
        const section = isProvisional && sections[1] ? sections[1] : sections[0];
        if (!section) return;
        section.querySelectorAll(".voter-row").forEach(row => {
            const username = getVoterName(row);
            if (!username) return;
            const teams = Array.from(row.querySelectorAll(".team-logo")).map(img => img.dataset.team);
            data[weekId][username] = teams;
        });
        // Also index Official Overall from the aggregate section
        if (sections[2]) {
            const aggRow = sections[2].querySelector(".voter-row");
            if (aggRow) {
                const teams = Array.from(aggRow.querySelectorAll(".team-logo")).map(img => img.dataset.team);
                data[weekId]["Official Overall"] = teams;
            }
        }
    });
    return data;
}


function applyDeltaToRow(row, weekId, deltaData, allTabsSorted) {
    // buildDeltaData() indexes every block's aggregate row as "Official Overall"
    const username = row.classList.contains("overall-row") ? "Official Overall" : getVoterName(row);
    if (!username) return;
    // AP blocks on index.html (week-ap-*) live outside the userpoll tab list
    if (weekId.startsWith("week-ap-")) allTabsSorted = getSortedApTabs();
    const currIdx = allTabsSorted.findIndex(t => t.dataset.week === weekId);
    const currYear = allTabsSorted[currIdx]?.dataset.year;

    // Walk exactly deltaWeeksBack week-slots back to find the comparison point.
    // If the voter has no ballot at that exact slot, use the most recent ballot
    // found within those slots. If still none, keep searching further back for
    // their most recent available ballot (same year only).
    let prevTeams = null;
    const targetIdx = currIdx + deltaWeeksBack;
    for (let i = currIdx + 1; i <= targetIdx && i < allTabsSorted.length; i++) {
        if (allTabsSorted[i].dataset.year !== currYear) break;
        const wid = allTabsSorted[i].dataset.week;
        if (deltaData[wid]?.[username]) prevTeams = deltaData[wid][username];
    }
    // If no ballot found in the window, keep searching further back
    if (!prevTeams) {
        for (let i = targetIdx + 1; i < allTabsSorted.length; i++) {
            if (allTabsSorted[i].dataset.year !== currYear) break;
            const wid = allTabsSorted[i].dataset.week;
            if (deltaData[wid]?.[username]) { prevTeams = deltaData[wid][username]; break; }
        }
    }
    // No earlier ballot this season: no movement labels, but consensus/points still apply.

    // Overall row: its consensus label shows the team's points from this week's
    // official ballots (25 for #1 … 1 for #25) instead of a consensus diff.
    let overallPts = null;
    if (row.classList.contains("overall-row")) {
        overallPts = {};
        const officialSection = row.closest(".week-block")?.querySelectorAll(".ballot-section")[0];
        officialSection?.querySelectorAll(".voter-row:not(.row-weighted-ranking)").forEach(r => {
            Array.from(r.querySelectorAll(".team-logo")).slice(0, 25).forEach((img, i) => {
                const t = img.dataset.team;
                overallPts[t] = (overallPts[t] || 0) + (25 - i);
            });
        });
    }
    const isAggSection = row.closest(".ballot-section")?.id?.endsWith("-aggregate");
    const consensusTeams = deltaData[weekId]?.["Official Overall"] || [];
    // Outlier stats for this row's section: outlier diffs keep full green/red, others are lighter.
    const rowSection = row.closest(".ballot-section");
    const teamStats = !overallPts && !isAggSection && rowSection ? sectionTeamStats(rowSection) : null;

    const logos = row.querySelectorAll(".team-logo");
    logos.forEach((logo, idx) => {
        const team = logo.dataset.team;
        const wrapper = logo.closest("td");
        if (!wrapper) return;

        wrapper.querySelector(".delta-label")?.remove();
        wrapper.querySelector(".avg-label")?.remove();

        // Movement label (under the logo; shown in Movement mode and for rows opened in Off)
        if (prevTeams) {
            const prevIdx2 = prevTeams.indexOf(team);
            const label = document.createElement("span");
            label.className = "delta-label";
            // Unranked last period counts as coming from #26
            const effectivePrev = prevIdx2 === -1 ? 25 : prevIdx2; // 0-indexed, so 25 = rank 26
            setDeltaLabel(label, effectivePrev - idx);
            logo.after(label);
        }

        // Consensus label (vs Consensus mode): points on the Overall row, none in Data Ballots
        const avgLabel = document.createElement("span");
        avgLabel.className = "avg-label";
        if (overallPts) {
            avgLabel.textContent = String(overallPts[team] || 0);
            avgLabel.title = "Points";
        } else if (isAggSection) {
            return;
        } else {
            // Unranked by consensus counts as #26 (0-indexed 25), same as the outlier tags
            const foundIdx = consensusTeams.indexOf(team);
            const consensusIdx = foundIdx === -1 ? 25 : foundIdx;
            // + = this voter ranks the team higher than the consensus does
            const diff = consensusIdx - idx;
            avgLabel.textContent = diff > 0 ? "+" + diff : diff < 0 ? "−" + -diff : "";
            if (diff > 0) avgLabel.classList.add("cons-hi");
            else if (diff < 0) avgLabel.classList.add("cons-lo");
            if (diff !== 0 && Math.abs(diff) <= 3) avgLabel.classList.add("delta-small");  // vs Consensus grays 1–3 (Movement: 1–4)
            else if (teamStats && outlierKind(idx + 1, consensusIdx + 1, teamStats[team])) avgLabel.classList.add("cons-outlier");
            if (foundIdx === -1) avgLabel.title = "Unranked by consensus";
        }
        wrapper.appendChild(avgLabel);
    });
}

// Default is Team Stats ("records"); "userrank" opens Ranking Tool (Menu › Ranking Tool). The Stats tab
// (per-team season table) is kept but nothing opens it: call with "stats" to reach it.
function showSeasonStatsModal(mode = "records") {
    const activeTab = document.querySelector(".week-tab.active");
    if (!activeTab) return;
    const currentYear = _apCurrentYear !== null ? _apCurrentYear : activeTab.dataset.year;

    const isApMode = _apCurrentYear !== null;
    const allTabs = isApMode ? getSortedApTabs() : getSortedTabs();
    const yearTabs = allTabs.filter(t => t.dataset.year === currentYear).reverse();
    if (yearTabs.length === 0) return;

    if (mode === "records" || mode === "userrank") {
        _recordsView = mode === "userrank" ? "picker" : "all";
        showSeasonRecords(currentYear, isApMode, activeTab);
        return;
    }

    const s = seasonBallotStats(yearTabs);
    const { weekBallots, voterWeeksVoted, minWeeksVoted, totalWeeks } = s;
    const esc = str => String(str).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

    const modal = document.getElementById("season-stats-modal");
    const title = document.getElementById("season-stats-title");
    const table = document.getElementById("season-stats-table");

    title.innerHTML = seasonModalTitleHtml(currentYear, isApMode, mode);
    if (mode === "voters" && !isApMode && profileSeasonAvailable(currentYear)) {
        table.classList.remove("season-voters", "season-records", "season-mmp12", "season-report");
        showVotersPage(currentYear, weekBallots, voterWeeksVoted, totalWeeks);
        return;
    }
    table.classList.toggle("season-voters", mode === "voters");
    table.classList.remove("season-records", "season-mmp12", "season-vp", "season-report");
    document.getElementById("season-stats-box").style.minHeight = "";   // the Voters search height hold

    if (mode === "voters") {
        table.innerHTML = buildSeasonVotersTableHtml(weekBallots, voterWeeksVoted, minWeeksVoted, totalWeeks, esc);
        modal.classList.add("open");
        return;
    }

    table.innerHTML = buildSeasonTeamStatsHtml(s);
    modal.classList.add("open");
}

// One season's official ballots, read from the DOM (yearTabs = that season's tabs, oldest first):
// per-team totals for the team stats table plus the per-week ballots the Voters page uses.
function seasonBallotStats(yearTabs) {
    const totalWeeks = yearTabs.length;

    // Accumulate per-team stats from official ballot sections only
    const teamTotalPts = {};
    const teamRankSum = {};
    const teamVoterWeeks = {};  // voter-ballot appearances where team was ranked
    let totalVoterWeekSlots = 0; // total (voter × week) slots across all weeks
    const teamWeeksRanked = {}; // distinct weeks the team appeared in any ballot
    const teamBestRank = {};
    const teamBestConsensusRank = {};  // best (lowest #) consensus rank across weeks
    const teamWorstConsensusRank = {}; // worst (highest #) consensus rank across weeks
    const weekBallots = []; // per week: [{voter, ranks: {team: rank}}] for supporter/hater calc

    yearTabs.forEach(tab => {
        const weekId = tab.dataset.week;
        const block = document.getElementById(weekId);
        if (!block) return;
        const sections = block.querySelectorAll(".ballot-section");
        const officialSection = sections[0];
        if (!officialSection) return;

        const seenThisWeek = new Set();
        let weekVoterCount = 0;
        const ballotsThisWeek = [];
        officialSection.querySelectorAll(".voter-row").forEach(row => {
            const voterName = getVoterName(row);
            const teams = Array.from(row.querySelectorAll(".team-logo")).map(img => img.dataset.team);
            if (voterName && voterName !== "Official Overall" && voterName !== "AP Overall" && voterName !== "Recency"
                && !row.classList.contains("row-weighted-ranking")) {
                const ranks = {};
                teams.slice(0, 25).forEach((team, i) => { if (team) ranks[team] = i + 1; });
                const flair = row.querySelector(".voter-cell img.logo:not(.team-logo)")?.dataset.team || null;
                ballotsThisWeek.push({ voter: voterName, ranks, flair, teams });
            }
            if (voterName === "Official Overall") {
                // Track best/worst consensus rank from the weekly aggregate (userpoll mode)
                teams.slice(0, 25).forEach((team, i) => {
                    const rank = i + 1;
                    if (!teamBestConsensusRank[team] || rank < teamBestConsensusRank[team]) teamBestConsensusRank[team] = rank;
                    if (!teamWorstConsensusRank[team] || rank > teamWorstConsensusRank[team]) teamWorstConsensusRank[team] = rank;
                });
                return;
            }
            weekVoterCount++;
            teams.slice(0, 25).forEach((team, i) => {
                const rank = i + 1;
                teamTotalPts[team] = (teamTotalPts[team] || 0) + (25 - i);
                teamRankSum[team] = (teamRankSum[team] || 0) + rank;
                teamVoterWeeks[team] = (teamVoterWeeks[team] || 0) + 1;
                seenThisWeek.add(team);
                if (!teamBestRank[team] || rank < teamBestRank[team]) teamBestRank[team] = rank;
            });
        });
        totalVoterWeekSlots += weekVoterCount;
        weekBallots.push({ tab, ballots: ballotsThisWeek, teams: seenThisWeek, consensusOrder: renderedConsensusOrder(sections) });
        seenThisWeek.forEach(team => {
            teamWeeksRanked[team] = (teamWeeksRanked[team] || 0) + 1;
        });
        // Track consensus ranks from the aggregate section (sections[2])
        if (sections[2]) {
            const aggRow = sections[2].querySelector(".voter-row");
            if (aggRow) {
                Array.from(aggRow.querySelectorAll(".team-logo")).map(img => img.dataset.team)
                    .slice(0, 25).forEach((team, i) => {
                        const rank = i + 1;
                        if (!teamBestConsensusRank[team] || rank < teamBestConsensusRank[team]) teamBestConsensusRank[team] = rank;
                        if (!teamWorstConsensusRank[team] || rank > teamWorstConsensusRank[team]) teamWorstConsensusRank[team] = rank;
                    });
            }
        }
    });

    // Sort by total season points descending
    const allTeams = Object.keys(teamTotalPts).sort((a, b) => teamTotalPts[b] - teamTotalPts[a]);

    // #1 supporter / hater: voter whose rank of a team deviates most from that week's
    // consensus average (unranked = 26), averaged over the weeks the voter voted and the team
    // appeared on any ballot. Voters must have voted in at least 16 weeks
    // (capped at the weeks played so far, so in-progress seasons still qualify someone).
    const voterWeeksVoted = {};
    const devSum = {};   // devSum[team][voter] = Σ (consensusAvg − voterRank); positive = supporter
    const devCount = {};
    weekBallots.forEach(({ ballots, teams }) => {
        const n = ballots.length;
        if (n === 0) return;
        ballots.forEach(b => { voterWeeksVoted[b.voter] = (voterWeeksVoted[b.voter] || 0) + 1; });
        teams.forEach(team => {
            let sum = 0;
            ballots.forEach(b => { sum += b.ranks[team] || 26; });
            const avg = sum / n;
            const ds = devSum[team] || (devSum[team] = {});
            const dc = devCount[team] || (devCount[team] = {});
            ballots.forEach(b => {
                ds[b.voter] = (ds[b.voter] || 0) + (avg - (b.ranks[team] || 26));
                dc[b.voter] = (dc[b.voter] || 0) + 1;
            });
        });
    });
    const MIN_FAN_WEEKS = 16;
    const minWeeksVoted = Math.max(1, Math.min(MIN_FAN_WEEKS, weekBallots.filter(w => w.ballots.length).length));
    const teamSupporter = {};
    const teamHater = {};
    const TIE_EPS = 1e-9;
    const byName = (a, b) => a.localeCompare(b, undefined, { sensitivity: "base" });
    allTeams.forEach(team => {
        const ds = devSum[team] || {};
        // Collect every voter tied for the extreme (float epsilon), alphabetized.
        // Prefer voters meeting the participation minimum; if none of them deviate in the
        // needed direction (e.g. only low-participation voters ever ranked the team),
        // fall back to all voters and flag the result as low-sample.
        const pick = (qualifiedOnly) => {
            let best = null, worst = null;
            Object.keys(ds).forEach(voter => {
                if (qualifiedOnly && voterWeeksVoted[voter] < minWeeksVoted) return;
                const d = ds[voter] / devCount[team][voter];
                if (!best || d > best.d + TIE_EPS) best = { d, voters: [voter] };
                else if (Math.abs(d - best.d) <= TIE_EPS) best.voters.push(voter);
                if (!worst || d < worst.d - TIE_EPS) worst = { d, voters: [voter] };
                else if (Math.abs(d - worst.d) <= TIE_EPS) worst.voters.push(voter);
            });
            return { best, worst };
        };
        const finish = (f, lowSample) => {
            f.voters.sort(byName);
            f.lowSample = lowSample;
            return f;
        };
        const q = pick(true);
        let all = null;
        if (q.best && q.best.d > 0) teamSupporter[team] = finish(q.best, false);
        else if ((all = all || pick(false)).best && all.best.d > 0) teamSupporter[team] = finish(all.best, true);
        if (q.worst && q.worst.d < 0) teamHater[team] = finish(q.worst, false);
        else if ((all = all || pick(false)).worst && all.worst.d < 0) teamHater[team] = finish(all.worst, true);
    });
    return { allTeams, teamTotalPts, teamRankSum, teamVoterWeeks, totalVoterWeekSlots, teamWeeksRanked, teamBestConsensusRank, teamSupporter, teamHater, weekBallots, voterWeeksVoted, minWeeksVoted, totalWeeks, devSum, devCount };
}

// #1 Supporter / #1 Hater cell: name (or "Too Many" past SEASON_FAN_TIE_MAX tied voters, the
// others in the tooltip) and the average gap from consensus; low-sample picks in italics.
const SEASON_FAN_TIE_MAX = 5;
function seasonFanHtml(f) {
    if (!f) return "—";
    const dev = `<span class="fan-dev">${f.d > 0 ? "+" : "−"}${Math.abs(f.d).toFixed(1)}</span>`;
    const n = f.voters.length;
    const tips = [];
    if (n > SEASON_FAN_TIE_MAX) tips.push(`${n} voters tied`);
    else if (n > 1) tips.push(`Tied:&#10;${f.voters.slice(1).map(_wsEsc).join("&#10;")}`);
    const label = n > SEASON_FAN_TIE_MAX ? "Too Many" : _wsEsc(f.voters[0]);
    const cls = "fan-name" + (tips.length ? " fan-tie" : "") + (f.lowSample ? " fan-low-sample" : "");
    const title = tips.length ? ` title="${tips.join("&#10;&#10;")}"` : "";
    return `<span class="${cls}"${title}>${label}</span> ${dev}`;
}

// Per-team season table of the hidden Year window Stats tab (the Year page uses buildYearTeamTableHtml()).
// expandable: rows carry data-team and open a season detail row on click (toggleYearTeamDetail()).
function buildSeasonTeamStatsHtml(s, { expandable = false } = {}) {
    const { allTeams, teamTotalPts, teamRankSum, teamVoterWeeks, totalVoterWeekSlots, teamWeeksRanked,
        teamBestConsensusRank, teamSupporter, teamHater, totalWeeks } = s;
    const esc = _wsEsc;
    const fmtFan = seasonFanHtml;

    let html = `<colgroup>
        <col style="width:24px">
        <col style="width:26px">
        <col>
        <col style="width:52px">
        <col style="width:44px">
        <col style="width:60px">
        <col style="width:36px">
        <col>
        <col>
    </colgroup><thead><tr>
        <th>#</th><th></th>
        <th class="team-col">Team</th>
        <th>Weeks</th>
        <th>Pts</th>
        <th>Avg Rank</th>
        <th>Best</th>
        <th class="fan-col">#1 Supporter</th>
        <th class="fan-col">#1 Hater</th>
    </tr></thead><tbody>`;

    allTeams.forEach((team, i) => {
        const unrankedSlots = totalVoterWeekSlots - (teamVoterWeeks[team] || 0);
        const avgRank = ((teamRankSum[team] + unrankedSlots * 26) / totalVoterWeekSlots).toFixed(2);
        html += `<tr${expandable ? ` class="ys-row" data-team="${esc(team)}"` : ""}>
            <td>${i + 1}</td>
            <td><img class="logo-sm" src="${logoSrc(team)}"></td>
            <td class="team-col">${formatTeamName(team)}</td>
            <td>${teamWeeksRanked[team]}/${totalWeeks}</td>
            <td>${teamTotalPts[team]}</td>
            <td>${avgRank}</td>
            <td>${teamBestConsensusRank[team] || "—"}</td>
            <td class="fan-col">${fmtFan(teamSupporter[team])}</td>
            <td class="fan-col">${i < 50 ? fmtFan(teamHater[team]) : "—"}</td>
        </tr>`;
    });

    html += `</tbody>`;
    return html;
}

// ── Year page table (Menu › Year: buildYearTeamTableHtml() in #year-team-stats) ──
// Layout chosen 2026-12-03 from the "A2" mockup, without its season summary: a group header row
// (Season / Path / Voters) over #, logo, Team (+ muted W-L), Share (season points ÷ (official
// ballots × 25), a bar and %), Avg rank (unranked = 26), Path (one cell per poll shaded by the
// team's points-rank tier: #1, 2–5, 6–10, 11–15, 16–25, blank = unranked), Peak (best points
// rank, ×N polls there), Highest Confidence, Lowest Confidence (headers renamed from #1 Supporter /
// #1 Hater 2026-12-03). Sorted by season points, which is the same order
// as Share. A thin rule after every 5th team; the first YEAR_TABLE_SHOWN rows show, the rest behind
// "Show N more teams" (_yearMoreOpen, kept across re-renders). Records come from one
// fetchSeasonRecords() call (2025+). For 2025+ seasons rows open a detail row
// (toggleYearTeamDetail()); open teams persist across re-renders in _yearExpanded.
const YEAR_TABLE_SHOWN = 25;
let _yearMoreOpen = false;
const _yearExpanded = new Set();

// Polls with official ballots, each with its points per team (_pts) and points rank (_rankOf,
// every team with a point, not capped at 25). Cached on the weekBallots entries.
function yearPolls(s) {
    return s.weekBallots.filter(w => w.tab && w.ballots.length).map(w => {
        if (!w._rankOf) {
            w._pts = {};
            w.ballots.forEach(b => Object.entries(b.ranks).forEach(([t, r]) => { w._pts[t] = (w._pts[t] || 0) + 26 - r; }));
            w._rankOf = {};
            Object.entries(w._pts).sort((a, b) => b[1] - a[1]).forEach(([t], i) => { w._rankOf[t] = i + 1; });
        }
        return w;
    });
}

// "Pre-Season", "Final", "Week 7"; short = "Pre", "Final", "7"
function yearPollLabel(tab, short = false) {
    if (isPreseasonTab(tab)) return short ? "Pre" : "Pre-Season";
    const label = weekTextLabel(tab);
    if (label) return label;
    return short ? String(displayWeekNum(tab)) : `Week ${displayWeekNum(tab)}`;
}

const _yearTier = r => (r > 25 ? "n" : r === 1 ? 1 : r <= 5 ? 2 : r <= 10 ? 3 : r <= 15 ? 4 : 5);

function buildYearTeamTableHtml(s, { expandable = false } = {}) {
    const { allTeams, teamTotalPts, teamRankSum, teamVoterWeeks, totalVoterWeekSlots, teamSupporter, teamHater } = s;
    const polls = yearPolls(s);
    const labels = polls.map(w => yearPollLabel(w.tab));
    const maxPts = 25 * totalVoterWeekSlots;
    const COLS = 9;
    let html = `<thead><tr><th>#</th><th></th><th class="team-col">Team</th><th class="ys-share">Share</th><th class="ys-avg">Avg rank</th>
        <th class="ys-path-h">${polls.length ? `<span>${_wsEsc(yearPollLabel(polls[0].tab, true))}</span><span>${_wsEsc(yearPollLabel(polls[polls.length - 1].tab, true))}</span>` : ""}</th>
        <th class="ys-peak">Peak</th><th class="fan-col">Highest Confidence</th><th class="fan-col">Lowest Confidence</th></tr></thead><tbody>`;
    allTeams.forEach((team, i) => {
        const esc = _wsEsc(team);
        const share = maxPts ? teamTotalPts[team] / maxPts : 0;
        const unrankedSlots = totalVoterWeekSlots - (teamVoterWeeks[team] || 0);
        const avgRank = (teamRankSum[team] + unrankedSlots * 26) / totalVoterWeekSlots;
        const ranks = polls.map(w => w._rankOf[team] || 99);
        const path = ranks.map((r, k) => `<span class="ys-t ys-t${_yearTier(r)}" title="${_wsEsc(labels[k])} · ${r > 25 ? "NR" : "#" + r}"></span>`).join("");
        const peak = Math.min(...ranks);
        const atPeak = ranks.filter(r => r === peak).length;
        const peakHtml = peak <= 25 ? `#${peak}${atPeak > 1 ? `<span class="ys-x-n">×${atPeak}</span>` : ""}` : "—";
        const id = espnIdFor(team);
        const cls = [expandable ? "ys-row" : "", (i + 1) % 5 === 0 ? "ys-five" : "", i >= YEAR_TABLE_SHOWN ? "ys-more" : ""].filter(Boolean).join(" ");
        html += `<tr${cls ? ` class="${cls}"` : ""} data-team="${esc}">
            <td class="ys-rank">${i + 1}</td>
            <td class="ys-logo-cell"><img class="logo-sm records-logo" data-team="${esc}" alt=""></td>
            <td class="team-col">${_wsEsc(formatTeamName(team))}<span class="ys-rec"${id ? ` data-espn="${id}"` : ""}></span></td>
            <td class="ys-share"><span class="ws-share-bar"><span style="width:${(100 * share).toFixed(1)}%"></span></span><span>${(100 * share).toFixed(1)}%</span></td>
            <td class="ys-avg">${avgRank.toFixed(2)}</td>
            <td class="ys-path"><span class="ys-strip">${path}</span></td>
            <td class="ys-peak">${peakHtml}</td>
            <td class="fan-col">${seasonFanHtml(teamSupporter[team])}</td>
            <td class="fan-col">${i < 50 ? seasonFanHtml(teamHater[team]) : "—"}</td>
        </tr>`;
    });
    const hidden = allTeams.length - YEAR_TABLE_SHOWN;
    if (hidden > 0) html += `<tr class="ys-more-row"><td colspan="${COLS}"><button type="button" class="ws-rv-toggle ys-more-toggle" data-n="${hidden}">Show ${hidden} more teams</button></td></tr>`;
    return html + `</tbody>`;
}

function setYearMoreOpen(table, open) {
    _yearMoreOpen = open;
    table.classList.toggle("ys-more-open", open);
    const btn = table.querySelector(".ys-more-toggle");
    if (btn) btn.textContent = open ? "Show fewer teams" : `Show ${btn.dataset.n} more teams`;
}

// Muted W-L after each team name (and the detail row's record): ESPN's standings for the
// season (live for the current one). root = the table or a detail row.
function fillYearRecords(table, season) {
    if (!(season >= FIRST_SHOWN_YEAR) || !table.querySelector(".ys-rec[data-espn], .ys-x-kpi-rec[data-espn]")) return;
    fetchSeasonRecords(season).then(({ byId }) => {
        if (!table.isConnected) return;
        table.querySelectorAll(".ys-rec[data-espn]").forEach(el => {
            const r = byId[el.dataset.espn];
            if (r) el.textContent = `${r.wins}-${r.losses}`;
        });
        table.querySelectorAll(".ys-x-kpi-rec[data-espn]").forEach(el => {
            const r = byId[el.dataset.espn];
            if (r) el.textContent = `${r.wins}–${r.losses}`;
        });
    }).catch(() => {});
}

// ── Year page team detail (click a row of #year-team-stats, 2025+) ──
// Layout chosen 2026-12-03 from mockup "B2": key numbers, then one column per poll (the
// points rank as a dot, hollow when unranked; the middle 50% of the team's ballots as a dark
// pill and the middle 80% as a light one, the same width: color alone tells them apart;
// unranked = 26, drawn on the NR line), and under it lanes for the move since the previous poll
// (unranked = #26; 1–4 grayed), share of max points, and W/L squares for the games in that
// poll's window (fillYearSeasonGames(): one fetchTeamSchedule() + pollResultsWindow(); none for
// pre-season and AP; game line in the tooltip). Hovering a column fills the readout with that
// poll (rank, move, ballots, spread, share, record in the window, the voters who ranked the team
// highest), without highlighting the column; a click pins it (outlined), and while pinned the
// readout stays on it whatever else is hovered. Then the team's top 3
// supporters and haters (avg gap from the weekly consensus, voters meeting the season's
// participation minimum).
const YEAR_PLOT_TOP = 7, YEAR_PLOT_STEP = 6.25, YEAR_PLOT_NR = 186, YEAR_PLOT_H = 196;
const _yearY = r => (r > 25 ? YEAR_PLOT_NR : YEAR_PLOT_TOP + (r - 1) * YEAR_PLOT_STEP);
const _yearOrd = n => n + (n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th");

function yearTeamSeason(s, team) {
    return yearPolls(s).map(w => {
        const ranks = w.ballots.map(b => b.ranks[team] || 26).sort((a, b) => a - b);
        const n = ranks.length;
        const on = ranks.filter(r => r <= 25).length;
        const pts = w._pts[team] || 0;
        const rank = w._rankOf[team] || null;
        return {
            tab: w.tab, n, on, pts, rawRank: rank, rank: Math.min(26, rank || 26),
            share: pts / (25 * n), firsts: w.ballots.filter(b => b.ranks[team] === 1).length,
            p10: _wsPercentile(ranks, 0.1), p25: _wsPercentile(ranks, 0.25),
            p75: _wsPercentile(ranks, 0.75), p90: _wsPercentile(ranks, 0.9),
            top: w.ballots.filter(b => b.ranks[team]).map(b => ({ voter: b.voter, r: b.ranks[team] }))
                .sort((a, b) => a.r - b.r || a.voter.localeCompare(b.voter, undefined, { sensitivity: "base" })),
        };
    });
}

// Top / bottom 3 voters by average gap from consensus (voters meeting the participation minimum)
function yearTeamFans(s, team) {
    const ds = s.devSum?.[team] || {}, dc = s.devCount?.[team] || {};
    const list = Object.keys(ds).filter(v => s.voterWeeksVoted[v] >= s.minWeeksVoted)
        .map(v => ({ voter: v, d: ds[v] / dc[v] }))
        .sort((a, b) => b.d - a.d || a.voter.localeCompare(b.voter, undefined, { sensitivity: "base" }));
    return { sup: list.filter(x => x.d > 0).slice(0, 3), hat: list.filter(x => x.d < 0).reverse().slice(0, 3) };
}

function yearDetailHtml(s, team, polls) {
    const N = polls.length;
    const ranks = polls.map(p => p.rank);
    const ranked = ranks.filter(r => r <= 25).length;
    const peak = Math.min(...ranks), low = Math.max(...ranks);
    const peakAt = ranks.indexOf(peak), lowAt = ranks.lastIndexOf(low);
    const { teamTotalPts, teamRankSum, teamVoterWeeks, totalVoterWeekSlots } = s;
    const share = teamTotalPts[team] / (25 * totalVoterWeekSlots);
    const avgRank = (teamRankSum[team] + (totalVoterWeekSlots - (teamVoterWeeks[team] || 0)) * 26) / totalVoterWeekSlots;
    const firsts = polls.reduce((a, p) => a + p.firsts, 0);
    const id = espnIdFor(team);
    const kpi = (v, l, cls = "", attr = "") => `<div class="ws-x-kpi"><span class="ws-x-kpi-v${cls}"${attr}>${v}</span><span class="ws-x-kpi-l">${l}</span></div>`;
    const kpis = kpi(`${ranked}/${N}`, "polls ranked")
        + kpi(_wsRankText(peak), `peak · ${_wsEsc(yearPollLabel(polls[peakAt].tab))}`)
        + (low !== peak ? kpi(_wsRankText(low), `low · ${_wsEsc(yearPollLabel(polls[lowAt].tab))}`) : "")
        + kpi(avgRank.toFixed(2), "avg rank")
        + kpi(`${(100 * share).toFixed(1)}%`, "share of max points")
        + (id && parseInt(polls[0].tab.dataset.year) >= FIRST_SHOWN_YEAR ? kpi("—", "record", " ys-x-kpi-rec", ` data-espn="${id}"`) : "")
        + (firsts ? kpi(firsts.toLocaleString(), `#1 vote${firsts === 1 ? "" : "s"}`) : "");

    const grid = [1, 5, 10, 15, 20, 25].map(r => `<div class="ys-x-gl" style="top:${_yearY(r)}px"></div>`).join("")
        + `<div class="ys-x-gl ys-x-gl-nr" style="top:${YEAR_PLOT_NR}px"></div>`;
    const yLabels = [1, 5, 10, 15, 20, 25].map(r => `<span style="top:${_yearY(r)}px">${r}</span>`).join("")
        + `<span style="top:${YEAR_PLOT_NR}px">NR</span>`;
    const pill = (a, b, cls) => {
        const y1 = _yearY(a), y2 = _yearY(b);
        return `<span class="${cls}" style="top:${(y1 - 5).toFixed(1)}px;height:${(y2 - y1 + 10).toFixed(1)}px"></span>`;
    };
    const cols = polls.map((p, i) => {
        const d = i ? polls[i - 1].rank - p.rank : 0;
        const mv = d ? `<span class="${d > 0 ? "ys-up" : "ys-down"}${Math.abs(d) <= 4 ? " ys-mv-small" : ""}">${d > 0 ? "▲" : "▼"}${Math.abs(d)}</span>` : "";
        const bands = p.p10 > 25 ? "" : pill(Math.round(p.p10), Math.min(26, Math.round(p.p90)), "ys-x-b80")
            + (p.p25 > 25 ? "" : pill(Math.round(p.p25), Math.min(26, Math.round(p.p75)), "ys-x-b50"));
        return `<div class="ys-x-col" data-i="${i}">
            <div class="ys-x-plot">${bands}<span class="ys-x-dot${p.rank > 25 ? " ys-x-dot-nr" : ""}" style="top:${_yearY(p.rank)}px"></span></div>
            <div class="ys-x-wk">${_wsEsc(yearPollLabel(p.tab, true))}</div>
            <div class="ys-x-mv">${mv}</div>
            <div class="ys-x-sh"><span style="width:${Math.min(100, 100 * p.share).toFixed(0)}%"></span></div>
            <div class="ys-x-games ys-games"></div>
        </div>`;
    }).join("");

    const fans = yearTeamFans(s, team);
    const chip = f => `<span class="ws-x-voter">${_wsEsc(f.voter)} <span class="ws-x-mv ${f.d > 0 ? "ws-up" : "ws-down"}">${f.d > 0 ? "+" : "−"}${Math.abs(f.d).toFixed(1)}</span></span>`;
    const fansHtml = (fans.sup.length || fans.hat.length) ? `<div class="ys-x-fans">
        ${fans.sup.length ? `<div class="ys-x-fanrow"><span class="ys-x-fanlab">Supporters</span>${fans.sup.map(chip).join("")}</div>` : ""}
        ${fans.hat.length ? `<div class="ys-x-fanrow"><span class="ys-x-fanlab">Haters</span>${fans.hat.map(chip).join("")}</div>` : ""}
    </div>` : "";

    return `<div class="ws-detail ys-x">
        <div class="ws-x-top"><div class="ws-x-kpis">${kpis}</div></div>
        <div class="ys-x-key"><span><i class="ys-x-key-dot"></i>points rank</span><span><i class="ys-x-key-50"></i>middle 50% of ballots</span><span><i class="ys-x-key-80"></i>middle 80%</span></div>
        <div class="ys-x-chart">
            <div class="ys-x-gutter"><div class="ys-x-ylabels">${yLabels}</div><div class="ys-x-lane-lab ys-x-wk"></div><div class="ys-x-lane-lab ys-x-mv">Δ</div><div class="ys-x-lane-lab ys-x-sh-lab">Share</div><div class="ys-x-lane-lab ys-x-games-lab">W/L</div></div>
            <div class="ys-x-cols"><div class="ys-x-grid">${grid}</div>${cols}</div>
        </div>
        <div class="ws-x-readout"></div>
        ${fansHtml}
    </div>`;
}

function yearReadoutHtml(team, polls, i, games) {
    if (i == null) return "";
    const p = polls[i], prev = i ? polls[i - 1] : null;
    const head = p.rank <= 25 ? `#${p.rank}` : p.rawRank ? `NR · ${_yearOrd(p.rawRank)} in points` : "NR";
    const bits = [];
    if (prev && prev.rank !== p.rank) {
        bits.push(p.rank > 25 && prev.rank <= 25 ? `out from #${prev.rank}`
            : prev.rank > 25 ? "new to the top 25"
            : `${prev.rank > p.rank ? "▲" : "▼"}${Math.abs(prev.rank - p.rank)} from #${prev.rank}`);
    }
    bits.push(`on ${p.on} of ${p.n} ballots`);
    if (p.p10 <= 25) bits.push(`middle 80% ${_wsRangeText(p.p10, p.p90)}`);
    else if (p.on) bits.push(`ranked #${p.top[0].r}–#${p.top[p.top.length - 1].r} where ranked`);
    bits.push(`${(100 * p.share).toFixed(1)}% of max points`);
    if (games?.length) bits.push(`${games.filter(g => g.result === "W").length}–${games.filter(g => g.result === "L").length} since last poll`);
    const chips = p.top.slice(0, 5).map(x => `<span class="ws-x-voter">${_wsEsc(x.voter)} <span class="ws-x-mv">#${x.r}</span></span>`).join("");
    return `<div class="ws-x-head"><span class="ws-x-head-r">${_wsEsc(yearPollLabel(p.tab))} · ${head}</span><span class="ws-x-head-sub">${bits.join(" · ")}</span></div>`
        + (p.on ? `<div class="ws-x-voters"><span class="ys-x-fanlab">Highest</span>${chips}${p.n - p.on ? `<span class="ys-x-left">left off ${p.n - p.on}</span>` : ""}</div>` : "");
}

function fillYearSeasonGames(row, team, polls) {
    const season = parseInt(polls[0]?.tab.dataset.year);
    if (!(season >= FIRST_SHOWN_YEAR)) return;
    const windows = polls.map(p => (p.tab.dataset.week.startsWith("week-ap-") ? null : pollResultsWindow(p.tab.dataset.week)));
    const id = espnIdFor(team);
    if (!id || !windows.some(Boolean)) return;
    fetchTeamSchedule(id, season).then(sched => {
        if (!row.isConnected) return;
        const slots = row.querySelectorAll(".ys-x-games");
        row._games = windows.map((w, i) => {
            if (!w) return null;
            const games = sched.games.filter(g => {
                const t = Date.parse(g.date);
                return g.result && t > w.start && t <= w.end;
            });
            if (slots[i]) slots[i].innerHTML = games.map(g => {
                const name = g.opp.key ? conferenceDisplayName(g.opp.key) : g.opp.name || "?";
                const site = g.site === "H" ? "vs" : g.site === "A" ? "@" : "N";
                const rank = g.oppRank ? `#${g.oppRank} ` : g.oppSeed ? `(${g.oppSeed}) ` : "";
                const day = new Date(g.date).toLocaleDateString([], { month: "short", day: "numeric" });
                return `<span class="ys-g ${g.result === "W" ? "ys-w" : "ys-l"}" title="${_wsEsc(`${g.result} ${g.us}-${g.them} ${site} ${rank}${name} · ${day}`)}">${g.result}</span>`;
            }).join("");
            return games;
        });
        row._refreshReadout?.();
    }).catch(() => {});
}

function toggleYearTeamDetail(tr, forceOpen = false) {
    const team = tr.dataset.team;
    const next = tr.nextElementSibling;
    if (next?.classList.contains("ys-detail-row")) {
        if (forceOpen) return;
        next.remove();
        tr.classList.remove("expanded");
        _yearExpanded.delete(team);
        return;
    }
    const table = tr.closest("#year-team-stats");
    const s = table?._yearStats;
    if (!s) return;
    const polls = yearTeamSeason(s, team);
    if (!polls.length) return;
    const row = document.createElement("tr");
    row.className = "ys-detail-row";
    row.innerHTML = `<td colspan="${tr.children.length}">${yearDetailHtml(s, team, polls)}</td>`;
    tr.after(row);
    tr.classList.add("expanded");
    _yearExpanded.add(team);
    if (tr.classList.contains("ys-more")) setYearMoreOpen(table, true);

    const colsEl = row.querySelector(".ys-x-cols");
    const readout = row.querySelector(".ws-x-readout");
    let pinned = null, shown = null;
    const show = i => {
        shown = i;
        colsEl.querySelectorAll(".ys-x-col").forEach(el => el.classList.toggle("ys-x-pinned", +el.dataset.i === pinned));
        readout.innerHTML = yearReadoutHtml(team, polls, i, i == null ? null : row._games?.[i]);
    };
    row._refreshReadout = () => show(shown);
    colsEl.addEventListener("mouseover", e => {
        const col = e.target.closest(".ys-x-col");
        if (col && pinned == null) show(+col.dataset.i);
    });
    colsEl.addEventListener("mouseleave", () => show(pinned));
    colsEl.addEventListener("click", e => {
        const col = e.target.closest(".ys-x-col");
        if (!col) return;
        const i = +col.dataset.i;
        pinned = pinned === i ? null : i;
        show(pinned ?? i);
    });
    show(null);
    fillYearSeasonGames(row, team, polls);
    fillYearRecords(row, parseInt(polls[0].tab.dataset.year));
}

document.getElementById("year-team-stats")?.addEventListener("click", e => {
    const table = e.currentTarget;
    if (e.target.closest(".ys-more-toggle")) { setYearMoreOpen(table, !_yearMoreOpen); return; }
    if (e.target.closest(".ys-detail-row")) return;
    const tr = e.target.closest("tr.ys-row");
    if (tr) toggleYearTeamDetail(tr);
});

// Year window title: "YEAR Season — Records", tab styled like the Week window's Stats / Conference.
// Voters is its own page in the same window (Menu › Stats › Voters, Shift+V): plain
// "YEAR Voters" title, no tabs, so it never links to or from Records.
function seasonModalTitleHtml(currentYear, isApMode, mode) {
    if (mode === "voters") return `${currentYear}${isApMode ? " AP" : ""} ${_votersPage.page === "maps" && !isApMode && profileSeasonAvailable(currentYear) ? "Voter Maps" : "Voters"}`;
    const modeTabs = [
        { key: "stats", label: "Stats", hidden: true },  // unused; kept for showSeasonStatsModal("stats")
        { key: "records", label: "Records" },
    ].filter(m => !m.hidden).map(m =>
        `<span class="modal-mode-tab${mode === m.key ? " active" : ""}"
               onclick="showSeasonStatsModal('${m.key}')">${m.label}</span>`
    ).join("");
    return `${currentYear}${isApMode ? " AP" : ""} Season — ${modeTabs}`;
}

// ── ESPN data layer ─────────────────────────────────────────────────────────
// Live team data from ESPN's public, undocumented site APIs (no key; CORS open, so the
// browser calls them directly). Anything that needs W-L records or game results should
// go through these helpers rather than fetching ESPN itself: they share one cache, map
// ESPN IDs to our team names, and keep the last good data if a refresh fails.
//
//   espnIdFor(team)              our team name (data-src / conferences.py key, aliases ok) → ESPN id | null
//   espnTeamKey(id)              ESPN id → our canonical team name | null
//   espnLogoUrl(id)              ESPN CDN logo (fallback when we have no logo file)
//   fetchSeasonRecords(season)   → {byId: {id: {id, name, conf, wins, losses, pct, confRecord,
//                                   home, road, streak}}, confs: [{name, ids}], at, stale?}
//                                   One request for every D1 team (~6 MB raw, ~170 KB gzipped).
//                                   Overall records incl. non-D1 and postseason games.
//   fetchTeamSchedule(id, season) → {games: [game], at, stale?}; game = {id, date (ISO), site:
//                                   "H"|"A"|"N", opp: {id, name, key, logo}, oppRank (AP rank
//                                   at game time, regular season only, or null), oppSeed
//                                   (tournament seed, postseason only), us, them, result:
//                                   "W"|"L"|null, state: "pre"|"in"|"post", status, postseason,
//                                   note (e.g. "SEC Tournament - Final")}. Two requests
//                                   (seasontype=2 regular season incl. conference tournaments,
//                                   seasontype=3 NCAA/NIT/etc.), sorted by date.
//   recordAsOf(games, date)      W-L from completed games before `date` (Date or ISO string)
//   summarizeGames(games, ctx)   splits: overall, home, away, neutral, conf, vsTop25, nonD1, D1
//   fetchScoreboardDay(day)      → {games: [{id, date, completed, postseason, neutral, note,
//                                   teams: [{id, home, winner, score, rank, name, logo}] ×2]}}
//                                   Every D1 game on one US Eastern date ("YYYYMMDD"); one request.
//   fetchResultsBetween(s, e)    → {byTeam: {espnId: [game]}, stale?}: completed games that
//                                   started in (s, e] (ms), game in fetchTeamSchedule()'s shape
//                                   (no state/status). One scoreboard request per ET date.
//
// Both fetchers cache for ESPN_TTL_MS and dedupe concurrent calls. Seasons use the project's
// convention (2027 = 2026-27), which is also ESPN's `season` parameter.
const ESPN_TTL_MS = 10 * 60 * 1000;
// site.web.api.espn.com, not site.api.espn.com: the latter 403s some user agents (e.g.
// HeadlessChrome) without a CORS header, so the browser reports a CORS failure.
const ESPN_BASE = "https://site.web.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball";
const ESPN_STANDINGS_URL = season =>
    `https://site.web.api.espn.com/apis/v2/sports/basketball/mens-college-basketball/standings?group=50&season=${season}`;
const _espnCache = {};   // key → { at, data, promise }

function espnIdFor(team) {
    if (typeof CONFERENCE_DATA === "undefined" || !CONFERENCE_DATA.espn) return null;
    const aliases = CONFERENCE_DATA.aliases || {};
    return CONFERENCE_DATA.espn[aliases[team] || team] || CONFERENCE_DATA.espn[team] || null;
}

let _espnKeyOf = null;
function espnTeamKey(id) {
    if (!_espnKeyOf) {
        _espnKeyOf = {};
        if (typeof CONFERENCE_DATA !== "undefined")
            Object.entries(CONFERENCE_DATA.espn || {}).forEach(([k, i]) => { _espnKeyOf[i] = k; });
    }
    return _espnKeyOf[id] || null;
}

function espnLogoUrl(id) {
    return `https://a.espncdn.com/i/teamlogos/ncaa/500/${id}.png`;
}

// Shared cache wrapper: load() → Promise<data>; validate by throwing inside load().
function _espnCached(key, load) {
    const hit = _espnCache[key] || (_espnCache[key] = {});
    if (hit.data && Date.now() - hit.at < ESPN_TTL_MS) return Promise.resolve(hit.data);
    if (hit.promise) return hit.promise;
    hit.promise = load()
        .then(data => {
            data.at = Date.now();
            Object.assign(hit, { data, at: data.at });
            return data;
        })
        .catch(err => {
            if (hit.data) return { ...hit.data, stale: err.message };
            throw err;
        })
        .finally(() => { hit.promise = null; });
    return hit.promise;
}

// Cached data without fetching (null if never loaded).
function espnCachedData(key) { return _espnCache[key]?.data || null; }

async function _espnJson(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`ESPN returned HTTP ${r.status}`);
    return r.json();
}

function fetchSeasonRecords(season) {
    return _espnCached(`records:${season}`, async () => {
        const json = await _espnJson(ESPN_STANDINGS_URL(season));
        const byId = {}, confs = [];
        // Top-level children are conferences; a conference may nest divisions.
        const entriesOf = node => [
            ...(node.standings?.entries || []),
            ...(node.children || []).flatMap(entriesOf),
        ];
        (json.children || []).forEach(conf => {
            const name = conf.shortName || conf.abbreviation || conf.name;
            const ids = [];
            entriesOf(conf).forEach(e => {
                const st = {};
                (e.stats || []).forEach(s => { if (s.type) st[s.type] = s; });
                const dv = k => st[k]?.displayValue || "";
                const wins = Number(st.wins?.value) || 0;
                const losses = Number(st.losses?.value) || 0;
                byId[e.team.id] = {
                    id: e.team.id,
                    name: e.team.shortDisplayName || e.team.location || e.team.displayName,
                    conf: name, wins, losses,
                    pct: wins + losses ? wins / (wins + losses) : null,
                    confRecord: dv("vsconf"), home: dv("home"), road: dv("road"),
                    streak: dv("streak"),
                };
                ids.push(e.team.id);
            });
            if (ids.length) confs.push({ name, ids });
        });
        const n = Object.keys(byId).length;
        if (n < 250) throw new Error(`ESPN returned only ${n} teams`);
        return { byId, confs };
    });
}

function fetchTeamSchedule(id, season) {
    return _espnCached(`schedule:${season}:${id}`, async () => {
        const url = t => `${ESPN_BASE}/teams/${id}/schedule?season=${season}&seasontype=${t}`;
        const [reg, post] = await Promise.all([
            _espnJson(url(2)),
            _espnJson(url(3)).catch(() => ({ events: [] })),   // postseason is optional
        ]);
        const seen = new Set();
        const games = [];
        [...(reg.events || []), ...(post.events || [])].forEach(ev => {
            if (seen.has(ev.id)) return;
            seen.add(ev.id);
            const c = ev.competitions?.[0];
            if (!c) return;
            const me = c.competitors.find(x => x.team?.id === String(id));
            const op = c.competitors.find(x => x !== me);
            if (!me || !op) return;
            const score = x => x.score?.value ?? (x.score?.displayValue ? Number(x.score.displayValue) : null);
            const state = c.status?.type?.state || "pre";
            const rank = op.curatedRank?.current;
            const postseason = ev.seasonType?.type === 3;
            games.push({
                id: ev.id,
                date: ev.date,
                site: c.neutralSite ? "N" : me.homeAway === "home" ? "H" : "A",
                opp: {
                    id: op.team.id,
                    name: op.team.shortDisplayName || op.team.location || op.team.displayName,
                    key: espnTeamKey(op.team.id),
                    logo: op.team.logos?.[0]?.href || op.team.logo || null,
                },
                // curatedRank is the AP rank at game time, but the tournament seed in postseason games.
                oppRank: !postseason && rank && rank <= 25 ? rank : null,
                oppSeed: postseason && rank && rank <= 16 ? rank : null,
                us: state === "pre" ? null : score(me),
                them: state === "pre" ? null : score(op),
                result: c.status?.type?.completed ? (me.winner ? "W" : "L") : null,
                state,
                status: c.status?.type?.shortDetail || "",
                postseason,
                note: c.notes?.[0]?.headline || "",
            });
        });
        games.sort((a, b) => a.date.localeCompare(b.date));
        return { games };
    });
}

function recordAsOf(games, date) {
    const cutoff = new Date(date).toISOString();
    let wins = 0, losses = 0;
    games.forEach(g => {
        if (g.date < cutoff && g.result) g.result === "W" ? wins++ : losses++;
    });
    return { wins, losses };
}

// W-L splits for a team's games. ctx (optional) = {teamId, records: fetchSeasonRecords() data}
// enables conf (same ESPN conference, excluding conference-tournament games), nonD1 and D1.
function summarizeGames(games, ctx = {}) {
    const mk = () => ({ wins: 0, losses: 0 });
    const s = { overall: mk(), home: mk(), away: mk(), neutral: mk(), conf: mk(), vsTop25: mk(), nonD1: mk(), D1: mk() };
    const byId = ctx.records?.byId;
    const myConf = byId?.[ctx.teamId]?.conf;
    games.forEach(g => {
        if (!g.result) return;
        const add = k => { g.result === "W" ? s[k].wins++ : s[k].losses++; };
        add("overall");
        add(g.site === "H" ? "home" : g.site === "A" ? "away" : "neutral");
        if (g.oppRank) add("vsTop25");
        if (byId) {
            add(byId[g.opp.id] ? "D1" : "nonD1");
            if (myConf && byId[g.opp.id]?.conf === myConf && !g.postseason && !/tournament/i.test(g.note)) add("conf");
        }
    });
    return s;
}

// One US Eastern date of D1 games ("YYYYMMDD"; ESPN's scoreboard dates are Eastern).
// groups=50 = Division I (incl. D1 vs non-D1 games); a single date per request, since
// date ranges return HTTP 400. Checked 2026-11-15: Nov 2–9, 2026 matched every D1 team's
// game count from its schedule.
function fetchScoreboardDay(day) {
    return _espnCached(`scoreboard:${day}`, async () => {
        const json = await _espnJson(`${ESPN_BASE}/scoreboard?dates=${day}&groups=50&limit=1000`);
        if (!Array.isArray(json.events)) throw new Error("ESPN scoreboard had no events list");
        const games = [];
        json.events.forEach(ev => {
            const c = ev.competitions?.[0];
            const type = ev.season?.type ?? ev.seasonType?.type;
            if (!c || c.competitors?.length !== 2 || type === 1) return;   // 1 = preseason / exhibitions
            games.push({
                id: ev.id,
                date: ev.date,
                completed: !!c.status?.type?.completed,
                postseason: type === 3,
                neutral: !!c.neutralSite,
                note: c.notes?.[0]?.headline || "",
                teams: c.competitors.map(x => ({
                    id: x.team?.id ? String(x.team.id) : null,
                    home: x.homeAway === "home",
                    winner: !!x.winner,
                    score: Number(x.score?.value ?? x.score),
                    rank: x.curatedRank?.current ?? null,
                    name: x.team?.shortDisplayName || x.team?.location || x.team?.displayName || "",
                    logo: x.team?.logo || x.team?.logos?.[0]?.href || null,
                })),
            });
        });
        return { games };
    });
}

function fetchResultsBetween(start, end) {
    const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
    const days = new Set();
    // 12 h steps so a DST change can't skip a date
    for (let t = start; t < end; t += 12 * 3600 * 1000) days.add(fmt.format(t).replace(/-/g, ""));
    days.add(fmt.format(end).replace(/-/g, ""));
    return Promise.all([...days].map(fetchScoreboardDay)).then(results => {
        const byTeam = {}, seen = new Set();
        results.forEach(r => r.games.forEach(g => {
            if (seen.has(g.id)) return;
            seen.add(g.id);
            const t = Date.parse(g.date);
            if (!g.completed || !(t > start && t <= end)) return;
            g.teams.forEach((me, i) => {
                const op = g.teams[1 - i];
                if (!me.id) return;
                if (!byTeam[me.id]) byTeam[me.id] = [];
                byTeam[me.id].push({
                    id: g.id,
                    date: g.date,
                    site: g.neutral ? "N" : me.home ? "H" : "A",
                    opp: { id: op.id, name: op.name, key: op.id ? espnTeamKey(op.id) : null, logo: op.logo },
                    // curatedRank is the AP rank at game time, but the tournament seed in postseason games.
                    oppRank: !g.postseason && op.rank && op.rank <= 25 ? op.rank : null,
                    oppSeed: g.postseason && op.rank && op.rank <= 16 ? op.rank : null,
                    us: me.score,
                    them: op.score,
                    result: me.winner ? "W" : "L",
                    postseason: g.postseason,
                    note: g.note,
                });
            });
        }));
        Object.values(byTeam).forEach(list => list.sort((a, b) => a.date.localeCompare(b.date)));
        return { byTeam, stale: results.find(r => r.stale)?.stale };
    });
}

// ── Poll deadlines (Week Stats W / L columns) ───────────────────────────────
// Week tabs carry no dates, but cbbpoll.net ballot ids are MongoDB ObjectIds whose first
// 8 hex chars are the ballot's creation time, so a week's latest ballot ≈ its deadline.
// In-season polls close Mondays at 10 AM ET (2025–2027: latest ballot 14:00–15:00 UTC
// every week). Legacy cbbpoll.com ballots (2016–2022) have numeric ids and AP ballots none,
// so those weeks get null. AP week numbers can't borrow userpoll dates: they drift (AP 2026
// week 18 = Mar 9, userpoll week 19).
function pollDeadline(weekId) {
    const block = document.getElementById(weekId);
    if (!block) return null;
    let max = 0;
    block.querySelectorAll("[data-ballot-url]").forEach(el => {
        const m = /cbbpoll\.net\/ballots\/[^/]+\/([0-9a-f]{24})/.exec(el.dataset.ballotUrl);
        if (m) max = Math.max(max, parseInt(m[1].slice(0, 8), 16) * 1000);
    });
    return max || null;
}

// {start, end} (ms): games that count toward a week's poll, from the previous poll's deadline
// to this one's. null for pre-season, AP, and weeks without ballot timestamps. The first
// in-season week starts at the pre-season deadline; if the previous deadline is missing
// or later than this one (2025's pre-season ballots were re-saved in Feb), it falls back
// to POLL_WINDOW_FALLBACK_DAYS before the deadline.
const POLL_WINDOW_FALLBACK_DAYS = 21;
function pollResultsWindow(weekId) {
    if (weekId.startsWith("week-ap-")) return null;
    const tabs = getSortedTabs();
    const i = tabs.findIndex(t => t.dataset.week === weekId);
    if (i === -1 || tabs[i].dataset.weeknum === "0") return null;
    const end = pollDeadline(weekId);
    if (!end) return null;
    const prev = tabs[i + 1];
    let start = prev && prev.dataset.year === tabs[i].dataset.year ? pollDeadline(prev.dataset.week) : null;
    if (!start || start >= end) start = end - POLL_WINDOW_FALLBACK_DAYS * 86400000;
    return { start, end };
}

// ── Quadrant data (NET / BPI) ───────────────────────────────────────────────
// Build-time JSON files, same origin (deployed by pages.yml; QUAD_FILES, injected by
// get_quad_files() in userpoll.py, says which exist per season):
//   net-YEAR.json    official NCAA NET rank + Q1–Q4 totals (net_rankings.py, --net)
//   quads-YEAR.json  computed per-game quads from ESPN schedules (quads.py, --quads):
//                    BPI ranks before NET is published, NET ranks after
// Totals come from net-YEAR.json when it exists (official), else quads-YEAR.json (unofficial).
// Per-game quads come from quads-YEAR.json only if it used the same ranking as the totals.
//
//   quadsAvailable(season)  → "net" | "bpi" | null (the ranking the columns will show)
//   fetchQuads(season)      → Promise<{source, official, asOf, teams: {key: {rank, q1..q4,
//                              bpi, off, def, sor, sos, losses, bestWins}},  (ESPN BPI scores +
//                              SOR / SOS ranks + star wins / loss severity (resumeMarks())
//                              from quads-YEAR.json when present)
//                              games: {key: {"YYYY-MM-DD:oppEspnId": 1-4}},
//                              marks: {key: {"YYYY-MM-DD:oppEspnId": {star} | {sev}}}}>; result also
//                              kept in _quadsData[season] (or {error}) for synchronous renders
//   quadOfGame(season, key, game)  → 1-4 | null, for a fetchTeamSchedule() game
//
// The files are rebuilt once a day, so games finished since are filled in from ESPN's scoreboard
// (addLiveResults()): Q1–Q4 totals, per-game quads, stars, W / L marks and played / upcoming, all by
// the files' latest NET (BPI) ranks. Temporary: the next files replace them. The ranks themselves
// (NET, BPI, SOR, SOS) stay as published. quadsDue(season) = nothing loaded yet, or the live
// results are older than ESPN_TTL_MS; windows check it when they open. Result fields: live = games
// added to the totals, liveOn = the files are recent enough for live results.
const _quadsPromise = {};
const _quadsStarted = {};
const QUADS_LIVE_MAX_DAYS = 7;       // older files (past seasons, a stopped refresh) get no live results
const QUADS_LIVE_WAIT_MS = 1500;     // a slower scoreboard shows the file data first, then redraws
const QUADS_LIVE_RETRY_MS = 60000;
const _quadsData = {};
// First season whose Records tab shows ESPN's SOR / SOS rank columns.
const RESUME_FROM_SEASON = 2027;
function quadsAvailable(season) {
    const f = typeof QUAD_FILES !== "undefined" ? QUAD_FILES[season] : null;
    return f ? (f.net ? "net" : f.quads ? "bpi" : null) : null;
}
function quadsDue(season) {
    const d = _quadsData[season];
    return !d || !!d.error || (d.liveOn && Date.now() - d.at >= ESPN_TTL_MS);
}
// Quadrant by the opponent's rank, the site and a quads file's cutoffs.
function quadFor(rank, site, cutoffs) {
    const bounds = cutoffs?.[site];
    if (!rank || !bounds) return null;
    const i = bounds.findIndex(b => rank <= b);
    return i < 0 ? 4 : i + 1;
}
// When the totals stop (ms): official NET counts games through a date (ET; 09:00 UTC the next day =
// 4–5 AM ET, after any late Hawaii game), a computed file those finished when it was fetched.
function quadsTotalsEnd(net, q) {
    return net ? Date.parse(`${net.through}T09:00:00Z`) + 864e5 : Date.parse(q.fetched);
}
// Adds games finished since the files (byTeam: fetchResultsBetween()) to net / q in place, before
// fetchQuads() derives everything from them. Returns how many games were added to the totals.
function addLiveResults(net, q, byTeam) {
    const base = net || q;
    const totalsEnd = quadsTotalsEnd(net, q);
    const counted = new Set();
    Object.entries(byTeam).forEach(([id, list]) => {
        const key = espnTeamKey(id);
        const total = base.teams[key], mine = q.teams[key];
        if (!total && !mine) return;
        list.forEach(g => {
            const t = Date.parse(g.date), date = g.date.slice(0, 10);
            const opp = g.opp.key && (q.teams[g.opp.key] || base.teams[g.opp.key]) ? g.opp.key : null;
            // The file's entry for this game: same opponent, within a day (unplayed ones have a start time).
            const same = (mine?.games || []).filter(x => x.oppId === g.opp.id);
            const done = same.some(x => x.result && Math.abs(Date.parse(`${x.date}T12:00:00Z`) - t) < 864e5);
            if (mine && !done) {
                let e = same.find(x => !x.result && Math.abs(Date.parse(x.start || `${x.date}T12:00:00Z`) - t) < 864e5);
                if (!e) {
                    mine.games.push(e = { oppId: g.opp.id, opp });
                    if (!opp) e.oppName = g.opp.name;
                }
                const rank = opp ? q.teams[opp]?.rank ?? null : null;
                Object.assign(e, { date, site: g.site, oppRank: rank, quad: quadFor(rank, g.site, q.cutoffs),
                    result: g.result, us: g.us, them: g.them });
                delete e.start;
                mine.games.sort((a, b) => (a.start || a.date).localeCompare(b.start || b.date));
            }
            if (!total || (net ? t <= totalsEnd : done)) return;
            const quad = opp ? quadFor(base.teams[opp]?.rank, g.site, q.cutoffs) : null;
            if (!quad) return;
            const [w, l] = total[`q${quad}`].split("-").map(Number);
            total[`q${quad}`] = g.result === "W" ? `${w + 1}-${l}` : `${w}-${l + 1}`;
            counted.add(g.id);
        });
    });
    return counted.size;
}
function fetchQuads(season) {
    if (_quadsPromise[season] && !(quadsDue(season) && Date.now() - _quadsStarted[season] >= ESPN_TTL_MS)) return _quadsPromise[season];
    _quadsStarted[season] = Date.now();
    const f = QUAD_FILES[season];
    const get = name => fetch(`${name}-${season}.json`).then(r => {
        if (!r.ok) throw new Error(`${name}-${season}.json: HTTP ${r.status}`);
        return r.json();
    });
    const p = Promise.all([f.net ? get("net") : null, f.quads ? get("quads") : null]).then(async ([net, q]) => {
        // Games finished since the files (6 h overlap catches games in progress at the quads fetch).
        let live = 0, liveOn = false, at = Date.now(), late = null;
        if (q) {
            const from = Math.min(quadsTotalsEnd(net, q), Date.parse(q.fetched) - 6 * 3600 * 1000);
            liveOn = at - from < QUADS_LIVE_MAX_DAYS * 864e5;
            if (liveOn && from < at) {
                const failed = () => {   // the files alone; try again soon
                    at = _quadsStarted[season] = Date.now() - ESPN_TTL_MS + QUADS_LIVE_RETRY_MS;
                };
                const results = fetchResultsBetween(from, at);
                const first = await Promise.race([results.catch(() => null),
                    new Promise(r => setTimeout(r, QUADS_LIVE_WAIT_MS, "slow"))]);
                if (first === "slow") late = { results, failed };
                else if (first) live = addLiveResults(net, q, first.byTeam);
                else failed();
            }
        }
        const data = _quadsData[season] = quadsResult(net, q, { live, liveOn, at });
        late?.results.then(res => {
            if (_quadsData[season] !== data) return;   // a newer load replaced it
            live = addLiveResults(net, q, res.byTeam);
            const fresh = _quadsData[season] = quadsResult(net, q, { live, liveOn, at });
            _quadsPromise[season] = Promise.resolve(fresh);
            if (live) refreshTeamWindows();
        }, () => { late.failed(); data.at = at; });
        return data;
    });
    // A failed refresh keeps the data already loaded.
    const old = _quadsData[season];
    const kept = p.catch(err => {
        delete _quadsPromise[season];
        if (old && !old.error) return old;
        _quadsData[season] = { error: err.message };
        throw err;
    });
    return (_quadsPromise[season] = kept);
}
// fetchQuads()' result, derived from the (topped-up) files.
function quadsResult(net, q, { live, liveOn, at }) {
    const base = net || q;
    const source = net ? "net" : q.rankSource;
    const teams = {};
    Object.entries(base.teams).forEach(([k, t]) => {
        teams[k] = { rank: t.rank, q1: t.q1, q2: t.q2, q3: t.q3, q4: t.q4 };
    });
    // BPI score / offense / defense + SOR / SOS ranks (quads.py fetches them whatever the
    // rank source).
    if (q) Object.entries(q.teams).forEach(([k, t]) => {
        if (t.bpi == null) return;
        const m = teams[k] || (teams[k] = {});
        m.bpi = t.bpi; m.off = t.off; m.def = t.def; m.sor = t.sor; m.sos = t.sos;
    });
    // Unplayed games per team (any rank source), for the Picker's game times.
    const upcoming = {};
    if (q) Object.entries(q.teams).forEach(([k, t]) => {
        upcoming[k] = t.games.filter(g => !g.result).map(g => ({
            date: g.start || g.date, dateOnly: !g.start, site: g.site,
            opp: { id: g.oppId, key: g.opp || espnTeamKey(g.oppId), name: g.oppName || (g.opp ? null : "non-D1"), logo: null },
            quad: g.quad,
        }));
    });
    // Completed games per team (schedule-game shape, date = UTC day), for the Picker's wins.
    const played = {};
    if (q) Object.entries(q.teams).forEach(([k, t]) => {
        played[k] = t.games.filter(g => g.result).map(g => ({
            date: g.date, site: g.site, result: g.result, us: Math.round(g.us), them: Math.round(g.them),
            opp: { id: g.oppId, key: g.opp || espnTeamKey(g.oppId), name: g.oppName || (g.opp ? null : "non-D1"), logo: null },
            quad: g.quad,
        }));
    });
    const games = {};
    if (q && q.rankSource === source) {
        Object.entries(q.teams).forEach(([k, t]) => {
            const m = games[k] = {};
            t.games.forEach(g => { if (g.quad) m[`${g.date}:${g.oppId}`] = g.quad; });
        });
    }
    // Star wins + loss severity per team and per game (resumeMarks()).
    const marks = {};
    if (q) resumeMarks(q, source, teams, marks);
    return { source, official: !!net, asOf: net ? net.through : q.ranksAsOf, teams, games, upcoming, played,
        live, liveOn, at, marks, fetched: q ? Date.parse(q.fetched) : null, cutoffs: q?.cutoffs || null };
}
function quadOfGame(season, key, game) {
    const m = _quadsData[season]?.games?.[key];
    return (m && m[`${game.date.slice(0, 10)}:${game.opp.id}`]) || null;
}

// Star wins and Severity of Loss (Records / Tool columns, game-list tags), computed from the
// completed games in quads-YEAR.json:
//   Star win: a win over a Quad 1A opponent (the NCAA's top Q1 tier: rank ≤ 15 at home, 25 on a
//     neutral court, 40 away), by the same NET or BPI ranking as the Q1–Q4 totals, so only when
//     q.rankSource matches it (like per-game quads).
//   Loss severity: how far the team's performance in the loss fell short of a typical #25 team,
//     in BPI points. Performance = the opponent's BPI, −SEV_HOME if we were home / +SEV_HOME if
//     away, + SEV_MARGIN_WEIGHT × the margin capped at −SEV_MARGIN_CAP (10, so worth at most 5:
//     past that the game was decided and blowouts would swamp who you played), so who beat you counts
//     more than by how much. Below 0 is forgivable, SEV_BAD (10) or more is a bad loss. Non-D1
//     opponents count as NON_D1_BPI (below every D1 team; worst D1 BPI ≈ −20).
//   Win quality: the inverse, how far the team's performance in the win rose above a typical #25
//     team, same formula (margin capped at +SEV_MARGIN_CAP). 0+ is a win a #25 team would be
//     happy with, WIN_GREAT (10) or more is a great win; cupcake wins land well below 0.
// Adds to teams[key]: losses [{date, site, oppKey, oppName, oppRank, us, them, sev}] worst first,
// bestWins [{…, qual}] best first; marks[key]["YYYY-MM-DD:oppEspnId"] = {qual, star?} | {sev}.
const STAR_CUTOFFS = { H: 15, N: 25, A: 40 };
const SEV_HOME = 3.5, SEV_MARGIN_WEIGHT = 0.5, SEV_MARGIN_CAP = 10, SEV_REF_RANK = 25, SEV_BAD = 10, NON_D1_BPI = -25;
const WIN_GREAT = 10;
// Performance in one game, in BPI points (opponent's BPI, home/away, half the capped margin).
function gamePerformance(oppBpi, site, margin) {
    const siteAdj = site === "H" ? -SEV_HOME : site === "A" ? SEV_HOME : 0;
    return oppBpi + siteAdj + SEV_MARGIN_WEIGHT * Math.max(-SEV_MARGIN_CAP, Math.min(SEV_MARGIN_CAP, margin));
}
const lossSeverity = (oppBpi, site, margin, ref) => ref - gamePerformance(oppBpi, site, margin);
const winQuality = (oppBpi, site, margin, ref) => gamePerformance(oppBpi, site, margin) - ref;
function resumeMarks(q, source, teams, marks) {
    const bpis = Object.values(q.teams).map(t => t.bpi).filter(b => b != null).sort((a, b) => b - a);
    if (bpis.length < SEV_REF_RANK) return;
    const ref = bpis[SEV_REF_RANK - 1];
    const starOk = q.rankSource === source;
    Object.entries(q.teams).forEach(([k, t]) => {
        const m = teams[k] || (teams[k] = {});
        const gm = marks[k] = {};
        const losses = [], bestWins = [];
        t.games.forEach(g => {
            if (!g.result || g.us == null || g.them == null) return;
            const tag = `${g.date}:${g.oppId}`;
            const base = { date: g.date, site: g.site, oppKey: g.opp, oppName: g.oppName || (g.opp ? null : "non-D1"),
                oppRank: g.oppRank, us: Math.round(g.us), them: Math.round(g.them) };
            const oppBpi = g.opp ? (q.teams[g.opp]?.bpi ?? bpis[bpis.length - 1]) : NON_D1_BPI;
            if (g.result === "W") {
                const qual = winQuality(oppBpi, g.site, g.us - g.them, ref);
                gm[tag] = { qual };
                bestWins.push({ ...base, qual });
                if (starOk && g.opp && g.oppRank && g.oppRank <= STAR_CUTOFFS[g.site]) {
                    gm[tag].star = true;
                }
            } else {
                const sev = lossSeverity(oppBpi, g.site, g.us - g.them, ref);
                gm[tag] = { sev };
                losses.push({ ...base, sev });
            }
        });
        m.losses = losses.sort((a, b) => b.sev - a.sev);
        m.bestWins = bestWins.sort((a, b) => b.qual - a.qual);
    });
}
function markOfGame(season, key, game) {
    const m = _quadsData[season]?.marks?.[key];
    return (m && m[`${game.date.slice(0, 10)}:${game.opp.id}`]) || null;
}
// "12", "−3" (rounded), plus a class: sev-bad at SEV_BAD+, sev-fine below 0.
const sevText = v => { const r = Math.round(v); return (r < 0 ? "−" : "") + Math.abs(r); };
const sevClass = v => v >= SEV_BAD ? " sev-bad" : Math.round(v) < 0 ? " sev-fine" : "";
const winClass = v => v >= WIN_GREAT ? " win-great" : Math.round(v) < 0 ? " sev-fine" : "";
const STAR_TIP = "Quad 1A win";
const SEV_TIP = "Worst loss: BPI pts below a typical #25 team";
const WIN_TIP = "Best win: BPI pts above a typical #25 team";
// L pips: one full-height bar per loss (losses are sorted worst first), at most SEV_PIPS_MAX,
// then "+N". Only the shading differs: .sev-pip-bad (SEV_BAD+), -mid (SEV_PIP_MID+), -low (0+),
// -fine (below 0, forgivable).
// W pips (winPipsHtml) are the same bars for wins rated 0+ only (most wins are cupcakes far
// below 0): .win-pip-great (WIN_GREAT+), .win-pip-mid (SEV_PIP_MID+), .sev-pip-low (0+).
const SEV_PIPS_MAX = 8, SEV_PIP_MID = 5;
function pipsHtml(values, tierClass) {
    const more = values.length - SEV_PIPS_MAX;
    return `<span class="sev-pips">${values.slice(0, SEV_PIPS_MAX).map(x => `<span class="sev-pip ${tierClass(Math.round(x))}"></span>`).join("")}`
        + `${more > 0 ? `<span class="sev-pips-more">+${more}</span>` : ""}</span>`;
}
const sevPipsHtml = losses => pipsHtml(losses.map(x => x.sev),
    v => v >= SEV_BAD ? "sev-pip-bad" : v >= SEV_PIP_MID ? "sev-pip-mid" : v >= 0 ? "sev-pip-low" : "sev-pip-fine");
const winPipsHtml = wins => pipsHtml(wins.map(x => x.qual).filter(v => Math.round(v) >= 0),
    v => v >= WIN_GREAT ? "win-pip-great" : v >= SEV_PIP_MID ? "win-pip-mid" : "sev-pip-low");
// One game for a tooltip line: "@ Memphis (BPI #61) L 61-81 · Nov 26".
function resumeGameText(x, rankLabel, result) {
    const site = x.site === "H" ? "vs" : x.site === "A" ? "@" : "N";
    const name = x.oppKey ? conferenceDisplayName(x.oppKey) : x.oppName;
    const day = new Date(`${x.date}T12:00:00Z`).toLocaleDateString([], { month: "short", day: "numeric", timeZone: "UTC" });
    return `${site} ${name}${x.oppRank ? ` (${rankLabel} #${x.oppRank})` : ""} ${result} ${x.us}-${x.them} · ${day}`;
}
// Records / Tool cells: best-win quality (W) and worst-loss severity (L) as bars only; the numbers are in the tooltip.
// t = _quadsData[season].teams[key]; blank = placeholder while loading / without data.
function resumeMarkCells(t, qd, blank) {
    const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const rankLabel = qd?.source === "net" ? "NET" : "BPI";
    let sev = blank, sevTip = "", best = blank, bestTip = "";
    if (t?.losses) {
        if (!t.losses.length) sev = "—";
        else {
            sev = sevPipsHtml(t.losses);
            const total = t.losses.reduce((s, x) => s + Math.max(0, x.sev), 0);
            sevTip = t.losses.map(x => `${sevText(x.sev)}: ${resumeGameText(x, rankLabel, "L")}`).join("\n")
                + (t.losses.length > 1 ? `\nTotal: ${sevText(total)}` : "");
        }
    }
    if (t?.bestWins) {
        if (!t.bestWins.length) best = "—";
        else {
            const w = t.bestWins, good = w.filter(x => Math.round(x.qual) >= 0);
            best = winPipsHtml(w);
            // Tooltip: every win rated 0+ (at least the best one), then a count of the rest.
            const listed = good.length ? good : w.slice(0, 1), rest = w.length - listed.length;
            bestTip = listed.map(x => `${sevText(x.qual)}: ${resumeGameText(x, rankLabel, "W")}`).join("\n")
                + (rest ? `\n+${rest} more` : "");
        }
    }
    const tip = s => s ? ` title="${esc(s)}"` : "";
    return `<td class="records-bestw"${tip(bestTip)}>${best}</td>`
        + `<td class="records-sev"${tip(sevTip)}>${sev}</td>`;
}
const resumeMarkHeads = () => `<th class="records-bestw-col" title="${WIN_TIP}">W</th>`
    + `<th class="records-sev-col" title="${SEV_TIP}">L</th>`;

// ── Records tab (Year window) ───────────────────────────────────────────────
// Uses the ESPN data layer above. Sub-views: "all" (tab "Team Stats") = a dropdown picks either
// "Week WW AP Votes" (default: the active week's AP poll, top 25 then others receiving votes; see teamApPoll())
// or one conference (ours for 2025+, ESPN's before); "picker" (tab "Ranking Tool"). Clicking a team
// row expands its game list (fetchTeamSchedule); expanded teams are remembered in
// _recordsExpanded across re-renders.
let _recordsView = "all";  // "all" (Team Stats) | "picker" (Ranking Tool); set by showSeasonStatsModal()
// Team Stats dropdown: the conference picked; null / "" (or a name the season doesn't have)
// means the default "Week WW AP Votes" list.
let _recordsConf = null;
let _recordsRenderToken = 0;
let _pickerRerender = null;   // the open Ranking Tool's re-render (Compare's list mode calls it after a move)
const _recordsExpanded = new Set();   // `${season}:${espnId}`
// A team picked in the ⌘K palette (`${season}:${espnId}`): the next render with ESPN data scrolls
// to its row and flashes it (showTeamInRecords()).
let _recordsFocus = null;

// ⌘K palette › a team: Team Stats on the team's conference, with its game list open.
function showTeamInRecords(season, key, conf) {
    const id = espnIdFor(key);
    if (!id) return;
    _recordsConf = conf;
    _recordsExpanded.add(`${season}:${id}`);
    _recordsFocus = `${season}:${id}`;
    showSeasonStatsModal("records");
}

function showSeasonRecords(currentYear, isApMode, activeTab) {
    const modal = document.getElementById("season-stats-modal");
    const title = document.getElementById("season-stats-title");
    const table = document.getElementById("season-stats-table");
    // Title: "YYYY Team Stats" or "YYYY Ranking Tool" (separate Menu items, no switch between them).
    // Ranking Tool only where it has its data (pickerAvailable()); otherwise Team Stats.
    if (_recordsView !== "picker" || !pickerAvailable(currentYear)) _recordsView = "all";
    const viewLabel = _recordsView === "picker" ? "Ranking Tool" : "Team Stats";
    title.innerHTML = `<span class="records-title-main">${currentYear}${isApMode ? " AP" : ""} ${viewLabel}</span>`
        + `<span class="records-note records-title-note"></span>`;
    table.classList.remove("season-voters", "season-mmp12", "season-vp", "season-report");
    document.getElementById("season-stats-box").style.minHeight = "";   // the Voters search height hold
    table.classList.add("season-records");

    const weekId = isApMode && _apCurrentWeekNum !== null
        ? `week-ap-${_apCurrentYear}-${_apCurrentWeekNum}`
        : activeTab.dataset.week;
    const weekTab = isApMode
        ? getSortedApTabs().find(t => t.dataset.week === weekId) || activeTab
        : activeTab;
    const weekLabel = `Week ${String(displayWeekNum(weekTab)).padStart(2, "0")}`;
    // Team Stats lists the AP poll (Userpoll ranks are for ballot stats only).
    const votesLabel = `${weekLabel} AP Votes`;

    const token = ++_recordsRenderToken;
    let last = [null, null];   // latest ESPN result, so the quad data can re-render with it
    const render = (data, error) => {
        if (token !== _recordsRenderToken || !table.classList.contains("season-records")) return;
        last = [data, error];
        const isPicker = _recordsView === "picker";
        _pickerRerender = isPicker ? () => render(...last) : null;
        table.classList.toggle("season-teampicker", isPicker);
        // A re-render keeps the Tool search's text and focus (data arriving, a team added).
        const search = table.querySelector(".tp-search-input");
        if (isPicker && search && document.activeElement === search) { _pickerSearchRefocus = true; _pickerSearchText = search.value; }
        // Same for a tier name being typed (saved on every keystroke).
        const tierInput = isPicker && document.activeElement?.matches?.("#season-stats-table .tp-tier-name") ? document.activeElement : null;
        const tierAt = tierInput && { i: [...table.querySelectorAll(".tp-tier-name")].indexOf(tierInput), a: tierInput.selectionStart, b: tierInput.selectionEnd };
        const html = isPicker
            ? buildPickerTableHtml(currentYear, data, error)
            : buildRecordsTableHtml(currentYear, weekId, weekLabel, votesLabel, data, error, teamApPoll(weekId));
        // Ranking Tool: keep the existing search caption (its box keeps focus and listeners) and swap
        // the rest. Replacing the box and refocusing the new one made every add slow in Safari,
        // which analyses each newly focused text box (see buildPickerTableHtml()'s <form>).
        const oldCaption = isPicker ? [...table.children].find(n => n.matches("caption.tp-search-caption")) : null;
        const tpl = oldCaption && document.createElement("template");
        if (tpl) tpl.innerHTML = html;
        const newCaption = tpl ? [...tpl.content.children].find(n => n.matches("caption.tp-search-caption")) : null;
        if (newCaption) {
            newCaption.remove();
            [...table.childNodes].forEach(n => { if (n !== oldCaption) n.remove(); });
            table.append(tpl.content);
            _pickerSearchRefocus = false;
        } else table.innerHTML = html;
        if (tierAt) {
            const el = table.querySelectorAll(".tp-tier-name")[tierAt.i];
            el?.focus({ preventScroll: true });
            el?.setSelectionRange(tierAt.a, tierAt.b);
        }
        const noteEl = title.querySelector(".records-title-note");
        if (noteEl) {
            // Ranking Tool: Share and Clear buttons before the ESPN time (Suggested is a button under the list).
            const btns = (isPicker && data && !isApMode && Number(currentYear) >= SHARE_FIRST_YEAR && table.querySelector("tr.tp-row")
                ? `<button type="button" class="tp-title-btn tp-share">Share</button>` : "")
                + (isPicker && data && String(currentYear) === compareSeason() && table.querySelector("tr.tp-row")
                    ? `<button type="button" class="tp-title-btn tp-compare">Compare</button>` : "")
                + (isPicker && table.querySelector("tr.tp-row") && table.querySelectorAll("tr.tp-tier").length < PICKER_TIERS_MAX
                    ? `<button type="button" class="tp-title-btn tp-new-tier">Add tier</button>` : "")
                + (isPicker && table.querySelector("tr.tp-row") ? `<button type="button" class="tp-title-btn tp-reset">Clear</button>` : "");
            noteEl.innerHTML = (btns ? `<span class="tp-title-btns">${btns}</span>` : "") + recordsNoteHtml(currentYear, data);
            noteEl.querySelector(".tp-share")?.addEventListener("click", () => {
                document.getElementById("season-stats-modal").classList.remove("open");
                showShareImage({ src: "tool", season: currentYear });
            });
            noteEl.querySelector(".tp-compare")?.addEventListener("click", () => showCompareList(currentYear));
            // First use: Tier 1 on top and Tier 2 after #5. Then each new tier starts 5 teams below the last one
            // (at the end of a shorter list); the + between two teams puts one exactly there.
            noteEl.querySelector(".tp-new-tier")?.addEventListener("click", () => {
                const { keys, tiers } = pickerReadList(table.querySelector("tbody"));
                if (!tiers.length) { tiers.push([0, ""]); if (keys.length > 5) tiers.push([5, ""]); }
                else tiers.push([Math.min(tiers.at(-1)[0] + 5, keys.length), ""]);
                pickerSaveOrder(currentYear, keys, tiers);
                render(...last);
            });
            noteEl.querySelector(".tp-reset")?.addEventListener("click", () => {
                if (!confirm("Remove every team from your list?")) return;
                pickerSaveOrder(currentYear, null);
                setPickerImportNote(table, null);
                render(...last);
            });
        }
        initRecordsConfDropdown(table, name => { _recordsConf = name; render(...last); });
        table.querySelector(".tp-suggest-btn")?.addEventListener("click", e => {
            e.stopPropagation();
            _pickerSuggest = !_pickerSuggest;
            render(...last);
            // Keep focus on the toggle for keyboard users (the button is rebuilt by the render).
            table.querySelector(".tp-suggest-btn")?.focus({ preventScroll: true });
        });
        table.querySelector(".records-retry")?.addEventListener("click", () =>
            showSeasonRecords(currentYear, isApMode, activeTab));
        initRecordsLogos(table);
        // Ranking Tool's "Score BPI Record Quad" switch in the Recent Games header (new each render).
        table.querySelectorAll(".records-view[data-show]").forEach(el => el.addEventListener("click", () => {
            if (el.classList.contains("active")) return;
            setPickerShowMode(el.dataset.show);
            render(...last);
        }));
        if (!data) return;
        const tbody = table.querySelector("tbody");
        if (isPicker) {
            // The list is the DOM's row order; add / remove save it and re-render.
            const listed = () => [...tbody.querySelectorAll("tr.tp-row")].map(tr => tr.dataset.team);
            initPickerDrag(tbody, currentYear);
            initPickerSearch(table, currentYear, data, key => {
                setPickerImportNote(table, null);
                pickerSaveOrder(currentYear, [...listed().filter(k => k !== key), key]);
                render(...last);
            }, ({ keys, misses }) => {
                // A pasted list replaces the current one (after a confirm when it isn't empty).
                const n = listed().length;
                if (n && !confirm(`Replace your ${n} team${n === 1 ? "" : "s"} with the ${keys.length} pasted ones?`)) return;
                pickerSaveOrder(currentYear, keys, []);
                setPickerImportNote(table, misses.length
                    ? `Added ${keys.length} teams. Not found: ${misses.slice(0, 6).join(", ")}${misses.length > 6 ? ` +${misses.length - 6} more` : ""}`
                    : null);
                render(...last);
            });
            tbody.addEventListener("input", e => {
                if (!e.target.matches(".tp-tier-name")) return;
                const { keys, tiers } = pickerReadList(tbody);
                pickerSaveOrder(currentYear, keys, tiers);
            });
            tbody.addEventListener("keydown", e => {
                if (e.key === "Enter" && e.target.matches(".tp-tier-name")) e.target.blur();
            });
            tbody.addEventListener("click", e => {
                // Tier ✕: its teams join the tier above (the first tier's join the next one).
                const head = e.target.closest(".tp-tier-remove")?.closest("tr.tp-tier");
                const before = e.target.closest(".tp-tier-add")?.closest("tr.tp-row");
                if (head || before) {
                    e.stopImmediatePropagation();
                    const { keys, tiers } = pickerReadList(tbody, head);
                    if (before) {
                        const at = keys.indexOf(before.dataset.team);
                        tiers.splice(tiers.filter(t => t[0] < at).length, 0, [at, ""]);
                    }
                    pickerSaveOrder(currentYear, keys, tiers);
                    render(...last);
                    return;
                }
                const tr = e.target.closest(".tp-remove")?.closest("tr.tp-row");
                if (!tr) return;
                e.stopImmediatePropagation();
                setPickerImportNote(table, null);
                _recordsExpanded.delete(`${currentYear}:${tr.dataset.espn}`);
                const { keys, tiers } = pickerReadList(tbody, tr);
                pickerSaveOrder(currentYear, keys, tiers);
                render(...last);
            });
            // Suggested rows: + adds the team at the bottom of the list; a click elsewhere opens its games.
            const sBody = table.querySelector("tbody.tp-suggest-body");
            sBody?.addEventListener("click", e => {
                const add = e.target.closest(".tp-add")?.closest("tr.tp-suggest-row");
                if (add) {
                    setPickerImportNote(table, null);
                    _recordsExpanded.delete(`${currentYear}:${add.dataset.espn}`);
                    pickerSaveOrder(currentYear, [...listed().filter(k => k !== add.dataset.team), add.dataset.team]);
                    render(...last);
                    return;
                }
                const opp = e.target.closest("img.records-opp-logo[data-team]");
                if (opp) { toggleTeamHighlight(opp.dataset.team); return; }
                const tr = e.target.closest("tr.records-team-row");
                if (tr) toggleTeamGames(tr, currentYear, data);
            });
            sBody?.querySelectorAll("tr.records-team-row").forEach(tr => {
                if (_recordsExpanded.has(`${currentYear}:${tr.dataset.espn}`)) toggleTeamGames(tr, currentYear, data, true);
            });
        }
        tbody.addEventListener("click", e => {
            // Opponent logos (Picker's Last games) highlight the team everywhere instead of opening the game list.
            const opp = e.target.closest("img.records-opp-logo[data-team]");
            if (opp) { toggleTeamHighlight(opp.dataset.team); return; }
            const tr = e.target.closest("tr.records-team-row");
            if (!tr || !tbody.contains(tr)) return;
            toggleTeamGames(tr, currentYear, data);
        });
        // Re-open game lists that were open before this render.
        tbody.querySelectorAll("tr.records-team-row").forEach(tr => {
            if (_recordsExpanded.has(`${currentYear}:${tr.dataset.espn}`)) toggleTeamGames(tr, currentYear, data, true);
        });
        // A team picked in the palette: bring its row to the top of the window (after the modal opens).
        if (!isPicker && _recordsFocus?.startsWith(`${currentYear}:`)) {
            const tr = tbody.querySelector(`tr.records-team-row[data-espn="${_recordsFocus.split(":")[1]}"]`);
            _recordsFocus = null;
            if (tr) requestAnimationFrame(() => {
                const box = document.getElementById("season-stats-box");
                box.scrollTop += tr.getBoundingClientRect().top - box.getBoundingClientRect().top - 48;
                tr.classList.add("records-found");
                tr.addEventListener("animationend", () => tr.classList.remove("records-found"), { once: true });
            });
        }
    };

    const cached = espnCachedData(`records:${currentYear}`);
    render(cached, null);   // cached data (or a loading row) right away
    modal.classList.add("open");
    if (quadsAvailable(currentYear) && quadsDue(currentYear)) {
        const again = () => render(...last);
        fetchQuads(currentYear).then(again, again);
    }
    if (!cached || Date.now() - cached.at >= ESPN_TTL_MS) {
        fetchSeasonRecords(currentYear).then(d => render(d, null), err => render(null, err.message));
    }
    // Team Stats' default list: the week's AP poll (ESPN for Userpoll weeks).
    if (teamApPoll(weekId) === undefined) loadTeamApPoll(weekId).then(() => render(...last));
}

// Logo for a schedule opponent we have no key for (non-D1): ESPN's from the schedule, else
// our NCAA.com file (cbb-logos/ncaa-{espnId}.webp, from nond1_logos.py; ids in NCAA_LOGO_IDS),
// else null, and the caller shows logoFillerHtml().
function oppLogoSrc(opp) {
    if (opp.logo) return opp.logo;
    const id = String(opp.id);
    if (typeof NCAA_LOGO_IDS === "undefined" || !NCAA_LOGO_IDS.has(id)) return null;
    return `cbb-logos/ncaa-${id}${isDarkMode() && NCAA_DARK_LOGO_IDS.has(id) ? "-dark" : ""}.webp`;
}

// Filler logo for schools with no logo file and none on ESPN (most non-D1 teams): a dashed
// circle with the school's initial. cls carries the size of the logo it stands in for.
function logoFillerHtml(cls, name, title = name) {
    const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const initial = (String(name ?? "").match(/[A-Za-z0-9]/) || ["?"])[0].toUpperCase();
    return `<span class="${cls} logo-filler"${title ? ` title="${esc(title)}"` : ""}>${initial}</span>`;
}
function replaceWithLogoFiller(img, name) {
    const tpl = document.createElement("template");
    tpl.innerHTML = logoFillerHtml(img.className.replace(/\b(records-logo|team-logo)\b/g, "").trim(), name, img.title || name);
    img.replaceWith(tpl.content.firstChild);
}

// Our logo files for img.records-logo[data-team], falling back to ESPN's logo, then to a
// filler; ESPN-only images (img[data-filler]) fall back to the filler directly.
function initRecordsLogos(root) {
    let imgs = [...root.querySelectorAll("img.records-logo[data-team]:not([data-logo-init])")];
    imgs.forEach(img => { img.dataset.logoInit = "1"; });
    // Safari: teams with a logo file get CSS logos (see "CSS logos"); a few hundred
    // src loads made the Records views take 1–2 s there. No error fallback is needed,
    // since LOGO_TEAMS lists only files that exist.
    if (CSS_LOGOS && typeof LOGO_TEAMS !== "undefined") {
        const css = imgs.filter(img => LOGO_TEAMS.has(img.dataset.team));
        ensureCssLogoRules(css.map(img => img.dataset.team));
        css.forEach(img => setBallotLogo(img, img.dataset.team));
        imgs = imgs.filter(img => !img.dataset.cssLogo);
    }
    imgs.forEach(img => {
        const onError = () => {
            if (img.dataset.espn && !img.dataset.fallback) {
                img.dataset.fallback = "1";
                img.src = espnLogoUrl(img.dataset.espn);
                return;
            }
            img.removeEventListener("error", onError);
            replaceWithLogoFiller(img, conferenceDisplayName(img.dataset.team));
        };
        img.addEventListener("error", onError);
        setLogoSrc(img, img.dataset.team);
    });
    root.querySelectorAll("img[data-filler]").forEach(img => {
        const fail = () => replaceWithLogoFiller(img, img.dataset.filler);
        if (img.complete && img.naturalWidth === 0 && img.getAttribute("src")) fail();
        else img.addEventListener("error", fail, { once: true });
    });
}

// Expand/collapse a Records row's game list (a full-width row inserted after it).
function toggleTeamGames(tr, season, records, forceOpen = false) {
    const id = tr.dataset.espn;
    const key = `${season}:${id}`;
    const next = tr.nextElementSibling;
    if (next?.classList.contains("records-games-row")) {
        if (forceOpen) return;
        next.remove();
        tr.classList.remove("expanded");
        _recordsExpanded.delete(key);
        return;
    }
    _recordsExpanded.add(key);
    tr.classList.add("expanded");
    const row = document.createElement("tr");
    row.className = "records-games-row";
    row.innerHTML = `<td colspan="${tr.children.length}"><div class="records-games-msg">Loading games…</div></td>`;
    tr.after(row);
    const cell = row.firstElementChild;
    const load = () => fetchTeamSchedule(id, season).then(sched => {
        if (!row.isConnected) return;
        const tool = !!tr.closest("table.season-teampicker");
        cell.innerHTML = buildTeamGamesHtml(sched, id, records, season, { tool });
        compareButtonInto(cell, season, id);
        initRecordsLogos(cell);
        // Ranking Tool: "Show N more" / "Show fewer" upcoming games (not kept across re-renders).
        cell.querySelector(".rg-more-btn")?.addEventListener("click", e => {
            e.stopPropagation();
            const wrap = cell.querySelector(".rg-tool");
            const open = wrap.classList.toggle("rg-more-open");
            e.currentTarget.textContent = open ? "Show fewer" : `Show ${e.currentTarget.dataset.n} more`;
        });
    }, err => {
        if (!row.isConnected) return;
        cell.innerHTML = `<div class="records-games-msg">Couldn't load games from ESPN (${err.message.replace(/[<>&]/g, "")}).
            <span class="records-retry">Retry</span></div>`;
        cell.querySelector(".records-retry").addEventListener("click", ev => { ev.stopPropagation(); load(); });
    });
    load();
}

// "Compare" button in a Team Stats / Ranking Tool game list (seasons with Compare). On a team in the
// Ranking Tool's list it opens that list in Compare at the team; elsewhere (Suggested rows too) it adds the
// team to Compare and opens it. Sits at the right of the split line (Team Stats) or of the first visible
// section header (Ranking Tool).
function compareButtonInto(cell, season, id) {
    const key = espnTeamKey(id);
    if (!key || String(season) !== compareSeason()) return;
    const host = cell.querySelector(".records-splits") || cell.querySelector("tr.rg-section:not(.rg-more) > td");
    if (!host) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "rg-compare-btn";
    btn.textContent = "Compare";
    btn.addEventListener("click", e => { 
        e.stopPropagation();
        const listed = cell.parentElement.previousElementSibling;
        if (listed?.matches("tr.tp-row")) showCompareList(season, listed.dataset.team);
        else showCompare(key);
    });
    host.prepend(btn);
}

// Ranking Tool game lists: the team's completed D1 games in four columns, Q1–Q4, above the schedule.
// Each column's head shows its W-L; games are wins then losses, date order within each. A game's
// quad comes from the snapshot (quadOfGame()), else pickerRecentQuad() for games played since.
// Each line: date (MM/DD), site, logo, short name (shortTeamName()), the opponent's current NET / BPI rank
// (what sets the quad), then a value in win / loss colour that follows the Recent Games switch (pickerShowMode()):
// the score (Score, and Quad, since the column already says the quad), the opponent's BPI rating, SOR rank
// (#12) or W-L (records); ★ on Quad 1A wins (markOfGame()). Non-D1 games have no quad and are left out.
// "" when the team has no quad data.
function quadColumnsHtml(games, season, teamKey, records) {
    const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const qd = _quadsData[season];
    if (!qd?.games?.[teamKey]) return "";
    const cols = { 1: [], 2: [], 3: [], 4: [] };
    for (const g of games) {
        if (g.result !== "W" && g.result !== "L") continue;
        const q = quadOfGame(season, teamKey, g) || pickerRecentQuad(season, teamKey, g);
        if (cols[q]) cols[q].push(g);
    }
    const fmtDate = iso => new Date(iso).toLocaleDateString("en-US", { month: "2-digit", day: "2-digit" });   // "11/18"
    const mode = pickerShowMode();
    const value = g => {
        const t = g.opp.key ? qd.teams?.[g.opp.key] : null;
        if (mode === "bpi") return t?.bpi == null ? "—" : (t.bpi > 0 ? "+" : t.bpi < 0 ? "−" : "") + Math.abs(t.bpi).toFixed(1);
        if (mode === "sor") return t?.sor == null ? "—" : `#${t.sor}`;
        if (mode === "record") { const r = records?.byId?.[g.opp.id]; return r ? `${r.wins}-${r.losses}` : "—"; }
        return `${g.us}-${g.them}`;
    };
    const item = g => {
        const name = g.opp.key ? shortTeamName(g.opp.key) : g.opp.name || "?";
        const logo = g.opp.key
            ? `<img class="records-opp-logo records-logo" data-team="${esc(g.opp.key)}" data-espn="${g.opp.id}" alt="">`
            : logoFillerHtml("records-opp-logo", name, "");
        const rank = g.opp.key ? qd.teams?.[g.opp.key]?.rank : null;
        const star = g.result === "W" && markOfGame(season, teamKey, g)?.star ? `<span class="rg-star">★</span>` : "";
        return `<li class="rgq-game ${g.result === "W" ? "ws-win" : "ws-loss"}">`
            + `<span class="rgq-date">${fmtDate(g.date)}</span><span class="ws-opp-site">${g.site === "H" ? "vs" : g.site === "A" ? "@" : "N"}</span>${logo}`
            + `<span class="rgq-name">${esc(name)}</span>${rank ? `<span class="rgq-rank">${rank}</span>` : ""}`
            + `<span class="rgq-score">${star}${value(g)}</span></li>`;
    };
    return `<div class="rg-quad-cols">${[1, 2, 3, 4].map(q => {
        const list = cols[q];
        const w = list.filter(g => g.result === "W"), l = list.filter(g => g.result === "L");
        return `<div class="rgq-col"><div class="rgq-head"><b>Q${q}</b><span>${w.length}-${l.length}</span></div>`
            + (list.length ? `<ul>${[...w, ...l].map(item).join("")}</ul>` : `<div class="rgq-none">No games</div>`) + `</div>`;
    }).join("")}</div>`;
}

// Ranking Tool game lists show the next RG_TOOL_UPCOMING unplayed games; "Show N more" reveals the full
// schedule (Results included).
const RG_TOOL_UPCOMING = 4;

// One team's games: split summary + one line per game (completed, live, then upcoming).
// opts.tool (Ranking Tool rows, toggleTeamGames()): no split summary; the Q1–Q4 columns, then the next RG_TOOL_UPCOMING games under
// "Upcoming"; "Show N more" reveals the full schedule: Results (played games) above, all of Upcoming.
// With no upcoming games (season over) Results show from the start.
function buildTeamGamesHtml(sched, teamId, records, season, opts = {}) {
    const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const games = sched.games;
    if (!games.length) return `<div class="records-games-msg">No games listed by ESPN.</div>`;
    const s = summarizeGames(games, { teamId, records });
    const wl = x => `${x.wins}-${x.losses}`;
    const split = (label, x, title = "") => x.wins + x.losses
        ? `<span class="records-split"${title ? ` title="${title}"` : ""}>${label} <b>${wl(x)}</b></span>` : "";
    const summary = [
        split("Conf", s.conf),
    ].filter(Boolean).join("");
    const fmtDate = iso => new Date(iso).toLocaleDateString([], { month: "short", day: "numeric" });
    // Quadrant tag per game (only when per-game quads exist for this season; see fetchQuads()).
    const teamKey = espnTeamKey(teamId);
    const qd = _quadsData[season];
    const showQuads = !!(teamKey && qd?.games?.[teamKey]);
    const showMarks = !!(teamKey && qd?.marks?.[teamKey]);
    const quadTip = qd ? (qd.source === "net" ? "NET quadrant" : "BPI quadrant (unofficial)") : "";
    // Ranking Tool: the opponent's current NET / BPI rank (what sets the quad) right of the quad tag: "Q4 – 230".
    const oppQuadRank = (g, dash = "") => {
        const r = opts.tool && g.opp.key ? qd?.teams?.[g.opp.key]?.rank : null;
        return r ? `<span class="rgq-rank">${dash}${r}</span>` : "";
    };
    const line = g => {
        const site = g.site === "H" ? "vs" : g.site === "A" ? "@" : "N";
        const quad = showQuads ? quadOfGame(season, teamKey, g) : null;
        // Always emit the quad cell (empty when there's no data) so every team's list has the same columns.
        const quadCell = `<td class="rg-quad">${quad ? `<span class="rg-quad-tag rg-q${quad}" title="${quadTip}">Q${quad}</span>` : ""}${quad ? oppQuadRank(g, "– ") : oppQuadRank(g)}</td>`;
        // Wins: ★ on star wins + the win quality; losses: the severity (resumeMarks()); same always-present cell.
        const mark = showMarks && g.result ? markOfGame(season, teamKey, g) : null;
        const markCell = `<td class="rg-mark">${mark?.qual != null
            ? `${mark.star ? `<span class="rg-star" title="${esc(STAR_TIP)}">★</span>` : ""}<span class="rg-win${winClass(mark.qual)}" title="Win quality">${sevText(mark.qual)}</span>`
            : mark?.star ? `<span class="rg-star" title="${esc(STAR_TIP)}">★</span>`
            : mark?.sev != null ? `<span class="rg-sev${sevClass(mark.sev)}" title="Loss severity">${sevText(mark.sev)}</span>` : ""}</td>`;
        const logo = g.opp.key
            ? `<img class="records-games-logo records-logo" data-team="${esc(g.opp.key)}" data-espn="${g.opp.id}" alt="">`
            : oppLogoSrc(g.opp) ? `<img class="records-games-logo" src="${esc(oppLogoSrc(g.opp))}" data-filler="${esc(g.opp.name)}" alt="">`
            : logoFillerHtml("records-games-logo", g.opp.name);
        const name = g.opp.key ? conferenceDisplayName(g.opp.key) : g.opp.name;
        const oppRec = records.byId[g.opp.id];
        const nonD1 = oppRec ? "" : `<span class="records-tag">non-D1</span>`;
        const recTag = oppRec ? `<span class="rg-opp-rec">(${oppRec.wins}-${oppRec.losses})</span>` : "";
        let res;
        if (g.result) res = `<span class="${g.result === "W" ? "delta-up" : "delta-down"}">${g.result}</span> ${g.us}-${g.them}`;
        else if (g.state === "in") res = `<span class="records-live">Live</span> ${g.us ?? ""}-${g.them ?? ""}`;
        else res = `<span class="records-upcoming">${esc(g.status.replace(/^\d+\/\d+\s*-\s*/, ""))}</span>`;
        return `<tr class="${g.result ? "" : "records-game-pending"}">
            <td class="rg-date">${fmtDate(g.date)}</td>
            <td class="rg-site" title="${g.site === "N" ? "Neutral site" : g.site === "H" ? "Home" : "Away"}">${site}</td>
            <td class="rg-opp">${logo}${g.oppRank ? `<span class="rg-rank" title="AP rank at game time">${g.oppRank}</span>` : ""}${g.oppSeed ? `<span class="rg-rank" title="Seed">(${g.oppSeed})</span>` : ""}${esc(name)}${recTag}${nonD1}</td>${quadCell}${markCell}
            <td class="rg-res">${res}</td>
            <td class="rg-note">${esc(g.note)}${g.postseason && !g.note ? "Postseason" : ""}</td>
        </tr>`;
    };
    const stale = sched.stale ? `<span class="records-note"> · couldn't refresh (${esc(sched.stale)})</span>` : "";
    const gamesTable = rows => `<table class="records-games-table"><colgroup><col class="rg-c-date"><col class="rg-c-site"><col class="rg-c-opp"><col class="rg-c-quad"><col class="rg-c-mark"><col class="rg-c-res"><col class="rg-c-note"></colgroup><tbody>${rows}</tbody></table>`;
    if (!opts.tool) {
        return `<div class="records-games">
        <div class="records-splits">${summary}${stale}</div>
        ${gamesTable(games.map(line).join(""))}
    </div>`;
    }

    // Ranking Tool: Q1–Q4 columns, then Results and Upcoming (no key-numbers header since 2026-12-05).
    const played = games.filter(g => g.result || g.state === "in");
    const upcoming = games.filter(g => !g.result && g.state !== "in");
    const section = (label, n) => `<tr class="rg-section"><td colspan="7">${label}${n ? `<span class="rg-section-n">${n}</span>` : ""}</td></tr>`;
    const hide = html => html.replace(/<tr class="/g, '<tr class="rg-more ');
    const hideResults = upcoming.length > 0;
    const results = played.length ? section("Results", played.length) + played.map(line).join("") : "";
    const more = (hideResults ? played.length : 0) + Math.max(0, upcoming.length - RG_TOOL_UPCOMING);
    const rows = (hideResults ? hide(results) : results)
        + (upcoming.length ? section("Upcoming", upcoming.length)
            + upcoming.map((g, i) => i < RG_TOOL_UPCOMING ? line(g) : hide(line(g))).join("") : "")
        + (more > 0 ? `<tr class="rg-more-row"><td colspan="7"><button type="button" class="rg-more-btn" data-n="${more}">Show ${more} more</button></td></tr>` : "");
    const quadCols = teamKey ? quadColumnsHtml(games, season, teamKey, records) : "";
    return `<div class="records-games rg-tool">
        ${stale ? `<div class="records-splits">${stale}</div>` : ""}${quadCols}${gamesTable(rows)}
    </div>`;
}

// Right-aligned note in the Records title: "ESPN 2:15 AM" (date added if the data
// isn't from today), "ESPN · final" for past seasons.
function recordsNoteHtml(currentYear, data) {
    const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const isCurrentSeason = Number(currentYear) >= Math.max(...getSortedTabs().map(t => Number(t.dataset.year)));
    let note = "ESPN";
    if (data) {
        const at = new Date(data.at);
        const t = at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
        const today = at.toDateString() === new Date().toDateString();
        note += isCurrentSeason
            ? ` ${today ? t : `${at.toLocaleDateString([], { month: "short", day: "numeric" })}, ${t}`}`
            : " · final";
        if (data.stale) note += ` · couldn't refresh (${esc(data.stale)})`;
    }
    const qd = _quadsData[currentYear];
    if (qd?.error) note += ` · quads unavailable (${esc(qd.error)})`;
    return note;
}

const RECORDS_NAME_MAX = 17;   // longest display name kept as is ("Mississippi State")
// apPoll = teamApPoll(weekId): the default list's AP poll (undefined while loading, null if none).
function buildRecordsTableHtml(currentYear, weekId, weekLabel, votesLabel, data, error, apPoll) {
    const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    // Quad columns after Conf when the season has NET / quad data (fetchQuads()): NET rank
    // ESPN SOR + SOS ranks (from quads-YEAR.json, RESUME_FROM_SEASON onwards; left of the
    // line after Conf), then NET rank (once NET is out), then ESPN BPI score + offense +
    // defense (when quads-YEAR.json exists), then Q1–Q4.
    const quadSrc = quadsAvailable(currentYear);
    const qd = _quadsData[currentYear];
    const showNet = quadSrc === "net";
    const showBpi = !!quadSrc && !!QUAD_FILES[currentYear]?.quads;
    const showResume = showBpi && Number(currentYear) >= RESUME_FROM_SEASON;
    // W (best win) + L (worst loss) after Q1–Q4 (resumeMarks(); needs quads-YEAR.json's games).
    const showMarks = showBpi;
    const COLS = 6 + (quadSrc ? 4 : 0) + (showNet ? 1 : 0) + (showBpi ? 3 : 0) + (showResume ? 2 : 0) + (showMarks ? 2 : 0);
    const quadTip = quadSrc === "net" ? "Quadrant record" : "Quadrant record (BPI, unofficial)";
    const bpiCols = [
        ["bpi", "BPI", "Pts above avg D1 team per 70 poss."],
        ["off", "Off", "BPI offense"],
        ["def", "Def", "BPI defense"],
    ];
    const resumeCols = [
        ["sor", "SOR", "Strength of Record rank"],
        ["sos", "SOS", "Strength of Schedule rank"],
    ];
    const quadHead = quadSrc
        ? (showResume ? resumeCols.map(([k, l, tip]) =>
                `<th class="records-resume-col${k === "sos" ? " records-sos-col" : ""}" title="${tip}">${l}</th>`).join("") : "")
            + (showNet ? `<th title="NET rank">NET</th>` : "")
            + (showBpi ? bpiCols.map(([, l, tip]) => `<th class="records-bpi-col" title="${tip}">${l}</th>`).join("") : "")
            + [1, 2, 3, 4].map(q =>
                `<th class="records-quad-col${q === 1 ? " records-q1-col" : ""}${q === 4 ? " records-q4-col" : ""}" title="${quadTip}">Q${q}</th>`).join("")
            + (showMarks ? resumeMarkHeads() : "") : "";

    const head = `<colgroup>
        <col style="width:28px"><col style="width:26px"><col>
        <col style="width:52px"><col style="width:44px"><col style="width:52px">
        ${showResume ? "<col style=\"width:40px\">".repeat(2) : ""}${showNet ? `<col style="width:38px">` : ""}${showBpi ? "<col style=\"width:42px\">".repeat(3) : ""}
        ${quadSrc ? "<col style=\"width:40px\">".repeat(4) : ""}${showMarks ? `<col style="width:32px"><col style="width:76px">` : ""}
    </colgroup><thead><tr>
        <th>#</th><th></th><th class="team-col">Team</th>
        <th>W-L</th><th>Pct</th><th>Conf</th>${quadHead}
    </tr></thead>`;
    const quadCells = key => {
        if (!quadSrc) return "";
        const t = qd?.teams?.[(CONFERENCE_DATA.aliases || {})[key] || key];
        const blank = qd ? "—" : "…";
        const num = v => v == null ? blank : (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(1);
        return (showResume ? resumeCols.map(([k]) =>
                `<td class="records-resume${k === "sos" ? " records-sos" : ""}">${t?.[k] ?? blank}</td>`).join("") : "")
            + (showNet ? `<td class="records-quad-rank">${t?.rank ?? blank}</td>` : "")
            + (showBpi ? bpiCols.map(([k]) =>
                `<td class="records-bpi${k === "bpi" ? " records-bpi-main" : ""}">${num(t?.[k])}</td>`).join("") : "")
            + `${[1, 2, 3, 4].map(q =>
            `<td class="records-quad${q === 1 ? " records-q1" : ""}${q === 4 ? " records-q4" : ""}">${t ? esc(t[`q${q}`]) : blank}</td>`).join("")}`
            + (showMarks ? resumeMarkCells(t, qd, blank) : "");
    };

    if (!data) {
        const msg = error
            ? `Couldn't load records from ESPN (${esc(error)}). <span class="records-retry">Retry</span>`
            : "Loading";
        return `${head}<tbody><tr><td colspan="${COLS}" class="records-msg">${msg}</td></tr></tbody>`;
    }

    const keyOf = id => espnTeamKey(id);
    const pct = r => r.pct === null ? "—" : r.pct.toFixed(3).replace(/^0/, "");
    const row = (num, team, id, extraCls = "") => {
        const r = id ? data.byId[id] : null;
        const key = team || (id && keyOf(id)) || null;
        const fullName = key ? conferenceDisplayName(key) : r?.name || "?";
        // Long names (mostly low-major schools in All) would widen the Team column past what
        // the poll teams need: use ESPN's short name instead, full name on hover.
        const name = fullName.length > RECORDS_NAME_MAX && r?.name && r.name.length < fullName.length ? r.name : fullName;
        const logo = key
            ? `<img class="logo-sm records-logo" data-team="${esc(key)}"${id ? ` data-espn="${id}"` : ""} alt="">`
            : id ? `<img class="logo-sm" src="${espnLogoUrl(id)}" data-filler="${esc(name)}" alt="">` : "";
        const cells = (r
            ? `<td class="records-wl">${r.wins}-${r.losses}</td><td>${pct(r)}</td><td>${esc(r.confRecord || "—")}</td>`
            : `<td colspan="3" class="records-missing">${id ? "Not in ESPN's standings" : "No ESPN ID"}</td>`)
            + quadCells(key);
        const cls = [extraCls, r ? "records-team-row" : ""].filter(Boolean).join(" ");
        return `<tr${cls ? ` class="${cls}"` : ""}${r ? ` data-espn="${id}"` : ""}><td>${num}</td><td>${logo}</td>
            <td class="team-col"${name !== fullName ? ` title="${esc(fullName)}"` : ""}>${esc(name)}</td>${cells}</tr>`;
    };

    // Dropdown above the table: "Week WW AP Votes" (default, value "") then the conferences.
    // Our conferences for 2025+ (same as Shift+K); ESPN's grouping for earlier seasons.
    const ours = conferenceTable(currentYear);
    const groups = ours
        ? Object.entries(ours).map(([name, teams]) => ({ name, members: teams.map(t => [t, espnIdFor(t)]) }))
        : data.confs.map(c => ({ name: c.name, members: c.ids.map(id => [keyOf(id), id]) }));
    groups.sort((a, b) => a.name.localeCompare(b.name));
    const pick = (_recordsConf && groups.find(g => g.name === _recordsConf)) || null;   // null = votes
    // A button + a short scrolling list (a native <select>'s open list can't be height-limited),
    // wired by initRecordsConfDropdown().
    const opts = [{ value: "", label: votesLabel, g: null }, ...groups.map(g => ({ value: g.name, label: g.name, g }))];
    const caption = `<caption class="records-conf-caption"><span class="records-conf-dd">`
        + `<button type="button" class="settings-select records-conf-btn" aria-haspopup="listbox" aria-expanded="false">${esc(pick ? pick.name : votesLabel)}</button>`
        + `<span class="records-conf-list" role="listbox" aria-label="Teams" hidden>${opts.map(o =>
            `<button type="button" role="option" class="records-conf-opt${o.g === pick ? " active" : ""}" data-conf="${esc(o.value)}"`
            + ` aria-selected="${o.g === pick}">${esc(o.label)}</button>`).join("")}</span></span></caption>`;

    let body = "";
    if (!pick) {
        // The week's AP poll (teamApPoll()): top 25, then others receiving votes by points.
        const rows = apPoll?.rows || [];
        if (apPoll === undefined) body = `<tr><td colspan="${COLS}" class="records-msg">Loading</td></tr>`;
        else if (!rows.length) body = `<tr><td colspan="${COLS}" class="records-msg">No AP poll for ${esc(weekLabel)}.</td></tr>`;
        rows.forEach(({ key, id }, i) => {
            body += row(i + 1, key, id, i === 24 && rows.length > 25 ? "records-t25-end" : "");
        });
    } else {
        const confPct = r => {
            const m = /^(\d+)-(\d+)/.exec(r?.confRecord || "");
            return m && +m[1] + +m[2] ? +m[1] / (+m[1] + +m[2]) : -1;
        };
        const members = pick.members.slice().sort(([, a], [, b]) => {
            const ra = data.byId[a], rb = data.byId[b];
            return (confPct(rb) - confPct(ra)) || ((rb?.pct ?? -1) - (ra?.pct ?? -1))
                || ((rb?.wins ?? 0) - (ra?.wins ?? 0));
        });
        members.forEach(([team, id], i) => {
            body += row(i + 1, team, id);
        });
    }
    return `${caption}${head}<tbody>${body}</tbody>`;
}

// Team Stats dropdown (buildRecordsTableHtml's caption): the button opens a short scrolling list;
// picking an entry calls onPick(name) ("" = the votes list). Outside click / Escape closes it. Keyboard (list open,
// or button focused): typing letters jumps to the first entry starting with them (typed within
// RECORDS_CONF_TYPE_MS of each other they build up, e.g. "big" → Big 12), ↑/↓ move, Enter picks.
const RECORDS_CONF_TYPE_MS = 800;
function initRecordsConfDropdown(table, onPick) {
    const btn = table.querySelector(".records-conf-btn");
    const list = table.querySelector(".records-conf-list");
    if (!btn || !list) return;
    const opts = [...list.querySelectorAll(".records-conf-opt")];
    let typed = "", typedAt = 0;
    const current = () => list.querySelector(".records-conf-opt.kb") || list.querySelector(".records-conf-opt.active");
    // Keyboard highlight; scrolls only the list, never the window.
    const mark = o => {
        if (!o) return;
        opts.forEach(x => x.classList.toggle("kb", x === o));
        if (o.offsetTop < list.scrollTop) list.scrollTop = o.offsetTop;
        else if (o.offsetTop + o.offsetHeight > list.scrollTop + list.clientHeight)
            list.scrollTop = o.offsetTop + o.offsetHeight - list.clientHeight;
    };
    const outside = e => { if (!e.target.closest(".records-conf-dd")) close(); };
    const key = e => {
        if (e.metaKey || e.ctrlKey || e.altKey) return;
        let handled = true;
        if (e.key === "Escape") { close(); btn.focus(); }
        else if (e.key === "Enter") { const o = current(); close(); if (o && !o.classList.contains("active")) onPick(o.dataset.conf); }
        else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            const i = opts.indexOf(current());
            mark(opts[Math.max(0, Math.min(opts.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))]);
        } else if (e.key.length === 1 && (e.key !== " " || typed)) {
            const now = Date.now();
            typed = (now - typedAt < RECORDS_CONF_TYPE_MS ? typed : "") + e.key.toLowerCase();
            typedAt = now;
            const starts = q => opts.filter(o => o.textContent.toLowerCase().startsWith(q));
            // Repeating one letter cycles through the conferences starting with it.
            const same = typed.length > 1 && [...typed].every(c => c === typed[0]);
            const hits = starts(typed);
            if (hits.length) mark(hits[0]);
            else if (same) {
                const pool = starts(typed[0]);
                if (pool.length) mark(pool[(pool.indexOf(current()) + 1) % pool.length]);
            }
        } else handled = false;
        if (handled) { e.preventDefault(); e.stopPropagation(); }
    };
    const close = () => {
        list.hidden = true;
        opts.forEach(x => x.classList.remove("kb"));
        btn.setAttribute("aria-expanded", "false");
        document.removeEventListener("pointerdown", outside, true);
        document.removeEventListener("keydown", key, true);
    };
    const open = () => {
        list.hidden = false;
        btn.setAttribute("aria-expanded", "true");
        typed = "";
        const cur = list.querySelector(".records-conf-opt.active");
        if (cur) list.scrollTop = cur.offsetTop - (list.clientHeight - cur.offsetHeight) / 2;
        document.addEventListener("pointerdown", outside, true);
        document.addEventListener("keydown", key, true);
    };
    btn.addEventListener("click", () => { if (list.hidden) open(); else close(); });
    // Button focused, list closed: a letter or ↑/↓ opens the list and acts on the key.
    btn.addEventListener("keydown", e => {
        if (!list.hidden || e.metaKey || e.ctrlKey || e.altKey) return;
        if ((e.key.length === 1 && e.key !== " ") || e.key === "ArrowDown" || e.key === "ArrowUp") {
            open();
            key(e);
        }
    });
    list.addEventListener("click", e => {
        const o = e.target.closest(".records-conf-opt");
        if (!o) return;
        close();
        if (!o.classList.contains("active")) onPick(o.dataset.conf);
    });
}

// ── Records › Picker ────────────────────────────────────────────────────────
// The viewer's own list of teams for a Top 25: it starts empty; the search above the table
// (initPickerSearch()) adds a team at the bottom, a row's ✕ removes it, and rows drag into order.
// Search results rank by eligibility = average of three ranks among D1 teams: ESPN SOR rank
// (quads-YEAR.json), BPI rank (by BPI score, quads-YEAR.json) and W-L rank (ESPN standings win %,
// then more wins, then fewer losses); lower is better, ties by SOR then BPI. Current season only,
// from RESUME_FROM_SEASON (needs SOR). The # column is positional: dragging moves the team, the
// numbers stay put. The list is saved per viewer in localStorage for the poll it's being picked
// for (next Monday 10 AM ET deadline, pickerPollKey()); a new week starts from the last saved list
// until a change saves it under the new week. Clear in the title note empties it.
// Last PICKER_GAMES games (wins and losses): fetchQuads()' completed games (live results included), as Week Stats Games chips. With more games than fit, trimPickerGames() drops
// non-D1 wins, then Q4 wins, then Q3 wins (oldest first in each), then the oldest games left.
const PICKER_GAMES = 4;
const PICKER_SEARCH_MAX = 8;    // search results shown at once
const PICKER_SUGGEST = 50;      // "Show Suggested": the most eligible teams not on the list
let _pickerSuggest = false;     // Suggested section shown (title note's Show / Hide Suggested)
let _pickerSearchRefocus = false, _pickerSearchText = "";   // search focus + text to restore after a re-render
// What the Recent Games chips show after the opponent logo (switch "Score BPI SOR Record Quad" in the column header):
// the game score, the opponent's current BPI rating, SOR rank or W-L, or the game's quadrant. It also picks the
// value at the right of each game in the expanded rows' Q1–Q4 columns (quadColumnsHtml()), in place of the score.
// Saved per viewer in localStorage pickerShow.
const PICKER_SHOW = [["score", "Score"], ["bpi", "BPI"], ["sor", "SOR"], ["record", "Record"], ["quad", "Quad"]];
function pickerShowMode() {
    try { const v = localStorage.getItem("pickerShow"); if (PICKER_SHOW.some(([k]) => k === v)) return v; } catch { }
    return "score";
}
function setPickerShowMode(v) { try { localStorage.setItem("pickerShow", v); } catch { } }
let _pickerSuppressClickUntil = 0;

function pickerAvailable(season) {
    if (!quadsAvailable(season) || !QUAD_FILES[season]?.quads || Number(season) < RESUME_FROM_SEASON) return false;
    return Number(season) >= Math.max(...getSortedTabs().map(t => Number(t.dataset.year)));
}

// "YYYY-MM-DD" of the next poll deadline (Mondays 10 AM ET).
function pickerPollKey() {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
        timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
        weekday: "short", hour: "numeric", hourCycle: "h23",
    }).formatToParts(new Date()).map(x => [x.type, x.value]));
    const dow = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday);
    let add = (8 - dow) % 7;
    if (add === 0 && Number(p.hour) >= 10) add = 7;
    return new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day) + add)).toISOString().slice(0, 10);
}
// Saved lists use the pickerTeams: prefix. pickerOrder: keys hold the old pre-filled 100-team orders
// and are ignored (deleted on the next save).
function pickerStorageKey(season) { return `pickerTeams:${season}:${pickerPollKey()}`; }
// This poll's saved list (team keys, in order), else the newest one saved for an earlier poll of
// the same season (so a list carries into the next week until a change saves it under the new key).
// [] when nothing is saved.
function pickerSavedOrder(season) {
    try {
        const k = pickerStorageKey(season);
        let raw = localStorage.getItem(k);
        if (raw == null) {
            const prefix = `pickerTeams:${season}:`;
            const prev = Object.keys(localStorage).filter(x => x.startsWith(prefix) && x < k).sort().pop();
            raw = prev ? localStorage.getItem(prev) : null;
        }
        const v = JSON.parse(raw || "null");
        return Array.isArray(v) ? v.filter(x => typeof x === "string") : [];
    } catch { return []; }
}
// `tiers` (pickerSavedTiers() shape) is saved too when given; Clear (keys = null) removes the tiers.
function pickerSaveOrder(season, keys, tiers) {
    try {
        const k = pickerStorageKey(season);
        if (!keys || (tiers && !tiers.length)) localStorage.removeItem(`pickerTiers:${season}`);
        else if (tiers) localStorage.setItem(`pickerTiers:${season}`, JSON.stringify(tiers));
        // Drop lists saved for earlier polls (a save replaces a carried-over list;
        // Clear, keys = null, removes every saved list so nothing carries back in).
        Object.keys(localStorage).filter(x => (x.startsWith("pickerTeams:") || x.startsWith("pickerOrder:")) && x !== k)
            .forEach(x => localStorage.removeItem(x));
        if (keys) localStorage.setItem(k, JSON.stringify(keys));
        else localStorage.removeItem(k);
    } catch { /* storage unavailable: the list just isn't remembered */ }
}

// ── Tiers of the Ranking Tool list ──
// [[at, name], …] in order: `at` = list index (0-based) of the tier's first team, name "" = "Tier N" by
// position. The first tier always starts at 0; a tier can be empty (same `at` as the next, or n).
// Saved per season (pickerTiers:YEAR), so they carry from week to week with the list.
const PICKER_TIERS_MAX = 6;
const PICKER_TIER_NAME_MAX = 24;
function pickerCleanTiers(v, n) {
    if (!Array.isArray(v)) return [];
    const out = v.filter(t => Array.isArray(t) && Number.isInteger(t[0]) && t[0] >= 0 && typeof t[1] === "string")
        .map(([at, name]) => [Math.min(at, n), name.slice(0, PICKER_TIER_NAME_MAX)])
        .sort((a, b) => a[0] - b[0]).slice(0, PICKER_TIERS_MAX);
    if (out.length) out[0][0] = 0;
    return out;
}
function pickerSavedTiers(season, n) {
    try { return pickerCleanTiers(JSON.parse(localStorage.getItem(`pickerTiers:${season}`) || "null"), n); } catch { return []; }
}
const pickerTierRange = (at, end) => end <= at ? "" : end - at === 1 ? `${at + 1}` : `${at + 1}–${end}`;
// The list as shown: {keys, tiers}, read from the table's rows (skip = a row being removed).
function pickerReadList(tbody, skip) {
    const keys = [], tiers = [];
    tbody.querySelectorAll("tr.tp-row, tr.tp-tier").forEach(tr => {
        if (tr === skip) return;
        if (tr.classList.contains("tp-tier")) tiers.push([keys.length, tr.querySelector("input").value.trim()]);
        else keys.push(tr.dataset.team);
    });
    if (tiers.length) tiers[0][0] = 0;
    return { keys, tiers };
}
// Rank range ("6–13") and default name ("Tier 2") of each tier header, for rows in this order.
function pickerLabelTiers(trs) {
    const heads = [];
    let n = 0;
    trs.forEach(tr => { if (tr.classList.contains("tp-tier")) heads.push([tr, n]); else n++; });
    heads.forEach(([tr, at], i) => {
        tr.querySelector("input").placeholder = `Tier ${i + 1}`;
        tr.querySelector(".tp-tier-range").textContent = pickerTierRange(at, heads[i + 1]?.[1] ?? n);
    });
}

// Every D1 team with SOR + BPI and ESPN standings, best eligibility first:
// [{key, id, r (standings), t (quads), sorRank, bpiRank, wlRank, score}].
function pickerCandidates(season, records) {
    const qd = _quadsData[season];
    if (!qd?.teams) return [];
    const list = [];
    Object.entries(qd.teams).forEach(([key, t]) => {
        if (t.sor == null || t.bpi == null) return;
        const id = espnIdFor(key);
        const r = id ? records.byId[id] : null;
        if (!r) return;
        const gp = r.wins + r.losses;
        list.push({ key, id, r, t, pct: gp ? r.wins / gp : 0, sorRank: t.sor });
    });
    // Competition ranking (1, 2, 2, 4) by cmp.
    const rankBy = (cmp, field) => {
        const s = list.slice().sort(cmp);
        s.forEach((x, i) => { x[field] = i && cmp(s[i - 1], x) === 0 ? s[i - 1][field] : i + 1; });
    };
    rankBy((a, b) => b.t.bpi - a.t.bpi, "bpiRank");
    rankBy((a, b) => (b.pct - a.pct) || (b.r.wins - a.r.wins) || (a.r.losses - b.r.losses), "wlRank");
    list.forEach(x => { x.score = (x.sorRank + x.bpiRank + x.wlRank) / 3; });
    list.sort((a, b) => (a.score - b.score) || (a.sorRank - b.sorRank) || (a.bpiRank - b.bpiRank));
    return list;
}

function pickerGames(season, key) {
    return trimPickerGames((_quadsData[season]?.played?.[key] || []).slice()
        .sort((a, b) => a.date.localeCompare(b.date)));
}
// Quad of a game finished since fetchQuads() last ran: the snapshot's own quad for it (it was listed
// as upcoming, same opponent, start within a day), else from the opponent's current rank, the site
// and the file's cutoffs. null for non-D1 or unranked opponents.
function pickerRecentQuad(season, key, g) {
    const qd = _quadsData[season];
    if (!g.opp.key) return null;
    const t = Date.parse(g.date);
    const up = (qd?.upcoming?.[key] || []).find(u => u.opp.id === g.opp.id && Math.abs(Date.parse(u.date) - t) < 864e5);
    if (up?.quad) return up.quad;
    return quadFor(qd?.teams?.[g.opp.key]?.rank, g.site, qd?.cutoffs);
}
// Picker cell cap: with more than PICKER_GAMES games (date order), drop non-D1 wins, then Q4 wins,
// then Q3 wins (oldest first within each), then the oldest games left. Keeps date order.
function trimPickerGames(games) {
    if (games.length <= PICKER_GAMES) return games;
    const prio = g => g.result !== "W" ? 3 : !g.opp.key ? 0 : g.quad === 4 ? 1 : g.quad === 3 ? 2 : 3;
    const drop = new Set(games.map((g, i) => ({ g, i, p: prio(g) }))
        .sort((a, b) => a.p - b.p || a.i - b.i)
        .slice(0, games.length - PICKER_GAMES).map(x => x.g));
    return games.filter(g => !drop.has(g));
}

// Fixed column widths (CSS table-layout: fixed, total = the table's 860px width in style.css), sized
// for the widest content (8 pips + "+N", "12-10", 17-char names; longer names wrap), so the window
// doesn't change width as teams are added or searched. Recent Games: PICKER_GAMES (4) × 69px chips + 3 × 4px gaps + padding.
function buildPickerTableHtml(season, data, error) {
    const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const qd = _quadsData[season];
    const COLS = 14;
    const quadTip = qd?.source === "net" ? "Quadrant record" : "Quadrant record (BPI, unofficial)";
    const head = `<colgroup>
        <col style="width:26px"><col style="width:28px"><col style="width:108px">
        <col style="width:40px"><col style="width:34px"><col style="width:44px">
        ${"<col style=\"width:38px\">".repeat(4)}<col style="width:52px"><col style="width:52px"><col style="width:300px"><col style="width:24px">
    </colgroup><thead><tr>
        <th>#</th><th></th><th class="team-col">Team</th><th>W-L</th>
        <th title="Strength of Record rank">SOR</th>
        <th title="Pts above avg D1 team per 70 poss.">BPI</th>
        ${[1, 2, 3, 4].map(q => `<th class="records-quad-col${q === 1 ? " records-q1-col" : ""}${q === 4 ? " records-q4-col" : ""}" title="${quadTip}">Q${q}</th>`).join("")}${resumeMarkHeads()}
        <th class="records-opps-col tp-wins-col">Recent Games<span class="tp-show-switch" role="group" aria-label="Recent games show">${PICKER_SHOW.map(([k, l]) =>
            `<button type="button" class="records-view${pickerShowMode() === k ? " active" : ""}" data-show="${k}" aria-pressed="${pickerShowMode() === k}">${l}</button>`).join("")}</span></th><th></th>
    </tr></thead>`;
    const msg = text => `${head}<tbody><tr><td colspan="${COLS}" class="records-msg">${text}</td></tr></tbody>`;
    if (!data) return msg(error ? `Couldn't load records from ESPN (${esc(error)}). <span class="records-retry">Retry</span>` : "Loading");
    if (qd?.error) return msg(`Couldn't load SOR / BPI (${esc(qd.error)}).`);
    if (!qd) return msg("Loading");

    const cands = pickerCandidates(season, data);
    if (!cands.length) return msg("No SOR / BPI data yet.");
    const byKey = new Map(cands.map(c => [c.key, c]));
    const order = pickerOrder(season, cands), tiers = pickerSavedTiers(season, order.length);
    // Team search above the table (initPickerSearch()): a text box + a short list of matches.
    // The box sits in its own <form class="input-form"> (see INPUT_FORM below): Safari AutoFill.
    const caption = `<caption class="records-conf-caption tp-search-caption"><form class="input-form"><span class="tp-search">`
        + `<input type="text" class="tp-search-input" placeholder="Add a team or paste a list…" aria-label="Add a team or paste a list"`
        + ` autocomplete="off" autocapitalize="off" spellcheck="false" role="combobox" aria-expanded="false" aria-autocomplete="list">`
        + `<span class="records-conf-list tp-search-list" role="listbox" aria-label="Teams" hidden></span></span></form></caption>`;
    const rankLabel = qd.source === "net" ? "NET" : "BPI";
    const num = v => (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(1);
    const show = pickerShowMode();
    // Chip value after the logo: score, the opponent's current BPI / W-L, or the game's quad ("—" for non-D1 or missing).
    const chipValue = g => {
        if (show === "bpi") { const b = g.opp.key ? qd.teams[g.opp.key]?.bpi : null; return b == null ? "—" : num(b); }
        if (show === "sor") { const r = g.opp.key ? qd.teams[g.opp.key]?.sor : null; return r == null ? "—" : `#${r}`; }
        if (show === "record") { const r = g.opp.key ? data.byId[g.opp.id] : null; return r ? `${r.wins}-${r.losses}` : "—"; }
        if (show === "quad") return g.quad ? `Q${g.quad}` : "—";
        return `${g.us}-${g.them}`;
    };
    const chip = g => {
        const siteWord = g.site === "H" ? "vs" : g.site === "A" ? "@" : "neutral vs";
        const name = g.opp.key ? conferenceDisplayName(g.opp.key) : g.opp.name || "?";
        const oppRank = g.opp.key ? qd.teams[g.opp.key]?.rank : null;
        const dateOnly = g.date.length <= 10;
        const day = new Date(dateOnly ? `${g.date}T12:00:00Z` : g.date)
            .toLocaleDateString([], { month: "short", day: "numeric", ...(dateOnly ? { timeZone: "UTC" } : {}) });
        const tip = esc(`${g.result} ${g.us}-${g.them} ${siteWord} ${name}${oppRank ? ` (${rankLabel} #${oppRank})` : g.opp.key ? "" : " (non-D1)"} · ${day}${g.quad ? ` · Q${g.quad}` : ""}${g.note ? ` · ${g.note}` : ""}`);
        const src = g.opp.key ? null : oppLogoSrc(g.opp) || (g.opp.id ? espnLogoUrl(g.opp.id) : null);
        const logo = g.opp.key
            ? `<img class="records-opp-logo records-logo" data-team="${esc(g.opp.key)}" data-espn="${g.opp.id}" alt="">`
            : src ? `<img class="records-opp-logo" src="${esc(src)}" data-filler="${esc(name)}" alt="">`
            : logoFillerHtml("records-opp-logo", name, "");
        // Three-digit scores ("110-100") get a tighter label so they stay inside the 69px chip.
        const value = chipValue(g);
        return `<span class="ws-opp ${g.result === "W" ? "ws-win" : "ws-loss"}"${g.opp.key ? ` data-team="${esc(g.opp.key)}"` : ""} title="${tip}"><span class="ws-opp-site">${g.site === "H" ? "vs" : g.site === "A" ? "@" : "N"}</span>${logo}<span class="ws-opp-score${value.length >= 7 ? " tp-long" : ""}">${value}</span></span>`;
    };
    // One team row: listed (tp-row: drag handle, #, ✕) or suggested (tp-suggest-row: no #, + to add).
    const row = (c, i, suggested) => {
        const fullName = conferenceDisplayName(c.key);
        const name = fullName.length > RECORDS_NAME_MAX && c.r.name && c.r.name.length < fullName.length ? c.r.name : fullName;
        const games = pickerGames(season, c.key);
        const h = suggested ? "" : " tp-handle";
        // A thin rule after every 5th team (tp-five), the #25 line after the list's 25th (positional; initPickerDrag() moves both).
        const line = !suggested && i === 24 ? " records-t25-end" : i % 5 === 4 ? " tp-five" : "";
        return `<tr class="${suggested ? "tp-suggest-row" : "tp-row"} records-team-row${line}" data-team="${esc(c.key)}" data-espn="${c.id}">
            <td class="tp-num${h}">${suggested ? "" : i + 1}${!suggested && tiers.length && tiers.length < PICKER_TIERS_MAX
                ? `<button type="button" class="tp-tier-add" aria-label="New tier starting at ${esc(fullName)}">+</button>` : ""}</td>
            <td class="${h.trim()}"><img class="logo-sm records-logo" data-team="${esc(c.key)}" data-espn="${c.id}" alt=""></td>
            <td class="team-col${h}">${esc(name)}</td>
            <td class="records-wl">${c.r.wins}-${c.r.losses}</td>
            <td class="records-resume">${c.sorRank}</td>
            <td class="records-bpi records-bpi-main" title="BPI #${c.bpiRank}">${num(c.t.bpi)}</td>
            ${[1, 2, 3, 4].map(q => `<td class="records-quad${q === 1 ? " records-q1" : ""}${q === 4 ? " records-q4" : ""}">${esc(c.t[`q${q}`] ?? "—")}</td>`).join("")}${resumeMarkCells(c.t, qd, "—")}
            <td class="ws-res tp-wins">${games.length ? `<div class="ws-res-list">${games.map(chip).join("")}</div>` : `<span class="records-opps-msg">—</span>`}</td>
            <td class="tp-remove-cell">${suggested
                ? `<button type="button" class="tp-remove tp-add" aria-label="Add ${esc(fullName)}">+</button>`
                : `<button type="button" class="tp-remove" aria-label="Remove ${esc(fullName)}">✕</button>`}</td>
        </tr>`;
    };
    // Tier headers sit between the team rows; dragging a team past one changes its tier.
    const tierRow = ([at, name], t) => `<tr class="tp-tier"><td colspan="${COLS}" class="tp-handle"><form class="input-form"><input type="text" class="tp-tier-name" value="${esc(name)}"`
        + ` placeholder="Tier ${t + 1}" maxlength="${PICKER_TIER_NAME_MAX}" aria-label="Tier name" autocomplete="off" spellcheck="false"></form>`
        + `<span class="tp-tier-range">${pickerTierRange(at, tiers[t + 1]?.[0] ?? order.length)}</span>`
        + `<button type="button" class="tp-remove tp-tier-remove" aria-label="Remove tier">✕</button></td></tr>`;
    const tierRows = i => tiers.map((t, k) => t[0] === i ? tierRow(t, k) : "").join("");
    const body = order.length ? order.map((k, i) => tierRows(i) + row(byKey.get(k), i, false)).join("") + tierRows(order.length)
        : `<tr><td colspan="${COLS}" class="records-msg">No teams yet. Search above to add one.</td></tr>`;
    // Suggested: the PICKER_SUGGEST most eligible teams not already on the list (so none of its top 25),
    // under a "Suggested" label with a Hide button; closed, a "Show suggested teams" button (.tp-suggest-btn).
    const listed = new Set(order);
    const suggest = _pickerSuggest
        ? `<tbody class="tp-suggest-body"><tr class="tp-suggest-head"><td colspan="${COLS}">Suggested<button type="button" class="tp-suggest-btn tp-suggest-hide">Hide</button></td></tr>${cands
            .filter(c => !listed.has(c.key)).slice(0, PICKER_SUGGEST).map((c, i) => row(c, i, true)).join("")}</tbody>`
        : `<tbody class="tp-suggest-toggle"><tr><td colspan="${COLS}"><button type="button" class="ws-rv-toggle tp-suggest-btn">Show suggested teams</button></td></tr></tbody>`;
    return `${caption}${head}<tbody class="tp-body">${body}</tbody>${suggest}`;
}

// Tool search (buildPickerTableHtml's caption): typing lists up to PICKER_SEARCH_MAX matching D1
// teams (name, ESPN short name, short name or alias; best match first, then eligibility). Teams
// already on the list show their spot and can't be picked. ↑/↓ move, Enter or a click adds the
// highlighted team (onAdd(key)); Escape clears the box (a second Escape closes the window).
// Team-name matching shared by the Tool search and list import: lowercase, accents and
// punctuation dropped, "&" → "and".
const pickerNorm = s => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
// [{c, i, names, squashed}] per candidate (eligibility order): display name, ESPN short name,
// short name, key and aliases, normalized (squashed = without spaces).
function pickerNamePool(cands) {
    const aliasesOf = {};
    Object.entries(CONFERENCE_DATA.aliases || {}).forEach(([a, k]) => { (aliasesOf[k] ||= []).push(a); });
    return cands.map((c, i) => {
        const names = [conferenceDisplayName(c.key), c.r.name, shortTeamName(c.key), c.key, ...(aliasesOf[c.key] || [])]
            .map(pickerNorm).filter(Boolean);
        return { c, i, names, squashed: names.map(n => n.replace(/ /g, "")) };
    });
}
// Search ranking: 0 = a name starts with q, 1 = a word starts with q, 2 = substring ignoring spaces.
function pickerMatchRank(p, q) {
    const sq = q.replace(/ /g, "");
    return p.names.some(n => n.startsWith(q)) ? 0
        : p.names.some(n => ` ${n}`.includes(` ${q}`)) ? 1
        : p.squashed.some(n => n.includes(sq)) ? 2 : -1;
}

// Pasted ballot → team keys in order. Handles numbered lists ("1. Duke", "#1 Duke", "1) Duke"),
// Share "Copy as text" ballots (records, ▲3 / NEW / vs consensus marks, header and footer lines),
// Reddit tables (| 1 | Duke | … |), mascots ("Duke Blue Devils"), and one comma-separated line.
// A line matches an exact name first (also with St. ↔ State / Saint), then its longest run of
// leading words that is an exact name, then a unique prefix (4+ letters). Several exact matches
// (e.g. "Miami") go to the most eligible team. Repeats keep their first spot.
// → {keys, misses (the unmatched lines, cleaned), count (lines that looked like teams)}.
function parsePickedTeams(text, pool) {
    let lines = String(text || "").split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length === 1 && (lines[0].match(/[,;]/g) || []).length >= 2) lines = lines[0].split(/[,;]/);
    const exact = new Map();   // normalized name → pool entries
    pool.forEach(p => new Set([...p.names, ...p.squashed]).forEach(n => {
        const a = exact.get(n);
        if (!a) exact.set(n, [p]); else if (!a.includes(p)) a.push(p);
    }));
    const lookup = q => {
        for (const v of [q, q.replace(/\bst\b/g, "state"), q.replace(/\bst\b/g, "saint"),
            q.replace(/\b(state|saint)\b/g, "st"), q.replace(/ /g, "")]) {
            const hit = exact.get(v);
            if (hit) return hit.reduce((a, b) => (b.i < a.i ? b : a)).c.key;
        }
        return null;
    };
    const clean = raw => {
        let l = raw;
        if (l.includes("|")) {
            // Table row: the first cell that isn't a number, a record or a separator.
            l = l.split("|").map(s => s.trim()).find(s => s && !/^[-:\s]+$/.test(s) && !/^[#\d\s.,()+\-–▲▼]+$/.test(s)) || "";
        }
        l = l.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")        // markdown links
            .replace(/[*_~`]+/g, "")
            .replace(/:[a-z0-9_-]+:/gi, " ")                  // Reddit flair
            .replace(/^\s*(?:#?\d+\s*[.):\-–]\s*|#?\d+\s+|[-•*]\s+)/, "") // leading rank or bullet
            .replace(/\((?:[^)]*\d[^)]*|new|nr)\)/gi, " ")     // (10-1), (12), (▲3), (NEW)
            .replace(/[▲▼↑↓]\s*\d*/g, " ")
            .replace(/[+−-]\s*\d+\s*vs\.?\s*consensus/gi, " ")
            .replace(/\b(?:NEW|NR|RV)\b/g, " ")
            .replace(/\s\d+\s*[-–]\s*\d+\b/g, " ")             // 10-1 records
            .replace(/(?:\s+[\d,.]+)+\s*$/, "");               // trailing points / votes
        return l.replace(/\s+/g, " ").trim();
    };
    const keys = [], misses = [];
    let count = 0;
    lines.forEach(raw => {
        if (/^\s*(?:dropped|made with|others receiving|looking in)\b/i.test(raw.replace(/[*_]/g, ""))) return;
        if (/^\s*\*\*[^*]+:[^*]*\*\*\s*$/.test(raw)) return;   // "**Name: Week 4 · 2026-27**"
        if (/^\s*\*\*\s*[^*]+ \(#\d+(?:–\d+)?\)\s*\*\*\s*$/.test(raw)) return;   // tier heading "**Contenders (#1–5)**"
        const line = clean(raw);
        const q = pickerNorm(line);
        if (!q || !/[a-z]/.test(q)) return;
        count++;
        let key = lookup(q);
        if (!key) {
            const words = q.split(" ");
            for (let n = words.length - 1; n >= 1 && !key; n--) key = lookup(words.slice(0, n).join(" "));
        }
        if (!key) {
            // Abbreviated words ("Mich St" → Michigan State): same word count, each a prefix; unique only.
            const qw = q.split(" ");
            const abbr = pool.filter(p => p.names.some(n => {
                const nw = n.split(" ");
                return nw.length === qw.length && nw.every((w, k) => w.startsWith(qw[k]));
            }));
            if (abbr.length === 1) key = abbr[0].c.key;
        }
        if (!key && q.length >= 4) {
            const pre = pool.filter(p => pickerMatchRank(p, q) === 0);
            if (pre.length === 1) key = pre[0].c.key;
        }
        if (!key && /^(?:rank|rk|team|school|record|points|pts|votes|first place votes)$/.test(q)) { count--; return; }
        if (!key) misses.push(line);
        else if (!keys.includes(key)) keys.push(key);
    });
    return { keys, misses, count };
}

// The note under the Tool search after a list import ("Added 24 teams. Not found: …"); null clears it.
// Lives in the kept search <caption>, so re-renders leave it alone.
function setPickerImportNote(table, text) {
    const cap = table.querySelector("caption.tp-search-caption");
    let note = cap?.querySelector(".tp-import-note");
    if (!text) { note?.remove(); return; }
    if (!cap) return;
    if (!note) {
        note = document.createElement("div");
        note.className = "tp-import-note";
        cap.appendChild(note);
    }
    note.innerHTML = "";
    note.append(text, Object.assign(document.createElement("button"), {
        type: "button", className: "tp-import-close", textContent: "✕",
        onclick: () => note.remove(),
    }));
    note.lastChild.setAttribute("aria-label", "Dismiss");
}

function initPickerSearch(table, season, data, onAdd, onImport) {
    const input = table.querySelector(".tp-search-input");
    const list = table.querySelector(".tp-search-list");
    if (!input || !list) return;
    // A box kept across re-renders (showSeasonRecords()) is already wired: just take the new state.
    if (input._tpSetState) { input._tpSetState(season, data, onAdd, onImport); return; }
    const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const norm = pickerNorm;
    // The pool is rebuilt only when the records or the quads data (pickerCandidates()' inputs) change.
    let cands = [], pool = [], poolData = null, poolQuads = null;
    input._tpSetState = (s, d, f, g) => {
        season = s; onAdd = f; onImport = g;
        if (d === poolData && _quadsData[s] === poolQuads) return;
        poolData = d; poolQuads = _quadsData[s];
        cands = pickerCandidates(season, d);
        pool = pickerNamePool(cands);
    };
    input._tpSetState(season, data, onAdd, onImport);
    let hits = [];
    const matches = q => pool.map(p => ({ p, r: pickerMatchRank(p, q) })).filter(x => x.r >= 0)
        .sort((a, b) => a.r - b.r || a.p.i - b.p.i).slice(0, PICKER_SEARCH_MAX).map(x => x.p.c);
    const opts = () => [...list.querySelectorAll(".tp-search-opt:not([disabled])")];
    const mark = o => {
        list.querySelectorAll(".tp-search-opt").forEach(x => x.classList.toggle("kb", x === o));
        // Scroll only the list, never the window.
        if (!o) return;
        if (o.offsetTop < list.scrollTop) list.scrollTop = o.offsetTop;
        else if (o.offsetTop + o.offsetHeight > list.scrollTop + list.clientHeight)
            list.scrollTop = o.offsetTop + o.offsetHeight - list.clientHeight;
    };
    const close = () => { list.hidden = true; input.setAttribute("aria-expanded", "false"); };
    const update = () => {
        const q = norm(input.value);
        if (!q) { close(); return; }
        const onList = pickerOrder(season, cands);
        hits = matches(q);
        list.innerHTML = hits.length ? hits.map(c => {
            const spot = onList.indexOf(c.key);
            return `<button type="button" role="option" class="records-conf-opt tp-search-opt" data-team="${esc(c.key)}"${spot >= 0 ? " disabled" : ""}>`
                + `<img class="logo-sm records-logo" data-team="${esc(c.key)}" data-espn="${c.id}" alt="">`
                + `<span class="tp-search-name">${esc(conferenceDisplayName(c.key))}</span>`
                + `<span class="tp-search-meta">${spot >= 0 ? `#${spot + 1}` : `${c.r.wins}-${c.r.losses}`}</span></button>`;
        }).join("") : `<span class="tp-search-none">No D1 team matches</span>`;
        initRecordsLogos(list);
        list.hidden = false;
        input.setAttribute("aria-expanded", "true");
        mark(opts()[0]);
    };
    const add = o => {
        if (!o || o.disabled) return;
        input.value = "";
        close();
        onAdd(o.dataset.team);
    };
    input.addEventListener("input", update);
    // A pasted list (several lines, or one line with 2+ commas) that names 2+ teams is imported
    // instead of searched. Read the clipboard here: a one-line box would drop the line breaks.
    input.addEventListener("paste", e => {
        const text = e.clipboardData?.getData("text/plain") || "";
        const multi = text.split(/\r?\n/).filter(l => l.trim()).length >= 2 || (text.match(/[,;]/g) || []).length >= 2;
        if (!multi || !onImport || !pool.length) return;
        const res = parsePickedTeams(text, pool);
        if (res.keys.length < 2) return;
        e.preventDefault();
        input.value = "";
        close();
        onImport(res);
    });
    input.addEventListener("focus", () => { if (input.value) update(); });
    input.addEventListener("blur", close);
    input.addEventListener("keydown", e => {
        if (e.key === "Escape") {
            if (!input.value && list.hidden) return;     // let Escape close the window
            input.value = "";
            close();
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            if (list.hidden) { update(); if (list.hidden) return; }
            const os = opts();
            const i = os.indexOf(list.querySelector(".tp-search-opt.kb"));
            mark(os[Math.max(0, Math.min(os.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))]);
        } else if (e.key === "Enter") {
            add(list.hidden ? null : list.querySelector(".tp-search-opt.kb"));
        } else return;
        e.preventDefault();
        e.stopPropagation();
    });
    // Keep focus in the box when a result is pressed, so blur doesn't close the list first.
    list.addEventListener("pointerdown", e => e.preventDefault());
    list.addEventListener("click", e => add(e.target.closest(".tp-search-opt")));
    if (_pickerSearchRefocus) {
        _pickerSearchRefocus = false;
        input.value = _pickerSearchText;
        input.focus({ preventScroll: true });
        update();
    }
}

// Drag-to-reorder for the Picker rows. Mouse: drag anywhere on a row; touch/pen: drag by the
// #, logo or name cells (touch-action: none there) so the rest of the row still scrolls.
// The DOM isn't touched until the drop: row geometry is measured once at pointer-down-and-move,
// then each frame (pointer moves are coalesced to one update per animation frame) only sets
// `transform`s: the dragged row follows the pointer and the rows it passes slide out of its way
// (CSS transition on .tp-drag-active rows). That keeps dragging off the layout / nth-child
// restyle path of a 100-row auto-layout table. A row takes a neighbour's slot once the pointer
// is PICKER_SWAP_AT (a quarter) of the way into it; moving back needs a quarter into the other
// row again, so rows don't flicker at the boundary. Positional bits (the # cells, the rule after
// every 5th team via .tp-five, the line after #25 via .records-t25-end; both box-shadows, since the
// table's collapsed borders don't follow transformed rows) follow the slots with paint-only changes.
// Tier headers (tr.tp-tier) are units too: they drag like a team (moving the tier line), and a team
// dragged past one changes tier. The first header stays on top. # counts team rows only.
// The line under the dragged row's own slot goes on the top of the row after it (.tp-five-above /
// .tp-t25-above), so it stays at the slot instead of following the pointer.
// Drop = one DOM reorder, then the dragged row settles into its slot. Near the window's
// top/bottom edge it autoscrolls. A row's open game list (records-games-row, from a click;
// toggleTeamGames()) moves with it as one unit.
const PICKER_SWAP_AT = 0.25;
const PICKER_SLIDE_MS = 140;
function initPickerDrag(tbody, season, onDrop) {
    const box = tbody.closest("#season-stats-box") || document.scrollingElement;
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    let drag = null;
    const rows = () => [...tbody.querySelectorAll("tr.tp-row, tr.tp-tier")];
    const gamesOf = tr => tr.nextElementSibling?.classList.contains("records-games-row") ? tr.nextElementSibling : null;
    const boxTop = () => box === document.scrollingElement ? 0 : box.getBoundingClientRect().top;
    // Pointer y in scroll-content coordinates, so autoscroll needs no re-measuring.
    const contentY = clientY => clientY - drag.boxTop + box.scrollTop;
    // Positional lines for a visual order; `floating` (the dragged unit, or null) hands its line to the next unit.
    const markLines = (order, floating) => {
        let n = 0;   // teams so far
        order.forEach((u, i) => {
            const prev = floating && !floating.tier && order[i - 1] === floating ? n - 1 : -1;
            const at = u.tier || u === floating ? -1 : n;
            u.tr.classList.toggle("tp-five", at >= 0 && at % 5 === 4 && at !== 24);
            u.tr.classList.toggle("records-t25-end", at === 24);
            u.tr.classList.toggle("tp-five-above", prev >= 0 && prev % 5 === 4 && prev !== 24);
            u.tr.classList.toggle("tp-t25-above", prev === 24);
            if (!u.tier) n++;
        });
    };
    // The # cell's text node only (the cell also holds the new-tier button).
    const setNums = order => {
        let n = 0;
        order.forEach(u => {
            if (u.tier) return;
            if (u.slot !== n) { u.slot = n; u.tr.firstElementChild.firstChild.nodeValue = n + 1; }
            n++;
        });
        if (order.some(u => u.tier)) pickerLabelTiers(order.map(u => u.tr));
    };
    const setTransform = (u, dy) => {
        if (u.dy === dy) return;
        u.dy = dy;
        const t = dy ? `translateY(${dy}px)` : "";
        for (const el of u.els) el.style.transform = t;
    };

    const start = () => {
        drag.boxTop = boxTop();
        const scroll = box.scrollTop;
        // One unit per team: its row plus an open game list. Tops/heights in content coordinates.
        let n = 0;
        drag.units = rows().map(tr => {
            const tier = tr.classList.contains("tp-tier");
            const els = [tr, gamesOf(tr)].filter(Boolean);
            const r0 = els[0].getBoundingClientRect(), r1 = els.at(-1).getBoundingClientRect();
            return { tr, els, top: r0.top - drag.boxTop + scroll, h: r1.bottom - r0.top, dy: 0, tier, slot: tier ? null : n++ };
        });
        drag.first = drag.units[0].tier ? 1 : 0;    // the first tier header stays put
        drag.unit = drag.units.find(u => u.tr === drag.tr);
        drag.order = drag.units.slice();            // current visual order, dragged unit included
        drag.base = drag.units[0].top;
        drag.grabOff = contentY(drag.y) - drag.unit.top;
        drag.tr.classList.add("tp-dragging");
        tbody.classList.add("tp-drag-active");
        if (reduceMotion) tbody.classList.add("tp-no-slide");
        markLines(drag.order, drag.unit);
    };

    // Re-lay the visual order from the pointer position; only the changed units get new styles.
    const update = () => {
        drag.raf = 0;
        if (!tbody.isConnected) return;
        const y = contentY(drag.lastY);
        const { order, unit } = drag;
        const from = order.indexOf(unit);
        // Slot tops for the current order.
        const tops = [];
        let acc = drag.base;
        for (const u of order) { tops.push(acc); acc += u.h; }
        let to = from;
        for (let i = from - 1; i >= drag.first; i--) {         // up: a quarter of the way up into each row above
            if (y < tops[i] + order[i].h * (1 - PICKER_SWAP_AT)) to = i; else break;
        }
        if (to === from) {                             // down: a quarter of the way down into each row below
            for (let i = from + 1; i < order.length; i++) {
                if (y > tops[i] + order[i].h * PICKER_SWAP_AT) to = i; else break;
            }
        }
        if (to !== from) {
            order.splice(from, 1);
            order.splice(to, 0, unit);
            let top = drag.base;
            order.forEach(u => {
                if (u !== unit) setTransform(u, top - u.top);
                top += u.h;
            });
            setNums(order);
            markLines(order, unit);
        }
        // The dragged unit sits under the pointer where it was grabbed, kept inside the table.
        const want = Math.max(drag.base + (drag.first ? drag.units[0].h : 0), Math.min(acc - unit.h, y - drag.grabOff));
        setTransform(unit, want - unit.top);
    };
    const schedule = () => { if (!drag.raf) drag.raf = requestAnimationFrame(update); };

    const autoScroll = () => {
        if (!drag?.started || !tbody.isConnected) return;
        const b = box === document.scrollingElement ? { top: 0, bottom: innerHeight } : box.getBoundingClientRect();
        const edge = 48;
        const dy = drag.lastY < b.top + edge ? drag.lastY - (b.top + edge)
            : drag.lastY > b.bottom - edge ? drag.lastY - (b.bottom - edge) : 0;
        if (dy) {
            const before = box.scrollTop;
            box.scrollTop += Math.max(-24, Math.min(24, dy / 2));
            if (box.scrollTop !== before) update();
        }
        requestAnimationFrame(autoScroll);
    };

    tbody.addEventListener("pointerdown", e => {
        if (e.button !== 0) return;
        const tr = e.target.closest("tr.tp-row, tr.tp-tier");
        if (!tr || e.target.closest(".tp-remove, .tp-tier-add, input")) return;
        if (tr.classList.contains("tp-tier") && tr === tbody.firstElementChild) return;
        if (e.pointerType !== "mouse" && !e.target.closest(".tp-handle")) return;
        drag = { tr, id: e.pointerId, x: e.clientX, y: e.clientY, lastY: e.clientY, started: false, raf: 0 };
    });
    tbody.addEventListener("pointermove", e => {
        if (!drag || e.pointerId !== drag.id) return;
        drag.lastY = e.clientY;
        if (!drag.started) {
            if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) return;
            drag.started = true;
            try { tbody.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
            start();
            requestAnimationFrame(autoScroll);
        }
        e.preventDefault();
        schedule();
    });
    const end = e => {
        if (!drag || e.pointerId !== drag.id) return;
        const d = drag;
        drag = null;
        if (!d.started) return;
        if (d.raf) cancelAnimationFrame(d.raf);
        if (!tbody.isConnected) return;
        // Where the dragged unit is drawn now, so it can glide from there into its slot.
        const shown = d.unit.top + d.unit.dy;
        // One DOM reorder into the visual order, then drop every drag-time style.
        const frag = document.createDocumentFragment();
        for (const u of d.order) frag.append(...u.els);
        tbody.append(frag);
        tbody.classList.add("tp-no-slide");
        for (const u of d.units) for (const el of u.els) el.style.transform = "";
        setNums(d.order);
        markLines(d.order, null);
        d.tr.classList.remove("tp-dragging");
        tbody.classList.remove("tp-drag-active");
        tbody.getBoundingClientRect();     // commit the un-transformed layout before re-enabling slides
        tbody.classList.remove("tp-no-slide");
        const settle = shown - d.order.slice(0, d.order.indexOf(d.unit)).reduce((t, u) => t + u.h, d.base);
        if (settle && !reduceMotion) {
            // Glide on top of the other rows: .tp-settling keeps the row's z-index through the glide,
            // which after an upward drag ends over the row below it (later in the DOM).
            d.tr.classList.add("tp-settling");
            const anims = d.unit.els.map(el => el.animate([{ transform: `translateY(${settle}px)` }, { transform: "none" }],
                { duration: PICKER_SLIDE_MS, easing: "ease-out" }));
            anims[0]?.finished.then(() => d.tr.classList.remove("tp-settling"), () => d.tr.classList.remove("tp-settling"));
        }
        _pickerSuppressClickUntil = Date.now() + 300;   // the click that ends a drag isn't a logo click
        const list = pickerReadList(tbody);
        pickerSaveOrder(season, list.keys, list.tiers);
        onDrop?.();
    };
    tbody.addEventListener("pointerup", end);
    tbody.addEventListener("pointercancel", end);
    tbody.addEventListener("click", e => {
        if (Date.now() < _pickerSuppressClickUntil) { e.stopImmediatePropagation(); e.preventDefault(); }
    }, true);
}

// Voters tab of the Year window: one row per voter on official ballots this season.
// Uses the same distance-from-consensus measure as the homepage Consensus sort: each
// ballot is compared with that week's leave-one-out consensus (makeLooConsensus(), seeded
// with the rendered Official Overall order), via consensusTeamGaps() / consensusDistance().
//   Cons Δ   = mean over the voter's ballots of consensusDistance() (the "+N" on the
//              homepage sort: places the ballot's teams moved up vs. consensus); lower = closer.
//   #1 Pick  = team the voter ranked #1 most often (ties: most recent).
//   Favorite / Least Fav. = team with the largest positive / negative total signed gap
//              (consensus rank − voter rank, from consensusTeamGaps()), divided by the weeks
//              the voter voted, so season-long bias beats a one-week outlier.
// Voters below the participation minimum sort after the rest, in italics.
// Per-voter season extras from the official ballots in the DOM: flair, Cons Δ (delta),
// #1 Pick (onePick × oneCount, ties → the latest), Favorite / Least Fav. (fav / hate:
// {team, d}, the largest average signed gap vs the leave-one-out consensus). Keyed by voter.
function seasonVoterExtras(weekBallots, voterWeeksVoted) {
    const voters = {};
    weekBallots.forEach(({ ballots, consensusOrder }) => {
        if (ballots.length === 0) return;
        const officialBallots = {};
        ballots.forEach(b => { if (b.teams.length) officialBallots[b.voter] = b.teams; });
        // Fallback when a week has no rendered aggregate row: points order (same as Python).
        let aggOrder = consensusOrder;
        if (!aggOrder?.length) {
            const pts = {};
            Object.values(officialBallots).forEach(teams =>
                teams.slice(0, 25).forEach((t, i) => { pts[t] = (pts[t] || 0) + (25 - i); }));
            aggOrder = Object.keys(pts).sort((a, b) => pts[b] - pts[a]).slice(0, 25);
        }
        const consensusFor = makeLooConsensus(officialBallots, aggOrder);
        ballots.forEach(b => {
            const v = voters[b.voter] || (voters[b.voter] = { name: b.voter, flair: null, deltaSum: 0, ballots: 0, ones: {}, teamDev: {} });
            if (b.flair) v.flair = b.flair;
            if (b.teams.length) {
                const cons = consensusFor(b.voter);
                v.deltaSum += consensusDistance(b.teams, cons);
                v.ballots++;
                consensusTeamGaps(b.teams, cons).forEach(({ team, gap }) => {
                    v.teamDev[team] = (v.teamDev[team] || 0) + gap;
                });
            }
            const one = Object.keys(b.ranks).find(t => b.ranks[t] === 1);
            if (one) {
                v.ones[one] = (v.ones[one] || 0) + 1;
                v.lastOne = one;
            }
        });
    });

    // Favorite / least favorite per voter from the season's signed gap sums
    Object.values(voters).forEach(v => {
        Object.entries(v.teamDev).forEach(([team, sum]) => {
            const d = sum / voterWeeksVoted[v.name];
            if (d > 0 && (!v.fav || d > v.fav.d)) v.fav = { team, d };
            if (d < 0 && (!v.hate || d < v.hate.d)) v.hate = { team, d };
        });
        v.delta = v.ballots ? v.deltaSum / v.ballots : Infinity;
        v.onePick = null; v.oneCount = 0;
        Object.entries(v.ones).forEach(([t, c]) => {
            if (c > v.oneCount || (c === v.oneCount && t === v.lastOne)) { v.onePick = t; v.oneCount = c; }
        });
    });
    return voters;
}

// Year › Voters for seasons without profiles (AP mode, ap-ballots.html, before 2025)
function buildSeasonVotersTableHtml(weekBallots, voterWeeksVoted, minWeeksVoted, totalWeeks, esc) {
    const voters = seasonVoterExtras(weekBallots, voterWeeksVoted);
    const rows = Object.values(voters).map(v => ({
        ...v,
        qualified: voterWeeksVoted[v.name] >= minWeeksVoted,
    })).sort((a, b) => (b.qualified - a.qualified) || (a.delta - b.delta)
        || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

    const teamCell = (team, extra) => team
        ? `<img class="logo-sm" src="${logoSrc(team)}"> ${formatTeamName(team)} ${extra}`
        : "—";
    const devSpan = d => `<span class="fan-dev">${d > 0 ? "+" : "−"}${Math.abs(d).toFixed(1)}</span>`;

    let html = `<colgroup>
        <col style="width:24px">
        <col style="width:26px">
        <col>
        <col style="width:52px">
        <col style="width:52px">
        <col>
        <col>
        <col>
    </colgroup><thead><tr>
        <th>#</th><th></th>
        <th class="team-col">Voter</th>
        <th>Weeks</th>
        <th title="Avg spots from consensus">Cons Δ</th>
        <th class="fan-col">#1 Pick</th>
        <th class="fan-col">Favorite</th>
        <th class="fan-col">Least Fav.</th>
    </tr></thead><tbody>`;
    rows.forEach((v, i) => {
        const { onePick, oneCount } = v;
        html += `<tr${v.qualified ? "" : ` class="fan-low-sample" title="Fewer than ${minWeeksVoted} ballots"`}>
            <td>${i + 1}</td>
            <td>${v.flair ? `<img class="logo-sm" src="${logoSrc(v.flair)}">` : ""}</td>
            <td class="team-col">${esc(v.name)}</td>
            <td>${voterWeeksVoted[v.name]}/${totalWeeks}</td>
            <td>${Number.isFinite(v.delta) ? v.delta.toFixed(1) : "—"}</td>
            <td class="fan-col">${teamCell(onePick, `<span class="fan-dev">×${oneCount}</span>`)}</td>
            <td class="fan-col">${v.fav ? teamCell(v.fav.team, devSpan(v.fav.d)) : "—"}</td>
            <td class="fan-col">${v.hate ? teamCell(v.hate.team, devSpan(v.hate.d)) : "—"}</td>
        </tr>`;
    });
    return html + `</tbody>`;
}

function showBumpChartModal() { showHeatmapModal('dots'); }

let _hmHighlightedTeam = null;
function hmHighlight(team) {
    const imgs = document.querySelectorAll('#heatmap-container .hm-logo');
    if (_hmHighlightedTeam === team) {
        imgs.forEach(img => img.style.opacity = '');
        _hmHighlightedTeam = null;
    } else {
        imgs.forEach(img => img.style.opacity = img.dataset.hmTeam === team ? '1' : '0.15');
        _hmHighlightedTeam = team;
    }
}

function showHeatmapModal(mode = 'grid') {
    const activeTab = document.querySelector(".week-tab.active");
    if (!activeTab) return;
    const isApMode = _apCurrentYear !== null;
    const currentYear = isApMode ? String(_apCurrentYear) : activeTab.dataset.year;
    const allTabs = isApMode ? getSortedApTabs() : getSortedTabs();
    const yearTabs = allTabs.filter(t => t.dataset.year === currentYear).reverse(); // oldest → newest
    if (yearTabs.length === 0) return;

    function getConsensusRanks(weekId) {
        const block = document.getElementById(weekId);
        if (!block) return null;
        const sections = block.querySelectorAll(".ballot-section");
        const aggSection = sections[2];
        if (aggSection) {
            const aggRow = aggSection.querySelector(".voter-row");
            if (aggRow) {
                const rankMap = {};
                Array.from(aggRow.querySelectorAll(".team-logo")).forEach((img, i) => {
                    if (i < 25) rankMap[img.dataset.team] = i + 1;
                });
                if (Object.keys(rankMap).length > 0) return rankMap;
            }
        }
        const officialSection = sections[0];
        if (!officialSection) return null;
        for (const row of officialSection.querySelectorAll(".voter-row")) {
            if (getVoterName(row) === "Official Overall") {
                const rankMap = {};
                Array.from(row.querySelectorAll(".team-logo")).forEach((img, i) => {
                    if (i < 25) rankMap[img.dataset.team] = i + 1;
                });
                return Object.keys(rankMap).length > 0 ? rankMap : null;
            }
        }
        return null;
    }

    // Top 25 from most recent loaded week
    let top25 = null;
    for (let i = yearTabs.length - 1; i >= 0; i--) {
        const ranks = getConsensusRanks(yearTabs[i].dataset.week);
        if (ranks) {
            top25 = Object.entries(ranks).sort((a, b) => a[1] - b[1]).map(([t]) => t);
            break;
        }
    }
    if (!top25 || top25.length === 0) return;

    // Only show weeks that have loaded consensus data
    const weekData = yearTabs
        .map(tab => ({ tab, ranks: getConsensusRanks(tab.dataset.week) }))
        .filter(d => d.ranks !== null);
    if (weekData.length === 0) return;

    // Ranks 1–26: deep green → pale green
    function rankColor(rank) {
        const t = (rank - 1) / 25;
        const r = Math.round(20  + t * 210); // 20  → 230
        const g = Math.round(110 + t * 130); // 110 → 240
        const b = Math.round(40  + t * 180); // 40  → 220
        return { bg: `rgb(${r},${g},${b})`, fg: '#fff' };
    }

    const escapedYear = CSS.escape(currentYear);
    const toggles = ``;

    let html;

    if (mode === 'dots') {
        // SVG bump chart: X = week, Y = rank, each team = unique color
        const W = 1150, H = 600;
        const mL = 44, mR = 16, mT = 20, mB = 44;
        const cW = W - mL - mR, cH = H - mT - mB;
        const n = weekData.length;
        const xPos = i => mL + (i + 0.5) * (cW / n);
        const yPos = r => mT + ((r - 1) / 24) * cH; // r=1 top, r=25 bottom
        const sz = 18;
        _hmHighlightedTeam = null;

        const { axisColor: hmAxis, gridColor: hmGrid, borderColor: hmBorder } = svgColors();
        let s = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" style="width:min(1120px,92vw);display:block;margin:0 auto;">`;

        // Gridlines + y-axis labels
        [1, 5, 10, 15, 20, 25].forEach(r => {
            const y = yPos(r).toFixed(1);
            s += `<line x1="${mL}" x2="${mL + cW}" y1="${y}" y2="${y}" stroke="${hmGrid}" stroke-width="1"/>`;
            s += `<text x="${mL - 6}" y="${(yPos(r) + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="${hmAxis}">${r}</text>`;
        });

        // Chart border
        s += `<rect x="${mL}" y="${mT}" width="${cW}" height="${cH}" fill="none" stroke="${hmBorder}" stroke-width="1"/>`;

        // Y-axis label
        const yMid = (mT + cH / 2).toFixed(1);
        s += `<text x="10" y="${yMid}" text-anchor="middle" font-size="11" fill="${hmAxis}" transform="rotate(-90,10,${yMid})">Rank</text>`;

        // X-axis week labels
        weekData.forEach(({ tab }, wi) => {
            const wn = tab.dataset.weeknum;
            const label = wn === "0" ? "Pre" : `W${wn}`;
            s += `<text x="${xPos(wi).toFixed(1)}" y="${(mT + cH + 14).toFixed(1)}" text-anchor="middle" font-size="10" fill="${hmAxis}">${label}</text>`;
        });

        // Per-team rank arrays (ranked weeks only)
        const teamPoints = top25.map((team, ti) => ({
            team, ti,
            pts: weekData.map(({ ranks }, wi) => ({ wi, rank: ranks[team] || null }))
        }));

        // Logos — uniform size, clickable to highlight
        teamPoints.forEach(({ team, pts }) => {
            const name = formatTeamName(team);
            pts.forEach(({ wi, rank }) => {
                if (!rank) return;
                const cx = xPos(wi);
                const cy = yPos(rank);
                s += `<image class="hm-logo" data-hm-team="${team}" href="${logoSrc(team)}" x="${(cx - sz / 2).toFixed(1)}" y="${(cy - sz / 2).toFixed(1)}" width="${sz}" height="${sz}" style="cursor:pointer" onclick="hmHighlight('${team}')"><title>${name} — #${rank}</title></image>`;
            });
        });

        s += `</svg>`;
        html = toggles + s;
    } else {
        html = toggles + `<table class="heatmap-table"><thead><tr>
            <th class="heatmap-rank-col"></th>
            <th class="heatmap-team-col">Team</th>`;
        weekData.forEach(({ tab }) => {
            const wn = tab.dataset.weeknum;
            html += `<th class="heatmap-wk-th">${wn === "0" ? "Pre" : wn}</th>`;
        });
        html += `</tr></thead><tbody>`;
        top25.forEach((team, idx) => {
            html += `<tr><td class="heatmap-rank-col">${idx + 1}</td>
                <td class="heatmap-team-col"><img class="heatmap-logo" src="${logoSrc(team)}" width="16" height="16" onerror="this.style.display='none'"><span>${formatTeamName(team)}</span></td>`;
            weekData.forEach(({ ranks }) => {
                const rank = ranks[team] || null;
                const { bg, fg } = rankColor(rank ?? 26);
                const label = rank ?? 'x';
                html += `<td class="heatmap-cell" style="background:${bg};color:${fg}">${label}</td>`;
            });
            html += `</tr>`;
        });
        html += `</tbody></table>`;
    }

    const modal = document.getElementById("heatmap-modal");
    document.getElementById("heatmap-title").textContent = mode === 'dots'
        ? `${currentYear} Season Rank Trajectory`
        : `${currentYear} Season Consensus Rank Heatmap`;
    document.getElementById("heatmap-container").innerHTML = html;
    modal.dataset.mode = mode;
    modal.classList.add("open");
}

function showTenureModal() {
    const isApToggle = _apCurrentYear !== null;
    const isAp = ON_AP_PAGE || isApToggle;

    let currentYear, yearTabs;
    if (isApToggle) {
        currentYear = String(_apCurrentYear);
        yearTabs = getSortedApTabs().filter(t => t.dataset.year === currentYear).reverse();
    } else {
        const activeTab = document.querySelector(".week-tab.active");
        if (!activeTab) return;
        currentYear = activeTab.dataset.year;
        yearTabs = getSortedTabs().filter(t => t.dataset.year === currentYear).reverse();
    }
    if (yearTabs.length === 0) return;

    const ballotCount = isAp ? AP_TENURE_COUNTS : TENURE_COUNTS;
    const skipName = isAp ? "AP Overall" : "Official Overall";
    const lbData = buildLeaderboardData();

    // Collect all voters who appeared in any week this year
    const voterSet = new Set();
    yearTabs.forEach(tab => {
        const weekData = lbData[tab.dataset.week];
        if (!weekData) return;
        Object.keys(weekData).forEach(u => { if (u !== skipName && u !== "Recency") voterSet.add(u); });
    });

    const voters = Array.from(voterSet).sort((a, b) => (ballotCount[b] ?? 0) - (ballotCount[a] ?? 0));

    const modal = document.getElementById("tenure-modal");
    const title = document.getElementById("tenure-title");
    const table = document.getElementById("tenure-table");

    title.textContent = isAp ? `${currentYear} AP Tenure Leaderboard` : `${currentYear} Tenure Leaderboard`;

    let html = `<colgroup>
        <col style="width:28px">
        <col>
        <col style="width:80px">
    </colgroup><thead><tr>
        <th>#</th>
        <th class="name-col">Voter</th>
        <th title="Career ballots">Ballots</th>
    </tr></thead><tbody>`;

    voters.forEach((username, i) => {
        const count = ballotCount[username] ?? 0;
        html += `<tr>
            <td>${i + 1}</td>
            <td class="name-col">${username}</td>
            <td>${count || '—'}</td>
        </tr>`;
    });

    html += `</tbody>`;
    table.innerHTML = html;
    modal.classList.add("open");
}

// ── Ballot submission times (Shift+S, PIN-locked) ───────────────────────────
// cbbpoll.net ballot ids are MongoDB ObjectIds, so the first 8 hex chars are the time the
// ballot was first created (later edits don't change it). Seasons from BALLOT_TIMES_FIRST_YEAR
// only. Week tab: every ballot of the active week by time (ET). Season tab: each week's
// cumulative share of ballots against hours before its deadline, plus a summary table.
// "Deadline" = the week's last ballot rounded up to the hour (no deadline is scraped).
const BALLOT_TIMES_FIRST_YEAR = 2027;
const BALLOT_TIMES_TZ = "America/New_York";
const BALLOT_TIMES_WINDOW_MS = 7 * 864e5;   // Week tab shows at most the last 7 days
const BALLOT_TIMES_SEASON_HOURS = 72;       // Season tab x-axis span
let _ballotTimesMode = "week";

const _btFmt = new Intl.DateTimeFormat("en-US", { timeZone: BALLOT_TIMES_TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const _btFmtSec = new Intl.DateTimeFormat("en-US", { timeZone: BALLOT_TIMES_TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" });
const _btTimeFmt =new Intl.DateTimeFormat("en-US", { timeZone: BALLOT_TIMES_TZ, hour: "numeric", minute: "2-digit" });
const _btDayFmt = new Intl.DateTimeFormat("en-US", { timeZone: BALLOT_TIMES_TZ, weekday: "short", month: "short", day: "numeric" });
const _btHourFmt = new Intl.DateTimeFormat("en-US", { timeZone: BALLOT_TIMES_TZ, hour: "numeric", hourCycle: "h23" });

// [{name, time (ms), official}] for a week block, sorted by time.
function weekBallotTimes(weekId) {
    const out = [];
    ["official", "provisional"].forEach(sec => {
        document.querySelectorAll(`#${weekId}-${sec} .voter-cell[data-ballot-url]`).forEach(el => {
            const m = /cbbpoll\.net\/ballots\/[^/]+\/([0-9a-f]{24})/.exec(el.dataset.ballotUrl);
            if (!m) return;
            out.push({
                name: el.querySelector(".voter-name")?.textContent || "?",
                time: parseInt(m[1].slice(0, 8), 16) * 1000,
                official: sec === "official",
            });
        });
    });
    return out.sort((a, b) => a.time - b.time);
}

function ballotTimesDeadline(ballots) {
    const last = ballots[ballots.length - 1].time;
    return Math.ceil(last / 36e5) * 36e5;
}

function ballotTimesWeekName(tab) {
    if (isPreseasonTab(tab)) return "Pre-Season";
    return weekTextLabel(tab) || `Week ${String(displayWeekNum(tab)).padStart(2, "0")}`;
}

function _btSvg(W, H) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.classList.add("ballot-times-svg");
    return svg;
}
function _btEl(svg, tag, attrs, text) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const k in attrs) el.setAttribute(k, attrs[k]);
    if (text !== undefined) el.textContent = text;
    svg.appendChild(el);
    return el;
}

async function showBallotTimesChart(mode) {
    if (_apCurrentYear !== null || ON_AP_PAGE) return;
    const activeTab = document.querySelector(".week-tab.active");
    if (!activeTab) return;
    const year = activeTab.dataset.year;
    if (Number(year) < BALLOT_TIMES_FIRST_YEAR) return;
    if (mode) _ballotTimesMode = mode;
    await loadYear(year);

    const modal = document.getElementById("voter-history-modal");
    const title = document.getElementById("voter-history-title");
    const table = document.getElementById("voter-history-table");
    table.classList.remove("week-stats-table");
    table.style.cssText = "display:block; white-space:normal; width:100%;";
    table.innerHTML = "";

    const tabsHtml = [{ key: "week", label: "Week" }, { key: "season", label: "Season" }].map(m =>
        `<span class="modal-mode-tab${_ballotTimesMode === m.key ? " active" : ""}" onclick="showBallotTimesChart('${m.key}')">${m.label}</span>`
    ).join("");
    const heading = _ballotTimesMode === "week" ? `${year} ${ballotTimesWeekName(activeTab)}` : `${year}`;
    title.innerHTML = `${_ballotTimesMode === "week" ? modalWeekArrowsHtml() : ""}${heading} Ballot Times — ${tabsHtml}`;

    const body = _ballotTimesMode === "week"
        ? buildBallotTimesWeek(activeTab.dataset.week)
        : buildBallotTimesSeason(year, activeTab.dataset.week);
    table.appendChild(body);
    modal.dataset.chartType = "ballottimes";
    modal.classList.add("open");
}

function _btEmpty(msg) {
    const d = document.createElement("div");
    d.className = "ballot-times-empty";
    d.textContent = msg;
    return d;
}

// Week tab: cumulative step line per section; one dot per ballot (hover = voter + time).
function buildBallotTimesWeek(weekId) {
    const ballots = weekBallotTimes(weekId);
    if (ballots.length === 0) return _btEmpty("No ballot times for this week.");
    const deadline = ballotTimesDeadline(ballots);
    const start = Math.max(ballots[0].time, deadline - BALLOT_TIMES_WINDOW_MS);
    const x0 = Math.floor(start / 36e5) * 36e5;
    const clipped = ballots.filter(b => b.time < x0).length;

    const W = 900, H = 440, mL = 44, mR = 24, mT = 36, mB = 46;
    const cW = W - mL - mR, cH = H - mT - mB;
    const nOff = ballots.filter(b => b.official).length;
    const nProv = ballots.length - nOff;
    const yMax = Math.max(5, Math.ceil(Math.max(nOff, nProv) / 10) * 10);
    const xs = t => mL + (Math.max(t, x0) - x0) / (deadline - x0) * cW;
    const ys = n => mT + cH - n / yMax * cH;
    const svg = _btSvg(W, H);

    // Horizontal gridlines + y labels
    const yStep = yMax > 50 ? 20 : 10;
    for (let n = 0; n <= yMax; n += yStep) {
        _btEl(svg, "line", { x1: mL, x2: mL + cW, y1: ys(n), y2: ys(n), class: "bt-grid" });
        _btEl(svg, "text", { x: mL - 8, y: ys(n) + 4, "text-anchor": "end", class: "bt-axis" }, n);
    }
    // Midnight (ET) gridlines; 6 AM / noon / 6 PM ticks; each day's label centered
    // on its visible stretch (skipped when too narrow to fit)
    const spanH = (deadline - x0) / 36e5;
    const dayStarts = [x0];
    for (let t = x0; t <= deadline; t += 36e5) {
        const hr = parseInt(_btHourFmt.format(t), 10) % 24;
        if (hr === 0 && t > x0) {
            dayStarts.push(t);
            _btEl(svg, "line", { x1: xs(t), x2: xs(t), y1: mT, y2: mT + cH, class: "bt-grid bt-grid-day" });
        }
        if (hr === 12 || (spanH <= 60 && (hr === 6 || hr === 18))) {
            _btEl(svg, "text", { x: xs(t), y: mT + cH + 16, "text-anchor": "middle", class: "bt-axis bt-axis-minor" },
                hr === 12 ? "noon" : (hr === 6 ? "6a" : "6p"));
        }
    }
    dayStarts.forEach((t, i) => {
        const end = dayStarts[i + 1] ?? deadline;
        if (xs(end) - xs(t) < 70) return;
        _btEl(svg, "text", { x: (xs(t) + xs(end)) / 2, y: mT + cH + 32, "text-anchor": "middle", class: "bt-axis" },
            _btDayFmt.format(t + 1));
    });
    _btEl(svg, "line", { x1: mL, x2: mL + cW, y1: mT + cH, y2: mT + cH, class: "bt-axis-line" });
    // Deadline marker
    _btEl(svg, "line", { x1: xs(deadline), x2: xs(deadline), y1: mT - 6, y2: mT + cH, class: "bt-deadline" });
    _btEl(svg, "text", { x: xs(deadline) - 4, y: mT - 10, "text-anchor": "end", class: "bt-axis" },
        `Deadline ≈ ${_btTimeFmt.format(deadline)} ET`);

    // Step lines + dots
    [[true, "bt-official"], [false, "bt-provisional"]].forEach(([official, cls]) => {
        const list = ballots.filter(b => b.official === official);
        if (list.length === 0) return;
        let n = list.filter(b => b.time < x0).length;
        let d = `M${xs(x0)},${ys(n)}`;
        const dots = [];
        list.forEach(b => {
            if (b.time < x0) return;
            d += `H${xs(b.time)}V${ys(n + 1)}`;
            n++;
            dots.push([b, xs(b.time), ys(n)]);
        });
        d += `H${xs(deadline)}`;
        _btEl(svg, "path", { d, class: `bt-line ${cls}` });
        dots.forEach(([b, x, y]) => {
            const c = _btEl(svg, "circle", { cx: x, cy: y, r: 3.2, class: `bt-dot ${cls}` });
            _btEl(c, "title", {}, `${b.name} — ${_btFmt.format(b.time)} ET (${official ? "official" : "provisional"})`);
        });
    });

    // Legend
    [[`Official (${nOff})`, "bt-official"], [`Provisional (${nProv})`, "bt-provisional"]].forEach(([label, cls], i) => {
        const lx = mL + 10 + i * 150;
        _btEl(svg, "circle", { cx: lx, cy: mT + 10, r: 4, class: `bt-dot ${cls}` });
        _btEl(svg, "text", { x: lx + 9, y: mT + 14, class: "bt-legend" }, label);
    });

    const wrap = document.createElement("div");
    wrap.appendChild(svg);
    const note = document.createElement("div");
    note.className = "ballot-times-note";
    const last3 = ballots.filter(b => b.time >= deadline - 3 * 36e5).length;
    note.textContent = `${ballots.length} ballots · first ${_btFmt.format(ballots[0].time)} ET · `
        + `last ${_btFmt.format(ballots[ballots.length - 1].time)} ET · ${last3} in the final 3 hours`
        + (clipped ? ` · ${clipped} earlier ballot${clipped === 1 ? "" : "s"} not shown` : "")
        + ". Times are when each ballot was first created.";
    wrap.appendChild(note);

    // Every ballot of the week (incl. any clipped from the chart), in submission order
    const fmtBefore = ms => {
        const m = Math.round(ms / 6e4), h = Math.floor(m / 60);
        return h >= 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : (h ? `${h}h ${m % 60}m` : `${m}m`);
    };
    const tbl = document.createElement("table");
    tbl.className = "ballot-times-table bt-week-table";
    tbl.innerHTML = `<thead><tr><th>#</th><th class="name-col">Voter</th><th class="name-col">Type</th>`
        + `<th>Submitted (ET)</th><th>Before deadline</th></tr></thead><tbody></tbody>`;
    const tbody = tbl.querySelector("tbody");
    ballots.forEach((b, i) => {
        const tr = document.createElement("tr");
        const cls = b.official ? "bt-official" : "bt-provisional";
        [String(i + 1), b.name, b.official ? "Official" : "Provisional", _btFmtSec.format(b.time), fmtBefore(deadline - b.time)]
            .forEach((v, c) => {
                const td = document.createElement("td");
                if (c === 1 || c === 2) td.className = "name-col";
                if (c === 2) td.innerHTML = `<span class="bt-type-dot ${cls}"></span>`;
                td.appendChild(document.createTextNode(v));
                tr.appendChild(td);
            });
        tbody.appendChild(tr);
    });
    wrap.appendChild(tbl);
    return wrap;
}

// Season tab: one curve per week (cumulative % of ballots vs hours before deadline).
function buildBallotTimesSeason(year, activeWeekId) {
    const weeks = getSortedTabs().filter(t => t.dataset.year === year).reverse().map(tab => {
        const ballots = weekBallotTimes(tab.dataset.week);
        return ballots.length ? { tab, ballots, deadline: ballotTimesDeadline(ballots) } : null;
    }).filter(Boolean);
    if (weeks.length === 0) return _btEmpty("No ballot times for this season.");

    const W = 900, H = 420, mL = 48, mR = 24, mT = 24, mB = 40;
    const cW = W - mL - mR, cH = H - mT - mB;
    const span = BALLOT_TIMES_SEASON_HOURS;
    const xs = h => mL + (span - Math.min(h, span)) / span * cW;   // h = hours before deadline
    const ys = p => mT + cH - p * cH;
    const svg = _btSvg(W, H);

    for (let p = 0; p <= 1.0001; p += 0.25) {
        _btEl(svg, "line", { x1: mL, x2: mL + cW, y1: ys(p), y2: ys(p), class: "bt-grid" });
        _btEl(svg, "text", { x: mL - 8, y: ys(p) + 4, "text-anchor": "end", class: "bt-axis" }, `${Math.round(p * 100)}%`);
    }
    for (let h = 0; h <= span; h += 12) {
        _btEl(svg, "line", { x1: xs(h), x2: xs(h), y1: mT, y2: mT + cH, class: h % 24 === 0 ? "bt-grid bt-grid-day" : "bt-grid" });
        _btEl(svg, "text", { x: xs(h), y: mT + cH + 18, "text-anchor": "middle", class: "bt-axis" }, h === 0 ? "deadline" : `−${h}h`);
    }
    _btEl(svg, "line", { x1: mL, x2: mL + cW, y1: mT + cH, y2: mT + cH, class: "bt-axis-line" });
    _btEl(svg, "text", { x: mL + cW / 2, y: H - 4, "text-anchor": "middle", class: "bt-axis bt-axis-minor" }, "hours before deadline");

    // Inactive weeks first so the active one draws on top
    const labels = [];
    const ordered = weeks.filter(w => w.tab.dataset.week !== activeWeekId)
        .concat(weeks.filter(w => w.tab.dataset.week === activeWeekId));
    ordered.forEach(w => {
        const active = w.tab.dataset.week === activeWeekId;
        const total = w.ballots.length;
        const hrs = w.ballots.map(b => (w.deadline - b.time) / 36e5);
        let n = hrs.filter(h => h > span).length;
        let d = `M${xs(span)},${ys(n / total)}`;
        hrs.forEach(h => {
            if (h > span) return;
            d += `H${xs(h)}V${ys(++n / total)}`;
        });
        d += `H${xs(0)}`;
        const path = _btEl(svg, "path", { d, class: `bt-line bt-season-line${active ? " bt-season-active" : ""}` });
        _btEl(path, "title", {}, `${ballotTimesWeekName(w.tab)} — ${total} ballots`);
        labels.push({ y: ys(hrs.filter(h => h > span).length / total) - 4, text: ballotTimesWeekName(w.tab), active });
    });
    // Week labels at the left edge, nudged apart so they don't overlap
    labels.sort((a, b) => b.y - a.y);
    labels.forEach((l, i) => {
        if (i > 0) l.y = Math.min(l.y, labels[i - 1].y - 13);
        _btEl(svg, "text", { x: xs(span) + 4, y: l.y, class: `bt-legend${l.active ? " bt-season-label-active" : " bt-axis-minor"}` }, l.text);
    });

    // Summary table
    const median = arr => { const s = arr.slice().sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
    const fmtH = h => h >= 24 ? `${(h / 24).toFixed(1)}d` : `${h.toFixed(1)}h`;
    let rows = "";
    weeks.slice().reverse().forEach(w => {
        const hrs = w.ballots.map(b => (w.deadline - b.time) / 36e5);
        const pct = lim => `${Math.round(hrs.filter(h => h <= lim).length / hrs.length * 100)}%`;
        const off = w.ballots.filter(b => b.official).length;
        const active = w.tab.dataset.week === activeWeekId ? " class=\"bt-row-active\"" : "";
        rows += `<tr${active}><td class="name-col">${ballotTimesWeekName(w.tab)}</td><td>${w.ballots.length}</td><td>${off}</td>`
            + `<td>${_btFmt.format(w.deadline)}</td><td>${fmtH(median(hrs))}</td><td>${pct(24)}</td><td>${pct(12)}</td><td>${pct(3)}</td><td>${pct(1)}</td></tr>`;
    });
    const tbl = document.createElement("table");
    tbl.className = "ballot-times-table";
    tbl.innerHTML = `<thead><tr><th class="name-col">Week</th><th>Ballots</th><th>Official</th><th title="Last ballot, rounded up (ET)">Deadline ≈</th>`
        + `<th title="Median time before deadline">Median</th><th title="Share in final 24 h">≤24h</th><th>≤12h</th><th>≤3h</th><th>≤1h</th></tr></thead><tbody>${rows}</tbody>`;

    const wrap = document.createElement("div");
    wrap.appendChild(svg);
    wrap.appendChild(tbl);
    return wrap;
}

// Conference table (Shift+K): every D1 school by conference for a season,
// from CONFERENCE_DATA (built from conferences.py). Used to check makeups.
function conferenceDisplayName(team) {
    const names = CONFERENCE_DATA.names;
    if (names[team]) return names[team];
    return team.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
}

// Shorter team name for tight spaces ("Michigan ST", "E. Kentucky", "FAU"), from
// SHORT_NAMES in conferences.py; falls back to the display name. Applies aliases.
function shortTeamName(team) {
    const key = CONFERENCE_DATA.aliases[team] || team;
    return CONFERENCE_DATA.short?.[key] ?? conferenceDisplayName(key);
}

// 2–5 letter code (TAMU, VU, UT) for the tightest spaces; falls back to shortTeamName()
function teamAbbr(team) {
    const key = CONFERENCE_DATA.aliases[team] || team;
    return CONFERENCE_DATA.abbr?.[key] ?? shortTeamName(team);
}

function showConferenceModal(year) {
    const seasons = Object.keys(CONFERENCE_DATA.seasons).map(Number).sort((a, b) => a - b);
    if (seasons.length === 0) return;
    if (year === undefined) {
        const activeTab = document.querySelector(".week-tab.active");
        year = _apCurrentYear !== null ? Number(_apCurrentYear) : Number(activeTab?.dataset.year);
    }
    year = Number(year);
    if (!seasons.includes(year)) year = year < seasons[0] ? seasons[0] : seasons[seasons.length - 1];

    const table = CONFERENCE_DATA.seasons[year];
    const confs = Object.keys(table);
    const power = CONFERENCE_DATA.power;
    const powerConfs = power.filter(c => table[c]);
    const midConfs = confs.filter(c => !power.includes(c)).sort((a, b) => a.localeCompare(b));
    const count = list => list.reduce((n, c) => n + table[c].length, 0);

    document.getElementById("conference-title").textContent =
        `${year - 1}–${String(year).slice(-2)} Conferences`;
    document.getElementById("conference-years").innerHTML = seasons.map(y =>
        `<button class="conference-year${y === year ? " active" : ""}" data-year="${y}">${y}</button>`
    ).join("");

    const block = conf => {
        const teams = table[conf].slice().sort((a, b) =>
            conferenceDisplayName(a).localeCompare(conferenceDisplayName(b)));
        const cells = teams.map(t => {
            const name = conferenceDisplayName(t);
            return `<div class="conference-team">
                <img class="conference-logo" data-team="${t}" alt="">
                <span class="conference-team-name">${name}</span>
            </div>`;
        }).join("");
        return `<div class="conference-block">
            <h3>${conf} <span class="conference-count">${teams.length}</span></h3>
            <div class="conference-grid">${cells}</div>
        </div>`;
    };

    document.getElementById("conference-body").innerHTML =
        `<div class="conference-tier"><h2>Power <span class="conference-count">${powerConfs.length} conferences · ${count(powerConfs)} schools</span></h2>${powerConfs.map(block).join("")}</div>` +
        `<div class="conference-tier"><h2>Mid-Major <span class="conference-count">${midConfs.length} conferences · ${count(midConfs)} schools</span></h2>${midConfs.map(block).join("")}</div>`;

    document.querySelectorAll("#conference-body img.conference-logo").forEach(img => {
        img.addEventListener("error", () => {
            if (img.dataset.fallback) {
                // No logo file for this school: show a dashed placeholder instead.
                const ph = document.createElement("span");
                ph.className = "conference-logo missing";
                img.replaceWith(ph);
                return;
            }
            img.dataset.fallback = "1";
            img.src = `cbb-logos/${img.dataset.team}.webp`;
        });
        setLogoSrc(img, img.dataset.team);
    });

    document.getElementById("conference-modal").classList.add("open");
}

document.getElementById("conference-years").addEventListener("click", e => {
    const btn = e.target.closest(".conference-year");
    if (btn) showConferenceModal(Number(btn.dataset.year));
});

// ── Report: MM + P12 (Mid-Major + Pac-12) ──────────────────────────────────
// Every team outside the five "big" conferences (CONFERENCE_DATA.power minus Pac-12), for the
// active week, in the Year window (#season-stats-modal, table class season-mmp12 on top of
// season-records so it shares the Records look, logos and click-to-expand game lists).
// 2025+ only (needs conferences.py). Columns, by group:
//   Poll    — Rk (points rank among every vote-getter), Pts, Δ (vs the previous week), Votes
//             (official ballots listing the team), Hi (best spot on a ballot), Avg (mean spot
//             on ballots that list it), AP (ESPN AP rank; Userpoll weeks only)
//   Résumé  — W-L, Conf (ESPN standings), vs P5 (record vs ACC/Big Ten/Big 12/SEC/Big East
//             teams, from quads-YEAR.json's played games)
//   Metrics — NET (once out), BPI rank (among all D1, by BPI score), BPI, SOR, SOS
// Rows: teams with votes this week or the previous poll. Default order: poll points, then
// previous poll's points, then BPI rank. Headers sort; click again to reverse.
let _mmSort = null;             // null = default order, else {key, dir: 1 | -1}
let _mmToken = 0;
const _mmApRanks = {};          // weekId → {espnId: AP rank} | null (no matching ESPN poll)

// Short labels for the long conference names, to keep the Conf column narrow (full name on hover).
const MM_CONF_SHORT = {
    "America East": "AE", "American": "AAC", "Atlantic 10": "A-10", "Conference USA": "CUSA",
    "Missouri Valley": "MVC", "Mountain West": "MWC",
};

function mmBig5() { return (CONFERENCE_DATA.power || []).filter(c => c !== "Pac-12"); }

function _mmRec(s) {
    const m = /^(\d+)-(\d+)/.exec(s || "");
    return m ? { w: +m[1], l: +m[2] } : null;
}

function showMmP12Report() {
    const modal = document.getElementById("season-stats-modal");
    const title = document.getElementById("season-stats-title");
    const table = document.getElementById("season-stats-table");
    const activeTab = document.querySelector(".week-tab.active");
    if (!activeTab) return;
    const isApMode = _apCurrentYear !== null;
    const season = isApMode ? String(_apCurrentYear) : activeTab.dataset.year;
    const weekId = isApMode && _apCurrentWeekNum !== null ? `week-ap-${_apCurrentYear}-${_apCurrentWeekNum}` : activeTab.dataset.week;
    const tabs = isApMode ? getSortedApTabs() : getSortedTabs();
    const weekTab = tabs.find(t => t.dataset.week === weekId) || activeTab;
    const weekLabel = weekTextLabel(weekTab) || `Week ${displayWeekNum(weekTab)}`;
    // Previous poll in the same season (tabs are sorted newest first).
    const idx = tabs.indexOf(weekTab);
    const prevTab = idx >= 0 && tabs[idx + 1]?.dataset.year === weekTab.dataset.year ? tabs[idx + 1] : null;
    const showAp = !ON_AP_PAGE && !isApMode;

    _recordsRenderToken++;          // drop any Records render still in flight
    const token = ++_mmToken;
    table.className = "season-records season-mmp12";  // also drops season-vp / season-voters
    let last = [null, null];
    const render = (data, error) => {
        if (token !== _mmToken || !table.classList.contains("season-mmp12")) return;
        last = [data, error];
        // No "ESPN <time>" note here; only say so when ESPN couldn't be refreshed.
        const stale = data?.stale ? `couldn't refresh ESPN (${String(data.stale).replace(/[<>&]/g, "")})` : "";
        title.innerHTML = `<span class="records-title-main">${season}${isApMode ? " AP" : ""} ${weekLabel} — Mid-Major + Pac-12</span>`
            + (stale ? `<span class="records-note records-title-note">${stale}</span>` : "");
        table.innerHTML = buildMmP12TableHtml(season, weekId, prevTab?.dataset.week || null, showAp, data, error);
        table.querySelector(".records-retry")?.addEventListener("click", () => showMmP12Report());
        table.querySelectorAll("th[data-sort]").forEach(th => th.addEventListener("click", () => {
            const key = th.dataset.sort;
            const dir = +th.dataset.dir;
            _mmSort = _mmSort?.key === key ? (_mmSort.dir === dir ? { key, dir: -dir } : null) : { key, dir };
            render(...last);
        }));
        initRecordsLogos(table);
        // Ranking Tool's "Score BPI Record Quad" switch in the Recent Games header (new each render).
        table.querySelectorAll(".records-view[data-show]").forEach(el => el.addEventListener("click", () => {
            if (el.classList.contains("active")) return;
            setPickerShowMode(el.dataset.show);
            render(...last);
        }));
        if (!data) return;
        const tbody = table.querySelector("tbody");
        tbody.addEventListener("click", e => {
            const opp = e.target.closest("img.records-opp-logo[data-team]");
            if (opp) { toggleTeamHighlight(opp.dataset.team); return; }
            const tr = e.target.closest("tr.records-team-row");
            if (tr && tbody.contains(tr)) toggleTeamGames(tr, season, data);
        });
        tbody.querySelectorAll("tr.records-team-row").forEach(tr => {
            if (_recordsExpanded.has(`${season}:${tr.dataset.espn}`)) toggleTeamGames(tr, season, data, true);
        });
    };

    if (!conferenceTable(season)) {
        title.textContent = `${season} — Mid-Major + Pac-12`;
        table.innerHTML = `<tbody><tr><td class="records-msg">Conference data starts in 2025.</td></tr></tbody>`;
        modal.classList.add("open");
        return;
    }
    const cached = espnCachedData(`records:${season}`);
    render(cached, null);
    modal.classList.add("open");
    const again = () => render(...last);
    if (quadsAvailable(season) && quadsDue(season)) fetchQuads(season).then(again, again);
    if (showAp && !(weekId in _mmApRanks)) {
        espnApPollForWeek(weekId).then(p => {
            const m = {};
            (p?.ranks || []).forEach(e => { if (e.rank <= 25) m[e.id] = e.rank; });
            _mmApRanks[weekId] = p ? m : null;
        }, () => {}).then(again);
    }
    if (!cached || Date.now() - cached.at >= ESPN_TTL_MS) {
        fetchSeasonRecords(season).then(d => render(d, null), err => render(null, err.message));
    }
}

function buildMmP12TableHtml(season, weekId, prevWeekId, showAp, data, error) {
    const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const alias = k => (CONFERENCE_DATA.aliases || {})[k] || k;
    const confs = conferenceTable(season);
    const big5 = new Set(mmBig5());
    const confOf = {};
    Object.entries(confs).forEach(([c, teams]) => teams.forEach(t => { confOf[t] = c; }));

    const quadSrc = quadsAvailable(season);
    const qd = _quadsData[season];
    const hasQuadsFile = !!QUAD_FILES?.[season]?.quads;
    const showNet = quadSrc === "net";
    const showResume = hasQuadsFile && Number(season) >= RESUME_FROM_SEASON;
    const apRanks = showAp ? _mmApRanks[weekId] : undefined;
    const blank = qd || !quadSrc ? "—" : "…";

    // Poll numbers from official ballots (same points as Official Overall).
    const ballotsOf = id => Object.entries(buildDeltaData(true)[id] || {})
        .filter(([u]) => u !== "Official Overall" && u !== "AP Overall").map(([, ts]) => ts.slice(0, 25));
    const ballots = ballotsOf(weekId);
    const pts = {}, spots = {};
    ballots.forEach(b => b.forEach((t, i) => {
        if (!t) return;
        pts[t] = (pts[t] || 0) + (25 - i);
        (spots[t] || (spots[t] = [])).push(i + 1);
    }));
    // Competition ranking (1, 2, 2, 4) by points among every vote-getter.
    const rankOf = p => {
        const r = {};
        Object.entries(p).sort((a, b) => b[1] - a[1]).forEach(([t, v], i, arr) => {
            r[t] = i && arr[i - 1][1] === v ? r[arr[i - 1][0]] : i + 1;
        });
        return r;
    };
    const pollRank = rankOf(pts);
    const prevPts = {};
    const prevBallots = prevWeekId ? ballotsOf(prevWeekId) : [];
    const prevVoters = {};
    prevBallots.forEach(b => b.forEach((t, i) => {
        if (!t) return;
        prevPts[t] = (prevPts[t] || 0) + (25 - i);
        prevVoters[t] = (prevVoters[t] || 0) + 1;
    }));
    // Share of the most points a team could get that week (25 from every official ballot).
    const share = (p, n) => n ? p / (25 * n) * 100 : null;
    const prevRank = rankOf(prevPts);

    // BPI rank among every D1 team in the quads file (competition ranking by score).
    const bpiRank = {};
    if (qd?.teams) {
        const s = Object.entries(qd.teams).filter(([, t]) => t.bpi != null).sort((a, b) => b[1].bpi - a[1].bpi);
        s.forEach(([k, t], i) => { bpiRank[k] = i && s[i - 1][1].bpi === t.bpi ? bpiRank[s[i - 1][0]] : i + 1; });
    }

    const rows = [];
    Object.entries(confs).forEach(([conf, teams]) => {
        if (big5.has(conf)) return;
        teams.forEach(team => {
            if (!pts[team] && !prevPts[team]) return;   // votes this week or last only
            const id = espnIdFor(team);
            const r = id && data ? data.byId[id] : null;
            const qk = alias(team);
            const t = qd?.teams?.[qk];
            const played = qd?.played?.[qk];
            let vsBig5 = null;
            if (played) {
                vsBig5 = { w: 0, l: 0 };
                played.forEach(g => {
                    if (!g.opp.key || !big5.has(confOf[g.opp.key])) return;
                    if (g.result === "W") vsBig5.w++; else if (g.result === "L") vsBig5.l++;
                });
            }
            const sp = spots[team] || [];
            const gp = r ? r.wins + r.losses : 0;
            rows.push({
                team, id, r, t, conf,
                pollRank: pollRank[team] ?? null,
                prevRank: prevRank[team] ?? null,
                // Rank change, positive = moved up; null unless ranked (received votes) in both polls.
                dRank: pollRank[team] && prevRank[team] ? prevRank[team] - pollRank[team] : null,
                prevPts: prevWeekId ? prevPts[team] || 0 : null,
                ptsPct: pts[team] ? share(pts[team], ballots.length) : null,
                prevPtsPct: prevPts[team] ? share(prevPts[team], prevBallots.length) : null,
                // Change in Pts % since the previous poll (percentage points; no votes counts as 0%).
                dPct: prevWeekId ? (share(pts[team] || 0, ballots.length) ?? 0) - (share(prevPts[team] || 0, prevBallots.length) ?? 0) : null,
                pts: pts[team] || 0,
                votes: sp.length,
                firsts: sp.filter(n => n === 1).length,
                prevVotes: prevWeekId ? prevVoters[team] || 0 : null,
                dVotes: prevWeekId ? sp.length - (prevVoters[team] || 0) : null,
                hi: sp.length ? Math.min(...sp) : null,
                // Worst spot; 26 (shown "NR") when any official voter left the team off.
                lo: sp.length ? (sp.length < ballots.length ? 26 : Math.max(...sp)) : null,
                avg: sp.length ? sp.reduce((a, b) => a + b, 0) / sp.length : null,
                ap: apRanks ? apRanks[id] ?? null : null,
                pct: gp ? r.wins / gp : null,
                confPct: (() => { const c = _mmRec(r?.confRecord); return c && c.w + c.l ? c.w / (c.w + c.l) : null; })(),
                vsBig5,
                net: showNet ? t?.rank ?? null : null,
                bpiRank: bpiRank[qk] ?? null,
                bpi: t?.bpi ?? null, sor: t?.sor ?? null, sos: t?.sos ?? null,
            });
        });
    });

    // Default order, then any header sort.
    const nullLast = (a, b, f) => (a == null) - (b == null) || (a == null ? 0 : f(a, b));
    rows.sort((a, b) => (b.pts - a.pts)
        || ((prevPts[b.team] || 0) - (prevPts[a.team] || 0))
        || nullLast(a.bpiRank, b.bpiRank, (x, y) => x - y)
        || nullLast(a.pct, b.pct, (x, y) => y - x)
        || conferenceDisplayName(a.team).localeCompare(conferenceDisplayName(b.team)));
    const shown = rows;
    const wlVal = x => x ? x.w - x.l * 0.001 : null;     // more wins first, then fewer losses
    const sortVal = {
        pollRank: x => x.pollRank, prevRank: x => x.prevRank, dRank: x => x.dRank,
        pts: x => x.pts, ptsPct: x => x.ptsPct, dPct: x => x.dPct, votes: x => x.votes, firsts: x => x.firsts, prevVotes: x => x.prevVotes, dVotes: x => x.dVotes, lo: x => x.lo,
        hi: x => x.hi, avg: x => x.avg, ap: x => x.ap, wl: x => x.pct, conf: x => x.confPct,
        vsBig5: x => wlVal(x.vsBig5),
        net: x => x.net, bpiRank: x => x.bpiRank, bpi: x => x.bpi, sor: x => x.sor, sos: x => x.sos,
        team: x => conferenceDisplayName(x.team), confName: x => x.conf,
    };
    if (_mmSort && sortVal[_mmSort.key]) {
        const f = sortVal[_mmSort.key], dir = _mmSort.dir;
        shown.sort((a, b) => nullLast(f(a), f(b), (x, y) => (typeof x === "string" ? x.localeCompare(y) : x - y) * dir));
    }

    // Columns: [key, label, tooltip, default sort dir (1 = ascending), group end?, show?, cell]
    const wl = x => x ? `${x.w}-${x.l}` : blank;
    const num1 = v => v == null ? blank : (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(1);
    const espnBlank = x => x.r ? null : "—";
    const cols = [
        ["confName", "Conf", "Conference", 1, true, true, x => MM_CONF_SHORT[x.conf] ? `<span class="mm-conf" title="${esc(x.conf)}">${MM_CONF_SHORT[x.conf]}</span>` : `<span class="mm-conf">${esc(x.conf)}</span>`],
        ["pollRank", "Rk", "Poll rank", 1, false, true, x => x.pollRank ?? "—"],
        ["prevRank", "P. Rk", "Previous poll rank", 1, false, !!prevWeekId, x => `<span class="mm-dim">${x.prevRank ?? "—"}</span>`],
        ["dRank", "ΔRk", "Rank change", -1, false, !!prevWeekId,
            x => x.dRank ? `<span class="${x.dRank > 0 ? "delta-up" : "delta-down"}">${x.dRank > 0 ? "+" : "−"}${Math.abs(x.dRank)}</span>` : x.dRank === 0 ? "0" : "—"],
        ["hi", "Hi", "Highest ballot rank", 1, false, true, x => x.hi ?? "—"],
        ["lo", "Lo", "Lowest ballot rank", 1, false, true, x => x.lo === 26 ? "NR" : x.lo ?? "—"],
        ["avg", "Avg", "Average ballot rank", 1, false, true, x => x.avg == null ? "—" : x.avg.toFixed(1)],
        ["ap", "AP", "AP rank", 1, false, showAp, x => apRanks === undefined ? "…" : x.ap ?? "—"],
        ["firsts", "#1", "First-place votes", -1, true, true, x => x.firsts || "—"],
        ["ptsPct", "Pts %", `% of max points (${25 * ballots.length})`, -1, false, true,
            x => x.ptsPct == null ? "—" : `<span title="${x.pts} pts">${x.ptsPct.toFixed(1)}%</span>`],
        ["dPct", "Pts Δ%", "Pts % change", -1, false, !!prevWeekId,
            x => x.dPct == null ? "—" : Math.abs(x.dPct) < 0.05 ? "0.0%"
                : `<span class="${x.dPct > 0 ? "delta-up" : "delta-down"}">${x.dPct > 0 ? "+" : "−"}${Math.abs(x.dPct).toFixed(1)}%</span>`],
        ["votes", "Voters", "Voters who ranked the team", -1, !prevWeekId, true, x => `${x.votes}<span class="mm-of">/${ballots.length}</span>`],
        ["prevVotes", "P. Voters", "Previous poll voters", -1, false, !!prevWeekId, x => `${x.prevVotes}<span class="mm-of">/${prevBallots.length}</span>`],
        ["dVotes", "ΔVoters", "Voter change", -1, true, !!prevWeekId,
            x => x.dVotes ? `${x.dVotes > 0 ? "+" : "−"}${Math.abs(x.dVotes)}` : "0"],
        ["wl", "W-L", "", -1, false, true, x => espnBlank(x) ?? `<b>${x.r.wins}-${x.r.losses}</b>`],
        ["conf", "Conf", "Conference record", -1, !hasQuadsFile, true, x => espnBlank(x) ?? esc(x.r.confRecord || "—")],
        ["vsBig5", "vs P5", "Record vs ACC, Big Ten, Big 12, SEC, Big East", -1, true, hasQuadsFile,
            x => x.vsBig5 ? (x.vsBig5.w + x.vsBig5.l ? wl(x.vsBig5) : "0-0") : blank],
        ["net", "NET", "NCAA NET rank", 1, false, showNet, x => x.net ?? blank],
        ["bpiRank", "BPI Rk", "BPI rank", 1, false, hasQuadsFile, x => x.bpiRank ?? blank],
        ["bpi", "BPI", "BPI rating", -1, false, hasQuadsFile, x => num1(x.bpi)],
        ["sor", "SOR", "Strength of Record rank", 1, false, showResume, x => x.sor ?? blank],
        ["sos", "SOS", "Strength of Schedule rank", 1, false, showResume, x => x.sos ?? blank],
    ].filter(c => c[5]);
    const COLS = 3 + cols.length;
    const arrow = key => _mmSort?.key === key ? (_mmSort.dir === 1 ? " ▲" : " ▼") : "";
    const th = (key, label, tip, dir, end, cls = "") =>
        `<th data-sort="${key}" data-dir="${dir}" class="mm-sortable${end ? " mm-sep" : ""}${_mmSort?.key === key ? " mm-sorted" : ""}${cls ? ` ${cls}` : ""}"${tip ? ` title="${esc(tip)}"` : ""}>${label}${arrow(key)}</th>`;
    const head = `<thead><tr><th>#</th><th></th>${th("team", "Team", "", 1, false, "team-col")}`
        + cols.map(([k, l, tip, dir, end]) => th(k, l, tip, dir, end)).join("")
        + `</tr></thead>`;

    if (!data) {
        const msg = error ? `Couldn't load records from ESPN (${esc(error)}). <span class="records-retry">Retry</span>` : "Loading";
        return `${head}<tbody><tr><td colspan="${COLS}" class="records-msg">${msg}</td></tr></tbody>`;
    }
    const body = shown.map((x, i) => {
        const name = conferenceDisplayName(x.team);
        const logo = `<img class="logo-sm records-logo" data-team="${esc(x.team)}"${x.id ? ` data-espn="${x.id}"` : ""} alt="">`;
        const cells = cols.map(([k, , , , end, , cell]) => `<td class="mm-${k}${end ? " mm-sep" : ""}">${cell(x)}</td>`).join("");
        const ranked = x.pts && !(shown[i + 1]?.pts) && !_mmSort && i < shown.length - 1;
        const cls = [x.r ? "records-team-row" : "", ranked ? "records-t25-end" : ""].filter(Boolean).join(" ");
        return `<tr${cls ? ` class="${cls}"` : ""}${x.r ? ` data-espn="${x.id}"` : ""}><td>${i + 1}</td><td>${logo}</td>`
            + `<td class="team-col">${esc(name)}</td>${cells}</tr>`;
    }).join("");
    return `${head}<tbody>${body || `<tr><td colspan="${COLS}" class="records-msg">No Mid-Major or Pac-12 team received votes this week or the previous poll.</td></tr>`}</tbody>`;
}

// ── Reports: shared framework ──────────────────────────────────────────────
// Every report but MM + P12 is a REPORTS[id] spec drawn by showReport(id) into the Year window
// (#season-stats-modal). The table gets classes season-records season-mmp12 season-report and
// data-report = id, so it shares MM + P12's look, header sorting and click-to-expand game lists.
// Shown seasons (2025+) only. Week navigation re-runs the open report (refreshWeekWindows()).
//   spec = {title, needs: {quads, ap, games}, gate(ctx) → message | null,
//           build(ctx, env) → {rows, cols, lead?: "team" | "none", expand?: false, line?(x, i, rows),
//                              empty, note?}}
//   ctx  = reportCtx(): season, weekId, weekLabel, prevWeekId, seasonTabs (this season's polls up to
//          the active one, oldest first), isAp (AP ballots), latest (the newest poll)
//   env  = {records (fetchSeasonRecords(), null while loading), recError, qd (_quadsData[season]),
//          ap (espnApPollForWeek(): undefined while loading, null if ESPN has none),
//          games (loadWeekGames(): undefined while loading)}
//   col  = {k, label, tip, dir (1 = ascending on the first click), sep (line after), show, cell(x), val(x)}
// Rows for teams carry team (ballot / logo name), key (canonical, CONFERENCE_DATA.aliases applied),
// id (ESPN), r (ESPN record), t (_quadsData team) from _rTeam(). Header clicks cycle default
// direction → reversed → the report's own order (_rptSort[id]).
let _rptToken = 0;
const _rptSort = {};            // report id → {key, dir} | null
const _rptAp = {};              // weekId → espnApPollForWeek() result (null: ESPN has none)
const _rptGames = {};           // weekId → loadWeekGames() result

const _rAlias = k => (CONFERENCE_DATA.aliases || {})[k] || k;
// "+3" / "−3" (rounded to digits), green / red unless plain; "0" for zero; "—" for null.
function _rSigned(v, digits = 0, suffix = "", plain = false) {
    if (v == null || Number.isNaN(v)) return "—";
    const r = Number(v.toFixed(digits));
    if (!r) return (0).toFixed(digits) + suffix;
    const s = `${r > 0 ? "+" : "−"}${Math.abs(r).toFixed(digits)}${suffix}`;
    return plain ? s : `<span class="${r > 0 ? "delta-up" : "delta-down"}">${s}</span>`;
}
// A poll rank: "NR" without votes, dimmed past #25 (rank among every vote-getter).
const _rRk = r => r == null ? "NR" : r > 25 ? `<span class="mm-dim">${r}</span>` : String(r);
const _r26 = r => r == null || r > 25 ? 26 : r;

function reportCtx() {
    const activeTab = document.querySelector(".week-tab.active");
    if (!activeTab) return null;
    const isApMode = _apCurrentYear !== null;
    const season = isApMode ? String(_apCurrentYear) : activeTab.dataset.year;
    const weekId = isApMode && _apCurrentWeekNum !== null ? `week-ap-${_apCurrentYear}-${_apCurrentWeekNum}` : activeTab.dataset.week;
    const tabs = isApMode ? getSortedApTabs() : getSortedTabs();
    const weekTab = tabs.find(t => t.dataset.week === weekId) || activeTab;
    const idx = tabs.indexOf(weekTab);
    const prevTab = idx >= 0 && tabs[idx + 1]?.dataset.year === weekTab.dataset.year ? tabs[idx + 1] : null;
    const seasonTabs = (idx >= 0 ? tabs.slice(idx) : [weekTab]).filter(t => t.dataset.year === weekTab.dataset.year).reverse();
    return {
        season, weekId, weekTab, isApMode,
        isAp: isApMode || ON_AP_PAGE || weekId.startsWith("week-ap-"),
        weekLabel: weekTextLabel(weekTab) || `Week ${displayWeekNum(weekTab)}`,
        prevWeekId: prevTab?.dataset.week || null, seasonTabs, latest: idx === 0,
    };
}
const _rWeekShort = tab => weekTextLabel(tab) || `Wk ${displayWeekNum(tab)}`;

// One poll from its official ballots (same points as Official Overall): pts / spots / rank (competition
// ranking among every vote-getter) keyed by ballot name, plus rankK / nameK by canonical key.
function reportPoll(weekId) {
    const week = (weekId && buildDeltaData(true)[weekId]) || {};
    const ballots = Object.entries(week).filter(([u]) => u !== "Official Overall" && u !== "AP Overall").map(([, ts]) => ts.slice(0, 25));
    const pts = {}, spots = {};
    ballots.forEach(b => b.forEach((t, i) => {
        if (!t) return;
        pts[t] = (pts[t] || 0) + 25 - i;
        (spots[t] || (spots[t] = [])).push(i + 1);
    }));
    const order = Object.keys(pts).sort((a, b) => pts[b] - pts[a]);
    const rank = {}, rankK = {}, nameK = {};
    order.forEach((t, i) => {
        rank[t] = i && pts[order[i - 1]] === pts[t] ? rank[order[i - 1]] : i + 1;
        rankK[_rAlias(t)] = rank[t];
        nameK[_rAlias(t)] = t;
    });
    const n = ballots.length;
    return {
        n, pts, spots, order, rank, rankK, nameK, nr: order.length + 1,
        top25: order.filter(t => rank[t] <= 25),
        votes: t => (spots[t] || []).length,
        pct: t => n ? (pts[t] || 0) / (25 * n) * 100 : null,
    };
}

// Metrics rank for every team in the season's quads data: by the average of the NET rank (once
// NET is the season's ranking), the BPI rank (by BPI score) and the SOR rank, whichever exist;
// ties by SOR, then BPI. null without data.
function reportMetrics(qd) {
    if (!qd?.teams) return null;
    const teams = qd.teams;
    const bpiRank = {};
    const byBpi = Object.entries(teams).filter(([, t]) => t.bpi != null).sort((a, b) => b[1].bpi - a[1].bpi);
    byBpi.forEach(([k, t], i) => { bpiRank[k] = i && byBpi[i - 1][1].bpi === t.bpi ? bpiRank[byBpi[i - 1][0]] : i + 1; });
    const useNet = qd.source === "net";
    const hasSor = Object.values(teams).some(t => t.sor != null);
    const comp = {};
    Object.entries(teams).forEach(([k, t]) => {
        const parts = [useNet ? t.rank : null, bpiRank[k], t.sor].filter(v => v != null);
        if (parts.length) comp[k] = parts.reduce((a, b) => a + b, 0) / parts.length;
    });
    const order = Object.keys(comp).sort((a, b) => comp[a] - comp[b]
        || (teams[a].sor ?? 999) - (teams[b].sor ?? 999) || (bpiRank[a] ?? 999) - (bpiRank[b] ?? 999));
    const rank = {};
    order.forEach((k, i) => { rank[k] = i + 1; });
    const label = [useNet && "NET", byBpi.length && "BPI", hasSor && "SOR"].filter(Boolean).join(" + ");
    return { bpiRank, rank, label };
}

function _rTeam(team, env, m) {
    const key = _rAlias(team);
    const id = espnIdFor(team);
    return {
        team, key, id,
        r: id && env.records ? env.records.byId[id] || null : null,
        t: env.qd?.teams?.[key] || null,
        bpiRank: m?.bpiRank[key] ?? null,
        mRank: m?.rank[key] ?? null,
    };
}

// Columns most reports end with: record, quads and metrics (by key; shown only when the season has them).
function _rStdCols(ctx, env, m) {
    const qAvail = quadsAvailable(ctx.season);
    const qd = env.qd;
    const hasQuadsFile = !!QUAD_FILES?.[ctx.season]?.quads;
    const blank = qAvail && !qd ? "…" : "—";
    const recBlank = env.records || env.recError ? "—" : "…";
    const rec = s => { const x = _mmRec(s); return x ? x.w + x.w / 100 - x.l / 1000 : null; };
    return {
        wl: { k: "wl", label: "W-L", tip: "Record (ESPN)", dir: -1, show: true,
            cell: x => x.r ? `<b>${x.r.wins}-${x.r.losses}</b>` : recBlank,
            val: x => x.r ? x.r.wins / Math.max(1, x.r.wins + x.r.losses) + x.r.wins / 1e4 : null },
        conf: { k: "conf", label: "Conf", tip: "Conference record (ESPN)", dir: -1, show: true,
            cell: x => x.r ? _wsEsc(x.r.confRecord || "—") : recBlank, val: x => rec(x.r?.confRecord) },
        q1: { k: "q1", label: "Q1", tip: `Quad 1 record (${qAvail === "net" ? "NCAA NET" : "BPI-based, unofficial"})`, dir: -1, show: !!qAvail,
            cell: x => x.t?.q1 ?? blank, val: x => rec(x.t?.q1) },
        net: { k: "net", label: "NET", tip: "NCAA NET rank", dir: 1, show: qAvail === "net",
            cell: x => x.t?.rank ?? blank, val: x => x.t?.rank ?? null },
        bpiRk: { k: "bpiRk", label: "BPI Rk", tip: "BPI rank (ESPN)", dir: 1, show: hasQuadsFile,
            cell: x => x.bpiRank ?? blank, val: x => x.bpiRank },
        sor: { k: "sor", label: "SOR", tip: "Strength of Record rank (ESPN)", dir: 1, show: hasQuadsFile && Number(ctx.season) >= RESUME_FROM_SEASON,
            cell: x => x.t?.sor ?? blank, val: x => x.t?.sor ?? null },
        sos: { k: "sos", label: "SOS", tip: "Strength of Schedule rank (ESPN)", dir: 1, show: hasQuadsFile && Number(ctx.season) >= RESUME_FROM_SEASON,
            cell: x => x.t?.sos ?? blank, val: x => x.t?.sos ?? null },
        metrics: { k: "metrics", label: "Metrics", dir: 1, show: !!qAvail,
            tip: `Avg of ${m?.label || "NET / BPI / SOR"} ranks`,
            cell: x => x.mRank ?? blank, val: x => x.mRank },
    };
}
const _rPollCols = (cur, prev) => ({
    rk: { k: "rk", label: "Rk", tip: "Poll rank (points)", dir: 1, show: true, cell: x => _rRk(x.rank), val: x => x.rank ?? 999 },
    prk: { k: "prk", label: "P. Rk", tip: "Previous poll rank", dir: 1, show: !!prev,
        cell: x => `<span class="mm-dim">${x.prevRank ?? "NR"}</span>`, val: x => x.prevRank ?? 999 },
    drk: { k: "drk", label: "ΔRk", tip: "Rank change", dir: -1, show: !!prev,
        cell: x => _rSigned(x.dRank), val: x => x.dRank },
    pct: { k: "pct", label: "Pts %", tip: `% of max points (${25 * cur.n})`, dir: -1, show: true,
        cell: x => x.pct ? `<span title="${cur.pts[x.team] || 0} pts">${x.pct.toFixed(1)}%</span>` : "—", val: x => x.pct },
    dpct: { k: "dpct", label: "Pts Δ%", tip: "Pts % change", dir: -1, show: !!prev,
        cell: x => _rSigned(x.dPct, 1, "%"), val: x => x.dPct },
    votes: { k: "votes", label: "Voters", tip: "Voters who ranked the team", dir: -1, show: true,
        cell: x => `${x.votes}<span class="mm-of">/${cur.n}</span>`, val: x => x.votes },
    dvotes: { k: "dvotes", label: "ΔVoters", tip: "Voter change", dir: -1, show: !!prev,
        cell: x => _rSigned(x.dVotes, 0, "", true), val: x => x.dVotes },
});
// Poll fields for a team row: rank, prevRank, dRank (NR = one past the last vote-getter), pct, dPct, votes, dVotes.
function _rPollFields(x, cur, prev) {
    x.rank = cur.rank[x.team] ?? null;
    x.pct = cur.pct(x.team);
    x.votes = cur.votes(x.team);
    if (prev) {
        x.prevRank = prev.rank[x.team] ?? null;
        x.dRank = (x.prevRank ?? prev.nr) - (x.rank ?? cur.nr);
        x.dPct = cur.pct(x.team) - prev.pct(x.team);
        x.dVotes = x.votes - prev.votes(x.team);
    }
    return x;
}

function showReport(id) {
    const spec = REPORTS[id];
    const ctx = reportCtx();
    if (!spec || !ctx) return;
    const modal = document.getElementById("season-stats-modal");
    const title = document.getElementById("season-stats-title");
    const table = document.getElementById("season-stats-table");
    _recordsRenderToken++;          // drop any Records render still in flight
    _mmToken++;                     // and any MM + P12 render (this table keeps its season-mmp12 look)
    const token = ++_rptToken;
    table.className = "season-records season-mmp12 season-report";
    table.dataset.report = id;
    document.getElementById("season-stats-box").style.minHeight = "";
    const head = `${ctx.season}${ctx.isApMode ? " AP" : ""} ${ctx.weekLabel} — ${spec.title}`;
    const titleHtml = note => `<span class="records-title-main">${_wsEsc(head)}</span>`
        + (note ? `<span class="records-note records-title-note">${note}</span>` : "");
    const live = () => token === _rptToken && table.classList.contains("season-report") && table.dataset.report === id;

    const gate = isHiddenYear(ctx.season) ? "Reports start with the 2025 season." : spec.gate?.(ctx);
    if (gate) {
        title.innerHTML = titleHtml("");
        table.innerHTML = `<tbody><tr><td class="records-msg">${_wsEsc(gate)}</td></tr></tbody>`;
        modal.classList.add("open");
        return;
    }
    const cached = espnCachedData(`records:${ctx.season}`);
    const env = { records: cached || null, recError: null };
    const render = () => {
        if (!live()) return;
        env.qd = _quadsData[ctx.season]?.error ? null : _quadsData[ctx.season];
        env.ap = _rptAp[ctx.weekId];
        env.games = _rptGames[ctx.weekId];
        let built;
        try { built = spec.build(ctx, env); }
        catch (e) { console.error(e); built = { rows: [], cols: [], empty: `Couldn't build this report (${e.message}).` }; }
        const notes = [built.note, env.recError && `couldn't load ESPN records (${_wsEsc(env.recError)})`,
            env.records?.stale && `couldn't refresh ESPN (${_wsEsc(env.records.stale)})`].filter(Boolean);
        title.innerHTML = titleHtml(notes.join(" · "));
        table.innerHTML = reportTableHtml(id, built);
        table.querySelectorAll("th[data-sort]").forEach(th => th.addEventListener("click", () => {
            const key = th.dataset.sort, dir = +th.dataset.dir, cur = _rptSort[id];
            _rptSort[id] = cur?.key === key ? (cur.dir === dir ? { key, dir: -dir } : null) : { key, dir };
            render();
        }));
        initRecordsLogos(table);
        const tbody = table.querySelector("tbody");
        tbody.addEventListener("click", e => {
            const opp = e.target.closest("[data-team].ws-opp, img.records-opp-logo[data-team]");
            if (opp) { toggleTeamHighlight(opp.dataset.team); return; }
            const tr = e.target.closest("tr.records-team-row");
            if (tr && tbody.contains(tr) && env.records) toggleTeamGames(tr, ctx.season, env.records);
        });
        if (env.records) tbody.querySelectorAll("tr.records-team-row").forEach(tr => {
            if (_recordsExpanded.has(`${ctx.season}:${tr.dataset.espn}`)) toggleTeamGames(tr, ctx.season, env.records, true);
        });
    };
    render();
    modal.classList.add("open");

    if (!cached || Date.now() - cached.at >= ESPN_TTL_MS) {
        fetchSeasonRecords(ctx.season).then(d => { env.records = d; env.recError = null; render(); },
            err => { env.recError = err.message; render(); });
    }
    const n = spec.needs || {};
    if (n.quads && quadsAvailable(ctx.season) && quadsDue(ctx.season)) {
        fetchQuads(ctx.season).then(render, render);
    }
    if (n.ap && !(ctx.weekId in _rptAp)) {
        espnApPollForWeek(ctx.weekId).then(p => { _rptAp[ctx.weekId] = p || null; }, () => { _rptAp[ctx.weekId] = null; }).then(render);
    }
    if (n.games) {
        const data = weekBallotData(ctx.weekId);
        (data ? loadWeekGames(ctx.weekId, data) : Promise.resolve({ win: null }))
            .then(res => { _rptGames[ctx.weekId] = res; render(); });
    }
}

function reportTableHtml(id, built) {
    const esc = _wsEsc;
    const sort = _rptSort[id];
    const cols = built.cols.filter(c => c && c.show !== false);
    const teamLead = built.lead !== "none";
    const rows = built.rows.slice();
    const nullLast = (a, b, f) => (a == null) - (b == null) || (a == null ? 0 : f(a, b));
    const sortCol = sort && (sort.key === "team" ? { val: x => conferenceDisplayName(x.team) } : cols.find(c => c.k === sort.key && c.val));
    if (sortCol) rows.sort((a, b) => nullLast(sortCol.val(a), sortCol.val(b), (x, y) => (typeof x === "string" ? x.localeCompare(y) : x - y) * sort.dir));
    const arrow = key => sort?.key === key ? (sort.dir === 1 ? " ▲" : " ▼") : "";
    const th = (key, label, tip, dir, sep, cls = "") =>
        `<th data-sort="${key}" data-dir="${dir}" class="mm-sortable${sep ? " mm-sep" : ""}${sort?.key === key ? " mm-sorted" : ""}${cls ? ` ${cls}` : ""}"${tip ? ` title="${esc(tip)}"` : ""}>${label}${arrow(key)}</th>`;
    const head = `<thead><tr><th>#</th>${teamLead ? `<th></th>${th("team", "Team", "", 1, false, "team-col")}` : ""}`
        + cols.map(c => c.val ? th(c.k, c.label, c.tip, c.dir ?? -1, c.sep) : `<th class="${c.sep ? "mm-sep" : ""}"${c.tip ? ` title="${esc(c.tip)}"` : ""}>${c.label}</th>`).join("")
        + `</tr></thead>`;
    const COLS = (teamLead ? 3 : 1) + cols.length;
    const expand = teamLead && built.expand !== false;
    const body = rows.map((x, i) => {
        const lead = teamLead
            ? `<td><img class="logo-sm records-logo" data-team="${esc(x.team)}"${x.id ? ` data-espn="${x.id}"` : ""} alt=""></td>`
                + `<td class="team-col">${esc(conferenceDisplayName(x.team))}</td>`
            : "";
        const cells = cols.map(c => `<td class="mm-${c.k}${c.sep ? " mm-sep" : ""}">${c.cell(x)}</td>`).join("");
        const line = !sortCol && built.line && i < rows.length - 1 && built.line(x, i, rows);
        const exp = expand && x.r && x.id;
        const cls = [exp ? "records-team-row" : "", line ? "records-t25-end" : ""].filter(Boolean).join(" ");
        return `<tr${cls ? ` class="${cls}"` : ""}${exp ? ` data-espn="${x.id}"` : ""}><td>${i + 1}</td>${lead}${cells}</tr>`;
    }).join("");
    return `${head}<tbody>${body || `<tr><td colspan="${COLS}" class="records-msg">${esc(built.empty || "Nothing to show.")}</td></tr>`}</tbody>`;
}

// Next poll deadline (ms): the coming Monday 10 AM ET (pickerPollKey()'s date).
function nextPollDeadlineMs() {
    const [y, m, d] = pickerPollKey().split("-").map(Number);
    const t = Date.UTC(y, m - 1, d, 15);   // 10 AM EST; 9 AM ET during DST, fixed below
    const h = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" }).format(t));
    return t - (h - 10) * 3600000;
}
// Standard normal CDF (Abramowitz–Stegun 7.1.26 erf, error < 1.5e-7).
function _rPhi(z) {
    const x = Math.abs(z) / Math.SQRT2, t = 1 / (1 + 0.3275911 * x);
    const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
    return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}
const REPORT_SIGMA = 10;        // BPI game-margin spread (pts), as in quads.py's SOR check
const _rFmtTime = (ms, withTime = true) => new Date(ms).toLocaleString([], {
    timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", ...(withTime ? { hour: "numeric", minute: "2-digit" } : {}),
});

const REPORTS = {
    // 1. Movers: every team in this poll's or the previous poll's top 25, by Pts % change, with the
    // games they played between the two deadlines (Userpoll weeks; loadWeekGames(), the same data as
    // Week Stats) and the best win / worst loss among them (resumeMarks(), seasons with quads-YEAR.json).
    movers: {
        title: "Movers", needs: { games: true, quads: true },
        gate: ctx => ctx.prevWeekId ? null : "Movers compares two polls, and this is the season's first.",
        build(ctx, env) {
            const cur = reportPoll(ctx.weekId), prev = reportPoll(ctx.prevWeekId);
            const g = env.games;
            const hasWin = !ctx.isAp && g?.win !== null;
            const hasMarks = !!env.qd?.marks && Object.keys(env.qd.marks).length > 0;
            const rows = [...new Set([...cur.top25, ...prev.top25])].map(team => {
                const x = _rPollFields(_rTeam(team, env, null), cur, prev);
                const games = g?.byTeam?.[x.id];
                x.failed = !!(g && (!x.id || g.failed?.has(x.id) || (g.byTeam && !games)));
                if (games) {
                    x.games = games;
                    x.gw = games.filter(r => r.result === "W").length;
                    x.gl = games.length - x.gw;
                    games.forEach(r => {
                        const mk = markOfGame(ctx.season, x.key, r);
                        if (mk?.qual != null && (x.bestW == null || mk.qual > x.bestW)) x.bestW = mk.qual;
                        if (mk?.sev != null && (x.worstL == null || mk.sev > x.worstL)) x.worstL = mk.sev;
                    });
                }
                x.rec = g?.records?.[x.id] || null;
                return x;
            });
            rows.sort((a, b) => b.dPct - a.dPct || b.dRank - a.dRank || (a.rank ?? 999) - (b.rank ?? 999));
            const P = _rPollCols(cur, prev);
            const wait = g === undefined ? "…" : "—";
            const gameCell = f => x => x.failed ? `<span title="ESPN schedule didn't load">!</span>` : x.games ? f(x) : wait;
            const cols = [
                P.rk, P.prk, { ...P.drk, sep: true },
                P.pct, { ...P.dpct, sep: true },
                P.votes, { ...P.dvotes, sep: true },
                { k: "rec", label: "Rec", tip: "Record at the poll deadline (ESPN)", dir: -1, show: hasWin,
                    cell: x => x.rec ? `<b>${x.rec[0]}-${x.rec[1]}</b>` : wait,
                    val: x => x.rec ? x.rec[0] / Math.max(1, x.rec[0] + x.rec[1]) : null },
                { k: "gwl", label: "Since", tip: "W-L since the previous poll", dir: -1, show: hasWin,
                    cell: gameCell(x => x.games.length ? `${x.gw}-${x.gl}` : "—"), val: x => x.games ? x.gw - x.gl * 1.01 : null },
                { k: "games", label: "Games since last poll", show: hasWin, sep: !hasMarks,
                    cell: gameCell(x => x.games.length ? `<div class="ws-res-list">${x.games.map(weekGameChipHtml).join("")}</div>` : "—") },
                { k: "bestw", label: "Best W", tip: WIN_TIP.replace("Best win", "Best win since the last poll"), dir: -1, show: hasWin && hasMarks,
                    cell: gameCell(x => x.bestW == null ? "—" : `<span class="${winClass(x.bestW).trim()}">${sevText(x.bestW)}</span>`), val: x => x.bestW ?? null },
                { k: "worstl", label: "Worst L", tip: SEV_TIP.replace("Worst loss", "Worst loss since the last poll"), dir: -1, show: hasWin && hasMarks, sep: true,
                    cell: gameCell(x => x.worstL == null ? "—" : `<span class="${sevClass(x.worstL).trim()}">${sevText(x.worstL)}</span>`), val: x => x.worstL ?? null },
            ];
            const win = g?.win;
            const fmt = ms => new Date(ms).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
            return {
                rows, cols,
                line: (x, i, all) => x.dPct > 0 && !(all[i + 1].dPct > 0),
                note: win ? `games ${fmt(win.start)} – ${fmt(win.end)}` : ctx.isAp ? "games need a Userpoll week" : "",
                empty: "No teams in either poll's top 25.",
            };
        },
    },

    // 2. Résumé vs Rank: the poll's top 25 plus the metrics' top 25 (reportMetrics()), by Gap =
    // metrics rank − poll rank (unranked = 26): + = the poll is higher on the team than its numbers.
    resume: {
        title: "Résumé vs Rank", needs: { quads: true },
        gate: ctx => quadsAvailable(ctx.season) ? null : "This report needs NET or BPI data, which this season doesn't have.",
        build(ctx, env) {
            const cur = reportPoll(ctx.weekId);
            const m = reportMetrics(env.qd);
            if (!m) return { rows: [], cols: [], empty: _quadsData[ctx.season]?.error ? `Couldn't load metrics (${_quadsData[ctx.season].error}).` : "Loading metrics…" };
            const metricTop = Object.keys(m.rank).filter(k => m.rank[k] <= 25);
            const names = new Set(cur.top25);
            metricTop.forEach(k => { if (!(k in cur.nameK) || !names.has(cur.nameK[k])) names.add(cur.nameK[k] || k); });
            const rows = [...names].map(team => {
                const x = _rPollFields(_rTeam(team, env, m), cur, null);
                x.gap = x.mRank == null ? null : x.mRank - _r26(x.rank);
                return x;
            });
            rows.sort((a, b) => (a.gap == null) - (b.gap == null) || (a.gap == null ? 0 : b.gap - a.gap) || _r26(a.rank) - _r26(b.rank) || (a.mRank ?? 999) - (b.mRank ?? 999));
            const S = _rStdCols(ctx, env, m);
            const cols = [
                { k: "rk", label: "Rk", tip: "Poll rank (points)", dir: 1, cell: x => _rRk(x.rank), val: x => x.rank ?? 999 },
                S.metrics,
                { k: "gap", label: "Gap", dir: -1, sep: true,
                    tip: "Metrics rank − poll rank",
                    cell: x => x.gap == null ? "—" : `<span class="${Math.abs(x.gap) >= 5 ? "rpt-big" : ""}">${_rSigned(x.gap, 0, "", true)}</span>`,
                    val: x => x.gap },
                S.wl, { ...S.conf, sep: true }, S.q1, S.net, S.bpiRk, S.sor, S.sos,
            ];
            const asOf = env.qd.asOf ? ` as of ${new Date(env.qd.asOf).toLocaleDateString([], { month: "short", day: "numeric" })}` : "";
            return {
                rows, cols,
                line: (x, i, all) => x.gap > 0 && !(all[i + 1].gap > 0),
                note: `metrics: ${m.label}${asOf}`,
                empty: "No ranked teams this week.",
            };
        },
    },

    // 3. Userpoll vs AP: the two top 25s side by side (ESPN's AP poll for the same week, like the
    // AP 25 row), by the size of the disagreement; Closer = which poll is nearer the metrics rank.
    "vs-ap": {
        title: "Userpoll vs AP", needs: { ap: true, quads: true },
        gate: ctx => ctx.isAp ? "Open a Userpoll week to compare it with the AP poll." : null,
        build(ctx, env) {
            if (env.ap === undefined) return { rows: [], cols: [], empty: "Loading the AP poll from ESPN…" };
            if (!env.ap) return { rows: [], cols: [], empty: "ESPN has no AP poll for this week." };
            const cur = reportPoll(ctx.weekId);
            const m = reportMetrics(env.qd);
            const apRank = {}, apPts = {};
            const apVoters = env.ap.ranks.reduce((s, e) => s + e.fpv, 0);
            env.ap.ranks.forEach(e => {
                const k = espnTeamKey(e.id);
                if (!k) return;
                if (e.rank <= 25) apRank[k] = e.rank;
                apPts[k] = e.pts;
            });
            const names = new Set(cur.top25);
            Object.keys(apRank).forEach(k => names.add(cur.nameK[k] || k));
            const rows = [...names].map(team => {
                const x = _rPollFields(_rTeam(team, env, m), cur, null);
                x.ap = apRank[x.key] ?? null;
                x.diff = _r26(x.ap) - _r26(x.rank);
                x.apPct = apVoters ? (apPts[x.key] || 0) / (25 * apVoters) * 100 : null;
                x.dPct = x.apPct == null ? null : (x.pct || 0) - x.apPct;
                if (x.diff && x.mRank != null) {
                    const du = Math.abs(x.mRank - _r26(x.rank)), da = Math.abs(x.mRank - _r26(x.ap));
                    x.closer = du < da ? "UP" : da < du ? "AP" : "=";
                }
                return x;
            });
            rows.sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff) || _r26(a.rank) - _r26(b.rank) || _r26(a.ap) - _r26(b.ap));
            const S = _rStdCols(ctx, env, m);
            const cols = [
                { k: "rk", label: "Userpoll", tip: "Userpoll rank (points)", dir: 1, cell: x => _rRk(x.rank), val: x => x.rank ?? 999 },
                { k: "ap", label: "AP", tip: "AP rank (ESPN)", dir: 1, cell: x => x.ap ?? "NR", val: x => x.ap ?? 999 },
                { k: "diff", label: "Diff", dir: -1, sep: true, tip: "AP rank − Userpoll rank",
                    cell: x => `<span class="${Math.abs(x.diff) >= 5 ? "rpt-big" : ""}">${_rSigned(x.diff, 0, "", true)}</span>`, val: x => x.diff },
                { k: "pct", label: "UP %", tip: `Userpoll % of max points (${25 * cur.n})`, dir: -1,
                    cell: x => x.pct ? `${x.pct.toFixed(1)}%` : "—", val: x => x.pct },
                { k: "appct", label: "AP %", tip: `AP % of max points (${25 * apVoters})`, dir: -1,
                    cell: x => x.apPct ? `${x.apPct.toFixed(1)}%` : "—", val: x => x.apPct },
                { k: "dpct", label: "Δ%", tip: "Userpoll % − AP %", dir: -1, sep: true,
                    cell: x => _rSigned(x.dPct, 1, "%", true), val: x => x.dPct },
                S.metrics,
                { k: "closer", label: "Closer", tip: "Poll nearer the metrics rank", dir: 1, sep: true, show: S.metrics.show,
                    cell: x => x.closer ? `<span class="rpt-closer${x.closer === "=" ? " mm-dim" : ""}">${x.closer}</span>` : "—", val: x => x.closer ?? null },
                S.wl, S.bpiRk, S.sor,
            ];
            const split = rows.filter(x => Math.abs(x.diff) >= 3 && x.closer);
            const up = split.filter(x => x.closer === "UP").length, ap = split.filter(x => x.closer === "AP").length;
            return {
                rows, cols,
                line: (x, i, all) => Math.abs(x.diff) >= 3 && Math.abs(all[i + 1].diff) < 3,
                note: split.length ? `3+ spot splits: metrics side with the Userpoll ${up}, the AP ${ap}` : "",
                empty: "No ranked teams this week.",
            };
        },
    },

    // 4. On the Doorstep: poll places 20–35, with the points margin to the #25 line, voter trend,
    // the last four polls' ranks, résumé, and (latest poll only) the next game.
    doorstep: {
        title: "On the Doorstep", needs: { quads: true },
        build(ctx, env) {
            const cur = reportPoll(ctx.weekId), prev = ctx.prevWeekId ? reportPoll(ctx.prevWeekId) : null;
            const m = reportMetrics(env.qd);
            const at = i => cur.pts[cur.order[i]] ?? 0;
            const trendTabs = ctx.seasonTabs.slice(-4);
            const polls = trendTabs.map(t => reportPoll(t.dataset.week));
            const now = Date.now();
            const rows = cur.order.slice(19, 35).map(team => {
                const x = _rPollFields(_rTeam(team, env, m), cur, prev);
                x.pts = cur.pts[team];
                x.margin = x.rank <= 25 ? x.pts - at(25) : x.pts - at(24);
                x.trend = polls.map(p => p.rank[team] ?? null);
                if (ctx.latest && env.qd?.upcoming) {
                    x.next = (env.qd.upcoming[x.key] || []).find(g => Date.parse(g.dateOnly ? `${g.date}T23:00:00Z` : g.date) > now) || null;
                }
                return x;
            });
            const S = _rStdCols(ctx, env, m);
            const P = _rPollCols(cur, prev);
            const nextCell = x => {
                const g = x.next;
                if (!g) return env.qd ? "—" : "…";
                const name = g.opp.key ? conferenceDisplayName(g.opp.key) : g.opp.name || "TBD";
                const rk = g.opp.key ? cur.rankK[g.opp.key] : null;
                const day = _rFmtTime(Date.parse(g.dateOnly ? `${g.date}T17:00:00Z` : g.date), false);
                return `<span class="rpt-next" title="${_wsEsc(day)}">${g.site === "H" ? "vs" : g.site === "A" ? "@" : "N"} `
                    + `${rk && rk <= 25 ? `<span class="mm-dim">${rk}</span> ` : ""}${_wsEsc(name)}</span>`;
            };
            const cols = [
                P.rk, P.prk, { ...P.drk, sep: true },
                { k: "pts", label: "Pts", dir: -1, cell: x => x.pts, val: x => x.pts },
                { k: "margin", label: "Line", dir: -1, tip: "Points from the Top 25 cutoff",
                    cell: x => _rSigned(x.margin, 0, "", true), val: x => x.margin },
                P.votes, { ...P.dvotes, sep: true },
                { k: "trend", label: "Trend", sep: true, tip: `Rank in the last ${trendTabs.length} polls`,
                    cell: x => `<span class="rpt-trend">${x.trend.map((r, i) => i === x.trend.length - 1 ? `<b>${r ?? "NR"}</b>` : `<span class="mm-dim">${r ?? "NR"}</span>`).join(" ")}</span>` },
                S.wl, S.conf, S.q1, S.net, S.bpiRk, { ...S.sor, sep: ctx.latest },
                { k: "next", label: "Next", tip: "Next game", show: ctx.latest && !!quadsAvailable(ctx.season), cell: nextCell },
            ];
            return {
                rows, cols,
                line: (x, i, all) => x.rank <= 25 && !(all[i + 1].rank <= 25),
                empty: "Fewer than 20 teams received votes.",
            };
        },
    },

    // 5. Season Arc: every team ranked at any poll so far, first poll vs now, by the change.
    arc: {
        title: "Season Arc", needs: { quads: true },
        gate: ctx => ctx.seasonTabs.length >= 2 ? null : "Season Arc needs at least two polls.",
        build(ctx, env) {
            const polls = ctx.seasonTabs.map(t => reportPoll(t.dataset.week));
            const N = polls.length;
            const m = reportMetrics(env.qd);
            const top = r => r != null && r <= 25 ? r : null;
            const names = new Set(polls.flatMap(p => p.top25));
            const rows = [...names].map(team => {
                const x = _rTeam(team, env, m);
                const path = polls.map(p => top(p.rank[team]));
                x.pre = path[0]; x.now = path[N - 1];
                x.d = _r26(x.pre) - _r26(x.now);
                const ranked = path.filter(r => r != null);
                x.peak = Math.min(...ranked);
                x.peakN = ranked.filter(r => r === x.peak).length;
                x.low = ranked.length < N ? null : Math.max(...ranked);
                x.ranked = ranked.length;
                x.streak = 0;
                for (let i = N - 1; i >= 0 && path[i] != null; i--) x.streak++;
                x.path = path;
                return x;
            });
            rows.sort((a, b) => b.d - a.d || _r26(a.now) - _r26(b.now) || _r26(a.pre) - _r26(b.pre));
            const S = _rStdCols(ctx, env, m);
            const first = _rWeekShort(ctx.seasonTabs[0]);
            const cols = [
                { k: "pre", label: "First", tip: `Rank in the first poll (${first})`, dir: 1, cell: x => x.pre ?? "NR", val: x => _r26(x.pre) },
                { k: "now", label: "Now", tip: `Rank in this poll (${ctx.weekLabel})`, dir: 1, cell: x => x.now ?? "NR", val: x => _r26(x.now) },
                { k: "d", label: "Δ", tip: "Spots gained since the first poll", dir: -1, sep: true, cell: x => _rSigned(x.d), val: x => x.d },
                { k: "path", label: "Path", sep: true, tip: `Rank in each poll, ${first} → ${ctx.weekLabel}`,
                    cell: x => `<span class="rpt-path">${x.path.map(r => `<span class="rpt-cell rpt-t${r == null ? 0 : r === 1 ? 1 : r <= 5 ? 2 : r <= 10 ? 3 : r <= 15 ? 4 : 5}" title="${r ?? "NR"}"></span>`).join("")}</span>` },
                { k: "peak", label: "Peak", tip: "Best rank (× polls there)", dir: 1,
                    cell: x => `${x.peak}${x.peakN > 1 ? `<span class="mm-of">×${x.peakN}</span>` : ""}`, val: x => x.peak - x.peakN / 100 },
                { k: "low", label: "Low", tip: "Worst rank", dir: 1, sep: true, cell: x => x.low ?? "NR", val: x => _r26(x.low) },
                { k: "ranked", label: "Ranked", tip: "Polls in the top 25", dir: -1, cell: x => `${x.ranked}<span class="mm-of">/${N}</span>`, val: x => x.ranked },
                { k: "streak", label: "Streak", tip: "Consecutive polls in the Top 25", dir: -1, sep: true,
                    cell: x => x.streak || "—", val: x => x.streak },
                S.wl, S.bpiRk, S.sor,
            ];
            return {
                rows, cols,
                line: (x, i, all) => x.d > 0 && !(all[i + 1].d > 0),
                note: `${N} polls, ${first} → ${ctx.weekLabel}`,
                empty: "No ranked teams yet.",
            };
        },
    },

    // 6. Week Ahead: upcoming games before the next poll deadline for teams receiving votes (quads
    // snapshot's unplayed games; latest poll only), by Stakes = for each top-25 side, (26 − its
    // rank) × its chance to lose, from BPI (margin = BPI difference ± SEV_HOME, σ REPORT_SIGMA).
    ahead: {
        title: "Week Ahead", needs: { quads: true }, lead: "none",
        gate: ctx => !ctx.latest ? "Week Ahead covers the newest poll; go to the latest week."
            : !QUAD_FILES?.[ctx.season]?.quads ? "Week Ahead needs this season's schedule data." : null,
        build(ctx, env) {
            const qd = env.qd;
            if (!qd?.upcoming) return { lead: "none", rows: [], cols: [], empty: _quadsData[ctx.season]?.error ? `Couldn't load schedules (${_quadsData[ctx.season].error}).` : "Loading schedules…" };
            const cur = reportPoll(ctx.weekId);
            const now = Date.now(), end = nextPollDeadlineMs();
            const seen = new Set(), rows = [];
            const bpiOf = k => k ? qd.teams[k]?.bpi ?? null : NON_D1_BPI;
            Object.keys(cur.rankK).forEach(key => {
                (qd.upcoming[key] || []).forEach(g => {
                    const t = Date.parse(g.dateOnly ? `${g.date}T17:00:00Z` : g.date);
                    if (!(t > now && t <= end)) return;
                    const okey = g.opp.key || null;
                    const tag = `${String(g.date).slice(0, 10)}:${[key, okey || g.opp.id].sort().join("|")}`;
                    if (seen.has(tag)) return;
                    seen.add(tag);
                    const side = (k, id, name, site) => ({ key: k, id: id || (k ? espnIdFor(k) : null), name: k ? (cur.nameK[k] || k) : name || "non-D1",
                        rank: k ? cur.rankK[k] ?? null : null, bpi: bpiOf(k), site });
                    let A = side(key, null, null, g.site);
                    let B = side(okey, g.opp.id, g.opp.name, g.site === "H" ? "A" : g.site === "A" ? "H" : "N");
                    if (_r26(B.rank) < _r26(A.rank) || (_r26(B.rank) === _r26(A.rank) && (B.bpi ?? -99) > (A.bpi ?? -99))) [A, B] = [B, A];
                    const margin = A.bpi != null && B.bpi != null ? A.bpi - B.bpi + (A.site === "H" ? SEV_HOME : A.site === "A" ? -SEV_HOME : 0) : null;
                    const pA = margin == null ? null : _rPhi(margin / REPORT_SIGMA);
                    const stakes = pA == null ? null
                        : (A.rank && A.rank <= 25 ? (26 - A.rank) * (1 - pA) : 0) + (B.rank && B.rank <= 25 ? (26 - B.rank) * pA : 0);
                    if (!(stakes >= 0.5 || (A.rank && B.rank))) return;
                    rows.push({ t, A, B, margin, pA, stakes, dateOnly: g.dateOnly });
                });
            });
            rows.sort((a, b) => (b.stakes ?? -1) - (a.stakes ?? -1) || a.t - b.t);
            const teamCell = s => {
                const logo = s.key
                    ? `<img class="logo-sm records-logo" data-team="${_wsEsc(s.name)}"${s.id ? ` data-espn="${s.id}"` : ""} alt="">`
                    : logoFillerHtml("logo-sm", s.name);
                return `<span class="rpt-side">${logo}${s.rank ? `<span class="rpt-rk${s.rank > 25 ? " mm-dim" : ""}">${s.rank}</span>` : ""}`
                    + `<span class="rpt-name">${_wsEsc(s.key ? conferenceDisplayName(s.name) : s.name)}</span></span>`;
            };
            const cols = [
                { k: "when", label: "When (ET)", dir: 1, cell: x => _wsEsc(_rFmtTime(x.t, !x.dateOnly)), val: x => x.t },
                { k: "a", label: "Team", cell: x => teamCell(x.A), val: x => _r26(x.A.rank) + (x.A.rank ? 0 : 1), dir: 1 },
                { k: "site", label: "", cell: x => `<span class="mm-dim">${x.A.site === "H" ? "vs" : x.A.site === "A" ? "@" : "N"}</span>` },
                { k: "b", label: "Opponent", sep: true, cell: x => teamCell(x.B), val: x => _r26(x.B.rank) + (x.B.rank ? 0 : 1), dir: 1 },
                { k: "pa", label: "Win %", tip: "Team's chance to win (BPI)", dir: -1,
                    cell: x => x.pA == null ? "—" : `${Math.round(x.pA * 100)}%`, val: x => x.pA },
                { k: "line", label: "Line", tip: "BPI spread", dir: 1,
                    cell: x => x.margin == null ? "—" : Math.abs(x.margin) < 0.05 ? "PK" : `${x.margin > 0 ? "−" : "+"}${Math.abs(x.margin).toFixed(1)}`, val: x => x.margin == null ? null : -x.margin },
                { k: "stakes", label: "Stakes", dir: -1, sep: true,
                    tip: "Poll spots at risk",
                    cell: x => x.stakes == null ? "—" : `<span class="${x.stakes >= 8 ? "rpt-big" : ""}">${x.stakes.toFixed(1)}</span>`, val: x => x.stakes },
            ];
            const fetched = qd.fetched ? ` · schedules as of ${new Date(qd.fetched).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : "";
            return {
                lead: "none", rows, cols,
                note: `through ${_rFmtTime(end)} ET${fetched}`,
                empty: "No games for ranked teams before the next poll.",
            };
        },
    },

    // 7. Loss Reaction: every loss by a team in the previous poll's top 25, season to date (Userpoll
    // weeks; games by UTC day from quads-YEAR.json, placed at noon UTC in the poll windows), with
    // the rank change it got and the change a least-squares fit over the season's rows expects
    // (ΔRk ≈ a + b × losses + c × severity, severity = Σ max(0, loss severity)).
    losses: {
        title: "Loss Reaction", needs: { quads: true }, expand: false,
        gate: ctx => ctx.isAp ? "Loss Reaction uses Userpoll deadlines; open a Userpoll week."
            : !QUAD_FILES?.[ctx.season]?.quads ? "Loss Reaction needs this season's game data." : null,
        build(ctx, env) {
            const qd = env.qd;
            if (!qd?.played) return { rows: [], cols: [], expand: false, empty: _quadsData[ctx.season]?.error ? `Couldn't load games (${_quadsData[ctx.season].error}).` : "Loading games…" };
            const rows = [];
            let prevPoll = null;
            ctx.seasonTabs.forEach((tab, i) => {
                const poll = reportPoll(tab.dataset.week);
                const win = i ? pollResultsWindow(tab.dataset.week) : null;
                if (win && prevPoll) prevPoll.top25.forEach(team => {
                    const x = _rTeam(team, env, null);
                    const inWin = (qd.played[x.key] || []).filter(g => {
                        const t = Date.parse(`${g.date}T12:00:00Z`);
                        return t > win.start && t <= win.end;
                    });
                    const ls = inWin.filter(g => g.result === "L");
                    if (!ls.length) return;
                    x.tab = tab; x.wk = Number(tab.dataset.weeknum);
                    x.before = prevPoll.rank[team];
                    x.after = poll.rank[team] ?? null;
                    x.d = x.before - _r26(x.after);
                    x.nL = ls.length; x.nW = inWin.length - ls.length;
                    x.losses = ls.map(g => ({ g, sev: qd.marks?.[x.key]?.[`${g.date}:${g.opp.id}`]?.sev ?? null }));
                    x.sev = x.losses.reduce((s, l) => s + Math.max(0, l.sev ?? 0), 0);
                    rows.push(x);
                });
                prevPoll = poll;
            });
            // Least squares: d ≈ a + b·nL + c·sev (normal equations, 3×3, Cramer's rule).
            let fit = null;
            if (rows.length >= 8) {
                const X = rows.map(x => [1, x.nL, x.sev]), y = rows.map(x => x.d);
                const A = [0, 1, 2].map(i => [0, 1, 2].map(j => X.reduce((s, r) => s + r[i] * r[j], 0)));
                const v = [0, 1, 2].map(i => X.reduce((s, r, k) => s + r[i] * y[k], 0));
                const det = M => M[0][0] * (M[1][1] * M[2][2] - M[1][2] * M[2][1]) - M[0][1] * (M[1][0] * M[2][2] - M[1][2] * M[2][0]) + M[0][2] * (M[1][0] * M[2][1] - M[1][1] * M[2][0]);
                const D = det(A);
                if (Math.abs(D) > 1e-9) fit = [0, 1, 2].map(c => det(A.map((r, i) => r.map((val, j) => j === c ? v[i] : val))) / D);
            }
            if (!fit && rows.length) { const mean = rows.reduce((s, x) => s + x.d, 0) / rows.length; fit = [mean, 0, 0]; }
            rows.forEach(x => { x.exp = fit[0] + fit[1] * x.nL + fit[2] * x.sev; x.vs = x.d - x.exp; });
            rows.sort((a, b) => a.vs - b.vs || b.wk - a.wk);
            const chip = (x, l) => {
                const g = l.g;
                const chipHtml = weekGameChipHtml({ ...g, date: `${g.date}T12:00:00Z`, result: "L", oppRank: null, oppSeed: null, note: "" });
                return `<span class="rpt-loss">${chipHtml}${l.sev == null ? "" : `<span class="rpt-sev${sevClass(l.sev)}" title="Loss severity">${sevText(l.sev)}</span>`}</span>`;
            };
            const cols = [
                { k: "wk", label: "Poll", tip: "The poll that followed the loss", dir: -1, cell: x => _wsEsc(_rWeekShort(x.tab)), val: x => x.wk },
                { k: "before", label: "Before", tip: "Rank in the poll before the loss", dir: 1, cell: x => x.before, val: x => x.before },
                { k: "after", label: "After", tip: "Rank in the next poll", dir: 1, cell: x => _rRk(x.after), val: x => x.after ?? 999 },
                { k: "d", label: "ΔRk", tip: "Rank change", dir: 1, sep: true, cell: x => _rSigned(x.d), val: x => x.d },
                { k: "games", label: "Losses", cell: x => `<div class="ws-res-list">${x.losses.map(l => chip(x, l)).join("")}</div>` },
                { k: "wl", label: "W-L", tip: "Record between the two polls", dir: -1, sep: true, cell: x => `${x.nW}-${x.nL}`, val: x => x.nW - x.nL * 1.01 },
                { k: "sev", label: "Sev", tip: "Total loss severity", dir: -1, cell: x => sevText(x.sev), val: x => x.sev },
                { k: "exp", label: "Exp", tip: "Expected rank change", dir: 1, cell: x => _rSigned(x.exp, 1, "", true), val: x => x.exp },
                { k: "vs", label: "vs Exp", dir: 1, sep: true, tip: "Actual − expected rank change",
                    cell: x => _rSigned(x.vs, 1), val: x => x.vs },
            ];
            const sevPer10 = fit ? fit[2] * 10 : 0;
            return {
                rows, cols, expand: false,
                line: (x, i, all) => x.vs < 0 && !(all[i + 1].vs < 0),
                note: rows.length >= 8
                    ? `fit over ${rows.length}: a loss ≈ ${_rSigned(fit[0] + fit[1], 1, "", true)} spots, ${_rSigned(sevPer10, 1, "", true)} per 10 severity · severity from current BPI`
                    : rows.length ? `only ${rows.length} rows: expected = the average` : "",
                empty: "No ranked team has lost between two polls yet.",
            };
        },
    },
};

// Reports menu (Shift+M): a list of report launchers. Add a handler to
// REPORT_ACTIONS keyed by the item's data-report (markup in build_full_html()).
const REPORT_ACTIONS = {
    "mm-p12": showMmP12Report,
    ...Object.fromEntries(Object.keys(REPORTS).map(id => [id, () => showReport(id)])),
};

// Locked reports (data-locked-report): only the lock icon while the dev PIN is locked;
// unlocked, the name (no lock) and a live data-report id.
function syncReportLocks() {
    const unlocked = isKeybindsUnlocked();
    document.querySelectorAll("#reports-list [data-locked-report]").forEach(btn => {
        const name = btn.querySelector("span").textContent;
        btn.classList.toggle("placeholder", !unlocked);
        btn.classList.toggle("report-locked", !unlocked);
        btn.dataset.report = unlocked ? btn.dataset.lockedReport : "";
        btn.setAttribute("aria-label", unlocked ? name : "Locked report");
        if (unlocked) { btn.removeAttribute("aria-disabled"); btn.title = btn.dataset.title; }
        else { btn.setAttribute("aria-disabled", "true"); btn.removeAttribute("title"); }
    });
}

function showReportsModal() {
    const modal = document.getElementById("reports-modal");
    syncReportLocks();
    modal.classList.add("open");
    modal.querySelector(".report-item")?.focus();
}

document.getElementById("reports-list").addEventListener("click", e => {
    const btn = e.target.closest(".report-item");
    const action = btn && REPORT_ACTIONS[btn.dataset.report];
    if (!action) return;
    document.getElementById("reports-modal").classList.remove("open");
    action();
});

// Plain ↑/↓ move between items while the menu is open (Enter/Space click the focused one).
document.getElementById("reports-list").addEventListener("keydown", e => {
    if (e.shiftKey || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    const items = [...document.querySelectorAll("#reports-list .report-item")];
    const i = items.indexOf(document.activeElement);
    if (i < 0) return;
    e.preventDefault();
    items[(i + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length].focus();
});

// Window frame: every .window (except the PIN prompt) gets a ✕ in its top-right corner.
// closeWindow() does what a backdrop click on that window does.
function closeWindow(modal) {
    if (!modal) return;
    if (modal.id === "share-modal") { closeShareImage(); return; }
    modal.classList.remove("open");
}
function initWindowClose() {
    document.querySelectorAll(".window-modal > .window").forEach(box => {
        if (box.id === "pin-box" || box.id === "command-box" || box.querySelector(":scope > .window-close")) return;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "window-close";
        btn.setAttribute("aria-label", "Close");
        btn.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
        btn.addEventListener("click", e => { e.stopPropagation(); closeWindow(box.parentElement); });
        box.prepend(btn);
    });
}
initWindowClose();

["tenure-modal", "conference-modal", "reports-modal", "settings-modal"].forEach(id => {
    document.getElementById(id).addEventListener("click", e => {
        if (e.target === e.currentTarget) e.currentTarget.classList.remove("open");
    });
});

// Keyboard shortcuts

["keybind-legend-modal", "season-stats-modal", "heatmap-modal"].forEach(id => {
    document.getElementById(id).addEventListener("click", e => {
        if (e.target === e.currentTarget) e.currentTarget.classList.remove("open");
    });
});


(function() {
    let _resizeTimer;
    window.addEventListener("resize", () => {
        clearTimeout(_resizeTimer);
        _resizeTimer = setTimeout(updateAvgRankLines, 50);
    });
})();


// Prev/next week arrows floated into the Stats > Week modal
// titles. Same chevrons as the header's #week-arrows and shown under the same
// Settings toggle (body.show-week-arrows); navigateWeek() re-renders whichever
// of those modals is open.
function modalWeekArrowsHtml() {
    const chev = d => `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`;
    return `<span class="modal-week-arrows">`
        + `<button type="button" class="week-arrow" aria-label="Previous week" onclick="navigateWeek(-1)">${chev("M15 5l-7 7 7 7")}</button>`
        + `<button type="button" class="week-arrow" aria-label="Next week" onclick="navigateWeek(1)">${chev("M9 5l7 7-7 7")}</button>`
        + `</span>`;
}

// Step one week forward (dir = 1) or back (dir = -1). Shared by Shift+←/→
// and the optional header arrows (#week-arrows).
// Re-render any open week-specific window for the week just navigated to (Shift+←/→ and the
// header week arrows). Add new week-specific windows here. Season-wide windows (team charts,
// heatmap, tenure, conferences, Year window Voters) aren't refreshed.
function refreshWeekWindows(weekId) {
    const vhm = document.getElementById("voter-history-modal");
    if (vhm.classList.contains("open")) {
        if (vhm.dataset.chartType === "highlow") showWeekHighLowChart(weekId, vhm.dataset.chartMode || "highlow");
        else if (vhm.dataset.chartType === "ballottimes" && !weekId.startsWith("week-ap-")) showBallotTimesChart();
        else if (vhm.dataset.chartType === "profile" && !weekId.startsWith("week-ap-")) showVoterProfile();
    }
    refreshTeamWindows();
}
// The open Year window (records, Ranking Tool, reports) and Compare; also when late live results
// arrive (fetchQuads()).
function refreshTeamWindows() {
    const ssm = document.getElementById("season-stats-modal");
    if (ssm.classList.contains("open")) {
        const table = document.getElementById("season-stats-table");
        if (table.classList.contains("season-report")) showReport(table.dataset.report);
        else if (table.classList.contains("season-mmp12")) showMmP12Report();
        else if (table.classList.contains("season-records")) showSeasonStatsModal(_recordsView === "picker" ? "userrank" : "records");
    }
    // Compare: AP ranks follow the viewed week; a season change switches its list.
    renderCompare();
}

function navigateWeek(dir) {
    const activeTab = document.querySelector(".week-tab.active");
    if (!activeTab) return;
    const currentWeekNum = parseInt(activeTab.dataset.weeknum);
    const currentYear = activeTab.dataset.year;
    if (_apCurrentYear !== null) {
        // AP mode: navigate AP weeks
        const sortedApAll = getSortedApTabs().filter(t => !isHiddenYear(t.dataset.year)).slice().reverse(); // ascending
        const idx = sortedApAll.findIndex(t => t.dataset.year === _apCurrentYear && t.dataset.weeknum === _apCurrentWeekNum);
        const target = dir > 0 ? sortedApAll[idx + 1] : sortedApAll[idx - 1];
        if (target) {
            loadApYear(target.dataset.year).then(async () => {
                await showApWeek(target.dataset.year, target.dataset.weeknum);
                if (weekPickerPinned) rebuildWeekPicker();
                refreshWeekWindows(`week-ap-${target.dataset.year}-${target.dataset.weeknum}`);
            }).catch(() => {});
        }
    } else {
        const sortedAll = getSortedTabs().filter(t => !isHiddenYear(t.dataset.year)).slice().reverse();
        const idx = sortedAll.findIndex(t => t.dataset.week === activeTab.dataset.week);
        const target = dir > 0 ? sortedAll[idx + 1] : sortedAll[idx - 1];
        if (target) {
            loadYear(target.dataset.year).then(async () => {
                await showWeek(target.dataset.week);
                if (weekPickerPinned) rebuildWeekPicker();
                refreshWeekWindows(target.dataset.week);
                backgroundLoad();
            }).catch(() => {});
        }
    }
}

// ── Header week arrows ──────────────────────────────────────────────────────
// Hidden by default; toggled in Settings and remembered in localStorage.
let _showWeekArrows = false;
try { _showWeekArrows = localStorage.getItem("showWeekArrows") === "1"; } catch (e) {}
function setWeekArrowsVisible(on) {
    _showWeekArrows = on;
    document.body.classList.toggle("show-week-arrows", on);
    refreshSettingsLabels();
    try { localStorage.setItem("showWeekArrows", on ? "1" : "0"); } catch (e) {}
}
setWeekArrowsVisible(_showWeekArrows);

// ── Highlight mode ──────────────────────────────────────────────────────────
// Dim (default, body.highlight-dim): other ballot logos fade, highlighted cells get a
// plain frame. Glow: highlighted ballot cells get a glowing frame. Outliers look the same in both (tag + bar). Toggled in Settings, remembered in localStorage.
// Saved under "highlightStyle": the old "highlightMode" key was written on every load
// while Glow was the default, so it was dropped to move everyone to Dim (2026-11-27).
let _highlightDim = true;
try {
    localStorage.removeItem("highlightMode");
    _highlightDim = localStorage.getItem("highlightStyle") !== "glow";
} catch (e) {}
function setHighlightDim(on) {
    _highlightDim = on;
    document.body.classList.toggle("highlight-dim", on);
    refreshSettingsLabels();
    try { localStorage.setItem("highlightStyle", on ? "dim" : "glow"); } catch (e) {}
}
setHighlightDim(_highlightDim);

// ── Highlight average-rank lines ────────────────────────────────────────────
// The vertical line at a highlighted team's average ballot rank. Off by default;
// toggled in Settings, remembered in localStorage. Hidden via CSS (body.show-avg-lines),
// so updateAvgRankLines() still places them and still colors the consensus header.
let _showAvgLines = false;
try { _showAvgLines = localStorage.getItem("showAvgLines") === "1"; } catch (e) {}
function setAvgLinesVisible(on) {
    _showAvgLines = on;
    document.body.classList.toggle("show-avg-lines", on);
    refreshSettingsLabels();
    try { localStorage.setItem("showAvgLines", on ? "1" : "0"); } catch (e) {}
}
setAvgLinesVisible(_showAvgLines);

// ── Row highlight on hover ──────────────────────────────────────────────────
// Tints the ballot-table row under the pointer (body.row-hover; CSS in style.css,
// "Row highlight"). Off by default; toggled in Settings, remembered in localStorage.
let _rowHover = false;
try { _rowHover = localStorage.getItem("rowHover") === "1"; } catch (e) {}
function setRowHover(on) {
    _rowHover = on;
    document.body.classList.toggle("row-hover", on);
    refreshSettingsLabels();
    try { localStorage.setItem("rowHover", on ? "1" : "0"); } catch (e) {}
}
setRowHover(_rowHover);

// ── Compact table ───────────────────────────────────────────────────────────
// Ballot tables at their natural width (like the outlier mockups) instead of stretched
// to the page. Toggled in Settings, remembered in localStorage.
let _compactTable = false;
try { _compactTable = localStorage.getItem("compactTable") === "1"; } catch (e) {}
function setCompactTable(on) {
    _compactTable = on;
    document.body.classList.toggle("compact-table", on);
    refreshSettingsLabels();
    try { localStorage.setItem("compactTable", on ? "1" : "0"); } catch (e) {}
    updateAvgRankLines();  // columns move, so the avg-rank lines must be re-placed
}
setCompactTable(_compactTable);

// ── Save as PNG layout ──────────────────────────────────────────────────────
// Side-by-side panels by default (see pngPanelPlan()); one column when turned off.
// Toggled in Settings, remembered in localStorage.
let _pngOneColumn = false;
try { _pngOneColumn = localStorage.getItem("pngOneColumn") === "1"; } catch (e) {}
function setPngOneColumn(on) {
    _pngOneColumn = on;
    document.body.classList.toggle("png-one-column", on);  // no CSS; read by refreshSettingsLabels()
    refreshSettingsLabels();
    try { localStorage.setItem("pngOneColumn", on ? "1" : "0"); } catch (e) {}
}
setPngOneColumn(_pngOneColumn);

// ── Weighted consensus ──────────────────────────────────────────────────────
// Off by default. When on, the Consensus sort scores each ballot with the Similar sort's
// weighted ballotDistance() against its leave-one-out consensus, instead of the
// unweighted consensusDistance(). The Year window's Cons Δ and the vs Consensus labels
// stay unweighted. Toggled in Settings, remembered in localStorage.
function setWeightedConsensus(on) {
    _weightedConsensus = on;
    document.body.classList.toggle("weighted-consensus", on);
    refreshSettingsLabels();
    try { localStorage.setItem("weightedConsensus", on ? "1" : "0"); } catch (e) {}
    if (currentSort === "consensus") applyTableSort("consensus");
}
document.body.classList.toggle("weighted-consensus", _weightedConsensus);
document.getElementById("week-arrow-prev").addEventListener("click", () => navigateWeek(-1));
document.getElementById("week-arrow-next").addEventListener("click", () => navigateWeek(1));

// ── PIN lock for the "Locked" keybinds (Shift+D/X/U/H/K/P/S/?) and the Year
// window's Voters tab ──────────────────────────────────────────────────────────
// Client-side only — a deterrent, not real security. An unlock lasts for the rest of the
// viewer's local calendar day (localStorage `keybindsUnlockedDate`), checked each time a
// locked action runs, so a tab left open past midnight locks again. The PIN prompt opens
// only from Settings › Dev; locked actions do nothing (no prompt) until then.
const LOCKED_KEYS = new Set(["D", "X", "U", "H", "K", "P", "S", "?"]);
// Only a salted PBKDF2-SHA256 hash of the PIN ships in the page, never the PIN itself.
// To change the PIN: python3 -c "import hashlib;print(hashlib.pbkdf2_hmac('sha256',b'NEWPIN',bytes.fromhex('<salt>'),300000).hex())"
const PIN_SALT = "3257a8d4b7c69c8ae5b2dd12961baa35";
const PIN_HASH = "20588ee36e7cdd384e92ceef66b5382d45fb006d4fea1d93059a20d679aa9a22";
const PIN_LENGTH = 9;
const PIN_ITERATIONS = 300000;
async function _pinMatches(pin) {
    try {
        const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
        const salt = new Uint8Array(PIN_SALT.match(/../g).map(h => parseInt(h, 16)));
        const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: PIN_ITERATIONS }, key, 256);
        const hex = Array.from(new Uint8Array(bits), b => b.toString(16).padStart(2, "0")).join("");
        return hex === PIN_HASH;
    } catch (e) { return false; }  // crypto.subtle needs https or localhost
}
const _localDateStr = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
let _keybindsUnlockedDate = null;
try {
    _keybindsUnlockedDate = localStorage.getItem("keybindsUnlockedDate");
    localStorage.removeItem("keybindsUnlocked");  // old never-expiring unlock flag
} catch (e) {}
// Keybind legend: toggleKeybindLegend() / renderKeybindLegend(), built from COMMANDS (end of file).

function isKeybindsUnlocked() { return _keybindsUnlockedDate === _localDateStr(); }
const _pinModal = document.getElementById("pin-modal");
const _pinInput = document.getElementById("pin-input");

// One wrong attempt closes the PIN window and makes Dev inert for 10 minutes
// (localStorage `pinLockedUntil`, epoch ms). Dev looks the same while locked out.
const PIN_LOCKOUT_MS = 10 * 60 * 1000;
// Function declaration (hoisted) that reads storage directly, so refreshSettingsLabels() can call it at load.
function _pinLockedOut() {
    try { return Date.now() < (Number(localStorage.getItem("pinLockedUntil")) || 0); } catch (e) { return false; }
}

function openPinModal() {
    if (_pinLockedOut()) return;
    _pinInput.value = "";
    _pinModal.classList.add("open");
    _pinInput.focus();
}
function closePinModal() {
    _pinModal.classList.remove("open");
    _pinInput.value = "";
}
_pinInput.addEventListener("input", async () => {
    _pinInput.value = _pinInput.value.replace(/\D/g, "").slice(0, PIN_LENGTH);
    if (_pinInput.value.length < PIN_LENGTH || _pinLockedOut()) return;
    const entered = _pinInput.value;
    const ok = await _pinMatches(entered);
    if (_pinInput.value !== entered || !_pinModal.classList.contains("open")) return;  // changed while hashing
    if (ok) {
        _keybindsUnlockedDate = _localDateStr();
        try { localStorage.setItem("keybindsUnlockedDate", _keybindsUnlockedDate); } catch (e) {}
        closePinModal();
        refreshSettingsLabels();  // un-dim Dev
    } else {
        _pinInput.value = "";
        try { localStorage.setItem("pinLockedUntil", String(Date.now() + PIN_LOCKOUT_MS)); } catch (e) {}
        closePinModal();
    }
});
_pinInput.addEventListener("keydown", e => {
    e.stopPropagation(); // keep digits/Shift combos out of the global handler
    if (e.key === "Escape") closePinModal();
});
_pinModal.addEventListener("click", e => { if (e.target === _pinModal) closePinModal(); });

// Fields that own the keyboard while focused (text inputs, dropdowns, the Records conference
// picker): Shift+letters type there instead of running shortcuts. Escape still closes windows.
function keyOwnedByField(el) {
    // Open conference list (Safari doesn't focus buttons on click, so check it directly).
    if (document.querySelector(".records-conf-list:not([hidden])")) return true;
    if (!el || el === document.body) return false;
    if (el.isContentEditable || el.closest(".records-conf-dd")) return true;
    if (el.tagName === "TEXTAREA" || el.tagName === "SELECT") return true;
    return el.tagName === "INPUT" && !["checkbox", "radio", "range", "button", "submit", "reset", "color", "file"].includes(el.type);
}

document.addEventListener("keydown", e => {
    if (_pinModal.classList.contains("open")) {
        return;
    }
    if (e.key !== "Escape" && keyOwnedByField(document.activeElement)) return;
    if (e.shiftKey && !isKeybindsUnlocked() && LOCKED_KEYS.has(e.key.length === 1 ? e.key.toUpperCase() : e.key)) {
        e.preventDefault();
        return;  // locked: no prompt here — unlock via Settings › Dev
    }
    if (e.key === "Escape") {
        document.getElementById("voter-history-modal").classList.remove("open");
        document.getElementById("keybind-legend-modal").classList.remove("open");
        // Compare sits on top of the Year window (Ranking Tool, Team Stats, reports): Escape closes only
        // Compare first, the window under it on the next press.
        const compareModal = document.getElementById("compare-modal");
        if (!compareModal.classList.contains("open")) document.getElementById("season-stats-modal").classList.remove("open");
        compareModal.classList.remove("open");
        document.getElementById("tenure-modal").classList.remove("open");
        document.getElementById("conference-modal").classList.remove("open");
        document.getElementById("heatmap-modal").classList.remove("open");
        document.getElementById("reports-modal").classList.remove("open");
        document.getElementById("settings-modal").classList.remove("open");
        closePalette();
        closeShareImage();
        closeMenuPopover();
        closeVoterMenu();
        closeAppMenu();
    }
    // Shift+N → toggle veteran tags
    if (e.shiftKey && (e.key === "N" || e.key === "n")) {
        e.preventDefault();
        _hideVeteranTagsOverride = !_hideVeteranTagsOverride;
        const isAlpha = currentSort === "alphabetic" || currentSort === "zetabetique";
        document.body.classList.toggle("hide-veteran-tags", !isAlpha || _hideVeteranTagsOverride);
        return;
    }

    if (!e.shiftKey) return;
    const activeTab = document.querySelector(".week-tab.active");
    if (!activeTab) return;

    const currentWeekNum = parseInt(activeTab.dataset.weeknum);
    const currentYear = activeTab.dataset.year;

    if (e.key === "A" || e.key === "a") {
        e.preventDefault();
        applyTableSort("alphabetic");
        return;
    }

    if (e.key === "Z" || e.key === "z") {
        e.preventDefault();
        applyTableSort("zetabetique");
        return;
    }

    if (e.key === "D" || e.key === "d") {
        e.preventDefault();
        showAggregateSection();
        return;
    }

    if (e.key === "E" || e.key === "e") {
        e.preventDefault();
        cycleDeltaMode();
        return;
    }

    if (e.key === "C" || e.key === "c") {
        e.preventDefault();
        applyTableSort("consensus");
        return;
    }

    // Menu › Stats: Week / Year / Team Stats / Ranking Tool / Voters (same as the menu items)
    if (e.key === "W" || e.key === "w") {
        e.preventDefault();
        handlePickerAction("dotPlot");
        return;
    }

    if (e.key === "Y" || e.key === "y") {
        e.preventDefault();
        handlePickerAction("year");
        return;
    }

    if (e.key === "T" || e.key === "t") {
        e.preventDefault();
        handlePickerAction("yearlyStats");
        return;
    }

    if (e.key === "R" || e.key === "r") {
        e.preventDefault();
        if (pickerAvailable(_apCurrentYear !== null ? _apCurrentYear : currentYear)) handlePickerAction("userRank");
        return;
    }

    if (e.key === "V" || e.key === "v") {
        e.preventDefault();
        handlePickerAction("voters");
        return;
    }

    if (e.key === "K" || e.key === "k") {
        e.preventDefault();
        showConferenceModal();
        return;
    }

    if (e.key === "M" || e.key === "m") {
        e.preventDefault();
        const reports = document.getElementById("reports-modal");
        if (reports.classList.contains("open")) reports.classList.remove("open");
        else showReportsModal();
        return;
    }

    if (e.key === "U" || e.key === "u") {
        e.preventDefault();
        showTenureModal();
        return;
    }

    // Share image (last voter shared, your saved name, or the first voter of the week)
    if (e.key === "I" || e.key === "i") {
        e.preventDefault();
        showShareImage();
        return;
    }

    if (e.key === "H" || e.key === "h") {
        e.preventDefault();
        showHeatmapModal();
        return;
    }
    // Ballot submission times (PIN-locked, 2027+)
    if (e.key === "S" || e.key === "s") {
        e.preventDefault();
        showBallotTimesChart();
        return;
    }
    if (e.key === "B" || e.key === "b") {
        e.preventDefault();
        showBumpChartModal();
        return;
    }
    if (e.key === "O" || e.key === "o") {
        e.preventDefault();
        toggleOutliers();
        return;
    }
    if (e.key === "L" || e.key === "l") {
        e.preventDefault();
        toggleOverallRow();
        return;
    }


    if (e.code >= "Digit1" && e.code <= "Digit9") {
        e.preventDefault();
        setDeltaWeeksBack(parseInt(e.code.replace("Digit", ""), 10));
        return;
    }

    if (e.key === "P" || e.key === "p") {
        e.preventDefault();
        saveTableAsPng();
        return;
    }

    if (e.key === "X" || e.key === "x") {
        e.preventDefault();
        if (_apCurrentYear !== null) {
            exitApBallots();
        } else {
            switchToApBallots();
        }
        return;
    }

    if (e.metaKey && e.code === "Digit0") {
        e.preventDefault();
        const preSeasonTab = document.querySelector(`.week-tab[data-year="${currentYear}"][data-weeknum="0"]`);
        if (preSeasonTab) {
            loadYear(currentYear).then(async () => {
                await showWeek(preSeasonTab.dataset.week);
                if (weekPickerPinned) rebuildWeekPicker();
            }).catch(() => {});
        }
        return;
    }

    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        e.preventDefault();
        navigateWeek(e.key === "ArrowRight" ? 1 : -1);
    }

    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        e.preventDefault();
        if (_apCurrentYear !== null) {
            // AP mode: navigate AP years
            const apTabs = getSortedApTabs();
            const years = [...new Set(apTabs.map(t => t.dataset.year))].filter(y => !isHiddenYear(y)).sort();
            const yearIdx = years.indexOf(_apCurrentYear);
            const targetYear = e.key === "ArrowUp" ? years[yearIdx + 1] : years[yearIdx - 1];
            if (!targetYear) return;
            loadApYear(targetYear).then(async () => {
                const yearApTabs = getSortedApTabs().filter(t => t.dataset.year === targetYear);
                const sameWeek = yearApTabs.find(t => t.dataset.weeknum === _apCurrentWeekNum);
                const target = sameWeek || yearApTabs[0]; // [0] = latest (sorted desc)
                if (target) {
                    await showApWeek(target.dataset.year, target.dataset.weeknum);
                    if (weekPickerPinned) rebuildWeekPicker();
                    const apWeekId = `week-ap-${target.dataset.year}-${target.dataset.weeknum}`;
                    const vhm2 = document.getElementById("voter-history-modal");
                    if (vhm2.classList.contains("open") && vhm2.dataset.chartType === "highlow")
                        showWeekHighLowChart(apWeekId, vhm2.dataset.chartMode || "highlow");
                    if (vhm2.classList.contains("open") && vhm2.dataset.chartType === "year") showYearPage();
                }
            }).catch(() => {});
        } else {
            const tabs = getSortedTabs();
            const years = [...new Set(tabs.map(t => t.dataset.year))].filter(y => !isHiddenYear(y)).sort();
            const yearIdx = years.indexOf(currentYear);
            const targetYear = e.key === "ArrowUp" ? years[yearIdx + 1] : years[yearIdx - 1];
            if (!targetYear) return;
            loadYear(targetYear).then(async () => {
                const yearTabs = getSortedTabs().filter(t => t.dataset.year === targetYear);
                const sameWeek = yearTabs.find(t => parseInt(t.dataset.weeknum) === currentWeekNum);
                const target = sameWeek || yearTabs.sort((a, b) => parseInt(b.dataset.weeknum) - parseInt(a.dataset.weeknum))[0];
                if (target) {
                    await showWeek(target.dataset.week);
                    if (weekPickerPinned) rebuildWeekPicker();
                    const vhm2 = document.getElementById("voter-history-modal");
                    if (vhm2.classList.contains("open") && vhm2.dataset.chartType === "highlow")
                        showWeekHighLowChart(target.dataset.week, vhm2.dataset.chartMode || "highlow");
                    if (vhm2.classList.contains("open") && vhm2.dataset.chartType === "ballottimes")
                        showBallotTimesChart();
                    if (vhm2.classList.contains("open") && vhm2.dataset.chartType === "profile")
                        showVoterProfile();
                    if (vhm2.classList.contains("open") && vhm2.dataset.chartType === "year") showYearPage();
                    backgroundLoad();
                }
            }).catch(() => {});
        }
    }

    if (e.key === "?") {
        e.preventDefault();
        toggleKeybindLegend();
    }
});

// Omission badge tooltip
const _omissionTip = document.createElement("div");
_omissionTip.id = "omission-tooltip";
document.body.appendChild(_omissionTip);

document.addEventListener("click", e => {
    const badge = e.target.closest(".voter-omission-badge");
    if (badge) {
        e.stopPropagation();
        if (_omissionTip.classList.contains("visible") && _omissionTip._source === badge) {
            _omissionTip.classList.remove("visible");
            return;
        }
        _omissionTip.textContent = badge.title;
        _omissionTip._source = badge;
        _omissionTip.classList.add("visible");
        const r = badge.getBoundingClientRect();
        const tipW = _omissionTip.offsetWidth;
        let left = r.left + r.width / 2 - tipW / 2;
        left = Math.max(6, Math.min(left, window.innerWidth - tipW - 6));
        const top = r.bottom + 5;
        _omissionTip.style.left = left + "px";
        _omissionTip.style.top = top + "px";
    } else {
        _omissionTip.classList.remove("visible");
    }
}, true);

// Init
rebuildYearPicker();
rebuildWeekPicker();
const allTabs = getSortedTabs();
if (allTabs.length > 0) {
    const inlineYear = allTabs[0]?.dataset.year;
    if (inlineYear) _loadedYears.add(inlineYear);
    injectVeteranTags(document);
    showWeek(allTabs[0].dataset.week);
    setTimeout(() => backgroundLoad(), 1000);
    shareOpenFromHash();
}

// ── "N/A" overlay for weeks with no ballots ────────────────────────────────
// Shows a viewport-sized diagonal "N/A" whenever the visible ballot section (Official,
// Provisional or aggregate; userpoll or AP) has no ballots. A MutationObserver on
// style changes catches every path that shows or hides a week or section.
const _noBallotsOverlay = (() => {
    const el = document.createElement("div");
    el.id = "no-ballots-overlay";
    el.setAttribute("aria-hidden", "true");
    el.innerHTML = "<span>N/A</span>";
    document.body.appendChild(el);
    return el;
})();

function sectionHasBallots(section) {
    return !!section.querySelector("tbody tr.voter-row:not(.row-weighted-ranking):not(.overall-row) .team-logo");
}

function sizeNoBallotsOverlay() {
    const span = _noBallotsOverlay.firstElementChild;
    const w = window.innerWidth, h = window.innerHeight;
    // Measure the text at 100px (layout size ignores transforms), then take the largest size
    // whose rotated box (width × cap height) still fits inside the viewport.
    span.style.transform = "none";
    span.style.fontSize = "100px";
    const r = span.offsetWidth / 100;          // text width per px of font-size
    const c = 0.72;                            // cap height per px of font-size (bold sans)
    const t = Math.atan2(h, w), cos = Math.cos(t), sin = Math.sin(t);
    const fs = 0.96 * Math.min(w / (r * cos + c * sin), h / (r * sin + c * cos));
    span.style.fontSize = fs + "px";
    span.style.transform = `rotate(${-t}rad)`;
}

let _noBallotsRaf = null;
function updateNoBallotsOverlay() {
    _noBallotsRaf = null;
    const visible = Array.from(document.querySelectorAll(".week-block .ballot-section"))
        .filter(s => s.offsetParent !== null);
    const empty = visible.length > 0 && visible.every(s => !sectionHasBallots(s));
    const wasVisible = _noBallotsOverlay.classList.contains("visible");
    _noBallotsOverlay.classList.toggle("visible", empty);
    if (empty && !wasVisible) sizeNoBallotsOverlay();
}

function scheduleNoBallotsUpdate() {
    if (_noBallotsRaf === null) _noBallotsRaf = requestAnimationFrame(updateNoBallotsOverlay);
}

new MutationObserver(muts => {
    if (muts.some(m => m.target.classList && (m.target.classList.contains("ballot-section")
            || m.target.classList.contains("week-block")))) scheduleNoBallotsUpdate();
}).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["style"] });

window.addEventListener("resize", () => {
    if (_noBallotsOverlay.classList.contains("visible")) sizeNoBallotsOverlay();
});
scheduleNoBallotsUpdate();

// ── Commands: one registry for the ⌘K palette and the keybind legend ─────────────
// COMMANDS lists everything the palette can run and every row of the keybind legend
// (Shift+? / Settings › Keybinds). Fields:
//   id, label, group      palette row and its group heading (COMMAND_GROUPS order)
//   keys                  shortcut shown in the palette and legend, e.g. "Shift+O"
//   legend                {section, label?, keys?}: a legend row (section from LEGEND_SECTIONS;
//                         a key in LOCKED_KEYS lists it under Locked instead; add its id to LEGEND_ORDER)
//   locked                hidden from the palette unless Dev is unlocked today
//   aliases               extra search words
//   when()                palette shows it only when this returns true
//   state()               true / false shows On / Off at the right
//   run()                 what it does (rows without run() are legend-only)
// The keydown handler above stays the source of truth for keys: a new shortcut goes there AND here.
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const COMMAND_GROUPS = ["Views", "Table", "Show", "Navigate", "Settings", "Teams"];
const LEGEND_SECTIONS = ["Navigation", "Views", "Sorting"];
// Legend row order (ids of COMMANDS entries that have a `legend`)
const LEGEND_ORDER = ["nextWeek", "nextYear", "week", "year", "records", "userrank", "voters", "outliers", "overallRow",
    "valuesCycle", "valuesBack", "reports", "share", "sortAlpha", "sortCons", "data", "ap", "tenure", "heatmap",
    "conferences", "times", "png", "legend"];
// Year navigation lives in the keydown handler; run it from there so both stay identical
const _pressShift = key => document.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey: true, bubbles: true, cancelable: true }));
const _bodyHas = c => document.body.classList.contains(c);

// ── Compare teams (Menu › Stats › Compare; ⌘K "Compare teams" / "compare <team>"; Compare buttons in the
// Team Stats / Ranking Tool game lists) ──────────────────────────────────────────────────────────────
// Layout "C · Team sheets by quad" from the claude.ai canvas "Userpoll Team Compare — mockups" (2026-12-05):
// COMPARE_MAX teams side by side (a longer list pages through them: « ‹ › » shift the window by a page or one team), one row per quadrant (Q1–Q4, plus Non-D1 when any team has such
// a game). Each cell: the team's W-L in that quad and how many games are left, its completed games
// (date, site, logo, short name, the opponent's current NET / BPI rank, ★ on Quad 1A wins, score in
// win / loss colour). Games still to play are only counted ("N to play"). Under the grid, "Common ground": games
// between the compared teams, then opponents two or more of them share (rows any of them has played
// first, by the opponent's rank; the rest behind "Show N more").
// Data: fetchTeamSchedule() per team (live ESPN results + times), quads from fetchQuads() (quadOfGame(),
// else pickerRecentQuad() for games newer than the snapshot), ESPN standings (fetchSeasonRecords()) for
// W-L and the search pool, and the viewed week's AP ranks (teamApPoll(); the empty list's quick adds).
// Team heads: a W-L / NET (once NET is out) / BPI score / SOR / SOS grid, best value bold; no AP rank after the name. Seasons with a
// quads-YEAR.json from RESUME_FROM_SEASON on (compareAvailable()). The team list is saved per season in
// localStorage `compareTeams:SEASON`. The title's search box (`#compare-search`) is kept for the window's
// life (CLAUDE.md rule 7); renders replace only #compare-chips and #compare-body.
const COMPARE_MAX = 4;
const COMPARE_TOP = 10;   // AP poll teams offered as one-click adds while the list is empty
const _compare = { season: null, keys: [], start: 0, token: 0, moreShared: false, pool: [], poolFor: null, list: null, listStart: 0 };

function compareAvailable(season) {
    return !!season && typeof QUAD_FILES !== "undefined" && !!QUAD_FILES[season]?.quads && Number(season) >= RESUME_FROM_SEASON;
}
function compareSeason() {
    const s = _paletteSeason();
    return compareAvailable(s) ? String(s) : null;
}
function compareLoad(season) {
    try {
        const v = JSON.parse(localStorage.getItem(`compareTeams:${season}`) || "[]");
        return Array.isArray(v) ? v.filter(k => typeof k === "string" && espnIdFor(k)) : [];
    } catch { return []; }
}
function compareSave() {
    try { localStorage.setItem(`compareTeams:${_compare.season}`, JSON.stringify(_compare.keys)); } catch { }
}
// Switch to the viewed season's list (week / year navigation can change it). false = nothing to compare.
function compareSyncSeason() {
    const season = compareSeason();
    if (!season) return false;
    if (_compare.season !== season) {
        _compare.season = season;
        _compare.keys = compareLoad(season);
        _compare.start = _compare.listStart = 0;
        _compare.moreShared = false;
        _compare.list = null;
    }
    return true;
}
// Add a team (canonical key) at the end of the list, with no limit; past COMPARE_MAX it lands in a later
// window, so the window moves to show it.
function compareAdd(key) {
    key = _rAlias(key);
    if (!espnIdFor(key)) return;
    if (!_compare.keys.includes(key)) {
        _compare.keys.push(key);
        compareSave();
    }
    // Shift the window just enough to show the team, new or already on the list.
    const at = _compare.keys.indexOf(key);
    if (at < _compare.start) _compare.start = at;
    else if (at >= _compare.start + COMPARE_MAX) _compare.start = at - COMPARE_MAX + 1;
}
// The pager: « / » shift the window by COMPARE_MAX teams, ‹ / › by one (data-cmp-shift).
function comparePagerHtml(prefix, start, shown, total) {
    const maxStart = Math.max(0, total - COMPARE_MAX);
    const btn = (step, label, d, on) => `<button type="button" class="cmp-pager-btn" data-cmp-shift="${step}" aria-label="${label}"${on ? "" : " disabled"}>`
        + `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg></button>`;
    return `<span class="cmp-pager">`
        + btn(-COMPARE_MAX, `Previous ${COMPARE_MAX} teams`, "M8 3L3 8l5 5M13 3L8 8l5 5", start > 0)
        + btn(-1, "Previous team", "M10 3L5 8l5 5", start > 0)
        + `<span class="cmp-pager-label">${prefix}${total ? `${start + 1}–${start + shown} of ${total}` : "no teams"}</span>`
        + btn(1, "Next team", "M6 3l5 5-5 5", start < maxStart)
        + btn(COMPARE_MAX, `Next ${COMPARE_MAX} teams`, "M3 3l5 5-5 5M8 3l5 5-5 5", start < maxStart)
        + `</span>`;
}
function compareRemove(key) {
    _compare.keys = _compare.keys.filter(k => k !== key);
    compareSave();
}

// Ranking Tool list mode (the Tool's Compare button): the viewer's Tool list, COMPARE_MAX teams a page
// (`_compare.list = { start, flash }`; start = list index of the window's first team). The title row shows a
// pager instead of the chips and search box (« ‹ › »: shift the window by a page or by one team);
// each team's head gets move buttons (« one page up, ‹ one spot up, › one spot down, » one page down;
// up = left). A spot move at a page's edge crosses into the next page; « puts the team last on the page
// above, » first on the page below. Moves save the Tool list (pickerSaveOrder()) and re-render the Tool
// underneath (_pickerRerender). The page stays put; the team that arrived on it (else the moved one) flashes.
function compareListKeys(season) {
    return [...new Set(pickerSavedOrder(season))].filter(k => espnIdFor(k));
}
// Opens where the list was last left (_compare.listStart, until the page reloads), or, with `key` (a row's
// Compare button), at that team: second in the window, so the team above it shows too, and flashed.
function showCompareList(season, key) {
    if (!compareSyncSeason() || _compare.season !== String(season)) return;
    const at = key ? compareListKeys(season).indexOf(key) : -1;
    _compare.list = { start: at >= 0 ? at - 1 : _compare.listStart, flash: at >= 0 ? key : null };
    _compare.moreShared = false;
    openCompareWindow();
}
// The box keeps its scroll position while hidden, so each open starts back at the top.
function openCompareWindow() {
    closeAppMenu();
    document.getElementById("compare-modal").classList.add("open");
    document.getElementById("compare-box").scrollTop = 0;
    renderCompare();
}
function compareListMove(key, how) {
    const L = _compare.list, season = _compare.season;
    const list = compareListKeys(season);
    const from = list.indexOf(key);
    if (!L || from < 0) return;
    const start = L.start;
    const to = Math.max(0, Math.min(list.length - 1,
        how === "up" ? from - 1 : how === "down" ? from + 1 : how === "pageUp" ? start - 1 : start + COMPARE_MAX));
    if (to === from) return;
    const before = list.slice(start, start + COMPARE_MAX);
    list.splice(from, 1);
    list.splice(to, 0, key);
    const after = list.slice(start, start + COMPARE_MAX);
    L.flash = after.find(k => !before.includes(k)) || key;
    pickerSaveOrder(season, list);
    _pickerRerender?.();
    renderCompare();
}

// Open the window (optionally adding a team first).
function showCompare(addKey) {
    if (!compareSyncSeason()) return;
    _compare.list = null;
    if (addKey) compareAdd(addKey);
    openCompareWindow();
}

function renderCompare() {
    const modal = document.getElementById("compare-modal");
    if (!modal.classList.contains("open")) return;
    if (!compareSyncSeason()) { modal.classList.remove("open"); return; }
    const season = _compare.season, L = _compare.list;
    const esc = _pfEsc;
    // Ranking Tool list mode: this page's slice of the Tool list.
    const all = L ? compareListKeys(season) : null;
    // The window: COMPARE_MAX teams from `start` (list mode: L.start; menu mode: _compare.start), kept full.
    const total = L ? all.length : _compare.keys.length;
    const maxStart = Math.max(0, total - COMPARE_MAX);
    const start = Math.max(0, Math.min(maxStart, L ? L.start : _compare.start));
    if (L) L.start = _compare.listStart = start; else _compare.start = start;
    const keys = (L ? all : _compare.keys).slice(start, start + COMPARE_MAX);
    const flash = L?.flash;
    if (L) L.flash = null;
    document.getElementById("compare-title").textContent = `${season} Compare`;
    const input = document.getElementById("compare-search-input");
    input.closest("form").hidden = !!L;
    // Chips: logo, short name, ✕. List mode: the pager instead.
    const chips = document.getElementById("compare-chips");
    if (L) {
        chips.innerHTML = comparePagerHtml("Ranking Tool · ", start, keys.length, total);
    } else {
        // Every team gets a chip (✕ removes it); ones outside the window are dimmed. Pager past COMPARE_MAX.
        chips.innerHTML = _compare.keys.map((k, i) => `<span class="cmp-chip${i < start || i >= start + COMPARE_MAX ? " cmp-chip-off" : ""}"><img class="records-logo cmp-chip-logo" data-team="${esc(k)}" data-espn="${espnIdFor(k)}" alt="">`
            + `<span>${esc(shortTeamName(k))}</span><button type="button" class="cmp-chip-x" data-cmp-remove="${esc(k)}" aria-label="Remove ${esc(conferenceDisplayName(k))}">`
            + `<svg viewBox="0 0 16 16" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg></button></span>`).join("")
            + (total > COMPARE_MAX ? comparePagerHtml("", start, keys.length, total) : "");
    }
    initRecordsLogos(chips);
    input.disabled = !!L;
    input.placeholder = keys.length ? "Add a team" : "Add a team to compare";
    if (input.disabled) compareSearchClose();

    const body = document.getElementById("compare-body");
    const token = ++_compare.token;
    const ids = keys.map(k => espnIdFor(k));
    if (body.childElementCount) body.classList.add("cmp-pending");
    else body.innerHTML = `<div class="cmp-msg">Loading…</div>`;
    // The viewed week's AP poll (the empty list's quick adds), when it's this season.
    const ctx = reportCtx();
    const apWeek = ctx && String(ctx.season) === String(season) ? ctx.weekId : null;
    Promise.all([fetchQuads(season), fetchSeasonRecords(season), apWeek ? loadTeamApPoll(apWeek) : null,
        ...ids.map(id => fetchTeamSchedule(id, season))])
        .then(([qd, records, apPoll, ...scheds]) => {
            if (token !== _compare.token || !modal.classList.contains("open")) return;
            if (_compare.poolFor !== records || _compare.poolQuads !== qd) {
                _compare.poolFor = records; _compare.poolQuads = qd;
                _compare.pool = pickerNamePool(pickerCandidates(season, records));
            }
            document.getElementById("compare-note").innerHTML = recordsNoteHtml(season, records)
                + (qd.official ? "" : ` · Quads: ${qd.source === "net" ? "NET" : "BPI"}-based, unofficial`);
            body.classList.remove("cmp-pending");
            body.innerHTML = keys.length ? buildCompareHtml(season, keys, ids, qd, records, scheds, apPoll,
                L ? { start, total: all.length, flash } : null)
                : L ? `<div class="cmp-msg">Your Ranking Tool list is empty.</div>`
                : buildCompareEmptyHtml(apPoll, ctx?.weekLabel);
            compareFitNames(body);
            initRecordsLogos(body);
        }, err => {
            if (token !== _compare.token) return;
            body.classList.remove("cmp-pending");
            body.innerHTML = `<div class="cmp-msg">Couldn't load the data (${esc(err?.message || err)}). <button type="button" class="cmp-link" data-cmp-retry>Retry</button></div>`;
        });
}

// Quad game lines: an opponent whose name doesn't fit any of its lines (ellipsis) switches to its
// code (ABBREVIATIONS via teamAbbr()) on every line, so a team reads the same across the sheet.
// "Doesn't fit" counts the rank and ★ after the name, measured to the sub-pixel: scrollWidth rounds,
// so a line over by under 1px passed while its rank was cut off.
// Batched: reset all, measure all, then switch. After each render and on resize.
function compareFitNames(root) {
    const names = [...root.querySelectorAll(".cmp-opp > .cmp-name")];
    names.forEach(n => { n.textContent = n.dataset.full; });
    const range = document.createRange();
    const over = p => {
        range.selectNodeContents(p);
        return range.getBoundingClientRect().right > p.getBoundingClientRect().right + 0.01;
    };
    const cut = new Set(names.filter(n => over(n.parentElement)).map(n => n.dataset.short));
    names.filter(n => cut.has(n.dataset.short)).forEach(n => { n.textContent = n.dataset.short; });
}
window.addEventListener("resize", () => {
    if (document.getElementById("compare-modal")?.classList.contains("open")) compareFitNames(document.getElementById("compare-body"));
});

// Empty list: a line on what this does, plus the viewed week's AP top COMPARE_TOP as one-click adds.
function buildCompareEmptyHtml(apPoll, weekLabel) {
    const esc = _pfEsc;
    let quick = "";
    if (apPoll) {
        const top = apPoll.rows.map(r => r.key && _rAlias(r.key)).filter(k => k && espnIdFor(k)).slice(0, COMPARE_TOP);
        if (top.length) quick = `<div class="cmp-quick"><span class="cmp-quick-label">${esc(weekLabel)} AP</span>`
            + top.map((k, i) => `<button type="button" class="cmp-quick-btn" data-cmp-add="${esc(k)}" title="${esc(conferenceDisplayName(k))}">`
                + `<span class="cmp-quick-rank">${apPoll.rankK[k] ?? i + 1}</span><img class="records-logo cmp-quick-logo" data-team="${esc(k)}" data-espn="${espnIdFor(k)}" alt=""></button>`).join("")
            + `</div>`;
    }
    return `<div class="cmp-empty"><p>Pick teams to see their résumés side by side, ${COMPARE_MAX} at a time, one row per quadrant, `
        + `with the games each has left and the opponents they share.</p>${quick}</div>`;
}

// BPI win chance of `key` against an opponent (key or null for non-D1) at `site` (from key's side).
function compareWinChance(qd, key, oppKey, site) {
    const a = qd.teams[key]?.bpi;
    const b = oppKey ? qd.teams[oppKey]?.bpi : NON_D1_BPI;
    if (a == null || b == null) return null;
    return _rPhi((a - b + (site === "H" ? SEV_HOME : site === "A" ? -SEV_HOME : 0)) / REPORT_SIGMA);
}

// `list` (Ranking Tool list mode): { start (list index of the first team), total, flash (key) }: each
// team's head gets its list spot and the move buttons (see showCompareList()).
function buildCompareHtml(season, keys, ids, qd, records, scheds, apPoll, list) {
    const esc = _pfEsc;
    const site = s => s === "H" ? "vs" : s === "A" ? "@" : "N";
    const day = iso => new Date(iso).toLocaleDateString([], { month: "short", day: "numeric" });          // "Dec 6"
    const md = iso => new Date(iso).toLocaleDateString("en-US", { month: "numeric", day: "2-digit" });    // "12/06"
    const pct = p => p == null ? "" : `${Math.round(p * 100)}%`;
    const logo = (g, cls) => g.opp.key
        ? `<img class="records-logo ${cls}" data-team="${esc(g.opp.key)}" data-espn="${g.opp.id}" alt="">`
        : oppLogoSrc(g.opp) ? `<img class="${cls}" src="${esc(oppLogoSrc(g.opp))}" data-filler="${esc(g.opp.name || "?")}" alt="">`
        : logoFillerHtml(cls, g.opp.name || "?", "");
    const oppName = g => g.opp.key ? shortTeamName(g.opp.key) : g.opp.name || "non-D1";

    // Per team: games bucketed by quad (1–4, "nd" = non-D1 / no quad), completed vs still to play.
    const teams = keys.map((key, i) => {
        const games = (scheds[i]?.games || []).map(g => ({
            ...g, quad: g.opp.key ? (quadOfGame(season, key, g) || pickerRecentQuad(season, key, g) || "nd") : "nd",
            done: g.result === "W" || g.result === "L",
        }));
        const r = records.byId[ids[i]];
        return { key, id: String(ids[i]), games, r, t: qd.teams[key] || {}, stale: scheds[i]?.stale };
    });
    const buckets = [1, 2, 3, 4, ...(teams.some(T => T.games.some(g => g.quad === "nd")) ? ["nd"] : [])];
    const cols = `style="--cmp-n:${teams.length}"`;

    const arrow = d => `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
    const moveBtns = (T, i) => {
        if (!list) return "";
        const at = list.start + i, name = esc(conferenceDisplayName(T.key));
        const btn = (how, label, d, on) => `<button type="button" class="cmp-move-btn" data-cmp-move="${how}" data-team="${esc(T.key)}" aria-label="Move ${name} ${label}"${on ? "" : " disabled"}>${arrow(d)}</button>`;
        return `<div class="cmp-move">`
            + btn("pageUp", "up one page", "M8 3L3 8l5 5M13 3L8 8l5 5", list.start > 0)
            + btn("up", "up one spot", "M10 3L5 8l5 5", at > 0)
            + btn("down", "down one spot", "M6 3l5 5-5 5", at < list.total - 1)
            + btn("pageDown", "down one page", "M3 3l5 5-5 5M8 3l5 5-5 5", list.start + COMPARE_MAX < list.total)
            + `</div>`;
    };
    // Stats under each name, one column per stat (label over value). The best value among the teams shown is
    // bold (ties too; none when they're all equal). score: higher = better (SOS: the hardest schedule).
    const rank = f => ({ text: T => T.t[f] || null, score: T => T.t[f] ? -T.t[f] : null });
    const stats = [
        { label: "W-L", text: T => T.r ? `${T.r.wins}-${T.r.losses}` : null,
          score: T => T.r && T.r.wins + T.r.losses ? T.r.wins / (T.r.wins + T.r.losses) + T.r.wins / 1e4 : null },   // win %, then wins
        ...(qd.source === "net" ? [{ label: "NET", ...rank("rank") }] : []),
        { label: "BPI", text: T => T.t.bpi == null ? null : T.t.bpi.toFixed(1).replace("-", "−"), score: T => T.t.bpi ?? null },
        { label: "SOR", ...rank("sor") },
        { label: "SOS", ...rank("sos") },
    ].map(s => {
        const vals = teams.map(s.score).filter(v => v != null), top = Math.max(...vals);
        const mixed = vals.some(v => v !== top);
        return { ...s, best: T => mixed && s.score(T) === top };
    });
    const head = `<div class="cmp-row cmp-head" ${cols}><div></div>` + teams.map((T, i) => {
        return `<div class="cmp-team${list ? " cmp-team-listed" : ""}${list?.flash === T.key ? " cmp-flash" : ""}">`
            + (list ? `<span class="cmp-pos">${list.start + i + 1}</span>` : "")
            + `<img class="records-logo cmp-team-logo" data-team="${esc(T.key)}" data-espn="${T.id}" alt="">`
            + `<div class="cmp-team-text"><div class="cmp-team-name">${esc(conferenceDisplayName(T.key))}</div>`
            + `${T.stale ? `<div class="cmp-team-meta">couldn't refresh</div>` : ""}${moveBtns(T, i)}</div>`
            + `<dl class="cmp-stats">${stats.map(s => `<div${s.best(T) ? ` class="cmp-best"` : ""}><dt>${s.label}</dt><dd>${s.text(T) ?? "—"}</dd></div>`).join("")}</dl></div>`;
    }).join("") + `</div>`;

    // "H 1–30 · N 1–50 · A 1–75" per quad from the snapshot's cutoffs, one site per line.
    const cut = q => {
        const c = qd.cutoffs;
        if (!c || q === "nd") return "";
        return ["H", "N", "A"].map(s => {
            const lo = q === 1 ? 1 : c[s][q - 2] + 1;
            return q === 4 ? `${s} ${lo}+` : `${s} ${lo}–${c[s][q - 1]}`;
        }).join("<br>");
    };
    const gameLine = (T, g) => {
        const star = g.result === "W" && markOfGame(season, T.key, g)?.star ? ` <span class="rg-star" title="${STAR_TIP}">★</span>` : "";
        const orank = g.opp.key ? qd.teams[g.opp.key]?.rank : null;
        return `<li class="cmp-game"><span class="cmp-date">${md(g.date)}</span><span class="cmp-site">${site(g.site)}</span>${logo(g, "cmp-opp-logo")}`
            + `<span class="cmp-opp" title="${esc(g.opp.key ? conferenceDisplayName(g.opp.key) : g.opp.name || "")}">`
            + (g.opp.key && teamAbbr(g.opp.key) !== oppName(g)
                ? `<span class="cmp-name" data-full="${esc(oppName(g))}" data-short="${esc(teamAbbr(g.opp.key))}">${esc(oppName(g))}</span>`
                : esc(oppName(g)))
            + `${orank ? ` <span class="cmp-orank">${orank}</span>` : ""}${star}</span>`
            + `<span class="cmp-score ${g.result === "W" ? "cmp-w" : "cmp-l"}">${g.us}–${g.them}</span></li>`;
    };
    const rows = buckets.map(q => `<div class="cmp-row cmp-quad" ${cols}>`
        + `<div class="cmp-q"><div class="cmp-q-name">${q === "nd" ? "Non-D1" : `Q${q}`}</div><div class="cmp-q-cut">${cut(q)}</div></div>`
        + teams.map(T => {
            const gs = T.games.filter(g => g.quad === q);
            const done = gs.filter(g => g.done), left = gs.filter(g => !g.done);
            const w = done.filter(g => g.result === "W").length;
            return `<div class="cmp-cell"><div class="cmp-cell-head"><b>${w}-${done.length - w}</b>`
                + `${left.length ? ` <span>· ${left.length} to play</span>` : ""}</div>`
                + (done.length ? `<ul class="cmp-games">${done.map(g => gameLine(T, g)).join("")}</ul>` : "")
                + `</div>`;
        }).join("") + `</div>`).join("");

    return `<div class="cmp-scroll"><div class="cmp-sheet">${head}${rows}</div></div>${buildCompareCommonHtml(teams, qd, { esc, site, day, pct, logo, oppName })}`;
}

// Common ground: games between the compared teams, then shared opponents.
function buildCompareCommonHtml(teams, qd, h) {
    const { esc, site, day, pct, logo } = h;
    if (teams.length < 2) return "";
    const tLogo = T => `<img class="records-logo cmp-mini-logo" data-team="${esc(T.key)}" data-espn="${T.id}" alt="">`;
    // Head to head: each game once (seen by date + both ids).
    const seen = new Set(), h2h = [];
    teams.forEach((A, i) => teams.forEach((B, j) => {
        if (j <= i) return;
        A.games.filter(g => String(g.opp.id) === B.id).forEach(g => {
            const tag = `${g.date.slice(0, 10)}:${[A.id, B.id].sort().join("|")}`;
            if (seen.has(tag)) return;
            seen.add(tag);
            // Home team second ("B @ A"); neutral: "A vs B".
            const [first, second, sep] = g.site === "H" ? [B, A, "@"] : g.site === "A" ? [A, B, "@"] : [A, B, "vs"];
            let detail;
            if (g.done) {
                const winner = g.result === "W" ? A : B, hi = Math.max(g.us, g.them), lo = Math.min(g.us, g.them);
                detail = `<span class="cmp-w">${esc(shortTeamName(winner.key))} ${hi}–${lo}</span>`;
            } else {
                const p = compareWinChance(qd, A.key, B.key, g.site);
                const fav = p == null ? null : p >= 0.5 ? [A, p] : [B, 1 - p];
                const qa = g.quad, gb = B.games.find(x => x.date.slice(0, 10) === g.date.slice(0, 10) && String(x.opp.id) === A.id);
                const qb = gb?.quad;
                const qs = qa === qb ? (qa === "nd" ? "" : `Q${qa} for both`) : `Q${qa} for ${shortTeamName(A.key)} · Q${qb} for ${shortTeamName(B.key)}`;
                detail = [qs, fav ? `BPI: ${shortTeamName(fav[0].key)} ${pct(fav[1])}` : ""].filter(Boolean).join(" · ");
            }
            h2h.push(`<div class="cmp-h2h-line"><span class="cmp-h2h-date">${day(g.date)}</span>${tLogo(first)} ${esc(conferenceDisplayName(first.key))} ${sep} ${tLogo(second)} ${esc(conferenceDisplayName(second.key))}`
                + `<span class="cmp-muted">${detail}</span></div>`);
        });
    }));
    // Shared opponents (by ESPN id, so non-D1 ones count too), not the compared teams themselves.
    const byOpp = new Map();
    teams.forEach((T, i) => T.games.forEach(g => {
        const id = String(g.opp.id);
        if (teams.some(x => x.id === id)) return;
        if (!byOpp.has(id)) byOpp.set(id, { opp: g.opp, games: teams.map(() => []) });
        byOpp.get(id).games[i].push(g);
    }));
    const shared = [...byOpp.values()].filter(o => o.games.filter(a => a.length).length >= 2);
    const oRank = o => (o.opp.key && qd.teams[o.opp.key]?.rank) || 999;
    shared.sort((a, b) => oRank(a) - oRank(b));
    const played = shared.filter(o => o.games.some(a => a.some(g => g.done)));
    const rest = shared.filter(o => !played.includes(o));
    const cell = (T, list) => list.length ? list.map(g => g.done
        ? `<span class="cmp-muted">${site(g.site)}</span> <span class="${g.result === "W" ? "cmp-w" : "cmp-l"}">${g.result} ${g.us}–${g.them}</span>`
        : `<span class="cmp-muted">${site(g.site)} ${g.state === "in" ? "Live" : day(g.date)}${(p => p == null ? "" : ` · ${pct(p)}`)(compareWinChance(qd, T.key, g.opp.key, g.site))}</span>`).join("<br>")
        : `<span class="cmp-none">—</span>`;
    const row = o => `<tr><td class="cmp-so-name">${logo({ opp: o.opp }, "cmp-mini-logo")} ${esc(o.opp.key ? conferenceDisplayName(o.opp.key) : o.opp.name || "non-D1")}`
        + `${o.opp.key && qd.teams[o.opp.key]?.rank ? ` <span class="cmp-orank">${rankLabelOf(qd)} #${qd.teams[o.opp.key].rank}</span>` : ""}</td>`
        + teams.map((T, i) => `<td>${cell(T, o.games[i])}</td>`).join("") + `</tr>`;
    const shownRest = _compare.moreShared ? rest : [];
    const table = shared.length
        ? `<table class="cmp-shared" style="--cmp-n:${teams.length}"><thead><tr><th>Shared opponent</th>`
            + teams.map(T => `<th>${tLogo(T)} ${esc(shortTeamName(T.key))}</th>`).join("") + `</tr></thead>`
            + `<tbody>${played.map(row).join("")}${shownRest.map(row).join("")}</tbody></table>`
            + (rest.length ? `<button type="button" class="ws-rv-toggle cmp-more" data-cmp-more>${_compare.moreShared
                ? "Show fewer"
                : `Show ${rest.length} more shared opponent${rest.length === 1 ? "" : "s"} (none played yet)`}</button>` : "")
        : `<div class="cmp-muted cmp-none-line">No shared opponents.</div>`;
    return `<div class="cmp-common"><div class="cmp-section">Common ground</div>`
        + (h2h.length ? `<div class="cmp-h2h"><span class="cmp-label">Head to head</span>${h2h.join("")}</div>` : "")
        + table + `</div>`;
}
const rankLabelOf = qd => qd.source === "net" ? "NET" : "BPI";

// Search box: matches the season's D1 teams like the Ranking Tool search (pickerNamePool() /
// pickerMatchRank(), eligibility order within a match rank). Built once; renders don't replace it.
function compareSearchClose() {
    const list = document.getElementById("compare-search-list");
    if (!list) return;
    list.hidden = true;
    document.getElementById("compare-search-input")?.setAttribute("aria-expanded", "false");
}
(() => {
    const modal = document.getElementById("compare-modal");
    const input = document.getElementById("compare-search-input");
    const list = document.getElementById("compare-search-list");
    if (!modal || !input || !list) return;
    const esc = _pfEsc;
    const opts = () => [...list.querySelectorAll(".tp-search-opt:not([disabled])")];
    const mark = o => {
        list.querySelectorAll(".tp-search-opt").forEach(x => x.classList.toggle("kb", x === o));
        if (!o) return;
        if (o.offsetTop < list.scrollTop) list.scrollTop = o.offsetTop;
        else if (o.offsetTop + o.offsetHeight > list.scrollTop + list.clientHeight)
            list.scrollTop = o.offsetTop + o.offsetHeight - list.clientHeight;
    };
    const update = () => {
        const q = pickerNorm(input.value);
        if (!q || input.disabled) { compareSearchClose(); return; }
        const hits = _compare.pool.map(p => ({ p, r: pickerMatchRank(p, q) })).filter(x => x.r >= 0)
            .sort((a, b) => a.r - b.r || a.p.i - b.p.i).slice(0, PICKER_SEARCH_MAX).map(x => x.p.c);
        list.innerHTML = hits.length ? hits.map(c => {
            const on = _compare.keys.includes(c.key);
            return `<button type="button" role="option" class="records-conf-opt tp-search-opt" data-team="${esc(c.key)}"${on ? " disabled" : ""}>`
                + `<img class="logo-sm records-logo" data-team="${esc(c.key)}" data-espn="${c.id}" alt="">`
                + `<span class="tp-search-name">${esc(conferenceDisplayName(c.key))}</span>`
                + `<span class="tp-search-meta">${on ? "Added" : `${c.r.wins}-${c.r.losses}`}</span></button>`;
        }).join("") : `<span class="tp-search-none">${_compare.pool.length ? "No D1 team matches" : "Loading teams…"}</span>`;
        initRecordsLogos(list);
        list.hidden = false;
        input.setAttribute("aria-expanded", "true");
        mark(opts()[0]);
    };
    const add = o => {
        if (!o || o.disabled) return;
        input.value = "";
        compareSearchClose();
        compareAdd(o.dataset.team);
        renderCompare();
    };
    input.addEventListener("input", update);
    input.addEventListener("focus", () => { if (input.value) update(); });
    input.addEventListener("blur", compareSearchClose);
    input.addEventListener("keydown", e => {
        if (e.key === "Escape") {
            if (!input.value && list.hidden) return;     // let Escape close the window
            input.value = "";
            compareSearchClose();
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            if (list.hidden) { update(); if (list.hidden) return; }
            const os = opts();
            const i = os.indexOf(list.querySelector(".tp-search-opt.kb"));
            mark(os[Math.max(0, Math.min(os.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))]);
        } else if (e.key === "Enter") {
            add(list.hidden ? null : list.querySelector(".tp-search-opt.kb"));
        } else return;
        e.preventDefault();
        e.stopPropagation();
    });
    list.addEventListener("pointerdown", e => e.preventDefault());
    list.addEventListener("click", e => add(e.target.closest(".tp-search-opt")));
    modal.addEventListener("click", e => {
        if (e.target === modal) { modal.classList.remove("open"); return; }
        const rm = e.target.closest("[data-cmp-remove]");
        if (rm) { compareRemove(rm.dataset.cmpRemove); renderCompare(); return; }
        const ad = e.target.closest("[data-cmp-add]");
        if (ad) { compareAdd(ad.dataset.cmpAdd); renderCompare(); return; }
        if (e.target.closest("[data-cmp-more]")) { _compare.moreShared = !_compare.moreShared; renderCompare(); return; }
        const pg = e.target.closest("[data-cmp-shift]");
        if (pg) { if (_compare.list) _compare.list.start += Number(pg.dataset.cmpShift); else _compare.start += Number(pg.dataset.cmpShift); _compare.moreShared = false; renderCompare(); return; }
        const mv = e.target.closest("[data-cmp-move]");
        if (mv) { compareListMove(mv.dataset.team, mv.dataset.cmpMove); return; }
        if (e.target.closest("[data-cmp-retry]")) renderCompare();
    });
})();

const COMMANDS = [
    // Views
    { id: "week", label: "Week stats", group: "Views", keys: "Shift+W", aliases: "chart dots range spread outlook table",
      legend: { section: "Views", label: "Week" }, run: () => handlePickerAction("dotPlot") },
    { id: "records", label: "Team Stats", group: "Views", keys: "Shift+T", aliases: "records season standings statistics",
      legend: { section: "Views" }, run: () => handlePickerAction("yearlyStats") },
    { id: "userrank", label: "Ranking Tool", group: "Views", keys: "Shift+R", aliases: "userrank picker draft ballot builder",
      legend: { section: "Views" }, when: () => pickerAvailable(_apCurrentYear !== null ? _apCurrentYear : document.querySelector(".week-tab.active")?.dataset.year),
      run: () => handlePickerAction("userRank") },
    { id: "compare", label: "Compare teams", group: "Views", aliases: "versus vs head to head side by side team sheets quads",
      when: () => !!compareSeason(), run: () => showCompare() },
    { id: "year", label: "Year", group: "Views", keys: "Shift+Y", aliases: "results season history overall poll team stats supporter hater",
      legend: { section: "Views" }, run: () => handlePickerAction("year") },
    { id: "voters", label: "Voters", group: "Views", keys: "Shift+V", aliases: "leaderboard",
      legend: { section: "Views" }, run: () => handlePickerAction("voters") },
    { id: "voterMaps", label: "Voter Maps", group: "Views", aliases: "map compass scatter distance",
      run: () => handlePickerAction("voterMaps") },
    { id: "reports", label: "Reports", group: "Views", keys: "Shift+M",
      legend: { section: "Views", label: "Reports Menu" }, run: () => showReportsModal() },
    { id: "rptMmP12", label: "Report: MM + P12", group: "Views", aliases: "mid-major pac-12 report", run: () => showMmP12Report() },
    { id: "rptMovers", locked: true, label: "Report: Movers", group: "Views", aliases: "risers fallers movement report", run: () => showReport("movers") },
    { id: "rptResume", locked: true, label: "Report: Résumé vs Rank", group: "Views", aliases: "resume overrated underrated snubs metrics report", run: () => showReport("resume") },
    { id: "rptVsAp", locked: true, label: "Report: Userpoll vs AP", group: "Views", aliases: "ap compare disagreement report", run: () => showReport("vs-ap") },
    { id: "rptDoorstep", locked: true, label: "Report: On the Doorstep", group: "Views", aliases: "bubble next in receiving votes report", run: () => showReport("doorstep") },
    { id: "rptArc", locked: true, label: "Report: Season Arc", group: "Views", aliases: "preseason climbers busts report", run: () => showReport("arc") },
    { id: "rptAhead", locked: true, label: "Report: Week Ahead", group: "Views", aliases: "schedule upcoming stakes games report", run: () => showReport("ahead") },
    { id: "rptLosses", locked: true, label: "Report: Loss Reaction", group: "Views", aliases: "losses punished severity report", run: () => showReport("losses") },
    { id: "share", label: "Share ballot", group: "Views", keys: "Shift+I", aliases: "image instagram",
      legend: { section: "Views" }, run: () => showShareImage() },
    // Locked views
    { id: "data", label: "Jump to Data Ballots", group: "Views", keys: "Shift+D", locked: true,
      legend: { section: "Views" }, run: () => showAggregateSection() },
    { id: "ap", label: "Toggle AP Ballots", group: "Views", keys: "Shift+X", locked: true, aliases: "associated press",
      legend: { section: "Views" }, run: () => (_apCurrentYear !== null ? exitApBallots() : switchToApBallots()) },
    { id: "tenure", label: "Tenure leaderboard", group: "Views", keys: "Shift+U", locked: true,
      legend: { section: "Views" }, run: () => showTenureModal() },
    { id: "heatmap", label: "Season rank heatmap", group: "Views", keys: "Shift+H", locked: true,
      legend: { section: "Views" }, run: () => showHeatmapModal() },
    { id: "conferences", label: "Conference table", group: "Views", keys: "Shift+K", locked: true,
      legend: { section: "Views" }, run: () => showConferenceModal() },
    { id: "times", label: "Ballot submission times", group: "Views", keys: "Shift+S", locked: true,
      legend: { section: "Views", label: "Ballot submission times (2027+)" }, run: () => showBallotTimesChart() },
    { id: "png", label: "Save as PNG", group: "Views", keys: "Shift+P", aliases: "image export screenshot download",
      legend: { section: "Views" }, run: () => saveTableAsPng() },
    { id: "legend", label: "Keybinds", group: "Views", keys: "Shift+?", aliases: "shortcuts keyboard legend help",
      legend: { section: "Views", label: "Show legend" }, run: () => toggleKeybindLegend() },
    // Table
    { id: "sortAlpha", label: "Sort alphabetically", group: "Table", keys: "Shift+A", aliases: "name",
      state: () => currentSort === "alphabetic",
      legend: { section: "Sorting", label: "Sort Alphabetically" }, run: () => applyTableSort("alphabetic") },
    { id: "sortCons", label: "Sort by consensus", group: "Table", keys: "Shift+C",
      state: () => currentSort === "consensus",
      legend: { section: "Sorting", label: "Sort by Consensus" }, run: () => applyTableSort("consensus") },
    { id: "filterExclude", label: "Filter: Exclude outliers", group: "Table", aliases: "normpoll",
      state: () => _ballotFilter === "exclude", run: () => setBallotFilter("exclude") },
    { id: "filterOnly", label: "Filter: Only outliers", group: "Table", aliases: "unusupoll",
      state: () => _ballotFilter === "only", run: () => setBallotFilter("only") },
    { id: "filterVets", label: "Filter: Only veterans", group: "Table", aliases: "vetpoll",
      state: () => _ballotFilter === "veterans", run: () => setBallotFilter("veterans") },
    // Show
    { id: "outliers", label: "Outlier highlighting", group: "Show", keys: "Shift+O",
      state: () => _outliersMode,
      legend: { section: "Views", label: "Toggle Outlier Highlighting" }, run: () => toggleOutliers() },
    { id: "valuesCycle", keys: "Shift+E", legend: { section: "Views", label: "Values: Off / Movement / vs Consensus" } },
    ...DELTA_MODES.map(([mode, name]) => ({
        id: `values-${mode}`, label: `Values: ${name}`, group: "Show", aliases: "changes deltas movement",
        state: () => deltaMode === mode, run: () => setDeltaMode(mode),
    })),
    { id: "valuesBack", keys: "Shift+1–9", legend: { section: "Views", label: "Values: Compare With 1–9 Polls Back" } },
    { id: "overallRow", keys: "Shift+L", legend: { section: "Views", label: "Toggle Overall Row" } },
    ...RANKING_ROWS.map(key => ({
        id: `ranking-${key}`, group: "Show", aliases: "rankings row",
        get label() { return `Ranking row: ${key === "Overall" ? overallRankingLabel() : key}`; },
        keys: key === "Overall" ? "Shift+L" : undefined,
        state: () => _shownRankings.has(key), run: () => toggleRanking(key),
    })),
    // Navigate
    { id: "nextWeek", label: "Next week", group: "Navigate", keys: "Shift+→",
      legend: { section: "Navigation", label: "Next / Previous Week", keys: "Shift+→ / ←" }, run: () => navigateWeek(1) },
    { id: "prevWeek", label: "Previous week", group: "Navigate", keys: "Shift+←", run: () => navigateWeek(-1) },
    { id: "nextYear", label: "Next year", group: "Navigate", keys: "Shift+↑", aliases: "season",
      legend: { section: "Navigation", label: "Next / Previous Year", keys: "Shift+↑ / ↓" }, run: () => _pressShift("ArrowUp") },
    { id: "prevYear", label: "Previous year", group: "Navigate", keys: "Shift+↓", aliases: "season", run: () => _pressShift("ArrowDown") },
    // Settings
    { id: "avgLines", label: "Average lines", group: "Settings", state: () => _bodyHas("show-avg-lines"),
      run: () => setAvgLinesVisible(!_showAvgLines) },
    { id: "compact", label: "Compact table", group: "Settings", state: () => _bodyHas("compact-table"),
      run: () => setCompactTable(!_compactTable) },
    { id: "dark", label: "Dark mode", group: "Settings", aliases: "light theme", state: () => isDarkMode(),
      run: () => toggleDarkMode() },
    { id: "pngColumns", label: "Side-by-side PNG", group: "Settings", aliases: "save image export one two column", state: () => !_pngOneColumn,
      run: () => setPngOneColumn(!_pngOneColumn) },
    { id: "rowHover", label: "Row highlight", group: "Settings", aliases: "hover row", state: () => _bodyHas("row-hover"),
      run: () => setRowHover(!_rowHover) },
    { id: "glow", label: "Glow highlights", group: "Settings", aliases: "dim", state: () => !_bodyHas("highlight-dim"),
      run: () => setHighlightDim(!_highlightDim) },
    { id: "arrows", label: "Week arrows", group: "Settings", aliases: "nav navigation", state: () => _bodyHas("show-week-arrows"),
      run: () => setWeekArrowsVisible(!_showWeekArrows) },
    { id: "weighted", label: "Weighted consensus", group: "Settings", state: () => _bodyHas("weighted-consensus"),
      run: () => setWeightedConsensus(!_weightedConsensus) },
    { id: "settings", label: "Settings…", group: "Settings", aliases: "preferences options", run: () => showSettingsModal() },
];

const _keyLocked = cmd => !!cmd.keys && LOCKED_KEYS.has(cmd.keys.replace(/^Shift\+/, "").slice(0, 1));
// "Shift+O" → ["Shift", "O"]; "Shift+→ / ←" → ["Shift", "→", "/", "←"]
const _keyParts = keys => keys.replace(/^Shift\+/, "Shift ").replace("–", " – ").split(/\s+/).filter(Boolean);

// ── Keybind legend (built from COMMANDS) ──
function renderKeybindLegend() {
    const body = document.getElementById("keybind-legend-body");
    if (!body) return;
    const unlocked = isKeybindsUnlocked();
    const sections = new Map([...LEGEND_SECTIONS, "Locked"].map(s => [s, []]));
    const byId = new Map(COMMANDS.map(c => [c.id, c]));
    LEGEND_ORDER.forEach(id => {
        const cmd = byId.get(id);
        if (!cmd?.legend) return;
        const section = _keyLocked(cmd) ? "Locked" : cmd.legend.section;
        sections.get(section)?.push(cmd);
    });
    const kbd = keys => _keyParts(keys).map(k => (k === "/" || k === "–") ? ` ${k} ` : `<kbd>${k}</kbd>`).join("");
    body.innerHTML = [...sections].filter(([name, rows]) => rows.length && (name !== "Locked" || unlocked))
        .map(([name, rows]) => `<div class="keybind-section"><div class="keybind-section-title">${name}</div>`
            + rows.map(cmd => `<div class="keybind-row"><span class="keybind-keys">${kbd(cmd.legend.keys || cmd.keys)}</span>`
                + `<span>${_pfEsc(cmd.legend.label || cmd.label)}</span></div>`).join("")
            + "</div>").join("");
}
// Shift+? or Settings › Keybinds. Rebuilt on every open so the Locked section follows
// unlocks and midnight re-locks.
function toggleKeybindLegend() {
    const modal = document.getElementById("keybind-legend-modal");
    if (!modal.classList.contains("open")) renderKeybindLegend();
    modal.classList.toggle("open");
}

// ── Command palette (⌘K / Ctrl+K, "/", or Menu › Search…) ──
// Only #command-list is re-rendered; the input is never replaced (CLAUDE.md rule 7).
// Matching: every word of the query must appear in the label, group or aliases.
let _paletteResults = [];
let _paletteSel = 0;
const _palette = () => document.getElementById("command-modal");

function paletteCommands(query) {
    const unlocked = isKeybindsUnlocked();
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const cmds = COMMANDS.filter(cmd => cmd.run && cmd.label && (!cmd.locked || unlocked) && (!cmd.when || cmd.when()))
        .filter(cmd => {
            const hay = `${cmd.label} ${cmd.group} ${cmd.aliases || ""}`.toLowerCase();
            return words.every(w => hay.includes(w));
        })
        .map(cmd => {
            const l = cmd.label.toLowerCase();
            // Label starts with the query first, then label contains it, then alias matches
            const rank = !words.length ? 0 : l.startsWith(words[0]) ? 0 : words.every(w => l.includes(w)) ? 1 : 2;
            return { cmd, rank, tier: rank * 2 };
        });
    // Teams interleave by match strength: a command's label-prefix match, then a team's name-prefix
    // match, then label-contains, word-start, alias, substring.
    const teams = [...paletteTeams(query), ...paletteVoters(query)].map(r => ({ ...r, tier: r.rank * 2 + 1 }));
    return [...cmds, ...teams]
        .sort((a, b) => (words.length ? a.tier - b.tier : 0)
            || COMMAND_GROUPS.indexOf(a.cmd.group) - COMMAND_GROUPS.indexOf(b.cmd.group))
        .map(r => r.cmd);
}

// Teams in the palette: every D1 school of the active season's conferences (2025+, conferenceTable()),
// matched like the Ranking Tool search (display name, short name, key, aliases; pickerMatchRank()). Picking
// one opens Team Stats on that conference with the team's game list open (showTeamInRecords()).
const PALETTE_TEAMS_MAX = 8;
let _paletteTeamPool = null;   // { season, pool } (pickerNamePool() entries, alphabetical)
function paletteTeams(query) {
    // "compare <team>" / "vs <team>": the teams as Compare rows (showCompare()).
    const cm = /^\s*(compare|versus|vs\.?)\s+(.*)$/i.exec(query);
    if (cm && !compareSeason()) return [];
    const q = pickerNorm(cm ? cm[2] : query);
    if (q.length < 2 || typeof CONFERENCE_DATA === "undefined") return [];
    const season = _apCurrentYear !== null ? _apCurrentYear : document.querySelector(".week-tab.active")?.dataset.year;
    if (_paletteTeamPool?.season !== season) {
        const confs = conferenceTable(season) || {};
        const cands = Object.entries(confs).flatMap(([conf, teams]) =>
            teams.filter(t => espnIdFor(t)).map(key => ({ key, conf, r: {}, name: conferenceDisplayName(key) })))
            .sort((a, b) => a.name.localeCompare(b.name));
        _paletteTeamPool = { season, pool: pickerNamePool(cands) };
    }
    return _paletteTeamPool.pool.map(p => ({ p, rank: pickerMatchRank(p, q) }))
        .filter(r => r.rank >= 0)
        .sort((a, b) => a.rank - b.rank || a.p.i - b.p.i)
        .slice(0, PALETTE_TEAMS_MAX)
        .map(({ p: { c }, rank }) => ({
            rank,
            cmd: cm
                ? { id: `compare-${c.key}`, label: `Compare ${c.name}`, group: "Teams", team: c.key, conf: c.conf,
                    run: () => showCompare(c.key) }
                : { id: `team-${c.key}`, label: c.name, group: "Teams", team: c.key, conf: c.conf,
                    run: () => showTeamInRecords(season, c.key, c.conf) },
        }));
}

// Voters in the palette: the active Userpoll season's profiled voters (the Voters page's rows;
// profileSeasonAvailable(), so 2025+), from profiles-YEAR.json, prefetched by openPalette().
// Ranked 0 = name starts with the query, 1 = a word / "_" part starts with it, 2 = contains it.
// Picking one opens Voters on All with the voter's row expanded (showVoterInVotersPage()).
const PALETTE_VOTERS_MAX = 8;
let _paletteVoterPool = null;   // { season, names } (alphabetical)
function _paletteSeason() {
    return _apCurrentYear !== null ? _apCurrentYear : document.querySelector(".week-tab.active")?.dataset.year;
}
function paletteVoterPrefetch() {
    const season = _paletteSeason();
    if (!season || !profileSeasonAvailable(season) || _paletteVoterPool?.season === season) return;
    fetchProfiles(season).then(data => {
        if (!data) return;
        _paletteVoterPool = { season, names: data.voters.map(v => v.name).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" })) };
        if (_palette()?.classList.contains("open") && document.getElementById("command-input").value.trim()) renderPalette();
    }).catch(() => {});
}
function paletteVoters(query) {
    const q = query.trim().toLowerCase();
    const season = _paletteSeason();
    if (q.length < 2 || _paletteVoterPool?.season !== season || !profileSeasonAvailable(season)) return [];
    return _paletteVoterPool.names.map((name, i) => {
        const n = name.toLowerCase();
        const rank = n.startsWith(q) ? 0 : n.split(/[\s_\-.]+/).some(w => w.startsWith(q)) ? 1 : n.includes(q) ? 2 : -1;
        return { name, i, rank };
    }).filter(r => r.rank >= 0)
        .sort((a, b) => a.rank - b.rank || a.i - b.i)
        .slice(0, PALETTE_VOTERS_MAX)
        .map(({ name, rank }) => ({
            rank,
            cmd: { id: `voter-${name}`, label: name, group: "Voters", voter: name,
                run: () => showVoterInVotersPage(name) },
        }));
}

function renderPalette() {
    const input = document.getElementById("command-input");
    const list = document.getElementById("command-list");
    const q = input.value.trim();
    const unlocked = isKeybindsUnlocked();
    _paletteResults = paletteCommands(q);
    _paletteSel = Math.min(_paletteSel, Math.max(0, _paletteResults.length - 1));
    if (!_paletteResults.length) {
        list.innerHTML = `<li class="command-empty" role="presentation">No matches</li>`;
        input.removeAttribute("aria-activedescendant");
        return;
    }
    // Searching: results by relevance under one "Results" heading; empty: grouped
    let lastGroup = null;
    list.innerHTML = _paletteResults.map((cmd, i) => {
        const head = q ? (i === 0 ? `<li class="command-group" role="presentation">Results</li>` : "")
            : (cmd.group !== lastGroup ? `<li class="command-group" role="presentation">${cmd.group}</li>` : "");
        lastGroup = cmd.group;
        const st = cmd.state ? `<span class="command-state${cmd.state() ? " on" : ""}">${cmd.state() ? "On" : "Off"}</span>` : "";
        const keys = cmd.keys && (!_keyLocked(cmd) || unlocked) ? `<span class="command-keys">${cmd.keys.replace(/^Shift\+/, "⇧")}</span>` : "";
        // Teams: logo, name, conference
        const logo = cmd.team ? `<img class="records-logo command-logo" data-team="${_pfEsc(cmd.team)}" data-espn="${espnIdFor(cmd.team)}" alt="">` : "";
        const conf = cmd.team ? `<span class="command-keys">${_pfEsc(cmd.conf)}</span>`
            : cmd.voter ? `<span class="command-keys">Voter</span>` : "";
        return head + `<li id="cmd-${i}" class="command-item" role="option" aria-selected="${i === _paletteSel}" data-i="${i}">`
            + `${logo}<span class="command-label">${_pfEsc(cmd.label)}</span>${st}${keys}${conf}</li>`;
    }).join("");
    initRecordsLogos(list);
    input.setAttribute("aria-activedescendant", `cmd-${_paletteSel}`);
}

function selectPaletteItem(i) {
    if (!_paletteResults.length) return;
    _paletteSel = (i + _paletteResults.length) % _paletteResults.length;
    const list = document.getElementById("command-list");
    list.querySelectorAll(".command-item").forEach(el => el.setAttribute("aria-selected", el.dataset.i == _paletteSel ? "true" : "false"));
    list.querySelector(`#cmd-${_paletteSel}`)?.scrollIntoView({ block: "nearest" });
    document.getElementById("command-input").setAttribute("aria-activedescendant", `cmd-${_paletteSel}`);
}

function openPalette() {
    const modal = _palette();
    if (!modal || _pinModal.classList.contains("open")) return;
    closeAppMenu();
    closeMenuPopover();
    closeVoterMenu();
    const input = document.getElementById("command-input");
    input.value = "";
    _paletteSel = 0;
    paletteVoterPrefetch();
    renderPalette();
    modal.classList.add("open");
    input.focus();
}

function closePalette() {
    _palette()?.classList.remove("open");
    document.getElementById("command-input")?.blur();
}

function runPaletteItem(i) {
    const cmd = _paletteResults[i];
    if (!cmd) return;
    closePalette();
    cmd.run();
}

(() => {
    const modal = _palette();
    const input = document.getElementById("command-input");
    const list = document.getElementById("command-list");
    if (!modal || !input) return;
    input.addEventListener("input", () => { _paletteSel = 0; renderPalette(); });
    input.addEventListener("keydown", e => {
        e.stopPropagation();  // keep typing out of the global shortcut handler
        if (e.key === "Escape") { e.preventDefault(); closePalette(); }
        else if (e.key === "ArrowDown") { e.preventDefault(); selectPaletteItem(_paletteSel + 1); }
        else if (e.key === "ArrowUp") { e.preventDefault(); selectPaletteItem(_paletteSel - 1); }
        else if (e.key === "Enter") { e.preventDefault(); runPaletteItem(_paletteSel); }
        else if ((e.metaKey || e.ctrlKey) && (e.key === "k" || e.key === "K")) { e.preventDefault(); closePalette(); }
    });
    list.addEventListener("mousemove", e => {
        const item = e.target.closest(".command-item");
        if (item && Number(item.dataset.i) !== _paletteSel) selectPaletteItem(Number(item.dataset.i));
    });
    list.addEventListener("mousedown", e => e.preventDefault());  // keep focus in the input
    list.addEventListener("click", e => {
        const item = e.target.closest(".command-item");
        if (item) runPaletteItem(Number(item.dataset.i));
    });
    modal.addEventListener("click", e => { if (e.target === modal) closePalette(); });
    // ⌘K / Ctrl+K anywhere; "/" when no text field has the keyboard
    document.addEventListener("keydown", e => {
        if (_pinModal.classList.contains("open")) return;
        const cmdK = (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && (e.key === "k" || e.key === "K");
        const slash = e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey && !keyOwnedByField(document.activeElement);
        if (!cmdK && !slash) return;
        e.preventDefault();
        if (modal.classList.contains("open")) closePalette();
        else openPalette();
    });
    // Menu › Search… shows this platform's shortcut
    document.querySelectorAll("#app-menu [data-action='palette'] .ami-hint").forEach(el => { el.textContent = IS_MAC ? "⌘K" : "Ctrl K"; });
})();
