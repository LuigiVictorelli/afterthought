import { setImmediate as yieldToWorker } from 'node:timers/promises'
import { Chess, type Move } from 'chess.js'
import { verifiedDepth, weigh, withEngine, type Search } from './engine'
import { userSides } from './pgn'
import { goodEnough, localDate, mateInOne, recaptures, verdict, winningChance } from './practice'
import type { Decision, Filter, PracticeReply, PracticeRequest, PracticeStatus, State } from './practice'
import type { PracticeStore, ScanGame } from './practice-store'

async function judge(gameId: number, ply: number, move: Move, search: Search, history: string, depth = 10): Promise<Decision> {
  const { before: fen, color: side, lan: uci, san } = move
  const board = new Chess(fen)
  if (board.moves().length < 2) return 'forced'
  const { best: first, runnerUp, score } = await weigh(search, { fen, depth, history })
  const top = winningChance(first)
  const next = winningChance(runnerUp)
  if (top <= 10) return 'decided'
  const mate = mateInOne(first)
  const clear = mate || !goodEnough(top, next)
  if (clear && depth !== verifiedDepth) return judge(gameId, ply, move, search, history, verifiedDepth)

  const chance = winningChance(await score(uci))
  const found = first.uci === uci || san.endsWith('#')
  if (clear && !mate && !found && goodEnough(top, chance)) return 'routine'
  const outcome = clear ? (found ? 'good' : 'mistake') : verdict(top, chance)
  if (outcome === 'sameBand' || outcome === 'decided') return outcome
  if (outcome === 'good' && !clear && (ply <= 2 || top - next < 1 || first.uci !== uci)) return 'routine'
  if (depth !== verifiedDepth) return judge(gameId, ply, move, search, history, verifiedDepth)
  const best = { uci: first.uci, san: board.move(first.uci).san, chance: top }
  board.undo()
  const second = { uci: runnerUp.uci, san: board.move(runnerUp.uci).san, chance: next }
  return {
    gameId, ply, side, fen, verdict: outcome, best, second,
    played: { uci, san, chance }, loss: top - chance
  }
}

export async function scanGame(store: PracticeStore, game: ScanGame, search: Search, signal: AbortSignal, openings?: Map<string, Decision>) {
  const board = new Chess()
  const seen = store.seen(game)
  const history: string[] = []
  const moves = game.moves.split(' ')
  for (const [index, san] of moves.entries()) {
    if (index % 64 === 0) await yieldToWorker()
    signal.throwIfAborted()
    const move = board.move(san)
    history.push(move.lan)
    const ply = index + 1
    const side = move.color === 'w' ? userSides.white : userSides.black
    if (!(game.sides & side) || seen.has(ply)) continue
    const key = openings && ply <= 16 ? history.join(' ') : ''
    const cached = key ? openings?.get(key) : undefined
    let decision = cached ?? await judge(game.id, ply, move, search, history.slice(0, -1).join(' '))
    signal.throwIfAborted()
    if (typeof cached === 'object') decision = { ...cached, gameId: game.id }
    if (openings && key && !cached && openings.size < 512) openings.set(key, decision)
    if (store.checkpoint(game, ply, move.before, decision, recaptures(move.san, moves[index - 1])) === 'stale') return
  }
  store.finish(game)
}

export function createPractice(store: PracticeStore, engine: string) {
  let state: State | 'stocked' = 'idle'
  let filter: Filter = {}
  let controller = new AbortController()
  let finished = Promise.resolve()
  let statusAtPick: PracticeStatus | null = null

  function nextGame(signal: AbortSignal) {
    if (signal.aborted) return null
    const game = store.pending(filter)
    if (!game) state = 'done'
    else if (store.stocked(filter)) state = 'stocked'
    else return game
    return null
  }

  function start(next: Filter, shuffle = false) {
    controller.abort()
    controller = new AbortController()
    const { signal } = controller
    filter = next
    state = 'scanning'
    finished = finished.then(async () => {
      if (signal.aborted) return
      try {
        if (shuffle) store.select(filter)
        const first = nextGame(signal)
        if (!first) return
        await withEngine(engine, signal, async search => {
          const openings = new Map<string, Decision>()
          for (let game: ScanGame | null = first; game; game = nextGame(signal)) {
            await scanGame(store, game, search, signal, openings)
          }
        })
      } catch (error) {
        if (!signal.aborted) state = error instanceof Error && 'code' in error && error.code === 'ERR_SQLITE_ERROR'
          ? 'storage' : 'engine'
      }
    })
  }

  function stop() {
    controller.abort()
    state = 'stopped'
    return finished
  }

  function status(): PracticeStatus {
    return { kind: 'status', state: state === 'stocked' ? 'scanning' : state, ...store.progress(filter) }
  }

  function request(command: PracticeRequest): PracticeReply {
    if (command.kind === 'status') return statusAtPick ?? status()
    if (command.kind === 'facets') return store.facets(localDate())
    if (command.kind === 'unanalyzed') {
      const pick = store.unanalyzed()
      return pick ? { kind: 'pick', pick } : status()
    }
    statusAtPick = null
    if (command.kind === 'clear') {
      void stop()
      store.clear()
      return store.facets(localDate())
    }
    if (command.kind === 'start') start(command.filter, true)
    if (command.kind === 'stop') void stop()
    if ((command.kind === 'next' || command.kind === 'replay') && state !== 'idle' && state !== 'stopped') {
      if (state === 'done' && store.pending(filter)) start(filter)
      let pick = store.unfinished(filter) ?? (store.claim(filter, state === 'scanning' || state === 'stocked') && store.unfinished(filter))
      if (!pick && state === 'done') {
        const deferred = store.deferred(filter)
        if (deferred) {
          if (command.kind !== 'replay') return { ...status(), state: 'deferred' }
          store.replay(deferred)
          pick = store.unfinished(filter)
        }
      }
      if (pick) statusAtPick = status()
      if ((pick && (state === 'engine' || state === 'storage')) || (state === 'stocked' && !store.stocked(filter))) start(filter)
      if (pick) return { kind: 'pick', pick }
    }
    return status()
  }

  return { request, stop }
}
