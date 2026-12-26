import { $ } from './ui.js'

const tip = '<defs><marker id="tipArrow" markerUnits="userSpaceOnUse" markerWidth="51" markerHeight="52" refX="43" refY="26" orient="auto"><path fill="#ff981f" d="M0 0 49 26 0 52 8 26Z"/></marker></defs>'
const marks = new Set()
const arrows = new Set()
let drawing = null

export function clearAnnotations() {
  marks.clear()
  arrows.clear()
  drawing = null
  $('squaresInk').replaceChildren()
  $('arrows').replaceChildren()
}

export function keepAnnotations() {
  const kept = [[...marks], [...arrows], [...$('squaresInk').childNodes], [...$('arrows').childNodes]]
  return () => {
    clearAnnotations()
    const [squares, paths, ink, lines] = kept
    for (const square of squares) marks.add(square)
    for (const path of paths) arrows.add(path)
    $('squaresInk').replaceChildren(...ink)
    $('arrows').replaceChildren(...lines)
  }
}

function toggle(set, value) {
  if (!set.delete(value)) set.add(value)
}

function arrowPath([x1, y1], [x2, y2]) {
  const knight = Math.abs((x2 - x1) * (y2 - y1)) === 20000
  const cornerX = knight && Math.abs(x2 - x1) === 200 ? x2 : x1
  const cornerY = knight && Math.abs(y2 - y1) === 200 ? y2 : y1
  const length = Math.hypot(x2 - cornerX, y2 - cornerY)
  const endX = x2 - 10 * (x2 - cornerX) / length
  const endY = y2 - 10 * (y2 - cornerY) / length
  const corner = knight ? ` L${cornerX} ${cornerY}` : ''
  return `<path d="M${x1} ${y1}${corner} L${endX} ${endY}" marker-end="url(#tipArrow)"/>`
}

export function annotate(men, { mark, squareAt, xy, enabled }) {
  function draw() {
    $('squaresInk').replaceChildren()
    for (const square of marks) mark(square, 'ink', $('squaresInk'))
    const shown = new Set(arrows)
    if (drawing?.to && drawing.to !== drawing.from) shown.add(drawing.from + drawing.to)
    const center = square => xy(square).map(n => 100 * n + 50)
    $('arrows').innerHTML = tip + [...shown].map(path => arrowPath(center(path.slice(0, 2)), center(path.slice(2)))).join('')
  }

  men.addEventListener('pointerdown', e => {
    if (e.button === 0) return clearAnnotations()
    if (e.button !== 2 || !enabled()) return
    const from = squareAt(e)
    if (!from) return
    drawing = { id: e.pointerId, from, to: from }
    men.setPointerCapture(e.pointerId)
  })
  men.addEventListener('pointermove', e => {
    if (drawing?.id !== e.pointerId) return
    const to = squareAt(e)
    if (to === drawing.to) return
    drawing.to = to
    draw()
  })
  men.addEventListener('pointerup', e => {
    if (drawing?.id !== e.pointerId || e.button !== 2) return
    const { from } = drawing
    const to = squareAt(e)
    drawing = null
    if (to === from) toggle(marks, from)
    else if (to) toggle(arrows, from + to)
    draw()
  })
  men.addEventListener('lostpointercapture', () => {
    if (!drawing) return
    drawing = null
    draw()
  })
}
