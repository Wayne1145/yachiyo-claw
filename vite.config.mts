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
import { addVhFallbackForDvh } from './src/renderer/setup/dvh_fallback'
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

/** Android 11 WebViews predate dvh; emit paired `vh` + `dvh` declarations instead of erasing `dvh`. */
function dvhToVh(): Plugin {
  return {
    name: 'dvh-to-vh',
    transform(code, id) {
      const cleanId = id.split('?')[0]
      if (cleanId.endsWith('.css') || cleanId.endsWith('.scss') || cleanId.endsWith('.sass')) {
        const next = addVhFallbackForDvh(code)
        if (next !== code) {
          return { code: next, map: null }
        }
      }
      return null
    },
    generateBundle(_options, bundle) {
      for (const item of Object.values(bundle)) {
        if (item.type === 'asset' && item.fileName.endsWith('.css') && typeof item.source === 'string') {
          const next = addVhFallbackForDvh(item.source)
          if (next !== item.source) {
            item.source = next
          }
        }
      }
    },
  }
}

/**
 * Mobile production builds never initialize upstream Sentry (`telemetry_policy.ts` always returns false),
 * so aliasing `@sentry/react` to a tiny no-op shim strips ~31 KiB raw (~10 KiB gz) from the cold-start entry.
 */
function stripMobileSentryInProduction(): Plugin {
  const virtualId = '\u0000yachiyo:mobile-sentry-stub'
  return {
    name: 'strip-mobile-sentry-in-production',
    enforce: 'pre',
    resolveId(source) {
      if (source === '@sentry/react' || source.startsWith('@sentry/react/')) {
        return virtualId
      }
      return null
    },
    load(id) {
      if (id !== virtualId) return null
      return [
        'const noop = () => {};',
        'const noopScope = {',
        '  setTag: noop, setTags: noop, setExtra: noop, setExtras: noop,',
        '  setContext: noop, setUser: noop, setLevel: noop, setFingerprint: noop, addBreadcrumb: noop,',
        '};',
        'export const init = noop;',
        'export const captureException = () => "";',
        'export const captureMessage = () => "";',
        'export const withScope = (callback) => { if (typeof callback === "function") return callback(noopScope); };',
        'export const getCurrentScope = () => noopScope;',
        'export const setTag = noop;',
        'export const setTags = noop;',
        'export const setExtra = noop;',
        'export const setExtras = noop;',
        'export const setContext = noop;',
        'export const setUser = noop;',
        'export const addBreadcrumb = noop;',
        'export const ErrorBoundary = ({ children }) => children;',
        'export const withErrorBoundary = (Component) => Component;',
        'const Sentry = {',
        '  init, captureException, captureMessage, withScope, getCurrentScope,',
        '  setTag, setTags, setExtra, setExtras, setContext, setUser, addBreadcrumb,',
        '  ErrorBoundary, withErrorBoundary,',
        '};',
        'export default Sentry;',
      ].join('\n')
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
        routeFileIgnorePattern: '\\.(test|spec)\\.(ts|tsx|js|jsx)$',
      }),
      react({}),
      dvhToVh(),
      isProduction ? stripDevOnlyFakerInProduction() : undefined,
      isProduction ? deduplicatePdfWorkerInProduction() : undefined,
      isProduction && isMobile ? stripMobileSentryInProduction() : undefined,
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
            // Keep Vite's tiny ~1 KB preload helper in its own leaf chunk so Rollup never
            // places `__vitePreload` inside a lazy 2.45 MB chunk like `vendor-charts` (Mermaid).
            if (normalizedId.includes('vite/preload-helper')) return 'vite-preload'
            if (!normalizedId.includes('/node_modules/')) return undefined
            // Keep React/ReactDOM/Scheduler in a single leaf runtime chunk so it is never split
            // across `vendor-mui` and `index`.
            if (
              isNodeModulePackage('react') ||
              isNodeModulePackage('react-dom') ||
              isNodeModulePackage('scheduler')
            ) {
              return 'vendor-react'
            }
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
            // Keep Shiki core + JS regex engine co-located in `vendor-shiki` while keeping
            // lazy grammar/theme files split into small on-demand chunks.
            if (
              (isNodeModulePackage('shiki') &&
                !normalizedId.includes('/langs/') &&
                !normalizedId.includes('/themes/')) ||
              isNodeModulePackage('@shikijs/core') ||
              isNodeModulePackage('@shikijs/vscode-textmate') ||
              isNodeModulePackage('@shikijs/engine-javascript') ||
              isNodeModulePackage('@shikijs/engine-oniguruma') ||
              isNodeModulePackage('@shikijs/primitive') ||
              isNodeModulePackage('oniguruma-to-es')
            ) {
              return 'vendor-shiki'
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
              isNodeModulePackage('photoswipe') ||
              isNodeModulePackage('react-photoswipe-gallery') ||
              isNodeModulePackage('react-zoom-pan-pinch') ||
              isNodeModulePackage('jszip')
            ) {
              return 'vendor-media'
            }
            if (isNodeModulePackage('@modelcontextprotocol/sdk') || isNodeModulePackage('@ai-sdk/mcp')) {
              return 'vendor-mcp'
            }
            if (isNodeModulePackage('@lobehub/icons')) {
              return 'vendor-icons-brand'
            }
            if (isNodeModulePackage('localforage')) {
              return 'vendor-localforage'
            }
            // Keep cloud provider SDKs, `ai-retry`, and any private nested deps inside those
            // lazy packages (e.g. `@ai-sdk/openai/node_modules/@ai-sdk/provider-utils` and
            // `@ai-sdk/amazon-bedrock/node_modules/@ai-sdk/provider-utils`, ~138 KB rendered)
            // strictly in lazy `vendor-ai-sdk` so none leak into first-paint `vendor-ai-core`.
            // Note: `@ai-sdk/gateway` MUST stay in `vendor-ai-core` alongside `ai` because
            // `ai/dist/index.mjs` statically imports `@ai-sdk/gateway` while `vendor-ai-sdk`
            // imports `vendor-ai-core`; moving `@ai-sdk/gateway` into `vendor-ai-sdk` would
            // create a `vendor-ai-core <-> vendor-ai-sdk` cycle and preload all cloud SDKs.
            const isNestedUnderLazyAiSdk =
              /\/node_modules\/(?:@ai-sdk\/(?!provider\/|provider-utils\/|gateway\/|mcp\/)[^/]+|@openrouter\/ai-sdk-provider|ai-retry)\/node_modules\//.test(
                normalizedId
              )
            if (
              isNestedUnderLazyAiSdk ||
              isNodeModulePackage('ai-retry') ||
              isNodeModulePackage('@openrouter/ai-sdk-provider') ||
              (isNodeModulePackage('@ai-sdk') &&
                !isNodeModulePackage('@ai-sdk/provider') &&
                !isNodeModulePackage('@ai-sdk/provider-utils') &&
                !isNodeModulePackage('@ai-sdk/gateway') &&
                !isNodeModulePackage('@ai-sdk/mcp'))
            ) {
              return 'vendor-ai-sdk'
            }
            if (
              isNodeModulePackage('ai') ||
              isNodeModulePackage('@ai-sdk/provider') ||
              isNodeModulePackage('@ai-sdk/provider-utils') ||
              isNodeModulePackage('@ai-sdk/gateway') ||
              isNodeModulePackage('@opentelemetry')
            ) {
              return 'vendor-ai-core'
            }
            if (isNodeModulePackage('@mantine') || isNodeModulePackage('@tabler')) {
              return 'vendor-app'
            }
            if (
              isNodeModulePackage('lodash') ||
              isNodeModulePackage('date-fns') ||
              isNodeModulePackage('dayjs') ||
              isNodeModulePackage('zod') ||
              isNodeModulePackage('axios') ||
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
