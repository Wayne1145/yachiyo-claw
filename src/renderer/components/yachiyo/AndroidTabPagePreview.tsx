import { Loader, Text, Title } from '@mantine/core'
import { IconSparkles } from '@tabler/icons-react'
import { getMessageText } from '@shared/utils/message'
import { lazy, type ReactNode, Suspense } from 'react'
import { useTranslation } from 'react-i18next'
import type { AndroidShellTab } from '@/mobile/android-app-shell'
import { useSession } from '@/stores/chatStore'
import { useTaskSessionRecord } from '@/stores/taskSessionStore'
import { AndroidSettingsHome } from './AndroidSettingsHome'
import { AndroidSettingsStackSurface } from './AndroidSettingsStackSurface'
import { YachiyoChatLanding } from './YachiyoChatLanding'

const LazyAndroidTasksWorkspace = lazy(() =>
  import('./AndroidWorkspaceHome').then((module) => ({ default: module.AndroidTasksWorkspace }))
)
const LazyPluginPageHost = lazy(() =>
  import('@/plugins/PluginPageHost').then((module) => ({ default: module.PluginPageHost }))
)

/**
 * Optional warm-up preloader for the interactive route chunk.
 * IMPORTANT: Never mount AndroidInteractive inside tab preview — mounting a second
 * Live2D/Realtime stage revokes backdrop blob URLs and stops active TTS playback.
 */
export function preloadAndroidInteractiveChunk(): Promise<unknown> {
  return import('./AndroidInteractive')
}

export interface AndroidSavedTabLocation {
  pathname: string
  search: Readonly<Record<string, unknown>>
}

export type AndroidTabPreviewKind =
  | 'chat-landing'
  | 'chat-session'
  | 'task-new'
  | 'task-session'
  | 'tasks'
  | 'develop'
  | 'interactive'
  | 'settings-home'
  | 'settings-themes'
  | 'settings-plugins'
  | 'settings-local-models'
  | 'settings-downloads'
  | 'settings-features'
  | 'settings-plugin-runtime'
  | 'settings-about'
  | 'settings-detail'
  | 'plugin-page'
  | 'saved-destination'

export interface AndroidTabPreviewResolution extends AndroidSavedTabLocation {
  kind: AndroidTabPreviewKind
  resourceId?: string
}

function pathResourceId(pathname: string, prefix: string): string | undefined {
  const match = pathname.match(new RegExp(`^/${prefix}/([^/]+)/?$`))
  return match?.[1]
}

export function resolveAndroidTabPagePreview({
  tab,
  savedLocation,
  fallbackRoute,
}: {
  tab: AndroidShellTab
  savedLocation?: AndroidSavedTabLocation
  fallbackRoute: string
}): AndroidTabPreviewResolution {
  const pathname = savedLocation?.pathname || fallbackRoute
  const search = savedLocation?.search || {}

  if (tab.startsWith('plugin-') || pathname.startsWith('/plugin/')) {
    return {
      kind: 'plugin-page',
      pathname,
      search,
      resourceId: pathname.split('/').filter(Boolean)[1] || tab.slice('plugin-'.length),
    }
  }

  if (tab === 'interactive' || pathname === '/interactive') {
    return { kind: 'interactive', pathname, search }
  }

  if (tab === 'tasks') return { kind: 'tasks', pathname, search }

  if (tab === 'develop' || pathname === '/develop' || pathname.startsWith('/develop/')) {
    return { kind: 'develop', pathname, search }
  }

  if (tab === 'settings') {
    const settingsKind: Partial<Record<string, AndroidTabPreviewKind>> = {
      '/settings/themes': 'settings-themes',
      '/settings/plugins': 'settings-plugins',
      '/settings/local-models': 'settings-local-models',
      '/settings/downloads': 'settings-downloads',
      '/settings/features': 'settings-features',
      '/settings/plugin-runtime-test': 'settings-plugin-runtime',
      '/about': 'settings-about',
    }
    if (pathname === '/settings' || pathname === '/settings/') {
      return { kind: 'settings-home', pathname, search }
    }
    return { kind: settingsKind[pathname] || 'settings-detail', pathname, search }
  }

  const chatSessionId = pathResourceId(pathname, 'session')
  if (chatSessionId) return { kind: 'chat-session', pathname, search, resourceId: chatSessionId }
  const taskSessionId = pathResourceId(pathname, 'task')
  if (taskSessionId) return { kind: 'task-session', pathname, search, resourceId: taskSessionId }
  if (pathname === '/task' || pathname === '/task/') return { kind: 'task-new', pathname, search }
  if (tab === 'chat' || pathname === '/') return { kind: 'chat-landing', pathname, search }

  return { kind: 'saved-destination', pathname, search }
}

function AndroidConversationPreview({ id, kind }: { id: string; kind: 'chat' | 'task' }) {
  const { t } = useTranslation()
  const chatRecord = useSession(kind === 'chat' ? id : null)
  const taskRecord = useTaskSessionRecord(kind === 'task' ? id : null)
  const record = kind === 'chat' ? chatRecord.session : taskRecord.data
  const loading = kind === 'chat' ? chatRecord.isFetching : taskRecord.isFetching
  const messages = (record?.messages || []).filter((message) => message.role !== 'system').slice(-8)

  return (
    <main className="yachiyo-conversation-route-preview" data-conversation-preview={kind}>
      <div className="yachiyo-conversation-preview-list">
        {loading && !record ? <Loader size="sm" /> : null}
        {!loading && !record ? (
          <Text c="dimmed">{t(kind === 'chat' ? 'Conversation not found' : 'Task not found')}</Text>
        ) : null}
        {messages.map((message) => (
          <div key={message.id} className="yachiyo-conversation-preview-message" data-role={message.role}>
            <Text size="sm">{getMessageText(message, true, true) || (message.generating ? t('Loading...') : '')}</Text>
          </div>
        ))}
      </div>
      <div className="yachiyo-conversation-preview-composer" aria-hidden="true" />
    </main>
  )
}

function SavedDestinationPreview({
  title,
  subtitle,
  previewId,
}: {
  title: string
  subtitle?: string
  previewId?: string
}) {
  return (
    <main className="yachiyo-saved-destination-preview" data-testid={previewId}>
      <Title order={2}>{title}</Title>
      {subtitle ? (
        <Text c="dimmed" size="sm">
          {subtitle}
        </Text>
      ) : null}
      <div className="yachiyo-saved-destination-preview-lines" aria-hidden="true">
        <span />
        <span />
        <span />
      </div>
    </main>
  )
}

/**
 * Mirrors the clean-room CodingHome vertical rhythm exactly:
 * 2-column 48px actions -> grouped project list -> single-row horizontal template strip.
 */
function DevelopTabPreview() {
  const { t } = useTranslation()
  return (
    <main className="coding-tab-preview">
      <div className="coding-tab-preview-actions" aria-hidden="true">
        <span className="coding-tab-preview-action-primary" />
        <span className="coding-tab-preview-action-secondary" />
      </div>
      <section className="coding-tab-preview-section">
        <h2>{t('最近项目')}</h2>
        <div className="coding-tab-preview-projects" data-glass="card" aria-hidden="true">
          <span />
          <span />
          <span />
        </div>
      </section>
      <div className="coding-tab-preview-templates" aria-hidden="true">
        <span />
        <span />
        <span />
      </div>
    </main>
  )
}

/**
 * Side-effect-free visual preview shell for the Interactive (Live2D + Voice) tab.
 * Never instantiates Pixi/Live2D, audio contexts, blob URLs, or TTS teardown hooks.
 */
function InteractiveTabPreview() {
  const { t } = useTranslation()
  return (
    <main className="yachiyo-interactive-tab-preview" data-testid="preview-interactive-shell">
      <div className="yachiyo-interactive-preview-top" aria-hidden="true">
        <span className="yachiyo-interactive-preview-pill" />
        <span className="yachiyo-interactive-preview-orb" />
      </div>
      <div className="yachiyo-interactive-preview-stage">
        <div className="yachiyo-interactive-preview-badge" data-glass="chrome">
          <IconSparkles size={20} aria-hidden="true" />
          <span>{t('交互式对话')}</span>
        </div>
      </div>
      <div className="yachiyo-interactive-preview-dock" data-glass="chrome" aria-hidden="true">
        <span className="yachiyo-interactive-preview-dock-orb" />
        <span className="yachiyo-interactive-preview-dock-input" />
        <span className="yachiyo-interactive-preview-dock-orb" />
      </div>
    </main>
  )
}

function resolveSettingsPreviewTitleKey(pathname: string): string {
  const segment = pathname.split('/').filter(Boolean)[1]
  const titleBySegment: Record<string, string> = {
    themes: '主题外观',
    plugins: '插件',
    'local-models': '本地模型',
    downloads: '下载管理',
    features: '功能模块',
    'plugin-runtime-test': '插件运行时',
    provider: 'Model Provider',
    'platform-accounts': '平台账号',
    'default-models': 'Default Models',
    general: 'General',
    chat: 'Conversation Settings',
    usage: 'Usage',
    mcp: 'MCP',
    skills: 'Skills',
    characters: '角色设定',
    'user-memory': '用户画像与记忆',
    speech: '语音服务',
    'web-search': 'Web Search',
    'document-parser': 'Document Parser',
    'developer-environment': '本地开发环境',
    realtime: '实时通话',
    hotkeys: 'Keyboard Shortcuts',
  }
  return (segment && titleBySegment[segment]) || 'Settings'
}

function SettingsDetailPreview({ pathname, children }: { pathname: string; children: ReactNode }) {
  return (
    <AndroidSettingsStackSurface pathname={pathname}>
      <div className="yachiyo-settings-detail">{children}</div>
    </AndroidSettingsStackSurface>
  )
}

export function AndroidTabPagePreview({
  tab,
  savedLocation,
  fallbackRoute,
}: {
  tab: AndroidShellTab
  savedLocation?: AndroidSavedTabLocation
  fallbackRoute: string
}) {
  const { t } = useTranslation()
  const resolution = resolveAndroidTabPagePreview({ tab, savedLocation, fallbackRoute })
  let content: ReactNode

  switch (resolution.kind) {
    case 'chat-session':
      content = <AndroidConversationPreview id={resolution.resourceId || ''} kind="chat" />
      break
    case 'task-session':
      content = <AndroidConversationPreview id={resolution.resourceId || ''} kind="task" />
      break
    case 'task-new':
      content = <SavedDestinationPreview title={String(t('New Task'))} />
      break
    case 'tasks':
      content = (
        <Suspense fallback={<SavedDestinationPreview title={String(t('Tasks'))} />}>
          <LazyAndroidTasksWorkspace />
        </Suspense>
      )
      break
    case 'develop':
      content = <DevelopTabPreview />
      break
    case 'interactive':
      content = <InteractiveTabPreview />
      break
    case 'settings-home':
      content = <AndroidSettingsHome />
      break
    case 'settings-themes':
      content = (
        <SettingsDetailPreview pathname={resolution.pathname}>
          <SavedDestinationPreview title={String(t('主题外观'))} previewId="preview-settings-themes" />
        </SettingsDetailPreview>
      )
      break
    case 'settings-plugins':
      content = (
        <SettingsDetailPreview pathname={resolution.pathname}>
          <SavedDestinationPreview title={String(t('插件'))} previewId="preview-settings-plugins" />
        </SettingsDetailPreview>
      )
      break
    case 'settings-local-models':
      content = (
        <SettingsDetailPreview pathname={resolution.pathname}>
          <SavedDestinationPreview title={String(t('本地模型'))} previewId="preview-settings-local-models" />
        </SettingsDetailPreview>
      )
      break
    case 'settings-downloads':
      content = (
        <SettingsDetailPreview pathname={resolution.pathname}>
          <SavedDestinationPreview title={String(t('下载管理'))} previewId="preview-settings-downloads" />
        </SettingsDetailPreview>
      )
      break
    case 'settings-features':
      content = (
        <SettingsDetailPreview pathname={resolution.pathname}>
          <SavedDestinationPreview title={String(t('功能模块'))} previewId="preview-settings-features" />
        </SettingsDetailPreview>
      )
      break
    case 'settings-plugin-runtime':
      content = (
        <SettingsDetailPreview pathname={resolution.pathname}>
          <SavedDestinationPreview title={String(t('插件运行时'))} previewId="preview-settings-plugin-runtime" />
        </SettingsDetailPreview>
      )
      break
    case 'settings-about':
      content = (
        <SettingsDetailPreview pathname={resolution.pathname}>
          <SavedDestinationPreview title={String(t('About'))} previewId="preview-settings-about" />
        </SettingsDetailPreview>
      )
      break
    case 'settings-detail':
      content = (
        <SettingsDetailPreview pathname={resolution.pathname}>
          <SavedDestinationPreview title={String(t(resolveSettingsPreviewTitleKey(resolution.pathname)))} />
        </SettingsDetailPreview>
      )
      break
    case 'plugin-page':
      content = (
        <Suspense fallback={<SavedDestinationPreview title={String(t('插件'))} />}>
          <LazyPluginPageHost pluginId={resolution.resourceId || ''} activity="preview" />
        </Suspense>
      )
      break
    case 'saved-destination':
      content = <SavedDestinationPreview title={String(t('Settings'))} />
      break
    default:
      content = <YachiyoChatLanding />
  }

  return (
    <div
      className="yachiyo-tab-route-preview"
      data-preview-kind={resolution.kind}
      data-preview-path={resolution.pathname}
    >
      {content}
    </div>
  )
}
