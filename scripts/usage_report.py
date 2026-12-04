#!/usr/bin/env python3
"""Accurate cost and time accounting for Claude Code sessions.

Reads the on-disk transcript rather than the in-app counters, which only
cover the current process run. Bundled with context-cell from the author's
session-usage skill.
"""
import json, os, re, sys, argparse, collections, datetime as dt
from pathlib import Path

# $/MTok. Cache read = 0.1x input; cache write = 1.25x (5m TTL) or 2x (1h TTL).
# Fable/Mythos 5.1 and 5.2 reads are 0.025x; Opus 5.5 and Sonnet 5.5 reads are
# 0.05x. Update when Anthropic changes pricing (checked 2026-12-04 against the
# claude-api skill's models.md). Haiku 5.5 is priced by prompt size and is not
# listed, so it falls to DEFAULT_RATE and is reported as an unknown model.
# Longer ids come first: a dated id matches by prefix, in this order.
RATES = {
    "claude-fable-5-2": ( 8.0, 40.0, 0.025),
    "claude-mythos-5-2":( 8.0, 40.0, 0.025),
    "claude-opus-5-5":  ( 4.0, 20.0, 0.05),
    "claude-sonnet-5-5":( 2.0, 10.0, 0.05),
    "claude-fable-5-1": (10.0, 50.0, 0.025),
    "claude-mythos-5-1":(10.0, 50.0, 0.025),
    "claude-fable-5":   (10.0, 50.0, 0.1),
    "claude-opus-5":    ( 5.0, 25.0, 0.1),
    "claude-opus-4-8":  ( 5.0, 25.0, 0.1),
    "claude-opus-4-7":  ( 5.0, 25.0, 0.1),
    "claude-opus-4-6":  ( 5.0, 25.0, 0.1),
    "claude-sonnet-5":  ( 2.0, 10.0, 0.1),
    "claude-sonnet-4-6":( 3.0, 15.0, 0.1),
    # A request whose prompt is over 100K tokens is billed at five times this
    # ($0.50 / $2.50); the two are not told apart here.
    "claude-haiku-5-5": ( 0.10, 0.50, 0.1),
    "claude-haiku-4-5": ( 1.0,  5.0, 0.1),
}
DEFAULT_RATE = (5.0, 25.0, 0.1)   # assume Opus-tier for unknown ids

def rate_for(model):
    if not model: return DEFAULT_RATE, True
    if model in RATES: return RATES[model], False
    for k, v in RATES.items():
        # Tolerate a date or a [1m]-style suffix only. A newer version whose id
        # extends an older one (claude-opus-5-5 after claude-opus-5) is a
        # different price, so it must be flagged as unknown, not matched.
        if model.startswith(k) and re.fullmatch(r"(-\d{8})?(\[[^\]]*\])?", model[len(k):]):
            return v, False
    return DEFAULT_RATE, True

def project_dir(cwd=None):
    cwd = os.path.abspath(cwd or os.getcwd())
    slug = "".join(c if c.isalnum() else "-" for c in cwd)
    return Path.home() / ".claude" / "projects" / slug

def transcripts(d):
    """Top-level session transcripts plus their nested subagent transcripts.

    Subagent (Task/Agent tool) turns are real API spend but live in
    <session-uuid>/subagents/agent-*.jsonl, not beside the parent transcript.
    Deliberately not a blanket rglob: the projects tree holds other .jsonl files.
    """
    return sorted(d.glob("*.jsonl")) + sorted(d.glob("*/subagents/*.jsonl"))

def load(path):
    """Yield one record per real API response, deduped by message id."""
    seen, stamps, meta = {}, [], {"lines": 0, "dupes": 0, "roles": collections.Counter()}
    for line in open(path, encoding="utf-8", errors="replace"):
        line = line.strip()
        if not line: continue
        try: o = json.loads(line)
        except Exception: continue
        meta["lines"] += 1
        if o.get("timestamp"):
            try: stamps.append(dt.datetime.fromisoformat(o["timestamp"].replace("Z", "+00:00")))
            except Exception: pass
        m = o.get("message")
        if not isinstance(m, dict): continue
        meta["roles"][m.get("role", "?")] += 1
        u = m.get("usage")
        if not isinstance(u, dict): continue
        mid = m.get("id") or o.get("requestId")
        if mid in seen:
            meta["dupes"] += 1; continue
        ts = None
        if o.get("timestamp"):
            try: ts = dt.datetime.fromisoformat(o["timestamp"].replace("Z", "+00:00"))
            except Exception: pass
        seen[mid] = (m.get("model"), u, m.get("diagnostics") or {}, o.get("isSidechain", False), ts)
    stamps.sort()
    return list(seen.values()), stamps, meta

def filter_since(recs, stamps, since):
    """Keep only API responses (and timestamps) at or after `since`."""
    if not since: return recs, stamps
    recs = [r for r in recs if r[4] and r[4] >= since]
    stamps = [t for t in stamps if t >= since]
    return recs, stamps

def parse_since(text):
    """Accept an ISO datetime, or a relative span like 7d / 36h / 90m."""
    if not text: return None
    t = text.strip().lower()
    if t and t[-1] in "dhm" and t[:-1].replace(".", "", 1).isdigit():
        n = float(t[:-1]); mult = {"d": 86400, "h": 3600, "m": 60}[t[-1]]
        return dt.datetime.now(dt.timezone.utc) - dt.timedelta(seconds=n * mult)
    d = dt.datetime.fromisoformat(t)
    return d if d.tzinfo else d.astimezone()

def analyse(recs, stamps, gap_min=30):
    per = collections.defaultdict(lambda: collections.Counter())
    misses, side = collections.Counter(), collections.Counter()
    unknown = set()
    for model, u, diag, is_side, _ts in recs:
        a = per[model or "unknown"]
        a["responses"]  += 1
        a["input"]      += u.get("input_tokens", 0)
        a["output"]     += u.get("output_tokens", 0)
        a["read"]       += u.get("cache_read_input_tokens", 0)
        cc = u.get("cache_creation") or {}
        w5 = cc.get("ephemeral_5m_input_tokens")
        w1 = cc.get("ephemeral_1h_input_tokens")
        if w5 is None and w1 is None:          # older transcripts: no split recorded
            a["w_unsplit"] += u.get("cache_creation_input_tokens", 0)
        else:
            a["w5m"] += w5 or 0; a["w1h"] += w1 or 0
        d = (u.get("output_tokens_details") or {})
        a["thinking"]   += d.get("thinking_tokens", 0) or 0
        cm = diag.get("cache_miss_reason")
        if isinstance(cm, dict): misses[cm.get("type")] += 1
        if is_side: side["sidechain"] += 1

    cost = {}
    for model, a in per.items():
        (pin, pout, rmul), unk = rate_for(model)
        billed_here = a["input"] + a["output"] + a["read"] + a["w5m"] + a["w1h"] + a["w_unsplit"]
        if unk and billed_here: unknown.add(model)
        c = {
            "input":  a["input"]  / 1e6 * pin,
            "output": a["output"] / 1e6 * pout,
            "read":   a["read"]   / 1e6 * pin * rmul,
            "w5m":    a["w5m"]    / 1e6 * pin * 1.25,
            "w1h":    a["w1h"]    / 1e6 * pin * 2.0,
            # unsplit writes: price at 1h (upper bound), flagged in output
            "w_unsplit": a["w_unsplit"] / 1e6 * pin * 2.0,
        }
        c["total"] = sum(c.values())
        cost[model] = c

    blocks, engaged = [], 0.0
    if stamps:
        start = prev = stamps[0]
        for t in stamps[1:]:
            if (t - prev).total_seconds() > gap_min * 60:
                blocks.append((start, prev)); start = t
            prev = t
        blocks.append((start, prev))
        engaged = sum((b - a).total_seconds() for a, b in blocks)
    return per, cost, misses, side, unknown, blocks, engaged

def fmt(n): return f"{n:,}"
def usd(n): return f"${n:,.2f}"

def report(path, gap_min, as_json, since=None):
    recs, stamps, meta = load(path)
    recs, stamps = filter_since(recs, stamps, since)
    if not recs and since: return 0.0
    per, cost, misses, side, unknown, blocks, engaged = analyse(recs, stamps, gap_min)
    tot = {k: sum(c[k] for c in cost.values()) for k in
           ("input", "output", "read", "w5m", "w1h", "w_unsplit", "total")}
    agg = collections.Counter()
    for a in per.values(): agg.update(a)
    billed = agg["read"] + agg["w5m"] + agg["w1h"] + agg["w_unsplit"] + agg["input"] + agg["output"]
    cin = agg["read"] + agg["w5m"] + agg["w1h"] + agg["w_unsplit"] + agg["input"]
    hit = agg["read"] / cin * 100 if cin else 0.0

    if as_json:
        print(json.dumps({
            "file": str(path), "responses": sum(a["responses"] for a in per.values()),
            "lines": meta["lines"], "duplicate_lines_skipped": meta["dupes"],
            "first": stamps[0].isoformat() if stamps else None,
            "last": stamps[-1].isoformat() if stamps else None,
            "engaged_hours": round(engaged / 3600, 2), "blocks": len(blocks),
            "active_days": len({t.astimezone().date().isoformat() for t in stamps}),
            "tokens": dict(agg), "billed_tokens": billed, "cache_hit_pct": round(hit, 1),
            "cost_usd": {m: round(c["total"], 4) for m, c in cost.items()},
            "total_usd": round(tot["total"], 2),
            "cache_miss_reasons": dict(misses),
            "unpriced_models": sorted(unknown),
        }, indent=2)); return

    print(f"\n\033[1m{path.name}\033[0m")
    if stamps:
        f, l = stamps[0].astimezone(), stamps[-1].astimezone()
        span = l - f
        print(f"  started        {f:%Y-%m-%d %H:%M %Z}")
        print(f"  last activity  {l:%Y-%m-%d %H:%M %Z}")
        print(f"  wall span      {span.days}d {span.seconds//3600}h"
              f"   |  active on {len({t.astimezone().date() for t in stamps})} days"
              f"  |  {len(blocks)} working blocks  |  \033[1m{engaged/3600:.1f}h engaged\033[0m")
    print(f"  transcript     {fmt(meta['lines'])} lines -> "
          f"{fmt(sum(a['responses'] for a in per.values()))} API responses "
          f"({fmt(meta['dupes'])} duplicate lines skipped)")
    if side: print(f"  subagent responses: {fmt(side['sidechain'])}")

    print(f"\n  {'model':22s} {'resp':>5s} {'output':>10s} {'cache rd':>12s} {'cache wr':>11s} {'cost':>9s}")
    for model, a in sorted(per.items(), key=lambda kv: -cost[kv[0]]["total"]):
        print(f"  {model[:22]:22s} {a['responses']:>5d} {fmt(a['output']):>10s} "
              f"{fmt(a['read']):>12s} {fmt(a['w5m']+a['w1h']+a['w_unsplit']):>11s} "
              f"{usd(cost[model]['total']):>9s}")

    print(f"\n  cost breakdown")
    for k, label in (("read","cache reads"),("w1h","cache writes (1h)"),("w5m","cache writes (5m)"),
                     ("w_unsplit","cache writes (TTL unknown)"),("input","uncached input"),("output","output")):
        if tot[k] or k in ("read","output"):
            print(f"    {label:28s} {usd(tot[k]):>10s}")
    print(f"    {'-'*28} {'-'*10}")
    print(f"    \033[1m{'TOTAL':28s} {usd(tot['total']):>10s}\033[0m")

    print(f"\n  {fmt(billed)} billed tokens   cache hit {hit:.1f}%"
          + (f"   thinking {fmt(agg['thinking'])} tok" if agg["thinking"] else ""))
    if misses:
        print(f"  cache misses: " + ", ".join(f"{v}x {k}" for k, v in misses.most_common()))
    if tot["w_unsplit"]:
        print("  ! some cache writes had no TTL split recorded; priced at the 1h rate (upper bound)")
    if unknown:
        print(f"  ! unpriced model(s) {', '.join(sorted(unknown))} charged at Opus-tier rates")
    print("  prices are Anthropic API list rates in USD; a subscription does not bill these.\n")
    return tot["total"]

def main():
    ap = argparse.ArgumentParser(description="Accurate Claude Code session cost accounting.")
    ap.add_argument("target", nargs="?", help="transcript .jsonl, session uuid, or 'all'")
    ap.add_argument("--project", help="project dir to resolve against (default: cwd)")
    ap.add_argument("--gap", type=int, default=30, help="minutes of silence that ends a working block")
    ap.add_argument("--since", help="only count activity since then: ISO datetime, or 7d / 36h / 90m")
    ap.add_argument("--all-projects", action="store_true",
                    help="every project under ~/.claude/projects, ranked by cost")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()

    since = parse_since(a.since)

    if a.all_projects:
        rows, grand = [], 0.0
        for d in sorted((Path.home()/".claude"/"projects").iterdir()):
            if not d.is_dir(): continue
            tot=0.0; eng=0.0; reads=0; cin=0; resp=0; nm=0; last=None; nf=0; sub=0
            for f in transcripts(d):
                recs, stamps, _ = load(f)
                recs, stamps = filter_since(recs, stamps, since)
                if not recs: continue
                nf += 1
                is_sub = f.parent.name == "subagents"
                per, cost, miss, _s, _u, _b, engaged = analyse(recs, stamps, a.gap)
                if is_sub: sub += sum(c["total"] for c in cost.values())
                tot += sum(c["total"] for c in cost.values()); eng += engaged
                nm += sum(miss.values())
                for x in per.values():
                    resp += x["responses"]; reads += x["read"]
                    cin  += x["read"]+x["w5m"]+x["w1h"]+x["w_unsplit"]+x["input"]
                if stamps: last = max(last, stamps[-1]) if last else stamps[-1]
            if tot < 0.01: continue
            rows.append((tot, d.name, nf, resp, eng/3600,
                         reads/cin*100 if cin else 0.0, nm,
                         last.astimezone().strftime("%d %b") if last else "-", sub))
            grand += tot
        rows.sort(reverse=True)
        if a.json:
            print(json.dumps({"since": since.isoformat() if since else None,
                              "total_usd": round(grand,2),
                              "projects":[{"project":n,"transcripts":nf,"responses":r,
                                           "engaged_hours":round(e,2),"cache_hit_pct":round(h,1),
                                           "cache_misses":m,"last":l,"usd":round(t,2),
                                           "subagent_usd":round(sb,2)}
                                          for t,n,nf,r,e,h,m,l,sb in rows]}, indent=2))
            return
        label = f"  (since {since.astimezone():%Y-%m-%d %H:%M %Z})" if since else ""
        print(f"\n\033[1mAll projects{label}\033[0m")
        print(f"  {'project':42s} {'file':>4s} {'resp':>6s} {'engaged':>8s} {'cache':>6s} {'miss':>5s} {'subagent':>9s} {'cost':>10s}")
        for t,n,nf,r,e,h,m,l,sb in rows:
            short=re.sub(r"^-Users-[^-]+-(Documents-Project-|Documents-)?","",n)[:42]
            print(f"  {short:42s} {nf:>4d} {r:>6d} {e:>7.1f}h {h:>5.1f}% {m:>5d} "
                  f"{(usd(sb) if sb else '-'):>9s} {usd(t):>10s}")
        print(f"  {'-'*42} {'-'*4} {'-'*6} {'-'*8} {'-'*6} {'-'*5} {'-'*9} {'-'*10}")
        print(f"  \033[1m{'TOTAL':42s} {sum(x[2] for x in rows):>4d} {sum(x[3] for x in rows):>6d} "
              f"{sum(x[4] for x in rows):>7.1f}h {'':>6s} {sum(x[6] for x in rows):>5d} "
              f"{usd(sum(x[8] for x in rows)):>9s} {usd(grand):>10s}\033[0m\n")
        return

    pdir = Path(a.project) if a.project and Path(a.project).is_dir() and "projects" in str(a.project) \
           else project_dir(a.project)
    if not pdir.is_dir():
        sys.exit(f"no transcripts for this project at {pdir}")
    files = sorted(transcripts(pdir), key=lambda p: p.stat().st_mtime, reverse=True)
    if not files: sys.exit(f"no .jsonl transcripts in {pdir}")

    if a.target and a.target != "all":
        t = Path(a.target)
        picked = [t] if t.is_file() else [f for f in files if a.target in f.name]
        if not picked: sys.exit(f"no transcript matching {a.target!r} in {pdir}")
    elif a.target == "all":
        picked = files
    else:
        picked = files[:1]

    grand = 0.0
    for f in picked:
        r = report(f, a.gap, a.json, since)
        if r: grand += r
    if len(picked) > 1 and not a.json:
        print(f"\033[1m  {len(picked)} sessions, {usd(grand)} total\033[0m\n")

if __name__ == "__main__":
    main()
