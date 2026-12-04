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
    ran.push([...e.argv])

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
