const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const

/**
 * Unified human-readable byte formatter shared by LocalModelCenter and DownloadsCenter.
 * Safely handles fractional (< 1 B), zero, negative, NaN, and undefined values.
 */
export function formatModelBytes(value?: number, unknownLabel = '0 B'): string {
  if (value === undefined || !Number.isFinite(value)) return unknownLabel
  if (value <= 0) return '0 B'
  const exponent = Math.max(
    0,
    Math.min(Math.floor(Math.log(Math.max(1, value)) / Math.log(1024)), BYTE_UNITS.length - 1),
  )
  const scaled = value / 1024 ** exponent
  const decimals = exponent >= 2 ? 1 : 0
  return `${scaled.toFixed(decimals)} ${BYTE_UNITS[exponent]}`
}
