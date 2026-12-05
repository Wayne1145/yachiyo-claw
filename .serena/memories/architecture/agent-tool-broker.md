# Agent and tool execution constraints

Snapshot: 2026-10-11, fd90b9c5.
Agent orchestration: src/renderer/stores/taskSessionActions.ts.
Base task prompt: src/renderer/stores/taskSystemPrompt.ts/buildTaskSystemPrompt;
capability-specific instructions and toolsets contribute additional runtime instructions.
Check enabled capabilities and native availability before announcing usable tools.

Broker/approval entry points: src/renderer/mobile/agent-broker.ts and agent-approval.ts;
workspace mediation: src/renderer/mobile/workspace-action-broker.ts. Capability/tool registry:
src/renderer/features/broker-tool-registry.ts, builtin-toolsets.ts and toolset-registry.ts.
Provider-facing toolsets: src/renderer/packages/model-calls/toolsets/.
Headless native orchestration/policy: android/app/src/main/java/io/github/yachiyoclaw/scheduler/
HeadlessAgentRuntime.java and HeadlessToolBroker.java. Keep renderer and headless policy consistent.

Internal tools (workspace, sandbox, skills, MCP) and phone control (root/Shizuku/accessibility)
are distinct capabilities. Never silently select Ubuntu instead of the lightweight sandbox,
or execute disabled tools. Follow tool results through the next model turn; failures must
settle task state and expose actionable errors rather than leave infinite generating flags.

Every privileged action must pass the Tool Broker policy/audit boundary. Model-produced shell
commands, coordinates and API calls are untrusted inputs, not authorization. Destructive or
externally visible actions require parameter-level confirmation by default. Credentials must
remain Keystore-backed. Background approvals need native UI, not renderer-only dialogs.
