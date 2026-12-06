const HTTP_EXPLANATIONS: Record<number, string> = {
  400: '请求参数无效。请检查模型名称、接口格式和提供商设置。',
  401: 'API 密钥无效或已过期。请检查密钥后重试。',
  402: '账户余额或额度不足。请检查提供商的计费状态。',
  403: '当前 API 密钥没有访问此模型或接口的权限。',
  404: '找不到请求的模型或接口。请检查模型 ID 和 API 地址。',
  408: '请求超时。请检查网络连接，或稍后重试。',
  409: '请求与服务端当前状态冲突。请稍后重试。',
  413: '请求内容过大。请减少上下文、附件或图片大小。',
  422: '服务端无法处理请求参数。请检查模型能力和参数设置。',
  429: '请求过于频繁或额度暂时受限。请稍后重试。',
  500: '提供商内部错误。这通常是临时故障，请稍后重试。',
  501: '提供商尚未支持此接口或功能。',
  502: '提供商网关收到无效响应。这通常是临时故障。',
  503: '提供商服务暂时不可用，可能正在维护或过载。',
  504: '提供商网关等待上游响应超时。请稍后重试。',
}

export function explainRequestError(error: string, responseBody = '', status?: number): string {
  if (status && HTTP_EXPLANATIONS[status]) return HTTP_EXPLANATIONS[status]
  const value = `${error}\n${responseBody}`.toLowerCase()
  if (/invalid[_ -]?api[_ -]?key|incorrect api key|authentication|unauthori[sz]ed/.test(value)) {
    return HTTP_EXPLANATIONS[401]
  }
  if (/insufficient[_ -]?quota|billing|payment|credit|balance/.test(value)) return HTTP_EXPLANATIONS[402]
  if (/model.{0,40}(not found|does not exist|unknown)|unknown model/.test(value)) return HTTP_EXPLANATIONS[404]
  if (/rate[_ -]?limit|too many requests|resource exhausted/.test(value)) return HTTP_EXPLANATIONS[429]
  if (/context[_ -]?length|maximum context|prompt is too long|token.{0,20}(exceed|limit)/.test(value)) {
    return '对话已超过模型上下文上限。请压缩上下文、减少附件或新建对话。'
  }
  if (/certificate|ssl|tls|handshake/.test(value)) {
    return 'TLS 安全连接失败。请检查系统时间、证书、代理和 API 地址。'
  }
  if (/local_model_memory_insufficient/.test(value)) return '设备可用内存不足，无法安全加载该本地模型。'
  if (/local_model_context_exceeded/.test(value)) {
    return '对话内容超出本地模型上下文窗口上限。请新建对话、缩短输入或关闭部分工具后重试。'
  }
  if (/local_acceleration_backends_unavailable/.test(value)) {
    return '当前设备的本地加速后端均未能初始化，请检查模型文件完整度或切换更小的量化版本。'
  }
  if (/local_inference_start_timeout/.test(value)) {
    return '本地推理进程启动超时，请稍后重试；如持续出现请重启应用。'
  }
  if (/local_inference_stalled/.test(value)) {
    return '本地模型长时间无输出，已自动中止。请重试或换用更轻量的模型。'
  }
  if (/local_inference_timeout/.test(value)) {
    return '本地模型生成超时，请缩短输入或降低最大输出长度后重试。'
  }
  if (/local_inference_process_crashed/.test(value)) return '本地推理进程异常退出。请尝试更小的模型或量化版本。'
  if (/local_inference_cancelled/.test(value)) return '已取消本次本地模型生成。'
  if (/local_model_chat_template/.test(value)) return '本地模型的聊天模板暂不受支持。请换用带标准 ChatML/Gemma 模板的 GGUF。'
  if (/local_model_(load_failed|context_init_failed)/.test(value)) {
    return '本地模型加载失败。设备内存可能紧张，或模型文件与当前运行时不兼容。'
  }
  if (/local_model_(decode_failed|tokenize_failed|detokenize_failed|sampler_init_failed)/.test(value)) {
    return '本地模型推理计算失败。请尝试切换 CPU/GPU 后端或重新下载模型。'
  }
  if (/local_model_thermal_limit|local_acceleration_thermal_pause/.test(value)) {
    return '设备温度过高，已暂停本地模型推理或校准。请待设备降温后重试。'
  }
  if (/local_model_agent_step_limit/.test(value)) {
    return '本地模型连续工具调用已达步数上限，请简化任务或分步执行。'
  }
  if (/local_model_(header_invalid|shard_missing|not_gguf|not_chat_model)/.test(value)) {
    return '本地模型文件损坏、分片缺失或格式不受支持，请在本地模型页重新下载。'
  }
  if (/local_model_tool_unavailable/.test(value)) {
    return '本地模型请求了当前不可用的工具。'
  }
  if (/local_model_image_generation_unsupported/.test(value)) {
    return '当前本地模型不支持图像生成。'
  }
  if (/local_model_(not_downloaded|file_missing)|local_model_not_available/.test(value)) {
    return '本地模型文件不可用。请在本地模型页确认下载完整并重新加载。'
  }
  if (/local_(model|inference|acceleration)_/.test(value)) {
    return '本地模型运行失败。请查看下方错误详情，或在本地模型页检查模型状态与后端设置。'
  }
  if (/timeout|timed out/.test(value)) return HTTP_EXPLANATIONS[408]
  return '请求未能完成。请查看下方错误详情，检查网络、API 地址、密钥和模型设置后重试。'
}

export function parseHttpStatus(error: string, extraStatus?: unknown): number | undefined {
  if (typeof extraStatus === 'number' && extraStatus >= 400 && extraStatus <= 599) return extraStatus
  if (typeof extraStatus === 'string' && /^\d{3}$/.test(extraStatus)) {
    const parsed = Number(extraStatus)
    if (parsed >= 400 && parsed <= 599) return parsed
  }
  const match = error.match(/(?:status code|http)\s*:?[\s-]*(\d{3})/i)
  return match ? Number(match[1]) : undefined
}
