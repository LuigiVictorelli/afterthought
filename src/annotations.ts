import { $ } from './ui'

type Point = [number, number]

const tip = '<defs><marker id="tipArrow" markerUnits="userSpaceOnUse" markerWidth="51" markerHeight="52" refX="20" refY="26" orient="auto"><path fill="#ff981f" d="M0 0 49 26 0 52 8 26Z"/></marker></defs>'
const marks = new Set<string>()
const arrows = new Set<string>()
let drawing: { id: number; from: string } | null = null

export function clearAnnotations() {
  marks.clear()
  arrows.clear()
  drawing = null
  $('squaresInk').replaceChildren()
  $('arrows', SVGSVGElement).replaceChildren()
}

export function keepAnnotations() {
  const squares = [...marks]
  const paths = [...arrows]
  const ink = [...$('squaresInk').childNodes]
  const lines = [...$('arrows', SVGSVGElement).childNodes]
  return () => {
    clearAnnotations()
    for (const square of squares) marks.add(square)
    for (const path of paths) arrows.add(path)
    $('squaresInk').replaceChildren(...ink)
    $('arrows', SVGSVGElement).replaceChildren(...lines)
  }
}

function toggle(set: Set<string>, value: string) {
  if (!set.delete(value)) set.add(value)
}

function arrowPath([x1, y1]: Point, [x2, y2]: Point) {
  const knight = Math.abs((x2 - x1) * (y2 - y1)) === 20000
  const cornerX = knight && Math.abs(x2 - x1) === 200 ? x2 : x1
  const cornerY = knight && Math.abs(y2 - y1) === 200 ? y2 : y1
  const length = Math.hypot(x2 - cornerX, y2 - cornerY)
  const endX = x2 - 33 * (x2 - cornerX) / length
  const endY = y2 - 33 * (y2 - cornerY) / length
  const corner = knight ? ` L${cornerX} ${cornerY}` : ''
  return `<path d="M${x1} ${y1}${corner} L${endX} ${endY}" marker-end="url(#tipArrow)"/>`
}

export function annotate(men: HTMLElement, { mark, squareAt, xy, enabled }: {
  mark: (square: string, type: string, parent: HTMLElement) => void
  squareAt: (e: PointerEvent) => string | null
  xy: (square: string) => Point
  enabled: () => boolean
}) {
  function draw() {
    $('squaresInk').replaceChildren()
    for (const square of marks) mark(square, 'ink', $('squaresInk'))
    const center = (square: string): Point => {
      const [x, y] = xy(square)
      return [100 * x + 50, 100 * y + 50]
    }
    $('arrows', SVGSVGElement).innerHTML = tip + [...arrows].map(path => arrowPath(center(path.slice(0, 2)), center(path.slice(2)))).join('')
  }

  men.addEventListener('pointerdown', e => {
    if (e.button === 0) return clearAnnotations()
    if (e.button !== 2 || !enabled()) return
    const from = squareAt(e)
    if (!from) return
    drawing = { id: e.pointerId, from }
    men.setPointerCapture(e.pointerId)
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
  men.addEventListener('lostpointercapture', () => { drawing = null })
}
