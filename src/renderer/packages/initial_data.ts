import type { Session } from '../../shared/types'
import { migrateMessage } from '../../shared/utils/message'

function createMinimalSession(id: string, name: string, type: Session['type'] = 'chat'): Session {
  return {
    id,
    name,
    type,
    messages: [
      {
        id: `${id}-system`,
        role: 'system' as const,
        content: 'You are a helpful assistant.',
      },
    ].map(migrateMessage),
  }
}

export const imageCreatorSessionForCN: Session = createMinimalSession(
  'chatbox-chat-demo-image-creator',
  '图像创作',
  'picture'
)

export const imageCreatorSessionForEN: Session = createMinimalSession(
  'chatbox-chat-demo-image-creator',
  'Image Creator',
  'picture'
)

export const artifactSessionCN: Session = createMinimalSession('chatbox-chat-demo-artifact-1-cn', 'Artifact Preview')

export const artifactSessionEN: Session = createMinimalSession('chatbox-chat-demo-artifact-1-en', 'Artifact Preview')

export const mermaidSessionEN: Session = createMinimalSession('mermaid-demo-1-en', 'Diagram Preview')

export const mermaidSessionCN: Session = createMinimalSession('mermaid-demo-1-cn', 'Diagram Preview')

export const defaultSessionsForEN: Session[] = [
  artifactSessionEN,
  mermaidSessionEN,
  createMinimalSession('justchat-b612-406a-985b-3ab4d2c482ff', 'Just chat'),
  createMinimalSession('6dafa15e-c72f-4036-ac89-33c09e875bdc', 'Markdown 101 (Example)'),
  createMinimalSession('e22ab364-4681-4e24-aaba-461ed0fccfd3', 'Travel Guide (Example)'),
  createMinimalSession('55d92e88-02af-4c3b-a378-aa0a1970abb1', 'Social Media Influencer (Example)'),
  createMinimalSession('35df5a96-b612-406a-985b-3ab4d2c481ff', 'Translator (Example)'),
  createMinimalSession('776eac23-7b4a-40da-91cd-f233bb4742ed', 'Emoji Generator (Example)'),
]

export const defaultSessionsForCN: Session[] = [
  artifactSessionCN,
  mermaidSessionCN,
  createMinimalSession('81cfc426-48b4-4a13-ad42-bfcfc4544299', '随便聊聊'),
  createMinimalSession('8732ec08-b23c-4b5e-8f65-d63d808f970f', '翻译助手'),
  createMinimalSession('3e091ac6-ebfa-42c9-b125-c67ac2d45ee1', '小红书文案'),
  ...defaultSessionsForEN,
]
