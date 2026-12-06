import type { Transition } from 'framer-motion'

/**
 * Shared mobile continuous-motion ("一镜到底") Framer Motion presets and layout IDs.
 *
 * Physics are tuned for touch-interruptible Liquid Glass chrome:
 * fast initial response, subtle settle without jelly overshoot, and instant
 * fallback under prefers-reduced-motion.
 */
export const SPRING_SNAPPY = {
  type: 'spring',
  stiffness: 460,
  damping: 36,
  mass: 0.85,
} as const satisfies Transition

export const SPRING_SHEET = {
  type: 'spring',
  stiffness: 360,
  damping: 32,
  mass: 0.95,
} as const satisfies Transition

export const SPRING_GENTLE = {
  type: 'spring',
  stiffness: 280,
  damping: 30,
  mass: 1,
} as const satisfies Transition

export const SPRING_TAP = {
  type: 'spring',
  stiffness: 520,
  damping: 34,
  mass: 0.72,
} as const satisfies Transition

export const REDUCED_TRANSITION = {
  type: 'tween',
  duration: 0.01,
} as const satisfies Transition

/** Keep in sync with `--yachiyo-press-scale` / `--yachiyo-press-icon-scale` in `flow-glass.css`. */
export const TAP_PRESS_SCALE = 0.98
export const TAP_PRESS_ICON_SCALE = 0.94

export function resolveMobileTransition(
  transition: Transition,
  reducedMotion: boolean | null | undefined
): Transition {
  return reducedMotion ? REDUCED_TRANSITION : transition
}

export const LAYOUT_GROUPS = {
  bottomNav: 'yachiyo-bottom-nav',
  codingWorkspaceTabs: 'yachiyo-coding-workspace-tabs',
  codingRunModes: 'yachiyo-coding-run-modes',
  interactiveModes: 'yachiyo-interactive-modes',
  tasksFilters: 'yachiyo-tasks-filters',
  settingsSegments: 'yachiyo-settings-segments',
  themeCenter: 'yachiyo-theme-center',
} as const

export const LAYOUT_IDS = {
  bottomNavPill: 'yachiyo-bottom-nav-pill',
  codingWorkspaceTabPill: 'coding-workspace-tab-pill',
  codingRunModePill: 'coding-run-mode-pill',
  interactiveModePill: 'interactive-mode-pill',
  tasksFilterPill: 'tasks-filter-pill',
  settingsSegmentPill: 'settings-segment-pill',
  themeCenterActivePill: 'theme-center-active-pill',
} as const

export type MobileLayoutGroupId = (typeof LAYOUT_GROUPS)[keyof typeof LAYOUT_GROUPS]
export type MobileLayoutId = (typeof LAYOUT_IDS)[keyof typeof LAYOUT_IDS]
