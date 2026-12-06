import { Button, type ButtonProps, type PopoverProps, Stack, Text } from '@mantine/core'
import { cloneElement, type FC, isValidElement, type PropsWithChildren, type ReactElement, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveModal } from './AdaptiveModal'

export type PopoverConfirmProps = PropsWithChildren<
  PopoverProps & {
    title: string
    onConfirm?: () => void
    confirmButtonText?: string
    confirmButtonColor?: ButtonProps['color']
  }
>

export const PopoverConfirm: FC<PopoverConfirmProps> = ({
  children,
  title,
  onConfirm,
  confirmButtonText,
  confirmButtonColor,
}) => {
  const { t } = useTranslation()
  const [opened, setOpened] = useState(false)

  const handleConfirm = () => {
    setOpened(false)
    if (onConfirm) onConfirm()
  }

  // cloneElement preserves existing element styling while wiring the confirmation trigger.
  let target = children
  if (isValidElement(children)) {
    const childElement = children as ReactElement<{ onClick?: (e: React.MouseEvent) => void }>
    target = cloneElement(childElement, {
      onClick: (e: React.MouseEvent) => {
        if (childElement.props.onClick) childElement.props.onClick(e)
        setOpened(true)
      },
    })
  } else {
    console.warn('PopoverConfirm requires a valid React element as children')
  }

  return (
    <>
      {target}
      <AdaptiveModal
        opened={opened}
        onClose={() => setOpened(false)}
        title={t('Confirm')}
        size="sm"
        centered
        className="settings-surface"
      >
        <Stack gap="md">
          <Text size="sm" style={{ overflowWrap: 'anywhere' }}>
            {title}
          </Text>
          <AdaptiveModal.Actions>
            <Button variant="default" onClick={() => setOpened(false)}>
              {t('Cancel')}
            </Button>
            <Button color={confirmButtonColor} onClick={handleConfirm}>
              {confirmButtonText || t('Confirm')}
            </Button>
          </AdaptiveModal.Actions>
        </Stack>
      </AdaptiveModal>
    </>
  )
}

export default PopoverConfirm
