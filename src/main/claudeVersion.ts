import { execFile } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { parseClaudeVersion, parseClaudeVersionOutput } from '../shared/claudeVersion'
import { resolveUserPath } from './usage'

const execFileAsync = promisify(execFile)

// A `claude` self-update rewrites the symlink; a minute of staleness just
// delays the banner by that much.
const CACHE_MS = 60_000
let cached: { at: number; version: string | null } | null = null

function candidateBins(pathEnv: string): string[] {
  const home = process.env.HOME || ''
  const dirs = [
    join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...pathEnv.split(':')
  ]
  const seen = new Set<string>()
  const out: string[] = []
  for (const d of dirs) {
    if (!d || seen.has(d)) continue
    seen.add(d)
    const p = join(d, 'claude')
    if (existsSync(p)) out.push(p)
  }
  return out
}

/**
 * The Claude Code version a fresh `claude` launch would run right now.
 *
 * The native installer makes `claude` a symlink into `versions/<semver>`, so
 * the target's basename is the answer with no subprocess at all. Anything else
 * (npm global install, a wrapper script) falls back to `claude --version`.
 * null when there is no `claude` to be found or neither path yields a version.
 */
export async function getInstalledClaudeVersion(force = false): Promise<string | null> {
  if (process.platform === 'win32') return null
  if (!force && cached && Date.now() - cached.at < CACHE_MS) return cached.version
  let version: string | null = null
  try {
    const pathEnv = await resolveUserPath()
    const bin = candidateBins(pathEnv)[0]
    if (bin) {
      try {
        version = parseClaudeVersion(basename(realpathSync(bin)))
      } catch {
        version = null
      }
      if (!version) {
        const { stdout } = await execFileAsync(bin, ['--version'], {
          timeout: 8000,
          env: { ...process.env, PATH: pathEnv }
        })
        version = parseClaudeVersionOutput(stdout)
      }
    }
  } catch {
    version = null
  }
  cached = { at: Date.now(), version }
  return version
}
