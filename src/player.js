import { DEFAULT_POSITION } from 'chess.js'
import { playMove } from './sound.js'
import { $, button, icon, select } from './ui.js'

const names = ['Intuitive', 'Calculated', 'Game', 'Best']
export const plyTime = 1500

const noLine = { steps: [], home: 0, clocks: [], start: null }
let review = null
let line = null
let ply = 0
let timer = 0

export function moveNumber(index) {
  const [, side, , , , first] = review.root.split(' ')
  const half = index + (side === 'b' ? 1 : 0)
  return Number(first) + Math.floor(half / 2) + (half % 2 ? '...' : '.')
}

function showControls() {
  $('playback').hidden = !line
  if (!line) return
  const { length } = line.steps
  $('play').hidden = !!line.start
  const label = timer ? 'Pause' : ply === length ? 'Replay' : ply ? 'Resume' : 'Play'
  $('play').innerHTML = icon(timer ? 'pause' : 'play') + label
  $('guideCount').textContent = `${ply} / ${length}`
  $('prev').disabled = $('reset').disabled = ply === 0
  $('forward').disabled = ply === length
}

function showPly(next, animate = true) {
  const { steps, home, clocks, start } = line ?? noLine
  if (next < 0 || next > steps.length) return
  const step = steps[next - 1] ?? start
  const at = start ? { ply: next } : { path: steps.slice(0, next).map(({ san }) => san) }
  const slides = animate && Math.abs(next - ply) === 1
  review.draw(step, step && moveNumber(next - 1 - home), slides, undefined, clocks[next], at)
  if (slides) playMove(steps[Math.max(next, ply) - 1].san)
  ply = next
  for (const [i, el] of [...$('line').children].entries()) el.setAttribute('aria-current', i + 1 === ply)
  showControls()
  const list = $('line'), current = list.children[ply - 1]
  list.scrollTop = current ? current.offsetTop - list.offsetTop - (list.clientHeight - current.offsetHeight) / 2 : 0
}

export function showLine(id, sans, visit, home = 0) {
  $(id).replaceChildren()
  for (const [i, san] of sans.entries()) {
    const number = moveNumber(i - home)
    const el = button(id, '', () => visit(i + 1))
    el.innerHTML = (number.endsWith('...') && i ? '' : `<small>${number}</small>`) + san
    el.title = `Show ${number} ${san}`
  }
}

function openLine(index) {
  stopTimer()
  const { rows, record } = review
  line = index === 2 && record
    ? { steps: record.steps, home: record.ply, clocks: record.clocks, start: { fen: DEFAULT_POSITION } }
    : { steps: rows[index].steps, home: 0, clocks: [], start: null }
  select('rows', $('rows').children[index])
  $('line').setAttribute('aria-label', names[index] + ' continuation')
  showLine('line', line.steps.map(({ san }) => san), visit, line.home)
  $('guideTitle').textContent = names[index] + ' line'
  $('cueMove').textContent = rows[index].san
  showPly(line.home, false)
  if (!line.start) run()
}

function stopTimer() {
  clearTimeout(timer)
  timer = 0
}
export function pausePlayer() {
  stopTimer()
  if (review) showControls()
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
export const redrawPly = () => showPly(ply, false)
export function holdPlayer(longest) {
  const playing = !!timer
  pausePlayer()
  const { steps, home, clocks } = line ?? noLine
  const path = steps.slice(home, home + longest).map(({ san }) => san)
  const reachable = ply >= home && ply <= home + path.length
  return {
    path, ply: reachable ? ply - home : 0, moved: !reachable, clocks: clocks.slice(home),
    release(resume) {
      redrawPly()
      if (!playing || !resume) return
      timer = setTimeout(run, plyTime)
      showControls()
    }
  }
}
export function closePlayer() {
  stopTimer()
  review = line = null
  ply = 0
}

const grades = { best: 'Best', good: 'Good', miss: 'Mistake' }
function addRow(index, data, confidence) {
  const el = button('rows', '', () => openLine(index))
  el.className = 'replay'
  el.disabled = !data
  el.innerHTML = `<span>${names[index]}</span><em></em><b></b><i class="score"></i>${data ? icon('play') : ''}`
  const [label, badge, san, score] = el.children
  if (index === 1) label.append(Object.assign(document.createElement('small'), { textContent: confidence + '%' }))
  if (index < 3 && data?.grade) {
    badge.className = 'verdict ' + data.grade
    badge.textContent = grades[data.grade]
  }
  san.textContent = data?.san ?? 'No move'
  score.textContent = data?.score ?? ''
}

export function openPlayer({ root, rows, record, confidence }, draw) {
  review = { root, rows, record, draw }
  $('rows').replaceChildren()
  $('line').replaceChildren()
  for (const [i, data] of rows.entries()) addRow(i, data, confidence)
  showPly(0, false)
}
