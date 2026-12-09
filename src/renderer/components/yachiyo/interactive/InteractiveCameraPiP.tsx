import { IconCameraRotate, IconX } from '@tabler/icons-react'
import { type MutableRefObject, type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { waitForCameraFrame } from '@/mobile/camera-frame'
import { type CameraCapture, registerCameraCaptureProvider, unregisterCameraCaptureProvider } from '@/mobile/camera-tool'
import { triggerHaptic } from '@/mobile/haptics'
import type { AndroidTabPageActivity } from '../android-tab-page-activity'
import { safeReleasePointerCapture, safeSetPointerCapture } from './useInteractiveSpeech'

const PIP_EDGE_MARGIN_PX = 8

function readStageInsetPx(scene: HTMLElement, variableName: string): number {
  const host = scene.closest<HTMLElement>('.yachiyo-interactive-page') || scene.parentElement || scene
  const inlineRaw = host.style.getPropertyValue(variableName)
  const raw = inlineRaw || (typeof getComputedStyle === 'function' ? getComputedStyle(host).getPropertyValue(variableName) : '')
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

export interface InteractiveCameraPiPProps {
  active: boolean
  activityRef: MutableRefObject<AndroidTabPageActivity>
  sceneRef: RefObject<HTMLElement | null>
  topInset?: number
  bottomInset?: number
  sessionId?: string
  taskId?: string
  onCaptureProviderChange: (provider: () => Promise<CameraCapture>) => void
  onClose: () => void
  onError: (message: string) => void
}

/**
 * Manages the floating camera PiP MediaStream, frame capture registration, front/rear flip,
 * and 120Hz zero-React-rerender drag gestures clamped strictly inside the visible stage safe zone
 * (respecting --interactive-stage-top / --interactive-stage-bottom) with edge-snap on release.
 */
export function InteractiveCameraPiP({
  active,
  activityRef,
  sceneRef,
  topInset,
  bottomInset,
  sessionId,
  taskId,
  onCaptureProviderChange,
  onClose,
  onError,
}: InteractiveCameraPiPProps) {
  const { t } = useTranslation()
  const [facing, setFacing] = useState<'user' | 'environment'>('user')
  const [position, setPosition] = useState({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)

  const pipRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream>()
  const positionRef = useRef({ x: 0, y: 0 })
  const rafRef = useRef<number | undefined>(undefined)
  const pendingPositionRef = useRef<{ x: number; y: number } | undefined>(undefined)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    originX: number
    originY: number
    moved: boolean
  }>()
  const suppressClickRef = useRef(false)

  const getSafeBounds = useCallback(() => {
    const scene = sceneRef.current
    const pip = pipRef.current
    if (!scene || !pip) return undefined
    const sceneW = scene.clientWidth
    const sceneH = scene.clientHeight
    const pipW = pip.offsetWidth
    const pipH = pip.offsetHeight
    if (!(sceneW > 0) || !(sceneH > 0) || !(pipW > 0) || !(pipH > 0)) return undefined

    const baseLeft = pip.offsetLeft
    const baseTop = pip.offsetTop
    const stageTop = readStageInsetPx(scene, '--interactive-stage-top')
    const stageBottom = readStageInsetPx(scene, '--interactive-stage-bottom')

    const minX = PIP_EDGE_MARGIN_PX - baseLeft
    const maxX = Math.max(minX, sceneW - PIP_EDGE_MARGIN_PX - pipW - baseLeft)
    const safeTopEdge = Math.max(PIP_EDGE_MARGIN_PX, stageTop)
    const safeBottomEdge = Math.max(PIP_EDGE_MARGIN_PX, stageBottom)
    const minY = safeTopEdge - baseTop
    const maxY = Math.max(minY, sceneH - safeBottomEdge - pipH - baseTop)
    return { minX, maxX, minY, maxY }
  }, [sceneRef])

  const clampOffsetToScene = useCallback(
    (nextX: number, nextY: number): { x: number; y: number } => {
      const bounds = getSafeBounds()
      if (!bounds) return { x: nextX, y: nextY }
      return {
        x: Math.min(bounds.maxX, Math.max(bounds.minX, nextX)),
        y: Math.min(bounds.maxY, Math.max(bounds.minY, nextY)),
      }
    },
    [getSafeBounds]
  )

  const snapOffsetToNearestEdge = useCallback(
    (nextX: number, nextY: number): { x: number; y: number } => {
      const bounds = getSafeBounds()
      if (!bounds) return { x: nextX, y: nextY }
      const clampedY = Math.min(bounds.maxY, Math.max(bounds.minY, nextY))
      const midpointX = (bounds.minX + bounds.maxX) / 2
      const snappedX = nextX >= midpointX ? bounds.maxX : bounds.minX
      return { x: snappedX, y: clampedY }
    },
    [getSafeBounds]
  )

  const applyTransformDom = useCallback((coords: { x: number; y: number }) => {
    const pip = pipRef.current
    if (pip) {
      pip.style.transform = `translate3d(${Math.round(coords.x)}px, ${Math.round(coords.y)}px, 0)`
    }
  }, [])

  const flushPendingDragFrame = useCallback(() => {
    if (rafRef.current !== undefined) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafRef.current)
      rafRef.current = undefined
    }
    const pending = pendingPositionRef.current
    pendingPositionRef.current = undefined
    if (pending) {
      positionRef.current = pending
      applyTransformDom(pending)
    }
  }, [applyTransformDom])

  const scheduleDragFrame = useCallback(
    (coords: { x: number; y: number }) => {
      positionRef.current = coords
      pendingPositionRef.current = coords
      if (rafRef.current !== undefined) return
      if (typeof requestAnimationFrame === 'function') {
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = undefined
          const pending = pendingPositionRef.current
          pendingPositionRef.current = undefined
          if (pending) applyTransformDom(pending)
        })
      } else {
        flushPendingDragFrame()
      }
    },
    [applyTransformDom, flushPendingDragFrame]
  )

  useEffect(
    () => () => {
      if (rafRef.current !== undefined && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafRef.current)
      }
    },
    []
  )

  useEffect(() => {
    if (!active) return
    const reclamp = () => {
      const clamped = clampOffsetToScene(positionRef.current.x, positionRef.current.y)
      if (clamped.x !== positionRef.current.x || clamped.y !== positionRef.current.y) {
        positionRef.current = clamped
        applyTransformDom(clamped)
        setPosition(clamped)
      }
    }
    // Immediately reclamp whenever stage top/bottom safe insets change (e.g. composer growth or realtime controls).
    reclamp()
    const scene = sceneRef.current
    let observer: ResizeObserver | undefined
    if (scene && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(reclamp)
      observer.observe(scene)
    }
    let styleObserver: MutationObserver | undefined
    const pageHost = scene?.closest<HTMLElement>('.yachiyo-interactive-page')
    if (pageHost && typeof MutationObserver !== 'undefined') {
      styleObserver = new MutationObserver(reclamp)
      styleObserver.observe(pageHost, { attributes: true, attributeFilter: ['style'] })
    }
    window.addEventListener('resize', reclamp)
    return () => {
      observer?.disconnect()
      styleObserver?.disconnect()
      window.removeEventListener('resize', reclamp)
    }
  }, [active, applyTransformDom, bottomInset, clampOffsetToScene, sceneRef, topInset])

  useEffect(() => {
    const video = videoRef.current
    let disposed = false
    let ownedStream: MediaStream | undefined

    const releaseStream = (stream: MediaStream | undefined) => {
      stream?.getTracks().forEach((track) => track.stop())
      if (streamRef.current === stream) streamRef.current = undefined
      if (video && (!stream || video.srcObject === stream)) video.srcObject = null
    }

    if (!active) {
      releaseStream(streamRef.current)
      return
    }

    void navigator.mediaDevices
      .getUserMedia({ video: { facingMode: { ideal: facing }, width: { ideal: 1280 } }, audio: false })
      .then((stream) => {
        ownedStream = stream
        if (disposed) {
          releaseStream(stream)
          return
        }
        releaseStream(streamRef.current)
        streamRef.current = stream
        if (video) {
          video.srcObject = stream
          void video.play().catch(() => undefined)
        }
      })
      .catch(() => {
        if (disposed) return
        onClose()
        onError(String(t('无法打开摄像头，请授予相机权限')))
      })
    return () => {
      disposed = true
      releaseStream(ownedStream)
    }
  }, [active, facing, onClose, onError, t])

  const captureCurrentCamera = useCallback(async (): Promise<CameraCapture> => {
    const video = videoRef.current
    if (!video) throw new Error('camera_disabled')
    await waitForCameraFrame(video)
    const scale = Math.min(1, 1280 / video.videoWidth)
    const width = Math.max(1, Math.round(video.videoWidth * scale))
    const height = Math.max(1, Math.round(video.videoHeight * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('camera_canvas_unavailable')
    context.drawImage(video, 0, 0, width, height)
    const dataUrl = canvas.toDataURL('image/jpeg', 0.86)
    return {
      data: dataUrl.slice(dataUrl.indexOf(',') + 1),
      mediaType: 'image/jpeg',
      width,
      height,
    }
  }, [])

  useEffect(() => {
    onCaptureProviderChange(captureCurrentCamera)
  }, [captureCurrentCamera, onCaptureProviderChange])

  useEffect(() => {
    if (!active) return
    const ids = [sessionId, taskId].filter((id): id is string => Boolean(id))
    ids.forEach((id) => registerCameraCaptureProvider(id, captureCurrentCamera))
    return () => ids.forEach((id) => unregisterCameraCaptureProvider(id, captureCurrentCamera))
  }, [active, captureCurrentCamera, sessionId, taskId])

  const settleDrag = useCallback(
    (snapToEdge: boolean) => {
      flushPendingDragFrame()
      const settled = snapToEdge
        ? snapOffsetToNearestEdge(positionRef.current.x, positionRef.current.y)
        : clampOffsetToScene(positionRef.current.x, positionRef.current.y)
      positionRef.current = settled
      setDragging(false)
      applyTransformDom(settled)
      setPosition(settled)
      if (snapToEdge) triggerHaptic('selection')
    },
    [applyTransformDom, clampOffsetToScene, flushPendingDragFrame, snapOffsetToNearestEdge]
  )

  if (!active) return null

  return (
    <div
      ref={pipRef}
      className="yachiyo-camera-preview"
      data-yachiyo-bounce="block"
      data-yachiyo-tab-swipe="block"
      data-dragging={dragging ? 'true' : 'false'}
      style={{ transform: `translate3d(${Math.round(position.x)}px, ${Math.round(position.y)}px, 0)` }}
      onPointerDown={(event) => {
        if (activityRef.current !== 'active' || event.isPrimary === false || event.button !== 0) return
        suppressClickRef.current = false
        setDragging(true)
        dragRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          originX: positionRef.current.x,
          originY: positionRef.current.y,
          moved: false,
        }
        safeSetPointerCapture(event.currentTarget, event.pointerId)
      }}
      onPointerMove={(event) => {
        const drag = dragRef.current
        if (!drag || drag.pointerId !== event.pointerId) return
        const dx = event.clientX - drag.startX
        const dy = event.clientY - drag.startY
        if (!drag.moved && Math.hypot(dx, dy) >= 4) drag.moved = true
        scheduleDragFrame(clampOffsetToScene(drag.originX + dx, drag.originY + dy))
      }}
      onPointerUp={(event) => {
        const drag = dragRef.current
        if (!drag || drag.pointerId !== event.pointerId) return
        suppressClickRef.current = drag.moved
        dragRef.current = undefined
        safeReleasePointerCapture(event.currentTarget, event.pointerId)
        settleDrag(drag.moved)
      }}
      onPointerCancel={(event) => {
        const drag = dragRef.current
        if (!drag || drag.pointerId !== event.pointerId) return
        suppressClickRef.current = drag.moved
        dragRef.current = undefined
        settleDrag(false)
      }}
      onLostPointerCapture={(event) => {
        const drag = dragRef.current
        if (!drag || drag.pointerId !== event.pointerId) return
        suppressClickRef.current = drag.moved
        dragRef.current = undefined
        settleDrag(false)
      }}
      onClick={() => {
        if (suppressClickRef.current) {
          suppressClickRef.current = false
          return
        }
        triggerHaptic('selection')
        setFacing((current) => (current === 'user' ? 'environment' : 'user'))
      }}
    >
      <video ref={videoRef} muted playsInline draggable={false} />
      <button
        type="button"
        className="yachiyo-camera-preview-close"
        aria-label={String(t('关闭摄像头'))}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation()
          triggerHaptic('impact-light')
          onClose()
        }}
      >
        <IconX size={14} aria-hidden="true" />
      </button>
      <span className="yachiyo-camera-preview-hint" aria-hidden="true">
        <IconCameraRotate size={12} />
      </span>
    </div>
  )
}
