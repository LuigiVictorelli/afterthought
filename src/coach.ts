import { Chess } from 'chess.js'
import { claude } from './claude'
import { verifiedDepth, withEngine } from './engine'
import { replay } from './position'
import { whiteScore } from './review'
import type { reviewRows } from './review'

type Review = { root: string; rows: ReturnType<typeof reviewRows>['rows'] }
type Turn = { path: string[]; question: string; answer: string; lines: string[][] }
const models = new Map([['Opus', 'claude-opus-5-6'], ['Sonnet', 'claude-sonnet-5-6'], ['Haiku', 'claude-haiku-5-5']])
const efforts = ['Low', 'Medium', 'High', 'XHigh', 'Max']

function board(root: string, path: unknown) {
  if (!Array.isArray(path) || path.length > 48) throw Error('invalid')
  const game = new Chess(root)
  for (const san of path) {
    const legal = game.moves().find(move => move === san || move.replace(/[+#]$/, '') === san || move.replace(/#$/, '+') === san)
    if (!legal) throw Error('invalid')
    game.move(legal)
  }
  return game
}

async function evaluate(engine: string, game: Chess, signal: AbortSignal) {
  if (game.isGameOver()) return { score: game.isCheckmate() ? 'Checkmate' : 'Draw', reply: [] }
  const fen = game.fen()
  return withEngine(engine, signal, async search => {
    const [best] = await search({ fen, depth: verifiedDepth, count: 1 })
    if (!best) throw Error('engine')
    return { score: whiteScore(best, game.turn()), reply: replay(fen, best.pv.slice(0, 7)).map(m => m.san) }
  }).catch(() => { throw Error('engine') })
}

function answer(root: string, text: string) {
  const [, prose, show] = /^ANSWER:?\s+([\s\S]+?)\s*\nSHOW:?\s+([^\n]+)$/.exec(text) ?? []
  const lines = show?.split('|')
  if (!prose || prose.length > 1800 || !lines || lines.length > 2
    || /^(?:PLAY|ANSWER|SHOW)\b/m.test(prose) || /\d/.test(prose.replace(/(?:[KQRBN][1-8]x?)?[a-h][1-8]\b/g, ''))
    || /[a-h][1-8][+#]?\s+(?:[KQRBN][a-h1-8]?x?|[a-h]x)?[a-h][1-8]\b/.test(prose)) throw Error('invalid')
  return { answer: prose, lines: lines.map(line => board(root, line.trim().split(/\s+/)).history()) }
}

export function createCoach(engine: string) {
  const history: Turn[] = []
  let pending: AbortController | undefined
  let scoring: AbortController | undefined
  function close() {
    pending?.abort()
    scoring?.abort()
    pending = scoring = undefined
  }
  async function send(review: Review, request: unknown) {
    if (!request || typeof request !== 'object' || !('kind' in request)) throw Error('invalid')
    if (request.kind === 'close') return close()
    const score = request.kind === 'score'
    if (!score && pending) throw Error('busy')
    const job = new AbortController()
    if (score) {
      scoring?.abort()
      scoring = job
    } else pending = job
    const timeout = AbortSignal.timeout(request.kind === 'ask' ? 150000 : 20000)
    const signal = AbortSignal.any([job.signal, timeout])
    const { root, rows } = review
    try {
      if (request.kind === 'connect') {
        await claude(signal)
        return { kind: 'connected' }
      }
      if (!('path' in request)) throw Error('invalid')
      const game = board(root, request.path)
      if (score) return { kind: 'score', score: (await evaluate(engine, game, signal)).score }
      if (request.kind !== 'ask' || !('model' in request) || !('effort' in request) || !('question' in request)) throw Error('invalid')
      const { question, effort } = request
      const model = typeof request.model === 'string' && models.get(request.model)
      if (!model || typeof effort !== 'string' || !efforts.includes(effort)
        || typeof question !== 'string' || !question.trim() || question.length > 800) throw Error('invalid')
      const path = game.history()
      const reviewLines = rows.map(row => row && ({ line: row.steps.map(step => step.san), score: row.score }))
      const prompt = JSON.stringify({
        root, intuitive_calculated_game_best: reviewLines, history: history.slice(-12),
        path, displayed: game.fen(), question
      }).replaceAll('@', '\\u0040')
      async function check(sequence: string) {
        let trial
        try { trial = board(root, sequence === 'ROOT' ? [] : sequence.split(/\s+/)) }
        catch { return { illegal: true } }
        return { fen: trial.fen(), ...await evaluate(engine, trial, signal) }
      }
      const result = await claude(signal, { model, effort: effort.toLowerCase(), prompt, check })
      signal.throwIfAborted()
      const reply = answer(root, result)
      history.push({ question, path, ...reply })
      return { kind: 'answer', ...reply }
    } catch (error) {
      const reason = error instanceof Error ? error.message : ''
      return { kind: 'error', reason: timeout.aborted ? 'slow' : reason.includes('ENOENT') ? 'missing'
        : ['signedOut', 'offline', 'credits', 'billing', 'unverified', 'limit', 'engine', 'invalid'].includes(reason) ? reason : 'failed' }
    } finally {
      if (pending === job) pending = undefined
      if (scoring === job) scoring = undefined
    }
  }
  return { send, reset() {
    close()
    history.length = 0
  } }
}
