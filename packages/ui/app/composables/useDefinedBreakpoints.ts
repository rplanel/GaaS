import { useMediaQuery } from '@vueuse/core'

/**
 * The media queries Tailwind's breakpoint variants compile to —
 * `tailwindcss/theme.css` sets `--breakpoint-md: 48rem` and
 * `--breakpoint-lg: 64rem`, so `max-md:` is `(width < 48rem)`, `max-lg:` is
 * `(width < 64rem)` and `md:` is `(width >= 48rem)`. A `rem` in a media query
 * follows the browser's default font size and a `px` does not, so the px
 * queries `useBreakpoints(breakpointsTailwind)` generates — `(max-width:
 * 1023.9px)` for `lg` — disagreed with the `max-lg:` classes the analysis
 * page pairs these refs with whenever that default is not 16 px: with the
 * slideover branch rendered while the rerun page's cover did not apply, the
 * Start form sat past the slideover's unscrollable bottom edge, and with the
 * desktop branch rendered while the cover still applied, the panel covered
 * the whole analysis panel (R55 of the review). Reading the same queries the
 * variants compile to keeps the branch and the classes in agreement at every
 * font size.
 */
export function useDefinedBreakpoints() {
  return {
    isMobile: useMediaQuery('(width < 48rem)'),
    isSmallDesktopOrMobile: useMediaQuery('(width < 64rem)'),
    isDesktop: useMediaQuery('(width >= 48rem)'),
  }
}
