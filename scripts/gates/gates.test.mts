/**
 * The gates' wiring: which workspace project each root script reaches, and
 * what CI runs. Nothing else fails when a project drops out of a root script
 * or a step drops out of CI: every check stays green, it just checks less
 * (#214, !226 R2–R6).
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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
