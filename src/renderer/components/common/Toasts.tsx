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
      className="Snackbar pointer-events-auto cursor-pointer max-w-[min(92vw,360px)] rounded-xl border border-solid border-chatbox-border-primary bg-chatbox-background-primary px-4 py-2.5 text-sm text-chatbox-tint-primary shadow-md"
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
      className="pointer-events-none fixed right-4 z-[3200] flex flex-col items-end gap-2"
      style={{ top: 'calc(var(--mobile-safe-area-inset-top, 0px) + 16px)' }}
    >
      {toasts.map((toast) => (
        <ToastItem key={toast.id} id={toast.id} content={toast.content} duration={toast.duration} />
      ))}
    </div>
  )
}

export default Toasts
