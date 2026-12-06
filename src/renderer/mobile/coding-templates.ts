import type { BuildTargetId } from '@shared/types'

export interface CodingTemplateFile {
  path: string
  content: string
}

export interface CodingTemplateCatalogItem {
  id: string
  targetId: BuildTargetId
  category: 'web' | 'android' | 'runtime'
  titleKey: string
  descriptionKey: string
  defaultName: string
  badge: string
  requiresAndroidSdk?: boolean
}

export const CODING_TEMPLATE_GALLERY: readonly CodingTemplateCatalogItem[] = [
  {
    id: 'static-web-v1',
    targetId: 'web-static',
    category: 'web',
    titleKey: '静态网页应用',
    descriptionKey: '零依赖 HTML / CSS / JS，秒级启动本地实时预览。',
    defaultName: 'my-web-app',
    badge: 'HTML/JS',
  },
  {
    id: 'vite-ts-v1',
    targetId: 'web-vite',
    category: 'web',
    titleKey: 'Vite + TypeScript',
    descriptionKey: '现代模块化前端工程，支持严格类型检查与热预览。',
    defaultName: 'vite-ts-app',
    badge: 'TS/Vite',
  },
  {
    id: 'vite-pwa-v1',
    targetId: 'web-pwa',
    category: 'web',
    titleKey: '离线优先 PWA',
    descriptionKey: '内置 Manifest 与 Service Worker，可添加到主屏幕。',
    defaultName: 'mobile-pwa',
    badge: 'PWA',
  },
  {
    id: 'node-cli-v1',
    targetId: 'node',
    category: 'runtime',
    titleKey: 'Node.js 工具与脚本',
    descriptionKey: '现代 ESM 项目，内置零依赖 node:test 单元测试。',
    defaultName: 'node-toolkit',
    badge: 'Node.js',
  },
  {
    id: 'python-app-v1',
    targetId: 'python',
    category: 'runtime',
    titleKey: 'Python 3 自动化脚本',
    descriptionKey: '清晰的模块结构与内置 unittest 测试，开箱即可运行。',
    defaultName: 'python-script',
    badge: 'Python',
  },
  {
    id: 'capacitor-v1',
    targetId: 'android-capacitor',
    category: 'android',
    titleKey: 'Capacitor Android APK',
    descriptionKey: '使用 Web 技术构建并在本机打包安装 Android APK。',
    defaultName: 'capacitor-app',
    badge: 'Android',
    requiresAndroidSdk: true,
  },
  {
    id: 'kotlin-views-v1',
    targetId: 'android-kotlin',
    category: 'android',
    titleKey: 'Kotlin 原生 Android',
    descriptionKey: '原生 Gradle + Kotlin Activity 工程，可编译 Debug APK。',
    defaultName: 'kotlin-app',
    badge: 'Kotlin',
    requiresAndroidSdk: true,
  },
]

export function defaultTemplateIdForTarget(targetId: BuildTargetId): string | undefined {
  return CODING_TEMPLATE_GALLERY.find((item) => item.targetId === targetId)?.id
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function escapeDoubleQuoted(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ')
}

function escapeSingleQuoted(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r?\n/g, ' ')
}

export function sanitizePackageSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug || 'yachiyo-app'
}

const html = (name: string) => {
  const safeName = escapeHtml(name)
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${safeName}</title>
  <link rel="stylesheet" href="./style.css" />
</head>
<body>
  <main class="card">
    <p class="eyebrow">Yachiyo Claw · Mobile Studio</p>
    <h1>${safeName}</h1>
    <p id="status">Built on your Android device.</p>
    <button id="action" type="button">Get started</button>
  </main>
  <script src="./app.js"></script>
</body>
</html>
`
}

const webFiles = (name: string): CodingTemplateFile[] => [
  { path: 'index.html', content: html(name) },
  {
    path: 'style.css',
    content: `:root {
  color-scheme: light dark;
  font-family: system-ui, -apple-system, sans-serif;
  --bg: #faf9f5;
  --surface: #ffffff;
  --text: #1c1b18;
  --muted: #5f5b52;
  --accent: #ae5630;
  --border: rgba(28, 27, 24, 0.12);
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #1e1e1c;
    --surface: #282825;
    --text: #f3efe6;
    --muted: #b0a99c;
    --accent: #e08a68;
    --border: rgba(243, 239, 230, 0.14);
  }
}

* { box-sizing: border-box; }
body {
  margin: 0;
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: 1.5rem;
  background: var(--bg);
  color: var(--text);
}
.card {
  width: min(100%, 28rem);
  padding: 2rem 1.5rem;
  border-radius: 16px;
  border: 1px solid var(--border);
  background: var(--surface);
}
.eyebrow {
  margin: 0 0 0.5rem;
  font-size: 0.75rem;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--muted);
}
h1 { margin: 0 0 0.5rem; font-size: 1.5rem; }
p { margin: 0 0 1.25rem; color: var(--muted); line-height: 1.55; }
button {
  min-height: 44px;
  border: 0;
  border-radius: 10px;
  padding: 0.7rem 1.2rem;
  background: var(--accent);
  color: #ffffff;
  font: inherit;
  font-weight: 600;
  cursor: pointer;
}
`,
  },
  {
    path: 'app.js',
    content: `const button = document.querySelector('#action')
const status = document.querySelector('#status')
let taps = 0

if (button && status) {
  button.addEventListener('click', () => {
    taps += 1
    status.textContent = \`Your project is ready (interactions: \${taps}).\`
  })
}
`,
  },
]

const viteFiles = (name: string, pwa: boolean): CodingTemplateFile[] => {
  const safeHtmlName = escapeHtml(name)
  const slug = sanitizePackageSlug(name)
  return [
    {
      path: 'package.json',
      content: JSON.stringify(
        {
          name: slug,
          private: true,
          version: '0.1.0',
          type: 'module',
          scripts: {
            dev: 'vite --host 127.0.0.1',
            build: 'tsc --noEmit && vite build',
            check: 'tsc --noEmit',
          },
          dependencies: {},
          devDependencies: { typescript: '5.8.3', vite: '7.2.6' },
        },
        null,
        2
      ),
    },
    {
      path: 'index.html',
      content: `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${safeHtmlName}</title>${pwa ? '\n  <link rel="manifest" href="/manifest.webmanifest" />' : ''}
</head>
<body>
  <div id="app"></div>
  <script type="module" src="/src/main.ts"></script>
</body>
</html>
`,
    },
    {
      path: 'src/main.ts',
      content: `import './style.css'

const root = document.querySelector<HTMLDivElement>('#app')
if (root) {
  root.innerHTML = '<main class="shell"><h1>${escapeSingleQuoted(safeHtmlName)}</h1><p>Built on Android with Vite + TypeScript.</p></main>'
}
${pwa ? "if ('serviceWorker' in navigator) {\n  void navigator.serviceWorker.register('/sw.js')\n}\n" : ''}`,
    },
    {
      path: 'src/style.css',
      content: `:root { font-family: system-ui, -apple-system, sans-serif; color: #171717; background: #faf9f5; }
body { margin: 0; }
.shell { max-width: 42rem; margin: 0 auto; padding: 3rem 1.25rem; }
`,
    },
    {
      path: 'tsconfig.json',
      content: JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
            lib: ['ES2022', 'DOM'],
          },
          include: ['src'],
        },
        null,
        2
      ),
    },
    ...(pwa
      ? [
          {
            path: 'public/manifest.webmanifest',
            content: JSON.stringify(
              {
                name,
                short_name: name.slice(0, 12),
                start_url: '/',
                display: 'standalone',
                theme_color: '#ae5630',
                background_color: '#faf9f5',
              },
              null,
              2
            ),
          },
          {
            path: 'public/sw.js',
            content: `const CACHE = 'app-v1'
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(['/'])))
})
self.addEventListener('fetch', (event) => {
  event.respondWith(caches.match(event.request).then((hit) => hit || fetch(event.request)))
})
`,
          },
        ]
      : []),
  ]
}

function nodeFiles(name: string): CodingTemplateFile[] {
  const slug = sanitizePackageSlug(name)
  const safeName = escapeSingleQuoted(name)
  return [
    {
      path: 'package.json',
      content: JSON.stringify(
        {
          name: slug,
          private: true,
          version: '0.1.0',
          type: 'module',
          scripts: {
            start: 'node src/index.mjs',
            test: 'node --test',
          },
        },
        null,
        2
      ),
    },
    {
      path: 'src/index.mjs',
      content: `export function greet(target = '${safeName}') {
  return \`Hello from \${target}!\`
}

if (import.meta.url === \`file://\${process.argv[1]}\`) {
  console.log(greet())
}
`,
    },
    {
      path: 'test/index.test.mjs',
      content: `import assert from 'node:assert/strict'
import test from 'node:test'
import { greet } from '../src/index.mjs'

test('greet returns a greeting message', () => {
  assert.match(greet('Yachiyo'), /Yachiyo/)
})
`,
    },
  ]
}

function pythonFiles(name: string): CodingTemplateFile[] {
  const safeName = escapeDoubleQuoted(name)
  return [
    {
      path: 'main.py',
      content: `"""${safeName} — created with Yachiyo Claw Mobile Studio."""


def greet(target: str = "${safeName}") -> str:
    return f"Hello from {target}!"


if __name__ == "__main__":
    print(greet())
`,
    },
    {
      path: 'tests/test_main.py',
      content: `import unittest
from main import greet


class TestMain(unittest.TestCase):
    def test_greet(self) -> None:
        self.assertIn("Yachiyo", greet("Yachiyo"))


if __name__ == "__main__":
    unittest.main()
`,
    },
    {
      path: 'README.md',
      content: `# ${name}\n\nRun locally:\n\n\`\`\`bash\npython3 main.py\npython3 -m unittest discover -s tests\n\`\`\`\n`,
    },
  ]
}

function capacitorFiles(name: string, packageName: string): CodingTemplateFile[] {
  const files = viteFiles(name, false)
  const packageFile = files.find((file) => file.path === 'package.json')
  if (!packageFile) throw new Error('coding_capacitor_package_missing')
  const packageJson = JSON.parse(packageFile.content) as Record<string, unknown>
  packageJson.dependencies = { '@capacitor/android': '7.4.5', '@capacitor/core': '7.4.5' }
  packageJson.devDependencies = {
    ...(packageJson.devDependencies as Record<string, string>),
    '@capacitor/cli': '7.4.5',
  }
  packageFile.content = JSON.stringify(packageJson, null, 2)
  return [
    ...files,
    {
      path: 'capacitor.config.ts',
      content: `import type { CapacitorConfig } from '@capacitor/cli'\nconst config: CapacitorConfig = {\n  appId: '${escapeSingleQuoted(packageName)}',\n  appName: '${escapeSingleQuoted(name)}',\n  webDir: 'dist',\n}\nexport default config\n`,
    },
  ]
}

function kotlinFiles(name: string, packageName: string): CodingTemplateFile[] {
  const packagePath = packageName.replace(/\./g, '/')
  const safeKotlinName = escapeDoubleQuoted(name)
  const safeXmlName = escapeHtml(name)
  return [
    {
      path: 'settings.gradle.kts',
      content: `pluginManagement { repositories { google(); mavenCentral(); gradlePluginPortal() } }\ndependencyResolutionManagement { repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS); repositories { google(); mavenCentral() } }\nrootProject.name = "${safeKotlinName}"\ninclude(":app")\n`,
    },
    {
      path: 'build.gradle.kts',
      content: `plugins { id("com.android.application") version "8.8.2" apply false; id("org.jetbrains.kotlin.android") version "2.1.10" apply false }\n`,
    },
    {
      path: 'app/build.gradle.kts',
      content: `plugins { id("com.android.application"); id("org.jetbrains.kotlin.android") }\nandroid { namespace = "${packageName}"; compileSdk = 35\n defaultConfig { applicationId = "${packageName}"; minSdk = 23; targetSdk = 35; versionCode = 1; versionName = "1.0" } }\n`,
    },
    {
      path: 'app/src/main/AndroidManifest.xml',
      content: `<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application android:theme="@style/AppTheme" android:label="${safeXmlName}"><activity android:name=".MainActivity" android:exported="true"><intent-filter><action android:name="android.intent.action.MAIN"/><category android:name="android.intent.category.LAUNCHER"/></intent-filter></activity></application></manifest>`,
    },
    {
      path: `app/src/main/java/${packagePath}/MainActivity.kt`,
      content: `package ${packageName}\nimport android.app.Activity\nimport android.os.Bundle\nimport android.widget.TextView\nclass MainActivity:Activity(){override fun onCreate(state:Bundle?){super.onCreate(state);setContentView(TextView(this).apply{text="${safeKotlinName}";textSize=28f;setPadding(48,96,48,48)})}}\n`,
    },
    {
      path: 'app/src/main/res/values/styles.xml',
      content: `<resources><style name="AppTheme" parent="android:style/Theme.Material.Light.NoActionBar"><item name="android:fontFamily">sans</item><item name="android:colorAccent">#ae5630</item></style></resources>`,
    },
  ]
}

export function codingTemplateFiles(target: BuildTargetId, name: string, packageName: string): CodingTemplateFile[] {
  if (target === 'web-static') return webFiles(name)
  if (target === 'web-vite') return viteFiles(name, false)
  if (target === 'web-pwa') return viteFiles(name, true)
  if (target === 'node') return nodeFiles(name)
  if (target === 'python') return pythonFiles(name)
  if (target === 'android-capacitor') return capacitorFiles(name, packageName)
  if (target === 'android-kotlin') return kotlinFiles(name, packageName)
  throw new Error(`coding_template_unavailable:${target}`)
}
