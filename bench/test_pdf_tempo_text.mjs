import assert from 'node:assert/strict'
import test from 'node:test'
import { invisibleTempoDuplicates } from '../web/src/pdf-tempo-text.js'

const operators = ['save', 'restore', 'transform', 'paintImageXObject', 'dependency', 'setLineWidth',
  'setMiterLimit', 'beginText', 'endText', 'setTextMatrix', 'setTextRenderingMode', 'setFont', 'showText',
  'setGState', 'clip', 'setTextRise']
const ops = Object.fromEntries(operators.map((name, index) => [name, index + 1]))
const item = (x, y, str = '♩ = 96') => ({ str, fontName: 'font', width: 26, height: 10, transform: [10, 0, 0, 10, x, y] })
const printed = item(20, 70)
const hidden = item(22, 66)
const later = item(64, 70)
const draw = (text, mode, extra = []) => [
  ['save'], ['beginText'], ['setTextMatrix', [[1, 0, 0, 1, ...text.transform.slice(4)]]],
  ['setFont', [text.fontName, 10]], ...extra, ['setTextRenderingMode', [mode]],
  ['showText', [[...text.str].map(unicode => ({ unicode, isInFont: unicode !== ' ' }))]], ['endText'], ['restore'],
]
const page = commands => ({
  rotate: 0, userUnit: 1, view: [0, 0, 100, 100],
  async getOperatorList() {
    return { fnArray: commands.map(([name]) => ops[name]), argsArray: commands.map(([, args]) => args) }
  },
})
const proven = async () => true

test('removes only an invisible sibling of the uniquely paired label with ink', async () => {
  const commands = [...draw(hidden, 3), ...draw(printed, 0), ...draw(later, 0)]
  const labels = [hidden, printed, later]
  const result = await invisibleTempoDuplicates(page(commands), labels, ops, async (source, mark, target) => {
    assert.equal(source.fnArray[mark.index], ops.showText)
    assert.equal(target, printed)
    assert.equal(mark.paint, 0)
    return true
  })
  assert.deepEqual([...result], [hidden])
  assert.equal((await invisibleTempoDuplicates(page(commands), labels, ops, async () => false)).size, 0)
})

test('preserves printed repeats, a lone invisible label, and ambiguous source items', async () => {
  const scenarios = [
    [[...draw(printed, 0), ...draw(hidden, 0)], [printed, hidden]],
    [[...draw(hidden, 3), ...draw(later, 0)], [hidden, later]],
    [[...draw(printed, 0), ...draw(hidden, 3)], [printed, hidden, { ...hidden }]],
    [[...draw(printed, 0), ...draw(hidden, 3)], [{ ...printed, str: '♩ = 96 ♩ = 96' }, hidden]],
  ]
  for (const [commands, labels] of scenarios) {
    assert.equal((await invisibleTempoDuplicates(page(commands), labels, ops, proven)).size, 0)
  }
})

test('abstains on inherited paint changes, clipping, rise, CTM, and later overpainting', async () => {
  const unsupported = [['setGState', [['ca', 0]]], ['clip'], ['setTextRise', [4]],
    ['transform', [1, 0, 0, 1, 4, 0]]]
  for (const operation of unsupported) {
    const commands = [...draw(printed, 0, [operation]), ...draw(hidden, 3)]
    assert.equal((await invisibleTempoDuplicates(page(commands), [printed, hidden], ops, proven)).size, 0)
  }
  const commands = [...draw(printed, 0), ...draw(hidden, 3), ['save'],
    ['transform', [1, 0, 0, 1, 0, 0]], ['paintImageXObject', ['image', 100, 100]], ['restore']]
  assert.equal((await invisibleTempoDuplicates(page(commands), [printed, hidden], ops, proven)).size, 0)
})
