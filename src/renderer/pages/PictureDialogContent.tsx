import { Loader } from '@mantine/core'
import type { MessagePicture } from '@shared/types'
import { IconDownload, IconX } from '@tabler/icons-react'
import { animate, motion, useMotionValue, useReducedMotion, useTransform } from 'framer-motion'
import { type PointerEvent, useCallback, useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { TransformComponent, TransformWrapper } from 'react-zoom-pan-pinch'
import { Img } from '@/components/Image'
import { useAndroidPagerGestureLock } from '@/components/yachiyo/android-pager-gesture-lock'
import { resolveMobileTransition, SPRING_SHEET } from '@/components/yachiyo/mobile-motion'
import { consumeSharedOrigin, type SharedTransitionOrigin } from '@/components/yachiyo/sharedTransitionOrigin'
import { useBlob, useFetchBlob } from '@/hooks/useBlob'
import { triggerHaptic } from '@/mobile/haptics'
import platform from '@/platform'
import { add as addToast } from '@/stores/toastActions'
import { useUIStore } from '@/stores/uiStore'

export const PICTURE_DIALOG_ORIGIN_KEY = 'picture-dialog'
const DISMISS_DRAG_DISTANCE = 96
const DISMISS_DRAG_VELOCITY = 650

function computeOriginInitialTransform(origin: SharedTransitionOrigin | null): { x: number; y: number; scale: number } {
  if (!origin || typeof window === 'undefined' || window.innerWidth <= 0 || window.innerHeight <= 0) {
    return { x: 0, y: 12, scale: 0.94 }
  }
  const viewportCenterX = window.innerWidth / 2
  const viewportCenterY = window.innerHeight / 2
  const originCenterX = origin.left + origin.width / 2
  const originCenterY = origin.top + origin.height / 2
  const targetSide = Math.max(120, Math.min(window.innerWidth * 0.9, window.innerHeight * 0.9))
  const rawScale = Math.max(origin.width, origin.height) / targetSide
  return {
    x: originCenterX - viewportCenterX,
    y: originCenterY - viewportCenterY,
    scale: Math.max(0.24, Math.min(0.96, rawScale)),
  }
}

export default function PictureDialogContent(props: {
  picture: MessagePicture
  onSave?: () => void
  extraButtons?: {
    onClick: () => void
    icon: React.ReactNode
  }[]
}) {
  const { picture, onSave, extraButtons } = props
  const { t } = useTranslation()
  const reduceMotion = Boolean(useReducedMotion())
  const springTransition = useMemo(() => resolveMobileTransition(SPRING_SHEET, reduceMotion), [reduceMotion])
  const originInitial = useMemo(() => {
    const origin = consumeSharedOrigin(PICTURE_DIALOG_ORIGIN_KEY)
    return computeOriginInitialTransform(origin)
  }, [])
  useAndroidPagerGestureLock(true)
  const setPictureShow = useUIStore((s) => s.setPictureShow)
  const { data: blobData } = useBlob(picture.url ? undefined : picture.storageKey)
  const fetchBlob = useFetchBlob()

  const zoomScaleRef = useRef(1)
  const suppressCloseClickRef = useRef(false)
  const dragStateRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    lastY: number
    lastTime: number
    velocityY: number
    active: boolean
  } | null>(null)
  const dragY = useMotionValue(0)
  const backdropOpacity = useTransform(dragY, [0, 260], [0.88, 0.14])
  const dragScale = useTransform(dragY, [0, 260], [1, 0.84])

  const url = picture.url
    ? picture.url
    : blobData
      ? blobData.startsWith('data:image/')
        ? blobData
        : `data:image/png;base64,${blobData}`
      : undefined

  const onClose = useCallback(() => setPictureShow(null), [setPictureShow])
  const onSaveDefault = async () => {
    if (!picture) {
      return
    }
    const basename = `export_${Math.random().toString(36).substring(7)}`
    try {
      if (picture.storageKey) {
        const base64 = await fetchBlob(picture.storageKey)
        if (!base64) {
          return
        }
        await platform.exporter.exportImageFile(basename, base64)
        addToast(t('Saved'))
        return
      }
      if (picture.url) {
        if (picture.url.startsWith('data:image')) {
          await platform.exporter.exportImageFile(basename, picture.url)
          addToast(t('Saved'))
          return
        }
        await platform.exporter.exportByUrl(`${basename}.png`, picture.url)
        addToast(t('Saved'))
      }
    } catch {
      addToast(t('Failed to save'))
    }
  }

  // 点击 Esc 关闭
  const onKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose()
      }
    },
    [onClose]
  )
  useEffect(() => {
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [onKeyDown])

  const handleStagePointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || event.button !== 0 || zoomScaleRef.current > 1.02) {
      dragStateRef.current = null
      return
    }
    dragStateRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastY: event.clientY,
      lastTime: event.timeStamp,
      velocityY: 0,
      active: false,
    }
  }, [])

  const handleStagePointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const state = dragStateRef.current
      if (!state || state.pointerId !== event.pointerId) return
      if (zoomScaleRef.current > 1.02) {
        dragStateRef.current = null
        return
      }
      const dx = event.clientX - state.startX
      const dy = event.clientY - state.startY
      if (!state.active) {
        if (dy > 10 && dy > Math.abs(dx) * 1.2) {
          state.active = true
          suppressCloseClickRef.current = true
        } else if (Math.abs(dx) > 12 || dy < -12) {
          dragStateRef.current = null
          return
        } else {
          return
        }
      }
      const dt = Math.max(1, event.timeStamp - state.lastTime)
      state.velocityY = ((event.clientY - state.lastY) / dt) * 1000
      state.lastY = event.clientY
      state.lastTime = event.timeStamp
      dragY.set(Math.max(0, dy))
    },
    [dragY]
  )

  const handleStagePointerEnd = useCallback(
    (event: PointerEvent<HTMLDivElement>, cancelled: boolean) => {
      const state = dragStateRef.current
      if (!state || state.pointerId !== event.pointerId) return
      dragStateRef.current = null
      if (!state.active) return

      const currentDy = dragY.get()
      if (!cancelled && (currentDy >= DISMISS_DRAG_DISTANCE || state.velocityY >= DISMISS_DRAG_VELOCITY)) {
        triggerHaptic('impact-light')
        onClose()
        return
      }
      void animate(dragY, 0, springTransition)
    },
    [dragY, onClose, springTransition]
  )

  const handleBackdropClick = useCallback(() => {
    if (suppressCloseClickRef.current) {
      suppressCloseClickRef.current = false
      return
    }
    onClose()
  }, [onClose])

  const glassControlStyle: React.CSSProperties = {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 44,
    height: 44,
    borderRadius: 999,
    border: '1px solid rgba(255, 255, 255, 0.24)',
    background: 'rgba(20, 24, 32, 0.56)',
    color: '#ffffff',
    backdropFilter: 'blur(12px) saturate(1.4)',
    WebkitBackdropFilter: 'blur(12px) saturate(1.4)',
    boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.28), 0 6px 20px rgba(0, 0, 0, 0.34)',
    cursor: 'pointer',
    padding: 0,
    WebkitTapHighlightColor: 'transparent',
  }

  return (
    <div
      data-yachiyo-tab-swipe="block"
      data-yachiyo-picture-dialog="true"
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 2000,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
      }}
      onClick={handleBackdropClick}
      tabIndex={0}
    >
      <motion.div
        aria-hidden="true"
        initial={reduceMotion ? false : { opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={springTransition}
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          pointerEvents: 'none',
        }}
      >
        <motion.div
          style={{
            width: '100%',
            height: '100%',
            backgroundColor: '#000000',
            opacity: backdropOpacity,
          }}
        />
      </motion.div>
      <div
        style={{
          position: 'absolute',
          top: 'calc(16px + var(--mobile-safe-area-inset-top, 0px))',
          right: 'calc(16px + var(--mobile-safe-area-inset-right, 0px))',
          zIndex: 1001,
          display: 'flex',
        }}
      >
        {extraButtons?.map((button, index) => (
          <button
            type="button"
            key={index}
            style={index > 0 ? { ...glassControlStyle, marginLeft: 10 } : glassControlStyle}
            onClick={(e) => {
              e.preventDefault()
              e.stopPropagation()
              triggerHaptic('selection')
              button.onClick()
              onClose()
            }}
          >
            {button.icon}
          </button>
        ))}
        <button
          type="button"
          style={extraButtons?.length ? { ...glassControlStyle, marginLeft: 10 } : glassControlStyle}
          aria-label={String(t('Save'))}
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            triggerHaptic('selection')
            if (onSave) onSave()
            else void onSaveDefault()
          }}
        >
          <IconDownload size={20} aria-hidden="true" />
        </button>
        <button
          type="button"
          style={{ ...glassControlStyle, marginLeft: 10 }}
          aria-label={String(t('Close'))}
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            triggerHaptic('selection')
            onClose()
          }}
        >
          <IconX size={20} aria-hidden="true" />
        </button>
      </div>
      {!url ? (
        <Loader color="white" size="md" style={{ position: 'relative', zIndex: 1 }} />
      ) : (
        <motion.div
          data-yachiyo-picture-stage="true"
          initial={reduceMotion ? false : { opacity: 0, x: originInitial.x, y: originInitial.y, scale: originInitial.scale }}
          animate={{ opacity: 1, x: 0, y: 0, scale: 1 }}
          transition={springTransition}
          onPointerDown={handleStagePointerDown}
          onPointerMove={handleStagePointerMove}
          onPointerUp={(e) => handleStagePointerEnd(e, false)}
          onPointerCancel={(e) => handleStagePointerEnd(e, true)}
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'center',
            overflow: 'hidden',
            zIndex: 1,
          }}
        >
          <motion.div
            style={{
              width: '100%',
              height: '100%',
              y: dragY,
              scale: dragScale,
            }}
          >
            <TransformWrapper
              initialScale={1}
              centerOnInit={true}
              minScale={0.1}
              maxScale={8}
              limitToBounds={false}
              onTransformed={(_ref, state) => {
                zoomScaleRef.current = state.scale
              }}
            >
              <TransformComponent
                wrapperStyle={{
                  width: '100%',
                  height: '100%',
                }}
                wrapperProps={{
                  onClick: () => {
                    handleBackdropClick()
                  },
                }}
                contentStyle={{
                  display: 'flex',
                  justifyContent: 'center',
                  alignItems: 'center',
                  backgroundColor: 'var(--chatbox-background-primary)', // 透明的流程图、线框图需要背景色
                }}
                contentProps={{
                  onClick: (e) => {
                    e.preventDefault()
                    e.stopPropagation()
                  },
                }}
              >
                {/* 这里不能使用异步的 ImageInStorage，否则会导致图片位置不对 */}
                <Img
                  src={url}
                  className="max-w-[90vw] max-h-[90vh] w-auto h-auto object-contain"
                  onClick={(e) => {
                    e.preventDefault()
                    e.stopPropagation()
                  }}
                />
              </TransformComponent>
            </TransformWrapper>
          </motion.div>
        </motion.div>
      )}
    </div>
  )
}
