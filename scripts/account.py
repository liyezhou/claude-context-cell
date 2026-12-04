#!/usr/bin/env python3
"""What the sessions on this Mac have taken of each account's weekly limit
since it last reset, beside the meter itself.

Usage: account.py [session id]

One session sees only its own share; this is the whole account. For each
account the usage poller watches (~/.local/share/claude-usage/<account>.jsonl)
it prints, as JSON:

- the weekly meter as last polled, and when it resets;
- every session on this Mac that spent on that account since the reset, at
  list price, and that spend as points of the meter (dollars over the rate
  calibrate.py measured);
- what the meter moved beyond that, and the hours it did so in: use on
  another device, or the rate being off.

A response is counted once, in the transcript that was made first of those
holding it (a fork and a rewind copy rows into a new one). A transcript is
given to an account by the desktop app's record of its session, whose folder
is the account's; one no record names, by the account its own turns were
logged under; else by the folder it ran in, where that is the folder of
sessions of one account or lies inside it (a teammate's workspace, a run from
the command line), which is an assumption and is marked as one; else to none.

Transcripts are read once: what each held, and how far it was read, is kept in
~/.cache/context-cell/account.pickle, and only what was written since is read
again. The first run reads a week of every session and may take a minute.
"""
import datetime as dt
import glob
import json
import multiprocessing
import os
import pickle
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import calibrate  # noqa: E402

PROJECTS = os.path.expanduser("~/.claude/projects")
POLLS = os.path.expanduser("~/.local/share/claude-usage")
PLANS = os.path.join(os.path.dirname(HERE), "plans.json")
APP = os.path.expanduser("~/Library/Application Support")
LOG = os.environ.get("CONTEXT_CELL_LOG") or os.path.expanduser("~/.local/share/context-cell/turns.jsonl")
CACHE = os.environ.get("CONTEXT_CELL_CACHE") or os.path.expanduser("~/.cache/context-cell")
KEPT = os.path.join(CACHE, "account.pickle")
VERSION = 1
WEEK = 7 * 86400
# Rows older than this are of no window that is still open.
KEEP = 8 * 86400
# An hour is named where the meter moved this many points past the spend here,
# and called quiet where the spend here was under QUIET points.
HOUR_GAP = 0.4
QUIET = 0.1
HOURS = 6
# Past this many bytes to read, the reading is shared between processes.
SHARED = 64 * 1024 * 1024


def read_from(job):
    """(path, offset reached, {message id: (time, dollars)}) for what one
    transcript holds past `offset`, whole lines only."""
    path, offset, keep = job
    sys.path.insert(0, calibrate.SKILL)
    import usage_report as report
    found = {}
    try:
        with open(path, "rb") as kept:
            kept.seek(offset)
            data = kept.read()
    except OSError:
        return path, offset, found
    end = data.rfind(b"\n") + 1
    for line in data[:end].split(b"\n"):
        if b'"usage"' not in line:
            continue
        try:
            row = json.loads(line)
            message = row.get("message")
            usage = message.get("usage")
            at = calibrate.stamp_of(row["timestamp"])
        except Exception:
            continue
        if not isinstance(usage, dict) or at < keep:
            continue
        mid = message.get("id") or row.get("requestId")
        if mid is None or mid in found or message.get("model") == "<synthetic>":
            continue
        found[mid] = (at, calibrate.price(report, message.get("model"), usage))
    return path, offset + end, found


def transcripts(keep):
    """{path: {message id: (time, dollars)}} for every transcript written to
    since `keep`, read from where the last run left off."""
    try:
        with open(KEPT, "rb") as kept:
            was = pickle.load(kept)
        files = was["files"] if was.get("version") == VERSION else {}
    except Exception:
        files = {}
    jobs, now = [], {}
    for path in glob.glob(os.path.join(PROJECTS, "**", "*.jsonl"), recursive=True):
        try:
            at = os.stat(path)
        except OSError:
            continue
        if at.st_mtime < keep:
            continue
        old = files.get(path)
        if old is not None and old[0] == at.st_mtime_ns:
            now[path] = old
        elif old is not None and old[1] <= at.st_size:
            now[path] = old
            jobs.append((path, old[1], keep, at.st_mtime_ns))
        else:
            now[path] = (0, 0, {})
            jobs.append((path, 0, keep, at.st_mtime_ns))
    todo = sum(os.path.getsize(path) - offset for path, offset, _keep, _mtime in jobs)
    work = [(path, offset, keep_) for path, offset, keep_, _mtime in jobs]
    if todo > SHARED:
        with multiprocessing.Pool() as pool:
            done = pool.map(read_from, work, chunksize=8)
    else:
        done = [read_from(job) for job in work]
    mtimes = {path: mtime for path, _offset, _keep, mtime in jobs}
    for path, offset, found in done:
        rows = {mid: row for mid, row in now[path][2].items() if row[0] >= keep}
        for mid, row in found.items():
            rows.setdefault(mid, row)
        now[path] = (mtimes[path], offset, rows)
    if jobs or set(now) != set(files):
        try:
            os.makedirs(CACHE, exist_ok=True)
            mine = f"{KEPT}.{os.getpid()}"
            with open(mine, "wb") as out:
                pickle.dump({"version": VERSION, "files": now}, out, pickle.HIGHEST_PROTOCOL)
            os.replace(mine, KEPT)
        except Exception:
            pass
    return {path: entry[2] for path, entry in now.items()}


def session_of(path):
    """The session a transcript belongs to: its own, or for a subagent's the
    one whose folder it lies in."""
    name = os.path.relpath(path, PROJECTS).split(os.sep)[1]
    return name[:-len(".jsonl")] if name.endswith(".jsonl") else name


def records():
    """{session id: (account folder, record path, title)} from the desktop
    app's records, each naming every transcript its session has run under."""
    owner = {}
    for record in glob.glob(os.path.join(APP, "Claude*", "claude-code-sessions", "*", "*",
                                         "local_*.json")):
        try:
            with open(record, encoding="utf-8", errors="replace") as kept:
                about = json.load(kept)
        except Exception:
            continue
        folder = record.split(os.sep)[-3]
        title = about.get("title") if isinstance(about.get("title"), str) else None
        ids = [about.get("cliSessionId")] + list(about.get("priorCliSessionIds") or [])
        for sid in ids:
            if isinstance(sid, str):
                owner[sid] = (folder, record, title or "Untitled session")
    return owner


def logged():
    """{session id: account} as the sessions' own turns were logged."""
    seen = {}
    try:
        with open(LOG, encoding="utf-8", errors="replace") as lines:
            for line in lines:
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                if isinstance(row.get("account"), str) and isinstance(row.get("session"), str):
                    seen[row["session"]] = row["account"]
    except OSError:
        pass
    return seen


def meter(account):
    """The account's weekly meter as last polled, or None."""
    try:
        with open(os.path.join(POLLS, account + ".jsonl"), "rb") as kept:
            kept.seek(0, 2)
            kept.seek(max(0, kept.tell() - 64 * 1024))
            row = json.loads(kept.read().decode("utf-8", "replace").strip().splitlines()[-1])
        raw = row.get("raw") or {}
        week = raw.get("seven_day") or row["seven_day"]
        percent = week.get("utilization_precise")
        percent = week["utilization"] if percent is None else percent
        resets = calibrate.stamp_of(week["resets_at"])
        scoped = [limit for limit in raw.get("limits") or []
                  if limit.get("kind") == "weekly_scoped"
                  and ((limit.get("scope") or {}).get("model") or {}).get("display_name")]
        return {
            "percent": percent,
            "at": row["ts"],
            "resets": resets,
            "start": resets - WEEK,
            "scoped": [{"name": limit["scope"]["model"]["display_name"],
                        "percent": limit.get("percent_precise", limit.get("percent"))}
                       for limit in scoped],
        }
    except Exception:
        return None


def main():
    now = dt.datetime.now(dt.timezone.utc).timestamp()
    current = sys.argv[1] if len(sys.argv) > 1 else None
    try:
        with open(PLANS, encoding="utf-8") as kept:
            rates = json.load(kept).get("accounts") or {}
    except Exception:
        rates = {}
    meters = {}
    for path in sorted(glob.glob(os.path.join(POLLS, "*.jsonl"))):
        name = os.path.basename(path)[:-len(".jsonl")]
        read = meter(name)
        if read is not None:
            meters[name] = read

    owner, turns = records(), logged()
    # An account's folder is named by the account its sessions logged under.
    votes = {}
    for sid, (folder, _record, _title) in owner.items():
        if sid in turns:
            votes.setdefault(folder, {}).setdefault(turns[sid], 0)
            votes[folder][turns[sid]] += 1
    named = {folder: max(count, key=count.get) for folder, count in votes.items()}

    # folders: {project folder: the accounts of the sessions that ran in it}
    folders = {}
    try:
        projects = os.listdir(PROJECTS)
    except OSError:
        projects = []
    for project in projects:
        try:
            names = os.listdir(os.path.join(PROJECTS, project))
        except OSError:
            continue
        for name in names:
            own = owner.get(name[:-len(".jsonl")]) if name.endswith(".jsonl") else None
            if own is not None and own[0] in named:
                folders.setdefault(project, set()).add(named[own[0]])

    def assumed(project):
        inside = [folder for folder in folders
                  if project == folder or project.startswith(folder + "-")]
        among = folders[max(inside, key=len)] if inside else set()
        return next(iter(among)) if len(among) == 1 else None

    files = transcripts(now - KEEP)

    def born(path):
        try:
            at = os.stat(path)
            return getattr(at, "st_birthtime", at.st_mtime)
        except OSError:
            return now

    # desks: {account: {record or session: [title, dollars, is current]}}
    desks, hours, loose, seen = {}, {}, {}, set()
    for path in sorted(files, key=born):
        sid = session_of(path)
        own = owner.get(sid)
        account = named.get(own[0]) if own else turns.get(sid)
        is_assumed = False
        if account is None and own is None:
            account = assumed(os.path.relpath(path, PROJECTS).split(os.sep)[0])
            is_assumed = account is not None
        start = meters[account]["start"] if account in meters else now - WEEK
        for mid, (at, usd) in files[path].items():
            if mid in seen:
                continue
            seen.add(mid)
            if at < start:
                continue
            if account is None:
                key = own[1] if own else sid
                loose[key] = loose.get(key, 0.0) + usd
                continue
            desk = desks.setdefault(account, {}).setdefault(
                own[1] if own else ("" if is_assumed else sid),
                [own[2] if own else os.path.relpath(path, PROJECTS).split(os.sep)[0],
                 0.0, False, is_assumed])
            desk[1] += usd
            desk[2] = desk[2] or sid == current
            bins = hours.setdefault(account, {})
            bins[int(at // 3600)] = bins.get(int(at // 3600), 0.0) + usd

    accounts = []
    for name in sorted(set(meters) | set(desks)):
        read = meters.get(name)
        rate = (rates.get(name) or {}).get("usdPerPoint")
        rate = rate if isinstance(rate, (int, float)) and rate > 0 else None
        mine = sorted(desks.get(name, {}).values(), key=lambda desk: -desk[1])
        usd = sum(desk[1] for desk in mine)
        points = usd / rate if rate else None
        named_hours = []
        if read is not None and rate:
            try:
                moved = calibrate.moves(name, read["start"])
            except Exception:
                moved = {}
            spent = hours.get(name, {})
            for hour in sorted(set(moved) | set(spent)):
                gap = moved.get(hour, 0.0) - spent.get(hour, 0.0) / rate
                if gap >= HOUR_GAP:
                    named_hours.append({"at": hour * 3600 * 1000, "points": round(gap, 1),
                                        "isQuiet": spent.get(hour, 0.0) / rate < QUIET})
            named_hours = sorted(sorted(named_hours, key=lambda hour: -hour["points"])[:HOURS],
                                 key=lambda hour: hour["at"])
        accounts.append({
            "name": name,
            "meter": read["percent"] if read else None,
            "meterAt": round(read["at"] * 1000) if read else None,
            "resetsAt": round(read["resets"] * 1000) if read else None,
            "startedAt": round(read["start"] * 1000) if read else None,
            "scoped": read["scoped"] if read else [],
            "usdPerPoint": rate,
            "usd": round(usd, 2),
            "points": round(points, 1) if points is not None else None,
            "gap": round(read["percent"] - points, 1) if read and points is not None else None,
            "sessions": [{"title": title, "usd": round(spent, 2),
                          "points": round(spent / rate, 1) if rate else None,
                          "isCurrent": is_current, "isAssumed": is_assumed}
                         for title, spent, is_current, is_assumed in mine if spent >= 0.005],
            "hours": named_hours,
        })
    json.dump({
        "now": round(now * 1000),
        "accounts": accounts,
        "loose": {"usd": round(sum(loose.values()), 2),
                  "count": sum(1 for usd in loose.values() if usd >= 0.005)},
    }, sys.stdout)


if __name__ == "__main__":
    main()
