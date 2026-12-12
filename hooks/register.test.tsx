import type { SessionInfo } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { begin, tally } from './plan'

const CELL = {
  plugin: 'context-cell',
  component: 'BesidePrompt',
  props: { maxColumns: 30, floatRows: 30, floatColumns: 80, isWorking: false, view: {} },
} as const

const METER = { in: 'meter' } as const
const CARD = { in: 'card' } as const

const NOW = 10_000_000
const STORED = {
  tokens: 162_600,
  limit: 300_000,
  free: 103_400,
  usd: 120.4,
  cacheExpiresAt: NOW + 42 * 60_000 + 5_000,
  cacheTtl: '1h',
  missCauses: ['ttl_expired_1h'],
  limits: [
    { kind: 'five_hour', percentUsed: 23.4 },
    { kind: 'seven_day', percentUsed: 41 },
  ],
}

// What the helper printed, and the same as the mod stores it.
const TAKEN = 1_800_000_000_000
const REPORT = {
  now: TAKEN,
  lastCompactAt: TAKEN - 10 * 60_000,
  today: {
    usd: 22.49,
    activeMin: 102.4,
    wallMin: 125,
    readUsd: 5.62,
    writeUsd: 11.25,
    outputUsd: 5.62,
  },
  all: {
    usd: 150.67,
    activeMin: 478.6,
    wallMin: 105_112.9,
    readUsd: 30,
    writeUsd: 90,
    outputUsd: 30,
  },
  lastTurnUsd: 1.4426,
  growthPerTurn: 12_816,
  missKinds: { compaction: 2 },
  oddMiss: null,
  usdPerPoint: null,
  agents: null,
  write5mPerMTok: 10,
  write1hPerMTok: 16,
  warmPrefix: 44_000,
  pending: 0,
  week: null,
  cycle: null,
  window: null,
  month: null,
  daily: [],
  resets: [],
  hourly: null,
  dailyBy: null,
}
const { now: takenAt, ...figures } = REPORT
const STATS = { at: NOW, takenAt, ...figures }

const PLAN = {
  day: new Date().toDateString(),
  points: { five_hour: 4.2, seven_day: 1.3 },
  last: { five_hour: 23.4, seven_day: 41 },
  lastAt: 1,
  turnAt: 1,
}

// The session's state, by key.
const state =
  (
    fill: unknown,
    isOpen: boolean,
    stats: unknown = null,
    plan: unknown = null,
    seen = 0,
    fault: string | null = null,
  ) =>
  (_: unknown, e: { key: string }) => ({
    value: {
      value:
        e.key === 'open'
          ? isOpen
          : e.key === 'stats'
            ? stats
            : e.key === 'plan'
              ? plan
              : e.key === 'seen'
                ? seen
                : e.key === 'fault'
                  ? fault
                  : fill,
      version: 1,
    },
  })

test('the meter draws the count, the cache countdown and the cost', async ($, on) => {
  on('state.get', state(STORED, false))
  on('clock.now', () => ({ value: NOW }))

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...CELL, surface })

    // Rejects where the surface refuses the tree.
    await ui.drawn()
    await ui.drawn(METER)

    expect((await ui.find({ ...METER, type: 'Text', text: /\// }))?.text).toBe('163/300')
    expect((await ui.find({ ...METER, type: 'Text', text: /m$/ }))?.text).toBe('42m')
    expect((await ui.find({ ...METER, type: 'Text', text: /\$/ }))?.text).toBe('$120')
    await ui.unmount()
  }
})

test('with the transcript read, the cost is today’s against today’s working time', async ($, on) => {
  on('state.get', state(STORED, false, STATS))
  on('clock.now', () => ({ value: NOW }))

  // Twenty-eight cells: one row, with no room for more than the cost.
  const ui = await $.ui.mount({
    ...CELL,
    surface: 'desktop',
    props: { ...CELL.props, maxColumns: 28 },
  })
  await ui.drawn(METER)
  expect((await ui.find({ ...METER, type: 'Text', text: /\$/ }))?.text).toBe('$22/1.7h')
  await ui.unmount()

  // A gutter too narrow for both keeps the cost alone.
  const narrow = await $.ui.mount({
    ...CELL,
    surface: 'desktop',
    props: { ...CELL.props, maxColumns: 13 },
  })
  expect((await narrow.find({ ...METER, type: 'Text', text: /\$/ }))?.text).toBe('$22')
  await narrow.unmount()
})

test('an expired cache reads cold, and a running turn shows its whole life', async ($, on) => {
  on('state.get', state({ ...STORED, cacheExpiresAt: NOW - 1 }, false))
  on('clock.now', () => ({ value: NOW }))

  const idle = await $.ui.mount({ ...CELL, surface: 'desktop' })
  expect((await idle.find({ ...METER, type: 'Text', text: /cold/ }))?.text).toBe('cold')
  await idle.unmount()

  const busy = await $.ui.mount({
    ...CELL,
    surface: 'desktop',
    props: { ...CELL.props, isWorking: true },
  })
  expect((await busy.find({ ...METER, type: 'Text', text: /^1h$/ }))?.text).toBe('1h')
  await busy.unmount()
})

test('a running turn keeps what the countdown read as its message was sent', async ($, on) => {
  let stored = STORED
  let clock = NOW
  on('state.get', (_: unknown, e: { key: string }) => ({
    value: { value: e.key === 'fill' ? stored : e.key === 'open' ? true : null, version: 1 },
  }))
  on('clock.now', () => ({ value: clock }))
  on('prompt.submit', (_: unknown, e: { text: string }) => ({ text: e.text }))

  const busy = { ...CELL, surface: 'desktop', props: { ...CELL.props, isWorking: true } } as const
  const cacheOf = async (ui: { find: (query: object) => Promise<{ text?: string } | undefined> }) =>
    (await ui.find({ ...METER, type: 'Text', text: /^(\d+m|<1m|cold|1h)$/ }))?.text

  // Sent with 42 minutes left: the turn renews the cache, the reading stays.
  await $.prompt.submit({ text: 'hello', wait: false, origin: { kind: 'composer' } })
  stored = { ...STORED, cacheExpiresAt: NOW + 60 * 60_000 }
  const first = await $.ui.mount(busy)
  expect(await cacheOf(first)).toBe('42m')
  expect((await first.find({ ...CARD, type: 'Text', text: /^sent with$/ }))?.text).toBe('sent with')

  // A second message sent while the turn runs leaves the first one's reading.
  await $.prompt.submit({ text: 'and another', wait: false, origin: { kind: 'composer' } })
  await first.redraw()
  expect(await cacheOf(first)).toBe('42m')
  await first.unmount()

  // The reply is back: the countdown runs again, from the renewed cache.
  const idle = await $.ui.mount({ ...CELL, surface: 'desktop' })
  expect(await cacheOf(idle)).toBe('60m')
  await idle.unmount()

  // Sent after the cache expired: cold until the reply is back.
  stored = { ...STORED, cacheExpiresAt: NOW - 1 }
  await $.prompt.submit({ text: 'late', wait: false, origin: { kind: 'composer' } })
  stored = { ...STORED, cacheExpiresAt: NOW + 60 * 60_000 }
  const late = await $.ui.mount(busy)
  expect(await cacheOf(late)).toBe('cold')
  expect((await late.find({ ...CARD, type: 'Text', text: /^sent cold$/ }))?.text).toBe('sent cold')
  await late.unmount()
  await (await $.ui.mount({ ...CELL, surface: 'desktop' })).unmount()

  // A message no turn came of: its reading is dropped, and the next turn
  // shows the cache's whole life.
  await $.prompt.submit({ text: '/local', wait: false, origin: { kind: 'composer' } })
  clock = NOW + 31_000
  await (await $.ui.mount({ ...CELL, surface: 'desktop' })).unmount()
  const next = await $.ui.mount(busy)
  expect(await cacheOf(next)).toBe('1h')
  await next.unmount()
  await (await $.ui.mount({ ...CELL, surface: 'desktop' })).unmount()
})

test('a narrow gutter stacks two rows, and a narrower one keeps the count alone', async ($, on) => {
  on('state.get', state(STORED, false))
  on('clock.now', () => ({ value: NOW }))

  const two = await $.ui.mount({
    ...CELL,
    surface: 'desktop',
    props: { ...CELL.props, maxColumns: 14 },
  })
  expect((await two.find({ ...METER, type: 'Text', text: /\// }))?.text).toBe('163/300')
  expect((await two.find({ ...METER, type: 'Text', text: /\$/ }))?.text).toBe('$120')
  await two.unmount()

  const one = await $.ui.mount({
    ...CELL,
    surface: 'desktop',
    props: { ...CELL.props, maxColumns: 8 },
  })
  expect((await one.find({ ...METER, type: 'Text', text: /\// }))?.text).toBe('163/300')
  expect(await one.find({ ...METER, type: 'Text', text: /\$/ })).toBeUndefined()
  await one.unmount()
})

test('a wide gutter adds the turns left and the last turn’s cost, the turns going first', async ($, on) => {
  on('state.get', state(STORED, false, STATS, PLAN))
  on('clock.now', () => ({ value: NOW }))

  // Thirty-seven cells and more: bar, count, turns left, cache, cost, last turn.
  const wide = await $.ui.mount({
    ...CELL,
    surface: 'desktop',
    props: { ...CELL.props, maxColumns: 42 },
  })
  const texts = (await wide.findAll({ ...METER, type: 'Text' })).map(found => found.text)
  expect(texts).toEqual(['163/300', '~8', '⏱', '42m', '$22/1.7h', '↩', '$1.44'])
  expect((await wide.find({ type: 'Client', key: 'meter' }))?.props).toMatchObject({
    width: 37,
    height: 1,
  })
  await wide.unmount()

  // Thirty-six: the last turn's cost stays, the turns left give way.
  const less = await $.ui.mount({
    ...CELL,
    surface: 'desktop',
    props: { ...CELL.props, maxColumns: 36 },
  })
  expect((await less.find({ ...METER, type: 'Text', text: /^\$1/ }))?.text).toBe('$1.44')
  expect(await less.find({ ...METER, type: 'Text', text: /^~/ })).toBeUndefined()
  expect((await less.find({ type: 'Client', key: 'meter' }))?.props).toMatchObject({ width: 34 })
  await less.unmount()

  // Thirty: today's cost loses its hours so that the last turn's cost fits;
  // the turns left, which would have fitted alone, stay out.
  const tight = await $.ui.mount({
    ...CELL,
    surface: 'desktop',
    props: { ...CELL.props, maxColumns: 30 },
  })
  expect((await tight.findAll({ ...METER, type: 'Text' })).map(found => found.text)).toEqual([
    '163/300',
    '⏱',
    '42m',
    '$22',
    '↩',
    '$1.44',
  ])
  expect((await tight.find({ type: 'Client', key: 'meter' }))?.props).toMatchObject({ width: 29 })
  await tight.unmount()

  // Twenty-eight: neither fits, and the row is as it was.
  const bare = await $.ui.mount({
    ...CELL,
    surface: 'desktop',
    props: { ...CELL.props, maxColumns: 28 },
  })
  expect((await bare.findAll({ ...METER, type: 'Text' })).map(found => found.text)).toEqual([
    '163/300',
    '⏱',
    '42m',
    '$22/1.7h',
  ])
  await bare.unmount()
})

test('with two turns or fewer left, the figure turns to the warning color', async ($, on) => {
  on('state.get', state({ ...STORED, free: 30_000 }, false, STATS, PLAN))
  on('clock.now', () => ({ value: NOW }))

  const near = await $.ui.mount({
    ...CELL,
    surface: 'desktop',
    props: { ...CELL.props, maxColumns: 42 },
  })
  expect((await near.find({ ...METER, type: 'Text', text: /^~/ }))?.props).toMatchObject({
    color: 'warning',
  })
  expect((await near.find({ ...METER, type: 'Text', text: /^~/ }))?.text).toBe('~2')
  await near.unmount()
})

test('the desktop paints a ground under the whole meter, so its gaps hear a click', async ($, on) => {
  on('state.get', state(STORED, false))
  on('clock.now', () => ({ value: NOW }))

  // Two rows of fourteen cells.
  const desktop = await $.ui.mount({
    ...CELL,
    surface: 'desktop',
    props: { ...CELL.props, maxColumns: 14 },
  })
  const region = (await desktop.find({ type: 'Client', key: 'meter' }))?.props
  expect(region).toMatchObject({ height: 2 })
  expect((await desktop.find({ ...METER, key: 'ground' }))?.props).toMatchObject({
    width: region?.width,
    height: 2,
    backgroundColor: '#00000003',
  })
  await desktop.unmount()

  const terminal = await $.ui.mount({ ...CELL, surface: 'terminal' })
  expect((await terminal.find({ ...METER, key: 'ground' }))?.props.backgroundColor).toBeUndefined()
  await terminal.unmount()
})

test('the narrowest gutter keeps an upright bar, with the percent where it fits', async ($, on) => {
  const written: unknown[] = []
  on('state.get', state(STORED, false))
  on('state.set', (_, e) => {
    written.push(e.value)

    return { value: { isSet: true as const, version: 2 } }
  })
  on('clock.now', () => ({ value: NOW }))

  for (const surface of ['terminal', 'desktop'] as const) {
    // Six cells: the bar and "54%".
    const six = await $.ui.mount({
      ...CELL,
      surface,
      props: { ...CELL.props, maxColumns: 6 },
    })
    await six.drawn()
    await six.drawn(METER)
    expect((await six.find({ type: 'Client', key: 'meter' }))?.props).toMatchObject({
      width: 5,
      height: 1,
    })
    expect((await six.find({ ...METER, key: 'filled' }))?.props).toMatchObject({
      width: 1,
      height: 0.542,
      backgroundColor: 'suggestion',
    })
    expect((await six.find({ ...METER, type: 'Text' }))?.text).toBe('54%')
    await six.unmount()

    // One cell: the bar alone, and a click on it still opens the card.
    const one = await $.ui.mount({
      ...CELL,
      surface,
      props: { ...CELL.props, maxColumns: 1 },
    })
    await one.drawn(METER)
    expect((await one.find({ type: 'Client', key: 'meter' }))?.props).toMatchObject({ width: 1 })
    expect(await one.find({ ...METER, key: 'pillar' })).toBeDefined()
    expect(await one.find({ ...METER, type: 'Text' })).toBeUndefined()
    written.length = 0
    await one.pointer({ ...METER, type: 'down', x: 0, y: 0, button: 'left' })
    expect(written[0]).toBe(true)
    await one.unmount()
  }

  // No cell to spare: nothing is drawn.
  const none = await $.ui.mount({
    ...CELL,
    surface: 'desktop',
    props: { ...CELL.props, maxColumns: 0 },
  })
  expect(await none.find({ type: 'Client' })).toBeUndefined()
  await none.unmount()
})

test('a click on the meter opens the card and reads the transcript afresh', async ($, on) => {
  const written: unknown[] = []
  const ran: (readonly string[])[] = []
  on('state.get', state(STORED, false))
  on('state.set', (_, e) => {
    written.push(e.value)

    return { value: { isSet: true as const, version: 2 } }
  })
  on('clock.now', () => ({ value: NOW }))
  // The harness has no session of its own to describe.
  on('session.info', () => ({
    value: { transcriptPath: '/sessions/one.jsonl' } as SessionInfo,
  }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: '/mods/context-cell' } }))
  on('process.run', (_, e) => {
    // The light-or-dark check is not the reader.
    if (e.argv[0] !== 'defaults') ran.push(e.argv)

    return {
      value: {
        exitCode: 0,
        stdout: JSON.stringify(REPORT),
        stderr: '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    }
  })

  const closed = await $.ui.mount({ ...CELL, surface: 'desktop' })
  await closed.pointer({ ...METER, type: 'down', x: 2, y: 0, button: 'left' })
  expect(written).toEqual([true, STATS])
  expect(ran[0]?.slice(0, 2)).toEqual(['python3', '/mods/context-cell/scripts/stats.py'])
  await closed.unmount()
})

test('a click on the card closes it', async ($, on) => {
  const written: unknown[] = []
  on('state.get', state(STORED, true, STATS, PLAN))
  on('state.set', (_, e) => {
    written.push(e.value)

    return { value: { isSet: true as const, version: 2 } }
  })
  on('clock.now', () => ({ value: NOW }))

  const shown = await $.ui.mount({ ...CELL, surface: 'desktop' })
  await shown.pointer({ ...CARD, type: 'down', x: 5, y: 3, button: 'left' })
  // The card closes, and what it showed is marked as seen.
  expect(written[0]).toBe(false)
  expect(typeof written[1]).toBe('number')
  expect(written).toHaveLength(2)
  await shown.unmount()
})

test('the open card draws its four sections', async ($, on) => {
  on('state.get', state(STORED, true, STATS, PLAN))
  on('clock.now', () => ({ value: NOW }))

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...CELL, surface })
    const has = async (text: RegExp) => (await ui.find({ ...CARD, type: 'Text', text }))?.text

    await ui.drawn()
    await ui.drawn(CARD)

    // Context
    expect(await has(/% used/)).toBe('54% used')
    expect(await has(/ \/ /)).toBe('162.6K / 300K')
    expect(await has(/ago$/)).toBe('10m ago')
    expect(await has(/turns$/)).toBe('~8 turns')
    expect(await has(/^103/)).toBe('103.4K')

    // Cache
    expect(await has(/^42m$/)).toBe('42m')
    expect(await has(/^Misses/)).toBe('Misses today')
    expect(await has(/^compaction$/)).toBe('compaction')

    // Cost: today's row, then the whole life's
    expect(await has(/^\$22\.49$/)).toBe('$22.49')
    expect(await has(/^1h42m$/)).toBe('1h42m')
    expect(await has(/^2h05m$/)).toBe('2h05m')
    expect(await has(/^\$13\.18$/)).toBe('$13.18')
    expect(await has(/^\$151$/)).toBe('$151')
    expect(await has(/^73d$/)).toBe('73d')
    expect(await has(/^\$1\.44$/)).toBe('$1.44')
    expect(await has(/^\$120$/)).toBe('$120')
    expect(await has(/^read /)).toBe('read 25% · write 50% · out 25%')

    // Plan limits
    expect(await has(/^23%$/)).toBe('23%')
    expect(await has(/^4\.2%$/)).toBe('4.2%')
    expect(await has(/^1\.3%$/)).toBe('1.3%')
    expect(await has(/^\+/)).toBeUndefined()

    expect(await has(/Click|running total|while warm/)).toBeUndefined()
    await ui.unmount()
  }
})

test('a cold cache is priced: what the next message pays to write it again', async ($, on) => {
  const cold = { ...STORED, cacheExpiresAt: NOW - 1 }
  let stats: unknown = STATS
  on('state.get', (_, e) => state(cold, true, stats, PLAN)(_, e))
  on('clock.now', () => ({ value: NOW }))

  // 162,600 tokens less the 44,000 still cached, at $16 a million.
  const ui = await $.ui.mount({ ...CELL, surface: 'desktop' })
  await ui.drawn(CARD)
  expect((await ui.find({ ...CARD, type: 'Text', text: /^~\$/ }))?.text).toBe('~$1.90')
  await ui.unmount()

  // Where the cache has never missed, nothing is known to stay cached.
  stats = { ...STATS, warmPrefix: null }
  const brief = await $.ui.mount({ ...CELL, surface: 'desktop' })
  await brief.drawn(CARD)
  expect((await brief.find({ ...CARD, type: 'Text', text: /^~\$/ }))?.text).toBe('~$2.60')
  await brief.unmount()

  // No price until the transcript has been read.
  stats = null
  const unread = await $.ui.mount({ ...CELL, surface: 'desktop' })
  await unread.drawn(CARD)
  expect((await unread.find({ ...CARD, type: 'Text', text: /^cold$/ }))?.text).toBe('cold')
  expect(await unread.find({ ...CARD, type: 'Text', text: /^~\$/ })).toBeUndefined()
  await unread.unmount()
})

test('while earlier transcripts are being summed up, the whole life is marked unfinished', async ($, on) => {
  on('state.get', state(STORED, true, { ...STATS, pending: 3 }, PLAN))
  on('clock.now', () => ({ value: NOW }))

  const ui = await $.ui.mount({ ...CELL, surface: 'desktop' })
  await ui.drawn(CARD)
  expect((await ui.find({ ...CARD, type: 'Text', text: /^All time/ }))?.text).toBe('All time…')
  await ui.unmount()
})

test('the last seven and twenty-eight days stand between today and all time, over a chart', async ($, on) => {
  const daily = Array.from({ length: 28 }, (_, day) => (day % 4 === 0 ? 0 : day * 2))
  const past = {
    ...STATS,
    week: { usd: 96.3, activeMin: 610, wallMin: 9_000 },
    month: { usd: 140.02, activeMin: 2_400, wallMin: 39_000 },
    daily,
  }
  on('state.get', state(STORED, true, past, PLAN))
  on('clock.now', () => ({ value: NOW }))

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...CELL, surface })
    const has = async (text: RegExp) => (await ui.find({ ...CARD, type: 'Text', text }))?.text
    await ui.drawn(CARD)
    expect(await has(/^7 days$/)).toBe('7 days')
    expect(await has(/^\$96\.30$/)).toBe('$96.30')
    expect(await has(/^10h$/)).toBe('10h')
    expect(await has(/^28 days$/)).toBe('28 days')
    expect(await has(/^\$140$/)).toBe('$140')
    expect(await has(/^Daily cost/)).toBe('Daily cost · 28 days')
    expect(await has(/^\$54\.00$/)).toBe('$54.00')
    // No reset is known: the caption names none.
    expect(await has(/^reset$/)).toBeUndefined()
    // The chart stands above the costs.
    const texts = (await ui.findAll({ ...CARD, type: 'Text' })).map(text => text.text)
    expect(texts.indexOf('Daily cost · 28 days')).toBeGreaterThan(-1)
    expect(texts.indexOf('Daily cost · 28 days')).toBeLessThan(texts.indexOf('Cost'))
    await ui.unmount()
  }
})

test('resets of the weekly limit are marked on the chart and named under it', async ($, on) => {
  const marked = {
    ...STATS,
    daily: Array.from({ length: 28 }, (_, day) => day + 1),
    resets: [
      { day: 6, isLate: true },
      { day: 13, isLate: false },
      { day: 27, isLate: true },
    ],
  }
  on('state.get', state(STORED, true, marked, PLAN))
  on('clock.now', () => ({ value: NOW }))

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...CELL, surface })
    await ui.drawn()
    await ui.drawn(CARD)
    expect(await ui.find({ ...CARD, type: 'Text', text: /^reset$/ })).toBeUndefined()
    // Twenty-eight bars and three hairlines, one of them after the last bar.
    const boxes = await ui.findAll({ ...CARD, type: 'Box' })
    expect(boxes.filter(box => box.props?.backgroundColor === 'warning')).toHaveLength(3)
    // A bar is as wide as its slot allows, up to 1.3 cells.
    expect(
      boxes.filter(
        box =>
          box.props?.backgroundColor === 'subtle' &&
          typeof box.props.width === 'number' &&
          box.props.width >= 1 &&
          box.props.width <= 1.3,
      ),
    ).toHaveLength(21)
    await ui.unmount()
  }
})

test('a pointer resting on a bar names its day and cost under the chart', async ($, on) => {
  const days = {
    ...STATS,
    daily: Array.from({ length: 28 }, (_, day) => day + 1),
    dailyBy: {
      models: ['fable', 'opus'],
      stacks: Array.from({ length: 28 }, (_, day) => [day / 2 + 0.5, day / 2 + 0.5]),
    },
  }
  on('state.get', state(STORED, true, days, PLAN))
  on('clock.now', () => ({ value: NOW }))

  const ui = await $.ui.mount({ ...CELL, surface: 'desktop' })
  await ui.drawn()
  await ui.drawn(CARD)
  const caption = async () =>
    (await ui.findAll({ ...CARD, type: 'Text' })).map(text => text.text).filter(text => /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) /.test(text))

  // Down the right of the card until a row lands on the chart: the card is
  // fifty cells wide at the right end of an eighty-cell region.
  let named: string[] = []
  for (let y = 1; y < 30 && named.length === 0; y += 0.5) {
    await ui.pointer({ ...CARD, type: 'move', x: 77, y })
    named = await caption()
  }
  expect(named).toHaveLength(1)
  expect(named[0]).toMatch(/^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d+ [A-Z][a-z]{2}$/)
  expect(await ui.find({ ...CARD, type: 'Text', text: /^\$2[0-9]\.00$/ })).toBeDefined()
  expect(await ui.find({ ...CARD, type: 'Text', text: /^Daily cost/ })).toBeUndefined()
  // The day's bar is stacked by model, and the caption names each part.
  const parts = (await ui.findAll({ ...CARD, type: 'Text' }))
    .map(text => text.text)
    .filter(text => text.startsWith('■$'))
  expect(parts).toHaveLength(2)
  expect(parts[0]).toBe(parts[1])

  // Leaving the card puts the caption back, the key under it.
  await ui.pointer({ ...CARD, type: 'leave', x: 77, y: 0 })
  expect(await caption()).toHaveLength(0)
  expect((await ui.find({ ...CARD, type: 'Text', text: /^Daily cost/ }))?.text).toBe('Daily cost · 28 days')
  expect((await ui.findAll({ ...CARD, type: 'Text' })).map(text => text.text)).toEqual(
    expect.arrayContaining(['fable', 'opus']),
  )
  await ui.unmount()
})

test('the colour-blind option swaps the model colours', { options: { colorBlindSafe: true } }, async ($, on) => {
  const hours = {
    ...STATS,
    hourly: {
      bars: Array.from({ length: 48 }, (_, hour) => (hour % 5 === 0 ? hour / 10 : 0)),
      midnights: [],
      models: ['fable', 'opus'],
      stacks: Array.from({ length: 48 }, (_, hour) =>
        hour % 5 === 0 ? [hour / 20, hour / 20] : [0, 0],
      ),
    },
  }
  on('state.get', state(STORED, true, hours, PLAN))
  on('clock.now', () => ({ value: NOW }))

  const ui = await $.ui.mount({
    ...CELL,
    surface: 'desktop',
    props: { ...CELL.props, floatRows: 14, floatColumns: 202 },
  })
  await ui.drawn()
  await ui.drawn(CARD)
  const boxes = await ui.findAll({ ...CARD, type: 'Box' })
  expect(boxes.filter(box => box.props?.backgroundColor === '#8838a8')).toHaveLength(9)
  expect(boxes.filter(box => box.props?.backgroundColor === '#a78bfa')).toHaveLength(0)
  await ui.unmount()
})

test('a wide room adds the last forty-eight hours as a column of their own', async ($, on) => {
  const hours = {
    ...STATS,
    hourly: {
      bars: Array.from({ length: 48 }, (_, hour) => (hour % 5 === 0 ? hour / 10 : 0)),
      midnights: [10, 34],
      models: ['fable', 'opus'],
      stacks: Array.from({ length: 48 }, (_, hour) =>
        hour % 5 === 0 ? [hour / 20, hour / 20] : [0, 0],
      ),
    },
  }
  on('state.get', state(STORED, true, hours, PLAN))
  on('clock.now', () => ({ value: NOW }))

  for (const [columns, isShown] of [[202, true], [80, false]] as const) {
    const ui = await $.ui.mount({
      ...CELL,
      surface: 'desktop',
      props: { ...CELL.props, floatRows: 14, floatColumns: columns },
    })
    await ui.drawn()
    await ui.drawn(CARD)
    const caption = await ui.find({ ...CARD, type: 'Text', text: /^Hourly · 48h$/ })
    expect(caption !== undefined).toBe(isShown)
    if (isShown) {
      const boxes = await ui.findAll({ ...CARD, type: 'Box' })
      // Forty-eight bars, the last twenty-four picked out, and two midnights.
      const isHourBar = (box: { props?: Record<string, unknown> }) =>
        typeof box.props?.width === 'number' &&
        box.props.width > 0.2 &&
        box.props.width < 1 &&
        (box.props.backgroundColor === 'subtle' || box.props.backgroundColor === 'suggestion') &&
        box.props.height === 0.06
      // Thirty-nine hours with nothing spent keep a trace, the last day's
      // picked out; the nine that cost something are stacked.
      expect(boxes.filter(isHourBar)).toHaveLength(39)
      expect(
        boxes.filter(box => isHourBar(box) && box.props?.backgroundColor === 'suggestion'),
      ).toHaveLength(19)
      // The axis is labelled in round dollars, none above the highest hour.
      const texts = (await ui.findAll({ ...CARD, type: 'Text' })).map(text => text.text)
      expect(texts).toContain('$2')
      expect(texts).not.toContain('$5')
      expect(
        boxes.filter(box => box.props?.width === 0.12 && box.props?.backgroundColor === 'subtle'),
      ).toHaveLength(2)
      // Each hour is stacked by model, with a key under the caption.
      expect(boxes.filter(box => box.props?.backgroundColor === '#a78bfa')).toHaveLength(9)
      expect(boxes.filter(box => box.props?.backgroundColor === '#60a5fa')).toHaveLength(9)
      expect(texts).toContain('fable')
      expect(texts).toContain('opus')
      // The highest hour, 4.5 dollars, is named.
      expect(await ui.find({ ...CARD, type: 'Text', text: /^\$4\.50$/ })).toBeDefined()
    }
    await ui.unmount()
  }
})

test('the day the weekly limit reset is cut in two at the reset', async ($, on) => {
  // Day 13 cost 14 dollars, 3.5 of them before the reset; the highest day 28.
  const cut = {
    ...STATS,
    daily: Array.from({ length: 28 }, (_, day) => day + 1),
    resets: [
      { day: 6, isLate: true },
      { day: 13, isLate: false, before: 3.5 },
    ],
  }
  on('state.get', state(STORED, true, cut, PLAN))
  on('clock.now', () => ({ value: NOW }))

  const ui = await $.ui.mount({ ...CELL, surface: 'desktop' })
  await ui.drawn()
  await ui.drawn(CARD)
  const boxes = await ui.findAll({ ...CARD, type: 'Box' })
  const marks = boxes.filter(box => box.props?.backgroundColor === 'warning')
  const slim = boxes.filter(
    box =>
      (box.props?.backgroundColor === 'subtle' || box.props?.backgroundColor === 'suggestion') &&
      typeof box.props.width === 'number' &&
      box.props.width > 0.2 &&
      box.props.width < 0.9,
  )

  // One hairline beside a whole bar, one between the two parts of day 13.
  expect(marks).toHaveLength(2)
  expect(slim).toHaveLength(2)
  // An eighth of the chart's two rows before the reset, three eighths after.
  expect(slim.map(box => box.props?.height)).toEqual([0.25, 0.75])
  await ui.unmount()
})

test('before the first response the count stands against the last logged window', async ($, on) => {
  // An engine just started names the model's own window, a million tokens.
  const fresh = { ...STORED, limit: 1_000_000, free: 803_400 }
  on('clock.now', () => ({ value: NOW }))
  on('state.get', state(fresh, true, { ...STATS, window: 400_000 }, PLAN))

  const ui = await $.ui.mount({ ...CELL, surface: 'desktop' })
  await ui.drawn()
  await ui.drawn(CARD)
  expect((await ui.find({ ...METER, type: 'Text', text: /\// }))?.text).toBe('163/400')
  // The room left is counted against it too: 803.4K less the 600K that
  // the smaller window takes away.
  expect((await ui.find({ ...CARD, type: 'Text', text: /^203\.4K$/ }))?.text).toBe('203.4K')
  await ui.unmount()
})

test('with no turn logged the count stands against the window the engine names', async ($, on) => {
  on('clock.now', () => ({ value: NOW }))
  on('state.get', state({ ...STORED, limit: 1_000_000 }, false, { ...STATS, window: null }, PLAN))

  const ui = await $.ui.mount({ ...CELL, surface: 'desktop' })
  await ui.drawn()
  expect((await ui.find({ ...METER, type: 'Text', text: /\// }))?.text).toBe('163/1000')
  await ui.unmount()
})

test('the cost since the weekly limit reset stands above the seven days', async ($, on) => {
  const past = {
    ...STATS,
    cycle: { usd: 61.2, activeMin: 300, wallMin: 4_000 },
    week: { usd: 96.3, activeMin: 610, wallMin: 9_000 },
    month: { usd: 140.02, activeMin: 2_400, wallMin: 39_000 },
  }
  on('state.get', state(STORED, true, past, PLAN))
  on('clock.now', () => ({ value: NOW }))

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...CELL, surface })
    await ui.drawn(CARD)
    const texts = (await ui.findAll({ ...CARD, type: 'Text' })).map(text => text.text)
    expect(texts).toContain('$61.20')
    expect(texts.indexOf('Today')).toBeLessThan(texts.indexOf('Cycle'))
    expect(texts.indexOf('Cycle')).toBeLessThan(texts.indexOf('7 days'))
    await ui.unmount()
  }
})

test('a cycle that is today again, or the seven days again, is said once', async ($, on) => {
  on('clock.now', () => ({ value: NOW }))

  // The limit reset before this session's first day: the cycle is the week.
  const young = {
    ...STATS,
    cycle: { usd: 96.3, activeMin: 610, wallMin: 9_000 },
    week: { usd: 96.3, activeMin: 610, wallMin: 9_000 },
  }
  on('state.get', state(STORED, true, young, PLAN))
  const first = await $.ui.mount({ ...CELL, surface: 'desktop' })
  await first.drawn(CARD)
  expect((await first.find({ ...CARD, type: 'Text', text: /^Cycle$/ }))?.text).toBe('Cycle')
  expect(await first.find({ ...CARD, type: 'Text', text: /^7 days$/ })).toBeUndefined()
  await first.unmount()
})

test('a stretch that says no more than the line above it is left out', async ($, on) => {
  const young = {
    ...STATS,
    cycle: { usd: 22.49, activeMin: 102.4, wallMin: 125 },
    week: { usd: 22.49, activeMin: 102.4, wallMin: 125 },
    month: { usd: 22.49, activeMin: 102.4, wallMin: 125 },
    daily: [...Array.from({ length: 27 }, () => 0), 22.49],
  }
  on('state.get', state(STORED, true, young, PLAN))
  on('clock.now', () => ({ value: NOW }))

  const ui = await $.ui.mount({ ...CELL, surface: 'desktop' })
  await ui.drawn(CARD)
  expect(await ui.find({ ...CARD, type: 'Text', text: /^Cycle$/ })).toBeUndefined()
  expect(await ui.find({ ...CARD, type: 'Text', text: /^7 days$/ })).toBeUndefined()
  expect(await ui.find({ ...CARD, type: 'Text', text: /^28 days$/ })).toBeUndefined()
  expect(await ui.find({ ...CARD, type: 'Text', text: /^Daily cost/ })).toBeUndefined()
  await ui.unmount()
})

test('a card too tall for the room stands in two columns where the room is wide', async ($, on) => {
  const daily = Array.from({ length: 28 }, (_, day) => day * 2)
  const full = {
    ...STATS,
    agents: CREW,
    week: { usd: 96.3, activeMin: 610, wallMin: 9_000 },
    month: { usd: 140.02, activeMin: 2_400, wallMin: 39_000 },
    daily,
  }
  let columns = 140
  on('state.get', state(STORED, true, full, PLAN))
  on('clock.now', () => ({ value: NOW }))

  // Sixteen rows and a wide pane: nothing is dropped.
  const wide = await $.ui.mount({
    ...CELL,
    surface: 'desktop',
    props: { ...CELL.props, floatRows: 16, floatColumns: columns },
  })
  const has = async (text: RegExp) => (await wide.find({ ...CARD, type: 'Text', text }))?.text
  await wide.drawn()
  await wide.drawn(CARD)
  expect(await has(/^Plan limits$/)).toBe('Plan limits')
  expect(await has(/^28 days$/)).toBe('28 days')
  expect(await has(/^Daily cost/)).toBe('Daily cost · 28 days')
  expect(await has(/^Agents/)).toBe('Agents · 2 at work')
  expect(await has(/parser/)).toBe('  B compare both parser outp…')
  expect(await has(/^read /)).toBe('read 25% · write 50% · out 25%')
  await wide.unmount()

  // The same rows in a narrow pane: one column, the detail dropped.
  columns = 80
  const narrow = await $.ui.mount({
    ...CELL,
    surface: 'desktop',
    props: { ...CELL.props, floatRows: 16, floatColumns: columns },
  })
  await narrow.drawn(CARD)
  expect(await narrow.find({ ...CARD, type: 'Text', text: /^Daily cost/ })).toBeUndefined()
  expect((await narrow.find({ ...CARD, type: 'Text', text: /^Plan limits$/ }))?.text).toBe(
    'Plan limits',
  )
  await narrow.unmount()
})

test('several causes of a miss are counted each', async ($, on) => {
  const mixed = { ...STATS, missKinds: { compaction: 2, 'model changed': 1, expired: 1 } }
  on('state.get', state(STORED, true, mixed, PLAN))
  on('clock.now', () => ({ value: NOW }))

  const ui = await $.ui.mount({ ...CELL, surface: 'desktop' })
  expect((await ui.find({ ...CARD, type: 'Text', text: /compaction/ }))?.text).toBe(
    'compaction 2, model changed 1',
  )
  await ui.unmount()
})

test('the open card keeps to what the app knows until the transcript is read', async ($, on) => {
  on('state.get', state(STORED, true))
  on('clock.now', () => ({ value: NOW }))

  const ui = await $.ui.mount({ ...CELL, surface: 'desktop' })
  await ui.drawn(CARD)
  expect((await ui.find({ ...CARD, type: 'Text', text: /K$/ }))?.text).toBe('162.6K / 300K')
  expect(await ui.find({ ...CARD, type: 'Text', text: /Today/ })).toBeUndefined()
  expect((await ui.find({ ...CARD, type: 'Text', text: /^expired/ }))?.text).toBe(
    'expired after 1h',
  )
  expect((await ui.find({ ...CARD, type: 'Text', text: /^0\.0%$/ }))?.text).toBe('0.0%')
  await ui.unmount()
})

test('a short float drops the least needed lines first', async ($, on) => {
  on('state.get', state(STORED, true, STATS, PLAN))
  on('clock.now', () => ({ value: NOW }))

  // Fourteen rows: all but the split by kind.
  const some = await $.ui.mount({
    ...CELL,
    surface: 'desktop',
    props: { ...CELL.props, floatRows: 14 },
  })
  const kept = async (text: RegExp) => (await some.find({ ...CARD, type: 'Text', text }))?.text
  await some.drawn(CARD)
  expect(await kept(/^read /)).toBeUndefined()
  expect(await kept(/^Last turn$/)).toBe('Last turn')
  expect(await kept(/^Plan limits$/)).toBe('Plan limits')
  expect(await kept(/^Misses/)).toBe('Misses today')
  await some.unmount()

  // Ten rows: the context, the cache and the cost table.
  const few = await $.ui.mount({
    ...CELL,
    surface: 'desktop',
    props: { ...CELL.props, floatRows: 10 },
  })
  await few.drawn(CARD)
  expect((await few.find({ ...CARD, type: 'Text', text: /% used/ }))?.text).toBe('54% used')
  expect((await few.find({ ...CARD, type: 'Text', text: /^All time$/ }))?.text).toBe('All time')
  expect(await few.find({ ...CARD, type: 'Text', text: /Plan limits/ })).toBeUndefined()
  await few.unmount()
})

// What the helper reports of a session's subagents.
const CREW = {
  today: { usd: 13.05, count: 12 },
  all: { usd: 84.2, count: 267 },
  lastTurn: { usd: 0.72, count: 3 },
  live: 2,
  lastAt: TAKEN - 30_000,
  top: [
    { name: 'B compare both parser outputs later today, the long tail', model: 'opus', usd: 6.1 },
    { name: 'W3 tidy the notes', model: 'haiku', usd: 0.42 },
  ],
}

test('a session with subagents shows what they cost, today’s costliest by name', async ($, on) => {
  on('state.get', state(STORED, true, { ...STATS, agents: CREW }, PLAN))
  on('clock.now', () => ({ value: NOW }))

  const ui = await $.ui.mount({ ...CELL, surface: 'desktop' })
  const has = async (text: RegExp) => (await ui.find({ ...CARD, type: 'Text', text }))?.text

  await ui.drawn(CARD)
  expect(await has(/^Agents/)).toBe('Agents · 2 at work')

  // Today, the last turn and all time: how many, their cost, its share.
  expect(await has(/^12$/)).toBe('12')
  expect(await has(/^\$13\.05$/)).toBe('$13.05')
  expect(await has(/^58%$/)).toBe('58%')
  expect(await has(/^\$0\.72$/)).toBe('$0.72')
  expect(await has(/^50%$/)).toBe('50%')
  expect(await has(/^267$/)).toBe('267')
  expect(await has(/^\$84\.20$/)).toBe('$84.20')
  expect(await has(/^56%$/)).toBe('56%')

  // A long name is cut to what the columns beside it leave.
  expect(await has(/parser/)).toBe('  B compare both parser outp…')
  expect(await has(/^opus$/)).toBe('opus')
  expect(await has(/^\$6\.10$/)).toBe('$6.10')
  expect(await has(/W3/)).toBe('  W3 tidy the notes')
  await ui.unmount()

  // Nineteen rows: the names go, the lines under them stay.
  const short = await $.ui.mount({
    ...CELL,
    surface: 'desktop',
    props: { ...CELL.props, floatRows: 19, isWorking: true },
  })
  const kept = async (text: RegExp) => (await short.find({ ...CARD, type: 'Text', text }))?.text
  await short.drawn(CARD)
  expect(await kept(/parser/)).toBeUndefined()
  expect(await kept(/^\$13\.05$/)).toBe('$13.05')
  // While a turn runs, the turn counted is the one under way.
  expect(await kept(/^This turn$/)).toBe('This turn')
  expect(await kept(/^read /)).toBe('read 25% · write 50% · out 25%')
  await short.unmount()
})

test('subagents that cost next to nothing go unnamed, and first on a short card', async ($, on) => {
  const slight = {
    ...CREW,
    today: { usd: 0.01, count: 1 },
    all: { usd: 0.01, count: 1 },
    lastTurn: null,
    live: 0,
    top: [{ name: 'Meter test agent', model: 'haiku', usd: 0.01 }],
  }
  on('state.get', state(STORED, true, { ...STATS, agents: slight }, PLAN))
  on('clock.now', () => ({ value: NOW }))

  const ui = await $.ui.mount({ ...CELL, surface: 'desktop' })
  const has = async (text: RegExp) => (await ui.find({ ...CARD, type: 'Text', text }))?.text
  await ui.drawn(CARD)
  expect(await has(/^Agents$/)).toBe('Agents')
  expect(await has(/^\$0\.01$/)).toBe('$0.01')
  expect(await has(/Meter test/)).toBeUndefined()
  await ui.unmount()

  // Fifteen rows: their lines go, the split by kind stays.
  const short = await $.ui.mount({
    ...CELL,
    surface: 'desktop',
    props: { ...CELL.props, floatRows: 15 },
  })
  const kept = async (text: RegExp) => (await short.find({ ...CARD, type: 'Text', text }))?.text
  await short.drawn(CARD)
  expect(await kept(/^Agents$/)).toBeUndefined()
  expect(await kept(/^read /)).toBe('read 25% · write 50% · out 25%')
  expect(await kept(/^Plan limits$/)).toBe('Plan limits')
  await short.unmount()
})

test('a session without subagents has no line for them', async ($, on) => {
  const none = { ...CREW, today: { usd: 0, count: 0 }, all: { usd: 0, count: 0 }, top: [] }
  on('state.get', state(STORED, true, { ...STATS, agents: none }, PLAN))
  on('clock.now', () => ({ value: NOW }))

  const ui = await $.ui.mount({ ...CELL, surface: 'desktop' })
  await ui.drawn(CARD)
  expect(await ui.find({ ...CARD, type: 'Text', text: /^Agents/ })).toBeUndefined()
  await ui.unmount()
})

test('the helper’s report of the subagents is kept, less what is not as agreed', async ($, on) => {
  const written: unknown[] = []
  on('state.get', state(STORED, false))
  on('state.set', (_, e) => {
    written.push(e.value)

    return { value: { isSet: true as const, version: 2 } }
  })
  on('clock.now', () => ({ value: NOW }))
  on('session.info', () => ({
    value: { transcriptPath: '/sessions/one.jsonl' } as SessionInfo,
  }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: '/mods/context-cell' } }))
  on('process.run', () => ({
    value: {
      exitCode: 0,
      stdout: JSON.stringify({
        ...REPORT,
        agents: { ...CREW, top: [...CREW.top, { name: 5, model: 'opus', usd: 1 }] },
      }),
      stderr: '',
      isStdoutTruncated: false,
      isStderrTruncated: false,
    },
  }))

  const ui = await $.ui.mount({ ...CELL, surface: 'desktop' })
  await ui.pointer({ ...METER, type: 'down', x: 2, y: 0, button: 'left' })
  expect(written).toEqual([true, { ...STATS, agents: CREW }])
  await ui.unmount()
})

test('an unexplained cache miss raises a warning sign until the card has been closed', async ($, on) => {
  const odd = { ...STATS, missKinds: { compaction: 2, 'lost early': 1 }, oddMiss: { at: 5_000, kind: 'lost early' } }
  on('clock.now', () => ({ value: NOW }))

  // Not yet looked at: the sign stands in for the stopwatch, and the card
  // names the cause in the warning color.
  on('state.get', state(STORED, true, odd, PLAN, 4_000))
  const fresh = await $.ui.mount({ ...CELL, surface: 'desktop' })
  expect((await fresh.find({ ...METER, type: 'Text', text: /⚠/ }))?.props).toMatchObject({
    color: 'warning',
  })
  expect(await fresh.find({ ...METER, type: 'Text', text: /⏱/ })).toBeUndefined()
  expect((await fresh.find({ ...CARD, type: 'Text', text: /lost early/ }))?.props).toMatchObject({
    color: 'warning',
  })
  await fresh.unmount()
})

test('a miss seen already, or one a compaction explains, raises no sign', async ($, on) => {
  const odd = { ...STATS, oddMiss: { at: 5_000, kind: 'lost early' } }
  on('clock.now', () => ({ value: NOW }))

  on('state.get', state(STORED, false, odd, PLAN, 6_000))
  const seen = await $.ui.mount({ ...CELL, surface: 'desktop' })
  expect(await seen.find({ ...METER, type: 'Text', text: /⚠/ })).toBeUndefined()
  expect((await seen.find({ ...METER, type: 'Text', text: /⏱/ }))?.text).toBe('⏱')
  await seen.unmount()
})

test('figures the reader could not refresh are marked stale, on the meter and the card', async ($, on) => {
  on('state.get', state(STORED, true, STATS, PLAN, 0, 'session-usage skill not found'))
  on('clock.now', () => ({ value: NOW }))

  const ui = await $.ui.mount({ ...CELL, surface: 'desktop' })
  expect((await ui.find({ ...METER, type: 'Text', text: /⚠/ }))?.props).toMatchObject({
    color: 'warning',
  })
  expect((await ui.find({ ...CARD, type: 'Text', text: /^Stale/ }))?.props).toMatchObject({
    color: 'warning',
  })
  expect((await ui.find({ ...CARD, type: 'Text', text: /skill/ }))?.text).toBe(
    'session-usage skill not found',
  )
  // The old figures stay.
  expect((await ui.find({ ...CARD, type: 'Text', text: /^\$22\.49$/ }))?.text).toBe('$22.49')
  await ui.unmount()
})

test('a reading that fails is noted with the helper’s own reason', async ($, on) => {
  const written: unknown[] = []
  on('state.get', state(STORED, false, STATS))
  on('state.set', (_, e) => {
    written.push(e.value)

    return { value: { isSet: true as const, version: 2 } }
  })
  on('clock.now', () => ({ value: NOW }))
  on('session.info', () => ({
    value: { transcriptPath: '/sessions/one.jsonl' } as SessionInfo,
  }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: '/mods/context-cell' } }))
  on('process.run', () => ({
    value: {
      exitCode: 1,
      stdout: JSON.stringify({ error: 'no transcript' }),
      stderr: '',
      isStdoutTruncated: false,
      isStderrTruncated: false,
    },
  }))

  const ui = await $.ui.mount({ ...CELL, surface: 'desktop' })
  await ui.pointer({ ...METER, type: 'down', x: 2, y: 0, button: 'left' })
  expect(written).toEqual([true, 'no transcript'])
  await ui.unmount()
})

test('a session with nothing spent today shows no cost for today', async ($, on) => {
  const idle = { ...STATS, today: { ...STATS.today, usd: 0, activeMin: 0, wallMin: 0 } }
  on('state.get', state(STORED, false, idle))
  on('clock.now', () => ({ value: NOW }))

  const ui = await $.ui.mount({
    ...CELL,
    surface: 'desktop',
    props: { ...CELL.props, maxColumns: 20 },
  })
  expect((await ui.findAll({ ...METER, type: 'Text' })).map(found => found.text)).toEqual([
    '163/300',
    '⏱',
    '42m',
  ])
  await ui.unmount()
})

test('a cost today with under a minute of work stands alone', async ($, on) => {
  const brief = { ...STATS, today: { ...STATS.today, usd: 0.42, activeMin: 0.3 } }
  on('state.get', state(STORED, false, brief))
  on('clock.now', () => ({ value: NOW }))

  const ui = await $.ui.mount({
    ...CELL,
    surface: 'desktop',
    props: { ...CELL.props, maxColumns: 20 },
  })
  expect((await ui.find({ ...METER, type: 'Text', text: /\$/ }))?.text).toBe('$0.42')
  await ui.unmount()
})

test('while a turn runs, the last turn’s cost stays what it was before it began', async ($, on) => {
  let stats = STATS
  let isOpen = false
  on('state.get', (_, e) => state(STORED, isOpen, stats, PLAN)(_, e))
  on('clock.now', () => ({ value: NOW }))

  const wide = { ...CELL.props, maxColumns: 42 }
  const idle = await $.ui.mount({ ...CELL, surface: 'desktop', props: wide })
  expect((await idle.find({ ...METER, type: 'Text', text: /^\$1/ }))?.text).toBe('$1.44')
  await idle.unmount()

  // The turn in flight has cost twenty cents so far: the meter and the card
  // keep the finished turn's figure.
  stats = { ...STATS, lastTurnUsd: 0.2 }
  isOpen = true
  const busy = await $.ui.mount({
    ...CELL,
    surface: 'desktop',
    props: { ...wide, isWorking: true },
  })
  expect((await busy.find({ ...METER, type: 'Text', text: /^\$1/ }))?.text).toBe('$1.44')
  expect((await busy.find({ ...CARD, type: 'Text', text: /^\$1\.44$/ }))?.text).toBe('$1.44')
  expect(await busy.find({ ...METER, type: 'Text', text: /^\$0\.20$/ })).toBeUndefined()
  await busy.unmount()

  // The reply is back: the new figure shows.
  const done = await $.ui.mount({ ...CELL, surface: 'desktop', props: wide })
  expect((await done.find({ ...METER, type: 'Text', text: /^\$0\.20$/ }))?.text).toBe('$0.20')
  await done.unmount()
})

test('with the plan’s rate measured, costs also read as a share of the week', async ($, on) => {
  const rated = { ...STATS, usdPerPoint: 20 }
  on('state.get', state(STORED, true, rated, PLAN))
  on('clock.now', () => ({ value: NOW }))

  // The card: a fifth column, and the weekly limit's "here today" from the
  // same estimate, not from the tally.
  const ui = await $.ui.mount({ ...CELL, surface: 'desktop' })
  const has = async (text: RegExp) => (await ui.find({ ...CARD, type: 'Text', text }))?.text
  expect(await has(/^%7d$/)).toBe('%7d')
  expect((await ui.findAll({ ...CARD, type: 'Text', text: /^1\.1%$/ })).length).toBe(2)
  expect(await has(/^7\.5%$/)).toBe('7.5%')
  expect(await has(/^4\.2%$/)).toBe('4.2%')
  expect(await has(/^1\.3%$/)).toBeUndefined()
  await ui.unmount()

  // The meter: the share goes inside today's cost, and only once all else fits.
  const wide = await $.ui.mount({
    ...CELL,
    surface: 'desktop',
    props: { ...CELL.props, maxColumns: 43 },
  })
  expect((await wide.findAll({ ...METER, type: 'Text' })).map(found => found.text)).toEqual([
    '163/300',
    '~8',
    '⏱',
    '42m',
    '$22(1.1%)/1.7h',
    '↩',
    '$1.44',
  ])
  expect((await wide.find({ type: 'Client', key: 'meter' }))?.props).toMatchObject({ width: 43 })
  await wide.unmount()

  const less = await $.ui.mount({
    ...CELL,
    surface: 'desktop',
    props: { ...CELL.props, maxColumns: 42 },
  })
  expect((await less.find({ ...METER, type: 'Text', text: /\/1\.7h$/ }))?.text).toBe('$22/1.7h')
  expect((await less.find({ ...METER, type: 'Text', text: /^~/ }))?.text).toBe('~8')
  await less.unmount()
})

test('the plan tally counts a step read in a turn, and leaves out one after a long silence', () => {
  const MINUTE = 60_000
  const T0 = 1_800_000_000_000
  const read = (five: number) => [{ kind: 'five_hour', percentUsed: five }]

  // The first reading has nothing before it to measure from.
  const first = tally(begin(null, T0), read(10), T0 + MINUTE)
  expect(first.points).toEqual({})

  // A turn begun two minutes after that reading counts its whole step.
  const second = tally(begin(first, T0 + 3 * MINUTE), read(12.5), T0 + 5 * MINUTE)
  expect(second.points).toEqual({ five_hour: 2.5 })

  // A second reading inside the same turn counts too.
  const third = tally(second, read(13), T0 + 6 * MINUTE)
  expect(third.points).toEqual({ five_hour: 3 })

  // After an hour of silence the first step is mostly other sessions'.
  const late = tally(begin(third, T0 + 70 * MINUTE), read(30), T0 + 72 * MINUTE)
  expect(late.points).toEqual({ five_hour: 3 })

  // A window that reset reads what came since.
  const reset = tally(late, read(2), T0 + 73 * MINUTE)
  expect(reset.points).toEqual({ five_hour: 5 })
})
