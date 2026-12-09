import NiceModal, { useModal } from '@ebay/nice-modal-react'
import { Alert, Button, Stack, Text } from '@mantine/core'
import { IconAlertCircle } from '@tabler/icons-react'
import { useTranslation } from 'react-i18next'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import { navigateToSettings } from '@/modals/Settings'
import platform from '@/platform'
import {
  isSessionAttachmentRagAuthError,
  isSessionAttachmentRagIndexingError,
  SESSION_ATTACHMENT_RAG_PARSED_CONTENT_TOO_LARGE_ERROR,
  SESSION_ATTACHMENT_RAG_REQUIRES_KNOWLEDGE_BASE_ERROR,
  SESSION_ATTACHMENT_RAG_REQUIRES_TOOL_USE_MODEL_ERROR,
} from '@/stores/sessionHelpers'

interface FileParseErrorProps {
  errorCode: string
  fileName?: string
}

const DOCUMENT_PARSER_ERROR_CODES = new Set([
  'local_parser_failed',
  'chatbox_ai_parser_failed',
  'third_party_parser_failed',
  'third_party_parser_not_supported_in_chat',
  'mineru_api_token_required',
  'document_parser_not_configured',
])

const FileParseError = NiceModal.create(({ errorCode, fileName }: FileParseErrorProps) => {
  const modal = useModal()
  const { t } = useTranslation()
  const isMobile = platform.type === 'mobile'

  const onClose = () => {
    modal.resolve()
    modal.hide()
  }

  const openSettingsTarget = (target: '/knowledge-base' | '/document-parser' | '/default-models') => {
    onClose()
    navigateToSettings(target)
  }

  const renderErrorTips = () => {
    if (isSessionAttachmentRagAuthError(errorCode)) {
      return (
        <Text size="sm">
          {t(
            'This file is too large for direct chat attachment parsing. Remove this file and try a smaller attachment, upload it through Knowledge Base, or switch to a model that supports file or tool use.'
          )}
        </Text>
      )
    }
    if (isSessionAttachmentRagIndexingError(errorCode)) {
      return (
        <Text size="sm">
          {t(
            'Large file indexing failed. Yachiyo could not save the local search index for this file. Remove this file and try uploading it again, or use a smaller file or Knowledge Base.'
          )}
        </Text>
      )
    }
    if (errorCode === SESSION_ATTACHMENT_RAG_REQUIRES_KNOWLEDGE_BASE_ERROR) {
      return (
        <Text size="sm">
          {t('This attachment is too large for chat attachments. Please upload it through Knowledge Base instead.')}
        </Text>
      )
    }
    if (errorCode === SESSION_ATTACHMENT_RAG_PARSED_CONTENT_TOO_LARGE_ERROR) {
      return (
        <Text size="sm">
          {t(
            'This document contains too much text for chat attachments. Please upload it through Knowledge Base instead.'
          )}
        </Text>
      )
    }
    if (errorCode === SESSION_ATTACHMENT_RAG_REQUIRES_TOOL_USE_MODEL_ERROR) {
      return (
        <Text size="sm">
          {t(
            'Large file Q&A requires a model with tool use support. Switch to a compatible model or remove this file.'
          )}
        </Text>
      )
    }
    if (
      errorCode === 'mobile_not_support_local_file_parsing' ||
      errorCode === 'web_not_support_local_file_parsing'
    ) {
      return (
        <Text size="sm">
          {t(
            'Local parsing for this file format is not supported on this device yet. Please use plain text or Markdown files, upload the document to Knowledge Base, or switch to a model that supports native file input.'
          )}
        </Text>
      )
    }
    if (errorCode === 'mineru_api_token_required') {
      return (
        <Text size="sm">
          {isMobile
            ? t(
                'This parser requires additional configuration on desktop. On mobile, please use plain text or Markdown files, upload to Knowledge Base, or switch to a model that supports file input.'
              )
            : t(
                'MinerU API token is required. Please configure your MinerU API token in Document Parser settings or switch to local parsing.'
              )}
        </Text>
      )
    }
    if (DOCUMENT_PARSER_ERROR_CODES.has(errorCode)) {
      return (
        <Text size="sm">
          {isMobile
            ? t(
                'Failed to parse this document locally. Please try a smaller text or Markdown file, upload it to Knowledge Base, or switch to a model that supports native file input.'
              )
            : t(
                'Local document parsing failed. You can try a smaller plain text or Markdown file, upload it to Knowledge Base, or adjust Document Parser settings.'
              )}
        </Text>
      )
    }
    if (errorCode === 'parse_link_failed' || errorCode === 'parse_link_not_supported') {
      return (
        <Text size="sm">
          {t('Failed to read webpage content. Please check the link, try again later, or switch to another model or search provider.')}
        </Text>
      )
    }

    return (
      <Text size="sm">
        {t('Failed to parse file. Please try again with a smaller file, a plain text format, or Knowledge Base.')}
      </Text>
    )
  }

  const showKnowledgeBaseAction =
    errorCode === SESSION_ATTACHMENT_RAG_REQUIRES_KNOWLEDGE_BASE_ERROR ||
    errorCode === SESSION_ATTACHMENT_RAG_PARSED_CONTENT_TOO_LARGE_ERROR ||
    isSessionAttachmentRagAuthError(errorCode) ||
    isSessionAttachmentRagIndexingError(errorCode)

  const showModelAction = errorCode === SESSION_ATTACHMENT_RAG_REQUIRES_TOOL_USE_MODEL_ERROR
  const showDesktopParserAction = !isMobile && DOCUMENT_PARSER_ERROR_CODES.has(errorCode)

  return (
    <AdaptiveModal
      opened={modal.visible}
      onClose={onClose}
      size="md"
      centered
      title={t('File Processing Error')}
      className="settings-surface"
    >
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
          {showKnowledgeBaseAction && (
            <Button variant="default" onClick={() => openSettingsTarget('/knowledge-base')}>
              {t('Knowledge Base')}
            </Button>
          )}
          {showModelAction && (
            <Button variant="default" onClick={() => openSettingsTarget('/default-models')}>
              {t('Default Models')}
            </Button>
          )}
          {showDesktopParserAction && (
            <Button variant="default" onClick={() => openSettingsTarget('/document-parser')}>
              {t('Document Parser')}
            </Button>
          )}
          <Button variant="light" onClick={onClose}>
            {t('Close')}
          </Button>
        </AdaptiveModal.Actions>
      </Stack>
    </AdaptiveModal>
  )
})

export default FileParseError
