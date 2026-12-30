import { Chess, DEFAULT_POSITION } from 'chess.js'
import { keepAnnotations } from './annotations'
import type { Attempt, Reviewed } from './bridge'
import { cancelWork, connectChat, escapeChat, focusChat, openChat, resetChat, showMove, type Answer } from './chat'
import type { Move } from './drill'
import { addressOf, keyOf } from './evaluation'
import { openedLine, pausePlayer, plyTime, redrawPly, showLine, type Draw, type Drop } from './player'
import type { Clocks, MoveTime } from './practice'
import { playMove } from './sound'
import { $, find, icon, moveNumber, select, type Timer } from './ui'

type Tab = 'moves' | 'chat'
type Board = { attempt: () => Attempt | null; settle: () => void; setMoves: (moves: Move[]) => void; draw: Draw }
type Screen = { opener: HTMLElement; kept: () => void; playing: boolean; scroll: number }
type Game = { start: string; home: number; steps: Move[]; clocks: Clocks[]; drawn: boolean }

const answerDelay = 720
const longestLine = 48
const drawingHelp = $('drawingHelp').textContent

let board: Board
let screen: Screen | null = null
const noGame: Game = { start: DEFAULT_POSITION, home: 0, steps: [], clocks: [], drawn: false }
let game = noGame
// The board walks along one sequence: the game up to `base`, then the tried moves, or the whole game without any.
let base = 0
let tried: Move[] = []
let author = ''
let cursor = 0
let timer: Timer
let touches = 0
let played = ''
let scrolling = 0
let until = 0
let spots: HTMLButtonElement[] = []
let tab: Tab = 'moves'

const sansOf = (steps: Move[]) => steps.map(({ san }) => san)
const sequence = () => tried.length ? [...game.steps.slice(0, base), ...tried] : game.steps
const inLine = () => tried.length > 0 && cursor > base
const fenAt = (ply: number) => sequence()[ply - 1]?.fen ?? game.start
const standing = () => inLine() ? { ply: base, path: sansOf(tried.slice(0, cursor - base)) } : { ply: cursor, path: [] }
function nameHere() {
  const san = sequence()[cursor - 1]?.san
  return san && `${moveNumber(game.start, cursor - 1)} ${san}`
}

function setLine(ply: number, path: string[], name = '') {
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
function drawn(chess: Chess) {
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
  timer = undefined
  touches++
}
function moveTo(next: number, animated: boolean, dropped?: Drop) {
  const steps = sequence()
  const passed = steps[Math.max(next, cursor) - 1]?.san
  cursor = next
  const at = standing()
  const chess = new Chess(fenAt(cursor))
  const over = drawn(chess)
  board.settle()
  board.setMoves(over ? [] : chess.moves({ verbose: true }).map(({ lan, san, after }) => ({ uci: lan, san, fen: after })))
  board.draw(steps[cursor - 1] ?? { fen: game.start }, moveNumber(game.start, cursor - 1),
    { animated, dropped, at, drawn: over, clocks: inLine() ? undefined : game.clocks[cursor] })
  if (animated && passed) playMove(passed)
  if (cursor === until) stop()
  refresh()
}
function visit(next: number, animate = true) {
  stop()
  if (next >= 0 && next <= sequence().length) moveTo(next, animate && Math.abs(next - cursor) === 1)
}
// Moves of the game after the tried line are not on its sequence, so going to one drops the line.
function visitGame(ply: number) {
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
function playAnswer({ ply, line, asked }: Answer) {
  stop()
  setLine(ply, line, 'Claude’s line')
  until = ply + line.length
  const question = asked && [...sansOf(game.steps.slice(0, asked.ply)), ...asked.path]
  const steps = sansOf(sequence())
  timer = setTimeout(run, answerDelay)
  moveTo(question && question.length <= until && question.every((san, i) => san === steps[i]) ? question.length : ply, false)
}

export const analysisOpen = () => !!screen
export const analysisPlayable = () => !!screen && standing().path.length < longestLine
export const pauseAnalysis = stop
export function tryMove({ san }: Move, dropped?: Drop) {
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
  spots[base]?.closest('tr')?.after($('tried'))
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
  $('toStart', HTMLButtonElement).disabled = $('stepBack', HTMLButtonElement).disabled = !cursor
  $('toEnd', HTMLButtonElement).disabled = $('stepForward', HTMLButtonElement).disabled = cursor === sequence().length
  showCurrent()
  showMove()
}
function showCurrent() {
  const list = $('moves')
  const current = inLine() ? $('triedMoves').querySelectorAll('button')[cursor - base - 1] : spots[cursor]
  const focused = list.contains(document.activeElement)
  for (const el of list.querySelectorAll('button')) {
    el.tabIndex = el === current ? 0 : -1
    el.setAttribute('aria-current', String(el === current))
  }
  if (!current) return
  if (focused) current.focus({ preventScroll: true })
  // Measuring the list is slow, so a burst of steps does it once, before the next paint.
  cancelAnimationFrame(scrolling)
  scrolling = requestAnimationFrame(() => keepInView(current))
}
function keepInView(current: HTMLElement) {
  if (!screen || !current.isConnected) return
  const list = $('moves')
  const box = list.getBoundingClientRect(), at = current.getBoundingClientRect()
  const top = box.top + (list.querySelector('thead')?.offsetHeight ?? 0)
  if (at.top < top || at.bottom > box.bottom) list.scrollTop += (at.top + at.bottom - top - box.bottom) / 2
}

const cell = <Tag extends keyof HTMLElementTagNameMap>(tag: Tag, ...content: (Node | string)[]) => {
  const el = document.createElement(tag)
  el.append(...content)
  return el
}
function moveButton(ply: number, label: string) {
  const el = Object.assign(cell('button', label), { type: 'button' as const, onclick: () => visitGame(ply) })
  if (ply === game.home) {
    el.classList.add('practiced')
    el.title = 'Practice position'
    el.insertAdjacentHTML('beforeend', '<small>Practice<span class="unseen"> position</span></small>' + icon('flag'))
  }
  spots[ply] = el
  return el
}
function timeCell(times: (MoveTime | null)[], longest: number) {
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
function showGame({ record, side }: Reviewed) {
  const { steps } = game
  const times = record?.times ?? []
  const longest = Math.max(1, ...times.map(time => time?.ms ?? 0))
  spots = []
  $('game').classList.toggle('timed', times.some(Boolean))
  const player = record?.name ?? 'You'
  $('whiteName').textContent = $('whiteName').title = side === 'w' ? player : 'Opponent'
  $('blackName').textContent = $('blackName').title = side === 'w' ? 'Opponent' : player
  const origin = cell('td', moveButton(0, 'Starting position'))
  origin.colSpan = 4
  const rows = [cell('tr', origin)]
  for (let i = 0; i < steps.length; i += 2) {
    const number = Object.assign(cell('th', String(i / 2 + 1)), { scope: 'row' })
    rows.push(cell('tr', number, ...[i, i + 1].map(n => {
      const step = steps[n]
      return cell('td', ...step ? [moveButton(n + 1, step.san)] : [])
    }),
      timeCell(times.slice(i, i + 2), longest)))
  }
  $('gameMoves').replaceChildren(...rows, $('tried'))
  $('noGame').hidden = !!record
  $('returnTo').textContent = record ? 'Back to game' : 'Practice position'
}

function showTab(name: Tab) {
  tab = name
  select('tabs', $(name === 'moves' ? 'movesTab' : 'askTab'))
  $('analysis').dataset.tab = name
  if (name !== 'moves') focusChat()
}

function open(opener: HTMLElement, { sans, ply, name }: { sans: string[]; ply: number; name?: string }) {
  const attempt = board.attempt()
  if (screen || !attempt || !('rows' in attempt)) return
  const kept = keepAnnotations()
  screen = { opener, kept, playing: pausePlayer(), scroll: $('panel').scrollTop }
  if (game === noGame) {
    const { record, root } = attempt
    game = {
      start: record ? DEFAULT_POSITION : root, home: record?.ply ?? 0, steps: record?.steps ?? [],
      clocks: record?.clocks ?? [], drawn: record?.drawn ?? false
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
  if (tab === 'moves') $('moves').querySelector<HTMLElement>('[aria-current=true]')?.focus({ preventScroll: true })
}
export function openGame(opener: HTMLElement) {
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
  game = noGame
  tab = 'moves'
  played = ''
  resetChat()
}
export function analysisKey({ key, target }: KeyboardEvent) {
  // A draft or a setting keeps the arrow keys.
  const typing = target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement
  if (find('promotion') || typing && target.value) return false
  const plies: Record<string, number> = { ArrowLeft: cursor - 1, ArrowRight: cursor + 1, Home: 0, End: sequence().length }
  const ply = plies[key]
  if (ply === undefined) return false
  visit(ply, key !== 'Home')
  return true
}
export function escapeAnalysis() {
  if (tab === 'moves' || !escapeChat()) closeAnalysis()
}

export function connectAnalysis(hooks: Board) {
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
