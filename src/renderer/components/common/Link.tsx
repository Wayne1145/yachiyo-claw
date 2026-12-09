import type React from 'react'
import platform from '@/platform'

export default function LinkTargetBlank(props: {
  children?: React.ReactNode | string
  href: string
  className?: string
  style?: React.CSSProperties
}) {
  const { children, href, className, style } = props
  return (
    <a
      className={'font-normal cursor-pointer ' + (className ?? '')}
      style={{
        color: 'var(--chatbox-tint-brand)',
        ...style,
      }}
      onClick={(event) => {
        event.stopPropagation()
        event.preventDefault()
        platform.openLink(href)
      }}
      href={href}
      target="_blank"
    >
      {children}
    </a>
  )
}
