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

export async function withEngine<T>(exe: string, signal: AbortSignal, work: (search: Search) => Promise<T>) {
  if (!exe || !isAbsolute(exe) || /^[\\/]{2}/.test(exe)) throw Error('Set a local engine path')
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(exe, { signal })) hash.update(chunk)
  if (hash.digest('hex') !== stockfish19) throw Error('Unrecognized engine')
  signal.throwIfAborted()

  const child = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  const closed = new Promise(resolve => child.once('close', resolve))
  const stop = () => child.kill()
  signal.addEventListener('abort', stop, { once: true })
  child.on('error', stop)
  child.stdin.on('error', stop)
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
    signal.throwIfAborted()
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
  try {
    send('uci')
    await waitFor('uciok')
    send('setoption name Threads value 1')
    send('setoption name Hash value 32')
    return await work(search)
  } finally {
    child.stdin.end('quit\n')
    await closed
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
  }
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
