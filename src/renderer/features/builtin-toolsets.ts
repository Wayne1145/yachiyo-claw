import { type ToolExecutionOptions, type ToolSet, tool } from 'ai'
import { z } from 'zod'
import { ANDROID_TOOL_STAGE_INITIAL } from '@shared/agent/android-tool-stages'
import type { KnowledgeBase, Message } from '@shared/types'
import type { SkillInfo } from '@shared/types/skills'
import { createCameraCaptureTool } from '@/mobile/camera-tool'
import { getDevEnvironmentMode, isAlpineDevEnvironmentEnabled } from '@/mobile/dev-environment-mode'
import { yachiyoSandboxNative } from '@/platform/native/yachiyo_sandbox'
import { mcpController } from '@/packages/mcp/controller'
import { createAndroidDeviceToolSet } from '@/packages/model-calls/toolsets/android-device'
import fileToolSet from '@/packages/model-calls/toolsets/file'
import { getToolSet as getKBToolSet } from '@/packages/model-calls/toolsets/knowledge-base'
import { createLongTermMemoryToolSet } from '@/packages/model-calls/toolsets/long-term-memory'
import sandboxToolSet from '@/packages/model-calls/toolsets/sandbox'
import { getToolSet as getSessionAttachmentRagToolSet } from '@/packages/model-calls/toolsets/session-attachment-rag'
import { getToolSetDescription, parseLinkTool, webSearchTool } from '@/packages/model-calls/toolsets/web-search'
import workspaceBrowserToolSet from '@/packages/model-calls/toolsets/workspace-browser'
import { createWorkspaceAgentToolSet } from '@/packages/model-calls/toolsets/workspace-agent'
import { createCodingToolSet } from '@/packages/model-calls/toolsets/coding'
import { codingProjectStorage } from '@/storage/CodingProjectStorage'
import { PROVIDERS_WITH_PARSE_LINK } from '@/packages/web-search'
import { skillsController } from '@/packages/skills/controller'
import platform from '@/platform'
import { generateSkillsXml } from '@/stores/session/skills-xml'
import * as settingActions from '@/stores/settingActions'
import type { FeatureToolsetFactory, ToolsetContext } from './toolset-contract'
import { hasFeatureToolset, registerFeatureToolset } from './toolset-registry'

/**
 * Faithful `FeatureToolsetFactory` adapters for every built-in toolset (migration-02 phase 2).
 *
 * These wrap the existing toolset exports with byte-identical behaviour, enablement conditions, and —
 * critically — the same instruction concatenation order as `buildToolsForSession`. Registration order
 * below reproduces that order. `buildToolsForSession` is NOT switched over yet; the equivalence test
 * proves this registry is a drop-in replacement before any switchover.
 */

interface FeatureOptionsBag {
  'core-agent'?: { agentMode?: boolean }
  'web-search'?: { webBrowsing?: boolean }
  'knowledge-base'?: { knowledgeBase?: Pick<KnowledgeBase, 'id' | 'name'> }
  sandbox?: { sandboxEnabled?: boolean }
  workspace?: { sandboxEnabled?: boolean }
  coding?: { projectId?: string }
  'android-device'?: { deviceControlEnabled?: boolean }
  camera?: { cameraSessionId?: string }
  skills?: { enabledSkillNames?: string[]; sandboxEnabled?: boolean }
  mcp?: { agentSessionId?: string }
}

function agentResult(
  ok: boolean,
  code: string,
  summary: string,
  options: { data?: unknown; evidence?: string[]; retryable?: boolean; nextHint?: string } = {},
) {
  return {
    ok,
    code,
    summary,
    data: options.data ?? null,
    evidence: options.evidence ?? [],
    retryable: options.retryable ?? false,
    nextHint: options.nextHint ?? null,
  }
}

const coreAgentFactory: FeatureToolsetFactory = async (context) => {
  if (!options(context, 'core-agent')?.agentMode || !context.model.isSupportToolUse()) return null
  return {
    instructions: [
      '\n<agent_kernel>',
      'This is a host-managed tool loop. Keep using tools until the requested outcome is verified or a real blocker is proven.',
      'First call agent_environment_status when runtime capabilities or the selected workspace matter.',
      'Recover from retryable failures by correcting parameters, inspecting state, or choosing another tool.',
      'When verification is complete, first stream your clear, complete Markdown final answer to the user in ordinary assistant text, then call agent_complete with only a brief verification summary and concrete evidence to end the loop. Never put the full user-facing answer only inside tool parameters.',
      'If blocked after verifying with available tools that no alternative tool can resolve the issue, first explain the blocker and needed action in ordinary assistant text, then call agent_blocked with a brief summary, evidence, and user_action.',
      'A plan, explanation, partial artifact, unverified command, or an opened page is not completion.',
      '</agent_kernel>\n',
    ].join('\n'),
    tools: {
      agent_environment_status: tool({
        description: 'Inspect the live Yachiyo Agent runtime, Linux sandbox, workspace, browser, and enabled feature state before choosing tools.',
        inputSchema: z.object({}),
        execute: async () => {
          const devEnvironmentMode = getDevEnvironmentMode()
          const [sandbox, ubuntu, externalWorkspace] = await Promise.all([
            platform.sandboxStatus?.().catch((error) => ({ state: 'error', error: String(error) })),
            typeof yachiyoSandboxNative.ubuntuStatus === 'function'
              ? yachiyoSandboxNative
                  .ubuntuStatus()
                  .catch((error) => ({ available: false, state: 'error', error: String(error) }))
              : Promise.resolve(null),
            platform.externalWorkspaceStatus?.().catch((error) => ({ available: false, error: String(error) })),
          ])
          return agentResult(true, 'environment_observed', 'Live Agent environment inspected.', {
            data: {
              platform: context.platformType,
              agentRunId: context.agentRunId ?? null,
              enabledFeatures: [...(context.enabledFeatureIds ?? [])],
              devEnvironmentMode,
              sandbox: sandbox ?? { state: 'unavailable' },
              ubuntu: ubuntu ?? { available: false, state: 'unavailable' },
              externalWorkspace: externalWorkspace ?? { available: false },
              controlledBrowserAvailable: Boolean(platform.controlledBrowserNavigate && platform.controlledBrowserSnapshot),
            },
            evidence: ['live_runtime_status'],
          })
        },
      }),
      agent_complete: tool({
        description:
          'End the Agent loop after you have streamed your complete Markdown answer to the user and verified the request with concrete tool evidence. Keep summary brief; do not place the full answer only in summary.',
        inputSchema: z.object({
          summary: z.string().min(1).max(4_000),
          evidence: z.array(z.string().min(1).max(1_000)).min(1).max(20),
        }),
        execute: ({ summary, evidence }) => agentResult(true, 'agent_completed', summary, { evidence }),
      }),
      agent_blocked: tool({
        description:
          'End the Agent loop when a concrete, verified blocker prevents further progress with every available tool, after explaining the blocker and needed action in assistant text.',
        inputSchema: z.object({
          summary: z.string().min(1).max(4_000),
          blocker_code: z.string().min(1).max(120),
          evidence: z.array(z.string().min(1).max(1_000)).min(1).max(20),
          user_action: z.string().min(1).max(2_000),
        }),
        execute: ({ summary, blocker_code, evidence, user_action }) =>
          agentResult(false, blocker_code, summary, { evidence, nextHint: user_action }),
      }),
    },
  }
}

function options<K extends keyof FeatureOptionsBag>(context: ToolsetContext, id: K): FeatureOptionsBag[K] {
  return context.featureOptions[id] as FeatureOptionsBag[K]
}

function hasInlineFileOrLink(messages: readonly Message[]): boolean {
  return messages.some((m) => m.links?.length || m.files?.some((file) => file.ragMode !== 'session-retrieval'))
}

function sessionAttachmentRagIds(messages: readonly Message[]): number[] {
  return Array.from(
    new Set(
      messages.flatMap((message) =>
        (message.files ?? [])
          .filter(
            (file) =>
              file.ragMode === 'session-retrieval' &&
              file.sessionAttachmentAvailability !== 'blocked' &&
              typeof file.sessionAttachmentId === 'number',
          )
          .map((file) => file.sessionAttachmentId as number),
      ),
    ),
  )
}

const mcpFactory: FeatureToolsetFactory = async (context) => {
  const tools = { ...mcpController.getAvailableTools(options(context, 'mcp')?.agentSessionId) }
  return { instructions: '', tools }
}

const knowledgeBaseFactory: FeatureToolsetFactory = async (context) => {
  const knowledgeBase = options(context, 'knowledge-base')?.knowledgeBase
  if (!knowledgeBase || !context.model.isSupportToolUse('knowledge-base')) return null
  try {
    const set = await getKBToolSet(knowledgeBase.id, knowledgeBase.name)
    return { instructions: set.description, tools: set.tools }
  } catch (error) {
    console.error('Failed to load knowledge base toolset:', error)
    return null
  }
}

const sessionRagFactory: FeatureToolsetFactory = async (context) => {
  const ids = sessionAttachmentRagIds(context.messages)
  if (ids.length === 0 || !context.model.isSupportToolUse('read-file')) return null
  try {
    const set = await getSessionAttachmentRagToolSet(ids)
    return { instructions: set.description, tools: set.tools }
  } catch (error) {
    console.error('Failed to load session attachment RAG toolset:', error)
    return null
  }
}

const fileFactory: FeatureToolsetFactory = async (context) => {
  if (!hasInlineFileOrLink(context.messages) || !context.model.isSupportToolUse('read-file')) return null
  return { instructions: fileToolSet.description, tools: fileToolSet.tools }
}

const webSearchFactory: FeatureToolsetFactory = async (context) => {
  const webBrowsing = Boolean(options(context, 'web-search')?.webBrowsing)
  // Yachiyo supplies search as an ordinary tool; no provider-native search capability is required.
  if (!webBrowsing || !context.model.isSupportToolUse()) return null
  const provider = settingActions.getExtensionSettings().webSearch.provider
  const includeParseLink = PROVIDERS_WITH_PARSE_LINK.has(provider)
  const tools: ToolSet = { web_search: webSearchTool }
  if (includeParseLink) tools.parse_link = parseLinkTool
  return { instructions: getToolSetDescription({ includeParseLink }), tools }
}

const sandboxFactory: FeatureToolsetFactory = async (context) => {
  if (!options(context, 'sandbox')?.sandboxEnabled) return null
  if (!options(context, 'coding')?.projectId && !isAlpineDevEnvironmentEnabled()) {
    return {
      instructions:
        '\n<dev_environment_mode>The user selected Ubuntu 24.04-only mode. Built-in Alpine sandbox tools are disabled; use ubuntu-runtime_* tools and call ubuntu-runtime_status first. If Ubuntu 24.04 has not been manually downloaded yet, instruct the user to download it in Settings -> Developer Environment or switch the development environment mode to Alpine or Both.</dev_environment_mode>\n',
      tools: {},
    }
  }
  if (!options(context, 'coding')?.projectId) return { instructions: sandboxToolSet.description, tools: { ...sandboxToolSet.tools } }
  const readOnlyNames = ['sandbox_read', 'sandbox_grep', 'sandbox_ls', 'sandbox_find', 'sandbox_job_status', 'sandbox_job_output']
  const sandboxTools: ToolSet = sandboxToolSet.tools
  return {
    instructions: '\n<coding_sandbox>Generic shell and mutation tools are disabled. Use coding change sets and profile commands.</coding_sandbox>\n',
    tools: Object.fromEntries(readOnlyNames.flatMap((name) => sandboxTools[name] ? [[name, sandboxTools[name]]] : [])),
  }
}

const codingFactory: FeatureToolsetFactory = async (context) => {
  const projectId = options(context, 'coding')?.projectId
  if (!projectId || context.platformType !== 'mobile') return null
  const project = await codingProjectStorage.get<import('@shared/types').CodingProjectRecord>('projects', projectId)
  if (!project) return null
  const set = createCodingToolSet(project)
  return { instructions: set.description, tools: set.tools }
}

const workspaceFactory: FeatureToolsetFactory = async (context) => {
  if (context.platformType !== 'mobile' || !options(context, 'workspace')?.sandboxEnabled) return null
  if (options(context, 'coding')?.projectId) {
    return { instructions: workspaceBrowserToolSet.description, tools: { ...workspaceBrowserToolSet.tools } }
  }
  const structured = createWorkspaceAgentToolSet(context.approvalSessionId || context.agentRunId)
  return {
    instructions: workspaceBrowserToolSet.description + structured.description,
    tools: { ...workspaceBrowserToolSet.tools, ...structured.tools },
  }
}

const androidDeviceFactory: FeatureToolsetFactory = async (context) => {
  if (!options(context, 'android-device')?.deviceControlEnabled || context.platformType !== 'mobile') return null
  const set = createAndroidDeviceToolSet(context.agentRunId, context.approvalSessionId)
  return { instructions: set.description, tools: set.tools, initialActiveTools: ANDROID_TOOL_STAGE_INITIAL }
}

const longTermMemoryFactory: FeatureToolsetFactory = async (context) => {
  if (!context.model.isSupportToolUse()) return null
  const set = createLongTermMemoryToolSet(context.approvalSessionId || context.agentRunId)
  return { instructions: set.description, tools: set.tools }
}

const cameraFactory: FeatureToolsetFactory = async (context) => {
  const cameraSessionId = options(context, 'camera')?.cameraSessionId
  if (!context.model.isSupportToolUse() || !cameraSessionId) return null
  // createCameraCaptureTool returns undefined when no capture provider is registered; the original
  // guards on that before adding the tool or its instructions, so this contributes nothing then.
  const cameraCaptureTool = createCameraCaptureTool(cameraSessionId)
  if (!cameraCaptureTool) return null
  return {
    instructions:
      '\n<camera_capture>The interactive camera preview is active. Use camera_capture when a fresh visual observation is needed.</camera_capture>\n',
    tools: { camera_capture: cameraCaptureTool },
  }
}

const skillsFactory: FeatureToolsetFactory = async (context) => {
  const config = options(context, 'skills')
  const enabledSkillNames = config?.enabledSkillNames
  const codingMode = Boolean(options(context, 'coding')?.projectId)
  const canWriteSkill = context.platformType === 'mobile' && Boolean(config?.sandboxEnabled) && !codingMode
  if ((!enabledSkillNames || enabledSkillNames.length === 0) && !canWriteSkill) return null
  let allSkills: SkillInfo[] = []
  if (enabledSkillNames?.length) {
    try {
      allSkills = await skillsController.discoverSkills()
    } catch (error) {
      console.error('Failed to discover skills:', error)
    }
  }
  const enabledSkills = allSkills.filter((s) => enabledSkillNames?.includes(s.name))

  let instructions = enabledSkills.length > 0 ? generateSkillsXml(enabledSkills, context.model.isSupportToolUse()) : ''
  const tools: ToolSet = {}
  if (context.model.isSupportToolUse()) {
    if (enabledSkills.length > 0) {
      tools.load_skill = tool({
        description:
          "Load the full instructions of a skill by name. Call this when a task matches a skill's description from the available_skills list.",
        inputSchema: z.object({ name: z.string().describe('The name of the skill to load') }),
        execute: async (input: { name: string }) => {
          if (!enabledSkillNames?.includes(input.name))
            return { error: `Skill "${input.name}" is not enabled for this session.` }
          const result = await skillsController.loadSkill(input.name)
          if (!result) return { error: `Skill "${input.name}" not found or could not be loaded.` }
          return { instructions: result.body }
        },
      })
    }
    const scriptExecutionAvailable = !codingMode &&
      context.platformType !== 'mobile' ||
      (!codingMode && Boolean(config?.sandboxEnabled) && enabledSkills.some((skill) => skill.scriptExecutionEnabled))
    if (scriptExecutionAvailable) {
      tools.execute_skill_script = tool({
        description:
          "Execute a script from a skill's scripts directory. Use when a loaded skill references executable scripts.",
        inputSchema: z.object({
          skill_name: z.string().describe('The name of the skill'),
          script_name: z.string().describe('The script filename to execute'),
          arguments: z.array(z.string()).optional().describe('Optional arguments to pass to the script'),
        }),
        execute: async (
          input: { skill_name: string; script_name: string; arguments?: string[] },
          executionContext: ToolExecutionOptions,
        ) => {
          if (!enabledSkillNames?.includes(input.skill_name)) {
            return { success: false, stdout: '', stderr: `Skill "${input.skill_name}" is not enabled.`, exitCode: null }
          }
          return skillsController.executeScript(input.skill_name, input.script_name, input.arguments, {
            sessionId: context.approvalSessionId || context.agentRunId,
            toolCallId: executionContext.toolCallId,
            abortSignal: executionContext.abortSignal,
          })
        },
      })
    }
    if (canWriteSkill) {
      instructions +=
        '\n<skill_authoring>Use write_skill only when the user asks to preserve a reusable workflow or when a stable repeated procedure is clearly worth saving.</skill_authoring>\n'
      tools.write_skill = tool({
        description: 'Create or update a reusable local Agent skill on this Android device.',
        inputSchema: z.object({
          name: z
            .string()
            .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
            .max(64),
          description: z.string().min(1).max(1024),
          instructions: z.string().min(1).max(20_000),
        }),
        execute: ({ name, description, instructions: body }) =>
          skillsController.saveSkill({ name, description }, body),
      })
    }
  }
  return { instructions, tools }
}

// Registration order reproduces buildToolsForSession's instruction concatenation order. mcp contributes
// no instructions, so it goes first as the tool base.
const BUILTIN_TOOLSETS: Array<[string, FeatureToolsetFactory]> = [
  ['core-agent', coreAgentFactory],
  ['mcp', mcpFactory],
  ['knowledge-base', knowledgeBaseFactory],
  ['session-attachment-rag', sessionRagFactory],
  ['file', fileFactory],
  ['web-search', webSearchFactory],
  ['sandbox', sandboxFactory],
  ['workspace', workspaceFactory],
  ['mobile-vibe-coding-v1', codingFactory],
  ['android-device', androidDeviceFactory],
  ['long-term-memory', longTermMemoryFactory],
  ['camera', cameraFactory],
  ['skills', skillsFactory],
]

export function registerBuiltinToolsets(): void {
  for (const [id, factory] of BUILTIN_TOOLSETS) {
    if (!hasFeatureToolset(id)) registerFeatureToolset(id, factory)
  }
}

/** Builds a ToolsetContext from the legacy BuildToolsOptions shape (compat bridge for the switchover). */
export function toolsetContextFromLegacyOptions(
  model: ToolsetContext['model'],
  options: {
    webBrowsing?: boolean
    knowledgeBase?: Pick<KnowledgeBase, 'id' | 'name'>
    messages: Message[]
    sandboxEnabled?: boolean
    enabledSkillNames?: string[]
    agentSessionId?: string
    agentApprovalSessionId?: string
    cameraSessionId?: string
    deviceControlEnabled?: boolean
    featureOptions?: Readonly<Record<string, unknown>>
  },
  platformType: string,
  enabledFeatureIds?: ReadonlySet<string>,
): ToolsetContext {
  return {
    model,
    messages: options.messages,
    platformType,
    agentRunId: options.agentSessionId,
    approvalSessionId: options.agentApprovalSessionId,
    enabledFeatureIds,
    featureOptions: {
      'web-search': { webBrowsing: options.webBrowsing },
      'knowledge-base': { knowledgeBase: options.knowledgeBase },
      sandbox: { sandboxEnabled: options.sandboxEnabled },
      workspace: { sandboxEnabled: options.sandboxEnabled },
      'android-device': { deviceControlEnabled: options.deviceControlEnabled },
      camera: { cameraSessionId: options.cameraSessionId },
      skills: { enabledSkillNames: options.enabledSkillNames, sandboxEnabled: options.sandboxEnabled },
      mcp: { agentSessionId: options.agentSessionId },
      ...options.featureOptions,
    },
  }
}
