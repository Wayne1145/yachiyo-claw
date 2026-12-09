import type { Transition } from 'framer-motion'

/**
 * Shared mobile continuous-motion ("一镜到底") Framer Motion presets and layout IDs.
 *
 * Calibrated to Apple WWDC23 "Animate with springs" tiers:
 * - `.smooth` (bounce: 0.0, ζ ≈ 1.0): full-page push/pop, sheets, background depth (zero wobble)
 * - `.snappy` (bounce ≈ 0.15): dock lens slot switching, popovers, segmented controls (~3% settle)
 * - `.bouncy` (bounce ≈ 0.25–0.30): target icon tap micro-bounce & update badge dots only
 * Instant tween fallback under prefers-reduced-motion.
 */
export const SPRING_SNAPPY = {
  type: 'spring',
  stiffness: 430,
  damping: 28,
  mass: 0.85,
} as const satisfies Transition

/** Apple `.smooth` (ζ ≈ 1.0, zero overshoot) for sheets and large modal surfaces. */
export const SPRING_SHEET = {
  type: 'spring',
  stiffness: 360,
  damping: 38,
  mass: 1,
} as const satisfies Transition

/** Apple `.smooth` (ζ ≈ 0.99, zero wobble) for gentle layout/background depth settles. */
export const SPRING_GENTLE = {
  type: 'spring',
  stiffness: 280,
  damping: 33,
  mass: 1,
} as const satisfies Transition

/** Apple `.bouncy` (bounce ≈ 0.28) reserved exclusively for icon tap micro-bounce & badge dots. */
export const SPRING_TAP = {
  type: 'spring',
  stiffness: 520,
  damping: 26,
  mass: 0.72,
} as const satisfies Transition

/** Apple `.snappy` (restrained ~2–3% settle) for Dock long-press Liquid Glass popover morph. */
export const SPRING_DOCK_MENU = {
  type: 'spring',
  stiffness: 440,
  damping: 30,
  mass: 0.85,
} as const satisfies Transition

/** Apple `.smooth` (ζ ≈ 1.0, zero overshoot) for Settings stack push/pop & parallax underlay. */
export const SPRING_SETTINGS_PUSH = {
  type: 'spring',
  stiffness: 380,
  damping: 39,
  mass: 1,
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
