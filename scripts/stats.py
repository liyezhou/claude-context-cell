#!/usr/bin/env python3
"""Cost and time figures for one Claude Code session, as JSON on stdout.

Usage: stats.py <transcript.jsonl> [weekly reset time, ISO 8601, or "-" [engine figures, JSON]]

Reads the session's transcript on disk and prints what it cost and how long it
was worked on, for today (since local midnight) and for its whole life; what
the last turn cost; what a token written to the cache costs on its model,
and how much of the cache outlived the last miss; how fast the context grows from one turn to the next; how
often the prompt cache missed today, and why, with the latest miss nothing
explains; when it was last compacted; what its subagents cost, with the
costliest of today by name. A session continued from another (a rewind, a
fork) is read together with the one it came from; the earlier transcripts of
a long-lived desktop session, which the app lists, are summed up once each by
a copy of this script left running in the background (--build), and counted
in the whole life's figures as their sums are ready. With the reset
time given, also how many dollars move that account's weekly meter by a point,
as calibrate.py measured it. With the engine's own figures given too (the mod
does so when a turn ends), one line about the turn is appended to
~/.local/share/context-cell/turns.jsonl, for auditing the estimates later.

The accounting is the session-usage skill's (usage_report.py): one record per
API response, priced at list rates; "active" time is the sum of working
blocks, a block ending after 30 minutes of silence. Prints {"error": ...} and
exits 1 where the skill or the transcript is missing.
"""
import bisect
import datetime as dt
import glob
import json
import os
import pickle
import re
import subprocess
import sys

from calibrate import price

SKILL = os.path.expanduser("~/.claude/skills/session-usage")

# What calibrate.py measured, and the usage poller's log of each account's
# meters. TAIL: bytes read from a log's end, more than its longest line.
# RESET_SEC: how far apart two readings of one reset time may be.
PLANS = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "plans.json")
POLLS = os.path.expanduser("~/.local/share/claude-usage")
TAIL = 32768
LOG = os.environ.get("CONTEXT_CELL_LOG") or os.path.expanduser("~/.local/share/context-cell/turns.jsonl")
RESET_SEC = 600
GAP_MIN = 30
TURNS = 10
# How much of the end of the log is searched for a session's last turn.
LOG_TAIL = 4 * 1024 * 1024

# Where what was read from files that no longer change is kept between runs:
# a session with thousands of finished subagents is otherwise read whole at
# every turn. VERSION changes with the shape of what is kept.
CACHE = os.environ.get("CONTEXT_CELL_CACHE") or os.path.expanduser("~/.cache/context-cell")
VERSION = 1

# The shape of an earlier transcript's stored sums, and the days the daily
# figures go back.
SUMS = 4
DAYS = 28
# Hours the hourly chart covers.
HOURS = 48

# The desktop app's own record of each session, which lists the transcripts
# it has run under; and where the sums of those no longer written to are kept.
APP = os.path.expanduser("~/Library/Application Support")
PRIOR = os.path.join(CACHE, "prior")

# A subagent that answered this lately counts as at work; how many of today's
# subagents are named.
LIVE_SEC = 120
TOP = 3

# How long after a compaction a cache miss is still the compaction's.
COMPACT_SEC = 180

# Misses that need no explaining, and how much of the cache's life may have
# passed for a lost message still to count as lost early.
EXPECTED = ("compaction", "expired")
EARLY = 0.95
MISS_NAMES = {
    "previous_message_not_found": "expired",
    "messages_changed": "history changed",
    "model_changed": "model changed",
    "system_changed": "system prompt changed",
    "tools_changed": "tools changed",
}


def ms(stamp):
    return int(stamp.timestamp() * 1000)


def spend(report, recs):
    """List-price cost of a set of responses, by kind."""
    cost = report.analyse(recs, [], GAP_MIN)[1]
    return {key: sum(c[key] for c in cost.values())
            for key in ("input", "output", "read", "w5m", "w1h", "w_unsplit", "total")}


def window(report, recs, stamps):
    """Cost and time over one set of responses and timestamps."""
    total = spend(report, recs)
    engaged = report.analyse([], stamps, GAP_MIN)[6]
    wall = (stamps[-1] - stamps[0]).total_seconds() if stamps else 0.0
    return {
        "usd": round(total["total"], 4),
        "activeMin": round(engaged / 60, 1),
        "wallMin": round(wall / 60, 1),
        "firstAt": ms(stamps[0]) if stamps else None,
        "readUsd": round(total["read"], 4),
        "writeUsd": round(total["w5m"] + total["w1h"] + total["w_unsplit"], 4),
        "outputUsd": round(total["output"], 4),
    }


def is_prompt(row):
    """Whether a transcript row is a message the person sent."""
    if row.get("type") != "user":
        return False
    if row.get("isMeta") or row.get("isSidechain") or row.get("isCompactSummary"):
        return False
    content = (row.get("message") or {}).get("content")
    if isinstance(content, str):
        return bool(content.strip())
    return any(isinstance(block, dict) and block.get("type") in ("text", "image")
               for block in content or [])


def scan(path):
    """When each prompt was sent, and when the conversation was compacted."""
    prompts, compactions = [], []
    with open(path, encoding="utf-8", errors="replace") as lines:
        for line in lines:
            if '"compact_boundary"' not in line and '"type":"user"' not in line:
                continue
            try:
                row = json.loads(line)
                stamp = dt.datetime.fromisoformat(row["timestamp"].replace("Z", "+00:00"))
            except Exception:
                continue
            if row.get("subtype") == "compact_boundary":
                compactions.append(stamp)
            elif is_prompt(row):
                prompts.append(stamp)
    return prompts, compactions


def lifetime(recs):
    """Seconds the main thread's cache lives after a request.

    An hour where any of its responses wrote a one-hour cache, else five
    minutes.
    """
    for rec in recs:
        made = rec[1].get("cache_creation")
        if isinstance(made, dict) and made.get("ephemeral_1h_input_tokens"):
            return 3600
    return 300


def misses(main, side, compactions, since):
    """Responses since `since` the prompt cache did not serve, counted by cause,
    and the latest one on the main thread that nothing explains.

    The first response after a compaction misses whatever reason the server
    names, so those are counted as compactions. A message the server no longer
    finds is a cache that expired, where the cache's whole life had passed
    since the response before; sooner than that, it was lost early. On a
    subagent's thread the time before is not known, so it counts as expired.
    """
    kinds, odd = {}, None
    ttl = lifetime(main)

    def name_of(reason, stamp, before):
        kind = reason.get("type") or "unknown"
        if any(0 <= (stamp - at).total_seconds() <= COMPACT_SEC for at in compactions):
            return "compaction"
        if (kind == "previous_message_not_found" and before is not None
                and (stamp - before).total_seconds() < ttl * EARLY):
            return "lost early"
        return MISS_NAMES.get(kind, kind.replace("_", " "))

    before = None
    for rec in sorted((rec for rec in main if rec[4]), key=lambda rec: rec[4]):
        stamp, reason = rec[4], rec[2].get("cache_miss_reason")
        if isinstance(reason, dict) and stamp >= since:
            name = name_of(reason, stamp, before)
            kinds[name] = kinds.get(name, 0) + 1
            if name not in EXPECTED:
                odd = {"at": ms(stamp), "kind": name}
        before = stamp

    for rec in side:
        stamp, reason = rec[4], rec[2].get("cache_miss_reason")
        if isinstance(reason, dict) and stamp and stamp >= since:
            name = name_of(reason, stamp, None)
            kinds[name] = kinds.get(name, 0) + 1

    return kinds, odd


def context(usage):
    """The context a response was sent with, in tokens."""
    return (usage.get("input_tokens", 0) + usage.get("cache_read_input_tokens", 0)
            + usage.get("cache_creation_input_tokens", 0))


def growth(main, prompts, compact):
    """Mean tokens the context gains from one turn to the next, or None.

    Taken over the latest turns since the last compaction; over the latest
    turns of all where too few have passed since.
    """
    main = sorted((rec for rec in main if rec[4]), key=lambda rec: rec[4])
    finals, at = [], 0
    for index, start in enumerate(prompts):
        end = prompts[index + 1] if index + 1 < len(prompts) else None
        last = None
        while at < len(main) and (end is None or main[at][4] < end):
            if main[at][4] >= start:
                last = main[at]
            at += 1
        if last is not None:
            finals.append((start, context(last[1])))
    steps = [(before[0], after[1] - before[1]) for before, after in zip(finals, finals[1:])]
    gains = [gain for _start, gain in steps if gain > 0]
    since = [gain for start, gain in steps if gain > 0 and (compact is None or start > compact)]
    latest = (since if len(since) >= 2 else gains)[-TURNS:]
    return round(sum(latest) / len(latest)) if latest else None


def load(path):
    """What one transcript file holds.

    One record per API response, by message id, as the session-usage skill
    reads them; the time of every row; and the sessions its rows came from.
    """
    recs, stamps, origins = {}, [], set()
    try:
        lines = open(path, encoding="utf-8", errors="replace")
    except OSError:
        return recs, stamps, origins
    with lines:
        for line in lines:
            line = line.strip()
            if not line:
                continue
            try:
                row = json.loads(line)
            except Exception:
                continue
            stamp = None
            if row.get("timestamp"):
                try:
                    stamp = dt.datetime.fromisoformat(row["timestamp"].replace("Z", "+00:00"))
                    stamps.append(stamp)
                except Exception:
                    pass
            if isinstance(row.get("requestSessionId"), str):
                origins.add(row["requestSessionId"])
            message = row.get("message")
            usage = message.get("usage") if isinstance(message, dict) else None
            if not isinstance(usage, dict):
                continue
            mid = message.get("id") or row.get("requestId")
            if mid not in recs:
                recs[mid] = (message.get("model"), usage, message.get("diagnostics") or {},
                             row.get("isSidechain", False), stamp)
    return recs, stamps, origins


class Kept:
    """What earlier runs read from this session's files, kept on disk.

    A file is read again where its size or the time it was last written
    differs from what was kept with its reading; a finished subagent's never
    does. Reading and writing the store may fail without harm: the files are
    then read afresh.
    """

    def __init__(self, session):
        self.path = os.path.join(CACHE, session + ".pickle")
        self.files, self.used, self.is_changed = {}, set(), False
        try:
            with open(self.path, "rb") as stored:
                kept = pickle.load(stored)
            if kept.get("version") == VERSION:
                self.files = kept["files"]
        except Exception:
            pass

    def load(self, path):
        try:
            at = os.stat(path)
        except OSError:
            return {}, [], set()
        mark = (at.st_size, at.st_mtime_ns)
        self.used.add(path)
        entry = self.files.get(path)
        if entry is None or entry[0] != mark:
            entry = (mark, load(path))
            self.files[path] = entry
            self.is_changed = True
        return entry[1]

    def save(self):
        if not self.is_changed and self.used == set(self.files):
            return
        try:
            os.makedirs(CACHE, exist_ok=True)
            mine = f"{self.path}.{os.getpid()}"
            with open(mine, "wb") as out:
                pickle.dump({"version": VERSION,
                             "files": {path: self.files[path] for path in self.used}},
                            out, pickle.HIGHEST_PROTOCOL)
            os.replace(mine, self.path)
        except Exception:
            pass


def family(path):
    """The session's records, with those of the sessions it was continued from.

    A rewind or a fork starts a new transcript that holds only the latest
    stretch of the conversation; its copied rows name the session they came
    from, whose transcript lies beside it. A response found in two files is
    counted once. Subagents are real spend and real working time, kept beside
    each transcript in <session id>/subagents/, a workflow's in a folder of
    its own under that; their records come back by the file they were read
    from, one file to a subagent.
    """
    main, side, owner, stamps, files = {}, {}, {}, [], []
    kept = Kept(os.path.basename(path)[:-len(".jsonl")])
    queue, done = [path], set()
    while queue:
        at = queue.pop(0)
        if at in done or not os.path.isfile(at):
            continue
        done.add(at)
        files.append(at)
        # The session's own transcript grows at every turn: never kept.
        recs, more, origins = load(at) if at == path else kept.load(at)
        for mid, rec in recs.items():
            main.setdefault(mid, rec)
        stamps += more
        subs = glob.glob(os.path.join(os.path.splitext(at)[0], "subagents", "**", "agent-*.jsonl"),
                         recursive=True)
        for sub in sorted(subs):
            sub_recs, sub_stamps, _origins = kept.load(sub)
            for mid, rec in sub_recs.items():
                if mid not in side:
                    side[mid], owner[mid] = rec, sub
            stamps += sub_stamps
        own = os.path.basename(at)[:-len(".jsonl")]
        queue += [os.path.join(os.path.dirname(at), origin + ".jsonl")
                  for origin in sorted(origins) if origin != own]
    kept.save()
    agents = {}
    for mid, rec in side.items():
        if mid not in main:
            agents.setdefault(owner[mid], []).append(rec)
    return list(main.values()), agents, sorted(stamps), files


def earlier(path):
    """Transcripts the desktop app ran this conversation under before this
    one, oldest first.

    A long-lived session of the app changes its transcript many times over (a
    rewind, a resume), and only the app's record of it lists them all. Nothing
    where no record names this transcript: a session of the terminal, say.
    """
    own = os.path.basename(path)[:-len(".jsonl")]
    found = []
    for record in glob.glob(os.path.join(APP, "Claude*", "claude-code-sessions", "*", "*",
                                         "local_*.json")):
        try:
            with open(record, encoding="utf-8", errors="replace") as kept:
                text = kept.read()
            if own not in text:
                continue
            about = json.loads(text)
            prior = [sid for sid in about.get("priorCliSessionIds") or [] if isinstance(sid, str)]
        except Exception:
            continue
        if about.get("cliSessionId") == own:
            found = prior
            break
        if own in prior:
            found = prior[:prior.index(own)]
    paths = []
    for sid in found:
        at = os.path.join(os.path.dirname(path), sid + ".jsonl")
        if not os.path.isfile(at):
            moved = glob.glob(os.path.join(os.path.dirname(os.path.dirname(path)), "*", sid + ".jsonl"))
            at = moved[0] if moved else None
        if at and at != path:
            paths.append(at)
    return paths


def by_day(report, recs, stamps):
    """Cost and working time by local day, for a transcript's stored sums:
    {day: [dollars, seconds worked, first event, last event, by hour]}, the
    events in epoch milliseconds. By hour: {hour: [dollars, seconds worked,
    first event, {model family: dollars}]} for each hour of the day that has
    any (sums stored before the families were kept have three), the hour counted
    from the epoch, so that a day can be cut at the hour the weekly limit
    reset. A stretch of work is counted under the hour each event ends it in.
    `stamps` in order of time."""
    days, groups = {}, {}

    def hour_of(day, when):
        return day[4].setdefault(str(int(when.timestamp() // 3600)), [0.0, 0.0, None, {}])

    for rec in recs:
        if rec[4] is not None and rec[0] != "<synthetic>":
            key = rec[4].astimezone().date().isoformat()
            usd = price(report, rec[0], rec[1])
            day = days.setdefault(key, [0.0, 0.0, None, None, {}])
            day[0] += usd
            hour = hour_of(day, rec[4])
            hour[0] += usd
            hour[3][short(rec[0])] = hour[3].get(short(rec[0]), 0.0) + usd
    for stamp in stamps:
        groups.setdefault(stamp.astimezone().date().isoformat(), []).append(stamp)
    for key, group in groups.items():
        day = days.setdefault(key, [0.0, 0.0, None, None, {}])
        day[1] = report.analyse([], group, GAP_MIN)[6]
        day[2], day[3] = ms(group[0]), ms(group[-1])
        last = None
        for stamp in group:
            hour = hour_of(day, stamp)
            if hour[2] is None:
                hour[2] = ms(stamp)
            if last is not None and (stamp - last).total_seconds() <= GAP_MIN * 60:
                hour[1] += (stamp - last).total_seconds()
            last = stamp
    return days


def recent(report, recs, stamps, midnight, ready, resets_at):
    """The last DAYS days, today last: what each cost, the cost and time of
    the last seven and of them all, the resets of the weekly limit among
    them, and the cost and time since the latest of those.

    The transcripts read whole are cut at each local midnight; the earlier
    ones bring their days from their stored sums. A day's working time is
    counted within the day, so a block of work across midnight is two.
    """
    starts = [midnight - dt.timedelta(days=back) for back in range(DAYS - 1, -1, -1)]
    table = [[0.0, 0.0, None, None] for _start in starts]
    cuts = [bisect.bisect_left(stamps, start) for start in starts] + [len(stamps)]
    for at, day in enumerate(table):
        group = stamps[cuts[at]:cuts[at + 1]]
        if group:
            day[1] = report.analyse([], group, GAP_MIN)[6]
            day[2], day[3] = ms(group[0]), ms(group[-1])

    # The weekly limit resets every seven days: the resets within the days
    # shown, counted back from the next one, each under the day it fell in.
    cuts_at = {}
    try:
        coming = dt.datetime.fromisoformat(resets_at.replace("Z", "+00:00"))
        now = dt.datetime.now(dt.timezone.utc)
        # A reading from before the latest reset names one that has passed.
        while coming <= now:
            coming += dt.timedelta(days=7)
        for back in range(DAYS // 7 + 2):
            when = coming - dt.timedelta(days=7 * back)
            if starts[0] <= when < now:
                cuts_at[bisect.bisect_right(starts, when) - 1] = when
    except Exception:
        cuts_at = {}
    # What each of those days cost before its reset.
    before = {at: 0.0 for at in cuts_at}
    # The day of the latest reset, and what is left of it after the reset.
    latest = max(cuts_at) if cuts_at else None
    rest = [0.0, 0.0, None, None]
    if latest is not None:
        group = stamps[bisect.bisect_left(stamps, cuts_at[latest]):cuts[latest + 1]]
        if group:
            rest[1] = report.analyse([], group, GAP_MIN)[6]
            rest[2], rest[3] = ms(group[0]), ms(group[-1])

    # Each day's cost by model family, as the hourly chart has it.
    by = {}

    def add(at, family, usd):
        by.setdefault(family, [0.0] * len(table))[at] += usd

    for rec in recs:
        if rec[4] is not None and rec[4] >= starts[0] and rec[0] != "<synthetic>":
            at = bisect.bisect_right(starts, rec[4]) - 1
            usd = price(report, rec[0], rec[1])
            table[at][0] += usd
            add(at, short(rec[0]), usd)
            if at in cuts_at and rec[4] < cuts_at[at]:
                before[at] += usd
            elif at == latest:
                rest[0] += usd
    for at, start in enumerate(starts):
        for sums in ready:
            old = (sums.get("days") or {}).get(start.date().isoformat())
            if old:
                day = table[at]
                if at in cuts_at and len(old) > 4:
                    cut = cuts_at[at].timestamp()
                    early = [cell for hour, cell in old[4].items() if int(hour) * 3600 < cut]
                    late = [cell for hour, cell in old[4].items() if int(hour) * 3600 >= cut]
                    before[at] += sum(cell[0] for cell in early)
                    if at == latest:
                        rest[0] += sum(cell[0] for cell in late)
                        rest[1] += sum(cell[1] for cell in late)
                        firsts = [cell[2] for cell in late if cell[2] is not None]
                        if firsts:
                            rest[2] = min(firsts + ([rest[2]] if rest[2] is not None else []))
                            rest[3] = max([old[3]] + ([rest[3]] if rest[3] is not None else []))
                cells = old[4].values() if len(old) > 4 else []
                families = {}
                for cell in cells:
                    if len(cell) > 3 and isinstance(cell[3], dict):
                        for family, usd in cell[3].items():
                            families[family] = families.get(family, 0.0) + usd
                for family, usd in families.items():
                    add(at, family, usd)
                if old[0] - sum(families.values()) > 1e-9:
                    add(at, "other", old[0] - sum(families.values()))
                day[0] += old[0]
                day[1] += old[1]
                day[2] = min(mark for mark in (day[2], old[2]) if mark is not None) \
                    if (day[2] or old[2]) else None
                day[3] = max(mark for mark in (day[3], old[3]) if mark is not None) \
                    if (day[3] or old[3]) else None

    def over(days):
        firsts = [day[2] for day in days if day[2] is not None]
        lasts = [day[3] for day in days if day[3] is not None]
        return {
            "usd": round(sum(day[0] for day in days), 4),
            "activeMin": round(sum(day[1] for day in days) / 60, 1),
            "wallMin": round((max(lasts) - min(firsts)) / 60000, 1) if firsts else 0.0,
        }

    # Each reset by its day, by whether it fell after noon, and by what the
    # day had cost until then.
    resets = [{"day": at, "isLate": cuts_at[at].astimezone().hour >= 12,
               "before": round(min(before[at], table[at][0]), 2)}
              for at in sorted(cuts_at)]

    # Since the latest reset: the rest of its day and the days after it.
    cycle = None if latest is None else over([rest] + table[latest + 1:])

    models = sorted((family for family in by if family != "other"),
                    key=lambda family: -sum(by[family]))
    models += ["other"] if "other" in by else []
    split = {"models": models,
             "stacks": [[round(by[family][at], 3) for family in models]
                        for at in range(len(table))]}

    return (over(table[-7:]), over(table), [round(day[0], 2) for day in table], resets, cycle,
            split)


def hourly(report, recs, ready, now):
    """The last HOURS hours, the current one last: what each cost, in all and
    by model family, and the bars that open a local day. The transcripts read
    whole give their responses; the earlier ones their stored sums by hour,
    under "other" where those were stored without the families.

    models: the families, costliest first ("other" last); stacks: each hour's
    dollars by family, in that order."""
    top = int(now.timestamp() // 3600)
    first = top - HOURS + 1
    bars = [0.0] * HOURS
    by = {}

    def add(at, family, usd):
        bars[at] += usd
        by.setdefault(family, [0.0] * HOURS)[at] += usd

    for rec in recs:
        if rec[4] is not None and rec[0] != "<synthetic>":
            at = int(rec[4].timestamp() // 3600) - first
            if 0 <= at < HOURS:
                add(at, short(rec[0]), price(report, rec[0], rec[1]))
    for sums in ready:
        for day in (sums.get("days") or {}).values():
            if len(day) > 4:
                for hour, cell in day[4].items():
                    at = int(hour) - first
                    if 0 <= at < HOURS:
                        families = cell[3] if len(cell) > 3 and isinstance(cell[3], dict) else {}
                        for family, usd in families.items():
                            add(at, family, usd)
                        rest = cell[0] - sum(families.values())
                        if rest > 1e-9:
                            add(at, "other", rest)
    models = sorted((family for family in by if family != "other"),
                    key=lambda family: -sum(by[family]))
    models += ["other"] if "other" in by else []
    midnights = [at for at in range(1, HOURS)
                 if dt.datetime.fromtimestamp((first + at) * 3600).astimezone().hour == 0]
    return {
        "bars": [round(usd, 3) for usd in bars],
        "midnights": midnights,
        "first": first,
        "models": models,
        "stacks": [[round(by[family][at], 3) for family in models] for at in range(HOURS)],
    }


def mark_of(path):
    at = os.stat(path)
    return [at.st_size, at.st_mtime_ns]


def summed(path):
    """The stored sums of one earlier transcript, or None where it has none
    yet or has been written to since."""
    name = os.path.join(PRIOR, os.path.basename(path)[:-len(".jsonl")])
    try:
        with open(name + ".json", encoding="utf-8") as kept:
            sums = json.load(kept)
        if sums.get("version") == SUMS and sums.get("mark") == mark_of(path) \
                and os.path.isfile(name + ".ids"):
            return sums
    except Exception:
        pass
    return None


def build(lock, paths):
    """Sum up each earlier transcript that has no sums yet, oldest first.

    A rewind copies responses into the transcript it starts, so a response is
    counted in the earliest transcript that holds it: the ids each one counted
    are kept beside its sums. Runs apart from the reading that started it,
    which a session with gigabytes of history would otherwise wait a minute
    for; each transcript's sums are stored as they are ready.
    """
    sys.path.insert(0, SKILL)
    import usage_report as report
    try:
        os.nice(10)
    except OSError:
        pass
    os.makedirs(PRIOR, exist_ok=True)
    with open(lock, "w", encoding="utf-8") as mine:
        mine.write(str(os.getpid()))
    try:
        seen = set()
        for path in paths:
            name = os.path.join(PRIOR, os.path.basename(path)[:-len(".jsonl")])
            if summed(path) is not None:
                with open(name + ".ids", "rb") as kept:
                    seen |= pickle.load(kept)
                continue
            mark = mark_of(path)
            recs, stamps, _origins = load(path)
            main = {mid: rec for mid, rec in recs.items() if mid not in seen}
            side, count = {}, 0
            subs = glob.glob(os.path.join(path[:-len(".jsonl")], "subagents", "**", "agent-*.jsonl"),
                             recursive=True)
            for sub in sorted(subs):
                sub_recs, sub_stamps, _origins = load(sub)
                fresh = {mid: rec for mid, rec in sub_recs.items()
                         if mid not in seen and mid not in main and mid not in side}
                count += 1 if fresh else 0
                side.update(fresh)
                stamps += sub_stamps
            stamps.sort()
            helpers = list(side.values()) + [rec for rec in main.values() if rec[3]]
            everything = list(main.values()) + list(side.values())
            sums = {
                "version": SUMS,
                "mark": mark,
                "days": by_day(report, everything, stamps),
                "cost": spend(report, everything),
                "engagedSec": report.analyse([], stamps, GAP_MIN)[6],
                "firstAt": ms(stamps[0]) if stamps else None,
                "lastAt": ms(stamps[-1]) if stamps else None,
                "agents": {
                    "usd": sum(price(report, rec[0], rec[1]) for rec in helpers
                               if rec[0] != "<synthetic>"),
                    "count": count,
                },
            }
            ids = set(main) | set(side)
            with open(name + ".ids", "wb") as out:
                pickle.dump(ids, out, pickle.HIGHEST_PROTOCOL)
            with open(name + ".json.part", "w", encoding="utf-8") as out:
                json.dump(sums, out)
            os.replace(name + ".json.part", name + ".json")
            seen |= ids
    finally:
        try:
            os.remove(lock)
        except OSError:
            pass
    return 0


def history(path, files):
    """The sums of the earlier transcripts that are ready, and how many are not.

    Those read whole with this one (it holds rows of theirs) are left out.
    Where any has no sums yet, a copy of this script is started to work them
    out, unless one is at it already.
    """
    paths = [at for at in earlier(path) if at not in files]
    ready = [sums for sums in map(summed, paths) if sums is not None]
    waiting = len(paths) - len(ready)
    if waiting:
        lock = os.path.join(PRIOR, os.path.basename(path)[:-len(".jsonl")] + ".lock")
        try:
            with open(lock, encoding="utf-8") as held:
                os.kill(int(held.read()), 0)
        except Exception:
            try:
                os.makedirs(PRIOR, exist_ok=True)
                subprocess.Popen([sys.executable, os.path.abspath(__file__), "--build", lock] + paths,
                                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                 stderr=subprocess.DEVNULL, start_new_session=True)
            except Exception:
                pass
    return ready, waiting


def whole(span, crew_all, ready, stamps):
    """The whole life's figures with the earlier transcripts' sums added."""
    if not ready:
        return
    cost = {key: sum(sums["cost"][key] for sums in ready) for key in ready[0]["cost"]}
    span["usd"] = round(span["usd"] + cost["total"], 4)
    span["readUsd"] = round(span["readUsd"] + cost["read"], 4)
    span["writeUsd"] = round(span["writeUsd"] + cost["w5m"] + cost["w1h"] + cost["w_unsplit"], 4)
    span["outputUsd"] = round(span["outputUsd"] + cost["output"], 4)
    span["activeMin"] = round(span["activeMin"] + sum(sums["engagedSec"] for sums in ready) / 60, 1)
    firsts = [sums["firstAt"] for sums in ready if sums["firstAt"]] + ([ms(stamps[0])] if stamps else [])
    lasts = [sums["lastAt"] for sums in ready if sums["lastAt"]] + ([ms(stamps[-1])] if stamps else [])
    if firsts:
        span["firstAt"] = min(firsts)
        span["wallMin"] = round((max(lasts) - min(firsts)) / 60000, 1)
    crew_all["usd"] = round(crew_all["usd"] + sum(sums["agents"]["usd"] for sums in ready), 4)
    crew_all["count"] += sum(sums["agents"]["count"] for sums in ready)


def short(model):
    """A model's family, as the Agent tool names it: "opus", "haiku"."""
    found = re.match(r"claude-([a-z]+)", model or "")
    return found.group(1) if found else (model or "?")


def crew(report, agents, inline, midnight, turn, now):
    """What the session's subagents cost: today, in the last turn and in all,
    with how many there were, and the costliest of today by name.

    `agents` holds each subagent's responses by its transcript, `inline` those
    older sessions wrote into the main transcript, which count toward the cost
    and not toward the number. `turn` is when the last turn began and, where a
    later prompt went unanswered, when that was sent. A subagent's name is the
    few words it was started with, kept beside its transcript.
    """
    def within(stamp, start, end=None):
        return stamp is not None and stamp >= start and (end is None or stamp < end)

    spans = {"today": [0.0, 0], "all": [0.0, 0], "lastTurn": [0.0, 0]}
    rows, latest, live = [], None, 0
    for path, recs in list(agents.items()) + [(None, inline)]:
        if not recs:
            continue
        priced = [(rec[4], price(report, rec[0], rec[1])) for rec in recs if rec[0] != "<synthetic>"]
        sums = {
            "all": sum(usd for _stamp, usd in priced),
            "today": sum(usd for stamp, usd in priced if within(stamp, midnight)),
            "lastTurn": sum(usd for stamp, usd in priced if turn and within(stamp, *turn)),
        }
        seen = {
            "all": True,
            "today": any(within(stamp, midnight) for stamp, _usd in priced),
            "lastTurn": any(turn and within(stamp, *turn) for stamp, _usd in priced),
        }
        for key, span in spans.items():
            span[0] += sums[key]
            span[1] += 1 if path is not None and seen[key] else 0
        if path is None:
            continue
        last = max((stamp for stamp, _usd in priced if stamp), default=None)
        if last is not None:
            latest = last if latest is None or last > latest else latest
            live += 1 if (now - last).total_seconds() <= LIVE_SEC else 0
        if sums["today"] > 0:
            rows.append((sums["today"], path, recs))

    top = []
    for usd, path, recs in sorted(rows, key=lambda row: row[0], reverse=True)[:TOP]:
        try:
            with open(path[:-len(".jsonl")] + ".meta.json", encoding="utf-8") as meta:
                about = json.load(meta)
        except Exception:
            about = {}
        models = [rec[0] for rec in recs if rec[0] and rec[0] != "<synthetic>"]
        name = about.get("description") or about.get("agentType") or "agent"
        top.append({
            "name": " ".join(str(name).split()),
            "model": short(max(set(models), key=models.count) if models else about.get("model")),
            "usd": round(usd, 4),
        })

    def out(key):
        return {"usd": round(spans[key][0], 4), "count": spans[key][1]}

    return {
        "today": out("today"),
        "all": out("all"),
        "lastTurn": out("lastTurn") if turn else None,
        "live": live,
        "lastAt": ms(latest) if latest else None,
        "top": top,
    }


def last_line(path):
    """The last whole line of a file, read from its end."""
    with open(path, "rb") as end:
        end.seek(0, os.SEEK_END)
        end.seek(max(0, end.tell() - TAIL))
        lines = [line for line in end.read().decode("utf-8", errors="replace").split("\n") if line]
    return lines[-1] if lines else ""


def week_rate(resets):
    """Dollars that move this session's weekly meter by one point, and whose it is.

    calibrate.py measured the figure for each account the usage poller
    watches. The session's account is the one whose meter resets when the
    session's own does; (None, None) where none matches or nothing is measured.
    """
    try:
        with open(PLANS, encoding="utf-8") as plans:
            accounts = json.load(plans)["accounts"]
        mine = dt.datetime.fromisoformat(resets.replace("Z", "+00:00"))
    except Exception:
        return None, None
    best = None
    for name, plan in accounts.items():
        try:
            week = json.loads(last_line(os.path.join(POLLS, name + ".jsonl")))["seven_day"]
            theirs = dt.datetime.fromisoformat(week["resets_at"].replace("Z", "+00:00"))
            gap = abs((theirs - mine).total_seconds())
        except Exception:
            continue
        rate = plan.get("usdPerPoint")
        if gap <= RESET_SEC and isinstance(rate, (int, float)) and rate > 0:
            if best is None or gap < best[0]:
                best = (gap, rate, name)
    return (best[1], best[2]) if best else (None, None)


def logged_window(ids):
    """The window the latest logged turn of these transcripts was measured
    against, or None.

    An engine just started counts against the model's own window until its
    first response names the compaction window; the log of the turns before
    the restart knows which it was. Only the end of the log is read.
    """
    try:
        with open(LOG, "rb") as kept:
            kept.seek(0, 2)
            kept.seek(max(0, kept.tell() - LOG_TAIL))
            lines = kept.read().decode("utf-8", "replace").splitlines()
        for line in reversed(lines):
            if not any(sid in line for sid in ids):
                continue
            try:
                row = json.loads(line)
            except ValueError:
                continue
            size = row.get("window")
            if row.get("session") in ids and isinstance(size, (int, float)) and size > 0:
                return int(size)
    except Exception:
        pass
    return None


def record(path, seen, report):
    """Append one line about the turn that just ended to the log.

    The log is what an audit of the mod's estimates needs and no other file
    holds: which session read which weekly meter at what figure, when, beside
    what the mod worked out at that moment. A failure to write is not the
    reader's failure, and is passed over.
    """
    try:
        figures = json.loads(seen)
        if not isinstance(figures, dict):
            return
        free, growth = figures.get("free"), report.get("growthPerTurn")
        line = json.dumps({
            "ts": round(dt.datetime.now(dt.timezone.utc).timestamp(), 1),
            "session": os.path.basename(path)[:-len(".jsonl")],
            "project": os.path.basename(os.path.dirname(path)),
            "account": report.get("account"),
            "usdPerPoint": report.get("usdPerPoint"),
            "limits": figures.get("limits"),
            "appUsd": figures.get("usd"),
            "tokens": figures.get("tokens"),
            "window": figures.get("limit"),
            "room": figures.get("room"),
            "free": free,
            "growthPerTurn": growth,
            "turnsLeft": int(free // growth) if free is not None and growth else None,
            "lastCompactAt": report.get("lastCompactAt"),
            # Prompts answered so far: two lines' difference is the turns between
            # them, which is what a forecast of the turns left is judged by.
            "prompts": report.get("prompts"),
            "cacheTtl": figures.get("cacheTtl"),
            "recacheTokens": figures.get("recacheTokens"),
            "engineMissCauses": figures.get("missCauses"),
            "oddMiss": report.get("oddMiss"),
            "todayUsd": report["today"]["usd"],
            "todayActiveMin": report["today"]["activeMin"],
            "allUsd": report["all"]["usd"],
            "allActiveMin": report["all"]["activeMin"],
            "lastTurnUsd": report.get("lastTurnUsd"),
            "agents": {key: (report.get("agents") or {}).get(key)
                       for key in ("today", "all", "lastTurn")},
            "missKinds": report.get("missKinds"),
            "model": report.get("model"),
            "transcripts": report.get("transcripts"),
            "pending": report.get("pending"),
        }, separators=(",", ":")) + "\n"
        os.makedirs(os.path.dirname(LOG), exist_ok=True)
        out = os.open(LOG, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        try:
            os.write(out, line.encode("utf-8"))
        finally:
            os.close(out)
    except Exception:
        pass


def main():
    if len(sys.argv) >= 3 and sys.argv[1] == "--build":
        return build(sys.argv[2], sys.argv[3:])
    if len(sys.argv) not in (2, 3, 4) or not os.path.isfile(sys.argv[1]):
        print(json.dumps({"error": "no transcript"}))
        return 1
    sys.path.insert(0, SKILL)
    try:
        import usage_report as report
    except Exception:
        print(json.dumps({"error": "session-usage skill not found"}))
        return 1

    path = sys.argv[1]
    main_recs, agents, stamps, files = family(path)
    sub_recs = [rec for recs in agents.values() for rec in recs]
    recs = main_recs + sub_recs
    inline = [rec for rec in main_recs if rec[3]]
    side_recs = inline + sub_recs

    midnight = dt.datetime.now().astimezone().replace(hour=0, minute=0, second=0, microsecond=0)
    today_recs, today_stamps = report.filter_since(recs, stamps, midnight)
    prompts, compactions = set(), set()
    for file in files:
        sent, compacted = scan(file)
        prompts.update(sent)
        compactions.update(compacted)
    prompts, compactions = sorted(prompts), sorted(compactions)
    compact = compactions[-1] if compactions else None

    # The last turn: every response since the last prompt, subagents included.
    # A prompt nothing answered (a command typed at the prompt) is passed over.
    turn_recs, turn, end = [], None, None
    for start in reversed(prompts):
        turn_recs = [rec for rec in recs
                     if rec[4] and rec[4] >= start and (end is None or rec[4] < end)]
        if turn_recs:
            turn = (start, end)
            break
        end = start
    turn_usd = spend(report, turn_recs)["total"] if turn_recs else None

    # The main thread's newest response sets the price of the next message; a
    # subagent's, where the main thread has none.
    def priced(some):
        return [rec for rec in some if rec[4] and rec[0] and rec[0] != "<synthetic>"]

    thread = [rec for rec in main_recs if not rec[3]]
    dated = priced(thread) or priced(recs)
    model = max(dated, key=lambda rec: rec[4])[0] if dated else None

    # What the cache still served when the main thread last missed it: the
    # opening every session shares, which other sessions keep warm.
    missed = [rec for rec in thread
              if rec[4] and isinstance(rec[2].get("cache_miss_reason"), dict)]
    warm = (max(missed, key=lambda rec: rec[4])[1].get("cache_read_input_tokens", 0)
            if missed else None)
    (price_in, _price_out, read_mult), _unknown = report.rate_for(model)

    rate, account = week_rate(sys.argv[2]) if len(sys.argv) >= 3 else (None, None)
    kinds, odd = misses([rec for rec in main_recs if not rec[3]], side_recs, compactions, midnight)

    helpers = crew(report, agents, inline, midnight, turn, dt.datetime.now(dt.timezone.utc))
    life = window(report, recs, stamps)
    ready, waiting = history(path, files)
    whole(life, helpers["all"], ready, stamps)
    week, month, daily, resets, cycle, daily_by = recent(report, recs, stamps, midnight, ready,
                                               sys.argv[2] if len(sys.argv) >= 3 else None)

    report_out = {
        "now": ms(dt.datetime.now(dt.timezone.utc)),
        "lastCompactAt": ms(compact) if compact else None,
        "today": window(report, today_recs, today_stamps),
        "cycle": cycle,
        "window": logged_window({os.path.basename(at)[:-len(".jsonl")]
                                 for at in files + earlier(path)}),
        "week": week,
        "month": month,
        "daily": daily,
        "dailyBy": daily_by,
        "hourly": hourly(report, recs, ready, dt.datetime.now(dt.timezone.utc)),
        "resets": resets,
        "all": life,
        # Earlier transcripts whose sums are still being worked out: until
        # they are in, the whole life's figures are short of them.
        "pending": waiting,
        "lastTurnUsd": round(turn_usd, 4) if turn_usd is not None else None,
        "prompts": len(prompts),
        "growthPerTurn": growth([rec for rec in main_recs if not rec[3]], prompts, compact),
        "agents": helpers,
        "missKinds": kinds,
        "oddMiss": odd,
        "usdPerPoint": rate,
        "account": account,
        "transcripts": len(files) + len(ready),
        "model": model,
        "warmPrefix": warm,
        "readPerMTok": price_in * read_mult,
        "write5mPerMTok": price_in * 1.25,
        "write1hPerMTok": price_in * 2.0,
    }
    if len(sys.argv) == 4:
        record(path, sys.argv[3], report_out)
    print(json.dumps(report_out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
