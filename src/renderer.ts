import { Chess } from 'chess.js'
import { Chessboard, COLOR, FEN } from 'cm-chessboard/src/Chessboard.js'
import {
  analysisKey, analysisOpen, analysisPlayable, closeAnalysis, connectAnalysis, escapeAnalysis, openGame, pauseAnalysis, resetAnalysis, tryMove
} from './analysis'
import { annotate, clearAnnotations } from './annotations'
import type { Attempt, DrillRequest, Reviewed, State } from './bridge'
import { showPrompts } from './chat'
import { cancelSeek, connectChooser, groups, refreshLibrary, seek } from './chooser'
import type { Move } from './drill'
import { leaveEvaluation, onImproved, resetEvaluation, resumeEvaluation, showEvaluation } from './evaluation'
import './import-view'
import { setLock } from './lock'
import { go, onPage, page } from './pages'
import { closePlayer, openPlayer, pausePlayer, playerKey, redrawPly, refreshRows, type Drop, type Look, type Step } from './player'
import { locate } from './position'
import type { Clocks } from './practice'
import { playMove } from './sound'
import { $, button, buttonsIn, find, icon, one, pause, preferences, remember, select, sideName, under, type Timer } from './ui'

const body = document.body

const compact = matchMedia('(max-width:870px)')
const reduce = matchMedia('(prefers-reduced-motion:reduce)')
function afterPaint() {
  return new Promise<unknown>(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
}

const stages = ['ready', 'calculate', 'review'] as const
type Stage = 0 | 1 | 2
type Gesture = {
  id: number; from: string; own: boolean; down: string | null
  x: number; y: number; drag: boolean; prior: string | null
}

let phase: State['kind'] | 'waiting' = 'waiting'
let attempt: Attempt | null = null
let live: Stage = 0
let snapshot: Stage | null = null
let root = FEN.empty
let side: 'w' | 'b' = COLOR.black
let moves = new Map<string, Move>()
let calculated: Move | null = null
let confidence: number | null = null
let shown: Step | null = null
let selected: string | null = null
let gesture: Gesture | null = null
let deadline = 0
let tick = 0
let alarm: Timer
let savingDraft = Promise.resolve()
let saveRetry: Timer

function syncRails() {
  $('leftToggle').setAttribute('aria-expanded', String(compact.matches ? body.classList.contains('showRail') : !body.classList.contains('foldLeft')))
  $('rightToggle').setAttribute('aria-expanded', String(!body.classList.contains('foldRight')))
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
  if (!body.classList.contains('showRail') || under(e, '#leftToggle')) return
  if (!under(e, '#rail') || under(e, '.brand')) closeRail()
}, true)
compact.addEventListener('change', closeRail)
syncRails()

function showTimeLimit() {
  $('tempo').innerHTML = icon('clock') + preferences.seconds + 's'
}

for (const [name, light, dark] of [
  ['Sage', '#dfd9ca', '#888f80'], ['Walnut', '#f0d9b5', '#b58863'],
  ['Slate', '#dee4e6', '#8194a2'], ['Ash', '#d4d2d0', '#848282']
] as const) {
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

function toggleClock(open: boolean) {
  $('clockMenu').hidden = !open
  $('clockButton').setAttribute('aria-expanded', String(open))
  $('clockHint').textContent = phase === 'timed' ? 'Changes apply to the next position.' : 'Remembered on this PC.'
}
$('clockButton').onclick = () => toggleClock(!!$('clockMenu').hidden)
document.addEventListener('pointerdown', e => {
  if (!under(e, '#clockArea')) toggleClock(false)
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
  option.setAttribute('aria-pressed', String(n === preferences.seconds))
}
showClock()

const surface = $('surface')
const grip = $('grip')
const gripLabel = one('#grip > span', HTMLElement)
const boardWidth = () => surface.getBoundingClientRect().width
// Display scaling can make a CSS pixel cover part of a screen pixel. The stylesheet uses whole screen pixels for every square.
function measureScreen() {
  document.documentElement.style.setProperty('--dot', 1 / devicePixelRatio + 'px')
  matchMedia(`(resolution:${devicePixelRatio}dppx)`).addEventListener('change', measureScreen, { once: true })
}
measureScreen()
const sizeKey = 'afterthought.boardSize'
const setSize = (n: number) => body.style.setProperty('--preferred', n + 'px')
let sizing: { id: number; x: number; y: number; width: number; prior: string } | null = null

try {
  const saved = Number(localStorage.getItem(sizeKey))
  if (Number.isFinite(saved) && saved >= 280) setSize(saved)
} catch {}

function saveSize() {
  const width = boardWidth()
  setSize(width)
  try { localStorage.setItem(sizeKey, String(width)) } catch {}
}
function finishSize(commit: boolean) {
  if (!sizing) return
  if (commit && boardWidth() !== sizing.width) saveSize()
  else body.style.setProperty('--preferred', sizing.prior)
  sizing = null
  grip.classList.remove('dragging')
  gripLabel.textContent = 'Drag to resize'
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
  gripLabel.textContent = surface.offsetWidth + ' px'
}
grip.onpointerup = () => finishSize(true)
grip.onpointercancel = grip.onlostpointercapture = () => finishSize(false)
grip.onkeydown = e => {
  const directions: Record<string, number> = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }
  const direction = directions[e.key]
  if (!direction || phase !== 'ready') return
  e.preventDefault()
  const step = direction * 8 * Math.round(devicePixelRatio) / devicePixelRatio
  setSize(Math.max(280, boardWidth() + step))
  saveSize()
}

const squares = [...'abcdefgh'].flatMap(file => [...'12345678'].map(rank => file + rank))
const flip = (n: number) => side === COLOR.white ? n : 7 - n
const xy = (square: string): Drop => [flip(square.charCodeAt(0) - 97), flip(8 - Number(square[1]))]
const squareFrom = (x: number, y: number) => 'abcdefgh'.charAt(flip(x)) + (8 - flip(y))
const onSquare = (x: number, y: number) => `translate(${x * 100}%,${y * 100}%)`
const onBoard = (x: number, y: number) => `translate(${x * 12.5}%,${y * 12.5}%)`

const board = new Chessboard($('pieces'), { style: { showCoordinates: false } })
function orient(next: typeof side) {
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
    label.innerHTML = (x ? '' : square.slice(1)) + (y === 7 ? `<span>${square[0]}</span>` : '')
    $('board').append(label)
  }
}

// setPosition() waits for animation frames. The reveal and the clean root need the next paint.
function draw(fen: string) {
  board.state.position.setFen(fen)
  board.view.redrawPieces()
}
function slide(square: string, [x, y]: Drop) {
  if (reduce.matches) return
  const piece = board.view.getPieceElement(square)
  if (!piece) return
  piece.parentNode?.append(piece)
  piece.animate([{ transform: onBoard(x, y) }, { transform: onBoard(...xy(square)) }],
    { duration: phase === 'review' ? 430 : 235, easing: 'cubic-bezier(.22,.72,.2,1)' })
}
function mark(square: string, type = '', parent = $('board')) {
  const el = document.createElement('div')
  el.className = 'mark ' + type
  el.style.transform = onSquare(...xy(square))
  parent.append(el)
}
function highlight() {
  for (const el of $('board').querySelectorAll('.mark')) el.remove()
  const last = attempt && 'last' in attempt ? attempt.last : null
  const path = shown ? shown.uci : phase === 'waiting' ? null : last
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
function showClocks(clocks?: Clocks) {
  for (const [id, time] of [['theirClock', clocks?.[side === COLOR.white ? COLOR.black : COLOR.white]], ['yourClock', clocks?.[side]]] as const) {
    $(id).hidden = !time
    $(id).textContent = time ?? ''
  }
}
// Every new position passes through here, so clocks and the evaluation stay only while a draw supplies them.
function place(move: Step | null, { clocks, at }: Partial<Look> = {}) {
  clearAnnotations()
  showClocks(clocks)
  showEvaluation(phase === 'review' && at ? { ...at, fen: move?.fen ?? root } : null)
  draw(move?.fen ?? root)
  shown = move
  selected = null
  highlight()
}
function show(move: Step | null, { dropped, ...position }: Partial<Look> = {}) {
  const before = board.state.position.clone()
  place(move, position)
  const changed = squares.filter(square => before.getPiece(square) !== board.getPiece(square))
  for (const square of changed) {
    const piece = board.getPiece(square)
    const origin = piece && changed.find(from => before.getPiece(from) === piece)
    if (origin) slide(square, dropped && move?.uci?.startsWith(origin) ? dropped : xy(origin))
  }
}

function locationAt(e: PointerEvent): { square: string | null; at: Drop } {
  const box = surface.getBoundingClientRect()
  const x = (e.clientX - box.left) * 8 / box.width
  const y = (e.clientY - box.top) * 8 / box.width
  const inside = x >= 0 && x < 8 && y >= 0 && y < 8
  return { square: inside ? squareFrom(Math.floor(x), Math.floor(y)) : null, at: [x - .5, y - .5] }
}
const sideToMove = (fen: string) => fen.split(' ')[1] ?? ''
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
const closePromotion = () => find('promotion')?.remove()
function promote(path: string, dropped?: Drop) {
  const menu = document.createElement('div')
  menu.id = 'promotion'
  menu.setAttribute('role', 'group')
  menu.setAttribute('aria-label', 'Promote to')
  menu.onpointerdown = e => {
    if (e.target === menu) closePromotion()
  }
  surface.append(menu)
  for (const [piece, name] of [['q', 'Queen'], ['r', 'Rook'], ['b', 'Bishop'], ['n', 'Knight']] as const) {
    button('promotion', name, () => {
      closePromotion()
      const move = moves.get(path + piece)
      if (move && active()) play(move, dropped)
    }).className = 'option'
  }
  buttonsIn('promotion')[0]?.focus()
}
function play(move: Move, dropped?: Drop) {
  if (phase === 'timed') void lock(move, dropped)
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
  const own = !!square && !!board.getPiece(square)?.startsWith(sideToMove(displayed()))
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
  if (!piece) return
  if (!gesture.drag) {
    gesture.drag = true
    for (const motion of piece.getAnimations()) motion.cancel()
    piece.classList.add('held')
    piece.parentNode?.append(piece)
  }
  const [x, y] = locationAt(e).at
  piece.style.transform = onBoard(x - .045, y - .045) + ' scale(1.09)'
}
men.onpointerup = e => {
  if (gesture?.id !== e.pointerId || !active()) return
  const { from, own, down, drag, prior } = gesture
  const { square, at } = locationAt(e)
  const path = from + (square ?? '')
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
  if ($('ring', SVGSVGElement).classList.contains('live')) shapeRing()
})
let leftDuringStart = false
function leaveWindow() {
  cancelInput()
  leftDuringStart = true
  if (phase === 'timed' && !attempt?.sample) void chooseGames()
}
window.addEventListener('blur', leaveWindow)
document.addEventListener('visibilitychange', () => { if (document.hidden) leaveWindow() })
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || e.isComposing) return
  const dismissing = gesture || selected || find('promotion') || !$('clockMenu').hidden || body.classList.contains('showRail')
  closeRail()
  toggleClock(false)
  closePromotion()
  cancelInput()
  if (analysisOpen() && !dismissing) escapeAnalysis()
})

function shapeRing() {
  const ring = $('ring', SVGSVGElement)
  const size = ring.getBoundingClientRect().width
  const lo = 3.5, hi = size - lo, a = lo + 6, b = hi - 6
  const d = `M${size / 2} ${lo}H${b}q6 0 6 6V${b}q0 6 -6 6H${a}q-6 0 -6 -6V${a}q0 -6 6 -6Z`
  for (const path of ring.children) path.setAttribute('d', d)
}
function expire() {
  if (phase === 'timed' && performance.now() >= deadline) void lock(null)
}
function count() {
  expire()
  if (phase !== 'timed' || attempt?.kind !== 'timed') return
  $('remaining', SVGPathElement).style.strokeDashoffset = (deadline - performance.now()) / (attempt.seconds * 1000) - 1 + ''
  tick = requestAnimationFrame(count)
}
async function lock(move: Move | null, dropped?: Drop) {
  cancelAnimationFrame(tick)
  clearTimeout(alarm)
  closePromotion()
  hold()
  const reply = window.drill.send({ kind: 'lock', root, uci: move?.uci ?? null })
  release()
  const state = await reply
  if (move && !(state.kind === 'calculate' && state.timedOut)) {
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
  const fading = [body, header, ...surroundings, $('conceal'), one('figcaption', HTMLElement)]
  await Promise.allSettled(fading.flatMap(el => el.getAnimations().map(motion => motion.finished)))
  await afterPaint()
  void send({ kind: 'start', seconds: preferences.seconds })
}

function rate(value: number | null) {
  confidence = value
  $('percent').textContent = value === null ? '' : value + '%'
  $('scale').style.setProperty('--progress', (value ?? 0) + '%')
  for (const [i, el] of buttonsIn('scale').entries()) {
    el.disabled = !calculated
    el.classList.toggle('past', value !== null && i * 25 < value)
    el.setAttribute('aria-pressed', String(value === i * 25))
  }
  $('compare', HTMLButtonElement).disabled = !calculated || value === null
  showStages()
}
function rateByHand(value: number) {
  if (phase !== 'calculate' || value === confidence) return
  rate(value)
  saveDraft()
}
for (const n of [0, 25, 50, 75, 100]) button('scale', n + '%', () => rateByHand(n))

let scrub: number | null = null
function scrubAt(e: PointerEvent) {
  const box = $('scale').getBoundingClientRect()
  rateByHand(Math.min(4, Math.max(0, Math.floor(5 * (e.clientX - box.left) / box.width))) * 25)
}
$('scale').onpointerdown = e => {
  if (!calculated || !e.isPrimary || e.button !== 0) return
  scrub = e.pointerId
  $('scale').setPointerCapture(e.pointerId)
  scrubAt(e)
}
$('scale').onpointermove = e => { if (scrub === e.pointerId) scrubAt(e) }
$('scale').onlostpointercapture = () => { scrub = null }

function reconsider(move: Move | null, dropped?: Drop) {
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
function choose(move: Move | null, dropped?: Drop) {
  reconsider(move, dropped)
  if (move) playMove(move.san)
  saveDraft()
}
$('change').onclick = () => choose(null)

function saveDraft() {
  sendDraft({ kind: 'draft', root, uci: calculated?.uci ?? null, confidence, note: $('reason', HTMLTextAreaElement).value })
}
function sendDraft(command: Extract<DrillRequest, { kind: 'draft' }> | { kind: 'save' }) {
  clearTimeout(saveRetry)
  const sending = savingDraft = window.drill.send(command).then(({ unsaved }) => {
    if (sending === savingDraft) showUnsaved(unsaved)
    else if (unsaved) $('unsaved').hidden = false
  })
}
function showUnsaved(unsaved = false) {
  $('unsaved').hidden = !unsaved
  clearTimeout(saveRetry)
  if (unsaved) saveRetry = setTimeout(sendDraft, 1000, { kind: 'save' })
}
$('reason').oninput = saveDraft
$('thoughts').ontoggle = () => {
  if ($('thoughts', HTMLDetailsElement).open) $('panel').scrollTop = $('panel').scrollHeight
}
const compareLabel = one('#compare > span', HTMLElement)
async function compare() {
  if (phase !== 'calculate' || !calculated || confidence === null) return
  const choice = { kind: 'compare' as const, root, uci: calculated.uci, confidence, note: $('reason', HTMLTextAreaElement).value }
  $('compare', HTMLButtonElement).disabled = true
  compareLabel.textContent = 'Comparing…'
  $('comparing').hidden = false
  hold()
  await savingDraft
  await send(choice)
  void refreshLibrary()
}
$('compare').onclick = compare
$('retry').onclick = $('restart').onclick = () => send({ kind: 'retry' })
$('next').onclick = async () => {
  pausePlayer()
  $('next', HTMLButtonElement).disabled = true
  try {
    await seek(true)
  } finally {
    $('next', HTMLButtonElement).disabled = false
  }
}
$('analyze').onclick = async () => {
  $('analyze', HTMLButtonElement).disabled = true
  $('analyze').textContent = 'Analyzing…'
  await send({ kind: 'analyze' })
  void refreshLibrary()
}

const header = one('header', HTMLElement)
const headerParts = [...header.querySelectorAll<HTMLElement>(':scope > *')]
// Mute works at any moment, so it stays out of every lock.
const surroundings = [$('rail'), ...headerParts.filter(el => el !== $('mute')), $('panel'), grip]

function openPanel(id: typeof stages[number] | null) {
  closePromotion()
  snapshot = null
  $('snapshot').hidden = true
  for (const stage of stages) $(stage).hidden = stage !== id
  $('conceal').hidden = id !== 'ready'
  $('restart').hidden = id !== 'calculate' || !attempt?.sample
  $('turn').classList.toggle('white', side === COLOR.white)
  $('ring', SVGSVGElement).classList.remove('live')
  grip.hidden = id !== 'ready'
  $('panel').scrollTop = 0
  body.classList.remove('foldRight')
  syncRails()
  men.style.touchAction = 'auto'
}

const steps = [...document.querySelectorAll<HTMLButtonElement>('.stages .step')]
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
function openStage(index: Stage) {
  if (page() !== 'drill') go('drill')
  closeAnalysis(index === live)
  if (index === 2 && live === 1) {
    if (snapshot !== null) showLive()
    return compare()
  }
  if (index === live) return showLive()
  return showSnapshot(index)
}
async function showSnapshot(index: Stage) {
  pausePlayer()
  const review = attempt && 'rows' in attempt ? attempt : null
  const move = review ? review.rows[index]?.steps[0] ?? null : (await window.drill.send({ kind: 'recall' })).first
  const stageName = steps[index]?.textContent ?? ''
  openPanel(null)
  snapshot = index
  $('snapshot').hidden = false
  place(move, { at: { ply: review?.record?.ply ?? 0, path: move ? [move.san] : [] } })
  $('snapshotStage').textContent = `${stageName} · Finished`
  $('snapshotMove').textContent = move?.san ?? 'Time expired'
  $('snapshotDetail').textContent = !move ? 'No intuitive move was recorded.'
    : index === 0 ? 'Your first move.' : `Your calculated move · ${review?.confidence}% confidence.`
  $('returnLive').textContent = live === 2 ? 'Back to review' : 'Continue calculating'
  $('tempo').textContent = move?.san ?? 'Starting position'
  $('turn').textContent = `${sideName(side)} · ${stageName}`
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
for (const i of [0, 1, 2] as const) {
  const step = steps[i]
  if (step) step.onclick = () => openStage(i)
}
$('returnLive').onclick = showLive

function drawPly(step: Step | undefined, number: string, { animated, ...position }: Look) {
  const record = attempt && 'record' in attempt ? attempt.record : undefined
  const { ended } = locate({ root, record }, position.at)
  const game = new Chess(step?.fen ?? root)
  const next = game.turn()
  if (animated) show(step ?? null, position)
  else place(step ?? null, position)
  $('turn').classList.toggle('white', next === COLOR.white)
  $('turn').textContent = game.isCheckmate() ? 'Checkmate' : game.isStalemate() ? 'Stalemate'
    : ended || game.isInsufficientMaterial() ? 'Draw' : `${sideName(next)} to move${game.inCheck() ? ' · Check' : ''}`
  $('tempo').textContent = step?.san ? `${number} ${step.san}` : 'Starting position'
}

const longDate = (date: string) => new Date(date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })

function showReview(state: Reviewed) {
  const { kind, sample, storageError, rows: [first, second], note, date, speed } = state
  const failed = kind === 'failed'
  openPanel('review')
  if (!reduce.matches) $('review').animate([{ opacity: .3 }, { opacity: 1 }], { duration: 175 })
  // The saved speed is not checked when it is read, so it can lack a group.
  $('played').textContent = [sample ? 'Sample' : speed && groups[speed]?.[0], date && longDate(date), sideName(side)].filter(Boolean).join(' · ')
  $('judgment').textContent = !first ? 'Time expired' : first.uci === second.uci ? 'Same move' : 'You changed your move'
  $('perspective').hidden = failed
  $('failure').hidden = !failed
  $('engineError').hidden = !!storageError
  $('saveError').hidden = !storageError
  $('analyze', HTMLButtonElement).disabled = false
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
    $('thoughts', HTMLDetailsElement).open = $('saved', HTMLDetailsElement).open = false
    $('turn').textContent = sideName(side) + ' to move'
    showTimeLimit()
  },
  timed(state: Extract<Attempt, { kind: 'timed' }>) {
    place(null)
    $('ring', SVGSVGElement).classList.add('live')
    shapeRing()
    deadline = Math.min(state.deadline - performance.timeOrigin, performance.now() + state.seconds * 1000)
    if (!state.sample && (leftDuringStart || document.hidden || !document.hasFocus())) return void chooseGames()
    tick = requestAnimationFrame(count)
    alarm = setTimeout(expire, deadline - performance.now() + 1)
  },
  calculate({ timedOut, second, confidence, note }: Extract<Attempt, { kind: 'calculate' }>) {
    openPanel('calculate')
    restCompare()
    $('tempo').textContent = 'Untimed'
    $('initial').textContent = (timedOut ? 'Time elapsed. No move recorded. ' : '') + 'Take your time and play a move.'
    $('reason', HTMLTextAreaElement).value = note
    $('thoughts', HTMLDetailsElement).open = !!note
    reconsider(moves.get(second ?? '') ?? null)
    if (confidence !== null) rate(confidence)
  },
  review: showReview
}
function showPhase(state: State) {
  switch (state.kind) {
    case 'ready': return views.ready()
    case 'timed': return views.timed(state)
    case 'calculate': return views.calculate(state)
    case 'review':
    case 'failed': return views.review(state)
    case 'none':
  }
}

function restCompare() {
  compareLabel.textContent = 'Compare'
  $('compare', HTMLButtonElement).disabled = !calculated || confidence === null
  $('comparing').hidden = true
  $('calculate').classList.remove('locked')
}
const writeErrors = {
  analyze: '',
  start: 'Could not save. Check disk space, then choose Start again.',
  retry: 'Could not clear the attempt. Check disk access and try again.',
  compare: 'Could not save your choices. Check disk space and try Compare again.'
}

function hold() {
  phase = 'waiting'
  setLock('waiting', true)
  // The inert attribute would hide the Compare progress bar from screen readers. CSS locks the controls around it.
  const comparing = $('comparing').checkVisibility()
  $('calculate').classList.toggle('locked', comparing)
  for (const el of surroundings) el.inert = !comparing || el !== $('panel')
}
async function send(command: { kind: 'retry' | 'analyze' } | Extract<DrillRequest, { kind: 'start' | 'compare' }>) {
  hold()
  $('writeError').hidden = true
  const state = await window.drill.send(command)
  if (state.kind !== 'writeFailed') return enter(state)
  phase = attempt?.kind ?? 'none'
  setLock('waiting', false)
  body.classList.remove('focusMode')
  for (const el of surroundings) el.inert = false
  restCompare()
  $('writeError').textContent = writeErrors[command.kind]
  $('writeError').hidden = false
  $('panel').scrollTop = 0
}
function setMoves(list: Move[]) {
  moves = new Map(list.map(move => [move.uci, move]))
}
function enter(state: State) {
  resetAnalysis()
  release()
  closePlayer()
  showClocks()
  attempt = state.kind === 'none' ? null : state
  $('resume').hidden = !attempt
  phase = state.kind
  setLock('waiting', false)
  resetEvaluation(attempt)
  live = phase === 'calculate' ? 1 : phase === 'review' || phase === 'failed' ? 2 : 0
  root = 'root' in state ? state.root : FEN.empty
  setMoves('moves' in state ? state.moves : [])
  if (attempt && attempt.side !== side) orient(attempt.side)
  body.classList.toggle('focusMode', phase === 'timed')
  for (const el of surroundings) el.inert = phase === 'timed' && !header.contains(el)
  $('writeError').hidden = true
  showUnsaved('unsaved' in state && state.unsaved)
  showPhase(state)
  showStages()
}

async function chooseGames() {
  if (page() === 'choose') return void ($('session').hidden || $('adjust').click())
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
    resumeEvaluation()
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
  setMoves,
  draw: drawPly
})
onImproved(changes => {
  if (attempt) Object.assign(attempt, changes)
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
  cleared() {
    if (attempt?.sample !== false) return
    enter({ kind: 'none' })
    if (page() === 'drill') go('choose')
  }
})

orient(side)
go('choose')
hold()
window.addEventListener('load', () => void window.drill.send({ kind: 'load' }).then(enter))
