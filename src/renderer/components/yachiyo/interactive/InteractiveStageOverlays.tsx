import { Button, Text } from '@mantine/core'
import {
  IconCheck,
  IconChevronDown,
  IconChevronUp,
  IconCopy,
  IconPin,
  IconPinFilled,
  IconPlayerStop,
  IconRefresh,
  IconVolume,
  IconX,
} from '@tabler/icons-react'
import { LayoutGroup, motion, type Transition } from 'framer-motion'
import type { RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { formatLive2DScalePercent, type Live2DFramingPresetId, type Live2DTransform } from '@/mobile/live2d-transform'

const FRAMING_PRESETS = [
  { id: 'full', label: '全身' },
  { id: 'half', label: '半身' },
  { id: 'closeup', label: '特写' },
] as const

export interface InteractiveStageOverlaysProps {
  live2dMoveMode: boolean
  live2dDraftTransform: Live2DTransform
  scalePillRef?: RefObject<HTMLSpanElement>
  activeFramingPreset?: Live2DFramingPresetId
  onApplyFramingPreset: (preset: Live2DFramingPresetId) => void
  onCancelMoveMode: () => void
  onResetMoveMode: () => void
  onSaveMoveMode: () => void
  bubbleText: string
  bubbleVisible: boolean
  bubblePinned: boolean
  bubbleCopied: boolean
  generating: boolean
  stageSpeaking: boolean
  ttsSpeaking: boolean
  realtimeConnected: boolean
  onToggleBubble: () => void
  onCopyBubble: () => void
  onReplayBubble: () => void
  onTogglePinBubble: () => void
  voiceTranscript: string
  notice?: string
  onDismissNotice: () => void
  springTransition: Transition
}

/**
 * Renders interactive stage HUD overlays with strict mutual-exclusion stacking:
 * - No persistent expression HUD over the Live2D canvas (manual expression preview lives inside Settings).
 * - Move mode hides bottom subtitle & transcript overlays to eliminate bottom pileups.
 * - Live voice transcript suppresses the subtitle card while active.
 * - Transient notice toast anchors below the top header capsule.
 */
export function InteractiveStageOverlays({
  live2dMoveMode,
  live2dDraftTransform,
  scalePillRef,
  activeFramingPreset,
  onApplyFramingPreset,
  onCancelMoveMode,
  onResetMoveMode,
  onSaveMoveMode,
  bubbleText,
  bubbleVisible,
  bubblePinned,
  bubbleCopied,
  generating,
  stageSpeaking,
  ttsSpeaking,
  realtimeConnected,
  onToggleBubble,
  onCopyBubble,
  onReplayBubble,
  onTogglePinBubble,
  voiceTranscript,
  notice,
  onDismissNotice,
  springTransition,
}: InteractiveStageOverlaysProps) {
  const { t } = useTranslation()

  return (
    <>
      {live2dMoveMode && (
        <div
          className="yachiyo-live2d-move-panel"
          data-glass="chrome"
          role="dialog"
          aria-modal="false"
          aria-label={String(t('Live2D 移动模式'))}
          data-yachiyo-tab-swipe="block"
        >
          <div className="yachiyo-live2d-move-header">
            <div className="yachiyo-live2d-move-copy">
              <Text fw={700}>{t('Live2D 移动模式')}</Text>
              <Text size="xs" c="dimmed">
                {t('单指拖动模型，双指缩放模型。')}
              </Text>
            </div>
            <span ref={scalePillRef} className="yachiyo-live2d-scale-pill" aria-label={String(t('当前缩放比例'))}>
              {formatLive2DScalePercent(live2dDraftTransform.scale)}
            </span>
          </div>
          <LayoutGroup id="yachiyo-live2d-framing-presets">
            <div className="yachiyo-live2d-preset-row" role="group" aria-label={String(t('取景预设'))}>
              {FRAMING_PRESETS.map((preset) => {
                const active = activeFramingPreset === preset.id
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className="yachiyo-live2d-preset-pill"
                    data-active={active ? 'true' : 'false'}
                    aria-pressed={active}
                    onClick={() => onApplyFramingPreset(preset.id)}
                  >
                    {active && (
                      <motion.span
                        layoutId="interactive-framing-pill"
                        className="yachiyo-live2d-preset-indicator"
                        transition={springTransition}
                        aria-hidden="true"
                      />
                    )}
                    <span className="yachiyo-live2d-preset-label">{t(preset.label)}</span>
                  </button>
                )
              })}
            </div>
          </LayoutGroup>
          <div className="yachiyo-live2d-move-actions">
            <Button variant="subtle" color="gray" onClick={onCancelMoveMode}>
              {t('取消')}
            </Button>
            <Button variant="light" color="gray" leftSection={<IconRefresh size={14} />} onClick={onResetMoveMode}>
              {t('居中重置')}
            </Button>
            <Button className="yachiyo-primary-button" onClick={onSaveMoveMode}>
              {t('保存')}
            </Button>
          </div>
        </div>
      )}

      {bubbleText && !live2dMoveMode && !voiceTranscript && (
        <aside
          className="yachiyo-interactive-response"
          data-glass="chrome"
          data-expanded={bubbleVisible}
          data-pinned={bubblePinned ? 'true' : 'false'}
        >
          <div className="yachiyo-interactive-response-header">
            <button
              type="button"
              className="yachiyo-interactive-response-toggle"
              aria-expanded={bubbleVisible}
              aria-controls="interactive-latest-response"
              onClick={onToggleBubble}
            >
              <span
                className="yachiyo-interactive-response-status"
                data-active={generating || stageSpeaking ? 'true' : 'false'}
                aria-hidden="true"
              />
              <span>{generating ? t('正在回复…') : t('最新回复')}</span>
              {bubbleVisible ? (
                <IconChevronDown size={15} aria-hidden="true" />
              ) : (
                <IconChevronUp size={15} aria-hidden="true" />
              )}
            </button>
            <div className="yachiyo-interactive-response-actions">
              <button
                type="button"
                className="yachiyo-interactive-response-action"
                aria-label={String(bubbleCopied ? t('已复制') : t('复制回复'))}
                title={String(bubbleCopied ? t('已复制') : t('复制回复'))}
                onClick={onCopyBubble}
              >
                {bubbleCopied ? <IconCheck size={15} aria-hidden="true" /> : <IconCopy size={15} aria-hidden="true" />}
              </button>
              {!realtimeConnected && !generating && (
                <button
                  type="button"
                  className="yachiyo-interactive-response-action"
                  data-active={ttsSpeaking ? 'true' : 'false'}
                  aria-label={String(ttsSpeaking ? t('停止朗读') : t('重播语音'))}
                  title={String(ttsSpeaking ? t('停止朗读') : t('重播语音'))}
                  onClick={onReplayBubble}
                >
                  {ttsSpeaking ? (
                    <IconPlayerStop size={15} aria-hidden="true" />
                  ) : (
                    <IconVolume size={15} aria-hidden="true" />
                  )}
                </button>
              )}
              <button
                type="button"
                className="yachiyo-interactive-response-action"
                data-active={bubblePinned ? 'true' : 'false'}
                aria-pressed={bubblePinned}
                aria-label={String(bubblePinned ? t('取消固定字幕') : t('固定字幕'))}
                title={String(bubblePinned ? t('取消固定字幕') : t('固定字幕'))}
                onClick={onTogglePinBubble}
              >
                {bubblePinned ? (
                  <IconPinFilled size={15} aria-hidden="true" />
                ) : (
                  <IconPin size={15} aria-hidden="true" />
                )}
              </button>
            </div>
          </div>
          {bubbleVisible && (
            <div id="interactive-latest-response" className="yachiyo-interactive-response-text">
              {bubbleText}
            </div>
          )}
        </aside>
      )}

      {voiceTranscript && !live2dMoveMode && (
        <div className="yachiyo-live-transcript" data-glass="chrome" aria-live="polite">
          {voiceTranscript}
        </div>
      )}

      {notice && (
        <button
          type="button"
          className="yachiyo-interactive-notice"
          data-glass="chrome"
          onClick={onDismissNotice}
        >
          <span>{notice}</span>
          <IconX size={14} aria-hidden="true" />
        </button>
      )}
    </>
  )
}
