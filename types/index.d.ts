// One plan limit as the last response reported it. resetsAt: when the window
// resets, ISO 8601; absent where unknown or in a value an earlier version stored.
export type Limit = { kind: string; percentUsed: number; resetsAt?: string }

// tokens: input tokens of the last response; absent right after a compaction.
// limit: the window they count against (the auto-compact window when one is set).
// free: tokens left before the conversation is compacted by itself.
// usd: the app's own running estimate of the session's cost; absent where none
//   is known.
// cacheExpiresAt: when the prompt cache expires, in $.clock.now()'s milliseconds;
//   absent when nothing is cached.
// cacheTtl: how long the cache lives after a request.
// recacheTokens: what the next request caches again if the cache is cold.
// missCauses: the engine's likely causes of the latest cache miss.
// limits: the plan's windows; absent in a value an earlier version stored.
export type Fill = {
  tokens?: number
  limit: number
  free?: number
  usd?: number
  cacheExpiresAt?: number
  cacheTtl?: '5m' | '1h'
  recacheTokens?: number
  missCauses?: string[]
  limits?: Limit[]
}

// Cost and time over one stretch of the session, read from its transcript.
// activeMin: minutes worked, a block of work ending after 30 minutes of silence.
// wallMin: minutes from the first event of the stretch to the last.
// readUsd, writeUsd, outputUsd: the cost of cache reads, cache writes and output.
export type Span = {
  usd: number
  activeMin: number
  wallMin: number
  readUsd: number
  writeUsd: number
  outputUsd: number
}

// Cost and time over a run of days, summed day by day.
export type Stretch = { usd: number; activeMin: number; wallMin: number }

// What a set of subagents cost, and how many of them there were.
export type AgentSpend = { usd: number; count: number }

// The session's subagents, each read from its own transcript.
// lastTurn: those that answered since the last prompt; null where no turn has
//   been answered yet.
// live: how many answered within two minutes of the reading. lastAt: when the
//   latest of them did, in epoch milliseconds.
// top: today's costliest, by the few words each was started with, the model it
//   ran on ("opus") and what it cost today.
export type Agents = {
  today: AgentSpend
  all: AgentSpend
  lastTurn: AgentSpend | null
  live: number
  lastAt: number | null
  top: { name: string; model: string; usd: number }[]
}

// What scripts/stats.py reports.
// at: $.clock.now() when it was read; takenAt: the helper's own clock then, in
//   epoch milliseconds, as lastCompactAt is.
// today: since local midnight; all: the session's whole life.
// lastTurnUsd: what the responses since the last prompt cost.
// growthPerTurn: tokens the context gains from one turn to the next, a mean
//   over the latest turns.
// missKinds: responses today that the prompt cache did not serve, counted by
//   cause ("compaction", "model changed").
// oddMiss: the latest of them on the main thread that neither a compaction nor
//   the cache's own lifetime explains, and when it was (epoch milliseconds);
//   absent in a value an earlier version stored.
export type Stats = {
  at: number
  takenAt: number
  lastCompactAt: number | null
  today: Span
  all: Span
  lastTurnUsd: number | null
  growthPerTurn: number | null
  missKinds: Record<string, number>
  oddMiss?: { at: number; kind: string } | null
  // List-price dollars that move this account's weekly meter by one point, as
  // scripts/calibrate.py measured; null or absent where not known.
  usdPerPoint?: number | null
  // Absent in a value an earlier version stored.
  agents?: Agents | null
  // Dollars for a million tokens written to the cache on the main thread's
  // model, for each of the cache's two lifetimes.
  write5mPerMTok?: number | null
  write1hPerMTok?: number | null
  // Tokens the cache still served when the main thread last missed it: the
  // opening all sessions share. Null where it has never missed.
  warmPrefix?: number | null
  // Earlier transcripts of a long-lived session whose sums are still being
  // worked out: until they are in, `all` is short of them.
  pending?: number
  // The last seven local days and the last twenty-eight, today included; and
  // what each of the twenty-eight cost, today last. Absent in a value an
  // earlier version stored.
  week?: Stretch | null
  // Since the plan's weekly limit last reset; null where no reset is known.
  cycle?: Stretch | null
  // The window the session's last logged turn was counted against; null
  // where it has none.
  window?: number | null
  month?: Stretch | null
  daily?: number[]
  // Where the plan's weekly limit reset within those days: the day (0 is the
  // oldest of `daily`), whether the reset fell after noon, and what the day
  // had cost before it (absent in a value an earlier version stored).
  resets?: { day: number; isLate: boolean; before?: number }[]
  // What each of the last forty-eight hours cost, the current hour last, and
  // the bars that open a local day. Absent in a value an earlier version
  // stored.
  // Each of the twenty-eight days by model family, as `hourly` has its hours.
  dailyBy?: { models: string[]; stacks: number[][] } | null
  // models: the model families among them, costliest first; stacks: each
  // hour's dollars by family, in that order.
  hourly?: {
    bars: number[]
    midnights: number[]
    first?: number
    models?: string[]
    stacks?: number[][]
  } | null
}

// This session's part of the plan's limits, counted reading by reading.
// day: the local day the points were counted on.
// points: percentage points each window moved during this session's turns.
// last, lastAt: the latest reading of each window, and when it was taken.
// turnAt: when the latest turn began. Both times are epoch milliseconds.
export type Plan = {
  day: string
  points: Record<string, number>
  last: Record<string, number>
  lastAt: number
  turnAt: number
}

// What the meter's surface module draws: the hooks module works every figure
// out and hands it over as plain data. `null` stands for "leave it out".
// pillar: where the gutter is too narrow for the count, the cell is a bar one
//   cell wide standing upright; this is the part of it that is filled, 0 to 1.
// share: the percent beside the pillar ("76%"), where there is room for it.
// width, rows: the whole region, in cells. ground: what is painted under it
//   so that the gaps hear the pointer; null on a surface that needs none.
// isAlert: a warning sign stands in for the stopwatch.
// turns: turns left before the conversation compacts by itself ("~6"), bare
//   after the count; turnsColor: its color when few are left. last: what the
//   last turn cost, at the end, after a sign in a box `watch` wide. Both only
//   on one row with room to spare.
export type MeterView = {
  width: number
  rows: number
  ground: string | null
  pillar: number | null
  share: string | null
  bar: number
  thickness: number
  percent: number
  barColor: string
  color: string | null
  count: string
  countWidth: number
  watch: number
  turns: string | null
  turnsColor: string | null
  last: string | null
  isAlert: boolean
  cache: string | null
  cacheWidth: number
  cacheColor: string | null
  cost: string | null
  isOneRow: boolean
}

// A run of text in one style. Runs of a row stand one blank apart.
export type Seg = { text: string; tone: string | null; isDim: boolean; isBold: boolean }

// One line of the card.
// row: runs on the left and runs on the right. bar: the context bar. table: a
// label and right-aligned columns, each `cell` wide; a head row names the
// columns. rule: a hairline between sections. chart: upright bars `rows` tall,
// each a part of the tallest (0 to 1), the last `recent` of them picked out;
// `marks` are upright hairlines, each before the bar of that index (after the
// last bar where it is the number of bars); `splits` are days cut in two by
// a hairline, the bar of index `day` drawn as what came `before` it and what
// came `after`, each a part of the tallest.
export type CardLine =
  | { kind: 'row'; left: Seg[]; right: Seg[] }
  | { kind: 'bar'; percent: number; color: string; thickness: number }
  | { kind: 'table'; label: string; cells: string[]; cell: number; isHead: boolean }
  | { kind: 'rule' }
  | {
      kind: 'chart'
      bars: number[]
      recent: number
      rows: number
      marks: number[]
      splits: { day: number; before: number; after: number }[]
      // A bar's width in cells, and the colour of the hairlines; where
      // absent, 1.3 and the colour of a reset.
      barWidth?: number
      markColor?: string
      // What the tallest bar stands for, in dollars: the axis is labelled
      // from it. Absent, the chart has no labels.
      peak?: number
      // What each bar stands for ("Wed 2 Dec", "Thu 21:00"), named when the
      // pointer rests on it.
      labels?: string[]
      // A bar stacked by model, the first at the foot: each bar's parts (as
      // parts of the tallest, as `bars`), and each part's name and colour.
      // The caption names the pointed bar's parts in dollars.
      stacks?: { parts: number[][]; names: string[]; colors: string[] }
    }

// What the card's surface module draws.
// aside: a second column of lines to the right of the first, or null; third:
// one more to the right of those, or null. Each column is `column` cells wide,
// `gap` apart. rows: the tallest column's rows.
export type CardView = {
  width: number
  lines: CardLine[]
  aside: CardLine[] | null
  third: CardLine[] | null
  // The third column's own width, narrower than the others.
  thirdColumn: number
  // The region's width, the card standing at its right end; and the room the
  // card was laid out to, which the card checks against what it can see.
  reach: number
  room: number
  // Whether that room is one the card measured, not a guess.
  isMeasured: boolean
  column: number
  gap: number
  rows: number
}

// One account's week, as scripts/account.py reports it.
// meter: the weekly meter as the usage poller last read it, in percent, at
//   meterAt; resetsAt: when it resets. All times are epoch milliseconds.
// scoped: a model's own allowance within the week, in percent of it.
// usd, points: what the sessions on this Mac spent on the account since the
//   reset, and that as points of the meter; points and gap (the meter less
//   the points) are null where the account's rate has not been measured.
// sessions: costliest first. isAssumed: runs given to the account only by the
//   folder they ran in.
// hours: the hours the meter moved furthest past the spend here; isQuiet
//   where nothing was spent here in that hour.
export type AccountSession = {
  title: string
  usd: number
  points: number | null
  isCurrent: boolean
  isAssumed: boolean
}

// One week of an account, hour by hour, for the pane's charts. Hours are
// counted from `start` (0 to 167). spend: [hour, session index, dollars];
// meter: [hour, percent], the meter's last reading in that hour; days: the
// calendar days the week spans, each from its first hour (negative for the
// day the week starts in) for `count` hours; nowHour: the hour now is in,
// null for a week that has ended.
export type AccountWeek = {
  label: string
  start: number
  end: number
  nowHour: number | null
  usd: number
  sessions: AccountSession[]
  spend: [number, number, number][]
  meter: [number, number][]
  days: { label: string; short: string; first: number; count: number }[]
}

// dark: the poller's last run for the account failed, why and since when;
// isStale: the reset has passed with no reading since, so `meter` is null and
// the last reading belongs to the week before.
export type Account = {
  name: string
  meter: number | null
  meterAt: number | null
  resetsAt: number | null
  dark?: { reason: string; since: number | null } | null
  isStale?: boolean
  weeks?: AccountWeek[]
  scoped: { name: string; percent: number }[]
  usdPerPoint: number | null
  usd: number
  points: number | null
  gap: number | null
  sessions: AccountSession[]
  hours: { at: number; points: number; isQuiet: boolean }[]
}

// loose: the week's spend of sessions no account could be found for.
export type AccountReport = {
  at: number
  accounts: Account[]
  loose: { usd: number; count: number }
}

// What the account pane draws: the last report, and whether another is on
// its way or failed.
// pick: the account and week the pane shows (0 this week, 1 the one before).
export type AccountState = {
  status: 'reading' | 'ready' | 'failed'
  report: AccountReport | null
  fault: string | null
  pick?: { account: string; week: number }
}

// What the pane's chart module draws: one account's week.
export type UsageView = {
  account: string
  week: AccountWeek
  usdPerPoint: number | null
  meterNow: number | null
  isCurrent: boolean
  // Now, in epoch milliseconds, and the room the pane gives the charts.
  now: number
  columns: number
  // Whether the app is in light mode, for the charts' fixed colours.
  isLight?: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'context-cell': {
      fill: Fill | null
      open: boolean
      stats: Stats | null
      plan: Plan | null
      // When the card was last closed, in epoch milliseconds: what it showed
      // until then has been seen.
      seen: number
      // Why the latest reading of the transcript failed; null where it did not.
      fault: string | null
      // The account pane's report; null until the pane is first opened.
      account: AccountState | null
    }
  }
}
