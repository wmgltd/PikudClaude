import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SessionMeta, SessionStatus } from '../types'
import {
  isOutdated,
  type ClaudeUpdateState,
  type RestartResult
} from '../../../shared/claudeVersion'

interface Props {
  sessions: SessionMeta[]
  statuses: Record<string, SessionStatus>
}

const POLL_MS = 30_000
const DISMISS_KEY = 'pikudclaude:claude-update-dismissed'
// Each restart is ~1-2s of tmux round-trips; a few at a time keeps a 10-session
// sweep short without a fork storm on a Mac that may already be swapping.
const CONCURRENCY = 3
const SUMMARY_MS = 10_000

export const RESTART_EVENT = 'pikudclaude:restart-claude'

/**
 * Ask the banner to restart Claude Code in sessions. 'all' = every idle
 * session running Claude; 'outdated' = only those behind the installed binary.
 * Used by the command palette and the app menu, which have no handle on the
 * banner's state.
 */
export function requestClaudeRestart(scope: 'all' | 'outdated'): void {
  window.dispatchEvent(new CustomEvent(RESTART_EVENT, { detail: { scope } }))
}

type Phase =
  | { kind: 'idle' }
  | { kind: 'running'; done: number; total: number }
  | { kind: 'done'; ok: number; failed: Array<{ name: string; reason: string }> }

/**
 * A slim strip under the top bar that appears when Claude Code has updated
 * itself on disk while open sessions still run the old binary, and offers to
 * restart the idle ones in place (exit + `claude --resume` on the same
 * conversation). Working and awaiting sessions are never touched; the strip
 * stays until they are idle too.
 */
export function ClaudeUpdateBanner({ sessions, statuses }: Props): JSX.Element | null {
  const [state, setState] = useState<ClaudeUpdateState | null>(null)
  const [dismissed, setDismissed] = useState<string | null>(() => {
    try {
      return localStorage.getItem(DISMISS_KEY)
    } catch {
      return null
    }
  })
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' })
  const sessionsRef = useRef(sessions)
  sessionsRef.current = sessions
  const statusesRef = useRef(statuses)
  statusesRef.current = statuses
  const busyRef = useRef(false)

  const refresh = useCallback(async (): Promise<void> => {
    try {
      setState(await window.api.getClaudeUpdateState())
    } catch {
      /* main unavailable mid-reload; next poll will catch up */
    }
  }, [])

  useEffect(() => {
    void refresh()
    const t = setInterval(() => void refresh(), POLL_MS)
    const off = window.api.onAppResumed(() => void refresh())
    return () => {
      clearInterval(t)
      off()
    }
  }, [refresh])

  const outdated = useMemo(
    () =>
      state
        ? sessions.filter((s) => isOutdated(state.running[s.id] ?? null, state.installed))
        : [],
    [sessions, state]
  )
  const outdatedRef = useRef(outdated)
  outdatedRef.current = outdated

  const restart = useCallback(
    async (ids: string[]): Promise<void> => {
      if (busyRef.current || ids.length === 0) return
      busyRef.current = true
      setPhase({ kind: 'running', done: 0, total: ids.length })
      const queue = [...ids]
      const results: RestartResult[] = []
      const worker = async (): Promise<void> => {
        for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
          let r: RestartResult
          try {
            r = await window.api.restartClaudeSession(id)
          } catch (e) {
            r = { id, ok: false, reason: String((e as Error).message ?? e) }
          }
          results.push(r)
          setPhase({ kind: 'running', done: results.length, total: ids.length })
        }
      }
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, worker))
      const names = new Map(sessionsRef.current.map((s) => [s.id, s.name]))
      const failed = results
        .filter((r) => !r.ok)
        .map((r) => ({ name: names.get(r.id) ?? r.id, reason: r.reason ?? 'unknown error' }))
      setPhase({ kind: 'done', ok: results.length - failed.length, failed })
      busyRef.current = false
      // Give the relaunched panes a moment to report their new version.
      setTimeout(() => void refresh(), 2500)
    },
    [refresh]
  )

  useEffect(() => {
    if (phase.kind !== 'done') return
    const t = setTimeout(() => setPhase({ kind: 'idle' }), SUMMARY_MS)
    return () => clearTimeout(t)
  }, [phase])

  useEffect(() => {
    const handler = (e: Event): void => {
      const scope = (e as CustomEvent<{ scope?: string }>).detail?.scope ?? 'all'
      const st = statusesRef.current
      const pool = scope === 'outdated' ? outdatedRef.current : sessionsRef.current
      // 'idle' already implies Claude is running (a bare shell reads 'shell').
      void restart(pool.filter((s) => st[s.id] === 'idle').map((s) => s.id))
    }
    window.addEventListener(RESTART_EVENT, handler)
    return () => window.removeEventListener(RESTART_EVENT, handler)
  }, [restart])

  if (phase.kind === 'running') {
    return (
      <div className="claude-update-banner" role="status">
        <span className="cub-dot busy" />
        <span className="cub-text">
          Restarting Claude Code{'…'} {phase.done} / {phase.total}
        </span>
      </div>
    )
  }

  if (phase.kind === 'done') {
    const { ok, failed } = phase
    return (
      <div className="claude-update-banner" role="status">
        <span className={`cub-dot ${failed.length ? 'warn' : 'ok'}`} />
        <span className="cub-text">
          Restarted {ok} session{ok === 1 ? '' : 's'}
          {failed.length > 0 && (
            <>
              {' · '}
              <span className="cub-fail">
                could not restart {failed.length}:{' '}
                {failed.map((f) => `${f.name} (${f.reason})`).join(', ')}
              </span>
            </>
          )}
        </span>
        <button
          type="button"
          className="cub-close"
          title="Dismiss"
          onClick={() => setPhase({ kind: 'idle' })}
        >
          {'×'}
        </button>
      </div>
    )
  }

  if (!state?.installed || outdated.length === 0 || dismissed === state.installed) return null

  const idle = outdated.filter((s) => statuses[s.id] === 'idle')
  const busy = outdated.length - idle.length
  const n = outdated.length

  return (
    <div className="claude-update-banner" role="status">
      <span className="cub-dot" />
      <span className="cub-text">
        <strong>Claude Code {state.installed}</strong> is installed {'·'} {n} session
        {n === 1 ? ' still runs' : 's still run'} an older version
        {busy > 0 && ` (${busy} busy, left alone)`}
      </span>
      <button
        type="button"
        className="primary cub-btn"
        disabled={idle.length === 0}
        title={
          idle.length === 0
            ? 'Every outdated session is working or waiting for you. Try again when one goes idle.'
            : 'Exits Claude Code in each idle session and relaunches it on the same conversation. Working and awaiting sessions are left alone.'
        }
        onClick={() => void restart(idle.map((s) => s.id))}
      >
        {idle.length === 0
          ? 'All busy'
          : `Restart ${idle.length} idle session${idle.length === 1 ? '' : 's'}`}
      </button>
      <button
        type="button"
        className="cub-close"
        title="Hide until the next Claude Code update"
        onClick={() => {
          setDismissed(state.installed)
          try {
            localStorage.setItem(DISMISS_KEY, state.installed ?? '')
          } catch {
            /* private mode etc. */
          }
        }}
      >
        {'×'}
      </button>
    </div>
  )
}
