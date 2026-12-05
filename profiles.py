"""Voter profiles → profiles-YEAR.json (the PIN-locked Profile window, voter menu › Profile).

How each official voter tends to vote over a season, measured against the rest of the poll,
ESPN's BPI / Strength of Record and game results. Computed at build time by write_index()
in userpoll.py (so every --rebuild and week scrape refreshes it) for Userpoll seasons
>= FIRST_SEASON. Provisional ballots are never used.

Measures (one value per voter, plus a per-week distance series):
    dist  Distance from consensus: the homepage Consensus sort's number, averaged over the
          voter's ballots (so it equals the Year window's Cons Δ). Per ballot: half the sum
          of |voter rank - consensus rank| over the consensus top 25 plus the voter's teams
          outside it, unranked = #26 (consensusDistance() in script.js). Consensus = the
          leave-one-out top 25: points (25 for #1 .. 1 for #25) from every *other* official
          ballot that week, ties by the rendered Official Overall order (makeLooConsensus()).
    distW The same with the Weighted consensus setting on: ballotDistance() vs that consensus.
    lead  Ahead of the poll: correlation between (voter rank - consensus rank) this week and
          the consensus's move to next week, pooled over the season.
    loss  Loss penalty: mean rank change of the voter's teams that lost since the previous
          poll minus that of the voter's teams that didn't (needs MIN_LOSSES losing teams).
    vol   Weekly movement: mean |rank change| per ballot slot between consecutive ballots.
    mid   Mid-major lean: mid-majors on the ballot minus mid-majors in the consensus top 25.
    lean  Résumé vs predictive (seasons >= LEAN_FROM): on teams where that week's BPI and SOR
          ranks (capped at 26) differ by LEAN_MIN_GAP+, (|r - BPI| - |r - SOR|) / |BPI - SOR|,
          averaged with weight |BPI - SOR|. -1 = sits on BPI, +1 = sits on SOR. Uses the BPI
          snapshot matched to the poll deadline the same way script.js's bpiSnapshotForTab()
          does. Seasons before 2027 have only a final snapshot, so no lean.
    homer Homer = homerTeam + homerConf (either alone when the other is missing; the user's
          choice 2026-12-05 over averaging them, so backing both scores higher than one).
          homerTeam: spots above the leave-one-out consensus (unranked = #26) for that
          ballot's flair team, on ballots where the voter or the consensus has it (2+).
          homerConf: mean spots above the consensus per conference-mate (the flair team's
          conference, teams on either list; 3+ team-ballots), measured with the flair team
          taken out of both lists and each cut to 24 (unranked = #25), so boosting one's own
          team doesn't push its conference-mates down a spot (that shift was 0 for most
          voters, up to 0.75 spots per team in 2025-27). flair = the voter's most common flair that
          season (latest on a tie), flairConf its conference. Tested 2026-12-05: independent
          of dist / lead / vol (|r| <= 0.32 in 2025-27); 61-71% of voters put their own team
          above the poll, while conference-mates get only +0.0 to +0.3 spots more from fans
          than from everyone else.

Game results come from games-YEAR.json (`--games`: every balloted team's ESPN schedule,
completed games only, with start times), refreshed daily for the current season by the
refresh-quads workflow. Without it, loss is null.

    {"season": 2027, "minBallots": 3, "weeks": [0, 2, 3], "leanWeeks": [2, 3],
     "consLean": 0.21, "fieldDist": {"2": 41}, "fieldDistW": {"2": 52.3}, "fieldLean": {"2": 0.2},
     "pollLean": {"2": 0.18},
     "voters": [{"name", "ballots", "leanBallots", "nLoss", "dist", "distW", "lead", "loss",
                 "vol", "mid", "lean", "homer", "homerTeam", "homerConf", "flair",
                 "flairConf", "weekly": [[week, dist, lean|null, distW], ...]}, ...]}

pollLean = the published poll's own lean each lean week (its top 25 by points from every
official ballot); consLean = the same pooled over the season.
"""

import datetime
import json
import math
import os
import re
import statistics as st

import conferences
import quads

FIRST_SEASON = 2025
LEAN_FROM = 2027
CAP = 26
LEAN_MIN_GAP = 5
MIN_LOSSES = 5
HOMER_MIN_TEAM = 2       # ballots with the flair team near the top 25
HOMER_MIN_CONF = 3       # conference-mate team-ballots
BPI_MATCH_BEFORE = 4 * 86400        # seconds; same window as BPI_MATCH_*_MS in script.js
BPI_MATCH_AFTER = 12 * 3600
NOT_VOTERS = {"Official Overall", "AP Overall", "Recency"}


# ── Ballots ──────────────────────────────────────────────────────────────────

def parse_season(html, year):
    """Official ballots per week from a season's week blocks → [{week, deadline, ballots}].

    deadline = the week's latest ballot creation time (unix s) over all its ballots, like
    pollDeadline() in script.js; None when the week has no cbbpoll.net ballot ids."""
    weeks = []
    for block in re.split(rf'(?=<div [^>]*id="week-{year}-\d+")', html):
        m = re.match(rf'<div [^>]*id="week-{year}-(\d+)"', block)
        if not m:
            continue
        ids = re.findall(r'cbbpoll\.net/ballots/[^/"]+/([0-9a-f]{24})', block)
        deadline = max((int(i[:8], 16) for i in ids), default=None)
        off = re.search(rf'id="week-{year}-{m.group(1)}-official"(.*?)(?=id="week-{year}-{m.group(1)}-|$)', block, re.S)
        ballots, flairs = {}, {}
        for row in re.findall(r'<tr class="voter-row">(.*?)</tr>', off.group(1) if off else "", re.S):
            name = re.search(r'class="voter-name"[^>]*>([^<]+)<', row)
            if not name or name.group(1).strip() in NOT_VOTERS:
                continue
            teams = re.findall(r'<img class="logo team-logo" data-team="([^"]+)"', row)
            if len(teams) >= 25:
                ballots[name.group(1).strip()] = teams[:25]
                # Flair: the voter cell's logo (no team-logo class), before the name
                flair = re.search(r'class="voter-cell"[^>]*><img class="logo" data-team="([^"]+)"', row)
                if flair:
                    flairs[name.group(1).strip()] = flair.group(1)
        agg = re.search(rf'id="week-{year}-{m.group(1)}-aggregate".*?<tr class="voter-row">(.*?)</tr>', block, re.S)
        order = re.findall(r'<img class="logo team-logo" data-team="([^"]+)"', agg.group(1)) if agg else []
        if ballots:
            weeks.append({"week": int(m.group(1)), "deadline": deadline, "ballots": ballots, "flairs": flairs,
                          "agg": order[:25] or [t for t, _ in sorted(_cons_rank(ballots).items(), key=lambda x: x[1])][:25]})
    return sorted(weeks, key=lambda w: w["week"])


def season_html(base_dir, year):
    """A season's week blocks from disk: data-YEAR.html, else index.html (the current season)."""
    for name in (f"data-{year}.html", "index.html"):
        path = os.path.join(base_dir, name)
        if os.path.exists(path):
            with open(path, encoding="utf-8") as f:
                html = f.read()
            if f'id="week-{year}-' in html:
                return html
    return ""


# ── Game results (games-YEAR.json) ───────────────────────────────────────────

def fetch_games(base_dir, season):
    """Completed games of every team on the season's official ballots → games-YEAR.json."""
    weeks = parse_season(season_html(base_dir, season), season)
    teams = sorted({t for w in weeks for b in w["ballots"].values() for t in b})
    if not teams:
        print(f"  ✗ games {season}: no ballots found")
        return False
    ids = {t: conferences.ESPN_IDS.get(conferences.canonical(t)) for t in teams}
    missing = [t for t, i in ids.items() if not i]
    todo = [t for t in teams if ids[t]]
    res = quads._pmap(lambda t: quads.schedule(season, ids[t]), todo)
    games, failed = {}, []
    for t in todo:
        g = res[t]
        if isinstance(g, Exception):
            failed.append(t)
            continue
        games[t] = [[x["date"], x["result"]] for x in g if x["result"]]
    path = os.path.join(base_dir, f"games-{season}.json")
    old = None
    if os.path.exists(path):
        with open(path) as f:
            old = json.load(f)
    if failed and old:   # keep the last good schedule of a team whose fetch failed
        for t in failed:
            if t in old.get("teams", {}):
                games[t] = old["teams"][t]
    payload = {"season": season, "teams": dict(sorted(games.items()))}
    if payload != old:
        with open(path, "w") as f:
            json.dump(payload, f, separators=(",", ":"))
            f.write("\n")
    print(f"  ✓ games {season}: {len(games)} teams → {os.path.basename(path)}"
          + (f"; fetch failed: {', '.join(failed)}" if failed else "")
          + (f"; no ESPN id: {', '.join(missing)}" if missing else ""))
    return not failed


def _load_json(base_dir, name):
    path = os.path.join(base_dir, name)
    if not os.path.exists(path):
        return None
    with open(path) as f:
        return json.load(f)


def _losses_by_team(games):
    """{team: [loss start times (unix s)]}."""
    out = {}
    for team, gs in (games or {}).get("teams", {}).items():
        out[team] = [datetime.datetime.fromisoformat(d.replace("Z", "+00:00")).timestamp()
                     for d, r in gs if r == "L"]
    return out


# ── BPI / SOR snapshots ──────────────────────────────────────────────────────

def _snapshot_for(snaps, deadline):
    """Latest snapshot within [deadline - 4 d, deadline + 12 h] (bpiSnapshotForTab())."""
    if not deadline:
        return None
    fit = [s for s in snaps if deadline - BPI_MATCH_BEFORE <= s["at"] <= deadline + BPI_MATCH_AFTER]
    return fit[-1] if fit else None


def _load_snaps(base_dir, season):
    d = _load_json(base_dir, f"bpi-{season}.json") or {}
    snaps = []
    for s in d.get("snapshots", []):
        if not s.get("sor"):
            continue
        at = datetime.datetime.strptime(s["asOf"].replace("Z", "+0000"), "%Y-%m-%dT%H:%M%z").timestamp()
        snaps.append({"at": at, "bpi": {t[0]: t[1] for t in s["teams"]}, "sor": {t[0]: t[1] for t in s["sor"]}})
    return sorted(snaps, key=lambda s: s["at"])


# ── Measures ─────────────────────────────────────────────────────────────────

def _cons_rank(ballots, exclude=None):
    pts = {}
    for v, b in ballots.items():
        if v == exclude:
            continue
        for i, t in enumerate(b):
            pts[t] = pts.get(t, 0) + 25 - i
    return {t: i + 1 for i, t in enumerate(sorted(pts, key=lambda t: (-pts[t], t)))}


def _loo(ballots, agg, voter):
    """makeLooConsensus() in script.js: top 25 by points from every other ballot, ties by
    the Official Overall order (agg), then name."""
    pts = {}
    for v, b in ballots.items():
        if v == voter:
            continue
        for i, t in enumerate(b[:25]):
            pts[t] = pts.get(t, 0) + 25 - i
    idx = {t: i for i, t in enumerate(agg)}
    order = sorted((t for t, p in pts.items() if p > 0), key=lambda t: (-pts[t], idx.get(t, 99), t))
    return order[:25] or list(agg)


def _cons_distance(teams, cons):
    """consensusDistance() in script.js."""
    total = sum(abs(i - (teams.index(t) if t in teams else 25)) for i, t in enumerate(cons))
    cs = set(cons)
    total += sum(25 - p for p, t in enumerate(teams[:25]) if t not in cs)
    return total / 2


SIMILAR_UNSHARED_PENALTY = 1


def _ballot_distance(a, b):
    """ballotDistance() in script.js (the Weighted consensus setting)."""
    ra = {t: i for i, t in enumerate(a[:25])}
    rb = {t: i for i, t in enumerate(b[:25])}
    w = lambda r: 4 * 0.8 ** r + 0.5  # noqa: E731
    total = 0.0
    for t in sorted(set(ra) | set(rb)):
        pa, pb = ra.get(t, 25), rb.get(t, 25)
        shared = t in ra and t in rb
        gap = abs(pa - pb) + (0 if shared else SIMILAR_UNSHARED_PENALTY)
        total += gap * (w(min(pa, pb)) if shared else max(w(min(pa, pb)), 1))
    return total / 2


def _rk(ranks, team):
    return min(ranks.get(team, CAP), CAP)


def _brank(ballot):
    return {t: i + 1 for i, t in enumerate(ballot)}


def _top25(ranks):
    return {t for t, r in ranks.items() if r <= 25}


def _lean_items(vr, snap):
    out = []
    for t in sorted(set(snap["bpi"]) | set(snap["sor"])):
        b, s = min(snap["bpi"].get(t, CAP), CAP), min(snap["sor"].get(t, CAP), CAP)
        if abs(b - s) < LEAN_MIN_GAP or min(b, s) > 25:
            continue
        r = _rk(vr, t)
        out.append(((abs(r - b) - abs(r - s)) / abs(b - s), abs(b - s)))
    return out


def _wmean(items):
    den = sum(w for _, w in items)
    return sum(v * w for v, w in items) / den if den else None


def _corr(x, y):
    if len(x) < 3:
        return None
    mx, my = st.mean(x), st.mean(y)
    sx = math.sqrt(sum((a - mx) ** 2 for a in x))
    sy = math.sqrt(sum((b - my) ** 2 for b in y))
    return sum((a - mx) * (b - my) for a, b in zip(x, y)) / (sx * sy) if sx and sy else None


def _r(x, nd=3):
    return None if x is None else round(x, nd)


def compute(season, weeks, losses, snaps):
    counts = {}
    for w in weeks:
        for v in w["ballots"]:
            counts[v] = counts.get(v, 0) + 1
    min_ballots = max(3, math.ceil(len(weeks) / 2))
    pop = sorted((v for v, n in counts.items() if n >= min_ballots), key=str.lower)
    tier = lambda t: conferences.tier(t, season)  # noqa: E731
    conf = lambda t: conferences.conference(t, season)  # noqa: E731
    acc = {v: {"weekly": [], "lead": ([], []), "loss": [], "vol": [], "mid": [], "lean": [], "leanBallots": 0,
               "homerTeam": [], "homerConf": [], "flairs": []}
           for v in pop}
    field_dist, field_dist_w, field_lean, poll_lean, cons_lean, lean_weeks = {}, {}, {}, {}, [], []

    for i, w in enumerate(weeks):
        B = w["ballots"]
        prv = weeks[i - 1] if i > 0 else None
        nxt = weeks[i + 1] if i + 1 < len(weeks) else None
        snap = _snapshot_for(snaps, w["deadline"]) if season >= LEAN_FROM and w["week"] != 0 else None
        if snap:
            lean_weeks.append(w["week"])
            items = _lean_items({t: r for t, r in _cons_rank(B).items() if r <= 25}, snap)
            cons_lean += items
            if items:
                poll_lean[str(w["week"])] = _r(_wmean(items), 2)
        dists, dists_w, leans = [], [], []
        for v in pop:
            if v not in B:
                continue
            a = acc[v]
            cons = _loo(B, w["agg"], v)
            vr, cr = _brank(B[v]), _brank(cons)
            d, dw = _cons_distance(B[v], cons), _ballot_distance(B[v], cons)
            dists.append(d)
            dists_w.append(dw)
            lean = None
            if snap:
                items = _lean_items(vr, snap)
                a["lean"] += items
                a["leanBallots"] += 1
                lean = _wmean(items)
                if lean is not None:
                    leans.append(lean)
            a["weekly"].append([w["week"], d, _r(lean, 2), round(dw, 2)])
            a["mid"].append(sum(tier(t) == "Mid-Major" for t in B[v])
                            - sum(tier(t) == "Mid-Major" for t in _top25(cr)))
            flair = w.get("flairs", {}).get(v)
            if flair:
                a["flairs"].append(flair)
                home = conf(flair)
                if flair in vr or flair in _top25(cr):
                    a["homerTeam"].append(_rk(cr, flair) - _rk(vr, flair))
                if home:
                    # Without the flair team in either list, so its own boost doesn't shift the mates
                    vx = _brank([t for t in B[v] if t != flair][:24])
                    cx = _brank([t for t in cons if t != flair][:24])
                    a["homerConf"] += [min(cx.get(t, 25), 25) - min(vx.get(t, 25), 25)
                                       for t in sorted(set(vx) | set(cx)) if conf(t) == home]
            if nxt:
                cn = _brank(_loo(nxt["ballots"], nxt["agg"], v))
                for t in sorted(set(vr) | _top25(cr)):
                    a["lead"][0].append(_rk(vr, t) - _rk(cr, t))
                    a["lead"][1].append(_rk(cn, t) - _rk(cr, t))
            if prv and v in prv["ballots"]:
                pr = _brank(prv["ballots"][v])
                a["vol"].append(sum(abs(_rk(vr, t) - _rk(pr, t)) for t in sorted(set(pr) | set(vr))) / 25)
                if w["week"] != 0 and prv["deadline"] and w["deadline"] and losses:
                    for t in pr:
                        lost = any(prv["deadline"] < g <= w["deadline"] for g in losses.get(t, ()))
                        a["loss"].append((lost, _rk(vr, t) - _rk(pr, t)))
        if dists:
            field_dist[str(w["week"])] = st.median(dists)
            field_dist_w[str(w["week"])] = round(st.median(dists_w), 2)
        if leans:
            field_lean[str(w["week"])] = round(st.median(leans), 2)

    voters = []
    for v in pop:
        a = acc[v]
        lost = [d for l, d in a["loss"] if l]
        kept = [d for l, d in a["loss"] if not l]
        # Most common flair over the season, the latest on a tie
        flair = max(reversed(a["flairs"]), key=a["flairs"].count) if a["flairs"] else None
        h_team = st.mean(a["homerTeam"]) if len(a["homerTeam"]) >= HOMER_MIN_TEAM else None
        h_conf = st.mean(a["homerConf"]) if len(a["homerConf"]) >= HOMER_MIN_CONF else None
        voters.append({
            "name": v,
            "ballots": counts[v],
            "leanBallots": a["leanBallots"],
            "nLoss": len(lost),
            "dist": _r(st.mean(r[1] for r in a["weekly"])) if a["weekly"] else None,
            "distW": _r(st.mean(r[3] for r in a["weekly"])) if a["weekly"] else None,
            "lead": _r(_corr(*a["lead"])),
            "loss": _r(st.mean(lost) - st.mean(kept)) if len(lost) >= MIN_LOSSES and kept else None,
            "vol": _r(st.mean(a["vol"])) if a["vol"] else None,
            "mid": _r(st.mean(a["mid"])) if a["mid"] else None,
            "lean": _r(_wmean(a["lean"])),
            "homer": _r(sum(x for x in (h_team, h_conf) if x is not None)) if h_team is not None or h_conf is not None else None,
            "homerTeam": _r(h_team),
            "homerConf": _r(h_conf),
            "flair": flair,
            "flairConf": conf(flair) if flair else None,
            "weekly": a["weekly"],
        })
    return {
        "season": season,
        "minBallots": min_ballots,
        "weeks": [w["week"] for w in weeks],
        "leanWeeks": lean_weeks,
        "consLean": _r(_wmean(cons_lean)),
        "fieldDist": field_dist,
        "fieldDistW": field_dist_w,
        "fieldLean": field_lean,
        "pollLean": poll_lean,
        "hasGames": bool(losses),
        "voters": voters,
    }


def build(base_dir, data_by_year, excluded=()):
    """Write profiles-YEAR.json for every season >= FIRST_SEASON in data_by_year ({year: html})."""
    for year, html in sorted(data_by_year.items()):
        season = int(year)
        if season < FIRST_SEASON or str(year) in excluded:
            continue
        weeks = parse_season(html, season)
        if not weeks:
            continue
        losses = _losses_by_team(_load_json(base_dir, f"games-{season}.json"))
        payload = compute(season, weeks, losses, _load_snaps(base_dir, season))
        path = os.path.join(base_dir, f"profiles-{season}.json")
        if payload != _load_json(base_dir, f"profiles-{season}.json"):
            with open(path, "w") as f:
                json.dump(payload, f, separators=(",", ":"))
                f.write("\n")
        print(f"  ✓ profiles {season}: {len(payload['voters'])} voters ({payload['minBallots']}+ ballots), "
              f"{len(weeks)} weeks, lean weeks {payload['leanWeeks'] or 'none'}"
              + ("" if losses else ", no games file (loss penalty off)"))
