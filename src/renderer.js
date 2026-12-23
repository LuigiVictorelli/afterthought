import { Chessboard, COLOR, FEN } from 'cm-chessboard/src/Chessboard.js'
import './import-view.js'

const $ = id => document.getElementById(id)
const body = document.body

const icons = {
  left: '<rect x="2.5" y="4" width="19" height="16" rx="2"/><path d="M9 4v16"/>',
  right: '<rect x="2.5" y="4" width="19" height="16" rx="2"/><path d="M15 4v16"/>',
  bolt: '<path d="M14 2 4 14h7l-1 8 10-12h-7z"/>',
  calc: '<path d="M5 20v-8m7 8V4m7 16V9M2 12h6m1-8h6m1 5h6"/>',
  compare: '<path d="M3 7h17l-4-4M21 17H4l4 4"/>',
  arrow: '<path d="M4 12h16m-6-6 6 6-6 6"/>',
  undo: '<path d="M3.5 11a8.5 8.5 0 1 1 2 7M3 5v6h6"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  hidden: '<path d="M2 8q10 12 20 0M5.5 11.5l-3 3.4M10 14l-1 4m5-4 1 4m3.5-6.5 3 3.4"/>',
  play: '<path d="m7 4 12 8-12 8z"/>',
  repeat: '<path d="M4 10a8 8 0 1 1 2 8M4 4v6h6"/>',
  import: '<path d="M12 3v12m-5-5 5 5 5-5M4 20h16"/>',
  back: '<path d="M20 12H4m6-6-6 6 6 6"/>'
}
const icon = name => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${icons[name]}</svg>`
for (const slot of document.querySelectorAll('[data-icon]')) slot.outerHTML = icon(slot.dataset.icon)

const compact = matchMedia('(max-width:870px)')
const reduce = matchMedia('(prefers-reduced-motion:reduce)')
const slideTime = () => reduce.matches ? 0 : 235
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
function afterPaint() {
  return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
}

let phase = 'waiting'
let root = FEN.empty
let moves = new Map()
let seconds = 8
let calculated = null
let confidence = null
let shown = null
let selected = null
let gesture = null
let deadline = 0
let tick = 0
let alarm = 0
let replayId = 0

function syncRails() {
  $('leftToggle').setAttribute('aria-expanded', compact.matches ? body.classList.contains('showRail') : !body.classList.contains('foldLeft'))
  $('rightToggle').setAttribute('aria-expanded', !body.classList.contains('foldRight'))
}
function closeRail() {
  body.classList.remove('showRail')
  syncRails()
}
$('leftToggle').onclick = () => {
  body.classList.toggle(compact.matches ? 'showRail' : 'foldLeft')
  syncRails()
}
$('rightToggle').onclick = () => {
  body.classList.toggle('foldRight')
  syncRails()
}
document.addEventListener('click', e => {
  if (!body.classList.contains('showRail') || e.target.closest('#leftToggle')) return
  if (!e.target.closest('#rail') || e.target.closest('.brand')) closeRail()
}, true)
compact.addEventListener('change', closeRail)
syncRails()

function button(parent, caption, onclick) {
  const el = Object.assign(document.createElement('button'), { textContent: caption, onclick })
  $(parent).append(el)
  return el
}
function select(parent, chosen) {
  for (const el of $(parent).children) el.setAttribute('aria-pressed', el === chosen)
}
function showTimeLimit() {
  $('tempo').innerHTML = icon('clock') + seconds + 's'
}

for (const [name, light, dark] of [
  ['Sage', '#dfd9ca', '#888f80'], ['Walnut', '#f0d9b5', '#b58863'],
  ['Slate', '#dee4e6', '#8194a2'], ['Ash', '#d4d2d0', '#848282']
]) {
  const swatch = button('swatches', '', () => {
    document.documentElement.style.setProperty('--light', light)
    document.documentElement.style.setProperty('--dark', dark)
    $('themeName').textContent = name
    select('swatches', swatch)
  })
  swatch.className = 'swatch'
  swatch.title = name
  swatch.setAttribute('aria-label', name)
  swatch.style.setProperty('--light', light)
  swatch.style.setProperty('--dark', dark)
}
$('swatches').firstElementChild.click()

for (const n of [5, 8, 12, 20]) {
  const option = button('times', n + 's', () => {
    seconds = n
    select('times', option)
    showTimeLimit()
  })
  option.className = 'option'
  option.setAttribute('aria-pressed', n === seconds)
}

const surface = $('surface')
const grip = $('grip')
const sizeKey = 'afterthought.boardSize'
const setSize = n => body.style.setProperty('--preferred', n + 'px')
let sizing = null

try {
  const saved = Number(localStorage.getItem(sizeKey))
  if (Number.isFinite(saved) && saved >= 280) setSize(saved)
} catch {}

function saveSize() {
  const width = surface.offsetWidth
  setSize(width)
  try { localStorage.setItem(sizeKey, String(width)) } catch {}
}
function finishSize(commit) {
  if (!sizing) return
  if (commit && surface.offsetWidth !== sizing.width) saveSize()
  else body.style.setProperty('--preferred', sizing.prior)
  sizing = null
  grip.classList.remove('dragging')
  grip.firstElementChild.textContent = 'Drag to resize'
}
grip.onpointerdown = e => {
  if (phase !== 'ready' || !e.isPrimary || e.button !== 0) return
  e.preventDefault()
  sizing = { id: e.pointerId, x: e.clientX, y: e.clientY, width: surface.offsetWidth, prior: body.style.getPropertyValue('--preferred') }
  grip.setPointerCapture(e.pointerId)
  grip.classList.add('dragging')
}
grip.onpointermove = e => {
  if (sizing?.id !== e.pointerId) return
  const dx = e.clientX - sizing.x
  const dy = e.clientY - sizing.y
  const cornerTravel = Math.abs(dx) > Math.abs(dy) ? dx : dy
  const centeredWidth = sizing.width + Math.round(2 * cornerTravel)
  setSize(Math.max(280, centeredWidth))
  grip.firstElementChild.textContent = surface.offsetWidth + ' px'
}
grip.onpointerup = () => finishSize(true)
grip.onpointercancel = grip.onlostpointercapture = () => finishSize(false)
grip.onkeydown = e => {
  const step = { ArrowLeft: -8, ArrowDown: -8, ArrowRight: 8, ArrowUp: 8 }[e.key]
  if (!step || phase !== 'ready') return
  e.preventDefault()
  setSize(Math.max(280, surface.offsetWidth + step))
  saveSize()
}

const files = 'hgfedcba'
const squares = [...files].flatMap(file => [...'12345678'].map(rank => file + rank))
const xy = square => [files.indexOf(square[0]), square[1] - 1]
const onSquare = (x, y) => `translate(${x * 100}%,${y * 100}%)`
const onBoard = (x, y) => `translate(${x * 12.5}%,${y * 12.5}%)`

for (const square of squares) {
  const [x, y] = xy(square)
  if (x && y !== 7) continue
  const label = document.createElement('i')
  label.style.transform = onSquare(x, y)
  if ((x + y) % 2) label.className = 'dark'
  label.innerHTML = (x ? '' : square[1]) + (y === 7 ? `<span>${square[0]}</span>` : '')
  $('board').append(label)
}

const board = new Chessboard($('pieces'), {
  orientation: COLOR.black,
  style: { showCoordinates: false }
})
const pieceOn = square => $('pieces').querySelector(`.pieces [data-square="${square}"]`)

// setPosition() waits for animation frames. The reveal and the clean root need the next paint.
function draw(fen) {
  board.state.position.setFen(fen)
  board.view.redrawPieces()
}
function slide(square, [x, y]) {
  if (reduce.matches) return
  const piece = pieceOn(square)
  piece.parentNode.append(piece)
  piece.animate([{ transform: onBoard(x, y) }, { transform: onBoard(...xy(square)) }],
    { duration: slideTime(), easing: 'cubic-bezier(.22,.72,.2,1)' })
}
function mark(square, type = '') {
  const el = document.createElement('div')
  el.className = 'mark ' + type
  el.style.transform = onSquare(...xy(square))
  $('board').append(el)
}
function highlight() {
  for (const el of $('board').querySelectorAll('.mark')) el.remove()
  if (shown) {
    mark(shown.uci.slice(0, 2))
    mark(shown.uci.slice(2, 4))
  }
  if (selected) {
    mark(selected, 'focus')
    for (const [path, move] of moves) {
      if (path.startsWith(selected)) mark(path.slice(2), move.san.includes('x') ? 'capture' : 'dot')
    }
  }
}
function place(move) {
  draw(move?.fen ?? root)
  shown = move
  selected = null
  highlight()
}
function show(move, dropped) {
  const before = board.state.position.clone()
  place(move)
  const changed = squares.filter(square => before.getPiece(square) !== board.getPiece(square))
  for (const square of changed) {
    const piece = board.getPiece(square)
    const origin = piece && changed.find(from => before.getPiece(from) === piece)
    if (origin) slide(square, dropped && move.uci.startsWith(origin) ? dropped : xy(origin))
  }
}

function locationAt(e) {
  const box = surface.getBoundingClientRect()
  const x = (e.clientX - box.left) * 8 / box.width
  const y = (e.clientY - box.top) * 8 / box.width
  const inside = x >= 0 && x < 8 && y >= 0 && y < 8
  return { square: inside ? files[Math.floor(x)] + (Math.floor(y) + 1) : null, at: [x - .5, y - .5] }
}
function active() {
  expire()
  return phase === 'timed' || (phase === 'calculate' && !calculated)
}
function release() {
  if (gesture) {
    const { id, drag } = gesture
    gesture = null
    if (men.hasPointerCapture(id)) men.releasePointerCapture(id)
    if (drag) draw(root)
  }
  selected = null
  highlight()
}
function cancelInput() {
  expire()
  finishSize(false)
  release()
}

const men = $('men')
men.onpointerdown = e => {
  if (e.button !== 0 || !e.isPrimary || gesture || !active()) return
  e.preventDefault()
  const { square } = locationAt(e)
  const own = square && board.getPiece(square)?.startsWith(COLOR.black)
  const from = own ? square : selected
  if (!from) return
  gesture = { id: e.pointerId, from, own, down: square, x: e.clientX, y: e.clientY, drag: false, prior: selected }
  men.setPointerCapture(e.pointerId)
  selected = from
  highlight()
}
men.onpointermove = e => {
  if (gesture?.id !== e.pointerId || !gesture.own || !active()) return
  if (!gesture.drag && Math.hypot(gesture.x - e.clientX, gesture.y - e.clientY) < 5) return
  const piece = pieceOn(gesture.from)
  if (!gesture.drag) {
    gesture.drag = true
    for (const motion of piece.getAnimations()) motion.cancel()
    piece.classList.add('held')
    piece.parentNode.append(piece)
  }
  const [x, y] = locationAt(e).at
  piece.style.transform = onBoard(x - .045, y - .045) + ' scale(1.09)'
}
men.onpointerup = e => {
  if (gesture?.id !== e.pointerId || !active()) return
  const { from, own, down, drag, prior } = gesture
  const { square, at } = locationAt(e)
  const move = moves.get(from + square)
  gesture = null
  if (move && (own || down === square)) {
    const dropped = drag ? at : undefined
    if (phase === 'timed') lock(move, dropped)
    else choose(move, dropped)
    return
  }
  if (drag) {
    draw(root)
    slide(from, at)
  }
  selected = own && !drag && square === from && prior !== from ? from : null
  highlight()
}
men.onpointercancel = men.onlostpointercapture = e => {
  if (gesture?.id === e.pointerId) cancelInput()
}
men.oncontextmenu = e => e.preventDefault()

window.addEventListener('resize', () => {
  cancelInput()
  if ($('ring').classList.contains('live')) shapeRing()
})
window.addEventListener('blur', cancelInput)
document.addEventListener('visibilitychange', cancelInput)
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return
  closeRail()
  cancelInput()
})

function shapeRing() {
  const size = $('ring').getBoundingClientRect().width
  const lo = 3.5, hi = size - lo, a = lo + 6, b = hi - 6
  const d = `M${size / 2} ${lo}H${b}q6 0 6 6V${b}q0 6 -6 6H${a}q-6 0 -6 -6V${a}q0 -6 6 -6Z`
  for (const path of $('ring').children) path.setAttribute('d', d)
}
function expire() {
  if (phase === 'timed' && performance.now() >= deadline) lock(null)
}
function count() {
  expire()
  if (phase !== 'timed') return
  $('remaining').style.strokeDashoffset = (deadline - performance.now()) / (seconds * 1000) - 1
  tick = requestAnimationFrame(count)
}
async function lock(move, dropped) {
  cancelAnimationFrame(tick)
  clearTimeout(alarm)
  hold()
  const reply = window.drill.send({ kind: 'lock', uci: move?.uci ?? null })
  release()
  const state = await reply
  if (move && !state.timedOut) {
    show(move, dropped)
    await Promise.allSettled($('pieces').getAnimations({ subtree: true }).map(motion => motion.finished))
    await pause(500)
    place(null)
    await afterPaint()
  }
  enter(state)
}
$('start').onclick = async () => {
  if (phase !== 'ready') return
  finishSize(false)
  closeRail()
  hold()
  body.classList.add('focusMode')
  const fading = [body, ...surroundings, $('conceal'), document.querySelector('figcaption')]
  await Promise.allSettled(fading.flatMap(el => el.getAnimations().map(motion => motion.finished)))
  await afterPaint()
  send({ kind: 'start', seconds })
}

function rate(value) {
  confidence = value
  $('percent').textContent = value === null ? '' : value + '%'
  $('scale').style.setProperty('--progress', (value ?? 0) + '%')
  for (const [i, el] of [...$('scale').children].entries()) {
    el.disabled = !calculated
    el.classList.toggle('past', value !== null && i * 25 < value)
    el.setAttribute('aria-pressed', value === i * 25)
  }
  $('compare').disabled = !calculated || value === null
}
for (const n of [0, 25, 50, 75, 100]) button('scale', n + '%', () => rate(n))

let scrub = null
function scrubAt(e) {
  const box = $('scale').getBoundingClientRect()
  rate(Math.min(4, Math.max(0, Math.floor(5 * (e.clientX - box.left) / box.width))) * 25)
}
$('scale').onpointerdown = e => {
  if (!calculated || !e.isPrimary || e.button !== 0) return
  scrub = e.pointerId
  $('scale').setPointerCapture(scrub)
  scrubAt(e)
}
$('scale').onpointermove = e => { if (scrub === e.pointerId) scrubAt(e) }
$('scale').onlostpointercapture = () => { scrub = null }

function choose(move, dropped) {
  calculated = move
  men.style.touchAction = move ? 'auto' : 'none'
  $('turn').textContent = move ? 'Black’s move' : 'Black to move'
  show(move, dropped)
  $('choice').hidden = !move
  $('chosen').textContent = move?.san ?? ''
  $('initial').hidden = !!move
  $('question').textContent = move ? 'How sure are you?' : 'What would you play?'
  rate(null)
}
$('change').onclick = () => choose(null)
$('thoughts').ontoggle = () => {
  if ($('thoughts').open) $('panel').scrollTop = $('panel').scrollHeight
}
$('compare').onclick = () => {
  if (phase !== 'calculate' || !calculated || confidence === null) return
  $('compare').disabled = true
  $('compare').firstElementChild.textContent = 'Comparing…'
  send({ kind: 'compare', uci: calculated.uci, confidence, note: $('reason').value.trim() })
}
$('retry').onclick = $('restart').onclick = () => send({ kind: 'retry' })

async function replay(move, chosen, bestLine) {
  const id = ++replayId
  const returning = shown
  $('reset').disabled = !move
  $('explain').hidden = true
  select('rows', chosen)
  for (const row of $('rows').children) {
    if (!row.disabled) row.querySelector('svg').outerHTML = icon(row === chosen ? 'repeat' : 'play')
  }
  show(null)
  $('turn').classList.remove('white')
  $('turn').textContent = 'Black to move'
  $('tempo').textContent = 'Starting position'
  if (!move) return
  if (returning) await pause(slideTime() + 45)
  if (id !== replayId) return
  show(move)
  $('turn').classList.add('white')
  $('turn').textContent = move.san.endsWith('#') ? 'Checkmate' : 'White to move'
  $('tempo').textContent = root.split(' ')[5] + '... ' + move.san
  if (bestLine) {
    $('line').textContent = bestLine
    $('explain').hidden = false
    $('explain').scrollIntoView({ block: 'nearest' })
  }
}
$('reset').onclick = () => replay(null)
$('analyze').onclick = () => {
  $('analyze').disabled = true
  $('analyze').textContent = 'Analyzing…'
  send({ kind: 'analyze' })
}

function addRow(name, move, rating) {
  const row = button('rows', '', () => replay(move, row, name === 'Best' && move.line))
  row.className = 'replay'
  row.innerHTML = `<span></span><b></b><i class="score"></i>${move ? icon('play') : ''}`
  const [label, san, score] = row.children
  label.textContent = name
  if (rating !== undefined) label.append(Object.assign(document.createElement('small'), { textContent: rating + '%' }))
  san.textContent = move?.san ?? 'No move'
  score.textContent = move?.score ?? ''
  row.disabled = !move
}

const surroundings = [$('rail'), document.querySelector('header'), $('panel'), grip]

function openPanel(id) {
  const stages = ['ready', 'calculate', 'review']
  for (const [i, step] of [...document.querySelectorAll('.step')].entries()) {
    $(stages[i]).hidden = stages[i] !== id
    if (stages[i] === id) step.setAttribute('aria-current', 'step')
    else step.removeAttribute('aria-current')
    step.classList.toggle('done', i < stages.indexOf(id))
  }
  $('conceal').hidden = id !== 'ready'
  $('restart').hidden = id !== 'calculate'
  $('ring').classList.remove('live')
  $('remaining').style.strokeDashoffset = 0
  grip.hidden = id !== 'ready'
  $('panel').scrollTop = 0
  body.classList.remove('foldRight')
  syncRails()
  men.style.touchAction = 'auto'
}

function showReview({ kind, storageError, first, second, game, best, confidence, note }) {
  const failed = kind === 'failed'
  openPanel('review')
  if (!reduce.matches) $('review').animate([{ opacity: .3 }, { opacity: 1 }], { duration: 175 })
  $('outcome').textContent = !first ? 'No timed move' : first.uci === second.uci ? 'You kept your move.' : 'You changed your move.'
  $('perspective').hidden = failed
  $('rows').replaceChildren()
  addRow('Intuitive', first)
  addRow('Calculated', second, confidence)
  addRow('Game', game)
  if (!failed) addRow('Best', best)
  $('failure').hidden = !failed
  $('engineError').hidden = !!storageError
  $('saveError').hidden = !storageError
  $('analyze').disabled = false
  $('analyze').textContent = 'Analyze again'
  $('note').textContent = note
  $('saved').hidden = !note
  replay(null)
}

const views = {
  ready() {
    openPanel('ready')
    calculated = null
    show(null)
    for (const id of ['outcome', 'line', 'note', 'chosen']) $(id).textContent = ''
    $('rows').replaceChildren()
    $('thoughts').open = $('saved').open = false
    $('reason').value = ''
    $('turn').textContent = 'Black to move'
    $('turn').classList.remove('white')
    showTimeLimit()
  },
  timed(state) {
    seconds = state.seconds
    show(null)
    $('ring').classList.add('live')
    shapeRing()
    deadline = Math.min(state.deadline - performance.timeOrigin, performance.now() + seconds * 1000)
    tick = requestAnimationFrame(count)
    alarm = setTimeout(expire, deadline - performance.now() + 1)
  },
  calculate({ timedOut }) {
    openPanel('calculate')
    $('compare').firstElementChild.textContent = 'Compare'
    $('tempo').textContent = 'Untimed'
    $('initial').textContent = (timedOut ? 'Time elapsed. No move recorded. ' : '') + 'Take your time and play a move.'
    choose(null)
  },
  review: showReview,
  failed: showReview
}

function hold() {
  phase = 'waiting'
  replayId++
  for (const el of surroundings) el.inert = true
}
async function send(command) {
  const prior = phase
  hold()
  $('writeError').hidden = true
  const state = await window.drill.send(command)
  if (state.kind === 'writeFailed') {
    phase = prior
    for (const el of surroundings) el.inert = false
    $('compare').firstElementChild.textContent = 'Compare'
    $('compare').disabled = !calculated || confidence === null
    $('writeError').textContent = command.kind === 'retry'
      ? 'Could not clear the attempt. Check disk access and try again.'
      : 'Could not save your choices. Check disk space and try Compare again.'
    $('writeError').hidden = false
    $('panel').scrollTop = 0
    return
  }
  enter(state)
}
function enter(state) {
  release()
  phase = state.kind
  root = state.root ?? FEN.empty
  moves = new Map((state.moves ?? []).map(move => [move.uci, move]))
  body.classList.toggle('focusMode', phase === 'timed')
  for (const el of surroundings) el.inert = phase === 'timed'
  views[phase](state)
}

hold()
window.addEventListener('load', () => send({ kind: 'load' }))
