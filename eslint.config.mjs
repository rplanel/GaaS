import antfu from '@antfu/eslint-config'

export default antfu({
  unocss: false,
  vue: true,
  ignores: [
    '**/.agents/**',
    // Agent worktrees are whole checkouts, kept out of git by
    // .git/info/exclude, which the gitignore-based ignores do not read.
    '.claude/worktrees/**',
    // CI keeps the pnpm store inside the checkout (`store-dir .pnpm-store` in
    // .gitlab-ci.yml), and its index files are JSON (!226 R1).
    '.pnpm-store/**',
    'packages/nuxt-galaxy/src/runtime/types/database.ts',
  ],
}, {
  // `#components` has only named exports. A default import of it still
  // compiles, through allowSyntheticDefaultImports, and hands over the whole
  // module instead of a component (!226 R9). A later block that sets this
  // rule for its own files replaces it there.
  rules: {
    'no-restricted-imports': ['error', {
      paths: [{
        name: '#components',
        importNames: ['default'],
        message: 'Import a component by name: `#components` has no default export.',
      }],
    }],
  },
}, {
  // The scripts under scripts/ are plain Node, and their tests use Node's own
  // runner. The root declares no test framework, and vitest reaches the root
  // only through the hoist, which an install can change under it (#81).
  files: ['scripts/*/**/*.test.mts'],
  rules: {
    'test/no-import-node-test': 'off',
  },
}, {
  // nuxt-galaxy's playground is the second UI, which proves a plain-HTML UI
  // needs nothing but nuxt-galaxy (ADR 0009). The workspace hoists @gaas/ui
  // and @nuxt/ui, so these imports would resolve there without this rule.
  // It sees static imports only; nuxt-galaxy's AGENTS.md lists what it misses.
  files: ['packages/nuxt-galaxy/playground/**'],
  rules: {
    'no-restricted-imports': ['error', {
      patterns: [{
        regex: '^(?:@gaas/ui|@nuxt/ui|#layers)(?:/|$)',
        message: 'The playground is plain HTML on nuxt-galaxy alone (ADR 0009). Logic it needs from @gaas/ui moves to nuxt-galaxy in a ticket of its own; markup is written here.',
      }],
    }],
  },
}, {
  // blendtype is published on its own and runs in any JavaScript runtime, so
  // its source imports a Node built-in for its types only. The `node:` prefix
  // is already required, so the pattern catches every built-in.
  files: ['packages/blendtype/src/**'],
  rules: {
    'ts/no-restricted-imports': ['error', {
      patterns: [{
        regex: '^node:',
        allowTypeImports: true,
        message: 'blendtype runs in any JavaScript runtime: import a Node built-in with `import type` only.',
      }],
    }],
  },
})
