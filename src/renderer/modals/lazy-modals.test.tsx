/** @vitest-environment jsdom */

import NiceModal, { unregister, useModal } from '@ebay/nice-modal-react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerLazyModal } from './index'

afterEach(() => {
  cleanup()
  unregister('lazy-modal-test')
})

describe('registerLazyModal', () => {
  it('loads the modal lazily on show, preserves args and visibility, and resolves cleanly', async () => {
    const TestModal = NiceModal.create(({ label }: { label: string }) => {
      const modal = useModal()
      if (!modal.visible) return null
      return (
        <div role="dialog" aria-label={label}>
          <button
            type="button"
            onClick={() => {
              modal.resolve(`confirmed:${label}`)
              void modal.hide()
            }}
          >
            Confirm
          </button>
        </div>
      )
    })

    const loader = vi.fn(async () => ({ default: TestModal }))
    registerLazyModal('lazy-modal-test', loader)

    render(<NiceModal.Provider>{null}</NiceModal.Provider>)
    expect(loader).not.toHaveBeenCalled()

    let showPromise: Promise<unknown> | undefined
    act(() => {
      showPromise = NiceModal.show('lazy-modal-test', { label: 'Phase0' })
    })

    expect(loader).toHaveBeenCalledTimes(1)
    expect(await screen.findByRole('dialog', { name: 'Phase0' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await expect(showPromise).resolves.toBe('confirmed:Phase0')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Phase0' })).toBeNull())
  })
})
