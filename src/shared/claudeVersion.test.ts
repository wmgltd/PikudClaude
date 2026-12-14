import { describe, expect, it } from 'vitest'
import {
  buildRestartCommand,
  compareVersions,
  isOutdated,
  outdatedSessionIds,
  parseClaudeVersion,
  parseClaudeVersionOutput
} from './claudeVersion'

describe('parseClaudeVersion', () => {
  it('accepts the version string Claude Code reports as its pane command', () => {
    expect(parseClaudeVersion('2.1.308')).toBe('2.1.308')
    expect(parseClaudeVersion(' 2.1.308 ')).toBe('2.1.308')
    expect(parseClaudeVersion('2.2.0-beta.1')).toBe('2.2.0-beta.1')
  })

  it('rejects shells and non-native Claude processes', () => {
    for (const c of ['-zsh', 'zsh', 'node', 'claude', 'vim', '', undefined, null]) {
      expect(parseClaudeVersion(c)).toBeNull()
    }
  })
})

describe('parseClaudeVersionOutput', () => {
  it('reads `claude --version`', () => {
    expect(parseClaudeVersionOutput('2.1.310 (Claude Code)\n')).toBe('2.1.310')
    expect(parseClaudeVersionOutput('nothing here')).toBeNull()
  })
})

describe('compareVersions', () => {
  it('compares numerically, not lexically', () => {
    expect(compareVersions('2.1.308', '2.1.310')).toBe(-1)
    expect(compareVersions('2.1.9', '2.1.10')).toBe(-1)
    expect(compareVersions('2.2.0', '2.1.999')).toBe(1)
    expect(compareVersions('2.1.310', '2.1.310')).toBe(0)
    expect(compareVersions('2.1.310-beta.2', '2.1.310')).toBe(0)
  })
})

describe('isOutdated / outdatedSessionIds', () => {
  it('only flags a native Claude pane that is behind the installed binary', () => {
    expect(isOutdated('2.1.308', '2.1.310')).toBe(true)
    expect(isOutdated('2.1.310', '2.1.310')).toBe(false)
    // User rolled the symlink back: not our business.
    expect(isOutdated('2.1.311', '2.1.310')).toBe(false)
    expect(isOutdated(null, '2.1.310')).toBe(false)
    expect(isOutdated('2.1.308', null)).toBe(false)
  })

  it('lists the stale sessions', () => {
    expect(
      outdatedSessionIds({
        installed: '2.1.310',
        running: { a: '2.1.308', b: '2.1.310', c: null, d: '2.1.303' }
      })
    ).toEqual(['a', 'd'])
    expect(outdatedSessionIds({ installed: null, running: { a: '2.1.308' } })).toEqual([])
  })
})

describe('buildRestartCommand', () => {
  it('resumes the known conversation, defaulting the command to `claude`', () => {
    expect(buildRestartCommand(undefined, 'abc', true)).toBe('claude --resume abc')
    expect(buildRestartCommand('', 'abc', true)).toBe('claude --resume abc')
    expect(buildRestartCommand('claude', 'abc', false)).toBe('claude --resume abc')
  })

  it('keeps extra flags and replaces any resume/continue flag already there', () => {
    expect(buildRestartCommand('claude --model opus', 'abc', true)).toBe(
      'claude --resume abc --model opus'
    )
    expect(buildRestartCommand('claude --continue', 'abc', true)).toBe('claude --resume abc')
    expect(buildRestartCommand('claude -c --verbose', 'abc', true)).toBe(
      'claude --resume abc --verbose'
    )
    expect(buildRestartCommand('claude --resume old --verbose', 'abc', true)).toBe(
      'claude --resume abc --verbose'
    )
    expect(buildRestartCommand('claude --resume=old', 'abc', true)).toBe('claude --resume abc')
    expect(buildRestartCommand('claude -r --verbose', 'abc', true)).toBe(
      'claude --resume abc --verbose'
    )
  })

  it('falls back to the picker when the conversation is ambiguous, fresh start when there is none', () => {
    expect(buildRestartCommand('claude', null, true)).toBe('claude --resume')
    expect(buildRestartCommand('claude -c', null, true)).toBe('claude --resume')
    expect(buildRestartCommand('claude', null, false)).toBe('claude')
    expect(buildRestartCommand('claude --model opus', null, false)).toBe('claude --model opus')
  })

  it('accepts an absolute path to claude and refuses anything else', () => {
    expect(buildRestartCommand('/opt/homebrew/bin/claude', 'abc', true)).toBe(
      '/opt/homebrew/bin/claude --resume abc'
    )
    expect(buildRestartCommand('npm run dev', 'abc', true)).toBeNull()
    expect(buildRestartCommand('claudette', 'abc', true)).toBeNull()
  })
})
