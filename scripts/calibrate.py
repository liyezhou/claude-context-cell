#!/usr/bin/env python3
"""How many list-price dollars move a plan's weekly meter by one point.

Usage: calibrate.py [--days 14] [--write | --audit]

No plan publishes its weekly limit in dollars, so this measures it. Two series
are laid side by side, hour by hour:

- what every Claude Code session on this Mac spent, at list price, read from
  the transcripts under ~/.claude/projects (one record per API response,
  deduplicated across files by message id, priced by the session-usage skill);
- how far each account's weekly meter moved, read from the usage poller's log
  (~/.local/share/claude-usage/<account>.jsonl).

A least-squares fit of dollars against the two accounts' movements gives each
account's dollars per point. Usage that never reaches this Mac's transcripts
(claude.ai chat, the phone, another machine) moves a meter with no dollars
here, which pulls the figure down; hours with such movement show up as the
fit's scatter, reported as R squared.

Prints a report. With --write, stores the result in plans.json beside the
mod's manifest, where stats.py reads it; earlier results stay in its history.
With --audit, fits nothing: it lays each day's spend beside what the stored
rates make of that day's meter movement, so the rates can be judged on days
they were not fitted to.
"""
import argparse
import datetime as dt
import glob
import json
import multiprocessing
import os
import sys
import time

SKILL = os.path.expanduser("~/.claude/skills/session-usage")
PROJECTS = os.path.expanduser("~/.claude/projects")
POLLS = os.path.expanduser("~/.local/share/claude-usage")
OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "plans.json")
TURNS = os.path.expanduser("~/.local/share/context-cell/turns.jsonl")
BIN = 3600


def stamp_of(text):
    return dt.datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp()


def price(report, model, usage):
    """List price of one response, as usage_report.analyse prices a model's sum."""
    (rate_in, rate_out, read_mult), _unknown = report.rate_for(model)
    made = usage.get("cache_creation") or {}
    w5, w1 = made.get("ephemeral_5m_input_tokens"), made.get("ephemeral_1h_input_tokens")
    if w5 is None and w1 is None:
        writes = usage.get("cache_creation_input_tokens", 0) * rate_in * 1.25
    else:
        writes = (w5 or 0) * rate_in * 1.25 + (w1 or 0) * rate_in * 2.0
    return (usage.get("input_tokens", 0) * rate_in
            + usage.get("output_tokens", 0) * rate_out
            + usage.get("cache_read_input_tokens", 0) * rate_in * read_mult
            + writes) / 1e6


def responses(job):
    """(message id, time, dollars) for each response in one transcript since `since`."""
    path, since = job
    sys.path.insert(0, SKILL)
    import usage_report as report
    found = {}
    try:
        lines = open(path, encoding="utf-8", errors="replace")
    except OSError:
        return []
    with lines:
        for line in lines:
            if '"usage"' not in line:
                continue
            try:
                row = json.loads(line)
                message = row.get("message")
                usage = message.get("usage")
                at = stamp_of(row["timestamp"])
            except Exception:
                continue
            if not isinstance(usage, dict) or at < since:
                continue
            mid = message.get("id") or row.get("requestId")
            if mid is None or mid in found or message.get("model") == "<synthetic>":
                continue
            found[mid] = (at, price(report, message.get("model"), usage))
    return [(mid, at, usd) for mid, (at, usd) in found.items()]


def spend(since):
    """Dollars per hour bin, over every transcript touched since `since`."""
    paths = [path for path in glob.glob(os.path.join(PROJECTS, "**", "*.jsonl"), recursive=True)
             if os.path.getmtime(path) >= since]
    bins, seen = {}, set()
    with multiprocessing.Pool() as pool:
        for rows in pool.imap_unordered(responses, [(path, since) for path in paths], chunksize=16):
            for mid, at, usd in rows:
                if mid in seen:
                    continue
                seen.add(mid)
                key = int(at // BIN)
                bins[key] = bins.get(key, 0.0) + usd
    return bins, len(paths), len(seen)


def moves(account, since):
    """Points the account's weekly meter rose per hour bin.

    A reading lower than the one before is a reset, not a movement. The exact
    figure is used where two readings in a row carry it, the whole one
    otherwise, so that rounding never passes for movement.
    """
    bins, before = {}, None
    path = os.path.join(POLLS, account + ".jsonl")
    with open(path, encoding="utf-8", errors="replace") as lines:
        for line in lines:
            # The time leads each line: skip old ones without parsing them.
            try:
                at = int(line[7:line.index(",")])
            except ValueError:
                continue
            if at < since:
                continue
            try:
                row = json.loads(line)
                week = (row.get("raw") or {}).get("seven_day") or row["seven_day"]
                whole, exact = week.get("utilization"), week.get("utilization_precise")
            except Exception:
                continue
            if whole is None:
                continue
            if before is not None:
                rise = (exact - before[1] if exact is not None and before[1] is not None
                        else whole - before[0])
                if rise > 0:
                    key = int(at // BIN)
                    bins[key] = bins.get(key, 0.0) + rise
            before = (whole, exact)
    return bins


def fit(dollars, series):
    """Least squares of dollars on each account's points, through the origin."""
    names = sorted(series)
    keys = sorted(set(dollars) | set().union(*[set(series[name]) for name in names]))
    rows = [([series[name].get(key, 0.0) for name in names], dollars.get(key, 0.0)) for key in keys]
    size = len(names)
    # Normal equations, solved by elimination: there are two accounts, or one.
    a = [[sum(x[i] * x[j] for x, _y in rows) for j in range(size)] for i in range(size)]
    b = [sum(x[i] * y for x, y in rows) for i in range(size)]
    for i in range(size):
        if abs(a[i][i]) < 1e-12:
            return None
        for j in range(i + 1, size):
            factor = a[j][i] / a[i][i]
            a[j] = [aj - factor * ai for aj, ai in zip(a[j], a[i])]
            b[j] -= factor * b[i]
    slope = [0.0] * size
    for i in reversed(range(size)):
        slope[i] = (b[i] - sum(a[i][j] * slope[j] for j in range(i + 1, size))) / a[i][i]
    mean = sum(y for _x, y in rows) / len(rows)
    residual = sum((y - sum(s * xi for s, xi in zip(slope, x))) ** 2 for x, y in rows)
    total = sum((y - mean) ** 2 for _x, y in rows)
    return dict(zip(names, slope)), (1 - residual / total if total else 0.0), len(rows)


def audit(days):
    """Day by day: what was spent, against what the stored rates say the
    meters' movement was worth. Days after the rates were measured are the
    test; earlier ones were part of the fit."""
    try:
        with open(OUT, encoding="utf-8") as stored:
            plans = json.load(stored)
        rates = {name: plan["usdPerPoint"] for name, plan in plans["accounts"].items()}
    except Exception:
        print("no plans.json yet: run with --write first")
        return 1

    since = time.time() - days * 86400
    dollars, _files, _count = spend(since)
    series = {account: moves(account, since) for account in rates}

    def day(key):
        return time.strftime("%a %d %b", time.localtime(key * BIN))

    table = {}
    for key in sorted(set(dollars) | set().union(*[set(bins) for bins in series.values()])):
        row = table.setdefault(day(key), {"usd": 0.0, "new": key * BIN * 1000 > plans["measuredAt"],
                                          **{account: 0.0 for account in rates}})
        row["usd"] += dollars.get(key, 0.0)
        for account in rates:
            row[account] += series[account].get(key, 0.0)

    names = sorted(rates)
    print("rates measured", time.strftime("%d %b %H:%M", time.localtime(plans["measuredAt"] / 1000)),
          "over", f"{plans['days']:g}", "days:",
          ", ".join(f"{name} ${rates[name]:.2f}/point" for name in names))
    print(f"{'day':<12}{'spent':>9}" + "".join(f"{name + ' pts':>14}" for name in names)
          + f"{'predicted':>11}{'error':>8}")
    for label, row in table.items():
        predicted = sum(rates[name] * row[name] for name in names)
        error = f"{(predicted - row['usd']) / row['usd'] * 100:+.0f}%" if row["usd"] >= 1 else "--"
        print(f"{label:<12}{row['usd']:>9,.0f}" + "".join(f"{row[name]:>14.1f}" for name in names)
              + f"{predicted:>11,.0f}{error:>8}" + ("  (after the fit)" if row["new"] else ""))
    lines = 0
    if os.path.isfile(TURNS):
        with open(TURNS, encoding="utf-8", errors="replace") as log:
            lines = sum(1 for _line in log)
    print(f"turn log: {lines} lines in {TURNS}")
    return 0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--days", type=float, default=14)
    parser.add_argument("--write", action="store_true")
    parser.add_argument("--audit", action="store_true")
    args = parser.parse_args()

    if args.audit:
        return audit(args.days)

    began = time.time()
    since = began - args.days * 86400
    accounts = sorted(os.path.basename(path)[:-6] for path in glob.glob(os.path.join(POLLS, "*.jsonl")))
    if not accounts:
        print("no poller log in", POLLS)
        return 1

    dollars, files, count = spend(since)
    series = {account: moves(account, since) for account in accounts}

    print(f"{args.days:g} days, {files} transcripts, {count} responses, "
          f"${sum(dollars.values()):,.0f} at list price, {time.time() - began:.0f}s")
    for account in accounts:
        print(f"  {account}: meter rose {sum(series[account].values()):.1f} points")

    result = fit(dollars, series)
    if result is None:
        print("not enough movement to fit")
        return 1
    slope, r2, hours = result
    print(f"fit over {hours} hours, R squared {r2:.2f}")
    for account in accounts:
        print(f"  {account}: ${slope[account]:.2f} per point, so a week's limit is about "
              f"${slope[account] * 100:,.0f} at list price")

    if args.write:
        measured = {
            "measuredAt": int(began * 1000),
            "days": args.days,
            "r2": round(r2, 3),
            "accounts": {account: {"usdPerPoint": round(slope[account], 3)} for account in accounts},
        }
        # Earlier measurements are kept, oldest first, to show how the rates move.
        try:
            with open(OUT, encoding="utf-8") as stored:
                before = json.load(stored)
            history = before.pop("history", []) + [before]
        except Exception:
            history = []
        with open(OUT, "w", encoding="utf-8") as out:
            json.dump({**measured, "history": history}, out, indent=2)
            out.write("\n")
        print("wrote", OUT)
    return 0


if __name__ == "__main__":
    sys.exit(main())
