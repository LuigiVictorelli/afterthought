import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { constants, setPriority } from 'node:os'
import { isAbsolute } from 'node:path'
import { createInterface } from 'node:readline'
import type { Score } from './practice'

const stockfish19 = '45bc8e4969147db9c2eb533810637994619bff0eacc81ccfd9854394901bcbd0'

export type Line = Score & { uci: string; pv: string[] }
// `history` holds every move from the start of the game, or nothing when the game is unknown. Stockfish needs it to see repetitions.
type Root = { fen: string; depth: number; history: string }
type Query = Root & { count: number; only?: string[]; signal?: AbortSignal; onDepth?: (depth: number, lines: Line[]) => void }
export type Search = (query: Query) => Promise<Line[]>
export type Engine = { search: Search; quit(): Promise<unknown> }

export const verifiedDepth = 14
const silenceLimit = 30000
// Up to this many nodes, Stockfish prints a depth only once it has finished it.
const quietNodes = 10_000_000

function readLine(row: string) {
  const [, depth, index, unit, value, bound, nodes, moves] =
    /^info depth (\d+) .*?multipv (\d+) score (cp|mate) (-?\d+) (?:(lower|upper)bound )?nodes (\d+) .*?\bpv (.+)$/.exec(row) ?? []
  const pv = moves?.split(' ') ?? []
  const [uci] = pv
  if (!uci) return null
  const line: Line = { unit: unit === 'mate' ? 'mate' : 'cp', value: Number(value), uci, pv }
  return { depth: Number(depth), index: Number(index), bound: !!bound, nodes: Number(nodes), line }
}

// A live engine serves the open review. It keeps its hash between positions and leaves the processor to the window.
export async function startEngine(exe: string, signal: AbortSignal, live = false): Promise<Engine> {
  signal.throwIfAborted()
  if (!exe || !isAbsolute(exe) || /^[\\/]{2}/.test(exe)) throw Error('Set a local engine path')
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(exe, { signal }) as AsyncIterable<Buffer>) hash.update(chunk)
  if (hash.digest('hex') !== stockfish19) throw Error('Unrecognized engine')
  signal.throwIfAborted()

  const child = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  const kill = () => { child.kill() }
  signal.addEventListener('abort', kill, { once: true })
  const closed = new Promise(resolve => child.once('close', resolve))
  void closed.then(() => signal.removeEventListener('abort', kill))
  child.on('error', kill)
  child.stdin.on('error', kill)
  child.stdout.on('error', kill)
  if (live) try {
    setPriority(child.pid!, constants.priority.PRIORITY_BELOW_NORMAL)
  } catch {}
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]()
  const send = (command: string) => child.stdin.write(command + '\n')
  async function limitSilence<T>(work: Promise<T>) {
    const timer = setTimeout(kill, silenceLimit)
    try {
      return await work
    } finally {
      clearTimeout(timer)
    }
  }
  async function read(limited = true) {
    const next = await (limited ? limitSilence(output.next()) : output.next())
    if (next.done) throw Error('Engine stopped')
    return next.value.trim()
  }
  async function waitFor(marker: string) {
    while (await read() !== marker) continue
  }
  async function run({ fen, history, depth, count, only, signal, onDepth }: Query) {
    signal?.throwIfAborted()
    if (!live && !only) send('ucinewgame')
    send('setoption name MultiPV value ' + count)
    send('isready')
    await waitFor('readyok')
    signal?.throwIfAborted()
    send(history ? 'position startpos moves ' + history : 'position fen ' + fen)
    send('go depth ' + depth + (only ? ' searchmoves ' + only.join(' ') : ''))
    const halt = () => { send('stop') }
    signal?.addEventListener('abort', halt, { once: true })
    try {
      let reached = 0
      let ranking: Line[] = []
      let pending: { depth: number; lines: Line[] } | undefined
      function finish() {
        if (!pending) return
        reached = pending.depth
        ranking = pending.lines
        pending = undefined
        onDepth?.(reached, ranking)
      }
      let group: Line[] = []
      let groupDepth = 0
      for (;;) {
        // One move can keep a deep search quiet for longer than the limit, so only leaving stops a live search.
        const row = await read(!live)
        if (row.startsWith('bestmove ')) {
          signal?.throwIfAborted()
          finish()
          if (reached !== depth || ranking[0]?.uci !== row.split(' ')[1]
            || only && !ranking.every(({ uci }) => only.includes(uci))) throw Error('Incomplete ranking')
          return ranking
        }
        if (signal?.aborted) continue
        if (pending && Number(/^info depth (\d+)/.exec(row)?.[1]) > pending.depth) finish()
        const info = readLine(row)
        if (!info) continue
        if (info.index === 1) {
          group = []
          groupDepth = info.depth
        }
        // Past that many nodes Stockfish also prints rankings it has not finished. Some still hold lines from the depth
        // before. The last one counts, and any row of the next depth shows that it was the last.
        if (info.bound || info.depth !== groupDepth || info.index !== group.length + 1) continue
        group.push(info.line)
        if (group.length !== count || groupDepth <= reached) continue
        pending = { depth: groupDepth, lines: group }
        if (info.nodes <= quietNodes) finish()
      }
    } finally {
      signal?.removeEventListener('abort', halt)
    }
  }
  let turn: Promise<unknown> = Promise.resolve()
  const engine: Engine = {
    search(query) {
      const result = turn.then(() => run(query))
      turn = result.catch(() => {})
      return result
    },
    quit() {
      child.stdin.end('quit\n')
      return limitSilence(closed)
    }
  }
  try {
    send('uci')
    await waitFor('uciok')
    send('setoption name Threads value 1')
    send('setoption name Hash value ' + (live ? 128 : 32))
    return engine
  } catch (error) {
    kill()
    await closed
    throw error
  }
}

export async function withEngine<T>(exe: string, signal: AbortSignal, work: (search: Search) => Promise<T>) {
  const { search, quit } = await startEngine(exe, signal)
  try {
    return await work(search)
  } finally {
    await quit()
  }
}

const mateScore = 1_000_000
function strength({ unit, value }: Score) {
  if (unit === 'cp') return value
  return value > 0 ? mateScore - value : -mateScore - value
}

export const atMost = (line: Line, limit: Score): Line =>
  strength(line) > strength(limit) ? { ...line, unit: limit.unit, value: limit.value } : line

export async function weigh(search: Search, root: Root) {
  const [best, runnerUp] = await search({ ...root, count: 2 })
  if (!best || !runnerUp) throw Error('Incomplete ranking')
  return {
    best, runnerUp,
    async score(uci: string): Promise<Line> {
      const line = [best, runnerUp].find(line => line.uci === uci) ?? (await search({ ...root, count: 1, only: [uci] }))[0]
      if (!line) throw Error('Missing move')
      return atMost(line, best)
    }
  }
}
