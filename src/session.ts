import { advance, decide, present, restore, type Attempt, type Choices, type Draft, type Position } from './drill'
import { positionAt } from './position'
import type { Evaluation, Played, SavedAttempt } from './practice'

export type Saver = {
  start(): Promise<unknown>
  save(first: string | null, draft: Draft): Promise<unknown>
  compare(choices: Choices): Promise<Played>
  complete(analysis: Evaluation[]): Promise<unknown>
  reset?(): Promise<unknown>
}
type Open = { position: Position; state: Attempt; saver: Saver }
type Analyze = (fen: string, played: Played, choices: string[]) => Promise<Evaluation[]>

const writeFailed = { kind: 'writeFailed' } as const
const succeeds = (work: Promise<unknown>) => work.then(() => true, () => false)

export function createSession(clock: () => number, analyze: Analyze, resetReview = () => {}) {
  const reviews = new WeakMap<Attempt, ReturnType<typeof present>>()
  let open: Open | null = null
  let busy = false

  function view() {
    if (!open) return { kind: 'none' as const }
    const { state, position, saver } = open
    let shown = reviews.get(state)
    if (!shown) {
      shown = present(state, position)
      if (state.kind === 'review') reviews.set(state, shown)
    }
    return { ...shown, sample: 'reset' in saver }
  }
  async function exclusive<T>(work: () => Promise<T>) {
    if (busy) throw Error('Unavailable')
    busy = true
    try {
      return await work()
    } finally {
      busy = false
    }
  }

  async function finish(current: Open) {
    const { state, position, saver } = current
    if (state.kind !== 'pending') throw Error('Unavailable action')
    const { choices, played } = state
    const moves = [choices.first, choices.second].flatMap(move => move ? [move.uci] : [])
    const analysis = await analyze(position.fen, played, moves).catch(() => null)
    if (!analysis) return view()
    if (!await succeeds(saver.complete(analysis))) return { ...view(), storageError: true }
    current.state = { ...state, kind: 'review', analysis }
    return view()
  }

  async function send(command: unknown) {
    const now = clock()
    if (!command || typeof command !== 'object' || !('kind' in command)) throw Error('Invalid request')
    if (busy) throw Error('Unavailable')
    if (command.kind === 'load') return view()
    if (!open) throw Error('Unavailable')
    const current = open
    const { position: { moves }, saver } = current
    switch (command.kind) {
      case 'start':
        advance(current.state, command, now, moves)
        return exclusive(async () => {
          if (!await succeeds(saver.start())) return writeFailed
          current.state = advance(current.state, command, clock(), moves)
          return view()
        })
      case 'leave':
        if (current.state.kind !== 'timed') throw Error('Unavailable action')
        open = null
        return view()
      case 'compare': {
        const choices = decide(current.state, command, moves)
        return exclusive(async () => {
          const played = await saver.compare(choices).catch(() => null)
          if (!played) return writeFailed
          current.state = { kind: 'pending', choices, played }
          return finish(current)
        })
      }
      case 'analyze': return exclusive(() => finish(current))
      case 'recall':
        if (current.state.kind !== 'calculate') throw Error('Unavailable action')
        return { kind: 'recalled' as const, first: current.state.first }
      case 'retry': {
        const { reset } = saver
        if (!reset || current.state.kind === 'timed') throw Error('Unavailable action')
        return exclusive(async () => {
          if (!await succeeds(reset())) return writeFailed
          resetReview()
          current.state = { kind: 'ready' }
          return view()
        })
      }
      default: {
        current.state = advance(current.state, command, now, moves)
        if (current.state.kind !== 'calculate') throw Error('Unavailable action')
        const { first, draft } = current.state
        const unsaved = !await succeeds(saver.save(first?.uci ?? null, draft))
        return { ...view(), unsaved }
      }
    }
  }

  return {
    send,
    canSelect: () => !busy && open?.state.kind !== 'timed',
    replacePosition<T>(work: () => Promise<T>) {
      if (open?.state.kind === 'timed') throw Error('Unavailable')
      return exclusive(work)
    },
    show(saved: SavedAttempt, saver: Saver) {
      const resuming = open?.state.kind === 'calculate' && open.position.fen === saved.fen
        && open.saver.reset === saver.reset && !saved.finished
      if (!resuming) {
        const position = positionAt(saved.fen, saved.last)
        resetReview()
        open = { position, saver, state: restore(saved, position.moves) }
      }
      return view()
    },
    clear() {
      if (open && !open.saver.reset) {
        resetReview()
        open = null
      }
    },
    view
  }
}
