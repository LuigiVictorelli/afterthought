import { playMove } from './sound.js'
import { $, button, icon, moveNumber, select, shownNumber } from './ui.js'

const names = ['Intuitive', 'Calculated', 'Game', 'Best']
export const plyTime = 1500

let review = null
let draw = null
let openGame = null
let line = null
let ply = 0
let timer = 0

const sansOf = steps => steps.map(({ san }) => san)

function showControls() {
  $('playback').hidden = !line
  if (!line) return
  const { length } = line.steps
  const label = timer ? 'Pause' : ply === length ? 'Replay' : ply ? 'Resume' : 'Play'
  $('play').innerHTML = icon(timer ? 'pause' : 'play') + label
  $('guideCount').textContent = `${ply} / ${length}`
  $('prev').disabled = $('reset').disabled = ply === 0
  $('forward').disabled = ply === length
}

// Deeper analysis can change a line. Its new moves wait until the player is back at the start.
function loadLine() {
  const { steps } = review.rows[line.index]
  if (sansOf(steps).join() === sansOf(line.steps ?? []).join()) return
  line.steps = steps
  $('cueMove').textContent = steps[0].san
  showLine('line', review.root, sansOf(steps), visit)
}
function showPly(next, animate = true) {
  if (line && !next) loadLine()
  const steps = line?.steps ?? []
  if (next < 0 || next > steps.length) return
  const step = steps[next - 1]
  const at = { ply: review.record?.ply ?? 0, path: sansOf(steps.slice(0, next)) }
  const animated = animate && Math.abs(next - ply) === 1
  draw(step, step && moveNumber(review.root, next - 1), { animated, at })
  if (animated) playMove(steps[Math.max(next, ply) - 1].san)
  ply = next
  for (const [i, el] of [...$('line').children].entries()) el.setAttribute('aria-current', i + 1 === ply)
  showControls()
}

export function showLine(id, fen, sans, visit) {
  const list = $(id)
  const focused = [...list.children].indexOf(document.activeElement)
  list.replaceChildren()
  for (const [i, san] of sans.entries()) {
    const number = shownNumber(fen, i)
    const el = button(id, '', () => visit(i + 1))
    el.innerHTML = (number && `<small>${number}</small>`) + san
    el.title = `Show ${moveNumber(fen, i)} ${san}`
  }
  list.children[focused]?.focus({ preventScroll: true })
}

function openLine(index) {
  stopTimer()
  line = { index }
  select('rows', $('rows').children[index])
  $('line').setAttribute('aria-label', names[index] + ' continuation')
  $('guideTitle').textContent = names[index] + ' line'
  showPly(0, false)
  run()
}

function stopTimer() {
  clearTimeout(timer)
  timer = 0
}
export function pausePlayer() {
  const playing = !!timer
  stopTimer()
  if (review) showControls()
  return playing
}
function visit(next, animate) {
  pausePlayer()
  showPly(next, animate)
}
function run() {
  timer = ply + 1 < line.steps.length ? setTimeout(run, plyTime) : 0
  showPly(ply + 1)
}

$('play').onclick = () => {
  if (timer) return pausePlayer()
  if (ply === line.steps.length) showPly(0, false)
  run()
}
$('reset').onclick = () => visit(0, false)
$('prev').onclick = () => visit(ply - 1)
$('forward').onclick = () => visit(ply + 1)

export function playerKey(key) {
  if (!line) return false
  const target = { ArrowLeft: ply - 1, ArrowRight: ply + 1, Home: 0, End: line.steps.length }[key]
  if (target === undefined) return false
  visit(target, key !== 'Home')
  return true
}
export const openedLine = () => ({ name: names[line?.index] + ' line', sans: sansOf(line?.steps ?? []), ply })
export function redrawPly(playing) {
  showPly(ply, false)
  if (!playing) return
  timer = setTimeout(run, plyTime)
  showControls()
}
export function closePlayer() {
  stopTimer()
  review = line = null
  ply = 0
}

const grades = { best: 'Best', good: 'Good', miss: 'Mistake' }
function addRow(index) {
  const game = index === 2 && review.kind === 'review'
  const el = button('rows', '', () => game ? openGame(el) : openLine(index))
  const data = review.rows[index]
  el.className = 'replay'
  el.disabled = !data
  el.innerHTML = `<span>${names[index]}</span><em></em><b></b><i class="score"></i>${data ? icon(game ? 'step' : 'play') : ''}`
  if (index === 1) el.firstElementChild.append(Object.assign(document.createElement('small'), { textContent: review.confidence + '%' }))
}
export function refreshRows() {
  const { rows, depth } = review
  for (const [i, el] of [...$('rows').children].entries()) {
    const { san = 'No move', score, grade } = rows[i] ?? {}
    const [, badge, move, value] = el.children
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

export function openPlayer(state, hooks) {
  review = state;
  ({ draw, openGame } = hooks)
  $('rows').replaceChildren()
  $('line').replaceChildren()
  for (const i of review.rows.keys()) addRow(i)
  refreshRows()
  showPly(0, false)
}
