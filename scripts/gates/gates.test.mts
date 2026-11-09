/**
 * The gates' wiring: which workspace project each root script reaches, and
 * what CI runs. Nothing else fails when a project drops out of a root script
 * or a step drops out of CI: every check stays green, it just checks less
 * (#214, !226 R2–R6).
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

const ROOT = join(import.meta.dirname, '..', '..')

function read(path: string): string {
  return readFileSync(join(ROOT, path), 'utf8')
}

const rootScripts: Record<string, string> = JSON.parse(read('package.json')).scripts

/** A workspace project, as `pnpm-workspace.yaml` lists it. */
interface Project {
  dir: string
  name: string
  scripts: Record<string, string>
}

const projects: Project[] = (() => {
  const workspace = read('pnpm-workspace.yaml')
  const list = workspace.split(/^packages:\n/m)[1]?.split(/^\S/m)[0] ?? ''
  return [...list.matchAll(/^\s+-\s+(\S+)\s*$/gm)].map(([, dir]) => {
    const manifest = JSON.parse(read(join(dir!, 'package.json')))
    return { dir: dir!, name: manifest.name, scripts: manifest.scripts ?? {} }
  })
})()

/**
 * Root scripts deliberately leave a project's script out, and why. Anything
 * listed here must also be stated as unchecked in the root AGENTS.md.
 */
const LEFT_OUT: Record<string, Record<string, string>> = {
  typecheck: { '@gaas/docs': 'fails inside Docus\'s own files (docs/AGENTS.md)' },
}

/**
 * Each `pnpm --filter … [run] <script>` step of a root script, in order, with
 * its filters. A step that runs another root script is followed into it.
 */
function filteredSteps(script: string): { filters: string[], script: string }[] {
  const command = rootScripts[script]
  assert.ok(command, `root script ${script}`)
  return command.split('&&').map(step => step.trim()).flatMap((step) => {
    const nested = step.match(/^pnpm run (\S+)$/)
    if (nested)
      return filteredSteps(nested[1]!)
    const filters = [...step.matchAll(/--filter (\S+)/g)].map(([, filter]) => filter!.replace(/^'|'$/g, ''))
    if (filters.length === 0)
      return []
    const words = step.split(/\s+/)
    return [{ filters, script: words[words.length - 1]! }]
  })
}

function matches(filter: string, project: Project): boolean {
  if (filter.startsWith('./'))
    return filter.endsWith('/**') ? project.dir.startsWith(filter.slice(2, -2)) : project.dir === filter.slice(2)
  return filter === project.name
}

describe('the root scripts reach every workspace project', () => {
  for (const script of ['lint', 'dev:prepare', 'typecheck', 'test']) {
    for (const project of projects.filter(candidate => candidate.scripts[script])) {
      const leftOut = LEFT_OUT[script]?.[project.name]
      it(`${script} ${leftOut ? 'leaves out' : 'runs'} ${project.name}`, () => {
        const reached = filteredSteps(script)
          .some(step => step.script === script && step.filters.some(filter => matches(filter, project)))
        assert.equal(reached, !leftOut, leftOut ?? `pnpm ${script} does not reach ${project.dir}`)
      })
    }
  }

  it('prepares the playground after the packages, whose stub it reads', () => {
    const steps = filteredSteps('dev:prepare')
    const packages = steps.findIndex(step => step.filters.includes('./packages/**'))
    const playground = steps.findIndex(step => step.filters.includes('gaas-playground'))
    assert.ok(packages >= 0 && playground > packages, 'gaas-playground is prepared in a later step than ./packages/**')
  })

  it('runs the root scripts/ tests within pnpm test', () => {
    assert.match(rootScripts.test!, /&& pnpm run test:scripts$/)
    assert.equal(rootScripts['test:scripts'], 'node --test \'scripts/*/*.test.mts\'')
  })
})

describe('CI and release:check run the same gates', () => {
  /** The `- pnpm …` lines of test:packages' script, in order. */
  const ciSteps = (() => {
    const ci = read('.gitlab-ci.yml')
    const job = ci.split(/^test:packages:\n/m)[1]?.split(/^\S/m)[0] ?? ''
    const script = job.split(/^ {2}script:\n/m)[1]?.split(/^ {2}\S/m)[0] ?? ''
    return [...script.matchAll(/^ {4}- (pnpm .+)$/gm)].map(([, step]) => step!.trim())
  })()

  it('test:packages runs every step of release:check, in order, after its install', () => {
    const releaseSteps = rootScripts['release:check']!.split('&&').map(step => step.trim().replace(/^pnpm run /, 'pnpm '))
    assert.deepEqual(ciSteps, ['pnpm install --frozen-lockfile', ...releaseSteps])
  })

  for (const [script, docsScript] of [['docs:generate', 'generate'], ['docs:check', 'test:generated']] as const) {
    it(`${script} runs @gaas/docs's ${docsScript}`, () => {
      // A filter that matches nothing exits 0, so the step would check nothing
      const docs = projects.find(project => project.name === '@gaas/docs')!
      assert.ok(docs.scripts[docsScript], `@gaas/docs has a ${docsScript} script`)
      const reached = filteredSteps(script)
        .some(step => step.script === docsScript && step.filters.some(filter => matches(filter, docs)))
      assert.ok(reached, `pnpm ${script} does not reach ${docs.dir}'s ${docsScript}`)
    })
  }

  it('checks the generated docs right after generating them', () => {
    // docs:check reads docs/.output, which only docs:generate writes (#220)
    assert.match(rootScripts['release:check']!, /&& pnpm run docs:generate && pnpm run docs:check$/)
  })

  it('the docs build fails on a route that answers an error', () => {
    assert.match(read('docs/nuxt.config.ts'), /^\s*failOnError: true\s*$/m)
  })
})

describe('the reuse:lint job ADR 0007 promises', () => {
  // ADR 0007 says a REUSE check runs on every merge request; #212 found the
  // job missing while every other gate stayed green. #154 adds it.
  /** A job's block of .gitlab-ci.yml, or '' when no such job. */
  const job = (name: string) =>
    read('.gitlab-ci.yml').split(new RegExp(`^${name}:\\n`, 'm'))[1]?.split(/^\S/m)[0] ?? ''

  /** A block's `rules:` lines, in order, `when:` included. */
  const rules = (block: string) => {
    const body = block.split(/^ {2}rules:\n/m)[1]?.split(/^ {2}\S/m)[0] ?? ''
    return [...body.matchAll(/^ {4}(.+)$/gm)].map(([, line]) => line!.trim())
  }

  it('exists', () => {
    assert.ok(job('reuse:lint'), 'no reuse:lint job in .gitlab-ci.yml')
  })

  it('runs reuse lint in the test stage, in fsfe/reuse:6, failing the pipeline and superseding the run it interrupts', () => {
    const block = job('reuse:lint')
    assert.match(block, /^ {2}stage: test$/m)
    assert.match(block, /^ {2}image: fsfe\/reuse:6$/m)
    assert.match(block, /^ {2}script:\n {4}- reuse lint$/m)
    // allow_failure would turn the job's findings into a warning
    assert.doesNotMatch(block, /^ {2}allow_failure:/m)
    // both rules take a job-level `when:`, which neither overrides
    assert.doesNotMatch(block, /^ {2}when:/m)
    // without it, a superseded pipeline runs to completion
    assert.match(block, /^ {2}interruptible: true$/m)
  })

  it('runs on the same rules as test:packages, `when:` lines included', () => {
    assert.deepEqual(rules(job('reuse:lint')), rules(job('test:packages')))
  })
})

describe('every client starts codegraph through scripts/codegraph-mcp.sh', () => {
  // A bare `codegraph serve --mcp` serves the session's own checkout, whose
  // .codegraph/ holds no index in a linked worktree, while every gate stays
  // green (!256 R4). scripts/codegraph/ runs the command; this pins it.
  /** opencode.jsonc's settings: its `//` comments dropped, a string's own `//` kept. */
  const opencode = JSON.parse(read('opencode.jsonc').replace(/("(?:[^"\\]|\\.)*")|\/\/.*/g, (_, literal?: string) => literal ?? ''))

  it('opencode.jsonc\'s codegraph command runs the script, which exists', () => {
    const command: string[] = opencode.mcp.servers.codegraph.command
    const script = command.join(' ').match(/\bscripts\/\S+?\.sh\b/)?.[0]
    assert.equal(script, 'scripts/codegraph-mcp.sh', `the codegraph server's command, ${JSON.stringify(command)}, does not run scripts/codegraph-mcp.sh`)
    assert.ok(existsSync(join(ROOT, script)), 'scripts/codegraph-mcp.sh, which the codegraph server\'s command runs, is missing')
  })

  it('.mcp.json\'s codegraph command is the same, so the two clients cannot drift (!256 R1)', () => {
    const command: string[] = opencode.mcp.servers.codegraph.command
    const claude = JSON.parse(read('.mcp.json')).mcpServers.codegraph
    assert.deepEqual([claude.command, ...claude.args], command, `.mcp.json's codegraph command, ${JSON.stringify([claude.command, ...claude.args])}, differs from opencode.jsonc's, ${JSON.stringify(command)}`)
  })
})

describe('REUSE.toml labels every vendored skill directory', () => {
  // Unlike an arbitrary copied file, a vendored skill is enumerable: it is
  // always a directory under an `.agents/skills/` folder. The catch-all
  // entry would pass `reuse:lint` over a skill whose entry is forgotten,
  // wrongly labelling its author's work as GaaS's (#235, #236), so this
  // comparison closes the one enumerable part of that risk.
  //
  // Skill directories GaaS wrote itself: the catch-all entry labels them
  // rightly, so no override annotation names them (REUSE.toml's header).
  const GAAS_OWN = [
    '.agents/skills/endpoint-blast-radius',
    '.agents/skills/gaas-cli-dev',
  ]

  /**
   * The skill files `reuse lint` sees under `cwd`. `git ls-files` lists
   * exactly what git tracks or would add; the disk also holds
   * evlog-generated, gitignored skill folders (`.gitignore`) that
   * `reuse lint` never reads, so a disk walk would fail a local run on a
   * folder CI never sees. The pathspec keeps the listing to skill files:
   * CI keeps the pnpm store inside its checkout (`.gitlab-ci.yml`'s
   * `store-dir`), unignored, and listing it would overflow the buffer
   * (`spawnSync git ENOBUFS`).
   */
  const listedSkillFiles = (cwd: string) =>
    execFileSync(
      'git',
      ['ls-files', '--cached', '--others', '--exclude-standard', '--', ':(glob)**/.agents/skills/**'],
      { cwd, encoding: 'utf8' },
    ).split('\n').filter(Boolean)

  /**
   * The skill files grouped by the skill directory each is under; a file
   * a skills folder holds directly is a group of its own, so the check
   * demands an annotation for it too — every child of `.agents/skills/`,
   * a directory or a file (#236). A file in no skills folder is left
   * out of the groups.
   */
  const grouped = (files: string[]): [dir: string, files: string[]][] => {
    const groups = new Map<string, string[]>()
    for (const file of files) {
      const dir = file.match(/^((?:.*\/)?\.agents\/skills\/[^/]+)(?:\/.*)?$/)?.[1]
      if (dir)
        groups.set(dir, [...groups.get(dir) ?? [], file])
    }
    return [...groups]
      .map(([dir, files]) => [dir, files.sort()] as [string, string[]])
      .sort(([a], [b]) => a.localeCompare(b))
  }
  const skillFiles = grouped(listedSkillFiles(ROOT))

  /** The path globs of a REUSE.toml's `precedence = "override"` annotations. */
  const annotationGlobs = (toml: string) =>
    toml
      .split(/^\[\[annotations\]\]\n/m)
      .slice(1)
      .filter(block => /^precedence = "override"$/m.test(block))
      .flatMap((block) => {
        const array = block.split(/^path = \[\n/m)[1]?.split(/^\]/m)[0]
        if (array)
          // only a line's first quoted string counts, so a commented-out
          // entry — `# "…"` — does not
          return [...array.matchAll(/^\s*"([^"]+)"/gm)].map(([, glob]) => glob!)
        return [...block.matchAll(/^path = "([^"]+)"$/gm)].map(([, glob]) => glob!)
      })
  const overrideGlobs = annotationGlobs(read('REUSE.toml'))

  /**
   * A REUSE.toml glob, matched whole against a workspace path: `**`
   * spans directories, `*` stays in one. Nothing else is special to
   * REUSE's globs, so `?` and every other character are literal.
   */
  const matchesGlob = (glob: string, path: string) => {
    // One left-to-right pass: the constructs a `**` expands to contain `*`
    // themselves, so translating them in sequence would re-scan them.
    const pattern = glob.replace(/\*\*\/|\*\*|\*|[^*]+/g, token => token === '**/'
      ? '(?:.*/)?'
      : token === '**'
        ? '.*'
        : token === '*'
          ? '[^/]*'
          : token.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    return new RegExp(`^${pattern}$`).test(path)
  }

  /**
   * The first file of a skill that no override glob labels, `undefined`
   * when every file is labelled.
   */
  const unlabelled = (globs: string[], files: string[]) =>
    files.find(file => !globs.some(glob => matchesGlob(glob, file)))

  it('lists skill directories from the files git sees', () => {
    assert.ok(
      skillFiles.some(([dir]) => dir.startsWith('.agents/skills/')),
      'no skill directory found under .agents/skills/, where the skills CLI installs them',
    )
    assert.ok(
      skillFiles.some(([dir]) => !dir.startsWith('.agents/skills/')),
      'no skill directory found outside the root .agents/skills/, where packages vendor their own',
    )
  })

  it('lists an untracked skill file, and neither a gitignored skill nor a non-skill file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gates-skill-files-'))
    try {
      execFileSync('git', ['init'], { cwd: dir })
      mkdirSync(join(dir, '.agents/skills/fake-vendored-skill'), { recursive: true })
      writeFileSync(join(dir, '.agents/skills/fake-vendored-skill/SKILL.md'), '#')
      // a gitignored skill folder, and a file that is no skill, stay out
      writeFileSync(join(dir, '.gitignore'), 'fake-ignored-skill/\n')
      mkdirSync(join(dir, '.agents/skills/fake-ignored-skill'), { recursive: true })
      writeFileSync(join(dir, '.agents/skills/fake-ignored-skill/SKILL.md'), '#')
      writeFileSync(join(dir, 'README.md'), '#')
      assert.deepEqual(
        listedSkillFiles(dir),
        ['.agents/skills/fake-vendored-skill/SKILL.md'],
        'git ls-files lists the wrong files for reuse lint to read',
      )
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('groups a file a skills folder holds directly', () => {
    assert.deepEqual(
      grouped([
        '.agents/skills/single-file-skill.md',
        'packages/ui/.agents/skills/nuxt-ui/SKILL.md',
        'packages/ui/.agents/skills/nuxt-ui/references/button.md',
        'docs/content/index.md',
      ]),
      [
        ['.agents/skills/single-file-skill.md', ['.agents/skills/single-file-skill.md']],
        ['packages/ui/.agents/skills/nuxt-ui', ['packages/ui/.agents/skills/nuxt-ui/SKILL.md', 'packages/ui/.agents/skills/nuxt-ui/references/button.md']],
      ],
    )
  })

  it('every declared GaaS-own skill is in the files git sees', () => {
    for (const own of GAAS_OWN)
      assert.ok(skillFiles.some(([dir]) => dir === own), `${own} is declared GaaS's own skill but the files git sees do not show it`)
  })

  it('leaves the catch-all out: no override glob matches a made-up skill', () => {
    assert.ok(
      overrideGlobs.every(glob => !matchesGlob(glob, '.agents/skills/zz-made-up-skill/SKILL.md')),
      'an override glob matches a made-up skill path, so the annotations pin no real skill',
    )
  })

  it('matches REUSE globs without crossing what their `*` cannot span', () => {
    assert.ok(matchesGlob('a/*', 'a/b'))
    assert.ok(!matchesGlob('a/*', 'a/b/c'), '`*` spans directories')
    assert.ok(!matchesGlob('a/*', 'ab'), '`*` crosses a segment boundary without a `/`')
    assert.ok(matchesGlob('.x/**', '.x/SKILL.md'))
    assert.ok(!matchesGlob('.x/**', 'xx/SKILL.md'), '`.` acts as a regex wildcard')
    assert.ok(matchesGlob('a+b/**', 'a+b/SKILL.md'))
    assert.ok(!matchesGlob('a+b/**', 'ab/SKILL.md'), '`+` acts as a regex quantifier')
    assert.ok(!matchesGlob('a/**', 'a'), 'a trailing `/**` labels only what is under the path')
    assert.ok(matchesGlob('a?b/**', 'a?b/SKILL.md'))
    assert.ok(!matchesGlob('a?b/**', 'axb/SKILL.md'), '`?` is a wildcard')
  })

  it('a glob naming only the folder labels none of its files', () => {
    const files = ['.agents/skills/pnpm/SKILL.md', '.agents/skills/pnpm/references/best-practices-ci.md']
    assert.ok(unlabelled(['.agents/skills/pnpm/**'], files) === undefined)
    assert.ok(unlabelled(['.agents/skills/pnpm'], files) !== undefined, 'the folder path alone is treated as a label')
    assert.ok(unlabelled(['.agents/skills/pnp*'], files) !== undefined, '`*` matches into the file path')
    assert.ok(unlabelled(['.agents/skills/pnpm/*'], files) !== undefined, '`*` spans into a nested file')
  })

  it('a commented-out array entry labels nothing', () => {
    const toml = [
      '[[annotations]]',
      'path = [',
      '  ".agents/skills/a/**",',
      '  # ".agents/skills/b/**",',
      ']',
      'precedence = "override"',
      '',
    ].join('\n')
    assert.deepEqual(annotationGlobs(toml), ['.agents/skills/a/**'])
  })

  for (const [skillDir, files] of skillFiles) {
    it(`${skillDir} is labelled by an override annotation, or is GaaS's skill`, () => {
      const file = unlabelled(overrideGlobs, files)
      assert.ok(
        file === undefined || GAAS_OWN.includes(skillDir),
        `${file} is matched by no override annotation, so reuse:lint would pass it labelled only as GaaS's work by the catch-all (#235): give ${skillDir} an entry in REUSE.toml, or declare it GaaS's own here`,
      )
    })
  }
})
