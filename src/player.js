import { $, button, icon, select } from './ui.js'

const names = ['Intuitive', 'Calculated', 'Game', 'Best']
export const plyTime = 1500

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
  const label = timer ? 'Pause' : ply === length ? 'Replay' : ply ? 'Resume' : 'Play'
  $('play').innerHTML = icon(timer ? 'pause' : 'play') + label
  $('guideCount').textContent = `${ply} / ${length}`
  $('prev').disabled = $('reset').disabled = ply === 0
  $('forward').disabled = ply === length
}

function showPly(next, animate = true) {
  const steps = line?.steps ?? []
  if (next < 0 || next > steps.length) return
  const step = steps[next - 1] ?? null
  review.draw(step, step && moveNumber(next - 1), animate && Math.abs(next - ply) === 1)
  ply = next
  for (const [i, el] of [...$('line').children].entries()) el.setAttribute('aria-current', i + 1 === ply)
  showControls()
}

export function showLine(id, sans, visit) {
  $(id).replaceChildren()
  for (const [i, san] of sans.entries()) {
    const number = moveNumber(i)
    const el = button(id, '', () => visit(i + 1))
    el.innerHTML = (number.endsWith('...') && i ? '' : `<small>${number}</small>`) + san
    el.title = `Show ${number} ${san}`
  }
}

function openLine(index) {
  stopTimer()
  line = review.rows[index]
  select('rows', $('rows').children[index])
  $('line').setAttribute('aria-label', names[index] + ' continuation')
  showLine('line', line.steps.map(({ san }) => san), visit)
  $('guideTitle').textContent = names[index] + ' line'
  $('cueMove').textContent = line.san
  showPly(0, false)
  run()
}

function stopTimer() {
  clearTimeout(timer)
  timer = 0
}
export function pausePlayer() {
  stopTimer()
  if (review) showControls()
}
function visit(next) {
  pausePlayer()
  showPly(next)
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
$('reset').onclick = () => visit(0)
$('prev').onclick = () => visit(ply - 1)
$('forward').onclick = () => visit(ply + 1)

export function playerKey(key) {
  if (!line) return false
  const target = { ArrowLeft: ply - 1, ArrowRight: ply + 1, Home: 0, End: line.steps.length }[key]
  if (target === undefined) return false
  visit(target)
  return true
}
export const redrawPly = () => showPly(ply, false)
export function holdPlayer() {
  const playing = !!timer
  pausePlayer()
  return {
    path: line ? line.steps.map(({ san }) => san) : [], ply,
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

export function openPlayer({ root, rows, confidence }, draw) {
  review = { root, rows, draw }
  $('rows').replaceChildren()
  $('line').replaceChildren()
  for (const [i, data] of rows.entries()) addRow(i, data, confidence)
  showPly(0, false)
}
