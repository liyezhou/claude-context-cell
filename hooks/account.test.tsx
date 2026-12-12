import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'context-cell',
  component: 'Pane',
  requestId: 'account-usage',
  props: {
    title: 'Account usage',
    isFocused: false,
    bodyColumns: 70,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

// A Friday evening, UTC: the week resets on the Tuesday after.
const NOW = Date.UTC(2026, 11, 4, 21, 0)
const RESET = Date.UTC(2026, 11, 8, 17, 0)

const REPORT = {
  now: NOW,
  accounts: [
    {
      name: 'main',
      meter: 65.5,
      meterAt: NOW - 60_000,
      resetsAt: RESET,
      startedAt: RESET - 7 * 86_400_000,
      scoped: [{ name: 'Fable', percent: 69.9 }],
      usdPerPoint: 15,
      usd: 1_000.94,
      points: 57.1,
      gap: 8.4,
      sessions: [
        { title: 'Research notes', usd: 491.21, points: 28, isCurrent: false, isAssumed: false },
        { title: 'Website', usd: 75.22, points: 4.3, isCurrent: true, isAssumed: false },
        { title: 'a-folder', usd: 40.3, points: 2.3, isCurrent: false, isAssumed: true },
        { title: 'Budget sheet', usd: 0.9, points: 0.05, isCurrent: false, isAssumed: false },
        { title: 'Scratch', usd: 0.6, points: 0.03, isCurrent: false, isAssumed: false },
      ],
      hours: [
        { at: Date.UTC(2026, 11, 3, 18, 0), points: 1.3, isQuiet: false },
        { at: Date.UTC(2026, 11, 4, 4, 0), points: 0.7, isQuiet: true },
      ],
    },
  ],
  loose: { usd: 12.5, count: 31 },
}

const stored = (value: unknown) => () => ({ value: { value, version: 1 } })

test('the pane lists each session’s share of the week under the meter', async ($, on) => {
  on('state.get', stored({ status: 'ready', report: { ...REPORT, at: NOW }, fault: null }))
  on('clock.now', () => ({ value: NOW }))

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const texts = (await ui.findAll({ type: 'Text' })).map(text => text.text)

    expect(texts).toContain('Main')
    expect(texts.some(text => /^65\.5% of the week used · resets Tue \d\d:00, in 3d 20h$/.test(text ?? ''))).toBe(true)
    expect(texts).toContain('Fable 69.9% of its own allowance')
    expect(texts).toContain('Research notes')
    expect(texts).toContain('$491')
    expect(texts).toContain('28.0%')
    expect(texts).toContain('Website (this session)')
    expect(texts).toContain('Other runs in these sessions’ folders')
    // The two under a tenth of a point are one line.
    expect(texts).toContain('2 smaller sessions')
    expect(texts).toContain('$1.50')
    expect(texts).not.toContain('Scratch')
    expect(texts).toContain('Sessions on this Mac')
    expect(texts).toContain('$1,001')
    expect(texts).toContain('57.1%')
    expect(texts).toContain('Not explained by this Mac')
    expect(texts).toContain('8.4%')
    expect(texts.some(text => /^Hours the meter ran ahead: Thu \d\d:00 \+1\.3 · Fri \d\d:00 \+0\.7\*$/.test(text ?? ''))).toBe(true)
    expect(texts.some(text => /^No account found for \$12\.50/.test(text ?? ''))).toBe(true)
    await ui.unmount()
  }
})

test('until the first report is in, the pane says it is reading', async ($, on) => {
  on('state.get', stored({ status: 'reading', report: null, fault: null }))
  on('clock.now', () => ({ value: NOW }))

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^Reading/ }))?.text).toBe(
    'Reading every session’s transcripts…',
  )
  await ui.unmount()
})

test('a reading that fails keeps the last report and says so', async ($, on) => {
  on(
    'state.get',
    stored({ status: 'failed', report: { ...REPORT, at: NOW }, fault: 'the reader failed' }),
  )
  on('clock.now', () => ({ value: NOW }))

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const texts = (await ui.findAll({ type: 'Text' })).map(text => text.text)
  expect(texts).toContain('Research notes')
  expect(texts).toContain('last reading failed: the reader failed')
  await ui.unmount()
})

test('the command opens the pane and reads the report', async ($, on) => {
  const ran: string[][] = []
  let kept: unknown = null

  on('command.register', () => ({ value: { command: 'account-usage' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: '/mod' } }))
  on('session.info', () => ({ value: { transcriptPath: '/p/abc.jsonl' } as never }))
  on('process.run', (_, e) => {
    if (e.argv[0] !== 'defaults') ran.push([...e.argv])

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
  on('state.get', () => ({ value: { value: kept, version: 1 } }))
  on('state.set', (_, e) => {
    kept = e.value

    return { value: { isSet: true as const, version: 2 } }
  })
  on('clock.now', () => ({ value: NOW }))

  const said = await $.command.run({ command: 'account-usage', args: '' } as never)
  expect(said).toMatchObject({ text: 'Account usage opened in a pane.' })
  // The reading goes on after the answer: wait for it.
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(ran).toEqual([['python3', '/mod/scripts/account.py', 'abc']])
  expect(kept).toMatchObject({ status: 'ready', report: { at: NOW } })
})

// The same account with its weeks hour by hour, as account.py reports them.
const START = RESET - 7 * 86_400_000
const DAYS_OF = (labels: string[]) =>
  labels.map((label, index) => ({ label, short: label.slice(0, 3), first: -17 + 24 * index, count: 24 }))
const WEEK = {
  label: 'This week',
  start: START,
  end: RESET,
  nowHour: 76,
  usd: 42,
  sessions: [
    { title: 'Research notes', usd: 35, points: 3.5, isCurrent: false, isAssumed: false },
    { title: 'Website', usd: 7, points: 0.7, isCurrent: true, isAssumed: false },
  ],
  spend: [
    [10, 0, 5],
    [30, 0, 20],
    [31, 1, 4],
    [50, 0, 10],
    [76, 1, 3],
  ],
  meter: [
    [10, 1],
    [30, 2.5],
    [50, 3],
    [76, 4],
  ],
  days: DAYS_OF(['Tue 1 Dec', 'Wed 2 Dec', 'Thu 3 Dec', 'Fri 4 Dec', 'Sat 5 Dec', 'Sun 6 Dec', 'Mon 7 Dec', 'Tue 8 Dec']),
}
const LAST_WEEK = {
  ...WEEK,
  label: 'Last week',
  start: START - 7 * 86_400_000,
  end: START,
  nowHour: null,
  sessions: [WEEK.sessions[0]],
  spend: [[40, 0, 42]],
  meter: [[40, 4.2], [100, 60]],
  days: DAYS_OF(['Tue 24 Nov', 'Wed 25 Nov', 'Thu 26 Nov', 'Fri 27 Nov', 'Sat 28 Nov', 'Sun 29 Nov', 'Mon 30 Nov', 'Tue 1 Dec']),
}
const WEEKLY = {
  ...REPORT,
  accounts: [
    { ...REPORT.accounts[0], meter: 4, usdPerPoint: 10, weeks: [WEEK, LAST_WEEK] },
    { ...REPORT.accounts[0], name: 'work', meter: 1.2, usdPerPoint: 10, weeks: [{ ...WEEK, sessions: [], spend: [], usd: 0 }] },
  ],
}
const USAGE = { in: 'usage-main-0' } as const
const texts = async (ui: { findAll: (query: object) => Promise<{ text?: string }[]> }, scope: object) =>
  (await ui.findAll({ ...scope, type: 'Text' })).map(text => text.text ?? '')

test('the pane draws the picked account’s week as charts, with a button for each account and week', async ($, on) => {
  let kept: unknown = { status: 'ready', report: { ...WEEKLY, at: NOW }, fault: null }

  on('state.get', () => ({ value: { value: kept, version: 1 } }))
  on('state.set', (_, e) => {
    kept = e.value

    return { value: { isSet: true as const, version: 2 } }
  })
  on('clock.now', () => ({ value: NOW }))

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.drawn()
  await ui.drawn(USAGE)
  const buttons = (await ui.findAll({ type: 'Button' })).map(button => button.key)
  expect(buttons).toEqual(['account-main', 'account-work', 'week-0', 'week-1', 'refresh'])

  const inside = await texts(ui, USAGE)
  expect(inside).toContain('4.0% of the week used')
  expect(inside).toContain('Use of the week, adding up')
  expect(inside).toContain('Each day')
  expect(inside).toContain('Hours of Fri 4 Dec')
  expect(inside.some(text => text.startsWith('Research notes'))).toBe(true)
  expect(inside.some(text => text.startsWith('Website (this session)'))).toBe(true)
  // Now: the meter, this Mac's spend as points, and the even pace.
  expect(inside).toContain('meter 4.0%  ·  this Mac 4.2%  ·  even pace 45.8%')

  // Resting on the cumulative chart names the hour under the pointer.
  let named: string[] = []
  for (let y = 1; y < 20 && named.length === 0; y += 0.5) {
    await ui.pointer({ ...USAGE, type: 'move', x: 20, y })
    named = (await texts(ui, USAGE)).filter(text => /^Thu 3 Dec \d\d:00$/.test(text))
  }
  expect(named).toHaveLength(1)
  expect((await texts(ui, USAGE)).some(text => text.startsWith('meter 2.5%  ·  this Mac 2.9%  ·  even pace'))).toBe(true)

  // A click on a session picks it out: the legend and the caption name it.
  const picked = 'Click it again, or another, to change what is picked out.'
  for (let y = 20; y < 60 && !(await texts(ui, USAGE)).includes(picked); y += 1) {
    await ui.pointer({ ...USAGE, type: 'down', button: 'left', x: 20, y })
  }
  expect(await texts(ui, USAGE)).toContain(picked)
  expect((await texts(ui, USAGE)).filter(text => text === ' Research notes').length).toBe(1)

  // The other week is a button away. (The stand-in store here does not
  // redraw on a write: the pane is drawn again to read it.)
  await ui.press({ key: 'week-1' })
  expect(kept).toMatchObject({ pick: { account: 'main', week: 1 } })
  await ui.unmount()
  const again = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await again.drawn()
  await again.drawn({ in: 'usage-main-1' })
  const last = await texts(again, { in: 'usage-main-1' })
  expect(last).toContain('Ended at 60.0%')
  expect(last.some(text => text.startsWith('The meter was last read Sat 28 Nov 21:00'))).toBe(true)
  await again.unmount()
})

test('a poller that has gone dark is said above the charts', async ($, on) => {
  const dark = {
    ...WEEKLY,
    accounts: [{ ...WEEKLY.accounts[0], meterAt: NOW - 3 * 3_600_000, dark: { reason: 'empty access token', since: NOW - 3 * 3_600_000 } }],
  }
  on('state.get', stored({ status: 'ready', report: { ...dark, at: NOW }, fault: null }))
  on('clock.now', () => ({ value: NOW }))

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const all = (await ui.findAll({ type: 'Text' })).map(text => text.text ?? '')
  expect(all.some(text => /^The poller cannot read this account \(empty access token\) since Fri \d\d:00/.test(text))).toBe(true)
  await ui.unmount()
})
