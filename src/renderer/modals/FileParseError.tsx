import NiceModal, { useModal } from '@ebay/nice-modal-react'
import { Alert, Button, Stack, Text } from '@mantine/core'
import { ChatboxAIAPIError } from '@shared/models/errors'
import { IconAlertCircle } from '@tabler/icons-react'
import { Trans, useTranslation } from 'react-i18next'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import LinkTargetBlank from '@/components/common/Link'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import { navigateToSettings } from '@/modals/Settings'
import { trackingEvent } from '@/packages/event'
import platform from '@/platform'
import {
  isSessionAttachmentRagAuthError,
  isSessionAttachmentRagIndexingError,
  SESSION_ATTACHMENT_RAG_PARSED_CONTENT_TOO_LARGE_ERROR,
  SESSION_ATTACHMENT_RAG_REQUIRES_KNOWLEDGE_BASE_ERROR,
  SESSION_ATTACHMENT_RAG_REQUIRES_TOOL_USE_MODEL_ERROR,
} from '@/stores/sessionHelpers'
import * as settingActions from '@/stores/settingActions'

const CHATBOX_ORIGIN = 'https://chatboxai.app'
const buildChatboxUrl = (path: string) => `${CHATBOX_ORIGIN}${path}`

interface FileParseErrorProps {
  errorCode: string
  fileName?: string
}

const FileParseError = NiceModal.create(({ errorCode, fileName }: FileParseErrorProps) => {
  const modal = useModal()
  const { t } = useTranslation()

  const onClose = () => {
    modal.resolve()
    modal.hide()
  }

  // 根据错误码获取错误详情
  const errorDetail = ChatboxAIAPIError.codeNameMap[errorCode]

  // 错误提示内容
  const renderErrorTips = () => {
    if (isSessionAttachmentRagAuthError(errorCode)) {
      return (
        <Text>
          {t(
            'This large file needs Chatbox AI to finish indexing. Sign in to Chatbox AI, then retry this file. If you do not want to use Chatbox AI, remove the file and upload a smaller attachment instead.'
          )}
        </Text>
      )
    }
    if (isSessionAttachmentRagIndexingError(errorCode)) {
      return (
        <Text>
          {t(
            'Large file indexing failed. The file was parsed, but Chatbox could not save the local search index. Remove this file and try uploading it again. If the problem continues, use a smaller file or Knowledge Base.'
          )}
        </Text>
      )
    }
    if (errorCode === SESSION_ATTACHMENT_RAG_REQUIRES_KNOWLEDGE_BASE_ERROR) {
      return (
        <Text>
          {t('This attachment is too large for chat attachments. Please upload it through Knowledge Base instead.')}
        </Text>
      )
    }
    if (errorCode === SESSION_ATTACHMENT_RAG_PARSED_CONTENT_TOO_LARGE_ERROR) {
      return (
        <Text>
          {t(
            'This document contains too much text for chat attachments. Please upload it through Knowledge Base instead.'
          )}
        </Text>
      )
    }
    if (errorCode === SESSION_ATTACHMENT_RAG_REQUIRES_TOOL_USE_MODEL_ERROR) {
      return (
        <Text>
          {t(
            'Large file Q&A requires a model with tool use support. Switch to a compatible model or remove this file.'
          )}
        </Text>
      )
    }

    if (!errorDetail) {
      // 未知错误
      return <Text>{t('Failed to parse file. Please try again or use a different file format.')}</Text>
    }

    return (
      <Trans
        i18nKey={errorDetail.i18nKey}
        values={{
          model: t('current model'),
        }}
        components={{
          OpenSettingButton: <span />,
          OpenExtensionSettingButton: <span />,
          OpenMorePlanButton: (
            <a
              className="cursor-pointer underline font-semibold text-chatbox-tint-brand hover:opacity-80"
              onClick={() => {
                platform.openLink(
                  buildChatboxUrl(
                    `/redirect_app/view_more_plans/${settingActions.getLanguage()}?utm_source=app&utm_content=file_parse_error`
                  )
                )
                trackingEvent('click_view_more_plans_button_from_file_parse_error', {
                  event_category: 'user',
                })
              }}
            />
          ),
          OpenDocumentParserSettingButton: (
            <a
              className="cursor-pointer underline font-semibold text-chatbox-tint-brand hover:opacity-80"
              onClick={() => {
                onClose()
                navigateToSettings('/document-parser')
              }}
            />
          ),
          LinkToHomePage: <LinkTargetBlank href="https://chatboxai.app" />,
          LinkToAdvancedFileProcessing: (
            <LinkTargetBlank
              href={buildChatboxUrl(
                `/redirect_app/advanced_file_processing/${settingActions.getLanguage()}?utm_source=app&utm_content=file_parse_error`
              )}
            />
          ),
          LinkToAdvancedUrlProcessing: (
            <LinkTargetBlank
              href={buildChatboxUrl(
                `/redirect_app/advanced_url_processing/${settingActions.getLanguage()}?utm_source=app&utm_content=file_parse_error`
              )}
            />
          ),
        }}
      />
    )
  }

  return (
    <AdaptiveModal opened={modal.visible} onClose={onClose} size="md" centered title={t('File Processing Error')}>
      <Stack gap="md">
        {fileName && (
          <Text size="sm" c="chatbox-secondary" style={{ overflowWrap: 'anywhere' }}>
            {t('File')}: {fileName}
          </Text>
        )}

        <Alert icon={<ScalableIcon size={20} icon={IconAlertCircle} />} color="orange" variant="light">
          {renderErrorTips()}
        </Alert>

        <AdaptiveModal.Actions>
          <Button variant="light" onClick={onClose}>
            {t('Close')}
          </Button>
        </AdaptiveModal.Actions>
      </Stack>
    </AdaptiveModal>
  )
})

export default FileParseError
