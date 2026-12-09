import { ActionIcon, Button, FileButton, Text } from '@mantine/core'
import { IconUpload, IconX } from '@tabler/icons-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveSelect } from '@/components/AdaptiveSelect'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { triggerHaptic } from '@/mobile/haptics'
import type { Live2DUserError } from '@/mobile/live2d-errors'
import {
  clearInteractiveBackground,
  type Live2DModelDescriptor,
  saveInteractiveBackground,
} from '@/mobile/live2d-models'
import { type Live2DRenderQuality, setLive2DRenderQuality } from '@/mobile/live2d-performance'
import { Live2DErrorPanel } from '../Live2DErrorPanel'

export interface Live2DModelPickerSheetProps {
  opened: boolean
  onClose: () => void
  models: Live2DModelDescriptor[]
  selectedModelId: string
  renderQuality: Live2DRenderQuality
  onChangeRenderQuality: (quality: Live2DRenderQuality) => void
  renderInfo?: { width: number; height: number; scale: number }
  importError?: Live2DUserError
  background: string
  onChooseModel: (model: Live2DModelDescriptor) => void
  onDeleteModel: (model: Live2DModelDescriptor) => Promise<void>
  onImportModel: (file: File | null) => Promise<void>
  onAdoptBackground: (url: string) => void
  onNotice: (message: string) => void
}

export function Live2DModelPickerSheet({
  opened,
  onClose,
  models,
  selectedModelId,
  renderQuality,
  onChangeRenderQuality,
  renderInfo,
  importError,
  background,
  onChooseModel,
  onDeleteModel,
  onImportModel,
  onAdoptBackground,
  onNotice,
}: Live2DModelPickerSheetProps) {
  const { t } = useTranslation()
  const [deleteTarget, setDeleteTarget] = useState<Live2DModelDescriptor | null>(null)

  const handleClose = () => {
    setDeleteTarget(null)
    onClose()
  }

  return (
    <AdaptiveModal
      opened={opened}
      onClose={handleClose}
      withCloseButton={false}
      title={
        <div className="yachiyo-interactive-sheet-heading">
          <Text fw={650}>{t('形象与背景')}</Text>
          <ActionIcon
            size={44}
            radius="xl"
            variant="subtle"
            aria-label={String(t('关闭形象设置'))}
            onClick={handleClose}
          >
            <IconX size={20} />
          </ActionIcon>
        </div>
      }
      className="yachiyo-live2d-picker-modal"
      centered
    >
      <div className="yachiyo-live2d-picker">
        {deleteTarget && (
          <section className="yachiyo-live2d-delete-confirm" role="alertdialog" aria-label={String(t('确认删除'))}>
            <Text size="sm" fw={600}>
              {t('确认删除')}
            </Text>
            <Text size="sm">
              {t('确定要删除自定义形象“{{name}}”吗？删除后无法恢复。', { name: deleteTarget.name })}
            </Text>
            <div className="yachiyo-live2d-delete-confirm-actions">
              <Button variant="subtle" color="gray" onClick={() => setDeleteTarget(null)}>
                {t('取消')}
              </Button>
              <Button
                color="red"
                onClick={() => {
                  const target = deleteTarget
                  setDeleteTarget(null)
                  triggerHaptic('confirm')
                  void onDeleteModel(target).catch(() => undefined)
                }}
              >
                {t('删除')}
              </Button>
            </div>
          </section>
        )}
        <Text size="sm" c="dimmed" className="yachiyo-live2d-picker-description">
          {t('选择内置模型，或导入包含 .model3.json 的 ZIP 模型包。')}
        </Text>
        {importError && <Live2DErrorPanel error={importError} />}
        <AdaptiveSelect
          className="yachiyo-live2d-quality-control"
          label={t('显示质量')}
          value={renderQuality}
          allowDeselect={false}
          data={[
            { value: 'performance', label: t('省电（1x）') },
            { value: 'balanced', label: t('均衡（最高 1.75x）') },
            { value: 'high', label: t('高清（最高 2.5x）') },
            { value: 'native', label: t('原生分辨率（跟随屏幕像素）') },
            { value: 'supersample', label: t('超采样（最高 4x，较高显存）') },
          ]}
          onChange={(value) => {
            if (!value) return
            const quality = value as Live2DRenderQuality
            onChangeRenderQuality(quality)
            setLive2DRenderQuality(quality)
          }}
        />
        <Text size="xs" c="dimmed">
          {t(
            '原生模式不再限制安卓清晰度；超采样会增加显存和耗电。最终细节取决于模型原始纹理，硬件不足时自动降低渲染质量。'
          )}
        </Text>
        {renderInfo && (
          <Text size="xs" c="dimmed">
            {t('实际渲染：{{width}} × {{height}} · {{scale}}x', {
              ...renderInfo,
              scale: renderInfo.scale.toFixed(2),
            })}
          </Text>
        )}
        <div className="yachiyo-live2d-model-list" data-glass="card">
          {models.map((model) => (
            <div
              key={model.id}
              className="yachiyo-live2d-model-row"
              data-selected={model.id === selectedModelId ? 'true' : 'false'}
            >
              <button
                type="button"
                className="yachiyo-live2d-model-select"
                onClick={() => {
                  triggerHaptic('selection')
                  onChooseModel(model)
                }}
              >
                {model.avatar ? (
                  <img src={model.avatar} alt="" />
                ) : (
                  <span className="yachiyo-live2d-model-placeholder" />
                )}
                <span className="yachiyo-live2d-model-copy">
                  <strong>{model.name}</strong>
                  <small>{t('{{actionCount}} 个表情/动作', { actionCount: model.actions.length })}</small>
                </span>
              </button>
              {!model.builtIn && (
                <ActionIcon
                  variant="subtle"
                  color="red"
                  size={44}
                  aria-label={String(t('删除 {{name}}', { name: model.name }))}
                  onClick={() => setDeleteTarget(model)}
                >
                  <IconX size={18} />
                </ActionIcon>
              )}
            </div>
          ))}
        </div>
        <FileButton accept="application/zip,.zip" onChange={(file) => void onImportModel(file)}>
          {(props) => (
            <Button {...props} className="yachiyo-live2d-import-button" leftSection={<IconUpload size={18} />}>
              {t('导入 Live2D ZIP')}
            </Button>
          )}
        </FileButton>
        <FileButton
          accept="image/png,image/jpeg,image/webp"
          onChange={(file) => {
            if (!file) return
            void saveInteractiveBackground(file)
              .then(({ url, persisted }) => {
                onAdoptBackground(url)
                if (!persisted) {
                  onNotice(String(t('背景图片过大，无法持久保存，仅本次生效')))
                }
              })
              .catch(() => {
                onNotice(String(t('背景图片过大，无法持久保存，仅本次生效')))
              })
          }}
        >
          {(props) => (
            <Button {...props} className="yachiyo-live2d-background-button" variant="light">
              {t('更换交互背景')}
            </Button>
          )}
        </FileButton>
        {background && (
          <Button
            variant="subtle"
            color="gray"
            onClick={() => {
              onAdoptBackground('')
              void clearInteractiveBackground()
            }}
          >
            {t('恢复默认背景')}
          </Button>
        )}
      </div>
    </AdaptiveModal>
  )
}
