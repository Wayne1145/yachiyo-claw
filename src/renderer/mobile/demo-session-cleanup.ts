import { deleteSessions, listAllSessionsMeta } from '@/stores/chatStore'

const CLEANUP_KEY = 'yachiyo-demo-session-cleanup-v1'

// Legacy upstream built-in demo session IDs removed during one-time mobile cleanup.
// Kept inline so cold start never loads `@/packages/initial_data`.
const DEMO_SESSION_IDS = new Set([
  'justchat-b612-406a-985b-3ab4d2c482ff',
  '6dafa15e-c72f-4036-ac89-33c09e875bdc',
  'e22ab364-4681-4e24-aaba-461ed0fccfd3',
  '55d92e88-02af-4c3b-a378-aa0a1970abb1',
  '35df5a96-b612-406a-985b-3ab4d2c481ff',
  '776eac23-7b4a-40da-91cd-f233bb4742ed',
  '81cfc426-48b4-4a13-ad42-bfcfc4544299',
  '8732ec08-b23c-4b5e-8f65-d63d808f970f',
  '3e091ac6-ebfa-42c9-b125-c67ac2d45ee1',
  'chatbox-chat-demo-image-creator',
  'chatbox-chat-demo-artifact-1-cn',
  'chatbox-chat-demo-artifact-1-en',
  'mermaid-demo-1-en',
  'mermaid-demo-1-cn',
])

export async function removeBuiltInDemoSessions(): Promise<void> {
  if (localStorage.getItem(CLEANUP_KEY) === 'true') return
  const records = await listAllSessionsMeta()
  const ids = records.filter((record) => DEMO_SESSION_IDS.has(record.id)).map((record) => record.id)
  if (ids.length) await deleteSessions(ids)
  localStorage.setItem(CLEANUP_KEY, 'true')
}
