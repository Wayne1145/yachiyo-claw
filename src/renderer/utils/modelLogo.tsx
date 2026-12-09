import { type ComponentType, lazy, type ReactElement, Suspense } from 'react'

interface IconProps {
  size?: number | string
  style?: React.CSSProperties
  className?: string
}

type IconComponent = ComponentType<IconProps>

// Lazy-load all @lobehub/icons brand SVGs (~106 KB rendered) so none land in the initial paint chunk.
const BaichuanColor = lazy(() => import('@lobehub/icons/es/Baichuan/components/Color'))
const ChatGLMColor = lazy(() => import('@lobehub/icons/es/ChatGLM/components/Color'))
const ClaudeColor = lazy(() => import('@lobehub/icons/es/Claude/components/Color'))
const CohereColor = lazy(() => import('@lobehub/icons/es/Cohere/components/Color'))
const DeepSeekColor = lazy(() => import('@lobehub/icons/es/DeepSeek/components/Color'))
const DoubaoColor = lazy(() => import('@lobehub/icons/es/Doubao/components/Color'))
const GeminiColor = lazy(() => import('@lobehub/icons/es/Gemini/components/Color'))
const GrokMono = lazy(() => import('@lobehub/icons/es/Grok/components/Mono'))
const HunyuanColor = lazy(() => import('@lobehub/icons/es/Hunyuan/components/Color'))
const KimiColor = lazy(() => import('@lobehub/icons/es/Kimi/components/Color'))
const MetaColor = lazy(() => import('@lobehub/icons/es/Meta/components/Color'))
const MinimaxColor = lazy(() => import('@lobehub/icons/es/Minimax/components/Color'))
const MistralColor = lazy(() => import('@lobehub/icons/es/Mistral/components/Color'))
const MoonshotMono = lazy(() => import('@lobehub/icons/es/Moonshot/components/Mono'))
const OpenAIMono = lazy(() => import('@lobehub/icons/es/OpenAI/components/Mono'))
const PerplexityColor = lazy(() => import('@lobehub/icons/es/Perplexity/components/Color'))
const QwenColor = lazy(() => import('@lobehub/icons/es/Qwen/components/Color'))
const StepfunColor = lazy(() => import('@lobehub/icons/es/Stepfun/components/Color'))
const YiColor = lazy(() => import('@lobehub/icons/es/Yi/components/Color'))
const ZhipuColor = lazy(() => import('@lobehub/icons/es/Zhipu/components/Color'))

interface ModelLogoConfig {
  pattern: RegExp
  icon: IconComponent
  darkModeColor?: string // Color to use in dark mode for mono icons
}

/**
 * Mapping of regex patterns to model logo components.
 * Patterns are matched case-insensitively against model IDs.
 * Order matters - more specific patterns should come first.
 */
const modelLogoConfigs: ModelLogoConfig[] = [
  // OpenAI models - black icon, needs white in dark mode
  { pattern: /\b(o1|o3|o4|gpt|chatgpt|codex)/i, icon: OpenAIMono, darkModeColor: '#fff' },

  // Anthropic
  { pattern: /claude/i, icon: ClaudeColor },

  // Google
  { pattern: /gemini/i, icon: GeminiColor },

  // DeepSeek
  { pattern: /deepseek/i, icon: DeepSeekColor },

  // Alibaba
  { pattern: /qwen|qwq|qvq/i, icon: QwenColor },

  // Meta/Llama
  { pattern: /llama/i, icon: MetaColor },

  // Mistral
  { pattern: /mistral|mixtral|codestral|ministral|magistral/i, icon: MistralColor },

  // Moonshot - black icon, needs white in dark mode
  { pattern: /moonshot/i, icon: MoonshotMono, darkModeColor: '#fff' },

  // Kimi
  { pattern: /kimi/i, icon: KimiColor },

  // Zhipu/GLM
  { pattern: /glm/i, icon: ChatGLMColor },
  { pattern: /zhipu/i, icon: ZhipuColor },

  // ByteDance/Doubao
  { pattern: /doubao|ep-202/i, icon: DoubaoColor },

  // Baichuan
  { pattern: /baichuan/i, icon: BaichuanColor },

  // 01.AI/Yi
  { pattern: /yi-/i, icon: YiColor },

  // Tencent/Hunyuan
  { pattern: /hunyuan/i, icon: HunyuanColor },

  // MiniMax
  { pattern: /minimax|abab/i, icon: MinimaxColor },

  // StepFun
  { pattern: /step-/i, icon: StepfunColor },

  // Cohere
  { pattern: /cohere|command-r/i, icon: CohereColor },

  // xAI Grok - black icon, needs white in dark mode
  { pattern: /grok/i, icon: GrokMono, darkModeColor: '#fff' },

  // Perplexity
  { pattern: /perplexity|sonar/i, icon: PerplexityColor },
]

const MAX_MODEL_LOGO_CACHE_SIZE = 256
const modelLogoConfigCache = new Map<string, ModelLogoConfig | undefined>()

/**
 * Get the model logo configuration for a model based on its ID.
 * Uses a bounded LRU cache so model lists and message rows avoid repeated regex scans.
 *
 * @param modelId - The model ID to match against
 * @returns The config if found, undefined otherwise
 */
export function getModelLogoConfig(modelId: string): ModelLogoConfig | undefined {
  if (!modelId) return undefined

  if (modelLogoConfigCache.has(modelId)) {
    const cached = modelLogoConfigCache.get(modelId)
    modelLogoConfigCache.delete(modelId)
    modelLogoConfigCache.set(modelId, cached)
    return cached
  }

  let matched: ModelLogoConfig | undefined
  for (const config of modelLogoConfigs) {
    if (config.pattern.test(modelId)) {
      matched = config
      break
    }
  }

  modelLogoConfigCache.set(modelId, matched)
  if (modelLogoConfigCache.size > MAX_MODEL_LOGO_CACHE_SIZE) {
    const oldestKey = modelLogoConfigCache.keys().next().value
    if (oldestKey !== undefined) {
      modelLogoConfigCache.delete(oldestKey)
    }
  }

  return matched
}

export function getModelLogoCacheSizeForTest(): number {
  return modelLogoConfigCache.size
}

/**
 * Render a model icon as a React element.
 *
 * @param modelId - The model ID to match against
 * @param size - Icon size (default: 16)
 * @param isDarkMode - Whether dark mode is active
 * @returns The rendered icon element or undefined
 */
export function renderModelIcon(
  modelId: string,
  size: number = 16,
  isDarkMode: boolean = false
): ReactElement | undefined {
  const config = getModelLogoConfig(modelId)
  if (!config) return undefined

  const { icon: Icon, darkModeColor } = config
  const fallback = (
    <span style={{ display: 'inline-block', width: size, height: size, flexShrink: 0 }} aria-hidden="true" />
  )

  return (
    <Suspense fallback={fallback}>
      {darkModeColor && isDarkMode ? <Icon size={size} style={{ color: darkModeColor }} /> : <Icon size={size} />}
    </Suspense>
  )
}
