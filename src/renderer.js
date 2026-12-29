import { Chess } from 'chess.js'
import { Chessboard, COLOR, FEN } from 'cm-chessboard/src/Chessboard.js'
import {
  analysisKey, analysisOpen, analysisPlayable, closeAnalysis, connectAnalysis, escapeAnalysis, openGame, pauseAnalysis, resetAnalysis, tryMove
} from './analysis.js'
import { annotate, clearAnnotations } from './annotations.js'
import { showPrompts } from './chat.js'
import { cancelSeek, connectChooser, groups, refreshLibrary, seek } from './chooser.js'
import { leaveEvaluation, onImproved, resetEvaluation, scheduleEvaluation, showEvaluation } from './evaluation.js'
import './import-view.js'
import { go, onPage, page } from './pages.js'
import { closePlayer, openPlayer, pausePlayer, playerKey, redrawPly, refreshRows } from './player.js'
import { playMove } from './sound.js'
import { $, button, icon, pause, preferences, remember, select, sideName } from './ui.js'

const body = document.body

const compact = matchMedia('(max-width:870px)')
const reduce = matchMedia('(prefers-reduced-motion:reduce)')
function afterPaint() {
  return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
}

const stages = ['ready', 'calculate', 'review']

let phase = 'waiting'
let attempt = null
let live = 0
let snapshot = null
let root = FEN.empty
let side = COLOR.black
let moves = new Map()
let calculated = null
let confidence = null
let shown = null
let selected = null
let gesture = null
let deadline = 0
let tick = 0
let alarm = 0
let savingDraft = Promise.resolve()
let saveRetry = 0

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

function showTimeLimit() {
  $('tempo').innerHTML = icon('clock') + preferences.seconds + 's'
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
    remember({ theme: name })
  })
  swatch.className = 'swatch'
  swatch.title = name
  swatch.style.setProperty('--light', light)
  swatch.style.setProperty('--dark', dark)
  if (name === preferences.theme) swatch.click()
}

function toggleClock(open) {
  $('clockMenu').hidden = !open
  $('clockButton').setAttribute('aria-expanded', open)
  $('clockHint').textContent = phase === 'timed' ? 'Changes apply to the next position.' : 'Remembered on this PC.'
}
$('clockButton').onclick = () => toggleClock($('clockMenu').hidden)
document.addEventListener('pointerdown', e => {
  if (!e.target.closest('#clockArea')) toggleClock(false)
})
function showClock() {
  $('secondsLabel').textContent = preferences.seconds + 's'
  $('clockButton').title = `Time to move · ${preferences.seconds} seconds`
  if (phase === 'ready') showTimeLimit()
}
for (const n of [5, 8, 12, 20]) {
  const option = button('times', n + 's', () => {
    remember({ seconds: n })
    select('times', option)
    showClock()
    toggleClock(false)
    $('clockButton').focus()
  })
  option.className = 'option'
  option.setAttribute('aria-pressed', n === preferences.seconds)
}
showClock()

const surface = $('surface')
const grip = $('grip')
const boardWidth = () => surface.getBoundingClientRect().width
// Display scaling can make a CSS pixel cover part of a screen pixel. The stylesheet uses whole screen pixels for every square.
function measureScreen() {
  document.documentElement.style.setProperty('--dot', 1 / devicePixelRatio + 'px')
  matchMedia(`(resolution:${devicePixelRatio}dppx)`).addEventListener('change', measureScreen, { once: true })
}
measureScreen()
const sizeKey = 'afterthought.boardSize'
const setSize = n => body.style.setProperty('--preferred', n + 'px')
let sizing = null

try {
  const saved = Number(localStorage.getItem(sizeKey))
  if (Number.isFinite(saved) && saved >= 280) setSize(saved)
} catch {}

function saveSize() {
  const width = boardWidth()
  setSize(width)
  try { localStorage.setItem(sizeKey, String(width)) } catch {}
}
function finishSize(commit) {
  if (!sizing) return
  if (commit && boardWidth() !== sizing.width) saveSize()
  else body.style.setProperty('--preferred', sizing.prior)
  sizing = null
  grip.classList.remove('dragging')
  grip.firstElementChild.textContent = 'Drag to resize'
}
grip.onpointerdown = e => {
  if (phase !== 'ready' || !e.isPrimary || e.button !== 0) return
  e.preventDefault()
  sizing = { id: e.pointerId, x: e.clientX, y: e.clientY, width: boardWidth(), prior: body.style.getPropertyValue('--preferred') }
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
  const direction = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[e.key]
  if (!direction || phase !== 'ready') return
  e.preventDefault()
  const step = direction * 8 * Math.round(devicePixelRatio) / devicePixelRatio
  setSize(Math.max(280, boardWidth() + step))
  saveSize()
}

const squares = [...'abcdefgh'].flatMap(file => [...'12345678'].map(rank => file + rank))
const flip = n => side === COLOR.white ? n : 7 - n
const xy = square => [flip(square.charCodeAt(0) - 97), flip(8 - square[1])]
const squareFrom = (x, y) => 'abcdefgh'[flip(x)] + (8 - flip(y))
const onSquare = (x, y) => `translate(${x * 100}%,${y * 100}%)`
const onBoard = (x, y) => `translate(${x * 12.5}%,${y * 12.5}%)`

const board = new Chessboard($('pieces'), { style: { showCoordinates: false } })
function orient(next) {
  side = next
  surface.dataset.side = side
  board.state.orientation = side
  $('board').replaceChildren()
  for (const square of squares) {
    const [x, y] = xy(square)
    if (x && y !== 7) continue
    const label = document.createElement('i')
    label.style.transform = onSquare(x, y)
    if ((x + y) % 2) label.className = 'dark'
    label.innerHTML = (x ? '' : square[1]) + (y === 7 ? `<span>${square[0]}</span>` : '')
    $('board').append(label)
  }
}

// setPosition() waits for animation frames. The reveal and the clean root need the next paint.
function draw(fen) {
  board.state.position.setFen(fen)
  board.view.redrawPieces()
}
function slide(square, [x, y]) {
  if (reduce.matches) return
  const piece = board.view.getPieceElement(square)
  piece.parentNode.append(piece)
  piece.animate([{ transform: onBoard(x, y) }, { transform: onBoard(...xy(square)) }],
    { duration: phase === 'review' ? 430 : 235, easing: 'cubic-bezier(.22,.72,.2,1)' })
}
function mark(square, type = '', parent = $('board')) {
  const el = document.createElement('div')
  el.className = 'mark ' + type
  el.style.transform = onSquare(...xy(square))
  parent.append(el)
}
function highlight() {
  for (const el of $('board').querySelectorAll('.mark')) el.remove()
  const path = shown ? shown.uci : phase === 'waiting' ? null : attempt?.last
  if (path) {
    mark(path.slice(0, 2), shown ? '' : 'last')
    mark(path.slice(2, 4), shown ? '' : 'last')
  }
  if (selected) {
    mark(selected, 'focus')
    for (const [path, move] of moves) {
      if (path.startsWith(selected) && (!path[4] || path[4] === 'q')) mark(path.slice(2, 4), move.san.includes('x') ? 'capture' : 'dot')
    }
  }
}
function showClocks(clocks) {
  for (const [id, time] of [['theirClock', clocks?.[side === COLOR.white ? COLOR.black : COLOR.white]], ['yourClock', clocks?.[side]]]) {
    $(id).hidden = !time
    $(id).textContent = time ?? ''
  }
}
// Every new position passes through here, so clocks and the evaluation stay only while a draw supplies them.
function place(move, { clocks, at } = {}) {
  clearAnnotations()
  showClocks(clocks)
  showEvaluation(phase === 'review' && at ? move?.fen ?? root : null, at)
  draw(move?.fen ?? root)
  shown = move
  selected = null
  highlight()
}
function show(move, { dropped, ...position } = {}) {
  const before = board.state.position.clone()
  place(move, position)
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
  return { square: inside ? squareFrom(Math.floor(x), Math.floor(y)) : null, at: [x - .5, y - .5] }
}
const displayed = () => shown?.fen ?? root
function active() {
  expire()
  return snapshot === null && (phase === 'timed' || (phase === 'calculate' && !calculated) || analysisPlayable())
}
function release() {
  if (gesture) {
    const { id, drag } = gesture
    gesture = null
    if (men.hasPointerCapture(id)) men.releasePointerCapture(id)
    if (drag) draw(displayed())
  }
  selected = null
  highlight()
}
function cancelInput() {
  expire()
  finishSize(false)
  release()
}
const closePromotion = () => $('promotion')?.remove()
function promote(path, dropped) {
  const menu = document.createElement('div')
  menu.id = 'promotion'
  menu.setAttribute('role', 'group')
  menu.setAttribute('aria-label', 'Promote to')
  menu.onpointerdown = e => {
    if (e.target === menu) closePromotion()
  }
  surface.append(menu)
  for (const [piece, name] of [['q', 'Queen'], ['r', 'Rook'], ['b', 'Bishop'], ['n', 'Knight']]) {
    button('promotion', name, () => {
      closePromotion()
      if (active()) play(moves.get(path + piece), dropped)
    }).className = 'option'
  }
  menu.firstElementChild.focus()
}
function play(move, dropped) {
  if (phase === 'timed') lock(move, dropped)
  else if (analysisOpen()) tryMove(move, dropped)
  else choose(move, dropped)
}

const men = $('men')
annotate(men, {
  mark, xy, squareAt: e => locationAt(e).square,
  enabled: () => !gesture && ['timed', 'calculate', 'review', 'failed'].includes(phase)
})
men.onpointerdown = e => {
  if (e.button !== 0 || !e.isPrimary || gesture || !active()) return
  e.preventDefault()
  pauseAnalysis()
  const { square } = locationAt(e)
  const own = square && board.getPiece(square)?.startsWith(displayed().split(' ')[1])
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
  const piece = board.view.getPieceElement(gesture.from)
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
  const path = from + square
  const move = moves.get(path)
  const promotes = moves.has(path + 'q')
  gesture = null
  if ((move || promotes) && (own || down === square)) {
    const dropped = drag ? at : undefined
    if (move) return play(move, dropped)
    draw(displayed())
    selected = null
    highlight()
    return promote(path, dropped)
  }
  if (drag) {
    draw(displayed())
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
let leftDuringStart = false
function leaveWindow() {
  cancelInput()
  leftDuringStart = true
  if (phase === 'timed' && !attempt.sample) chooseGames()
}
window.addEventListener('blur', leaveWindow)
document.addEventListener('visibilitychange', () => { if (document.hidden) leaveWindow() })
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || e.isComposing) return
  const dismissing = gesture || selected || $('promotion') || !$('clockMenu').hidden || body.classList.contains('showRail')
  closeRail()
  toggleClock(false)
  closePromotion()
  cancelInput()
  if (analysisOpen() && !dismissing) escapeAnalysis()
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
  $('remaining').style.strokeDashoffset = (deadline - performance.now()) / (attempt.seconds * 1000) - 1
  tick = requestAnimationFrame(count)
}
async function lock(move, dropped) {
  cancelAnimationFrame(tick)
  clearTimeout(alarm)
  closePromotion()
  hold()
  const reply = window.drill.send({ kind: 'lock', root, uci: move?.uci ?? null })
  release()
  const state = await reply
  if (move && !state.timedOut) {
    show(move, { dropped })
    playMove(move.san)
    await Promise.allSettled($('pieces').getAnimations({ subtree: true }).map(motion => motion.finished))
    await pause(500)
    place(null)
    await afterPaint()
  }
  enter(state)
}
$('start').onclick = async () => {
  if (phase !== 'ready') return
  leftDuringStart = false
  finishSize(false)
  hold()
  toggleClock(false)
  body.classList.add('focusMode')
  const fading = [body, header, ...surroundings, $('conceal'), document.querySelector('figcaption')]
  await Promise.allSettled(fading.flatMap(el => el.getAnimations().map(motion => motion.finished)))
  await afterPaint()
  send({ kind: 'start', seconds: preferences.seconds })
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
  showStages()
}
function rateByHand(value) {
  if (phase !== 'calculate' || value === confidence) return
  rate(value)
  saveDraft()
}
for (const n of [0, 25, 50, 75, 100]) button('scale', n + '%', () => rateByHand(n))

let scrub = null
function scrubAt(e) {
  const box = $('scale').getBoundingClientRect()
  rateByHand(Math.min(4, Math.max(0, Math.floor(5 * (e.clientX - box.left) / box.width))) * 25)
}
$('scale').onpointerdown = e => {
  if (!calculated || !e.isPrimary || e.button !== 0) return
  scrub = e.pointerId
  $('scale').setPointerCapture(scrub)
  scrubAt(e)
}
$('scale').onpointermove = e => { if (scrub === e.pointerId) scrubAt(e) }
$('scale').onlostpointercapture = () => { scrub = null }

function reconsider(move, dropped) {
  calculated = move
  men.style.touchAction = move ? 'auto' : 'none'
  $('turn').textContent = sideName(side) + (move ? '’s move' : ' to move')
  show(move, { dropped })
  $('choice').hidden = !move
  $('chosen').textContent = move?.san ?? ''
  $('initial').hidden = !!move
  $('question').textContent = move ? 'How sure are you?' : 'What would you play?'
  rate(null)
}
function choose(move, dropped) {
  reconsider(move, dropped)
  if (move) playMove(move.san)
  saveDraft()
}
$('change').onclick = () => choose(null)

function saveDraft() {
  const draft = { kind: 'draft', root, uci: calculated?.uci ?? null, confidence, note: $('reason').value }
  sendDraft(draft)
}
function sendDraft(command) {
  clearTimeout(saveRetry)
  const sending = savingDraft = window.drill.send(command).then(({ unsaved }) => {
    if (sending === savingDraft) showUnsaved(unsaved)
    else if (unsaved) $('unsaved').hidden = false
  })
}
function showUnsaved(unsaved) {
  $('unsaved').hidden = !unsaved
  clearTimeout(saveRetry)
  if (unsaved) saveRetry = setTimeout(sendDraft, 1000, { kind: 'save' })
}
$('reason').oninput = saveDraft
$('thoughts').ontoggle = () => {
  if ($('thoughts').open) $('panel').scrollTop = $('panel').scrollHeight
}
async function compare() {
  if (phase !== 'calculate' || !calculated || confidence === null) return
  const choice = { kind: 'compare', root, uci: calculated.uci, confidence, note: $('reason').value }
  $('compare').disabled = true
  $('compare').firstElementChild.textContent = 'Comparing…'
  $('comparing').hidden = false
  hold()
  await savingDraft
  await send(choice)
  refreshLibrary()
}
$('compare').onclick = compare
$('retry').onclick = $('restart').onclick = () => send({ kind: 'retry' })
$('next').onclick = async () => {
  pausePlayer()
  $('next').disabled = true
  try {
    await seek(true)
  } finally {
    $('next').disabled = false
  }
}
$('analyze').onclick = async () => {
  $('analyze').disabled = true
  $('analyze').textContent = 'Analyzing…'
  await send({ kind: 'analyze' })
  refreshLibrary()
}

const header = document.querySelector('header')
// Mute works at any moment, so it stays out of every lock.
const surroundings = [$('rail'), ...[...header.children].filter(el => el !== $('mute')), $('panel'), grip]

function openPanel(id) {
  closePromotion()
  snapshot = null
  $('snapshot').hidden = true
  for (const stage of stages) $(stage).hidden = stage !== id
  $('conceal').hidden = id !== 'ready'
  $('restart').hidden = id !== 'calculate' || !attempt.sample
  $('turn').classList.toggle('white', side === COLOR.white)
  $('ring').classList.remove('live')
  grip.hidden = id !== 'ready'
  $('panel').scrollTop = 0
  body.classList.remove('foldRight')
  syncRails()
  men.style.touchAction = 'auto'
}

const steps = [...document.querySelectorAll('.stages .step')]
const canCompare = () => live === 1 && !!calculated && confidence !== null
function showStages() {
  for (const [i, step] of steps.entries()) {
    const reachable = attempt && (i <= live || (i === 2 && canCompare()))
    step.disabled = !reachable
    step.dataset.state = !reachable ? 'locked' : i < live ? 'done' : i === live ? 'current' : 'open'
    if (attempt && page() === 'drill' && i === (snapshot ?? live)) step.setAttribute('aria-current', 'step')
    else step.removeAttribute('aria-current')
  }
}
function openStage(index) {
  if (page() !== 'drill') go('drill')
  closeAnalysis(index === live)
  if (index === 2 && live === 1) {
    if (snapshot !== null) showLive()
    return compare()
  }
  if (index === live) return showLive()
  return showSnapshot(index)
}
async function showSnapshot(index) {
  pausePlayer()
  const move = live === 2 ? attempt.rows[index] && attempt.rows[index].steps[0]
    : (await window.drill.send({ kind: 'recall' })).first
  openPanel(null)
  snapshot = index
  $('snapshot').hidden = false
  place(move, { at: { ply: attempt.record?.ply ?? 0, path: move ? [move.san] : [] } })
  $('snapshotStage').textContent = steps[index].textContent + ' · Finished'
  $('snapshotMove').textContent = move?.san ?? 'Time expired'
  $('snapshotDetail').textContent = !move ? 'No intuitive move was recorded.'
    : index === 0 ? 'Your first move.' : `Your calculated move · ${attempt.confidence}% confidence.`
  $('returnLive').textContent = live === 2 ? 'Back to review' : 'Continue calculating'
  $('tempo').textContent = move?.san ?? 'Starting position'
  $('turn').textContent = `${sideName(side)} · ${steps[index].textContent}`
  showStages()
}
function showLive() {
  if (snapshot === null) return
  openPanel(stages[live])
  if (live === 2) redrawPly()
  else {
    place(calculated)
    $('tempo').textContent = 'Untimed'
    $('turn').textContent = sideName(side) + (calculated ? '’s move' : ' to move')
    men.style.touchAction = calculated ? 'auto' : 'none'
  }
  showStages()
}
for (const [i, step] of steps.entries()) step.onclick = () => openStage(i)
$('returnLive').onclick = showLive

function drawPly(step, number, { animated, drawn, ...position }) {
  const game = new Chess(step?.fen ?? root)
  const next = game.turn()
  if (animated) show(step, position)
  else place(step, position)
  $('turn').classList.toggle('white', next === COLOR.white)
  $('turn').textContent = game.isCheckmate() ? 'Checkmate' : game.isStalemate() ? 'Stalemate'
    : drawn || game.isInsufficientMaterial() ? 'Draw' : `${sideName(next)} to move${game.inCheck() ? ' · Check' : ''}`
  $('tempo').textContent = step?.san ? `${number} ${step.san}` : 'Starting position'
}

const longDate = date => new Date(date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })

function showReview(state) {
  const { kind, sample, storageError, rows, note, date, speed } = state
  const failed = kind === 'failed'
  const [first, second] = rows
  openPanel('review')
  if (!reduce.matches) $('review').animate([{ opacity: .3 }, { opacity: 1 }], { duration: 175 })
  $('played').textContent = [sample ? 'Sample' : groups[speed]?.[0], date && longDate(date), sideName(side)].filter(Boolean).join(' · ')
  $('judgment').textContent = !first ? 'Time expired' : first.uci === second.uci ? 'Same move' : 'You changed your move'
  $('perspective').hidden = failed
  $('failure').hidden = !failed
  $('engineError').hidden = !!storageError
  $('saveError').hidden = !storageError
  $('analyze').disabled = false
  $('analyze').textContent = 'Analyze again'
  $('note').textContent = note
  $('saved').hidden = !note
  $('openAnalysis').hidden = failed
  $('retry').hidden = !sample
  $('next').hidden = sample
  openPlayer(state, { draw: drawPly, openGame })
}

const views = {
  ready() {
    openPanel('ready')
    place(null)
    $('thoughts').open = $('saved').open = false
    $('turn').textContent = sideName(side) + ' to move'
    showTimeLimit()
  },
  timed(state) {
    place(null)
    $('ring').classList.add('live')
    shapeRing()
    deadline = Math.min(state.deadline - performance.timeOrigin, performance.now() + state.seconds * 1000)
    if (!state.sample && (leftDuringStart || document.hidden || !document.hasFocus())) return chooseGames()
    tick = requestAnimationFrame(count)
    alarm = setTimeout(expire, deadline - performance.now() + 1)
  },
  calculate({ timedOut, second, confidence, note }) {
    openPanel('calculate')
    restCompare()
    $('tempo').textContent = 'Untimed'
    $('initial').textContent = (timedOut ? 'Time elapsed. No move recorded. ' : '') + 'Take your time and play a move.'
    $('reason').value = note
    $('thoughts').open = !!note
    reconsider(moves.get(second) ?? null)
    if (confidence !== null) rate(confidence)
  },
  review: showReview,
  failed: showReview
}

function restCompare() {
  $('compare').firstElementChild.textContent = 'Compare'
  $('compare').disabled = !calculated || confidence === null
  $('comparing').hidden = true
  $('calculate').classList.remove('locked')
}
const writeErrors = {
  start: 'Could not save. Check disk space, then choose Start again.',
  retry: 'Could not clear the attempt. Check disk access and try again.',
  compare: 'Could not save your choices. Check disk space and try Compare again.'
}

function hold() {
  phase = 'waiting'
  // The inert attribute would hide the Compare progress bar from screen readers. CSS locks the controls around it.
  const comparing = $('comparing').checkVisibility()
  $('calculate').classList.toggle('locked', comparing)
  for (const el of surroundings) el.inert = !comparing || el !== $('panel')
}
async function send(command) {
  hold()
  $('writeError').hidden = true
  const state = await window.drill.send(command)
  if (state.kind !== 'writeFailed') return enter(state)
  phase = attempt.kind
  body.classList.remove('focusMode')
  for (const el of surroundings) el.inert = false
  restCompare()
  $('writeError').textContent = writeErrors[command.kind]
  $('writeError').hidden = false
  $('panel').scrollTop = 0
}
function enter(state) {
  resetAnalysis()
  release()
  closePlayer()
  showClocks()
  attempt = state.kind === 'none' ? null : state
  $('resume').hidden = !attempt
  phase = state.kind
  resetEvaluation(attempt)
  live = phase === 'calculate' ? 1 : phase === 'review' || phase === 'failed' ? 2 : 0
  root = state.root ?? FEN.empty
  moves = new Map((state.moves ?? []).map(move => [move.uci, move]))
  if (attempt && attempt.side !== side) orient(attempt.side)
  body.classList.toggle('focusMode', phase === 'timed')
  for (const el of surroundings) el.inert = phase === 'timed' && !header.contains(el)
  $('writeError').hidden = true
  showUnsaved(state.unsaved)
  views[phase]?.(state)
  showStages()
}

async function chooseGames() {
  if (page() === 'choose') return $('session').hidden || $('adjust').click()
  cancelSeek()
  expire()
  if (phase === 'timed') {
    cancelAnimationFrame(tick)
    clearTimeout(alarm)
    hold()
    enter(await window.drill.send({ kind: 'leave' }))
    place(null)
  }
  go('choose')
}
$('library').onclick = $('quickChoose').onclick = chooseGames
$('resume').onclick = () => openStage(live)

document.addEventListener('keydown', e => {
  if (phase !== 'review' && phase !== 'failed') return
  if (page() !== 'drill' || snapshot !== null || e.altKey || e.ctrlKey || e.metaKey) return
  if (analysisOpen() ? analysisKey(e) : playerKey(e.key)) e.preventDefault()
})

onPage('drill', {
  enter() {
    board.view.handleResize()
    showStages()
    scheduleEvaluation()
  },
  leave() {
    leaveEvaluation()
    closeAnalysis(false)
    pausePlayer()
    toggleClock(false)
    closeRail()
    closePromotion()
    release()
    scrub = null
    clearAnnotations()
    showStages()
  }
})
connectAnalysis({
  attempt: () => attempt,
  settle() {
    closePromotion()
    release()
  },
  setMoves(list) { moves = new Map(list.map(move => [move.uci, move])) },
  draw: drawPly
})
onImproved(changes => {
  Object.assign(attempt, changes)
  refreshRows()
  showPrompts()
})
connectChooser({
  settled: () => savingDraft,
  open(state, autostart) {
    go('drill')
    enter(state)
    if (autostart && phase === 'ready') $('start').click()
  },
  cleared() { if (attempt?.sample === false) enter({ kind: 'none' }) }
})

orient(side)
go('choose')
hold()
window.addEventListener('load', async () => {
  enter(await window.drill.send({ kind: 'load' }))
})
