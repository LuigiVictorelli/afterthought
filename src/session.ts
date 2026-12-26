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
type Open = { position: Position; state: Attempt; stored: Attempt; saver: Saver }
type Analyze = (fen: string, played: Played, choices: string[]) => Promise<Evaluation[]>

const writeFailed = { kind: 'writeFailed' } as const
const succeeds = (work: Promise<unknown>) => work.then(() => true, () => false)

export function createSession(clock: () => number, analyze: Analyze, resetReview = () => {}) {
  let open: Open | null = null
  let busy = false

  function view() {
    if (!open) return { kind: 'none' as const }
    return { ...present(open.state, open.position), sample: 'reset' in open.saver, ...unsaved() && { unsaved: true } }
  }
  const unsaved = () => open?.state.kind === 'calculate' && open.stored !== open.state
  // Always writes the newest draft, so a retry cannot bring back an older one.
  async function save() {
    const current = open
    if (current?.state.kind !== 'calculate' || current.stored === current.state) return true
    const { state, saver } = current
    const stored = await succeeds(saver.save(state.first?.uci ?? null, state.draft))
    if (stored) current.stored = state
    return stored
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
    if (command.kind === 'save') return { unsaved: busy ? unsaved() : !await save() }
    if (busy) throw Error('Unavailable')
    if (command.kind === 'load') return view()
    if (!open) throw Error('Unavailable')
    const current = open
    const { position: { fen, moves }, saver } = current
    // The page can still be answering for a position that is no longer open.
    if (['lock', 'draft', 'compare'].includes(String(command.kind)) && !('root' in command && command.root === fen)) {
      throw Error('Another position')
    }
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
        const stored = await save()
        return { ...view(), unsaved: !stored }
      }
    }
  }

  return {
    send,
    save,
    unsaved,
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
        const state = restore(saved, position.moves)
        open = { position, saver, state, stored: state }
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
