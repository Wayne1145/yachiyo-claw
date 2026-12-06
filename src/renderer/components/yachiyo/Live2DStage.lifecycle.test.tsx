/** @vitest-environment jsdom */

import { fireEvent, render, waitFor } from '@testing-library/react'
import { createRef } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Live2DModelDescriptor } from '@/mobile/live2d-models'
import { Live2DStage, type Live2DStageHandle } from './Live2DStage'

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
      await waitFor(() => expect(container.querySelector('.yachiyo-live2d-stage')?.getAttribute('data-ready')).toBe('true'))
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
})
