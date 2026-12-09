import { type ModelProvider, ModelProviderEnum } from '@shared/types'
import { lazy, Suspense } from 'react'
import BrandGithub from './BrandGithub'

const YACHIYO_AVATAR_URL = '/yachiyo-avatar.png'

const LazyMinimaxColor = lazy(() => import('@lobehub/icons/es/Minimax/components/Color'))
const LazyMoonshotMono = lazy(() => import('@lobehub/icons/es/Moonshot/components/Mono'))
const LazyQwenColor = lazy(() => import('@lobehub/icons/es/Qwen/components/Color'))
const LazyProviderBrandSvg = lazy(() => import('./ProviderBrandSvg'))

function IconPlaceholder({ className, size }: { className?: string; size: number }) {
  return (
    <span
      className={className}
      style={{ display: 'inline-block', width: size, height: size, flexShrink: 0 }}
      aria-hidden="true"
    />
  )
}

export default function ProviderIcon(props: { className?: string; size?: number; provider: ModelProvider | string }) {
  const { className, size = 24, provider } = props

  if (provider === 'github-copilot') {
    return <BrandGithub className={className} style={{ width: size, height: size }} />
  }

  if (provider === ModelProviderEnum.Yachiyo) {
    return <img src={YACHIYO_AVATAR_URL} width={size} height={size} className={className} alt="Yachiyo" />
  }

  if (provider === ModelProviderEnum.Qwen || provider === ModelProviderEnum.QwenPortal) {
    return (
      <Suspense fallback={<IconPlaceholder className={className} size={size} />}>
        <LazyQwenColor className={className} size={size} />
      </Suspense>
    )
  }

  if (provider === ModelProviderEnum.MiniMax || provider === ModelProviderEnum.MiniMaxCN) {
    return (
      <Suspense fallback={<IconPlaceholder className={className} size={size} />}>
        <LazyMinimaxColor className={className} size={size} />
      </Suspense>
    )
  }

  if (provider === ModelProviderEnum.Moonshot || provider === ModelProviderEnum.MoonshotCN) {
    return (
      <Suspense fallback={<IconPlaceholder className={className} size={size} />}>
        <LazyMoonshotMono className={className} size={size} style={{ color: 'currentColor' }} />
      </Suspense>
    )
  }

  return (
    <Suspense fallback={<IconPlaceholder className={className} size={size} />}>
      <LazyProviderBrandSvg className={className} size={size} provider={provider} />
    </Suspense>
  )
}
