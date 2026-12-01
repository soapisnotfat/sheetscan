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
