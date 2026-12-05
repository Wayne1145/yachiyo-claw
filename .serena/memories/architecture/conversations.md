# Conversation entry points

Snapshot: 2026-10-11, fd90b9c5.
Ordinary chat: src/renderer/stores/session/orchestration.ts.
Shared provider stream normalization: src/renderer/stores/session/stream-chunk-processor.ts,
processStreamChunk and createInitialState. Agent loop: src/renderer/stores/taskSessionActions.ts.
Both paths call the same chunk processor; reasoning/text/tool-call shapes must remain compatible.

Chat/task linking and mode switching: src/renderer/mobile/conversation-bridge.ts,
ensureAgentTaskForChat, ensureChatSessionForTask, openChatSessionAsAgent/openTaskSessionAsChat.
Task-to-chat message synchronization: src/renderer/mobile/conversation-sync.ts,
mergeTaskMessagesIntoChat and syncTaskSessionToChat. Switching modes must preserve context.
Android Agent views should reuse common chat/Message/InputBox styling rather than introduce
an alternate layout. Do not erase messages on navigation or overwrite them from stale snapshots.

Provider-specific request compatibility lives in src/shared/models, e.g.
utils/deepseek-compat.ts handles required-to-auto tool choice and reasoning_content.
Trace the selected provider and transport before blaming prompts for a 400 or truncated stream.
