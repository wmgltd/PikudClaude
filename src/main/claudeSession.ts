import { execFile } from 'node:child_process'
import { open, readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { projectDirName } from '../shared/transcript'
import {
  accountFromConfig,
  attachTarget,
  modelInfoFromTail,
  parseProcessFile,
  processFileForAttach,
  processFileForTmux,
  type ClaudeAccount,
  type ClaudeProcessFile,
  type ClaudeSessionInfo,
  type SessionModelInfo
} from '../shared/claudeSession'

// Reads Claude Code's own files; see shared/claudeSession.ts for which and why.
// Deliberately free of Electron imports so it can be run against a real
// ~/.claude from a plain Node process.

const execFileAsync = promisify(execFile)

const claudeDir = (): string => join(homedir(), '.claude')

// ---------- account ----------

// ~/.claude.json is a few hundred KB and Claude rewrites it constantly (it also
// holds per-project counters), so its mtime is no reason to re-read on every
// poll. An account switch showing up half a minute late is fine.
const ACCOUNT_RECHECK_MS = 30_000
let accountCache: { at: number; mtimeMs: number; size: number; value: ClaudeAccount | null } | null =
  null

export async function getClaudeAccount(): Promise<ClaudeAccount | null> {
  const now = Date.now()
  if (accountCache && now - accountCache.at < ACCOUNT_RECHECK_MS) return accountCache.value
  const path = join(homedir(), '.claude.json')
  try {
    const s = await stat(path)
    if (accountCache && accountCache.mtimeMs === s.mtimeMs && accountCache.size === s.size) {
      accountCache.at = now
      return accountCache.value
    }
    const value = accountFromConfig(JSON.parse(await readFile(path, 'utf8')))
    accountCache = { at: now, mtimeMs: s.mtimeMs, size: s.size, value }
    return value
  } catch {
    // Missing file, or a read that landed mid-rewrite. A file that parses but
    // has no account is a real sign-out and is handled above; this is not, so
    // keep the last good answer.
    if (accountCache) {
      accountCache.at = now
      return accountCache.value
    }
    return null
  }
}

// ---------- model + effort ----------

// The last reply is normally within a few KB of the end. A turn that ended on
// a large tool result can push it back, so one deeper read before giving up.
// Never the whole file: transcripts reach hundreds of MB.
const TAIL_BYTES = 256 * 1024
const DEEP_TAIL_BYTES = 2 * 1024 * 1024

interface TailEntry {
  size: number
  mtimeMs: number
  info: SessionModelInfo | null
}
const tailCache = new Map<string, TailEntry>()

async function readTail(
  path: string,
  size: number,
  bytes: number
): Promise<{ text: string; sliced: boolean }> {
  const start = Math.max(0, size - bytes)
  const fh = await open(path, 'r')
  try {
    const buf = Buffer.alloc(size - start)
    const { bytesRead } = await fh.read(buf, 0, buf.length, start)
    return { text: buf.toString('utf8', 0, bytesRead), sliced: start > 0 }
  } finally {
    await fh.close()
  }
}

async function modelInfoFor(path: string): Promise<SessionModelInfo | null> {
  let s
  try {
    s = await stat(path)
  } catch {
    return null
  }
  const hit = tailCache.get(path)
  // Unchanged file: the poll costs one stat() and nothing else.
  if (hit && hit.size === s.size && hit.mtimeMs === s.mtimeMs) return hit.info
  let info: SessionModelInfo | null = null
  try {
    for (const bytes of [TAIL_BYTES, DEEP_TAIL_BYTES]) {
      const { text, sliced } = await readTail(path, s.size, bytes)
      info = modelInfoFromTail(text, sliced)
      if (info || !sliced) break
    }
  } catch {
    info = null
  }
  // Output past even the deep window doesn't change what the session runs on.
  if (!info && hit?.info) info = hit.info
  tailCache.set(path, { size: s.size, mtimeMs: s.mtimeMs, info })
  return info
}

async function readProcessFiles(): Promise<ClaudeProcessFile[]> {
  const dir = join(claudeDir(), 'sessions')
  let names: string[]
  try {
    names = (await readdir(dir)).filter((f) => /^\d+\.json$/.test(f))
  } catch {
    return []
  }
  const parsed = await Promise.all(
    names.map(async (f) => {
      try {
        return parseProcessFile(JSON.parse(await readFile(join(dir, f), 'utf8')))
      } catch {
        return null
      }
    })
  )
  return parsed.filter((f): f is ClaudeProcessFile => f !== null)
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM: it exists, we just may not signal it.
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

// ---------- panes attached to a background session ----------

/** Pane pids per tmux session name. Supplied by the tmux manager. */
export type PanePidLookup = () => Promise<Map<string, number[]>>

// Two subprocesses, so only run when some session has no process file of its
// own, and not on every poll: what a pane is attached to rarely changes.
const ATTACH_RECHECK_MS = 30_000
let attachCache: { at: number; byTmux: Map<string, string> } | null = null

/** tmux session name -> the `claude attach` target running somewhere under its panes. */
async function attachTargets(panePids: PanePidLookup): Promise<Map<string, string>> {
  const now = Date.now()
  if (attachCache && now - attachCache.at < ATTACH_RECHECK_MS) return attachCache.byTmux
  const byTmux = new Map<string, string>()
  try {
    const [panes, { stdout }] = await Promise.all([
      panePids(),
      // Chrome alone contributes hundreds of KB of command lines.
      execFileAsync('/bin/ps', ['-Ao', 'pid=,ppid=,command='], { maxBuffer: 16 * 1024 * 1024 })
    ])
    const children = new Map<number, number[]>()
    const command = new Map<number, string>()
    for (const line of stdout.split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
      if (!m) continue
      const pid = Number(m[1])
      const ppid = Number(m[2])
      command.set(pid, m[3])
      const sibs = children.get(ppid) ?? []
      sibs.push(pid)
      children.set(ppid, sibs)
    }
    for (const [name, pids] of panes) {
      // The client is a child of the pane's shell, or the pane itself.
      const stack = [...pids]
      const seen = new Set<number>()
      while (stack.length > 0) {
        const pid = stack.pop() as number
        if (seen.has(pid)) continue
        seen.add(pid)
        const target = attachTarget(command.get(pid) ?? '')
        if (target) {
          byTmux.set(name, target)
          break
        }
        stack.push(...(children.get(pid) ?? []))
      }
    }
  } catch {
    /* no ps or no tmux: those sessions simply stay without a model */
  }
  attachCache = { at: now, byTmux }
  return byTmux
}

interface SessionRef {
  id: string
  tmuxName: string
  dead?: boolean
}

async function collect(
  sessions: SessionRef[],
  panePids: PanePidLookup | undefined
): Promise<ClaudeSessionInfo> {
  const [account, files] = await Promise.all([getClaudeAccount(), readProcessFiles()])
  const procs = sessions.map((s) =>
    s.dead ? null : processFileForTmux(files, s.tmuxName, isAlive)
  )
  if (panePids && sessions.some((s, i) => !s.dead && !procs[i])) {
    const targets = await attachTargets(panePids)
    sessions.forEach((s, i) => {
      const target = !s.dead && !procs[i] ? targets.get(s.tmuxName) : undefined
      if (target) procs[i] = processFileForAttach(files, target, isAlive)
    })
  }
  const used = new Set<string>()
  const infos = await Promise.all(
    procs.map(async (proc) => {
      if (!proc) return null
      const path = join(claudeDir(), 'projects', projectDirName(proc.cwd), `${proc.sessionId}.jsonl`)
      used.add(path)
      return modelInfoFor(path)
    })
  )
  // Filled in session order, not completion order: the renderer compares
  // answers as serialized text, and key order is part of that.
  const out: Record<string, SessionModelInfo> = {}
  sessions.forEach((s, i) => {
    const info = infos[i]
    if (info) out[s.id] = info
  })
  // /clear and --resume move a session to a new transcript; drop the old ones.
  for (const path of tailCache.keys()) if (!used.has(path)) tailCache.delete(path)
  return { account, sessions: out }
}

let inFlight: Promise<ClaudeSessionInfo> | null = null

/**
 * Model + effort per session and the signed-in account. Safe to poll: with
 * nothing changed it is a directory listing, a dozen tiny reads and one stat()
 * per session. Concurrent callers share one run.
 *
 * `panePids` lets it also cover a pane that is a `claude attach` client of a
 * background session; without it those sessions report nothing.
 */
export function getClaudeSessionInfo(
  sessions: SessionRef[],
  panePids?: PanePidLookup
): Promise<ClaudeSessionInfo> {
  if (inFlight) return inFlight
  inFlight = collect(sessions, panePids)
    .catch((): ClaudeSessionInfo => ({ account: null, sessions: {} }))
    .finally(() => {
      inFlight = null
    })
  return inFlight
}
