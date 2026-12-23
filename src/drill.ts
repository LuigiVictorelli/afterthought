export type Move = { uci: string; san: string; fen: string }
export type Scored = Move & { line: string; score: string }
export type Choices = { first: Move | null; second: Move; confidence: number; note: string }
export type Comparison = {
  first: Scored | null
  second: Scored
  game: Scored
  best: Scored
  confidence: number
  note: string
}

export type Attempt =
  | { kind: 'ready' }
  | { kind: 'timed'; seconds: number; deadline: number }
  | { kind: 'calculate'; first: Move | null }
  | { kind: 'pending'; choices: Choices }
  | { kind: 'review'; result: Comparison }

export function legal(moves: Move[], uci: unknown) {
  const move = moves.find(candidate => candidate.uci === uci)
  if (!move) throw Error('Illegal move')
  return move
}

export function choices(first: Move | null, second: Move, confidence: unknown, note: unknown): Choices {
  if (typeof confidence !== 'number' || ![0, 25, 50, 75, 100].includes(confidence)
    || typeof note !== 'string' || note.length > 1500) throw Error('Invalid reflection')
  return { first, second, confidence, note: note.trim() }
}

export function advance(state: Attempt, command: unknown, now: number, moves: Move[]): Attempt {
  if (!command || typeof command !== 'object' || !('kind' in command)) throw Error('Invalid request')
  switch (command.kind) {
    case 'start':
      if (state.kind === 'ready' && 'seconds' in command && typeof command.seconds === 'number'
        && [5, 8, 12, 20].includes(command.seconds)) {
        return { kind: 'timed', seconds: command.seconds, deadline: now + command.seconds * 1000 }
      }
      break
    case 'lock':
      if (state.kind === 'timed' && 'uci' in command) {
        const first = now >= state.deadline || command.uci === null ? null : legal(moves, command.uci)
        return { kind: 'calculate', first }
      }
      break
    case 'compare':
      if (state.kind === 'calculate' && 'uci' in command && 'confidence' in command && 'note' in command) {
        return { kind: 'pending', choices: choices(state.first, legal(moves, command.uci), command.confidence, command.note) }
      }
      break
    case 'analyze':
      if (state.kind === 'pending') return state
      break
    case 'retry':
      if (state.kind !== 'timed') return { kind: 'ready' }
  }
  throw Error('Unavailable action')
}

export function present(state: Attempt, root: string, moves: Move[], game: Move) {
  switch (state.kind) {
    case 'ready': return state
    case 'timed': return { ...state, root, moves }
    case 'calculate': return { kind: state.kind, root, moves, timedOut: state.first === null }
    case 'pending': return { kind: 'failed', root, game, ...state.choices }
    case 'review': return { kind: state.kind, root, ...state.result }
  }
}
