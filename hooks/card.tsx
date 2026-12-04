import type { ClientModule } from 'claude-code'

import type { CardLine, CardView, Seg } from '../types'

// The card a click on the meter opens. It runs on the surface so that it hears
// the pointer: a click anywhere on it asks the hooks module to close it, and
// a pointer resting on a bar of a chart names the bar under the chart.

// A bar of the chart and a reset's hairline, in cells.
const BAR = 1.3
const MARK = 0.12

// The axis's labels: multiples of a round step, at least TICK_ROWS rows
// apart, none above the tallest bar. Each has a dashed line across the chart,
// a dash to a bar's slot, behind the bars.
const TICK_ROWS = 1.5
const DASH = 0.06

// The frame clock, about sixty a second: a measure of the room is sent once it
// has held still this many frames (the window has stopped changing), and the
// third column slides to a new width over this many.
const FRAME_MS = 16
const SETTLE_FRAMES = 24
const SLIDE_FRAMES = 14

type Hover = { column: number; line: number; index: number }

// shown: the third column's width as drawn; from, to, frame: the slide it is
// in, done once frame reaches SLIDE_FRAMES.
type State = { hover: Hover | null; shown: number; from: number; to: number; frame: number }

// What the frame clock reads: the latest props, the measure waiting to settle,
// and the third column last drawn, kept to slide it out.
let latest: CardView | undefined
let pending: { room: number; frames: number } | undefined
let lastThird: { lines: CardLine[]; width: number } | undefined

const ticksOf = (peak: number, rows: number) => {
  if (!(peak > 0) || rows < 1) {
    return []
  }

  const least = (TICK_ROWS * peak) / rows
  const scale = 10 ** Math.floor(Math.log10(least))
  const step = ([1, 2, 2.5, 5, 10].find(nice => nice * scale >= least) ?? 10) * scale
  const label = (usd: number) =>
    `$${step >= 1 ? Math.round(usd) : usd.toFixed(step >= 0.1 ? 1 : 2)}`

  return Array.from({ length: Math.floor(peak / step + 1e-9) }, (_, index) => {
    const usd = step * (index + 1)

    return { at: (usd / peak) * rows, label: label(usd) }
  })
}

const heightOf = (line: CardLine) =>
  line.kind === 'rule' ? 0.5 : line.kind === 'chart' ? line.rows : 1

// A chart's measure in a column `width` wide: its axis, and each bar's slot.
const shapeOf = (line: CardLine & { kind: 'chart' }, width: number) => {
  const ticks = line.peak === undefined ? [] : ticksOf(line.peak, line.rows)
  const axis = Math.max(0, ...ticks.map(tick => tick.label.length))
  const inset = axis === 0 ? 0 : axis + 1
  const marks = line.marks.filter(at => at >= 0 && at <= line.bars.length).length
  const slot =
    Math.floor(((width - inset - marks * MARK) / Math.max(1, line.bars.length)) * 100) / 100

  return { ticks, axis, inset, slot: Math.max(0.1, slot) }
}

const usdText = (usd: number) => `$${usd < 100 ? usd.toFixed(2) : Math.round(usd)}`

const Card: ClientModule<CardView, State> = (view, surface) => {
  const { Box, Text } = surface.elements
  const target = view.third === null ? 0 : view.thirdColumn

  latest = view
  if (view.third !== null) {
    lastThird = { lines: view.third, width: view.thirdColumn }
  }

  // The frame clock, started once: it sends a measure that has settled and
  // moves the third column's slide on.
  if (surface.state === undefined) {
    surface.setState({ hover: null, shown: target, from: target, to: target, frame: SLIDE_FRAMES })
    surface.every(FRAME_MS, () => {
      const state = surface.state
      const now = latest

      if (state === undefined || now === undefined) {
        return
      }

      if (pending !== undefined) {
        pending.frames += 1
        if (pending.frames >= SETTLE_FRAMES) {
          surface.post({ room: pending.room })
          pending = undefined
        }
      }

      const to = now.third === null ? 0 : now.thirdColumn

      if (to !== state.to) {
        if (surface.isMotionReduced) {
          surface.setState({ ...state, shown: to, from: to, to, frame: SLIDE_FRAMES })
        } else {
          surface.setState({ ...state, from: state.shown, to, frame: 0 })
        }
      } else if (state.frame < SLIDE_FRAMES) {
        const frame = state.frame + 1
        const t = frame / SLIDE_FRAMES
        const eased = 1 - (1 - t) ** 3

        surface.setState({ ...state, frame, shown: state.from + (state.to - state.from) * eased })
      }
    })
  }

  const state = surface.state
  const hover = state?.hover ?? null
  const shown = state?.shown ?? target

  // Where the region is cut on the left (the sidebar, the pane's edge): the
  // columns the card can be seen in, sent to the hooks module once the
  // measure has held still, where it differs from what the card was laid
  // out to. Before the first layout, nothing. A region cut nowhere is
  // reported only to correct an earlier measure: a surface that names no
  // shapes leaves the guess standing. A measure narrower than a column (the
  // card drawn off screen) is not sent.
  if (surface.columns > 0) {
    const cuts = surface.beneath
      .filter(
        shape => shape.kind === 'interface' && shape.x <= 0.5 && shape.rows >= surface.rows / 2,
      )
      .map(shape => shape.x + shape.columns)
    const seen = Math.floor(surface.columns - Math.max(0, ...cuts))

    if (seen !== view.room && seen >= 50 && (cuts.length > 0 || view.isMeasured)) {
      if (pending?.room !== seen) {
        pending = { room: seen, frames: 0 }
      }
    } else {
      pending = undefined
    }
  }

  // The columns side by side: the first, the aside, and the third as far as
  // its slide has come.
  const thirdLines = view.third ?? lastThird?.lines ?? null
  const thirdInner = view.third !== null ? view.thirdColumn : lastThird?.width ?? 0
  const hasThird = thirdLines !== null && shown > 0.05
  const isPlain = view.aside === null && !hasThird
  const base = view.width - (view.third === null ? 0 : view.gap + view.thirdColumn)
  const width = base + (hasThird ? view.gap + shown : 0)
  const columns: { lines: CardLine[]; width: number; inner: number }[] = [
    { lines: view.lines, width: isPlain ? view.width - 4 : view.column, inner: 0 },
    ...(view.aside === null ? [] : [{ lines: view.aside, width: view.column, inner: 0 }]),
    ...(hasThird && thirdLines !== null ? [{ lines: thirdLines, width: shown, inner: thirdInner }] : []),
  ].map(column => ({ ...column, inner: column.inner || column.width }))

  // Which bar of which chart a point of the region is over, if any.
  const barAt = (x: number, y: number): Hover | null => {
    let left = view.reach - width + 2

    for (const [at, column] of columns.entries()) {
      if (x >= left && x < left + column.width) {
        let top = 1

        for (const [index, line] of column.lines.entries()) {
          const rows = heightOf(line)

          if (line.kind === 'chart' && y >= top && y < top + rows) {
            const shape = shapeOf(line, column.inner)
            const bar = Math.floor((x - left - shape.inset) / shape.slot)

            return bar >= 0 && bar < line.bars.length ? { column: at, line: index, index: bar } : null
          }
          top += rows
        }

        return null
      }
      left += column.width + view.gap
    }

    return null
  }

  surface.onPointer(event => {
    if (event.type === 'down' && event.button === 'left') {
      surface.post({ close: true })

      return
    }

    const now = surface.state

    if (now === undefined) {
      return
    }

    const next = event.type === 'leave' ? null : barAt(event.fine?.x ?? event.x + 0.5, event.fine?.y ?? event.y + 0.5)
    const isSame =
      next === now.hover ||
      (next !== null &&
        now.hover !== null &&
        next.column === now.hover.column &&
        next.line === now.hover.line &&
        next.index === now.hover.index)

    if (!isSame) {
      surface.setState({ ...now, hover: next })
    }
  })

  const run = (seg: Seg) => (
    <Text color={seg.tone ?? undefined} dimColor={seg.isDim} bold={seg.isBold}>
      {seg.text}
    </Text>
  )

  // An upright hairline the height of the chart: a reset of the weekly limit.
  // The hourly chart's hairlines are each local midnight, in a quieter colour.
  const mark = (rows: number, color = 'warning') => (
    <Box width={MARK} height={rows} backgroundColor={color} />
  )

  // One bar in its slot, the axis's dashes above it; a bar with nothing
  // spent keeps a trace. A stacked bar is its parts, the first at the foot,
  // each in its own colour (all in one where `color` overrides them).
  const slotOf = (
    part: number,
    rows: number,
    barWidth: number,
    slot: number,
    color: string,
    ticks: { at: number }[],
    stack?: { parts: number[]; colors: string[]; isPlain: boolean },
  ) => {
    const tall = Math.max(0.06, part * rows)
    const items = []
    let cursor = 0

    for (const tick of [...ticks].reverse()) {
      if (tick.at > tall + DASH) {
        const y = rows - tick.at - DASH / 2

        if (y - cursor > 0.001) {
          items.push(<Box height={y - cursor} />)
        }
        items.push(<Box width={slot * 0.5} height={DASH} backgroundColor="inactive" />)
        cursor = y + DASH
      }
    }
    if (rows - tall - cursor > 0.001) {
      items.push(<Box height={rows - tall - cursor} />)
    }
    const pieces = (stack?.parts ?? [])
      .map((piece, index) => ({ tall: piece * rows, color: stack?.colors[index] ?? color }))
      .filter(piece => piece.tall > 0.001)

    if (stack === undefined || stack.isPlain || pieces.length === 0 || part * rows < 0.06) {
      items.push(<Box width={barWidth} height={tall} backgroundColor={color} />)
    } else {
      items.push(
        <Box width={barWidth} height={tall} flexDirection="column">
          {[...pieces].reverse().map(piece => (
            <Box width={barWidth} height={piece.tall} backgroundColor={piece.color} />
          ))}
        </Box>,
      )
    }

    return (
      <Box width={slot} height={rows} flexDirection="column" alignItems="center">
        {items}
      </Box>
    )
  }

  const draw = (line: CardLine, width: number, hovered: number | null) => {
    if (line.kind === 'rule') {
      return (
        <Box height={0.5} alignItems="center">
          <Box width="100%" height={0.06} backgroundColor="subtle" />
        </Box>
      )
    }

    if (line.kind === 'bar') {
      return (
        <Box height={1} alignItems="center">
          <Box width="100%" height={line.thickness} backgroundColor="subtle">
            <Box width={`${line.percent}%`} height={line.thickness} backgroundColor={line.color} />
          </Box>
        </Box>
      )
    }

    // Bars stand on the foot of the chart, each in a slot of its own, the
    // axis's labels to the left.
    if (line.kind === 'chart') {
      const tone = line.markColor ?? 'warning'
      const shape = shapeOf(line, width)
      const barWidth = Math.min(line.barWidth ?? BAR, shape.slot * 0.85)

      // Each label a row tall, centred on its height where the chart has
      // room, stacked up from the foot with the gaps between them.
      const placed: { label: string; below: number }[] = []
      let top = 0
      for (const tick of shape.ticks) {
        const foot = Math.min(Math.max(top, tick.at - 0.5), line.rows - 1)
        placed.push({ label: tick.label, below: foot - top })
        top = foot + 1
      }

      const labels =
        shape.axis === 0 ? null : (
          <Box width={shape.axis} height={line.rows} flexDirection="column" justifyContent="flex-end">
            {[...placed].reverse().flatMap(one => [
              <Box height={1} justifyContent="flex-end">
                <Text dimColor>{one.label}</Text>
              </Box>,
              ...(one.below > 0.01 ? [<Box height={one.below} />] : []),
            ])}
          </Box>
        )

      return (
        <Box flexDirection="row" gap={shape.axis === 0 ? 0 : 1}>
          {labels}
          <Box height={line.rows} flexDirection="row" alignItems="flex-end">
            {line.bars.flatMap((part, index) => {
              const color =
                index === hovered
                  ? 'text'
                  : index >= line.bars.length - line.recent
                    ? 'suggestion'
                    : 'subtle'
              const split = line.splits.find(one => one.day === index)

              // The day the limit reset is two slim bars, the hairline between
              // them at the reset: what the day cost before it and after it.
              return [
                ...(line.marks.includes(index) ? [mark(line.rows, tone)] : []),
                split === undefined ? (
                  slotOf(
                    part,
                    line.rows,
                    barWidth,
                    shape.slot,
                    color,
                    shape.ticks,
                    line.stacks === undefined
                      ? undefined
                      : {
                          parts: line.stacks.parts[index] ?? [],
                          colors: line.stacks.colors,
                          isPlain: index === hovered,
                        },
                  )
                ) : (
                  <Box width={shape.slot} height={line.rows} flexDirection="row" justifyContent="center" alignItems="flex-end">
                    <Box width={barWidth} height={line.rows} flexDirection="row" alignItems="flex-end">
                      <Box width={(barWidth - MARK) / 2} height={Math.max(0.06, split.before * line.rows)} backgroundColor={color} />
                      {mark(line.rows)}
                      <Box width={(barWidth - MARK) / 2} height={Math.max(0.06, split.after * line.rows)} backgroundColor={color} />
                    </Box>
                  </Box>
                ),
              ]
            })}
            {line.marks.includes(line.bars.length) ? mark(line.rows, tone) : null}
          </Box>
        </Box>
      )
    }

    if (line.kind === 'row') {
      return (
        <Box flexDirection="row" justifyContent="space-between">
          <Box flexDirection="row" gap={1}>
            {line.left.map(run)}
          </Box>
          <Box flexDirection="row" gap={1}>
            {line.right.map(run)}
          </Box>
        </Box>
      )
    }

    // A table row: the head names the columns in a quiet voice under a bold
    // heading; the rest carry a quiet label and plain figures.
    return (
      <Box flexDirection="row">
        <Box flexGrow={1}>
          <Text bold={line.isHead} dimColor={!line.isHead}>
            {line.label}
          </Text>
        </Box>
        {line.cells.map(cell => (
          <Box width={line.cell} justifyContent="flex-end">
            <Text dimColor={line.isHead}>{cell}</Text>
          </Box>
        ))}
      </Box>
    )
  }

  // A column's lines; under a chart with a bar pointed at, the caption names
  // that bar and what it cost, and a stacked chart's key what each part cost.
  const drawColumn = (lines: CardLine[], width: number, at: number) =>
    lines.map((line, index) => {
      const chart = index > 0 ? lines[index - 1] : undefined

      if (
        hover !== null &&
        hover.column === at &&
        hover.line === index - 1 &&
        chart !== undefined &&
        chart.kind === 'chart' &&
        line.kind === 'row'
      ) {
        const peak = chart.peak ?? 0
        const usd = (chart.bars[hover.index] ?? 0) * peak
        const stack = chart.stacks
        const parts =
          stack === undefined
            ? []
            : (stack.parts[hover.index] ?? []).flatMap((part, model) =>
                part * peak < 0.005
                  ? []
                  : [
                      {
                        text: `■${usdText(part * peak)}`,
                        tone: stack.colors[model] ?? null,
                        isDim: false,
                        isBold: false,
                      },
                    ],
              )

        return draw(
          {
            kind: 'row',
            left: [{ text: chart.labels?.[hover.index] ?? '', tone: null, isDim: false, isBold: true }],
            right: [
              ...(parts.length > 1 ? parts : []),
              { text: usdText(usd), tone: null, isDim: false, isBold: true },
            ],
          },
          width,
          null,
        )
      }

      return draw(
        line,
        width,
        hover !== null && hover.column === at && hover.line === index ? hover.index : null,
      )
    })

  // A ground of its own, so the transcript does not show through; the rest of
  // the region is blank and passes the pointer on.
  return (
    <Box width={view.reach} flexDirection="row" justifyContent="flex-end">
      <Box
        width={width}
        flexDirection="column"
        borderStyle="round"
        borderColor="subtle"
        backgroundColor="inverseText"
        paddingX={1}
      >
        {isPlain ? (
          drawColumn(view.lines, view.width - 4, 0)
        ) : (
          <Box flexDirection="row">
            {columns.flatMap((column, index) => [
              ...(index > 0
                ? [
                    <Box width={view.gap} height={view.rows} justifyContent="center">
                      <Box width={0.06} height={view.rows} backgroundColor="subtle" />
                    </Box>,
                  ]
                : []),
              <Box width={column.width} overflow="hidden" flexDirection="column">
                <Box width={column.inner} flexDirection="column">
                  {drawColumn(column.lines, column.inner, index)}
                </Box>
              </Box>,
            ])}
          </Box>
        )}
      </Box>
    </Box>
  )
}

export default Card
