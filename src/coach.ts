import { Chess, DEFAULT_POSITION } from 'chess.js'
import { claude } from './claude'
import { verifiedDepth, withEngine, type ScoreEngine } from './engine'
import { replay } from './position'
import { whiteScore } from './review'
import type { GameRecord } from './practice'
import type { reviewRows } from './review'

type Review = { root: string; rows: ReturnType<typeof reviewRows>['rows']; record?: GameRecord }
type Turn = { path: string[]; question: string; answer: string; lines: string[][] }
const models = new Map([['Opus', 'claude-opus-5-6'], ['Sonnet', 'claude-sonnet-5-6'], ['Haiku', 'claude-haiku-5-5']])
const efforts = ['Low', 'Medium', 'High', 'XHigh', 'Max']

const maxPlies = 48

function board(root: string, path: unknown) {
  if (!Array.isArray(path) || path.length > maxPlies) throw Error('invalid')
  const game = new Chess(root)
  for (const san of path) {
    const legal = game.moves().find(move => move === san || move.replace(/[+#]$/, '') === san || move.replace(/#$/, '+') === san)
    if (!legal) throw Error('invalid')
    game.move(legal)
  }
  return game
}

async function evaluate(engine: string, games: (Chess | null | 'tooLong')[], signal: AbortSignal, scores?: ScoreEngine) {
  const live: { game: Chess; index: number }[] = []
  const results: ({ tooLong: true; maxPlies: number } | { illegal: true } | { fen: string; score: string; reply: string[] })[] = []
  for (const [index, game] of games.entries()) {
    if (game === 'tooLong') results[index] = { tooLong: true, maxPlies }
    else if (!game) results[index] = { illegal: true }
    else if (game.isGameOver()) {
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
  }, scores).catch(() => { throw Error('engine') })
  return results
}

// The real game can go on after a repetition that nobody claimed, or end in a win on time. Only its own result makes it a draw.
function displayed({ root, rows, record }: Review, request: object) {
  if ('ply' in request) {
    const { ply } = request
    if (!record || typeof ply !== 'number' || !Number.isInteger(ply) || ply < 0 || ply > record.steps.length) throw Error('invalid')
    const steps = record.steps.slice(0, ply)
    const game = new Chess(steps.at(-1)?.fen)
    const drawn = ply === record.steps.length && record.drawn && (game.isDraw() || repeated(steps))
    const saved = ply === record.ply ? rows[3]?.score : ply === record.ply + 1 ? afterMove(rows[2]) : null
    return { game, played: { history: moveList(steps) }, over: game.isCheckmate() || drawn, saved }
  }
  if (!('path' in request)) throw Error('invalid')
  const game = board(root, request.path)
  const path = game.history({ verbose: true }).map(({ lan, after }) => ({ uci: lan, fen: after }))
  const steps = [...record?.steps.slice(0, record.ply) ?? [], ...path]
  const [first, ...rest] = path
  const saved = !first ? rows[3]?.score : rest.length ? null : afterMove(rows.find(row => row?.uci === first.uci))
  return { game, played: record ? { history: moveList(steps) } : {}, over: !!first && (game.isGameOver() || repeated(steps)), saved }
}
// A saved score counts from the practice position. One move later, the player is one move closer to giving mate.
function afterMove(row: Review['rows'][number] | undefined) {
  if (!row?.score) return null
  const [, sign, moves] = /^#(-?)(\d+)$/.exec(row.score) ?? []
  const moverMates = (sign === '-') === (row.steps[0]!.fen.split(' ')[1] === 'w')
  return moves && moverMates ? `#${sign}${Number(moves) - 1}` : row.score
}
type Step = { uci: string; fen: string }
const squares = (fen: string) => fen.split(' ', 4).join(' ')
const moveList = (steps: Step[]) => steps.map(({ uci }) => uci).join(' ')
function repeated(steps: Step[]) {
  const seen = [DEFAULT_POSITION, ...steps.map(({ fen }) => fen)].map(squares)
  return seen.filter(fen => fen === seen.at(-1)).length >= 3
}

async function scoreOf(engine: string, { game, played, over, saved }: ReturnType<typeof displayed>, signal: AbortSignal, scores: ScoreEngine) {
  if (over) return game.isCheckmate() ? 'Checkmate' : 'Draw'
  if (saved) return saved
  const [best] = await withEngine(engine, signal,
    search => search({ fen: game.fen(), ...played, depth: verifiedDepth, count: 1 }), scores).catch(() => { throw Error('engine') })
  if (!best) throw Error('engine')
  return whiteScore(best, game.turn())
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
  const scores: ScoreEngine = {}
  let scoring: AbortController | undefined
  function close() {
    pending?.abort()
    pending = undefined
  }
  function stopScores() {
    scoring?.abort()
    scoring = undefined
    scores.idle?.stop()
  }
  async function send(review: Review, request: unknown) {
    if (!request || typeof request !== 'object' || !('kind' in request)) throw Error('invalid')
    if (request.kind === 'close') return close()
    if (request.kind === 'leave') return stopScores()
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
      if (score) {
        const result = await scoreOf(engine, displayed(review, request), signal, scores)
        signal.throwIfAborted()
        return { kind: 'score', score: result }
      }
      if (!('path' in request)) throw Error('invalid')
      const game = board(root, request.path)
      if (request.kind !== 'ask' || !('model' in request) || !('effort' in request) || !('question' in request)) throw Error('invalid')
      const { question, effort } = request
      const model = typeof request.model === 'string' && models.get(request.model)
      if (!model || typeof effort !== 'string' || !efforts.includes(effort)
        || typeof question !== 'string' || !question.trim() || question.length > 800) throw Error('invalid')
      const path = game.history()
      const reviewLines = rows.map(row => row && ({ line: row.steps.map(step => step.san), score: row.score }))
      const prompt = JSON.stringify({
        root, playerSide: root.split(' ')[1] === 'w' ? 'White' : 'Black', intuitive_calculated_game_best: reviewLines, history: history.slice(-12),
        path, displayed: game.fen(), question
      }).replaceAll('@', '\\u0040')
      function check(lines: string[]) {
        const games = lines.map(sequence => {
          const moves = sequence === 'ROOT' ? [] : sequence.split(/\s+/)
          if (moves.length > maxPlies) return 'tooLong'
          try { return board(root, moves) }
          catch { return null }
        })
        return evaluate(engine, games, signal, scores)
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
    stopScores()
    history.length = 0
  } }
}
