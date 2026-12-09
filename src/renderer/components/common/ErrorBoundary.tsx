import * as Sentry from '@sentry/react'
import { IconAlertTriangle } from '@tabler/icons-react'
import React from 'react'
import { getLogger } from '../../lib/utils'
import { router } from '../../router'

const log = getLogger('ErrorBoundary')

interface ErrorBoundaryProps {
  children: React.ReactNode
  fallback?: React.ComponentType<{ error: Error; retry: () => void }>
  name?: string
}

/**
 * ErrorBoundary component using Sentry's built-in ErrorBoundary
 * Automatically reports errors to Sentry with proper context
 *
 * Implementation:
 * - ErrorBoundary errors are tagged with 'errorBoundary'
 * - These errors are 100% reported to Sentry (see sentry_init.ts)
 * - Other errors are subject to 10% sampling
 */
export function ErrorBoundary({ children, fallback: CustomFallback, name = 'ErrorBoundary' }: ErrorBoundaryProps) {
  return (
    <Sentry.ErrorBoundary
      fallback={(fallbackProps) => {
        const { error, resetError } = fallbackProps
        const errorObj = error instanceof Error ? error : new Error(String(error))

        // Log error locally
        log.error(`${name} caught an error:`, errorObj)

        // Use custom fallback if provided, otherwise use default
        if (CustomFallback) {
          return <CustomFallback error={errorObj} retry={resetError} />
        }

        return <DefaultErrorFallback error={errorObj} retry={resetError} />
      }}
      beforeCapture={(scope, error, componentStack) => {
        // Add custom context to Sentry
        scope.setTag('errorBoundary', name)
        scope.setLevel('error')

        // Add component stack information if available
        if (typeof componentStack === 'string' && componentStack) {
          scope.setContext('react', {
            componentStack,
            errorBoundary: name,
          })
        }

        // Log error details locally
        log.error(`${name} caught an error:`, error, componentStack)
      }}
      showDialog={false}
    >
      {children}
    </Sentry.ErrorBoundary>
  )
}

interface DefaultErrorFallbackProps {
  error: Error | null
  retry: () => void
}

function DefaultErrorFallback({ error, retry }: DefaultErrorFallbackProps) {
  const [showDetails, setShowDetails] = React.useState(false)

  return (
    <div className="yachiyo-viewport-min-screen flex flex-col items-center justify-center p-4 bg-chatbox-background-secondary">
      <div className="max-w-md w-full bg-chatbox-background-primary border border-solid border-chatbox-border-primary rounded-2xl shadow-lg p-6 text-center">
        <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-chatbox-background-error-secondary text-chatbox-tint-error">
          <IconAlertTriangle size={28} stroke={1.9} aria-hidden="true" />
        </div>
        <h1 className="text-2xl font-bold text-chatbox-tint-primary mb-2">Something went wrong!</h1>
        <p className="text-chatbox-tint-secondary mb-6">
          The application encountered an unexpected error. This error has been automatically reported.
        </p>

        <div className="space-y-3">
          <button
            type="button"
            onClick={retry}
            className="w-full min-h-[44px] border-0 cursor-pointer bg-chatbox-background-brand-primary hover:bg-chatbox-background-brand-primary-hover text-chatbox-tint-white px-4 py-2 rounded-full transition-colors"
          >
            Try Again
          </button>

          <button
            type="button"
            onClick={() => {
              retry()
              router.navigate({ to: '/', replace: true })
            }}
            className="w-full min-h-[44px] border-0 cursor-pointer bg-chatbox-background-gray-secondary hover:bg-chatbox-background-gray-secondary-hover text-chatbox-tint-primary px-4 py-2 rounded-full transition-colors"
          >
            Reload App
          </button>

          <button
            type="button"
            onClick={() => setShowDetails(!showDetails)}
            className="w-full min-h-[44px] border-0 cursor-pointer bg-transparent text-chatbox-tint-secondary hover:text-chatbox-tint-primary px-4 py-2 rounded-full transition-colors text-sm"
          >
            {showDetails ? 'Hide Error' : 'Show Error'}
          </button>
        </div>

        {showDetails && (
          <div className="mt-4 p-3 bg-chatbox-background-secondary rounded-xl text-left">
            <div className="text-sm text-chatbox-tint-secondary space-y-2">
              {error && (
                <div>
                  <strong>Error:</strong>
                  <pre className="mt-1 text-xs overflow-auto whitespace-pre-wrap">
                    {error.name}: {error.message}
                  </pre>
                </div>
              )}
              {error?.stack && (
                <div>
                  <strong>Stack:</strong>
                  <pre className="mt-1 text-xs overflow-auto whitespace-pre-wrap max-h-32">{error.stack}</pre>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

// Sentry Error Boundary (alternative approach using Sentry's built-in ErrorBoundary)
export const SentryErrorBoundary = Sentry.withErrorBoundary(
  ({ children }: { children: React.ReactNode }) => <>{children}</>,
  {
    fallback: ({ error, resetError }) => (
      <DefaultErrorFallback error={error instanceof Error ? error : new Error(String(error))} retry={resetError} />
    ),
    beforeCapture: (scope) => {
      scope.setTag('errorBoundary', 'sentry')
      scope.setLevel('error')
    },
  }
)
