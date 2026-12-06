import { Capacitor } from '@capacitor/core'
import JSZip from 'jszip'
import { isRustCoreAvailable, yachiyoRustCoreNative } from './native/yachiyo_rust_core'

const MAX_SOURCE_BYTES = 25 * 1024 * 1024
const MAX_RUST_BASE64_BYTES = 2 * 1024 * 1024
const MAX_EXTRACTED_CHARACTERS = 5_000_000
const MAX_DOCX_XML_BYTES = 32 * 1024 * 1024
const MAX_PDF_PAGES = 2_000

export interface MobileDocumentParseOptions {
  /** Native filesystem path or Android `content://` URI to avoid copying/Base64-encoding large files over WebView bridge. */
  filePath?: string
}

function resolveNativeFilePath(file: File, options?: MobileDocumentParseOptions): string {
  const explicit = options?.filePath?.trim()
  if (explicit) return explicit
  const attachedPath = (file as File & { path?: unknown }).path
  return typeof attachedPath === 'string' ? attachedPath.trim() : ''
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  const chunks: string[] = []
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize)
    chunks.push(String.fromCharCode(...slice))
  }
  return btoa(chunks.join(''))
}

async function tryExtractDocumentTextViaRustPath(
  file: File,
  filePath: string,
  fallbackExtension: string
): Promise<string | null> {
  if (!filePath || !Capacitor.isNativePlatform()) return null
  if (!(await isRustCoreAvailable('storage'))) return null
  try {
    const result = await yachiyoRustCoreNative.extractDocumentText({
      fileName: file.name || `document.${fallbackExtension}`,
      mimeType: file.type || undefined,
      filePath,
      maxChars: MAX_EXTRACTED_CHARACTERS,
    })
    if (result.truncated || result.text.length > MAX_EXTRACTED_CHARACTERS) {
      throw new MobileDocumentParseError('mobile_document_extracted_text_too_large')
    }
    if (!result.fallbackRequired && result.text.trim().length > 0) {
      return result.text
    }
    return null
  } catch (error) {
    if (error instanceof MobileDocumentParseError) throw error
    return null
  }
}

async function tryExtractDocumentTextViaRustBytes(
  file: File,
  buffer: ArrayBuffer,
  fallbackExtension: string
): Promise<string | null> {
  if (!Capacitor.isNativePlatform()) return null
  // Never turn multi-megabyte files into giant Base64 JSON strings over the WebView bridge.
  if (buffer.byteLength > MAX_RUST_BASE64_BYTES) return null
  if (!(await isRustCoreAvailable('storage'))) return null
  try {
    const result = await yachiyoRustCoreNative.extractDocumentText({
      fileName: file.name || `document.${fallbackExtension}`,
      mimeType: file.type || undefined,
      bytesBase64: bytesToBase64(new Uint8Array(buffer)),
      maxChars: MAX_EXTRACTED_CHARACTERS,
    })
    if (result.truncated || result.text.length > MAX_EXTRACTED_CHARACTERS) {
      throw new MobileDocumentParseError('mobile_document_extracted_text_too_large')
    }
    if (!result.fallbackRequired && result.text.trim().length > 0) {
      return result.text
    }
    return null
  } catch (error) {
    if (error instanceof MobileDocumentParseError) throw error
    return null
  }
}

export class MobileDocumentParseError extends Error {
  constructor(public readonly code: string) {
    super(code)
    this.name = 'MobileDocumentParseError'
  }
}

function requireSupportedSize(file: File): void {
  if (!Number.isFinite(file.size) || file.size <= 0) throw new MobileDocumentParseError('mobile_document_empty')
  if (file.size > MAX_SOURCE_BYTES) throw new MobileDocumentParseError('mobile_document_too_large')
}

function appendBounded(parts: string[], value: string, currentLength: number): number {
  const nextLength = currentLength + value.length
  if (nextLength > MAX_EXTRACTED_CHARACTERS)
    throw new MobileDocumentParseError('mobile_document_extracted_text_too_large')
  parts.push(value)
  return nextLength
}

export async function parsePdfFileLocally(file: File, options?: MobileDocumentParseOptions): Promise<string> {
  requireSupportedSize(file)
  const filePath = resolveNativeFilePath(file, options)
  if (filePath) {
    const extractedFromPath = await tryExtractDocumentTextViaRustPath(file, filePath, 'pdf')
    if (extractedFromPath !== null) return extractedFromPath
  }
  const buffer = await file.arrayBuffer()
  if (!filePath) {
    const rustExtracted = await tryExtractDocumentTextViaRustBytes(file, buffer, 'pdf')
    if (rustExtracted !== null) return rustExtracted
  }
  const { getDocument, GlobalWorkerOptions } = await import('pdfjs-dist/legacy/build/pdf.mjs')
  if (import.meta.env.MODE === 'test' && typeof Worker === 'undefined') {
    const workerSpecifier = ['pdfjs-dist', 'legacy', 'build', 'pdf.worker.mjs'].join('/')
    const workerModule = await import(/* @vite-ignore */ workerSpecifier)
    Object.assign(globalThis, { pdfjsWorker: workerModule })
  } else {
    GlobalWorkerOptions.workerSrc = (await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')).default
  }
  const loadingTask = getDocument({
    data: new Uint8Array(buffer),
    isEvalSupported: false,
    useWorkerFetch: false,
  })
  const document = await loadingTask.promise
  try {
    if (document.numPages > MAX_PDF_PAGES) throw new MobileDocumentParseError('mobile_pdf_too_many_pages')
    const pages: string[] = []
    let length = 0
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const page = await document.getPage(pageNumber)
      const content = await page.getTextContent()
      const lines: string[] = []
      let line = ''
      for (const item of content.items) {
        if (!('str' in item)) continue
        line += `${line && item.str ? ' ' : ''}${item.str}`
        if (item.hasEOL) {
          if (line.trim()) lines.push(line.trim())
          line = ''
        }
      }
      if (line.trim()) lines.push(line.trim())
      const pageText = lines.join('\n').trim()
      if (pageText) length = appendBounded(pages, pageText, length) + (pages.length > 1 ? 2 : 0)
    }
    return pages.join('\n\n')
  } finally {
    await document.destroy()
  }
}

interface ZipEntryWithSize {
  _data?: { uncompressedSize?: number }
}

function docxParagraphText(paragraph: Element): string {
  const output: string[] = []
  const visit = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE && node.parentElement?.localName === 't') {
      output.push(node.nodeValue || '')
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const element = node as Element
    if (element.localName === 'tab') output.push('\t')
    else if (element.localName === 'br' || element.localName === 'cr') output.push('\n')
    for (const child of Array.from(element.childNodes)) visit(child)
  }
  visit(paragraph)
  return output
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .trim()
}

function parseWordXml(xml: string): string {
  if (xml.length > MAX_DOCX_XML_BYTES) throw new MobileDocumentParseError('mobile_docx_xml_too_large')
  const document = new DOMParser().parseFromString(xml, 'application/xml')
  if (document.querySelector('parsererror')) throw new MobileDocumentParseError('mobile_docx_xml_invalid')
  const paragraphs = Array.from(document.getElementsByTagNameNS('*', 'p'))
  const parts: string[] = []
  let length = 0
  for (const paragraph of paragraphs) {
    const text = docxParagraphText(paragraph)
    if (!text) continue
    length = appendBounded(parts, text, length) + 2
  }
  return parts.join('\n\n')
}

export async function parseDocxFileLocally(file: File, options?: MobileDocumentParseOptions): Promise<string> {
  requireSupportedSize(file)
  const filePath = resolveNativeFilePath(file, options)
  if (filePath) {
    const extractedFromPath = await tryExtractDocumentTextViaRustPath(file, filePath, 'docx')
    if (extractedFromPath !== null) return extractedFromPath
  }
  const buffer = await file.arrayBuffer()
  if (!filePath) {
    const rustExtracted = await tryExtractDocumentTextViaRustBytes(file, buffer, 'docx')
    if (rustExtracted !== null) return rustExtracted
  }
  const zip = await JSZip.loadAsync(buffer, {
    // CRC validation expands every entry; target entries are instead bounded by their declared size before extraction.
    checkCRC32: false,
    createFolders: false,
  })
  const paths = ['word/document.xml', 'word/footnotes.xml', 'word/endnotes.xml']
  const parts: string[] = []
  let totalXmlBytes = 0
  for (const path of paths) {
    const entry = zip.file(path)
    if (!entry) continue
    const declaredSize = (entry as unknown as ZipEntryWithSize)._data?.uncompressedSize
    if (typeof declaredSize === 'number') {
      totalXmlBytes += declaredSize
      if (declaredSize > MAX_DOCX_XML_BYTES || totalXmlBytes > MAX_DOCX_XML_BYTES)
        throw new MobileDocumentParseError('mobile_docx_xml_too_large')
    }
    const text = parseWordXml(await entry.async('string'))
    if (text) parts.push(text)
  }
  if (!parts.length) throw new MobileDocumentParseError('mobile_docx_text_unavailable')
  const result = parts.join('\n\n')
  if (result.length > MAX_EXTRACTED_CHARACTERS)
    throw new MobileDocumentParseError('mobile_document_extracted_text_too_large')
  return result
}
