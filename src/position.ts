import { Chess, DEFAULT_POSITION, type Move as BoardMove } from 'chess.js'
import type { Move, Position } from './drill'
import type { GameRecord } from './practice'

const toMove = ({ lan, san, after }: BoardMove): Move => ({ uci: lan, san, fen: after })

export function positionAt(fen: string, last: string | null = null): Position {
  const board = new Chess(fen)
  return { fen, last, side: board.turn(), moves: board.moves({ verbose: true }).map(toMove) }
}

export function replay(fen: string, line: string[]) {
  const board = new Chess(fen)
  return line.map(move => toMove(board.move(move)))
}

export const sample = {
  fen: 'r2r2k1/p1q2ppp/1pb1pn2/2p1N3/3PPB2/P1P2P2/6PP/R2QR1K1 b - - 2 16',
  played: { uci: 'c5d4', date: null, speed: null }
}

const names = (move: string, san: unknown) => move === san || move.replace(/[+#]$/, '') === san || move.replace(/#$/, '+') === san
// Claude can name a piece's square when the move is already clear without it, as in Nge7.
function findFullyNamed(board: Chess, san: unknown) {
  const found = board.moves({ verbose: true }).filter(({ san: move, from }) => {
    const [, piece, rest] = /^([KQRBN]).*?(x?[a-h][1-8][+#]?)$/.exec(move) ?? []
    return piece && rest && [...from, from].some(square => names(piece + square + rest, san))
  })
  return found.length === 1 ? found[0]?.san : undefined
}

export function play(root: string, path: unknown) {
  if (!Array.isArray(path)) throw Error('invalid')
  const board = new Chess(root)
  for (const san of path) {
    const legal = board.moves().find(move => names(move, san)) ?? findFullyNamed(board, san)
    if (!legal) throw Error('invalid')
    board.move(legal)
  }
  return board
}

const squares = (fen: string) => fen.split(' ', 4).join(' ')
// `fens` holds every position so far, because the board only knows the moves played on it.
export function isDrawn(board: Chess, fens: string[]) {
  const seen = fens.map(squares)
  return board.isDraw() || seen.filter(fen => fen === seen.at(-1)).length >= 3
}

// Finds a position of a review: `ply` half-moves into the real game, then the tried moves in `path`.
// Tried moves that follow the game count as the game, so each position has one address.
export function locate({ root, record }: { root: string; record?: GameRecord }, request: object) {
  const game = record?.steps ?? []
  if (!('ply' in request && 'path' in request)) throw Error('invalid')
  let { ply } = request
  if (typeof ply !== 'number' || !Number.isInteger(ply) || ply < 0 || ply > game.length) throw Error('invalid')
  const start = record ? DEFAULT_POSITION : root
  const board = play(game[ply - 1]?.fen ?? start, request.path)
  const tried = board.history({ verbose: true }).map(toMove)
  while (tried[0] && tried[0].uci === game[ply]?.uci) {
    tried.shift()
    ply++
  }
  const path = tried.map(({ san }) => san)
  const line = [...game.slice(0, ply), ...tried]
  const home = !path.length && ply === (record?.ply ?? 0)
  // The real game can go on after a draw that nobody claimed, or end in a win on time. That excuses only its other positions,
  // and never a stalemate or too few pieces to mate, which nobody has to claim.
  const unclaimed = !path.length && !home && (ply < game.length || !record?.drawn)
  const drawn = board.isStalemate() || board.isInsufficientMaterial()
    || !unclaimed && isDrawn(board, [start, ...line.map(({ fen }) => fen)])
  const over = board.isCheckmate() ? 'Checkmate' as const : drawn ? 'Draw' as const : null
  return {
    ply, path, over, key: [ply, ...path].join(' '), base: game[ply - 1]?.fen ?? start,
    fen: board.fen(), side: board.turn(), legal: board.moves().length,
    home, history: record ? line.map(({ uci }) => uci).join(' ') : ''
  }
}
export type Place = ReturnType<typeof locate>
