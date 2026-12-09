/** @vitest-environment jsdom */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fireEvent, render, waitFor } from '@testing-library/react'
import { createRef } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Live2DModelDescriptor } from '@/mobile/live2d-models'
import { computeNextMouthOpen, Live2DStage, type Live2DStageHandle } from './Live2DStage'

const mocks = vi.hoisted(() => ({
  applications: [] as Array<{
    view: HTMLCanvasElement
    ticker: {
      add: ReturnType<typeof vi.fn>
      start: ReturnType<typeof vi.fn>
      stop: ReturnType<typeof vi.fn>
      maxFPS: number
      deltaMS: number
    }
    stage: { addChild: ReturnType<typeof vi.fn> }
    renderer: { resolution: number; resize: ReturnType<typeof vi.fn> }
    render: ReturnType<typeof vi.fn>
    destroy: ReturnType<typeof vi.fn>
  }>,
  resizeCallbacks: [] as Array<() => void>,
  modelFrom: vi.fn(),
  loadLive2DModelBlob: vi.fn(),
  translate: (key: string) => key,
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mocks.translate }),
}))

vi.mock('@pixi/app', () => ({
  Application: class Application {
    view = document.createElement('canvas')
    ticker = { add: vi.fn(), start: vi.fn(), stop: vi.fn(), maxFPS: 0, deltaMS: 16.67 }
    stage = { addChild: vi.fn() }
    renderer = { resolution: 1, resize: vi.fn() }
    render = vi.fn()
    destroy = vi.fn()

    constructor() {
      mocks.applications.push(this)
    }
  },
}))

vi.mock('@pixi/core', () => ({ ShaderSystem: class ShaderSystem {} }))
vi.mock('@pixi/extensions', () => ({ extensions: { add: vi.fn() } }))
vi.mock('@pixi/ticker', () => ({ Ticker: class Ticker {}, TickerPlugin: {} }))
vi.mock('@pixi/unsafe-eval', () => ({ install: vi.fn() }))
vi.mock('pixi-live2d-display/cubism4', () => ({
  Live2DModel: { from: mocks.modelFrom, registerTicker: vi.fn() },
  MotionPriority: { NORMAL: 2, FORCE: 3 },
  ZipLoader: {},
}))
vi.mock('@/mobile/live2d-models', () => ({
  STORED_LIVE2D_PROTOCOL: 'stored-live2d://',
  loadLive2DModelBlob: mocks.loadLive2DModelBlob,
}))
vi.mock('@/mobile/live2d-performance', () => ({
  describeLive2DMocFormat: (version: number) => `MOC ${version}`,
  probeLive2DMocFormat: async () => undefined,
  getLive2DMaxFps: () => 60,
  getLive2DResolution: () => 1,
  resolveLive2DAssetUrl: (path: string) => path,
}))
vi.mock('@/variables', () => ({ CHATBOX_BUILD_PLATFORM: 'android' }))

const descriptor = {
  id: 'lifecycle-model',
  name: 'Lifecycle Model',
  source: 'lifecycle.model3.json',
  actions: [],
  builtIn: true,
} as Live2DModelDescriptor

function createModel() {
  return {
    width: 400,
    height: 800,
    scale: { x: 1, y: 1, set: vi.fn() },
    anchor: { set: vi.fn() },
    position: { set: vi.fn() },
    internalModel: { coreModel: { setParameterValueById: vi.fn(), addParameterValueById: vi.fn() } },
    expression: vi.fn().mockResolvedValue(true),
    motion: vi.fn().mockResolvedValue(true),
    update: vi.fn(),
    hitTest: vi.fn((): string[] => []),
    getBounds: vi.fn(() => ({ x: 0, y: 0, width: 400, height: 800 })),
    destroy: vi.fn(),
  }
}

function setDocumentVisibility(value: DocumentVisibilityState) {
  Object.defineProperty(document, 'hidden', { configurable: true, value: value === 'hidden' })
  Object.defineProperty(document, 'visibilityState', { configurable: true, value })
  document.dispatchEvent(new Event('visibilitychange'))
}

describe('Live2DStage lifecycle', () => {
  it('loads and releases its canvas without the newer replaceChildren DOM API', async () => {
    const unsupported = vi.spyOn(Element.prototype, 'replaceChildren').mockImplementation(() => {
      throw new Error('Unavailable in WebView 83')
    })
    try {
      const { container, rerender, unmount } = render(<Live2DStage model={descriptor} />)
      await waitFor(
        () => expect(container.querySelector('.yachiyo-live2d-stage')?.getAttribute('data-ready')).toBe('true'),
        { timeout: 5000 }
      )
      rerender(<Live2DStage model={descriptor} activity="inactive" />)
      expect(container.querySelector('canvas')).toBeNull()
      unmount()
      expect(unsupported).not.toHaveBeenCalled()
    } finally {
      unsupported.mockRestore()
    }
  })

  beforeEach(() => {
    mocks.applications.length = 0
    mocks.resizeCallbacks.length = 0
    mocks.modelFrom.mockReset()
    mocks.modelFrom.mockImplementation(async () => createModel())
    mocks.loadLive2DModelBlob.mockReset()
    Object.defineProperty(window, 'Live2DCubismCore', { configurable: true, value: {} })
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      value: vi.fn(() => ({
        MAX_RENDERBUFFER_SIZE: 0x84e8,
        MAX_TEXTURE_SIZE: 0x0d33,
        getParameter: vi.fn(() => 4096),
        getExtension: vi.fn(() => ({ loseContext: vi.fn() })),
      })),
    })
    vi.stubGlobal(
      'ResizeObserver',
      class ResizeObserver {
        private cb: () => void
        constructor(cb: () => void) {
          this.cb = cb
        }
        observe() {
          mocks.resizeCallbacks.push(this.cb)
        }
        disconnect() {}
      }
    )
    setDocumentVisibility('visible')
  })

  it('defers the first preview, keeps an active frame, and rebuilds only after becoming active again', async () => {
    const ref = createRef<Live2DStageHandle>()
    const { container, rerender, unmount } = render(<Live2DStage ref={ref} model={descriptor} activity="preview" />)

    expect(mocks.applications).toHaveLength(0)
    expect(container.querySelector('.yachiyo-live2d-stage')?.getAttribute('data-ready')).toBe('false')
    rerender(<Live2DStage ref={ref} model={descriptor} activity="active" />)

    await waitFor(() => expect(mocks.applications).toHaveLength(1), { timeout: 5000 })
    await waitFor(
      () => expect(container.querySelector('.yachiyo-live2d-stage')?.getAttribute('data-ready')).toBe('true'),
      { timeout: 5000 }
    )
    const first = mocks.applications[0]
    expect(first.ticker.start).toHaveBeenCalled()
    expect(container.querySelector('.yachiyo-live2d-stage')?.getAttribute('data-yachiyo-tab-swipe')).toBeNull()

    rerender(<Live2DStage ref={ref} model={descriptor} activity="active" editMode />)
    expect(container.querySelector('.yachiyo-live2d-stage')?.getAttribute('data-yachiyo-tab-swipe')).toBe('block')

    rerender(<Live2DStage ref={ref} model={descriptor} activity="preview" />)
    expect(first.ticker.stop).toHaveBeenCalled()
    expect(first.destroy).not.toHaveBeenCalled()
    expect(container.querySelector('canvas')).toBe(first.view)

    rerender(<Live2DStage ref={ref} model={descriptor} activity="active" />)
    expect(first.ticker.start).toHaveBeenCalledTimes(2)
    setDocumentVisibility('hidden')
    expect(first.ticker.stop).toHaveBeenCalledTimes(2)
    setDocumentVisibility('visible')
    expect(first.ticker.start).toHaveBeenCalledTimes(3)

    rerender(<Live2DStage ref={ref} model={descriptor} activity="inactive" />)
    await waitFor(() => expect(first.destroy).toHaveBeenCalledTimes(1))
    expect(container.querySelector('canvas')).toBeNull()

    rerender(<Live2DStage ref={ref} model={descriptor} activity="preview" />)
    expect(mocks.applications).toHaveLength(1)
    expect(container.querySelector('canvas')).toBeNull()

    rerender(<Live2DStage ref={ref} model={descriptor} activity="active" />)
    await waitFor(() => expect(mocks.applications).toHaveLength(2))
    const second = mocks.applications[1]
    unmount()
    expect(second.destroy).toHaveBeenCalledTimes(1)
  })

  it('destroys an application only once when unmounted during model loading', async () => {
    const model = createModel()
    let resolveModel: ((value: typeof model) => void) | undefined
    mocks.modelFrom.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveModel = resolve
      })
    )

    const { unmount } = render(<Live2DStage model={descriptor} />)
    await waitFor(() => expect(mocks.applications).toHaveLength(1), { timeout: 5000 })
    const application = mocks.applications[0]
    unmount()
    expect(application.destroy).toHaveBeenCalledTimes(1)

    resolveModel?.(model)
    await waitFor(() => expect(model.destroy).toHaveBeenCalledTimes(1))
    expect(model.destroy).toHaveBeenCalledWith({ children: true, texture: true, baseTexture: true })
    expect(application.destroy).toHaveBeenCalledTimes(1)
  })

  it('keeps React error UI separate from the Pixi canvas host during deactivation', async () => {
    mocks.modelFrom.mockRejectedValue(new Error('model_load_failed'))
    const { container, rerender } = render(<Live2DStage model={descriptor} activity="active" />)

    await waitFor(() => expect(container.querySelector('.yachiyo-live2d-error-panel')).not.toBeNull(), {
      timeout: 5000,
    })
    const canvasHost = container.querySelector('.yachiyo-live2d-canvas-host')
    expect(canvasHost).not.toBeNull()
    expect(canvasHost?.querySelector('.yachiyo-live2d-error-panel')).toBeNull()

    expect(() => rerender(<Live2DStage model={descriptor} activity="inactive" />)).not.toThrow()
    await waitFor(() => expect(container.querySelector('.yachiyo-live2d-error-panel')).toBeNull())
  })

  it('does not rebuild Pixi/Live2D when inline onReady or onRenderInfo callbacks change across rerenders', async () => {
    const onReady1 = vi.fn()
    const onRenderInfo1 = vi.fn()
    const { rerender, unmount } = render(
      <Live2DStage model={descriptor} activity="active" onReady={onReady1} onRenderInfo={onRenderInfo1} />
    )

    await waitFor(() => expect(mocks.applications).toHaveLength(1), { timeout: 5000 })
    await waitFor(() => expect(onReady1).toHaveBeenCalledTimes(1), { timeout: 5000 })
    expect(mocks.modelFrom).toHaveBeenCalledTimes(1)

    const onReady2 = vi.fn()
    const onRenderInfo2 = vi.fn()
    rerender(<Live2DStage model={descriptor} activity="active" onReady={onReady2} onRenderInfo={onRenderInfo2} />)

    expect(mocks.applications).toHaveLength(1)
    expect(mocks.applications[0].destroy).not.toHaveBeenCalled()
    expect(mocks.modelFrom).toHaveBeenCalledTimes(1)

    unmount()
    expect(mocks.applications[0].destroy).toHaveBeenCalledTimes(1)
  })

  it('disables Pixi shared-ticker autoUpdate and recovers cleanly across webglcontextlost/restored', async () => {
    const { container, unmount } = render(<Live2DStage model={descriptor} activity="active" mood="thinking" />)

    await waitFor(() => expect(mocks.applications).toHaveLength(1), { timeout: 5000 })
    await waitFor(() => expect(container.querySelector('.yachiyo-live2d-stage')?.getAttribute('data-ready')).toBe('true'))
    expect(mocks.modelFrom).toHaveBeenCalledWith('lifecycle.model3.json', { autoInteract: false, autoUpdate: false })
    expect(container.querySelector('.yachiyo-live2d-stage')?.getAttribute('data-mood')).toBe('thinking')

    const first = mocks.applications[0]
    const lostEvent = new Event('webglcontextlost', { cancelable: true })
    first.view.dispatchEvent(lostEvent)
    expect(lostEvent.defaultPrevented).toBe(true)
    expect(first.ticker.stop).toHaveBeenCalled()

    first.view.dispatchEvent(new Event('webglcontextrestored'))
    await waitFor(() => expect(mocks.applications).toHaveLength(2), { timeout: 5000 })
    await waitFor(() => expect(container.querySelector('.yachiyo-live2d-stage')?.getAttribute('data-ready')).toBe('true'))

    unmount()
    expect(mocks.applications[1].destroy).toHaveBeenCalledTimes(1)
  })

  it('triggers playful tap reaction and visual ripple on head tap when not in edit mode', async () => {
    const model = createModel()
    model.hitTest.mockReturnValue(['Head'])
    mocks.modelFrom.mockResolvedValueOnce(model)
    const interactiveModel: Live2DModelDescriptor = {
      ...descriptor,
      actions: [
        { token: 'zhongxin', kind: 'expression', expressionName: 'zhongxin' },
        { token: 'xiaomimi', kind: 'expression', expressionName: 'xiaomimi' },
      ],
    }
    const onTapReaction = vi.fn()
    const { container } = render(
      <Live2DStage model={interactiveModel} activity="active" onTapReaction={onTapReaction} />
    )
    await waitFor(() => expect(container.querySelector('.yachiyo-live2d-stage')?.getAttribute('data-ready')).toBe('true'))

    const stage = container.querySelector('.yachiyo-live2d-stage') as HTMLElement
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 400,
      bottom: 800,
      width: 400,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    const down = new Event('pointerdown', { bubbles: true, cancelable: true })
    Object.assign(down, { pointerId: 1, button: 0, isPrimary: true, clientX: 200, clientY: 160 })
    fireEvent(stage, down)

    const up = new Event('pointerup', { bubbles: true, cancelable: true })
    Object.assign(up, { pointerId: 1, button: 0, isPrimary: true, clientX: 202, clientY: 161 })
    fireEvent(stage, up)

    await waitFor(() => expect(onTapReaction).toHaveBeenCalled())
    expect(onTapReaction.mock.calls[0][0].zone).toBe('head')
    expect(model.expression).toHaveBeenCalledWith('xiaomimi')
    expect(container.querySelector('.yachiyo-live2d-tap-ripple')).not.toBeNull()
  })

  it('mints a fresh blob URL on every stored ZIP model reload and revokes cleanly', async () => {
    const zipBlob = new Blob(['zip-bytes'], { type: 'application/zip' })
    mocks.loadLive2DModelBlob.mockResolvedValue(zipBlob)
    let urlCounter = 0
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:live2d-${++urlCounter}`)
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    try {
      const storedModel: Live2DModelDescriptor = {
        id: 'custom-zip',
        name: 'Custom Zip',
        source: 'stored-live2d://custom-zip',
        blobKey: 'model:custom-zip',
        actions: [],
        builtIn: false,
      }
      const { rerender, unmount } = render(<Live2DStage model={storedModel} activity="active" />)
      await waitFor(() => expect(mocks.modelFrom).toHaveBeenCalledTimes(1))
      expect(mocks.modelFrom).toHaveBeenLastCalledWith('zip://blob:live2d-1', { autoInteract: false, autoUpdate: false })

      rerender(<Live2DStage model={storedModel} activity="inactive" />)
      expect(revokeUrlSpy).toHaveBeenCalledWith('blob:live2d-1')

      rerender(<Live2DStage model={storedModel} activity="active" />)
      await waitFor(() => expect(mocks.modelFrom).toHaveBeenCalledTimes(2))
      expect(mocks.modelFrom).toHaveBeenLastCalledWith('zip://blob:live2d-2', { autoInteract: false, autoUpdate: false })

      unmount()
      expect(revokeUrlSpy).toHaveBeenCalledWith('blob:live2d-2')
    } finally {
      createUrlSpy.mockRestore()
      revokeUrlSpy.mockRestore()
    }
  })

  it('throttles FPS on lowPower, redraws immediately after ResizeObserver, and replays queued actions on resume', async () => {
    const model = createModel()
    mocks.modelFrom.mockResolvedValueOnce(model)
    const ref = createRef<Live2DStageHandle>()
    const { rerender } = render(<Live2DStage ref={ref} model={descriptor} activity="active" lowPower={false} />)
    await waitFor(() => expect(mocks.applications).toHaveLength(1))
    const app = mocks.applications[0]
    expect(app.ticker.maxFPS).toBe(60)

    rerender(<Live2DStage ref={ref} model={descriptor} activity="active" lowPower />)
    expect(app.ticker.maxFPS).toBe(15)

    // Resize during preview/keyboard must trigger an immediate redraw so WebGL never blanks out.
    rerender(<Live2DStage ref={ref} model={descriptor} activity="preview" lowPower />)
    mocks.resizeCallbacks[0]?.()
    expect(app.renderer.resize).toHaveBeenCalled()
    expect(app.render).toHaveBeenCalled()

    // Action performed while paused is queued and replayed once active returns.
    await ref.current?.perform({ token: 'xiaomimi', kind: 'expression', expressionName: 'xiaomimi' })
    expect(model.expression).not.toHaveBeenCalled()

    rerender(<Live2DStage ref={ref} model={descriptor} activity="active" lowPower={false} />)
    await waitFor(() => expect(model.expression).toHaveBeenCalledWith('xiaomimi'))
    expect(app.ticker.maxFPS).toBe(60)
  })

  it('reads motionManager.lipSyncIds without overwriting mouth when idle and rejects oversized textures (L2D-TEX-002)', async () => {
    const setParam = vi.fn()
    const addParam = vi.fn()
    const listeners = new Map<string, () => void>()
    const origFocus = vi.fn()
    const richModel = {
      ...createModel(),
      internalModel: {
        coreModel: { setParameterValueById: setParam, addParameterValueById: addParam },
        motionManager: { lipSyncIds: ['ParamCustomMouth'] },
        updateFocus: origFocus,
        on: (event: string, fn: () => void) => listeners.set(event, fn),
        off: (event: string) => listeners.delete(event),
      },
    }
    mocks.modelFrom.mockResolvedValueOnce(richModel)

    const { rerender, unmount } = render(<Live2DStage model={descriptor} activity="active" speaking={false} mood="thinking" />)
    await waitFor(() => expect(listeners.has('beforeModelUpdate')).toBe(true))

    // When idle, beforeModelUpdate must NOT force-close the mouth parameter.
    listeners.get('beforeModelUpdate')?.()
    expect(setParam).not.toHaveBeenCalled()

    // Pre-physics tilt runs inside wrapped updateFocus (before physics.evaluate).
    richModel.internalModel.updateFocus()
    expect(origFocus).toHaveBeenCalledTimes(1)
    expect(addParam).toHaveBeenCalledWith('ParamAngleZ', expect.any(Number))

    // When speaking, writes to motionManager.lipSyncIds ('ParamCustomMouth').
    rerender(<Live2DStage model={descriptor} activity="active" speaking mood="speaking" />)
    listeners.get('beforeModelUpdate')?.()
    expect(setParam).toHaveBeenCalledWith('ParamCustomMouth', expect.any(Number))
    unmount()

    // Oversized texture exceeding MAX_TEXTURE_SIZE surfaces L2D-TEX-002 cleanly.
    mocks.modelFrom.mockResolvedValue({
      ...createModel(),
      textures: [{ baseTexture: { realWidth: 8192, realHeight: 8192 } }],
    })
    const { container } = render(<Live2DStage model={descriptor} activity="active" />)
    await waitFor(() =>
      expect(container.querySelector('.yachiyo-live2d-error-panel')?.getAttribute('data-code')).toBe('L2D-TEX-002')
    )
  })

  it('suppresses ParamMouthForm +0.22 smile bias during sad/angry expressions and invokes onExpressionReset after tap relax', async () => {
    const setParam = vi.fn()
    const addParam = vi.fn()
    const listeners = new Map<string, () => void>()
    const sadModel = {
      ...createModel(),
      internalModel: {
        coreModel: { setParameterValueById: setParam, addParameterValueById: addParam },
        motionManager: { lipSyncIds: ['ParamMouthOpenY'] },
        on: (event: string, fn: () => void) => listeners.set(event, fn),
        off: (event: string) => listeners.delete(event),
      },
    }
    mocks.modelFrom.mockResolvedValueOnce(sadModel)
    const { rerender, unmount } = render(
      <Live2DStage
        model={descriptor}
        activity="active"
        speaking
        audioLevel={0.8}
        activeExpressionToken="yanlei"
      />
    )
    await waitFor(() => expect(listeners.has('beforeModelUpdate')).toBe(true))
    listeners.get('beforeModelUpdate')?.()
    expect(setParam).toHaveBeenCalledWith('ParamMouthOpenY', expect.any(Number))
    expect(addParam).not.toHaveBeenCalledWith('ParamMouthForm', 0.22)

    // Switching back to neutral restores natural talking mouth form bias.
    rerender(
      <Live2DStage
        model={descriptor}
        activity="active"
        speaking
        audioLevel={0.8}
        activeExpressionToken="zhongxin"
      />
    )
    listeners.get('beforeModelUpdate')?.()
    expect(addParam).toHaveBeenCalledWith('ParamMouthForm', 0.22)
    unmount()
  })

  it('guards missing ResizeObserver and catches WebGL resize/ticker errors cleanly', async () => {
    const origRO = globalThis.ResizeObserver
    vi.stubGlobal('ResizeObserver', undefined)
    try {
      const model = createModel()
      model.update.mockImplementationOnce(() => {
        throw new Error('transient_cubism_error')
      })
      mocks.modelFrom.mockResolvedValueOnce(model)
      const { container, unmount } = render(<Live2DStage model={descriptor} activity="active" />)
      await waitFor(() => expect(container.querySelector('.yachiyo-live2d-stage')?.getAttribute('data-ready')).toBe('true'))
      const tickCallback = mocks.applications[0].ticker.add.mock.calls[0]?.[0] as (() => void) | undefined
      expect(() => tickCallback?.()).not.toThrow()
      unmount()
    } finally {
      vi.stubGlobal('ResizeObserver', origRO)
    }
  })

  it('enforces consecutive context recovery limit cleanly across webglcontextrestored without off-by-one bypass', async () => {
    const { container } = render(<Live2DStage model={descriptor} activity="active" />)
    await waitFor(() => expect(mocks.applications).toHaveLength(1))

    // 3 consecutive context restores succeed; the 4th hits L2D-CTX-001.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const current = mocks.applications[attempt - 1]
      current.view.dispatchEvent(new Event('webglcontextrestored'))
      await waitFor(() => expect(mocks.applications).toHaveLength(attempt + 1), { timeout: 5000 })
    }
    mocks.applications[3].view.dispatchEvent(new Event('webglcontextrestored'))
    await waitFor(() =>
      expect(container.querySelector('.yachiyo-live2d-error-panel')?.getAttribute('data-code')).toBe('L2D-CTX-001')
    )
  })

  it('closes mouth during real RMS pauses (audioLevel=0), supports imperative setAudioLevel, never rewinds elapsedTime, releases WebGL context, and paints preview frames', async () => {
    const setParam = vi.fn()
    const listeners = new Map<string, () => void>()
    const loseContextSpy = vi.fn()
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      value: vi.fn(() => ({
        MAX_RENDERBUFFER_SIZE: 0x84e8,
        MAX_TEXTURE_SIZE: 0x0d33,
        getParameter: vi.fn(() => 4096),
        getExtension: vi.fn(() => ({ loseContext: loseContextSpy })),
      })),
    })

    const timedModel = {
      ...createModel(),
      elapsedTime: 999_999,
      internalModel: {
        coreModel: { setParameterValueById: setParam, addParameterValueById: vi.fn() },
        motionManager: { lipSyncIds: ['ParamMouthOpenY'] },
        on: (event: string, fn: () => void) => listeners.set(event, fn),
        off: (event: string) => listeners.delete(event),
      },
    }
    mocks.modelFrom.mockResolvedValueOnce(timedModel)

    const ref = createRef<Live2DStageHandle>()
    // Real RMS source at breathing pause (audioLevel = 0): closes mouth to 0 instead of synthetic wave.
    const { rerender, unmount } = render(
      <Live2DStage ref={ref} model={descriptor} activity="active" speaking audioLevel={0} />
    )
    await waitFor(() => expect(listeners.has('beforeModelUpdate')).toBe(true))
    listeners.get('beforeModelUpdate')?.()
    expect(setParam).toHaveBeenCalledWith('ParamMouthOpenY', 0)

    // Imperative setAudioLevel drives mouth open directly without a React rerender.
    ref.current?.setAudioLevel(0.75)
    listeners.get('beforeModelUpdate')?.()
    const peakValue = setParam.mock.calls.at(-1)?.[1] as number
    expect(peakValue).toBeGreaterThan(0.2)

    // Back to real RMS pause (imperative 0): decays toward closed instead of synthetic wave.
    ref.current?.setAudioLevel(0)
    listeners.get('beforeModelUpdate')?.()
    const pausedValue = setParam.mock.calls.at(-1)?.[1] as number
    expect(pausedValue).toBeLessThan(peakValue)

    // No RMS source (audioLevel = undefined, e.g. Android system TTS): falls back to synthetic wave.
    setParam.mockClear()
    ref.current?.setAudioLevel(undefined)
    listeners.get('beforeModelUpdate')?.()
    const syntheticValue = setParam.mock.calls.at(-1)?.[1] as number
    expect(syntheticValue).toBeGreaterThan(0.05)

    // Pause and resume ticker: must NOT rewind Live2DModel.elapsedTime backwards.
    rerender(<Live2DStage ref={ref} model={descriptor} activity="preview" speaking={false} />)
    rerender(<Live2DStage ref={ref} model={descriptor} activity="active" speaking={false} />)
    const tickCallback = mocks.applications[0].ticker.add.mock.calls[0]?.[0] as (() => void) | undefined
    tickCallback?.()
    expect(timedModel.elapsedTime).toBe(999_999)

    // Rebuilding quality while in preview paints 1 initial frame behind transparent sheet and releases old WebGL context.
    const previewModel = createModel()
    mocks.modelFrom.mockResolvedValueOnce(previewModel)
    loseContextSpy.mockClear()
    rerender(<Live2DStage ref={ref} model={descriptor} activity="preview" quality="performance" speaking={false} />)
    await waitFor(() => expect(mocks.applications).toHaveLength(2))
    expect(loseContextSpy).toHaveBeenCalled()
    expect(previewModel.update).toHaveBeenCalledWith(16.67)
    expect(mocks.applications[1].render).toHaveBeenCalled()

    unmount()
  })

  it('performs 120Hz focal-point pinch with zero mid-gesture React rerenders, ignores stale transform props, caches natural size, and clears lostpointercapture ghosts', async () => {
    const model = {
      ...createModel(),
      internalModel: {
        originalWidth: 400,
        originalHeight: 800,
        coreModel: { setParameterValueById: vi.fn(), addParameterValueById: vi.fn() },
      },
    }
    mocks.modelFrom.mockResolvedValueOnce(model)

    const rafQueue: FrameRequestCallback[] = []
    const origRaf = globalThis.requestAnimationFrame
    const origCancelRaf = globalThis.cancelAnimationFrame
    vi.stubGlobal(
      'requestAnimationFrame',
      vi.fn((cb: FrameRequestCallback) => {
        rafQueue.push(cb)
        return rafQueue.length
      })
    )
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', { configurable: true, value: vi.fn() })
    Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: vi.fn(() => true) })
    Object.defineProperty(HTMLElement.prototype, 'releasePointerCapture', { configurable: true, value: vi.fn() })

    try {
      const ref = createRef<Live2DStageHandle>()
      const onTransformChange = vi.fn()
      const onLiveScaleChange = vi.fn()
      const { container, rerender } = render(
        <Live2DStage
          ref={ref}
          model={descriptor}
          activity="active"
          editMode
          transform={{ offsetX: 0, offsetY: 0, scale: 1 }}
          onTransformChange={onTransformChange}
          onLiveScaleChange={onLiveScaleChange}
        />
      )
      await waitFor(() => expect(container.querySelector('.yachiyo-live2d-stage')?.getAttribute('data-ready')).toBe('true'))

      const stage = container.querySelector('.yachiyo-live2d-stage') as HTMLElement
      const host = container.querySelector('.yachiyo-live2d-canvas-host') as HTMLElement
      const canvas = mocks.applications[0].view
      expect(stage.style.touchAction).toBe('none')
      expect(host.style.touchAction).toBe('none')
      expect(canvas.style.touchAction).toBe('none')

      // Non-passive touchstart/touchmove listeners prevent Android WebView native pinch takeover (pointercancel).
      const touchStart = new Event('touchstart', { bubbles: true, cancelable: true })
      const touchMove = new Event('touchmove', { bubbles: true, cancelable: true })
      stage.dispatchEvent(touchStart)
      stage.dispatchEvent(touchMove)
      expect(touchStart.defaultPrevented).toBe(true)
      expect(touchMove.defaultPrevented).toBe(true)

      Object.defineProperty(host, 'clientWidth', { configurable: true, value: 400 })
      Object.defineProperty(host, 'clientHeight', { configurable: true, value: 800 })
      mocks.resizeCallbacks[0]?.()
      vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
        left: 0,
        top: 0,
        right: 400,
        bottom: 800,
        width: 400,
        height: 800,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      })

      const firePointer = (type: string, detail: Record<string, unknown>) => {
        const evt = new Event(type, { bubbles: true, cancelable: true })
        Object.assign(evt, detail)
        fireEvent(stage, evt)
      }

      // Two fingers placed at y=160 (focalY = -0.3) separated by 100px: (150,160) & (250,160)
      firePointer('pointerdown', { pointerId: 1, button: 0, isPrimary: true, clientX: 150, clientY: 160 })
      firePointer('pointerdown', { pointerId: 2, button: 0, isPrimary: false, clientX: 250, clientY: 160 })

      // Rapid pinch expansion to 200px distance across multiple pointermoves before next rAF
      firePointer('pointermove', { pointerId: 1, clientX: 120, clientY: 160 })
      firePointer('pointermove', { pointerId: 2, clientX: 280, clientY: 160 })
      firePointer('pointermove', { pointerId: 1, clientX: 100, clientY: 160 })
      firePointer('pointermove', { pointerId: 2, clientX: 300, clientY: 160 })

      // Zero React onTransformChange spam during gesture; only 1 rAF queued for 4 pointermoves!
      expect(onTransformChange).not.toHaveBeenCalled()
      expect(rafQueue).toHaveLength(1)

      // Stale parent transform prop arriving mid-gesture MUST NOT bounce transformRef back to 1.0!
      rerender(
        <Live2DStage
          ref={ref}
          model={descriptor}
          activity="active"
          editMode
          transform={{ offsetX: 0, offsetY: 0, scale: 1 }}
          onTransformChange={onTransformChange}
          onLiveScaleChange={onLiveScaleChange}
        />
      )
      expect(ref.current?.getTransform().scale).toBeCloseTo(2, 2)
      expect(ref.current?.getTransform().offsetY).toBeCloseTo(0.3, 2)

      // Flush single rAF -> updates live scale pill callback
      rafQueue.shift()?.(16)
      expect(onLiveScaleChange).toHaveBeenLastCalledWith(2)

      // Lost pointer capture removes pointer 2 cleanly without leaving a ghost touch point
      firePointer('lostpointercapture', { pointerId: 2 })
      expect(onTransformChange).not.toHaveBeenCalled()

      // Lifting final finger commits exact focal-anchored transform ONCE
      firePointer('pointerup', { pointerId: 1, clientX: 100, clientY: 160 })
      expect(onTransformChange).toHaveBeenCalledTimes(1)
      expect(onTransformChange.mock.calls[0][0].scale).toBeCloseTo(2, 2)
      expect(onTransformChange.mock.calls[0][0].offsetY).toBeCloseTo(0.3, 2)
    } finally {
      vi.stubGlobal('requestAnimationFrame', origRaf)
      vi.stubGlobal('cancelAnimationFrame', origCancelRaf)
    }
  })

  it('runs a bounded 30fps preview animation window for expression, reset, and motion in preview mode, then auto-stops ticker', async () => {
    const model = createModel()
    mocks.modelFrom.mockResolvedValueOnce(model)
    const ref = createRef<Live2DStageHandle>()
    const { rerender, unmount } = render(<Live2DStage ref={ref} model={descriptor} activity="active" />)
    await waitFor(() => expect(mocks.applications).toHaveLength(1))
    const app = mocks.applications[0]

    rerender(<Live2DStage ref={ref} model={descriptor} activity="preview" />)
    app.ticker.start.mockClear()
    app.ticker.stop.mockClear()

    vi.useFakeTimers()
    try {
      await ref.current?.perform(
        { token: 'xiaomimi', kind: 'expression', expressionName: 'xiaomimi' },
        { allowPreview: true }
      )
      expect(model.expression).toHaveBeenCalledWith('xiaomimi')
      expect(app.ticker.maxFPS).toBe(30)
      expect(app.ticker.start).toHaveBeenCalledTimes(1)
      expect(app.ticker.stop).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1550)
      expect(app.ticker.stop).toHaveBeenCalledTimes(1)
      expect(app.ticker.maxFPS).toBe(60)

      // Motions are also allowed in Settings preview and auto-stop after 2000ms.
      app.ticker.start.mockClear()
      app.ticker.stop.mockClear()
      await ref.current?.perform(
        { token: 'wave', kind: 'motion', motionGroup: 'Tap', motionIndex: 0 },
        { allowPreview: true }
      )
      expect(model.motion).toHaveBeenCalledWith('Tap', 0, 3)
      expect(app.ticker.start).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(2050)
      expect(app.ticker.stop).toHaveBeenCalledTimes(1)

      // Reset expression in Settings preview also runs the 30fps preview window.
      app.ticker.start.mockClear()
      app.ticker.stop.mockClear()
      await ref.current?.resetExpression({ allowPreview: true })
      expect(app.ticker.start).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1550)
      expect(app.ticker.stop).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
    unmount()
  })

  it('captures live displayTransform when grabbed mid-preset animation and springs back after rubber-band overscroll', async () => {
    const model = createModel()
    mocks.modelFrom.mockResolvedValueOnce(model)
    Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', { configurable: true, value: vi.fn() })
    Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: vi.fn(() => true) })
    Object.defineProperty(HTMLElement.prototype, 'releasePointerCapture', { configurable: true, value: vi.fn() })

    const ref = createRef<Live2DStageHandle>()
    const onTransformChange = vi.fn()
    const { container } = render(
      <Live2DStage
        ref={ref}
        model={descriptor}
        activity="active"
        editMode
        transform={{ offsetX: 0, offsetY: 0, scale: 1 }}
        onTransformChange={onTransformChange}
      />
    )
    await waitFor(() => expect(container.querySelector('.yachiyo-live2d-stage')?.getAttribute('data-ready')).toBe('true'))
    const stage = container.querySelector('.yachiyo-live2d-stage') as HTMLElement
    const host = container.querySelector('.yachiyo-live2d-canvas-host') as HTMLElement
    Object.defineProperty(host, 'clientWidth', { configurable: true, value: 400 })
    Object.defineProperty(host, 'clientHeight', { configurable: true, value: 800 })
    mocks.resizeCallbacks[0]?.()
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 400,
      bottom: 800,
      width: 400,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    // Start animated closeup preset, run a single 16.67ms tick so displayTransform is mid-flight (< 2.35).
    ref.current?.setTransform({ offsetX: 0, offsetY: 0.56, scale: 2.35 }, { animate: true })
    const tick = mocks.applications[0].ticker.add.mock.calls[0]?.[0] as (() => void) | undefined
    tick?.()

    const down = new Event('pointerdown', { bubbles: true, cancelable: true })
    Object.assign(down, { pointerId: 9, button: 0, isPrimary: true, clientX: 200, clientY: 400 })
    fireEvent(stage, down)
    // Must grab from mid-flight visual scale rather than teleporting to target 2.35.
    expect(ref.current?.getTransform().scale).toBeGreaterThan(1.05)
    expect(ref.current?.getTransform().scale).toBeLessThan(2.0)

    // Pull far beyond right edge -> overscroll rubber-band applies during drag, settles to legal clamp on pointerup.
    const moveFar = new Event('pointermove', { bubbles: true, cancelable: true })
    Object.assign(moveFar, { pointerId: 9, clientX: 2200, clientY: 400 })
    fireEvent(stage, moveFar)
    const pulledX = ref.current?.getTransform().offsetX ?? 0

    const up = new Event('pointerup', { bubbles: true, cancelable: true })
    Object.assign(up, { pointerId: 9, clientX: 2200, clientY: 400 })
    fireEvent(stage, up)
    expect(onTransformChange).toHaveBeenCalledTimes(1)
    expect(onTransformChange.mock.calls[0][0].offsetX).toBeLessThan(pulledX)
  })

  it('locks full-bleed position:absolute geometry, high-specificity touch-action:none, top-left PiP, and zero persistent expression HUD in interactive-layout.css', () => {
    const css = readFileSync(resolve(__dirname, 'interactive-layout.css'), 'utf8')
    const extractBlock = (selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`))
      return match?.[1] ?? ''
    }

    const stageBlock = extractBlock('.yachiyo-live2d-stage')
    expect(stageBlock).toMatch(/position\s*:\s*absolute\b/)
    expect(stageBlock).toMatch(/top\s*:\s*0\b/)
    expect(stageBlock).toMatch(/right\s*:\s*0\b/)
    expect(stageBlock).toMatch(/bottom\s*:\s*0\b/)
    expect(stageBlock).toMatch(/left\s*:\s*0\b/)
    expect(stageBlock).toMatch(/overflow\s*:\s*hidden\b/)
    const stageZ = Number(stageBlock.match(/z-index\s*:\s*(\d+)/)?.[1] ?? 0)
    expect(stageZ).toBeGreaterThanOrEqual(1)

    const hostBlock = extractBlock('.yachiyo-live2d-canvas-host')
    expect(hostBlock).toMatch(/position\s*:\s*absolute\b/)
    expect(hostBlock).toMatch(/top\s*:\s*0\b/)
    expect(hostBlock).toMatch(/right\s*:\s*0\b/)
    expect(hostBlock).toMatch(/bottom\s*:\s*0\b/)
    expect(hostBlock).toMatch(/left\s*:\s*0\b/)

    // Guard companion interactive surfaces, high-specificity touch-action lock, top-left PiP, and top notice toast.
    expect(css).toContain('.yachiyo-live2d-stage[data-ready="false"][data-error="false"]::after')
    expect(css).toContain('@keyframes yachiyo-live2d-loading')
    expect(css).toContain('.yachiyo-main-tab-page .yachiyo-interactive-scene .yachiyo-live2d-stage[data-editing="true"] *')
    expect(css).toContain('.yachiyo-main-tab-page .yachiyo-interactive-scene .yachiyo-camera-preview *')
    expect(css).not.toContain('.yachiyo-live2d-action-hud')
    expect(extractBlock('.yachiyo-live2d-error-panel')).toMatch(/display\s*:\s*grid\b/)
    expect(extractBlock('html[data-yachiyo-appearance="moon-paper"] .yachiyo-live2d-error-panel')).toMatch(
      /backdrop-filter\s*:\s*none\b/
    )
    const pipBlock = extractBlock('.yachiyo-camera-preview')
    expect(pipBlock).toMatch(/position\s*:\s*absolute\b/)
    expect(pipBlock).toMatch(/right\s*:\s*auto\b/)
    const noticeBlock = extractBlock('.yachiyo-interactive-notice')
    expect(noticeBlock).toMatch(/position\s*:\s*absolute\b/)
    expect(noticeBlock).toMatch(/bottom\s*:\s*auto\b/)
    expect(extractBlock('.yachiyo-live-transcript')).toMatch(/position\s*:\s*absolute\b/)
    expect(extractBlock('.yachiyo-live2d-picker')).toMatch(/display\s*:\s*grid\b/)

    // Cr83, zero-!important, and zero-hardcoded-flow-blue discipline guard for interactive-layout.css.
    expect(css).not.toContain('!important')
    expect(css).not.toMatch(/(^|[;{\s])inset\s*:/m)
    expect(css).not.toMatch(/:(?:is|where)\(/)
    expect(css).not.toMatch(/rgba\(\s*0,\s*122,\s*255/)
  })

  it('normalizes lip-sync decay and attack across 15fps lowPower and 60fps frames via deltaMS', () => {
    // 1 frame at 15fps (66.68ms) should decay equivalently to 4 frames at 60fps (16.67ms each).
    let mouth60 = 0.8
    for (let i = 0; i < 4; i += 1) {
      mouth60 = computeNextMouthOpen(1000 + i * 16.67, false, undefined, mouth60, 16.67)
    }
    const mouth15 = computeNextMouthOpen(1000, false, undefined, 0.8, 66.68)
    expect(mouth15).toBeCloseTo(mouth60, 4)

    // Opening toward a real RMS audio level should also respond significantly faster per frame at 15fps than an unscaled 60fps constant.
    const attack60 = computeNextMouthOpen(1000, true, 0.9, 0.1, 16.67)
    const attack15 = computeNextMouthOpen(1000, true, 0.9, 0.1, 66.68)
    expect(attack15).toBeGreaterThan(attack60)
  })
})
