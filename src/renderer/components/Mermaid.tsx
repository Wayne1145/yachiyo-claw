/** biome-ignore-all lint/security/noDangerouslySetInnerHtml: <explanation> */
import DataObjectIcon from '@mui/icons-material/DataObject'
import { ChartBarStacked } from 'lucide-react'
import mermaid from 'mermaid'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Gallery, Item } from 'react-photoswipe-gallery'
import { cn } from '@/lib/utils'
import { copyToClipboard } from '@/packages/navigator'
import * as picUtils from '@/packages/pic_utils'
import platform from '@/platform'
import { useUIStore } from '@/stores/uiStore'
import * as toastActions from '../stores/toastActions'
import { sanitizeSvgMarkup } from './svg-sanitizer'

export function MessageMermaid(props: { source: string; theme: 'light' | 'dark'; generating?: boolean }) {
  const { source, theme, generating } = props

  const [svgId, setSvgId] = useState('')
  const [svgCode, setSvgCode] = useState('')
  const [renderFailed, setRenderFailed] = useState(false)
  useEffect(() => {
    if (generating) {
      return
    }
    let cancelled = false
    setRenderFailed(false)
    void mermaidCodeToSvgCode(source, theme)
      .then(({ id, svg }) => {
        if (cancelled) return
        setSvgCode(svg)
        setSvgId(id)
      })
      .catch(() => {
        if (cancelled) return
        setSvgCode('')
        setSvgId('')
        setRenderFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [source, theme, generating])

  if (generating) {
    // 测试下来，发现这种方法是视觉效果最好的。
    // 如果根据 mermaid 是否正常渲染来判断，有时候残缺的 mermaid 也可以渲染出部分图形，这会造成视觉上的闪屏混乱。
    return <Loading />
  }

  if (renderFailed) {
    return (
      <pre className="my-2 p-3 rounded-lg border border-solid border-[var(--flow-divider,var(--chatbox-border-primary))] bg-chatbox-background-secondary overflow-x-auto text-xs leading-relaxed">
        <code>{source}</code>
      </pre>
    )
  }

  return (
    // <SVGPreview xmlCode={svgCode} />
    <MermaidSVGPreviewDangerous svgId={svgId} svgCode={svgCode} mermaidCode={source} />
  )
}

export function Loading() {
  return (
    <div className="inline-flex items-center gap-2 border border-solid border-[var(--flow-divider,var(--chatbox-border-primary))] bg-chatbox-background-secondary text-chatbox-tint-secondary rounded-lg px-3 py-2 my-2 text-xs">
      <ChartBarStacked size={18} strokeWidth={1.6} />
      <span>Loading...</span>
    </div>
  )
}

/**
 * 直接将 svg 代码注入到页面中，通过浏览器自身的修复能力处理 svg 代码，再通过 serializeToString 得到规范的 svg 代码。
 * 经过各种测试，发现有时候 mermaid 生成的 svg 代码并不规范，直接转化 base64 将无法完整显示。
 * 这里的做法是直接将 svg 代码注入到页面中，通过浏览器自身的修复能力处理 svg 代码，再通过 serializeToString 得到规范的 svg 代码。
 */
export function MermaidSVGPreviewDangerous(props: {
  svgCode: string
  svgId: string
  mermaidCode: string
  className?: string
  generating?: boolean
}) {
  const { svgId, svgCode, mermaidCode, className, generating } = props
  const { t } = useTranslation()
  const setPictureShow = useUIStore((s) => s.setPictureShow)
  if (!svgCode.includes('</svg') && generating) {
    return <Loading />
  }
  return (
    <div
      className={cn('cursor-pointer my-2', className)}
      onClick={async () => {
        const svg = document.getElementById(svgId)
        if (!svg) {
          return
        }
        const serializedSvgCode = new XMLSerializer().serializeToString(svg)
        const base64 = picUtils.svgCodeToBase64(serializedSvgCode)
        const pngBase64 = await picUtils.svgToPngBase64(base64)
        setPictureShow({
          picture: {
            url: pngBase64,
          },
          extraButtons: [
            {
              onClick: () => {
                copyToClipboard(mermaidCode)
                toastActions.add(t('copied to clipboard'))
              },
              icon: <DataObjectIcon />,
            },
          ],
        })
      }}
    >
      {/* 这里直接注入了 svg 代码 */}
      <div dangerouslySetInnerHTML={{ __html: svgCode }} />
    </div>
  )
}

export function SVGPreview(props: { xmlCode: string; className?: string; generating?: boolean }) {
  let { xmlCode, className, generating } = props
  const svgBase64 = useMemo(() => {
    if (!xmlCode.includes('</svg') && generating) {
      return ''
    }
    // xmlns 属性告诉浏览器该 XML 文档使用的是 SVG 命名空间，缺少该属性会导致浏览器无法正确渲染 SVG 代码。
    if (!xmlCode.includes('xmlns="http://www.w3.org/2000/svg"')) {
      xmlCode = xmlCode.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"')
    }
    try {
      return picUtils.svgCodeToBase64(xmlCode)
    } catch (e) {
      console.error(e)
      return ''
    }
  }, [xmlCode, generating])

  const size = useMemo(() => {
    if (!svgBase64) {
      return { width: 0, height: 0 }
    }
    const parser = new DOMParser()
    const doc = parser.parseFromString(xmlCode, 'image/svg+xml')
    const svgEl = doc.documentElement

    let width = parseInt(svgEl.getAttribute('width') || '') || 0
    let height = parseInt(svgEl.getAttribute('height') || '') || 0
    const viewBox = svgEl.getAttribute('viewBox')
    if ((!width || !height) && viewBox) {
      const vb = viewBox.trim().split(/\s+/).map(Number)
      if (vb.length === 4 && Number.isFinite(vb[2]) && Number.isFinite(vb[3])) {
        width = width || Math.max(1, Math.round(vb[2]))
        height = height || Math.max(1, Math.round(vb[3]))
      }
    }
    return { width, height }
  }, [xmlCode, svgBase64])

  if (!svgBase64) {
    return <Loading />
  }

  return (
    <Gallery
      uiElements={[
        {
          name: 'custom-rotate-button',
          ariaLabel: 'Rotate',
          order: 9,
          isButton: true,
          html: {
            isCustomSVG: true,
            inner:
              '<path d="M20.5 14.3 17.1 18V10h-2.2v7.9l-3.4-3.6L10 16l6 6.1 6-6.1ZM23 23H9v2h14Z" id="pswp__icn-download"/>',
            outlineID: 'pswp__icn-download',
          },
          appendTo: 'bar',
          onClick: async () => {
            if (platform.type === 'mobile') {
              const pngBase64 = await picUtils.svgToPngBase64(svgBase64)
              platform.exporter.exportImageFile(`svg_${Math.random().toString(36).substring(7)}`, pngBase64)
            } else {
              platform.exporter.exportByUrl(`svg_${Math.random().toString(36).substring(7)}`, svgBase64)
            }
          },
        },
      ]}
    >
      <div className={cn('cursor-pointer my-2', className)}>
        <Item original={svgBase64} thumbnail={svgBase64} width={size.width} height={size.height}>
          {({ ref, open }) => (
            <img
              className="!w-auto min-w-24"
              ref={ref}
              src={svgBase64}
              alt="svg preview"
              width={size.width}
              decoding="async"
              loading="lazy"
              // height={size.height}
              onClick={open}
            />
          )}
        </Item>
      </div>
    </Gallery>
  )
}

async function mermaidCodeToSvgCode(source: string, theme: 'light' | 'dark') {
  mermaid.initialize({ theme: theme === 'light' ? 'default' : 'dark', securityLevel: 'strict', startOnLoad: false })
  const id = 'mermaidtmp' + Math.random().toString(36).substring(2, 15)
  try {
    const result = await mermaid.render(id, source)
    return { id, svg: sanitizeSvgMarkup(result.svg) }
  } catch (error) {
    // Mermaid injects an error element with id `d<id>` into document.body when parsing fails.
    if (typeof document !== 'undefined') {
      document.getElementById(`d${id}`)?.remove()
      document.getElementById(id)?.remove()
    }
    throw error
  }
}
