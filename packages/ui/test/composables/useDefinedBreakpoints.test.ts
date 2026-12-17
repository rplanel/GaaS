import { describe, expect, it } from 'vitest'
import { useDefinedBreakpoints } from '../../app/composables/useDefinedBreakpoints'

describe('useDefinedBreakpoints', () => {
  it('reads the media queries Tailwind\'s md, max-md and max-lg variants compile to', () => {
    // R55 of the review: the composable read `useBreakpoints(breakpointsTailwind)`'s
    // px queries — `(max-width: 1023.9px)` for `lg` — while the pages pair its
    // refs with `max-lg:`/`max-md:`/`md:` classes, which Tailwind 4 compiles to
    // rem range queries (`tailwindcss/theme.css`: `--breakpoint-md: 48rem`,
    // `--breakpoint-lg: 64rem`). A `rem` in a media query follows the browser's
    // default font size and a `px` does not, so at a 12 px default the
    // slideover branch rendered while the cover waited for 768 px and the
    // Start form sat past the slideover's unscrollable bottom edge, and at a
    // 20 px default the desktop branch rendered while the cover covered the
    // whole analysis panel. The refs read the same queries the variants
    // compile to, so branch and classes agree at every font size; this pin
    // holds the exact strings, re-measured when the theme moves the way the
    // class pins are.
    const queries: string[] = []
    const originalMatchMedia = window.matchMedia.bind(window)
    window.matchMedia = (query: string) => {
      queries.push(query)
      return originalMatchMedia(query)
    }
    try {
      useDefinedBreakpoints()
    }
    finally {
      window.matchMedia = originalMatchMedia
    }
    expect(queries, 'the composable asks matchMedia for the queries the md, max-md and max-lg variants compile to, in the units the theme sets').toEqual([
      '(width < 48rem)',
      '(width < 64rem)',
      '(width >= 48rem)',
    ])
  })
})
