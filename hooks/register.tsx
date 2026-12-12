import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import { checkScheme, light } from './scheme'

import type {
  AgentSpend,
  Agents,
  CardLine,
  CardView,
  Fill,
  Limit,
  MeterView,
  Seg,
  Span,
  Stats,
  Stretch,
} from '../types'
import { account, announce } from './account'
import { begin, tally } from './plan'

const fill = atom({ plugin: 'context-cell', key: 'fill' } as const, null)
const open = atom({ plugin: 'context-cell', key: 'open' } as const, false)
const stats = atom({ plugin: 'context-cell', key: 'stats' } as const, null)
const plan = atom({ plugin: 'context-cell', key: 'plan' } as const, null)
const seen = atom({ plugin: 'context-cell', key: 'seen' } as const, 0)
const fault = atom({ plugin: 'context-cell', key: 'fault' } as const, null)

// Part of a cell the content is raised by, to sit level with the usage ring.
const LIFT = 0.25

// Cells the bar takes, and a sign such as the stopwatch.
// PILLAR: cells the upright bar of the narrowest gutter takes.
const BAR = 3
const PILLAR = 1
const WATCH = 2

// What the desktop paints under the whole meter so that its gaps hear a click
// too: black at about one part in a hundred, which no theme shows.
const GROUND = '#00000003'

// The bar's thickness, as part of a row.
const THICKNESS = 0.34

// The card a click opens: its width, and the widths of its tables' columns.
const CARD = 50
const COST_CELL = 8
const COST_CELL_5 = 7
const PLAN_CELL = 12
const AGENT_CELL = 8

// Blank columns between the card's two columns, a hairline in their middle.
const CARD_GAP = 3

// Rows the chart of daily cost stands on, and the days of it picked out.
const CHART_ROWS = 2
const CHART_GROW = 3
const CHART_RECENT = 7

// The hourly chart: the hours of it picked out, and a bar's width in cells.
const HOURS_RECENT = 24
const HOUR_COLUMN_MIN = 24
const HOUR_COLUMN_MAX = 36

// The desktop reports more room to the left than it shows: 202 columns
// where a window with the sidebar open shows about 148, the cell itself
// standing some 10 in from the pane's right edge. A third column is
// counted against this part of what is reported.
const ROOM_SHOWN = 0.68
const ROOM_EDGE = 4

// Subagents that cost less than this part of the session, today and in all,
// are a footnote: their lines are the first a short card drops.
const MINOR = 0.05

// While subagents are at work the transcript is read again at every tick, so
// that their cost shows as it grows: for this long after one was started, and
// for as long as the last reading found one answering this lately.
const LIVE_MS = 180_000

// How often the cache countdown is redrawn.
const TICK_MS = 30_000

const thousands = (n: number) => `${Math.round(n / 1000)}`

// "162.6K", "300K", "1M": tokens as the session rail writes them.
const kilo = (n: number) =>
  n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : `${+(n / 1000).toFixed(1)}K`

const dollars = (usd: number) => `$${usd < 100 ? usd.toFixed(2) : Math.round(usd)}`

// "45m", "1h46m", "18h", "73d": a stretch of time at the precision it deserves.
const stretch = (minutes: number) => {
  const whole = Math.round(minutes)

  if (whole < 1) {
    return '<1m'
  }

  if (whole < 60) {
    return `${whole}m`
  }

  if (whole < 600) {
    return `${Math.floor(whole / 60)}h${String(whole % 60).padStart(2, '0')}m`
  }

  return whole < 2880 ? `${Math.round(whole / 60)}h` : `${Math.round(whole / 1440)}d`
}

// The cell's own cost figures, short: "$4.20", "$22".
const brief = (usd: number) => `$${usd < 10 ? usd.toFixed(2) : Math.round(usd)}`

// Today's spend against today's working time: "$4.20/45m", "$22/1.7h".
// `mark` goes between the two: "$22(1.1%)/1.7h".
const against = (today: Span, mark = '') => {
  const time =
    today.activeMin < 60
      ? `${Math.round(today.activeMin)}m`
      : `${(today.activeMin / 60).toFixed(1)}h`

  return `${brief(today.usd)}${mark}/${time}`
}

// A cost as a share of the plan's weekly limit, `rate` dollars moving its
// meter by one point: "0.5%", "12%".
const ofWeek = (usd: number, rate: number) => {
  const points = usd / rate

  return `${points < 10 ? points.toFixed(1) : Math.round(points)}%`
}

// Cells the cache figure takes with a cost beside it.
const extrasFor = (cache: string, cost: string | undefined) =>
  WATCH + cache.length + (cost === undefined ? 0 : 1 + cost.length)

// Dollars for each hour worked; a dash before the first minute of work.
const hourly = (span: Stretch) =>
  span.activeMin < 1 ? '--' : dollars(span.usd / (span.activeMin / 60))

const share = (part: number, whole: number) =>
  whole > 0 ? `${Math.round((part / whole) * 100)}%` : '0%'

const LIMIT_NAMES: Record<string, string> = {
  five_hour: '5-hour',
  seven_day: 'Weekly',
  spend_limit: 'Spend',
}

const MISS_NAMES: Record<string, string> = {
  ttl_expired_5m: 'expired after 5m',
  ttl_expired_1h: 'expired after 1h',
  cache_scope_or_ttl_changed: 'cache settings changed',
  likely_server_side: 'server side',
}

// "tools_changed" reads "tools changed" where no better name is kept.
const missName = (cause: string) => MISS_NAMES[cause] ?? cause.replace(/_/g, ' ')

const figure = (from: Record<string, unknown>, key: string) => {
  const value = from[key]

  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined

// A record of counts, less whatever in it is not one.
const counts = (value: unknown): Record<string, number> => {
  const kept: Record<string, number> = {}

  for (const [name, count] of Object.entries(asRecord(value) ?? {})) {
    if (typeof count === 'number' && Number.isFinite(count)) {
      kept[name] = count
    }
  }

  return kept
}

const asSpan = (value: unknown): Span | undefined => {
  const from = asRecord(value)

  if (from === undefined) {
    return undefined
  }

  const usd = figure(from, 'usd')
  const activeMin = figure(from, 'activeMin')
  const wallMin = figure(from, 'wallMin')

  if (usd === undefined || activeMin === undefined || wallMin === undefined) {
    return undefined
  }

  return {
    usd,
    activeMin,
    wallMin,
    readUsd: figure(from, 'readUsd') ?? 0,
    writeUsd: figure(from, 'writeUsd') ?? 0,
    outputUsd: figure(from, 'outputUsd') ?? 0,
  }
}

const asStretch = (value: unknown): Stretch | null => {
  const from = asRecord(value)
  const usd = from === undefined ? undefined : figure(from, 'usd')
  const activeMin = from === undefined ? undefined : figure(from, 'activeMin')
  const wallMin = from === undefined ? undefined : figure(from, 'wallMin')

  return usd === undefined || activeMin === undefined || wallMin === undefined
    ? null
    : { usd, activeMin, wallMin }
}

const asOdd = (value: unknown) => {
  const from = asRecord(value)
  const at = from === undefined ? undefined : figure(from, 'at')

  return at === undefined || typeof from?.kind !== 'string' ? null : { at, kind: from.kind }
}

const asSpend = (value: unknown): AgentSpend | undefined => {
  const from = asRecord(value)
  const usd = from === undefined ? undefined : figure(from, 'usd')
  const count = from === undefined ? undefined : figure(from, 'count')

  return usd === undefined || count === undefined ? undefined : { usd, count }
}

const asAgents = (value: unknown): Agents | null => {
  const from = asRecord(value)
  const today = asSpend(from?.today)
  const all = asSpend(from?.all)

  if (from === undefined || today === undefined || all === undefined) {
    return null
  }

  const top = (Array.isArray(from.top) ? from.top : []).flatMap(one => {
    const row = asRecord(one)
    const usd = row === undefined ? undefined : figure(row, 'usd')

    return usd === undefined || typeof row?.name !== 'string' || typeof row.model !== 'string'
      ? []
      : [{ name: row.name, model: row.model, usd }]
  })

  return {
    today,
    all,
    lastTurn: asSpend(from.lastTurn) ?? null,
    live: figure(from, 'live') ?? 0,
    lastAt: figure(from, 'lastAt') ?? null,
    top,
  }
}

// The helper's JSON as a Stats value; nothing where it is not what was agreed.
const asStats = (text: string, at: number): Stats | undefined => {
  let parsed: unknown

  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }

  const from = asRecord(parsed)

  if (from === undefined) {
    return undefined
  }

  const today = asSpan(from.today)
  const all = asSpan(from.all)
  const takenAt = figure(from, 'now')

  if (today === undefined || all === undefined || takenAt === undefined) {
    return undefined
  }

  return {
    at,
    takenAt,
    lastCompactAt: figure(from, 'lastCompactAt') ?? null,
    today,
    all,
    lastTurnUsd: figure(from, 'lastTurnUsd') ?? null,
    growthPerTurn: figure(from, 'growthPerTurn') ?? null,
    missKinds: counts(from.missKinds),
    oddMiss: asOdd(from.oddMiss),
    usdPerPoint: figure(from, 'usdPerPoint') ?? null,
    agents: asAgents(from.agents),
    write5mPerMTok: figure(from, 'write5mPerMTok') ?? null,
    write1hPerMTok: figure(from, 'write1hPerMTok') ?? null,
    warmPrefix: figure(from, 'warmPrefix') ?? null,
    pending: figure(from, 'pending') ?? 0,
    week: asStretch(from.week),
    cycle: asStretch(from.cycle),
    window: figure(from, 'window') ?? null,
    month: asStretch(from.month),
    daily: (Array.isArray(from.daily) ? from.daily : []).filter(
      (usd): usd is number => typeof usd === 'number' && Number.isFinite(usd),
    ),
    resets: (Array.isArray(from.resets) ? from.resets : []).flatMap(one => {
      const reset = asRecord(one)
      const day = reset === undefined ? undefined : figure(reset, 'day')

      if (reset === undefined || day === undefined) {
        return []
      }

      return [{ day, isLate: reset.isLate === true, before: figure(reset, 'before') }]
    }),
    hourly: asHourly(from.hourly),
    dailyBy: asSplit(from.dailyBy),
  }
}

// What a bar of a chart stands for: "Wed 2 Dec" for a day, "Thu 21:00" for an
// hour, in local time.
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const dayName = (at: Date) => `${WEEKDAYS[at.getDay()]} ${at.getDate()} ${MONTHS[at.getMonth()]}`
const hourName = (at: Date) =>
  `${WEEKDAYS[at.getDay()]} ${String(at.getHours()).padStart(2, '0')}:00`

// Each model family's colour in the charts (Fable purple, Opus blue, Sonnet
// orange, Haiku green; fixed colours, not the theme's, picked for the dark
// card, with deeper ones for the light card); one not named here takes the
// last. The bright set by default; with
// the colorBlindSafe option, one checked for colour-blind viewers on the dark
// card, each clashing pair (purple and blue, orange and green) a light and a
// deep colour.
const BRIGHT_COLORS: Record<string, string> = {
  fable: '#a78bfa',
  opus: '#60a5fa',
  sonnet: '#fb923c',
  haiku: '#4ade80',
}
const SAFE_COLORS: Record<string, string> = {
  fable: '#8838a8',
  opus: '#3ba6f5',
  sonnet: '#dd881b',
  haiku: '#21763c',
}
const LIGHT_COLORS: Record<string, string> = {
  fable: '#7c3aed',
  opus: '#2563eb',
  sonnet: '#ea580c',
  haiku: '#16a34a',
}
let MODEL_COLORS = BRIGHT_COLORS
const modelColor = (name: string) =>
  (MODEL_COLORS === BRIGHT_COLORS && light() ? LIGHT_COLORS : MODEL_COLORS)[name] ??
  OTHER_COLOR
const OTHER_COLOR = 'inactive'

// The days by model family, or null where missing or malformed.
const asSplit = (value: unknown): { models: string[]; stacks: number[][] } | null => {
  const split = asRecord(value)

  if (split === undefined || !Array.isArray(split.models) || !Array.isArray(split.stacks)) {
    return null
  }

  return {
    models: split.models.filter((name): name is string => typeof name === 'string'),
    stacks: split.stacks.map(row =>
      (Array.isArray(row) ? row : []).filter(
        (usd): usd is number => typeof usd === 'number' && Number.isFinite(usd),
      ),
    ),
  }
}

// A chart's bars stacked by model, where two or more models had a cost; and
// the key that names their colours.
const stackOf = (
  models: string[],
  stacks: number[][] | undefined,
  count: number,
  peak: number,
) =>
  models.length < 2 || stacks === undefined || stacks.length !== count || peak <= 0
    ? null
    : {
        parts: stacks.map(row => row.map(usd => usd / peak)),
        names: models,
        colors: models.map(modelColor),
      }
const keyOf = (stack: { names: string[]; colors: string[] }): Seg[] =>
  stack.names.flatMap((name, index) => [
    { text: '■', tone: stack.colors[index] ?? OTHER_COLOR, isDim: false, isBold: false },
    { text: name, tone: null, isDim: true, isBold: false },
  ])

// The hourly chart's figures, or null where they are missing or malformed.
const asHourly = (
  value: unknown,
): {
  bars: number[]
  midnights: number[]
  first?: number
  models?: string[]
  stacks?: number[][]
} | null => {
  const hourly = asRecord(value)
  const numbers = (list: unknown) =>
    (Array.isArray(list) ? list : []).filter(
      (one): one is number => typeof one === 'number' && Number.isFinite(one),
    )

  return hourly === undefined || !Array.isArray(hourly.bars)
    ? null
    : {
        bars: numbers(hourly.bars),
        midnights: numbers(hourly.midnights),
        first: figure(hourly, 'first'),
        models: (Array.isArray(hourly.models) ? hourly.models : []).filter(
          (name): name is string => typeof name === 'string',
        ),
        stacks: (Array.isArray(hourly.stacks) ? hourly.stacks : []).map(numbers),
      }
}

// The window to count against is the auto-compact window when it is smaller
// than the model's own. The summary breakdown is estimated locally, so this
// sends no request.
const measure = async ($: EngineInterface): Promise<Fill> => {
  const plain = await $.session.usage()
  const rest = {
    tokens: plain.context.tokens,
    usd: plain.cost?.usd,
    cacheExpiresAt: plain.promptCache?.expiresAt,
    cacheTtl: plain.promptCache?.ttl,
    recacheTokens: plain.promptCache?.recacheTokens,
    missCauses: plain.promptCache?.lastMissCauses,
    limits: plain.rateLimits.map(
      (limit): Limit => ({
        kind: limit.kind,
        percentUsed: limit.percentUsed,
        resetsAt: limit.resetsAt,
      }),
    ),
  }

  try {
    const { context } = await $.session.usage({ breakdown: 'summary' })
    const limit = context.breakdown?.rawMaxTokens
    const free = context.breakdown?.categories.find(row => /^free/i.test(row.name))

    return {
      ...rest,
      limit: limit && limit > 0 ? limit : plain.context.window,
      free: free?.tokens,
    }
  } catch {
    return { ...rest, limit: plain.context.window }
  }
}

// An engine just started counts against the model's own window until its
// first response names the compaction window. Until this process has had a
// response, a smaller window the session's last turn was logged against
// stands in, and the room left is counted against it.
const settled = (now: Fill, spent: Stats | null): Fill => {
  const known = spent?.window ?? null

  if (hasMeasured || known === null || known <= 0 || known >= now.limit) {
    return now
  }

  return {
    ...now,
    limit: known,
    free: now.free === undefined ? undefined : Math.max(0, now.free - (now.limit - known)),
  }
}

const refresh = async ($: EngineInterface) => {
  const now = await measure($)
  await update($, fill, () => now)
}

// Why the helper printed no figures, in its own words where it gave any.
const faultOf = (stdout: string) => {
  try {
    const said = asRecord(JSON.parse(stdout))?.error

    return typeof said === 'string' && said !== '' ? said : 'reader failed'
  } catch {
    return 'reader failed'
  }
}

// The local day the stored figures were read on: "today" is another day's
// once midnight passes.
let statsDay: string | undefined

// Subagents: when one was last started, whether the last reading found any
// at work, and whether a reading is under way.
let spawnedAt = 0
let isLive = false
let isReading = false

// Whether this process has had a response yet: before the first, the engine
// does not know the session's compaction window.
let hasMeasured = false

// The whole life's figures are still short of earlier transcripts, which the
// helper is summing up in the background: read again until they are in.
let isPending = false

// The room the cell was last drawn in, for the log of turns.
let lastRoom:
  | { maxColumns: number; floatRows: number; floatColumns: number; seen?: number }
  | undefined
// The columns the card found it can be seen in, counted left from its right
// edge, as its surface measured them; undefined until the card has been
// open. A measure only widens or narrows the card's columns, never hides the
// card; the card sends a new one once a resize has settled.
let seenRoom: number | undefined

// Cost and time come from the transcript on disk, read by the mod's own
// helper: a tenth of a second on a long session, and no request to anyone.
// A reading that fails leaves the old figures standing, marked as stale.
//
// When a turn has just ended, the engine's own figures go to the helper too,
// which appends them with its own to a log (~/.local/share/context-cell/
// turns.jsonl): the record an audit of the estimates is made from.
const refreshStats = async ($: EngineInterface, isTurnEnd = false) => {
  const root = (await $.process.hookEnv()).CLAUDE_PLUGIN_ROOT

  if (root === undefined) {
    return
  }

  let why: string | null = null
  isReading = true

  try {
    const { transcriptPath } = await $.session.info()

    // The weekly meter's reset time tells the helper whose plan this is.
    const week = await $.session
      .usage()
      .then(usage => usage.rateLimits.find(limit => limit.kind === 'seven_day')?.resetsAt)
      .catch(() => undefined)
    const seen = isTurnEnd ? await read($, fill) : null
    const { exitCode, stdout } = await $.process.run([
      'python3',
      `${root}/scripts/stats.py`,
      transcriptPath,
      ...(week === undefined ? (seen === null ? [] : ['-']) : [week]),
      ...(seen === null ? [] : [JSON.stringify({ ...seen, room: lastRoom })]),
    ])
    const now = exitCode === 0 ? asStats(stdout, await $.clock.now()) : undefined

    if (now === undefined) {
      why = faultOf(stdout)
    } else {
      await update($, stats, () => now)
      statsDay = new Date().toDateString()

      const lastAt = now.agents?.lastAt ?? null
      isLive = lastAt !== null && now.takenAt - lastAt < LIVE_MS
      isPending = (now.pending ?? 0) > 0
    }
  } catch {
    why = 'reader could not run'
  } finally {
    isReading = false
  }

  if ((await read($, fault)) !== why) {
    await update($, fault, () => why)
  }
}

let tick: { cancel: () => void } | undefined

// Whether the card is open, kept beside the state so that a key in the prompt
// box costs no read.
let isShown = false

// What the last finished turn cost, as last drawn with no turn running. The
// transcript read while a turn runs has that turn's cost so far, which is not
// shown: the figure stays until the reply is back.
let heldLast: number | null | undefined

// What the countdown read when the last message was sent, drawn until its
// reply is back: whether that message went out with the cache still warm.
let sent: { cache: string; color: 'warning' | undefined; at: number } | undefined

// Whether the cell was last drawn with a turn running.
let wasWorking = false

// A message that starts no turn (a command answered on the spot) leaves
// nothing to wait for: what it noted is dropped after this long.
const SENT_GRACE_MS = 30_000

// "<1m", "42m": what is left of the cache's life.
const minutesOf = (left: number) => (left < 60_000 ? '<1m' : `${Math.floor(left / 60_000)}m`)

// Closing the card marks what it showed as seen, which takes the warning
// sign off the meter.
const close = async ($: EngineInterface) => {
  isShown = false
  await update($, open, () => false)
  await update($, seen, () => Date.now())
}

export const register: Register = (on, options) => {
  MODEL_COLORS = options.colorBlindSafe === true ? SAFE_COLORS : BRIGHT_COLORS

  // The account-wide pane and its slash command.
  account(on)

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await announce($)
    void refresh($).catch(() => {})
    void refreshStats($).catch(() => {})
    void checkScheme($).catch(() => false)
    isShown = await read($, open).catch(() => false)

    // The countdown moves with the clock, not with any event.
    tick?.cancel()
    // Past midnight the figures for "today" are read again; so are they while
    // subagents are at work, whose cost no event reports.
    tick = $.clock.every(TICK_MS, () => {
      const isNewDay = statsDay !== undefined && statsDay !== new Date().toDateString()

      if (
        !isReading &&
        (isNewDay || isLive || isPending || Date.now() - spawnedAt < LIVE_MS)
      ) {
        void refreshStats($).catch(() => {})
      }

      // The system's look can change under an open card (at sunset, say).
      if (isShown) {
        void checkScheme($).catch(() => false)
      }

      return $.ui.invalidate('ui.render')
    })

    return result
  })

  on('session.measure', async ($, e, next) => {
    hasMeasured = true
    const limits = e.rateLimits.map(
      (limit): Limit => ({ kind: limit.kind, percentUsed: limit.percentUsed }),
    )
    await update($, plan, was => tally(was, limits, Date.now())).catch(() => {})
    await refresh($).catch(() => {})
    void refreshStats($, true).catch(() => {})

    return next(e)
  })

  // A subagent is about to start: nothing is changed, the time is noted.
  on('agent.spawn', ($, e, next) => {
    spawnedAt = Date.now()

    return next(e)
  })

  // A turn begins: the plan's next reading is measured from here, and the card
  // gives way to the conversation.
  on('prompt.submit', async ($, e, next) => {
    await update($, plan, was => begin(was, Date.now())).catch(() => {})

    if (isShown) {
      await close($).catch(() => {})
    }

    // A message sent while a turn runs finds the cache warm whatever it read
    // before that turn, so the first one's reading stays.
    if (!wasWorking) {
      try {
        const stored = await read($, fill)
        const clock = await $.clock.now()

        if (stored !== null) {
          const left = stored.cacheExpiresAt === undefined ? 0 : stored.cacheExpiresAt - clock
          sent = {
            cache: left <= 0 ? 'cold' : minutesOf(left),
            color: left < 300_000 ? 'warning' : undefined,
            at: clock,
          }
        }
      } catch {
        sent = undefined
      }
    }

    return next(e)
  })

  // Typing closes the card too: a click elsewhere never reaches a mod.
  on('prompt.edit', ($, e, next) => {
    if (isShown) {
      void close($).catch(() => {})
    }

    return next(e)
  })

  // A click on the meter opens or closes the card, with the figures read
  // afresh; a click on the card closes it.
  on('ui.message', async ($, e, next) => {
    const data = asRecord(e.data)

    // The card reporting the room it can be seen in: laid out again to it.
    // A measure narrower than one column (a card drawn off screen, or while
    // the window changes) is not believed.
    if (typeof data?.room === 'number' && Number.isFinite(data.room)) {
      if (data.room >= CARD && data.room !== seenRoom) {
        seenRoom = data.room
        await $.ui.invalidate('ui.render')
      }

      return next(e)
    }

    if (data?.close === true) {
      await close($)
    } else if (await read($, open)) {
      await close($)
    } else {
      isShown = true
      await checkScheme($).catch(() => false)
      await update($, open, () => true)
      await refreshStats($).catch(() => {})
    }

    return next(e)
  })

  on('ui.render', { component: 'BesidePrompt' }, async ($, e, next) => {
    const stored = await read($, fill)

    // The cell is raised on the terminal and the desktop app alone, the two
    // surfaces that draw a Client.
    if (stored === null || (e.surface !== 'terminal' && e.surface !== 'desktop')) {
      return next(e)
    }

    const now = settled(stored, await read($, stats))

    // "145/300", in thousands of tokens, at the width of a full window so the
    // cell keeps its size as the count grows.
    const limit = thousands(now.limit)
    const countWidth = limit.length * 2 + 1
    const room = e.props.maxColumns
    lastRoom = {
      maxColumns: e.props.maxColumns,
      floatRows: e.props.floatRows,
      floatColumns: e.props.floatColumns,
      seen: seenRoom,
    }

    if (room < PILLAR) {
      return next(e)
    }

    // Too narrow for the count (a pane open beside the chat): an upright bar,
    // with the percent beside it where that fits.
    const isMini = room < countWidth

    const { Box, Client } = $.ui.resolve(e)
    const spent = await read($, stats)
    const clock = await $.clock.now()

    if (!e.props.isWorking && spent !== null) {
      heldLast = spent.lastTurnUsd
    }

    const lastUsd =
      spent === null
        ? null
        : e.props.isWorking && heldLast !== undefined
          ? heldLast
          : spent.lastTurnUsd
    const percent =
      now.tokens === undefined ? 0 : Math.min(100, (now.tokens / now.limit) * 100)
    const color = percent >= 90 ? 'error' : percent >= 75 ? 'warning' : undefined
    const used = now.tokens === undefined ? '--' : thousands(now.tokens)

    // The reply is back, or no turn came of the message: its reading goes.
    if (
      !e.props.isWorking &&
      (wasWorking || (sent !== undefined && clock - sent.at > SENT_GRACE_MS))
    ) {
      sent = undefined
    }

    wasWorking = e.props.isWorking

    // Minutes until the prompt cache expires. Every request of a running turn
    // renews it, so while one runs the figure is what the countdown read as
    // the message was sent, or the cache's whole life where that is not known.
    const held = e.props.isWorking ? sent : undefined
    const left = now.cacheExpiresAt === undefined ? 0 : now.cacheExpiresAt - clock
    const isCold = !e.props.isWorking && left <= 0
    const minutes = minutesOf(left)
    const cache = e.props.isWorking
      ? (held?.cache ?? now.cacheTtl ?? '--')
      : isCold
        ? 'cold'
        : minutes
    const cacheColor = e.props.isWorking
      ? held?.color
      : isCold || left < 300_000
        ? 'warning'
        : undefined

    // Today's cost against today's working time, or the cost alone where the
    // gutter is narrow or under a minute was worked; nothing where nothing was
    // spent today. The app's own estimate until the transcript is read.
    const costs =
      spent !== null
        ? spent.today.usd < 0.005
          ? []
          : spent.today.activeMin < 1
            ? [brief(spent.today.usd)]
            : [against(spent.today), brief(spent.today.usd)]
        : now.usd === undefined
          ? []
          : [dollars(now.usd)]

    const portion = `${Math.round(percent)}%`
    const hasShare = isMini && now.tokens !== undefined && room >= PILLAR + 1 + portion.length
    const hasBar = !isMini && room >= BAR + 1 + countWidth
    const meterWidth = isMini
      ? PILLAR + (hasShare ? 1 + portion.length : 0)
      : countWidth + (hasBar ? BAR + 1 : 0)
    const isOneRow = !isMini && room >= meterWidth + 1 + extrasFor(cache, costs[0])

    // A wide gutter has room for two more figures: what the last turn cost,
    // and the turns left before the conversation compacts by itself. In order
    // of what is kept: the last turn's cost, the hours beside today's cost,
    // the turns left. So a row too tight for the last turn's cost drops the
    // hours to fit it, and the turns left never show where it does not.
    const turnsLeft =
      now.free === undefined ||
      spent === null ||
      spent.growthPerTurn === null ||
      spent.growthPerTurn <= 0
        ? undefined
        : Math.floor(now.free / spent.growthPerTurn)
    const turnsText = turnsLeft === undefined ? undefined : `~${turnsLeft}`
    const lastText =
      lastUsd === null ? undefined : dollars(lastUsd)
    const turnsWidth = turnsText === undefined ? 0 : 1 + turnsText.length
    const lastWidth = lastText === undefined ? 0 : 1 + WATCH + lastText.length
    const rowWith = (option: string | undefined) => meterWidth + 1 + extrasFor(cache, option)
    const isLastFull = isOneRow && lastText !== undefined && room >= rowWith(costs[0]) + lastWidth
    const isLastBrief =
      isOneRow &&
      lastText !== undefined &&
      !isLastFull &&
      costs[1] !== undefined &&
      room >= rowWith(costs[1]) + lastWidth
    const hasLast = isLastFull || isLastBrief

    const cost = isMini
      ? undefined
      : isLastBrief
        ? costs[1]
        : isOneRow
          ? costs[0]
          : costs.find(option => room >= extrasFor(cache, option))
    const extrasWidth = extrasFor(cache, cost)
    const hasExtras = !isMini && (isOneRow || room >= extrasWidth)
    const oneRow = meterWidth + 1 + extrasWidth
    const hasTurns =
      isOneRow &&
      turnsText !== undefined &&
      (lastText === undefined || isLastFull) &&
      room >= oneRow + (hasLast ? lastWidth : 0) + turnsWidth
    const fitted = isOneRow
      ? oneRow + (hasTurns ? turnsWidth : 0) + (hasLast ? lastWidth : 0)
      : Math.max(meterWidth, hasExtras ? extrasWidth : 0)

    // Last of all, where every other figure is in: today's cost as a share of
    // the plan's weekly limit, inside the cost.
    const rate = spent?.usdPerPoint ?? null
    const weekMark =
      spent !== null && rate !== null && rate > 0
        ? `(${ofWeek(spent.today.usd, rate)})`
        : undefined
    const hasMark =
      isOneRow &&
      spent !== null &&
      weekMark !== undefined &&
      costs.length === 2 &&
      cost === costs[0] &&
      (lastText === undefined || isLastFull) &&
      (turnsText === undefined || hasTurns) &&
      room >= fitted + weekMark.length
    const shownCost = hasMark && spent !== null ? against(spent.today, weekMark) : cost
    const width = fitted + (hasMark && weekMark !== undefined ? weekMark.length : 0)

    const rows = isOneRow || !hasExtras ? 1 : 2

    // A miss of the cache that nothing explains, not yet looked at.
    const odd = spent?.oddMiss ?? null
    const isMissed = odd !== null && odd.at > (await read($, seen))

    // Figures the helper could not read afresh: the old ones stand, marked.
    const stale = await read($, fault)
    const isAlert = isMissed || stale !== null

    const view: MeterView = {
      width,
      rows,
      ground: e.surface === 'desktop' ? GROUND : null,
      // A sliver stays visible however little is used.
      pillar: !isMini ? null : percent > 0 ? Math.max(0.1, percent / 100) : 0,
      share: hasShare ? portion : null,
      bar: hasBar ? BAR : 0,
      thickness: THICKNESS,
      percent: Math.round(percent),
      barColor: color ?? 'suggestion',
      color: color ?? null,
      count: `${used}/${limit}`,
      countWidth,
      watch: WATCH,
      turns: hasTurns ? (turnsText ?? null) : null,
      turnsColor: turnsLeft !== undefined && turnsLeft <= 2 ? 'warning' : null,
      last: hasLast ? (lastText ?? null) : null,
      isAlert,
      cache: hasExtras ? cache : null,
      cacheWidth: WATCH + cache.length,
      cacheColor: cacheColor ?? null,
      cost: shownCost ?? null,
      isOneRow,
    }

    // The cell stands on the foot of the row; the float lifts the meter by
    // part of a cell so it sits level with the usage ring.
    const meter = (
      <Box position="absolute" bottom={LIFT} left={0}>
        <Client
          key="meter"
          module="./meter.tsx"
          props={view}
          width={width}
          height={rows}
        />
      </Box>
    )

    // The room the card has, from its right edge leftwards: what the card
    // last measured; until then, what the surface reports, which has held
    // for two columns, and a part of it for a third.
    const cardRoom = seenRoom ?? e.props.floatColumns
    const thirdRoom = seenRoom ?? Math.floor(e.props.floatColumns * ROOM_SHOWN) - ROOM_EDGE
    const cardWidth = Math.min(CARD, e.props.floatColumns)

    if (!(await read($, open)) || cardWidth < 36 || e.props.floatRows < 6) {
      return (
        <Box width={width} height={1}>
          {meter}
        </Box>
      )
    }

    type Tone = 'warning' | 'error'
    const seg = (text: string, tone?: Tone): Seg => ({
      text,
      tone: tone ?? null,
      isDim: false,
      isBold: false,
    })
    const quiet = (text: string): Seg => ({ text, tone: null, isDim: true, isBold: false })
    const strong = (text: string, tone?: Tone): Seg => ({
      text,
      tone: tone ?? null,
      isDim: false,
      isBold: true,
    })
    const row = (left: Seg[], right: Seg[]): CardLine => ({ kind: 'row', left, right })
    const table = (label: string, cells: string[], cell: number, isHead = false): CardLine => ({
      kind: 'table',
      label,
      cells,
      cell,
      isHead,
    })

    // Lines that stay or go together. Where the card is taller than the room
    // above the prompt, the block of the highest rank goes first.
    // isAside: what moves to a second column where the card is too tall for
    // the room and the room is wide enough for two: the chart and the costs.
    type Block = { section: number; rank: number; lines: CardLine[]; isAside?: boolean }
    const blocks: Block[] = []

    // Context: how full, when it was last compacted, and how far it is from
    // compacting by itself. The helper's clock when it read the transcript is
    // moved on by the time since.
    const ago =
      spent === null || spent.lastCompactAt === null
        ? undefined
        : stretch((spent.takenAt - spent.lastCompactAt + clock - spent.at) / 60_000)
    const turns = turnsText === undefined ? undefined : `${turnsText} turns`
    const headroom =
      now.free === undefined
        ? []
        : turns === undefined
          ? [seg(kilo(now.free)), quiet('left')]
          : [seg(turns), quiet('left ·'), seg(kilo(now.free))]
    const context: CardLine[] = [
      row(
        [strong('Context')],
        now.tokens === undefined
          ? [quiet('not measured yet · send a message')]
          : [
              strong(`${Math.round(percent)}% used`, color),
              seg(`${kilo(now.tokens)} / ${kilo(now.limit)}`),
            ],
      ),
      {
        kind: 'bar',
        percent: Math.round(percent),
        color: color ?? 'suggestion',
        thickness: THICKNESS,
      },
    ]

    if (ago !== undefined || headroom.length > 0) {
      context.push(
        row(
          ago === undefined ? [quiet('Auto-compact')] : [quiet('Compacted'), seg(`${ago} ago`)],
          headroom,
        ),
      )
    }

    blocks.push({ section: 0, rank: 0, lines: context })

    // What the next message costs with the cache cold: the context is written
    // to the cache again, less the opening that outlived the last miss, which
    // other sessions keep warm.
    const wakeTokens = Math.max(
      0,
      (now.recacheTokens ?? now.tokens ?? 0) - (spent?.warmPrefix ?? 0),
    )
    const writeRate =
      (now.cacheTtl === '5m' ? spent?.write5mPerMTok : spent?.write1hPerMTok) ?? null
    const wake =
      writeRate === null || wakeTokens === 0
        ? []
        : [quiet('·'), strong(`~${dollars((wakeTokens * writeRate) / 1_000_000)}`, 'warning')]

    // Cache: when it expires, and what it missed today and why.
    blocks.push({
      section: 1,
      rank: 1,
      lines: [
        row(
          [strong('Cache')],
          e.props.isWorking
            ? held === undefined
              ? [quiet('kept warm while a turn runs')]
              : held.cache === 'cold'
                ? [strong('sent cold', 'warning'), quiet('· now warm')]
                : [quiet('sent with'), seg(held.cache, held.color), quiet('left · warm')]
            : isCold
              ? [
                  strong('cold', 'warning'),
                  quiet('· re-caches'),
                  seg(kilo(now.recacheTokens ?? now.tokens ?? 0)),
                  ...wake,
                ]
              : [quiet('expires in'), seg(minutes, cacheColor)],
        ),
      ],
    })

    const kinds = Object.entries(spent?.missKinds ?? {}).sort((a, b) => b[1] - a[1])
    const missed = kinds.reduce((sum, [, count]) => sum + count, 0)
    const cause = now.missCauses?.[0]

    if (missed > 0) {
      const why =
        kinds.length === 1
          ? `${kinds[0]?.[0]}`
          : kinds
              .slice(0, 2)
              .map(([name, count]) => `${name} ${count}`)
              .join(', ')

      // An unexplained miss not yet looked at stands out, and stays on a
      // short card.
      blocks.push({
        section: 1,
        rank: isMissed ? 1 : 3,
        lines: [
          row(
            [quiet('Misses today'), seg(`${missed}`)],
            [isMissed ? strong(why, 'warning') : seg(why)],
          ),
        ],
      })
    } else if (cause !== undefined) {
      blocks.push({
        section: 1,
        rank: 3,
        lines: [row([quiet('Last miss')], [seg(missName(cause))])],
      })
    }

    // What each of the last twenty-eight days cost, as bars, the last seven
    // picked out; drawn where at least two days have a cost. It stands above
    // the costs.
    const daily = spent?.daily ?? []
    const peak = Math.max(0, ...daily)

    // A reset of the weekly limit cuts its day's bar in two, what the day
    // cost before it and what it cost after. Where that is not known, the
    // reset stands before the bar, or after it where it fell after noon:
    // most of that day was the week before.
    const resets = spent?.resets ?? []
    const splits = resets.flatMap(reset => {
      const whole = daily[reset.day]

      if (reset.before === undefined || whole === undefined || peak <= 0) {
        return []
      }

      const before = Math.min(Math.max(0, reset.before), whole)

      return [{ day: reset.day, before: before / peak, after: (whole - before) / peak }]
    })
    const marks = resets
      .filter(reset => splits.every(split => split.day !== reset.day))
      .map(reset => reset.day + (reset.isLate ? 1 : 0))

    const dailyStack = stackOf(
      spent?.dailyBy?.models ?? [],
      spent?.dailyBy?.stacks,
      daily.length,
      peak,
    )

    if (daily.filter(usd => usd >= 0.005).length >= 2) {
      blocks.push({
        section: 1.5,
        rank: 3,
        isAside: true,
        lines: [
          {
            kind: 'chart',
            bars: daily.map(usd => usd / peak),
            recent: CHART_RECENT,
            rows: CHART_ROWS,
            marks,
            splits,
            peak,
            ...(dailyStack === null ? {} : { stacks: dailyStack }),
            labels: daily.map((_, index) => {
              const at = new Date()
              at.setDate(at.getDate() - (daily.length - 1 - index))

              return dayName(at)
            }),
          },
          row(
            [quiet(`Daily cost · ${daily.length} days`)],
            [quiet('highest'), seg(dollars(peak))],
          ),
          ...(dailyStack === null ? [] : [row(keyOf(dailyStack), [])]),
        ],
      })
    }

    // The reader failed: what follows is the last good reading. Opening the
    // card and every turn try again.
    if (stale !== null) {
      blocks.push({
        section: 2, isAside: true,
        rank: 0,
        lines: [row([strong('Stale', 'warning'), quiet('cost and misses')], [seg(stale)])],
      })
    }

    // Cost, at list price, from the transcript: a stretch to a row.
    if (spent === null) {
      blocks.push({
        section: 2, isAside: true,
        rank: 0,
        lines: [
          row(
            [strong('Cost')],
            now.usd === undefined
              ? [quiet('not read yet')]
              : [quiet('app estimate'), seg(dollars(now.usd))],
          ),
        ],
      })
    } else {
      // With the plan's rate measured, a fifth column: the cost as a share of
      // one week's limit.
      const cell = rate === null ? COST_CELL : COST_CELL_5
      const line = (label: string, span: Stretch) =>
        table(
          label,
          [
            dollars(span.usd),
            stretch(span.activeMin),
            stretch(span.wallMin),
            hourly(span),
            ...(rate === null ? [] : [ofWeek(span.usd, rate)]),
          ],
          cell,
        )

      blocks.push({
        section: 2, isAside: true,
        rank: 0,
        lines: [
          table(
            'Cost',
            ['cost', 'active', 'wall', '/hour', ...(rate === null ? [] : ['%7d'])],
            cell,
            true,
          ),
          line('Today', spent.today),
        ],
      })

      // Since the weekly limit last reset: what this session has taken of
      // the week now running. Left out where it is today's line again.
      const cycle = spent.cycle ?? null
      const hasCycle = cycle !== null && Math.abs(cycle.usd - spent.today.usd) >= 0.005

      if (hasCycle) {
        blocks.push({
          section: 2, isAside: true,
          rank: 1,
          lines: [line('Cycle', cycle)],
        })
      }

      // The last seven days and the last twenty-eight, each only where it
      // says more than the line above it.
      const week = spent.week ?? null
      const month = spent.month ?? null
      const hasWeek =
        week !== null &&
        week.usd - spent.today.usd >= 0.005 &&
        !(hasCycle && Math.abs(week.usd - cycle.usd) < 0.005)
      const hasMonth = month !== null && week !== null && month.usd - week.usd >= 0.005

      if (hasWeek || hasMonth) {
        blocks.push({
          section: 2, isAside: true,
          rank: 2,
          lines: [
            ...(hasWeek ? [line('7 days', week)] : []),
            ...(hasMonth ? [line('28 days', month)] : []),
          ],
        })
      }

      blocks.push({
        section: 2, isAside: true,
        rank: 0,
        // An ellipsis while earlier transcripts are still being summed up.
        lines: [line((spent.pending ?? 0) > 0 ? 'All time…' : 'All time', spent.all)],
      })

      const lastTurn =
        lastUsd === null ? [] : [quiet('Last turn'), seg(dollars(lastUsd))]
      const estimate = now.usd === undefined ? [] : [quiet('App estimate'), seg(dollars(now.usd))]

      if (lastTurn.length > 0 || estimate.length > 0) {
        blocks.push({ section: 2, isAside: true, rank: 2, lines: [row(lastTurn, estimate)] })
      }

      if (spent.today.usd > 0) {
        const { usd, readUsd, writeUsd, outputUsd } = spent.today

        blocks.push({
          section: 2, isAside: true,
          rank: 4,
          lines: [
            row(
              [quiet('Today by kind')],
              [
                seg(
                  `read ${share(readUsd, usd)} · write ${share(writeUsd, usd)} · out ${share(outputUsd, usd)}`,
                ),
              ],
            ),
          ],
        })
      }
    }

    // Subagents: how many, what they cost and what part of the whole that is;
    // under today's line, the costliest of today by name. The names go first
    // on a short card, then the lines under them. Where they cost next to
    // nothing the names are left out, and the lines go before any other.
    const agents = spent?.agents ?? null

    if (spent !== null && agents !== null && agents.all.count > 0) {
      const part = (label: string, spend: AgentSpend, whole: number) =>
        table(label, [`${spend.count}`, dollars(spend.usd), share(spend.usd, whole)], AGENT_CELL)
      const head = table(
        agents.live > 0 ? `Agents · ${agents.live} at work` : 'Agents',
        ['count', 'cost', 'share'],
        AGENT_CELL,
        true,
      )
      const rest = [
        ...(agents.lastTurn !== null && agents.lastTurn.count > 0
          ? [
              part(
                e.props.isWorking ? 'This turn' : 'Last turn',
                agents.lastTurn,
                spent.lastTurnUsd ?? 0,
              ),
            ]
          : []),
        part((spent.pending ?? 0) > 0 ? 'All time…' : 'All time', agents.all, spent.all.usd),
      ]

      const isMinor =
        agents.today.usd < MINOR * spent.today.usd && agents.all.usd < MINOR * spent.all.usd

      if (isMinor) {
        blocks.push({
          section: 3,
          rank: 5,
          lines: [
            head,
            ...(agents.today.count > 0 ? [part('Today', agents.today, spent.today.usd)] : []),
            ...rest,
          ],
        })
      } else if (agents.today.count === 0) {
        blocks.push({ section: 3, rank: 2, lines: [head, ...rest] })
      } else {
        // A name takes what the two columns beside it leave of the card.
        const nameRoom = cardWidth - 4 - 2 * AGENT_CELL - 3
        const clip = (name: string) =>
          name.length <= nameRoom ? name : `${name.slice(0, nameRoom - 1).trimEnd()}…`

        blocks.push({
          section: 3,
          rank: 2,
          lines: [head, part('Today', agents.today, spent.today.usd)],
        })

        if (agents.top.length > 0) {
          blocks.push({
            section: 3,
            rank: 5,
            lines: agents.top.map(one =>
              table(`  ${clip(one.name)}`, [one.model, dollars(one.usd)], AGENT_CELL),
            ),
          })
        }

        blocks.push({ section: 3, rank: 3, lines: rest })
      }
    }

    // The plan's windows: how full each is, and how far this session's own
    // turns moved it today. For the weekly one that is today's cost at the
    // plan's rate where that is measured, which a rewind does not lose; the
    // tally of readings otherwise.
    const counted = await read($, plan)
    const isToday = counted !== null && counted.day === new Date().toDateString()
    const limits = now.limits ?? []

    if (limits.length > 0) {
      blocks.push({
        section: 4,
        rank: 1,
        lines: [
          table('Plan limits', ['used', 'here today'], PLAN_CELL, true),
          ...limits.map(limit =>
            table(
              LIMIT_NAMES[limit.kind] ?? limit.kind,
              [
                `${Math.round(limit.percentUsed)}%`,
                limit.kind === 'seven_day' && rate !== null && spent !== null
                  ? ofWeek(spent.today.usd, rate)
                  : `${(isToday ? (counted.points[limit.kind] ?? 0) : 0).toFixed(1)}%`,
              ],
              PLAN_CELL,
            ),
          ),
        ],
      })
    }

    // Fit the card to the room: blocks go by rank, and the hairlines between
    // sections are drawn only where there is still room for them.
    const height = (lines: CardLine[]) =>
      Math.ceil(
        lines.reduce(
          (rows, line) =>
            rows + (line.kind === 'rule' ? 0.5 : line.kind === 'chart' ? line.rows : 1),
          0,
        ),
      ) + 2
    const fit = (all: Block[]) => {
      const kept = [...all]
      const plain = () => kept.flatMap(block => block.lines)

      while (kept.length > 1 && height(plain()) > e.props.floatRows) {
        const worst = kept.reduce(
          (at, block, index) => (block.rank >= (kept[at]?.rank ?? 0) ? index : at),
          0,
        )
        kept.splice(worst, 1)
      }

      const ruled = kept.flatMap((block, index): CardLine[] =>
        index > 0 && kept[index - 1]?.section !== block.section
          ? [{ kind: 'rule' }, ...block.lines]
          : block.lines,
      )

      return {
        lines: height(ruled) <= e.props.floatRows ? ruled : plain(),
        isWhole: kept.length === all.length,
      }
    }

    // One column where everything fits or the room is narrow. Otherwise two:
    // the chart, with the costs under it, stands beside the context, the
    // cache, the subagents and the plan's limits, and each column drops by
    // rank what it still has no room for. The chart grows into rows the
    // second column has spare.
    const single = fit(blocks)
    const column = CARD - 4
    const wide = 2 * column + CARD_GAP + 4
    const detail = blocks.filter(block => block.isAside === true)
    const isSplit = !single.isWhole && detail.length > 0 && cardRoom >= wide
    const lines = isSplit ? fit(blocks.filter(block => block.isAside !== true)).lines : single.lines
    const beside = isSplit ? fit(detail).lines : null
    const spare =
      beside === null ? 0 : Math.max(0, Math.min(CHART_GROW, e.props.floatRows - height(beside)))
    const aside =
      beside === null
        ? null
        : beside.map(
            (line): CardLine =>
              line.kind === 'chart' ? { ...line, rows: line.rows + spare } : line,
          )
    // The last forty-eight hours, an hour a bar, the last day picked out and
    // each local midnight a hairline: a column of its own to the right, the
    // chart as tall as the card, where the room is wide enough for one and
    // at least two hours had a cost.
    const hours = spent?.hourly ?? null
    const hourPeak = hours === null ? 0 : Math.max(0, ...hours.bars)
    const baseWidth = isSplit ? wide : cardWidth
    const thirdColumn = Math.min(HOUR_COLUMN_MAX, thirdRoom - baseWidth - CARD_GAP)
    const hasHours =
      hours !== null &&
      hours.bars.filter(usd => usd >= 0.005).length >= 2 &&
      thirdColumn >= HOUR_COLUMN_MIN
    const shownWidth = baseWidth + (hasHours ? CARD_GAP + thirdColumn : 0)
    const cardRows = Math.max(height(lines), aside === null ? 0 : height(aside), hasHours ? 6 : 0)
    // A bar takes two thirds of its share of the width the axis leaves.
    const hourBar = Math.floor(((thirdColumn - 5) / 48) * 0.67 * 100) / 100
    // The hours stacked by model, where two or more had a cost; their key
    // stands under the daily chart where that is drawn stacked.
    const stacked =
      hours === null ? null : stackOf(hours.models ?? [], hours.stacks, hours.bars.length, hourPeak)
    const hasDailyKey = [lines, aside ?? []].some(column =>
      column.some(line => line.kind === 'chart' && line.stacks !== undefined),
    )
    const hourKey = stacked !== null && !hasDailyKey
    const third: CardLine[] | null =
      !hasHours || hours === null
        ? null
        : [
            {
              kind: 'chart',
              bars: hours.bars.map(usd => usd / hourPeak),
              recent: HOURS_RECENT,
              rows: cardRows - 3 - (hourKey ? 1 : 0),
              marks: hours.midnights,
              splits: [],
              barWidth: hourBar,
              markColor: 'subtle',
              peak: hourPeak,
              ...(stacked === null ? {} : { stacks: stacked }),
              labels: hours.bars.map((_, index) =>
                hourName(
                  new Date(
                    hours.first === undefined
                      ? Date.now() - (hours.bars.length - 1 - index) * 3_600_000
                      : (hours.first + index) * 3_600_000,
                  ),
                ),
              ),
            },
            row([quiet(`Hourly · ${hours.bars.length}h`)], [quiet('highest'), seg(dollars(hourPeak))]),
            ...(hourKey && stacked !== null ? [row(keyOf(stacked), [])] : []),
          ]
    // The card's region reaches as far left as the surface lets a float, the
    // card at its right end, so that the card can measure where it is cut.
    const reach = Math.max(shownWidth, e.props.floatColumns)
    const card: CardView = {
      width: shownWidth,
      lines,
      aside,
      third,
      thirdColumn: hasHours ? thirdColumn : 0,
      reach,
      room: seenRoom ?? thirdRoom,
      isMeasured: seenRoom !== undefined,
      column,
      gap: CARD_GAP,
      rows: cardRows - 2,
    }

    // The card stands above the prompt, its right edge on the cell's.
    return (
      <Box width={width} height={1}>
        {meter}
        <Box position="absolute" anchor="above" right={0}>
          <Client
            key="card"
            module="./card.tsx"
            props={card}
            width={reach}
            height={cardRows}
          />
        </Box>
      </Box>
    )
  })
}
