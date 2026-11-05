import { defineVitestConfig } from '@nuxt/test-utils/config'

// Tests run in Node unless a file asks for the Nuxt environment with a
// `// @vitest-environment nuxt` comment: only the component test needs Nuxt,
// and booting Docus costs every other file several seconds.
export default defineVitestConfig({
  test: {
    // scripts/generated.test.mts is node:test, run after generate (docs:check)
    include: ['test/**/*.test.ts'],
    // As in packages/ui: the forks pool's IPC fails here (errno -122)
    pool: 'threads',
    hookTimeout: 60000
  }
})
