import { claude } from './claude'
import { verifiedDepth, withEngine } from './engine'
import { locate, replay, type Place } from './position'
import { whiteScore, type reviewLines, type reviewRows } from './review'
import type { GameRecord } from './practice'

type Lines = ReturnType<typeof reviewLines>
type Review = Lines & { root: string; rows: ReturnType<typeof reviewRows>['rows']; record?: GameRecord }
type Turn = { root: string; path: string[]; question: string; answer: string; lines: string[][] }
export type Reply =
  | { kind: 'connected' }
  | { kind: 'answer'; ply: number; answer: string; lines: string[][] }
  | { kind: 'error'; reason: string }
const models = new Map([['Opus', 'claude-opus-5-6'], ['Sonnet', 'claude-sonnet-5-6'], ['Haiku', 'claude-haiku-5-5']])
const efforts = ['Low', 'Medium', 'High', 'XHigh', 'Max']

const farFromHome = 48

async function evaluate(engine: string, places: (Place | null)[], signal: AbortSignal) {
  const live: { place: Place; index: number }[] = []
  const results: ({ illegal: true } | { fen: string; score: string; reply: string[] })[] = []
  for (const [index, place] of places.entries()) {
    if (!place) results[index] = { illegal: true }
    else if (place.over) results[index] = { fen: place.fen, score: place.over, reply: [] }
    else live.push({ place, index })
  }
  if (live.length) await withEngine(engine, signal, async search => {
    for (const { place: { fen, history, side }, index } of live) {
      const [best] = await search({ fen, history, depth: verifiedDepth, count: 1 })
      if (!best) throw Error('engine')
      results[index] = { fen, score: whiteScore(best, side), reply: replay(fen, best.pv.slice(0, 7)).map(m => m.san) }
    }
  }).catch(() => { throw Error('engine') })
  return results
}

function answer(text: string, playable: (path: string[]) => string[]) {
  const [, prose, show] = /^ANSWER:?\s+([\s\S]+?)\s*\nSHOW:?\s+([^\n]+)$/.exec(text) ?? []
  const lines = show?.split('|')
  if (!prose || prose.length > 1800 || !lines || lines.length > 2
    || /^(?:PLAY|ANSWER|SHOW)\b/m.test(prose) || /\d/.test(prose.replace(/(?:[KQRBN][1-8]x?)?[a-h][1-8]\b/g, ''))
    || /[a-h][1-8][+#]?\s+(?:[KQRBN][a-h1-8]?x?|[a-h]x)?[a-h][1-8]\b/.test(prose)) throw Error('invalid')
  // Two lines that part only after a draw are the same once they stop there.
  const shown = new Map(lines.map(line => playable(line.trim().split(/\s+/))).map(line => [line.join(' '), line]))
  return { answer: prose, lines: [...shown.values()].filter(line => line.length) }
}

// A question starts at the practice position when the board follows closely from it, otherwise at the real game's position.
// Nothing can be played after the end of the game, so a question there starts one move earlier.
function startOf({ root, record }: Review, { ply, path, base, over }: Place) {
  const home = record?.ply ?? 0
  const steps = record?.steps ?? []
  const onward = [...steps.slice(home, ply).map(({ san }) => san), ...path]
  if (ply >= home && onward.length <= farFromHome) return { ply: home, root, path: onward }
  return over && !path.length ? { ply: ply - 1, root: steps[ply - 2]!.fen, path: onward.slice(-1) } : { ply, root: base, path }
}

export function createCoach(engine: string, linesAt: (place: Place) => Lines | undefined) {
  const history: Turn[] = []
  let pending: AbortController | undefined
  function close() {
    pending?.abort()
    pending = undefined
  }
  async function send(review: Review, request: unknown): Promise<Reply | undefined> {
    if (!request || typeof request !== 'object' || !('kind' in request)) throw Error('invalid')
    if (request.kind === 'close') {
      close()
      return
    }
    if (pending) throw Error('busy')
    const job = pending = new AbortController()
    const timeout = AbortSignal.timeout(request.kind === 'ask' ? 150000 : 20000)
    const signal = AbortSignal.any([job.signal, timeout])
    try {
      if (request.kind === 'connect') {
        await claude(signal)
        return { kind: 'connected' }
      }
      if (request.kind !== 'ask' || !('model' in request) || !('effort' in request) || !('question' in request)) throw Error('invalid')
      const { question, effort } = request
      const model = typeof request.model === 'string' && models.get(request.model)
      if (!model || typeof effort !== 'string' || !efforts.includes(effort)
        || typeof question !== 'string' || !question.trim() || question.length > 800) throw Error('invalid')
      const { record } = review
      const game = { root: review.root, record }
      const place = locate(game, request)
      const { ply, root, path } = startOf(review, place)
      const follow = (path: string[]) => locate(game, { ply, path })
      // Claude's line as far as it can be played. Nothing is left of one that only goes on from a draw already on the board.
      function playable(line: string[]) {
        const end = follow(line)
        const moves = [...(record?.steps ?? []).slice(ply, end.ply).map(({ san }) => san), ...end.path]
        return moves.length < line.length && end.key === place.key ? [] : moves
      }
      const stockfish = linesAt(place) ?? (place.home ? { depth: review.depth, lines: review.lines } : undefined)
      const prompt = JSON.stringify({
        root, playerSide: review.root.split(' ')[1] === 'w' ? 'White' : 'Black',
        ...root !== review.root && { practicePosition: review.root },
        intuitive_calculated_game_best: review.rows.map(row => row && ({ line: row.steps.map(step => step.san), score: row.score })),
        history: history.slice(-12).map(({ root: start, ...turn }) => ({ ...start !== root && { root: start }, ...turn })),
        path, displayed: place.fen, stockfish, question
      }).replaceAll('@', '\\u0040')
      function check(lines: string[]) {
        const places = lines.map(sequence => {
          const moves = sequence === 'ROOT' ? [] : sequence.split(/\s+/)
          try { return follow(moves) }
          catch { return null }
        })
        return evaluate(engine, places, signal)
      }
      const result = await claude(signal, { model, effort: effort.toLowerCase(), prompt, check })
      signal.throwIfAborted()
      const reply = answer(result, playable)
      history.push({ root, question, path, ...reply })
      return { kind: 'answer', ply, ...reply }
    } catch (error) {
      const reason = error instanceof Error ? error.message : ''
      return { kind: 'error', reason: timeout.aborted ? 'slow' : reason.includes('ENOENT') ? 'missing'
        : ['signedOut', 'offline', 'credits', 'billing', 'unverified', 'limit', 'engine', 'invalid'].includes(reason) ? reason : 'failed' }
    } finally {
      if (pending === job) pending = undefined
    }
  }
  return { send, reset() {
    close()
    history.length = 0
  } }
}
