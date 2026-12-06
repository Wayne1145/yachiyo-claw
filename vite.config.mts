/**
 * Renderer build for the Android app (Capacitor) and the browser preview of the same bundle.
 *
 *   pnpm dev                 Android shell served to a desktop browser
 *   pnpm dev:web             web platform (no native bridge)
 *   pnpm mobile:sync:android production bundle -> dist/renderer -> `cap sync android`
 */
import path, { resolve } from 'node:path'
import { sentryVitePlugin } from '@sentry/vite-plugin'
import { TanStackRouterVite } from '@tanstack/router-plugin/vite'
import react from '@vitejs/plugin-react'
import { visualizer } from 'rollup-plugin-visualizer'
import { defineConfig, type Plugin } from 'vite'
import packageJson from './package.json'
import { shouldUploadSentryArtifacts, stripUpstreamTelemetryHtml } from './src/renderer/setup/telemetry_policy'

const bundleStatsDir = resolve(__dirname, '.cache/bundle-stats')

/** `<base href="/">` so SPA routes like /session/xxx resolve assets from the origin root. */
function injectBaseTag(): Plugin {
  return {
    name: 'inject-base-tag',
    transformIndexHtml() {
      return [{ tag: 'base', attrs: { href: '/' }, injectTo: 'head-prepend' }]
    },
  }
}

function injectReleaseDate(): Plugin {
  const releaseDate = new Date().toISOString().slice(0, 10)
  return {
    name: 'inject-release-date',
    transformIndexHtml() {
      return [
        { tag: 'script', children: `window.chatbox_release_date="${releaseDate}";`, injectTo: 'head-prepend' },
      ]
    },
  }
}

/** Every build strips the upstream telemetry block; the APK audit in CI enforces the same rule. */
function stripUpstreamTelemetry(): Plugin {
  return {
    name: 'strip-upstream-telemetry',
    transformIndexHtml: stripUpstreamTelemetryHtml,
  }
}

function injectViewportContent(): Plugin {
  const content = 'height=device-height, width=device-width, initial-scale=1, user-scalable=no, viewport-fit=cover'
  return {
    name: 'inject-viewport-content',
    transformIndexHtml(html) {
      return html.replace('%VIEWPORT_CONTENT%', content)
    },
  }
}

/** Android 11 WebViews predate dvh; the layout tests assert the fallback stays in place. */
function dvhToVh(): Plugin {
  return {
    name: 'dvh-to-vh',
    transform(code, id) {
      if (id.endsWith('.css') || id.endsWith('.scss') || id.endsWith('.sass')) {
        return { code: code.replace(/(\d+)dvh/g, '$1vh'), map: null }
      }
      return null
    },
  }
}

/**
 * `/dev/context-generator` is unreachable in production (`FORCE_ENABLE_DEV_PAGES === false`),
 * yet importing `@faker-js/faker` bundles ~3.84 MB of dev-only locale tables into the APK.
 */
function stripDevOnlyFakerInProduction(): Plugin {
  const virtualId = '\u0000yachiyo:dev-faker-stub'
  return {
    name: 'strip-dev-only-faker-in-production',
    enforce: 'pre',
    resolveId(source) {
      if (source === '@faker-js/faker' || source.startsWith('@faker-js/faker/')) {
        return virtualId
      }
      return null
    },
    load(id) {
      if (id !== virtualId) return null
      return [
        'export const faker = {',
        '  lorem: {',
        '    lines: () => "",',
        '    paragraph: () => "",',
        '  },',
        '};',
        'export default faker;',
      ].join('\n')
    },
  }
}

/**
 * Android 11+ WebView and modern browsers always expose `Worker`, so the non-`?url`
 * `pdfjs-dist/legacy/build/pdf.worker.mjs` fallback (used only in jsdom unit tests) is dead code
 * in production bundles and would otherwise ship a duplicate ~1.1 MB worker copy inside `assets/public`.
 */
function deduplicatePdfWorkerInProduction(): Plugin {
  const virtualId = '\u0000yachiyo:pdf-worker-fallback-stub'
  return {
    name: 'deduplicate-pdf-worker-in-production',
    enforce: 'pre',
    resolveId(source) {
      if (source === 'pdfjs-dist/legacy/build/pdf.worker.mjs') {
        return virtualId
      }
      return null
    },
    load(id) {
      if (id !== virtualId) return null
      return 'export default {};\n'
    },
  }
}

/**
 * `stores/session/messages.ts` lazily imports `generate` via the `../sessionActions.js` barrel
 * (left over from before `generate` moved into `stores/session/generation.ts`). That dynamic import
 * turns `sessionActions.ts` into a separate dynamic entry chunk from `stores/session/*`, triggering
 * Rollup circular cross-chunk re-export warnings for lazy modals. Resolve that internal import
 * directly to `stores/session/generation.ts` so `sessionActions.ts` and `stores/session/*` stay
 * co-located in the entry chunk without introducing a `session <-> index` manual chunk cycle.
 */
function avoidSessionActionsBarrelCycle(): Plugin {
  const generationPath = resolve(__dirname, 'src/renderer/stores/session/generation.ts').split(path.sep).join('/')
  return {
    name: 'avoid-session-actions-barrel-cycle',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!importer) return null
      const normalizedImporter = importer.split(path.sep).join('/')
      if (
        normalizedImporter.endsWith('/src/renderer/stores/session/messages.ts') &&
        (source === '../sessionActions' || source === '../sessionActions.js' || source === '../sessionActions.ts')
      ) {
        return generationPath
      }
      return null
    },
  }
}

const inferredRelease = process.env.SENTRY_RELEASE || packageJson.version
const inferredDist = process.env.SENTRY_DIST || undefined
process.env.SENTRY_RELEASE = inferredRelease
if (inferredDist) process.env.SENTRY_DIST = inferredDist

export default defineConfig(({ mode }) => {
  const isProduction = mode === 'production'
  const isWeb = process.env.CHATBOX_BUILD_PLATFORM === 'web'
  const isMobile = process.env.CHATBOX_BUILD_TARGET === 'mobile_app'

  return {
    root: 'src/renderer',
    resolve: {
      alias: {
        '@': path.resolve(__dirname, 'src/renderer'),
        '@shared': path.resolve(__dirname, 'src/shared'),
      },
    },
    plugins: [
      TanStackRouterVite({
        target: 'react',
        autoCodeSplitting: true,
        routesDirectory: './src/renderer/routes',
        generatedRouteTree: './src/renderer/routeTree.gen.ts',
      }),
      react({}),
      dvhToVh(),
      avoidSessionActionsBarrelCycle(),
      isProduction ? stripDevOnlyFakerInProduction() : undefined,
      isProduction ? deduplicatePdfWorkerInProduction() : undefined,
      injectViewportContent(),
      isWeb ? injectBaseTag() : undefined,
      injectReleaseDate(),
      stripUpstreamTelemetry(),
      visualizer({
        filename: path.join(bundleStatsDir, 'renderer.html'),
        open: false,
        title: 'Renderer Dependency Analysis',
      }),
      shouldUploadSentryArtifacts(process.env.SENTRY_AUTH_TOKEN, isMobile)
        ? sentryVitePlugin({
            authToken: process.env.SENTRY_AUTH_TOKEN,
            org: 'sentry',
            project: 'chatbox',
            url: 'https://sentry.midway.run/',
            release: { name: inferredRelease, ...(inferredDist ? { dist: inferredDist } : {}) },
            sourcemaps: { assets: 'dist/renderer/**' },
            telemetry: false,
          })
        : undefined,
    ].filter(Boolean),
    build: {
      outDir: resolve(__dirname, 'dist/renderer'),
      emptyOutDir: true,
      target: 'es2020', // Avoid static initialization blocks for browser compatibility
      cssTarget: isMobile ? 'chrome83' : undefined,
      // No source maps in shipped bundles: the CI APK audit rejects any .map file.
      sourcemap: !isProduction,
      minify: isProduction ? 'esbuild' : false,
      rollupOptions: {
        output: {
          entryFileNames: 'js/[name].[hash].js',
          chunkFileNames: 'js/[name].[hash].js',
          assetFileNames: (assetInfo) => {
            if (assetInfo.name?.endsWith('.css')) return 'styles/[name].[hash][extname]'
            if (/\.(woff|woff2|eot|ttf|otf)$/i.test(assetInfo.name || '')) return 'fonts/[name].[hash][extname]'
            if (/\.(png|jpg|jpeg|gif|svg|webp|ico)$/i.test(assetInfo.name || '')) return 'images/[name].[hash][extname]'
            return 'assets/[name].[hash][extname]'
          },
          manualChunks(id) {
            const normalizedId = id.split(path.sep).join('/')
            const isNodeModulePackage = (pkg: string) => normalizedId.includes(`/node_modules/${pkg}/`)
            if (!normalizedId.includes('/node_modules/')) return undefined
            if (isNodeModulePackage('pdfjs-dist')) {
              return 'vendor-pdf'
            }
            if (
              isNodeModulePackage('mermaid') ||
              isNodeModulePackage('d3') ||
              /\/node_modules\/d3-[^/]+\//.test(normalizedId)
            ) {
              return 'vendor-charts'
            }
            if (isNodeModulePackage('@pixi')) {
              return 'vendor-live2d'
            }
            if (
              (isNodeModulePackage('shiki') && !normalizedId.includes('/wasm.')) ||
              isNodeModulePackage('@shikijs/core') ||
              isNodeModulePackage('@shikijs/vscode-textmate') ||
              isNodeModulePackage('@shikijs/engine-javascript') ||
              isNodeModulePackage('@shikijs/engine-oniguruma') ||
              isNodeModulePackage('@shikijs/primitive')
            ) {
              return 'vendor-shiki'
            }
            if (isNodeModulePackage('js-tiktoken')) {
              return 'vendor-tokenizer'
            }
            if (
              isNodeModulePackage('react-markdown') ||
              isNodeModulePackage('micromark') ||
              isNodeModulePackage('katex') ||
              isNodeModulePackage('rehype-katex') ||
              isNodeModulePackage('remark-math') ||
              /\/node_modules\/(?:micromark|mdast-util|hast-util|remark|rehype|unist-util|vfile)-[^/]+\//.test(
                normalizedId
              )
            ) {
              return 'vendor-markdown'
            }
            if (
              isNodeModulePackage('framer-motion') ||
              isNodeModulePackage('motion-dom') ||
              isNodeModulePackage('motion-utils')
            ) {
              return 'vendor-motion'
            }
            if (
              isNodeModulePackage('@mui') ||
              isNodeModulePackage('@emotion') ||
              isNodeModulePackage('@popperjs/core')
            ) {
              return 'vendor-mui'
            }
            if (
              isNodeModulePackage('photoswipe') ||
              isNodeModulePackage('react-photoswipe-gallery') ||
              isNodeModulePackage('react-zoom-pan-pinch') ||
              isNodeModulePackage('jszip')
            ) {
              return 'vendor-media'
            }
            if (isNodeModulePackage('@modelcontextprotocol/sdk')) {
              return 'vendor-mcp'
            }
            if (
              isNodeModulePackage('@ai-sdk') ||
              isNodeModulePackage('@openrouter/ai-sdk-provider') ||
              isNodeModulePackage('ai') ||
              isNodeModulePackage('@mantine') ||
              isNodeModulePackage('@tabler')
            ) {
              return 'vendor-app'
            }
            if (
              isNodeModulePackage('lodash') ||
              isNodeModulePackage('date-fns') ||
              isNodeModulePackage('dayjs') ||
              isNodeModulePackage('zod') ||
              isNodeModulePackage('axios') ||
              isNodeModulePackage('localforage') ||
              isNodeModulePackage('immer')
            ) {
              return 'vendor-utils'
            }
            return undefined
          },
        },
      },
    },
    css: {
      modules: { generateScopedName: '[name]__[local]___[hash:base64:5]' },
      postcss: __dirname,
    },
    server: {
      port: Number(process.env.DEV_PORT) || 1212,
    },
    define: {
      'process.type': '"renderer"',
      'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV || (isProduction ? 'production' : 'development')),
      'process.env.CHATBOX_BUILD_TARGET': JSON.stringify(process.env.CHATBOX_BUILD_TARGET || 'unknown'),
      'process.env.CHATBOX_BUILD_PLATFORM': JSON.stringify(process.env.CHATBOX_BUILD_PLATFORM || 'unknown'),
      'process.env.CHATBOX_BUILD_CHANNEL': JSON.stringify(process.env.CHATBOX_BUILD_CHANNEL || 'unknown'),
      'process.env.USE_LOCAL_API': JSON.stringify(process.env.USE_LOCAL_API || ''),
      'process.env.USE_BETA_API': JSON.stringify(process.env.USE_BETA_API || ''),
      'process.env.USE_NEWDB_API': JSON.stringify(process.env.USE_NEWDB_API || ''),
      'process.env.USE_LOCAL_CHATBOX': JSON.stringify(process.env.USE_LOCAL_CHATBOX || ''),
      'process.env.USE_BETA_CHATBOX': JSON.stringify(process.env.USE_BETA_CHATBOX || ''),
    },
    optimizeDeps: {
      // Fresh dep optimization on dev startup avoids stale .vite cache artifacts after branch switches.
      force: true,
      include: ['mermaid'],
      esbuildOptions: { target: 'es2015' },
    },
  }
})
