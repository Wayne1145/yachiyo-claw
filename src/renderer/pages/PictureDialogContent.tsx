import { Loader } from '@mantine/core'
import type { MessagePicture } from '@shared/types'
import { IconDownload, IconX } from '@tabler/icons-react'
import { useCallback, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { TransformComponent, TransformWrapper } from 'react-zoom-pan-pinch'
import { Img } from '@/components/Image'
import { useAndroidPagerGestureLock } from '@/components/yachiyo/android-pager-gesture-lock'
import { useBlob, useFetchBlob } from '@/hooks/useBlob'
import platform from '@/platform'
import { add as addToast } from '@/stores/toastActions'
import { useUIStore } from '@/stores/uiStore'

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
  useAndroidPagerGestureLock(true)
  const setPictureShow = useUIStore((s) => s.setPictureShow)
  const { data: blobData } = useBlob(picture.url ? undefined : picture.storageKey)
  const fetchBlob = useFetchBlob()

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
  }

  return (
    <div
      data-yachiyo-tab-swipe="block"
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        backgroundColor: 'rgba(0, 0, 0, 0.86)',
        zIndex: 2000,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
      }}
      onClick={onClose}
      tabIndex={0}
    >
      <div
        style={{
          position: 'absolute',
          top: 'calc(16px + var(--mobile-safe-area-inset-top, 0px))',
          right: 'calc(16px + var(--mobile-safe-area-inset-right, 0px))',
          zIndex: 1001,
          display: 'flex',
          gap: '10px',
        }}
      >
        {extraButtons?.map((button, index) => (
          <button
            type="button"
            key={index}
            style={glassControlStyle}
            onClick={(e) => {
              e.preventDefault()
              e.stopPropagation()
              button.onClick()
              onClose()
            }}
          >
            {button.icon}
          </button>
        ))}
        <button
          type="button"
          style={glassControlStyle}
          aria-label={String(t('Save'))}
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            if (onSave) onSave()
            else void onSaveDefault()
          }}
        >
          <IconDownload size={20} aria-hidden="true" />
        </button>
        <button
          type="button"
          style={glassControlStyle}
          aria-label={String(t('Close'))}
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            onClose()
          }}
        >
          <IconX size={20} aria-hidden="true" />
        </button>
      </div>
      {!url ? (
        <Loader color="white" size="md" />
      ) : (
        <div
          className="animate-in fade-in duration-300 ease-in-out"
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
          }}
        >
          <TransformWrapper initialScale={1} centerOnInit={true} minScale={0.1} maxScale={8} limitToBounds={false}>
            <TransformComponent
              wrapperStyle={{
                width: '100%',
                height: '100%',
              }}
              wrapperProps={{
                onClick: () => {
                  onClose()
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
        </div>
      )}
    </div>
  )
}
