import { createElement, lazy, Suspense } from 'react'
import { AgentApprovalDialog } from '@/components/yachiyo/AgentApprovalDialog'
import { AndroidPermissionWizard } from '@/components/yachiyo/AndroidPermissionWizard'
import { hasFeatureOverlays, registerFeatureOverlays } from './ui-registry'

const LazyAndroidScheduledTaskRunner = lazy(() =>
  import('@/components/yachiyo/AndroidScheduledTasks').then((module) => ({
    default: module.AndroidScheduledTaskRunner,
  }))
)

function DeferredAndroidScheduledTaskRunner() {
  return createElement(Suspense, { fallback: null }, createElement(LazyAndroidScheduledTaskRunner))
}

export function registerBuiltinFeatureOverlays(): void {
  // Preserve the existing mount order: task runner, permission wizard, approval dialog.
  if (!hasFeatureOverlays('tasks')) registerFeatureOverlays('tasks', [DeferredAndroidScheduledTaskRunner])
  if (!hasFeatureOverlays('core')) registerFeatureOverlays('core', [AndroidPermissionWizard, AgentApprovalDialog])
}
