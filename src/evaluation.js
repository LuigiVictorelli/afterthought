import { winningChance } from './practice'
import { page } from './pages.js'
import { $, shownNumber, sideName } from './ui.js'

const searchDelay = 120
const deepest = 30
const mate = /^#(-?)(\d+)$/

let game = []
let results = new Map()
let shown = null
let watching = null
let failed = false
let timer = 0
let improve = () => {}

// Every position has one address, so a line that repeats the game's own moves moves along the game instead.
export function addressOf(ply, path) {
  let same = 0
  while (same < path.length && path[same] === game[ply + same]?.san) same++
  return { ply: ply + same, path: path.slice(same) }
}
export const keyOf = ({ ply, path }) => [ply, ...path].join(' ')

export function resetEvaluation(review) {
  game = review?.record?.steps ?? []
  results = new Map()
  showEvaluation(null)
  if (review?.kind === 'review') {
    const { record, depth, lines } = review
    results.set(keyOf({ ply: record?.ply ?? 0, path: [] }), { depth, lines })
  }
}
// Stops the engine, including one that is still starting. Returning to the board asks again.
export function leaveEvaluation() {
  clearTimeout(timer)
  watching = null
  failed = false
  if (shown) window.analysis.send({ kind: 'leave' }).catch(() => {})
}

export function showEvaluation(fen, at) {
  const address = fen && addressOf(at.ply, at.path)
  const key = address && keyOf(address)
  if (key === shown?.key) return
  shown = fen && { ...address, fen, key }
  watching = null
  failed = false
  render()
  scheduleEvaluation()
}
export function onImproved(listener) { improve = listener }

// None behind another page. The wait keeps quick stepping from restarting Stockfish at every move.
export function scheduleEvaluation() {
  clearTimeout(timer)
  if (shown && page() === 'drill' && !watching && !failed) timer = setTimeout(watch, searchDelay)
}
async function watch() {
  const { ply, path, key } = shown
  const known = results
  const job = watching = {}
  for (let depth = known.get(key)?.depth ?? 0; depth < deepest && watching === job;) {
    const reply = await window.analysis.send({ kind: 'watch', ply, path, depth }).catch(() => ({ kind: 'error' }))
    if (known !== results) return
    if (reply.kind === 'lines' || reply.kind === 'over') {
      const { lines = [], rows, score: over } = reply
      depth = reply.depth ?? deepest
      known.set(key, { depth, lines, over })
      if (rows) improve({ rows, depth })
    } else if (watching === job) {
      watching = null
      failed = reply.kind === 'error'
    }
    if (shown?.key === key) render()
  }
}

// White's share of the bar, the short score and its spoken form.
function describe(score, turn) {
  if (score === 'Draw') return [50, '½', 'Draw']
  if (score === 'Checkmate') return turn === 'w' ? [0, '0-1', 'Checkmate. Black wins'] : [100, '1-0', 'Checkmate. White wins']
  const [, sign, moves] = mate.exec(score) ?? []
  if (moves) return [sign ? 0 : 100, 'M' + moves, `${sideName(sign ? 'b' : 'w')} mates in ${moves}`]
  const pawns = Math.abs(score)
  const share = winningChance({ unit: 'cp', value: score * 100 })
  return [Math.min(96, Math.max(4, share)), pawns < 9.95 ? pawns.toFixed(1) : pawns.toFixed(0), `Evaluation ${score}`]
}
// The bar, the depth and the three lines always come from the same reply.
function render() {
  const bar = $('evaluation')
  bar.hidden = !shown
  const { depth, lines = [], over } = results.get(shown?.key) ?? {}
  const score = over ?? lines[0]?.score
  const [white, text, label] = !shown ? [50, '', '']
    : score ? describe(score, shown.fen.split(' ')[1])
      : failed ? [50, '–', 'No evaluation. Stockfish could not score this position']
        : [50, '…', 'Evaluating this position']
  bar.dataset.state = score ? 'scored' : 'empty'
  bar.dataset.leader = white < 50 ? 'b' : white > 50 ? 'w' : ''
  bar.title = label
  bar.setAttribute('aria-label', label)
  bar.style.setProperty('--white', white + '%')
  $('evaluationScore').textContent = text

  $('engine').textContent = !shown ? '' : (lines.length ? `depth ${depth} · ` : '') + (failed ? 'Stockfish unavailable' : 'Stockfish 19')
  $('engineNote').textContent = over ? label
    : failed && !score ? 'Check that stockfish-windows-x86-64-universal.exe is beside Afterthought.exe, then go to another move.' : ''
  $('engineLines').innerHTML = lines.map(({ score, moves }) => `<li><b class="score${/^#?-/.test(score) ? ' black' : ''}">${score}</b><span>${
    moves.flatMap((san, i) => [shownNumber(shown.fen, i) || [], san].flat()).join(' ')}</span></li>`).join('')
}
