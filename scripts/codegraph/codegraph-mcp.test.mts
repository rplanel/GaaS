/**
 * scripts/codegraph-mcp.sh, and the opencode.jsonc command that starts it.
 * A linked worktree's .codegraph/ holds no index, so from any directory of
 * any checkout, the main one or a worktree, codegraph has to serve the main
 * checkout's (!256 R2, R3).
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import process from 'node:process'
import { after, before, describe, it } from 'node:test'

const ROOT = join(import.meta.dirname, '..', '..')
const SCRIPT = 'scripts/codegraph-mcp.sh'

/** opencode.jsonc's settings: its `//` comments dropped, a string's own `//` kept. */
const opencode = JSON.parse(
  readFileSync(join(ROOT, 'opencode.jsonc'), 'utf8')
    .replace(/("(?:[^"\\]|\\.)*")|\/\/.*/g, (_, literal?: string) => literal ?? ''),
)
const command: string[] = opencode.mcp.servers.codegraph.command

/*
 * A main checkout holding the script, a linked worktree of it where this
 * repository's agents keep theirs (.claude/worktrees/), a copy of the script
 * in no repository, an empty directory in none either, and a fake codegraph
 * that only prints its arguments.
 */
const root = realpathSync(mkdtempSync(join(tmpdir(), 'gaas-codegraph-mcp-')))
after(() => rmSync(root, { recursive: true, force: true }))
const main = join(root, 'main')
const worktree = join(main, '.claude/worktrees/agent')
const stray = join(root, 'stray')
const outside = join(root, 'outside')
const bin = join(root, 'bin')
// Layouts the script refuses rather than serve a directory that holds no
// index: a checkout with --separate-git-dir, and a bare repository (!256 R5).
const separate = join(root, 'separate')
const bare = join(root, 'bare')
// A bare repository kept in `.git` with its linked worktrees beside it, whose
// shared git directory ends in `/.git` like a normal checkout's (!256 R8).
const gitDir = join(root, 'project/.git')
const bareWorktree = join(root, 'project/main')

/**
 * Every run's environment: the fake codegraph first on PATH, and git reading
 * no user or system config and finding no repository above the fixture.
 */
const env = {
  PATH: `${bin}${delimiter}${process.env.PATH}`,
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CEILING_DIRECTORIES: root,
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=GaaS', '-c', 'user.email=gaas@example.org', ...args], { cwd, env, stdio: 'pipe' })
}

// In a hook, not at load: a load-time throw would skip the `after` above.
before(() => {
  mkdirSync(bin)
  writeFileSync(join(bin, 'codegraph'), '#!/usr/bin/env bash\nprintf \'%s\\0\' "$@"\n', { mode: 0o755 })
  for (const checkout of [main, stray]) {
    mkdirSync(join(checkout, 'scripts'), { recursive: true })
    copyFileSync(join(ROOT, SCRIPT), join(checkout, SCRIPT))
  }
  mkdirSync(join(main, 'packages/ui'), { recursive: true })
  writeFileSync(join(main, 'packages/ui/package.json'), '{}\n')
  git(main, 'init', '--quiet')
  git(main, 'add', '.')
  git(main, 'commit', '--quiet', '--message', 'fixture')
  git(main, 'worktree', 'add', '--quiet', '--detach', worktree)
  mkdirSync(outside)
  for (const checkout of [separate, bare]) {
    mkdirSync(join(checkout, 'scripts'), { recursive: true })
    copyFileSync(join(ROOT, SCRIPT), join(checkout, SCRIPT))
  }
  git(separate, 'init', '--quiet', `--separate-git-dir=${join(root, 'separate-git')}`)
  git(root, 'init', '--quiet', '--bare', bare)
  git(root, 'clone', '--quiet', '--bare', main, gitDir)
  git(root, '--git-dir', gitDir, 'worktree', 'add', '--quiet', bareWorktree)
})

/** Runs `file args` in `cwd`, and reads back what the fake codegraph was given, `[]` when it never ran. */
function run(cwd: string, [file, ...args]: string[], extraEnv: Record<string, string> = {}): { status: number | null, stderr: string, codegraph: string[] } {
  const { status, stderr, stdout } = spawnSync(file!, args, { cwd, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 10_000 })
  return { status, stderr, codegraph: stdout.split('\0').slice(0, -1) }
}

describe(SCRIPT, () => {
  const runs = [
    ['the main checkout\'s copy, run from its root', main, main],
    ['a linked worktree\'s copy, run from its root', worktree, worktree],
    ['a linked worktree\'s copy, run from a subdirectory of it', worktree, join(worktree, 'packages/ui')],
    ['a linked worktree\'s copy, run from outside any repository', worktree, outside],
  ] as const
  for (const [name, checkout, cwd] of runs) {
    it(`${name}, serves the main checkout`, () => {
      const { status, stderr, codegraph } = run(cwd, ['bash', join(checkout, SCRIPT)])
      assert.equal(status, 0, stderr)
      assert.deepEqual(codegraph, ['serve', '--mcp', '--path', main])
    })
  }

  it('in no repository, fails and serves nothing', () => {
    const { status, codegraph } = run(outside, ['bash', join(stray, SCRIPT)])
    assert.notEqual(status, 0)
    assert.deepEqual(codegraph, [])
  })

  it('started by a relative path with CDPATH exported, still serves the main checkout', () => {
    const { status, stderr, codegraph } = run(main, ['bash', SCRIPT], { CDPATH: `.:/tmp` })
    assert.equal(status, 0, stderr)
    assert.deepEqual(codegraph, ['serve', '--mcp', '--path', main])
  })

  for (const [name, checkout] of [['in a --separate-git-dir checkout', separate], ['in a bare repository', bare]] as const) {
    it(`${name}, fails loudly and serves nothing`, () => {
      const { status, stderr, codegraph } = run(outside, ['bash', join(checkout, SCRIPT)])
      assert.notEqual(status, 0)
      assert.match(stderr, /no main checkout to serve/)
      assert.deepEqual(codegraph, [])
    })
  }

  it('in a linked worktree of a bare repository kept in .git, fails loudly and serves nothing', () => {
    const { status, stderr, codegraph } = run(bareWorktree, ['bash', join(bareWorktree, SCRIPT)])
    assert.notEqual(status, 0)
    assert.match(stderr, /no main checkout to serve/)
    assert.deepEqual(codegraph, [])
  })
})

describe('opencode.jsonc\'s codegraph command', () => {
  const starts = [
    ['the main checkout\'s root', main],
    ['a subdirectory of the main checkout', join(main, 'packages/ui')],
    ['a linked worktree\'s root', worktree],
    ['a subdirectory of a linked worktree', join(worktree, 'packages/ui')],
  ] as const
  for (const [name, cwd] of starts) {
    it(`started in ${name}, serves the main checkout`, () => {
      const { status, stderr, codegraph } = run(cwd, command)
      assert.equal(status, 0, stderr)
      assert.deepEqual(codegraph, ['serve', '--mcp', '--path', main])
    })
  }

  it('started outside any repository, fails on git\'s error and serves nothing', () => {
    const { status, stderr, codegraph } = run(outside, command)
    assert.notEqual(status, 0)
    assert.match(stderr, /not a git repository/)
    // no script was even tried, from a path the failed lookup left empty
    assert.doesNotMatch(stderr, /codegraph-mcp\.sh/)
    assert.deepEqual(codegraph, [])
  })
})
