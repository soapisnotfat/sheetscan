// Replay PDF.js attribution and tempo annotation from a saved Worker score.
// CHROMIUM_PATH=/usr/bin/chromium node bench/probe_numeric_tempo_duplicates.mjs
// Add --expect-fixed when testing a candidate for the hidden-overlap gap.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from '../web/node_modules/vite/dist/node/index.js'
import { chromium } from '../web/node_modules/playwright/index.mjs'

const root = fileURLToPath(new URL('../web/', import.meta.url))
const dependencies = await realpath(new URL('../web/node_modules/', import.meta.url))
const fixtureDirectory = new URL('./fixtures/tempo-duplicate-overlap/', import.meta.url)
const caseIds = ['same-anchor', 'hidden-overlap', 'visible-return', 'visible-overlap']
const fixtures = await Promise.all(caseIds.map(async id => [id,
  (await readFile(new URL(`${id}.pdf`, fixtureDirectory))).toString('base64'),
]))
const xml = await readFile(new URL('worker.musicxml', fixtureDirectory), 'utf8')
const cacheDir = await mkdtemp(join(tmpdir(), 'tempo-replay-vite-'))
const server = await createServer({
  root, cacheDir, configFile: false,
  server: { host: '127.0.0.1', port: 0, fs: { allow: [root, dependencies] } },
  plugins: [{ name: 'tempo-replay', configureServer(server) {
    server.middlewares.use('/tempo-replay', (_request, response) => {
      response.setHeader('Content-Type', 'text/html')
      response.end('<!doctype html><title>Tempo annotation replay</title>')
    })
  } }],
})
await server.listen()
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
try {
  const page = await browser.newPage()
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/tempo-replay`)
  const results = await page.evaluate(async ({ fixtures, xml }) => {
    const { loadPages } = await import('/src/input.js')
    const { prepareMetadata } = await import('/src/metadata.js')
    const { annotate, tokens } = await import('/src/annotate.js')
    const pdfjs = await import('/node_modules/pdfjs-dist/build/pdf.mjs')
    const worker = await import('/node_modules/pdfjs-dist/build/pdf.worker.min.mjs?url')
    pdfjs.GlobalWorkerOptions.workerSrc = worker.default
    const { OPS } = pdfjs
    const score = new DOMParser()
    const written = doc => [...doc.querySelectorAll('measure > note, measure > attributes')].map(el => el.outerHTML).join('')
    const results = {}
    for (const [id, base64] of fixtures) {
      const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0))
      const file = new File([bytes], `${id}.pdf`, { type: 'application/pdf' })
      const pages = await loadPages([file])
      const doc = score.parseFromString(xml, 'application/xml')
      const before = written(doc)
      const task = pdfjs.getDocument({ data: bytes })
      try {
        const prepared = await prepareMetadata(pages, pages.map(page => page.text), doc, { readTempoNumber: async () => null })
        annotate(doc, prepared.text.map(tokens), prepared)
        if (written(doc) !== before) throw Error('Tempo annotation changed written notes or attributes')
        const pdf = await task.promise
        const source = await pdf.getPage(1)
        const { fnArray, argsArray } = await source.getOperatorList({ intent: 'print' })
        let mode = 0
        const modes = [], stack = []
        for (const [index, op] of fnArray.entries()) {
          if (op === OPS.save) stack.push(mode)
          if (op === OPS.restore) mode = stack.pop()
          if (op === OPS.setTextRenderingMode) mode = argsArray[index][0]
          if (op === OPS.showText) modes.push(mode)
        }
        const marks = [...doc.querySelectorAll('measure > direction:has(metronome)')].map(direction => {
          let anchor = direction.nextElementSibling
          while (anchor && anchor.localName !== 'note') anchor = anchor.nextElementSibling
          return { bpm: Number(direction.querySelector('per-minute').textContent), anchor: anchor.id.split('-')[0] }
        })
        const digest = await crypto.subtle.digest('SHA-256', pages[0].png)
        const raster = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
        results[id] = { modes, raster, marks }
      } finally {
        await task.destroy()
        for (const page of pages) URL.revokeObjectURL(page.url)
      }
    }
    return results
  }, { fixtures, xml })
  const fixed = process.argv.includes('--expect-fixed')
  const marks = (anchorIds, tempos) => anchorIds.map((anchor, i) => ({ anchor, bpm: tempos[i] }))
  const genuine = marks(['n3', 'n4', 'n5', 'n7'], [96, 96, 120, 96])
  const returned = marks(['n3', 'n5', 'n7'], [96, 120, 96])
  assert.deepEqual(results['same-anchor'].marks, marks(['n2', 'n4', 'n6'], [96, 120, 96]))
  assert.deepEqual(results['hidden-overlap'].marks, fixed ? returned : genuine)
  assert.deepEqual(results['visible-overlap'].marks, genuine)
  assert.deepEqual(results['visible-return'].marks, returned)
  assert.deepEqual(results['hidden-overlap'].modes, [0, 3, 0, 0])
  assert.deepEqual(results['visible-overlap'].modes, [0, 0, 0, 0])
  assert.equal(results['hidden-overlap'].raster, results['visible-return'].raster)
  assert.notEqual(results['visible-overlap'].raster, results['visible-return'].raster)
  console.log(JSON.stringify(results, null, 2))
} finally {
  await browser.close()
  await server.close()
  await rm(cacheDir, { recursive: true, force: true })
}
