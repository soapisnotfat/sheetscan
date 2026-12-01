// Source-only metadata preprocessing. All image/OCR work stays on this device.
// This module never reads reference pitches, target tempos or expected bar IDs.
import { readNumber } from './ocr.js'

const BEATS = { whole: 4, half: 2, quarter: 1, eighth: .5, '16th': .25, '32nd': .125, '64th': .0625 }
const UNIT_TEXT = { quarter: 'q', half: 'h', eighth: 'e' }

export function quarterTempo({ bpm, unit, dotted = false }) {
  return bpm > 0 && BEATS[unit] ? bpm * BEATS[unit] * (dotted ? 1.5 : 1) : null
}

/** Preserve the printed beat and dot; sound is exact quarter-note BPM. */
export function tempoDirection(doc, { bpm, unit, dotted = false, words }) {
  const el = (name, text) => Object.assign(doc.createElement(name), text == null ? {} : { textContent: String(text) })
  const direction = el('direction')
  direction.setAttribute('placement', 'above')
  if (words) direction.appendChild(el('direction-type')).append(el('words', words))
  const soundTempo = quarterTempo({ bpm, unit, dotted })
  if (soundTempo != null) {
    const mark = direction.appendChild(el('direction-type')).appendChild(el('metronome'))
    mark.append(el('beat-unit', unit), ...(dotted ? [el('beat-unit-dot')] : []), el('per-minute', bpm))
    const sound = direction.appendChild(el('sound'))
    sound.setAttribute('tempo', String(Number(soundTempo.toFixed(8))))
  }
  return direction
}

function componentImage(data, width, height, box, maxBrightness = 160) {
  const [left, top, right, bottom] = box.map(Math.round), w = right-left, h = bottom-top
  const ink = new Uint8Array(w*h), seen = new Uint8Array(w*h), components = []
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const at = ((top+y)*width+left+x)*4
    ink[y*w+x] = data[at+3] > 128 && data[at]+data[at+1]+data[at+2] < 3*maxBrightness ? 1 : 0
  }
  for (let start = 0; start < ink.length; start++) {
    if (!ink[start] || seen[start]) continue
    const todo = [start], pixels = []
    let x0 = w, y0 = h, x1 = 0, y1 = 0
    seen[start] = 1
    while (todo.length) {
      const i = todo.pop(), x = i%w, y = Math.floor(i/w)
      pixels.push(i); x0=Math.min(x0,x); y0=Math.min(y0,y); x1=Math.max(x1,x); y1=Math.max(y1,y)
      for (const [dx,dy] of [[-1,0],[1,0],[0,-1],[0,1]]) {
        const nx=x+dx, ny=y+dy, next=ny*w+nx
        if (nx>=0 && nx<w && ny>=0 && ny<h && ink[next] && !seen[next]) { seen[next]=1; todo.push(next) }
      }
    }
    components.push({ x:left+x0, y:top+y0, w:x1-x0+1, h:y1-y0+1, area:pixels.length })
  }
  return { ink, components, left, top, w, h }
}

function closedHoles(get, box) {
  const [left,top,right,bottom] = box.map(Math.round), w=right-left, h=bottom-top
  const seen=new Uint8Array(w*h), holes=[]
  for (let start=0;start<w*h;start++) {
    const sx=start%w,sy=Math.floor(start/w)
    if (seen[start] || get(left+sx,top+sy)) continue
    const todo=[start];seen[start]=1;let area=0,edge=false
    while(todo.length) {
      const i=todo.pop(),x=i%w,y=Math.floor(i/w);area++;edge ||= x===0||y===0||x===w-1||y===h-1
      for(const [dx,dy] of [[-1,0],[1,0],[0,-1],[0,1]]) {
        const nx=x+dx,ny=y+dy,next=ny*w+nx
        if(nx>=0&&nx<w&&ny>=0&&ny<h&&!seen[next]&&!get(left+nx,top+ny)){seen[next]=1;todo.push(next)}
      }
    }
    if(!edge)holes.push(area)
  }
  return holes
}

/** Geometry supports upright quarter/half/eighth metronome note glyphs only. */
function beatGlyph(component, image, unit, { rotated = false, clearStem = false } = {}) {
  const { x,y,w,h } = component
  if (w<.25*unit || w>2.3*unit || h<1.3*unit || h>3.7*unit) return null
  const get = (xx, yy) => {
    if (rotated) {
      xx = 2 * x + w - 1 - xx
      yy = 2 * y + h - 1 - yy
    }
    return image.ink[(Math.round(yy)-image.top)*image.w+Math.round(xx)-image.left] ?? 0
  }
  let stem=-1,best=0
  for(let xx=x;xx<x+w;xx++) {
    let run=0,longest=0
    for(let yy=y;yy<y+h;yy++){run=get(xx,yy)?run+1:0;longest=Math.max(longest,run)}
    if(longest>=best){best=longest;stem=xx}
  }
  if(best<.65*h || stem<x+.4*w) return null
  if (clearStem) {
    const stemEnd = y + Math.floor(.45 * h), sideEnd = stem - Math.max(1, Math.round(.12 * unit))
    let sideInk = 0
    for (let yy = y; yy < stemEnd; yy++) for (let xx = x; xx < sideEnd; xx++) sideInk += get(xx, yy)
    if (sideInk > .2 * (stemEnd - y) * (sideEnd - x)) return null
  }
  const headTop=y+Math.round(.6*h), headBottom=y+h,headRight=Math.min(x+w,stem+Math.max(1,Math.round(.12*unit)))
  let filled=0
  for(let yy=headTop;yy<headBottom;yy++)for(let xx=x;xx<headRight;xx++)filled+=get(xx,yy)
  const density=filled/((headRight-x)*(headBottom-headTop)), holes=closedHoles(get,[x-1,headTop-1,headRight+1,headBottom+1])
  const hollow=holes.some(a=>a>=Math.max(2,.025*unit*unit))
  let flagInk=0
  for(let yy=y;yy<y+.55*h;yy++)for(let xx=Math.round(stem+.18*unit);xx<x+w;xx++)flagInk+=get(xx,yy)
  const flagged=flagInk>Math.max(3,.04*unit*unit)
  if(!flagged && w/h>.6) return null
  if(hollow && flagged) return null
  if(!hollow && density<.3) return null
  return { unit:hollow?'half':flagged?'eighth':'quarter', headDensity:density, holeAreas:holes, flagInk,
    glyphBox:[x,y,x+w,y+h],stemX:stem }
}

const pagePixels = new WeakMap()
async function pixels(page) {
  if (!pagePixels.has(page)) pagePixels.set(page,(async()=>{
    const bitmap=await createImageBitmap(new Blob([page.png],{type:'image/png'})), canvas=document.createElement('canvas')
    canvas.width=bitmap.width;canvas.height=bitmap.height;const context=canvas.getContext('2d',{willReadFrequently:true})
    context.drawImage(bitmap,0,0);bitmap.close()
    return { data:context.getImageData(0,0,canvas.width,canvas.height).data,width:canvas.width,height:canvas.height }
  })())
  return pagePixels.get(page)
}

const STAFF_COVERAGE_BRIGHTNESS = 210
const PALE_STAFF_BRIGHTNESS = 245

function hasFaintLines(data, width, lines, left, right, spacing) {
  if (lines.some(line => line.bottom - line.top + 1 > Math.max(2, .4 * spacing))) return false
  const brightness = y => {
    let sum = 0
    for (let x = left; x < right; x++) {
      const i = (y * width + x) * 4
      sum += data[i] + data[i + 1] + data[i + 2]
    }
    return sum / (3 * (right - left))
  }
  const ink = lines.map(line => brightness(Math.floor((line.top + line.bottom) / 2)))
  return ink.some(value => value >= STAFF_COVERAGE_BRIGHTNESS) && lines.slice(1).every((line, i) =>
    brightness(Math.floor((lines[i].bottom + line.top) / 2)) - Math.max(ink[i], ink[i + 1]) >= 10)
}

/** Inspect staff geometry in the original raster. */
export async function imageStaffBoxes(page, maxBrightness = 160, { requireFaintLines = false } = {}) {
  const {data,width,height}=await pixels(page),rows=[]
  const minWidth = Math.max(80, .22 * width)
  for(let y=0;y<height;y++) {
    let run=0,start=0,best=0,left=0,right=0
    for(let x=0;x<width;x++) {
      const i=(y*width+x)*4,dark=data[i]+data[i+1]+data[i+2]<3*maxBrightness
      if(dark){if(!run)start=x;run++;if(run>best){best=run;left=start;right=x+1}}else run=0
    }
    if(best<minWidth)continue
    const previous=rows.at(-1)
    if(previous&&y-previous.bottom<=2){previous.bottom=y;previous.left=Math.min(previous.left,left);previous.right=Math.max(previous.right,right)}
    else rows.push({top:y,bottom:y,left,right})
  }
  const boxes=[]
  for(let i=0;i+4<rows.length;) {
    const five=rows.slice(i,i+5),ys=five.map(r=>(r.top+r.bottom)/2),gaps=ys.slice(1).map((y,j)=>y-ys[j]),unit=(ys[4]-ys[0])/4
    const left = Math.max(...five.map(r => r.left)), right = Math.min(...five.map(r => r.right))
    if(unit>=3&&unit<=45&&gaps.every(g=>Math.abs(g-unit)<.22*unit) &&
      (!requireFaintLines || right - left >= minWidth && hasFaintLines(data, width, five, left, right, unit))) {
      boxes.push([left,Math.round(ys[0]),right,Math.round(ys[4]),boxes.length]);i+=5
    }else i++
  }
  return boxes
}

function uncoveredStaffBoxes(imageBoxes, layout) {
  return imageBoxes.filter(([left, top, right, bottom]) => right > left && !layout.some(([x0, y0, x1, y1]) => {
    const overlap = Math.min(right, x1) - Math.max(left, x0)
    return overlap >= Math.min(right-left, x1-x0)/2 && Math.abs(top+bottom-y0-y1) <= bottom-top
  }))
}

function hasStemmedNoteEvidence(image, [left, top, right, bottom]) {
  const spacing = (bottom - top) / 4
  const box = [left, Math.max(0, top - 3 * spacing), right, Math.min(image.height, bottom + 3 * spacing)]
  // A stricter cutoff helps isolate note shapes from the pale staff lines.
  const brightness = (STAFF_COVERAGE_BRIGHTNESS + PALE_STAFF_BRIGHTNESS) / 2
  const scene = componentImage(image.data, image.width, image.height, box, brightness)
  let notes = 0
  for (const component of scene.components) {
    if (beatGlyph(component, scene, spacing, { clearStem: true }) ||
        beatGlyph(component, scene, spacing, { rotated: true, clearStem: true })) {
      if (++notes === 2) return true
    }
  }
  return false
}

/** Source glyph + two equality strokes + right-hand number, all above one staff. */
export async function detectTempoRegions(page, staffs) {
  const image=await pixels(page), found=[]
  for(let staff=0;staff<staffs.length;staff++) {
    const [left,top,right,bottom]=staffs[staff],u=(bottom-top)/4
    if(u<3)continue
    const roi=[Math.max(0,Math.round(left-2*u)),Math.max(0,Math.round(top-7*u)),Math.min(image.width,Math.round(right)),Math.max(0,Math.round(top-.1*u))]
    if(roi[3]<=roi[1])continue
    const scene=componentImage(image.data,image.width,image.height,roi),comps=scene.components
    const bars=comps.filter(c=>c.w>=.5*u&&c.w<=2*u&&c.h>=1&&c.h<=.3*u&&c.w>=2.5*c.h)
    for(let a=0;a<bars.length;a++)for(let b=a+1;b<bars.length;b++) {
      let first=bars[a],second=bars[b];if(first.y>second.y)[first,second]=[second,first]
      if(Math.abs(first.x-second.x)>.18*u || Math.min(first.w,second.w)/Math.max(first.w,second.w)<.7 || second.y-first.y-first.h<.13*u || second.y-first.y>.95*u)continue
      const eq=[Math.min(first.x,second.x),first.y,Math.max(first.x+first.w,second.x+second.w),second.y+second.h],cy=(eq[1]+eq[3])/2
      const candidates=comps.filter(c=>c.x+c.w<eq[0]-.03*u&&eq[0]-(c.x+c.w)<2.3*u&&Math.abs((c.y+c.h)-eq[3])<1.15*u)
        .map(c=>beatGlyph(c,scene,u)).filter(Boolean).sort((a,b)=>eq[0]-a.glyphBox[2]-(eq[0]-b.glyphBox[2]))
      if(!candidates.length)continue
      // Old-style figures can descend below the equality baseline (notably 7).
      // Keep the full connected digit while retaining the same local mark ROI.
      const beat=candidates[0],digits=comps.filter(c=>c.x>eq[2]&&c.x-eq[2]<5*u&&c.h>=.65*u&&c.h<=2.7*u&&c.w>=.12*u&&c.w<=4.2*u&&Math.abs(c.y+c.h-eq[3])<1.25*u).sort((a,b)=>a.x-b.x)
      if(!digits.length || digits[0].x-eq[2]>1.3*u)continue
      const grouped=[digits[0]]
      for(const digit of digits.slice(1)){const prev=grouped.at(-1);if(digit.x-prev.x-prev.w>1.1*u)break;grouped.push(digit)}
      const dots=comps.filter(c=>c.x>beat.stemX+.1*u&&c.x+c.w<eq[0]&&c.w>=.1*u&&c.w<=.45*u&&c.h>=.1*u&&c.h<=.45*u&&c.w/c.h>.6&&c.w/c.h<1.6&&Math.abs(c.y+c.h/2-(beat.glyphBox[3]-.15*(beat.glyphBox[3]-beat.glyphBox[1])))<.5*u)
      if(dots.length>1)continue
      const pad=Math.max(2,Math.round(.2*u)),x0=grouped[0].x,y0=Math.min(...grouped.map(c=>c.y)),x1=Math.max(...grouped.map(c=>c.x+c.w)),y1=Math.max(...grouped.map(c=>c.y+c.h))
      if(x1-x0>6*u)continue
      const region={staff,...beat,dotted:dots.length===1,equalityBox:eq,numberBox:[Math.max(0,x0-pad),Math.max(0,y0-pad),Math.min(image.width,x1+pad),Math.min(image.height,y1+pad)],
        x:beat.glyphBox[0],y:y1,h:y1-y0,w:x1-beat.glyphBox[0],source:'image-note-equality-number'}
      if(!found.some(r=>r.staff===staff&&Math.abs(r.x-region.x)<u))found.push(region)
    }
  }
  return found
}

/** Optional async stage; annotate itself remains synchronous and deterministic. */
export async function prepareMetadata(pages, rawText, doc, { readTempoNumber=readNumber } = {}) {
  const layout=JSON.parse(doc.querySelector('miscellaneous-field[name="staff-layout"]')?.textContent??'[]')
  const text=pages.map((page,i)=>(rawText?.[i]??page.text??[]).map(t=>({...t,requiresUnitGlyph:true}))),audit=[]
  for(let page=0;page<pages.length;page++) {
    // When recognition found a staff, check for fainter lines in the coverage warning.
    const imageBoxes = await imageStaffBoxes(pages[page], layout[page]?.length ? STAFF_COVERAGE_BRIGHTNESS : 160)
    if (!layout[page]?.length) {
      layout[page] = imageBoxes
      audit.push({page,kind:'staff-evidence',source:'horizontal-five-line-image',count:imageBoxes.length})
    } else {
      let unmatched = uncoveredStaffBoxes(imageBoxes, layout[page])
      if (!unmatched.length) {
        const paleBoxes = await imageStaffBoxes(pages[page], PALE_STAFF_BRIGHTNESS, { requireFaintLines: true })
        const image = await pixels(pages[page])
        unmatched = uncoveredStaffBoxes(paleBoxes, layout[page]).filter(box => hasStemmedNoteEvidence(image, box))
      }
      if (unmatched.length) audit.push({page,kind:'staff-coverage',status:'partial',source:'horizontal-five-line-image',unmatched})
    }
    if(!layout[page]?.length){audit.push({page,kind:'tempo-image',status:'unknown',reason:'no-staff-layout'});continue}
    const regions=await detectTempoRegions(pages[page],layout[page])
    audit.push({page,kind:'tempo-image-scan',regionCount:regions.length})
    for(const region of regions) {
      // Evidence belongs to this mark, not every mark on the page. A readable
      // PDF beat elsewhere must not suppress a different image-only metronome.
      const sourceBeat=(pages[page].text??[]).find(t=>/[\uECA2-\uECAE\uE1D3\uE1D5\uE1D7\uF071\uF068\uF065]/u.test(t.str)
        &&Math.abs(t.x-region.x)<region.h&&Math.abs(t.y-region.y)<Math.max(t.h,region.h))
      const sourceNumber=sourceBeat&&text[page].some(t=>/=\s*(?:c(?:irc)?a\.?\s*)?\d{2,3}/.test(t.str)
        &&t.x<=region.numberBox[2]&&t.x+t.w>=region.equalityBox[0]&&Math.abs(t.y-region.y)<Math.max(t.h,region.h))
      if(sourceNumber){audit.push({page,kind:'tempo-image',status:'text-covered',region});continue}
      const conflict=text[page].some(t=>{
        const match=/^\s*([^\s=]+)\s*=\s*\d{2,3}\s*$/.exec(t.str)
        return match&&/[\p{L}\p{N}]/u.test(match[1])&&!/^[qhe]\.?$/.test(match[1])&&t.x<=region.equalityBox[0]&&t.x+t.w>=region.numberBox[0]&&Math.abs(t.y-region.y)<Math.max(t.h,region.h)
      })
      if(conflict){audit.push({page,kind:'tempo-image',status:'unknown',reason:'text-unit-conflict',region});continue}
      const reading=await readTempoNumber(pages[page],region.numberBox)
      const accepted=reading?.value>=20&&reading.value<=400&&reading.agreement>=2
      audit.push({page,kind:'tempo-image',status:accepted?'read':'unknown',region,reading:reading??null})
      if(!accepted)continue
      // Replace an OCR view of the same digits, preserving the original words
      // in the caller's evidence. Otherwise a wide neighboring OCR box can
      // merge "q=92" and the original "92" into the invalid "q=9292".
      const [a,b,c,d]=region.numberBox
      text[page]=text[page].filter(t=>!/^\s*(?:\d{1,3}|[^\s=]{0,3}\s*=\s*\d{2,3})\s*$/.test(t.str)
        || Math.min(t.x+t.w,c)-Math.max(t.x,a)<.5*t.w || Math.min(t.y,d)-Math.max(t.y-t.h,b)<.4*t.h)
      text[page].push({str:`${UNIT_TEXT[region.unit]}${region.dotted?'.':''}=${reading.value}`,x:region.x,y:region.y,h:region.h,w:region.w,
        source:'verified-image-tempo',requiresUnitGlyph:true,tempoEvidence:{...region,reading}})
    }
  }
  return {text,layout,sourceAudit:audit}
}

// Written-to-sounding conventions for instruments whose source name gives the key.
const SOURCE_SAXOPHONES = [
  { id:'soprano', name:'Soprano Saxophone', diatonic:-1, chromatic:-2 },
  { id:'alto', name:'Alto Saxophone', diatonic:-5, chromatic:-9 },
  { id:'tenor', name:'Tenor Saxophone', diatonic:-8, chromatic:-14 },
  { id:'baritone', name:'Baritone Saxophone', diatonic:-12, chromatic:-21 },
].map(instrument=>({ ...instrument,
  source:new RegExp('\\b'+instrument.id+'\\s+saxophone\\b','i'),
  header:new RegExp('\\bfor\\s+(?:the\\s+)?'+instrument.id+'\\s+saxophone\\b','i'),
  label:new RegExp('^'+instrument.id+'\\s+saxophone$','i'),
  namePattern:new RegExp('^'+instrument.id+'\\s+sax(?:ophone)?$','i'),
}))

// Some engravers export the flat glyph by its SMuFL name in the PDF text layer.
const SOURCE_CLARINETS = [
  { key:'b', id:'b-flat-clarinet', name:'B-flat Clarinet', diatonic:-1, chromatic:-2 },
  { key:'e', id:'e-flat-clarinet', name:'E-flat Clarinet', diatonic:2, chromatic:3 },
].map(({key,...instrument})=>{
  const flat = `${key}(?:\\s*♭|b|[ -]flat|accidentalFlat)`
  const keyedName = `${flat}\\s+clarinet`
  const label = `(?:${keyedName}|clarinet\\s+in\\s+${flat})`
  const exactLabel = new RegExp(`^${label}$`,'i')
  return {...instrument,
    source:new RegExp(`\\b${label}(?!\\w)`,'i'),
    // In a work title, "for Clarinet in E-flat" can refer to the composition's key.
    header:new RegExp(`\\bfor\\s+(?:the\\s+)?${keyedName}(?!\\w)`,'i'),
    label:exactLabel,
    namePattern:exactLabel,
  }
})
const SOURCE_INSTRUMENTS = [...SOURCE_SAXOPHONES, ...SOURCE_CLARINETS]

const OTHER_SOURCE_INSTRUMENT = /\b(?:flute|piccolo|oboe|clarinet|bassoon|piano|organ|orchestra|band|horn|trumpet|violin|cello)\b/i

/** Explicit source instrument evidence, unique part only; written music untouched. */
export function sourceInstrumentMetadata(doc, text, layout) {
  const parts=[...doc.querySelectorAll('score-partwise > part')],scoreParts=[...doc.querySelectorAll('part-list > score-part')]
  if(doc.querySelector('score-partwise > defaults > concert-score'))return {status:'preserved',reason:'explicit-concert-score-xml'}
  const all=text.flat(),joined=all.map(t=>t.str).join(' ')
  if(/\bconcert\s+(?:score|pitch)\b|\bin\s+concert\s+pitch\b|实音谱/i.test(joined))return {status:'unknown',reason:'explicit-concert-score'}
  const evidence=[]
  let multipleSource=false,otherSource=false
  text.forEach((items,page)=>{
    const first=layout[page]?.[0]
    if(!first)return
    const header=items.filter(t=>t.y<first[1]&&t.y>0).sort((a,b)=>a.y-b.y||a.x-b.x)
    const lines=[]
    for(const t of header){const line=lines.find(l=>Math.abs(l[0].y-t.y)<.55*Math.max(l[0].h,t.h));if(line)line.push(t);else lines.push([t])}
    for(const line of lines){
      line.sort((a,b)=>a.x-b.x)
      const words=line.map(t=>t.str).join(' '),matches=SOURCE_INSTRUMENTS.filter(instrument=>instrument.header.test(words))
      const otherWords=matches.reduce((remaining,instrument)=>remaining.replace(instrument.source,''),words)
      const hasOtherInstrument=OTHER_SOURCE_INSTRUMENT.test(otherWords)
      if(matches.length&&(/\band\b|\bwith\b|[&/]|\b(?:duet|trio|quartet|ensemble)\b/i.test(words)||hasOtherInstrument||SOURCE_INSTRUMENTS.filter(instrument=>instrument.source.test(words)).length>1))multipleSource=true
      if(/\bfor\s+(?:the\s+)?/i.test(words)&&hasOtherInstrument)otherSource=true
      for(const instrument of matches)evidence.push({page,kind:'for-'+instrument.id+'-header',instrument:instrument.id,tokens:line})
    }
    for(const instrument of SOURCE_INSTRUMENTS){
      const label=items.find(t=>instrument.label.test(t.str.trim())&&t.x+t.w<first[0]+.5*(first[3]-first[1])&&Math.abs(t.y-(first[1]+first[3])/2)<first[3]-first[1])
      if(label)evidence.push({page,kind:'explicit-part-label',instrument:instrument.id,tokens:[label]})
    }
  })
  if(multipleSource||(evidence.length&&otherSource))return {status:'unknown',reason:'multiple-source-instruments',evidence}
  if(!evidence.length)return {status:'unknown',reason:'no-explicit-instrument-source'}
  if(new Set(evidence.map(item=>item.instrument)).size!==1)return {status:'unknown',reason:'conflicting-source-instruments',evidence}
  const instrument=SOURCE_INSTRUMENTS.find(item=>item.id===evidence[0].instrument)
  if(parts.length!==1||scoreParts.length!==1)return {status:'unknown',reason:'no-unique-part',evidence}
  const part=parts[0],definition=scoreParts[0]
  if(part.querySelector('attributes > for-part'))return {status:'preserved',reason:'explicit-for-part',evidence}
  if(part.querySelector('transpose'))return {status:'preserved',reason:'explicit-transpose',evidence}
  const instruments=[...definition.querySelectorAll(':scope > score-instrument')]
  if(instruments.length>1)return {status:'unknown',reason:'no-unique-instrument-record',evidence}
  const names=[...definition.querySelectorAll('part-name,instrument-name')].map(x=>x.textContent.trim()).filter(Boolean)
  if(names.some(name=>!instrument.namePattern.test(name)&&!/^(?:voice|music|part(?:\s*\d+)?)$/i.test(name)))return {status:'unknown',reason:'conflicting-instrument-name',evidence}
  const measure=part.querySelector(':scope > measure')
  if(!measure)return {status:'unknown',reason:'no-measure',evidence}
  let attributes=measure.querySelector(':scope > attributes')
  if(!attributes){attributes=doc.createElement('attributes');measure.insertBefore(attributes,measure.firstChild)}
  const transpose=doc.createElement('transpose')
  for(const [tag,value] of [['diatonic',instrument.diatonic],['chromatic',instrument.chromatic]]){const el=doc.createElement(tag);el.textContent=String(value);transpose.append(el)}
  attributes.insertBefore(transpose,[...attributes.children].find(c=>['for-part','directive','measure-style'].includes(c.tagName))??null)
  if(instruments.length===1) {
    let name=instruments[0].querySelector(':scope > instrument-name')
    if(!name){name=doc.createElement('instrument-name');instruments[0].insertBefore(name,instruments[0].firstChild)}
    if(!name.textContent.trim()||/^(?:voice|music|part(?:\s*\d+)?)$/i.test(name.textContent.trim()))name.textContent=instrument.name
  } else {
    const record=doc.createElement('score-instrument');record.setAttribute('id',part.getAttribute('id')+'-source-'+instrument.id)
    const name=doc.createElement('instrument-name');name.textContent=instrument.name;record.append(name)
    definition.insertBefore(record,[...definition.children].find(c=>['midi-device','midi-instrument'].includes(c.tagName))??null)
  }
  return {status:'applied',part:part.getAttribute('id'),diatonic:instrument.diatonic,chromatic:instrument.chromatic,
    derivation:'standard-'+instrument.id+'-instrument-convention',evidenceType:evidence[0].kind,writtenMusicChanged:false,evidence}
}
