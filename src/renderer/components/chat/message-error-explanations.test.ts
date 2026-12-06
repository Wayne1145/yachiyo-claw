import { describe, expect, it } from 'vitest'
import { explainRequestError, parseHttpStatus } from './message-error-explanations'

describe('message error explanations', () => {
  it('explains common HTTP and provider errors locally', () => {
    expect(explainRequestError('API Error', '', 401)).toContain('API 密钥')
    expect(explainRequestError('API Error', 'insufficient_quota')).toContain('余额')
    expect(explainRequestError('API Error', 'model does not exist')).toContain('模型')
    expect(explainRequestError('local_inference_process_crashed')).toContain('推理进程')
  })

  it('parses status metadata and common error strings', () => {
    expect(parseHttpStatus('API Error: Status Code 503')).toBe(503)
    expect(parseHttpStatus('HTTP 429', '401')).toBe(401)
    expect(parseHttpStatus('unclassified')).toBeUndefined()
  })

  it('explains offline local model runtime errors without blaming cloud network or API keys', () => {
    expect(explainRequestError('local_model_context_exceeded')).toContain('上下文')
    expect(explainRequestError('local_acceleration_backends_unavailable')).toContain('加速后端')
    expect(explainRequestError('local_inference_start_timeout')).toContain('启动超时')
    expect(explainRequestError('local_inference_stalled')).toContain('无输出')
    expect(explainRequestError('local_inference_timeout')).toContain('生成超时')
    expect(explainRequestError('local_model_load_failed')).toContain('加载失败')
    expect(explainRequestError('local_model_thermal_limit')).toContain('温度过高')
    expect(explainRequestError('local_model_agent_step_limit')).toContain('步数上限')
    expect(explainRequestError('local_model_header_invalid')).toContain('损坏')
    expect(explainRequestError('local_model_custom_unknown')).not.toContain('API 密钥')
  })
})
