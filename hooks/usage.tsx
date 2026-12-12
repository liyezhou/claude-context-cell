import type { ClientModule, RenderChildren } from 'claude-code'

import type { UsageView } from '../types'

// The account pane's charts: one account's week. It runs on the surface so it
// hears the pointer. Resting on a chart names what is under it in the line
// below; a click on a day shows that day's hours; a click on a session picks
// it out in every chart, and a second click lets it go.
//
// Everything is laid out in whole rows from the top, so a point of the region
// maps back to what is drawn there: each part records its rectangle.

type Target = { kind: 'hour' | 'day' | 'slot' | 'session'; index: number }
type State = { hover: Target | null; day: number | null; focus: number | null }
type Region = Target & { x: number; y: number; w: number; h: number }

// Each session's colour, by its rank in the week; the rest share the last.
// They alternate warm and cool so neighbours in a stack stay apart.
// Picked for the dark pane; the light pane has deeper colours, and lighter
// greys and area. Set at each draw from the view.
const DARK = {
  palette: ['#60a5fa', '#fbbf24', '#a78bfa', '#34d399', '#f472b6', '#22d3ee', '#fb923c', '#a3e635'],
  other: '#71717a',
  muted: '#52525b',
  area: '#2f4d73',
}
const LIGHT = {
  palette: ['#2563eb', '#d97706', '#7c3aed', '#059669', '#db2777', '#0891b2', '#ea580c', '#65a30d'],
  other: '#a1a1aa',
  muted: '#d4d4d8',
  area: '#bfdbfe',
}
let PALETTE = DARK.palette
let OTHER = DARK.other
// The rest of a bar while one session is picked out.
let MUTED = DARK.muted
// This Mac's estimate in the cumulative chart, and the meter's line over it.
let AREA = DARK.area
const LINE = 'text'
const GRID = 'subtle'
const PACE = 'inactive'

// Rows of each chart, and the parts of a row the charts are drawn in.
const CUM_ROWS = 8
const BAR_ROWS = 6
const SUB = 8
// Sessions with a line of their own in the table.
const MAX_ROWS = 10
// The table's columns, in cells.
const SPARK = 12
const COST = 10
const SHARE = 8
// From this width the two bar charts stand side by side.
const SIDE_BY_SIDE = 100

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

const two = (n: number) => `${n}`.padStart(2, '0')
const dateOf = (ms: number) => {
  const at = new Date(ms)

  return `${DAYS[at.getDay()] ?? ''} ${at.getDate()} ${MONTHS[at.getMonth()] ?? ''}`
}
const timeOf = (ms: number) => {
  const at = new Date(ms)

  return `${two(at.getHours())}:${two(at.getMinutes())}`
}
const until = (ms: number) => {
  const minutes = Math.max(0, Math.round(ms / 60_000))
  const days = Math.floor(minutes / 1_440)
  const hours = Math.floor((minutes % 1_440) / 60)

  return days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`
}
const dollars = (usd: number) =>
  usd < 100 ? `$${usd.toFixed(2)}` : `$${Math.round(usd).toLocaleString('en-US')}`
const percent = (n: number) => `${n.toFixed(1)}%`
const fit = (text: string, width: number) =>
  width <= 0 ? '' : text.length <= width ? text : `${text.slice(0, Math.max(0, width - 1))}…`
const round = (n: number) => Math.round(n * 1000) / 1000
const sum = (values: number[]) => values.reduce((total, value) => total + (value ?? 0), 0)

// Round steps for a dollar axis, at least 1.5 rows apart, none above the peak.
const dollarTicks = (peak: number, rows: number) => {
  if (!(peak > 0) || rows < 1) {
    return []
  }

  const least = (1.5 * peak) / rows
  const scale = 10 ** Math.floor(Math.log10(least))
  const step = ([1, 2, 2.5, 5, 10].find(nice => nice * scale >= least) ?? 10) * scale
  const label = (usd: number) =>
    `$${step >= 1 && Number.isInteger(usd) ? usd : usd.toFixed(step >= 0.1 ? 1 : 2)}`

  return Array.from({ length: Math.floor(peak / step + 1e-9) }, (_, index) => {
    const usd = step * (index + 1)

    return { value: usd, label: label(Math.round(usd * 100) / 100) }
  })
}

// The top of the cumulative chart: a round share of the week above what is
// drawn, the whole week once it passes three quarters.
const topOf = (highest: number) =>
  [5, 10, 20, 25, 50, 75, 100].find(top => top >= highest * 1.15) ?? Math.ceil(highest / 25) * 25

const Usage: ClientModule<UsageView, State> = (view, surface) => {
  const { Box, Text } = surface.elements
  const look = view.isLight === true ? LIGHT : DARK
  PALETTE = look.palette
  OTHER = look.other
  MUTED = look.muted
  AREA = look.area
  const state: State = surface.state ?? { hover: null, day: null, focus: null }
  const width = Math.max(40, Math.floor(surface.columns > 0 ? surface.columns : view.columns))
  const { week } = view
  const rate = view.usdPerPoint
  const regions: Region[] = []
  const items: RenderChildren[] = []
  let y = 0

  // --- The week, hour by hour -----------------------------------------------
  const HOURS = 168
  const byHour: number[][] = Array.from({ length: HOURS }, () => [])
  const hourTotal: number[] = new Array<number>(HOURS).fill(0)

  for (const [hour, session, usd] of week.spend) {
    if (hour >= 0 && hour < HOURS) {
      const row = byHour[hour] as number[]

      row[session] = (row[session] ?? 0) + usd
      hourTotal[hour] = (hourTotal[hour] ?? 0) + usd
    }
  }

  const last = week.nowHour ?? HOURS - 1
  const readings = new Map(week.meter.map(([hour, value]) => [hour, value]))
  const lastReading = Math.max(-1, ...week.meter.map(([hour]) => hour))
  const meterAt: (number | null)[] = []
  const macAt: number[] = []
  const focusAt: number[] = []
  let carried: number | null = null
  let spent = 0
  let picked = 0

  for (let hour = 0; hour < HOURS; hour += 1) {
    carried = readings.get(hour) ?? carried
    meterAt.push(hour <= Math.min(last, lastReading) ? carried : null)
    spent += hourTotal[hour] ?? 0
    picked += state.focus === null ? 0 : ((byHour[hour] as number[])[state.focus] ?? 0)
    macAt.push(rate === null ? 0 : spent / rate)
    focusAt.push(rate === null ? 0 : picked / rate)
  }

  const meterEnd = lastReading >= 0 ? (readings.get(lastReading) ?? null) : null
  const macEnd = rate === null ? null : week.usd / rate
  const colorOf = (session: number) =>
    state.focus === null
      ? (PALETTE[session] ?? OTHER)
      : session === state.focus
        ? (PALETTE[session] ?? LINE)
        : MUTED
  const dayOf = (hour: number) =>
    week.days.findIndex(day => hour >= day.first && hour < day.first + day.count)
  const hourLabel = (hour: number) => {
    const day = week.days[dayOf(hour)]

    return day === undefined ? '' : `${day.label} ${two(hour - day.first)}:00`
  }

  const row = (left: RenderChildren, right: RenderChildren = null, height = 1) => {
    items.push(
      <Box flexDirection="row" width={width} height={height} justifyContent="space-between">
        {left}
        {right}
      </Box>,
    )
    y += height
  }
  const blank = (height = 1) => {
    items.push(<Box height={height} />)
    y += height
  }

  // --- Headline and the meter's bar ------------------------------------------
  {
    const left = view.isCurrent
      ? view.meterNow === null
        ? 'No meter reading yet this week'
        : `${percent(view.meterNow)} of the week used`
      : meterEnd === null
        ? 'No meter readings that week'
        : `Ended at ${percent(meterEnd)}`
    const right = view.isCurrent
      ? `resets ${dateOf(week.end)} ${timeOf(week.end)} · in ${until(week.end - view.now)}`
      : `${dateOf(week.start)} – ${dateOf(week.end)}, ${timeOf(week.end)}`

    row(
      <Text bold>{left}</Text>,
      <Text dimColor wrap="truncate-end">
        {fit(right, width - left.length - 2)}
      </Text>,
    )

    const meter = view.isCurrent ? view.meterNow : meterEnd
    // Where the meter went unread before the week ended, what this Mac had
    // spent by its last reading is what it is held against.
    const isCut = !view.isCurrent && meterEnd !== null && lastReading < HOURS - 3
    const macThen = isCut ? (macAt[lastReading] ?? null) : macEnd
    const filled = meter === null ? 0 : Math.max(0, Math.min(100, meter))
    const explained = macThen === null ? 0 : Math.max(0, Math.min(filled, macThen))

    items.push(
      <Box flexDirection="row" width={width} height={1} alignItems="center">
        <Box width={round((width * explained) / 100)} height={0.4} backgroundColor="suggestion" />
        <Box width={round((width * (filled - explained)) / 100)} height={0.4} backgroundColor="warning" />
        <Box flexGrow={1} height={0.4} backgroundColor={GRID} />
      </Box>,
    )
    y += 1

    const gap = meter === null || macThen === null || rate === null ? null : meter - macThen
    const by = isCut ? ' by then' : ''

    row(
      <Text dimColor>
        This Mac {dollars(week.usd)}
        {macEnd === null ? ' · no rate measured, so no share' : ` ≈ ${percent(macEnd)} of the week`}
      </Text>,
      gap === null ? null : (
        <Text dimColor>
          {gap >= 0
            ? `not explained by this Mac${by} ${percent(gap)}`
            : `counted here beyond the meter${by} ${percent(-gap)}`}
        </Text>
      ),
    )
    if (isCut) {
      row(
        <Text color="warning">
          The meter was last read {hourLabel(lastReading)}, when this Mac had spent{' '}
          {percent(macThen ?? 0)}; the rest of the week went unread.
        </Text>,
      )
    }
  }

  blank()

  // --- The cumulative chart --------------------------------------------------
  {
    const highest = Math.max(
      1,
      ...meterAt.map(value => value ?? 0),
      ...(rate === null ? [] : macAt.slice(0, last + 1)),
    )
    const top = topOf(highest)
    const quarter = top / 4
    const ticks = [1, 2, 3, 4].map(step => ({
      value: quarter * step,
      label: `${Number.isInteger(quarter * step) ? quarter * step : (quarter * step).toFixed(1)}%`,
    }))
    const axis = Math.max(...ticks.map(tick => tick.label.length)) + 1
    const plot = width - axis
    // A column for every STEP hours keeps the drawing small enough to send.
    const STEP = 2
    const count = HOURS / STEP
    const column = Math.floor((plot / count) * 1000) / 1000
    const hovered = state.hover?.kind === 'hour' ? state.hover.index : null

    const legend = [
      { mark: '━', color: LINE, text: 'meter' },
      ...(rate === null ? [] : [{ mark: '■', color: AREA, text: 'this Mac' }]),
      ...(state.focus === null || rate === null
        ? []
        : [
            {
              mark: '■',
              color: PALETTE[state.focus] ?? LINE,
              text: fit(week.sessions[state.focus]?.title ?? '', 24),
            },
          ]),
      { mark: '┈', color: PACE, text: 'even pace' },
    ]

    row(
      <Text bold>Use of the week, adding up</Text>,
      <Box flexDirection="row" gap={2}>
        {legend.map(entry => (
          <Text>
            <Text color={entry.color}>{entry.mark}</Text>
            <Text dimColor> {entry.text}</Text>
          </Text>
        ))}
      </Box>,
    )

    // The chart as shapes laid on a ground the size of the plot, in the
    // order they cover each other: gridlines, the crosshair, this Mac's
    // area (the picked session's inside it), the even pace, the meter's line.
    // A stretch that holds level is one shape, not one for each column.
    const shapes: RenderChildren[] = []
    const rows = (value: number) => Math.round((value / top) * CUM_ROWS * SUB) / SUB
    const plotWidth = round(column * count)
    const shape = (left: number, bottom: number, wide: number, tall: number, color: string) => {
      if (wide > 0.001 && tall > 0.001 && bottom < CUM_ROWS) {
        shapes.push(
          <Box
            position="absolute"
            left={round(left)}
            bottom={round(Math.max(0, bottom))}
            width={round(wide)}
            height={round(Math.min(tall, CUM_ROWS - Math.max(0, bottom)))}
            backgroundColor={color}
          />,
        )
      }
    }
    const spans = (heights: number[], color: string) => {
      let from = 0

      for (let index = 1; index <= heights.length; index += 1) {
        if (index === heights.length || heights[index] !== heights[from]) {
          shape(from * column, 0, (index - from) * column, heights[from] ?? 0, color)
          from = index
        }
      }
    }
    const endOf = (index: number) => Math.min(index * STEP + STEP - 1, last)

    for (const tick of ticks) {
      shape(0, rows(tick.value) - 0.03, plotWidth, 0.06, GRID)
    }
    if (hovered !== null) {
      shape(Math.floor(hovered / STEP) * column + column * 0.35, 0, column * 0.3, CUM_ROWS, GRID)
    }
    if (rate !== null) {
      spans(
        Array.from({ length: count }, (_, index) =>
          index * STEP <= last ? rows(macAt[endOf(index)] ?? 0) : 0,
        ),
        AREA,
      )
      if (state.focus !== null) {
        spans(
          Array.from({ length: count }, (_, index) =>
            index * STEP <= last ? rows(focusAt[endOf(index)] ?? 0) : 0,
          ),
          PALETTE[state.focus] ?? LINE,
        )
      }
    }
    for (let index = 1; index < count; index += 2) {
      shape(index * column + column * 0.2, rows(((index + 1) * STEP * 100) / HOURS) - 0.06, column * 0.6, 0.12, PACE)
    }

    // The meter as steps: flat stretches across, rises up the column's edge.
    const levels = Array.from({ length: count }, (_, index) => {
      const value = index * STEP <= last ? (meterAt[endOf(index)] ?? meterAt[index * STEP]) : null

      return value === null || value === undefined ? null : rows(value)
    })
    const THICK = 0.15
    let from = 0

    for (let index = 1; index <= count; index += 1) {
      if (index === count || levels[index] !== levels[from]) {
        const level = levels[from]

        if (level !== null && level !== undefined) {
          shape(from * column, level - THICK / 2, (index - from) * column, THICK, LINE)
        }
        const next = levels[index]

        if (index < count && level !== null && level !== undefined && next !== null && next !== undefined) {
          shape(index * column - 0.12, Math.min(level, next) - THICK / 2, 0.24, Math.abs(next - level) + THICK, LINE)
        }
        from = index
      }
    }

    // The axis: each tick's label level with its gridline, the top one held
    // inside the chart.
    const labels = []
    let used = 0

    for (const tick of [...ticks].reverse()) {
      const middle = Math.min(CUM_ROWS - 0.5, (tick.value / top) * CUM_ROWS)
      const from = CUM_ROWS - middle - 0.5

      if (from - used > 0.001) {
        labels.push(<Box height={from - used} />)
      }
      labels.push(
        <Box height={1} justifyContent="flex-end" paddingRight={1}>
          <Text dimColor>{tick.label}</Text>
        </Box>,
      )
      used = from + 1
    }

    items.push(
      <Box flexDirection="row" width={width} height={CUM_ROWS}>
        <Box width={axis} height={CUM_ROWS} flexDirection="column">
          {labels}
        </Box>
        <Box position="relative" width={plotWidth} height={CUM_ROWS}>
          {shapes}
        </Box>
      </Box>,
    )
    regions.push({ kind: 'hour', index: 0, x: axis, y, w: column * count, h: CUM_ROWS })
    y += CUM_ROWS

    // The days along the foot, each name at its first hour.
    items.push(
      <Box flexDirection="row" width={width} height={1}>
        <Box width={axis} />
        {week.days.map(day => {
          const from = Math.max(0, day.first)
          const to = Math.min(HOURS, day.first + day.count)
          const room = ((to - from) * column) / STEP

          return (
            <Box width={room} height={1} overflow="hidden">
              <Text dimColor wrap="truncate-end">
                {room >= day.label.length + 1 ? `╵${day.label}` : room >= 4 ? `╵${day.short}` : ''}
              </Text>
            </Box>
          )
        })}
      </Box>,
    )
    y += 1

    // What the pointer rests on; else where the week stands now.
    const at = hovered ?? (view.isCurrent ? last : Math.max(0, lastReading))
    const meter = meterAt[at]
    const parts = [
      meter === null || meter === undefined ? 'meter not read' : `meter ${percent(meter)}`,
      ...(rate === null ? [] : [`this Mac ${percent(macAt[at] ?? 0)}`]),
      ...(state.focus === null || rate === null
        ? []
        : [`${fit(week.sessions[state.focus]?.title ?? '', 20)} ${percent(focusAt[at] ?? 0)}`]),
      `even pace ${percent(((at + 1) / HOURS) * 100)}`,
    ]

    row(
      <Text bold={hovered !== null}>
        {hovered === null ? (view.isCurrent ? 'Now' : 'At the last reading') : hourLabel(at)}
      </Text>,
      <Text dimColor={hovered === null}>{parts.join('  ·  ')}</Text>,
    )
  }

  blank()

  // --- The bar charts: each day, and the hours of one --------------------------
  const dayTotals = week.days.map(day => {
    const parts: number[] = []

    for (let hour = Math.max(0, day.first); hour < Math.min(HOURS, day.first + day.count); hour += 1) {
      for (const [session, usd] of (byHour[hour] as number[]).entries()) {
        if (usd !== undefined) {
          parts[session] = (parts[session] ?? 0) + usd
        }
      }
    }

    return parts
  })
  const chosenDay = (() => {
    if (state.day !== null && state.day < week.days.length) {
      return state.day
    }
    if (week.nowHour !== null) {
      return Math.max(0, dayOf(week.nowHour))
    }

    const totals = dayTotals.map(parts => sum(parts))

    return Math.max(0, totals.indexOf(Math.max(...totals)))
  })()
  const day = week.days[chosenDay]
  const slots = day === undefined ? [] : Array.from({ length: day.count }, (_, index) => day.first + index)

  // One bar chart at (left, y): a title, the bars, their labels, a caption.
  const bars = (spec: {
    kind: 'day' | 'slot'
    left: number
    top: number
    width: number
    title: string
    values: number[][]
    labels: string[]
    every: number
    chosen: number | null
    idle: string
  }) => {
    const totals = spec.values.map(parts => sum(parts))
    const peak = Math.max(0, ...totals)
    const ticks = dollarTicks(peak, BAR_ROWS)
    const axis = ticks.length === 0 ? 0 : Math.max(...ticks.map(tick => tick.label.length)) + 1
    const slot = Math.floor(((spec.width - axis) / Math.max(1, spec.values.length)) * 1000) / 1000
    const bar = Math.min(slot * 0.72, 3)
    const hovered = state.hover?.kind === spec.kind ? state.hover.index : null

    // The bars as shapes on a ground the size of the plot: gridlines, a
    // hairline over the chosen and the pointed bar, then each bar's parts,
    // the picked session at the foot and the rest in rank order.
    const plotWidth = round(slot * spec.values.length)
    const rows = (usd: number) => (peak > 0 ? Math.round((usd / peak) * BAR_ROWS * SUB) / SUB : 0)
    const shapes: RenderChildren[] = []
    const shape = (left: number, bottom: number, wide: number, tall: number, color: string) => {
      if (wide > 0.001 && tall > 0.001) {
        shapes.push(
          <Box
            position="absolute"
            left={round(left)}
            bottom={round(Math.max(0, bottom))}
            width={round(wide)}
            height={round(Math.min(tall, BAR_ROWS - Math.max(0, bottom)))}
            backgroundColor={color}
          />,
        )
      }
    }

    for (const tick of ticks) {
      shape(0, rows(tick.value) - 0.03, plotWidth, 0.06, GRID)
    }
    for (const [index, parts] of spec.values.entries()) {
      const left = index * slot + (slot - bar) / 2
      const total = rows(totals[index] ?? 0)

      if (hovered === index || spec.chosen === index) {
        const thin = spec.chosen === index ? 0.14 : 0.08

        shape(index * slot + (slot - thin) / 2, total, thin, BAR_ROWS - total, GRID)
      }

      const order =
        state.focus === null
          ? parts.map((_, session) => session)
          : [state.focus, ...parts.map((_, session) => session).filter(session => session !== state.focus)]
      let running = 0

      for (const session of order) {
        const usd = parts[session] ?? 0

        if (usd > 0) {
          const from = rows(running)

          running += usd
          shape(left, from, bar, Math.max(rows(running) - from, from === 0 ? 1 / SUB : 0), colorOf(session))
        }
      }
    }

    const labels = []
    let used = 0

    for (const tick of [...ticks].reverse()) {
      const middle = Math.min(BAR_ROWS - 0.5, (tick.value / peak) * BAR_ROWS)
      const from = BAR_ROWS - middle - 0.5

      if (from - used > 0.001) {
        labels.push(<Box height={from - used} />)
      }
      labels.push(
        <Box height={1} justifyContent="flex-end" paddingRight={1}>
          <Text dimColor>{tick.label}</Text>
        </Box>,
      )
      used = from + 1
    }

    const pointed = hovered ?? spec.chosen
    const pointedParts =
      pointed === null
        ? []
        : (spec.values[pointed] ?? [])
            .map((usd, session) => ({ usd: usd ?? 0, session }))
            .filter(part => part.usd >= 0.005)
            .sort((a, b) => b.usd - a.usd)
            .slice(0, 4)
    const caption =
      hovered === null && spec.kind === 'day' ? null : pointed === null ? null : spec.labels[pointed]

    const block = (
      <Box flexDirection="column" width={spec.width}>
        <Box flexDirection="row" height={1} justifyContent="space-between">
          <Text bold>{spec.title}</Text>
          <Text dimColor>{dollars(sum(totals))}</Text>
        </Box>
        <Box flexDirection="row" height={BAR_ROWS}>
          {axis > 0 && (
            <Box width={axis} height={BAR_ROWS} flexDirection="column">
              {labels}
            </Box>
          )}
          <Box position="relative" width={plotWidth} height={BAR_ROWS}>
            {shapes}
          </Box>
        </Box>
        <Box flexDirection="row" height={1}>
          <Box width={axis} />
          {spec.values.map((_, index) => (
            <Box width={slot} height={1} justifyContent="center" overflow="hidden">
              <Text
                bold={index === spec.chosen || index === hovered}
                color={index === spec.chosen ? 'claude' : undefined}
                dimColor={index !== spec.chosen && index !== hovered}
              >
                {index % spec.every === 0 || index === spec.chosen || index === hovered
                  ? fit(spec.labels[index]?.split(' ')[0] ?? '', Math.floor(slot * spec.every))
                  : ''}
              </Text>
            </Box>
          ))}
        </Box>
        <Box flexDirection="row" height={1} justifyContent="space-between" overflow="hidden">
          {caption === null || caption === undefined ? (
            <Text dimColor>{spec.idle}</Text>
          ) : (
            <Text bold>
              {caption} · {dollars(totals[pointed ?? 0] ?? 0)}
            </Text>
          )}
          {caption !== null && caption !== undefined && pointedParts.length > 1 && (
            <Text>
              {pointedParts.map(part => (
                <Text>
                  <Text color={colorOf(part.session)}> ■</Text>
                  <Text dimColor>{dollars(part.usd)}</Text>
                </Text>
              ))}
            </Text>
          )}
        </Box>
      </Box>
    )

    regions.push({
      kind: spec.kind,
      index: 0,
      x: spec.left + axis,
      y: spec.top + 1,
      w: slot * spec.values.length,
      h: BAR_ROWS + 1,
    })

    return block
  }

  {
    const isSide = width >= SIDE_BY_SIDE
    const dayWidth = isSide ? Math.floor(width * 0.36) : width
    const hourWidth = isSide ? width - dayWidth - 4 : width
    const blockRows = BAR_ROWS + 3
    const daily = bars({
      kind: 'day',
      left: 0,
      top: y,
      width: dayWidth,
      title: 'Each day',
      values: dayTotals,
      labels: week.days.map(one => one.label),
      every: 1,
      chosen: chosenDay,
      idle: 'Click a day for its hours',
    })
    const hourTop = isSide ? y : y + blockRows + 1
    const hourLeft = isSide ? dayWidth + 4 : 0
    const hourly = bars({
      kind: 'slot',
      left: hourLeft,
      top: hourTop,
      width: hourWidth,
      title: day === undefined ? 'Hours' : `Hours of ${day.label}`,
      values: slots.map(hour => (hour >= 0 && hour < HOURS ? (byHour[hour] as number[]) : [])),
      labels: slots.map((hour, index) => `${two(index)}:00${hour < 0 || hour >= HOURS ? ' (outside the week)' : ''}`),
      every: (hourWidth - 6) / Math.max(1, slots.length) >= 2.6 ? 3 : 6,
      chosen: null,
      idle:
        slots.length === 0
          ? ''
          : (() => {
              const totals = slots.map(hour => (hour >= 0 && hour < HOURS ? (hourTotal[hour] ?? 0) : 0))
              const most = Math.max(...totals)

              return most > 0 ? `Busiest ${two(totals.indexOf(most))}:00 · ${dollars(most)}` : 'Nothing spent'
            })(),
    })

    if (isSide) {
      items.push(
        <Box flexDirection="row" width={width} height={blockRows} gap={4}>
          {daily}
          {hourly}
        </Box>,
      )
      y += blockRows
    } else {
      items.push(daily)
      y += blockRows
      blank()
      items.push(hourly)
      y += blockRows
    }
  }

  blank()

  // --- The sessions ----------------------------------------------------------
  {
    const sessions = week.sessions
    const shown = sessions.slice(0, MAX_ROWS)
    const rest = sessions.slice(MAX_ROWS)
    const most = Math.max(0.01, ...sessions.map(session => session.usd))
    const hovered = state.hover?.kind === 'session' ? state.hover.index : null
    const line = (spec: {
      swatch: string | null
      label: string
      spark: number | null
      color: string
      cost: string
      share: string
      isStrong?: boolean
      isQuiet?: boolean
    }) => (
      <Box flexDirection="row" width={width} height={1}>
        <Box width={2}>
          <Text color={spec.swatch ?? undefined}>{spec.swatch === null ? '' : '■'}</Text>
        </Box>
        <Box flexGrow={1} overflow="hidden">
          <Text bold={spec.isStrong} dimColor={spec.isQuiet} wrap="truncate-end">
            {fit(spec.label, width - 2 - SPARK - COST - SHARE - 1)}
          </Text>
        </Box>
        <Box width={SPARK} height={1} alignItems="center">
          {spec.spark !== null && (
            <Box width={Math.max(0.12, spec.spark * (SPARK - 1))} height={0.35} backgroundColor={spec.color} />
          )}
        </Box>
        <Box width={COST} justifyContent="flex-end">
          <Text dimColor={spec.isQuiet}>{spec.cost}</Text>
        </Box>
        <Box width={SHARE} justifyContent="flex-end">
          <Text bold={spec.isStrong} dimColor={spec.isQuiet}>
            {spec.share}
          </Text>
        </Box>
      </Box>
    )

    items.push(
      line({ swatch: null, label: 'Session', spark: null, color: GRID, cost: 'cost', share: 'of week', isQuiet: true }),
    )
    y += 1
    regions.push({ kind: 'session', index: 0, x: 0, y, w: width, h: shown.length })
    for (const [index, session] of shown.entries()) {
      const isPicked = state.focus === index
      const title = session.isAssumed ? 'Other runs in these sessions’ folders' : session.title

      items.push(
        line({
          swatch: colorOf(index),
          label: `${title}${session.isCurrent ? ' (this session)' : ''}`,
          spark: session.usd / most,
          color: colorOf(index),
          cost: dollars(session.usd),
          share: session.points === null ? '' : percent(session.points),
          isStrong: isPicked || hovered === index || session.isCurrent,
          isQuiet: state.focus !== null && !isPicked && hovered !== index,
        }),
      )
      y += 1
    }
    if (rest.length > 0) {
      const usd = sum(rest.map(session => session.usd))

      items.push(
        line({
          swatch: state.focus === null ? OTHER : MUTED,
          label: `${rest.length} smaller sessions`,
          spark: null,
          color: OTHER,
          cost: dollars(usd),
          share: rate === null ? '' : percent(usd / rate),
          isQuiet: true,
        }),
      )
      y += 1
    }
    items.push(
      line({
        swatch: null,
        label: 'Sessions on this Mac',
        spark: null,
        color: GRID,
        cost: dollars(week.usd),
        share: macEnd === null ? '' : percent(macEnd),
        isStrong: true,
      }),
    )
    y += 1
    row(
      <Text dimColor>
        {state.focus === null
          ? 'Click a session to pick it out in the charts.'
          : 'Click it again, or another, to change what is picked out.'}
      </Text>,
    )
  }

  // --- The pointer -----------------------------------------------------------
  const targetAt = (x: number, at: number): Target | null => {
    for (const region of regions) {
      if (x >= region.x && x < region.x + region.w && at >= region.y && at < region.y + region.h) {
        if (region.kind === 'session') {
          return { kind: 'session', index: Math.floor(at - region.y) }
        }

        const count =
          region.kind === 'hour' ? HOURS : region.kind === 'day' ? week.days.length : slots.length
        const index = Math.floor(((x - region.x) / region.w) * count)

        return index >= 0 && index < count ? { kind: region.kind, index } : null
      }
    }

    return null
  }

  surface.onPointer(event => {
    const now: State = surface.state ?? { hover: null, day: null, focus: null }
    const target =
      event.type === 'leave' ? null : targetAt(event.fine?.x ?? event.x + 0.5, event.fine?.y ?? event.y + 0.5)

    if (event.type === 'down' && event.button === 'left' && target !== null) {
      if (target.kind === 'day') {
        surface.setState({ ...now, day: target.index, hover: target })
      } else if (target.kind === 'session') {
        surface.setState({ ...now, focus: now.focus === target.index ? null : target.index, hover: target })
      } else if (target.kind === 'hour') {
        const picked = dayOf(target.index)

        surface.setState({ ...now, day: picked >= 0 ? picked : now.day, hover: target })
      }

      return
    }

    const isSame =
      target === now.hover ||
      (target !== null && now.hover !== null && target.kind === now.hover.kind && target.index === now.hover.index)

    if (!isSame) {
      surface.setState({ ...now, hover: target })
    }
  })

  return (
    <Box flexDirection="column" width={width} height={y}>
      {items}
    </Box>
  )
}

export default Usage
