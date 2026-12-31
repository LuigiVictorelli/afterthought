import type { Attempt, Position, Reviewed } from './bridge'
import type { Move } from './drill'
import { winningChance } from './practice'
import { page } from './pages'
import { locate } from './position'
import { $, shownNumber, sideName } from './ui'

const mate = /^#(-?)(\d+)$/

type Result = { depth?: number; lines: { score: string; moves: string[] }[]; over?: 'Draw' | 'Checkmate' }
type Improve = (changes: Pick<Extract<Reviewed, { kind: 'review' }>, 'rows' | 'depth'>) => void
let game: Move[] = []
let results = new Map<string, Result>()
let shown: Position & { fen: string; key: string } | null = null
let watching: object | null = null
let failed = false
let improve: Improve = () => {}

// Every position has one address, so a line that repeats the game's own moves moves along the game instead.
export function addressOf(ply: number, path: string[]): Position {
  let same = 0
  while (same < path.length && path[same] === game[ply + same]?.san) same++
  return { ply: ply + same, path: path.slice(same) }
}
export const keyOf = ({ ply, path }: Position) => [ply, ...path].join(' ')

export function resetEvaluation(attempt: Attempt | null) {
  const review = attempt && 'rows' in attempt ? attempt : null
  game = review?.record?.steps ?? []
  results = new Map()
  showEvaluation(null)
  if (review?.kind === 'review') {
    const { record, depth, lines } = review
    const { key, over } = locate({ root: review.root, record }, { ply: record?.ply ?? 0, path: [] })
    results.set(key, over ? { lines: [], over } : { depth, lines })
  }
}
// Stops the engine, including one that is still starting. Returning to the board asks again.
export function leaveEvaluation() {
  watching = null
  failed = false
  if (shown) void window.analysis.send({ kind: 'leave' }).catch(() => {})
}

export function showEvaluation(position: Position & { fen: string } | null) {
  const address = position && addressOf(position.ply, position.path)
  const next = address && { ...address, fen: position.fen, key: keyOf(address) }
  if (next?.key === shown?.key) return
  shown = next
  watching = null
  failed = false
  render()
  resumeEvaluation()
}
export function onImproved(listener: Improve) { improve = listener }

// None behind another page.
export function resumeEvaluation() {
  if (shown && page() === 'drill' && !watching && !failed) void watch(shown)
}
// A finished position is watched too. Main has to know where the board is, or Compare would go on behind it.
async function watch({ ply, path, key }: NonNullable<typeof shown>) {
  const known = results
  const job = watching = {}
  for (let over: Result['over']; !over && watching === job;) {
    const reply = await window.analysis.send({ kind: 'watch', ply, path, depth: known.get(key)?.depth ?? 0 }).catch(() => null)
    if (known !== results) return
    if (reply?.kind === 'over') {
      over = reply.score
      known.set(key, { lines: [], over })
    } else if (reply?.kind === 'lines') {
      const { depth, lines, rows } = reply
      known.set(key, { depth, lines })
      if (rows) improve({ rows, depth })
    } else if (watching === job) {
      watching = null
      failed = reply?.kind !== 'passed'
    }
    if (shown?.key === key) render()
  }
}

// White's share of the bar, the short score and its spoken form.
function describe(score: string, turn: string | undefined): [number, string, string] {
  if (score === 'Draw') return [50, '½', 'Draw']
  if (score === 'Checkmate') return turn === 'w' ? [0, '0-1', 'Checkmate. Black wins'] : [100, '1-0', 'Checkmate. White wins']
  const [, sign, moves] = mate.exec(score) ?? []
  if (moves) return [sign ? 0 : 100, 'M' + moves, `${sideName(sign ? 'b' : 'w')} mates in ${moves}`]
  const pawns = Math.abs(Number(score))
  const share = winningChance({ unit: 'cp', value: Number(score) * 100 })
  return [Math.min(96, Math.max(4, share)), pawns < 9.95 ? pawns.toFixed(1) : pawns.toFixed(0), `Evaluation ${score}`]
}
// The bar, the depth and the three lines always come from the same reply.
function render() {
  const bar = $('evaluation')
  bar.hidden = !shown
  const { depth, lines, over }: Result = shown && results.get(shown.key) || { lines: [] }
  const score = over ?? lines[0]?.score
  const [white, text, label]: [number, string, string] = !shown ? [50, '', '']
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
  const fen = shown?.fen ?? ''
  $('engineLines').innerHTML = lines.map(({ score, moves }) => `<li><b class="score${/^#?-/.test(score) ? ' black' : ''}">${score}</b><span>${
    moves.flatMap((san, i) => [shownNumber(fen, i) || [], san].flat()).join(' ')}</span></li>`).join('')
}
