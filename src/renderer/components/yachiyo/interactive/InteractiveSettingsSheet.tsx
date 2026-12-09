import { ActionIcon, Button, Text, UnstyledButton } from '@mantine/core'
import { ModelProviderEnum, type ReasoningStrength, type SessionSettings } from '@shared/types'
import {
  IconArrowsMove,
  IconBrain,
  IconCamera,
  IconChevronDown,
  IconChevronRight,
  IconCpu,
  IconPlayerPlay,
  IconSettings,
  IconVolume,
  IconVolumeOff,
  IconX,
} from '@tabler/icons-react'
import { LayoutGroup, motion, type Transition, useReducedMotion } from 'framer-motion'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import ProviderImageIcon from '@/components/icons/ProviderImageIcon'
import ModelSelector from '@/components/ModelSelector'
import { ReasoningStrengthControl } from '@/components/ReasoningStrengthControl'
import { triggerHaptic } from '@/mobile/haptics'
import type { Live2DAction } from '@/mobile/live2d-models'
import { getRealtimeSettings, saveRealtimeSettings } from '@/mobile/realtime-settings'
import { AgentWorkspaceSelector } from '../AgentConfigurationPanel'
import { CharacterSelector } from '../CharacterSelector'
import { RealtimeVadControl } from '../RealtimeVoiceControls'
import type { AudioLevelSubscriber } from '../useInteractiveRealtime'

export interface InteractiveSettingsSheetProps {
  opened: boolean
  onClose: () => void
  realtimeConfigurationOpen: boolean
  onCloseRealtimeConfiguration: () => void
  onNavigateRealtimeSettings: () => void
  realtimeMode: boolean
  agentMode: boolean
  sessionId?: string
  taskId?: string
  conversationModel?: { provider: string; modelId: string }
  conversationModelName: string
  onSelectConversationModel: (provider: string, modelId: string) => void
  reasoningSettings?: SessionSettings
  onUpdateReasoningStrength: (value: ReasoningStrength) => void
  vadThreshold: number
  onChangeVadThreshold: (value: number) => void
  realtimeInputLevel?: number
  subscribeInputLevel?: AudioLevelSubscriber
  realtimeConnected: boolean
  muted: boolean
  onToggleMuted: () => void
  cameraEnabled: boolean
  onToggleCamera: () => void
  onStartMoveMode: () => void
  onOpenModelPicker: () => void
  modelExpressions: Live2DAction[]
  modelMotions: Live2DAction[]
  activeExpressionToken?: string
  onTriggerQuickAction: (action: Live2DAction) => void
  formatActionLabel: (action: Live2DAction) => string
  springTransition: Transition
}

export function InteractiveSettingsSheet({
  opened,
  onClose,
  realtimeConfigurationOpen,
  onCloseRealtimeConfiguration,
  onNavigateRealtimeSettings,
  realtimeMode,
  agentMode,
  sessionId,
  taskId,
  conversationModel,
  conversationModelName,
  onSelectConversationModel,
  reasoningSettings,
  onUpdateReasoningStrength,
  vadThreshold,
  onChangeVadThreshold,
  realtimeInputLevel,
  subscribeInputLevel,
  realtimeConnected,
  muted,
  onToggleMuted,
  cameraEnabled,
  onToggleCamera,
  onStartMoveMode,
  onOpenModelPicker,
  modelExpressions,
  modelMotions,
  activeExpressionToken,
  onTriggerQuickAction,
  formatActionLabel,
  springTransition,
}: InteractiveSettingsSheetProps) {
  const { t } = useTranslation()
  const reducedMotion = useReducedMotion()
  const hasQuickActions = modelExpressions.length > 0 || modelMotions.length > 0
  const [previewingLive2D, setPreviewingLive2D] = useState(false)
  const previewTimerRef = useRef<number>()

  useEffect(() => {
    if (!opened) {
      setPreviewingLive2D(false)
      if (previewTimerRef.current !== undefined) {
        window.clearTimeout(previewTimerRef.current)
        previewTimerRef.current = undefined
      }
    }
  }, [opened])

  useEffect(() => {
    if (typeof document === 'undefined') return
    if (opened && previewingLive2D) {
      document.documentElement.setAttribute('data-yachiyo-live2d-previewing', 'true')
    } else {
      document.documentElement.removeAttribute('data-yachiyo-live2d-previewing')
    }
    return () => {
      document.documentElement.removeAttribute('data-yachiyo-live2d-previewing')
    }
  }, [opened, previewingLive2D])

  useEffect(
    () => () => {
      if (previewTimerRef.current !== undefined) window.clearTimeout(previewTimerRef.current)
    },
    []
  )

  const handlePreviewAction = (action: Live2DAction) => {
    triggerHaptic('selection')
    setPreviewingLive2D(true)
    if (previewTimerRef.current !== undefined) window.clearTimeout(previewTimerRef.current)
    // Keep preview pane steady across rapid chip taps; relax back only after sustained inactivity.
    previewTimerRef.current = window.setTimeout(() => {
      previewTimerRef.current = undefined
      setPreviewingLive2D(false)
    }, action.kind === 'motion' ? 4200 : 3400)
    onTriggerQuickAction(action)
  }

  const realtimeSection = (
    <section
      key="realtime"
      className="yachiyo-interactive-settings-group"
      data-glass="card"
      aria-label={String(t('实时通话设置'))}
    >
      <h3>{t('实时通话设置')}</h3>
      <RealtimeVadControl
        value={vadThreshold}
        level={realtimeInputLevel}
        subscribeLevel={subscribeInputLevel}
        connected={realtimeConnected}
        onChange={(value) => {
          onChangeVadThreshold(value)
          saveRealtimeSettings({ ...getRealtimeSettings(), vadThreshold: value })
        }}
      />
      <button
        type="button"
        className="yachiyo-interactive-setting-row"
        onClick={() => {
          onClose()
          onNavigateRealtimeSettings()
        }}
      >
        <span>{t('配置实时通话 API')}</span>
        <IconChevronRight size={16} aria-hidden="true" />
      </button>
    </section>
  )

  const conversationSection = (
    <section
      key="conversation"
      className="yachiyo-interactive-settings-group"
      data-glass="card"
      aria-label={String(t('对话设置'))}
    >
      <h3>{t('对话设置')}</h3>
      {!realtimeMode && (
        <>
          <div className="yachiyo-interactive-setting-row">
            <span>{t('AI 模型')}</span>
            <ModelSelector
              onSelect={(provider, modelId) => onSelectConversationModel(String(provider), modelId)}
              selectedProviderId={conversationModel?.provider}
              selectedModelId={conversationModel?.modelId}
              modelFilter={(model, providerId) =>
                !agentMode ||
                providerId === ModelProviderEnum.Yachiyo ||
                providerId === ModelProviderEnum.Local ||
                Boolean(model.capabilities?.includes('tool_use'))
              }
              position="bottom-end"
              transitionProps={{ transition: 'fade-down', duration: 180 }}
            >
              <UnstyledButton
                className="yachiyo-interactive-llm-selector"
                aria-label={String(t('切换模型：{{model}}', { model: conversationModelName }))}
                title={conversationModelName}
              >
                {conversationModel?.provider === ModelProviderEnum.Local ? (
                  <IconCpu size={18} aria-hidden="true" />
                ) : conversationModel ? (
                  <ProviderImageIcon size={18} provider={conversationModel.provider} />
                ) : (
                  <IconBrain size={18} aria-hidden="true" />
                )}
                <span>{conversationModelName}</span>
                <IconChevronDown size={14} aria-hidden="true" />
              </UnstyledButton>
            </ModelSelector>
          </div>
          <div className="yachiyo-interactive-setting-row">
            <span>{t('推理强度')}</span>
            <ReasoningStrengthControl settings={reasoningSettings} onChange={onUpdateReasoningStrength} compact />
          </div>
        </>
      )}
      <div className="yachiyo-interactive-setting-row">
        <span>{t('切换人格')}</span>
        <CharacterSelector sessionId={sessionId} />
      </div>
    </section>
  )

  const workspaceSection =
    agentMode || realtimeMode ? (
      <div key="workspace" className="yachiyo-interactive-settings-workspace">
        <AgentWorkspaceSelector sessionId={taskId || sessionId} />
      </div>
    ) : null

  const mediaSection = (
    <section
      key="media"
      className="yachiyo-interactive-settings-group"
      data-glass="card"
      aria-label={String(t('声音与画面'))}
    >
      <h3>{t('声音与画面')}</h3>
      <button
        type="button"
        className="yachiyo-interactive-setting-row"
        aria-label={String(muted ? t('取消静音') : t('静音'))}
        aria-pressed={!muted}
        onClick={onToggleMuted}
      >
        {muted ? <IconVolumeOff size={20} /> : <IconVolume size={20} />}
        <span>{t('语音播放')}</span>
        <small>{muted ? t('已关闭') : t('已开启')}</small>
      </button>
      <button
        type="button"
        className="yachiyo-interactive-setting-row"
        aria-label={String(t('摄像头'))}
        aria-pressed={cameraEnabled}
        onClick={() => {
          onToggleCamera()
          onClose()
        }}
      >
        <IconCamera size={20} />
        <span>{t('摄像头')}</span>
        <small>{cameraEnabled ? t('已开启') : t('已关闭')}</small>
      </button>
      <button
        type="button"
        className="yachiyo-interactive-setting-row"
        onClick={() => {
          onClose()
          onStartMoveMode()
        }}
      >
        <IconArrowsMove size={20} />
        <span>{t('调整角色位置')}</span>
        <IconChevronRight size={16} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="yachiyo-interactive-setting-row"
        onClick={() => {
          onClose()
          onOpenModelPicker()
        }}
      >
        <IconSettings size={20} />
        <span>{t('形象与背景')}</span>
        <IconChevronRight size={16} aria-hidden="true" />
      </button>
    </section>
  )

  const expressionPreviewSection = hasQuickActions ? (
    <section
      key="expressions"
      className="yachiyo-interactive-settings-group yachiyo-interactive-expression-preview"
      data-glass="card"
      aria-label={String(t('形象表情预览'))}
    >
      <h3>{t('形象表情预览')}</h3>
      <p className="yachiyo-interactive-settings-hint">{t('对话时由 AI 自动控制，此处仅供手动预览调试。')}</p>
      <div className="yachiyo-interactive-expression-body">
        {modelExpressions.length > 0 && (
          <div className="yachiyo-live2d-action-group">
            {modelMotions.length > 0 && <span className="yachiyo-live2d-action-group-label">{t('表情')}</span>}
            <LayoutGroup id="yachiyo-interactive-expressions">
              <div className="yachiyo-live2d-action-chips">
                {modelExpressions.map((action) => {
                  const active = activeExpressionToken === action.token
                  return (
                    <button
                      key={`expr-${action.token}`}
                      type="button"
                      className="yachiyo-live2d-action-chip"
                      data-active={active ? 'true' : 'false'}
                      aria-pressed={active}
                      onClick={() => handlePreviewAction(action)}
                    >
                      {active && (
                        <motion.span
                          layoutId={reducedMotion ? undefined : 'interactive-expression-pill'}
                          className="yachiyo-live2d-action-chip-pill"
                          transition={springTransition}
                          aria-hidden="true"
                        />
                      )}
                      <span className="yachiyo-live2d-action-chip-label">{formatActionLabel(action)}</span>
                    </button>
                  )
                })}
              </div>
            </LayoutGroup>
          </div>
        )}
        {modelMotions.length > 0 && (
          <div className="yachiyo-live2d-action-group">
            <span className="yachiyo-live2d-action-group-label">{t('动作')}</span>
            <div className="yachiyo-live2d-action-chips">
              {modelMotions.map((action) => (
                <button
                  key={`motion-${action.token}`}
                  type="button"
                  className="yachiyo-live2d-action-chip"
                  data-kind="motion"
                  onClick={() => handlePreviewAction(action)}
                >
                  <IconPlayerPlay size={12} aria-hidden="true" />
                  <span className="yachiyo-live2d-action-chip-label">{formatActionLabel(action)}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </section>
  ) : null

  return (
    <>
      <AdaptiveModal
        opened={realtimeConfigurationOpen}
        onClose={onCloseRealtimeConfiguration}
        title={String(t('配置实时通话'))}
        centered
      >
        <Text size="sm">{t('请先配置 Realtime API 地址、模型和密钥，才能开始实时通话。')}</Text>
        <div className="yachiyo-realtime-config-actions">
          <Button variant="subtle" onClick={onCloseRealtimeConfiguration}>
            {t('稍后设置')}
          </Button>
          <Button
            className="yachiyo-primary-button"
            onClick={() => {
              onCloseRealtimeConfiguration()
              onNavigateRealtimeSettings()
            }}
          >
            {t('去配置')}
          </Button>
        </div>
      </AdaptiveModal>

      <AdaptiveModal
        opened={opened}
        onClose={onClose}
        withCloseButton={false}
        className={
          previewingLive2D
            ? 'yachiyo-interactive-settings-sheet yachiyo-interactive-settings-previewing'
            : 'yachiyo-interactive-settings-sheet'
        }
        overlayProps={previewingLive2D ? { backgroundOpacity: 0.08, blur: 0 } : undefined}
        title={
          <div className="yachiyo-interactive-sheet-heading">
            <Text fw={650}>{t('交互设置')}</Text>
            <ActionIcon
              size={44}
              radius="xl"
              variant="subtle"
              aria-label={String(t('关闭交互设置'))}
              onClick={onClose}
            >
              <IconX size={20} />
            </ActionIcon>
          </div>
        }
        centered
      >
        <div className="yachiyo-interactive-settings">
          {realtimeMode
            ? [realtimeSection, conversationSection, workspaceSection, mediaSection, expressionPreviewSection]
            : [conversationSection, workspaceSection, mediaSection, expressionPreviewSection, realtimeSection]}
        </div>
      </AdaptiveModal>
    </>
  )
}
