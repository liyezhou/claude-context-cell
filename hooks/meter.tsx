import type { ClientModule, RenderElement } from 'claude-code'

import type { MeterView } from '../types'

// The meter beside the prompt. It runs on the surface so that it hears the
// pointer: a click on it asks the hooks module to open or close the card.
const Meter: ClientModule<MeterView> = (view, surface) => {
  const { Box, Text } = surface.elements

  // A press only ever starts inside the region, so it needs no bounds check.
  surface.onPointer(event => {
    if (event.type === 'down' && event.button === 'left') {
      surface.post({ toggle: true })
    }
  })

  // The whole region, with a ground under it: a blank part of a float passes
  // the pointer on, so without one the gaps between the figures hear nothing.
  const frame = (body: RenderElement) => (
    <Box
      key="ground"
      width={view.width}
      height={view.rows}
      backgroundColor={view.ground ?? undefined}
    >
      {body}
    </Box>
  )

  const color = view.color ?? undefined
  const cacheColor = view.cacheColor ?? undefined

  // The narrowest gutter: an upright bar, filled from its foot.
  if (view.pillar !== null) {
    return frame(
      <Box flexDirection="row" gap={1}>
        <Box
          key="pillar"
          width={1}
          height={1}
          flexDirection="column"
          justifyContent="flex-end"
          backgroundColor="subtle"
        >
          {view.pillar > 0 ? (
            <Box key="filled" width={1} height={view.pillar} backgroundColor={view.barColor} />
          ) : null}
        </Box>
        {view.share === null ? null : (
          <Text color={color} dimColor={color === undefined} bold={color !== undefined}>
            {view.share}
          </Text>
        )}
      </Box>,
    )
  }

  const meter = (
    <Box flexDirection="row" gap={1}>
      {view.bar > 0 ? (
        <Box width={view.bar} height={1} alignItems="center">
          <Box width={view.bar} height={view.thickness} backgroundColor="subtle">
            <Box
              width={`${view.percent}%`}
              height={view.thickness}
              backgroundColor={view.barColor}
            />
          </Box>
        </Box>
      ) : null}
      <Box width={view.countWidth}>
        <Text color={color} dimColor={color === undefined} bold={color !== undefined}>
          {view.count}
        </Text>
      </Box>
    </Box>
  )

  const extras =
    view.cache === null ? null : (
      <Box flexDirection="row" gap={1}>
        <Box width={view.cacheWidth} flexDirection="row">
          <Box width={view.watch}>
            {view.isAlert ? (
              <Text color="warning" bold>
                ⚠
              </Text>
            ) : (
              <Text color={cacheColor} dimColor={cacheColor === undefined}>
                ⏱
              </Text>
            )}
          </Box>
          <Text color={cacheColor} dimColor={cacheColor === undefined}>
            {view.cache}
          </Text>
        </Box>
        {view.cost === null ? null : <Text dimColor>{view.cost}</Text>}
      </Box>
    )

  const turnsColor = view.turnsColor ?? undefined

  // The turns left stand bare after the count; the last turn's cost has a
  // sign before it, as the countdown has its stopwatch.
  const turns =
    view.turns === null ? null : (
      <Text color={turnsColor} dimColor={turnsColor === undefined}>
        {view.turns}
      </Text>
    )
  const last =
    view.last === null ? null : (
      <Box flexDirection="row">
        <Box width={view.watch}>
          <Text dimColor>↩</Text>
        </Box>
        <Text dimColor>{view.last}</Text>
      </Box>
    )

  if (view.isOneRow) {
    return frame(
      <Box flexDirection="row" gap={1}>
        {meter}
        {turns}
        {extras}
        {last}
      </Box>,
    )
  }

  // Where one row is too wide for the gutter, the cache and cost go on a row
  // above the meter.
  return frame(
    <Box flexDirection="column">
      {extras}
      {meter}
    </Box>,
  )
}

export default Meter
