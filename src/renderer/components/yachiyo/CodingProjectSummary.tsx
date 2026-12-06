import type { CodingBuildRun, CodingProjectRecord } from '@shared/types'
import { getBuildTargetProfile } from '@shared/types'
import { IconArrowRight, IconFolderCode } from '@tabler/icons-react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { messageProjectPreviews } from '@/mobile/message-project-previews'
import { useCodingBuildRuns } from '@/stores/codingProjectStore'
import { useTaskSessionRecord } from '@/stores/taskSessionStore'
import { ProjectPreviewCard } from './ProjectPreviewCard'

const EMPTY_BUILDS: readonly CodingBuildRun[] = []

export function CodingProjectSummary({
  project,
  onShowRuns,
}: {
  project: CodingProjectRecord
  onShowRuns: () => void
}) {
  const { t } = useTranslation()
  const { data: session } = useTaskSessionRecord(project.taskId)
  const { data: builds = EMPTY_BUILDS } = useCodingBuildRuns(project.id)

  const chatPreview = useMemo(() => {
    const messages = session?.messages || []
    for (let index = messages.length - 1; index >= 0; index--) {
      if (messages[index].generating) continue
      const preview = messageProjectPreviews(messages[index]).at(-1)
      if (preview) return preview
    }
    return undefined
  }, [session?.messages])

  const latest = useMemo(
    () => builds.reduce<CodingBuildRun | undefined>((best, cur) => (!best || cur.startedAt > best.startedAt ? cur : best), undefined),
    [builds]
  )

  const previewRun = useMemo(
    () =>
      builds
        .filter((run) => run.kind === 'preview' && run.preview && (run.state === 'queued' || run.state === 'running'))
        .sort((a, b) => b.startedAt - a.startedAt)[0]?.preview,
    [builds]
  )

  const preview = previewRun ? { url: previewRun.url, previewId: previewRun.id } : chatPreview

  return (
    <aside className="coding-project-summary" data-glass="card" aria-label={String(t('项目概览'))}>
      <div className="coding-project-summary-heading">
        <span className="coding-project-summary-title">
          <IconFolderCode size={18} aria-hidden="true" />
          <strong>{t('项目概览')}</strong>
        </span>
        <button type="button" className="coding-summary-link" onClick={onShowRuns}>
          <span>{t('运行记录')}</span>
          <IconArrowRight size={14} aria-hidden="true" />
        </button>
      </div>
      {preview ? (
        <ProjectPreviewCard name={project.name} preview={preview} />
      ) : (
        <p className="coding-summary-meta">
          {getBuildTargetProfile(project.targetId).label} · {latest ? t(latest.state) : t('尚无运行记录')}
        </p>
      )}
    </aside>
  )
}
