/**
 * The gates' wiring: which workspace project each root script reaches, and
 * what CI runs. Nothing else fails when a project drops out of a root script
 * or a step drops out of CI: every check stays green, it just checks less
 * (#214, !226 R2–R6).
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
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

  /** Every `.agents/skills/` child directory in the workspace, on disk. */
  const skillDirs = (() => {
    // Not the workspace's own files, so not its skills either: other
    // projects' source, package installs, and build output.
    const NOT_WORKSPACE = new Set(['.git', 'node_modules', 'repos', 'dist', 'coverage', '.nuxt', '.output'])
    const dirs: string[] = []
    const walk = (dir: string) => {
      for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
        if (!entry.isDirectory() || NOT_WORKSPACE.has(entry.name))
          continue
        const rel = dir === '' ? entry.name : `${dir}/${entry.name}`
        if (entry.name === 'skills' && (dir === '.agents' || dir.endsWith('/.agents'))) {
          dirs.push(...readdirSync(join(ROOT, rel), { withFileTypes: true })
            .filter(child => child.isDirectory())
            .map(child => `${rel}/${child.name}`))
        }
        else {
          walk(rel)
        }
      }
    }
    walk('')
    return dirs.sort()
  })()

  /** The path globs of REUSE.toml's `precedence = "override"` annotations. */
  const overrideGlobs = read('REUSE.toml')
    .split(/^\[\[annotations\]\]\n/m)
    .slice(1)
    .filter(block => /^precedence = "override"$/m.test(block))
    .flatMap((block) => {
      const array = block.split(/^path = \[\n/m)[1]?.split(/^\]/m)[0]
      if (array)
        return [...array.matchAll(/"([^"]+)"/g)].map(([, glob]) => glob!)
      return [...block.matchAll(/^path = "([^"]+)"$/gm)].map(([, glob]) => glob!)
    })

  /**
   * A REUSE.toml glob, matched whole against a workspace path: `**` spans
   * directories, `*` stays in one, and a glob ending in `/**` names the
   * directory itself as well as what is under it. `?` is translated too,
   * so it cannot leak into the regex as a quantifier; no annotation uses
   * it so far.
   */
  const matchesGlob = (glob: string, path: string) => {
    const base = glob.endsWith('/**') ? glob.slice(0, -3) : glob
    // One left-to-right pass: the constructs a `**` expands to contain `*`
    // themselves, so translating them in sequence would re-scan them.
    const pattern = base.replace(/\*\*\/|\*\*|\*|\?|[^*?]+/g, token => token === '**/'
      ? '(?:.*/)?'
      : token === '**'
        ? '.*'
        : token === '*'
          ? '[^/]*'
          : token === '?'
            ? '.'
            : token.replace(/[.+^${}()|[\]\\]/g, '\\$&'))
    return new RegExp(`^${pattern}$`).test(path)
  }

  it('walks skill directories on disk', () => {
    assert.ok(
      skillDirs.some(dir => dir.startsWith('.agents/skills/')),
      'the walk finds no skill directory under .agents/skills/, where the skills CLI installs them',
    )
  })

  it('every declared GaaS-own skill is on disk', () => {
    for (const own of GAAS_OWN)
      assert.ok(skillDirs.includes(own), `${own} is declared GaaS's own skill but is not on disk`)
  })

  for (const skillDir of skillDirs) {
    it(`${skillDir} is labelled by an override annotation, or is GaaS's skill`, () => {
      assert.ok(
        overrideGlobs.some(glob => matchesGlob(glob, skillDir)) || GAAS_OWN.includes(skillDir),
        `${skillDir} is matched by no override annotation, so reuse:lint would pass it labelled only as GaaS's work by the catch-all (#235): give it an entry in REUSE.toml, or declare it GaaS's own here`,
      )
    })
  }
})
