import { motion, type MotionStyle, type MotionValue } from 'framer-motion'
import { useBlob } from '@/hooks/useBlob'
import { blobToDataUrl } from '@/routes/image-creator/-components/constants'
import { useSession } from '@/stores/chatStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useTaskSessionRecord } from '@/stores/taskSessionStore'
import { resolveFlowGlassEnvironment } from './flow-glass-environment'

type FlowGlassMotionStyle = MotionStyle & {
  '--flow-custom-background-image'?: string
}

export function AndroidFlowGlassEnvironment({
  pathname,
  transitionOpacity,
}: {
  pathname: string
  transitionOpacity?: MotionValue<number>
}) {
  const sessionId = pathname.match(/^\/session\/([^/]+)$/)?.[1] ?? null
  const taskId = pathname.match(/^\/task\/([^/]+)$/)?.[1] ?? null
  const { data: task } = useTaskSessionRecord(taskId)
  const { session } = useSession(sessionId || task?.linkedSessionId || null)
  const globalBackgroundImageKey = useSettingsStore((state) => state.backgroundImageKey)
  const context = resolveFlowGlassEnvironment(pathname)
  const preservesConversationBackground = context === 'chat' && (pathname === '/' || Boolean(sessionId))
  const conversationBackground = preservesConversationBackground ? session?.backgroundImage : undefined
  const storedKey =
    conversationBackground?.type === 'storage-key'
      ? conversationBackground.storageKey
      : conversationBackground?.type === 'url'
        ? undefined
        : preservesConversationBackground
          ? globalBackgroundImageKey
          : undefined
  const { data: storedBackground } = useBlob(storedKey)
  const customImageUrl =
    conversationBackground?.type === 'url'
      ? conversationBackground.url
      : storedKey && storedBackground
        ? blobToDataUrl(storedBackground)
        : undefined

  const motionStyle: FlowGlassMotionStyle | undefined =
    customImageUrl || transitionOpacity !== undefined
      ? {
          ...(customImageUrl
            ? {
                backgroundImage: `url(${JSON.stringify(customImageUrl)})`,
                '--flow-custom-background-image': `url(${JSON.stringify(customImageUrl)})`,
              }
            : {}),
          ...(transitionOpacity !== undefined ? { opacity: transitionOpacity } : {}),
        }
      : undefined

  return (
    <motion.div
      className={`yachiyo-flow-environment${transitionOpacity !== undefined ? ' yachiyo-flow-environment-target' : ''}`}
      data-context={context}
      data-custom-background={customImageUrl ? 'true' : 'false'}
      style={motionStyle}
      aria-hidden="true"
    >
      <div className="yachiyo-flow-environment-ambient" />
      <div className="yachiyo-flow-environment-image" />
      <div className="yachiyo-flow-environment-scrim" />
    </motion.div>
  )
}

export function FlowGlassFilterDefinitions() {
  return (
    <svg className="yachiyo-flow-filter-definitions" width="0" height="0" aria-hidden="true" focusable="false">
      <defs>
        <FlowDisplacementFilter
          id="yachiyo-flow-nav-refraction"
          href="/liquid-glass/optics/compact-capsule-displacement.png"
          scale={22}
        />
        <FlowDisplacementFilter
          id="yachiyo-flow-control-refraction"
          href="/liquid-glass/optics/compact-circle-displacement.png"
          scale={16}
        />
        <FlowDisplacementFilter
          id="yachiyo-flow-composer-refraction"
          href="/liquid-glass/optics/compact-rounded-rect-displacement.png"
          scale={18}
        />
        <FlowDisplacementFilter
          id="yachiyo-flow-popover-refraction"
          href="/liquid-glass/optics/compact-rounded-rect-displacement.png"
          scale={13}
        />
      </defs>
    </svg>
  )
}

function FlowDisplacementFilter({ id, href, scale }: { id: string; href: string; scale: number }) {
  return (
    <filter id={id} x="0%" y="0%" width="100%" height="100%" colorInterpolationFilters="sRGB">
      <feImage href={href} x="0" y="0" width="100%" height="100%" preserveAspectRatio="none" result="displacementMap" />
      <feDisplacementMap
        in="SourceGraphic"
        in2="displacementMap"
        scale={scale}
        xChannelSelector="R"
        yChannelSelector="G"
      />
    </filter>
  )
}
