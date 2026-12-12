# context-cell

A mod for Claude Code that puts a small meter beside the message box: how full the context
window is, how many turns are likely left before it compacts, how long the prompt cache stays
warm, and what the session has cost. Click the meter for a card with the detail.

![The card open above the message box, with the meter beside it](docs/screenshot.png)

That card is the session this mod was built in. Most of the build was the last two days: the
**Cycle** row, about $95 at API list prices (the session's all-time figure also covers
unrelated work done in it earlier). If the mod is useful to you, a donation towards that is
very welcome: [sponsor on GitHub](https://github.com/sponsors/liyezhou).

## Where it works

- **The Claude desktop app's Code tab**, which it was written for.
- **`claude` in a terminal.** The meter and card draw the same. Clicking the meter and
  resting the pointer on a bar need a terminal that reports the mouse (iTerm2, Ghostty,
  WezTerm, kitty and most others).
- Not in the VS Code extension, the mobile apps or claude.ai, which don't load mods.

## What it shows

**The meter**, beside the message box:

- the context in use against the window (`143/400`, in thousands of tokens), with a bar;
- about how many turns are left before automatic compaction, at the session's recent pace;
- a countdown to when the prompt cache expires (`⏱ 56m`), amber in the last five minutes and
  `cold` after. While a turn runs it keeps showing what the countdown read when you sent
  the message, so you can see at a glance whether that message went out with the cache warm;
- today's cost and the last turn's cost.

**The card**, opened and closed by a click on the meter:

- context, compactions and cache misses, with why the last miss happened;
- subagents: how many, and what they cost today and in all;
- costs today, since the weekly limit last reset, over 7 and 28 days and in all, with active
  and wall-clock time and dollars per hour;
- a chart of the last 28 days and, where the window is wide enough, the last 48 hours,
  both stacked by model (Fable, Opus, Sonnet, Haiku) with a dollar axis and dashed gridlines.
  Rest the pointer on a bar to see its day or hour and what each model cost.

Costs are estimates at list price, worked out from the session's transcript on your
machine. They are not your bill, and on a subscription plan you are not charged them.

## Install

Paste this into a Claude Code session and it will do the rest:

```text
Install the context-cell mod for me from the GitHub marketplace liyezhou/claude-context-cell.
Run `claude plugin install context-cell --marketplace liyezhou/claude-context-cell` in a shell,
answer yes to adding the marketplace and pick the user scope. Then check that python3 is on my
PATH, and tell me to start a new session to see the meter beside the message box.
```

Or do it yourself. At the prompt of a terminal session:

```text
/plugin install context-cell --marketplace liyezhou/claude-context-cell
```

From a shell:

```bash
claude plugin install context-cell --marketplace liyezhou/claude-context-cell
```

In the desktop app, where `/plugin` does not run: click **+** next to the prompt box, then
**Plugins**, **Add marketplace** with `liyezhou/claude-context-cell`, then **Add plugin**.

You will be asked to add the marketplace (answer `y`) and to pick a scope (the user scope
loads it in every session). New sessions show the meter; one already open shows it after a
restart.

## Requirements

- A Claude Code build with mods (the desktop app's Code tab, or the `claude` CLI, from
  version 2.1.33x).
- `python3` on your PATH. The figures come from small Python scripts that read the session's
  transcript under `~/.claude/projects`; they use only the standard library.
- Built and tested on macOS.

## Options

| Option | Default | What it does |
| --- | --- | --- |
| `colorBlindSafe` | off | Swaps the chart's model colours for a set that stays apart for red-green and blue-yellow colour blindness. |

Change it from the plugin's settings in the config menu, or under `pluginConfigs` in
`~/.claude/settings.json`.

## Commands

- `/account-usage` opens a side pane with each account's weekly meter and every session's share
  of it. It needs the optional usage poller below; without it the pane lists nothing. On the
  desktop app and in the terminal it has a button for each account and for this week or last,
  over charts: the week adding up (the meter, this Mac's share and an even pace), daily and hourly
  bars stacked by session, and a session table. Click a day to see its hours, or a session to
  pick it out.

The charts' colours have a dark and a light set. The mod asks macOS which appearance is on
(`defaults read -g AppleInterfaceStyle`) when the card or pane opens, so it assumes the app follows
the system appearance. Elsewhere it keeps the dark set.

## Optional: plan percentages

With a log of your plan's weekly meter, the mod also shows costs as a share of your weekly limit
(the `%7d` column and the "Plan limits" block). It reads one JSON line per reading from
`~/.local/share/claude-usage/<account>.jsonl`, and `scripts/calibrate.py --write` fits how many
dollars move the meter one point and stores that in `plans.json` beside the manifest. The poller
that writes those logs is not part of this repository; without it these figures are left out and
everything else works.

## What it writes

- `~/.local/share/context-cell/turns.jsonl`: one line per finished turn with the meter's figures,
  kept to check the estimates. Delete it whenever you like.
- `~/.cache/context-cell/`: what it has already read from long transcripts, so it does not read
  them whole every turn. Safe to delete.

## Development

Tests run against the engine itself:

```bash
claude plugin test .
claude plugin validate .
```

`scripts/usage_report.py` is a copy of the pricing and transcript reader from the author's
`session-usage` skill; if you have that skill installed, its copy is used instead.

## License

MIT. See [LICENSE](LICENSE).
