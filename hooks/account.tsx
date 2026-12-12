import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import { checkScheme, light } from './scheme'

import type {
  Account,
  AccountReport,
  AccountSession,
  AccountState,
  AccountWeek,
  UsageView,
} from '../types'

// The account-wide view: what every session on this Mac has taken of each
// account's weekly limit since it reset, beside the meter itself. One session's
// card shows only that session; this is the same pane from whichever session
// opens it, with the slash command below.
const PANE = 'account-usage'
const COMMAND = 'account-usage'
const TITLE = 'Account usage'

const state = atom({ plugin: 'context-cell', key: 'account' } as const, null)

// Sessions under this share of the week are summed up in one line.
const MINOR_POINTS = 0.1
const MINOR_USD = 1

// The widths of the cost and share columns, in cells.
const COST = 10
const SHARE = 8

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

const two = (n: number) => `${n}`.padStart(2, '0')

// "Tue 17:00", in this Mac's own time.
const when = (ms: number) => {
  const at = new Date(ms)

  return `${DAYS[at.getDay()] ?? ''} ${two(at.getHours())}:${two(at.getMinutes())}`
}

// "3d 19h", "5h 12m", "40m": the time left until a reset.
const until = (ms: number) => {
  const minutes = Math.max(0, Math.round(ms / 60_000))
  const days = Math.floor(minutes / 1_440)
  const hours = Math.floor((minutes % 1_440) / 60)

  if (days > 0) {
    return `${days}d ${hours}h`
  }

  return hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`
}

const dollars = (usd: number) =>
  usd < 100 ? `$${usd.toFixed(2)}` : `$${Math.round(usd).toLocaleString('en-US')}`

const share = (points: number | null) => (points === null ? '' : `${points.toFixed(1)}%`)

const named = (name: string) => `${name.slice(0, 1).toUpperCase()}${name.slice(1)}`

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined

const figure = (from: Record<string, unknown>, key: string) => {
  const value = from[key]

  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

const list = (value: unknown) => (Array.isArray(value) ? value : [])

const numbers = (value: unknown) =>
  list(value).filter((n): n is number => typeof n === 'number' && Number.isFinite(n))

const asSession = (session: unknown): AccountSession[] => {
  const desk = asRecord(session)
  const usd = desk === undefined ? undefined : figure(desk, 'usd')

  return desk === undefined || typeof desk.title !== 'string' || usd === undefined
    ? []
    : [
        {
          title: desk.title,
          usd,
          points: figure(desk, 'points') ?? null,
          isCurrent: desk.isCurrent === true,
          isAssumed: desk.isAssumed === true,
        },
      ]
}

// One week hour by hour, or nothing where it is not as expected.
const asWeek = (value: unknown): AccountWeek[] => {
  const week = asRecord(value)
  const start = week === undefined ? undefined : figure(week, 'start')
  const end = week === undefined ? undefined : figure(week, 'end')

  if (week === undefined || start === undefined || end === undefined) {
    return []
  }

  return [
    {
      label: typeof week.label === 'string' ? week.label : '',
      start,
      end,
      nowHour: figure(week, 'nowHour') ?? null,
      usd: figure(week, 'usd') ?? 0,
      sessions: list(week.sessions).flatMap(asSession),
      spend: list(week.spend).flatMap((one): [number, number, number][] => {
        const cell = numbers(one)

        return cell.length === 3 ? [[cell[0] ?? 0, cell[1] ?? 0, cell[2] ?? 0]] : []
      }),
      meter: list(week.meter).flatMap((one): [number, number][] => {
        const cell = numbers(one)

        return cell.length === 2 ? [[cell[0] ?? 0, cell[1] ?? 0]] : []
      }),
      days: list(week.days).flatMap(one => {
        const day = asRecord(one)
        const first = day === undefined ? undefined : figure(day, 'first')
        const count = day === undefined ? undefined : figure(day, 'count')

        return day === undefined ||
          typeof day.label !== 'string' ||
          first === undefined ||
          count === undefined
          ? []
          : [{ label: day.label, short: typeof day.short === 'string' ? day.short : day.label, first, count }]
      }),
    },
  ]
}

// What scripts/account.py printed, less whatever in it is not as expected.
const asReport = (stdout: string): AccountReport | undefined => {
  let from: Record<string, unknown> | undefined

  try {
    from = asRecord(JSON.parse(stdout))
  } catch {
    return undefined
  }

  const at = from === undefined ? undefined : figure(from, 'now')

  if (from === undefined || at === undefined) {
    return undefined
  }

  const accounts = list(from.accounts).flatMap((one): Account[] => {
    const row = asRecord(one)

    if (row === undefined || typeof row.name !== 'string') {
      return []
    }

    return [
      {
        name: row.name,
        meter: figure(row, 'meter') ?? null,
        meterAt: figure(row, 'meterAt') ?? null,
        resetsAt: figure(row, 'resetsAt') ?? null,
        dark: (() => {
          const dark = asRecord(row.dark)

          return dark === undefined
            ? null
            : { reason: String(dark.reason ?? 'unknown'), since: figure(dark, 'since') ?? null }
        })(),
        isStale: row.isStale === true,
        weeks: list(row.weeks).flatMap(asWeek),
        scoped: list(row.scoped).flatMap(limit => {
          const scope = asRecord(limit)
          const percent = scope === undefined ? undefined : figure(scope, 'percent')

          return scope === undefined || typeof scope.name !== 'string' || percent === undefined
            ? []
            : [{ name: scope.name, percent }]
        }),
        usdPerPoint: figure(row, 'usdPerPoint') ?? null,
        usd: figure(row, 'usd') ?? 0,
        points: figure(row, 'points') ?? null,
        gap: figure(row, 'gap') ?? null,
        sessions: list(row.sessions).flatMap(asSession),
        hours: list(row.hours).flatMap(hour => {
          const slot = asRecord(hour)
          const start = slot === undefined ? undefined : figure(slot, 'at')
          const points = slot === undefined ? undefined : figure(slot, 'points')

          return slot === undefined || start === undefined || points === undefined
            ? []
            : [{ at: start, points, isQuiet: slot.isQuiet === true }]
        }),
      },
    ]
  })
  const loose = asRecord(from.loose)

  return {
    at,
    accounts,
    loose: {
      usd: loose === undefined ? 0 : (figure(loose, 'usd') ?? 0),
      count: loose === undefined ? 0 : (figure(loose, 'count') ?? 0),
    },
  }
}

// The sessions worth a line of their own, and the rest as one.
const split = (sessions: AccountSession[]) => {
  const isMinor = (session: AccountSession) =>
    !session.isCurrent &&
    !session.isAssumed &&
    (session.points === null ? session.usd < MINOR_USD : session.points < MINOR_POINTS)
  const minor = sessions.filter(isMinor)

  return {
    shown: sessions.filter(session => !isMinor(session)),
    minor: {
      count: minor.length,
      usd: minor.reduce((sum, session) => sum + session.usd, 0),
    },
  }
}

const titled = (session: AccountSession) =>
  session.isAssumed ? 'Other runs in these sessions’ folders' : session.title

// "65.5% of the week used · resets Tue 17:00, in 3d 19h"
const headline = (one: Account, now: number) =>
  one.isStale === true
    ? `the week reset with no reading since${one.meterAt === null ? '' : ` (last ${when(one.meterAt)})`}`
    : one.meter === null
    ? 'no meter reading'
    : `${one.meter.toFixed(1)}% of the week used` +
      (one.resetsAt === null
        ? ''
        : ` · resets ${when(one.resetsAt)}, in ${until(one.resetsAt - now)}`)

// Where the poller has stopped reading the account: since when, and why.
const darkNote = (one: Account, now: number) => {
  const since = one.dark?.since ?? one.meterAt

  if (one.dark === null || one.dark === undefined) {
    return one.meterAt !== null && now - one.meterAt > 30 * 60_000
      ? `The meter was last read ${when(one.meterAt)}; the poller has not read it since.`
      : null
  }

  return `The poller cannot read this account (${one.dark.reason})${
    since === null ? '' : ` since ${when(since)}`
  }; its figures are from ${one.meterAt === null ? 'no reading' : when(one.meterAt)}. Sign its login in again.`
}

// What is left of the meter once the sessions here are taken off it.
const rest = (one: Account) =>
  one.gap === null
    ? null
    : one.gap >= 0
      ? { label: 'Not explained by this Mac', value: share(one.gap) }
      : { label: 'Counted here beyond the meter', value: share(-one.gap) }

const hoursOf = (one: Account) =>
  one.hours
    .map(hour => `${when(hour.at)} +${hour.points.toFixed(1)}${hour.isQuiet ? '*' : ''}`)
    .join(' · ')

// The report as plain lines, where no surface draws a pane.
const asText = (report: AccountReport, now: number) =>
  [
    ...report.accounts.flatMap(one => {
      const { shown, minor } = split(one.sessions)
      const left = rest(one)

      return [
        `${named(one.name)}: ${headline(one, now)}`,
        ...(darkNote(one, now) === null ? [] : [`  ${darkNote(one, now)}`]),
        ...shown.map(
          session => `  ${titled(session)}  ${dollars(session.usd)}  ${share(session.points)}`,
        ),
        ...(minor.count > 0 ? [`  ${minor.count} smaller sessions  ${dollars(minor.usd)}`] : []),
        `  Sessions on this Mac  ${dollars(one.usd)}  ${share(one.points)}`,
        ...(left === null ? [] : [`  ${left.label}  ${left.value}`]),
        '',
      ]
    }),
    ...(report.loose.count > 0
      ? [`No account found for ${dollars(report.loose.usd)} of runs in the last 7 days.`]
      : []),
  ].join('\n')

let isBusy = false

const refresh = async ($: EngineInterface) => {
  if (isBusy) {
    return
  }

  isBusy = true

  let report: AccountReport | undefined
  let fault = 'the reader failed'

  try {
    await update($, state, (was): AccountState => ({
      status: 'reading',
      report: was?.report ?? null,
      fault: null,
    }))

    const root = (await $.process.hookEnv()).CLAUDE_PLUGIN_ROOT
    const { transcriptPath } = await $.session.info()
    const session = transcriptPath.split('/').pop()?.replace(/\.jsonl$/, '') ?? ''

    if (root === undefined) {
      fault = 'the mod’s folder is not known'
    } else {
      const { exitCode, stdout } = await $.process.run(
        ['python3', `${root}/scripts/account.py`, session],
        { timeoutMs: 180_000 },
      )

      report = exitCode === 0 ? asReport(stdout) : undefined
    }
  } catch {
    fault = 'the reader could not run'
  } finally {
    isBusy = false
  }

  const read = report

  await update($, state, (was): AccountState =>
    read === undefined
      ? { status: 'failed', report: was?.report ?? null, fault }
      : { status: 'ready', report: read, fault: null },
  )
}

// The slash command, made known as the session starts: the mod's one
// `session.start` hook calls this.
export async function announce($: EngineInterface) {
  await $.command
    .register({
      name: 'account-usage',
      description: 'Show what every session on this Mac has taken of each account’s week',
    })
    .catch(() => {})
}

export function account(on: Parameters<Register>[0]) {
  on('command.run', { command: COMMAND }, async $ => {
    const { isPlaced } = await $.ui.open({ id: PANE, title: TITLE })

    if (isPlaced) {
      void checkScheme($).catch(() => false)
      void refresh($).catch(() => {})

      return { text: 'Account usage opened in a pane.' }
    }

    // No surface draws a pane here: the report is the answer.
    await refresh($)
    const now = await read($, state)

    return {
      text:
        now?.report === null || now?.report === undefined || now.status === 'failed'
          ? `Account usage could not be read: ${now?.fault ?? 'no report'}.`
          : asText(now.report, await $.clock.now()),
    }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const now = await read($, state)
    const clock = await $.clock.now()
    const report = now?.report ?? null
    // The terminal and the desktop app draw the charts; elsewhere the pane is
    // the plain list it was.
    const Client = e.surface === 'terminal' || e.surface === 'desktop' ? $.ui.resolve(e).Client : undefined
    const hasCharts = Client !== undefined
    const accounts = report?.accounts ?? []
    const pickedAccount =
      accounts.find(one => one.name === now?.pick?.account) ??
      accounts.find(one => one.name === 'personal') ??
      accounts[0]
    const pickedWeek = Math.max(0, Math.min((pickedAccount?.weeks?.length ?? 1) - 1, now?.pick?.week ?? 0))
    const pick = (account: string, week: number) =>
      update($, state, (was): AccountState => ({
        status: was?.status ?? 'ready',
        report: was?.report ?? null,
        fault: was?.fault ?? null,
        pick: { account, week },
      }))

    const line = (label: string, cost: string, part: string, isStrong = false, isQuiet = false) => (
      <Box flexDirection="row">
        <Box flexGrow={1}>
          <Text bold={isStrong} dimColor={isQuiet}>
            {label}
          </Text>
        </Box>
        <Box width={COST} justifyContent="flex-end">
          <Text dimColor={isQuiet}>{cost}</Text>
        </Box>
        <Box width={SHARE} justifyContent="flex-end">
          <Text bold={isStrong} dimColor={isQuiet}>
            {part}
          </Text>
        </Box>
      </Box>
    )

    const section = (one: Account) => {
      const { shown, minor } = split(one.sessions)
      const left = rest(one)
      // The bar: what the sessions here explain of the meter, then the rest
      // of it, in whole percents of the week.
      const filled = one.meter === null ? 0 : Math.round(Math.max(0, Math.min(100, one.meter)))
      const explained =
        one.points === null ? 0 : Math.round(Math.max(0, Math.min(filled, one.points)))

      return (
        <Box flexDirection="column" marginBottom={1}>
          <Box flexDirection="row" justifyContent="space-between">
            <Text bold>{named(one.name)}</Text>
            <Text>{headline(one, clock)}</Text>
          </Box>
          <Box flexDirection="row" width="100%" height={1} alignItems="center">
            <Box width={`${explained}%`} height={0.4} backgroundColor="suggestion" />
            <Box width={`${filled - explained}%`} height={0.4} backgroundColor="warning" />
            <Box flexGrow={1} height={0.4} backgroundColor="subtle" />
          </Box>
          {one.scoped.map(scope => (
            <Text dimColor>
              {scope.name} {scope.percent.toFixed(1)}% of its own allowance
            </Text>
          ))}
          {line('Session', 'cost', 'of week', false, true)}
          {shown.map(session =>
            line(
              session.isCurrent ? `${titled(session)} (this session)` : titled(session),
              dollars(session.usd),
              share(session.points),
              session.isCurrent,
            ),
          )}
          {minor.count > 0 &&
            line(`${minor.count} smaller sessions`, dollars(minor.usd), '', false, true)}
          {line('Sessions on this Mac', dollars(one.usd), share(one.points), true)}
          {left !== null && line(left.label, '', left.value, true)}
          {one.hours.length > 0 && (one.gap ?? 0) > 0 && (
            <Text dimColor>Hours the meter ran ahead: {hoursOf(one)}</Text>
          )}
          {one.hours.some(hour => hour.isQuiet) && (one.gap ?? 0) > 0 && (
            <Text dimColor>* nothing was spent on this Mac in that hour</Text>
          )}
          {one.usdPerPoint === null && (
            <Text dimColor>No rate measured for this account: shares are not known.</Text>
          )}
        </Box>
      )
    }

    const charts = (one: Account) => {
      const week = one.weeks?.[pickedWeek]

      if (week === undefined || Client === undefined) {
        return section(one)
      }

      const view: UsageView = {
        account: one.name,
        week,
        usdPerPoint: one.usdPerPoint,
        meterNow: one.meter,
        isCurrent: pickedWeek === 0,
        now: clock,
        columns: Math.max(40, e.props.bodyColumns - 2),
        isLight: light(),
      }
      const note = darkNote(one, clock)

      return (
        <Box flexDirection="column" marginBottom={1}>
          {note !== null && <Text color="warning">{note}</Text>}
          {one.scoped.length > 0 && pickedWeek === 0 && (
            <Text dimColor>
              {one.scoped.map(scope => `${scope.name} ${scope.percent.toFixed(1)}% of its own allowance`).join(' · ')}
            </Text>
          )}
          <Client
            key={`usage-${one.name}-${pickedWeek}`}
            module="./usage.tsx"
            props={view}
            width={view.columns}
          />
        </Box>
      )
    }

    const tabs = (
      <Box flexDirection="row" justifyContent="space-between" marginBottom={1}>
        <Box flexDirection="row" gap={1}>
          {accounts.map(one => (
            <Button
              key={`account-${one.name}`}
              label={`${named(one.name)}${one.meter === null ? '' : ` · ${one.meter.toFixed(1)}%`}`}
              variant={one.name === pickedAccount?.name ? 'primary' : 'secondary'}
              onPress={() => pick(one.name, pickedWeek)}
            />
          ))}
        </Box>
        <Box flexDirection="row" gap={1}>
          {(pickedAccount?.weeks ?? []).map((week, index) => (
            <Button
              key={`week-${index}`}
              label={week.label}
              variant={index === pickedWeek ? 'primary' : 'secondary'}
              onPress={() => pick(pickedAccount?.name ?? '', index)}
            />
          ))}
        </Box>
      </Box>
    )

    return (
      <Box flexDirection="column" paddingX={1}>
        {report !== null && hasCharts && accounts.length > 0 && tabs}
        {report !== null && hasCharts && pickedAccount !== undefined && charts(pickedAccount)}
        {report === null && (
          <Text dimColor>
            {now?.status === 'failed'
              ? `Could not be read: ${now.fault ?? 'no report'}.`
              : 'Reading every session’s transcripts…'}
          </Text>
        )}
        {report !== null && !hasCharts && report.accounts.map(section)}
        {report !== null && report.accounts.length === 0 && (
          <Text dimColor>The usage poller has no account to show.</Text>
        )}
        {report !== null && report.loose.count > 0 && (
          <Text dimColor>
            No account found for {dollars(report.loose.usd)} of runs in the last 7 days (
            {report.loose.count} sessions).
          </Text>
        )}
        {report !== null && (
          <Text dimColor>
            A share is list-price cost over the account’s measured rate. What this Mac does not
            explain is use on another device, or the rate being off.
          </Text>
        )}
        <Box flexDirection="row" gap={2} marginTop={1}>
          <Button key="refresh" label="Refresh" onPress={() => refresh($)} />
          <Text dimColor>
            {now?.status === 'reading'
              ? 'reading…'
              : now?.status === 'failed' && report !== null
                ? `last reading failed: ${now.fault ?? ''}`
                : report === null
                  ? ''
                  : `read ${when(report.at)}`}
          </Text>
        </Box>
      </Box>
    )
  })
}
