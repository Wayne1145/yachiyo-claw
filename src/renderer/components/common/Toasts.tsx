import { useEffect } from 'react'
import { useStore } from 'zustand'
import { uiStore } from '@/stores/uiStore'
import * as toastActions from '../../stores/toastActions'

function ToastItem({ id, content, duration }: { id: string; content: string; duration?: number }) {
  useEffect(() => {
    const timer = window.setTimeout(() => {
      toastActions.remove(id)
    }, duration ?? 3000)
    return () => window.clearTimeout(timer)
  }, [id, duration])

  return (
    <div
      role="status"
      aria-live="polite"
      onClick={() => toastActions.remove(id)}
      className="Snackbar pointer-events-auto cursor-pointer max-w-[min(calc(100vw-32px),360px)] rounded-2xl border border-solid border-chatbox-border-primary bg-chatbox-background-primary px-4 py-2.5 text-sm text-chatbox-tint-primary shadow-md"
    >
      {content}
    </div>
  )
}

function Toasts() {
  const toasts = useStore(uiStore, (state) => state.toasts)
  if (toasts.length === 0) return null
  return (
    <div
      className="pointer-events-none fixed z-[3200] flex flex-col items-end space-y-2"
      style={{
        top: 'calc(var(--mobile-safe-area-inset-top, env(safe-area-inset-top, 0px)) + 16px)',
        right: 'calc(var(--mobile-safe-area-inset-right, env(safe-area-inset-right, 0px)) + 16px)',
        left: 'calc(var(--mobile-safe-area-inset-left, env(safe-area-inset-left, 0px)) + 16px)',
      }}
    >
      {toasts.map((toast) => (
        <ToastItem key={toast.id} id={toast.id} content={toast.content} duration={toast.duration} />
      ))}
    </div>
  )
}

export default Toasts
