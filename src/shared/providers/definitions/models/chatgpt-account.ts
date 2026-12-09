import type { CallChatCompletionOptions } from '../../../models/types'
import type { ModelDependencies } from '../../../types/adapters'
import { listChatGptAccountModels } from '../chatgpt-account'
import OpenAIResponses from './openai-responses'

export default class ChatGptAccountResponses extends OpenAIResponses {
  constructor(
    options: Omit<ConstructorParameters<typeof OpenAIResponses>[0], 'customFetch'>,
    dependencies: ModelDependencies,
    private readonly transport: typeof globalThis.fetch
  ) {
    super({ ...options, customFetch: transport }, dependencies)
  }

  protected override getCallSettings(options: CallChatCompletionOptions) {
    const base = super.getCallSettings(options)
    if (!this.isSupportReasoning()) return base
    return {
      ...base,
      providerOptions: {
        ...base.providerOptions,
        openai: {
          ...base.providerOptions?.openai,
          // Newer Codex / GPT-5 slugs may not be in @ai-sdk/openai's static allowlist yet;
          // forceReasoning ensures reasoning effort/summary & encrypted_content are preserved.
          forceReasoning: true,
        },
      },
    }
  }

  public override listModels() {
    return listChatGptAccountModels(this.transport)
  }
}
