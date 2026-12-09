import { v4 as uuidv4 } from 'uuid'
import {
  getBuildTargetProfile,
  type BuildTargetId,
  type CodingArtifact,
  type CodingBuildRun,
  type CodingChangeSet,
  type CodingProjectRecord,
  type ToolchainCapabilitySnapshot,
} from '@shared/types'
import platform from '@/platform'
import { yachiyoSandboxNative } from '@/platform/native/yachiyo_sandbox'
import { yachiyoWorkspaceNative } from '@/platform/native/yachiyo_workspace'
import { createTaskSession, deleteTaskSession } from '@/stores/taskSessionStore'
import { codingProjectStorage } from '@/storage/CodingProjectStorage'
import { queryClient } from '@/stores/queryClient'
import { codingTemplateFiles, defaultTemplateIdForTarget } from './coding-templates'
import { startCodingBuildRun, stopCodingBuildRun } from './coding-builds'
import { runWorkspaceBrokeredAction } from './workspace-action-broker'

function notifyCodingProjectDataChanged(projectId?: string): void {
  void queryClient.invalidateQueries({ queryKey: ['coding-projects'] })
  if (projectId) {
    void queryClient.invalidateQueries({ queryKey: ['coding-project', projectId] })
    void queryClient.invalidateQueries({ queryKey: ['coding-changes', projectId] })
    void queryClient.invalidateQueries({ queryKey: ['coding-builds', projectId] })
    void queryClient.invalidateQueries({ queryKey: ['coding-artifacts', projectId] })
  }
}

export async function inspectCodingToolchain(): Promise<ToolchainCapabilitySnapshot> {
  const status = await platform.sandboxStatus?.()
  const baseReady = Boolean(status?.toolchainReady)
  return {
    abi: status?.abi || 'unknown',
    freeBytes: Number(status?.freeBytes ?? 0),
    sandboxReady: baseReady,
    androidToolchainReady: Boolean(status?.androidToolchainReady),
    androidToolchainSupported: Boolean(status?.androidToolchainSupported),
    node: baseReady,
    python: baseReady,
    buildBase: baseReady,
    jdk: Boolean(status?.androidToolchainReady),
    gradle: Boolean(status?.androidToolchainReady),
    androidSdk: Boolean(status?.androidToolchainReady),
    aapt2: Boolean(status?.androidToolchainReady),
    capturedAt: Date.now(),
  }
}

export interface CodingErrorMessagePayload {
  key: string
  params?: Record<string, string>
}

export function codingErrorMessagePayload(reason: unknown): CodingErrorMessagePayload | null {
  const code = reason instanceof Error ? reason.message : String(reason || '')
  if (code === 'coding_sandbox_not_ready') return { key: 'Linux 开发环境尚未就绪，请先前往开发环境设置完成安装。' }
  if (code === 'coding_android_toolchain_not_ready') return { key: 'Android SDK 工具链尚未就绪，请先前往开发环境安装。' }
  if (code === 'coding_storage_insufficient') return { key: '设备可用空间不足，无法创建此目标项目。' }
  if (code === 'coding_build_already_running') return { key: '当前已有正在运行的任务，请等待完成或先停止后再试。' }
  if (code === 'coding_background_rejected' || code === 'sandbox_background_approval_denied') {
    return { key: '已取消命令执行。' }
  }
  if (code === 'coding_background_unavailable') return { key: '当前平台不支持后台命令执行。' }
  if (code === 'coding_project_name_required') return { key: '请输入项目名称。' }
  if (code === 'coding_sandbox_unavailable') return { key: '无法初始化沙箱工作区，请检查开发环境状态。' }
  if (code === 'sandbox_binary_file') return { key: '二进制文件无法作为文本编辑。' }
  if (code === 'sandbox_file_already_exists') return { key: '文件已存在，请使用其他路径或直接打开编辑。' }
  if (code === 'workspace_grant_mismatch') return { key: '该项目的外部目录授权已失效，请重新导入目录后再写回。' }
  if (code === 'preview_process_exited') return { key: '预览服务启动后异常退出，请查看下方日志。' }
  if (code === 'preview_timeout') return { key: '本地预览服务启动超时，请查看下方日志后重试。' }
  if (code === 'preview_cancelled') return { key: '已取消预览启动。' }
  if (code.startsWith('coding_revert_conflict:')) {
    const filePath = code.slice('coding_revert_conflict:'.length).trim()
    if (filePath) {
      return {
        key: '文件 {{path}} 在变更后已被修改，为避免覆盖手动改动已中止撤销。',
        params: { path: filePath },
      }
    }
  }
  if (code === 'coding_revert_conflict') {
    return { key: '文件在变更后已被修改，为避免覆盖手动改动已中止撤销。' }
  }
  if (code.startsWith('coding_file_changed:')) {
    const filePath = code.slice('coding_file_changed:'.length).trim()
    if (filePath) {
      return {
        key: '文件 {{path}} 在等待审批期间已发生变化，请重新检查变更集。',
        params: { path: filePath },
      }
    }
  }
  if (code === 'coding_file_changed') {
    return { key: '文件在等待审批期间已发生变化，请重新检查变更集。' }
  }
  if (code === 'task_session_not_found') return { key: '开发对话会话尚未就绪，请稍后重试。' }
  return null
}

export function codingErrorMessageKey(reason: unknown): string | null {
  return codingErrorMessagePayload(reason)?.key ?? null
}

async function deleteWorkspaceIfUnshared(workspaceKey: string, excludeProjectId?: string): Promise<void> {
  const canDelete = workspaceKey.startsWith('coding:') || workspaceKey.startsWith('content://')
  if (!canDelete) return
  const allProjects = await codingProjectStorage.list<CodingProjectRecord>('projects').catch(() => [])
  const sharedByAnotherProject = allProjects.some(
    (candidate) => candidate.id !== excludeProjectId && candidate.workspaceKey === workspaceKey
  )
  if (sharedByAnotherProject) return
  const nativeSandbox = yachiyoSandboxNative as unknown as {
    deleteWorkspace?: (opts: { workingDirectory: string }) => Promise<unknown>
  }
  if (typeof nativeSandbox?.deleteWorkspace === 'function') {
    await nativeSandbox.deleteWorkspace({ workingDirectory: workspaceKey }).catch(() => undefined)
  }
}

export async function syncCodingExternalWorkspace(
  project: Pick<CodingProjectRecord, 'id' | 'workspaceKey'>,
  direction: 'in' | 'out'
): Promise<{ success: boolean; error?: string }> {
  const method = direction === 'in' ? yachiyoWorkspaceNative?.syncFromExternal : yachiyoWorkspaceNative?.syncToExternal
  if (typeof method === 'function') {
    return runWorkspaceBrokeredAction(
      {
        title: direction === 'in' ? '导入外部工作区' : '写回外部工作区',
        detail:
          direction === 'in'
            ? `将已授权目录同步至沙箱：${project.workspaceKey}`
            : `将项目修改写回对应外部目录：${project.workspaceKey}`,
        risk: direction === 'in' ? 'safe' : 'dangerous',
        mutating: true,
      },
      () => method({ workspaceKey: project.workspaceKey, projectId: project.id }),
      { success: false, error: 'workspace_sync_denied' }
    )
  }
  const fallback = await platform.syncExternalWorkspace?.(direction)
  return fallback || { success: false, error: 'workspace_sync_unavailable' }
}

export async function createCodingProject(input: {
  name: string
  targetId: BuildTargetId
  packageName: string
  templateId?: string
}): Promise<CodingProjectRecord> {
  const cleanName = input.name.trim()
  if (!cleanName) throw new Error('coding_project_name_required')
  const profile = getBuildTargetProfile(input.targetId)
  const resolvedTemplateId = input.templateId || profile.templateId || defaultTemplateIdForTarget(input.targetId)
  if (!resolvedTemplateId) throw new Error('coding_template_unavailable')
  const capability = await inspectCodingToolchain()
  if (!capability.sandboxReady) throw new Error('coding_sandbox_not_ready')
  if (capability.freeBytes > 0 && capability.freeBytes < profile.minimumFreeBytes)
    throw new Error('coding_storage_insufficient')
  if (profile.requirements.includes('android-sdk') && !capability.androidToolchainReady)
    throw new Error('coding_android_toolchain_not_ready')

  const projectId = uuidv4()
  const workspaceKey = `coding:${projectId}`
  let createdTaskId: string | null = null
  let projectPersisted = false
  let workspaceInitialized = false

  try {
    const initialized = await platform.sandboxInit?.({ workingDirectory: workspaceKey })
    if (!initialized?.success) throw new Error(initialized?.error || 'coding_sandbox_unavailable')
    workspaceInitialized = true

    const task = await createTaskSession({
      name: cleanName,
      workingDirectory: workspaceKey,
      messages: [],
      mode: 'coding',
      codingProjectId: projectId,
    })
    createdTaskId = task.id
    const now = Date.now()
    const project: CodingProjectRecord = {
      schemaVersion: 1,
      id: projectId,
      taskId: task.id,
      name: cleanName,
      targetId: input.targetId,
      supportLevel: profile.supportLevel,
      source: { kind: 'template', templateId: resolvedTemplateId },
      workspaceKey,
      buildConfig: {
        installCommand: profile.installCommand,
        buildCommand: profile.buildCommand,
        testCommand: profile.testCommand,
        artifactPatterns: [...profile.artifactPatterns],
      },
      status: 'creating',
      dirtyExternalSync: false,
      createdAt: now,
      updatedAt: now,
    }
    await codingProjectStorage.put('projects', project)
    projectPersisted = true

    for (const file of codingTemplateFiles(input.targetId, cleanName, input.packageName)) {
      const result = await platform.sandboxWrite?.({
        filePath: file.path,
        content: file.content,
        workingDirectory: workspaceKey,
      })
      if (!result?.success) throw new Error(result?.error || `coding_template_write_failed:${file.path}`)
    }
    const command = [profile.installCommand, profile.buildCommand].filter(Boolean).join(' && ')
    if (command) {
      try {
        await startCodingBuildRun(project, 'build', command, profile.category === 'android' ? 900_000 : 600_000)
        notifyCodingProjectDataChanged(projectId)
        return { ...project, status: 'building' as const, updatedAt: Date.now() }
      } catch (buildError) {
        const message = buildError instanceof Error ? buildError.message : String(buildError)
        // Files were written cleanly; if the user declined the initial build approval or background jobs are unavailable,
        // keep the project ready so they can enter the IDE immediately instead of rolling back and destroying it.
        if (
          message === 'coding_background_rejected' ||
          message === 'sandbox_background_approval_denied' ||
          message === 'coding_background_unavailable'
        ) {
          const ready = { ...project, status: 'ready' as const, updatedAt: Date.now() }
          await codingProjectStorage.put('projects', ready)
          notifyCodingProjectDataChanged(projectId)
          return ready
        }
        throw buildError
      }
    }
    const ready = { ...project, status: 'ready' as const, updatedAt: Date.now() }
    await codingProjectStorage.put('projects', ready)
    notifyCodingProjectDataChanged(projectId)
    return ready
  } catch (error) {
    // Roll back partial project record, task session, and internal workspace directory so no zombie state remains.
    if (projectPersisted) {
      await codingProjectStorage.delete('projects', projectId).catch(() => undefined)
    }
    if (createdTaskId) {
      await deleteTaskSession(createdTaskId).catch(() => undefined)
    }
    if (workspaceInitialized) {
      await deleteWorkspaceIfUnshared(workspaceKey, projectId)
    }
    notifyCodingProjectDataChanged(projectId)
    throw error
  }
}

export async function deleteCodingProject(projectId: string): Promise<void> {
  const project = await codingProjectStorage.get<CodingProjectRecord>('projects', projectId).catch(() => null)
  const [changes, builds, artifacts] = await Promise.all([
    codingProjectStorage.list<CodingChangeSet>('changesets', projectId).catch(() => []),
    codingProjectStorage.list<CodingBuildRun>('builds', projectId).catch(() => []),
    codingProjectStorage.list<CodingArtifact>('artifacts', projectId).catch(() => []),
  ])

  for (const run of builds) {
    if (run.state === 'queued' || run.state === 'running') {
      await stopCodingBuildRun(run).catch(() => undefined)
    }
  }

  const canDeleteInternalWorkspace = Boolean(
    project?.workspaceKey &&
      (project.workspaceKey.startsWith('coding:') ||
        (project.source.kind === 'saf' && project.workspaceKey.startsWith('content://')))
  )
  if (project && canDeleteInternalWorkspace) {
    await deleteWorkspaceIfUnshared(project.workspaceKey, project.id)
  }

  if (project?.taskId) {
    await deleteTaskSession(project.taskId).catch(() => undefined)
  }

  await Promise.all([
    ...changes.map((item) => codingProjectStorage.delete('changesets', item.id)),
    ...builds.map((item) => codingProjectStorage.delete('builds', item.id)),
    ...artifacts.map((item) => codingProjectStorage.delete('artifacts', item.id)),
  ])
  await codingProjectStorage.delete('projects', projectId)
  notifyCodingProjectDataChanged(projectId)
}

async function detectImportedTarget(workingDirectory: string): Promise<BuildTargetId> {
  const read = async (path: string) =>
    Boolean((await platform.sandboxRead?.({ filePath: path, workingDirectory }))?.success)
  if ((await read('capacitor.config.ts')) || (await read('capacitor.config.json'))) return 'android-capacitor'
  if ((await read('settings.gradle')) || (await read('settings.gradle.kts'))) return 'android-kotlin'
  if ((await read('vite.config.ts')) || (await read('vite.config.js')) || (await read('vite.config.mts')))
    return 'web-vite'
  if (await read('package.json')) return 'node'
  if ((await read('pyproject.toml')) || (await read('requirements.txt')) || (await read('main.py'))) return 'python'
  if (await read('index.html')) return 'web-static'
  return 'linux-arm64'
}

export async function importCodingProject(): Promise<CodingProjectRecord | null> {
  const projectId = uuidv4()
  const pickNative = yachiyoWorkspaceNative?.pickExternalWorkspace
  let picked: { canceled?: boolean; workspaceKey?: string; displayName?: string } | undefined
  if (typeof pickNative === 'function') {
    try {
      picked = await pickNative({ projectId })
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      if (code === 'UNIMPLEMENTED' || (error instanceof Error && /not implemented/i.test(error.message))) {
        picked = await platform.pickExternalWorkspace?.()
      } else {
        throw error
      }
    }
  } else {
    picked = await platform.pickExternalWorkspace?.()
  }
  if (!picked || picked.canceled || !picked.workspaceKey) return null

  const workspaceKey = picked.workspaceKey
  let createdTaskId: string | null = null
  let projectPersisted = false
  let syncAttempted = false

  try {
    // Mark mirror cleanup active before syncFromExternal starts so midway failures never leave partial copies behind.
    syncAttempted = true
    const synced = await syncCodingExternalWorkspace({ id: projectId, workspaceKey }, 'in')
    if (!synced?.success) throw new Error(synced?.error || 'coding_workspace_import_failed')

    const initialized = await platform.sandboxInit?.({ workingDirectory: workspaceKey })
    if (!initialized?.success) throw new Error(initialized?.error || 'coding_sandbox_unavailable')

    const targetId = await detectImportedTarget(workspaceKey)
    const profile = getBuildTargetProfile(targetId)
    const name = picked.displayName || 'Imported project'
    const task = await createTaskSession({
      name,
      workingDirectory: workspaceKey,
      messages: [],
      mode: 'coding',
      codingProjectId: projectId,
    })
    createdTaskId = task.id
    const now = Date.now()
    const project: CodingProjectRecord = {
      schemaVersion: 1,
      id: projectId,
      taskId: task.id,
      name,
      targetId,
      supportLevel: profile.supportLevel,
      source: { kind: 'saf' },
      workspaceKey,
      buildConfig: {
        installCommand: profile.installCommand,
        buildCommand: profile.buildCommand,
        testCommand: profile.testCommand,
        artifactPatterns: [...profile.artifactPatterns],
      },
      status: 'ready',
      dirtyExternalSync: false,
      createdAt: now,
      updatedAt: now,
    }
    await codingProjectStorage.put('projects', project)
    projectPersisted = true
    notifyCodingProjectDataChanged(projectId)
    return project
  } catch (error) {
    if (projectPersisted) {
      await codingProjectStorage.delete('projects', projectId).catch(() => undefined)
    }
    if (createdTaskId) {
      await deleteTaskSession(createdTaskId).catch(() => undefined)
    }
    if (syncAttempted) {
      await deleteWorkspaceIfUnshared(workspaceKey, projectId)
    }
    notifyCodingProjectDataChanged(projectId)
    throw error
  }
}
