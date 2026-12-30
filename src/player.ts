import type { Position, Reviewed } from './bridge'
import type { Move } from './drill'
import type { Clocks } from './practice'
import { playMove } from './sound'
import { $, button, buttonsIn, icon, moveNumber, select, shownNumber, type Timer } from './ui'

const names = ['Intuitive', 'Calculated', 'Game', 'Best']
export const plyTime = 1500

export type Drop = [x: number, y: number]
export type Look = {
  animated: boolean
  at: Position
  dropped?: Drop | undefined
  drawn?: boolean
  clocks?: Clocks | undefined
}
// The start of a game is a step without a move.
export type Step = { fen: string } & Partial<Move>
export type Draw = (step: Step | undefined, number: string, look: Look) => void
type Hooks = { draw: Draw; openGame: (opener: HTMLElement) => void }

let open: Hooks & { review: Reviewed } | null = null
let line: { index: number; steps: Move[] } | null = null
let ply = 0
let timer: Timer

const sansOf = (steps: Move[]) => steps.map(({ san }) => san)

function showControls() {
  $('playback').hidden = !line
  if (!line) return
  const { length } = line.steps
  const label = timer ? 'Pause' : ply === length ? 'Replay' : ply ? 'Resume' : 'Play'
  $('play').innerHTML = icon(timer ? 'pause' : 'play') + label
  $('guideCount').textContent = `${ply} / ${length}`
  $('prev', HTMLButtonElement).disabled = $('reset', HTMLButtonElement).disabled = ply === 0
  $('forward', HTMLButtonElement).disabled = ply === length
}

// Deeper analysis can change a line. Its new moves wait until the player is back at the start.
function loadLine() {
  if (!open || !line) return
  const row = open.review.rows[line.index]
  if (!row || sansOf(row.steps).join() === sansOf(line.steps).join()) return
  const { san, steps } = row
  line.steps = steps
  $('cueMove').textContent = san
  showLine('line', open.review.root, sansOf(steps), visit)
}
function showPly(next: number, animate = true) {
  if (!open) return
  const { review, draw } = open
  if (line && !next) loadLine()
  const steps = line?.steps ?? []
  if (next < 0 || next > steps.length) return
  const step = steps[next - 1]
  const at = { ply: review.record?.ply ?? 0, path: sansOf(steps.slice(0, next)) }
  const animated = animate && Math.abs(next - ply) === 1
  draw(step, moveNumber(review.root, next - 1), { animated, at })
  const passed = steps[Math.max(next, ply) - 1]
  if (animated && passed) playMove(passed.san)
  ply = next
  for (const [i, el] of buttonsIn('line').entries()) el.setAttribute('aria-current', String(i + 1 === ply))
  showControls()
}

export function showLine(id: string, fen: string, sans: string[], visit: (ply: number) => void) {
  const list = $(id)
  const focused = buttonsIn(id).findIndex(el => el === document.activeElement)
  list.replaceChildren()
  for (const [i, san] of sans.entries()) {
    const number = shownNumber(fen, i)
    const el = button(id, '', () => visit(i + 1))
    el.innerHTML = (number && `<small>${number}</small>`) + san
    el.title = `Show ${moveNumber(fen, i)} ${san}`
  }
  buttonsIn(id)[focused]?.focus({ preventScroll: true })
}

function openLine(index: number) {
  stopTimer()
  line = { index, steps: [] }
  select('rows', buttonsIn('rows')[index])
  $('line').setAttribute('aria-label', `${names[index]} continuation`)
  $('guideTitle').textContent = `${names[index]} line`
  showPly(0, false)
  run()
}

function stopTimer() {
  clearTimeout(timer)
  timer = undefined
}
export function pausePlayer() {
  const playing = !!timer
  stopTimer()
  if (open) showControls()
  return playing
}
function visit(next: number, animate = true) {
  pausePlayer()
  showPly(next, animate)
}
function run() {
  timer = line && ply + 1 < line.steps.length ? setTimeout(run, plyTime) : undefined
  showPly(ply + 1)
}

$('play').onclick = () => {
  if (timer) return pausePlayer()
  if (ply === line?.steps.length) showPly(0, false)
  run()
}
$('reset').onclick = () => visit(0, false)
$('prev').onclick = () => visit(ply - 1)
$('forward').onclick = () => visit(ply + 1)

export function playerKey(key: string) {
  if (!line) return false
  const targets: Record<string, number> = { ArrowLeft: ply - 1, ArrowRight: ply + 1, Home: 0, End: line.steps.length }
  const target = targets[key]
  if (target === undefined) return false
  visit(target, key !== 'Home')
  return true
}
export const openedLine = () => ({ name: line ? `${names[line.index]} line` : '', sans: sansOf(line?.steps ?? []), ply })
export function redrawPly(playing = false) {
  showPly(ply, false)
  if (!playing) return
  timer = setTimeout(run, plyTime)
  showControls()
}
export function closePlayer() {
  stopTimer()
  open = line = null
  ply = 0
}

const grades = { best: 'Best', good: 'Good', miss: 'Mistake' }
function addRow(index: number, { review, openGame }: NonNullable<typeof open>) {
  const game = index === 2 && review.kind === 'review'
  const el = button('rows', '', () => {
    if (game) openGame(el)
    else openLine(index)
  })
  const data = review.rows[index]
  el.className = 'replay'
  el.disabled = !data
  el.innerHTML = `<span>${names[index]}</span><em></em><b></b><i class="score"></i>${data ? icon(game ? 'step' : 'play') : ''}`
  if (index === 1) el.firstElementChild?.append(Object.assign(document.createElement('small'), { textContent: review.confidence + '%' }))
}
export function refreshRows() {
  if (!open) return
  const { rows } = open.review
  const depth = open.review.kind === 'review' && open.review.depth
  for (const [i, el] of buttonsIn('rows').entries()) {
    const { san, score, grade } = rows[i] ?? { san: 'No move' }
    const [, badge, move, value] = el.children
    if (!badge || !move || !value) continue
    const graded = i < 3 && grade
    badge.className = graded ? 'verdict ' + grade : ''
    badge.textContent = graded ? grades[grade] : ''
    move.textContent = san
    value.textContent = score ?? ''
  }
  $('compared').textContent = depth ? `depth ${depth}` : ''
  $('mates').hidden = !rows.some(row => row?.score?.startsWith('#'))
  if (line && !ply) {
    loadLine()
    showControls()
  }
}

export function openPlayer(review: Reviewed, hooks: Hooks) {
  open = { ...hooks, review }
  $('rows').replaceChildren()
  $('line').replaceChildren()
  for (const i of review.rows.keys()) addRow(i, open)
  refreshRows()
  showPly(0, false)
}
