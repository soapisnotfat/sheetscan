const LABEL = /^[♩𝅘𝅥𝅗𝅥♪𝅘𝅥𝅮𝅝𝅘𝅥𝅯𝅘𝅥𝅰𝅘𝅥𝅱\uECA2-\uECAE\uE1D3\uE1D5\uE1D7\uF071\uF068\uF065]\s*\.?\s*=\s*(?:ca\.?\s*)?\d{2,3}$/u
const normalized = text => text.trim().replace(/\s+/g, ' ')

function overlaps(first, second) {
  return first !== second && first.fontName === second.fontName
    && normalized(first.str) === normalized(second.str)
    && Math.abs(first.transform[4] - second.transform[4]) < .25 * Math.min(first.width, second.width)
    && Math.abs(first.transform[5] - second.transform[5]) < Math.min(first.height, second.height)
}

// This is a whitelist for simple raster-overlay pages, not a PDF graphics interpreter.
// Every command is scoped. An unfamiliar command or a later image can change what paints.
function paintedText({ fnArray, argsArray }, ops) {
  if (fnArray.length !== argsArray.length) return []
  const text = []
  const harmless = [ops.dependency, ops.setLineWidth, ops.setMiterLimit]
  const shape = (block, expected) => block.length === expected.length
    && block.every(([operator], index) => operator === expected[index])
  for (let start = 0; start < fnArray.length;) {
    if (fnArray[start] !== ops.save) return []
    const end = fnArray.indexOf(ops.restore, start + 1)
    if (end < 0) return []
    const block = fnArray.slice(start + 1, end).map((operator, index) => [operator, argsArray[start + index + 1], start + index + 1])
      .filter(([operator]) => !harmless.includes(operator))
    start = end + 1
    if (!text.length && shape(block, [ops.transform, ops.paintImageXObject])) continue
    const paint = block[3]?.[0] === ops.setTextRenderingMode ? block.splice(3, 1)[0][1][0] : 0
    if (![0, 3].includes(paint)
      || !shape(block, [ops.beginText, ops.setTextMatrix, ops.setFont, ops.showText, ops.endText])) return []
    const [a, b, c, d, x, y] = block[1][1][0]
    const [font, size] = block[2][1]
    const glyphs = block[3][1][0]
    if (a !== 1 || b !== 0 || c !== 0 || d !== 1 || !Number.isFinite(x) || !Number.isFinite(y)
      || !(size > 0) || !glyphs.length || !glyphs.every(glyph => typeof glyph?.unicode === 'string'
        && (glyph.isInFont === true || !glyph.unicode.trim()) && !glyph.operatorListId)) return []
    const str = normalized(glyphs.map(glyph => glyph.unicode).join(''))
    if (!str) return []
    text.push({ x, y, font, size, paint, str, glyphs, index: block[3][2] })
  }
  return text
}

function matchesItem(mark, item, view) {
  const [a, b, c, d, x, y] = item.transform
  const [left, bottom, right, top] = view
  const close = (first, second) => Math.abs(first - second) < .01
  return normalized(item.str) === mark.str && item.fontName === mark.font
    && close(a, mark.size) && b === 0 && c === 0 && close(d, mark.size)
    && close(x, mark.x) && close(y, mark.y)
    && x >= left && y >= bottom && x + item.width <= right && y + item.height <= top
}

export async function invisibleTempoDuplicates(page, items, ops, hasInk) {
  // Preserve all extracted text unless a nearby complete label warrants inspection.
  const duplicates = new Set()
  try {
    const labels = items.filter(item => LABEL.test(item.str?.trim() ?? ''))
    if (page.rotate !== 0 || page.userUnit !== 1 || !labels.some(item => labels.some(other => overlaps(item, other)))) return duplicates
    const text = items.filter(item => item.str?.trim())
    const source = await page.getOperatorList({ intent: 'print' })
    const operators = paintedText(source, ops)
    if (operators.length !== text.length) return duplicates
    const modes = new Map()
    for (const mark of operators) {
      const matching = text.filter(item => matchesItem(mark, item, page.view))
      if (matching.length !== 1 || modes.has(matching[0])) return duplicates
      modes.set(matching[0], mark)
    }
    let printed = null
    for (const label of labels) {
      if (modes.get(label)?.paint !== 3) continue
      const matching = labels.filter(other => modes.get(other)?.paint === 0 && overlaps(label, other))
      if (matching.length !== 1) continue
      // Keep the optional proof to one extra draw per page.
      if (printed && matching[0] !== printed) return new Set()
      printed = matching[0]
      duplicates.add(label)
    }
    if (printed && !await hasInk(source, modes.get(printed), printed)) return new Set()
  } catch {
    // Metadata proof is optional. Rendering and regular text extraction already succeeded.
    return new Set()
  }
  return duplicates
}
