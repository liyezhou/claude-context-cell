import type { EngineInterface } from 'claude-code'

// Whether the app is in light mode. No surface tells a hook which mode it
// paints in, so this asks macOS: the desktop app follows the system's look
// unless it is set otherwise. `defaults` finds AppleInterfaceStyle only in
// dark mode. Until the first answer, dark (what the colours were picked for).
let isLight = false

export function light() {
  return isLight
}

// Asks again; true where the answer changed, so the caller redraws.
export async function checkScheme($: EngineInterface): Promise<boolean> {
  try {
    const { exitCode, stdout } = await $.process.run([
      'defaults',
      'read',
      '-g',
      'AppleInterfaceStyle',
    ])
    const now = !(exitCode === 0 && stdout.trim() === 'Dark')

    if (now === isLight) {
      return false
    }

    isLight = now

    return true
  } catch {
    return false
  }
}
