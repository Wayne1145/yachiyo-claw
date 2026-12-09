import { IconCameraRotate, IconX } from '@tabler/icons-react'
import { type MutableRefObject, type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { waitForCameraFrame } from '@/mobile/camera-frame'
import { type CameraCapture, registerCameraCaptureProvider, unregisterCameraCaptureProvider } from '@/mobile/camera-tool'
import type { AndroidTabPageActivity } from '../android-tab-page-activity'
import { safeReleasePointerCapture, safeSetPointerCapture } from './useInteractiveSpeech'

const PIP_EDGE_MARGIN_PX = 8

export interface InteractiveCameraPiPProps {
  active: boolean
  activityRef: MutableRefObject<AndroidTabPageActivity>
  sceneRef: RefObject<HTMLElement | null>
  sessionId?: string
  taskId?: string
  onCaptureProviderChange: (provider: () => Promise<CameraCapture>) => void
  onClose: () => void
  onError: (message: string) => void
}

/**
 * Manages the floating camera PiP MediaStream, frame capture registration, front/rear flip,
 * and scene-bounds-clamped drag gestures so the preview can never be lost off-screen.
 */
export function InteractiveCameraPiP({
  active,
  activityRef,
  sceneRef,
  sessionId,
  taskId,
  onCaptureProviderChange,
  onClose,
  onError,
}: InteractiveCameraPiPProps) {
  const { t } = useTranslation()
  const [facing, setFacing] = useState<'user' | 'environment'>('user')
  const [position, setPosition] = useState({ x: 0, y: 0 })

  const pipRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream>()
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    originX: number
    originY: number
    moved: boolean
  }>()
  const suppressClickRef = useRef(false)

  const clampOffsetToScene = useCallback(
    (nextX: number, nextY: number): { x: number; y: number } => {
      const scene = sceneRef.current
      const pip = pipRef.current
      if (!scene || !pip) return { x: nextX, y: nextY }
      const sceneW = scene.clientWidth
      const sceneH = scene.clientHeight
      const pipW = pip.offsetWidth
      const pipH = pip.offsetHeight
      if (!(sceneW > 0) || !(sceneH > 0) || !(pipW > 0) || !(pipH > 0)) {
        return { x: nextX, y: nextY }
      }
      const baseLeft = pip.offsetLeft
      const baseTop = pip.offsetTop
      const minX = PIP_EDGE_MARGIN_PX - baseLeft
      const maxX = Math.max(minX, sceneW - PIP_EDGE_MARGIN_PX - pipW - baseLeft)
      const minY = PIP_EDGE_MARGIN_PX - baseTop
      const maxY = Math.max(minY, sceneH - PIP_EDGE_MARGIN_PX - pipH - baseTop)
      return {
        x: Math.min(maxX, Math.max(minX, nextX)),
        y: Math.min(maxY, Math.max(minY, nextY)),
      }
    },
    [sceneRef]
  )

  useEffect(() => {
    if (!active) return
    const reclamp = () => {
      setPosition((prev) => {
        const clamped = clampOffsetToScene(prev.x, prev.y)
        return clamped.x === prev.x && clamped.y === prev.y ? prev : clamped
      })
    }
    const scene = sceneRef.current
    let observer: ResizeObserver | undefined
    if (scene && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(reclamp)
      observer.observe(scene)
    }
    window.addEventListener('resize', reclamp)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', reclamp)
    }
  }, [active, clampOffsetToScene, sceneRef])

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

  if (!active) return null

  return (
    <div
      ref={pipRef}
      className="yachiyo-camera-preview"
      data-yachiyo-tab-swipe="block"
      style={{ transform: `translate(${position.x}px, ${position.y}px)` }}
      onPointerDown={(event) => {
        if (activityRef.current !== 'active' || event.isPrimary === false || event.button !== 0) return
        suppressClickRef.current = false
        dragRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          originX: position.x,
          originY: position.y,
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
        setPosition(clampOffsetToScene(drag.originX + dx, drag.originY + dy))
      }}
      onPointerUp={(event) => {
        const drag = dragRef.current
        if (!drag || drag.pointerId !== event.pointerId) return
        suppressClickRef.current = drag.moved
        dragRef.current = undefined
        safeReleasePointerCapture(event.currentTarget, event.pointerId)
      }}
      onPointerCancel={(event) => {
        const drag = dragRef.current
        if (!drag || drag.pointerId !== event.pointerId) return
        suppressClickRef.current = drag.moved
        dragRef.current = undefined
      }}
      onLostPointerCapture={(event) => {
        const drag = dragRef.current
        if (!drag || drag.pointerId !== event.pointerId) return
        suppressClickRef.current = drag.moved
        dragRef.current = undefined
      }}
      onClick={() => {
        if (suppressClickRef.current) {
          suppressClickRef.current = false
          return
        }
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
