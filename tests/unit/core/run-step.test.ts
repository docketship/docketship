// docketship#3257: a thread that asks James to run something writes a Run step beside its brief: `<!-- docketship:run {...} -->`.
// The hub reads it (Zod, dropped when invalid), resolves its gate, and builds the one paste-ready block.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { setStepMachine, stepMachineName } from '../../../src/core/step-machine.js'
import { newestRun, parseRunComment, runBlock, runCommentText, runGate, type RunStep } from '../../../src/core/run-step.js'

const AFTER: RunStep = {
  when: { kind: 'after-merge', pr: 3260, base: 'develop' },
  where: { machine: 'Beta', repo: 'docketship/docketship', ref: 'develop', dir: 'infra/relay', awsProfile: 'example-org' },
  command: 'pulumi up --stack prod',
  changes: 'the relay worker route',
}
const NOW: RunStep = { when: { kind: 'now', sha: 'abc1234def' }, where: { machine: 'Beta', repo: 'docketship/docketship', ref: 'abc1234def', dir: '.' }, command: 'pulumi preview', changes: 'read-only' }

describe('parseRunComment', () => {
  const installed = stepMachineName()
  afterEach(() => void setStepMachine(installed))

  it('reads a valid run comment', () => {
    expect(parseRunComment(runCommentText(AFTER))).toEqual(AFTER)
  })

  it('fills the machine (the hub\'s configured step machine), dir (.) and ref (the sha, or the base) when the thread leaves them out', () => {
    setStepMachine('Beta')
    const comment = '<!-- docketship:run {"when":{"kind":"now","sha":"abc1234def"},"where":{"repo":"o/r"},"command":"pulumi preview","changes":"read-only"} -->'
    expect(parseRunComment(comment)).toEqual({ when: { kind: 'now', sha: 'abc1234def' }, where: { machine: 'Beta', repo: 'o/r', ref: 'abc1234def', dir: '.' }, command: 'pulumi preview', changes: 'read-only' })
    const after = '<!-- docketship:run {"when":{"kind":"after-merge","pr":9,"base":"develop"},"where":{"repo":"o/r"},"command":"x","changes":"a bucket"} -->'
    expect(parseRunComment(after)?.where.ref).toBe('develop')
  })

  it('names the hub machine when no step machine is configured, and keeps a machine the comment names', () => {
    const comment = '<!-- docketship:run {"when":{"kind":"now","sha":"abc1234def"},"where":{"repo":"o/r"},"command":"x","changes":"read-only"} -->'
    expect(parseRunComment(comment)?.where.machine).toBe('the hub machine')
    setStepMachine('Beta')
    expect(parseRunComment(comment.replace('"repo":"o/r"', '"repo":"o/r","machine":"Gamma"'))?.where.machine).toBe('Gamma')
  })

  it('drops a comment that is not valid: bad JSON, no command, a multi-line command, an unknown when, a dir that leaves the repo', () => {
    const bad = (json: string): string => `<!-- docketship:run ${json} -->`
    expect(parseRunComment(bad('{nope'))).toBeNull()
    expect(parseRunComment(bad(JSON.stringify({ ...AFTER, command: '' })))).toBeNull()
    expect(parseRunComment(bad(JSON.stringify({ ...AFTER, command: 'a\nb' })))).toBeNull()
    expect(parseRunComment(bad(JSON.stringify({ ...AFTER, when: { kind: 'later' } })))).toBeNull()
    expect(parseRunComment(bad(JSON.stringify({ ...AFTER, where: { ...AFTER.where, dir: '../etc' } })))).toBeNull()
    expect(parseRunComment(bad(JSON.stringify({ ...AFTER, where: { ...AFTER.where, dir: '/etc' } })))).toBeNull()
  })

  it('needs the marker to open the comment, so a quoted copy in a reply does not count', () => {
    expect(parseRunComment(`> ${runCommentText(AFTER)}`)).toBeNull()
    expect(parseRunComment(`reply\n${runCommentText(AFTER)}`)).toBeNull()
  })

  it('keeps `-->` inside a field from ending the comment early', () => {
    const run = { ...AFTER, changes: 'a --> b' }
    expect(parseRunComment(runCommentText(run))).toEqual(run)
  })
})

describe('newestRun', () => {
  it('takes the newest valid run comment in posting order, skipping an invalid newer one', () => {
    const older = runCommentText({ ...NOW, command: 'older' })
    const newer = runCommentText({ ...NOW, command: 'newer' })
    expect(newestRun(['chatter', older, newer])?.command).toBe('newer')
    expect(newestRun([older, '<!-- docketship:run {oops -->'])?.command).toBe('older')
    expect(newestRun(['chatter'])).toBeNull()
  })
})

describe('runGate', () => {
  it('is open for a step that runs now', () => {
    expect(runGate(NOW, null)).toEqual({ open: true, label: 'Runs now, at abc1234' })
  })

  it('is closed while the named PR is open, and says what it waits on', () => {
    expect(runGate(AFTER, 'open')).toEqual({ open: false, label: 'Waits on #3260 merging into develop', waitsOn: 3260 })
  })

  it('is open once the PR merged', () => {
    expect(runGate(AFTER, 'merged')).toEqual({ open: true, label: 'Runs after #3260 merged into develop; develop holds it now' })
  })

  it('stays closed when the hub holds no state for the PR, or the PR closed unmerged', () => {
    expect(runGate(AFTER, null).open).toBe(false)
    expect(runGate(AFTER, 'closed')).toEqual({ open: false, label: '#3260 closed without merging; this step cannot run', waitsOn: 3260 })
  })
})

describe('runBlock', () => {
  it('creates a worktree at the ref, moves into dir, sets AWS_PROFILE, runs the command with output teed to a file, and removes the worktree', () => {
    const block = runBlock(AFTER)
    expect(block).toMatch(/git clone[^\n]*'https:\/\/github\.com\/docketship\/docketship\.git'/)
    expect(block).toMatch(/fetch[^\n]*'develop'/)
    expect(block).toMatch(/worktree add[^\n]*--detach/)
    expect(block).toMatch(/cd [^\n]*'infra\/relay'/)
    expect(block).toMatch(/export AWS_PROFILE='example-org'/)
    expect(block).toMatch(/pulumi up --stack prod[^\n]*tee /)
    expect(block).toMatch(/Output saved to: /)
    expect(block).toMatch(/worktree remove --force/)
    expect(block.indexOf('worktree add')).toBeLessThan(block.indexOf('export AWS_PROFILE'))
    expect(block.indexOf('export AWS_PROFILE')).toBeLessThan(block.indexOf('pulumi up'))
    expect(block.indexOf('pulumi up')).toBeLessThan(block.indexOf('worktree remove'))
  })

  it('omits AWS_PROFILE when the step names none', () => {
    expect(runBlock(NOW)).not.toContain('AWS_PROFILE')
  })

  it('shell-quotes every field, so a hostile repo, ref, dir or profile stays one word', () => {
    const hostile: RunStep = { ...AFTER, where: { machine: 'Beta', repo: 'o/r; touch /tmp/pwn-repo', ref: "x'; touch /tmp/pwn-ref; '", dir: '$(touch /tmp/pwn-dir)', awsProfile: '`touch /tmp/pwn-aws`' } }
    const block = runBlock(hostile)
    expect(block).toContain(`'https://github.com/o/r; touch /tmp/pwn-repo.git'`)
    expect(block).toContain(`'x'\\''; touch /tmp/pwn-ref; '\\'''`)
    expect(block).toContain(`'$(touch /tmp/pwn-dir)'`)
    expect(block).toContain("export AWS_PROFILE='`touch /tmp/pwn-aws`'")
  })

  it('runs the steps in order against a real repo, then removes the worktree (git rewrites the GitHub URL to a local repo; the command is a cat)', () => {
    const src = mkdtempSync(join(tmpdir(), 'run-step-'))
    const repo = join(src, 'local', 'repo.git')
    const git = (args: string[], cwd: string): string => execFileSync('git', args, { cwd, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: src, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } })
    mkdirSync(join(repo, 'sub'), { recursive: true })
    git(['init', '-q', '-b', 'develop'], repo)
    writeFileSync(join(repo, 'sub', 'file'), 'hi\n')
    git(['add', '.'], repo)
    git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'one'], repo)
    const block = runBlock({ ...NOW, where: { machine: 'Beta', repo: 'local/repo', ref: 'develop', dir: 'sub', awsProfile: 'p1' }, command: 'cat file; echo "profile=$AWS_PROFILE"' })
    const out = execFileSync('bash', ['-c', block], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: src, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${src}/.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/' },
    })
    expect(out).toContain('hi')
    expect(out).toContain('profile=p1')
    const saved = /Output saved to: (\S+)/.exec(out)?.[1] ?? ''
    expect(readFileSync(saved, 'utf8')).toContain('hi')
    expect(existsSync(join(dirname(saved), 'wt'))).toBe(false)
  })
})
