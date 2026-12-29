import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

export interface CliResult {
  ok: boolean
  code: number
  stdout: string
  stderr: string
}

export type CliRunner = (args: string[], timeoutMs?: number) => Promise<CliResult>

function candidateDirs(): string[] {
  const home = homedir()
  const platformDirs =
    process.platform === 'darwin'
      ? [
          '/Applications/Orca.app/Contents/Resources/bin',
          join(home, 'Applications/Orca.app/Contents/Resources/bin'),
          '/opt/homebrew/bin',
          '/usr/local/bin',
          join(home, '.local/bin')
        ]
      : process.platform === 'linux'
        ? [join(home, '.local/bin'), '/usr/local/bin', '/opt/Orca']
        : ['/usr/local/bin', join(home, '.local/bin')]
  return Array.from(new Set([...platformDirs, ...(process.env.PATH ?? '').split(delimiter)].filter(Boolean)))
}

let cachedBinary: string | undefined

export function resolveOrcaBinary(): string {
  return cachedBinary ??= findOrcaBinary()
}

function findOrcaBinary(): string {
  const fromEnv = process.env.ORCA_CLI_COMMAND?.trim()
  if (fromEnv && existsSync(fromEnv)) return fromEnv
  const name = process.platform === 'linux' ? 'orca-ide' : 'orca'
  for (const dir of candidateDirs()) {
    const full = join(dir, name)
    if (existsSync(full)) return full
  }
  return name
}

export const defaultCliRunner: CliRunner = (args, timeoutMs = 20_000) =>
  new Promise((resolve) => {
    const bin = resolveOrcaBinary()
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: candidateDirs().join(delimiter)
    }
    try {
      execFile(bin, args, { env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          // 仅让下次调用重新探测，不能重放可能已经成功的派发。
          if (cachedBinary === bin) cachedBinary = undefined
          const code = typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1
          resolve({ ok: false, code, stdout: String(stdout ?? ''), stderr: String(stderr || err.message || '') })
          return
        }
        resolve({ ok: true, code: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      })
    } catch (error) {
      if (cachedBinary === bin) cachedBinary = undefined
      throw error
    }
  })
