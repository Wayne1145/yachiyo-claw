import { Button, Flex, Group, Menu, Text } from '@mantine/core'
import type { KnowledgeBase } from '@shared/types'
import { IconCheck, IconFile, IconSettings2 } from '@tabler/icons-react'
import { Link } from '@tanstack/react-router'
import { PlusIcon } from 'lucide-react'
import type { FC } from 'react'
import { useTranslation } from 'react-i18next'
import { useKnowledgeBases } from '@/hooks/knowledge-base'

type Props = {
  currentKnowledgeBaseId?: number
  children?: React.ReactNode
  onSelect?: (kb: KnowledgeBase | null) => void
  opened?: boolean
  setOpened?: (opened: boolean) => void
}

const KnowledgeBaseMenu: FC<Props> = (props) => {
  const { data: knowledgeBases } = useKnowledgeBases()
  const { t } = useTranslation()

  return (
    <Menu
      trigger="click-hover"
      opened={props.opened}
      onChange={props.setOpened}
      openDelay={100}
      closeDelay={100}
      position="top"
      shadow="md"
      keepMounted
      // 使用动画延迟消失，保证点击后能看到选中状态
      transitionProps={{
        transition: 'pop',
        duration: 200,
      }}
    >
      <Menu.Target>{props.children}</Menu.Target>
      <Menu.Dropdown className="yachiyo-composer-popover yachiyo-composer-knowledge-menu min-w-44 max-w-[min(280px,82vw)]">
        <Flex justify="space-between" align="center">
          <Menu.Label fw={600}>{t('Knowledge Base')}</Menu.Label>
          <Menu.Label>
            <Link to="/settings/knowledge-base" aria-label={String(t('Settings'))}>
              <IconSettings2 size={16} color="var(--chatbox-tint-tertiary)" />
            </Link>
          </Menu.Label>
        </Flex>
        {knowledgeBases?.map((kb) => (
          <Menu.Item key={kb.id} onClick={() => props.onSelect?.(kb)}>
            <Flex justify="space-between" align="center" gap="xs" className="min-w-0">
              <Flex gap="xs" align="center" className="min-w-0 flex-1">
                <IconFile size={14} className="shrink-0" />
                <Text truncate c={kb.id === props.currentKnowledgeBaseId ? 'chatbox-brand' : ''}>
                  {kb.name}
                </Text>
              </Flex>
              {kb.id === props.currentKnowledgeBaseId && (
                <IconCheck size={14} color="var(--chatbox-tint-brand)" className="shrink-0" />
              )}
            </Flex>
          </Menu.Item>
        ))}
        {knowledgeBases?.length === 0 && (
          <Group justify="center" className="w-full">
            <Link to="/settings/knowledge-base" className="w-full">
              <Button size="xs" variant="light" w="100%">
                <PlusIcon size={14} className="mr-1" />
                {t('Create')}
              </Button>
            </Link>
          </Group>
        )}
      </Menu.Dropdown>
    </Menu>
  )
}

export default KnowledgeBaseMenu
