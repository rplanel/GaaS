/**
 * The generated Life of an analysis page and the links its chart opens
 * (#220). Run after `generate`, which writes `.output/public`: the root
 * `docs:check` script, which `test:packages` and `release:check` run right
 * after `docs:generate`.
 *
 * The chart draws only in the browser, so the prerendered page carries what
 * a reader without it gets: the fallback sentence and the numbered list. The
 * explanations' links render only in the browser too, so `generate`'s crawler
 * never follows them; this checks each against the pages it wrote.
 *
 * It also checks the output's layout, the URL a page starts at when GitLab
 * Pages adds a slash, the overview's links to the package pages, and that
 * every absolute link names a public host.
 */
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { before, describe, it } from 'node:test'
import { runInNewContext } from 'node:vm'
import { lifeOfAnAnalysisExplanations } from '../app/utils/lifeOfAnAnalysisExplanations.ts'

const DOCS = join(import.meta.dirname, '..')
const PUBLIC = join(DOCS, '.output', 'public')

assert.ok(existsSync(PUBLIC), `${PUBLIC} is missing: run \`pnpm docs:generate\` first`)

/** A route's prerendered HTML, written as `a/b/index.html` (`nuxt.config.ts`). */
function pageHtml(path: string): string {
  const file = join(PUBLIC, path.replace(/^\//, ''), 'index.html')
  assert.ok(existsSync(file), `${path} was not prerendered (${file})`)
  return readFileSync(file, 'utf8')
}

function visibleText(html: string): string {
  return html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
}

describe('every route is a folder with an index.html', () => {
  // GitLab Pages answers /a/b from the folder a/b/ when one exists, and the
  // folder exists for every route because it holds the route's _payload.json.
  // A flat a/b.html beside it is never served: /a/b redirects to /a/b/,
  // which answers 404 (Docus writes flat files unless the config says not to).
  it('with no flat .html beside a folder of the same name', () => {
    const flat: string[] = []
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory())
          walk(full)
        else if (entry.name.endsWith('.html') && existsSync(full.slice(0, -'.html'.length)))
          flat.push(relative(PUBLIC, full))
      }
    }
    walk(PUBLIC)
    assert.deepEqual(flat, [])
  })
})

/** Every prerendered route, from the `index.html` files `generate` wrote. */
function prerenderedRoutes(): string[] {
  const routes: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory())
        walk(join(dir, entry.name))
      else if (entry.name === 'index.html')
        routes.push(`/${relative(PUBLIC, dir)}`.replace(/\/$/, '') || '/')
    }
  }
  walk(PUBLIC)
  return routes.sort()
}

describe('a page loaded at its slash URL drops the slash before the app starts', () => {
  // GitLab Pages answers /a/b with a redirect to /a/b/. Docus reads the page,
  // its previous and next pages and its Markdown link from route.path, so the
  // app must start at /a/b, the path the page was prerendered for
  // (nuxt.config.ts). This runs the page's own inline scripts that rewrite the
  // URL, as a browser runs them before the app's module script.
  function urlAfterInlineScripts(html: string, url: string): string {
    const entry = html.indexOf('<script type="module"')
    assert.ok(entry > -1, 'the app\'s module script')
    const location = new URL(url, 'https://pages.example')
    const history = {
      state: null,
      replaceState: (_state: unknown, _title: string, next: string) => {
        const moved = new URL(next, location)
        location.pathname = moved.pathname
        location.search = moved.search
        location.hash = moved.hash
      }
    }
    for (const [, attributes, body] of html.slice(0, entry).matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)) {
      if (!/\bsrc=|type="(?!text\/javascript)/.test(attributes!) && body!.includes('history.replaceState'))
        runInNewContext(body!, { location, history })
    }
    return location.pathname + location.search + location.hash
  }

  for (const route of prerenderedRoutes().filter(route => route !== '/')) {
    it(route, () => {
      const html = pageHtml(route)
      assert.equal(urlAfterInlineScripts(html, `${route}/`), route)
      assert.equal(urlAfterInlineScripts(html, `${route}/?q=1#a-heading`), `${route}?q=1#a-heading`)
      assert.equal(urlAfterInlineScripts(html, route), route)
    })
  }

  it('/ stays /', () => {
    assert.equal(urlAfterInlineScripts(pageHtml('/'), '/?q=1#a'), '/?q=1#a')
  })
})

describe('the prerendered Life of an analysis page', () => {
  let page = ''
  before(() => {
    page = pageHtml('/concepts/life-of-an-analysis')
  })

  it('is titled Life of an analysis', () => {
    assert.match(page, /<title>Life of an analysis - /)
    assert.equal(visibleText(page.match(/<h1[^>]*>([\s\S]*?)<\/h1>/)?.[1] ?? ''), 'Life of an analysis')
  })

  it('says the chart draws in the browser, in the component\'s words', () => {
    const component = readFileSync(join(DOCS, 'app/components/content/LifeOfAnAnalysisChart.vue'), 'utf8')
    const fallback = component.match(/<p class="fallback">([\s\S]*?)<\/p>/)?.[1]
    assert.ok(fallback, 'the chart\'s <ClientOnly> fallback paragraph')
    assert.ok(visibleText(page).includes(visibleText(fallback)), `the page says "${visibleText(fallback)}"`)
  })

  it('holds the whole numbered list', () => {
    const source = readFileSync(join(DOCS, 'content/2.concepts/2.life-of-an-analysis.md'), 'utf8')
    const items = source.match(/^\d+\. /gm)?.length ?? 0
    assert.ok(items > 0, 'the page source has a numbered list')
    const list = page.slice(page.indexOf('id="the-same-steps-in-order"')).match(/<ol[^>]*>([\s\S]*?)<\/ol>/)?.[1]
    assert.ok(list, 'an <ol> after "The same steps, in order"')
    assert.equal(list.match(/<li[\s>]/g)?.length, items)
  })
})

describe('the overview\'s Packages section', () => {
  // Its cards once sent GaaS UI and the CLI to image.nuxt.com and
  // content.nuxt.com (!323 R8). The crawler never follows an external link,
  // so nothing else notices a card that leaves the site.
  const packagePages = prerenderedRoutes().filter(route => /^\/packages\/[^/]+$/.test(route))
  let links: string[] = []
  before(() => {
    const page = pageHtml('/get-started')
    const start = page.search(/<h[1-6] [^>]*id="packages"/)
    assert.ok(start > -1, 'a Packages heading on /get-started')
    const end = page.slice(start + 1).search(/<h[1-6][\s>]/) + start + 1
    const section = page.slice(start, end > start ? end : undefined)
    links = [...section.matchAll(/<a [^>]*href="([^"]*)"/g)].map(([, href]) => href!).filter(href => !href.startsWith('#'))
  })

  it('finds the package pages generate wrote', () => {
    assert.ok(packagePages.length > 0, 'pages under /packages/')
  })

  it('links every package page', () => {
    assert.deepEqual(packagePages.filter(route => !links.includes(route)), [], `the section links ${JSON.stringify(links)}`)
  })

  it('links only pages of this site', () => {
    assert.deepEqual(links.filter(href => !href.startsWith('/')), [])
  })
})

describe('every absolute link names a public host', () => {
  // The overview once linked https://github/rplanel/GaaS (#321). The crawler
  // never follows an external link, so generate wrote it without complaint.
  // A host needs a dot and a top-level domain in letters: no bare name, no
  // IP address, no localhost or other reserved name, which on the published
  // site would send a reader to their own machine.
  const RESERVED = new Set(['localhost', 'local', 'test', 'invalid', 'example', 'internal'])

  function publicHost(href: string): string | undefined {
    if (!URL.canParse(href))
      return 'not a URL'
    const url = new URL(href)
    const labels = url.hostname.split('.')
    const top = labels.at(-1)!
    if (labels.length < 2 || labels.includes(''))
      return `host "${url.hostname}" has no dot`
    if (!/^[a-z]{2,}$/i.test(top))
      return `host "${url.hostname}" does not end in a top-level domain`
    if (RESERVED.has(top.toLowerCase()))
      return `host "${url.hostname}" is reserved, not public`
    return undefined
  }

  it('reads the hosts it should refuse', () => {
    assert.equal(publicHost('https://github.com/rplanel/GaaS'), undefined)
    assert.match(publicHost('https://github/rplanel/GaaS')!, /no dot/)
    assert.match(publicHost('http://localhost:3000')!, /no dot/)
    assert.match(publicHost('http://127.0.0.1:54323')!, /top-level domain/)
    assert.match(publicHost('http://[::1]:3000')!, /no dot/)
    assert.match(publicHost('https://app.localhost')!, /reserved/)
    assert.match(publicHost('https://')!, /not a URL/)
  })

  const routes = prerenderedRoutes()

  it('finds absolute links on the pages generate wrote', () => {
    const count = routes.reduce((sum, route) => sum + (pageHtml(route).match(/\s(?:href|src)="https?:/g)?.length ?? 0), 0)
    assert.ok(count > 0, 'some href or src starting with http(s):')
  })

  for (const route of routes) {
    it(route, () => {
      const html = pageHtml(route)
      const refused = [...html.matchAll(/\s(href|src)="(https?:[^"]*)"/g)].flatMap(([, attribute, link]) => {
        const why = publicHost(link!.replaceAll('&amp;', '&'))
        return why === undefined ? [] : [`${attribute}="${link}": ${why}`]
      })
      assert.deepEqual(refused, [], `${route} links a host that is not public`)
    })
  }
})

describe('the sync contract links back', () => {
  it('in its prose, not only in the navigation', () => {
    // Docus's navigation and prev/next links carry data-slot; a prose link does not
    const links = pageHtml('/concepts/sync-contract').match(/<a href="\/concepts\/life-of-an-analysis"[^>]*>/g) ?? []
    assert.ok(links.some(link => !link.includes('data-slot=')), 'a prose link to /concepts/life-of-an-analysis')
  })
})

describe('every explanation links to a prerendered page and heading', () => {
  const targets = [...new Set(Object.values(lifeOfAnAnalysisExplanations).map(explanation => explanation.to))]

  for (const target of targets) {
    it(target, () => {
      assert.match(target, /^\/[^#]*(?:#[\w-]+)?$/, 'a route of this site, with an optional anchor')
      const [path, anchor] = target.split('#') as [string, string | undefined]
      const html = pageHtml(path)
      if (anchor) {
        assert.match(html, new RegExp(`<h[1-6][^>]*\\bid="${anchor}"`), `a heading with id "${anchor}" on ${path}`)
      }
    })
  }

  it('reaches the start endpoint\'s Order of the Checks, which five later sections repeat', () => {
    // A heading repeated on one page gets -1, -2… from its second use, so the
    // bare anchor is the first one; it must stay under Starting an Analysis
    const server = pageHtml('/packages/nuxt-galaxy/server')
    const start = server.indexOf('id="starting-an-analysis"')
    const checks = server.indexOf('id="order-of-the-checks"')
    const nextSection = server.slice(start + 1).search(/<h2[^>]*\bid="/) + start + 1
    assert.ok(start > -1 && checks > start && checks < nextSection, 'order-of-the-checks sits inside Starting an Analysis')
  })
})
