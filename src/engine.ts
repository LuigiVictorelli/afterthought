import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { isAbsolute } from 'node:path'
import { createInterface } from 'node:readline'
import type { Evaluation, Played, Score } from './practice'

const stockfish19 = '45bc8e4969147db9c2eb533810637994619bff0eacc81ccfd9854394901bcbd0'

type Line = Score & { uci: string; pv: string[] }
type Root = { fen: string; depth: number; history?: string }
export type Search = (position: Root & { count: number; only?: string }) => Promise<Line[]>

export const verifiedDepth = 14
const shownPlies = 8

function scoreLine(info: string): Line {
  const match = info.match(/ score (cp|mate) (-?\d+) .*?\bpv (.+)$/)
  if (!match?.[3]) throw Error('No evaluation')
  const pv = match[3].trim().split(' ')
  const [uci] = pv
  if (!uci) throw Error('No move')
  return { unit: match[1] === 'mate' ? 'mate' : 'cp', value: Number(match[2]), uci, pv }
}

type Work<T> = (search: Search) => Promise<T>
export type ScoreEngine = { idle?: { run<T>(signal: AbortSignal, work: Work<T>): Promise<T>; stop(): void } }

export async function withEngine<T>(exe: string, signal: AbortSignal, work: Work<T>, scores?: ScoreEngine) {
  signal.throwIfAborted()
  if (scores?.idle) return scores.idle.run(signal, work)
  if (!exe || !isAbsolute(exe) || /^[\\/]{2}/.test(exe)) throw Error('Set a local engine path')
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(exe, { signal })) hash.update(chunk)
  if (hash.digest('hex') !== stockfish19) throw Error('Unrecognized engine')
  signal.throwIfAborted()

  const child = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  const closed = new Promise(resolve => child.once('close', resolve))
  const engine = { run, stop }
  let stopped = false
  function discard() {
    stopped = true
    if (scores?.idle === engine) delete scores.idle
    clearTimeout(timer)
  }
  function stop() {
    if (stopped) return
    discard()
    child.kill()
  }
  child.once('exit', discard)
  child.once('close', discard)
  child.on('error', stop)
  child.stdin.on('error', stop)
  child.stdout.on('error', stop)
  const timer = setTimeout(stop, 30000)
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]()
  const send = (command: string) => child.stdin.write(command + '\n')
  async function read() {
    const next = await output.next()
    if (next.done) throw Error('Engine stopped')
    return next.value.trim()
  }
  async function waitFor(marker: string) {
    while (await read() !== marker) continue
  }
  const search: Search = async ({ fen, history, depth, count, only }) => {
    if (stopped) throw Error('Engine stopped')
    timer.refresh()
    if (!only) send('ucinewgame')
    send('setoption name MultiPV value ' + count)
    send('isready')
    await waitFor('readyok')
    send(history ? 'position startpos moves ' + history : 'position fen ' + fen)
    send('go depth ' + depth + (only ? ' searchmoves ' + only : ''))
    const lines = new Map<string, Line>()
    for (;;) {
      const row = await read()
      if (row.startsWith('bestmove ')) {
        const best = lines.get(row.split(' ')[1] ?? '')
        if (!best || lines.size !== count || (only && best.uci !== only)) throw Error('Incomplete ranking')
        lines.delete(best.uci)
        return [best, ...lines.values()]
      }
      if (row.startsWith('info depth ' + depth + ' ') && row.includes(' pv ') && !row.includes('bound')) {
        const line = scoreLine(row)
        lines.set(line.uci, line)
      }
    }
  }
  async function run<R>(signal: AbortSignal, work: Work<R>): Promise<R> {
    if (scores?.idle === engine) delete scores.idle
    signal.addEventListener('abort', stop, { once: true })
    try {
      const result = await work(search)
      if (scores) {
        signal.throwIfAborted()
        if (stopped) throw Error('Engine stopped')
        timer.refresh()
        if (!scores.idle) scores.idle = engine
      }
      return result
    } finally {
      if (scores?.idle !== engine) {
        if (scores) stop()
        else child.stdin.end('quit\n')
        await closed
      }
      signal.removeEventListener('abort', stop)
    }
  }
  return run(signal, async search => {
    send('uci')
    await waitFor('uciok')
    send('setoption name Threads value 1')
    send('setoption name Hash value 32')
    return work(search)
  })
}

const mateScore = 1_000_000
function strength({ unit, value }: Score) {
  if (unit === 'cp') return value
  return value > 0 ? mateScore - value : -mateScore - value
}

export async function weigh(search: Search, root: Root) {
  const [best, runnerUp] = await search({ ...root, count: 2 })
  if (!best || !runnerUp) throw Error('Incomplete ranking')
  return {
    best, runnerUp,
    async score(uci: string): Promise<Line> {
      const line = [best, runnerUp].find(line => line.uci === uci) ?? (await search({ ...root, count: 1, only: uci }))[0]
      if (!line) throw Error('Missing move')
      return strength(line) > strength(best) ? { ...line, unit: best.unit, value: best.value } : line
    }
  }
}

export function analyze(exe: string, fen: string, { uci: played, history = '' }: Played, choices: string[], signal: AbortSignal) {
  return withEngine(exe, signal, async search => {
    const { best, score } = await weigh(search, { fen, history, depth: verifiedDepth })
    const lines: Line[] = []
    for (const uci of new Set([best.uci, played, ...choices])) lines.push(await score(uci))
    return lines.map(({ uci, unit, value, pv }): Evaluation => ({ uci, score: { unit, value }, line: pv.slice(0, shownPlies) }))
  })
}
