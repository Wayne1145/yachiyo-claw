import { Avatar, Badge, Button, Flex, Loader, Stack, Text } from '@mantine/core'
import type { MarketplaceSkill } from '@shared/types/skills'
import { IconDownload, IconSearch, IconWorld, IconX } from '@tabler/icons-react'
import { useInfiniteQuery } from '@tanstack/react-query'
import { type FC, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import { skillsController } from '@/packages/skills/controller'
import { toastError } from '@/packages/toast'
import { translateTexts } from '@/packages/translation'
import { settingsStore, useLanguage, useSettingsStore } from '@/stores/settingsStore'
import { SKILLS_POPULAR, type SkillRegistryEntry } from './registries'

const spotlightListeners = new Set<(opened: boolean) => void>()

export const skillsSpotlight = {
  open: () => {
    for (const listener of spotlightListeners) listener(true)
  },
  close: () => {
    for (const listener of spotlightListeners) listener(false)
  },
}

const SEARCH_PAGE_SIZE = 20
const SEARCH_MAX_LIMIT = 200
const SEARCH_SCROLL_THRESHOLD = 48
const SEARCH_DEBOUNCE_MS = 500
const SEARCH_MIN_QUERY_LENGTH = 2

function getSearchResultKey(skill: MarketplaceSkill): string {
  if (skill.id) {
    return skill.id
  }
  return `${skill.source}/${skill.skillId || skill.name}`
}

const SkillsSpotlight: FC<{
  installedSkillNames: string[]
  onInstallComplete: () => void
}> = (props) => {
  const { t } = useTranslation()
  const language = useLanguage()
  const translationEnabled = useSettingsStore((state) => state.skills?.translationEnabled ?? true)
  const [opened, setOpened] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState('')
  const [installing, setInstalling] = useState<string | null>(null)
  const searchDebounceRef = useRef<ReturnType<typeof setTimeout>>()
  const listRef = useRef<HTMLDivElement | null>(null)
  const translatedSearchRef = useRef<Map<string, { name: string; description: string }>>(new Map())

  useEffect(() => {
    const listener = (nextOpened: boolean) => {
      setOpened(nextOpened)
      if (!nextOpened) {
        setSearchQuery('')
        setDebouncedSearchQuery('')
      }
    }
    spotlightListeners.add(listener)
    return () => {
      spotlightListeners.delete(listener)
    }
  }, [])

  const [translatedPopular, setTranslatedPopular] = useState<Map<string, { title: string; description: string }>>(
    new Map()
  )
  const [translatedSearch, setTranslatedSearch] = useState<Map<string, { name: string; description: string }>>(
    new Map()
  )

  const trimmedSearchQuery = searchQuery.trim()

  useEffect(() => {
    if (searchDebounceRef.current) {
      clearTimeout(searchDebounceRef.current)
    }

    if (!trimmedSearchQuery || trimmedSearchQuery.length < SEARCH_MIN_QUERY_LENGTH) {
      setDebouncedSearchQuery('')
      return
    }

    searchDebounceRef.current = setTimeout(() => {
      setDebouncedSearchQuery(trimmedSearchQuery)
    }, SEARCH_DEBOUNCE_MS)
  }, [trimmedSearchQuery])

  const {
    data: searchData,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
    isLoading: isSearchLoading,
    isError: isSearchError,
    error: searchError,
    refetch: refetchSearch,
  } = useInfiniteQuery({
    queryKey: ['skills-market-search', debouncedSearchQuery],
    queryFn: async ({ pageParam = 0, signal }) => {
      const requestedLimit = Math.min((pageParam + 1) * SEARCH_PAGE_SIZE, SEARCH_MAX_LIMIT)
      const response = await fetch(
        `https://skills.sh/api/search?q=${encodeURIComponent(debouncedSearchQuery)}&limit=${requestedLimit}`,
        { signal }
      )
      if (!response.ok) {
        throw new Error(`SkillHub HTTP ${response.status}`)
      }
      const data = (await response.json()) as { skills?: MarketplaceSkill[] }
      const skills = data.skills ?? []
      const hasMore = skills.length >= requestedLimit && requestedLimit < SEARCH_MAX_LIMIT

      return {
        skills,
        nextCursor: hasMore ? pageParam + 1 : null,
      }
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    initialPageParam: 0,
    enabled: opened && debouncedSearchQuery.length > 0,
    staleTime: 5 * 60 * 1000,
    gcTime: 15 * 60 * 1000,
    maxPages: 5,
  })

  const searchResults = useMemo(() => {
    if (!debouncedSearchQuery) {
      return [] as MarketplaceSkill[]
    }

    const latestPage = searchData?.pages[searchData.pages.length - 1]
    if (!latestPage) {
      return [] as MarketplaceSkill[]
    }

    const deduped: MarketplaceSkill[] = []
    const seen = new Set<string>()
    for (const skill of latestPage.skills) {
      const key = getSearchResultKey(skill)
      if (!seen.has(key)) {
        seen.add(key)
        deduped.push(skill)
      }
    }
    return deduped
  }, [debouncedSearchQuery, searchData])

  useEffect(() => {
    if (!opened || !translationEnabled || language === 'en') {
      setTranslatedPopular(new Map())
      return
    }

    let cancelled = false
    const doTranslate = async () => {
      const texts = SKILLS_POPULAR.flatMap((s) => [s.title, s.description])
      const translated = await translateTexts(texts, language)
      if (cancelled) return

      const map = new Map<string, { title: string; description: string }>()
      SKILLS_POPULAR.forEach((entry, i) => {
        map.set(entry.name, {
          title: translated[i * 2],
          description: translated[i * 2 + 1],
        })
      })
      setTranslatedPopular(map)
    }

    void doTranslate()
    return () => {
      cancelled = true
    }
  }, [opened, translationEnabled, language])

  useEffect(() => {
    if (!opened || !translationEnabled || language === 'en' || searchResults.length === 0) {
      const cleared = new Map<string, { name: string; description: string }>()
      translatedSearchRef.current = cleared
      setTranslatedSearch(cleared)
      return
    }

    let cancelled = false
    const currentSearchResults = [...searchResults]
    const doTranslate = async () => {
      const CHUNK_SIZE = 8
      const pendingSkills = currentSearchResults.filter(
        (skill) => !translatedSearchRef.current.has(getSearchResultKey(skill))
      )

      for (let i = 0; i < pendingSkills.length; i += CHUNK_SIZE) {
        if (cancelled) return

        const chunk = pendingSkills.slice(i, i + CHUNK_SIZE)
        const texts = chunk.flatMap((skill) => [skill.name, skill.description || ''])
        const translated = await translateTexts(texts, language)

        if (cancelled) return

        setTranslatedSearch((prev) => {
          const map = new Map(prev)
          chunk.forEach((skill, index) => {
            map.set(getSearchResultKey(skill), {
              name: translated[index * 2],
              description: translated[index * 2 + 1],
            })
          })
          translatedSearchRef.current = map
          return map
        })
      }
    }

    void doTranslate()
    return () => {
      cancelled = true
    }
  }, [opened, translationEnabled, language, searchResults])

  const handleLoadMore = useCallback(() => {
    if (!debouncedSearchQuery || !hasNextPage || isFetchingNextPage) {
      return
    }

    void fetchNextPage()
  }, [debouncedSearchQuery, fetchNextPage, hasNextPage, isFetchingNextPage])

  useEffect(() => {
    return () => {
      if (searchDebounceRef.current) {
        clearTimeout(searchDebounceRef.current)
      }
    }
  }, [])

  const handleListScroll = useCallback(() => {
    const listElement = listRef.current
    if (!listElement || !debouncedSearchQuery || !hasNextPage || isFetchingNextPage) {
      return
    }
    const nearBottom =
      listElement.scrollTop + listElement.clientHeight >= listElement.scrollHeight - SEARCH_SCROLL_THRESHOLD
    if (nearBottom) {
      void fetchNextPage()
    }
  }, [debouncedSearchQuery, fetchNextPage, hasNextPage, isFetchingNextPage])

  const getPrimarySkillKey = useCallback((entry: SkillRegistryEntry | MarketplaceSkill): string => {
    if ('skillId' in entry && entry.skillId) {
      return entry.skillId
    }
    if ('homepage' in entry && entry.homepage) {
      const fromHomepage = entry.homepage.split('/').pop()
      if (fromHomepage) {
        return fromHomepage
      }
    }
    if ('id' in entry && entry.id) {
      const fromId = entry.id.split('/').pop()
      if (fromId) {
        return fromId
      }
    }
    return entry.name
  }, [])

  const isInstalled = useCallback(
    (entry: SkillRegistryEntry | MarketplaceSkill): boolean => {
      return props.installedSkillNames.includes(getPrimarySkillKey(entry))
    },
    [getPrimarySkillKey, props.installedSkillNames]
  )

  const handleInstall = useCallback(
    async (entry: SkillRegistryEntry | MarketplaceSkill) => {
      if (isInstalled(entry)) {
        return
      }

      const entryKey = getPrimarySkillKey(entry)
      setInstalling(entryKey)
      try {
        const payload: MarketplaceSkill =
          'id' in entry
            ? { ...entry, installs: entry.installs ?? 0 }
            : {
                id: `${entry.source}/${entry.name}`,
                skillId: getPrimarySkillKey(entry),
                name: entry.name,
                installs: entry.installs ?? 0,
                source: entry.source,
                description: entry.description,
              }

        const result = await skillsController.installMarketplaceSkill(payload)

        if (result.success) {
          settingsStore.setState((state) => {
            if (state.skills.enabledSkillNames.includes(result.skillName)) {
              return state
            }
            return {
              skills: {
                ...state.skills,
                enabledSkillNames: [...state.skills.enabledSkillNames, result.skillName],
              },
            }
          })
          toast.success(t('Installed "{{name}}"', { name: result.skillName }))
          props.onInstallComplete()
        } else {
          toastError(result.error || t('Installation failed'))
        }
      } catch {
        toastError(t('Installation failed'))
      } finally {
        setInstalling(null)
      }
    },
    [getPrimarySkillKey, isInstalled, props.onInstallComplete, t]
  )

  const filteredPopular = useMemo(() => {
    if (!trimmedSearchQuery) return SKILLS_POPULAR
    const q = trimmedSearchQuery.toLocaleLowerCase()
    return SKILLS_POPULAR.filter((entry) => {
      const translated = translatedPopular.get(entry.name)
      return `${entry.title} ${entry.name} ${entry.description} ${entry.source} ${translated?.title ?? ''} ${translated?.description ?? ''}`
        .toLocaleLowerCase()
        .includes(q)
    })
  }, [trimmedSearchQuery, translatedPopular])

  return (
    <AdaptiveModal
      opened={opened}
      onClose={() => setOpened(false)}
      title={t('Browse Skills')}
      size="lg"
      centered
      className="settings-surface"
    >
      <Stack gap="sm">
        <div className="settings-search settings-model-search">
          <IconSearch size={17} aria-hidden="true" />
          <input
            type="search"
            value={searchQuery}
            placeholder={String(t('Search skills...'))}
            aria-label={String(t('Search skills...'))}
            onChange={(event) => setSearchQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && searchQuery) {
                event.preventDefault()
                setSearchQuery('')
              }
            }}
          />
          {searchQuery && (
            <button type="button" aria-label={String(t('清除搜索'))} onClick={() => setSearchQuery('')}>
              <IconX size={16} aria-hidden="true" />
            </button>
          )}
        </div>

        <div
          ref={listRef}
          onScroll={handleListScroll}
          className="max-h-[55vh] max-h-[55dvh] overflow-y-auto"
          style={{ display: 'grid', gap: 12 }}
        >
          {filteredPopular.length > 0 && (
            <Stack gap="xs">
              <Text size="xs" fw={620} c="chatbox-tertiary">
                {t('Popular Skills')}
              </Text>
              {filteredPopular.map((entry) => {
                const entryKey = getPrimarySkillKey(entry)
                const entryInstalled = isInstalled(entry)
                const translated = translatedPopular.get(entry.name)
                const translatedTitle = translated?.title && translated.title !== entry.title ? translated.title : ''
                const translatedDescription =
                  translated?.description && translated.description !== entry.description ? translated.description : ''
                const label =
                  translationEnabled && translatedTitle ? `${entry.title} · ${translatedTitle}` : entry.title
                const description =
                  translationEnabled && translatedDescription ? translatedDescription : entry.description

                return (
                  <button
                    key={`popular-${entry.name}`}
                    type="button"
                    className="settings-subcard"
                    style={{ textAlign: 'left', cursor: entryInstalled ? 'default' : 'pointer', width: '100%' }}
                    disabled={entryInstalled || installing === entryKey}
                    onClick={() => void handleInstall(entry)}
                  >
                    <Flex justify="space-between" align="flex-start" gap="xs">
                      <Flex align="center" gap="xs" style={{ minWidth: 0, flex: 1 }}>
                        <Avatar name={entry.name} color="initials" size={24} src={entry.icon} />
                        <Text size="sm" fw={600} lineClamp={1} style={{ minWidth: 0, flex: 1 }}>
                          {label}
                        </Text>
                      </Flex>
                      {entryInstalled ? (
                        <Badge size="xs" variant="light" color="chatbox-success" style={{ flexShrink: 0 }}>
                          {t('Installed')}
                        </Badge>
                      ) : installing === entryKey ? (
                        <Badge size="xs" variant="light" color="chatbox-brand" style={{ flexShrink: 0 }}>
                          {t('Installing')}
                        </Badge>
                      ) : (
                        <Badge size="xs" variant="light" color="chatbox-brand" style={{ flexShrink: 0 }}>
                          {t('安装')}
                        </Badge>
                      )}
                    </Flex>
                    {description && (
                      <Text size="xs" c="chatbox-tertiary" lineClamp={2} mt={6}>
                        {description}
                      </Text>
                    )}
                    <Flex align="center" gap="xs" wrap="wrap" mt={8}>
                      <Badge size="xs" variant="light" color="gray" leftSection={<ScalableIcon icon={IconWorld} size={11} />}>
                        {entry.source}
                      </Badge>
                      {entry.installs ? (
                        <Badge
                          size="xs"
                          variant="light"
                          color="gray"
                          leftSection={<ScalableIcon icon={IconDownload} size={11} />}
                        >
                          {entry.installs.toLocaleString()}
                        </Badge>
                      ) : null}
                    </Flex>
                  </button>
                )
              })}
            </Stack>
          )}

          {trimmedSearchQuery && trimmedSearchQuery.length < SEARCH_MIN_QUERY_LENGTH && (
            <div className="settings-subcard">
              <Text size="sm" fw={580}>
                {t('Type at least 2 characters')}
              </Text>
              <Text size="xs" c="chatbox-tertiary" mt={2}>
                {t('Search starts after a short pause to reduce requests')}
              </Text>
            </div>
          )}

          {debouncedSearchQuery && (
            <Stack gap="xs">
              <Text size="xs" fw={620} c="chatbox-tertiary">
                {t('Search Results')}
              </Text>
              {isSearchLoading && searchResults.length === 0 ? (
                <Flex align="center" gap="xs" py="sm">
                  <Loader size="xs" />
                  <Text size="sm" c="chatbox-tertiary">
                    {t('Searching skills...')}
                  </Text>
                </Flex>
              ) : isSearchError ? (
                <div className="settings-callout" data-tone="error" role="alert">
                  <Stack gap="xs">
                    <Text size="sm" fw={580} c="chatbox-error">
                      {t('SkillHub 搜索失败')}
                    </Text>
                    <Text size="xs" c="chatbox-tertiary" style={{ overflowWrap: 'anywhere' }}>
                      {searchError instanceof Error
                        ? searchError.message
                        : t('Please check your network connection and try again.')}
                    </Text>
                    <Flex justify="flex-end">
                      <Button size="xs" variant="default" onClick={() => void refetchSearch()}>
                        {t('Retry')}
                      </Button>
                    </Flex>
                  </Stack>
                </div>
              ) : searchResults.length === 0 ? (
                <Text size="sm" c="chatbox-tertiary" py="xs">
                  {t('Nothing found...')}
                </Text>
              ) : (
                <>
                  {searchResults.map((skill) => {
                    const skillKey = getPrimarySkillKey(skill)
                    const skillInstalled = isInstalled(skill)
                    const translated = translatedSearch.get(getSearchResultKey(skill))
                    const translatedName = translated?.name && translated.name !== skill.name ? translated.name : ''
                    const originalDescription = skill.description || ''
                    const translatedDescription =
                      translated?.description && translated.description !== originalDescription
                        ? translated.description
                        : ''
                    const label =
                      translationEnabled && translatedName ? `${skill.name} · ${translatedName}` : skill.name
                    const description =
                      translationEnabled && translatedDescription ? translatedDescription : originalDescription

                    return (
                      <button
                        key={`search-${skill.id || skill.name}`}
                        type="button"
                        className="settings-subcard"
                        style={{ textAlign: 'left', cursor: skillInstalled ? 'default' : 'pointer', width: '100%' }}
                        disabled={skillInstalled || installing === skillKey}
                        onClick={() => void handleInstall(skill)}
                      >
                        <Flex justify="space-between" align="flex-start" gap="xs">
                          <Flex align="center" gap="xs" style={{ minWidth: 0, flex: 1 }}>
                            <Avatar name={skill.name} color="initials" size={24} />
                            <Text size="sm" fw={600} lineClamp={1} style={{ minWidth: 0, flex: 1 }}>
                              {label}
                            </Text>
                          </Flex>
                          {skillInstalled ? (
                            <Badge size="xs" variant="light" color="chatbox-success" style={{ flexShrink: 0 }}>
                              {t('Installed')}
                            </Badge>
                          ) : installing === skillKey ? (
                            <Badge size="xs" variant="light" color="chatbox-brand" style={{ flexShrink: 0 }}>
                              {t('Installing')}
                            </Badge>
                          ) : (
                            <Badge size="xs" variant="light" color="chatbox-brand" style={{ flexShrink: 0 }}>
                              {t('安装')}
                            </Badge>
                          )}
                        </Flex>
                        {description && (
                          <Text size="xs" c="chatbox-tertiary" lineClamp={2} mt={6}>
                            {description}
                          </Text>
                        )}
                        <Flex align="center" gap="xs" wrap="wrap" mt={8}>
                          {skill.source && (
                            <Badge
                              size="xs"
                              variant="light"
                              color="gray"
                              leftSection={<ScalableIcon icon={IconWorld} size={11} />}
                            >
                              {skill.source}
                            </Badge>
                          )}
                          {skill.installs ? (
                            <Badge
                              size="xs"
                              variant="light"
                              color="gray"
                              leftSection={<ScalableIcon icon={IconDownload} size={11} />}
                            >
                              {skill.installs.toLocaleString()}
                            </Badge>
                          ) : null}
                        </Flex>
                      </button>
                    )
                  })}
                  {(hasNextPage || isFetchingNextPage) && (
                    <Button
                      variant="light"
                      size="sm"
                      loading={isFetchingNextPage}
                      onClick={handleLoadMore}
                    >
                      {isFetchingNextPage ? t('Loading more skills...') : t('Load more skills')}
                    </Button>
                  )}
                </>
              )}
            </Stack>
          )}
        </div>
      </Stack>
    </AdaptiveModal>
  )
}

export default SkillsSpotlight
