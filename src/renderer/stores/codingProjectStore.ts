import type { CodingArtifact, CodingBuildRun, CodingChangeSet, CodingProjectRecord } from '@shared/types'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo } from 'react'
import { codingProjectStorage } from '@/storage/CodingProjectStorage'
import { reconcileCodingBuildRuns } from '@/mobile/coding-builds'
import { queryClient } from '@/stores/queryClient'

export const CODING_PROJECTS_KEY = ['coding-projects'] as const
export const projectKey = (id: string) => ['coding-project', id] as const
export const changesKey = (id: string) => ['coding-changes', id] as const
export const buildsKey = (id: string) => ['coding-builds', id] as const
export const artifactsKey = (id: string) => ['coding-artifacts', id] as const

export function invalidateCodingProject(projectId?: string): void {
  void queryClient.invalidateQueries({ queryKey: CODING_PROJECTS_KEY })
  if (projectId) {
    void queryClient.invalidateQueries({ queryKey: projectKey(projectId) })
  }
}

export function invalidateCodingChangeSets(projectId: string): void {
  void queryClient.invalidateQueries({ queryKey: changesKey(projectId) })
  void queryClient.invalidateQueries({ queryKey: projectKey(projectId) })
  void queryClient.invalidateQueries({ queryKey: CODING_PROJECTS_KEY })
}

export function invalidateCodingBuildRuns(projectId: string): void {
  void queryClient.invalidateQueries({ queryKey: buildsKey(projectId) })
  void queryClient.invalidateQueries({ queryKey: projectKey(projectId) })
  void queryClient.invalidateQueries({ queryKey: CODING_PROJECTS_KEY })
}

export function invalidateCodingArtifacts(projectId: string): void {
  void queryClient.invalidateQueries({ queryKey: artifactsKey(projectId) })
}

export function invalidateAllCodingProjectData(projectId: string): void {
  invalidateCodingProject(projectId)
  void queryClient.invalidateQueries({ queryKey: changesKey(projectId) })
  void queryClient.invalidateQueries({ queryKey: buildsKey(projectId) })
  void queryClient.invalidateQueries({ queryKey: artifactsKey(projectId) })
}

export function useCodingProjects() {
  return useQuery({ queryKey: CODING_PROJECTS_KEY, queryFn: () => codingProjectStorage.list<CodingProjectRecord>('projects') })
}

export function useCodingProject(id: string) {
  return useQuery({ queryKey: projectKey(id), queryFn: () => codingProjectStorage.get<CodingProjectRecord>('projects', id), enabled: Boolean(id) })
}

export function useCodingChangeSets(projectId: string) {
  return useQuery({ queryKey: changesKey(projectId), queryFn: () => codingProjectStorage.list<CodingChangeSet>('changesets', projectId), enabled: Boolean(projectId) })
}

export function useCodingBuildRuns(projectId: string, options?: { active?: boolean }) {
  const pollPreview = Boolean(options?.active)
  return useQuery({
    queryKey: buildsKey(projectId),
    queryFn: async () => {
      const project = await codingProjectStorage.get<CodingProjectRecord>('projects', projectId)
      return project ? reconcileCodingBuildRuns(project) : []
    },
    enabled: Boolean(projectId),
    // Poll at 2s only while an active non-preview build/test/install is running;
    // throttle long-lived preview servers to 15s (and pause completely when Run tab is inactive).
    refetchInterval: (query) => {
      const runs = query.state.data
      if (!runs || runs.length === 0) {
        return false
      }
      const hasActiveBuild = runs.some(
        (run) => run.kind !== 'preview' && (run.state === 'queued' || run.state === 'running')
      )
      if (hasActiveBuild) return 2_000
      const hasActivePreview = runs.some(
        (run) => run.kind === 'preview' && (run.state === 'queued' || run.state === 'running')
      )
      if (hasActivePreview) return pollPreview ? 15_000 : false
      return false
    },
  })
}

export function useCodingArtifacts(projectId: string) {
  return useQuery({ queryKey: artifactsKey(projectId), queryFn: () => codingProjectStorage.list<CodingArtifact>('artifacts', projectId), enabled: Boolean(projectId) })
}

export function useCodingProjectActions() {
  const client = useQueryClient()
  return useMemo(
    () => ({
      putProject: async (record: CodingProjectRecord) => {
        await codingProjectStorage.put('projects', record)
        client.setQueryData(projectKey(record.id), record)
        await client.invalidateQueries({ queryKey: CODING_PROJECTS_KEY })
        return record
      },
      putChangeSet: async (record: CodingChangeSet) => {
        await codingProjectStorage.put('changesets', record)
        await client.invalidateQueries({ queryKey: changesKey(record.projectId) })
        return record
      },
      putBuildRun: async (record: CodingBuildRun) => {
        await codingProjectStorage.put('builds', record)
        await client.invalidateQueries({ queryKey: buildsKey(record.projectId) })
        return record
      },
      putArtifact: async (record: CodingArtifact) => {
        await codingProjectStorage.put('artifacts', record)
        await client.invalidateQueries({ queryKey: artifactsKey(record.projectId) })
        return record
      },
    }),
    [client]
  )
}
