import NiceModal, { useModal } from '@ebay/nice-modal-react'
import { Button, Stack, Text, Textarea } from '@mantine/core'
import { type Message, type MessageContentParts, type MessageRole, MessageRoleEnum } from '@shared/types'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveSelect } from '@/components/AdaptiveSelect'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { AssistantAvatar, SystemAvatar, UserAvatar } from '@/components/common/Avatar'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { generateMoreInNewFork } from '@/stores/session/generation'
import { modifyMessage } from '@/stores/session/messages'

const MessageEdit = NiceModal.create((props: { sessionId: string; msg: Message; hideSaveAndResend?: boolean }) => {
  const modal = useModal()

  if (!props.msg) {
    return null
  }

  return (
    <MessageEditModal
      sessionId={props.sessionId}
      msg={props.msg}
      opened={modal.visible}
      hideSaveAndResend={props.hideSaveAndResend}
      onClose={() => {
        modal.resolve()
        modal.hide()
      }}
    />
  )
})

export default MessageEdit

function cloneInitialMessage(origMsg: Message): Message {
  return {
    ...origMsg,
    contentParts: origMsg.contentParts.length ? origMsg.contentParts.map((part) => ({ ...part })) : [{ type: 'text', text: '' }],
  }
}

const MessageEditModal = ({
  sessionId,
  msg: origMsg,
  opened,
  onClose,
  hideSaveAndResend,
}: {
  sessionId: string
  msg: Message
  opened: boolean
  onClose(): void
  hideSaveAndResend?: boolean
}) => {
  const { t } = useTranslation()
  const isSmallScreen = useIsSmallScreen()

  // Store initial content for dirty checking
  const [initialMsg, setInitialMsg] = useState<Message>(() => cloneInitialMessage(origMsg))
  const [msg, _setMsg] = useState<Message>(() => cloneInitialMessage(origMsg))
  // Inline discard confirmation state (keeps a single Vaul drawer on mobile)
  const [showConfirmDiscard, setShowConfirmDiscard] = useState(false)

  useEffect(() => {
    if (!opened) {
      setShowConfirmDiscard(false)
      return
    }
    const next = cloneInitialMessage(origMsg)
    setInitialMsg(next)
    _setMsg(next)
    setShowConfirmDiscard(false)
  }, [opened, origMsg])

  const setMsg = useCallback((m: Partial<Message>) => {
    setShowConfirmDiscard(false)
    _setMsg((_m) => ({ ..._m, ...m }))
  }, [])

  // Check if content has been modified
  const isDirty = useMemo(() => {
    // Compare role
    if (msg.role !== initialMsg.role) {
      return true
    }
    // Compare content parts
    if (msg.contentParts.length !== initialMsg.contentParts.length) {
      return true
    }
    for (let i = 0; i < msg.contentParts.length; i++) {
      const currentPart = msg.contentParts[i]
      const initialPart = initialMsg.contentParts[i]
      if (currentPart.type !== initialPart.type) {
        return true
      }
      if (currentPart.type === 'text' && initialPart.type === 'text') {
        if (currentPart.text !== initialPart.text) {
          return true
        }
      }
    }
    return false
  }, [msg, initialMsg])

  // Create stable IDs for text parts to maintain focus
  // biome-ignore lint/correctness/useExhaustiveDependencies: ignore contents change
  const textPartIds = useMemo(() => {
    const ids: string[] = []
    msg.contentParts.forEach((part, index) => {
      if (part.type === 'text') {
        ids[index] = `${msg.id}-text-${index}`
      }
    })
    return ids
  }, [msg.id])

  // Handle close with dirty check
  const handleClose = useCallback(() => {
    if (isDirty && !showConfirmDiscard) {
      setShowConfirmDiscard(true)
    } else {
      setShowConfirmDiscard(false)
      onClose()
    }
  }, [isDirty, showConfirmDiscard, onClose])

  // Force close without checking
  const forceClose = useCallback(() => {
    setShowConfirmDiscard(false)
    onClose()
  }, [onClose])

  const onSave = () => {
    if (!msg) {
      return
    }
    setShowConfirmDiscard(false)
    void modifyMessage(sessionId, msg, true)
    onClose()
  }
  const onSaveAndReply = async () => {
    if (!msg) {
      return
    }
    setShowConfirmDiscard(false)
    const snapshot = msg
    onClose()
    await modifyMessage(sessionId, snapshot, true)
    void generateMoreInNewFork(sessionId, snapshot.id)
  }

  const onContentPartInput = (index: number, text: string) => {
    if (!msg) {
      return
    }
    const newContentParts: MessageContentParts = [...msg.contentParts]
    if (newContentParts[index] && newContentParts[index].type === 'text') {
      newContentParts[index] = { type: 'text', text }
    }
    setMsg({
      contentParts: newContentParts,
    })
  }
  const handleTextPartKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>, index: number) => {
    const target = event.target as HTMLTextAreaElement
    const cursorPosition = target.selectionStart
    const textLength = target.value.length

    // Find the indices of all text parts
    const textPartIndices: number[] = []
    msg.contentParts.forEach((part, idx) => {
      if (part.type === 'text') {
        textPartIndices.push(idx)
      }
    })

    const currentTextPartIndex = textPartIndices.indexOf(index)

    // Helper function to focus on another text part
    const focusTextPart = (targetIndex: number, cursorPos: 'start' | 'end') => {
      const element = document.getElementById(`${msg.id}-input-${targetIndex}`) as HTMLTextAreaElement
      if (element) {
        event.preventDefault()
        element.focus()
        setTimeout(() => {
          const position = cursorPos === 'start' ? 0 : element.value.length
          element.setSelectionRange(position, position)
        }, 0)
      }
    }

    const isAtStart = cursorPosition === 0
    const isAtEnd = cursorPosition === textLength
    const hasPrevious = currentTextPartIndex > 0
    const hasNext = currentTextPartIndex < textPartIndices.length - 1

    // Navigation logic
    const shouldNavigate =
      (event.key === 'ArrowUp' && isAtStart && hasPrevious) ||
      (event.key === 'ArrowLeft' && isAtStart && hasPrevious) ||
      (event.key === 'Backspace' && isAtStart && hasPrevious && target.selectionStart === target.selectionEnd)

    if (shouldNavigate) {
      focusTextPart(textPartIndices[currentTextPartIndex - 1], 'end')
    } else if (
      (event.key === 'ArrowDown' && isAtEnd && hasNext) ||
      (event.key === 'ArrowRight' && isAtEnd && hasNext)
    ) {
      focusTextPart(textPartIndices[currentTextPartIndex + 1], 'start')
    }

    // Handle the original keyboard shortcuts
    onKeyDown(event)
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (!msg) {
      return
    }
    const ctrlOrCmd = event.ctrlKey || event.metaKey
    const shift = event.shiftKey

    // ctrl + shift + enter 保存并生成 (skip if hideSaveAndResend is true)
    if (event.key === 'Enter' && ctrlOrCmd && shift && !hideSaveAndResend) {
      event.preventDefault()
      void onSaveAndReply()
      return
    }
    // ctrl + enter 保存
    if (event.key === 'Enter' && ctrlOrCmd && !shift) {
      event.preventDefault()
      onSave()
      return
    }
  }

  const avatars = {
    [MessageRoleEnum.System]: <SystemAvatar size={26} />,
    [MessageRoleEnum.Assistant]: <AssistantAvatar size={26} />,
    [MessageRoleEnum.User]: <UserAvatar size={26} />,
    [MessageRoleEnum.Tool]: null,
  }

  const roleLabels: Record<MessageRole, string> = {
    [MessageRoleEnum.System]: t('System'),
    [MessageRoleEnum.Assistant]: t('Assistant'),
    [MessageRoleEnum.User]: t('User'),
    [MessageRoleEnum.Tool]: t('Tool'),
  }

  const roleOptions = [MessageRoleEnum.System, MessageRoleEnum.Assistant, MessageRoleEnum.User].map((r) => ({
    value: r,
    label: String(roleLabels[r]),
  }))

  if (!msg) {
    return null
  }

  return (
    <AdaptiveModal
      opened={opened}
      centered
      size="lg"
      title={t('Edit')}
      onClose={handleClose}
      keepMounted={false}
      lockScroll={false}
      trapFocus={false}
      className="settings-surface"
    >
      <Stack gap="md" className={isSmallScreen ? undefined : 'max-h-[70vh] max-h-[70dvh] overflow-y-auto'}>
        <AdaptiveSelect
          aria-label={String(t('Role'))}
          allowDeselect={false}
          data={roleOptions}
          value={msg.role}
          leftSection={msg.role ? avatars[msg.role] : undefined}
          onChange={(val) => {
            if (val) {
              setMsg({ role: val as MessageRole })
            }
          }}
        />
        {msg.contentParts.filter((part) => part.type === 'text').length === 0 ? (
          <Textarea
            id={`${msg.id}-input`}
            autoFocus={!isSmallScreen}
            autosize
            minRows={5}
            maxRows={15}
            placeholder={String(t('Type your question here...'))}
            value=""
            onChange={(e) => {
              if (e.target.value) {
                const nextIndex = msg.contentParts.length
                setMsg({
                  contentParts: [...msg.contentParts, { type: 'text', text: e.target.value }],
                })
                requestAnimationFrame(() => {
                  const nextEl = document.getElementById(`${msg.id}-input-${nextIndex}`) as HTMLTextAreaElement | null
                  if (nextEl) {
                    nextEl.focus()
                    const end = nextEl.value.length
                    nextEl.setSelectionRange(end, end)
                  }
                })
              }
            }}
            onKeyDown={onKeyDown}
            styles={{
              input: { touchAction: 'manipulation', fontSize: isSmallScreen ? 16 : undefined },
            }}
          />
        ) : (
          msg.contentParts.map((part, index, arr) => {
            if (part.type === 'text') {
              return (
                <Textarea
                  key={textPartIds[index] || `text-part-${index}`}
                  id={`${msg.id}-input-${index}`}
                  autoFocus={!isSmallScreen && index === 0}
                  autosize
                  minRows={arr.length > 1 ? 1 : 5}
                  maxRows={15}
                  placeholder={String(t('Type your question here...'))}
                  value={part.text}
                  onChange={(e) => onContentPartInput(index, e.target.value)}
                  onKeyDown={(e) => handleTextPartKeyDown(e, index)}
                  styles={{
                    input: { touchAction: 'manipulation', fontSize: isSmallScreen ? 16 : undefined },
                  }}
                />
              )
            }
            return null
          })
        )}

        {showConfirmDiscard && (
          <div className="settings-callout" data-tone="warning" role="alert">
            <Stack gap="xs">
              <Text size="sm" fw={620}>
                {t('Discard Changes?')}
              </Text>
              <Text size="xs" c="dimmed">
                {t('You have unsaved changes. Exiting will discard these changes.')}
              </Text>
            </Stack>
          </div>
        )}
      </Stack>

      {showConfirmDiscard ? (
        <AdaptiveModal.Actions>
          <Button variant="default" onClick={() => setShowConfirmDiscard(false)}>
            {t('Continue Editing')}
          </Button>
          <Button color="red" onClick={forceClose}>
            {t('Discard Changes')}
          </Button>
        </AdaptiveModal.Actions>
      ) : (
        <AdaptiveModal.Actions>
          <AdaptiveModal.CloseButton onClick={handleClose} />
          {!hideSaveAndResend && (
            <Button onClick={() => void onSaveAndReply()} variant="light">
              {t('Save & Resend')}
            </Button>
          )}
          <Button onClick={onSave}>{t('Save')}</Button>
        </AdaptiveModal.Actions>
      )}
    </AdaptiveModal>
  )
}
