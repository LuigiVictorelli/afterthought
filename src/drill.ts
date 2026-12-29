import type { Evaluation, Played, SavedAttempt } from './practice'
import { failedRows, reviewLines, reviewRows } from './review'

export type Move = { uci: string; san: string; fen: string }
export type Position = { fen: string; side: 'w' | 'b'; last: string | null; moves: Move[] }
export type Draft = { second: Move | null; confidence: number | null; note: string }
export type Choices = { first: Move | null; second: Move; confidence: number; note: string }

export type Attempt =
  | { kind: 'ready' }
  | { kind: 'timed'; seconds: number; deadline: number }
  | { kind: 'calculate'; first: Move | null; draft: Draft }
  | { kind: 'pending'; choices: Choices; played: Played }
  | { kind: 'review'; choices: Choices; played: Played; analysis: Evaluation[] }

const emptyDraft: Draft = { second: null, confidence: null, note: '' }

export function legal(moves: Move[], uci: unknown) {
  const move = moves.find(candidate => candidate.uci === uci)
  if (!move) throw Error('Illegal move')
  return move
}

function toDraft(command: object, moves: Move[]): Draft {
  if (!('uci' in command && 'confidence' in command && 'note' in command)) throw Error('Invalid request')
  const { uci, confidence, note } = command
  if ((confidence !== null && (typeof confidence !== 'number' || ![0, 25, 50, 75, 100].includes(confidence)))
    || typeof note !== 'string' || note.length > 1500) throw Error('Invalid reflection')
  return { second: uci === null ? null : legal(moves, uci), confidence, note }
}

export function advance(state: Attempt, command: { kind: unknown }, now: number, moves: Move[]): Attempt {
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
        return { kind: 'calculate', first, draft: emptyDraft }
      }
      break
    case 'draft':
      if (state.kind === 'calculate') return { ...state, draft: toDraft(command, moves) }
  }
  throw Error('Unavailable action')
}

export function decide(state: Attempt, command: object, moves: Move[]): Choices {
  if (state.kind !== 'calculate') throw Error('Unavailable action')
  const { second, confidence, note } = toDraft(command, moves)
  if (!second || confidence === null) throw Error('Invalid reflection')
  return { first: state.first, second, confidence, note: note.trim() }
}

export function restore(saved: SavedAttempt, moves: Move[]): Attempt {
  if (!saved.started) return { kind: 'ready' }
  const first = saved.first === null ? null : legal(moves, saved.first)
  const draft = toDraft({ uci: saved.second, confidence: saved.confidence, note: saved.note }, moves)
  if (!saved.finished) return { kind: 'calculate', first, draft }
  const { second, confidence, note } = draft
  if (!second || confidence === null) throw Error('Incomplete attempt')
  const { played, analysis } = saved.finished
  const choices = { first, second, confidence, note }
  return analysis ? { kind: 'review', choices, played, analysis } : { kind: 'pending', choices, played }
}

export function present(state: Attempt, { fen: root, side, last, moves }: Position) {
  switch (state.kind) {
    case 'ready': return { kind: state.kind, side }
    case 'timed': return { kind: state.kind, seconds: state.seconds, deadline: state.deadline, side, root, last, moves }
    case 'calculate': {
      const { second, confidence, note } = state.draft
      return { kind: state.kind, side, root, last, moves, timedOut: !state.first, second: second?.uci ?? null, confidence, note }
    }
    case 'pending':
    case 'review': {
      const { choices, played: { uci, date, speed, record } } = state
      const { confidence, note } = choices
      const shown = { side, root, last, confidence, note, date, speed, ...record && { record } }
      return state.kind === 'pending'
        ? { kind: 'failed' as const, ...shown, ...failedRows(root, choices, uci) }
        : { kind: state.kind, ...shown, ...reviewRows(root, side, choices, uci, state.analysis), ...reviewLines(root, side, state.analysis) }
    }
  }
}
