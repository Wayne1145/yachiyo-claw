import * as Sentry from '@sentry/react'
import copyToClipboardFallback from 'copy-to-clipboard'

export function copyToClipboard(text: string) {
  if (navigator?.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).catch((e) => {
      Sentry.captureException(e)
      try {
        copyToClipboardFallback(text)
      } catch (fallbackError) {
        Sentry.captureException(fallbackError)
      }
    })
    return
  }
  try {
    copyToClipboardFallback(text)
  } catch (e) {
    Sentry.captureException(e)
  }
}

export const getBrowser = (
  userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : ''
): 'Opera' | 'Chrome' | 'Firefox' | 'Safari' | 'IE' | 'Edge' | 'Unknown' | undefined => {
  if (userAgent.indexOf('OPR') > -1 || userAgent.indexOf('Opera') > -1) {
    return 'Opera'
  }
  if (userAgent.indexOf('Edg') > -1 || userAgent.indexOf('Edge') > -1) {
    return 'Edge'
  }
  if (userAgent.indexOf('Chrome') > -1) {
    return 'Chrome'
  }
  if (userAgent.indexOf('Firefox') > -1) {
    return 'Firefox'
  }
  if (userAgent.indexOf('Safari') > -1) {
    return 'Safari'
  }
  if (userAgent.indexOf('MSIE') > -1) {
    return 'IE'
  }
  if (userAgent.indexOf('Trident') > -1) {
    return 'IE'
  }
  return 'Unknown'
}

export const getOS = (
  userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : ''
): 'Windows' | 'Mac' | 'Linux' | 'Android' | 'iOS' | 'Unknown' => {
  // Check Android before Linux (Android UAs contain "Linux; Android ...") and iOS before Mac ("like Mac OS X").
  if (userAgent.indexOf('Android') > -1) {
    return 'Android'
  }
  if (userAgent.indexOf('iPhone') > -1 || userAgent.indexOf('iPad') > -1 || userAgent.indexOf('iPod') > -1) {
    return 'iOS'
  }
  if (userAgent.indexOf('Windows') > -1) {
    return 'Windows'
  }
  if (userAgent.indexOf('Mac') > -1) {
    return 'Mac'
  }
  if (userAgent.indexOf('Linux') > -1) {
    return 'Linux'
  }
  return 'Unknown'
}
