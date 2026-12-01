// Run against a locally served SDK build using Chromium with JSPI support.
// node bench/test_meter_worker.mjs http://127.0.0.1:8080/sdk/ [modelBase]
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from '../web/node_modules/playwright/index.mjs'

const sdkBase = new URL(process.argv[2])
const modelBase = new URL(process.argv[3] ?? './', sdkBase).href
const fixture = new URL('./fixtures/meter-worker-six-eight.pdf', import.meta.url)
const pdf = (await readFile(fixture)).toString('base64')
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })

try {
  const page = await browser.newPage()
  await page.goto(new URL('sample.png', sdkBase).href)
  const score = await page.evaluate(async ({ sdkUrl, modelBase, pdf }) => {
    const { createScoreConverter } = await import(sdkUrl)
    const Worker = window.Worker
    let workerXml
    window.Worker = class extends Worker {
      constructor(...args) {
        super(...args)
        this.addEventListener('message', ({ data }) => {
          if (data?.type === 'result' && typeof data.xml === 'string') workerXml = data.xml
        })
      }
    }
    const converter = createScoreConverter({ modelBase })
    const measures = (xml) => {
      const doc = new DOMParser().parseFromString(xml, 'application/xml')
      let divisions = 1
      return [...doc.querySelectorAll('score-partwise > part > measure')].map((measure) => {
        const read = (selector) => measure.querySelector(selector)?.textContent
        divisions = Number(read('attributes > divisions') ?? divisions)
        const beats = read('attributes > time > beats')
        const time = beats ? `${beats}/${read('attributes > time > beat-type')}` : null
        const notes = [...measure.querySelectorAll('note')].map((note) => {
          const text = (selector) => note.querySelector(selector)?.textContent
          return [text('pitch > step'), Number(text('pitch > octave')),
            Number(text('pitch > alter') ?? 0), Number(text('duration')) / divisions]
        })
        return { time, notes }
      })
    }
    try {
      const bytes = Uint8Array.from(atob(pdf), (char) => char.charCodeAt(0))
      const file = new File([bytes], 'meter-worker-six-eight.pdf', { type: 'application/pdf' })
      const result = await converter.convert([file], { signal: AbortSignal.timeout(120_000) })
      if (!workerXml) throw Error('Recognition Worker did not emit a score')
      return { worker: measures(workerXml), final: measures(result.musicxml), meters: result.audit.printedMeters }
    } finally {
      converter.close()
      window.Worker = Worker
    }
  }, { sdkUrl: new URL('sheetscan.js', sdkBase).href, modelBase, pdf })

  const expected = ['C', 'CDEFGA', 'CDE', 'CDE'].map((steps, index) => ({
    time: ['6/8', null, '3/8', null][index],
    notes: [...steps].map((step) => [step, 4, 0, 0.5]),
  }))
  assert.deepEqual(score.worker, expected, 'Recognition Worker score')
  assert.deepEqual(score.final, expected, 'Final SDK score')
  const opening = score.meters.find((mark) => mark.measure === 1)
  assert.equal(opening?.numerator, 6)
  assert.equal(opening.denominator, 8)
  assert.ok(opening.margin < 0.04 && opening.centeredMargin >= 0.04)
  console.log('Recovered the printed 6/8 pickup and retained the later 3/8 and all 13 notes.')
} finally {
  await browser.close()
}
