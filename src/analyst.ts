import type { Choices } from './drill'
import { atMost, startEngine, verifiedDepth, type Engine, type Line, type Search } from './engine'
import { locate, type Place } from './position'
import type { Evaluation, Played } from './practice'
import { evaluation, reviewLines, reviewRows, shownLines } from './review'

const deepest = 30

type Review = { root: string; side: 'w' | 'b'; choices: Choices; played: Played; analysis: Evaluation[] }
export type Reply =
  | { kind: 'lines'; rows?: ReturnType<typeof reviewRows>['rows'] } & ReturnType<typeof reviewLines>
  | { kind: 'over'; score: 'Draw' | 'Checkmate' }
  | { kind: 'passed' | 'error' }
type Comparison = { moves: string[]; improve: (analysis: Evaluation[]) => void }

const gameOf = (root: string, { record }: Played) => ({ root, ...record && { record } })
const depthOf = (analysis: Evaluation[] | undefined) => analysis?.[0] ? analysis[0].depth ?? verifiedDepth : 0

// Owns the engines of the open review and the deepest result for each of its positions.
export function createAnalyst(exe: string) {
  const results = new Map<string, Evaluation[]>()
  let engines: { all?: Promise<Engine>; compared?: Promise<Engine> } = {}
  let life = new AbortController()
  let job: { key: string; stop: AbortController } | undefined
  let poll: { depth: number; answer: (analysis: Evaluation[]) => void; settle: (reply: Reply) => void } | undefined
  // Only a comparison finished in this run keeps improving. A saved one is never set here.
  let comparison: Comparison | undefined

  function pass(kind: 'passed' | 'error' = 'passed') {
    poll?.settle({ kind })
    poll = undefined
  }
  function pause() {
    job?.stop.abort()
    job = undefined
  }
  function leave() {
    pause()
    life.abort()
    life = new AbortController()
    engines = {}
    pass()
  }
  function reset() {
    leave()
    results.clear()
    comparison = undefined
  }

  function analyze({ key, fen, history, legal }: Place, compared?: Comparison) {
    pause()
    const stop = new AbortController()
    job = { key, stop }
    async function search(engine: 'all' | 'compared', query: Pick<Parameters<Search>[0], 'count' | 'only' | 'onDepth'>) {
      const { search } = await (engines[engine] ??= startEngine(exe, life.signal, true))
      return search({ fen, history, depth: deepest, signal: stop.signal, ...query })
    }
    function publish(depth: number, lines: Line[]) {
      if (depth <= depthOf(results.get(key))) return
      const analysis = lines.map(line => evaluation(line, depth))
      results.set(key, analysis)
      compared?.improve(analysis)
      if (!poll || depth <= poll.depth) return
      poll.answer(analysis)
      poll = undefined
    }
    const searches = []
    const count = Math.min(shownLines, legal)
    if (compared && legal > count) {
      const { moves } = compared
      const best = new Map<number, Line[]>()
      const chosen = new Map<number, Line[]>()
      const collect = (ranking: typeof best) => (depth: number, lines: Line[]) => {
        ranking.set(depth, lines)
        const top = best.get(depth)
        const last = top?.at(-1)
        const others = chosen.get(depth)?.filter(({ uci }) => !top?.some(line => line.uci === uci))
        // The first search left these moves out, so none of them may outrank what it kept.
        if (top && last && others) publish(depth, [...top, ...others.map(line => atMost(line, last))])
      }
      searches.push(search('all', { count, onDepth: collect(best) }),
        search('compared', { count: moves.length, only: moves, onDepth: collect(chosen) }))
    } else searches.push(search('all', { count, onDepth: publish }))
    Promise.all(searches).catch(() => {
      if (stop.signal.aborted) return
      pass('error')
      leave()
    })
    return stop.signal
  }

  function watch({ root, side, choices, played, analysis }: Review, request: object): Reply | Promise<Reply> {
    if (!('depth' in request)) throw Error('invalid')
    const { depth } = request
    if (typeof depth !== 'number' || !Number.isInteger(depth) || depth < 0 || depth > deepest) throw Error('invalid')
    const place = locate(gameOf(root, played), request)
    pass()
    if (place.over) {
      pause()
      return { kind: 'over', score: place.over }
    }
    if (place.home && !results.has(place.key)) results.set(place.key, analysis)
    const compared = place.home ? comparison : undefined
    const known = results.get(place.key)
    if (job?.key !== place.key) {
      if (depthOf(known) < deepest) analyze(place, compared)
      else pause()
    }
    const reply = (analysis: Evaluation[]): Reply => ({
      kind: 'lines', ...reviewLines(place.fen, place.side, analysis),
      ...compared && reviewRows(root, side, choices, played.uci, analysis)
    })
    if (known && depthOf(known) > depth) return reply(known)
    return new Promise(settle => {
      poll = { depth, settle, answer: analysis => settle(reply(analysis)) }
    })
  }

  return {
    // Resolves at the depth Compare opens with. The same search then goes on, and each deeper result goes to `improve`.
    compare(root: string, played: Played, choices: string[], improve: Comparison['improve']) {
      reset()
      return new Promise<Evaluation[]>((resolve, reject) => {
        const place = locate(gameOf(root, played), { ply: played.record?.ply ?? 0, path: [] })
        let opened = false
        comparison = {
          moves: [...new Set([...choices, played.uci])],
          improve(analysis) {
            if (opened) return improve(analysis)
            if (depthOf(analysis) < verifiedDepth) return
            opened = true
            resolve(analysis)
          }
        }
        analyze(place, comparison).addEventListener('abort', () => reject(Error('Stopped')))
      })
    },
    async send(review: Review, request: unknown) {
      if (!request || typeof request !== 'object' || !('kind' in request)) throw Error('invalid')
      if (request.kind === 'watch') return watch(review, request)
      if (request.kind === 'leave') return leave()
      throw Error('invalid')
    },
    lines({ key, fen, side }: Place) {
      const known = results.get(key)
      return known && reviewLines(fen, side, known)
    },
    leave,
    reset
  }
}
