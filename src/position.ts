import { Chess, type Move as BoardMove } from 'chess.js'
import type { Move, Position } from './drill'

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
