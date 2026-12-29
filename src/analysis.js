import { Chess, DEFAULT_POSITION } from 'chess.js'
import { keepAnnotations } from './annotations.js'
import { cancelWork, connectChat, escapeChat, focusChat, openChat, resetChat, showMove } from './chat.js'
import { addressOf, keyOf } from './evaluation.js'
import { openedLine, pausePlayer, plyTime, redrawPly, showLine } from './player.js'
import { playMove } from './sound.js'
import { $, icon, moveNumber, select } from './ui.js'

const answerDelay = 720
const longestLine = 48
const drawingHelp = $('drawingHelp').textContent

let board = null
let screen = null
let game = null
// The board walks along one sequence: the game up to `base`, then the tried moves, or the whole game without any.
let base = 0
let tried = []
let author = ''
let cursor = 0
let timer = 0
let touches = 0
let played = ''
let scrolling = 0
let until = 0
let spots = []
let tab = 'moves'

const sansOf = steps => steps.map(({ san }) => san)
const sequence = () => tried.length ? [...game.steps.slice(0, base), ...tried] : game.steps
const inLine = () => tried.length > 0 && cursor > base
const fenAt = ply => sequence()[ply - 1]?.fen ?? game.start
const standing = () => inLine() ? { ply: base, path: sansOf(tried.slice(0, cursor - base)) } : { ply: cursor, path: [] }
function nameHere() {
  const san = sequence()[cursor - 1]?.san
  return san && `${moveNumber(game.start, cursor - 1)} ${san}`
}

function setLine(ply, path, name) {
  const address = addressOf(ply, path)
  const chess = new Chess(game.steps[address.ply - 1]?.fen ?? game.start)
  base = address.ply
  tried = address.path.map(san => {
    const move = chess.move(san)
    return { uci: move.lan, san: move.san, fen: move.after }
  })
  author = name
  showTried()
}
// The game can go on after a repetition that nobody claimed. A tried line cannot.
function drawn(chess) {
  const counts = inLine() || game.drawn && cursor === game.steps.length
  return counts && (chess.isDraw() || repeated())
}
function repeated() {
  const squares = [game.start, ...sequence().slice(0, cursor).map(({ fen }) => fen)].map(fen => fen.split(' ', 4).join(' '))
  return squares.filter(fen => fen === squares.at(-1)).length >= 3
}

// Everything the player does on the board or in the chat comes through here.
function stop() {
  clearTimeout(timer)
  timer = 0
  touches++
}
function moveTo(next, animated, dropped) {
  const steps = sequence()
  const passed = steps[Math.max(next, cursor) - 1]?.san
  cursor = next
  const at = standing()
  const chess = new Chess(fenAt(cursor))
  const over = drawn(chess)
  board.settle()
  board.setMoves(over ? [] : chess.moves({ verbose: true }).map(({ lan, san, after }) => ({ uci: lan, san, fen: after })))
  board.draw(steps[cursor - 1] ?? { fen: game.start }, cursor && moveNumber(game.start, cursor - 1),
    { animated, dropped, at, drawn: over, clocks: inLine() ? undefined : game.clocks[cursor] })
  if (animated) playMove(passed)
  if (cursor === until) stop()
  refresh()
}
function visit(next, animate = true) {
  stop()
  if (next >= 0 && next <= sequence().length) moveTo(next, animate && Math.abs(next - cursor) === 1)
}
// Moves of the game after the tried line are not on its sequence, so going to one drops the line.
function visitGame(ply) {
  const beside = inLine() && ply > base
  if (ply > base) setLine(ply, [])
  visit(ply, !beside)
}
function backToGame() {
  stop()
  setLine(base, [])
  moveTo(base, false)
}
function run() {
  timer = setTimeout(run, plyTime)
  moveTo(cursor + 1, true)
}
function playAnswer({ ply, line, asked }) {
  stop()
  setLine(ply, line, 'Claude’s line')
  until = ply + line.length
  const question = asked && [...sansOf(game.steps.slice(0, asked.ply)), ...asked.path]
  const steps = sansOf(sequence())
  timer = setTimeout(run, answerDelay)
  moveTo(question?.length <= until && question.every((san, i) => san === steps[i]) ? question.length : ply, false)
}

export const analysisOpen = () => !!screen
export const analysisPlayable = () => !!screen && standing().path.length < longestLine
export const pauseAnalysis = stop
export function tryMove({ san }, dropped) {
  stop()
  if (sequence()[cursor]?.san !== san) {
    const { ply, path } = standing()
    setLine(ply, [...path, san], 'Your line')
  }
  moveTo(cursor + 1, true, dropped)
  played = keyOf(standing())
  showMove()
}

function showTried() {
  $('tried').hidden = !tried.length
  spots[base].closest('tr').after($('tried'))
  $('author').textContent = author
  showLine('triedMoves', fenAt(base), sansOf(tried), i => visit(base + i))
}
function refresh() {
  const playable = analysisPlayable()
  document.body.classList.toggle('canplay', playable)
  $('men').style.touchAction = playable ? 'none' : 'auto'
  $('drawingHelp').textContent = playable ? 'Play a move to try your own line · ← → Step through moves' : drawingHelp
  if (!screen) return
  $('backToGame').hidden = !tried.length
  $('toStart').disabled = $('stepBack').disabled = !cursor
  $('toEnd').disabled = $('stepForward').disabled = cursor === sequence().length
  showCurrent()
  showMove()
}
function showCurrent() {
  const list = $('moves')
  const current = inLine() ? $('triedMoves').children[cursor - base - 1] : spots[cursor]
  const focused = list.contains(document.activeElement)
  for (const el of list.querySelectorAll('button')) {
    el.tabIndex = el === current ? 0 : -1
    el.setAttribute('aria-current', el === current)
  }
  if (focused) current.focus({ preventScroll: true })
  // Measuring the list is slow, so a burst of steps does it once, before the next paint.
  cancelAnimationFrame(scrolling)
  scrolling = requestAnimationFrame(() => keepInView(current))
}
function keepInView(current) {
  if (!screen || !current.isConnected) return
  const list = $('moves')
  const box = list.getBoundingClientRect(), at = current.getBoundingClientRect()
  const top = box.top + list.querySelector('thead').offsetHeight
  if (at.top < top || at.bottom > box.bottom) list.scrollTop += (at.top + at.bottom - top - box.bottom) / 2
}

const cell = (tag, ...content) => {
  const el = document.createElement(tag)
  el.append(...content)
  return el
}
function moveButton(ply, label) {
  const el = Object.assign(cell('button', label), { type: 'button', onclick: () => visitGame(ply) })
  if (ply === game.home) {
    el.classList.add('practiced')
    el.title = 'Practice position'
    el.insertAdjacentHTML('beforeend', '<small>Practice<span class="unseen"> position</span></small>' + icon('flag'))
  }
  spots[ply] = el
  return el
}
function timeCell(times, longest) {
  return cell('td', ...times.map((time, i) => {
    if (!time) return Object.assign(cell('div'), { className: 'noTime' })
    const bar = cell('i')
    bar.style.setProperty('--share', 100 * time.ms / longest + '%')
    const who = Object.assign(cell('span', i ? 'Black ' : 'White '), { className: 'unseen' })
    const el = cell('div', who, time.text, bar)
    el.className = i ? 'time black' : 'time'
    return el
  }))
}
function showGame({ record, side }) {
  const { steps } = game
  const times = record?.times ?? []
  const longest = Math.max(1, ...times.map(time => time?.ms ?? 0))
  spots = []
  $('game').classList.toggle('timed', times.some(Boolean))
  const names = side === 'w' ? [record?.name ?? 'You', 'Opponent'] : ['Opponent', record?.name ?? 'You']
  for (const [i, id] of ['whiteName', 'blackName'].entries()) $(id).textContent = $(id).title = names[i]
  const origin = cell('td', moveButton(0, 'Starting position'))
  origin.colSpan = 4
  const rows = [cell('tr', origin)]
  for (let i = 0; i < steps.length; i += 2) {
    const number = Object.assign(cell('th', String(i / 2 + 1)), { scope: 'row' })
    rows.push(cell('tr', number, ...[i, i + 1].map(n => cell('td', ...steps[n] ? [moveButton(n + 1, steps[n].san)] : [])),
      timeCell(times.slice(i, i + 2), longest)))
  }
  $('gameMoves').replaceChildren(...rows, $('tried'))
  $('noGame').hidden = !!record
  $('returnTo').textContent = record ? 'Back to game' : 'Practice position'
}

function showTab(name) {
  tab = name
  select('tabs', $(name === 'moves' ? 'movesTab' : 'askTab'))
  $('analysis').dataset.tab = name
  if (name !== 'moves') focusChat()
}

function open(opener, { sans, ply, name }) {
  if (screen) return
  const kept = keepAnnotations()
  screen = { opener, kept, playing: pausePlayer(), scroll: $('panel').scrollTop }
  const attempt = board.attempt()
  if (!game) {
    const { record, root } = attempt
    game = {
      start: record ? DEFAULT_POSITION : root, home: record?.ply ?? 0, steps: record?.steps ?? [],
      clocks: record?.clocks ?? [], drawn: record?.drawn
    }
    showGame(attempt)
  }
  $('review').inert = true
  $('analysis').inert = false
  $('panel').scrollTop = 0
  $('panel').classList.add('analyzing')
  setLine(game.home, ply ? sans : [], name)
  openChat()
  moveTo(game.home + ply, false)
  if (ply === openedLine().ply) kept()
  showTab(tab)
  if (tab === 'moves') $('moves').querySelector('[aria-current=true]').focus({ preventScroll: true })
}
export function openGame(opener) {
  tab = 'moves'
  open(opener, { sans: [], ply: 0 })
}
export function closeAnalysis(resume = true) {
  if (!screen) return
  stop()
  board.settle()
  cancelWork()
  const { opener, kept, playing, scroll } = screen
  screen = null
  board.setMoves([])
  refresh()
  $('analysis').inert = true
  $('review').inert = false
  $('panel').classList.remove('analyzing')
  redrawPly(resume && playing)
  kept()
  $('panel').scrollTop = scroll
  if (resume) opener.focus({ preventScroll: true })
}
export function resetAnalysis() {
  closeAnalysis(false)
  game = null
  tab = 'moves'
  played = ''
  resetChat()
}
export function analysisKey({ key, target }) {
  // A draft or a setting keeps the arrow keys.
  if ($('promotion') || target.value) return false
  const ply = { ArrowLeft: cursor - 1, ArrowRight: cursor + 1, Home: 0, End: sequence().length }[key]
  if (ply === undefined) return false
  visit(ply, key !== 'Home')
  return true
}
export function escapeAnalysis() {
  if (tab === 'moves' || !escapeChat()) closeAnalysis()
}

export function connectAnalysis(hooks) {
  board = hooks
  addEventListener('resize', () => { if (screen) showCurrent() })
  for (const [id, onclick] of Object.entries({
    openAnalysis: () => open($('openAnalysis'), openedLine()),
    back: () => closeAnalysis(), backToGame,
    movesTab: () => showTab('moves'), askTab: () => showTab('chat'),
    toStart: () => visit(0, false), stepBack: () => visit(cursor - 1), stepForward: () => visit(cursor + 1),
    toEnd: () => visit(sequence().length)
  })) $(id).onclick = onclick
  connectChat({
    attempt: hooks.attempt, settle: hooks.settle, standing, nameHere, playAnswer, stop, touches: () => touches,
    // A move played on the board can also be the next one of the game or of Claude's line.
    own: () => inLine() && author === 'Your line' || keyOf(standing()) === played,
    home: () => ({ ply: game.home, path: [] })
  })
}
