import type { Limit, Plan } from '../types'

// How old the reading before a turn may be for the turn's first step to count.
const FRESH_MS = 10 * 60_000

const tenth = (n: number) => Math.round(n * 10) / 10

// The count moved on by one reading of the plan's windows.
//
// A window is the whole account's, so a step from one reading to the next is
// this session's only as far as nothing else ran between them. A step counts
// when the earlier reading was taken in this turn, or shortly before it began;
// the first step after a long silence is left out, since most of it is other
// sessions'. What ran beside this session's own turns is still in the count.
export const tally = (was: Plan | null, limits: readonly Limit[], now: number): Plan => {
  const day = new Date(now).toDateString()
  const points = was !== null && was.day === day ? { ...was.points } : {}
  const lastAt = was?.lastAt ?? 0
  const turnAt = was?.turnAt ?? 0
  const isCounted = lastAt > 0 && (lastAt >= turnAt || turnAt - lastAt <= FRESH_MS)
  const last: Record<string, number> = {}

  for (const limit of limits) {
    const before = was?.last[limit.kind]
    last[limit.kind] = limit.percentUsed

    if (isCounted && before !== undefined) {
      // A window that went down has reset: what it reads now came since.
      const step = limit.percentUsed >= before ? limit.percentUsed - before : limit.percentUsed
      points[limit.kind] = tenth((points[limit.kind] ?? 0) + step)
    }
  }

  return { day, points, last, lastAt: now, turnAt }
}

// The start of a turn, marked so the next reading knows how fresh the one
// before it was.
export const begin = (was: Plan | null, now: number): Plan => ({
  day: was?.day ?? new Date(now).toDateString(),
  points: was?.points ?? {},
  last: was?.last ?? {},
  lastAt: was?.lastAt ?? 0,
  turnAt: now,
})
