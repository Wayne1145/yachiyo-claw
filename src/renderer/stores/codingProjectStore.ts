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

export function useCodingBuildRuns(projectId: string) {
  return useQuery({
    queryKey: buildsKey(projectId),
    queryFn: async () => {
      const project = await codingProjectStorage.get<CodingProjectRecord>('projects', projectId)
      return project ? reconcileCodingBuildRuns(project) : []
    },
    enabled: Boolean(projectId),
    // Poll only while at least one build run is actively queued or running.
    refetchInterval: (query) => {
      const runs = query.state.data
      if (!runs || runs.length === 0) {
        return false
      }
      return runs.some((run) => run.state === 'queued' || run.state === 'running') ? 2_000 : false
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
