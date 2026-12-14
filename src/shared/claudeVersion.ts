/**
 * Claude Code version bookkeeping. Pure (no Electron, no fs) so it can be
 * unit-tested and shared by main and renderer.
 *
 * Claude Code's native installer keeps each release as its own binary under
 * `~/.local/share/claude/versions/<semver>` behind a `claude` symlink. Two
 * consequences we lean on:
 *
 *  - a running session reports its version as the pane command ("2.1.308"),
 *    which tmux already hands us for the status badges;
 *  - the symlink's target is what a fresh `claude` would run.
 *
 * When the two differ the session is on stale code. That is what Claude Code's
 * own "Update installed - Restart to apply" line means, and the only fix is to
 * exit and relaunch. PikudClaude can do that for every idle session at once,
 * resuming each one's conversation (see TmuxManager.restartClaude).
 */

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/

/** "2.1.308" -> "2.1.308"; shells, "node", "claude" and blanks -> null. */
export function parseClaudeVersion(paneCommand: string | null | undefined): string | null {
  if (!paneCommand) return null
  const t = paneCommand.trim()
  return SEMVER_RE.test(t) ? t : null
}

/** Output of `claude --version`, e.g. "2.1.310 (Claude Code)" -> "2.1.310". */
export function parseClaudeVersionOutput(stdout: string): string | null {
  const m = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(stdout)
  return m ? m[1] : null
}

/** Numeric semver compare on major.minor.patch; pre-release tags are ignored. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[-+]/)[0].split('.').map(Number)
  const pb = b.split(/[-+]/)[0].split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d !== 0) return d < 0 ? -1 : 1
  }
  return 0
}

export interface ClaudeUpdateState {
  /** Version a fresh `claude` launch would run. null when it can't be determined. */
  installed: string | null
  /**
   * Per PikudClaude session id: the version its pane is running. null when the
   * pane isn't a native Claude Code process (a shell, an npm-installed Claude
   * that reports "node", anything else).
   */
  running: Record<string, string | null>
}

export function isOutdated(running: string | null, installed: string | null): boolean {
  return !!running && !!installed && compareVersions(running, installed) < 0
}

export function outdatedSessionIds(state: ClaudeUpdateState): string[] {
  return Object.entries(state.running)
    .filter(([, v]) => isOutdated(v, state.installed))
    .map(([id]) => id)
}

export interface RestartResult {
  id: string
  ok: boolean
  /** Why it was skipped or failed, in words meant for the banner. */
  reason?: string
  /** The relaunch command that was (or would have been) typed. */
  command?: string
}

/**
 * The command that brings a session back on the new binary and in the same
 * conversation. Built from the session's own `initialCommand` so extra flags
 * survive, with any resume/continue flag it already carried replaced:
 *
 *  - `resumeId` known -> `claude --resume <id> ...`
 *  - unknown, but the project has conversations -> `claude --resume ...`
 *    (Claude's picker; never guess, two sessions can share one cwd)
 *  - unknown and no conversations yet -> plain `claude ...`
 *
 * Returns null for anything that isn't a `claude ...` command: we don't know
 * how to bring those back, so the caller leaves them alone.
 */
export function buildRestartCommand(
  initialCommand: string | undefined,
  resumeId: string | null,
  hasConversations: boolean
): string | null {
  const tokens = (initialCommand ?? '').trim().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) tokens.push('claude')
  const bin = tokens[0]
  if (bin !== 'claude' && !bin.endsWith('/claude')) return null
  const rest: string[] = []
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i]
    if (t === '--continue' || t === '-c') continue
    if (t.startsWith('--resume=')) continue
    if (t === '--resume' || t === '-r') {
      // Drop the id that may follow it.
      if (i + 1 < tokens.length && !tokens[i + 1].startsWith('-')) i++
      continue
    }
    rest.push(t)
  }
  const resume = resumeId ? ['--resume', resumeId] : hasConversations ? ['--resume'] : []
  return [bin, ...resume, ...rest].join(' ')
}
