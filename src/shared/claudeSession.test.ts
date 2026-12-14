import { describe, expect, it } from 'vitest'
import {
  accountFromConfig,
  attachTarget,
  formatModel,
  modelInfoFromTail,
  parseProcessFile,
  processFileForAttach,
  processFileForTmux,
  type ClaudeProcessFile
} from './claudeSession'

const assistant = (model: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ type: 'assistant', isSidechain: false, message: { model }, ...extra })

describe('formatModel', () => {
  it('names current and dated ids', () => {
    expect(formatModel('claude-opus-4-5-20251101')).toBe('Opus 4.5')
    expect(formatModel('claude-sonnet-4-5-20250929')).toBe('Sonnet 4.5')
    expect(formatModel('claude-opus-4-20250514')).toBe('Opus 4')
    expect(formatModel('claude-haiku-4-5')).toBe('Haiku 4.5')
    expect(formatModel('claude-fable-5-2')).toBe('Fable 5.2')
  })

  it('handles the older "version before family" order', () => {
    expect(formatModel('claude-3-5-sonnet-20241022')).toBe('Sonnet 3.5')
    expect(formatModel('claude-3-opus-20240229')).toBe('Opus 3')
  })

  it('strips cloud-provider wrapping and keeps a context tag', () => {
    expect(formatModel('us.anthropic.claude-sonnet-4-5-20250929-v1:0')).toBe('Sonnet 4.5')
    expect(formatModel('claude-sonnet-4-5@20250929')).toBe('Sonnet 4.5')
    expect(formatModel('claude-sonnet-4-5[1m]')).toBe('Sonnet 4.5 1M')
  })

  it('returns what it does not recognise untouched, never a wrong name', () => {
    expect(formatModel('claude-3-5-sonnet-latest')).toBe('claude-3-5-sonnet-latest')
    expect(formatModel('gpt-4o')).toBe('gpt-4o')
    expect(formatModel('claude-next')).toBe('claude-next')
  })

  it('is null for nothing', () => {
    expect(formatModel(null)).toBeNull()
    expect(formatModel(undefined)).toBeNull()
    expect(formatModel('  ')).toBeNull()
  })
})

describe('modelInfoFromTail', () => {
  it('takes the last reply, not the first', () => {
    const text = [
      assistant('claude-sonnet-4-5', { effort: 'medium' }),
      JSON.stringify({ type: 'user', message: { content: 'switch' } }),
      assistant('claude-opus-4-5', { effort: 'xhigh' }),
      ''
    ].join('\n')
    expect(modelInfoFromTail(text, false)).toEqual({ model: 'claude-opus-4-5', effort: 'xhigh' })
  })

  it('skips subagent replies and Claude Code\'s own synthetic notices', () => {
    const text = [
      assistant('claude-opus-4-5', { effort: 'high' }),
      assistant('claude-haiku-4-5', { isSidechain: true, effort: 'low' }),
      assistant('<synthetic>')
    ].join('\n')
    expect(modelInfoFromTail(text, false)).toEqual({ model: 'claude-opus-4-5', effort: 'high' })
  })

  it('ignores the fragment a tail read starts on and one a write is in the middle of', () => {
    const whole = assistant('claude-opus-4-5', { effort: 'high' })
    const newer = assistant('claude-sonnet-4-5', { effort: 'low' })
    // A mid-line slice can leave a fragment that still parses as JSON; the
    // caller's flag is what excludes it.
    expect(modelInfoFromTail(newer, true)).toBeNull()
    expect(modelInfoFromTail(`${whole}\n${newer.slice(0, 40)}`, false)).toEqual({
      model: 'claude-opus-4-5',
      effort: 'high'
    })
  })

  it('falls back to the per-turn effort and tolerates none at all', () => {
    expect(modelInfoFromTail(assistant('claude-opus-4-5', { perTurnEffort: 'max' }), false)).toEqual({
      model: 'claude-opus-4-5',
      effort: 'max'
    })
    expect(modelInfoFromTail(assistant('claude-opus-4-5'), false)).toEqual({
      model: 'claude-opus-4-5',
      effort: null
    })
  })

  it('is not fooled by the word "assistant" inside other entries', () => {
    const text = [
      JSON.stringify({ type: 'user', message: { content: 'the "assistant" said so' } }),
      JSON.stringify({ type: 'system', role: 'assistant', message: { model: 'claude-opus-4-5' } })
    ].join('\n')
    expect(modelInfoFromTail(text, false)).toBeNull()
    expect(modelInfoFromTail('', false)).toBeNull()
  })
})

describe('parseProcessFile', () => {
  const base = {
    pid: 29735,
    sessionId: '43860fcb-ea70-4110-b4d6-d7ca2460e525',
    cwd: '/Users/x/project',
    startedAt: 100,
    updatedAt: 200,
    tmux: 'pikudclaude-63479987:@3.%3'
  }

  it('reads the tmux session out of the pane target', () => {
    expect(parseProcessFile(base)).toEqual({
      pid: 29735,
      sessionId: base.sessionId,
      cwd: '/Users/x/project',
      tmuxSession: 'pikudclaude-63479987',
      jobId: null,
      name: null,
      updatedAt: 200
    })
  })

  it('keeps the job id and name of a background session', () => {
    const bg = parseProcessFile({ ...base, tmux: undefined, jobId: '43860fcb', name: 'site rebuild' })
    expect(bg?.jobId).toBe('43860fcb')
    expect(bg?.name).toBe('site rebuild')
    expect(bg?.tmuxSession).toBeNull()
  })

  it('has no tmux session for a process started outside tmux', () => {
    expect(parseProcessFile({ ...base, tmux: null })?.tmuxSession).toBeNull()
    expect(parseProcessFile({ ...base, tmux: 'not a target' })?.tmuxSession).toBeNull()
  })

  it('falls back to startedAt when the file was never updated', () => {
    expect(parseProcessFile({ ...base, updatedAt: undefined })?.updatedAt).toBe(100)
  })

  it('rejects a conversation id that could not be a transcript name', () => {
    expect(parseProcessFile({ ...base, sessionId: '../../etc/passwd' })).toBeNull()
    expect(parseProcessFile({ ...base, sessionId: '' })).toBeNull()
  })

  it('rejects anything that is not the expected shape', () => {
    expect(parseProcessFile(null)).toBeNull()
    expect(parseProcessFile('x')).toBeNull()
    expect(parseProcessFile({ ...base, pid: '29735' })).toBeNull()
    expect(parseProcessFile({ ...base, cwd: undefined })).toBeNull()
  })
})

describe('processFileForTmux', () => {
  const file = (pid: number, tmuxSession: string | null, updatedAt: number): ClaudeProcessFile => ({
    pid,
    sessionId: `conversation-${pid}`,
    cwd: '/p',
    tmuxSession,
    jobId: null,
    name: null,
    updatedAt
  })

  it('matches by tmux session name', () => {
    const files = [file(1, 'pikudclaude-a', 10), file(2, 'pikudclaude-b', 10), file(3, null, 10)]
    expect(processFileForTmux(files, 'pikudclaude-b', () => true)?.pid).toBe(2)
    expect(processFileForTmux(files, 'pikudclaude-c', () => true)).toBeNull()
  })

  it('skips the file a crashed Claude left behind', () => {
    const files = [file(1, 'pikudclaude-a', 99), file(2, 'pikudclaude-a', 10)]
    expect(processFileForTmux(files, 'pikudclaude-a', (pid) => pid !== 1)?.pid).toBe(2)
    expect(processFileForTmux(files, 'pikudclaude-a', () => false)).toBeNull()
  })

  it('prefers the most recently updated of two live ones', () => {
    const files = [file(1, 'pikudclaude-a', 10), file(2, 'pikudclaude-a', 30), file(3, 'pikudclaude-a', 20)]
    expect(processFileForTmux(files, 'pikudclaude-a', () => true)?.pid).toBe(2)
  })
})

describe('attachTarget', () => {
  it('reads the session a pane is attached to', () => {
    expect(attachTarget('/Users/x/.local/bin/claude attach 85a0609a')).toBe('85a0609a')
    expect(attachTarget('claude attach 85a0609a')).toBe('85a0609a')
    expect(attachTarget('claude attach site rebuild')).toBe('site rebuild')
  })

  it('is null for anything that is not an attach client', () => {
    expect(attachTarget('/Users/x/.local/bin/claude')).toBeNull()
    expect(attachTarget('claude --resume 85a0609a')).toBeNull()
    expect(attachTarget('claude attach')).toBeNull()
    expect(attachTarget('claude attach --help')).toBeNull()
    expect(attachTarget('notclaude attach 85a0609a')).toBeNull()
    expect(attachTarget('-zsh')).toBeNull()
  })
})

describe('processFileForAttach', () => {
  const bg = (pid: number, jobId: string, name: string | null, updatedAt = 10): ClaudeProcessFile => ({
    pid,
    sessionId: `${jobId}-cca6-416d-9380-5f3929b12e27`,
    cwd: '/p',
    tmuxSession: null,
    jobId,
    name,
    updatedAt
  })
  const files = [bg(1, '85a0609a', 'site rebuild'), bg(2, '11112222', 'site deploy'), bg(3, '33334444', null)]

  it('matches the job id, or the start of the conversation id', () => {
    expect(processFileForAttach(files, '85a0609a', () => true)?.pid).toBe(1)
    expect(processFileForAttach(files, '33334444-cca6', () => true)?.pid).toBe(3)
  })

  it('accepts part of a name only when it singles out one session', () => {
    expect(processFileForAttach(files, 'Rebuild', () => true)?.pid).toBe(1)
    expect(processFileForAttach(files, 'site', () => true)).toBeNull()
    expect(processFileForAttach(files, 'nothing like it', () => true)).toBeNull()
  })

  it('ignores sessions whose process is gone', () => {
    expect(processFileForAttach(files, '85a0609a', (pid) => pid !== 1)).toBeNull()
    expect(processFileForAttach(files, 'site', (pid) => pid !== 2)?.pid).toBe(1)
  })
})

describe('accountFromConfig', () => {
  it('reads email, plan and organization', () => {
    expect(
      accountFromConfig({
        oauthAccount: {
          emailAddress: 'dev@example.com',
          organizationName: 'Example Ltd',
          planDisplayName: 'Max',
          organizationType: 'claude_max'
        }
      })
    ).toEqual({ email: 'dev@example.com', plan: 'Max', organization: 'Example Ltd' })
  })

  it('derives a plan name from the organization type on versions without one', () => {
    expect(
      accountFromConfig({ oauthAccount: { emailAddress: 'dev@example.com', organizationType: 'claude_pro' } })
    ).toEqual({ email: 'dev@example.com', plan: 'Pro', organization: null })
  })

  it('is null when signed out or on an API key', () => {
    expect(accountFromConfig({})).toBeNull()
    expect(accountFromConfig({ oauthAccount: null })).toBeNull()
    expect(accountFromConfig({ oauthAccount: { accountUuid: 'x' } })).toBeNull()
    expect(accountFromConfig(null)).toBeNull()
  })
})
