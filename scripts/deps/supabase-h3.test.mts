/**
 * The h3 that @nuxtjs/supabase runs against. It imports setCookie from h3
 * without declaring h3, so under `shamefully-hoist` Node hands it the root
 * `node_modules/h3`, whatever version won the hoist. Nitro 2 serves h3 v1
 * events, and h3 v2's setCookie throws on one ("Cannot read properties of
 * undefined (reading 'getSetCookie')") when auth-js clears a stale session.
 * The root `"h3": "catalog:"` devDependency pins the hoisted link to Nitro's
 * h3; nothing else fails when it goes or drifts (#292, !282 R1).
 * Run against a `pnpm install --frozen-lockfile`d tree, as CI does.
 */
import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire, findPackageJSON } from 'node:module'
import { Socket } from 'node:net'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

const ROOT = join(import.meta.dirname, '..', '..')
const FIX = 'Declare h3 in the root package.json devDependencies ("h3": "catalog:") and lock it to the version nitropack depends on.'
// The two install checks below fail on a stale tree as well as a missing
// pin, so their advice covers both.
const REINSTALL = `If "pins the root h3 to the version nitropack uses" passes, node_modules predates the pin: run \`pnpm install --frozen-lockfile\`. Otherwise: ${FIX}`

/** The real directory of `name`, as Node finds it from the directory `from`. */
function packageDir(name: string, from: string): string {
  const manifest = findPackageJSON(name, pathToFileURL(join(from, 'package.json')))
  assert.ok(manifest, `${name} is not installed where ${from} can see it`)
  return dirname(realpathSync(manifest))
}

// nuxt-galaxy installs @nuxtjs/supabase, and its Nuxt runs the server
// through @nuxt/nitro-server's nitropack.
const nuxtGalaxy = join(ROOT, 'packages/nuxt-galaxy')
const cookies = join(packageDir('@nuxtjs/supabase', nuxtGalaxy), 'dist/runtime/utils/cookies.js')
const nitropack = packageDir('nitropack', packageDir('@nuxt/nitro-server', packageDir('nuxt', nuxtGalaxy)))

/** The real path of the h3 entry Node resolves from `file`. */
function h3From(file: string): string {
  return realpathSync(createRequire(file).resolve('h3'))
}

describe('@nuxtjs/supabase runs against Nitro\'s h3', () => {
  // Without the pin, which h3 lands in the root node_modules is up to the
  // hoist: a fresh install can pick 1.15.11 and an incremental one 2.x, so
  // the two checks below pass or fail by luck. This one does not.
  it('pins the root h3 to the version nitropack uses', () => {
    const declared = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).devDependencies?.h3
    assert.equal(declared, 'catalog:', `the root package.json does not declare h3. ${FIX}`)
    const lock = readFileSync(join(ROOT, 'pnpm-lock.yaml'), 'utf8')
    const root = lock.split(/^ {2}\.:\n/m)[1]?.split(/^ {2}\S/m)[0] ?? ''
    const locked = root.match(/^ {6}h3:\n {8}specifier: .*\n {8}version: (\S+)$/m)?.[1]
    const nitroH3 = JSON.parse(readFileSync(join(packageDir('h3', nitropack), 'package.json'), 'utf8')).version
    assert.equal(locked, nitroH3, `pnpm-lock.yaml locks the root h3 to ${locked}, but nitropack uses ${nitroH3}. ${FIX}`)
  })

  it('resolves the same h3 as nitropack', () => {
    const supabaseH3 = h3From(cookies)
    const nitroH3 = h3From(join(nitropack, 'package.json'))
    assert.equal(supabaseH3, nitroH3, `@nuxtjs/supabase resolves ${supabaseH3}, but nitropack resolves ${nitroH3}. ${REINSTALL}`)
  })

  it('sets a cookie on a Nitro request event', async () => {
    const { createEvent } = await import(pathToFileURL(h3From(join(nitropack, 'package.json'))).href)
    const req = new IncomingMessage(new Socket())
    const res = new ServerResponse(req)
    const event = createEvent(req, res)
    const { setCookies } = await import(pathToFileURL(cookies).href)
    try {
      setCookies(event, [{ name: 'sb-access-token', value: '', options: { maxAge: 0 } }])
    }
    catch (error) {
      assert.fail(`@nuxtjs/supabase's setCookies throws on a Nitro event: ${(error as Error).message}. ${REINSTALL}`)
    }
    assert.match(String(res.getHeader('set-cookie')), /^sb-access-token=;/, `@nuxtjs/supabase's setCookies set no Set-Cookie header. ${REINSTALL}`)
  })
})
