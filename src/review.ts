import type { Choices, Move } from './drill'
import { verifiedDepth, type Line } from './engine'
import { replay } from './position'
import { goodEnough, mateInOne, winningChance, type Evaluation, type Score } from './practice'

type Grade = 'best' | 'good' | 'miss'
type Row = { uci: string; san: string; steps: Move[]; score: string | null; grade: Grade | null; loss: number }

export function whiteScore({ unit, value }: Score, side: 'w' | 'b') {
  const white = side === 'w' ? value : -value
  return unit === 'mate' ? '#' + white : (white > 0 ? '+' : '') + (white / 100).toFixed(2)
}

export const shownLines = 3
const shownPlies = 8

export const evaluation = ({ uci, unit, value, pv }: Line, depth: number): Evaluation =>
  ({ uci, score: { unit, value }, line: pv.slice(0, shownPlies), depth })

export function reviewLines(root: string, side: 'w' | 'b', analysis: Evaluation[]) {
  const depth = analysis[0]?.depth
  return {
    depth: depth ?? verifiedDepth,
    lines: analysis.slice(0, depth ? shownLines : 1).map(({ score, line }) =>
      ({ score: whiteScore(score, side), moves: replay(root, line).map(({ san }) => san) }))
  }
}

export function reviewRows(root: string, side: 'w' | 'b', { first, second }: Choices, played: string, analysis: Evaluation[]) {
  const [best] = analysis
  if (!best) throw Error('Missing analysis')
  const top = winningChance(best.score)
  const row = (uci: string): Row => {
    const found = analysis.find(evaluation => evaluation.uci === uci)
    if (!found) throw Error('Missing evaluation')
    const chance = winningChance(found.score)
    const steps = replay(root, found.line)
    const san = steps[0]!.san
    const good = mateInOne(best.score) ? san.endsWith('#') : goodEnough(top, chance)
    return {
      uci, san, steps, score: whiteScore(found.score, side), loss: top - chance,
      grade: uci === best.uci ? 'best' : good ? 'good' : 'miss'
    }
  }
  const rows: [Row | null, Row, Row, Row] = [first && row(first.uci), row(second.uci), row(played), row(best.uci)]
  return { rows }
}

export function failedRows(root: string, { first, second }: Choices, played: string) {
  const row = (uci: string): Row => {
    const steps = replay(root, [uci])
    return { uci, san: steps[0]!.san, steps, score: null, grade: null, loss: 0 }
  }
  const rows: [Row | null, Row, Row] = [first && row(first.uci), row(second.uci), row(played)]
  return { rows }
}
