import { Capacitor } from '@capacitor/core'
import type { FeatureIcon } from '@/features/ui-contract'
import {
  IconAdjustments,
  IconDownload,
  IconFileText,
  IconInfoCircle,
  IconKeyboard,
  IconMessages,
  IconPalette,
  IconPlugConnected,
  IconRobot,
  IconSparkles,
  IconTestPipe,
  IconChartBar,
  IconPhone,
  IconUserCircle,
} from '@tabler/icons-react'

export interface SettingsEntry {
  route: string
  label: string
  detail: string
  icon: FeatureIcon
  group: string
  order: number
  keywords?: string
}

export const SETTINGS_GROUPS = [
  { id: 'personal', title: '外观与交互' },
  { id: 'model', title: '模型与连接' },
  { id: 'capability', title: 'Agent 与扩展' },
  { id: 'app', title: '应用与数据' },
  { id: 'developer', title: '开发者' },
] as const

export const CORE_SETTINGS: SettingsEntry[] = [
  { route: '/settings/realtime', label: '实时语音 / 视频通话', detail: '双向音频与摄像头输入', icon: IconPhone, group: 'personal', order: 80, keywords: 'realtime omni qwen 实时 通话 视频' },
  { route: '/settings/usage', label: '用量统计', detail: 'Token、缓存命中与上游账单', icon: IconChartBar, group: 'model', order: 400, keywords: 'usage tokens billing balance 用量 倍率 余额' },
  {
    route: '/settings/themes',
    label: '主题外观',
    detail: '配色、明暗模式与文字大小',
    icon: IconPalette,
    group: 'personal',
    order: 0,
    keywords: 'theme appearance glass dark light font 主题 玻璃 字体',
  },
  {
    route: '/settings/chat',
    label: '聊天设置',
    detail: '消息、渲染与上下文',
    icon: IconMessages,
    group: 'personal',
    order: 50,
    keywords: 'markdown avatar context 上下文 头像',
  },
  {
    route: '/settings/provider/yachiyo',
    label: 'Yachiyo API',
    detail: '固定服务地址与模型列表',
    icon: IconSparkles,
    group: 'model',
    order: 100,
    keywords: 'yachiyo api key 模型 服务地址',
  },
  {
    route: '/settings/provider',
    label: '其他 API',
    detail: 'OpenAI、Claude 与本地模型',
    icon: IconPlugConnected,
    group: 'model',
    order: 200,
    keywords: 'api key 服务商 密钥',
  },
  {
    route: '/settings/default-models',
    label: '默认模型',
    detail: '聊天、Agent 与辅助任务',
    icon: IconRobot,
    group: 'model',
    order: 300,
    keywords: 'default model chat ocr naming 默认 模型',
  },
  {
    route: '/settings/platform-accounts',
    label: '平台账号',
    detail: 'ChatGPT 登录与模型平台连接',
    icon: IconUserCircle,
    group: 'model',
    order: 250,
    keywords: 'oauth sign in ChatGPT Claude Grok OpenAI 登录',
  },
  ...(Capacitor.isNativePlatform()
    ? []
    : [
        {
          route: '/settings/document-parser',
          label: '文档解析',
          detail: '文件解析与识别服务',
          icon: IconFileText,
          group: 'capability',
          order: 180,
          keywords: 'document pdf parser mineru 文档 解析',
        },
      ]),
  {
    route: '/settings/downloads',
    label: '下载管理',
    detail: '查看、暂停或继续应用内下载任务',
    icon: IconDownload,
    group: 'app',
    order: 100,
    keywords: 'download proxy mirror 下载 代理 镜像',
  },
  {
    route: '/settings/general',
    label: '通用设置',
    detail: '语言、启动与数据备份',
    icon: IconAdjustments,
    group: 'app',
    order: 200,
    keywords: 'language backup restore import export proxy 语言 备份 恢复 导入 导出 代理',
  },
  {
    route: '/about',
    label: '软件更新与关于',
    detail: '版本检查、自动更新与开源信息',
    icon: IconInfoCircle,
    group: 'app',
    order: 700,
    keywords: 'update version auto about 更新 自动更新 升级 版本 关于',
  },
]

export const HOTKEY_SETTINGS: SettingsEntry = {
  route: '/settings/hotkeys',
  label: '键盘快捷键',
  detail: '发送、新建对话与导航快捷键',
  icon: IconKeyboard,
  group: 'personal',
  order: 800,
  keywords: 'hotkey shortcut keyboard 快捷键',
}
export const DEVELOPER_SETTINGS: SettingsEntry = {
  route: '/settings/plugin-runtime-test',
  label: '插件运行时测试',
  detail: '验证 Blob Worker 隔离与 RPC 协议',
  icon: IconTestPipe,
  group: 'developer',
  order: 100,
}

export function settingsGroup(entry: SettingsEntry): string {
  if (['/settings/characters', '/settings/speech', '/settings/user-memory'].includes(entry.route)) return 'personal'
  if (entry.route === '/settings/features') return 'capability'
  return entry.group
}

export function filterSettings(
  entries: SettingsEntry[],
  query: string,
  translate: (key: string) => string
): SettingsEntry[] {
  const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  return entries.filter((entry) => {
    const text = [
      entry.label,
      entry.detail,
      translate(entry.label),
      translate(entry.detail),
      entry.keywords,
      entry.route,
    ]
      .join(' ')
      .toLocaleLowerCase()
    return words.every((word) => text.includes(word))
  })
}

export function formatMemoryKindLabel(kind: string, language?: string): string {
  const lang = (language || '').toLowerCase()
  if (lang.startsWith('zh-hant') || lang.startsWith('zh-tw') || lang.startsWith('zh-hk')) {
    const map: Record<string, string> = { fact: '事實', preference: '偏好', goal: '目標', note: '備忘' }
    return map[kind] || kind
  }
  if (lang.startsWith('zh')) {
    const map: Record<string, string> = { fact: '事实', preference: '偏好', goal: '目标', note: '备忘' }
    return map[kind] || kind
  }
  const map: Record<string, string> = { fact: 'Fact', preference: 'Preference', goal: 'Goal', note: 'Note' }
  return map[kind] || kind
}

export interface SettingsSummaryBadge {
  text: string
  tone?: 'default' | 'accent' | 'positive'
}

export interface SettingsLiveSummaryInput {
  providers?: Record<
    string,
    {
      apiKey?: string
      accessKey?: string
      secretKey?: string
      models?: Array<{ modelId: string; nickname?: string }>
      oauth?: { accessToken?: string }
    }
  >
  customProviders?: ReadonlyArray<{ id: string; name: string }>
  defaultChatModel?: { provider: string; model: string }
  mcp?: { servers?: ReadonlyArray<{ enabled?: boolean }>; enabledBuiltinServers?: ReadonlyArray<string> }
  skills?: { enabledSkillNames?: ReadonlyArray<string> }
  webSearchProvider?: string
  activeThemeId?: string | null
  installedThemes?: ReadonlyArray<{ id: string; name: string }>
  liquidGlassHardwareTier?: string
  hasSharedUserMemory?: boolean
  installedPluginsCount?: number
  updateStatus?: string
  updateVersion?: string | null
  updateProgress?: number
  appVersion?: string
  systemProviders?: ReadonlyArray<{
    id: string
    name: string
    defaultSettings?: { models?: ReadonlyArray<{ modelId: string; nickname?: string }> }
  }>
}

const MODEL_ONLY_PROVIDER_IDS = new Set(['ollama', 'lm-studio', 'local', 'chatgpt-account'])

const WEB_SEARCH_PROVIDER_NAMES: Record<string, string> = {
  bing: 'Bing',
  'build-in': 'Bing',
  tavily: 'Tavily',
  bocha: 'Bocha',
  querit: 'Querit',
}

export function resolveSettingsEntrySummary(
  route: string,
  input: SettingsLiveSummaryInput,
  translate: (key: string) => string
): SettingsSummaryBadge | null {
  switch (route) {
    case '/settings/themes': {
      const isMoonPaper = input.activeThemeId === 'yachiyo-moon-paper'
      const customTheme = input.activeThemeId
        ? input.installedThemes?.find((theme) => theme.id === input.activeThemeId)
        : undefined
      const baseLabel = isMoonPaper
        ? translate('月白流云')
        : customTheme
          ? customTheme.name
          : translate('Yachiyo 流光玻璃')
      return { text: baseLabel, tone: 'default' }
    }

    case '/settings/provider/yachiyo': {
      if (!input.providers) return null
      const configured = Boolean(input.providers.yachiyo?.apiKey?.trim())
      return {
        text: configured ? translate('已配置') : translate('未配置'),
        tone: configured ? 'positive' : 'default',
      }
    }

    case '/settings/provider': {
      if (!input.providers) return null
      const customIds = new Set((input.customProviders ?? []).map((provider) => provider.id))
      let configuredCount = 0
      for (const [id, settings] of Object.entries(input.providers)) {
        if (id === 'yachiyo' || id === 'chatbox-ai' || !settings) continue
        const hasCreds = Boolean(
          settings.apiKey?.trim() ||
            settings.oauth?.accessToken ||
            (settings.accessKey?.trim() && settings.secretKey?.trim())
        )
        const hasModelOnly = Boolean(
          settings.models?.length && (MODEL_ONLY_PROVIDER_IDS.has(id) || customIds.has(id))
        )
        if (hasCreds || hasModelOnly) configuredCount += 1
      }
      return configuredCount > 0
        ? { text: `${configuredCount} ${translate('已配置')}`, tone: 'positive' }
        : { text: translate('未配置'), tone: 'default' }
    }

    case '/settings/default-models': {
      const selected = input.defaultChatModel
      if (selected?.provider && selected?.model) {
        const providerModels =
          input.providers?.[selected.provider]?.models ??
          input.systemProviders?.find((provider) => provider.id === selected.provider)?.defaultSettings?.models ??
          []
        const matched = providerModels.find((candidate) => candidate.modelId === selected.model)
        return { text: matched?.nickname || selected.model, tone: 'accent' }
      }
      if (input.providers !== undefined) {
        return { text: translate('自动'), tone: 'default' }
      }
      return null
    }

    case '/settings/mcp': {
      if (!input.mcp) return null
      const builtinCount = input.mcp.enabledBuiltinServers?.length ?? 0
      const customCount = input.mcp.servers?.filter((server) => server.enabled).length ?? 0
      const total = builtinCount + customCount
      return total > 0
        ? { text: `${total} ${translate('可用')}`, tone: 'positive' }
        : { text: '0', tone: 'default' }
    }

    case '/settings/skills': {
      if (!input.skills) return null
      const enabledCount = input.skills.enabledSkillNames?.length ?? 0
      return enabledCount > 0
        ? { text: `${enabledCount} ${translate('可用')}`, tone: 'positive' }
        : { text: '0', tone: 'default' }
    }

    case '/settings/user-memory': {
      if (input.hasSharedUserMemory === undefined) return null
      return input.hasSharedUserMemory
        ? { text: translate('已配置'), tone: 'positive' }
        : { text: translate('未配置'), tone: 'default' }
    }

    case '/settings/plugins': {
      if (!input.installedPluginsCount) return null
      return { text: `${input.installedPluginsCount} ${translate('已安装')}`, tone: 'default' }
    }

    case '/settings/web-search': {
      if (!input.webSearchProvider) return null
      const label = WEB_SEARCH_PROVIDER_NAMES[input.webSearchProvider] || input.webSearchProvider
      return { text: label, tone: 'default' }
    }

    case '/about': {
      if (input.updateStatus === 'downloading') {
        const pct = Math.max(0, Math.min(100, Math.round(input.updateProgress ?? 0)))
        return { text: `${translate('下载中')} ${pct}%`, tone: 'accent' }
      }
      if (input.updateStatus === 'downloaded' || input.updateStatus === 'permission-required') {
        return { text: translate('待安装'), tone: 'positive' }
      }
      if (input.updateStatus === 'available') {
        return {
          text: input.updateVersion
            ? `${translate('发现新版本')} v${input.updateVersion}`
            : translate('发现新版本'),
          tone: 'positive',
        }
      }
      if (input.updateStatus === 'error') {
        return { text: translate('更新失败'), tone: 'default' }
      }
      if (input.appVersion) {
        return { text: `v${input.appVersion}`, tone: 'default' }
      }
      return null
    }

    default:
      return null
  }
}
