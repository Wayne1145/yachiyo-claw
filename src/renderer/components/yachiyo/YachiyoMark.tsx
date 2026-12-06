import clsx from 'clsx'

const YACHIYO_AVATAR_URL = '/yachiyo-avatar.png'

export function YachiyoMark({ className, size = 36 }: { className?: string; size?: number }) {
  return (
    <img
      src={YACHIYO_AVATAR_URL}
      width={size}
      height={size}
      className={clsx('block shrink-0 object-contain', className)}
      alt=""
      aria-hidden="true"
    />
  )
}
