import { Chess } from 'chess.js'
import { legal } from './drill'

export const root = 'r2r2k1/p1q2ppp/1pb1pn2/2p1N3/3PPB2/P1P2P2/6PP/R2QR1K1 b - - 2 16'
export const moves = new Chess(root).moves({ verbose: true })
  .map(({ lan, san, after }) => ({ uci: lan, san, fen: after }))
export const game = legal(moves, 'c5d4')
