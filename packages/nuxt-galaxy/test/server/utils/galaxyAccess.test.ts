import { describe, expect, it } from 'vitest'
import { accessForPath, GALAXY_ROUTE_ACCESS, isGalaxyApiPath } from '../../../src/runtime/server/utils/galaxyAccess'

describe('the level of each galaxy route (#99)', () => {
  /**
   * The decision itself, asserted whole.
   *
   * `toEqual` rather than a set of `toHaveProperty` calls on purpose: a route
   * added to the table without a thought about who may call it, or a level
   * quietly relaxed, both fail here. `routes.test.ts` checks the other half —
   * that these keys and Nitro's registered routes are the same set.
   */
  it('is the rule the ticket settled on', () => {
    expect(GALAXY_ROUTE_ACCESS).toEqual({
      '/api/galaxy/health': 'open',
      '/api/galaxy/instance': 'session',
      '/api/galaxy/histories': 'session',
      '/api/galaxy/workflows/:workflowId/revisions/:revision/description': 'session',
      '/api/galaxy/workflows': 'admin',
      '/api/galaxy/workflows/:workflowId/versions': 'admin',
      '/api/galaxy/workflows/:workflowId/revisions/:revision/tools': 'admin',
    })
  })

  it('leaves only health open, so the landing banner still reads it while signed out', () => {
    const open = Object.entries(GALAXY_ROUTE_ACCESS)
      .filter(([, access]) => access === 'open')
      .map(([route]) => route)
    expect(open).toEqual(['/api/galaxy/health'])
  })
})

describe('accessForPath', () => {
  /**
   * Two `session` routes that exist only in this test, so the proofs below
   * survive the live table's levels changing (#132).
   *
   * These cases need a `session` answer: `admin` is also the fail-closed
   * default, so an `admin` expectation cannot tell a real match from a
   * fall-through and would pass whether or not the matcher matched. In
   * `GALAXY_ROUTE_ACCESS` the description route is the only parameterised
   * route that is not `admin` today; if its level were raised, expectations
   * pinned to it would be flipped to `admin` with the table and would keep
   * passing while testing nothing.
   *
   * The first route keeps its parameters in the middle, where an empty
   * segment satisfies one. The second ends in a parameter, where h3's
   * router matches nothing at all — neither the path with the segment
   * missing (`/api/galaxy/probe`) nor the one with it left empty by a
   * stripped trailing slash (`/api/galaxy/probe/` answers 404), as
   * `packages/nuxt-galaxy/AGENTS.md`'s route-parameter rules record — so
   * the fail-closed default is the only answer the guard may give for
   * either. A route whose parameters all sit before a fixed segment could
   * not prove that: shortening the path misaligns the fixed segments too,
   * and the length check is never the only thing standing between the path
   * and a match.
   */
  const sessionProbe = {
    '/api/galaxy/probe/:id/nested/:part/description': 'session',
    '/api/galaxy/probe/:id': 'session',
  } as const

  it.each([
    ['/api/galaxy/health', 'open'],
    ['/api/galaxy/instance', 'session'],
    ['/api/galaxy/histories', 'session'],
    ['/api/galaxy/workflows/f2db41e1fa331b3e/revisions/0/description', 'session'],
    ['/api/galaxy/workflows', 'admin'],
    ['/api/galaxy/workflows/f2db41e1fa331b3e/versions', 'admin'],
    ['/api/galaxy/workflows/f2db41e1fa331b3e/revisions/0/tools', 'admin'],
  ] as const)('reads %s as %s', (path, expected) => {
    expect(accessForPath(path)).toBe(expected)
  })

  it('ignores the query string, so ?version=1 is not a different endpoint', () => {
    expect(accessForPath('/api/galaxy/health?probe=1')).toBe('open')
    expect(accessForPath('/api/galaxy/workflows/abc/revisions/0/description?x=y')).toBe('session')
  })

  it('ignores a trailing slash, which Nitro answers from the same handler', () => {
    expect(accessForPath('/api/galaxy/health/')).toBe('open')
    expect(accessForPath('/api/galaxy/probe/abc/nested/0/description/', sessionProbe)).toBe('session')
  })

  /**
   * An empty middle segment satisfies a parameter in h3's router, so
   * `/api/galaxy/probe//nested/0/description` matches the probe route with
   * an empty `id`.
   *
   * The route asserted is the test's own `session` one for the reason its
   * comment gives: `session` can only come from a real match.
   */
  it('matches an empty middle segment, as h3 does', () => {
    expect(accessForPath('/api/galaxy/probe//nested/0/description', sessionProbe)).toBe('session')
    expect(accessForPath('/api/galaxy/probe/abc/nested//description', sessionProbe)).toBe('session')
  })

  it('does not match the probe route with its parameter segment removed, so an empty-segment answer can only be a match', () => {
    expect(accessForPath('/api/galaxy/probe/nested/0/description', sessionProbe)).toBe('admin')
  })

  /**
   * h3's router matches a trailing parameter against nothing: the path
   * with the segment missing answers 404, and so does the one a single
   * stripped trailing slash leaves behind (`packages/nuxt-galaxy/AGENTS.md`,
   * route parameters). Either reaching `session` would mean the guard
   * answers a request the router serves to no handler — the disagreement
   * `galaxyAccess.ts`'s fail-closed rule forbids.
   */
  it('does not match a trailing parameter against a missing final segment, as h3 does not', () => {
    expect(accessForPath('/api/galaxy/probe', sessionProbe)).toBe('admin')
    expect(accessForPath('/api/galaxy/probe/', sessionProbe)).toBe('admin')
  })

  /**
   * `pathnameOf` strips exactly one trailing slash. Radix3 reads the empty
   * segment a second slash leaves behind as a real segment, so
   * `/api/galaxy/probe//` reaches the `:id` route with an empty `id`, while
   * `…/description//`, one segment too long, answers 404. Stripping every
   * slash would disagree with the router on both: answering `admin` where
   * it serves an empty id, and `session` where it serves nothing.
   */
  it('strips exactly one trailing slash, so // keeps its empty segment as it does in h3', () => {
    expect(accessForPath('/api/galaxy/probe//', sessionProbe)).toBe('session')
    expect(accessForPath('/api/galaxy/probe/abc/nested/0/description//', sessionProbe)).toBe('admin')
  })

  describe('a path the table does not name', () => {
    it.each([
      '/api/galaxy/brand-new-proxy',
      '/api/galaxy/workflows/abc',
      '/api/galaxy/tools/toolshed.g2.bx.psu.edu%2Frepos%2Fiuc%2Fx/1.0',
      '/api/galaxy',
      '/api/galaxy/workflows/abc/revisions/0/description/extra',
    ])('demands admin for %s', (path) => {
      expect(accessForPath(path)).toBe('admin')
    })

    /**
     * The documented divergence from Nitro's router: this matches the raw
     * path, so an encoded literal segment misses the table while the router
     * still resolves it. It must land on `admin` rather than on the level the
     * decoded path would have had — costing a caller an answer is the safe
     * direction, handing one over is not.
     */
    it('demands admin for an encoded literal segment rather than trusting it', () => {
      expect(accessForPath('/api/galaxy/%68ealth')).toBe('admin')
    })
  })

  it('prefers a literal segment over a parameter, as a radix router resolves it', () => {
    const overlapping = {
      '/api/galaxy/workflows/:workflowId': 'admin',
      '/api/galaxy/workflows/mine': 'session',
    } as const
    expect(accessForPath('/api/galaxy/workflows/mine', overlapping)).toBe('session')
    expect(accessForPath('/api/galaxy/workflows/abc', overlapping)).toBe('admin')
  })

  it('does not let the order the patterns were written decide', () => {
    const reversed = {
      '/api/galaxy/workflows/mine': 'session',
      '/api/galaxy/workflows/:workflowId': 'admin',
    } as const
    expect(accessForPath('/api/galaxy/workflows/mine', reversed)).toBe('session')
  })

  it('demands admin against an empty table, so a lost table closes rather than opens', () => {
    expect(accessForPath('/api/galaxy/health', {})).toBe('admin')
  })
})

describe('isGalaxyApiPath', () => {
  it.each([
    '/api/galaxy/health',
    '/api/galaxy/workflows/abc/versions',
    // the bare prefix: a route registered there one day is still the guard's
    '/api/galaxy',
    '/api/galaxy/',
    '/api/galaxy/health?x=1',
  ])('claims %s', (path) => {
    expect(isGalaxyApiPath(path)).toBe(true)
  })

  it.each([
    '/api/db/workflows',
    '/api/probe',
    '/',
    '/login',
    // a lookalike prefix must not be claimed, or the guard would answer for a
    // route that is none of its business
    '/api/galaxyfoo',
    '/api/galaxyfoo/bar',
  ])('leaves %s alone', (path) => {
    expect(isGalaxyApiPath(path)).toBe(false)
  })
})
