import { winningChance } from './practice'
import { page } from './pages.js'
import { $, sideName } from './ui.js'

const searchDelay = 120
const mate = /^#(-?)(\d+)$/

let scores = new Map()
let shown = null
let searching = null
let failed = false
let timer = 0
let changed = () => {}

// A saved score counts from the practice position. One move later, the player is one move closer to giving mate.
function afterMove(score, side) {
  const [, sign, moves] = mate.exec(score) ?? []
  if (!moves || (sign === '-') === (side === 'w')) return score
  return moves === '1' ? 'Checkmate' : `#${sign}${moves - 1}`
}
export function resetEvaluation(review) {
  scores = new Map()
  searching = null
  showEvaluation(null)
  if (!review) return
  const { side, rows, record } = review
  scores.set('', rows[3].score)
  for (const row of rows) if (row) scores.set(row.san, afterMove(row.score, side))
  if (!record) return
  scores.set(record.ply, scores.get(''))
  scores.set(record.ply + 1, scores.get(rows[2].san))
}

// `at` tells main how to reach the position: `{ ply }` in the real game or a `{ path }` from the practice position.
// Scores belong to that route, because the same board can be a draw by repetition after other moves.
export function showEvaluation(fen, at) {
  const key = fen && (at.ply ?? at.path.join(' '))
  if (shown?.key !== key) failed = false
  shown = fen && { fen, at, key }
  render()
  scheduleEvaluation()
}
export const currentScore = () => ({ score: scores.get(shown?.key), failed })
export function onEvaluation(listener) { changed = listener }

// One search at a time, and none behind another page. Positions passed while it runs are skipped, so quick stepping never restarts Stockfish.
export function scheduleEvaluation() {
  clearTimeout(timer)
  if (shown && page() === 'drill' && !searching && !failed && !scores.has(shown.key)) timer = setTimeout(search, searchDelay)
}
async function search() {
  const { at, key } = shown
  const job = searching = {}
  const reply = await window.coach.send({ kind: 'score', ...at }).catch(() => null)
  if (searching !== job) return
  searching = null
  if (reply?.kind === 'score') scores.set(key, reply.score)
  else if (shown?.key === key) failed = true
  if (shown?.key === key) {
    render()
    changed()
  }
  scheduleEvaluation()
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
function render() {
  const bar = $('evaluation')
  bar.hidden = !shown
  const score = scores.get(shown?.key)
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
}
