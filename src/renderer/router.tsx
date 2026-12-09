import * as Sentry from '@sentry/react'
import { IconAlertTriangle } from '@tabler/icons-react'
import {
  createHashHistory,
  createRouter,
  type ErrorComponentProps,
  useNavigate,
  useRouter,
} from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import platform from './platform'
import { routeTree } from './routeTree.gen'

function DefaultNotFoundComponent() {
  const navigate = useNavigate()

  useEffect(() => {
    void navigate({ to: '/', replace: true }) // 重定向到首页
  }, [navigate])

  return null
}

function DefaultRouteErrorComponent({ error, reset }: ErrorComponentProps) {
  const { t } = useTranslation()
  const routerInstance = useRouter()
  const navigate = useNavigate()
  const [showDetails, setShowDetails] = useState(false)
  const errorObj = error instanceof Error ? error : new Error(String(error))

  useEffect(() => {
    console.error('[Router] Route error caught:', errorObj)
    Sentry.captureException(errorObj)
  }, [errorObj])

  return (
    <div className="flex h-full min-h-[60vh] min-h-[60dvh] w-full flex-col items-center justify-center p-4">
      <div className="w-full max-w-md rounded-2xl border border-solid border-chatbox-border-primary bg-chatbox-background-primary p-6 text-center shadow-lg">
        <div
          className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-chatbox-background-error-secondary text-chatbox-tint-error"
          aria-hidden="true"
        >
          <IconAlertTriangle size={24} stroke={1.8} />
        </div>
        <h2 className="mb-2 text-lg font-semibold text-chatbox-tint-primary">{t('页面加载失败')}</h2>
        <p className="mb-5 text-sm text-chatbox-tint-secondary">
          {t('当前页面遇到意外错误，可以重试或返回聊天主页。')}
        </p>
        <div className="flex flex-col space-y-2">
          <button
            type="button"
            onClick={() => {
              reset()
              void routerInstance.invalidate()
            }}
            className="min-h-[44px] w-full cursor-pointer rounded-full border-0 bg-chatbox-background-brand-primary px-4 py-2 text-sm font-medium text-chatbox-tint-white"
          >
            {t('重试')}
          </button>
          <button
            type="button"
            onClick={() => {
              reset()
              void navigate({ to: '/', replace: true })
            }}
            className="min-h-[44px] w-full cursor-pointer rounded-full border-0 bg-chatbox-background-secondary px-4 py-2 text-sm font-medium text-chatbox-tint-primary"
          >
            {t('返回聊天')}
          </button>
          <button
            type="button"
            onClick={() => setShowDetails((prev) => !prev)}
            className="min-h-[44px] w-full cursor-pointer rounded-full border-0 bg-transparent px-4 py-2 text-xs text-chatbox-tint-secondary"
          >
            {showDetails ? t('隐藏错误详情') : t('查看错误详情')}
          </button>
        </div>
        {showDetails && (
          <pre className="mt-3 max-h-40 overflow-auto whitespace-pre-wrap rounded-lg bg-chatbox-background-secondary p-3 text-left text-xs text-chatbox-tint-secondary">
            {errorObj.name}: {errorObj.message}
            {errorObj.stack ? `\n${errorObj.stack}` : ''}
          </pre>
        )}
      </div>
    </div>
  )
}

function DefaultRoutePendingComponent() {
  return (
    <div
      className="flex h-full min-h-[40vh] min-h-[40dvh] w-full items-center justify-center p-6"
      role="status"
      aria-live="polite"
    >
      <div className="h-7 w-7 animate-spin rounded-full border-2 border-solid border-chatbox-tint-brand border-t-transparent" />
    </div>
  )
}

// Create a new router instance
export const router = createRouter({
  routeTree,
  defaultNotFoundComponent: DefaultNotFoundComponent,
  defaultErrorComponent: DefaultRouteErrorComponent,
  defaultPendingComponent: DefaultRoutePendingComponent,
  defaultPendingMs: 300,
  defaultPendingMinMs: 0,
  history: platform.type === 'web' ? undefined : createHashHistory(),
})

// Register the router instance for type safety
declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}
