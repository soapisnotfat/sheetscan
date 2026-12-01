import { createResourceClient } from './resources.js'
// Text on pages which have no text layer (scans, photos), for title, lyrics and chord
// symbols. Its pinned code and language data are same-origin static resources.

// Match Tesseract's core preference using two one-function Wasm modules.
const moduleHeader = [0,97,115,109,1,0,0,0,1,4,1,96,0,0,3,2,1,0]
// i8x16.splat and i8x16.relaxed_swizzle
const simdProbe = new Uint8Array([...moduleHeader,10,9,1,7,0,65,0,253,15,26,11])
const relaxedSIMDProbe = new Uint8Array([...moduleHeader,10,16,1,14,0,65,0,253,15,65,0,253,15,253,128,2,26,11])

export function createOCR(resources) {
const { assetBytes, runtimeURL } = resources
let worker

let nativeWorker, closed = false, sequence = 0
const pending = new Map()
const aborted = () => new DOMException('Text recognition cancelled', 'AbortError')
function close() {
  closed = true
  nativeWorker?.terminate()
  nativeWorker = undefined
  worker = undefined
  last = Promise.resolve()
  for (const request of pending.values()) request.reject(aborted())
  pending.clear()
}
function send(action, payload) {
  if (closed) return Promise.reject(aborted())
  const jobId = String(++sequence)
  return new Promise((resolve, reject) => {
    pending.set(jobId, { resolve, reject })
    nativeWorker.postMessage({ workerId: 'owned-ocr', jobId, action, payload })
  })
}
async function imageBytes(image) {
  if (image instanceof Uint8Array) return image
  const blob = await new Promise(resolve => image.toBlob(resolve, 'image/png'))
  return new Uint8Array(await blob.arrayBuffer())
}
async function start() {
  const variant = WebAssembly.validate(relaxedSIMDProbe) ? 'relaxedsimd-' : WebAssembly.validate(simdProbe) ? 'simd-' : ''
  const workerURL = runtimeURL('tesseract/worker.min.js')
  const corePath = runtimeURL(`tesseract/core/tesseract-core-${variant}lstm.wasm.js`)
  await Promise.all([assetBytes(workerURL), assetBytes(corePath)])
  if (closed) throw aborted()
  // Use the pinned worker's existing protocol directly so startup itself is
  // cancellable. No library-global Worker, job queue or rejected promise survives.
  nativeWorker = new Worker(workerURL)
  nativeWorker.onmessage = ({ data }) => {
    const request = pending.get(data.jobId)
    if (!request || data.status === 'progress') return
    pending.delete(data.jobId)
    if (data.status === 'resolve') request.resolve({ data: data.data })
    else request.reject(Object.assign(new Error(String(data.data)), { code: 'OCR_WORKER_FAILED', resourceURL: workerURL }))
  }
  nativeWorker.onerror = event => {
    const error = Object.assign(new Error(event.message || 'Text recognition worker failed'), { code: 'OCR_WORKER_FAILED', resourceURL: event.filename || workerURL })
    for (const request of pending.values()) request.reject(error)
    pending.clear()
  }
  await send('load', { options: { lstmOnly: true, corePath, logging: false } })
  const languages = await Promise.all(['eng', 'deu'].map(async code => ({ code, data: new Uint8Array(await assetBytes(runtimeURL('tesseract/lang/' + code + '.traineddata.gz'))) })))
  await send('loadLanguage', { langs: languages, options: { cacheMethod: 'none', gzip: true, lstmOnly: true } })
  await send('initialize', { langs: ['eng', 'deu'], oem: 1, config: {} })
  const made = {
    setParameters: params => send('setParameters', { params }),
    recognize: async (image, options = {}, output = { text: true }) => send('recognize', { image: await imageBytes(image), options, output }),
  }
  await made.setParameters({ tessedit_pageseg_mode: '11' })
  return made
}

function getWorker() {
  if (!worker) {
    const starting = start()
    worker = starting
    starting.catch(() => {
      if (worker !== starting) return
      nativeWorker?.terminate()
      nativeWorker = undefined
      worker = undefined
    })
  }
  return worker
}

let last = Promise.resolve()

/** Words on a page image as the tokens annotate.js takes: [{str, x, y, h, w}]. */
function ocr(page) {
  return (last = last.catch(() => {}).then(() => read(page))) // the worker takes one page at a time
}

/** Read the printed count above a model-detected multirest; stays on this device. */
function readNumber(page, box) {
  return (last = last.catch(() => {}).then(() => readDigits(page, box)))
}

async function readDigits(page, [left, top, right, bottom]) {
  if (right <= left || bottom <= top) return null
  const made = await getWorker()
  const bitmap = await createImageBitmap(new Blob([page.png], { type: 'image/png' }))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round((right - left) * 4) + 48
  canvas.height = Math.round((bottom - top) * 4) + 48
  const context = canvas.getContext('2d', { willReadFrequently: true })
  context.fillStyle = '#fff'
  context.fillRect(0, 0, canvas.width, canvas.height)
  context.drawImage(bitmap, left, top, right - left, bottom - top, 24, 24, canvas.width - 48, canvas.height - 48)
  bitmap.close()
  const original = context.getImageData(0, 0, canvas.width, canvas.height)
  // Whole-word OCR can collapse adjacent narrow digits (e.g. "11" -> "1").
  // Their serifs can overlap in x, so use connected ink rather than column gaps.
  const labels = new Int32Array(canvas.width * canvas.height), components = []
  const ink = index => {
    const i = index * 4
    return (original.data[i] + original.data[i + 1] + original.data[i + 2]) / 3 < 160
  }
  for (let seed = 0; seed < labels.length; seed++) {
    if (labels[seed] || !ink(seed)) continue
    const id = components.length + 1, pending = [seed], glyph = { id, left: canvas.width, right: 0, top: canvas.height, bottom: 0, area: 0 }
    labels[seed] = id
    while (pending.length) {
      const index = pending.pop(), x = index % canvas.width, y = Math.floor(index / canvas.width)
      glyph.left = Math.min(glyph.left, x); glyph.right = Math.max(glyph.right, x + 1)
      glyph.top = Math.min(glyph.top, y); glyph.bottom = Math.max(glyph.bottom, y + 1); glyph.area++
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy, next = ny * canvas.width + nx
        if (nx >= 0 && nx < canvas.width && ny >= 0 && ny < canvas.height && !labels[next] && ink(next)) { labels[next] = id; pending.push(next) }
      }
    }
    components.push(glyph)
  }
  const glyphs = components.filter(g => g.area >= 20 && g.bottom - g.top >= (canvas.height - 48) * .25).sort((a, b) => a.left - b.left)
  const separate = glyphs.length >= 2 && glyphs.length <= 3 && glyphs.every(g => g.right - g.left >= 4 && g.bottom - g.top >= (canvas.height - 48) * .25)
  const readings = []
  try {
    for (const [mode, binary] of [[7, false], [7, true], [13, true]]) {
      const pixels = new ImageData(new Uint8ClampedArray(original.data), original.width, original.height)
      if (binary) for (let i = 0; i < pixels.data.length; i += 4) {
        const value = (pixels.data[i] + pixels.data[i + 1] + pixels.data[i + 2]) / 3 >= 160 ? 255 : 0
        pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = value
      }
      context.putImageData(pixels, 0, 0)
      await made.setParameters({ tessedit_pageseg_mode: String(mode), tessedit_char_whitelist: '0123456789' })
      const { data } = await made.recognize(canvas)
      const text = data.text.replace(/\s/g, '')
      if (/^\d{1,3}$/.test(text) && +text >= 2 && +text <= 256 && data.confidence >= 55)
        readings.push({ value: +text, score: data.confidence, mode })
    }
    if (separate) for (const binary of [false, true]) {
      const digits = [], scores = []
      for (const glyph of glyphs) {
        const part = document.createElement('canvas')
        part.width = glyph.right - glyph.left + 48; part.height = glyph.bottom - glyph.top + 48
        const target = part.getContext('2d', { willReadFrequently: true })
        target.fillStyle = '#fff'; target.fillRect(0, 0, part.width, part.height)
        const isolated = target.getImageData(0, 0, part.width, part.height)
        for (let y = glyph.top; y < glyph.bottom; y++) for (let x = glyph.left; x < glyph.right; x++) {
          const index = y * canvas.width + x
          if (labels[index] !== glyph.id) continue
          const dest = ((y - glyph.top + 24) * part.width + x - glyph.left + 24) * 4
          isolated.data.set(original.data.subarray(index * 4, index * 4 + 4), dest)
        }
        target.putImageData(isolated, 0, 0)
        if (binary) {
          const pixels = target.getImageData(0, 0, part.width, part.height)
          for (let i = 0; i < pixels.data.length; i += 4) {
            const value = (pixels.data[i] + pixels.data[i + 1] + pixels.data[i + 2]) / 3 >= 160 ? 255 : 0
            pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = value
          }
          target.putImageData(pixels, 0, 0)
        }
        await made.setParameters({ tessedit_pageseg_mode: '10', tessedit_char_whitelist: '0123456789' })
        const { data } = await made.recognize(part)
        digits.push(data.text.trim()); scores.push(data.confidence)
      }
      const text = digits.join(''), score = Math.min(...scores)
      if (digits.every(digit => /^\d$/.test(digit)) && +text >= 2 && +text <= 256 && score >= 55)
        readings.push({ value: +text, score, mode: 'separate-glyphs' })
    }
  } finally {
    await made.setParameters({ tessedit_pageseg_mode: '11', tessedit_char_whitelist: '' })
  }
  const counts = new Map()
  for (const r of readings) counts.set(r.value, (counts.get(r.value) ?? 0) + 1)
  const best = [...counts].sort((a, b) => b[1] - a[1])[0]
  return best && best[1] >= 2 ? { value: best[0], agreement: best[1], observations: readings } : null
}

async function read(page) {
  const { data } = await (await getWorker()).recognize(new Uint8Array(page.png), {}, { blocks: true })
  return (data.blocks ?? [])
    .flatMap((block) => block.paragraphs)
    .flatMap((paragraph) => paragraph.lines)
    .flatMap((line) => line.words)
    // Notes and beams come out as low-confidence scraps. Besides words, keep the hyphens
    // between syllables and the "= 120" of a metronome mark.
    .filter((word) => word.confidence > 55 && /\p{L}|^-+$|=|^\d{2,3}\)?$/u.test(word.text))
    .map(({ text, bbox }) => ({ str: text, x: bbox.x0, w: bbox.x1 - bbox.x0, y: bbox.y1, h: bbox.y1 - bbox.y0 }))
}

return { ocr, readNumber, close }
}

// Standalone viewer compatibility. SDK conversions always use their own instance.
let viewerOCR
function defaultOCR() {
  if (!viewerOCR) {
    const directory = new URL('.', import.meta.url)
    const base = /\/(?:src|assets)\/$/.test(directory.pathname) ? new URL('..', directory).href : directory.href
    viewerOCR = createOCR(createResourceClient(base))
  }
  return viewerOCR
}
export const ocr = (...args) => defaultOCR().ocr(...args)
export const readNumber = (...args) => defaultOCR().readNumber(...args)
