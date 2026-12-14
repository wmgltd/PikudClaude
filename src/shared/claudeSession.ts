/**
 * What a Claude Code session is running on: model, effort level, and the
 * signed-in account. Pure (no Electron, no fs) so the format assumptions can be
 * tested directly; src/main/claudeSession.ts does the reading.
 *
 * None of this is a public interface of Claude Code. Three of its private
 * files are read, and every function here answers null rather than guess when
 * a file is missing or shaped differently:
 *
 *  - ~/.claude/sessions/<pid>.json, one per live Claude process. It carries the
 *    conversation id and, for a process started inside tmux, the pane it lives
 *    in ("pikudclaude-63479987:@3.%3"). That is an exact session -> transcript
 *    link, with none of the prompt-matching the conversation panel needs.
 *  - ~/.claude/projects/<dir>/<conversation id>.jsonl. Each assistant entry
 *    records the model that answered and the effort level it ran at.
 *  - ~/.claude.json, whose `oauthAccount` is the signed-in account.
 */

export interface SessionModelInfo {
  /** Model id as the API reported it, e.g. "claude-opus-4-5-20251101". */
  model: string
  /** Effort level of that reply ("high", "xhigh", ...). null when not recorded. */
  effort: string | null
}

export interface ClaudeAccount {
  email: string | null
  /** Plan as Claude Code names it ("Max", "Pro", ...). */
  plan: string | null
  organization: string | null
}

export interface ClaudeSessionInfo {
  account: ClaudeAccount | null
  /**
   * Keyed by PikudClaude session id. A session is absent until Claude has
   * answered in it at least once, and whenever its pane isn't running Claude.
   */
  sessions: Record<string, SessionModelInfo>
}

export interface ClaudeProcessFile {
  pid: number
  /** Conversation id: the transcript's basename. */
  sessionId: string
  cwd: string
  /** tmux session the process was started in. null outside tmux. */
  tmuxSession: string | null
  /** Short id of a background session, the thing `claude attach` takes. */
  jobId: string | null
  /** Session name as Claude shows it; `claude attach` also accepts part of it. */
  name: string | null
  /** Tie-breaker when several files claim one tmux session. */
  updatedAt: number
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

function record(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

// The id becomes a file name, so it has to look like one.
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/
// "<session>:@<window>.%<pane>". tmux itself never allows ':' in a session name.
const TMUX_TARGET_RE = /^(.+):@\d+\.%\d+$/

/** One parsed ~/.claude/sessions/<pid>.json. */
export function parseProcessFile(json: unknown): ClaudeProcessFile | null {
  const o = record(json)
  if (!o) return null
  const sessionId = str(o.sessionId)
  const cwd = str(o.cwd)
  if (typeof o.pid !== 'number' || !Number.isInteger(o.pid) || o.pid <= 0) return null
  if (!sessionId || !SESSION_ID_RE.test(sessionId) || !cwd) return null
  const target = typeof o.tmux === 'string' ? TMUX_TARGET_RE.exec(o.tmux) : null
  const updatedAt =
    typeof o.updatedAt === 'number' ? o.updatedAt : typeof o.startedAt === 'number' ? o.startedAt : 0
  return {
    pid: o.pid,
    sessionId,
    cwd,
    tmuxSession: target ? target[1] : null,
    jobId: str(o.jobId),
    name: str(o.name),
    updatedAt
  }
}

/**
 * The live Claude process in a tmux session. A crashed Claude leaves its file
 * behind, so dead pids are skipped; if two live ones claim the session (Claude
 * was relaunched in the pane), the most recently updated wins.
 */
export function processFileForTmux(
  files: ClaudeProcessFile[],
  tmuxName: string,
  isAlive: (pid: number) => boolean
): ClaudeProcessFile | null {
  let best: ClaudeProcessFile | null = null
  for (const f of files) {
    if (f.tmuxSession !== tmuxName || !isAlive(f.pid)) continue
    if (!best || f.updatedAt > best.updatedAt) best = f
  }
  return best
}

/**
 * "/…/claude attach 85a0609a" -> "85a0609a".
 *
 * A pane running `claude attach <id|name>` is only a client of a background
 * session: the conversation belongs to another process, outside tmux, and the
 * client has no file of its own. The target is everything after `attach`,
 * because a name may contain spaces (quoted on the command line, bare in `ps`).
 */
export function attachTarget(command: string): string | null {
  const m = /(?:^|[\s/])claude\s+attach\s+(\S.*)$/.exec(command.trim())
  const target = m ? m[1].trim() : ''
  return target && !target.startsWith('-') ? target : null
}

/**
 * The background session a `claude attach <target>` client is showing. An id
 * (or the start of the conversation id) is exact. A name is accepted only when
 * it singles out one live session, since a wrong match would show another
 * session's model as this one's.
 */
export function processFileForAttach(
  files: ClaudeProcessFile[],
  target: string,
  isAlive: (pid: number) => boolean
): ClaudeProcessFile | null {
  const live = files.filter((f) => isAlive(f.pid))
  const newest = (list: ClaudeProcessFile[]): ClaudeProcessFile | null =>
    list.reduce<ClaudeProcessFile | null>((b, f) => (!b || f.updatedAt > b.updatedAt ? f : b), null)
  // A job id is the first 8 characters of the conversation id; anything shorter
  // is not an id prefix worth trusting.
  const byId = live.filter(
    (f) => f.jobId === target || (target.length >= 8 && f.sessionId.startsWith(target))
  )
  if (byId.length > 0) return newest(byId)
  const needle = target.toLowerCase()
  const byName = live.filter((f) => f.name?.toLowerCase().includes(needle))
  return byName.length === 1 ? byName[0] : null
}

/**
 * Model and effort of the last reply in a transcript tail.
 *
 * `slicedMidLine` says the text starts partway through a line (the caller read
 * only the end of a large file), so the first line is a fragment. The last line
 * can be a fragment too while Claude is mid-write; it fails to parse and is
 * skipped like any other non-match.
 *
 * Subagent replies (`isSidechain`) can run on another model and are not the
 * session's. Claude Code also writes its own notices as assistant entries with
 * a model of "<synthetic>".
 */
export function modelInfoFromTail(text: string, slicedMidLine: boolean): SessionModelInfo | null {
  const lines = text.split('\n')
  const first = slicedMidLine ? 1 : 0
  for (let i = lines.length - 1; i >= first; i--) {
    const line = lines[i]
    // Cheap reject before JSON.parse: tool results run to hundreds of KB.
    if (!line.includes('"assistant"')) continue
    let entry: Record<string, unknown> | null
    try {
      entry = record(JSON.parse(line))
    } catch {
      continue
    }
    if (!entry || entry.type !== 'assistant' || entry.isSidechain === true) continue
    const model = str(record(entry.message)?.model)
    if (!model || model.startsWith('<')) continue
    return { model, effort: str(entry.effort) ?? str(entry.perTurnEffort) }
  }
  return null
}

/** The signed-in account from a parsed ~/.claude.json. null when signed out or on an API key. */
export function accountFromConfig(json: unknown): ClaudeAccount | null {
  const a = record(record(json)?.oauthAccount)
  if (!a) return null
  const email = str(a.emailAddress)
  const organization = str(a.organizationName)
  if (!email && !organization) return null
  // Older versions have no display name, only a type such as "claude_max".
  const type = str(a.organizationType)?.replace(/^claude_/, '') ?? null
  const plan = str(a.planDisplayName) ?? (type ? type[0].toUpperCase() + type.slice(1) : null)
  return { email, plan, organization }
}

/**
 * "claude-sonnet-4-5-20250929" -> "Sonnet 4.5". Handles the older order
 * ("claude-3-5-sonnet-…"), cloud-provider prefixes and suffixes, and a context
 * tag ("[1m]"). Anything it doesn't recognise comes back as given, so a new
 * naming scheme shows the raw id instead of a wrong name.
 */
export function formatModel(id: string | null | undefined): string | null {
  const raw = str(id)
  if (!raw) return null
  const tag = /\[(\w+)\]$/.exec(raw)
  const body = tag ? raw.slice(0, tag.index) : raw
  const at = body.indexOf('claude-')
  if (at < 0) return raw
  const parts = body
    .slice(at + 'claude-'.length)
    .replace(/@.*$/, '')
    .replace(/-v\d+(:\d+)?$/, '')
    .split('-')
    .filter((p) => !/^\d{8}$/.test(p))
  const words = parts.filter((p) => /^[a-z]+$/i.test(p))
  const nums = parts.filter((p) => /^\d{1,2}$/.test(p))
  if (words.length !== 1 || nums.length === 0 || words.length + nums.length !== parts.length) {
    return raw
  }
  const name = words[0][0].toUpperCase() + words[0].slice(1).toLowerCase()
  return `${name} ${nums.join('.')}${tag ? ` ${tag[1].toUpperCase()}` : ''}`
}

/** Tooltip for the top-bar chip. */
export function describeModel(info: SessionModelInfo): string {
  return (
    `${info.model}${info.effort ? ` · effort ${info.effort}` : ''}\n` +
    "As of Claude's last reply here. A /model or /effort change shows after the next reply."
  )
}
