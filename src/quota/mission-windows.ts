// A passive annotation on the three slots the Windows dock already publishes.
// No new account discovery, provider requests, model calls, or changes to the CLI report.
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import type { CodexAccountReport } from './index.js'

type Shape = { primary: string; secondary: string }
const windowShapes = new WeakMap<object, Shape>()

function classifyWindow(value: unknown): string {
  if (value === null) return 'absent'
  if (value === undefined) return 'omitted'
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'malformed'
  const { used_percent: used, limit_window_seconds: seconds, reset_at: reset } = value as Record<string, unknown>
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) return 'invalid-usage'
  if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds < 1) return 'invalid-duration'
  if (typeof reset !== 'number' || !Number.isSafeInteger(reset) || reset <= 0 || reset > 8640000000000)
    return 'invalid-reset'
  if (seconds === 18000) return '5-hour'
  if (seconds === 604800) return 'weekly'
  return 'other'
}

export function noteWindows<T extends object>(quota: T, limits: unknown): T {
  if (
    process.platform !== 'win32' ||
    process.env['CODEBURN_MISSION_CONTROL_EXPORT'] !== '1' ||
    !limits ||
    typeof limits !== 'object' ||
    Array.isArray(limits)
  )
    return quota
  const { primary_window, secondary_window } = limits as Record<string, unknown>
  windowShapes.set(quota, { primary: classifyWindow(primary_window), secondary: classifyWindow(secondary_window) })
  return quota
}

// Preserve the link through CodeBurn's existing per-account conversion. Nothing
// from the raw response is retained on a serialized provider or account row.
export function carryWindows(quota: object, windows: object) {
  const shape = windowShapes.get(quota)
  if (shape) windowShapes.set(windows, shape)
}

const windowSlots = new Map([
  ['personal', 'P'],
  ['personal-2', 'P2'],
  ['business', 'B'],
])
const windowStamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d\d\dZ$/

async function readExisting(file: string) {
  const stat = await fs.lstat(file)
  if (!stat.isFile() || stat.size > 131072 || path.relative(file, await fs.realpath(file)) !== '')
    throw Error()
  return JSON.parse(await fs.readFile(file, 'utf8'))
}

export async function publishWindows(accounts: CodexAccountReport[] | undefined): Promise<void> {
  if (!accounts?.length || process.platform !== 'win32' || process.env['CODEBURN_MISSION_CONTROL_EXPORT'] !== '1')
    return
  try {
    const local = process.env['LOCALAPPDATA']
    if (!local || !/^[a-z]:[\\/]/i.test(local)) return
    const dir = path.join(local, 'Envesko', 'Mission Control', 'exports')
    // The dock owns slot selection. A new or changed slot waits for its first dock summary.
    const prior = await readExisting(path.join(dir, 'codeburn.json'))
    if (prior.schema !== 1 || prior.source !== 'CodeBurn' || !Array.isArray(prior.accounts) || prior.accounts.length > 3) return
    if (!Number.isSafeInteger(prior.cadenceSeconds) || prior.cadenceSeconds < 1 || prior.cadenceSeconds > 3600)
      return
    const age = Date.now() - Date.parse(prior.exportedAt)
    if (!(age >= 0 && age < 3 * 1000 * prior.cadenceSeconds)) return
    const rows = accounts.flatMap(({ id, available, exportKey, checkedAt, windows }) => {
      const slot = windowSlots.get(id)
      const shape = windowShapes.get(windows)
      if (
        !available ||
        !slot ||
        !shape ||
        !exportKey ||
        !/^[a-f0-9]{64}$/.test(exportKey) ||
        !checkedAt ||
        !windowStamp.test(checkedAt)
      )
        return []
      const matched = prior.accounts.filter(
        (a: Record<string, unknown>) => a.slot === slot && a.id === exportKey && a.visible === true,
      )
      if (matched.length !== 1) return []
      return [{ slot, id: exportKey, checked: checkedAt, ...shape }]
    })
    if (
      !rows.length ||
      new Set(rows.map((w) => w.slot)).size !== rows.length ||
      new Set(rows.map((w) => w.id)).size !== rows.length
    )
      return
    const file = path.join(dir, 'codeburn-windows.json')
    const source = 'CodeBurn.windows'
    try {
      const old = await readExisting(file)
      if (old.source !== source || old.schema !== 1 || !Array.isArray(old.accounts)) return
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return
    }
    const temp = path.join(dir, '.codeburn-windows-' + randomUUID() + '.tmp')
    const handle = await fs.open(temp, 'wx', 0o600)
    try {
      try {
        await handle.writeFile(JSON.stringify({ schema: 1, source, accounts: rows }))
      } finally {
        await handle.close()
      }
      await fs.rename(temp, file)
    } catch {
      await fs.unlink(temp).catch(() => {})
    }
  } catch {
    // The auxiliary report cannot affect CodeBurn or start a retry.
  }
}
