import type { Chess } from 'chess.js'
import { claude } from './claude'
import { verifiedDepth, withEngine } from './engine'
import { isDrawn, locate, maxPlies, play, replay, type Place } from './position'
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

async function evaluate(engine: string, games: (Chess | null | 'tooLong')[], signal: AbortSignal) {
  const live: { game: Chess; index: number }[] = []
  const results: ({ tooLong: true; maxPlies: number } | { illegal: true } | { fen: string; score: string; reply: string[] })[] = []
  for (const [index, game] of games.entries()) {
    if (game === 'tooLong') results[index] = { tooLong: true, maxPlies }
    else if (!game) results[index] = { illegal: true }
    // These boards start at the question's position, so repetitions with earlier moves are missed (#69).
    else if (game.isCheckmate() || isDrawn(game, [])) {
      results[index] = { fen: game.fen(), score: game.isCheckmate() ? 'Checkmate' : 'Draw', reply: [] }
    } else live.push({ game, index })
  }
  if (live.length) await withEngine(engine, signal, async search => {
    for (const { game, index } of live) {
      const fen = game.fen()
      const [best] = await search({ fen, depth: verifiedDepth, count: 1 })
      if (!best) throw Error('engine')
      results[index] = { fen, score: whiteScore(best, game.turn()), reply: replay(fen, best.pv.slice(0, 7)).map(m => m.san) }
    }
  }).catch(() => { throw Error('engine') })
  return results
}

function answer(root: string, text: string) {
  const [, prose, show] = /^ANSWER:?\s+([\s\S]+?)\s*\nSHOW:?\s+([^\n]+)$/.exec(text) ?? []
  const lines = show?.split('|')
  if (!prose || prose.length > 1800 || !lines || lines.length > 2
    || /^(?:PLAY|ANSWER|SHOW)\b/m.test(prose) || /\d/.test(prose.replace(/(?:[KQRBN][1-8]x?)?[a-h][1-8]\b/g, ''))
    || /[a-h][1-8][+#]?\s+(?:[KQRBN][a-h1-8]?x?|[a-h]x)?[a-h][1-8]\b/.test(prose)) throw Error('invalid')
  return { answer: prose, lines: lines.map(line => play(root, line.trim().split(/\s+/)).history()) }
}

// A question starts at the practice position when the board follows from it, otherwise at the real game's position.
// Nothing can be played after the end of the game, so a question there starts one move earlier.
function startOf({ root, record }: Review, { ply, path, base, over }: Place) {
  const home = record?.ply ?? 0
  const steps = record?.steps ?? []
  const onward = [...steps.slice(home, ply).map(({ san }) => san), ...path]
  if (ply >= home && onward.length <= maxPlies) return { ply: home, root, path: onward }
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
      const place = locate(review, request)
      const { ply, root, path } = startOf(review, place)
      const stockfish = linesAt(place) ?? (place.home ? { depth: review.depth, lines: review.lines } : undefined)
      const prompt = JSON.stringify({
        root, playerSide: review.root.split(' ')[1] === 'w' ? 'White' : 'Black',
        ...root !== review.root && { practicePosition: review.root },
        intuitive_calculated_game_best: review.rows.map(row => row && ({ line: row.steps.map(step => step.san), score: row.score })),
        history: history.slice(-12).map(({ root: start, ...turn }) => ({ ...start !== root && { root: start }, ...turn })),
        path, displayed: place.fen, stockfish, question
      }).replaceAll('@', '\\u0040')
      function check(lines: string[]) {
        const games = lines.map(sequence => {
          const moves = sequence === 'ROOT' ? [] : sequence.split(/\s+/)
          if (moves.length > maxPlies) return 'tooLong'
          try { return play(root, moves) }
          catch { return null }
        })
        return evaluate(engine, games, signal)
      }
      const result = await claude(signal, { model, effort: effort.toLowerCase(), prompt, check })
      signal.throwIfAborted()
      const reply = answer(root, result)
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
