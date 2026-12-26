import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// Each test spawns `tsx src/cli.ts`, which re-transpiles the CLI per spawn.
vi.setConfig({ testTimeout: 180_000 })

let home: string

function runCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    env: { ...process.env, HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: join(home, 'cache') },
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

async function config(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(home, '.config', 'codeburn', 'config.json'), 'utf-8')) as Record<string, unknown>
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'codeburn-cli-totals-modes-'))
})

afterAll(async () => {
  await rm(home, { recursive: true, force: true })
})

describe('gateway-totals and platform-totals modes', () => {
  it('take include|on and exclude|off alike', async () => {
    const cases: Array<[string, string, string, boolean]> = [
      ['gateway-totals', 'on', 'includeGatewayInTotals', true],
      ['gateway-totals', 'off', 'includeGatewayInTotals', false],
      ['platform-totals', 'include', 'includeOpenAIPlatformInTotals', true],
      ['platform-totals', 'exclude', 'includeOpenAIPlatformInTotals', false],
    ]
    for (const [command, mode, field, included] of cases) {
      const result = runCli([command, mode, '--format', 'json'])
      expect(result.status, result.stderr).toBe(0)
      expect(JSON.parse(result.stdout)).toEqual({ [field]: included })
      expect((await config())[field]).toBe(included ? true : undefined)
    }
  })

  it('share one usage line and one modes sentence in help', () => {
    for (const command of ['gateway-totals', 'platform-totals']) {
      const bad = runCli([command, 'maybe'])
      expect(bad.status).toBe(1)
      expect(bad.stderr).toContain(`Usage: codeburn ${command} [include|exclude|on|off] (got: maybe)`)
      const help = runCli([command, '--help'])
      expect(help.stdout.replace(/\s+/g, ' ')).toContain('Modes: include (or on), exclude (or off).')
    }
  })
})
