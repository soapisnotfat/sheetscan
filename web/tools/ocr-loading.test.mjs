import assert from 'node:assert/strict'
import test from 'node:test'
import { createOCR } from '../src/ocr.js'

for (const [core, supported] of [
  ['relaxedsimd-', [true]],
  ['simd-', [false, true]],
  ['', [false, false]],
]) {
  test(`OCR fetches only the pinned ${core || 'scalar '}core and its required files`, async t => {
    const runtimeURL = path => `https://example.test/runtime/${path}`
    const workerURL = runtimeURL('tesseract/worker.min.js')
    const corePath = runtimeURL(`tesseract/core/tesseract-core-${core}lstm.wasm.js`)
    const files = []
    const featureResults = [...supported]
    t.mock.method(WebAssembly, 'validate', () => featureResults.shift())
    const priorWorker = globalThis.Worker
    globalThis.Worker = class {
      constructor(url) { assert.equal(url, workerURL) }
      postMessage({ action, payload, jobId }) {
        if (action === 'load') assert.equal(payload.options.corePath, corePath)
        queueMicrotask(() => this.onmessage({ data: { status: 'resolve', jobId, data: {} } }))
      }
      terminate() {}
    }
    t.after(() => { globalThis.Worker = priorWorker })
    const ocr = createOCR({
      runtimeURL,
      async assetBytes(url) {
        files.push(url)
        return new ArrayBuffer(0)
      },
      async prepareResources() { assert.fail('OCR fetched the whole runtime group') },
    })
    try {
      assert.deepEqual(await ocr.ocr({ png: new ArrayBuffer(0) }), [])
      assert.deepEqual(files, [
        workerURL,
        corePath,
        runtimeURL('tesseract/lang/eng.traineddata.gz'),
        runtimeURL('tesseract/lang/deu.traineddata.gz'),
      ])
      assert.deepEqual(featureResults, [])
    } finally { ocr.close() }
  })
}

function recordWorkerTerminations(t) {
  const workers = []
  const priorWorker = globalThis.Worker
  globalThis.Worker = class {
    terminations = 0
    constructor() { workers.push(this) }
    postMessage({ jobId }) {
      queueMicrotask(() => this.onmessage({ data: { status: 'resolve', jobId, data: {} } }))
    }
    terminate() { this.terminations++ }
  }
  t.after(() => { globalThis.Worker = priorWorker })
  return () => workers.map(worker => worker.terminations)
}

test('OCR terminates a failed startup before retrying for the next queued page', async t => {
  const terminations = recordWorkerTerminations(t)
  let unavailable = true
  const ocr = createOCR({
    runtimeURL: path => `https://example.test/runtime/${path}`,
    async assetBytes(url) {
      if (unavailable && url.endsWith('/eng.traineddata.gz')) {
        unavailable = false
        throw new Error('OCR language download failed')
      }
      return new ArrayBuffer(0)
    },
  })
  t.after(() => ocr.close())
  const page = { png: new ArrayBuffer(0) }
  const first = ocr.ocr(page)
  const queued = ocr.ocr(page)
  await assert.rejects(first, /OCR language download failed/)
  assert.deepEqual(await queued, [])
  assert.deepEqual(terminations(), [1, 0])
  ocr.close()
  ocr.close()
  assert.deepEqual(terminations(), [1, 1])
})

test('OCR cancellation during language loading terminates the startup worker only once', async t => {
  const terminations = recordWorkerTerminations(t)
  let languageRequested, finishDownload
  const requested = new Promise(resolve => { languageRequested = resolve })
  const download = new Promise(resolve => { finishDownload = resolve })
  const ocr = createOCR({
    runtimeURL: path => `https://example.test/runtime/${path}`,
    async assetBytes(url) {
      if (url.endsWith('/eng.traineddata.gz')) {
        languageRequested()
        await download
      }
      return new ArrayBuffer(0)
    },
  })
  t.after(() => ocr.close())
  const cancelled = assert.rejects(ocr.ocr({ png: new ArrayBuffer(0) }), { name: 'AbortError' })
  await requested
  ocr.close()
  ocr.close()
  finishDownload()
  await cancelled
  assert.deepEqual(terminations(), [1])
})
