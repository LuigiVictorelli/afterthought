import { setTimeout as sleep } from 'node:timers/promises'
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
// Resolves with the first full result. Each deeper one goes to `improve`.
type Analyze = (fen: string, played: Played, choices: string[], improve: (analysis: Evaluation[]) => void) => Promise<Evaluation[]>

const writeFailed = { kind: 'writeFailed' } as const
const succeeds = (work: Promise<unknown>) => work.then(() => true, () => false)

export function createSession(clock: () => number, analyze: Analyze, resetReview = () => {}) {
  let open: Open | null = null
  let busy = false
  let savingDeeper = false

  function view() {
    if (!open) return { kind: 'none' as const }
    return { ...present(open.state, open.position), sample: 'reset' in open.saver, ...unsaved() && { unsaved: true } }
  }
  const unsaved = (kind: 'calculate' | 'review' = 'calculate') => open?.state.kind === kind && open.stored !== open.state
  // Always writes the newest draft or result, so a retry cannot bring back an older one.
  async function save() {
    const current = open
    if (!current || current.stored === current.state) return true
    const { state, saver } = current
    if (state.kind !== 'calculate' && state.kind !== 'review') return true
    const stored = await succeeds(state.kind === 'review'
      ? saver.complete(state.analysis) : saver.save(state.first?.uci ?? null, state.draft))
    if (stored) current.stored = state
    return stored
  }
  // One write at a time, so a locked library cannot build up a queue. After a failure the next depth tries again.
  async function saveDeeper() {
    if (savingDeeper) return
    savingDeeper = true
    while (unsaved('review') && await save()) continue
    savingDeeper = false
  }
  // A locked library may cost the newest depth, but it never holds the player back.
  async function saveResult() {
    const end = performance.now() + 1000
    const left = () => Math.max(0, end - performance.now())
    for (let last = false; unsaved('review') && !last;) {
      last = !left()
      const saved = await Promise.race([save(), sleep(Math.max(100, left()), false, { ref: false })])
      if (!saved) await sleep(Math.min(100, left()))
    }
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
    const deeper: Evaluation[][] = []
    function improve(analysis: Evaluation[]) {
      deeper.push(analysis)
      if (current.state.kind !== 'review') return
      current.state = { ...current.state, analysis }
      void saveDeeper()
    }
    const analysis = await analyze(position.fen, played, moves, improve).catch(() => null)
    if (!analysis) return view()
    if (!await succeeds(saver.complete(analysis))) {
      resetReview()
      return { ...view(), storageError: true }
    }
    current.state = current.stored = { ...state, kind: 'review', analysis }
    const newest = deeper.at(-1)
    if (newest) improve(newest)
    return view()
  }

  async function send(command: unknown) {
    const now = clock()
    if (!command || typeof command !== 'object' || !('kind' in command)) throw Error('Invalid request')
    if (command.kind === 'save') return { unsaved: busy ? unsaved() : !await save() && unsaved() }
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
    saveResult,
    unsaved,
    review: () => open?.state.kind === 'review' ? { root: open.position.fen, side: open.position.side, ...open.state } : null,
    canSelect: () => !busy && open?.state.kind !== 'timed',
    replacePosition<T>(work: () => Promise<T>) {
      if (open?.state.kind === 'timed') throw Error('Unavailable')
      return exclusive(async () => {
        await saveResult()
        return work()
      })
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
