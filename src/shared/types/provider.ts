// Provider enums and types that are shared across the application
// This file helps prevent circular dependencies

export enum ModelProviderEnum {
  Yachiyo = 'yachiyo',
  Local = 'yachiyo-local',
  ChatboxAI = 'chatbox-ai',
  OpenAI = 'openai',
  OpenAIResponses = 'openai-responses',
  ChatGPTAccount = 'chatgpt-account',
  Azure = 'azure',
  ChatGLM6B = 'chatglm-6b',
  Claude = 'claude',
  Gemini = 'gemini',
  Qwen = 'qwen',
  QwenPortal = 'qwen-portal',
  MiniMax = 'minimax',
  MiniMaxCN = 'minimax-cn',
  Moonshot = 'moonshot',
  MoonshotCN = 'moonshot-cn',
  Ollama = 'ollama',
  Groq = 'groq',
  DeepSeek = 'deepseek',
  SiliconFlow = 'siliconflow',
  VolcEngine = 'volcengine',
  MistralAI = 'mistral-ai',
  LMStudio = 'lm-studio',
  Perplexity = 'perplexity',
  XAI = 'xAI',
  OpenRouter = 'openrouter',
  Bedrock = 'bedrock',
  VercelAIGateway = 'vercel-ai-gateway',
  Custom = 'custom',
}

export enum ModelProviderType {
  ChatboxAI = 'chatbox-ai',
  OpenAI = 'openai',
  Gemini = 'gemini',
  Claude = 'claude',
  OpenAIResponses = 'openai-responses',
}
