// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({

  extends: ['docus'],

  modules: [
    '@nuxt/eslint',
    '@nuxt/image',
    '@nuxt/ui',
    '@nuxt/content',
    '@nuxt/test-utils'
  ],

  devtools: {
    enabled: true
  },

  app: {
    head: {
      script: [{
        // GitLab Pages answers /a/b with a redirect to /a/b/ and serves the
        // a/b/index.html prerendered for /a/b. Docus reads the page, its
        // previous and next pages and its Markdown link from route.path, so
        // at /a/b/ the page missed its prerendered data, lost its previous
        // and next links, and linked /raw/a/b/.md, which does not exist.
        // Dropping the slash before the app reads the URL loads the page as
        // it was prerendered. A route middleware is too late: Nuxt restores
        // the slashed URL after hydrating when it carries a hash or a query.
        innerHTML: 'if(location.pathname.length>1&&location.pathname.endsWith(\'/\'))history.replaceState(history.state,\'\',(location.pathname.replace(/\\/+$/,\'\')||\'/\')+location.search+location.hash)',
        tagPosition: 'head'
      }]
    }
  },

  future: {
    compatibilityVersion: 4
  },
  compatibilityDate: '2024-07-11',

  nitro: {
    prerender: {
      routes: ['/'],
      crawlLinks: true,
      // Docus writes /a/b as a flat a/b.html beside the a/b/ folder that holds
      // its _payload.json. GitLab Pages serves the folder, so /a/b answered
      // 404 to anyone arriving from outside the site: write a/b/index.html.
      autoSubfolderIndex: true,
      // A route that answers an error fails `generate`, which otherwise exits
      // 0 even when every route answers 500 (#214).
      failOnError: true
    }
  },

  typescript: {
    tsConfig: {
      compilerOptions: {
        skipLibCheck: true
      },
      exclude: [
        '../../node_modules/.pnpm/docus@*/node_modules/docus/app/composables/useSeo.ts',
        '../../node_modules/.pnpm/docus@*/node_modules/docus/app/plugins/i18n.ts',
        '../../node_modules/.pnpm/docus@*/node_modules/docus/modules/assistant/runtime/composables/useAssistant.ts',
        '../../node_modules/.pnpm/@nuxt+image@*/node_modules/@nuxt/image/dist/runtime/components/NuxtPicture.vue'
      ]
    }
  },

  eslint: {
    config: {
      stylistic: {
        commaDangle: 'never',
        braceStyle: '1tbs'
      }
    }
  },

  icon: {
    provider: 'iconify'
  }
})
