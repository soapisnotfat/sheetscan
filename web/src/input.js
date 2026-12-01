// Files (PDFs, photos) -> page images for the recogniser, plus any text a PDF carries.
import * as pdfjs from 'pdfjs-dist'
import pdfWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { invisibleTempoDuplicates } from './pdf-tempo-text.js'

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorker

const DPI = 200 // what the recogniser was benchmarked at
const MAX_SIDE = 2600 // photos larger than this gain nothing

async function finish(canvas, text = []) {
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))
  return { png: await blob.arrayBuffer(), url: URL.createObjectURL(blob), width: canvas.width, height: canvas.height, text }
}

async function printedTempoHasInk(source, mark, item, viewport, original, render) {
  // Omit only the matched standalone text operation. Identical operatorlists
  // and viewports keep the comparison tied to the exact production raster.
  // PDF.js assigns fresh raster resource IDs when inspecting the list.
  const signature = ({ fnArray, argsArray }) => JSON.stringify([fnArray, argsArray.map((args, i) => {
    if (fnArray[i] === pdfjs.OPS.dependency) return null
    if (fnArray[i] === pdfjs.OPS.paintImageXObject) return args.slice(1)
    return args
  })])
  const fingerprint = signature(source)
  const canvas = Object.assign(document.createElement('canvas'), { width: original.canvas.width, height: original.canvas.height })
  const context = canvas.getContext('2d')
  context.fillStyle = '#fff'
  context.fillRect(0, 0, canvas.width, canvas.height)
  let omitted = false
  await render(context, (current, operators) => {
    if (current !== mark.index || !operators.lastChunk || signature(operators) !== fingerprint) return true
    omitted = true
    return false
  })
  if (!omitted) return false

  const [x, y] = item.transform.slice(4)
  // Require ink at each non-space glyph, including both digits of the mark.
  // Keep only simple font advances that agree with the extracted label width.
  const advances = mark.glyphs.map(glyph => glyph.width * mark.size / 1000)
  if (advances.some(advance => !Number.isFinite(advance) || advance <= 0)
    || Math.abs(advances.reduce((sum, advance) => sum + advance, 0) - item.width) >= .05) return false
  const [x0, y0] = viewport.convertToViewportPoint(x, y - item.height / 2)
  const [x1, y1] = viewport.convertToViewportPoint(x + item.width, y + item.height)
  const left = Math.max(0, Math.floor(Math.min(x0, x1)))
  const top = Math.max(0, Math.floor(Math.min(y0, y1)))
  const width = Math.min(canvas.width, Math.ceil(Math.max(x0, x1))) - left
  const height = Math.min(canvas.height, Math.ceil(Math.max(y0, y1))) - top
  if (width <= 0 || height <= 0) return false
  const printed = original.getImageData(left, top, width, height).data
  const omittedText = context.getImageData(left, top, width, height).data
  const changed = new Uint8Array(width)
  for (let byte = 0; byte < printed.length; byte++) {
    if (printed[byte] !== omittedText[byte]) changed[(byte >> 2) % width] = 1
  }
  let start = x
  return mark.glyphs.every((glyph, i) => {
    const advance = advances[i]
    const [from] = viewport.convertToViewportPoint(start + .2 * advance, y)
    const [to] = viewport.convertToViewportPoint(start + .8 * advance, y)
    start += advance
    return !glyph.unicode.trim() || changed.subarray(Math.ceil(from) - left, Math.ceil(to) - left).some(Boolean)
  })
}

function abortError(signal) {
  return signal?.reason?.name === 'AbortError' ? signal.reason : new DOMException('Page preparation cancelled', 'AbortError')
}

function checkAbort(signal) {
  if (signal?.aborted) throw abortError(signal)
}

async function* pdfPages(file, signal, { maxWidth, verifyTempoInk } = {}) {
  checkAbort(signal)
  const data = await file.arrayBuffer()
  checkAbort(signal)
  const loadingTask = pdfjs.getDocument({ data })
  let renderTask, destroying, failed = false
  const destroy = () => destroying ??= loadingTask.destroy()
  const cancel = () => {
    renderTask?.cancel()
    // The finally block awaits this same cleanup. Attach a handler immediately
    // since abort can fire while a different PDF.js promise is still pending.
    destroy().catch(() => {})
  }
  signal?.addEventListener('abort', cancel, { once: true })
  if (signal?.aborted) cancel()
  try {
    checkAbort(signal)
    const pdf = await loadingTask.promise
    for (let n = 1; n <= pdf.numPages; n++) {
      checkAbort(signal)
      const page = await pdf.getPage(n)
      checkAbort(signal)
      const raw = page.getViewport({ scale: 1 })
      const viewport = page.getViewport({ scale: Math.min(DPI / 72, maxWidth ? maxWidth / raw.width : Infinity) })
      const canvas = Object.assign(document.createElement('canvas'), { width: viewport.width, height: viewport.height })
      const context = canvas.getContext('2d')
      context.fillStyle = '#fff'
      context.fillRect(0, 0, canvas.width, canvas.height)
      // "print" renders without waiting for animation frames, which stop in a background tab.
      const render = async (target, operationsFilter) => {
        checkAbort(signal)
        renderTask = page.render({ canvasContext: target, canvas: target.canvas, viewport, intent: 'print', operationsFilter })
        try { await renderTask.promise } finally { renderTask = null }
      }
      await render(context)
      checkAbort(signal)
      // Text items in page-image pixels: x/y is the start of the baseline, h the font height.
      const { items, styles } = await page.getTextContent()
      const invisibleDuplicates = verifyTempoInk && await invisibleTempoDuplicates(page, items, pdfjs.OPS,
        (source, mark, item) => printedTempoHasInk(source, mark, item, viewport, context, render))
      checkAbort(signal)
      const text = items
        .filter((item) => item.str?.trim())
        .map((item) => {
          const t = pdfjs.Util.transform(viewport.transform, item.transform)
          return { str: item.str, x: t[4], y: t[5], h: Math.hypot(t[2], t[3]), w: item.width * viewport.scale,
            source: 'pdf-text', fontName: item.fontName, fontFamily: styles[item.fontName]?.fontFamily,
            ...(invisibleDuplicates && invisibleDuplicates.has(item) && { invisibleTempoDuplicate: true }),
            raw: { str: item.str, transform: [...item.transform], width: item.width, height: item.height } }
        })
      const result = await finish(canvas, text)
      if (signal?.aborted) URL.revokeObjectURL(result.url)
      checkAbort(signal)
      yield { ...result, page: n, pageCount: pdf.numPages }
    }
  } catch (error) {
    failed = true
    throw signal?.aborted ? abortError(signal) : error
  } finally {
    signal?.removeEventListener('abort', cancel)
    try { await destroy() } catch (error) { if (!failed && !signal?.aborted) throw error }
  }
}

async function imagePage(file) {
  const bitmap = await createImageBitmap(file) // applies the photo's EXIF rotation
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height))
  const canvas = Object.assign(document.createElement('canvas'), { width: bitmap.width * scale, height: bitmap.height * scale })
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  return finish(canvas)
}

/** All pages in order. Optional third argument: {signal}; returned URLs belong to the caller. */
export async function loadPages(files, onProgress = () => {}, { signal, maxWidth, verifyTempoInk = true, onPage = () => {} } = {}) {
  const pages = []
  try {
    for (const [fileIndex, file] of Array.from(files).entries()) {
      checkAbort(signal)
      const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name)
      if (isPdf) for await (const page of pdfPages(file, signal, { maxWidth, verifyTempoInk })) {
        page.fileIndex = fileIndex
        onProgress(pages.push(page))
        onPage(page)
      }
      else {
        const page = await imagePage(file)
        Object.assign(page, { fileIndex, page: 1, pageCount: 1 })
        pages.push(page)
        onPage(page)
        checkAbort(signal)
        onProgress(pages.length)
      }
    }
    checkAbort(signal)
    return pages
  } catch (error) {
    pages.forEach(page => URL.revokeObjectURL(page.url))
    throw signal?.aborted ? abortError(signal) : error
  }
}
